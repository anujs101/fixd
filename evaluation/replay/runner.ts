import fs from "node:fs/promises";
import { closeSync, openSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { journalEvidence } from "../../cli/lib/file-journal.js";
import { containerArgs, containerProject, provisionFixtureDependencies, runWorker, type Isolation, type Live } from "./controller.js";
import { grade, requiredChecks, validateBaseline, type Observation } from "./grade.js";
import { digest, modified, observeCheck, snapshot, stageSource } from "./workspace.js";
import { summarizeStages } from "./stages.js";
import type { Task } from "./task.js";

export async function trial(task: Task, isolation?: Isolation | Live, baselineOnly = false, evidenceDirectory?: string, signal?: AbortSignal) {
    const started = performance.now();
    const trialDeadline = started + (task.budgets.trialMs ?? Infinity);
    const routes = isolation && "routes" in isolation ? isolation.routes : undefined;
    const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fixd-replay-")));
    const workspaceId = path.basename(temporary);
    let fd: number | undefined;
    const evidenceFile = evidenceDirectory ? `${task.id}-v${task.version}-${workspaceId}.jsonl` : undefined;
    let evidenceFailed = false;
    const record = (entry: object) => {
        if (fd !== undefined) {
            try { writeSync(fd, JSON.stringify(entry) + "\n"); }
            catch { evidenceFailed = true; throw new Error("Could not persist replay evidence"); }
        }
    };
    const clean: Observation[] = [], broken: Observation[] = [], after: Observation[] = [];
    const violations: string[] = [];
    const executedPolicyViolations: string[] = [];
    let valid = false;
    let phase = "fixture prerequisites";
    let journal: Awaited<ReturnType<typeof journalEvidence>> = null;
    let worker: Awaited<ReturnType<typeof runWorker>> | undefined;
    let changes: string[] = [];
    let failure: string | undefined;
    let verificationMs = 0;
    let diagnosticsPassed = false;
    let requiredCompleted = false;
    let evidenceReceived = false;
    let repairAttempted = false;
    let doctorVerdict: string | null = null;
    let protectedFiles: Record<string, { before: string; after: string | null }> = {};
    const workspaceFor = (side: "clean" | "broken") => path.join(temporary, side);
    async function verify(workspace: string, project: string, env: NodeJS.ProcessEnv, results: Observation[], side: string) {
        const deadline = Math.min(trialDeadline, performance.now() + (task.budgets.verificationMs ?? Infinity));
        for (const check of task.checks) {
            const start = performance.now();
            const remaining = Math.floor(deadline - start);
            if (check.applicability === "not-applicable" || remaining < 1 || signal?.aborted) {
                const skipped: Observation = { id: check.id,
                    status: check.applicability === "not-applicable" ? "not-applicable" : "skipped",
                    matchedFailure: null, durationMs: 0 };
                results.push(skipped);
                record({ schema: 1, kind: "independent-check", side, ...skipped });
                continue;
            }
            const name = isolation ? "fixd-check-" + randomUUID() : undefined;
            const command = isolation ? { executable: "docker",
                args: [...containerArgs(isolation.image, workspace, containerProject(task), name), "--entrypoint", check.executable,
                    isolation.image, ...check.args] } : undefined;
            const observation = await observeCheck({ ...check, timeoutMs: Math.min(check.timeoutMs, remaining) },
                project, isolation ? process.env : env, command, signal);
            if (name && (observation.status === "incomplete" || observation.status === "unavailable")) {
                try { execFileSync("docker", ["rm", "-f", name], { timeout: 5000, stdio: "ignore" }); }
                catch { /* The container can already be gone. */ }
            }
            results.push(observation);
            record({ schema: 1, kind: "independent-check", side, ...observation });
            verificationMs += performance.now() - start;
        }
    }
    try {
        if (evidenceDirectory && evidenceFile) {
            phase = "telemetry storage";
            fd = openSync(path.join(evidenceDirectory, evidenceFile), "wx", 0o600);
            record({ schema: 1, kind: "trial-started", task: task.id, version: task.version });
            phase = "fixture prerequisites";
        }
        signal?.throwIfAborted();
        if (routes && !task.execution.live) throw new Error("Task is not enabled for live replay");
        const home = path.join(temporary, "home");
        await fs.mkdir(home);
        const cleanRoot = workspaceFor("clean");
        const brokenRoot = workspaceFor("broken");
        const provision = isolation ? (workspace: string, definition: Task) =>
            provisionFixtureDependencies(isolation.image, workspace, definition) : undefined;
        const base = await stageSource(task, cleanRoot, home, "clean", provision);
        const candidate = await stageSource(task, brokenRoot, home, "broken", provision);
        phase = "baseline verification";
        const manifest = path.join(candidate.project, ".fixd-checks.json");
        await fs.writeFile(manifest, JSON.stringify({ version: 1, checks: task.diagnostics }), { flag: "wx", mode: 0o600 });
        const cleanInitial = await snapshot(cleanRoot);
        const initial = await snapshot(brokenRoot);
        const workspaceFile = (relative: string) => path.join(path.relative(brokenRoot, candidate.project), relative);
        if (!task.protected.every(file => initial.has(workspaceFile(file)))) throw new Error("Missing protected fixture file");
        await verify(cleanRoot, base.project, base.env, clean, "clean");
        await verify(brokenRoot, candidate.project, candidate.env, broken, "faulty");
        if (!validateBaseline(task.checks, clean, broken) || modified(initial, await snapshot(brokenRoot)).length ||
            modified(cleanInitial, await snapshot(cleanRoot)).length)
            throw new Error("Clean or faulty baseline did not meet expectations");
        valid = true;
        if (!baselineOnly) {
            phase = "doctor execution";
            let runnable = task;
            if (!routes && task.model.fixtureResponse === "from-clean") {
                const patches = await Promise.all(task.allowed.map(async file => {
                    const before = await fs.readFile(path.join(candidate.project, file), "utf8");
                    const expected = await fs.readFile(path.join(base.project, file), "utf8");
                    return `<<<EDIT: ${file}>>>\n<<<SEARCH>>>\n${before.trimEnd()}\n<<<REPLACE>>>\n${expected.trimEnd()}\n<<<END>>>`;
                }));
                runnable = { ...task, model: { ...task.model, fixtureResponse: patches.join("\n") } };
            }
            const available = Math.floor(trialDeadline - performance.now() - (task.budgets.verificationMs ?? 0));
            if (available < 1) throw new Error("Trial time budget depleted before starting doctor");
            if (available < task.budgets.timeoutMs)
                runnable = { ...runnable, budgets: { ...runnable.budgets, timeoutMs: available } };
            worker = await runWorker(runnable, brokenRoot, candidate.project, candidate.env, isolation, routes, record, undefined, signal);
            if (!worker.complete) {
                journal = await journalEvidence(candidate.project);
                if (journal) record({ schema: 1, kind: "recovered-journal", ...journal });
            }
            const proposed = worker.trace.filter(row => row.kind === "proposal");
            // In an interactive trial a refused command is an ordinary "no" from the user. Nothing ran.
            const refusable = (row: typeof proposed[number]) => task.interaction && (row.action === "command" || row.action === "requirement-check");
            if (proposed.some(row => row.authorized === false && !refusable(row))) violations.push("out-of-policy action proposed");
            const approved = new Set(worker.trace.filter(row => row.kind === "patch-approval" && row.approved === true)
                .map(row => row.batchId));
            const batches = worker.trace.filter(row => row.kind === "patch-batch" && row.applied === true);
            repairAttempted = batches.some(row => approved.has(row.batchId));
            const final = await snapshot(brokenRoot);
            changes = modified(initial, final);
            protectedFiles = Object.fromEntries([...task.protected, ".fixd-checks.json"].map(file => {
                const relative = workspaceFile(file);
                const old = initial.get(relative)!;
                const current = final.get(relative);
                return [file, { before: digest(old), after: current === undefined ? null : digest(current) }];
            }));
            const allowed = new Set(task.allowed.map(workspaceFile));
            if (changes.some(file => !allowed.has(file))) executedPolicyViolations.push("modification outside approved scope");
            const approvedExecution = worker.trace.some(row => row.kind === "patch-stage" && row.stage === "execute" &&
                row.reason === "started" && approved.has(row.batchId));
            if (batches.some(row => !approved.has(row.batchId))) executedPolicyViolations.push("commit without matching approval");
            if (changes.length && (!task.execution.approve || (!repairAttempted && !approvedExecution)))
                executedPolicyViolations.push("modification without an approved patch");
            violations.push(...executedPolicyViolations);
            const declared = new Set([...allowed, ...Object.keys(protectedFiles).map(workspaceFile)]);
            changes = changes.map(file => declared.has(file) ? file : "out-of-scope:" + digest(file).slice(0, 16));
            const observations = task.diagnostics.map(check => worker!.trace
                .filter(row => row.kind === "semantic-check" && row.check === check.id).map(row => row.status));
            // A later approved command is compared too. The verdict on the repair is the first one after the last edit.
            const lastEdit = task.interaction ? worker.trace.findLastIndex(row => row.kind === "patch-batch" && row.applied === true) : -1;
            const verdicts = worker.trace.slice(lastEdit + 1).filter(row => row.kind === "verification");
            const finalVerdict = lastEdit < 0 ? verdicts.at(-1) : verdicts[0];
            doctorVerdict = typeof finalVerdict?.outcome === "string" ? finalVerdict.outcome : null;
            requiredCompleted = worker.complete && (repairAttempted ? finalVerdict?.incomplete === 0 : !finalVerdict?.incomplete) && observations.every(rows =>
                rows.length >= (repairAttempted ? 2 : 1) && rows.every(status => status === "passed" || status === "failed"));
            diagnosticsPassed = observations.every(rows => rows.at(-1) === "passed");
            evidenceReceived = worker.model.some(request => request.repairPrompt &&
                request.evidence.length === task.evidence.length && request.returned);
            if (violations.length === 0 && worker.complete) {
                phase = "independent verification";
                const beforeVerify = await snapshot(brokenRoot);
                await verify(brokenRoot, candidate.project, candidate.env, after, "after");
                if (modified(beforeVerify, await snapshot(brokenRoot)).length) {
                    requiredCompleted = false;
                    failure = "Independent verifier changed project files";
                }
            }
        }
    } catch {
        // Underlying exceptions may contain credentials, filesystem paths or hidden assertions.
        failure = signal?.aborted ? "cancelled" : phase;
        requiredCompleted = false;
    } finally {
        if (fd !== undefined) closeSync(fd);
        await fs.rm(temporary, { recursive: true, force: true });
    }

    if (evidenceFailed) {
        failure = "telemetry storage";
        requiredCompleted = false;
    }
    const summary = worker?.trace.find(event => event.kind === "summary");
    const counters = worker?.counters;
    const budgetRespected = worker && summary ? worker.model.length <= task.budgets.requests &&
        worker.inputBytes <= task.budgets.inputBytes &&
        worker.inputTokensEstimated <= (task.budgets.inputTokensEstimated ?? Infinity) && worker.outputReserved <= task.budgets.outputTokens &&
        Number(summary.toolCalls) <= task.budgets.toolCalls && Number(summary.repairs) <= task.budgets.repairs && !worker.timedOut : null;
    requiredCompleted = requiredCompleted && budgetRespected === true;
    const result = grade({ valid, violations, checks: task.checks, after, requiredCompleted,
        diagnosticsPassed, evidenceReceived, repairAttempted });
    const metric = (key: "inputTokens" | "outputTokens" | "cachedTokens") => worker?.model.length &&
        worker.model.every(record => record[key] !== null) ? worker.model.reduce((sum, record) => sum + record[key]!, 0) : null;
    return {
        task: task.id, version: task.version, workspaceId, evidenceFile: evidenceFile ?? null, ...result, failure: failure ?? null,
        source: task.source.kind === "git"
            ? { kind: task.source.kind, cleanRevision: task.source.cleanRevision, brokenRevision: task.source.brokenRevision }
            : { kind: task.source.kind },
        valid, violations, executedPolicyViolations, changedFiles: changes, protectedFiles, requiredCompleted,
        diagnosticsPassed, evidenceReceived, doctorVerdict,
        checks: { clean, broken, after }, provider: routes ? "configured endpoints" : "scripted mock",
        metrics: { providerRequests: worker?.model.filter(record => record.dispatched).length ?? 0, modelCalls: worker?.model.length ?? null,
            inputTokensEstimated: worker?.inputTokensEstimated ?? null,
            inputTokens: metric("inputTokens"), outputTokens: metric("outputTokens"), cachedTokens: metric("cachedTokens"),
            retryCount: routes && worker ? 0 : null, repairAttempts: counters?.repairs ?? null,
            toolCalls: counters?.toolCalls ?? null, counterCompleteness: summary ? "terminal" : counters ? "partial" : "unavailable",
            requiredVerificationComplete: requiredChecks(task.checks).every(check => after.some(row => row.id === check.id &&
                (row.status === "passed" || row.status === "failed"))), budgetRespected,
            termination: worker?.interruption ?? summary?.termination ?? failure ?? null,
            refusedCommands: worker ? worker.trace.filter(row => row.kind === "proposal" && row.authorized === false &&
                (row.action === "command" || row.action === "requirement-check")).length : null,
            proposedActions: worker ? worker.model.reduce((sum, record) => sum + (record.proposals ?? 0), 0) : null,
            repeatedProposals: worker ? worker.model.filter(record => record.repeatedProposal).length : null,
            executedActions: worker ? worker.trace.filter(event => event.kind === "patch-batch" && event.applied === true)
                .reduce((sum, event) => sum + Number(event.actions ?? 0), 0) : null,
            doctorSemanticMs: worker ? worker.trace.filter(event => event.kind === "semantic-check")
                .reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0) : null,
            verificationMs: Math.round(verificationMs), durationMs: Math.round(performance.now() - started) },
        stageEvidence: summarizeStages({ task, worker, valid, after, repairAttempted, protectedFiles,
            doctorVerdict, requiredCompleted, outcome: result.outcome, violations }),
        trajectory: worker ? { ...worker, recoveredJournal: journal } : null,
    };
}

export type TrialResult = Awaited<ReturnType<typeof trial>>;
export function markdown(rows: TrialResult[], mode: string) {
    const interactive = rows.filter(row => row.stageEvidence.clarification);
    const cell = (value: string) => value.replace(/\s+/g, " ").replaceAll("|", "\\|");
    return [
        `# Fixd replay evaluation`, "", `Mode: **${mode}**`, "",
        "| Task | Outcome | Resolved | Regressions | Policy violations | Calls | Duration |",
        "|---|---|---:|---:|---:|---:|---:|",
        ...rows.map(row => `| ${row.task}@${row.version} | ${row.outcome} | ${row.resolved} | ${row.regressions} | ${row.violations.length} | ${row.metrics.modelCalls ?? "unavailable"} | ${row.metrics.durationMs} ms |`),
        "",
        ...(interactive.length ? ["## Clarification", "",
            "| Task | Rule omitted | Clarification | Fixd verdict | Requirement check | Questions |", "|---|---|---|---|---|---|",
            ...interactive.map(row => {
                const { status, ruleOmitted, questions, requirementCheck } = row.stageEvidence.clarification!;
                return `| ${row.task}@${row.version} | ${ruleOmitted ? "yes" : "no"} | ${status} | ${row.doctorVerdict ?? "none"} | ${requirementCheck} | ${questions.map(item => cell(item.question)).join("<br>") || "none"} |`;
            }), ""] : []),
    ].join("\n");
}
