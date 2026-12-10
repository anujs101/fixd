import { afterEach, expect, test, vi } from "vitest";
import matrix from "../../evaluation/live-matrix.example.json";
import { prepareMatrix, runMatrix } from "../../evaluation/live-matrix.js";
import { emptyConfig } from "../../cli/lib/endpoints.js";

function config() {
    return { ...emptyConfig(), endpoints: [
        { name: "configure-me", compatibility: "openai" as const, baseUrl: "https://fixture.test/v1", models: [],
            apiKey: "private-fixture-value" },
    ] };
}

afterEach(() => vi.unstubAllGlobals());

test("dry planning and consent mismatches invoke no provider and expose no credentials", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const plan = prepareMatrix(matrix, config());
    expect(JSON.stringify(plan.publicPlan)).not.toContain("private-fixture-value");
    expect(plan.publicPlan.ceiling.requests).toBe(30);
    await expect(runMatrix(plan, "wrong")).rejects.toThrow(/reviewed plan hash/);
    expect(fetch).not.toHaveBeenCalled();
    expect(() => prepareMatrix({ ...matrix, budgets: { ...matrix.budgets, requests: 29 } }, config())).toThrow(/budget/);
});

test("approved matrix pins model and context variants and grades the response independently", async () => {
    const calls: Array<{ model: string; prompt: string; cap: number }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, request: RequestInit) => {
        expect(url).toBe("https://fixture.test/v1/chat/completions");
        expect(request.redirect).toBe("error");
        const body = JSON.parse(String(request.body));
        const prompt = body.messages[0].content as string;
        calls.push({ model: body.model, prompt, cap: body.max_tokens });
        const text = body.max_tokens === 64
            ? "UNKNOWN"
            : '{"value":"not an allowed value"}';
        return new Response(JSON.stringify({ choices: [{ message: { content: text } }],
            usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    }));
    const plan = prepareMatrix(matrix, config());
    const result = await runMatrix(plan, plan.approval);
    expect(result.requests).toBe(30);
    expect(calls.slice(0, 4).map(c => c.model)).toEqual(["diagnose-model", "diagnose-model", "classify-model", "diagnose-model"]);
    expect(calls[0].prompt).toContain("[docs,");
    expect(calls[4].prompt).not.toContain("[docs,");
    expect(result.rows.every(row => row.outcome === "invalid-proposal" && row.usage[0].inputTokens === 20)).toBe(true);
    expect(result.aggregates.every(row => row.scored === 3 && row.verified === 0)).toBe(true);
});

test("scoring separates a correct diagnosis from a verified configuration change", async () => {
    const { grade } = await import("../../evaluation/live-matrix.js");
    const { default: fixtures } = await import("../../evaluation/live-fixtures.json");
    const task = fixtures.tasks[0];
    expect(grade(task, task.code, '{"value":"legacy"}')).toEqual({ diagnosis: true, outcome: "failed" });
    expect(grade(task, "UNKNOWN", '{"value":"await-async"}')).toEqual({ diagnosis: false, outcome: "verified" });
});
