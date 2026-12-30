import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import { runSemanticChecks, withDiscoveredChecks, withSemanticChecks } from "../../cli/lib/semantic-checks.js";
import { compareChecks } from "../../cli/lib/verification.js";

const endpointKey = "opaque-fixture-endpoint-credential";
vi.mock("../../cli/lib/endpoints.js", () => ({
    loadConfig: async () => ({ endpoints: [{ apiKey: endpointKey }] }),
}));

test("discovered package tests require approval and detect a changed script definition", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-discovered-check-"));
    try {
        const manifest = path.join(root, "package.json");
        await writeFile(manifest, JSON.stringify({ scripts: { test: "node check.cjs" } }));
        await writeFile(path.join(root, "check.cjs"), 'console.error("fixture contract failed"); process.exitCode = 1;');
        await withDiscoveredChecks(root, async () => false, async () => {
            expect(await runSemanticChecks(root)).toEqual([]);
        });
        const approve = vi.fn(async () => true);
        await withDiscoveredChecks(root, approve, async () => {
            const failed = await runSemanticChecks(root);
            expect(failed).toMatchObject([{ id: "semantic:package-test", status: "failed" }]);
            await writeFile(path.join(root, "check.cjs"), "process.exit(0);");
            expect(compareChecks(failed, await runSemanticChecks(root)).outcome).toBe("FIXED");
            await writeFile(manifest, JSON.stringify({ scripts: { test: "node other.cjs" } }));
            expect(await runSemanticChecks(root)).toMatchObject([{ status: "unavailable" }]);
        });
        expect(approve).toHaveBeenCalledWith(expect.stringContaining('["npm","run","test"]'));
    } finally { await rm(root, { recursive: true, force: true }); }
});

async function fixture(run: (root: string) => Promise<void>) {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-semantic-"));
    try {
        await writeFile(path.join(root, ".fixd-checks.json"), JSON.stringify({ version: 1, checks: [
            { id: "behavior", executable: "node", args: ["check.cjs"], timeoutMs: 1000 },
        ] }));
        await writeFile(path.join(root, "check.cjs"), "process.exit(0);");
        await run(root);
    } finally { await rm(root, { recursive: true, force: true }); }
}

test("project semantic checks need review and a new failing check result is a regression", () => fixture(async root => {
    expect(await runSemanticChecks(root)).toMatchObject([{ status: "unavailable" }]);
    const approve = vi.fn(async () => true);
    await withSemanticChecks(root, approve, async () => {
        const before = await runSemanticChecks(root);
        expect(before).toMatchObject([{ id: "semantic:behavior", status: "passed" }]);
        await writeFile(path.join(root, "check.cjs"), "process.exit(2);");
        const after = await runSemanticChecks(root);
        expect(compareChecks(before, after).outcome).toBe("REGRESSION");
        await writeFile(path.join(root, ".fixd-checks.json"), "{}");
        expect(compareChecks(before, await runSemanticChecks(root)).outcome).toBe("INCONCLUSIVE");
    });
    expect(approve).toHaveBeenCalledWith(expect.stringContaining('["node","check.cjs"]'));
}));

test("missing check executables and deadlines do not count as passing", () => fixture(async root => {
    await writeFile(path.join(root, "check.cjs"), "setInterval(() => {}, 1000);");
    await writeFile(path.join(root, ".fixd-checks.json"), JSON.stringify({ version: 1, checks: [
        { id: "missing", executable: "fixd-fixture-executable-does-not-exist", args: [], timeoutMs: 1000 },
        { id: "slow", executable: "node", args: ["check.cjs"], timeoutMs: 50 },
    ] }));
    await withSemanticChecks(root, async () => true, async () => {
        expect(await runSemanticChecks(root)).toMatchObject([{ status: "unavailable" }, { status: "error" }]);
    });
}));

test("failure output is redacted and bounded without changing the diagnostic identity", () => fixture(async root => {
    const envKey = "fixture-provider-environment-value";
    const bearer = "fixture-header-credential";
    const assignment = "fixture-assigned-credential";
    vi.stubEnv("FIXTURE_API_KEY", envKey);
    try {
        await writeFile(path.join(root, "check.cjs"), `
process.stderr.write("\\u001b[31mFailed to resolve /src/bootstrap.tsx from index.html\\u001b[0m\\n");
process.stderr.write(${JSON.stringify(`env=${envKey}\nendpoint=${endpointKey}\nAuthorization: Bearer ${bearer}\nAPI_KEY="${assignment}"\n`)});
process.stderr.write("x".repeat(2800) + "\\nFAIL: test_first_failure\\n" +
    Array.from({ length: 35 }, (_, i) => "FAIL: other failure " + i + "\\n").join("") +
    "FAIL: test_last_failure\\n" + "x".repeat(3200));
process.stdout.write("summary from stdout\\n");
process.exitCode = 1;
`);
        await withSemanticChecks(root, async () => true, async () => {
            const before = await runSemanticChecks(root);
            const [diagnostic] = before[0].diagnostics;
            expect(diagnostic.raw).toContain("Failed to resolve /src/bootstrap.tsx from index.html");
            expect(diagnostic.raw).toContain("summary from stdout");
            expect(diagnostic.raw).toContain("[output truncated]");
            expect(diagnostic.raw).toContain("FAIL: test_first_failure");
            expect(diagnostic.raw).toContain("FAIL: test_last_failure");
            expect(diagnostic.raw.length).toBeLessThanOrEqual(2048);
            expect(diagnostic.raw).toContain("[REDACTED]");
            for (const sensitive of [envKey, endpointKey, bearer, assignment, "\u001b"]) {
                expect(JSON.stringify(before)).not.toContain(sensitive);
            }
            await writeFile(path.join(root, "check.cjs"), 'console.error("Different failure"); process.exitCode = 1;');
            const stillFailing = await runSemanticChecks(root);
            expect(stillFailing[0].diagnostics[0].id).toBe(diagnostic.id);
            expect(compareChecks(before, stillFailing).outcome).toBe("NO_CHANGE");
            await writeFile(path.join(root, "check.cjs"), 'console.log("successful output");');
            const after = await runSemanticChecks(root);
            expect(after).toMatchObject([{ status: "passed", diagnostics: [] }]);
            expect(compareChecks(before, after).outcome).toBe("FIXED");
        });
    } finally {
        vi.unstubAllEnvs();
    }
}));
