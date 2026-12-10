import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { projectFile } from "./project-path.js";
import { sessionInteraction } from "./session-interaction.js";

const defaults = {
    modelCalls: 30, toolCalls: 60, repairs: 12, retries: 12,
    inputTokensReserved: 2_000_000, outputTokensReserved: 180_000, elapsedMs: 600_000,
};
type Counter = Exclude<keyof typeof defaults, "elapsedMs">;
type EventValue = string | number | boolean | null;

function configuredLimits() {
    const limits = { ...defaults };
    for (const key of Object.keys(limits) as Array<keyof typeof defaults>) {
        const name = key.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase();
        const value = Number(process.env[`FIXD_BUDGET_${name}`]);
        if (Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647) limits[key] = value;
    }
    return limits;
}

export class BudgetExceeded extends Error {
    constructor(readonly resource: keyof typeof defaults) {
        super(`Session budget exhausted: ${resource}`);
        this.name = "BudgetExceeded";
    }
}

class Session {
    readonly id = randomUUID();
    readonly started = Date.now();
    readonly counters = { modelCalls: 0, toolCalls: 0, repairs: 0, retries: 0, inputTokensReserved: 0, outputTokensReserved: 0 };
    readonly events: Array<Record<string, EventValue>> = [];
    termination = "returned";
    constructor(readonly limits: typeof defaults) {}
}
const context = new AsyncLocalStorage<Session>();

export function consumeBudget(request: Partial<Record<Counter, number>>): void {
    const session = context.getStore();
    if (!session) return;
    remainingMs();
    if (session.termination.startsWith("budget:")) {
        throw new BudgetExceeded(session.termination.slice(7) as keyof typeof defaults);
    }
    for (const [resource, amount] of Object.entries(request) as Array<[Counter, number]>) {
        if (session.counters[resource] + amount > session.limits[resource]) {
            session.termination = `budget:${resource}`;
            throw new BudgetExceeded(resource);
        }
    }
    for (const [resource, amount] of Object.entries(request) as Array<[Counter, number]>) {
        session.counters[resource] += amount;
    }
}

export function remainingMs(): number {
    const session = context.getStore();
    if (!session) return Infinity;
    const remaining = session.limits.elapsedMs - (Date.now() - session.started);
    if (remaining <= 0) {
        session.termination = "budget:elapsedMs";
        throw new BudgetExceeded("elapsedMs");
    }
    return remaining;
}

export function sessionStopReason(): string | null {
    try { consumeBudget({}); return null; }
    catch (error) { return (error as Error).message; }
}

export function requestDeadline(capMs = 60_000): AbortSignal {
    return AbortSignal.timeout(Math.min(capMs, remainingMs()));
}

export function event(kind: string, fields: Record<string, EventValue>): void {
    const session = context.getStore();
    if (session && session.events.length < 2000) {
        const entry = { session: session.id, elapsedMs: Date.now() - session.started, kind, ...fields };
        session.events.push(entry);
        sessionInteraction()?.observe(entry);
    }
}

export async function withSessionBudget<T>(run: () => Promise<T>, root?: string, overrides: Partial<typeof defaults> = {}): Promise<T> {
    const session = new Session({ ...configuredLimits(), ...overrides });
    return context.run(session, async () => {
        try {
            return await run();
        } catch (error) {
            if (session.termination === "returned") session.termination = "error";
            throw error;
        } finally {
            const usage = session.events.filter(e => e.kind === "usage");
            const total = (key: string) => usage.reduce((sum, item) => sum + (Number(item[key]) || 0), 0);
            const verdicts = session.events.filter(e => e.kind === "verification");
            const summary = {
                ...session.counters, measuredInputTokens: total("input"), measuredOutputTokens: total("output"),
                measuredResponses: usage.length, termination: session.termination,
                resolved: verdicts.reduce((sum, item) => sum + Number(item.resolved), 0),
                introduced: verdicts.reduce((sum, item) => sum + Number(item.introduced), 0),
                finalVerification: verdicts.at(-1)?.outcome ?? "unavailable",
            };
            event("summary", summary);
            if (root) {
                try {
                    const relative = `.fixd/session-${session.id}.jsonl`;
                    const file = projectFile(root, relative, true);
                    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
                    await fs.writeFile(projectFile(root, relative, true),
                        session.events.map(item => JSON.stringify(item)).join("\n") + "\n",
                        { flag: "wx", mode: 0o600 });
                } catch {
                    console.warn("Could not save local session telemetry");
                }
                console.log(`Session ${session.id}: ${summary.modelCalls} model calls, ${summary.toolCalls} tool actions, ${summary.repairs} patch batches, ${Date.now() - session.started} ms. ${summary.termination}.`);
                console.log(`Verification: ${summary.finalVerification}. Observed diagnostic transitions: ${summary.resolved} resolved, ${summary.introduced} introduced.`);
                console.log(`Provider-reported usage across ${summary.measuredResponses} responses: ${summary.measuredInputTokens} input, ${summary.measuredOutputTokens} output. Reserved estimates: ${summary.inputTokensReserved} input, ${summary.outputTokensReserved} output.`);
            }
        }
    });
}
