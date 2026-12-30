import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runDiagnostics } from "../../cli/lib/diagnostics.js";
import { collectRepairContext } from "../../cli/lib/doctor-phases/repair-context.js";
import { runSemanticChecks, withDiscoveredChecks } from "../../cli/lib/semantic-checks.js";
import { normalizeChecks } from "../../cli/lib/verification.js";

vi.mock("../../cli/lib/endpoints.js", () => ({ loadConfig: async () => ({ endpoints: [] }) }));

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), "fixd-project-tests-"))); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function files(contents: Record<string, string>) {
    for (const [file, text] of Object.entries(contents)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), text);
    }
}

async function runTests() {
    let description = "";
    const checks = await withDiscoveredChecks(root, async text => { description = text; return true; }, () => runSemanticChecks(root));
    return { description, checks, statuses: Object.fromEntries(checks.map(check => [check.id.replace("semantic:", ""), check.status])) };
}

async function fakeTool(name: string, script: string) {
    await files({ [`bin/${name}`]: `#!/bin/sh\n${script}\n` });
    await chmod(path.join(root, "bin", name), 0o755);
    vi.stubEnv("PATH", [path.join(root, "bin"), process.env.PATH].join(path.delimiter));
}

const installed = (command: string, ...args: string[]) => {
    try { execFileSync(command, args, { stdio: "ignore" }); return true; } catch { return false; }
};

describe("Go", () => {
    const module = { "go.mod": "module example.com/x\n\ngo 1.21\n" };

    test("go receives its cache locations without the rest of the user's environment", async () => {
        vi.stubEnv("EXAMPLE_API_KEY", "fixture-secret");
        await fakeTool("go", 'env > "$PWD/env.txt"; [ -n "$GOCACHE" ] && [ -n "$GOPATH" ]');
        await files(module);
        expect((await runTests()).statuses).toEqual({ "go-test": "passed" });
        const names = execFileSync("cut", ["-d=", "-f1", path.join(root, "env.txt")], { encoding: "utf8" }).split("\n");
        expect(names).not.toContain("HOME");
        expect(names).not.toContain("EXAMPLE_API_KEY");
    });

    test.skipIf(!installed("go", "version"))("a healthy module passes and a type error is located", async () => {
        await files({ ...module, "sum.go": "package x\n\nfunc Sum(a, b int) int { return a + b }\n",
            "sum_test.go": 'package x\n\nimport "testing"\n\nfunc TestSum(t *testing.T) {\n\tif Sum(1, 2) != 3 {\n\t\tt.Fatal("bad")\n\t}\n}\n' });
        expect((await runTests()).statuses).toEqual({ "go-test": "passed" });
        expect(await runDiagnostics(root)).toMatchObject([{ stack: "Go", status: "passed" }]);
        await files({ "sum.go": 'package x\n\nfunc Sum(a, b int) int { return "a" }\n' });
        expect((await runTests()).statuses).toEqual({ "go-test": "failed" });
        expect(await runDiagnostics(root)).toMatchObject([{ stack: "Go", status: "failed", errors: [{ file: "sum.go", line: 3 }] }]);
    });
});

describe("Python", () => {
    const add = (operator: string) => ({ "app.py": `def add(a, b):\n    return a ${operator} b\n` });
    const unittest = "import unittest\nfrom app import add\n\nclass AddTest(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n";

    test.each([
        ["a tests folder", { "tests/test_app.py": unittest }, "python-unittest:tests"],
        ["a tests package", { "tests/__init__.py": "", "tests/test_app.py": unittest }, "python-unittest"],
        ["a test beside the code", { "test_app.py": unittest }, "python-unittest"],
    ])("unittest cases in %s run without extra configuration", async (_name, tests, id) => {
        await files({ ...tests, ...add("+") });
        expect((await runTests()).statuses).toEqual({ [id]: "passed" });
        await files(add("-"));
        const { checks, statuses } = await runTests();
        expect(statuses).toEqual({ [id]: "failed" });
        expect(checks[0].diagnostics[0].raw).toContain("AssertionError: -1 != 3");
    });

    test("a misspelled import is reported by the tests that load it", async () => {
        await files({ "tests/test_app.py": unittest, "app.py": "import jsno\n\ndef add(a, b):\n    return a + b\n" });
        const { checks, statuses } = await runTests();
        expect(statuses).toEqual({ "python-unittest:tests": "failed" });
        expect(checks[0].diagnostics[0].raw).toContain("No module named 'jsno'");
    });

    test.each([
        ["configuration", { "pyproject.toml": "[tool.pytest.ini_options]\ntestpaths = ['tests']\n", "tests/test_app.py": unittest }],
        ["plain test functions", { "tests/test_app.py": "from app import add\n\ndef test_add():\n    assert add(1, 2) == 3\n" }],
    ])("pytest is chosen from %s", async (_name, tests) => {
        await files({ ...tests, ...add("+") });
        await fakeTool("python3", 'echo "$*"; exit 1');
        const { checks, description } = await runTests();
        expect(description).toContain('"-m","pytest"');
        expect(checks).toMatchObject([{ id: "semantic:python-pytest", status: "failed" }]);
    });

    test.each([
        ["pytest is not installed", 'echo "/usr/bin/python3: No module named pytest" >&2; exit 1'],
        ["pytest collects nothing", 'echo "no tests ran in 0.01s"; exit 5'],
    ])("%s, which is not a failing test", async (_name, script) => {
        await files({ "pytest.ini": "[pytest]\n", "tests/test_app.py": "def test_x(): pass\n" });
        await fakeTool("python3", script);
        expect((await runTests()).checks).toMatchObject([{ status: "unavailable", reason: expect.stringContaining("pytest"), diagnostics: [] }]);
    });

    test("a unittest run that finds no tests does not count as passing", async () => {
        await files({ "tests/test_app.py": unittest, ...add("+") });
        await fakeTool("python3", 'echo "Ran 0 tests in 0.000s" >&2; echo OK >&2');
        expect((await runTests()).checks).toMatchObject([{ status: "unavailable" }]);
    });

    test("the project's virtual environment runs its tests", async () => {
        await files({ "tests/test_app.py": unittest, ".venv/bin/python": '#!/bin/sh\necho "$0"\nexit 1\n' });
        await chmod(path.join(root, ".venv/bin/python"), 0o755);
        const { checks, description } = await runTests();
        expect(description).toContain(path.join(root, ".venv/bin/python"));
        expect(checks[0].diagnostics[0].raw).toContain(".venv/bin/python");
    });

    test("source files without tests add no check", async () => {
        await files({ ...add("-"), "testing_notes.py": "x = 1\n", "docs/test_example.py": unittest });
        expect(await runTests()).toMatchObject({ checks: [], description: "" });
    });
});

describe("workspaces", () => {
    const pkg = (name: string, test?: string) => JSON.stringify({ name, version: "1.0.0", ...(test && { scripts: { test } }) });
    const passing = { "packages/a/package.json": pkg("a", "node check.cjs"), "packages/a/check.cjs": "process.exit(0)\n",
        "packages/b/package.json": pkg("b", "node check.cjs"), "packages/b/check.cjs": "process.exit(0)\n",
        "packages/c/package.json": pkg("c"), "packages/old/package.json": pkg("old", "node missing.cjs") };

    test.each([
        ["package.json", { "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*", "!packages/old"] }) }],
        ["package.json object form", { "package.json": JSON.stringify({ name: "root", workspaces: { packages: ["packages/a", "packages/b"] } }) }],
        ["pnpm-workspace.yaml", { "package.json": pkg("root"), "pnpm-workspace.yaml": 'packages:\n  - "packages/**"\n  - \'!packages/old\'\n' }],
    ])("packages listed in %s run their own tests", async (_name, manifest) => {
        await files({ ...passing, ...manifest });
        expect((await runTests()).statuses).toEqual({ "package-test:packages/a": "passed", "package-test:packages/b": "passed" });
        await files({ "packages/b/check.cjs": 'require("./src/run.cjs")\n', "packages/b/src/run.cjs": 'console.error("src/run.cjs:1 broke"); process.exit(1)\n' });
        const { checks, statuses } = await runTests();
        expect(statuses).toEqual({ "package-test:packages/a": "passed", "package-test:packages/b": "failed" });
        // Paths in a package's output are relative to that package.
        expect(collectRepairContext(root, checks).join("\n")).toContain("CURRENT CONTENT OF packages/b/src/run.cjs");
    });

    test("a root test script covers the workspace", async () => {
        await files({ ...passing, "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"], scripts: { test: "node -e 0" } }) });
        expect((await runTests()).statuses).toEqual({ "package-test": "passed" });
    });

    test("packages beyond the limit are named as not covered", async () => {
        await files({ "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
            ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`packages/p${i}/package.json`, pkg(`p${i}`, "node -e 0")])) });
        const { checks, description } = await runTests();
        expect(checks).toHaveLength(8);
        expect(description).toContain("Not covered: 2 more workspace packages with tests (packages/p8, packages/p9)");
    });

    test("workspace patterns cannot leave the project", async () => {
        await files({ "package.json": JSON.stringify({ name: "root", workspaces: ["../*", "/tmp/*", "packages/../../*"] }) });
        expect((await runTests()).checks).toEqual([]);
    });

    test("a changed package script needs a new approval", async () => {
        await files({ ...passing, "package.json": JSON.stringify({ name: "root", workspaces: ["packages/a"] }) });
        await withDiscoveredChecks(root, async () => true, async () => {
            expect(await runSemanticChecks(root)).toMatchObject([{ status: "passed" }]);
            await files({ "packages/a/package.json": pkg("a", "node other.cjs") });
            expect(await runSemanticChecks(root)).toMatchObject([{ status: "unavailable" }]);
        });
    });
});

test("legacy Go output with a vet prefix keeps its location", async () => {
    await files({ "go.mod": "module x\n" });
    await fakeTool("go", 'echo "vet: ./main.go:2:23: cannot use \\"a\\" as int value" >&2; exit 1');
    const [result] = await runDiagnostics(root);
    expect(result).toMatchObject({ status: "failed", errors: [{ line: 2, col: 23 }] });
    expect(normalizeChecks(root, "legacy", [result])[0].diagnostics[0].file).toBe("main.go");
});
