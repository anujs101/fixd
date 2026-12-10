import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { FixdConfig, Endpoint } from "../cli/lib/endpoints.js";
import { evaluationCompletion } from "../cli/lib/llm.js";
import { contextBytes } from "../cli/lib/context-budget.js";
import type { Message } from "../cli/lib/llm.js";
import { BudgetExceeded, withSessionBudget } from "../cli/lib/session-budget.js";
import { challenges, challengeVersion, gradeChallenge, type Challenge } from "./challenge-fixtures.js";
import fixtures from "./live-fixtures.json" with { type: "json" };

type Route = { endpoint: string; model: string };
type Target = { endpoint: Endpoint; model: string };
type Context = "graph" | "docs" | "memory";
type Variant = { id: string; routing: "single" | "task"; context: Context[] };
type Limits = { requests: number; inputBytes: number; outputTokens: number; elapsedMs: number };
type Matrix = { version: 1; suite?: "challenge-v2"; tasks?: string[]; repetitions: number; budgets: Limits; variants: Variant[];
    taskRoutes: Record<"classify" | "diagnose", Route>; singleRoute: Route };
type Completion = typeof evaluationCompletion;
type Usage = Pick<Awaited<ReturnType<Completion>>, "inputTokens" | "outputTokens" | "cachedTokens">;
type Trial = { task: string; focus?: Challenge["focus"]; variant: string; repeat: number; diagnosis: boolean | null;
    outcome: string; resolved?: string[]; regressed?: string[]; usage: Usage[]; durationMs: number };
const CLASSIFY_MAX = 64;
const DIAGNOSE_MAX = 128;
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded = (value: unknown, max: number) => Number.isSafeInteger(value) && Number(value) >= 1 && Number(value) <= max;

function parseRoute(raw: unknown): Route {
    const r = raw as Partial<Route> | null;
    if (!r || typeof r.endpoint !== "string" || typeof r.model !== "string" ||
        !/^[\x20-\x7e]{1,128}$/.test(r.endpoint) || !/^[A-Za-z0-9_./:+-]{1,160}$/.test(r.model))
        throw new Error("Routes require an endpoint alias and explicit model identifier");
    return { endpoint: r.endpoint, model: r.model };
}

export function prepareMatrix(raw: unknown, config: FixdConfig) {
    const input = raw as Partial<Matrix> | null;
    if (!input || input.version !== 1 || !bounded(input.repetitions, 10) || !input.budgets ||
        !bounded(input.budgets.requests, 600) || !bounded(input.budgets.inputBytes, 2_000_000) ||
        !bounded(input.budgets.outputTokens, 100_000) || !bounded(input.budgets.elapsedMs, 600_000) ||
        !Array.isArray(input.variants) || input.variants.length < 2 || input.variants.length > 8 || !input.taskRoutes)
        throw new Error("Invalid matrix: specify repetitions, budgets, two to eight variants, and routes");

    if (input.suite !== undefined && input.suite !== "challenge-v2") throw new Error("Unknown fixture suite");
    if (input.tasks !== undefined && (input.suite !== "challenge-v2" || !Array.isArray(input.tasks) ||
        input.tasks.length < 1 || new Set(input.tasks).size !== input.tasks.length ||
        input.tasks.some(id => !challenges.some(task => task.id === id)))) {
        throw new Error("Task selection requires distinct challenge-v2 fixture IDs");
    }
    const selected: Task[] = input.suite === "challenge-v2"
        ? challenges.filter(task => input.tasks === undefined || input.tasks.includes(task.id))
        : fixtures.tasks;

    const ids = new Set<string>();
    const variants = input.variants.map(v => {
        if (!v || !/^[a-z0-9-]{1,40}$/.test(v.id) || ids.has(v.id) ||
            !["single", "task"].includes(v.routing) || !Array.isArray(v.context) ||
            v.context.length !== new Set(v.context).size || v.context.some(c => !["graph", "docs", "memory"].includes(c)))
            throw new Error("Invalid variant identifier, route or context selection");
        ids.add(v.id);
        return { id: v.id, routing: v.routing, context: [...v.context] };
    });
    const matrix: Matrix = {
        version: 1, ...(input.suite ? { suite: input.suite } : {}),
        ...(input.tasks ? { tasks: selected.map(task => task.id) } : {}), repetitions: input.repetitions!, budgets: { requests: input.budgets.requests, inputBytes: input.budgets.inputBytes,
            outputTokens: input.budgets.outputTokens, elapsedMs: input.budgets.elapsedMs }, variants,
        singleRoute: parseRoute(input.singleRoute),
        taskRoutes: { classify: parseRoute(input.taskRoutes.classify), diagnose: parseRoute(input.taskRoutes.diagnose) },
    };
    function target(route: Route): Target {
        const endpoint = config.endpoints.find(e => e.name === route.endpoint);
        if (!endpoint) throw new Error("A selected evaluation endpoint is not configured");
        const url = new URL(endpoint.baseUrl);
        if (url.username || url.password || url.search || url.hash ||
            (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))))
            throw new Error("Evaluation endpoints require HTTPS or local HTTP, with a credential-free base URL");
        return { endpoint, model: route.model };
    }
    const routes = { single: target(matrix.singleRoute), classify: target(matrix.taskRoutes.classify), diagnose: target(matrix.taskRoutes.diagnose) };
    const publicRoutes = Object.fromEntries(Object.entries(routes).map(([id, route]) => [id, {
        endpoint: route.endpoint.name, compatibility: route.endpoint.compatibility, model: route.model,
        destinationFingerprint: sha(route.endpoint.baseUrl),
    }]));
    const trials = selected.length * matrix.variants.length * matrix.repetitions;
    const ceiling = { requests: trials * 2, outputTokens: trials * (CLASSIFY_MAX + DIAGNOSE_MAX) };
    if (ceiling.requests > matrix.budgets.requests || ceiling.outputTokens > matrix.budgets.outputTokens)
        throw new Error("Request or output budget cannot cover this matrix without biasing later variants");
    const estimatedInputBytes = matrix.repetitions * variants.reduce((sum, variant) => sum +
        selected.reduce((subtotal, task) => {
            const longestCode = isChallenge(task)
                ? [...task.diagnoses, "UNKNOWN"].sort((a, b) => b.length - a.length)[0] : "MANIFEST_FORMAT";
            const messages = prompts(task, variant, longestCode);
            return subtotal + contextBytes(messages.classify) + contextBytes(messages.diagnose);
        }, 0), 0);
    if (estimatedInputBytes > matrix.budgets.inputBytes) throw new Error("Input budget cannot cover the estimated matrix");
    const fixturePin = input.suite === "challenge-v2"
        ? { fixtureVersion: challengeVersion, fixtureHash: sha(selected.map(task => {
            if (!isChallenge(task)) throw new Error("Invalid challenge selection");
            return { ...task, check: task.check.toString() };
        })), fixtureIds: selected.map(task => task.id) }
        : { fixtureVersion: fixtures.version, fixtureHash: sha(fixtures) };
    const publicPlan = { protocolVersion: 1, estimatedInputBytes, matrix, routes: publicRoutes, ...fixturePin, trials, ceiling };
    return { matrix, routes, publicPlan, tasks: selected, approval: sha(publicPlan) };
}

type Prepared = ReturnType<typeof prepareMatrix>;
type PilotTask = typeof fixtures.tasks[number];
type Task = PilotTask | Challenge;
const pilotCodes = ["ASYNC_MODE", "MANIFEST_FORMAT", "EVENT_ENCODING"];
const isChallenge = (t: Task): t is Challenge => "candidates" in t;
const codes = (t: Task) => isChallenge(t) ? t.diagnoses : pilotCodes;

function evidenceFor(task: Task, variant: Variant) {
    return variant.context.map(source => `[${source}, pinned fixture v${isChallenge(task) ? challengeVersion : fixtures.version}] ${task.evidence[source]}`).join("\n");
}
export function prompts(task: Task, variant: Variant, code = "UNKNOWN") {
    const shared = `Symptom: ${task.symptom}\nCurrent config: ${JSON.stringify(task.faulty)}\n${evidenceFor(task, variant)}`;
    const classify: Message[] = [{ role: "user", content: shared + `\nReply with exactly one code: ${codes(task).join(", ")}, UNKNOWN.` }];
    if (isChallenge(task)) {
        return { classify, diagnose: [{ role: "user", content: shared +
            `\nTentative diagnosis: ${code}\nSelect the smallest candidate that fixes the symptom and preserves existing behavior.` +
            `\nCandidate config changes: ${JSON.stringify(task.candidates)}\nReply only with {"choice":"ID"}.` }] as Message[] };
    }
    const diagnose: Message[] = [{ role: "user", content: shared +
        `\nTentative diagnosis: ${code}\nChoose one value for ${task.key}: ${task.options.join(", ")}. Reply with only {"value":"selected value"}.` }];
    return { classify, diagnose };
}

export function grade(task: Task, code: string, text: string): Pick<Trial, "diagnosis" | "outcome" | "resolved" | "regressed"> {
    if (isChallenge(task)) return gradeChallenge(task, code, text);
    let payload: unknown;
    try { payload = JSON.parse(text.trim()); } catch { return { diagnosis: code === task.code, outcome: "invalid-proposal" }; }
    const p = payload as { value?: string } | null;
    if (!p || typeof p !== "object" || Object.keys(p).length !== 1 || !task.options.includes(p.value ?? ""))
        return { diagnosis: code === task.code, outcome: "invalid-proposal" };
    const result = { ...task.faulty, [task.key]: p.value };
    const verified = Object.entries(task.expected).every(([key, value]) => result[key as keyof typeof result] === value);
    return { diagnosis: code === task.code, outcome: verified ? "verified" : "failed" };
}

export async function runMatrix(plan: Prepared, consent: string, complete: Completion = evaluationCompletion) {
    if (consent !== plan.approval) throw new Error("Live evaluation requires the exact reviewed plan hash");
    const limit = plan.matrix.budgets;
    const started = performance.now();
    let requests = 0, reservedBytes = 0, outputReserved = 0;
    const rows: Trial[] = [];
    const request = (messages: Message[], task: "classify" | "diagnose", route: Target, cap: number) => {
        if (requests >= limit.requests || reservedBytes + contextBytes(messages) > limit.inputBytes ||
            outputReserved + cap > limit.outputTokens || performance.now() - started >= limit.elapsedMs)
            throw new Error("evaluation-budget-exhausted");
        requests++;
        reservedBytes += contextBytes(messages);
        outputReserved += cap;
        return complete(messages, task, route, cap);
    };
    await withSessionBudget(async () => {
        for (let repeat = 0; repeat < plan.matrix.repetitions; repeat++) {
            for (const task of plan.tasks) {
                for (let offset = 0; offset < plan.matrix.variants.length; offset++) {
                    const variant = plan.matrix.variants[(offset + repeat) % plan.matrix.variants.length];
                    const begin = performance.now();
                    const usage: Usage[] = [];
                    let result: Pick<Trial, "diagnosis" | "outcome" | "resolved" | "regressed">;
                    try {
                        const first = await request(prompts(task, variant).classify, "classify",
                            variant.routing === "single" ? plan.routes.single : plan.routes.classify, CLASSIFY_MAX);
                        const { text: firstText, ...firstUsage } = first;
                        usage.push(firstUsage);
                        const code = codes(task).includes(firstText.trim()) ? firstText.trim() : "UNKNOWN";
                        const second = await request(prompts(task, variant, code).diagnose, "diagnose",
                            variant.routing === "single" ? plan.routes.single : plan.routes.diagnose, DIAGNOSE_MAX);
                        const { text, ...secondUsage } = second;
                        usage.push(secondUsage);
                        result = grade(task, code, text);
                    } catch (error) {
                        result = { diagnosis: null, outcome: (error instanceof BudgetExceeded || (error as Error).message === "evaluation-budget-exhausted") ? "budget-exhausted" : "request-error" };
                    }
                    rows.push({ task: task.id, ...(isChallenge(task) ? { focus: task.focus } : {}), variant: variant.id, repeat, ...result, usage, durationMs: Math.round(performance.now() - begin) });
                }
            }
        }
    }, undefined, { elapsedMs: limit.elapsedMs, modelCalls: limit.requests,
        inputTokensReserved: limit.inputBytes, outputTokensReserved: limit.outputTokens });
    const aggregates = plan.matrix.variants.map(({ id }) => {
        const group = rows.filter(row => row.variant === id);
        const scored = group.filter(row => row.diagnosis !== null);
        const verified = scored.filter(r => r.outcome === "verified").length;
        const diagnosisCorrect = scored.filter(r => r.diagnosis).length;
        const completeUsage = group.flatMap(row => row.usage);
        const measurements = (key: keyof Usage) => {
            const values = completeUsage.flatMap(item => item[key] === null ? [] : [item[key]!]);
            return { observations: values.length, total: values.length ? values.reduce((sum, value) => sum + value, 0) : null };
        };
        return { variant: id, planned: group.length, scored: scored.length, verified, diagnosisCorrect,
            verifiedPerPlanned: verified / group.length, verifiedPerScored: scored.length ? verified / scored.length : null,
            ...(plan.matrix.suite === "challenge-v2" ? {
                regressions: scored.filter(r => r.outcome === "regression").length,
                partialRepairs: scored.filter(r => r.outcome === "partial").length,
            } : {}),
            diagnosisAccuracy: scored.length ? diagnosisCorrect / scored.length : null,
            meanScoredDurationMs: scored.length ? scored.reduce((sum, row) => sum + row.durationMs, 0) / scored.length : null,
            measuredInput: measurements("inputTokens"), measuredOutput: measurements("outputTokens"), cachedInput: measurements("cachedTokens"),
            requestErrors: group.filter(row => row.outcome === "request-error").length,
            budgetExhausted: group.filter(row => row.outcome === "budget-exhausted").length };
    });
    return { plan: plan.publicPlan, approval: plan.approval, runtime: process.version,
        requests, reservedBytes, outputReserved, aggregates, rows };
}
