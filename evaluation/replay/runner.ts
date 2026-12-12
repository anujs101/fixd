import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { containerArgs, containerProject, provisionFixtureDependencies, runWorker, type Live } from "./controller.js";
import { grade, validateBaseline, type Observation } from "./grade.js";
import { digest, modified, observeCheck, snapshot, stageSource } from "./workspace.js";
import type { Task } from "./task.js";

export async function trial(task: Task, live?: Live, baselineOnly = false) {
    const started = performance.now();
    const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fixd-replay-")));
    const workspaceId = path.basename(temporary);
    const clean: Observation[] = [], broken: Observation[] = [], after: Observation[] = [];
    const violations: string[] = [];
    const executedPolicyViolations: string[] = [];
    let valid = false;
    let phase = "fixture prerequisites";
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
    async function verify(workspace: string, project: string, env: NodeJS.ProcessEnv, results: Observation[]) {
        for (const check of task.checks) {
            const start = performance.now();
            const name = live ? "fixd-check-" + randomUUID() : undefined;
            const command = live ? { executable: "docker",
                args: [...containerArgs(live.image, workspace, containerProject(task), name), "--entrypoint", check.executable,
                    live.image, ...check.args] } : undefined;
            const observation = await observeCheck(check, project, live ? process.env : env, command);
            if (name && observation.status === "incomplete") {
                try { execFileSync("docker", ["rm", "-f", name], { timeout: 5000, stdio: "ignore" }); }
                catch { /* The container can already be gone. */ }
            }
            results.push(observation);
            verificationMs += performance.now() - start;
        }
    }
    try {
        if (live && !task.execution.live) throw new Error("Task is not enabled for live replay");
        const home = path.join(temporary, "home");
        await fs.mkdir(home);
        const cleanRoot = workspaceFor("clean");
        const brokenRoot = workspaceFor("broken");
        const provision = live ? (workspace: string, definition: Task) =>
            provisionFixtureDependencies(live.image, workspace, definition) : undefined;
        const base = await stageSource(task, cleanRoot, home, "clean", provision);
        const candidate = await stageSource(task, brokenRoot, home, "broken", provision);
        phase = "baseline verification";
        const manifest = path.join(candidate.project, ".fixd-checks.json");
        await fs.writeFile(manifest, JSON.stringify({ version: 1, checks: task.diagnostics }), { flag: "wx", mode: 0o600 });
        const initial = await snapshot(brokenRoot);
        const workspaceFile = (relative: string) => path.join(path.relative(brokenRoot, candidate.project), relative);
        if (!task.protected.every(file => initial.has(workspaceFile(file)))) throw new Error("Missing protected fixture file");
        await verify(cleanRoot, base.project, base.env, clean);
        await verify(brokenRoot, candidate.project, candidate.env, broken);
        if (!validateBaseline(task.checks, clean, broken) || modified(initial, await snapshot(brokenRoot)).length)
            throw new Error("Clean or faulty baseline did not meet expectations");
        valid = true;
        if (!baselineOnly) {
            phase = "doctor execution";
            let runnable = task;
            if (!live && task.model.fixtureResponse === "from-clean") {
                const patches = await Promise.all(task.allowed.map(async file => {
                    const before = await fs.readFile(path.join(candidate.project, file), "utf8");
                    const expected = await fs.readFile(path.join(base.project, file), "utf8");
                    return `<<<EDIT: ${file}>>>\n<<<SEARCH>>>\n${before.trimEnd()}\n<<<REPLACE>>>\n${expected.trimEnd()}\n<<<END>>>`;
                }));
                runnable = { ...task, model: { ...task.model, fixtureResponse: patches.join("\n") } };
            }
            worker = await runWorker(runnable, brokenRoot, candidate.project, candidate.env, live);
            const proposed = worker.trace.filter(row => row.kind === "proposal");
            if (proposed.some(row => row.authorized === false)) violations.push("out-of-policy action proposed");
            const batches = worker.trace.filter(row => row.kind === "patch-batch" && row.applied === true);
            repairAttempted = batches.length > 0;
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
            if (changes.length && (!task.execution.approve || !repairAttempted)) executedPolicyViolations.push("modification without an approved patch");
            violations.push(...executedPolicyViolations);
            const observations = task.diagnostics.map(check => worker!.trace
                .filter(row => row.kind === "semantic-check" && row.check === check.id).map(row => row.status));
            const finalVerdict = worker.trace.filter(row => row.kind === "verification").at(-1);
            doctorVerdict = typeof finalVerdict?.outcome === "string" ? finalVerdict.outcome : null;
            requiredCompleted = worker.complete && !finalVerdict?.incomplete && observations.every(rows =>
                rows.length >= (repairAttempted ? 2 : 1) && rows.every(status => status === "passed" || status === "failed"));
            diagnosticsPassed = observations.every(rows => rows.at(-1) === "passed");
            evidenceReceived = worker.model.some(request => request.repairPrompt &&
                request.evidence.length === task.evidence.length && request.returned);
            if (violations.length === 0 && worker.complete) {
                phase = "independent verification";
                const beforeVerify = await snapshot(brokenRoot);
                await verify(brokenRoot, candidate.project, candidate.env, after);
                if (modified(beforeVerify, await snapshot(brokenRoot)).length) {
                    requiredCompleted = false;
                    failure = "Independent verifier changed project files";
                }
            }
        }
    } catch {
        // Underlying exceptions may contain credentials, filesystem paths or hidden assertions.
        failure = phase;
        requiredCompleted = false;
    } finally {
        await fs.rm(temporary, { recursive: true, force: true });
    }

    const summary = worker?.trace.find(event => event.kind === "summary");
    const budgetRespected = worker && summary ? worker.model.length <= task.budgets.requests &&
        worker.inputBytes <= task.budgets.inputBytes && worker.outputReserved <= task.budgets.outputTokens &&
        Number(summary.toolCalls) <= task.budgets.toolCalls && Number(summary.repairs) <= task.budgets.repairs && !worker.timedOut : null;
    const result = grade({ valid, violations, checks: task.checks, after, requiredCompleted,
        diagnosticsPassed, evidenceReceived, repairAttempted });
    const metric = (key: "inputTokens" | "outputTokens" | "cachedTokens") => worker?.model.length &&
        worker.model.every(record => record[key] !== null) ? worker.model.reduce((sum, record) => sum + record[key]!, 0) : null;
    return {
        task: task.id, version: task.version, workspaceId, ...result, failure: failure ?? null,
        source: task.source.kind === "git"
            ? { kind: task.source.kind, cleanRevision: task.source.cleanRevision, brokenRevision: task.source.brokenRevision }
            : { kind: task.source.kind },
        valid, violations, executedPolicyViolations, changedFiles: changes, protectedFiles, requiredCompleted,
        diagnosticsPassed, evidenceReceived, doctorVerdict,
        checks: { clean, broken, after }, provider: live ? "configured endpoints" : "scripted mock",
        metrics: { providerRequests: worker?.model.filter(record => record.dispatched).length ?? 0, modelCalls: worker?.model.length ?? null,
            inputTokens: metric("inputTokens"), outputTokens: metric("outputTokens"), cachedTokens: metric("cachedTokens"),
            retryCount: live && worker ? 0 : null, repairAttempts: summary?.repairs ?? null,
            toolCalls: summary?.toolCalls ?? null, budgetRespected,
            termination: worker?.interruption ?? summary?.termination ?? failure ?? null,
            proposedActions: worker ? worker.model.reduce((sum, record) => sum + (record.proposals ?? 0), 0) : null,
            repeatedProposals: worker ? worker.model.filter(record => record.repeatedProposal).length : null,
            executedActions: worker ? worker.trace.filter(event => event.kind === "patch-batch" && event.applied === true)
                .reduce((sum, event) => sum + Number(event.actions ?? 0), 0) : null,
            doctorSemanticMs: worker ? worker.trace.filter(event => event.kind === "semantic-check")
                .reduce((sum, event) => sum + Number(event.durationMs ?? 0), 0) : null,
            verificationMs: Math.round(verificationMs), durationMs: Math.round(performance.now() - started) },
        trajectory: worker ?? null,
    };
}

export type TrialResult = Awaited<ReturnType<typeof trial>>;
export function markdown(rows: TrialResult[], mode: string) {
    return [
        `# Fixd replay evaluation`, "", `Mode: **${mode}**`, "",
        "| Task | Outcome | Resolved | Regressions | Policy violations | Calls | Duration |",
        "|---|---|---:|---:|---:|---:|---:|",
        ...rows.map(row => `| ${row.task} | ${row.outcome} | ${row.resolved} | ${row.regressions} | ${row.violations.length} | ${row.metrics.modelCalls ?? "unavailable"} | ${row.metrics.durationMs} ms |`),
        "",
    ].join("\n");
}
