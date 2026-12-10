import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";
import typescriptChecker from "../../checkers/typescript/plugin.js";
import { runDiagnostics } from "../../cli/lib/diagnostics.js";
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
        await writeFile(path.join(binDir, "tsc"), `#!/usr/bin/env node
const fs = require("node:fs");
const keys = ${JSON.stringify(credentialNames)};
const observation = {
    args: process.argv.slice(2),
    hasPath: Boolean(process.env.PATH),
    inheritedCredentialNames: keys.filter(name => Object.hasOwn(process.env, name)),
};
fs.appendFileSync("observations.jsonl", JSON.stringify(observation) + "\\n");
`, { mode: 0o755 });

        expect(await typescriptChecker.check(root)).toMatchObject({ passed: true, skipped: false });
        expect(await runDiagnostics(root)).toMatchObject([{ status: "passed", skipped: false }]);
        expect(await executeCommand("node node_modules/.bin/tsc --scanner-fixture", { cwd: root }))
            .toMatchObject({ success: true });

        const rows = (await readFile(path.join(root, "observations.jsonl"), "utf8")).trim().split("\n")
            .map(line => JSON.parse(line));
        expect(rows).toEqual([
            { args: ["--noEmit"], hasPath: true, inheritedCredentialNames: [] },
            { args: ["--noEmit"], hasPath: true, inheritedCredentialNames: [] },
            { args: ["--scanner-fixture"], hasPath: true, inheritedCredentialNames: [] },
        ]);
        expect(credentialNames.every(name => process.env[name] === "fake-provider-secret")).toBe(true);
    } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    }
});
