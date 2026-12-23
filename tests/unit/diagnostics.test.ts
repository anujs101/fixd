import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanupDir, makeTmpDir } from "../helpers.js";

const state = vi.hoisted(() => ({
  handlers: new Map<string, { stdout: string; stderr: string; code: number; delay: number }>(),
  calls: [] as string[],
}));

vi.mock("node:child_process", () => ({
  exec: (command: string, _options: object, callback: (error: Error | null, stdout: string, stderr: string) => void) => {
    state.calls.push(command);
    const handler = state.handlers.get(command) ?? { stdout: "", stderr: "", code: 0, delay: 0 };
    setTimeout(() => {
      if (handler.code === 0) {
        callback(null, handler.stdout, handler.stderr);
      } else {
        const error = new Error(`Command failed: ${command}`);
        Object.assign(error, { stdout: handler.stdout, stderr: handler.stderr, code: handler.code });
        callback(error, handler.stdout, handler.stderr);
      }
    }, handler.delay);
    return { pid: 1 };
  },
}));

import { runDiagnostics } from "../../cli/lib/diagnostics.js";

const eslintArgs = ". --ext .js,.jsx,.ts,.tsx --format json --max-warnings 0";
const eslint = `node_modules/.bin/eslint ${eslintArgs}`;

function setCommand(command: string, stdout: string, stderr = "", code = 0, delay = 0): void {
  state.handlers.set(command, { stdout, stderr, code, delay });
}

describe("diagnostics engine", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    state.handlers.clear();
    state.calls.length = 0;
  });

  afterEach(() => cleanupDir(tmpDir));

  test("TypeScript configs are owned by the plugin checker", async () => {
    writeFileSync(join(tmpDir, "tsconfig.json"), "{}");
    writeFileSync(join(tmpDir, "tsconfig.base.json"), "{}");
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ status: "not-applicable" }]);
    expect(state.calls).toEqual([]);
  });

  test("Python manifests select only the linters they configure", async () => {
    writeFileSync(join(tmpDir, "pyproject.toml"), "[project]\nname = 'fixture'\n");
    writeFileSync(join(tmpDir, "tox.ini"), "[testenv]\ncommands = python -m unittest\n");
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ status: "not-applicable" }]);
    expect(state.calls).toEqual([]);

    writeFileSync(join(tmpDir, "mypy.ini"), "[mypy]\n");
    writeFileSync(join(tmpDir, "tox.ini"), "[flake8]\nmax-line-length = 100\n");
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ stack: "Python (mypy)" }, { stack: "Python (flake8)" }]);
  });

  test(".eslintrc.json includes ESLint checker", async () => {
    writeFileSync(join(tmpDir, ".eslintrc.json"), "{}", "utf-8");
    setCommand(eslint, "[]");
    expect(await runDiagnostics(tmpDir)).toMatchObject([
      { stack: "JavaScript (ESLint)", checker: eslint, passed: true, errors: [] },
    ]);
  });

  test("Cargo.toml includes Rust checker", async () => {
    writeFileSync(join(tmpDir, "Cargo.toml"), "[package]\n", "utf-8");
    setCommand("cargo check 2>&1", "", "", 0);
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ stack: "Rust", checker: "cargo check 2>&1", passed: true, errors: [] }]);
  });

  test("go.mod includes Go checker", async () => {
    writeFileSync(join(tmpDir, "go.mod"), "module x\n", "utf-8");
    setCommand("go vet ./...", "", "", 0);
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ stack: "Go", checker: "go vet ./...", passed: true, errors: [] }]);
  });

  test("no indicator files returns skipped unknown result", async () => {
    const result = await runDiagnostics(tmpDir);
    expect(result).toEqual([{
      checker: "none",
      status: "not-applicable",
      stack: "Unknown",
      passed: true,
      errors: [],
      warnings: [],
      skipped: true,
      skipReason: "No recognised stack indicators found (no linter config, Cargo.toml, go.mod, etc.)",
      durationMs: expect.any(Number),
    }]);
  });

  test("parses ESLint JSON errors, warnings, and parser failures", async () => {
    writeFileSync(join(tmpDir, "eslint.config.js"), "export default [];");
    setCommand(eslint, JSON.stringify([
      {
        filePath: join(tmpDir, "src", "foo.ts"),
        messages: [
          { severity: 2, ruleId: "no-undef", line: 5, column: 3, message: "'x' is not defined." },
          { severity: 1, ruleId: "no-console", line: 6, column: 1, message: "Unexpected console statement." },
        ],
      },
      {
        filePath: join(tmpDir, "src", "bad.ts"),
        messages: [{ severity: 2, fatal: true, ruleId: null, line: 1, column: 5, message: "Parsing error: Unexpected token" }],
      },
    ]), "", 1);
    expect(await runDiagnostics(tmpDir)).toMatchObject([{
      passed: false, status: "failed",
      errors: [
        { file: join("src", "foo.ts"), line: 5, col: 3, severity: "error", code: "no-undef", message: "'x' is not defined." },
        { file: join("src", "bad.ts"), line: 1, col: 5, severity: "error", code: undefined, message: "Parsing error: Unexpected token" },
      ],
      warnings: [{ file: join("src", "foo.ts"), line: 6, col: 1, severity: "warning", code: "no-console" }],
    }]);
  });

  test("uses the JSON formatter on the no-install fallback", async () => {
    writeFileSync(join(tmpDir, ".eslintrc.json"), "{}");
    const fallback = `npx --no eslint ${eslintArgs}`;
    setCommand(eslint, "", "command not found", 127);
    setCommand(`eslint ${eslintArgs}`, "", "command not found", 127);
    setCommand(fallback, "[]");
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ passed: true, status: "passed" }]);
    expect(state.calls).toEqual([eslint, `eslint ${eslintArgs}`, fallback]);
  });

  test("discovers CommonJS flat config and uses an ESLint already on PATH", async () => {
    writeFileSync(join(tmpDir, "eslint.config.cjs"), "module.exports = [];", "utf-8");
    const installed = `eslint ${eslintArgs}`;
    setCommand(eslint, "", "command not found", 127);
    setCommand(installed, "[]");
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ passed: true, status: "passed" }]);
    expect(state.calls).toEqual([eslint, installed]);
  });

  test("keeps ESLint execution failures distinct from lint findings", async () => {
    writeFileSync(join(tmpDir, "eslint.config.js"), "export default [];");
    setCommand(eslint, "", "ESLint could not load the config", 2);
    expect(await runDiagnostics(tmpDir)).toMatchObject([{ passed: false, status: "error", errors: [], warnings: [] }]);
  });

  test("parses Rust cargo check output", async () => {
    writeFileSync(join(tmpDir, "Cargo.toml"), "[package]\n", "utf-8");
    setCommand("cargo check 2>&1", "", "error[E0308]: mismatched types\n --> src/main.rs:10:5", 1);
    const error = (await runDiagnostics(tmpDir))[0].errors[0];
    expect(error).toMatchObject({ file: "src/main.rs", line: 10, col: 5, code: "E0308" });
  });

  test("independent legacy checkers run concurrently and report their own outcomes", async () => {
    writeFileSync(join(tmpDir, "go.mod"), "module x\n");
    writeFileSync(join(tmpDir, "Cargo.toml"), "[package]\n");
    setCommand("go vet ./...", "", "tool failed", 2, 50);
    setCommand("cargo check 2>&1", "", "", 0, 50);
    const pending = runDiagnostics(tmpDir);
    expect(state.calls).toEqual(["cargo check 2>&1", "go vet ./..."]);
    expect(await pending).toMatchObject([
      { stack: "Rust", passed: true, errors: [] },
      { stack: "Go", passed: false, status: "error", errors: [] },
    ]);
  });
});
