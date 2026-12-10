import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { getRouting, loadConfig, type TaskName } from "../../cli/lib/endpoints.js";
import { imageId, prepareRuntime, repositoryRoot, type Live } from "./controller.js";
import { TASK_NAMES } from "./worker.js";
import { decodeTask, type Task } from "./task.js";
import { markdown, trial, type TrialResult } from "./runner.js";
import { digest } from "./workspace.js";

export async function catalogue() {
    const directory = path.join(repositoryRoot, "evaluation/tasks");
    const tasks = await Promise.all((await fs.readdir(directory)).filter(file => file.endsWith(".json"))
        .sort().map(async file => decodeTask(JSON.parse(await fs.readFile(path.join(directory, file), "utf8")))));
    if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new Error("Evaluation task IDs must be unique");
    return tasks;
}

async function main() {
    const { values } = parseArgs({ options: {
        task: { type: "string", multiple: true }, out: { type: "string" }, repeat: { type: "string", default: "1" },
        live: { type: "boolean" }, plan: { type: "boolean" }, approve: { type: "string" }, image: { type: "string" },
    } });
    const repetitions = Number(values.repeat);
    if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 5 ||
        (values.live && values.plan) || (!values.plan && !values.out) ||
        (!values.live && values.approve) || (!values.live && !values.plan && values.image))
        throw new Error("Usage: replay --out DIR [--task ID] [--repeat 1-5] | --plan --task ID --image sha256:… | --live --out DIR --task ID --image sha256:… --approve HASH");
    const all = await catalogue();
    const selected = values.task ? values.task.map(id => all.find(task => task.id === id)) :
        all.filter(task => task.source.kind === "inline");
    if (!selected.length || selected.some(task => !task) || new Set(selected).size !== selected.length)
        throw new Error("Unknown or duplicate evaluation task");
    const tasks = selected as Task[];

    let live: Live | undefined;
    let runtime: string | undefined;
    if (values.live || values.plan) {
        if (!values.task?.length || !values.image || !imageId.test(values.image) ||
            tasks.some(task => !task.execution.live || task.source.kind !== "inline"))
            throw new Error("Select named live-enabled tasks and a locally provisioned immutable Docker image ID");
        const config = await loadConfig();
        const routes = Object.fromEntries(TASK_NAMES.map(task => {
            const route = getRouting(config, task);
            if (!route.endpoint || !route.model) throw new Error(`Missing configured route for ${task}`);
            return [task, { endpoint: route.endpoint, model: route.model }];
        })) as Live["routes"];
        const plan = {
            mode: "live", image: values.image, repetitions,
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
        };
        const approval = digest(JSON.stringify(plan));
        if (values.plan) { console.log(JSON.stringify({ ...plan, approval }, null, 2)); return; }
        if (values.approve !== approval) throw new Error("Live evaluation requires the exact reviewed plan hash");
        await promisify(execFile)("docker", ["image", "inspect", values.image], { timeout: 5000 });
        runtime = await fs.mkdtemp(path.join(os.tmpdir(), "fixd-replay-engine-"));
        live = { image: values.image, runtime: path.join(runtime, "engine"), routes };
    }

    try {
        if (live) await prepareRuntime(live.runtime);
        const output = path.resolve(values.out!);
        await fs.mkdir(output, { mode: 0o700 });
        const rows: TrialResult[] = [];
        for (let i = 0; i < repetitions; i++) {
            for (const task of tasks) rows.push(await trial(task, live));
        }
        const mode = live ? "live" : "mocked";
        const report = { schema: 1, mode, repetitions, runtime: process.version, platform: process.platform,
            routes: live ? Object.fromEntries(Object.entries(live.routes).map(([task, route]) => [task, {
                provider: route.endpoint.compatibility, endpoint: route.endpoint.name, model: route.model,
            }])) : null, rows };
        await fs.writeFile(path.join(output, "results.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
        const summary = markdown(rows, mode);
        await fs.writeFile(path.join(output, "results.md"), summary, { mode: 0o600 });
        console.log(summary);
        if (rows.some(row => row.outcome === "INVALID_EXPERIMENT" || row.outcome === "INCONCLUSIVE")) process.exitCode = 2;
    } finally {
        if (runtime) await fs.rm(runtime, { recursive: true, force: true });
    }
}

if (process.argv[1]?.endsWith("/replay/cli.ts") || process.argv[1]?.endsWith("/replay/cli.js")) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : "Replay failed");
        process.exitCode = 1;
    });
}
