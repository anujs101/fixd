import { setTimeout as sleep } from "node:timers/promises";
import { sessionInteraction } from "./session-interaction.js";
import { contextBytes as estimatedContextBytes, contextLimit, redactContext } from "./context-budget.js";
import { randomUUID } from "node:crypto";
import { BudgetExceeded, consumeBudget, event, modelRequestTimeout, remainingMs, requestDeadline } from "./session-budget.js";
// ─── Endpoint-based LLM client ────────────────────────────────────────────────
// Routes every LLM call through the endpoint abstraction layer. No hardcoded
// providers. No hardcoded base URLs. Every request goes to whichever endpoint
// is configured for the task type.
//
// Required config: ~/.config/fixd/config.json (endpoints + task routing)
// Legacy env vars (GROQ_API_KEY, etc.) are auto-migrated on first run.

import { spin, warn } from "./display.js";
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
    "network" | "unavailable" | "rejected" | "invalid-response";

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
};

export class ProviderError extends Error {
    constructor(readonly kind: ProviderFailure, readonly route: ProviderRoute, readonly status?: number) {
        const selected = route.endpoint === null ? "" : ` @ ${JSON.stringify(route.endpoint)}`;
        const model = route.model === null ? "" : ` / ${JSON.stringify(route.model)}`;
        const http = status === undefined ? "" : ` (HTTP ${status})`;
        super(`[${route.task}${selected}${model}] ${failureLabels[kind]}${http}`);
        this.name = "ProviderError";
    }
}

type ProviderResponse = { res: Response; route: ProviderRoute; signal: AbortSignal; requestId: string };

function httpFailure(status: number): { kind: ProviderFailure; retryable: boolean } {
    if (status === 401 || status === 403) return { kind: "authentication", retryable: false };
    if (status === 429) return { kind: "rate-limit", retryable: true };
    if (status === 408 || status === 504) return { kind: "timeout", retryable: true };
    if ([500, 502, 503].includes(status)) return { kind: "unavailable", retryable: true };
    return { kind: "rejected", retryable: false };
}

function retryDelay(response: Response | undefined, attempt: number, kind: ProviderFailure): number {
    if (kind !== "rate-limit") return attempt * 5;
    const retryAfter = response?.headers.get("retry-after");
    const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter)
        : retryAfter ? (Date.parse(retryAfter) - Date.now()) / 1000 : NaN;
    return Number.isFinite(seconds) ? Math.max(0, Math.min(60, seconds)) : attempt * 15;
}

async function fetchWithRetry(
    payload: ChatPayload & { __task: Task },
    retries = 3,
    direct?: { endpoint: Endpoint; model: string },
    timeoutMs?: number,
    onDispatch?: () => void,
    cancellation?: AbortSignal,
    onHeaders?: () => void,
): Promise<ProviderResponse> {
    const { __task: task, ...body } = payload;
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
    consumeBudget({ modelCalls: 1 });
    for (let attempt = 1; ; attempt++) {
        consumeBudget({ inputTokensReserved: contextBytes, outputTokensReserved: payload.max_tokens ?? 4096,
            retries: attempt === 1 ? 0 : 1 });
        const deadline = requestDeadline(timeoutMs ?? modelRequestTimeout());
        const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
        const started = Date.now();
        let res: Response | undefined;
        let failure: { kind: ProviderFailure; retryable: boolean };
        try {
            signal.throwIfAborted();
            event("model-stage", { requestId, stage: "dispatch" });
            onDispatch?.();
            res = await endpointFetch(endpoint, { ...resolvedPayload, signal });
            onHeaders?.();
            event("model-stage", { requestId, stage: "headers", status: res.status });
            if (res.ok) {
                event("provider", { requestId, provider: endpoint.compatibility, ...route, attempt,
                    contextBytes, durationMs: Date.now() - started, status: res.status });
                return { res, route, signal, requestId };
            }
            failure = httpFailure(res.status);
            void res.body?.cancel().catch(() => {});
        } catch (error) {
            if (error instanceof BudgetExceeded) throw error;
            failure = signal.aborted ? { kind: signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled", retryable: false }
                : error instanceof SyntaxError || error instanceof ProviderError
                    ? { kind: "invalid-response", retryable: false }
                    : { kind: "network", retryable: true };
        }

        event("provider", { requestId, provider: endpoint.compatibility, ...route, attempt,
            contextBytes, durationMs: Date.now() - started, status: res?.status ?? null, failure: failure.kind });
        event("model-stage", { requestId, stage: "failure", failure: failure.kind });
        const error = new ProviderError(failure.kind, route, res?.status);
        if (!failure.retryable || attempt >= retries) throw error;
        const wait = retryDelay(res, attempt, failure.kind);
        const spinner = spin(`${error.message} — retrying in ${wait}s`);
        try { await sleep(Math.min(wait * 1000, remainingMs()), undefined, { signal: sessionInteraction()?.signal }); } finally { spinner.stop(); }
    }
}

function invalidResponse({ route, signal, requestId, res }: ProviderResponse): ProviderError {
    const kind = signal.aborted ? (signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled") : "invalid-response";
    event("model-stage", { requestId, stage: "failure", failure: kind });
    event("provider-response-error", { requestId, ...route, status: res.status, failure: kind });
    return new ProviderError(kind, route);
}

async function boundedResponse({ res, signal }: ProviderResponse, limit: number) {
    const reader = res.body?.getReader();
    if (!reader) throw new Error("Response body unavailable");
    const chunks: Uint8Array[] = [];
    let size = 0;
    // Some transports deliver headers but leave the response stream open past the deadline.
    const cancel = () => { void reader.cancel(signal.reason).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
        for (;;) {
            signal.throwIfAborted();
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            size += value.byteLength;
            if (size > limit) throw new Error("Provider response too large");
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    } catch (error) {
        void reader.cancel().catch(() => {});
        throw error;
    } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
    }
}

async function readCompletion(response: ProviderResponse, keepTruncatedUsage = false) {
    const consume = boundedResponse(response, keepTruncatedUsage ? 1024 * 1024 : Infinity);
    const data = await consume.catch(() => { throw invalidResponse(response); });
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" && !(keepTruncatedUsage && choice?.finish_reason === "length"))
        throw invalidResponse(response);
    event("model-stage", { requestId: response.requestId, stage: "response" });
    const { usage } = data;
    if (Number.isFinite(usage?.prompt_tokens) || Number.isFinite(usage?.completion_tokens)) {
        event("usage", { requestId: response.requestId, ...response.route, input: usage.prompt_tokens ?? null,
            output: usage.completion_tokens ?? null, cachedInput: usage.prompt_tokens_details?.cached_tokens ?? null });
    }
    return { content: typeof content === "string" ? content : "", usage, finishReason: choice.finish_reason, model: data.model };
}

export async function probeEndpoint(endpoint: Endpoint, model: string): Promise<void> {
    if (!model) throw new Error("No model configured for this endpoint");
    const payload: ChatPayload & { __task: Task } = {
        model, messages: [{ role: "user", content: "Ping" }],
        stream: false, max_tokens: 16, __task: "classify",
    };
    await readCompletion(await fetchWithRetry(payload, 1, { endpoint, model }));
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
    const response = await fetchWithRetry(payload, 1, route, timeoutMs, onDispatch, cancellation, onHeaders);
    const { content, usage, finishReason, model } = await readCompletion(response, keepTruncatedUsage);
    const metric = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    if (finishReason === "length" && !keepTruncatedUsage) throw invalidResponse(response);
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

/**
 * Single-turn completion. Returns the full response text.
 */
export async function ask(
    prompt: string,
    task: Task,
    systemPrompt?: string
): Promise<string> {
    const messages: Message[] = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: prompt });

    const { temperature, max_tokens } = taskParams(task);

    const res = await fetchWithRetry({
        model: "", // overridden by fetchWithRetry
        messages,
        stream: false,
        temperature,
        max_tokens,
        __task: task,
    });

    const { content, finishReason } = await readCompletion(res);
    if (finishReason === "length") warn("⚠ agent response was truncated (token limit hit) — output may be incomplete");
    return stripThink(content).trim();
}

/**
 * Streaming variant — yields text chunks as they arrive.
 */
export async function* askStream(
    prompt: string,
    task: Task,
    systemPrompt?: string
): AsyncGenerator<string> {
    const messages: Message[] = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: prompt });

    const { temperature, max_tokens } = taskParams(task);

    const res = await fetchWithRetry({
        model: "",
        messages,
        stream: true,
        temperature,
        max_tokens,
        __task: task,
    });

    if (!res.res.body) throw invalidResponse(res);

    const reader = res.res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let visible = "";

    while (true) {
        const { done, value } = await reader.read().catch(() => { throw invalidResponse(res); });
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed === "data: [DONE]") continue;
            if (!trimmed.startsWith("data: ")) continue;

            try {
                const json = JSON.parse(trimmed.slice(6));
                const chunk = json.choices?.[0]?.delta?.content;
                if (chunk) {
                    visible += chunk;
                    if (/<think>[\s\S]*$/i.test(visible) && !/<\/think>/i.test(visible)) continue;
                    const stripped = stripThink(visible);
                    if (stripped) yield stripped;
                    visible = "";
                }
            } catch {
                // Malformed chunk — skip
            }
        }
    }
}

/**
 * Multi-turn conversation — accepts a full message history.
 */
export async function chat(messages: Message[], task: Task): Promise<string> {

    // P0-1 fix: follow-up chat turns always use the "large" equivalent endpoint
    const userTurns = messages.filter((m) => m.role === "user").length;
    // P0-1: when conversation has history, prefer the configured chat endpoint
    // (which the user should configure to a capable model)
    const effectiveTask: Task = task;

    const { temperature, max_tokens } = taskParams(effectiveTask);

    const res = await fetchWithRetry({
        model: "",
        messages,
        stream: false,
        temperature,
        max_tokens,
        __task: effectiveTask,
    });

    const { content, finishReason } = await readCompletion(res);
    if (finishReason === "length") warn("⚠ agent response was truncated (token limit hit) — output may be incomplete");
    return stripThink(content).trim();
}
