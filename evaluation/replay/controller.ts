import { observeContext, observeSourceBlocks, type ContextObservation } from "./stages.js";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ASSESSMENT_HEADING, parseAssessment } from "../../cli/lib/clarification.js";
import { redactContext } from "../../cli/lib/context-budget.js";
import type { Endpoint, TaskName } from "../../cli/lib/endpoints.js";
import { ProviderError, replayCompletion, type Message } from "../../cli/lib/llm.js";
import { parsePatchOperations } from "../../cli/lib/patcher.js";
import { evidenceEvent, hasEvidenceSchema } from "../../cli/lib/replay-events.js";
import { digest } from "./workspace.js";
import type { Task } from "./task.js";
import { FRAME, TASK_NAMES, type Trace, type WorkerSettings } from "./worker.js";

const exec = promisify(execFile);
export const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
export type Isolation = { image: string; runtime: string };
export type Live = Isolation & { routes: Record<TaskName, { endpoint: Endpoint; model: string }> };
export type RecordEvidence = (record: object) => void;
export type ModelRecord = { task: string; requestHash: string; requestBytes: number; evidence: string[];
    repairPrompt: boolean; proposals: number | null; repeatedProposal: boolean; malformedPatch: boolean | null;
    context: ContextObservation[]; sourceBlocks: ReturnType<typeof observeSourceBlocks>; correctivePrompt: boolean;
    endpoint: string | null; provider: string | null; requestedModel: string | null; reportedModel: string | null;
    inputTokens: number | null; outputTokens: number | null; cachedTokens: number | null;
    durationMs: number; failure: string | null; dispatched: boolean; returned: boolean; retryCount: number | null };

/** What Fixd asked, in its own words, and whether it was about the rule the request left out. */
export type AskedQuestion = { question: string; options: string[]; aboutMissingRule: boolean };
/** The simulated user knows only the missing rule. Anything else gets this answer, so it cannot leak a hint. */
export const NO_PREFERENCE = "I have no extra rule for that. Stay within my request.";

export const imageId = /^sha256:[a-f0-9]{64}$/;
export function containerArgs(image: string, workspace: string, project: string, name?: string) {
    if (!imageId.test(image) || workspace.includes(",")) throw new Error("Unsafe container image or mount");
    return ["run", "--rm", "--pull=never", "--network=none", "--read-only", "--ipc=none", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", "--pids-limit=96", "--memory=1g", "--cpus=2",
        "--user", `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
        "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777,size=192m", "--env", "HOME=/tmp", "--env", "CI=1", "--env", "NO_COLOR=1",
        "--env", "PATH=/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        "--env", "npm_config_offline=true",
        "--mount", `type=bind,src=${workspace},dst=/trial`, "-w", project, ...(name ? ["--name", name] : [])];
}

export function containerProject(task: Task) {
    return task.source.kind === "git" ? path.posix.join("/trial", task.source.projectDir) : "/trial";
}

export async function provisionFixtureDependencies(image: string, workspace: string, task: Task) {
    if (task.source.kind !== "git") return;
    const name = "fixd-dependencies-" + randomUUID();
    const script = `
        const { cp, readFile } = require("node:fs/promises");
        const { join } = require("node:path");
        const { dirs, pins, id } = JSON.parse(process.argv[1]);
        (async () => {
            for (const dir of dirs) {
                await cp(join("/fixture-deps", id, dir, "node_modules"), join("/trial", dir, "node_modules"),
                    { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
            }
            for (const pin of pins) {
                const manifest = join("/trial", pin.directory, "node_modules", pin.package, "package.json");
                if (JSON.parse(await readFile(manifest, "utf8")).version !== pin.version) process.exit(1);
            }
        })().catch(() => process.exit(1));`;
    try {
        await exec("docker", [...containerArgs(image, workspace, "/trial", name), "--entrypoint", "node", image,
            "-e", script, JSON.stringify({ id: task.id, dirs: task.source.dependencyDirs, pins: task.source.dependencyVersions })],
        { timeout: 30_000 });
    } catch {
        await exec("docker", ["rm", "-f", name], { timeout: 5000 }).catch(() => {});
        throw new Error("Missing or incompatible Linux fixture dependencies");
    }
}

function engineMount(runtime: string) {
    if (runtime.includes(",")) throw new Error("Unsafe engine mount path");
    return `type=bind,src=${runtime},dst=/engine,readonly`;
}

export async function verifyContainer(image: string, runtime: string, workspace: string) {
    // Fail closed if Docker cannot enforce the intended execution boundary.
    const script = `
        const fs = require("node:fs");
        const assert = require("node:assert/strict");
        assert.equal(process.versions.node.split(".")[0], "24");
        assert.ok(process.getuid() > 0);
        assert.ok(Object.values(require("node:os").networkInterfaces()).flat().every(address => address.internal));
        assert.equal(process.env.HOME, "/tmp");
        assert.equal(fs.existsSync("/tmp/.config/fixd/config.json"), false);
        const status = fs.readFileSync("/proc/self/status", "utf8");
        assert.match(status, /^CapEff:\\s+0+$/m);
        assert.match(status, /^NoNewPrivs:\\s+1$/m);
        assert.deepEqual(fs.readdirSync("/engine/evaluation/replay"), ["worker.js"]);
        assert.throws(() => fs.writeFileSync("/engine/probe", ""), { code: "EROFS" });
        assert.throws(() => fs.writeFileSync("/tmp/../root-probe", ""), { code: "EROFS" });
        fs.writeFileSync("/trial/probe", "ready");
        fs.writeFileSync("/tmp/probe", "ready");`;
    const name = "fixd-preflight-" + randomUUID();
    try {
        await exec("docker", [...containerArgs(image, workspace, "/trial", name),
            "--mount", engineMount(runtime), "--entrypoint", "node", image, "-e", script], { timeout: 10_000 });
        if (await fs.readFile(path.join(workspace, "probe"), "utf8") !== "ready") throw new Error();
    } catch {
        await exec("docker", ["rm", "-f", name], { timeout: 5000 }).catch(() => {});
        throw new Error("Live replay blocked: Docker isolation probe failed");
    }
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
    const { interaction } = task;
    if (latest.includes(ASSESSMENT_HEADING)) {
        const scripted = interaction?.missing && interaction.scripted;
        if (!scripted) return '{"decision":"proceed"}';
        return JSON.stringify(latest.includes(interaction.missing!.rule) ? { decision: "proceed", check: scripted.check }
            : { decision: "ask", question: scripted.question, options: scripted.options });
    }
    if (interaction) return latest.includes(interaction.request) && !latest.includes("[Fix Outcome:") &&
        task.evidence.every(marker => latest.includes(marker)) ? task.model.fixtureResponse : "Done.";
    return latest.includes("FRESH DIAGNOSTIC PASS") && task.evidence.every(marker => latest.includes(marker))
        ? task.model.fixtureResponse : "NO ISSUES FOUND";
}

async function* workerLines(stream: Readable) {
    let pending = "";
    for await (const chunk of stream.setEncoding("utf8")) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        if (pending.length > 800_000) throw new Error("Oversized worker message");
        for (const line of lines) {
            if (line.length > 800_000) throw new Error("Oversized worker message");
            yield line;
        }
    }
    if (pending.startsWith(FRAME)) throw new Error("Interrupted worker message");
}

export async function runWorker(task: Task, workspace: string, project: string, env: NodeJS.ProcessEnv, isolation?: Isolation, routes?: Live["routes"], record: RecordEvidence = () => {},
    completeModel: typeof replayCompletion = replayCompletion, signal?: AbortSignal) {
    const model: ModelRecord[] = [];
    const trace: Trace[] = [];
    const proposals = new Set<string>();
    const questions: AskedQuestion[] = [];
    let pendingQuestion: { question: string; options: string[] } | undefined;
    const session = randomUUID();
    let evidenceSequence = 0;
    const started = performance.now();
    const persist = (entry: object) => record({ schema: 1, ...entry, session,
        sequence: ++evidenceSequence, elapsedMs: Math.round(performance.now() - started) });
    const refusals: string[] = [];
    const name = isolation ? "fixd-eval-" + randomUUID() : undefined;
    const settings: WorkerSettings = { project: isolation ? containerProject(task) : project, approve: task.execution.approve, allowed: task.allowed,
        ...(task.interaction && { interaction: { request: task.interaction.request, commands: task.interaction.commands,
            checkRuntimes: task.interaction.checkRuntimes } }) };
    const limits = {
        FIXD_CONTEXT_DOCS: "off",
        ...(task.version >= 2 ? { FIXD_METER_DIAGNOSTICS: "1" } : {}),
        ...(task.budgets.toolMs ? { FIXD_TOOL_TIMEOUT_MS: String(task.budgets.toolMs) } : {}),
        ...(task.version === 1 && task.id === "missing-dependency" ? { FIXD_REPLAY_PRISMA_V1: "1" } : {}),
        // The controller enforces the provider deadline, so the worker must not give up first.
        ...(task.interaction && task.budgets.providerMs ? { FIXD_REQUEST_TIMEOUT_MS: String(task.budgets.providerMs + 5000) } : {}),
        FIXD_BUDGET_ELAPSED_MS: String(task.budgets.timeoutMs),
        FIXD_BUDGET_MODEL_CALLS: String(task.budgets.requests),
        FIXD_BUDGET_REPAIRS: String(task.budgets.repairs),
        FIXD_BUDGET_TOOL_CALLS: String(task.budgets.toolCalls),
    };
    const command = isolation
        ? { bin: "docker", args: [...containerArgs(isolation.image, workspace, settings.project, name), "-i",
            "--mount", engineMount(isolation.runtime),
            ...Object.entries(limits).flatMap(([key, value]) => ["--env", key + "=" + value]),
            "--entrypoint", "node", isolation.image, "/engine/evaluation/replay/worker.js", "--worker"] }
        : { bin: process.execPath, args: ["--import", path.join(repositoryRoot, "node_modules/tsx/dist/loader.mjs"),
            fileURLToPath(new URL("./worker.ts", import.meta.url)), "--worker"] };
    const detached = !isolation && process.platform !== "win32";
    const child = spawn(command.bin, command.args, { cwd: project, env: isolation ? process.env : { ...env, ...limits }, detached,
        stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    let transportError = false;
    child.on("error", () => { transportError = true; });
    const closed = new Promise<number | null>(resolve => { child.once("close", resolve); });
    let timedOut = false;
    let cancelled = false;
    const cancellation = new AbortController();
    const cancel = () => cancellation.abort();
    child.once("exit", cancel);
    const stop = () => {
        try {
            if (detached && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
        } catch { /* The worker may have already exited. */ }
    };
    let forced: ReturnType<typeof setTimeout> | undefined;
    const drain = () => {
        cancel();
        child.stdin.end();
        forced ??= setTimeout(stop, 250);
    };
    const abort = () => { cancelled = true; drain(); };
    const terminate = setTimeout(() => { timedOut = true; drain(); },
        Math.max(1, task.budgets.timeoutMs - (performance.now() - started)));
    child.stdin.write(JSON.stringify(settings) + "\n");
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    let requestNumber = 0;
    let telemetryError = false;
    let completed = false;
    let inputBytes = 0;
    let outputReserved = 0;
    let inputTokensEstimated = 0;
    try {
        for await (const line of workerLines(child.stdout)) {
            if (!line.startsWith(FRAME)) continue;
            const event = JSON.parse(line.slice(FRAME.length));
            if (completed) throw new Error("Unexpected frame after terminal message");
            if (event.kind === "telemetry-error") {
                telemetryError = true;
                persist({ kind: "worker-telemetry-error", eventKind: hasEvidenceSchema(event.eventKind) ? event.eventKind : null });
                continue;
            }
            if (event.kind === "telemetry") {
                const row = evidenceEvent(event.event);
                if (trace.length >= 4096 || event.sequence !== trace.length + 1 || !row)
                    throw new Error("Invalid worker telemetry");
                if (row.kind === "telemetry-loss") telemetryError = true;
                trace.push(row);
                persist({ kind: "worker-event", workerSequence: event.sequence, event: row });
                continue;
            }
            if (event.kind === "done") {
                if (event.sequence !== trace.length || trace.filter(row => row.kind === "summary").length !== 1)
                    throw new Error("Incomplete worker telemetry");
                completed = true;
                child.stdin.end();
                continue;
            }
            if (event.kind === "worker-error") { transportError = true; continue; }
            if (event.kind === "question") {
                if (!task.interaction || typeof event.question !== "string" || questions.length >= 12)
                    throw new Error("Unexpected worker question");
                const secret = routes?.diagnose.endpoint.apiKey;
                const options = pendingQuestion && pendingQuestion.question === event.question ? pendingQuestion.options : [];
                const asked = { question: redactContext(event.question, secret).slice(0, 500),
                    options: options.map(option => redactContext(option, secret)) };
                const { missing } = task.interaction;
                const aboutMissingRule = !!missing && new RegExp(missing.topic, "i").test([asked.question, ...asked.options].join("\n"));
                questions.push({ ...asked, aboutMissingRule });
                persist({ kind: "clarification-question", ...asked, aboutMissingRule });
                child.stdin.write(JSON.stringify({ answer: aboutMissingRule ? missing!.rule : NO_PREFERENCE }) + "\n");
                continue;
            }
            if (event.kind !== "request" || event.requestNumber !== ++requestNumber)
                throw new Error("Invalid worker message");
            if (cancellation.signal.aborted) continue;
            if (refusals.length) {
                child.stdin.write("{}\n");
                continue;
            }
            const taskName = event.task as TaskName;
            const messages = (Array.isArray(event.messages) ? event.messages : []) as Message[];
            if (!TASK_NAMES.includes(taskName) || messages.length < 1 || messages.length > 48 ||
                messages.some(message => !["system", "user", "assistant"].includes(message?.role) || typeof message.content !== "string"))
                throw new Error("Invalid model request");
            const route = routes?.[taskName];
            const safe = messages.map(({ role, content }) => ({ role, content: redactContext(content, route?.endpoint.apiKey) }));
            const latestUser = [...safe].reverse().find(message => message.role === "user")?.content ?? "";
            const bytes = Buffer.byteLength(JSON.stringify(safe));
            const estimate = Math.ceil(bytes / 3) + 16 * messages.length;
            const assessing = latestUser.includes(ASSESSMENT_HEADING);
            const repairPrompt = latestUser.includes("FRESH DIAGNOSTIC PASS") || task.interaction !== undefined && !assessing &&
                taskName !== "classify" && latestUser.includes(task.interaction.request);
            const correctivePrompt = repairPrompt && /Previous (?:patch (?:refused \(|failed verification\.)|response contained no usable file edit\.)/.test(latestUser);
            if (!Number.isSafeInteger(event.maxOutput) || event.maxOutput < 16) throw new Error("Invalid output reservation");
            const cap = Math.min(event.maxOutput, task.model.maxOutput, task.budgets.outputTokens - outputReserved);
            const remaining = task.budgets.timeoutMs - (performance.now() - started) - (task.budgets.verificationReserveMs ?? 0);
            if (remaining < 1 || timedOut || model.length >= task.budgets.requests || inputBytes + bytes > task.budgets.inputBytes ||
                inputTokensEstimated + estimate > (task.budgets.inputTokensEstimated ?? Infinity) || cap < 16 ||
                task.version >= 2 && repairPrompt && model.filter(row => row.repairPrompt).length >= task.budgets.repairs) {
                refusals.push(remaining < 1 ? "model admission deadline" : "model budget");
                persist({ kind: "request-refused", reason: refusals.at(-1) });
                child.stdin.write("{}\n");
                continue;
            }
            inputBytes += bytes;
            inputTokensEstimated += estimate;
            outputReserved += cap;
            const row: ModelRecord = { task: taskName, requestHash: digest(JSON.stringify(safe)), requestBytes: bytes,
                evidence: task.evidence.filter(marker => latestUser.includes(marker)),
                repairPrompt, correctivePrompt, proposals: null, repeatedProposal: false, malformedPatch: null,
                context: observeContext(project, latestUser, task.contextFiles ?? [], route?.endpoint.apiKey),
                sourceBlocks: observeSourceBlocks(task, latestUser),
                endpoint: route?.endpoint.name ?? null, provider: route?.endpoint.compatibility ?? null,
                requestedModel: route?.model ?? null, reportedModel: null,
                inputTokens: null, outputTokens: null, cachedTokens: null,
                durationMs: 0, failure: null, dispatched: false, returned: false, retryCount: routes ? 0 : null };
            model.push(row);
            const requestId = randomUUID();
            persist({ kind: "request-reserved", requestId, requestNumber, task: taskName, inputBytes: bytes, inputTokensEstimated: estimate, outputTokens: cap,
                diagnosticMarkers: row.evidence.length, context: row.context, sourceBlocks: row.sourceBlocks, correctivePrompt });
            const requestStart = performance.now();
            try {
                const providerMs = Math.floor(Math.min(remaining, task.budgets.providerMs ?? Infinity));
                const result = route
                    ? await completeModel(safe, taskName, route, cap, providerMs,
                        () => { row.dispatched = true; persist({ kind: "request-dispatched", requestId }); },
                        cancellation.signal, () => persist({ kind: "response-headers", requestId }))
                    : { text: fixtureReply(task, safe), inputTokens: null, outputTokens: null, cachedTokens: null, reportedModel: null };
                row.inputTokens = result.inputTokens;
                row.outputTokens = result.outputTokens;
                row.cachedTokens = result.cachedTokens;
                row.reportedModel = result.reportedModel;
                if (cancellation.signal.aborted || performance.now() - requestStart >= providerMs ||
                    result.text === null || (result.outputTokens !== null && result.outputTokens > cap)) {
                    row.failure = cancellation.signal.aborted ? "cancelled" : performance.now() - requestStart >= providerMs
                        ? "timeout" : "model output limit";
                    refusals.push(row.failure);
                    if (!cancellation.signal.aborted) child.stdin.write("{}\n");
                    continue;
                }
                const parsed = parsePatchOperations(result.text);
                row.proposals = parsed.operations.length;
                row.malformedPatch = parsed.parseErrors.length > 0;
                if (parsed.operations.length) {
                    const identity = digest(JSON.stringify(parsed.operations));
                    row.repeatedProposal = proposals.has(identity);
                    proposals.add(identity);
                }
                if (task.interaction && assessing) {
                    const assessment = parseAssessment(result.text);
                    pendingQuestion = assessment.decision === "ask" ? assessment : undefined;
                    persist({ kind: "assessment", requestId, decision: assessment.decision,
                        undecided: assessment.decision === "proceed" ? assessment.undecided.length : null });
                }
                const delivery = JSON.stringify({ text: result.text }) + "\n";
                if (cancellation.signal.aborted || performance.now() - requestStart >= providerMs) {
                    row.failure = cancellation.signal.aborted ? "cancelled" : "timeout";
                    refusals.push(row.failure);
                    if (!cancellation.signal.aborted) child.stdin.write("{}\n");
                    continue;
                }
                child.stdin.write(delivery);
                row.returned = true;
            } catch (error) {
                row.failure = cancellation.signal.aborted ? "cancelled" : error instanceof ProviderError ? error.kind : "provider adapter failure";
                refusals.push(row.failure);
                if (!cancellation.signal.aborted) child.stdin.write("{}\n");
            } finally {
                row.durationMs = Math.round(performance.now() - requestStart);
                persist({ kind: "request-finished", requestId, returned: row.returned, failure: row.failure,
                    durationMs: row.durationMs, inputTokens: row.inputTokens, outputTokens: row.outputTokens, cachedTokens: row.cachedTokens,
                    proposals: row.proposals, malformedPatch: row.malformedPatch });
            }
        }
    } catch {
        transportError = true;
        stop();
    } finally {
        child.stdin.end();
        if (await closed !== 0) transportError = true;
        clearTimeout(terminate);
        clearTimeout(forced);
        signal?.removeEventListener("abort", abort);
        if (name && (timedOut || cancelled || transportError)) {
            await exec("docker", ["rm", "-f", name], { timeout: 5000 }).catch(() => {});
        }
    }
    const budgetStop = trace.findLast(row => row.kind === "budget-stop");
    const terminal = trace.findLast(row => row.kind === "summary");
    const transactionFailure = trace.findLast(row => row.kind === "patch-stage" &&
        (row.reason === "rollback-failure" || row.reason === "journal-failure"));
    const interruption = timedOut ? "worker deadline" : cancelled ? "cancelled" : telemetryError ? "worker telemetry" :
        transactionFailure?.reason ?? refusals[0] ?? (transportError || !completed || !terminal ? "worker transport"
            : budgetStop?.termination ?? (terminal.termination === "returned" ? null : terminal.termination));
    persist({ kind: "termination", reason: interruption ?? "returned" });
    const counters = trace.findLast(row => row.kind === "counters");
    return { trace, model, questions, inputBytes, inputTokensEstimated, outputReserved, counters: terminal ?? counters,
        complete: interruption === null, refusals, timedOut, cancelled, interruption };
}
