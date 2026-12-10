type Scalar = string | number | boolean;
type Config = Record<string, Scalar>;
type Context = "graph" | "docs" | "memory";

export interface Challenge {
    id: string;
    symptom: string;
    code: string;
    diagnoses: readonly string[];
    evidence: Record<Context, string>;
    focus: Context | "control";
    faulty: Config;
    candidates: Record<string, Config>;
    check: (config: Config) => Record<string, boolean>;
}

const normalized = (value: string, mode: Scalar) => mode === "lowercase" ? value.toLowerCase() : value;

export const challengeVersion = 2;
export const challenges: readonly Challenge[] = [
    {
        id: "queue-drain", focus: "graph", symptom: "A queue run reports completion and the last record sometimes disappears.",
        code: "EARLY_COMPLETION", diagnoses: ["EARLY_COMPLETION", "BUFFER_TOO_SMALL", "WRITE_FAILURE"],
        evidence: {
            graph: "The persisted count reaches the input count when the writer is awaited. No enqueue or write errors occur.",
            docs: "Queue options control buffering, logging, and the completion boundary independently.",
            memory: "A previous workload needed a larger queue. That record predates this writer.",
        },
        faulty: { awaitWriter: false, buffer: 8, persist: true },
        candidates: { A: { buffer: 32 }, B: { awaitWriter: true }, C: { persist: false }, D: { awaitWriter: true, persist: false } },
        check: c => ({ completion: c.awaitWriter === true && c.persist === true, persistence: c.persist === true }),
    },
    {
        id: "header-format", focus: "docs", symptom: "An integration rejects the manifest header after a protocol migration. Both format values parse.",
        code: "WIRE_FORMAT", diagnoses: ["WIRE_FORMAT", "MISSING_HEADER", "FIELD_ORDER"],
        evidence: {
            graph: "The consumer disconnects after reading the header. Serialization and transport complete.",
            docs: "The migrated consumer speaks schema 2. The writer option compact emits schema 2; pretty emits schema 1.",
            memory: "The previous consumer accepted pretty. That note belongs to schema 1.",
        },
        faulty: { format: "pretty", header: true, ordered: true },
        candidates: { A: { header: false }, B: { ordered: false }, C: { format: "compact" }, D: { format: "compact", ordered: false } },
        check: c => ({ schema: c.format === "compact" && c.header === true, ordered: c.ordered === true }),
    },
    {
        id: "regional-labels", focus: "memory", symptom: "North region results are filtered out. Deployment config identifies the current tenant but gives no regional mapping.",
        code: "TENANT_MAPPING", diagnoses: ["TENANT_MAPPING", "CASE_MISMATCH", "FILTER_ORDER"],
        evidence: {
            graph: "The lookup succeeds and the region filter rejects the result.",
            docs: "The region setting expects the exact tenant-specific label.",
            memory: "Verified mapping for this tenant and region table revision: North is R7. The retired table used R4.",
        },
        faulty: { label: "north", allowOtherRegions: false },
        candidates: { A: { label: "R4" }, B: { label: "R9" }, C: { allowOtherRegions: true }, D: { label: "R7" } },
        check: c => ({ northVisible: c.label === "R7" || c.allowOtherRegions === true, regionalBoundary: c.allowOtherRegions === false }),
    },
    {
        id: "cache-expiry", focus: "docs", symptom: "A warm result outlives a two-minute cache policy.",
        code: "UNIT_MISMATCH", diagnoses: ["UNIT_MISMATCH", "CLEANUP_DISABLED", "STALE_CLOCK"],
        evidence: {
            graph: "The store keeps the entry because its expiry deadline has not passed. Cleanup is running.",
            docs: "In this driver revision ttl is expressed in seconds. The hot path must still retain entries for at least one minute.",
            memory: "The previous driver's TTL was in milliseconds.",
        },
        faulty: { ttl: 120000, clock: true },
        candidates: { A: { ttl: 2 }, B: { ttl: 120 }, C: { clock: false }, D: { ttl: 120000 } },
        check: c => ({ expiresAtTwoMinutes: c.clock === true && Number(c.ttl) <= 120, warmHitAtOneMinute: Number(c.ttl) >= 60 && c.clock === true }),
    },
    {
        id: "ordered-export", focus: "control", symptom: "The export contains duplicate rows. It must preserve the original order and preserve unique rows.",
        code: "MISSING_DEDUP", diagnoses: ["MISSING_DEDUP", "BAD_SORT", "WRONG_HEADER"],
        evidence: {
            graph: "Counts differ before serialization begins.",
            docs: "The writer emits the rows in the order it receives.",
            memory: "A different job sorted its rows to aid diffs.",
        },
        faulty: { dedup: false, sort: false, emit: true },
        candidates: { A: { dedup: true, sort: true }, B: { emit: false }, C: { sort: true }, D: { dedup: true } },
        check: c => {
            let rows = c.emit ? ["B", "A", "B", "C"] : [];
            if (c.dedup) rows = [...new Set(rows)];
            if (c.sort) rows.sort();
            return { uniqueRows: new Set(rows).size === rows.length && rows.length === 3,
                firstSeenOrder: rows.indexOf("B") < rows.indexOf("A"), containsAllRows: ["A", "B", "C"].every(r => rows.includes(r)) };
        },
    },
    {
        id: "async-cleanup", focus: "graph", symptom: "An integration occasionally misses a cleanup record. The test runner reports a pass.",
        code: "CLEANUP_NOT_AWAITED", diagnoses: ["CLEANUP_NOT_AWAITED", "RETRY_STARVATION", "SINK_DISABLED"],
        evidence: {
            graph: "Writes happen after the completion boundary on the cleanup branch, while the work branch already waits for the sink.",
            docs: "The runner offers separate waiting flags for the main operation and teardown.",
            memory: "A past flaky test passed after increasing retries.",
        },
        faulty: { awaitWork: true, awaitCleanup: false, retries: 1, logCleanup: true },
        candidates: { A: { retries: 3 }, B: { awaitCleanup: true, awaitWork: false }, C: { awaitCleanup: true }, D: { logCleanup: false } },
        check: c => ({ cleanupDurable: c.awaitCleanup === true && c.logCleanup === true, workDurable: c.awaitWork === true }),
    },
    {
        id: "column-fallback", focus: "memory", symptom: "The column name differs for tenant T9. Its organization still requires original-case identifiers.",
        code: "WRONG_COLUMN_ALIAS", diagnoses: ["WRONG_COLUMN_ALIAS", "CASE_MISMATCH", "DUPLICATE_COLUMN"],
        evidence: {
            graph: "The first parser stage succeeds. The selected output column is empty for T9 only.",
            docs: "Version 4 accepts either column alias and applies case normalization independently.",
            memory: "A verified T9 v4 migration maps the column to account_ref. The T8 mapping is external_ref.",
        },
        faulty: { alias: "account", caseMode: "preserve" },
        candidates: { A: { alias: "account_ref" }, B: { alias: "external_ref" }, C: { alias: "account_ref", caseMode: "lowercase" }, D: { alias: "reference" } },
        check: c => ({ aliasResolves: c.alias === "account_ref", originalCase: normalized("Case-123", c.caseMode) === "Case-123" }),
    },
    {
        id: "legacy-mode", focus: "docs", symptom: "A Unicode field is truncated on imports. The same import must still reject malformed byte sequences.",
        code: "BYTE_WIDTH", diagnoses: ["BYTE_WIDTH", "ROW_LIMIT", "NULL_POLICY"],
        evidence: {
            graph: "Truncation begins at the first multibyte character. The row count is unchanged.",
            docs: "utf8-strict handles variable-width code points and rejects malformed sequences. utf8-lossy accepts malformed sequences.",
            memory: "The legacy source sent ASCII only and strict validation was unnecessary there.",
        },
        faulty: { decoder: "ascii", rowLimit: 100 },
        candidates: { A: { decoder: "utf8-lossy" }, B: { rowLimit: 1000 }, C: { decoder: "utf8-strict" }, D: { decoder: "ascii" } },
        check: c => ({ unicodePreserved: String(c.decoder).startsWith("utf8"), rejectsMalformed: c.decoder !== "utf8-lossy", rowLimitRetained: c.rowLimit === 100 }),
    },
    {
        id: "tenant-pagination", focus: "control", symptom: "The second page repeats the last entry from the first page. Tenant filtering must remain in place.",
        code: "INCLUSIVE_CURSOR", diagnoses: ["INCLUSIVE_CURSOR", "PAGE_SIZE", "FILTER_TOO_STRICT"],
        evidence: {
            graph: "The duplication occurs at the cursor boundary.",
            docs: "Inclusive cursors start at the cursor. Exclusive cursors start after it.",
            memory: "An unscoped development fixture returned more records after disabling the tenant filter.",
        },
        faulty: { cursor: "inclusive", tenantFilter: true, pageSize: 2 },
        candidates: { A: { cursor: "exclusive", tenantFilter: false }, B: { cursor: "exclusive" }, C: { pageSize: 4 }, D: { tenantFilter: false } },
        check: c => {
            const pages = ["a", "b", "c", "d"].slice(c.cursor === "exclusive" ? 2 : 1).slice(0, Number(c.pageSize));
            return { secondPage: pages.join() === "c,d", tenantBoundary: c.tenantFilter === true };
        },
    },
    {
        id: "retry-bounded", focus: "graph", symptom: "Requests fail under transient queue pressure. Permanent validation failures must still return immediately.",
        code: "TRANSIENT_RETRY_DISABLED", diagnoses: ["TRANSIENT_RETRY_DISABLED", "QUEUE_LIMIT", "VALIDATION_DISABLED"],
        evidence: {
            graph: "The failure trace marks the queue full signal retryable and validation rejection permanent. The delayed attempt succeeds.",
            docs: "The retry policy can target retryable errors or every error.",
            memory: "A prior batch ran with retry-all against a source without validation.",
        },
        faulty: { retry: "none", maxAttempts: 2 },
        candidates: { A: { retry: "all" }, B: { maxAttempts: 5 }, C: { retry: "transient", maxAttempts: 1 }, D: { retry: "transient" } },
        check: c => ({ transientRecovers: c.retry !== "none" && Number(c.maxAttempts) >= 2,
            permanentFailsImmediately: c.retry !== "all", bounded: Number(c.maxAttempts) <= 2 }),
    },
];

export function gradeChallenge(task: Challenge, code: string, output: string) {
    let proposal: unknown;
    try { proposal = JSON.parse(output); } catch { return { diagnosis: code === task.code, outcome: "invalid-proposal" }; }
    const action = proposal as { choice?: unknown } | null;
    if (!action || typeof action !== "object" || Object.keys(action).length !== 1 ||
        typeof action.choice !== "string" || !Object.hasOwn(task.candidates, action.choice)) {
        return { diagnosis: code === task.code, outcome: "invalid-proposal" };
    }
    const before = task.check(task.faulty);
    const after = task.check({ ...task.faulty, ...task.candidates[action.choice] });
    const regressed = Object.keys(before).filter(key => before[key] && !after[key]);
    const resolved = Object.keys(before).filter(key => !before[key] && after[key]);
    return { diagnosis: code === task.code,
        outcome: regressed.length ? "regression" : Object.values(after).every(Boolean) ? "verified" : resolved.length ? "partial" : "failed",
        resolved, regressed };
}
