import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import typescriptChecker from "../../checkers/typescript/plugin.js";
import { runDiagnostics } from "../../cli/lib/diagnostics.js";
import { captureVerification } from "../../cli/lib/doctor-phases/verify.js";
import { executeCommand } from "../../src/actions/executeCommand.js";

const credentialNames = [
    "GROQ_API_KEY", "OPENROUTER_API_KEY", "CLARIFAI_PAT", "CONTEXT7_API_KEY",
    "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "Deepseek", "FIXTURE_PROVIDER_CREDENTIAL",
];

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
            { args: [".", "--ext", ".js,.jsx,.ts,.tsx", "--format", "compact", "--max-warnings", "0"],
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
