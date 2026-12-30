import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync, writeSync } from "node:fs";
import path from "node:path";
import { evidenceEvent } from "./replay-events.js";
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
const elapsedLimitIsSet = () => {
    const value = Number(process.env.FIXD_BUDGET_ELAPSED_MS);
    return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
};

export class BudgetExceeded extends Error {
    constructor(readonly resource: keyof typeof defaults) {
        super(`Session budget exhausted: ${resource}`);
        this.name = "BudgetExceeded";
    }
}

class Session {
    readonly id = randomUUID();
    readonly started = performance.now();
    readonly counters = { modelCalls: 0, toolCalls: 0, repairs: 0, retries: 0, inputTokensReserved: 0, outputTokensReserved: 0 };
    readonly events: Array<Record<string, EventValue>> = [];
    termination = "returned";
    fd?: number;
    persisted = 0;
    persistenceFailed = false;
    telemetryLoss = false;
    offClockMs = 0;
    /** An elapsed limit that someone chose counts everything. The default one leaves out the project's own tests. */
    constructor(readonly limits: typeof defaults, readonly strictClock: boolean) {}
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
            event("budget-stop", { termination: session.termination });
            throw new BudgetExceeded(resource);
        }
    }
    for (const [resource, amount] of Object.entries(request) as Array<[Counter, number]>) {
        session.counters[resource] += amount;
    }
    if (Object.values(request).some(amount => amount > 0)) event("counters", session.counters);
}

export function remainingMs(): number {
    const session = context.getStore();
    const signal = sessionInteraction()?.signal;
    if (signal?.aborted) {
        if (session && session.termination !== "cancelled") {
            session.termination = "cancelled";
            event("budget-stop", { termination: session.termination });
        }
        signal.throwIfAborted();
    }
    if (!session) return Infinity;
    const remaining = session.limits.elapsedMs - Math.round(performance.now() - session.started - session.offClockMs);
    if (remaining <= 0) {
        if (session.termination !== "budget:elapsedMs") {
            session.termination = "budget:elapsedMs";
            event("budget-stop", { termination: session.termination });
        }
        throw new BudgetExceeded("elapsedMs");
    }
    return remaining;
}

export function sessionStopReason(): string | null {
    try { consumeBudget({}); return null; }
    catch (error) { return (error as Error).message; }
}

function toolCap(capMs: number): number {
    const limit = Number(process.env.FIXD_TOOL_TIMEOUT_MS);
    return Number.isSafeInteger(limit) && limit > 0 ? Math.min(capMs, limit) : capMs;
}

export function toolDeadline(capMs: number, diagnostic = false): number {
    if (diagnostic && process.env.FIXD_METER_DIAGNOSTICS === "1") consumeBudget({ toolCalls: 1 });
    return Math.min(toolCap(capMs), remainingMs());
}

/**
 * Runs one of the project's own checks, one at a time. The length of a test suite says nothing about whether
 * Fixd is stuck, so it does not use up the default session limit. Each check has its own limit instead.
 */
export async function runOffClock<T>(capMs: number, run: (deadlineMs: number) => Promise<T>): Promise<T> {
    const session = context.getStore();
    const remaining = remainingMs();
    if (!session || session.strictClock) return run(Math.min(toolCap(capMs), remaining));
    const started = performance.now();
    try { return await run(toolCap(capMs)); }
    finally { session.offClockMs += performance.now() - started; }
}

/** FIXD_REQUEST_TIMEOUT_MS sets the wait for model requests: the silence allowed in a streamed reply, or the time for a whole one. */
export function modelRequestTimeout(fallback = 60_000): number {
    const configured = Number(process.env.FIXD_REQUEST_TIMEOUT_MS);
    return Number.isSafeInteger(configured) && configured >= 1000 && configured <= 3_600_000 ? configured : fallback;
}

export function requestDeadline(capMs = 60_000): AbortSignal {
    const deadline = AbortSignal.timeout(Math.min(capMs, remainingMs(), 2_147_483_647));
    const signal = sessionInteraction()?.signal;
    return signal ? AbortSignal.any([deadline, signal]) : deadline;
}

/** Ends a request that goes quiet, is cancelled or outlasts the session. A long request is fine while it stays active. */
export function quietDeadline(quietMs: number) {
    const silence = new AbortController();
    const timer = setTimeout(() => silence.abort(new DOMException("No activity", "TimeoutError")), quietMs);
    return {
        signal: AbortSignal.any([silence.signal, requestDeadline(Infinity)]),
        active: () => { timer.refresh(); },
        quiet: () => silence.signal.aborted,
        stop: () => { clearTimeout(timer); },
    };
}

/** Whether the budget covers a request, without ending the session when it does not. */
export function budgetCovers(request: Partial<Record<Counter, number>>): boolean {
    const session = context.getStore();
    return !session || !session.termination.startsWith("budget:") && (Object.entries(request) as Array<[Counter, number]>)
        .every(([resource, amount]) => session.counters[resource] + amount <= session.limits[resource]);
}

export function event(kind: string, fields: Record<string, EventValue>): void {
    const session = context.getStore();
    if (!session) return;
    if (session.events.length >= 2000 && kind !== "summary") {
        if (session.telemetryLoss) return;
        session.telemetryLoss = true;
        kind = "telemetry-loss";
        fields = {};
    }
    const entry = { session: session.id, elapsedMs: Math.round(performance.now() - session.started), kind, ...fields };
    session.events.push(entry);
    sessionInteraction()?.observe(entry);
    const safe = session.fd !== undefined && evidenceEvent(entry);
    if (safe && !session.persistenceFailed) {
        try { writeSync(session.fd!, JSON.stringify({ schema: 1, sequence: ++session.persisted, ...safe }) + "\n"); }
        catch { session.persistenceFailed = true; }
    }
}

export async function withSessionBudget<T>(run: () => Promise<T>, root?: string, overrides: Partial<typeof defaults> = {}): Promise<T> {
    const session = new Session({ ...configuredLimits(), ...overrides }, overrides.elapsedMs !== undefined || elapsedLimitIsSet());
    return context.run(session, async () => {
        try {
            if (root && !sessionInteraction()) {
                try {
                    const relative = `.fixd/session-${session.id}.jsonl`;
                    mkdirSync(path.dirname(projectFile(root, relative, true)), { recursive: true, mode: 0o700 });
                    session.fd = openSync(projectFile(root, relative, true),
                        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
                } catch { session.persistenceFailed = true; }
            }
            event("session-started", {});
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
                if (session.fd !== undefined) {
                    try { closeSync(session.fd); } catch { session.persistenceFailed = true; }
                }
                if (session.persistenceFailed) console.warn("Could not save local session telemetry");
                console.log(`Session ${session.id}: ${summary.modelCalls} model calls, ${summary.toolCalls} tool actions, ${summary.repairs} patch batches, ${Math.round(performance.now() - session.started)} ms. ${summary.termination}.`);
                console.log(`Verification: ${summary.finalVerification}. Observed diagnostic transitions: ${summary.resolved} resolved, ${summary.introduced} introduced.`);
                console.log(`Provider-reported usage across ${summary.measuredResponses} responses: ${summary.measuredInputTokens} input, ${summary.measuredOutputTokens} output. Reserved estimates: ${summary.inputTokensReserved} input, ${summary.outputTokensReserved} output.`);
            }
        }
    });
}
