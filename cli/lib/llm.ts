import { setTimeout as sleep } from "node:timers/promises";
import { sessionInteraction } from "./session-interaction.js";
import { contextBytes as estimatedContextBytes, contextLimit, redactContext } from "./context-budget.js";
import { randomUUID } from "node:crypto";
import { BudgetExceeded, budgetCovers, consumeBudget, event, modelRequestTimeout, quietDeadline, remainingMs, requestDeadline } from "./session-budget.js";
// ─── Endpoint-based LLM client ────────────────────────────────────────────────
// Routes every LLM call through the endpoint abstraction layer. No hardcoded
// providers. No hardcoded base URLs. Every request goes to whichever endpoint
// is configured for the task type.
//
// Required config: ~/.config/fixd/config.json (endpoints + task routing)
// Legacy env vars (GROQ_API_KEY, etc.) are auto-migrated on first run.

import { spin, spinnerNote, warn } from "./display.js";
import { getConfig, getRouting, type Endpoint, type TaskName } from "./endpoints.js";
import { endpointFetch, type ChatPayload } from "./adapters/dispatch.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type Task = TaskName;

export interface Message {
    role: "user" | "assistant" | "system";
    content: string;
}

// ─── Model routing (task type → model size hint) ──────────────────────────────
// This is a HINT for endpoint selection. The actual endpoint+model is determined
// by the user's config.json routing table. This function is kept for backward
// compatibility with callers that use pickModel() directly.

const CODE_INTENT_RE =
    /\b(generat|scaffold|creat|write|build|implement|code|file|class|function|component)\b/i;

const ANALYSIS_INTENT_RE =
    /\b(analys|analyze|summary|overview|review|fix|debug|refactor|diagnos|issue|error|problem|implement|migrat)\b/i;

export function pickModel(task: Task, prompt?: string): "small" | "large" {
    switch (task) {
        case "generate":
        case "diagnose":
            return "large";
        case "classify":
        case "explain":
            return "small";
        case "chat":
            if (!prompt) return "small";
            if (prompt.includes("--- PROJECT FILES") || prompt.includes("--- FILE:")) return "large";
            if (prompt.includes("```")) return "large";
            if (CODE_INTENT_RE.test(prompt) || ANALYSIS_INTENT_RE.test(prompt)) return "large";
            return "small";
    }
}

// ─── Task-aware LLM parameters ──────────────────────────────────────────────────

export function taskParams(task: Task): { temperature: number; max_tokens: number } {
    switch (task) {
        case "classify":
            return { temperature: 0.1, max_tokens: 512 };
        case "explain":
            return { temperature: 0.5, max_tokens: 2048 };
        case "generate":
            return { temperature: 0.7, max_tokens: 8192 };
        case "diagnose":
            return { temperature: 0.3, max_tokens: 8192 };
        case "chat":
            return { temperature: 0.7, max_tokens: 4096 };
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

type ProviderFailure = "cancelled" | "configuration" | "authentication" | "rate-limit" | "timeout" |
    "network" | "unavailable" | "rejected" | "invalid-response" | "output-limit";

type ProviderRoute = {
    task: Task;
    endpoint: string | null;
    model: string | null;
};

const failureLabels: Record<ProviderFailure, string> = {
    cancelled: "Provider request cancelled",
    configuration: "No complete model route configured. Run `fixd config`.",
    authentication: "Invalid API key or insufficient endpoint permissions",
    "rate-limit": "Provider rate limit exceeded",
    timeout: "Provider request timed out",
    network: "Could not connect to the provider",
    unavailable: "Provider temporarily unavailable",
    rejected: "Provider rejected the request",
    "invalid-response": "Provider returned an invalid completion response",
    "output-limit": "The model reached its output limit before giving an answer",
};

export class ProviderError extends Error {
    constructor(readonly kind: ProviderFailure, readonly route: ProviderRoute, readonly status?: number, detail?: string) {
        const selected = route.endpoint === null ? "" : ` @ ${JSON.stringify(route.endpoint)}`;
        const model = route.model === null ? "" : ` / ${JSON.stringify(route.model)}`;
        const http = status === undefined ? "" : ` (HTTP ${status})`;
        super(`[${route.task}${selected}${model}] ${detail ?? failureLabels[kind]}${http}`);
        this.name = "ProviderError";
    }
}

type Failure = { kind: ProviderFailure; retryable: boolean; detail?: string };

/** A failure found while reading a reply whose HTTP status was fine. */
class ReplyError extends Error {
    constructor(readonly failure: Failure) { super(failure.kind); }
}

const DROPPED: Failure = { kind: "network", retryable: true, detail: "The connection dropped before the reply was finished" };

function httpFailure(status: number): Failure {
    if (status === 401 || status === 403) return { kind: "authentication", retryable: false };
    if (status === 429) return { kind: "rate-limit", retryable: true };
    if (status === 408 || status === 504) return { kind: "timeout", retryable: true };
    if ([500, 502, 503, 529].includes(status)) return { kind: "unavailable", retryable: true };
    return { kind: "rejected", retryable: false };
}

function retryDelay(response: Response | undefined, attempt: number, kind: ProviderFailure): number {
    if (kind !== "rate-limit") return attempt * 5;
    const retryAfter = response?.headers.get("retry-after");
    const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter)
        : retryAfter ? (Date.parse(retryAfter) - Date.now()) / 1000 : NaN;
    return Number.isFinite(seconds) ? Math.max(0, Math.min(60, seconds)) : attempt * 15;
}

type Completion = {
    content: string;
    finishReason?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    model?: unknown;
    route: ProviderRoute;
};
type RequestOptions = {
    retries?: number;
    direct?: { endpoint: Endpoint; model: string };
    timeoutMs?: number;
    keepTruncatedUsage?: boolean;
    cancellation?: AbortSignal;
    onDispatch?: () => void;
    onHeaders?: () => void;
    onText?: (textSoFar: string) => void;
};

/** How long a model may send nothing. Some reason for over a minute before their first word. */
const QUIET_MS = 120_000;
/** Models that refused a streamed request and then accepted a plain one. */
const wholeRepliesOnly = new Set<string>();

/** Send one request and read its whole reply. Failures are retried only while nothing partial can be mistaken for an answer. */
async function complete(payload: ChatPayload & { __task: Task }, options: RequestOptions = {}): Promise<Completion> {
    const { __task: task, ...body } = payload;
    const { retries = 3, direct, onText } = options;
    const config = direct ? undefined : await getConfig();
    const { endpoint, model } = direct ?? getRouting(config!, task);
    const route: ProviderRoute = {
        task,
        endpoint: endpoint?.name ?? (config?.routing[task]?.endpoint || null),
        model: typeof model === "string" && model.trim() ? model : null,
    };
    if (!endpoint || !route.model) throw new ProviderError("configuration", route);

    const resolvedPayload = { ...body, model, messages: body.messages.map(message => ({
        ...message, content: redactContext(message.content, endpoint.apiKey),
    })) };
    const contextBytes = estimatedContextBytes(resolvedPayload.messages as Message[]);
    if (contextBytes + (payload.max_tokens ?? 4096) > contextLimit()) {
        throw new Error("Request exceeds the context budget. Narrow the request or lower reserved output.");
    }

    const requestId = randomUUID();
    const target = `${endpoint.baseUrl} ${route.model}`;
    let stream = !!payload.stream && !wholeRepliesOnly.has(target);
    consumeBudget({ modelCalls: 1 });
    for (let attempt = 1; ; attempt++) {
        consumeBudget({ inputTokensReserved: contextBytes, outputTokensReserved: payload.max_tokens ?? 4096,
            retries: attempt === 1 ? 0 : 1 });
        const quietMs = modelRequestTimeout(QUIET_MS);
        const watch = payload.stream ? quietDeadline(quietMs) : undefined;
        const deadline = watch?.signal ?? requestDeadline(options.timeoutMs ?? modelRequestTimeout());
        const signal = options.cancellation ? AbortSignal.any([deadline, options.cancellation]) : deadline;
        const started = Date.now();
        const active = () => {
            watch?.active();
            const seconds = Math.round((Date.now() - started) / 1000);
            if (watch && seconds >= 10) spinnerNote(`still receiving the reply, ${seconds}s`);
        };
        let res: Response | undefined;
        let failure: Failure;
        try {
            signal.throwIfAborted();
            event("model-stage", { requestId, stage: "dispatch" });
            options.onDispatch?.();
            res = await endpointFetch(endpoint, { ...resolvedPayload, stream, signal });
            active();
            options.onHeaders?.();
            event("model-stage", { requestId, stage: "headers", status: res.status });
            if (res.ok) {
                event("provider", { requestId, provider: endpoint.compatibility, ...route, attempt,
                    contextBytes, durationMs: Date.now() - started, status: res.status });
                const reply = await readReply(res, signal, { stream, active, onText, keepTruncatedUsage: options.keepTruncatedUsage });
                if (payload.stream && !stream) wholeRepliesOnly.add(target);
                event("model-stage", { requestId, stage: "response" });
                const { usage } = reply;
                if (Number.isFinite(usage?.prompt_tokens) || Number.isFinite(usage?.completion_tokens)) {
                    event("usage", { requestId, ...route, input: usage!.prompt_tokens ?? null,
                        output: usage!.completion_tokens ?? null, cachedInput: usage!.prompt_tokens_details?.cached_tokens ?? null });
                }
                return { ...reply, route };
            }
            failure = httpFailure(res.status);
            void res.body?.cancel().catch(() => {});
            // Some servers do not accept streaming or its options. Ask once for the whole reply instead.
            if (stream && (res.status === 400 || res.status === 422)) {
                stream = false;
                failure.retryable = true;
            }
        } catch (error) {
            if (error instanceof BudgetExceeded) throw error;
            failure = requestFailure(error, signal, res, watch?.quiet() ? quietMs : undefined, !!watch);
        } finally {
            watch?.stop();
            if (watch) spinnerNote("");
        }

        if (res?.ok) event("provider-response-error", { requestId, ...route, status: res.status, failure: failure.kind });
        else event("provider", { requestId, provider: endpoint.compatibility, ...route, attempt,
            contextBytes, durationMs: Date.now() - started, status: res?.status ?? null, failure: failure.kind });
        event("model-stage", { requestId, stage: "failure", failure: failure.kind });
        const error = new ProviderError(failure.kind, route, res?.ok ? undefined : res?.status, failure.detail);
        if (!failure.retryable || attempt >= retries) throw error;
        if (failure.kind === "rejected") continue;
        const wait = retryDelay(res, attempt, failure.kind);
        const spinner = spin(`${error.message} — retrying in ${wait}s`);
        try { await sleep(Math.min(wait * 1000, remainingMs()), undefined, { signal: sessionInteraction()?.signal }); } finally { spinner.stop(); }
    }
}

function requestFailure(error: unknown, signal: AbortSignal, res: Response | undefined, quietMs: number | undefined, watched: boolean): Failure {
    if (signal.aborted) {
        if (signal.reason?.name !== "TimeoutError") return { kind: "cancelled", retryable: false };
        return { kind: "timeout", retryable: false, detail: quietMs !== undefined
            ? `The model sent nothing for ${Math.round(quietMs / 1000)}s, so Fixd stopped waiting. FIXD_REQUEST_TIMEOUT_MS changes this limit.`
            : watched ? "The session's time limit ran out before the reply was finished. FIXD_BUDGET_ELAPSED_MS changes this limit." : undefined };
    }
    if (error instanceof ReplyError) return error.failure;
    if (error instanceof SyntaxError || error instanceof ProviderError) return { kind: "invalid-response", retryable: false };
    return res?.ok ? DROPPED : { kind: "network", retryable: true };
}

/** Body chunks until the end or the deadline. Some transports deliver headers but leave the stream open past it. */
async function* bodyChunks(res: Response, signal: AbortSignal) {
    const reader = res.body?.getReader();
    if (!reader) throw new ReplyError({ kind: "invalid-response", retryable: false });
    const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        for (;;) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) return;
            yield value;
        }
    } finally {
        signal.removeEventListener("abort", cancel);
        void reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

/** Read a reply, streamed or whole. A stream that stops before the provider ends it is an error, never a short answer. */
async function readReply(res: Response, signal: AbortSignal, { stream, active, onText, keepTruncatedUsage }: {
    stream: boolean; active: () => void; onText?: (textSoFar: string) => void; keepTruncatedUsage?: boolean;
}): Promise<Omit<Completion, "route">> {
    const limit = keepTruncatedUsage ? 1024 * 1024 : Infinity;
    const decoder = new TextDecoder();
    const reply: Omit<Completion, "route"> = { content: "" };
    let ended = false;
    const readLine = (line: string) => {
        const data = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (!data) return;
        if (data === "[DONE]") { ended = true; return; }
        const json = JSON.parse(data);
        if (json.error) {
            const code = Number(json.error.code);
            throw new ReplyError(code >= 400 ? httpFailure(code) : { kind: "unavailable", retryable: true });
        }
        const choice = json.choices?.[0];
        if (json.usage) reply.usage = { ...reply.usage, ...json.usage };
        reply.model = json.model ?? reply.model;
        if (choice?.finish_reason) { reply.finishReason = choice.finish_reason; ended = true; }
        if (typeof choice?.delta?.content === "string" && choice.delta.content) {
            reply.content += choice.delta.content;
            onText?.(reply.content);
        }
    };

    let pending = "";
    let size = 0;
    let streamed = false;
    for await (const chunk of bodyChunks(res, signal)) {
        active();
        size += chunk.byteLength;
        if (size > limit) throw new ReplyError({ kind: "invalid-response", retryable: false });
        pending += decoder.decode(chunk, { stream: true });
        // A server may answer a streamed request with one JSON object.
        streamed ||= stream && /^\s*(?:data|event|id|retry)?:/.test(pending);
        if (!streamed) continue;
        const lines = pending.split("\n");
        pending = lines.pop()!;
        lines.forEach(readLine);
    }
    pending += decoder.decode();
    if (streamed) {
        readLine(pending);
        if (!ended) throw new ReplyError(DROPPED);
        return reply;
    }
    const data = JSON.parse(pending);
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" && choice?.finish_reason !== "length")
        throw new ReplyError({ kind: "invalid-response", retryable: false });
    return { content: typeof content === "string" ? content : "", usage: data.usage, finishReason: choice.finish_reason, model: data.model };
}

export async function probeEndpoint(endpoint: Endpoint, model: string): Promise<void> {
    if (!model) throw new Error("No model configured for this endpoint");
    const payload: ChatPayload & { __task: Task } = {
        model, messages: [{ role: "user", content: "Ping" }],
        stream: false, max_tokens: 16, __task: "classify",
    };
    await complete(payload, { retries: 1, direct: { endpoint, model } });
}

/** One explicit evaluation request. No preflight, implicit routing, or retry. */
export async function evaluationCompletion(
    messages: Message[], task: Task, route: { endpoint: Endpoint; model: string }, maxTokens: number, timeoutMs?: number,
) {
    const { text, inputTokens, outputTokens, cachedTokens } =
        await requestEvaluation(messages, task, route, maxTokens, timeoutMs, false);
    return { text: text!, inputTokens, outputTokens, cachedTokens };
}

/** Preserve reported usage even when the replay cannot use a truncated completion. */
export function replayCompletion(
    messages: Message[], task: Task, route: { endpoint: Endpoint; model: string }, maxTokens: number, timeoutMs: number,
    onDispatch: () => void, cancellation?: AbortSignal, onHeaders?: () => void,
) {
    return requestEvaluation(messages, task, route, maxTokens, timeoutMs, true, onDispatch, cancellation, onHeaders);
}

async function requestEvaluation(
    messages: Message[], task: Task, route: { endpoint: Endpoint; model: string }, maxTokens: number,
    timeoutMs: number | undefined, keepTruncatedUsage: boolean, onDispatch?: () => void, cancellation?: AbortSignal, onHeaders?: () => void,
) {
    const payload: ChatPayload & { __task: Task } = {
        model: route.model, messages, stream: false, temperature: 0, redirect: "error",
        max_tokens: maxTokens, __task: task,
    };
    const { content, usage, finishReason, model, route: used } = await complete(payload,
        { retries: 1, direct: route, timeoutMs, keepTruncatedUsage, onDispatch, cancellation, onHeaders });
    const metric = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    if (finishReason === "length" && !keepTruncatedUsage) throw new ProviderError("output-limit", used);
    return { text: finishReason === "length" ? null : content,
        reportedModel: typeof model === "string" ? redactContext(model, route.endpoint.apiKey).slice(0, 160) : null,
        inputTokens: metric(usage?.prompt_tokens), outputTokens: metric(usage?.completion_tokens),
        cachedTokens: metric(usage?.prompt_tokens_details?.cached_tokens) };
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Strip <think>...</think> blocks emitted by extended-thinking models */
function stripThink(text: string): string {
    return text.replace(/<think>[\s\S]*?<\/think>/g, "");
}

/** The model's answer. A reply cut off at the output limit is asked for once more with more room, if the limits allow it. */
async function answer(messages: Message[], task: Task, onText?: (textSoFar: string) => void): Promise<string> {
    const { temperature, max_tokens } = taskParams(task);
    const request = { model: "", messages, stream: true, temperature, max_tokens, __task: task }; // complete() sets the model
    const show = onText && ((text: string) => onText(stripThink(text).replace(/<think>[\s\S]*$/, "")));
    let reply = await complete(request, { onText: show });
    if (reply.finishReason !== "length") return stripThink(reply.content).trim();

    // An unfinished thought is not part of the answer.
    const partial = (text: string) => stripThink(text).replace(/<think>[\s\S]*$/, "").trim();
    // Every recorded reply that outgrew 8192 tokens fit in twice that. Small limits need more, since thinking counts too.
    const room = Math.max(4096, max_tokens * 2);
    const input = estimatedContextBytes(messages);
    let limit = max_tokens;
    if (input + room <= contextLimit() && budgetCovers({ modelCalls: 1, inputTokensReserved: input, outputTokensReserved: room })) {
        warn(`The reply was cut off at ${max_tokens} tokens. Asking again with room for ${room}.`);
        try {
            const longer = await complete({ ...request, max_tokens: room }, { onText: show });
            if (longer.finishReason !== "length") return stripThink(longer.content).trim();
            limit = room;
            if (partial(longer.content)) reply = longer;
        } catch (error) {
            if (!(error instanceof ProviderError) || error.kind === "cancelled" || !partial(reply.content)) throw error;
            warn(error.message);
        }
    }
    const text = partial(reply.content);
    if (!text) throw new ProviderError("output-limit", reply.route, undefined,
        `The model used all ${limit} tokens of its output limit before giving an answer`);
    warn(`The reply was cut off at the model's output limit of ${limit} tokens, so it may be incomplete.`);
    return text;
}

/**
 * Single-turn completion. Returns the full response text.
 * onText receives the text so far, and starts over if the request is retried.
 */
export async function ask(
    prompt: string,
    task: Task,
    systemPrompt?: string,
    onText?: (textSoFar: string) => void,
): Promise<string> {
    const messages: Message[] = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: prompt });
    return answer(messages, task, onText);
}

/**
 * Multi-turn conversation — accepts a full message history.
 */
export async function chat(messages: Message[], task: Task): Promise<string> {
    return answer(messages, task);
}
