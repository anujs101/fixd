// ─── OpenAI-compatible adapter ────────────────────────────────────────────────
// Works with any OpenAI-compatible API: Groq, OpenRouter, Together, Fireworks,
// DeepInfra, Azure OpenAI, vLLM, LiteLLM, LM Studio, Open WebUI, custom gateways.
//
// All OpenAI-compatible providers accept the same /chat/completions endpoint
// with minor variations in model names and auth headers.

import type { Endpoint } from "../endpoints.js";

/**
 * If a reused connection drops mid-reply, Bun sends the request again by itself and joins both
 * replies together. A new connection for each request avoids that. Node ignores this option.
 */
export const REUSE_CONNECTIONS = false;

export type ChatPayload = {
  model: string;
  messages: { role: string; content: string }[];
  stream?: boolean;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
  temperature?: number;
  max_tokens?: number;
};

export async function openaiFetch(
  endpoint: Endpoint,
  payload: ChatPayload,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (endpoint.apiKey) {
    headers["Authorization"] = `Bearer ${endpoint.apiKey}`;
  }

  // OpenRouter-specific headers (harmless for other providers)
  if (endpoint.baseUrl.includes("openrouter.ai")) {
    headers["HTTP-Referer"] = "https://github.com/anujs101/fixd";
    headers["X-Title"] = "fixd";
  }

  return fetch(`${endpoint.baseUrl}/chat/completions`, {
    method: "POST",
    signal: payload.signal,
    redirect: payload.redirect,
    keepalive: REUSE_CONNECTIONS,
    headers,
    body: JSON.stringify({ ...payload, signal: undefined, redirect: undefined,
      // Without this, a streamed reply reports no token usage.
      ...(payload.stream && { stream_options: { include_usage: true } }) }),
  });
}
