import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { readProjectText } from "./project-path.js";
import { workspacePackages } from "./workspaces.js";

export type Check = {
    id: string; executable: string; args: string[]; timeoutMs: number;
    /** Project-relative directory to run in. Defaults to the project root. */
    directory?: string;
    /** Set for discovered Python tests, whose runners signal a missing or empty run like a failure. */
    framework?: "pytest" | "unittest";
    /** Set for checks from .fixd-checks.json, which carry their own time limit. */
    configured?: true;
};
export type Manifest = { checks: Check[]; fingerprint: string; uncovered?: string[] };

export const MAX_CHECKS = 8;
export const MAX_CHECK_MS = 1_800_000;

/** FIXD_CHECK_TIMEOUT_MS sets how long each discovered test command may take. */
function checkTimeout(): number {
    const configured = Number(process.env.FIXD_CHECK_TIMEOUT_MS);
    return Number.isSafeInteger(configured) && configured >= 1000 && configured <= MAX_CHECK_MS ? configured : 300_000;
}

function packageTest(root: string, directory = "") {
    const text = readProjectText(root, directory ? `${directory}/package.json` : "package.json");
    if (!text) return null;
    try {
        const manifest = JSON.parse(text);
        const test = manifest?.scripts?.test;
        const runnable = typeof test === "string" && test.trim() && !test.includes("no test specified");
        return { manager: /^(npm|pnpm|yarn|bun)@/.exec(manifest?.packageManager ?? "")?.[1], scripts: runnable ? manifest.scripts : undefined };
    } catch { return null; /* Invalid manifests are handled by the package checker. */ }
}

/** Test files directly in the project root and below its conventional test folders. */
function pythonTestFiles(root: string): string[] {
    const found: string[] = [];
    let visited = 0;
    function visit(directory: string, depth: number) {
        let entries;
        try { entries = readdirSync(path.join(root, directory), { withFileTypes: true }); }
        catch { return; }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
            if (++visited > 2000 || found.length >= 200) return;
            const file = directory ? `${directory}/${entry.name}` : entry.name;
            if (entry.isFile() && /^(?:test_.*|test|tests|.*_test)\.py$/.test(entry.name)) found.push(file);
            else if (entry.isDirectory() && !/^[._]|^node_modules$/.test(entry.name) && (directory ? depth < 4 : /^tests?$/.test(entry.name)))
                visit(file, depth + 1);
        }
    }
    visit("", 0);
    return found;
}

function pythonChecks(root: string): Check[] {
    const read = (file: string) => readProjectText(root, file) ?? "";
    const environment = [".venv", "venv"].map(name => path.join(root, name, "bin", "python")).find(file => existsSync(file));
    const check = (id: string, framework: NonNullable<Check["framework"]>, args: string[]): Check =>
        ({ id, executable: environment ?? "python3", args: ["-B", "-m", framework, ...args], timeoutMs: checkTimeout(), framework });

    const commands = `${read("tox.ini")}\n${read("Makefile")}`;
    if (/(?:\{envpython\}|\bpython3?)\s+-m\s+unittest\b/.test(commands)) return [check("python-unittest", "unittest", [])];
    const tests = pythonTestFiles(root);
    if (!tests.length) return [];
    const configured = existsSync(path.join(root, "pytest.ini")) || ["conftest.py", "tests/conftest.py", "test/conftest.py"].some(file => existsSync(path.join(root, file))) ||
        /\bpytest\b/.test(["pyproject.toml", "setup.cfg", "requirements.txt", "requirements-dev.txt", "dev-requirements.txt"].map(read).join("\n") + commands);
    const sources = tests.slice(0, 20).map(read);
    const cases = sources.some(source => /^\s*(?:import unittest\b|from unittest\b)|\bTestCase\b/m.test(source));
    if (configured || !cases && sources.some(source => /^(?:async )?def test_/m.test(source))) return [check("python-pytest", "pytest", ["-q"])];
    if (!cases) return [];

    // unittest only searches packages below its start folder, so a plain tests folder needs its own run.
    const starts = new Set(tests.filter(file => /^test/.test(path.basename(file))).map(file => {
        const [folder] = file.split("/");
        return file === folder || existsSync(path.join(root, folder, "__init__.py")) ? "" : folder;
    }));
    return [...starts].map(folder => folder ? check(`python-unittest:${folder}`, "unittest", ["discover", "-s", folder])
        : check("python-unittest", "unittest", []));
}

/** Finds the test commands a project already defines. Nothing here runs project code. */
export function discoverChecks(root: string): Manifest | null {
    const checks: Check[] = [];
    const main = packageTest(root);
    const scripts: Record<string, unknown> = {};
    const manager = main?.manager ?? "npm";
    if (main?.scripts) {
        scripts["."] = main.scripts;
        checks.push({ id: "package-test", executable: manager, args: ["run", "test"], timeoutMs: checkTimeout() });
    }
    if (readProjectText(root, "go.mod") !== null)
        checks.push({ id: "go-test", executable: "go", args: ["test", "./..."], timeoutMs: checkTimeout() });
    checks.push(...pythonChecks(root));

    // A root test script is the project's own entry point for its packages.
    const packages = main && !main.scripts ? workspacePackages(root).flatMap(directory => {
        const found = packageTest(root, directory);
        return found?.scripts ? [{ directory, ...found }] : [];
    }) : [];
    const covered = packages.slice(0, Math.max(0, MAX_CHECKS - checks.length));
    for (const { directory, manager: own, scripts: defined } of covered) {
        scripts[directory] = defined;
        checks.push({ id: `package-test:${directory}`, executable: own ?? manager, args: ["run", "test"], timeoutMs: checkTimeout(), directory });
    }
    if (!checks.length) return null;
    return { checks, uncovered: packages.slice(covered.length).map(({ directory }) => directory),
        fingerprint: createHash("sha256").update(JSON.stringify({ checks, scripts })).digest("hex") };
}

/** Explains a Python run that says nothing about the project's behavior. */
export function emptyRunReason({ framework }: Check, code: number, output: string): string | undefined {
    if (!framework) return undefined;
    if (new RegExp(`^\\S*: No module named ${framework}\\s*$`, "m").test(output)) return `${framework} is not installed for this Python`;
    if (framework === "pytest" ? code === 5 : /^Ran 0 tests in /m.test(output)) return `${framework} found no tests to run`;
    return undefined;
}
