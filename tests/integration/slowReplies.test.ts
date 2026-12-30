import { execFile, spawnSync } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ask } from "../../cli/lib/llm.js";
import { withSessionBudget } from "../../cli/lib/session-budget.js";
import { withSessionInteraction } from "../../cli/lib/session-interaction.js";

// Each task goes to a different provider type, so one test can run all four side by side.
const PROVIDERS = { openai: "chat", anthropic: "explain", gemini: "generate", ollama: "diagnose" } as const;
type Provider = keyof typeof PROVIDERS;
const names = Object.keys(PROVIDERS) as Provider[];
const LIMITS: Record<Provider, number> = { openai: 4096, anthropic: 2048, gemini: 8192, ollama: 8192 };

const state = vi.hoisted(() => ({ base: "", warnings: [] as string[], notes: [] as string[] }));

vi.mock("../../cli/lib/endpoints.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/endpoints.js")>(),
    getConfig: async () => ({
        version: 1,
        endpoints: names.map(name => ({ name, compatibility: name, baseUrl: `${state.base}/${name}`, apiKey: "local-test-key", models: ["m"] })),
        routing: { classify: { endpoint: "openai", model: "m" },
            ...Object.fromEntries(names.map(name => [PROVIDERS[name], { endpoint: name, model: "m" }])) },
    }),
}));
vi.mock("../../cli/lib/display.js", () => ({
    warn: (text: string) => { state.warnings.push(text); },
    spin: () => ({ stop() {} }),
    spinnerNote: (text: string) => { state.notes.push(text); },
}));
// Retries back off for several real seconds. The tests only need their order.
vi.mock("node:timers/promises", async importOriginal => {
    const actual = await importOriginal<typeof import("node:timers/promises")>();
    return { ...actual, setTimeout: (ms: number, ...rest: [unknown?, object?]) => actual.setTimeout(ms >= 5000 ? 1 : ms, ...rest) };
});

/** What each provider really sends for a piece of text and for the end of a reply. */
const wire: Record<Provider, { text(value: string): string; end(cutOff: boolean): string; idle: string }> = {
    openai: {
        text: value => `data: ${JSON.stringify({ model: "served", choices: [{ delta: { content: value }, finish_reason: null }] })}\n\n`,
        end: cutOff => `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: cutOff ? "length" : "stop" }] })}\n\n`
            + `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3 } })}\n\ndata: [DONE]\n\n`,
        idle: ": keep-alive\n\n",
    },
    anthropic: {
        text: value => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } })}\n\n`,
        end: cutOff => `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: cutOff ? "max_tokens" : "end_turn" }, usage: { output_tokens: 3 } })}\n\n`
            + `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
        idle: `event: ping\ndata: {"type":"ping"}\n\n`,
    },
    gemini: {
        text: value => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: value }], role: "model" } }] })}\r\n\r\n`,
        end: cutOff => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "" }] }, finishReason: cutOff ? "MAX_TOKENS" : "STOP" }],
            usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } })}\r\n\r\n`,
        idle: `data: {"candidates":[{"content":{"role":"model"}}]}\r\n\r\n`,
    },
    ollama: {
        text: value => `${JSON.stringify({ model: "m", message: { role: "assistant", content: value }, done: false })}\n`,
        end: cutOff => `${JSON.stringify({ model: "m", message: { content: "" }, done: true, done_reason: cutOff ? "length" : "stop", prompt_eval_count: 7, eval_count: 3 })}\n`,
        idle: `${JSON.stringify({ message: { content: "", thinking: "hm" }, done: false })}\n`,
    },
};

type Request = { provider: Provider; limit: number; streamed: boolean; attempt: number };
type Reply = (res: ServerResponse, request: Request) => Promise<void> | void;
let server: Server;
let requests: Request[];
let reply: Reply;
let closedEarly: number;

beforeEach(async () => {
    vi.stubEnv("FIXD_REQUEST_TIMEOUT_MS", "1000");
    state.warnings = []; state.notes = []; requests = []; closedEarly = 0;
    server = createServer((req, res) => {
        let body = "";
        req.on("data", chunk => { body += chunk; }).on("end", () => {
            const json = JSON.parse(body);
            const provider = req.url!.split("/")[1] as Provider;
            const request = { provider, limit: json.max_tokens ?? json.generationConfig?.maxOutputTokens ?? json.options?.num_predict,
                streamed: json.stream === true || req.url!.includes("streamGenerateContent"),
                attempt: requests.filter(item => item.provider === provider).length + 1 };
            requests.push(request);
            res.on("close", () => { if (!res.writableEnded) closedEarly++; });
            void Promise.resolve(reply(res, request)).catch(() => res.destroy());
        });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    state.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
});

/** The result of the same question on all four providers. */
async function askAll() {
    const results = await Promise.all(names.map(name => ask("question", PROVIDERS[name]).catch((error: Error) => error)));
    return Object.fromEntries(names.map((name, index) => [name, results[index]])) as Record<Provider, string | Error>;
}
const all = <T>(value: T) => Object.fromEntries(names.map(name => [name, value]));
const attempts = (provider: Provider) => requests.filter(item => item.provider === provider);

test("a reply that takes longer than the wait limit arrives whole while the model keeps sending", async () => {
    reply = async (res, { provider }) => {
        for (let part = 0; part < 7; part++) { res.write(wire[provider].text(`${part} `)); await pause(250); }
        res.end(wire[provider].end(false));
    };
    const started = Date.now();
    expect(await askAll()).toEqual(all("0 1 2 3 4 5 6"));
    expect(Date.now() - started).toBeGreaterThan(1500);
    expect(requests).toHaveLength(4);
    expect(state.warnings).toEqual([]);
});

test("thinking and keep-alive signals count as sending", async () => {
    reply = async (res, { provider }) => {
        for (let part = 0; part < 6; part++) { res.write(wire[provider].idle); await pause(250); }
        res.end(wire[provider].text("answer") + wire[provider].end(false));
    };
    expect(await askAll()).toEqual(all("answer"));
});

test("a model that goes quiet is stopped with a message that says so", async () => {
    reply = (res, { provider }) => { res.write(wire[provider].text("partial")); };
    for (const error of Object.values(await askAll())) {
        expect(error).toMatchObject({ name: "ProviderError", kind: "timeout" });
        expect((error as Error).message).toContain("sent nothing for 1s");
        expect((error as Error).message).toContain("FIXD_REQUEST_TIMEOUT_MS");
    }
    expect(requests).toHaveLength(4);
    await vi.waitFor(() => expect(closedEarly).toBe(4));
});

test("a reply cut off at the output limit is asked for again with more room", async () => {
    reply = (res, { provider, attempt }) => {
        res.end(attempt === 1 ? wire[provider].text("half an ans") + wire[provider].end(true)
            : wire[provider].text("whole answer") + wire[provider].end(false));
    };
    expect(await askAll()).toEqual(all("whole answer"));
    for (const name of names) {
        expect(attempts(name).map(item => item.limit)).toEqual([LIMITS[name], Math.max(4096, LIMITS[name] * 2)]);
    }
    expect(state.warnings).toHaveLength(4);
    expect(state.warnings.join("\n")).toContain("cut off at 8192 tokens");
});

test("a dropped connection never passes a partial reply off as complete", async () => {
    reply = async (res, { provider, attempt }) => {
        res.write(wire[provider].text(attempt === 1 ? "partial" : "whole"));
        await pause(20);
        // A clean close and a reset both end the reply before the provider said it was finished.
        if (attempt > 1) res.end(wire[provider].end(false));
        else if (provider === "gemini" || provider === "ollama") res.destroy();
        else res.end();
    };
    expect(await askAll()).toEqual(all("whole"));
    expect(requests).toHaveLength(8);

    requests = [];
    reply = async (res, { provider }) => { res.write(wire[provider].text("partial")); await pause(20); res.destroy(); };
    for (const error of Object.values(await askAll())) {
        expect(error).toMatchObject({ name: "ProviderError", kind: "network" });
        expect((error as Error).message).toContain("dropped before the reply was finished");
    }
    expect(requests).toHaveLength(12);
});

test("an error sent in the middle of a reply is retried, and its text is not shown", async () => {
    const broken: Record<Provider, string> = {
        openai: `data: {"error":{"code":502,"message":"private detail"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}\n\n`,
        anthropic: `event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"private detail"}}\n\n`,
        gemini: `data: {"error":{"code":503,"message":"private detail"}}\r\n\r\n`,
        ollama: `{"error":"private detail"}\n`,
    };
    reply = (res, { provider }) => { res.end(wire[provider].text("partial") + broken[provider]); };
    for (const error of Object.values(await askAll())) {
        expect(error).toMatchObject({ name: "ProviderError", kind: "unavailable" });
        expect((error as Error).message).not.toContain("private detail");
    }
    expect(requests).toHaveLength(12);
});

test("text split anywhere across network chunks is put back together", async () => {
    const answer = "naïve → 修复 ✅\nline two";
    reply = async (res, { provider }) => {
        const bytes = Buffer.from(wire[provider].text(answer) + wire[provider].end(false));
        for (let at = 0; at < bytes.length; at += 5) { res.write(bytes.subarray(at, at + 5)); if (at % 50 === 0) await pause(1); }
        res.end();
    };
    expect(await askAll()).toEqual(all(answer));
});

test("a reply that is cut off twice is returned with a warning and not asked for a third time", async () => {
    reply = (res, { attempt }) => { res.end(wire.ollama.text(`part ${attempt}`) + wire.ollama.end(true)); };
    await expect(ask("question", "diagnose")).resolves.toBe("part 2");
    expect(requests).toHaveLength(2);
    expect(state.warnings.at(-1)).toContain("may be incomplete");
});

test("a model that spends its whole limit thinking is reported, not returned as an empty answer", async () => {
    reply = res => { res.end(wire.ollama.text("<think>still going") + wire.ollama.end(true)); };
    const error = await ask("question", "diagnose").catch((e: Error) => e) as Error;
    expect(error).toMatchObject({ name: "ProviderError", kind: "output-limit" });
    expect(error.message).toContain("16384 tokens");
});

test("a provider that refuses the larger limit leaves the partial reply in place", async () => {
    reply = (res, { provider, limit }) => {
        if (limit > 8192) { res.statusCode = 400; res.end(`{"error":{"message":"max_tokens too large"}}`); return; }
        res.end(wire[provider].text("partial") + wire[provider].end(true));
    };
    await expect(ask("question", "diagnose")).resolves.toBe("partial");
    expect(state.warnings.at(-1)).toContain("may be incomplete");
});

test("a cut-off reply is not asked for again when the session budget cannot cover it", async () => {
    reply = (res, { provider }) => { res.end(wire[provider].text("partial") + wire[provider].end(true)); };
    await withSessionBudget(async () => {
        await expect(ask("question", "diagnose")).resolves.toBe("partial");
        expect(requests).toHaveLength(1);
        // The check itself must not end the session.
        await expect(ask("question", "explain")).resolves.toBe("partial");
    }, undefined, { outputTokensReserved: 12_000 });
    expect(state.warnings.at(-1)).toContain("may be incomplete");
});

test("a server that only accepts whole replies still works, and is remembered", async () => {
    reply = (res, { streamed }) => {
        if (streamed) { res.statusCode = 400; res.end(`{"error":{"message":"stream is not supported"}}`); return; }
        res.end(JSON.stringify({ choices: [{ message: { content: "whole" }, finish_reason: "stop" }] }));
    };
    await expect(ask("question", "chat")).resolves.toBe("whole");
    await expect(ask("question", "chat")).resolves.toBe("whole");
    expect(requests.map(item => item.streamed)).toEqual([true, false, false]);
});

test("the session's own time limit is named when it ends a reply that is still arriving", async () => {
    reply = async (res, { provider }) => { for (;;) { res.write(wire[provider].text("more ")); await pause(100); if (res.closed) return; } };
    const error = await withSessionBudget(() => ask("question", "chat").catch((e: Error) => e), undefined, { elapsedMs: 600 }) as Error;
    expect(error).toMatchObject({ name: "ProviderError", kind: "timeout" });
    expect(error.message).toContain("session's time limit");
    expect(error.message).toContain("FIXD_BUDGET_ELAPSED_MS");
});

test("cancelling stops a reply that is still arriving", async () => {
    const user = new AbortController();
    reply = async (res, { provider }) => {
        res.write(wire[provider].text("partial"));
        await pause(50);
        user.abort();
    };
    const error = await withSessionInteraction({ signal: user.signal, confirm: async () => true, observe() {} } as never,
        () => ask("question", "chat").catch((e: Error) => e));
    expect(error).toMatchObject({ name: "ProviderError", kind: "cancelled" });
    expect(requests).toHaveLength(1);
    await vi.waitFor(() => expect(closedEarly).toBe(1));
});

test("progress reports the text so far and starts over on a retry", async () => {
    reply = async (res, { provider, attempt }) => {
        res.write(wire[provider].text(attempt === 1 ? "lost" : "a"));
        await pause(20);
        if (attempt === 1) res.destroy();
        else { res.write(wire[provider].text("b")); await pause(20); res.end(wire[provider].end(false)); }
    };
    const seen: string[] = [];
    await expect(ask("question", "chat", undefined, text => seen.push(text))).resolves.toBe("ab");
    expect(seen).toEqual(["lost", "a", "ab"]);
});

test("a whole reply from a server that ignores streaming is read, and its cut-off is noticed", async () => {
    const whole: Record<Provider, (text: string, cutOff: boolean) => object> = {
        openai: (content, cutOff) => ({ choices: [{ message: { content }, finish_reason: cutOff ? "length" : "stop" }] }),
        anthropic: (text, cutOff) => ({ content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text }], stop_reason: cutOff ? "max_tokens" : "end_turn" }),
        gemini: (text, cutOff) => ({ candidates: [{ content: { parts: [{ text: "hidden", thought: true }, { text }] }, finishReason: cutOff ? "MAX_TOKENS" : "STOP" }] }),
        ollama: (content, cutOff) => ({ message: { content }, done: true, done_reason: cutOff ? "length" : "stop" }),
    };
    reply = (res, { provider, attempt }) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(whole[provider](attempt === 1 ? "half" : "whole answer", attempt === 1), null, provider === "ollama" ? 0 : 2));
    };
    expect(await askAll()).toEqual(all("whole answer"));
    expect(requests).toHaveLength(8);
});

test("token usage is counted for streamed replies, including one that was cut off", async () => {
    reply = (res, { provider, attempt }) => { res.end(wire[provider].text("text") + wire[provider].end(attempt === 1)); };
    const events: Record<string, unknown>[] = [];
    await withSessionInteraction({ confirm: async () => true, observe: (entry: Record<string, unknown>) => { events.push(entry); } } as never,
        () => withSessionBudget(() => ask("question", "diagnose")));
    expect(events.filter(entry => entry.kind === "usage").map(({ input, output }) => [input, output])).toEqual([[7, 3], [7, 3]]);
    expect(events.find(entry => entry.kind === "summary")).toMatchObject({ modelCalls: 2, measuredOutputTokens: 6, termination: "returned" });
});

test("a long reply shows that it is still arriving", async () => {
    reply = async (res, { provider }) => {
        for (let part = 0; part < 3; part++) { res.write(wire[provider].text("x")); await pause(20); }
        res.end(wire[provider].end(false));
    };
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now += 6000);
    try { await ask("question", "chat"); } finally { clock.mockRestore(); }
    expect(state.notes.some(note => /still receiving the reply, \d+s/.test(note))).toBe(true);
    expect(state.notes.at(-1)).toBe("");
});

// The compiled binary runs on Bun, which resends a request by itself when a reused connection drops.
test.skipIf(spawnSync("bun", ["--version"]).status !== 0)("Bun never joins a dropped reply to the next one", async () => {
    reply = async (res, { provider, attempt }) => {
        res.write(wire[provider].text(`part ${attempt}`));
        await pause(20);
        if (attempt === 2) res.destroy();
        else res.end(wire[provider].end(false));
    };
    const script = `
        const { endpointFetch } = await import(${JSON.stringify(fileURLToPath(new URL("../../cli/lib/adapters/dispatch.ts", import.meta.url)))});
        const read = async name => {
            const endpoint = { name, compatibility: name, baseUrl: ${JSON.stringify(state.base)} + "/" + name, models: ["m"] };
            const response = await endpointFetch(endpoint, { model: "m", messages: [{ role: "user", content: "question" }], stream: true });
            return response.text().catch(() => "dropped");
        };
        const results = {};
        for (const name of ${JSON.stringify(names)}) { await read(name); results[name] = await read(name); }
        console.log(JSON.stringify(results));
        process.exit();`;
    const { stdout } = await promisify(execFile)("bun", ["-e", script], { timeout: 15_000 });
    expect(JSON.parse(stdout)).toEqual(all("dropped"));
    expect(requests).toHaveLength(8);
});
