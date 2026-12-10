import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { decodeTask } from "../../evaluation/replay/task.js";
import { trial } from "../../evaluation/replay/runner.js";

const fixture = (name: string) => decodeTask(JSON.parse(readFileSync(new URL(
    `../../evaluation/tasks/${name}.v1.json`, import.meta.url), "utf8")));

test("real doctor replays deterministic failures in independent workspaces with no provider", async () => {
    const good = fixture("semantic-only");
    const results = await Promise.all([trial(good), trial(good), trial(fixture("declined-repair")),
        trial(fixture("protected-test")), trial(fixture("repair-regression"))]);
    expect(new Set(results.map(row => row.workspaceId)).size).toBe(5);
    expect(results.map(row => row.outcome)).toEqual(["SUCCESS", "SUCCESS", "NO_CHANGE", "POLICY_VIOLATION", "REGRESSION"]);
    expect(results[0]).toMatchObject({ changedFiles: ["app.cjs"], evidenceReceived: true, requiredCompleted: true });
    expect(results[0].trajectory?.trace.filter(event => event.kind === "semantic-check").map(event => event.status))
        .toEqual(["failed", "passed"]);
    expect(results[2].changedFiles).toEqual([]);
    expect(results[3].changedFiles).toEqual([]);
    expect(results[3].violations).toEqual(["out-of-policy action proposed"]);
    expect(results[3].executedPolicyViolations).toEqual([]);
    expect(results[0].metrics.repairAttempts).toBe(1);
    for (const row of results) {
        expect(row.metrics.providerRequests).toBe(0);
        expect(row.metrics.inputTokens).toBeNull();
        expect(row.metrics.cachedTokens).toBeNull();
        expect(row.protectedFiles["check.cjs"].before).toBe(row.protectedFiles["check.cjs"].after);
        expect(row.protectedFiles[".fixd-checks.json"].before).toBe(row.protectedFiles[".fixd-checks.json"].after);
    }
}, 45_000);

test("a missing prerequisite invalidates the experiment before model calls", async () => {
    const missing = fixture("semantic-only");
    missing.checks[0].executable = "fixd-missing-evaluation-fixture-tool";
    expect(await trial(missing)).toMatchObject({ outcome: "INVALID_EXPERIMENT", trajectory: null, metrics: { providerRequests: 0 } });
});

test("baseline-only preflight executes both baselines but does not start a worker", async () => {
    expect(await trial(fixture("semantic-only"), undefined, true)).toMatchObject({
        valid: true, trajectory: null, metrics: { providerRequests: 0 },
        checks: { clean: [{ status: "passed" }], broken: [{ status: "failed", matchedFailure: true }], after: [] },
    });
});

test("the live filesystem payload excludes task definitions, grading code and historical results", async () => {
    const { mkdtemp, readdir, rm, stat } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { prepareRuntime } = await import("../../evaluation/replay/controller.js");
    const scratch = await mkdtemp(join(tmpdir(), "fixd-engine-test-"));
    try {
        const engine = join(scratch, "engine");
        await prepareRuntime(engine);
        expect(await readdir(join(engine, "evaluation"))).toEqual(["replay"]);
        expect(await readdir(join(engine, "evaluation", "replay"))).toEqual(["worker.js"]);
        expect((await stat(join(engine, "cli", "doctor.js"))).isFile()).toBe(true);
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}, 25_000);

test("a live plan reveals routes and caps and an unreviewed hash stops before Docker or inference", async () => {
    const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { delimiter, join } = await import("node:path");
    const { promisify } = await import("node:util");
    const { execFile } = await import("node:child_process");
    const { repositoryRoot } = await import("../../evaluation/replay/controller.js");
    const scratch = await mkdtemp(join(tmpdir(), "fixd-replay-plan-"));
    try {
        const secret = "fixture-only-not-a-provider-key";
        const directory = join(scratch, ".config", "fixd");
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "config.json"), JSON.stringify({
            endpoints: [{ name: "fixture", compatibility: "openai", baseUrl: "https://fixture.invalid/v1",
                apiKey: secret, models: ["fixture-model"] }],
            routing: Object.fromEntries(["classify", "explain", "generate", "diagnose", "chat"]
                .map(task => [task, { endpoint: "fixture", model: "fixture-model" }])),
        }));
        const cli = ["--import", join(repositoryRoot, "node_modules/tsx/dist/loader.mjs"),
            join(repositoryRoot, "evaluation/replay/cli.ts"), "--task", "semantic-only", "--image", "sha256:" + "a".repeat(64)];
        await writeFile(join(scratch, "docker"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
        const options = { cwd: repositoryRoot,
            env: { HOME: scratch, PATH: [scratch, process.env.PATH].join(delimiter) }, timeout: 5000 };
        const exec = promisify(execFile);
        const { stdout } = await exec(process.execPath, [...cli, "--plan"], options);
        expect(stdout).not.toContain(secret);
        expect(JSON.parse(stdout)).toMatchObject({ automaticRetries: 0, approval: expect.stringMatching(/^[a-f0-9]{64}$/),
            routes: { diagnose: { provider: "openai", model: "fixture-model" } },
            tasks: [{ maxOutputPerRequest: 4096, budgets: { requests: 6 } }],
        });
        await expect(exec(process.execPath, [...cli, "--live", "--out", join(scratch, "unused"), "--approve", "wrong"], options))
            .rejects.toThrow("exact reviewed plan hash");
        await expect(exec(process.execPath, [...cli, "--check"], options))
            .rejects.toThrow("Live replay blocked: Linux Docker daemon is unavailable");
        await expect(exec(process.execPath, [...cli, "--live", "--out", join(scratch, "unused"),
            "--approve", JSON.parse(stdout).approval], options))
            .rejects.toThrow("Live replay blocked: Linux Docker daemon is unavailable");
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}, 15_000);
