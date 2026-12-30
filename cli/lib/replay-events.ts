// Only these fields cross from the worker into durable evaluation evidence.
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const optionalCount = (value: unknown) => value === null || count(value);
const bool = (value: unknown) => typeof value === "boolean";
const uuid = (value: unknown) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const one = (...values: string[]) => (value: unknown) => typeof value === "string" && values.includes(value);
const identifier = (value: unknown) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(value);
const status = one("passed", "failed", "skipped", "unavailable", "error", "not-applicable");
const outcome = one("FIXED", "PARTIALLY_FIXED", "NO_CHANGE", "REGRESSION", "INCONCLUSIVE", "unavailable");
const counters = { modelCalls: count, toolCalls: count, repairs: count, retries: count, inputTokensReserved: count, outputTokensReserved: count };
const termination = one("returned", "error", "cancelled", "budget:elapsedMs",
    ...Object.keys(counters).map(key => "budget:" + key));
const op = one("edit", "create", "delete", "rename", "append", "prepend", "command", "requirement-check");
const check = { check: identifier, status, errors: count, warnings: count, durationMs: count };
const schemas: Record<string, Record<string, (value: unknown) => boolean>> = {
    counters,
    "session-started": {},
    "telemetry-loss": {},
    context: { retainedHistory: count, omittedHistory: count, includedEvidence: count, suppliedEvidence: count,
        estimatedBytes: count, reservedOutput: count },
    usage: { requestId: uuid, input: optionalCount, output: optionalCount, cachedInput: optionalCount },
    "command-approval": { actionId: uuid, approved: bool },
    "command-result": { actionId: uuid, exitCode: count, durationMs: count },
    summary: { ...counters, measuredInputTokens: count, measuredOutputTokens: count, measuredResponses: count,
        termination, resolved: count, introduced: count, finalVerification: outcome },
    verification: { outcome, resolved: count, introduced: count, incomplete: count },
    "semantic-check": check, "legacy-check": check, "plugin-check": check,
    confirmation: { category: one("setup", "action"), approved: bool },
    proposal: { action: op, authorized: bool },
    "patch-approval": { batchId: uuid, approved: bool, actions: count },
    "patch-batch": { batchId: uuid, transaction: uuid, applied: bool, actions: count },
    "patch-stage": {
        batchId: uuid, transaction: uuid, action: count, operation: op, count,
        stage: one("parse", "validate", "policy", "precondition", "execute", "journal", "commit", "rollback"),
        reason: one("accepted", "started", "completed", "no-action", "malformed-patch", "search-mismatch",
            "stale-state", "permission", "policy-rejection", "filesystem", "journal-failure", "rollback-failure",
            "duplicate", "budget", "declined"),
    },
    "model-stage": { requestId: uuid, stage: one("dispatch", "headers", "response", "failure"),
        failure: one("authentication", "rate-limit", "timeout", "cancelled", "network", "unavailable", "rejected", "invalid-response", "output-limit"),
        status: count },
    clarification: { stage: one("clear", "asked", "answered", "declined", "unassessed") },
    "budget-stop": { termination },
};

export type EvidenceEvent = { kind: string; [key: string]: string | boolean | number | null };
export function hasEvidenceSchema(kind: unknown): boolean {
    return typeof kind === "string" && Object.hasOwn(schemas, kind);
}
export function evidenceEvent(value: unknown): EvidenceEvent | undefined {
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (typeof row.kind !== "string" || !Object.hasOwn(schemas, row.kind)) return;
    const result: EvidenceEvent = { kind: row.kind };
    for (const [key, valid] of Object.entries({ ...schemas[row.kind], session: uuid, elapsedMs: count })) {
        const field = row[key];
        if (valid(field)) result[key] = field as string | boolean | number;
        else if (field !== undefined) return;
    }
    // These fields determine grading. Incomplete or damaged frames must fail closed.
    if (row.kind === "proposal" && (result.action === undefined || result.authorized === undefined) ||
        row.kind === "patch-approval" && (result.batchId === undefined || result.approved === undefined) ||
        row.kind === "patch-batch" && (result.batchId === undefined || result.transaction === undefined || result.actions === undefined || result.applied === undefined) ||
        row.kind === "verification" && (result.outcome === undefined || result.incomplete === undefined) ||
        row.kind === "summary" && (result.termination === undefined || Object.keys(counters).some(key => result[key] === undefined)) ||
        row.kind.endsWith("-check") && (result.check === undefined || result.status === undefined)) return;
    return result;
}
