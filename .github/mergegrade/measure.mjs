// MergeGrade measurement script, version 5. Run by .github/workflows/mergegrade.yml.
//
// Measures test coverage and runs the type checker for each language the repository has:
// TypeScript and JavaScript (vitest, jest or node:test; `tsc --noEmit`), Python (pytest, or
// Django's runner where the project uses it, under coverage.py; pyright when configured) and, through measure-java.mjs when setup added it, Java (JUnit under
// JaCoCo; javac). It writes the numbers to .mergegrade-result.json for the upload step: no code,
// no test names, no output. It always exits 0, so MergeGrade never fails your CI.
//
// The measuring logic takes a `system` object (files, commands, environment), so it can be
// tested without running anything; the last section wires in the real one. It has no
// dependencies, so the setup pull request commits it as it is.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const VERSION = "5";
const OUT = ".mergegrade-result.json";
const COVERAGE_TIMEOUT_MS = 15 * 60 * 1000;
const TYPECHECK_TIMEOUT_MS = 5 * 60 * 1000;
const SKIPPED_DIR = /(^|\/)(node_modules|dist|build|out|coverage|vendor|venv|site-packages)(\/|$)|(^|\/)\.[^/]+(\/|$)/;

/**
 * @typedef {{ status: number | null, stdout: string, stderr?: string, error?: Error }} CommandResult
 * @typedef {object} System
 * @property {(file: string) => unknown} readJson parsed JSON, or null when missing or invalid
 * @property {(file: string) => string | null} readText
 * @property {(file: string) => boolean} exists
 * @property {(dir: string) => void} removeDir
 * @property {(command: string, args: string[], timeoutMs: number, env?: Record<string, string>) => CommandResult} run extra env on top of the process's own
 * @property {() => string[] | null} trackedFiles the repository's files, or null without git
 * @property {Record<string, string | undefined>} env
 * @property {string} [root] the checkout's absolute path, to make report paths relative
 * @typedef {{ covered: number, total: number }} Count
 * @typedef {{ status: string, lines?: Count | null, branches?: Count | null, passed?: boolean | null }} Coverage
 * @typedef {{ tool: string, status: string, errors: number | null }} Typecheck
 * @typedef {{ total?: { lines?: Count, branches?: Count } } | null} JsonSummary vitest's and jest's json-summary
 * @typedef {{ totals?: { num_statements?: number, covered_lines?: number, num_branches?: number, covered_branches?: number } } | null} PyReport
 * @typedef {{ dependencies?: object, devDependencies?: object, scripts?: { test?: string }, workspaces?: unknown }} PackageJson
 * @typedef {{ env: Record<string, string>, args: string[] }} NodeTestCommand
 * @typedef {{ runner: string | null, testFiles: number | null, coverage: Coverage, typecheck: Typecheck }} LanguagePart one language, measured
 */

// ── Repository facts: which languages, runner and test files ──
const JS_SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const JS_TEST = /(^|\/)__tests__\/.+\.(ts|tsx|js|jsx|mjs|cjs)$|\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/;
const PY_SOURCE = /\.py$/;
const PY_TEST = /(^|\/)test_[^/]*\.py$|_test\.py$/;

/** The same rules MergeGrade's analyzer uses: a unit runner wins over an e2e one. @param {PackageJson} pkg */
export function detectRunner(pkg) {
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
  const script = String((pkg.scripts && pkg.scripts.test) || "");
  const uses = (name, inScript) => name in deps || inScript.test(script);
  if (uses("vitest", /\bvitest\b/)) return "vitest";
  if (uses("jest", /\bjest\b/)) return "jest";
  if (NODE_TEST.test(script)) return "node:test";
  if (/\bbun\s+test\b/.test(script)) return "bun";
  if (uses("mocha", /\bmocha\b/)) return "mocha";
  if (uses("@playwright/test", /\bplaywright\b/) || uses("cypress", /\bcypress\b/)) return "e2e";
  return null;
}

/** Tracked files by kind, outside dependencies and dot-directories. @param {string[] | null} files */
export function fileFacts(files) {
  if (files === null) return null;
  const kept = files.filter((f) => !SKIPPED_DIR.test(f));
  const count = (re) => kept.filter((f) => re.test(f)).length;
  const jsTests = count(JS_TEST);
  const pyTests = count(PY_TEST);
  return { jsTests, pyTests, jsSources: count(JS_SOURCE) - jsTests, pySources: count(PY_SOURCE) - pyTests };
}

/** Whether the repository is a Python project: Python files, or a Python manifest. @param {System} sys */
function isPython(sys, facts) {
  if (facts && facts.pySources + facts.pyTests > 0) return true;
  return ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"].some((f) => sys.exists(f));
}

/** A JSON file's object, else null; each field is still checked where it is read. @param {System} sys @param {string} file */
function jsonObject(sys, file) {
  const value = sys.readJson(file);
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

/** A percentage from a count, to two decimals. @param {Count | null | undefined} c */
const pct = (c) => (c && c.total > 0 ? Math.round((10000 * c.covered) / c.total) / 100 : null);

// ── JavaScript and TypeScript: vitest, jest or node:test, and tsc ──
const COVERAGE_DIR = ".mergegrade-coverage";
/** A file, not a folder: node --test does not create the folder its reporter writes to. */
const NODE_COVERAGE = ".mergegrade-coverage-node.info";
/** Test helpers live next to the tests; like test files, they are not counted as covered code. */
const TEST_DIR = /(^|\/)(test|tests|__tests__|__mocks__)\//;
/** The same `node --test` the runner detection looks for. */
const NODE_TEST = /\bnode\s+(--[\w-]+\s+)*--test\b/;
const REPORTER_OPTION = /^--test-reporter(-destination)?(=|$)/;

/** Coverage from vitest's or jest's json-summary report. A run that covered nothing reports
 *  "Unknown" instead of a number; a run that died (timeout, missing binary) is "failed".
 *  @param {JsonSummary} summary @param {CommandResult} result @returns {Coverage} */
export function coverageFromSummary(summary, result) {
  const total = summary && summary.total;
  if (!total || typeof total.lines?.total !== "number" || !total.lines.total) return { status: result.error || result.status === null ? "failed" : "no_report" };
  const branches = total.branches && total.branches.total ? { covered: total.branches.covered, total: total.branches.total } : null;
  return { status: "ok", lines: { covered: total.lines.covered, total: total.lines.total }, branches };
}

/** A report path relative to the checkout, or null when it is outside. @param {string} file @param {string} root */
function inCheckout(file, root) {
  const rel = root && file.startsWith(root + "/") ? file.slice(root.length + 1) : file;
  return rel.startsWith("/") || rel.startsWith("../") ? null : rel;
}

/**
 * Coverage from node:test's lcov report, counting the repository's own code only: test files,
 * test folders, dependencies and files outside the checkout are left out, as vitest, jest and
 * coverage.py leave them out.
 * @param {string | null} lcov @param {CommandResult} result the node --test run @param {string} [root] @returns {Coverage}
 */
export function coverageFromLcov(lcov, result, root = "") {
  const lines = { covered: 0, total: 0 };
  const branches = { covered: 0, total: 0 };
  for (const record of String(lcov || "").split("end_of_record")) {
    const field = (key) => Number((record.match(new RegExp("^" + key + ":(\\d+)", "m")) || [])[1]) || 0;
    const file = inCheckout(((record.match(/^SF:(.+)$/m) || [])[1] || "").trim(), root);
    if (!file || SKIPPED_DIR.test(file) || JS_TEST.test(file) || TEST_DIR.test(file)) continue;
    lines.covered += field("LH");
    lines.total += field("LF");
    branches.covered += field("BRH");
    branches.total += field("BRF");
  }
  if (!lines.total) return { status: result.error || result.status === null ? "failed" : "no_report" };
  return { status: "ok", lines, branches: branches.total ? branches : null };
}

/**
 * The `node --test` command in the test script, to run again with coverage: the environment
 * set in front of it, and node's options and test files. Reporter options are dropped, since
 * the run sets its own. Shell quoting is undone word by word; globs are left for node (22+)
 * to expand. null without a `node --test` command.
 * @param {string} script
 * @returns {NodeTestCommand | null}
 */
export function nodeTestCommand(script) {
  const part = script.split(/&&|\|\||[;|]/).find((p) => NODE_TEST.test(p));
  if (!part) return null;
  const words = part.trim().split(/\s+/).map((w) => w.replace(/^(['"])(.*)\1$/, "$2"));
  const at = words.indexOf("node");
  const env = Object.fromEntries(words.slice(0, at).filter((w) => /^\w+=/.test(w)).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]));
  const args = [];
  for (let i = at + 1; i < words.length; i++) {
    if (!REPORTER_OPTION.test(words[i])) args.push(words[i]);
    else if (!words[i].includes("=")) i++; // `--test-reporter spec`: skip the value too
  }
  return { env, args };
}

/** vitest measures coverage through a provider package; without one, add the provider that
 *  matches the installed vitest, for this run only. @param {System} sys */
function ensureVitestCoverage(sys) {
  if (sys.exists("node_modules/@vitest/coverage-v8") || sys.exists("node_modules/@vitest/coverage-istanbul")) return;
  const vitest = jsonObject(sys, "node_modules/vitest/package.json");
  if (!vitest || !vitest.version) return;
  const spec = "@vitest/coverage-v8@" + vitest.version;
  if (sys.exists("pnpm-lock.yaml")) sys.run("pnpm", ["add", "-D", ...(sys.exists("pnpm-workspace.yaml") ? ["-w"] : []), spec], COVERAGE_TIMEOUT_MS);
  else if (sys.exists("yarn.lock")) sys.run("yarn", ["add", "-D", spec], COVERAGE_TIMEOUT_MS);
  else sys.run("npm", ["install", "--no-save", "--no-audit", "--no-fund", spec], COVERAGE_TIMEOUT_MS);
}

/** @param {System} sys @param {"vitest" | "jest"} runner */
function coverageCommand(sys, runner) {
  if (runner === "jest") return ["--no-install", "jest", "--ci", "--coverage", "--coverageReporters=json-summary", "--coverageDirectory=" + COVERAGE_DIR];
  ensureVitestCoverage(sys);
  const options = ["enabled=true", "reporter=json-summary", "reportsDirectory=" + COVERAGE_DIR, "reportOnFailure=true"];
  return ["--no-install", "vitest", "run", ...options.map((o) => "--coverage." + o)];
}

/** The test script's `node --test` with node's built-in coverage, reported as lcov to a file
 *  and as spec to the log. @param {System} sys @returns {Coverage} */
function nodeTestCoverage(sys) {
  const pkg = jsonObject(sys, "package.json") || {};
  const command = nodeTestCommand(String((pkg.scripts && pkg.scripts.test) || ""));
  if (!command) return { status: "unsupported_runner" };
  sys.removeDir(NODE_COVERAGE);
  const reporters = ["--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=lcov", "--test-reporter-destination=" + NODE_COVERAGE];
  const result = sys.run("node", ["--experimental-test-coverage", ...reporters, ...command.args], COVERAGE_TIMEOUT_MS, command.env);
  return { ...coverageFromLcov(sys.readText(NODE_COVERAGE), result, sys.root), passed: result.status === 0 };
}

/** vitest's browser mode runs tests in a Playwright browser, which a fresh runner does not
 *  have; install it first, as the project's own CI would. @param {System} sys */
function ensureVitestBrowser(sys) {
  const browser = ["@vitest/browser-playwright", "@vitest/browser"].some((p) => sys.exists("node_modules/" + p));
  if (browser && sys.exists("node_modules/playwright")) sys.run("npx", ["--no-install", "playwright", "install", "--with-deps", "chromium"], COVERAGE_TIMEOUT_MS);
}

/** Whether vitest or jest ran at least one test, from its summary line ("Tests  3 passed",
 *  "Tests:       1 failed, 2 passed"). A runner that never started (missing browser, config
 *  error) says nothing about the project's tests. @param {CommandResult} result */
export const ranJsTests = (result) => /^\s*Tests:?\s+.*\b\d+ (passed|failed)\b/m.test(stripColor(result.stdout + "\n" + (result.stderr || "")));

/** Output without terminal colour codes: vitest colours its summary even in CI logs. */
const stripColor = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

/** Root files that make one vitest run cover every workspace package with its own settings. */
const WORKSPACE_FILES = ["vitest.workspace.ts", "vitest.workspace.js", "vitest.workspace.mjs", "vitest.workspace.json"];
/** Root vitest or jest configs, which do the same when they list `projects`. */
const ROOT_CONFIGS = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs", "jest.config.js", "jest.config.ts", "jest.config.mjs", "jest.config.cjs"];

/** The workspace globs in package.json: npm's array, or yarn's `{ packages }`. @param {PackageJson} pkg @returns {unknown[]} */
function workspaceGlobs(pkg) {
  const w = pkg.workspaces;
  if (Array.isArray(w)) return w;
  return w && typeof w === "object" && Array.isArray(w.packages) ? w.packages : [];
}

/** Whether the package is a workspace root (npm, yarn or pnpm) whose packages each bring
 *  their own test settings and need building first. One run at the root then tests every
 *  package without its settings and measures nothing true (D-140). A root setting that lists
 *  the packages as projects is the exception. @param {System} sys @param {PackageJson} pkg */
export function untestedWorkspaces(sys, pkg) {
  if (!workspaceGlobs(pkg).length && !sys.exists("pnpm-workspace.yaml")) return false;
  if (WORKSPACE_FILES.some((f) => sys.exists(f))) return false;
  return !ROOT_CONFIGS.some((f) => /\bprojects\b/.test(sys.readText(f) || ""));
}

/** @param {System} sys @param {string | null} runner @param {number} tests @returns {Coverage} */
export function jsCoverage(sys, runner, tests) {
  if (tests === 0) return { status: "no_tests" };
  if (!runner) return { status: "no_runner" };
  if (runner === "node:test") return nodeTestCoverage(sys);
  if (runner !== "vitest" && runner !== "jest") return { status: "unsupported_runner" };
  if (untestedWorkspaces(sys, jsonObject(sys, "package.json") || {})) return { status: "workspaces" };
  sys.removeDir(COVERAGE_DIR);
  if (runner === "vitest") ensureVitestBrowser(sys);
  const result = sys.run("npx", coverageCommand(sys, runner), COVERAGE_TIMEOUT_MS);
  const coverage = coverageFromSummary(jsonObject(sys, COVERAGE_DIR + "/coverage-summary.json"), result);
  if (result.status === 0) return { ...coverage, passed: true };
  return ranJsTests(result) ? { ...coverage, passed: false } : { status: "failed", passed: null };
}

/** The tsc result: TS error codes counted from its output. @param {CommandResult} result @returns {Typecheck} */
export function typecheckFromResult(result) {
  if (result.error || result.status === null) return { tool: "tsc", status: "error", errors: null };
  if (result.status === 0) return { tool: "tsc", status: "passed", errors: 0 };
  const errors = (String(result.stdout).match(/error TS\d+/g) || []).length;
  return errors ? { tool: "tsc", status: "failed", errors } : { tool: "tsc", status: "error", errors: null };
}

/** tsc from the project's own TypeScript when installed, else TypeScript 5 from npm. @param {System} sys @returns {Typecheck} */
export function typecheck(sys) {
  const config = sys.exists("tsconfig.json") ? "tsconfig.json" : sys.exists("jsconfig.json") ? "jsconfig.json" : null;
  if (!config) return { tool: "tsc", status: "no_config", errors: null };
  const local = "node_modules/typescript/bin/tsc";
  const result = sys.exists(local)
    ? sys.run("node", [local, "--noEmit", "-p", config], TYPECHECK_TIMEOUT_MS)
    : sys.run("npx", ["-y", "-p", "typescript@5", "tsc", "--noEmit", "-p", config], TYPECHECK_TIMEOUT_MS);
  return typecheckFromResult(result);
}

// ── Python: pytest under coverage.py, and pyright ──
const PY_COVERAGE = ".mergegrade-coverage-py.json";
/** Left out of Python coverage when the project has no coverage settings of its own. */
const PY_OMIT = "*/tests/*,*/test_*.py,*_test.py,*/conftest.py,.venv/*,venv/*";
const INSTALL_TIMEOUT_MS = 3 * 60 * 1000;

/** Coverage from coverage.py's JSON report. pytest exits 5 when it collected no tests.
 *  @param {PyReport} report @param {CommandResult} result the pytest run @returns {Coverage} */
export function coverageFromPython(report, result) {
  if (result.status === 5) return { status: "no_tests" };
  // pytest 2-4 (collection errors, internal or usage error): no test ran, so the lines that
  // imports alone touched are no coverage.
  if (result.status !== null && result.status >= 2 && result.status <= 4) return { status: "failed" };
  const t = report && report.totals;
  if (!t || typeof t.num_statements !== "number" || !t.num_statements) return { status: result.error || result.status === null ? "failed" : "no_report" };
  const branches = t.num_branches ? { covered: t.covered_branches, total: t.num_branches } : null;
  return { status: "ok", lines: { covered: t.covered_lines, total: t.num_statements }, branches };
}

/** The project's virtual environment (uv, Poetry and Pipenv put it in .venv), else the
 *  Python actions/setup-python installed. @param {System} sys */
const pythonOf = (sys) => (sys.exists(".venv/bin/python") ? ".venv/bin/python" : "python");

/** Makes `module` importable in the project's Python, for this run only: pip, or uv for a
 *  uv environment, which has no pip. @param {System} sys @param {string} py */
function ensurePythonModule(sys, py, module) {
  if (sys.run(py, ["-c", "import " + module], INSTALL_TIMEOUT_MS).status === 0) return;
  if (sys.run(py, ["-m", "pip", "install", "--quiet", module], INSTALL_TIMEOUT_MS).status === 0) return;
  sys.run("uv", ["pip", "install", "--quiet", "--python", py, module], INSTALL_TIMEOUT_MS);
}

/** Whether the project configures coverage.py itself; then its settings decide what counts. @param {System} sys */
function hasCoverageConfig(sys) {
  if (sys.exists(".coveragerc")) return true;
  const mentions = (file, marker) => (sys.readText(file) || "").includes(marker);
  return mentions("pyproject.toml", "[tool.coverage") || mentions("setup.cfg", "[coverage:") || mentions("tox.ini", "[coverage:");
}

/** tox.ini and the Makefile, where a Python project writes its own test command. @param {System} sys */
const testCommandsText = (sys) => ["tox.ini", "Makefile"].map((f) => sys.readText(f) || "").join("\n");

/** The test labels the project's own `django test` command passes (tox's `{posargs:tests}`
 *  counts as its default), so the run finds the same tests and not an example app's.
 *  @param {string} text tox.ini and Makefile @returns {string[]} */
export function djangoTestLabels(text) {
  const command = /(?:django[- ]?(?:admin )?test|manage\.py test)\b([^\n]*)/.exec(text);
  const words = command ? command[1].trim().split(/\s+/) : [];
  return words.map((w) => w.replace(/^\{posargs:([^}]*)\}$/, "$1")).filter((w) => /^[\w.\/]+$/.test(w));
}

/** The settings module of a project whose own test command is Django's runner (`django test`,
 *  `manage.py test` or `runtests.py`, in tox.ini or a Makefile), which pytest without
 *  pytest-django cannot run; null otherwise. @param {System} sys */
export function djangoTestSettings(sys) {
  const text = testCommandsText(sys);
  if (!/django[- ]?(admin )?test|manage\.py test|runtests\.py/.test(text)) return null;
  const found = /DJANGO_SETTINGS_MODULE\s*[=:]\s*["']?([\w.]+)/.exec(text);
  return found ? found[1] : null;
}

/** Whether Django's runner or zope.testrunner got as far as running tests: "Ran N tests"
 *  (zope: per layer, and "Total: N tests" across layers). A setup error (a missing app, bad
 *  settings, a missing layer) exits 1 like failing tests do, with imports alone counted as
 *  covered. @param {CommandResult} result */
export const ranUnittests = (result) => /\b(Ran|Total:) [1-9]\d* tests?\b/.test(result.stdout + "\n" + (result.stderr || ""));

/** The zope.testrunner options of a project whose own test command is `zope-testrunner`
 *  (Plone, Zope): its test path and packages, with Robot Framework layers left out, since
 *  they need a browser. pytest cannot run these tests: they depend on the runner's layers
 *  and `test_suite()` doctests. null without such a command. @param {string} text tox.ini and Makefile */
export function zopeTestArgs(text) {
  const command = /zope-testrunner\b([^\n]*)/.exec(text);
  if (!command) return null;
  const words = command[1].trim().split(/\s+/);
  const args = [];
  const option = { "--test-path": "--test-path", "-s": "--package", "--package": "--package" };
  for (let i = 0; i < words.length; i++) {
    const [flag, inline] = words[i].split("=");
    if (!option[flag]) continue;
    const value = ((inline ?? words[++i]) || "").replace(/^\{toxinidir\}\/?/, "") || ".";
    if (/^[\w.\/-]+$/.test(value)) args.push(option[flag] + "=" + value);
  }
  return [...args, "--layer=!(?i)robot"];
}

/** How the project's Python tests run: zope.testrunner or Django's runner when the project's
 *  own command uses them, else pytest. `ran` tells a run that reached the tests from one that
 *  stopped while starting up. @param {System} sys */
function pythonRunner(sys) {
  const zope = zopeTestArgs(testCommandsText(sys));
  if (zope) return { name: "zope.testrunner", needs: "zope.testrunner", args: ["-m", "zope.testrunner", ...zope], env: undefined, ran: ranUnittests };
  const settings = djangoTestSettings(sys);
  if (!settings) return { name: "pytest", needs: "pytest", args: ["-m", "pytest"], env: undefined, ran: () => true };
  const args = ["-m", "django", "test", ...djangoTestLabels(testCommandsText(sys))];
  return { name: "django", needs: null, args, env: { DJANGO_SETTINGS_MODULE: settings }, ran: ranUnittests };
}

/** The project's Python tests under coverage.py with branch coverage. Unittest-style tests run under pytest too.
 * The report ignores files the tests generated and removed (`-i`), which have no source left.
 * @param {System} sys @param {number} tests @returns {Coverage} */
export function pythonCoverage(sys, tests) {
  if (tests === 0) return { status: "no_tests" };
  const py = pythonOf(sys);
  const runner = pythonRunner(sys);
  if (runner.needs) ensurePythonModule(sys, py, runner.needs);
  ensurePythonModule(sys, py, "coverage");
  const scope = hasCoverageConfig(sys) ? [] : ["--source=.", "--omit=" + PY_OMIT];
  const result = sys.run(py, ["-m", "coverage", "run", "--branch", ...scope, ...runner.args], COVERAGE_TIMEOUT_MS, runner.env);
  sys.run(py, ["-m", "coverage", "json", "-i", "-o", PY_COVERAGE], COVERAGE_TIMEOUT_MS);
  const coverage = runner.ran(result) ? coverageFromPython(jsonObject(sys, PY_COVERAGE), result) : { status: "failed" };
  return { ...coverage, passed: result.status === 0 };
}

/** pyright --outputjson: exit 0 clean, 1 with errors, anything else did not run. @param {CommandResult} result @returns {Typecheck} */
export function typecheckFromPyright(result) {
  if (result.error || (result.status !== 0 && result.status !== 1)) return { tool: "pyright", status: "error", errors: null };
  let errors = null;
  try {
    errors = JSON.parse(result.stdout).summary.errorCount;
  } catch {
    // No JSON: pyright did not get as far as checking.
  }
  if (typeof errors !== "number") return { tool: "pyright", status: "error", errors: null };
  return errors === 0 ? { tool: "pyright", status: "passed", errors: 0 } : { tool: "pyright", status: "failed", errors };
}

/** pyright with the project's own settings, against the project's Python. @param {System} sys @returns {Typecheck} */
export function pyright(sys) {
  // Like tsc without a tsconfig: with no settings of its own, pyright checks every file, tests
  // and examples too, against no stubs, and its count says little about the project.
  if (!sys.exists("pyrightconfig.json") && !(sys.readText("pyproject.toml") || "").includes("[tool.pyright")) return { tool: "pyright", status: "no_config", errors: null };
  const py = pythonOf(sys);
  const args = ["-y", "pyright@1", "--outputjson", ...(py === "python" ? [] : ["--pythonpath", py])];
  return typecheckFromPyright(sys.run("npx", args, TYPECHECK_TIMEOUT_MS));
}

// ── One result for the repository ──
/** Problems in the order they are reported when no language could be measured. */
const PROBLEMS = ["failed", "workspaces", "no_report", "unsupported_runner", "no_runner", "no_tests"];
/** A language whose tests exist but whose run broke or could not be measured: the others'
 *  numbers alone would read as the whole repository's, so none are reported. */
const BROKEN = ["failed", "workspaces", "no_report"];

/**
 * One coverage for the repository: the measured languages' counts added together. When none
 * was measured, or one language's run broke, the first problem in PROBLEMS order, and no
 * verdict on the tests.
 * @param {Coverage[]} parts
 */
export function combineCoverage(parts) {
  const ok = parts.filter((p) => p.status === "ok");
  const ran = parts.filter((p) => typeof p.passed === "boolean");
  const broken = parts.some((p) => BROKEN.includes(p.status));
  const testsPassed = ran.some((p) => p.passed === false) ? false : ran.length && !broken ? true : null;
  if (!ok.length || broken) return { coverage: { status: PROBLEMS.find((s) => parts.some((p) => p.status === s)) || "no_tests" }, testsPassed };
  const add = (key) => {
    const counts = ok.map((p) => p[key]).filter(Boolean);
    return counts.length ? counts.reduce((a, c) => ({ covered: a.covered + c.covered, total: a.total + c.total }), { covered: 0, total: 0 }) : null;
  };
  return { coverage: { status: "ok", lines: pct(add("lines")), branches: pct(add("branches")) }, testsPassed };
}

/** One typecheck for the repository. A tool without a config does not count when another
 *  ran; errors add up across tools. @param {Typecheck[]} parts */
export function combineTypecheck(parts) {
  const ran = parts.filter((p) => p.status !== "no_config");
  if (!ran.length) return { tool: parts.map((p) => p.tool).join("+") || null, status: "no_config", errors: null };
  const tool = ran.map((p) => p.tool).join("+");
  const failed = ran.filter((p) => p.status === "failed");
  if (failed.length) return { tool, status: "failed", errors: failed.reduce((n, p) => n + (p.errors || 0), 0) };
  if (ran.some((p) => p.status === "error")) return { tool, status: "error", errors: null };
  return { tool, status: "passed", errors: 0 };
}

/** Each language the repository has, measured in the order the workflow runs them: TypeScript
 *  and JavaScript, Python, then Java when measure-java.mjs is there. @param {System} sys @param {ReturnType<typeof fileFacts>} facts
 *  @param {((sys: System) => LanguagePart | null) | null} measureJava @returns {LanguagePart[]} */
function languageParts(sys, facts, measureJava) {
  const parts = [];
  if (sys.exists("package.json") || (facts !== null && facts.jsSources + facts.jsTests > 0)) {
    const runner = detectRunner(jsonObject(sys, "package.json") || {});
    parts.push({ runner, testFiles: facts && facts.jsTests, coverage: jsCoverage(sys, runner, facts ? facts.jsTests : 1), typecheck: typecheck(sys) });
  }
  if (isPython(sys, facts)) parts.push({ runner: pythonRunner(sys).name, testFiles: facts && facts.pyTests, coverage: pythonCoverage(sys, facts ? facts.pyTests : 1), typecheck: pyright(sys) });
  const java = measureJava ? measureJava(sys) : null;
  return java ? [...parts, java] : parts;
}

/** The result the upload step sends. @param {System} sys @param {((sys: System) => LanguagePart | null) | null} [measureJava] measure-java.mjs's, when setup committed it */
export function measure(sys, measureJava = null) {
  const facts = fileFacts(sys.trackedFiles());
  const parts = languageParts(sys, facts, measureJava);
  const pr = Number(sys.env.PR_NUMBER);
  return {
    version: VERSION,
    sha: sys.env.HEAD_SHA || undefined,
    pr: Number.isInteger(pr) && pr > 0 ? pr : null,
    install: sys.env.INSTALL_OUTCOME || null,
    pythonInstall: sys.env.PY_INSTALL_OUTCOME || null,
    runner: parts.map((p) => p.runner).filter(Boolean).join("+") || null,
    testFiles: facts === null ? null : parts.reduce((n, p) => n + (p.testFiles || 0), 0),
    ...combineCoverage(parts.map((p) => p.coverage)),
    typecheck: combineTypecheck(parts.map((p) => p.typecheck)),
  };
}

// ── The real system, and the entry point ──
/** @type {System} */
const realSystem = {
  readJson(file) {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null; // missing or not JSON: callers treat both as absent
    }
  },
  readText(file) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null; // missing: callers treat it as absent
    }
  },
  exists: existsSync,
  removeDir: (dir) => rmSync(dir, { recursive: true, force: true }),
  run(command, args, timeout, env) {
    // Output goes to the workflow log; only exit statuses and error counts are kept.
    console.log("$ " + [command, ...args].join(" "));
    const environment = env ? { ...process.env, ...env } : process.env;
    const result = spawnSync(command, args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], env: environment });
    process.stdout.write(result.stdout || "");
    process.stderr.write(result.stderr || "");
    return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "", error: result.error };
  },
  trackedFiles() {
    const result = spawnSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    return result.status === 0 ? result.stdout.split("\n") : null;
  },
  env: process.env,
  root: process.cwd(),
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const javaScript = new URL("./measure-java.mjs", import.meta.url);
    const java = existsSync(javaScript) ? await import(javaScript.href) : null;
    const result = measure(realSystem, java && java.measureJava);
    writeFileSync(OUT, JSON.stringify(result, null, 2) + "\n");
    console.log("MergeGrade result: " + JSON.stringify(result));
  } catch (err) {
    // Never fail the user's CI: report and leave no result, so nothing is uploaded.
    console.log("::warning::MergeGrade could not measure this commit: " + (err instanceof Error ? err.message : String(err)));
  }
}
