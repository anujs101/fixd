// ─── Anthropic adapter ────────────────────────────────────────────────────────
// Normalizes Anthropic's /v1/messages API to OpenAI-compatible response format.

import type { Endpoint } from "../endpoints.js";
import { REUSE_CONNECTIONS, type ChatPayload } from "./openai.js";
import { isWholeReply, normalizeStream } from "./stream.js";

/** A reply cut off by either limit is "length", as in the OpenAI format. */
function toFinishReason(reason: string | null | undefined): string | undefined {
  return reason === "max_tokens" || reason === "model_context_window_exceeded" ? "length" : reason ?? undefined;
}

function toUsage(usage: any) {
  return usage && { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens,
    ...(usage.cache_read_input_tokens !== undefined && { prompt_tokens_details: { cached_tokens: usage.cache_read_input_tokens } }) };
}

function toAnthropicMessages(messages: ChatPayload["messages"]) {
  // Anthropic requires messages to alternate user/assistant, no system in array
  const systemMessages = messages.filter((m) => m.role === "system");
  const systemContent = systemMessages.map((m) => m.content).join("\n\n") || undefined;

  const conversation = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

  return { systemContent, conversation };
}

export async function anthropicFetch(
  endpoint: Endpoint,
  payload: ChatPayload,
): Promise<Response> {
  const { systemContent, conversation } = toAnthropicMessages(payload.messages);

  const body: Record<string, unknown> = {
    model: payload.model,
    messages: conversation,
    max_tokens: payload.max_tokens ?? 4096,
  };
  if (systemContent) body["system"] = systemContent;
  if (payload.temperature !== undefined) body["temperature"] = payload.temperature;
  if (payload.stream) body["stream"] = true;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-api-key": endpoint.apiKey ?? "",
    "anthropic-version": "2023-06-01",
  };

  const res = await fetch(`${endpoint.baseUrl}/v1/messages`, {
    method: "POST",
    signal: payload.signal,
    redirect: payload.redirect,
    keepalive: REUSE_CONNECTIONS,
    headers,
    body: JSON.stringify(body),
  });

  if (!res.ok) return res;

  if (!payload.stream || isWholeReply(res)) {
    // Normalize non-streaming response to OpenAI shape
    const data = await res.json() as Record<string, unknown>;
    // Thinking blocks can come before the text.
    const blocks = (data as any)?.content;
    const content = Array.isArray(blocks) ? blocks.map((block: any) => block?.text ?? "").join("") : undefined;
    const normalized = {
      usage: toUsage((data as any).usage),
      choices: [{
        message: { role: "assistant", content },
        finish_reason: toFinishReason((data as any)?.stop_reason) ?? "stop",
      }],
    };
    return new Response(JSON.stringify(normalized), {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  }

  return normalizeStream(res, event => {
    switch (event.type) {
      case "message_start": return { model: event.message?.model, usage: toUsage(event.message?.usage) };
      case "content_block_delta": return { text: event.delta?.type === "text_delta" ? event.delta.text : undefined };
      case "message_delta": return { finish: toFinishReason(event.delta?.stop_reason), usage: toUsage(event.usage) };
      case "error": return { error: event.error ?? {} };
      default: return {};
    }
  });
}
