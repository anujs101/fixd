// ─── Gemini adapter ───────────────────────────────────────────────────────────
// Normalizes Google Gemini's generateContent API to OpenAI-compatible format.
// Auth: API key passed as query parameter (?key=...).

import type { Endpoint } from "../endpoints.js";
import { REUSE_CONNECTIONS, type ChatPayload } from "./openai.js";
import { isWholeReply, normalizeStream } from "./stream.js";

function toText(data: any): string | undefined {
  const parts = data?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts.map(part => part?.thought ? "" : part?.text ?? "").join("") : undefined;
}

/** A reply cut off at the output limit is "length", as in the OpenAI format. A blocked prompt has no candidate. */
function toFinishReason(data: any): string | undefined {
  const reason = data?.candidates?.[0]?.finishReason ?? data?.promptFeedback?.blockReason;
  return reason === "MAX_TOKENS" ? "length" : reason ?? undefined;
}

function toUsage(usage: any) {
  return usage && { prompt_tokens: usage.promptTokenCount, completion_tokens: usage.candidatesTokenCount,
    prompt_tokens_details: { cached_tokens: usage.cachedContentTokenCount } };
}

function toGeminiContents(messages: ChatPayload["messages"]) {
  // Gemini uses "contents" array with role: "user" | "model"
  // System instructions go in systemInstruction config
  const systemMessages = messages.filter((m) => m.role === "system");
  const systemInstruction = systemMessages.map((m) => m.content).join("\n\n") || undefined;

  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

  return { contents, systemInstruction };
}

export async function geminiFetch(
  endpoint: Endpoint,
  payload: ChatPayload,
): Promise<Response> {
  const { contents, systemInstruction } = toGeminiContents(payload.messages);

  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      maxOutputTokens: payload.max_tokens ?? 4096,
    },
  };
  if (systemInstruction) {
    body["systemInstruction"] = { parts: [{ text: systemInstruction }] };
  }
  if (payload.temperature !== undefined) {
    (body.generationConfig as any).temperature = payload.temperature;
  }

  // Gemini endpoint format: /v1beta/models/{model}:generateContent
  const url = `${endpoint.baseUrl}/v1beta/models/${payload.model}:${payload.stream ? "streamGenerateContent" : "generateContent"}`;
  const keyParam = endpoint.apiKey ? `?key=${endpoint.apiKey}` : "";
  const streamParam = payload.stream ? `${keyParam ? "&" : "?"}alt=sse` : "";

  const res = await fetch(`${url}${keyParam}${streamParam}`, {
    method: "POST",
    signal: payload.signal,
    redirect: payload.redirect,
    keepalive: REUSE_CONNECTIONS,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) return res;

  if (!payload.stream || isWholeReply(res)) {
    const data = await res.json() as Record<string, unknown>;
    const normalized = {
      usage: toUsage((data as any).usageMetadata),
      choices: [{
        message: { role: "assistant", content: toText(data) },
        finish_reason: toFinishReason(data) ?? "stop",
      }],
    };
    return new Response(JSON.stringify(normalized), {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  }

  return normalizeStream(res, event => ({
    text: toText(event), finish: toFinishReason(event), usage: toUsage(event.usageMetadata), model: event.modelVersion, error: event.error,
  }));
}
