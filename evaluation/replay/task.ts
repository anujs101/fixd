import path from "node:path";
import type { RequirementCheck } from "../../cli/lib/semantic-checks.js";

export type Command = { id: string; executable: string; args: string[]; timeoutMs: number };
export type Check = Command & { purpose: "repair" | "invariant"; applicability?: "applicable" | "not-applicable";
    requirement?: "required" | "optional"; broken: "pass" | "fail"; failure?: string; success?: string };
type Files = Record<string, string>;
type Source =
    | { kind: "inline"; clean: Files; fault: Files }
    | { kind: "git"; locationEnv: string; cleanRevision: string; brokenRevision: string;
        projectDir: string; support: Array<{ revision: string; file: string; destination: string; sha256: string }>;
        substitutions: Array<{ file: string; search: string; replacement: string }>; dependencyDirs: string[];
        dependencyVersions: Array<{ directory: string; package: string; version: string }> };
export type Task = {
    id: string; version: number; source: Source; fault: string; groundTruth: string;
    diagnostics: Command[]; checks: Check[]; evidence: string[];
    allowed: string[]; protected: string[]; contextFiles?: string[];
    /** A stated request replaces the automatic repair loop. Only `request` is sent before Fixd asks something. */
    interaction?: {
        request: string;
        /** The rule left out of the request. `topic` is a pattern that recognizes a question about it. */
        missing?: { rule: string; topic: string };
        /** Exact commands the model may run after approval. Anything else is refused and counted. */
        commands: string[][];
        /** Runtimes a model-written requirement check may use. */
        checkRuntimes: string[];
        /** Answers for offline runs. Never used with a live route. */
        scripted?: { question: string; options: string[]; check: RequirementCheck };
    };
    execution: { approve: boolean; commands: "deny" | "listed"; live: boolean };
    model: { fixtureResponse: string; route: "doctor-config"; maxOutput: number };
    budgets: { requests: number; inputBytes: number; outputTokens: number; toolCalls: number; repairs: number; timeoutMs: number; providerMs?: number; inputTokensEstimated?: number;
        toolMs?: number; trialMs?: number; verificationMs?: number; verificationReserveMs?: number };
};

const id = /^[a-z][a-z0-9-]{0,39}$/;
const revision = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const envName = /^FIXD_EVAL_[A-Z0-9_]+$/;
const executable = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
const record = (value: unknown, label: string): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}`);
    return value as Record<string, unknown>;
};
function text(value: unknown, label: string, limit: number, pattern?: RegExp): string {
    if (typeof value !== "string" || !value.trim() || value.length > limit || (pattern && !pattern.test(value)))
        throw new Error(`Invalid ${label}`);
    return value;
}
function integer(value: unknown, label: string, min: number, max: number): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
        throw new Error(`Invalid ${label}`);
    return value;
}
function list<T>(value: unknown, label: string, max: number, decode: (item: unknown) => T): T[] {
    if (!Array.isArray(value) || value.length > max) throw new Error(`Invalid ${label}`);
    return value.map(decode);
}
function file(value: unknown): string {
    const relative = text(value, "project file", 250, /^[a-zA-Z0-9_@./-]+$/);
    if (path.posix.isAbsolute(relative) || relative.split("/").some(part =>
        !part || [".", "..", ".git", ".fixd", "node_modules"].includes(part) || /^\.env(?:\.|$)/.test(part)))
        throw new Error("Invalid project-relative path");
    return relative;
}
function files(value: unknown): Files {
    const entries = Object.entries(record(value, "fixture files"));
    if (entries.length > 32) throw new Error("Too many fixture files");
    return Object.fromEntries(entries.map(([name, content]) => {
        if (typeof content !== "string" || content.length > 64_000) throw new Error("Invalid fixture content");
        return [file(name), content];
    }));
}
function command(value: unknown): Command {
    const raw = record(value, "command");
    return {
        id: text(raw.id, "check ID", 40, id), executable: text(raw.executable, "executable", 80, executable),
        args: list(raw.args, "arguments", 24, arg => text(arg, "argument", 512, /^[^\x00-\x1f\x7f]+$/)),
        timeoutMs: integer(raw.timeoutMs, "check timeout", 10, 60_000),
    };
}
function source(value: unknown): Source {
    const raw = record(value, "source");
    if (raw.kind === "inline") return { kind: raw.kind, clean: files(raw.clean), fault: files(raw.fault) };
    if (raw.kind !== "git") throw new Error("Invalid source kind");
    return {
        kind: raw.kind, locationEnv: text(raw.locationEnv, "local repository variable", 80, envName),
        cleanRevision: text(raw.cleanRevision, "clean revision", 40, revision),
        brokenRevision: text(raw.brokenRevision, "broken revision", 40, revision),
        projectDir: raw.projectDir === "." ? "." : file(raw.projectDir),
        dependencyDirs: list(raw.dependencyDirs, "dependency directories", 6, entry => entry === "." ? "." : file(entry)),
        dependencyVersions: list(raw.dependencyVersions, "required dependency versions", 10, value => {
            const entry = record(value, "dependency version");
            return {
                directory: entry.directory === "." ? "." : file(entry.directory),
                package: text(entry.package, "package name", 120, /^(?:@[\w-]+\/)?[\w-][\w.-]*$/),
                version: text(entry.version, "exact package version", 60, /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/),
            };
        }),
        substitutions: list(raw.substitutions, "fault substitutions", 8, entry => {
            const substitution = record(entry, "fault substitution");
            return { file: file(substitution.file), search: text(substitution.search, "search", 1000),
                replacement: text(substitution.replacement, "replacement", 1000) };
        }),
        support: list(raw.support, "support files", 8, entry => {
            const support = record(entry, "support file");
            return { revision: text(support.revision, "support revision", 40, revision), file: file(support.file),
                destination: file(support.destination), sha256: text(support.sha256, "support checksum", 64, hash) };
        }),
    };
}

function interaction(value: unknown): NonNullable<Task["interaction"]> {
    const raw = record(value, "interaction");
    const line = (item: unknown, label: string, limit: number) => text(item, label, limit, /^[^\x00-\x1f\x7f]+$/);
    const request = text(raw.request, "user request", 2048);
    let missing: NonNullable<Task["interaction"]>["missing"];
    if (raw.missing !== undefined) {
        const spec = record(raw.missing, "missing rule");
        missing = { rule: line(spec.rule, "missing rule", 512), topic: line(spec.topic, "question topic", 400) };
        new RegExp(missing.topic, "i");
        if (request.includes(missing.rule)) throw new Error("The request already states the missing rule");
    }
    let scripted: NonNullable<Task["interaction"]>["scripted"];
    if (raw.scripted !== undefined) {
        const spec = record(raw.scripted, "scripted answers");
        const check = record(spec.check, "scripted check");
        scripted = { question: line(spec.question, "scripted question", 500),
            options: list(spec.options, "scripted options", 4, item => line(item, "scripted option", 300)),
            check: { executable: text(check.executable, "check executable", 80, executable),
                args: list(check.args, "check arguments", 24, item => text(item, "check argument", 2000)),
                failure: line(check.failure, "check failure", 200) } };
    }
    return { request, ...(missing && { missing }), ...(scripted && { scripted }),
        commands: list(raw.commands, "listed commands", 8, item => {
            const argv = list(item, "listed command", 24, arg => line(arg, "argument", 512));
            if (!argv.length) throw new Error("Invalid listed command");
            return argv;
        }),
        checkRuntimes: list(raw.checkRuntimes, "check runtimes", 4, item => text(item, "check runtime", 80, executable)) };
}

export function decodeTask(value: unknown): Task {
    const raw = record(value, "task");
    const execution = record(raw.execution, "execution policy");
    const model = record(raw.model, "model policy");
    const budgets = record(raw.budgets, "budgets");
    if (typeof execution.approve !== "boolean" || typeof execution.live !== "boolean" ||
        execution.commands !== (raw.interaction === undefined ? "deny" : "listed") || model.route !== "doctor-config") throw new Error("Invalid execution or model policy");
    const version = integer(raw.version, "task version", 1, 1000);
    const diagnostics = list(raw.diagnostics, "diagnostic commands", 8, command);
    const checks = list(raw.checks, "independent checks", 12, value => {
        const spec = record(value, "independent check");
        if ((spec.purpose !== "repair" && spec.purpose !== "invariant") || (spec.broken !== "pass" && spec.broken !== "fail"))
            throw new Error("Invalid check expectations");
        if (spec.purpose === "invariant" && spec.broken !== "pass") throw new Error("An invariant must pass on the faulty baseline");
        if ((spec.applicability !== undefined && !["applicable", "not-applicable"].includes(String(spec.applicability))) ||
            (spec.requirement !== undefined && !["required", "optional"].includes(String(spec.requirement))) ||
            (version === 1 && (spec.applicability !== undefined || spec.requirement !== undefined)))
            throw new Error("Invalid check applicability or requirement for task version");
        return { ...command(spec), purpose: spec.purpose, broken: spec.broken,
            ...(spec.applicability === undefined ? {} : { applicability: spec.applicability as Check["applicability"] }),
            ...(spec.requirement === undefined ? {} : { requirement: spec.requirement as Check["requirement"] }),
            ...(spec.success === undefined ? {} : { success: text(spec.success, "success marker", 240) }),
            ...(spec.failure === undefined ? {} : { failure: text(spec.failure, "failure marker", 240) }) } satisfies Check;
    });
    const allowed = list(raw.allowed, "allowed files", 24, file);
    const contextFiles = raw.contextFiles === undefined ? undefined : list(raw.contextFiles, "context files", 8, file);
    if (contextFiles && new Set(contextFiles).size !== contextFiles.length) throw new Error("Duplicate context files");
    const protectedFiles = list(raw.protected, "protected files", 32, file);
    const evidence = list(raw.evidence, "evidence markers", 12, value => text(value, "evidence marker", 240));
    if (!diagnostics.length || new Set(diagnostics.map(check => check.id)).size !== diagnostics.length ||
        new Set(checks.map(check => check.id)).size !== checks.length ||
        !checks.some(check => check.purpose === "repair" && check.broken === "fail" && check.failure &&
            check.requirement !== "optional" && check.applicability !== "not-applicable") ||
        checks.some(check => check.broken === "fail" && !check.failure) ||
        !evidence.length || !allowed.length || allowed.some(file => protectedFiles.includes(file) || file === ".fixd-checks.json"))
        throw new Error("Incomplete or overlapping evaluation criteria");
    const timeoutMs = integer(budgets.timeoutMs, "trial timeout", 1000, 900_000);
    const timing = Object.fromEntries((["providerMs", "toolMs", "trialMs", "verificationMs", "verificationReserveMs"] as const)
        .filter(key => budgets[key] !== undefined)
        .map(key => [key, integer(budgets[key], key, 1, key === "trialMs" ? 1_200_000 : key === "verificationMs" ? 180_000 : timeoutMs - 1)]));
    return {
        id: text(raw.id, "task ID", 40, id), version,
        source: source(raw.source), fault: text(raw.fault, "fault description", 1000),
        groundTruth: text(raw.groundTruth, "hidden ground truth", 3000), diagnostics, checks, evidence, allowed, protected: protectedFiles,
        ...(contextFiles === undefined ? {} : { contextFiles }),
        ...(raw.interaction === undefined ? {} : { interaction: interaction(raw.interaction) }),
        execution: { approve: execution.approve, commands: execution.commands as Task["execution"]["commands"], live: execution.live },
        model: { route: model.route, fixtureResponse: text(model.fixtureResponse, "mock response", 64_000),
            maxOutput: integer(model.maxOutput, "per-request output tokens", 16, 8192) },
        budgets: { requests: integer(budgets.requests, "requests", 1, 20), inputBytes: integer(budgets.inputBytes, "input bytes", 1024, 512_000),
            outputTokens: integer(budgets.outputTokens, "output tokens", 16, 131_072),
            toolCalls: integer(budgets.toolCalls, "tool calls", 1, 120), repairs: integer(budgets.repairs, "repair attempts", 1, 8),
            timeoutMs, ...timing,
            ...(budgets.inputTokensEstimated === undefined ? {} : { inputTokensEstimated:
                integer(budgets.inputTokensEstimated, "estimated input tokens", 1, 512_000) }) },
    };
}
