import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { observeContext, observeSourceBlocks, summarizeStages } from "../../evaluation/replay/stages.js";
import { decodeTask } from "../../evaluation/replay/task.js";

test("prompt probes distinguish current snapshots, missing blocks, differences and unreadable files", async () => {
    const root = await mkdtemp(join(tmpdir(), "fixd-context-probe-"));
    try {
        await writeFile(join(root, "settings.json"), '{"value":"synthetic-secret"}');
        await writeFile(join(root, "stale.ts"), "current");
        const prompt = [
            '--- CURRENT CONTENT OF settings.json ---\n{\n  "value": "[REDACTED]"\n}\n--- END settings.json ---',
            "--- CURRENT CONTENT OF stale.ts ---\nold\n--- END stale.ts ---",
            "--- CURRENT CONTENT OF unreadable.ts ---\nunknown\n--- END unreadable.ts ---",
            "listed.ts",
        ].join("\n");
        const observed = observeContext(root, prompt, ["settings.json", "stale.ts", "listed.ts", "unreadable.ts"], "synthetic-secret");
        expect(observed.map(file => file.status)).toEqual(["CURRENT", "DIFFERENT", "NO_BLOCK", "UNKNOWN"]);
        expect(JSON.stringify(observed)).not.toContain("synthetic-secret");
    } finally { await rm(root, { recursive: true, force: true }); }
});

test("a passing independent result does not imply that the causal diagnosis was observed", () => {
    const task = decodeTask(JSON.parse(readFileSync(new URL(
        "../../evaluation/tasks/semantic-only.v2.json", import.meta.url), "utf8")));
    const stages = summarizeStages({
        task, valid: true, after: task.checks.map(check => ({ id: check.id, status: "passed", matchedFailure: null, durationMs: 1 })),
        repairAttempted: true, protectedFiles: {}, doctorVerdict: "FIXED", requiredCompleted: true,
        outcome: "SUCCESS", violations: [],
    });
    expect(stages.diagnosis.status).toBe("UNKNOWN");
    expect(stages.context.status).toBe("UNKNOWN");
    expect(stages.planning.appropriateness).toBe("UNKNOWN");
    expect(stages.verification).toMatchObject({ status: "PASSED", agreement: "AGREES_ON_FULL_REPAIR" });
});

test("source inventory emits only fixture-known labels and counts unknown labels without retaining their paths", () => {
    const task = decodeTask(JSON.parse(readFileSync(new URL(
        "../../evaluation/tasks/semantic-only.v2.json", import.meta.url), "utf8")));
    const summary = observeSourceBlocks(task, [
        "--- CURRENT CONTENT OF app.cjs ---",
        "--- CURRENT EXCERPT OF check.cjs ---",
        "--- CURRENT CONTENT OF private-unclassified.cjs ---",
    ].join("\n"));
    expect(summary).toEqual({ declared: ["app.cjs", "check.cjs"], unclassified: 1 });
});
