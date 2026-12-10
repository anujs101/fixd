import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { redactContext } from "../../cli/lib/context-budget.js";
import type { Endpoint, TaskName } from "../../cli/lib/endpoints.js";
import { evaluationCompletion, type Message } from "../../cli/lib/llm.js";
import { parsePatchOperations } from "../../cli/lib/patcher.js";
import { digest } from "./workspace.js";
import type { Task } from "./task.js";
import { FRAME, TASK_NAMES, type Trace, type WorkerSettings } from "./worker.js";

const exec = promisify(execFile);
export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
export type Live = { image: string; runtime: string; routes: Record<TaskName, { endpoint: Endpoint; model: string }> };
export type ModelRecord = { task: string; requestHash: string; requestBytes: number; evidence: string[];
    repairPrompt: boolean; proposals: number | null; repeatedProposal: boolean;
    inputTokens: number | null; outputTokens: number | null; durationMs: number; returned: boolean; retryCount: number | null };

export const imageId = /^sha256:[a-f0-9]{64}$/;
export function containerArgs(image: string, workspace: string, project: string, name?: string) {
    if (!imageId.test(image) || workspace.includes(",")) throw new Error("Unsafe container image or mount");
    return ["run", "--rm", "--pull=never", "--network=none", "--read-only", "--ipc=none", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", "--pids-limit=96", "--memory=1g", "--cpus=2",
        "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
        "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=192m", "--env", "HOME=/tmp", "--env", "CI=1", "--env", "NO_COLOR=1",
        "--mount", `type=bind,src=${workspace},dst=/trial`, "-w", project, ...(name ? ["--name", name] : [])];
}

export async function prepareRuntime(directory: string) {
    const build = path.join(path.dirname(directory), "compiled");
    await exec(process.execPath, [path.join(repositoryRoot, "node_modules/typescript/bin/tsc"),
        "-p", path.join(repositoryRoot, "tsconfig.cli.json"), "--outDir", build], { cwd: repositoryRoot, timeout: 30_000 });
    await fs.mkdir(path.join(directory, "evaluation/replay"), { recursive: true });
    await fs.copyFile(path.join(build, "evaluation/replay/worker.js"), path.join(directory, "evaluation/replay/worker.js"));
    for (const name of ["cli", "src", "checkers"])
        await fs.rename(path.join(build, name), path.join(directory, name));
    await fs.writeFile(path.join(directory, "package.json"), '{"type":"module"}');
    await fs.cp(path.join(repositoryRoot, "characters"), path.join(directory, "characters"), { recursive: true });
}

export function fixtureReply(task: Task, messages: Message[]) {
    const latest = [...messages].reverse().find(message => message.role === "user")?.content ?? "";
    return latest.includes("FRESH DIAGNOSTIC PASS") && task.evidence.every(marker => latest.includes(marker))
        ? task.model.fixtureResponse : "NO ISSUES FOUND";
}

export async function runWorker(task: Task, workspace: string, project: string, env: NodeJS.ProcessEnv, live?: Live) {
    const model: ModelRecord[] = [];
    const proposals = new Set<string>();
    const refusals: string[] = [];
    const name = live ? "fixd-eval-" + randomUUID() : undefined;
    const settings: WorkerSettings = { project: live ? "/trial" : project, approve: task.execution.approve, allowed: task.allowed };
    const limits = {
        FIXD_CONTEXT_DOCS: "off",
        FIXD_BUDGET_ELAPSED_MS: String(task.budgets.timeoutMs),
        FIXD_BUDGET_MODEL_CALLS: String(task.budgets.requests),
        FIXD_BUDGET_REPAIRS: String(task.budgets.repairs),
        FIXD_BUDGET_TOOL_CALLS: String(task.budgets.toolCalls),
    };
    const command = live
        ? { bin: "docker", args: [...containerArgs(live.image, workspace, "/trial", name), "-i",
            "--mount", `type=bind,src=${live.runtime},dst=/engine,readonly`,
            ...Object.entries(limits).flatMap(([key, value]) => ["--env", key + "=" + value]),
            live.image, "node", "/engine/evaluation/replay/worker.js", "--worker"] }
        : { bin: process.execPath, args: ["--import", path.join(repositoryRoot, "node_modules/tsx/dist/loader.mjs"),
            fileURLToPath(new URL("./worker.ts", import.meta.url)), "--worker"] };
    const detached = !live && process.platform !== "win32";
    const child = spawn(command.bin, command.args, { cwd: project, env: live ? process.env : { ...env, ...limits }, detached,
        stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    let transportError = false;
    child.on("error", () => { transportError = true; });
    const closed = new Promise<number | null>(resolve => { child.once("close", resolve); });
    let timedOut = false;
    const stop = () => {
        try {
            if (detached && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
        } catch { /* The worker may have already exited. */ }
    };
    const terminate = setTimeout(() => { timedOut = true; stop(); }, task.budgets.timeoutMs);
    const started = Date.now();
    child.stdin.write(JSON.stringify(settings) + "\n");
    const stdout = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    let completion: { trace: Trace[]; filesRead: string[] } | undefined;
    let inputBytes = 0;
    let outputReserved = 0;
    try {
        for await (const line of stdout) {
            if (!line.startsWith(FRAME)) continue;
            if (line.length > 800_000) throw new Error("Oversized worker message");
            const event = JSON.parse(line.slice(FRAME.length));
            if (event.kind === "done") { completion = event; break; }
            if (event.kind !== "request") continue;
            const taskName = event.task as TaskName;
            const messages = (Array.isArray(event.messages) ? event.messages : []) as Message[];
            if (!TASK_NAMES.includes(taskName) || messages.length < 1 || messages.length > 48 ||
                messages.some(message => !["system", "user", "assistant"].includes(message?.role) || typeof message.content !== "string"))
                throw new Error("Invalid model request");
            const route = live?.routes[taskName];
            const safe = messages.map(({ role, content }) => ({ role, content: redactContext(content, route?.endpoint.apiKey) }));
            const latestUser = [...safe].reverse().find(message => message.role === "user")?.content ?? "";
            const bytes = Buffer.byteLength(JSON.stringify(safe));
            const cap = Math.min(task.model.maxOutput, task.budgets.outputTokens - outputReserved);
            if (timedOut || model.length >= task.budgets.requests || inputBytes + bytes > task.budgets.inputBytes || cap < 16) {
                refusals.push("model budget");
                child.stdin.write("{}\n");
                continue;
            }
            inputBytes += bytes;
            outputReserved += cap;
            const row: ModelRecord = { task: taskName, requestHash: digest(JSON.stringify(safe)), requestBytes: bytes,
                evidence: task.evidence.filter(marker => latestUser.includes(marker)),
                repairPrompt: latestUser.includes("FRESH DIAGNOSTIC PASS"), proposals: null, repeatedProposal: false,
                inputTokens: null, outputTokens: null, durationMs: 0, returned: false, retryCount: live ? 0 : null };
            model.push(row);
            const requestStart = performance.now();
            try {
                const result = route
                    ? await evaluationCompletion(safe, taskName, route, cap, Math.max(1, task.budgets.timeoutMs - (Date.now() - started)))
                    : { text: fixtureReply(task, safe), inputTokens: null, outputTokens: null };
                row.inputTokens = result.inputTokens;
                row.outputTokens = result.outputTokens;
                const parsed = parsePatchOperations(result.text);
                row.proposals = parsed.operations.length;
                if (parsed.operations.length) {
                    const identity = digest(JSON.stringify(parsed.operations));
                    row.repeatedProposal = proposals.has(identity);
                    proposals.add(identity);
                }
                row.returned = true;
                child.stdin.write(JSON.stringify({ text: result.text }) + "\n");
            } catch {
                refusals.push("model request failed");
                child.stdin.write("{}\n");
            } finally {
                row.durationMs = Math.round(performance.now() - requestStart);
            }
        }
    } catch {
        transportError = true;
        stop();
    } finally {
        child.stdin.end();
        if (await closed !== 0) transportError = true;
        clearTimeout(terminate);
        if (name && (timedOut || transportError)) {
            await exec("docker", ["rm", "-f", name], { timeout: 5000 }).catch(() => {});
        }
    }
    return { trace: completion?.trace ?? [], filesRead: completion?.filesRead ?? [], model, inputBytes, outputReserved,
        complete: Boolean(completion) && !timedOut && !transportError && !refusals.length, refusals, timedOut };
}
