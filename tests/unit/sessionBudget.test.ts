import { afterEach, expect, test, vi } from "vitest";
import { BudgetExceeded, consumeBudget, requestDeadline, withSessionBudget } from "../../cli/lib/session-budget.js";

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
