import { contextBytes as estimatedContextBytes, contextLimit, redactContext } from "./context-budget.js";
import { randomUUID } from "node:crypto";
import { BudgetExceeded, consumeBudget, event, remainingMs, requestDeadline } from "./session-budget.js";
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

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, Math.min(ms, remainingMs())));
}

// ─── Fetch with retry (endpoint-agnostic) ─────────────────────────────────────
// Preserves the P0-2 retry behavior: network errors, 429, and 5xx are retried
// with backoff. Auth errors (401/403) throw immediately.

async function fetchWithRetry(
    payload: ChatPayload,
    retries = 3,
    direct?: { endpoint: Endpoint; model: string },
): Promise<Response> {
    // Load config and resolve the endpoint + model for this task
    // The task is embedded in a custom property on the payload (set by callers)
    const task = (payload as any).__task as Task | undefined;
    if (!task) throw new Error("Internal error: payload missing __task");

    const { endpoint, model } = direct ?? getRouting(await getConfig(), task);

    if (!endpoint) {
        throw new Error(
            `No endpoint configured for task "${task}". Run \`fixd config\` to set up endpoints and routing.`
        );
    }

    // Override the model in the payload with the configured model
    const resolvedPayload = { ...payload, model, messages: payload.messages.map(message => ({
        ...message, content: redactContext(message.content, endpoint.apiKey),
    })) };
    delete (resolvedPayload as any).__task;

    const contextBytes = estimatedContextBytes(resolvedPayload.messages as Message[]);
    if (contextBytes + (payload.max_tokens ?? 4096) > contextLimit()) {
        throw new Error("Request exceeds the context budget. Narrow the request or lower reserved output.");
    }
    const requestId = randomUUID();
    consumeBudget({ modelCalls: 1 });
    for (let attempt = 1; attempt <= retries; attempt++) {
        consumeBudget({ inputTokensReserved: contextBytes, outputTokensReserved: payload.max_tokens ?? 4096,
            retries: attempt === 1 ? 0 : 1 });
        const signal = requestDeadline();
        const started = Date.now();
        let res: Response;
        try {
            res = await endpointFetch(endpoint, { ...resolvedPayload, signal });
            event("provider", { requestId, provider: endpoint.compatibility, model, task, attempt,
                contextBytes, durationMs: Date.now() - started, status: res.status });
        } catch (err: any) {
            if (err instanceof BudgetExceeded) throw err;
            event("provider", { requestId, provider: endpoint.compatibility, model, task, attempt,
                contextBytes, durationMs: Date.now() - started, status: signal.aborted ? "timeout" : "network-error" });
            if (signal.aborted) throw new Error("Provider request timed out");
            if (attempt < retries) {
                const wait = attempt * 5;
                const s = spin(`${endpoint.name} network error — retrying in ${wait}s (attempt ${attempt}/${retries})...`);
                await sleep(wait * 1000);
                s.stop();
                continue;
            }
            throw new Error(`${endpoint.name} unreachable: ${err.message}`);
        }

        if (res.ok) return res;

        if (res.status === 429) {
            const retryAfter = res.headers.get("retry-after");
            const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter)
                : retryAfter ? (Date.parse(retryAfter) - Date.now()) / 1000 : NaN;
            const waitSeconds = Number.isFinite(seconds) ? Math.max(0, Math.min(60, seconds)) : attempt * 15;
            if (attempt < retries) {
                const s = spin(`${endpoint.name} rate limited — waiting ${waitSeconds}s (attempt ${attempt}/${retries})...`);
                await sleep(waitSeconds * 1000);
                s.stop();
                continue;
            }
            throw new Error(`${endpoint.name} rate limit exceeded. Wait ${waitSeconds}s and retry.`);
        }

        if (res.status === 401 || res.status === 403) {
            throw new Error(`Invalid API key for endpoint "${endpoint.name}". Check \`fixd config\`.`);
        }

        if (res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504) {
            if (attempt < retries) {
                const wait = attempt * 5;
                const s = spin(`${endpoint.name} unavailable (${res.status}) — retrying in ${wait}s...`);
                await sleep(wait * 1000);
                s.stop();
                continue;
            }
            throw new Error(`${endpoint.name} is currently unavailable. Try again in a moment.`);
        }

        throw new Error(`Provider rejected the request (HTTP ${res.status})`);
    }

    throw new Error(`${endpoint.name} request failed after all retries.`);
}

export async function probeEndpoint(endpoint: Endpoint, model: string): Promise<void> {
    if (!model) throw new Error("No model configured for this endpoint");
    const payload: ChatPayload & { __task: Task } = {
        model, messages: [{ role: "user", content: "Ping" }],
        stream: false, max_tokens: 16, __task: "classify",
    };
    const response = await fetchWithRetry(payload, 1, { endpoint, model });
    const data = await response.json().catch(() => null);
    if (typeof data?.choices?.[0]?.message?.content !== "string") {
        throw new Error("Provider returned an invalid completion response");
    }
}

/** One explicit evaluation request. No preflight, implicit routing, or retry. */
export async function evaluationCompletion(
    messages: Message[], task: Task, route: { endpoint: Endpoint; model: string }, maxTokens: number,
) {
    const payload: ChatPayload & { __task: Task } = {
        model: route.model, messages, stream: false, temperature: 0, redirect: "error",
        max_tokens: maxTokens, __task: task,
    };
    const response = await fetchWithRetry(payload, 1, route);
    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content;
    const usage = data?.usage;
    const metric = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof text !== "string" || data?.choices?.[0]?.finish_reason === "length")
        throw new Error("Invalid or truncated provider completion");
    return { text, inputTokens: metric(usage?.prompt_tokens), outputTokens: metric(usage?.completion_tokens),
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
    } as ChatPayload & { __task: Task });

    const data = (await res.json()) as any;
    const usage = data.usage;
    if (Number.isFinite(usage?.prompt_tokens) || Number.isFinite(usage?.completion_tokens)) {
        event("usage", { input: usage.prompt_tokens ?? null, output: usage.completion_tokens ?? null,
            cachedInput: usage.prompt_tokens_details?.cached_tokens ?? null });
    }
    const choice = data.choices?.[0];
    if (choice?.finish_reason === "length") {
        warn("⚠ agent response was truncated (token limit hit) — output may be incomplete");
    }
    return stripThink(choice?.message?.content ?? "").trim();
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
    } as ChatPayload & { __task: Task });

    if (!res.body) throw new Error("No response body for streaming request");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let visible = "";

    while (true) {
        const { done, value } = await reader.read();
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
    } as ChatPayload & { __task: Task });

    const data = (await res.json()) as any;
    const usage = data.usage;
    if (Number.isFinite(usage?.prompt_tokens) || Number.isFinite(usage?.completion_tokens)) {
        event("usage", { input: usage.prompt_tokens ?? null, output: usage.completion_tokens ?? null,
            cachedInput: usage.prompt_tokens_details?.cached_tokens ?? null });
    }
    const choice = data.choices?.[0];
    if (choice?.finish_reason === "length") {
        warn("⚠ agent response was truncated (token limit hit) — output may be incomplete");
    }
    return stripThink(choice?.message?.content ?? "").trim();
}
