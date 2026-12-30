import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ask, chat, pickModel } from "../../cli/lib/llm.js";
import { emptyConfig, getConfig, invalidateConfig } from "../../cli/lib/endpoints.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "retry-after": "0" },
  });
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }));
}

// ── Test endpoint config ──────────────────────────────────────────────────────
// Mock loadConfig to return a config with a single "test" endpoint so all
// real LLM calls go through the endpoint routing layer.

function makeTestEndpoint(overrides?: { apiKey?: string }) {
  return {
    name: "Test",
    baseUrl: "https://test.local/v1",
    compatibility: "openai" as const,
    apiKey: overrides?.apiKey ?? "test-key",
    models: ["test-model"],
  };
}

vi.mock("../../cli/lib/endpoints.js", async () => {
  const actual = await vi.importActual("../../cli/lib/endpoints.js") as any;
  let testConfig = {
    version: 1,
    endpoints: [makeTestEndpoint()],
    routing: {
      classify:  { endpoint: "Test", model: "test-model" },
      explain:   { endpoint: "Test", model: "test-model" },
      generate:  { endpoint: "Test", model: "test-model" },
      diagnose:  { endpoint: "Test", model: "test-model" },
      chat:      { endpoint: "Test", model: "test-model" },
    },
  };
  return {
    ...actual,
    loadConfig: vi.fn(async () => testConfig),
    getConfig: vi.fn(async () => testConfig),
    getRouting: actual.getRouting,
    invalidateConfig: vi.fn(() => { testConfig = { ...testConfig }; }),
    __setTestConfig: (c: typeof testConfig) => { testConfig = c; },
  };
});

// Mock display to avoid spinner/sleep noise in tests
vi.mock("../../cli/lib/display.js", () => ({
  printHeader: vi.fn(),
  spin: vi.fn(() => ({ stop: vi.fn() })),
  spinnerNote: vi.fn(),
  section: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  agentSays: vi.fn(),
  printIssue: vi.fn(),
  printFix: vi.fn(),
  prompt: vi.fn(),
  confirm: vi.fn(),
  closePrompt: vi.fn(),
  bye: vi.fn(),
  agentWantsToRun: vi.fn(),
  printCommandResult: vi.fn(),
}));

describe("LLM client", () => {
  beforeEach(() => {
    invalidateConfig();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // ── Model routing tests ──────────────────────────────────────────────────

  test.each([
    ["generate", undefined, "large"],
    ["diagnose", undefined, "large"],
    ["classify", undefined, "small"],
    ["explain", undefined, "small"],
    ["chat", "plain prompt", "small"],
    ["chat", "```ts\nconst x = 1;\n```", "large"],
    ["chat", "--- FILE: src/index.ts ---", "large"],
  ] as const)("pickModel routes %s", (task, prompt, expected) => {
    expect(pickModel(task, prompt)).toBe(expected);
  });

  // ── Basic API call tests ────────────────────────────────────────────────

  test("normal response returns content", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(ask("hi", "classify")).resolves.toBe("hello");
  });

  test("response with think block is stripped", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ choices: [{ message: { content: "<think>reasoning</think>actual response" }, finish_reason: "stop" }] })));
    await expect(ask("hi", "classify")).resolves.toBe("actual response");
  });

  test("finish_reason length returns content without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ choices: [{ message: { content: "partial" }, finish_reason: "length" }] })));
    // Should not throw — finish_reason "length" is a warning, not an error
    await expect(ask("hi", "classify")).resolves.toBe("partial");
  });

  // ── Parameter tests ─────────────────────────────────────────────────────

  test("classify task sends low temperature and small max_tokens", async () => {
    let receivedBody: any;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.body) receivedBody = JSON.parse(init.body as string);
      return jsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    await ask("classify this", "classify");
    expect(receivedBody.temperature).toBe(0.1);
    expect(receivedBody.max_tokens).toBe(512);
  });

  test("generate task sends creative temperature and large max_tokens", async () => {
    let receivedBody: any;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.body) receivedBody = JSON.parse(init.body as string);
      return jsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    await ask("generate a react component", "generate");
    expect(receivedBody.temperature).toBe(0.7);
    expect(receivedBody.max_tokens).toBe(8192);
  });

  test("diagnose task sends precise temperature and large max_tokens", async () => {
    let receivedBody: any;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.body) receivedBody = JSON.parse(init.body as string);
      return jsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    await ask("diagnose this error", "diagnose");
    expect(receivedBody.temperature).toBe(0.3);
    expect(receivedBody.max_tokens).toBe(8192);
  });

  // ── Retry tests ─────────────────────────────────────────────────────────

  test("HTTP 429 retries 3 times then throws after max retries", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: { message: "rate limit" } }, 429));
    vi.stubGlobal("fetch", fetchMock);
    await expect(ask("hi", "classify")).rejects.toThrow(/rate limit/i);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("auth error (401) throws immediately without retry", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: { message: "unauthorized" } }, 401));
    vi.stubGlobal("fetch", fetchMock);
    await expect(ask("hi", "classify")).rejects.toThrow(/Invalid API key/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // ── Chat routing tests ──────────────────────────────────────────────────

  test("chat routes first simple message through configured endpoint", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
    vi.stubGlobal("fetch", fetchMock);
    await chat([{ role: "user", content: "hi" }], "chat");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0];
    expect(url).toContain("test.local");
  });

  // ── Streaming tests ─────────────────────────────────────────────────────

  test("a streamed reply reports its text as it arrives", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => streamResponse([
      'data: {"choices":[{"delta":{"content":"a"}}]}\n',
      'data: {"choices":[{"delta":{"content":"b"}}]}\n',
      "data: [DONE]\n",
    ])));
    const seen: string[] = [];
    await expect(ask("hi", "classify", undefined, text => seen.push(text))).resolves.toBe("ab");
    expect(seen).toEqual(["a", "ab"]);
  });

  test("think blocks are stripped across chunk boundaries, also from progress", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => streamResponse([
      'data: {"choices":[{"delta":{"content":"<think>rea"}}]}\n',
      'data: {"choices":[{"delta":{"content":"son</think>public"}}]}\n',
      "data: [DONE]\n",
    ])));
    const seen: string[] = [];
    await expect(ask("hi", "classify", undefined, text => seen.push(text))).resolves.toBe("public");
    expect(seen.at(-1)).toBe("public");
    expect(seen.join("")).not.toContain("rea");
  });

  test("a stream with only a DONE terminator is an empty reply", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => streamResponse(["data: [DONE]\n"])));
    await expect(ask("hi", "classify")).resolves.toBe("");
  });
});

test("endpoint health requests target each supplied endpoint and model", async () => {
  const { probeEndpoint } = await import("../../cli/lib/llm.js");
  const original = globalThis.fetch;
  const requests: Array<{ url: string; model: string; signal: boolean }> = [];
  try {
    globalThis.fetch = vi.fn(async (url, options) => {
      requests.push({ url: String(url), model: JSON.parse(String(options?.body)).model, signal: Boolean(options?.signal) });
      return jsonResponse({ choices: [{ message: { content: "pong" } }] });
    });
    for (const [name, model] of [["one", "first"], ["two", "second"]]) {
      await probeEndpoint({ name, baseUrl: `https://${name}.test/v1`, compatibility: "openai", models: [model] }, model);
    }
    expect(requests).toEqual([
      { url: "https://one.test/v1/chat/completions", model: "first", signal: true },
      { url: "https://two.test/v1/chat/completions", model: "second", signal: true },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

describe("route-aware failures", () => {
  afterEach(() => vi.unstubAllGlobals());

  test.each([
    [401, "authentication"],
    [429, "rate-limit"],
    [408, "timeout"],
    [503, "unavailable"],
    [529, "unavailable"],
    [400, "rejected"],
  ] as const)("HTTP %i is classified as %s on the actual endpoint and model", async (status, kind) => {
    const { evaluationCompletion } = await import("../../cli/lib/llm.js");
    const fetchMock = vi.fn(async () => jsonResponse({ error: { message: "private provider payload" } }, status));
    vi.stubGlobal("fetch", fetchMock);
    const completion = evaluationCompletion([{ role: "user", content: "fixture" }], "diagnose",
      { endpoint: makeTestEndpoint(), model: "repair-model" }, 16);
    await expect(completion).rejects.toMatchObject({
      name: "ProviderError", kind, status,
      route: { task: "diagnose", endpoint: "Test", model: "repair-model" },
    });
    await expect(completion).rejects.not.toThrow("private provider payload");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("transport failure is reported without logging transport internals or credentials", async () => {
    const { evaluationCompletion } = await import("../../cli/lib/llm.js");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("private transport details"); }));
    const completion = evaluationCompletion([{ role: "user", content: "fixture" }], "diagnose",
      { endpoint: makeTestEndpoint(), model: "repair-model" }, 16);
    await expect(completion).rejects.toMatchObject({
      kind: "network", message: '[diagnose @ "Test" / "repair-model"] Could not connect to the provider',
    });
  });

  test("replay retains reported model and zero cached tokens on truncated output", async () => {
    const { replayCompletion } = await import("../../cli/lib/llm.js");
    const dispatched = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      model: "served-model",
      choices: [{ message: { content: null }, finish_reason: "length" }],
      usage: { prompt_tokens: 50, completion_tokens: 16, prompt_tokens_details: { cached_tokens: 0 } },
    })));
    await expect(replayCompletion([{ role: "user", content: "fixture" }], "diagnose",
      { endpoint: makeTestEndpoint(), model: "repair-model" }, 16, 5_000, dispatched))
      .resolves.toEqual({ text: null, reportedModel: "served-model", inputTokens: 50, outputTokens: 16, cachedTokens: 0 });
    expect(dispatched).toHaveBeenCalledTimes(1);
  });

  test("the provider deadline cancels a body left open after headers", async () => {
    const { replayCompletion } = await import("../../cli/lib/llm.js");
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const cancel = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ cancel }))));
    try {
      const completion = replayCompletion([{ role: "user", content: "fixture" }], "diagnose",
        { endpoint: makeTestEndpoint(), model: "repair-model" }, 16, 5000, () => {}, undefined,
        () => setImmediate(() => controller.abort(new DOMException("Expired", "TimeoutError"))));
      await expect(completion).rejects.toMatchObject({ kind: "timeout" });
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      deadline.mockRestore();
    }
  });

  test.each([new Response("not-json"), jsonResponse({ unexpected: true })])(
    "a malformed successful response is reported on the configured route without retry",
    async response => {
      const fetchMock = vi.fn(async () => response);
      vi.stubGlobal("fetch", fetchMock);
      await expect(ask("fixture", "diagnose")).rejects.toMatchObject({
        kind: "invalid-response", route: { task: "diagnose", endpoint: "Test", model: "test-model" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});

test("an unset task route does not fall back to another configured endpoint", async () => {
  const config = emptyConfig();
  config.endpoints.push(makeTestEndpoint());
  vi.mocked(getConfig).mockResolvedValueOnce(config);
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  try {
    await expect(ask("fixture", "diagnose")).rejects.toMatchObject({
      kind: "configuration", route: { task: "diagnose", endpoint: null, model: null },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

test("an aborted provider request reports a route-aware timeout and does not retry", async () => {
  const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new DOMException("Expired", "TimeoutError")));
  const fetchMock = vi.fn(async () => { throw new Error("Aborted"); });
  vi.stubGlobal("fetch", fetchMock);
  try {
    await expect(ask("fixture", "diagnose")).rejects.toMatchObject({
      kind: "timeout", route: { task: "diagnose", endpoint: "Test", model: "test-model" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    deadline.mockRestore();
    vi.unstubAllGlobals();
  }
});
