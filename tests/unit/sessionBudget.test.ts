import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { BudgetExceeded, consumeBudget, event, modelRequestTimeout, requestDeadline, withSessionBudget } from "../../cli/lib/session-budget.js";

afterEach(() => vi.unstubAllEnvs());

test("attempt reservations share one retry and token budget across a session", async () => {
    vi.stubEnv("FIXD_BUDGET_RETRIES", "1");
    vi.stubEnv("FIXD_BUDGET_INPUT_TOKENS_RESERVED", "100");
    await withSessionBudget(async () => {
        consumeBudget({ modelCalls: 1, inputTokensReserved: 30 });
        consumeBudget({ retries: 1, inputTokensReserved: 30 });
        expect(() => consumeBudget({ retries: 1, inputTokensReserved: 30 })).toThrow(BudgetExceeded);
        expect(() => consumeBudget({ toolCalls: 1 })).toThrow(/retries/);
    });
});

test("the request signal expires inside the remaining session deadline", async () => {
    await withSessionBudget(async () => {
        const signal = requestDeadline(10);
        await new Promise<void>((resolve, reject) => {
            const safety = setTimeout(() => reject(new Error("Deadline signal did not fire")), 250);
            signal.addEventListener("abort", () => { clearTimeout(safety); resolve(); }, { once: true });
        });
        expect(signal.aborted).toBe(true);
    });
});

test("session accounting reaches private storage before the session returns", async () => {
    const root = await mkdtemp(join(tmpdir(), "fixd-session-evidence-"));
    try {
        let file = "";
        await withSessionBudget(async () => {
            consumeBudget({ modelCalls: 1 });
            event("unsupported", { body: "sensitive synthetic response" });
            const [name] = await readdir(join(root, ".fixd"));
            file = join(root, ".fixd", name);
            const text = await readFile(file, "utf8");
            expect(text).toContain('"modelCalls":1');
            expect(text).not.toContain('"kind":"summary"');
            expect(text).not.toContain("sensitive synthetic response");
            expect((await stat(file)).mode & 0o777).toBe(0o600);
        }, root);
        expect(await readFile(file, "utf8")).toContain('"kind":"summary"');
    } finally { await rm(root, { recursive: true, force: true }); }
});

test("the model request timeout is configurable within bounds", () => {
    const previous = process.env.FIXD_REQUEST_TIMEOUT_MS;
    try {
        for (const [value, expected] of [["240000", 240_000], ["", 60_000], ["10", 60_000], ["soon", 60_000], ["99999999", 60_000]] as const) {
            process.env.FIXD_REQUEST_TIMEOUT_MS = value;
            expect(modelRequestTimeout()).toBe(expected);
        }
    } finally {
        if (previous === undefined) delete process.env.FIXD_REQUEST_TIMEOUT_MS;
        else process.env.FIXD_REQUEST_TIMEOUT_MS = previous;
    }
});
