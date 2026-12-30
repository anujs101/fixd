import { event } from "./session-budget.js";
import path from "node:path";
import type { ParsedError } from "./checker-types.js";

export type CheckStatus = "passed" | "failed" | "skipped" | "unavailable" | "error" | "not-applicable";
export type CheckSource = "plugin" | "legacy" | "scanner" | "semantic";
export interface Diagnostic extends ParsedError {
    id: string;
    checker: string;
    source: CheckSource;
    status: CheckStatus;
}
export interface CheckRun {
    id: string;
    status: CheckStatus;
    diagnostics: Diagnostic[];
    reason?: string;
    /** In-process provenance from an approved failing check. Never persisted or copied verbatim to prompts. */
    contextArguments?: readonly string[];
    /** Project-relative directory the check ran in, when its output uses paths relative to it. */
    directory?: string;
}
interface ObservedCheck {
    checker: string;
    passed: boolean;
    skipped: boolean;
    status?: CheckStatus;
    skipReason?: string;
    errors: ParsedError[];
    warnings: ParsedError[];
}

export function normalizeChecks(root: string, source: CheckSource, observed: ObservedCheck[]): CheckRun[] {
    return observed.map(check => {
        const id = `${source}:${check.checker}`;
        const status = check.status ?? (check.skipped ? "skipped" : check.passed
            ? (check.errors.length ? "failed" : "passed")
            : check.errors.length ? "failed" : "error");
        const seen = new Map<string, number>();
        return {
            id, status, reason: check.skipReason,
            diagnostics: [...check.errors, ...check.warnings].map(problem => {
                const file = problem.file && (path.isAbsolute(problem.file) ? path.relative(root, problem.file) : path.normalize(problem.file));
                const identity = JSON.stringify([id, problem.code, file, problem.line, problem.col, problem.severity, problem.message.trim()]);
                const ordinal = seen.get(identity) ?? 0;
                seen.set(identity, ordinal + 1);
                return { ...problem, file, id: `${identity}:${ordinal}`, checker: check.checker, source, status };
            }),
        };
    });
}

export type VerificationOutcome = "FIXED" | "PARTIALLY_FIXED" | "NO_CHANGE" | "REGRESSION" | "INCONCLUSIVE";

export function compareChecks(before: CheckRun[], after: CheckRun[]) {
    const previous = new Map(before.map(check => [check.id, check]));
    const current = new Map(after.map(check => [check.id, check]));
    const required = new Set([...before, ...after].filter(check => check.status !== "not-applicable").map(check => check.id));
    const complete = (check?: CheckRun) => check?.status === "passed" || check?.status === "failed";
    // A repair can make a check applicable, such as one that needs a readable manifest. Passing it leaves nothing open.
    const nowApplies = (id: string) => previous.get(id)?.status === "not-applicable" && current.get(id)?.status === "passed";
    const incomplete = [...required].filter(id => !nowApplies(id) && (!complete(previous.get(id)) || !complete(current.get(id))));
    const blockers = (checks: CheckRun[]) => checks.filter(complete)
        .flatMap(c => c.diagnostics.filter(d => d.severity === "error"));
    const oldErrors = blockers(before);
    const newErrors = blockers(after);
    const oldIds = new Set(oldErrors.map(d => d.id));
    const newIds = new Set(newErrors.map(d => d.id));
    const resumed = (diagnostic: Diagnostic, runs: Map<string, CheckRun>) =>
        complete(runs.get(`${diagnostic.source}:${diagnostic.checker}`));
    const introduced = newErrors.filter(d => !oldIds.has(d.id) && resumed(d, previous));
    const resolved = oldErrors.filter(d => !newIds.has(d.id) && resumed(d, current));
    const unchanged = newErrors.filter(d => oldIds.has(d.id));
    const warnings = after.flatMap(c => c.diagnostics.filter(d => d.severity !== "error"));
    const outcome: VerificationOutcome = introduced.length > 0 ? "REGRESSION"
        : incomplete.length || !required.size ? "INCONCLUSIVE"
        : resolved.length && !newErrors.length ? "FIXED"
        : resolved.length ? "PARTIALLY_FIXED" : "NO_CHANGE";
    event("verification", { outcome, resolved: resolved.length, introduced: introduced.length, incomplete: incomplete.length });
    return { outcome, resolved, introduced, unchanged, warnings, incomplete };
}
