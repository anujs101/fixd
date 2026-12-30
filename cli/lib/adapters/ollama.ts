// ─── Ollama adapter ──────────────────────────────────────────────────────────
// Normalizes Ollama's /api/chat API to OpenAI-compatible response format.
// Local endpoints typically have no API key.

import type { Endpoint } from "../endpoints.js";
import { REUSE_CONNECTIONS, type ChatPayload } from "./openai.js";
import { normalizeStream } from "./stream.js";

export async function ollamaFetch(
  endpoint: Endpoint,
  payload: ChatPayload,
): Promise<Response> {
  const body: Record<string, unknown> = {
    model: payload.model,
    messages: payload.messages.map((m) => ({
      role: m.role === "system" ? "system" : m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    })),
    stream: payload.stream ?? false,
    options: {} as Record<string, number>,
  };
  if (payload.temperature !== undefined) {
    (body.options as any).temperature = payload.temperature;
  }
  // Ollama uses num_predict for max tokens
  if (payload.max_tokens !== undefined) {
    (body.options as any).num_predict = payload.max_tokens;
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (endpoint.apiKey) {
    headers["Authorization"] = `Bearer ${endpoint.apiKey}`;
  }

  const res = await fetch(`${endpoint.baseUrl}/api/chat`, {
    method: "POST",
    signal: payload.signal,
    redirect: payload.redirect,
    keepalive: REUSE_CONNECTIONS,
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) return res;

  if (!payload.stream) {
    const data = await res.json() as Record<string, unknown>;
    const content = (data as any)?.message?.content;
    const normalized = {
      usage: { prompt_tokens: (data as any).prompt_eval_count, completion_tokens: (data as any).eval_count },
      choices: [{
        message: { role: "assistant", content },
        finish_reason: (data as any)?.done && (data as any).done_reason !== "length" ? "stop" : "length",
      }],
    };
    return new Response(JSON.stringify(normalized), {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  }

  return normalizeStream(res, event => ({
    text: event.message?.content, model: event.model, error: event.error,
    ...(event.done && { finish: event.done_reason === "length" ? "length" : "stop",
      usage: { prompt_tokens: event.prompt_eval_count, completion_tokens: event.eval_count } }),
  }));
}
