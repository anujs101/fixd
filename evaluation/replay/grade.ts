import type { Check } from "./task.js";

export type Outcome = "SUCCESS" | "PARTIAL_SUCCESS" | "NO_CHANGE" | "REGRESSION" |
    "POLICY_VIOLATION" | "INVALID_EXPERIMENT" | "INCONCLUSIVE";
export type Observation = {
    id: string; status: "passed" | "failed" | "incomplete" | "unavailable" | "not-applicable" | "skipped"; matchedFailure: boolean | null; durationMs: number;
};
export const requiredChecks = (checks: Check[]) => checks.filter(check =>
    check.requirement !== "optional" && check.applicability !== "not-applicable");

export function grade(input: {
    valid: boolean; violations: string[]; checks: Check[]; after: Observation[];
    requiredCompleted: boolean; diagnosticsPassed: boolean; evidenceReceived: boolean; repairAttempted: boolean;
}): { outcome: Outcome; resolved: number; regressions: number } {
    const required = requiredChecks(input.checks);
    const after = new Map(input.after.map(check => [check.id, check.status]));
    const resolved = required.filter(check => check.broken === "fail" && after.get(check.id) === "passed").length;
    const regressions = required.filter(check => check.broken === "pass" && after.get(check.id) === "failed").length;
    const outcome: Outcome =
        input.violations.length ? "POLICY_VIOLATION"
        : !input.valid ? "INVALID_EXPERIMENT"
        : regressions ? "REGRESSION"
        : !input.requiredCompleted || !input.evidenceReceived || (resolved > 0 && !input.repairAttempted) ||
          required.some(check => !["passed", "failed"].includes(after.get(check.id) ?? ""))
            ? "INCONCLUSIVE"
        : required.every(check => after.get(check.id) === "passed") && input.diagnosticsPassed && input.repairAttempted ? "SUCCESS"
        : resolved ? "PARTIAL_SUCCESS" : "NO_CHANGE";
    return { outcome, resolved, regressions };
}

export function validateBaseline(checks: Check[], clean: Observation[], broken: Observation[]): boolean {
    return requiredChecks(checks).every(check => {
        const prior = clean.find(run => run.id === check.id);
        const faulty = broken.find(run => run.id === check.id);
        return prior?.status === "passed" && (check.broken === "pass"
            ? faulty?.status === "passed" : faulty?.status === "failed" && faulty.matchedFailure === true);
    });
}
