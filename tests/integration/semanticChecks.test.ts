import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import { runSemanticChecks, withSemanticChecks } from "../../cli/lib/semantic-checks.js";
import { compareChecks } from "../../cli/lib/verification.js";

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
