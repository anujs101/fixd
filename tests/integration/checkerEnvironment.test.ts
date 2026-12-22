import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import typescriptChecker from "../../checkers/typescript/plugin.js";
import prismaChecker from "../../checkers/prisma/plugin.js";
import { runDiagnostics } from "../../cli/lib/diagnostics.js";
import { captureVerification } from "../../cli/lib/doctor-phases/verify.js";
import { executeCommand } from "../../src/actions/executeCommand.js";

const credentialNames = [
    "GROQ_API_KEY", "OPENROUTER_API_KEY", "CLARIFAI_PAT", "CONTEXT7_API_KEY",
    "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "Deepseek", "FIXTURE_PROVIDER_CREDENTIAL",
];

test("Prisma keeps every schema diagnostic and distinguishes validator startup errors", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-prisma-diagnostics-"));
    try {
        const binDir = path.join(root, "node_modules", ".bin");
        await mkdir(binDir, { recursive: true });
        await mkdir(path.join(root, "prisma"));
        await writeFile(path.join(root, "prisma", "schema.prisma"), "model Fixture {}\n");
        const bin = path.join(binDir, "prisma");
        const report = (lines: string[]) => writeFile(bin,
            `#!/usr/bin/env node\nconsole.error(${JSON.stringify(lines.join("\n"))}); process.exitCode = 1;\n`, { mode: 0o755 });
        await report(["Error code: P1012", "\x1b[91merror\x1b[0m: First index refers to an unknown field.",
            "  --> prisma/schema.prisma:10", "error: Second index refers to an unknown field.", "  --> prisma/schema.prisma:11"]);
        expect(await prismaChecker.check(root)).toMatchObject({ status: "failed", errors: [
            { code: "P1012", line: 10, message: "First index refers to an unknown field." },
            { code: "P1012", line: 11, message: "Second index refers to an unknown field." },
        ] });
        await report(["Error: could not load the validator engine"]);
        expect(await prismaChecker.check(root)).toMatchObject({ status: "error", errors: [], skipReason: expect.stringContaining("load the validator engine") });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("doctor subprocess paths run a disposable checker without inheriting provider credentials", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-checker-environment-"));
    try {
        credentialNames.forEach(name => vi.stubEnv(name, "fake-provider-secret"));
        const binDir = path.join(root, "node_modules", ".bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true}}');
        await writeFile(path.join(root, "eslint.config.js"), "export default [];");
        const checker = `#!/usr/bin/env node
const fs = require("node:fs");
const keys = ${JSON.stringify(credentialNames)};
const observation = {
    args: process.argv.slice(2),
    hasPath: Boolean(process.env.PATH),
    inheritedCredentialNames: keys.filter(name => Object.hasOwn(process.env, name)),
};
fs.appendFileSync("observations.jsonl", JSON.stringify(observation) + "\\n");
`;
        await writeFile(path.join(binDir, "tsc"), checker, { mode: 0o755 });
        await writeFile(path.join(binDir, "eslint"), checker, { mode: 0o755 });

        expect(await typescriptChecker.check(root)).toMatchObject({ passed: true, skipped: false });
        expect(await runDiagnostics(root)).toMatchObject([{ status: "passed", skipped: false }]);
        expect(await executeCommand("node node_modules/.bin/tsc --scanner-fixture", { cwd: root }))
            .toMatchObject({ success: true });

        const rows = (await readFile(path.join(root, "observations.jsonl"), "utf8")).trim().split("\n")
            .map(line => JSON.parse(line));
        expect(rows).toEqual([
            { args: ["--noEmit", "--pretty", "false"], hasPath: true, inheritedCredentialNames: [] },
            { args: [".", "--ext", ".js,.jsx,.ts,.tsx", "--format", "json", "--max-warnings", "0"],
                hasPath: true, inheritedCredentialNames: [] },
            { args: ["--scanner-fixture"], hasPath: true, inheritedCredentialNames: [] },
        ]);
        expect(credentialNames.every(name => process.env[name] === "fake-provider-secret")).toBe(true);
    } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    }
});

test("TypeScript preserves the no-install fallback and reports a config-level compiler error", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-typescript-fallback-"));
    try {
        const binDir = path.join(root, "bin");
        await mkdir(binDir);
        vi.stubEnv("PATH", binDir);
        await writeFile(path.join(root, "tsconfig.base.json"), "{}");
        const npx = path.join(binDir, "npx");
        expect(await typescriptChecker.check(root)).toMatchObject({ skipped: true, status: "unavailable" });
        await writeFile(npx, `#!/bin/sh
printf '%s\\n' "$@" >> compiler-args
printf '%s\\n' "error TS18003: No inputs were found in config file." >&2
exit 2
`, { mode: 0o755 });

        const result = await captureVerification(root, [typescriptChecker], []);
        expect(result.checks.filter(check => check.id.includes("typescript"))).toMatchObject([{
            id: "plugin:typescript", status: "failed",
            diagnostics: [{ code: "TS18003", message: "No inputs were found in config file.", severity: "error" }],
        }]);
        expect(await readFile(path.join(root, "compiler-args"), "utf8")).toBe("--no\ntsc\n--noEmit\n--pretty\nfalse\n");

        // A compiler found on PATH takes precedence, even if it exits with an error.
        await writeFile(path.join(binDir, "tsc"), "#!/bin/sh\nprintf '%s\\n' 'compiler could not start' >&2\nexit 2\n",
            { mode: 0o755 });
        expect(await typescriptChecker.check(root)).toMatchObject({
            passed: false, skipped: false, status: "error", skipReason: "compiler could not start",
        });
        expect(await readFile(path.join(root, "compiler-args"), "utf8")).toBe("--no\ntsc\n--noEmit\n--pretty\nfalse\n");
    } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    }
});

test("TypeScript checks a solution's referenced sources and reruns after an edit without emitting JavaScript", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-typescript-solution-"));
    try {
        const binDir = path.join(root, "node_modules", ".bin");
        const app = path.join(root, "app");
        await mkdir(binDir, { recursive: true });
        await mkdir(app);
        const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc");
        await symlink(compiler, path.join(binDir, "tsc"));
        await writeFile(path.join(root, "tsconfig.json"), `{
            // A solution config lists projects rather than source files.
            "files": [],
            "references": [{ "path": "./app" },],
        }`);
        await writeFile(path.join(app, "tsconfig.json"), `{
            /* This project's settings apply to its own sources. */
            "compilerOptions": { "strict": true, "types": [], },
            "files": ["main.ts"],
        }`);
        const source = path.join(app, "main.ts");
        await writeFile(source, 'const value: number = "wrong";\n');
        expect(await typescriptChecker.check(root)).toMatchObject({
            status: "failed",
            errors: [{ code: "TS2322", file: path.join("app", "main.ts"), line: 1 }],
            warnings: [],
        });
        await writeFile(source, "const value: number = 42;\n");
        expect(await typescriptChecker.check(root)).toMatchObject({ status: "passed", errors: [] });
        await expect(readFile(path.join(app, "main.js"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}, 10_000);

test.each([
    ["a root that compiles its own sources", { files: ["main.ts"] }, {}],
    ["a solution with dependencies between projects", { files: [] }, { references: [{ path: "./lib" }] }],
])("TypeScript retains the normal invocation for %s", async (_description, rootConfig, childConfig) => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-typescript-project-"));
    try {
        const binDir = path.join(root, "node_modules", ".bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(path.join(binDir, "tsc"), '#!/bin/sh\nprintf "%s\\n" "$@" > compiler-args\n', { mode: 0o755 });
        await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({
            ...rootConfig, references: [{ path: "./tsconfig.app.json" }],
        }));
        await writeFile(path.join(root, "tsconfig.app.json"), JSON.stringify(childConfig));
        expect(await typescriptChecker.check(root)).toMatchObject({ status: "passed" });
        expect(await readFile(path.join(root, "compiler-args"), "utf8")).toBe("--noEmit\n--pretty\nfalse\n");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("TypeScript requests root @types packages for subpaths and skips local and aliased imports", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-typescript-package-ids-"));
    try {
        const binDir = path.join(root, "node_modules", ".bin");
        await mkdir(binDir, { recursive: true });
        vi.stubEnv("PATH", binDir);
        await writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies: {
            renamed: "npm:@fixture/tool@^1", "@fixture/workspace": "workspace:*",
        } }));
        await writeFile(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true}}');
        await writeFile(path.join(binDir, "tsc"), `#!/bin/sh
/bin/cat <<'DIAGNOSTICS'
src/index.ts(1,1): error TS7016: Could not find a declaration file for module 'lodash/debounce'. '/fixture/node_modules/lodash/debounce.js' implicitly has an 'any' type.
src/index.ts(2,1): error TS7016: Could not find a declaration file for module '@fixture/tool/extra'. '/fixture/node_modules/@fixture/tool/extra.js' implicitly has an 'any' type.
src/index.ts(3,1): error TS7016: Could not find a declaration file for module 'renamed/extra'. '/fixture/node_modules/renamed/extra.js' implicitly has an 'any' type.
src/index.ts(4,1): error TS7016: Could not find a declaration file for module '@fixture/workspace/utils'. '/fixture/node_modules/@fixture/workspace/utils.js' implicitly has an 'any' type.
src/index.ts(5,1): error TS7016: Could not find a declaration file for module '@app/local'. '/fixture/src/local.js' implicitly has an 'any' type.
DIAGNOSTICS
exit 2
`, { mode: 0o755 });
        await writeFile(path.join(binDir, "npm"), `#!/bin/sh
printf '%s\\n' "$2" >> "\${0%/*}/../../registry-lookups"
printf '%s\\n' '"1.0.0"'
`, { mode: 0o755 });

        const { errors } = await typescriptChecker.check(root);
        expect(errors.map(error => error.code)).toEqual(["MISSING_TYPES_PACKAGE", "MISSING_TYPES_PACKAGE", "TS7016", "TS7016", "TS7016"]);
        expect(errors[0].message).toContain("npm install -D @types/lodash");
        expect(errors[1].message).toContain("npm install -D @types/fixture__tool");
        expect(await readFile(path.join(root, "registry-lookups"), "utf8")).toBe("@types/fixture__tool\n");
    } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    }
});
