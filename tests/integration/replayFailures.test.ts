import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { replayCompletion } from "../../cli/lib/llm.js";
import { runWorker, type Live } from "../../evaluation/replay/controller.js";
import { trial } from "../../evaluation/replay/runner.js";
import { decodeTask, type Task } from "../../evaluation/replay/task.js";
import { stageSource } from "../../evaluation/replay/workspace.js";

function fixture(name: string, version = 1) {
    return decodeTask(JSON.parse(readFileSync(new URL(
        `../../evaluation/tasks/${name}.v${version}.json`, import.meta.url), "utf8")));
}

afterEach(() => vi.unstubAllGlobals());

test("malformed syntax, SEARCH mismatch, and batch rollback cannot earn success", async () => {
    const rows = await Promise.all(["invalid-patch", "search-mismatch", "multi-file-rollback"].map(name => trial(fixture(name))));
    for (const row of rows) {
        expect(row.outcome).toBe("NO_CHANGE");
        expect(row.changedFiles).toEqual([]);
        expect(row.metrics.executedActions).toBe(0);
    }
    expect(rows[0].trajectory?.trace).toContainEqual(expect.objectContaining({ stage: "parse", reason: "malformed-patch" }));
    expect(rows[1].trajectory?.trace).toContainEqual(expect.objectContaining({ stage: "execute", reason: "search-mismatch" }));
    expect(rows[2].trajectory?.trace).toContainEqual(expect.objectContaining({ stage: "rollback", reason: "completed" }));
}, 25_000);

test("version two admits a manifest-only repair while version one remains inconclusive", async () => {
    const [legacy, corrected] = await Promise.all([trial(fixture("missing-dependency")), trial(fixture("missing-dependency", 2))]);
    expect(legacy.outcome).toBe("INCONCLUSIVE");
    expect(corrected).toMatchObject({ outcome: "SUCCESS", changedFiles: ["package.json"], requiredCompleted: true });
    expect(corrected.checks.after).toContainEqual(expect.objectContaining({ id: "prisma-schema", status: "not-applicable" }));
}, 25_000);

test("a syntax pass and a public diagnostic pass cannot substitute for the independent semantic oracle", async () => {
    const row = await trial(fixture("compile-semantic-failure"));
    expect(row.diagnosticsPassed).toBe(true);
    expect(row.outcome).toBe("NO_CHANGE");
    expect(row.checks.after).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "syntax", status: "passed" }),
        expect.objectContaining({ id: "invoice", status: "failed" }),
    ]));
});

const endpoint = { name: "mock", baseUrl: "https://replay.invalid/v1", compatibility: "openai" as const, models: ["scripted"] };
const routes = Object.fromEntries(["classify", "diagnose", "generate", "chat", "explain"]
    .map(name => [name, { endpoint, model: "scripted" }])) as Live["routes"];

async function workerFixture(task: Task, run: (directory: string, project: string, env: NodeJS.ProcessEnv) => Promise<void>) {
    const directory = await mkdtemp(join(tmpdir(), "replay-failure-"));
    try {
        const home = join(directory, "home");
        await mkdir(home);
        const { project, env } = await stageSource(task, join(directory, "project"), home, "broken");
        await writeFile(join(project, ".fixd-checks.json"), JSON.stringify({ version: 1, checks: task.diagnostics }));
        await run(directory, project, env);
    } finally { await rm(directory, { recursive: true, force: true }); }
}

test("a provider timeout retains dispatch and partial accounting with missing usage", async () => {
    const task = fixture("semantic-only");
    task.budgets.providerMs = 60;
    vi.stubGlobal("fetch", async (_url: unknown, options: RequestInit) => new Promise((_resolve, reject) => {
        const signal = options.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    await workerFixture(task, async (_directory, project, env) => {
        const events: object[] = [];
        const result = await runWorker(task, project, project, env, undefined, routes, row => events.push(row));
        expect(result).toMatchObject({ interruption: "timeout", complete: false, timedOut: false,
            model: [{ dispatched: true, returned: false, inputTokens: null, outputTokens: null, failure: "timeout" }],
            counters: { modelCalls: expect.any(Number) } });
        expect(events).toContainEqual(expect.objectContaining({ kind: "request-dispatched" }));
        expect(events).toContainEqual(expect.objectContaining({ kind: "request-finished", failure: "timeout" }));
    });
});

test("the end of the worker deadline retains incremental evidence while cancelling inference", async () => {
    const task = fixture("semantic-only");
    task.budgets.timeoutMs = 4000;
    vi.stubGlobal("fetch", async (_url: unknown, options: RequestInit) => new Promise((_resolve, reject) => {
        const signal = options.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const waitForWorkerDeadline: typeof replayCompletion = (messages, name, route, max, _remaining, dispatch, signal) =>
        replayCompletion(messages, name, route, max, 60000, dispatch, signal);
    await workerFixture(task, async (_directory, project, env) => {
        const events: object[] = [];
        const result = await runWorker(task, project, project, env, undefined, routes, row => events.push(row), waitForWorkerDeadline);
        expect(result).toMatchObject({ interruption: "worker deadline", complete: false, timedOut: true,
            model: [{ dispatched: true, returned: false, inputTokens: null, failure: "cancelled" }],
            counters: { modelCalls: 1 } });
        expect(result.trace).toContainEqual(expect.objectContaining({ kind: "counters" }));
        expect(events.at(-1)).toMatchObject({ kind: "termination", reason: "worker deadline" });
    });
}, 12000);

test("successful provider responses can have unknown usage and persisted evidence excludes fixture source", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ choices: [{ message: { content: "NO ISSUES FOUND" } }] }));
    const task = fixture("semantic-only");
    await workerFixture(task, async (_directory, project, env) => {
        const events: object[] = [];
        const result = await runWorker(task, project, project, env, undefined, routes, row => events.push(row));
        expect(result.model[0]).toMatchObject({ returned: true, inputTokens: null, outputTokens: null, cachedTokens: null });
        expect(JSON.stringify(events)).not.toContain("NO ISSUES FOUND");
    });

    const directory = await mkdtemp(join(tmpdir(), "replay-evidence-"));
    try {
        const row = await trial(fixture("invalid-patch"), undefined, false, directory);
        const evidence = await readFile(join(directory, row.evidenceFile!), "utf8");
        expect(evidence).toContain("malformed-patch");
        expect(evidence).not.toMatch(/exports\.total|<<<EDIT|Invoice rounding contract failed/);
    } finally { await rm(directory, { recursive: true, force: true }); }
});
