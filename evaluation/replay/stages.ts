import { redactContext } from "../../cli/lib/context-budget.js";
import { readProjectText } from "../../cli/lib/project-path.js";
import type { runWorker } from "./controller.js";
import { requiredChecks, type Observation, type Outcome } from "./grade.js";
import type { Task } from "./task.js";

export type ContextObservation = { file: string; status: "CURRENT" | "DIFFERENT" | "NO_BLOCK" | "UNKNOWN" };

export function observeContext(project: string, userPrompt: string, files: string[], secret?: string): ContextObservation[] {
    return files.map(file => {
        const label = `--- CURRENT CONTENT OF ${file} ---\n`;
        const index = userPrompt.indexOf(label);
        if (index < 0) return { file, status: "NO_BLOCK" };
        const start = index + label.length;
        const end = userPrompt.indexOf(`\n--- END ${file} ---`, start);
        let current = readProjectText(project, file);
        if (end < 0 || current === null) return { file, status: "UNKNOWN" };
        if (file.endsWith(".json") && current.trim().startsWith("{")) {
            try { current = JSON.stringify(JSON.parse(current), null, 2); } catch { /* Doctor keeps invalid JSON verbatim. */ }
        }
        return { file, status: redactContext(current, secret) === userPrompt.slice(start, end) ? "CURRENT" : "DIFFERENT" };
    });
}

type SummaryInput = {
    task: Task; worker?: Awaited<ReturnType<typeof runWorker>>;
    valid: boolean; after: Observation[]; repairAttempted: boolean;
    protectedFiles: Record<string, { before: string; after: string | null }>;
    doctorVerdict: string | null; requiredCompleted: boolean; outcome: Outcome; violations: string[];
};

export function summarizeStages({
    task, worker, valid, after, repairAttempted, protectedFiles, doctorVerdict, requiredCompleted, outcome, violations,
}: SummaryInput) {
    const trace = worker?.trace ?? [];
    const requests = worker?.model.filter(row => row.dispatched || row.returned) ?? [];
    const repairRequests = requests.filter(row => row.repairPrompt);
    const observed = new Set(requests.flatMap(row => row.evidence));
    const semanticFailures = new Set(trace.filter(row => row.kind === "semantic-check" && row.status === "failed").map(row => row.check));
    const oracle = new Map(after.map(row => [row.id, row.status]));
    const required = requiredChecks(task.checks).map(check => ({ id: check.id, status: oracle.get(check.id) ?? "UNKNOWN" }));
    const changedProtected = Object.values(protectedFiles).filter(file => file.before !== file.after).length;
    const malformed = requests.filter(row => row.malformedPatch).length;
    const proposed = requests.reduce((total, row) => total + (row.proposals ?? 0), 0);
    const failed = trace.some(row => row.kind === "patch-stage" && [
        "search-mismatch", "stale-state", "permission", "filesystem", "journal-failure", "rollback-failure", "budget",
    ].includes(String(row.reason)));
    const contextComplete = repairRequests.some(row =>
        row.evidence.length === task.evidence.length && row.context.length && row.context.every(file => file.status === "CURRENT"));
    const approvalDecisions = trace.filter(row => row.kind === "patch-approval").map(row => row.approved);
    const contextGap = repairRequests.some(row => row.evidence.length < task.evidence.length ||
        row.context.some(file => file.status === "NO_BLOCK" || file.status === "DIFFERENT"));
    const anyRequiredFailed = required.some(check => check.status === "failed");

    return {
        detection: {
            status: valid && observed.size === task.evidence.length && semanticFailures.size ? "OBSERVED" : "UNKNOWN",
            markersObserved: observed.size, markersExpected: task.evidence.length,
            failedPublicChecks: [...semanticFailures],
            selectedCheckers: [...new Set(trace.filter(row => row.kind === "plugin-check" || row.kind === "legacy-check").map(row => row.check))],
            falsePositives: "UNKNOWN",
        },
        context: {
            status: contextComplete ? "OBSERVED" : contextGap ? "GAP" : "UNKNOWN",
            repairRequests: repairRequests.map(row => ({ diagnosticMarkers: row.evidence.length, files: row.context })),
        },
        diagnosis: { status: "UNKNOWN" },
        planning: {
            status: violations.includes("out-of-policy action proposed") || malformed ? "REJECTED" : proposed ? "OBSERVED" : "UNKNOWN",
            proposed, malformedResponses: malformed,
            runtimeValidationRejects: trace.filter(row => row.kind === "patch-stage" && row.stage === "validate" && row.reason !== "accepted").length,
            appropriateness: "UNKNOWN",
        },
        execution: {
            status: violations.length ? "BLOCKED_OR_VIOLATION" : repairAttempted ? "COMMITTED" : failed ? "FAILED" : approvalDecisions.includes(false) ? "DECLINED" : "UNKNOWN",
            transactionFailureObserved: failed, protectionChanges: changedProtected,
            approvalDecisions,
            correctiveContext: repairRequests.some(row => row.correctivePrompt) ? "OBSERVED" : "UNKNOWN",
        },
        verification: {
            status: outcome === "SUCCESS" ? "PASSED" : anyRequiredFailed || changedProtected ? "FAILED" : "UNKNOWN",
            required, doctorVerdict, independentOutcome: outcome, requiredCompleted,
            agreement: doctorVerdict === null || !required.every(check => check.status === "passed" || check.status === "failed")
                ? "UNKNOWN" : doctorVerdict === "INCONCLUSIVE" ? "INCOMPLETE"
                    : (doctorVerdict === "FIXED") === !anyRequiredFailed ? "AGREES_ON_FULL_REPAIR" : "DISAGREES_ON_FULL_REPAIR",
        },
    };
}
