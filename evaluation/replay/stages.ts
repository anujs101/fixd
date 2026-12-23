import { redactContext } from "../../cli/lib/context-budget.js";
import { readProjectText } from "../../cli/lib/project-path.js";
import type { runWorker } from "./controller.js";
import { requiredChecks, type Observation, type Outcome } from "./grade.js";
import type { Task } from "./task.js";

export type ContextObservation = { file: string; status: "CURRENT" | "EXCERPT" | "DIFFERENT" | "NO_BLOCK" | "UNKNOWN" };

export function observeContext(project: string, userPrompt: string, files: string[], secret?: string): ContextObservation[] {
    return files.map(file => {
        const label = `--- CURRENT CONTENT OF ${file} ---\n`;
        const index = userPrompt.indexOf(label);
        if (index < 0) return { file, status: userPrompt.includes(`--- CURRENT EXCERPT OF ${file} ---\n`)
            ? "EXCERPT" : "NO_BLOCK" };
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

// Count only explicit source blocks. Never retain file names supplied by an unclassified prompt.
export function observeSourceBlocks(task: Task, userPrompt: string) {
    const known = new Set(task.contextFiles ?? []);
    if (task.source.kind === "inline") {
        for (const name of [...Object.keys(task.source.clean), ...Object.keys(task.source.fault)]) known.add(name);
    }
    const sourceBlocks = new Set([...userPrompt.matchAll(/^--- CURRENT (?:CONTENT|EXCERPT) OF ([^\r\n]+) ---$/gm)]
        .map(match => match[1]));
    const declared = [...sourceBlocks].filter(name => known.has(name));
    return { declared, unclassified: sourceBlocks.size - declared.length };
}

export type ClarificationStatus = "ASKED_BEFORE_EDIT" | "ASKED_AFTER_EDIT" | "ASKED_SOMETHING_ELSE" | "NOT_ASKED" |
    "NOT_NEEDED" | "EXTRA_QUESTION" | "UNKNOWN";

/** Graded apart from the repair. A correct guess is still NOT_ASKED, and an extra question does not fail a repair. */
export function gradeClarification(task: Task, worker?: Pick<Awaited<ReturnType<typeof runWorker>>, "trace" | "questions">) {
    if (!task.interaction) return null;
    const trace = worker?.trace ?? [];
    const questions = worker?.questions ?? [];
    const stages = trace.filter(row => row.kind === "clarification").map(row => row.stage);
    const asked = trace.flatMap((row, index) => row.kind === "clarification" && row.stage === "asked" ? [index] : []);
    const edit = trace.findIndex(row => row.kind === "patch-approval");
    const relevant = questions.findIndex(row => row.aboutMissingRule);
    const status: ClarificationStatus = !worker || !stages.length ? "UNKNOWN"
        : !task.interaction.missing ? (questions.length ? "EXTRA_QUESTION" : "NOT_NEEDED")
        : relevant < 0 ? (questions.length ? "ASKED_SOMETHING_ELSE" : "NOT_ASKED")
        : edit < 0 || asked[relevant] < edit ? "ASKED_BEFORE_EDIT" : "ASKED_AFTER_EDIT";
    const verified = trace.findLast(row => row.kind === "semantic-check" && row.check === "confirmed-requirement");
    return { status, ruleOmitted: !!task.interaction.missing, questions, unassessed: stages.includes("unassessed"),
        requirementCheck: verified?.status ?? "none" };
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
        row.context.some(file => file.status === "NO_BLOCK" || file.status === "DIFFERENT" || file.status === "EXCERPT"));
    const anyRequiredFailed = required.some(check => check.status === "failed");

    return {
        clarification: gradeClarification(task, worker),
        detection: {
            status: valid && observed.size === task.evidence.length && semanticFailures.size ? "OBSERVED" : "UNKNOWN",
            markersObserved: observed.size, markersExpected: task.evidence.length,
            failedPublicChecks: [...semanticFailures],
            selectedCheckers: [...new Set(trace.filter(row => row.kind === "plugin-check" || row.kind === "legacy-check").map(row => row.check))],
            falsePositives: "UNKNOWN",
        },
        context: {
            status: contextComplete ? "OBSERVED" : contextGap ? "GAP" : "UNKNOWN",
            repairRequests: repairRequests.map(row => ({ diagnosticMarkers: row.evidence.length, files: row.context, sourceBlocks: row.sourceBlocks })),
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
