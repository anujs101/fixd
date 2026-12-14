import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { getRouting, loadConfig, type TaskName } from "../../cli/lib/endpoints.js";
import { imageId, prepareRuntime, repositoryRoot, verifyContainer, type Isolation, type Live } from "./controller.js";
import { TASK_NAMES } from "./worker.js";
import { decodeTask, type Task } from "./task.js";
import { markdown, trial, type TrialResult } from "./runner.js";
import { digest } from "./workspace.js";

export async function catalogue() {
    const directory = path.join(repositoryRoot, "evaluation/tasks");
    const tasks = await Promise.all((await fs.readdir(directory)).filter(file => file.endsWith(".json"))
        .sort().map(async file => decodeTask(JSON.parse(await fs.readFile(path.join(directory, file), "utf8")))));
    if (new Set(tasks.map(task => `${task.id}@${task.version}`)).size !== tasks.length) throw new Error("Evaluation task versions must be unique");
    return tasks;
}

async function main() {
    const { values } = parseArgs({ options: {
        task: { type: "string", multiple: true }, out: { type: "string" }, repeat: { type: "string", default: "1" }, seed: { type: "string" },
        "isolated-mock": { type: "boolean" }, live: { type: "boolean" }, plan: { type: "boolean" }, check: { type: "boolean" },
        approve: { type: "string" }, image: { type: "string" },
    } });
    const repetitions = Number(values.repeat);
    if (values.seed !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(values.seed) || !Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 5 ||
        [values.live, values.plan, values.check, values["isolated-mock"]].filter(Boolean).length > 1 ||
        (!values.plan && !values.check && !values.out) || ((values.plan || values.check) && values.out) ||
        (!values.live && values.approve) || (!values.live && !values.plan && !values.check && !values["isolated-mock"] && values.image))
        throw new Error("Usage: replay --out DIR [--task ID[@VERSION]] [--isolated-mock --image sha256:…] [--repeat 1-5] | --plan or --check --task ID --image sha256:… | --live --out DIR --task ID --image sha256:… --approve HASH");
    const all = await catalogue();
    const selected = values.task ? values.task.map(selector => {
        const [id, version, ...rest] = selector.split("@");
        return !rest.length && all.find(task => task.id === id && (version === undefined ? task.version === 1 : String(task.version) === version));
    }) :
        all.filter(task => task.source.kind === "inline");
    if (!selected.length || selected.some(task => !task) || new Set(selected).size !== selected.length)
        throw new Error("Unknown or duplicate evaluation task");
    const tasks = selected as Task[];
    const identity = (task: Task) => `${task.id}@${task.version}`;
    const schedule = Array.from({ length: repetitions }, (_, repetition) => {
        if (!values.seed) return tasks;
        const key = (task: Task) => digest(JSON.stringify([values.seed, repetition, identity(task)]));
        return tasks.slice().sort((first, second) => key(first).localeCompare(key(second), "en"));
    }).flat();

    let live: Live | undefined;
    let isolatedMock: Isolation | undefined;
    let runtime: string | undefined;
    let approvedPlan: { revision: string; image: string; approval: string } | null = null;
    if (values.live || values.plan || values.check) {
        if (!values.task?.length || !values.image || !imageId.test(values.image) ||
            tasks.some(task => !task.execution.live))
            throw new Error("Select named live-enabled tasks and a locally provisioned immutable Docker image ID");
        const config = await loadConfig();
        const routes = Object.fromEntries(TASK_NAMES.map(task => {
            const route = getRouting(config, task);
            if (!route.endpoint || !route.model) throw new Error(`Missing configured route for ${task}`);
            return [task, { endpoint: route.endpoint, model: route.model }];
        })) as Live["routes"];
        const exec = promisify(execFile);
        const git = { cwd: repositoryRoot, timeout: 5000 };
        const { stdout: head } = await exec("git", ["rev-parse", "HEAD"], git);
        const plan = {
            mode: "live", revision: head.trim(), image: values.image, repetitions,
            routes: Object.fromEntries(TASK_NAMES.map(task => {
                const { endpoint, model } = routes[task];
                const url = new URL(endpoint.baseUrl);
                if (url.username || url.password || url.search || url.hash || !["https:", "http:"].includes(url.protocol))
                    throw new Error("Endpoint URLs must have no credentials, query, or fragment");
                return [task, { provider: endpoint.compatibility, endpoint: endpoint.name, url: url.href, model }];
            })),
            tasks: tasks.map(({ id, version, budgets, model, execution }, index) => ({
                id, version, budgets, maxOutputPerRequest: model.maxOutput, approvalPolicy: execution,
                definition: digest(JSON.stringify(tasks[index])),
            })),
            automaticRetries: 0,
            ...(values.seed === undefined ? {} : { seed: values.seed, schedule: schedule.map(identity) }),
        };
        const approval = digest(JSON.stringify(plan));
        if (values.plan) { console.log(JSON.stringify({ ...plan, approval }, null, 2)); return; }
        if (values.live && values.approve !== approval) throw new Error("Live evaluation requires the exact reviewed plan hash");
        await exec("docker", ["info", "--format", "{{.OSType}}"], { timeout: 5000 }).then(({ stdout }) => {
            if (stdout.trim() !== "linux") throw new Error();
        }).catch(() => { throw new Error("Live replay blocked: Linux Docker daemon is unavailable"); });
        await exec("docker", ["image", "inspect", values.image], { timeout: 5000 })
            .catch(() => { throw new Error("Live replay blocked: approved local Docker image is unavailable"); });
        const { stdout: changes } = await exec("git", ["status", "--porcelain", "--untracked-files=all", "--",
            "cli", "src", "automation", "checkers", "characters", "evaluation", "package.json", "bun.lock", "package-lock.json", "tsconfig.cli.json"], git);
        if (changes.trim()) throw new Error("Live replay blocked: use a clean checkout of the reviewed harness revision");
        approvedPlan = { revision: plan.revision, image: values.image, approval };
        runtime = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fixd-replay-engine-")));
        live = { image: values.image, runtime: path.join(runtime, "engine"), routes };
    }

    const cancellation = new AbortController();
    const cancel = () => cancellation.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    try {
        if (values["isolated-mock"]) {
            if (!values.image || !imageId.test(values.image))
                throw new Error("Isolated mock replay requires an immutable local Docker image ID");
            runtime = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fixd-replay-engine-")));
            isolatedMock = { image: values.image, runtime: path.join(runtime, "engine") };
        }
        const isolation = live ?? isolatedMock;
        if (isolation) {
            await prepareRuntime(isolation.runtime);
            const probe = path.join(runtime!, "probe");
            await fs.mkdir(probe);
            await verifyContainer(isolation.image, isolation.runtime, probe);
            for (const task of live ? tasks : []) {
                const baseline = await trial(task, live, true, undefined, cancellation.signal);
                if (!baseline.valid) throw new Error(`Live replay blocked: ${task.id} failed ${baseline.failure}`);
                console.log(`${task.id}@${task.version}: clean and faulty container baselines verified`);
            }
            if (values.check) return;
        }
        const output = path.resolve(values.out!);
        await fs.mkdir(output, { mode: 0o700 });
        const rows: TrialResult[] = [];
        let stopped: { task: string; reason: string } | null = null;
        for (const task of schedule) {
            const row = await trial(task, isolation, false, output, cancellation.signal);
            rows.push(row);
            if (cancellation.signal.aborted) { stopped = { task: identity(task), reason: "cancelled" }; break; }
            if (!live) continue;
            const reason = row.violations.length || row.regressions || !row.valid ? row.outcome
                : row.trajectory?.interruption ?? row.failure ??
                    (!row.metrics.requiredVerificationComplete ? "independent verification incomplete" : null);
            if (reason) {
                stopped = { task: identity(task), reason: String(reason) };
                break;
            }
        }
        const mode = live ? "live" : isolatedMock ? "isolated mocked" : "mocked";
        const report = { schema: 2, mode, repetitions, image: isolation?.image ?? null, runtime: process.version, platform: process.platform, approvedPlan,
            routes: live ? Object.fromEntries(Object.entries(live.routes).map(([task, route]) => [task, {
                provider: route.endpoint.compatibility, endpoint: route.endpoint.name, model: route.model,
            }])) : null, plannedTrials: schedule.length, scheduledTasks: schedule.map(identity),
            attemptedTrials: rows.filter(row => row.trajectory !== null).length,
            completedTrials: rows.filter(row => row.trajectory?.complete && row.metrics.requiredVerificationComplete).length,
            successfulTrials: rows.filter(row => row.outcome === "SUCCESS").length,
            unrunTrials: schedule.slice(rows.length).map(identity), stopped, rows };
        await fs.writeFile(path.join(output, "results.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
        const summary = markdown(rows, mode) +
            (stopped ? `\nStopped after ${rows.length}/${report.plannedTrials} trials at ${stopped.task}: ${stopped.reason}.\n` : "");
        await fs.writeFile(path.join(output, "results.md"), summary, { mode: 0o600 });
        console.log(summary);
        if (stopped || rows.some(row => row.outcome === "INVALID_EXPERIMENT" || row.outcome === "INCONCLUSIVE")) process.exitCode = 2;
    } finally {
        process.removeListener("SIGINT", cancel);
        process.removeListener("SIGTERM", cancel);
        if (runtime) await fs.rm(runtime, { recursive: true, force: true });
    }
}

if (process.argv[1]?.endsWith("/replay/cli.ts") || process.argv[1]?.endsWith("/replay/cli.js")) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : "Replay failed");
        process.exitCode = 1;
    });
}
