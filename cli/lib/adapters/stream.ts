// ─── Stream normalization ─────────────────────────────────────────────────────
// Re-encodes a provider's native stream as OpenAI-style server-sent events.

export type StreamEvent = {
  text?: string;
  /** Set only when the provider says the reply has ended. "length" means it was cut off. */
  finish?: string;
  usage?: Record<string, unknown>;
  model?: string;
  error?: unknown;
};

/** Some gateways ignore the stream option and send the whole reply at once. */
export const isWholeReply = (res: Response) => !!res.headers.get("content-type")?.includes("application/json");

/**
 * Accepts server-sent events and newline-delimited JSON. Every network chunk produces
 * output, even without text, so the reader can tell a thinking model from a silent one.
 */
export function normalizeStream(res: Response, read: (event: any) => StreamEvent): Response {
  if (!res.body) throw new Error("No response body for streaming request");
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const convert = (line: string): string => {
    const data = line.replace(/^data:/, "").trim();
    if (!data.startsWith("{")) return "";
    const { text, finish, usage, model, error } = read(JSON.parse(data));
    if (error) return `data: ${JSON.stringify({ error })}\n\n`;
    if (!text && !finish && !usage) return "";
    return `data: ${JSON.stringify({ model, usage, choices: [{ delta: { content: text }, finish_reason: finish ?? null }] })}\n\n`;
  };
  const stream = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
      buffer = lines.pop() ?? "";
      controller.enqueue(encoder.encode(lines.map(convert).join("") || ": active\n\n"));
    },
    flush(controller) {
      controller.enqueue(encoder.encode(convert(buffer + decoder.decode())));
    },
  }));
  return new Response(stream, { status: res.status, headers: { "content-type": "text/event-stream" } });
}
