import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { promisify, stripVTControlCharacters } from "node:util";
import { redactContext } from "./context-budget.js";
import { loadConfig } from "./endpoints.js";
import { commandEnvironment } from "./execution-policy.js";
import { projectFile, readProjectText } from "./project-path.js";
import { consumeBudget, event, toolDeadline } from "./session-budget.js";
import { sessionInteraction } from "./session-interaction.js";
import { normalizeChecks, type CheckRun, type CheckStatus } from "./verification.js";

const CONFIG = ".fixd-checks.json";
const MAX_FAILURE_OUTPUT = 2048;
const exec = promisify(execFile);
type Check = { id: string; executable: string; args: string[]; timeoutMs: number };
type Manifest = { checks: Check[]; fingerprint: string };
const approval = new AsyncLocalStorage<{ root: string; manifest: Manifest; discovered?: boolean }>();

/** An executable form of an answer the user gave. `failure` is what the command prints when the answer is violated. */
export type RequirementCheck = { executable: string; args: string[]; failure: string };
export const REQUIREMENT_CHECK = "confirmed-requirement";
const requirement = new AsyncLocalStorage<{ root: string; check?: RequirementCheck; unavailable?: string }>();
type Status = { checker: string; status: CheckStatus; reason?: string; output?: string; streams?: string };

function failureExcerpt(stdout: string, stderr: string, endpointKeys: string[]): string {
    const text = stripVTControlCharacters([stderr, stdout].filter(Boolean).join("\n"))
        .replace(/\r\n?/g, "\n")
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
    let redacted = redactContext(text);
    for (const key of endpointKeys) {
        redacted = redacted.replaceAll(key, "[REDACTED]");
    }
    const excerpt = redacted
        .replace(/(\bbearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, "$1[REDACTED]")
        .replace(/(\b[\w-]{0,80}(?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*(?:(?:bearer|basic)\s+)?)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1[REDACTED]")
        .trim();
    if (excerpt.length <= MAX_FAILURE_OUTPUT) return excerpt;
    const marker = "\n[output truncated]\n";
    const failureLines = [...new Set(excerpt.split("\n").filter(line =>
        /^\s*(?:FAIL:|ERROR:|--- FAIL:|AssertionError\b|Traceback\b|[✘×])/.test(line)))];
    const headings = failureLines.join("\n");
    const failures = headings.length <= 700 ? headings : `${headings.slice(0, 280)}\n[other failures omitted]\n${headings.slice(-390)}`;
    const summary = failures ? `\n${failures}\n` : "";
    const head = 1400 - summary.length;
    return excerpt.slice(0, head) + marker + summary + excerpt.slice(-(MAX_FAILURE_OUTPUT - head - marker.length - summary.length));
}

export function formatSemanticFailureOutput(checks: CheckRun[]): string {
    return checks.flatMap(check => check.diagnostics)
        .filter(diagnostic => diagnostic.source === "semantic" && diagnostic.raw)
        .map(diagnostic => `${diagnostic.checker} command output (untrusted):\n  ${diagnostic.raw.replaceAll("\n", "\n  ")}`)
        .join("\n");
}

function readManifest(root: string): Manifest | null {
    const file = projectFile(root, CONFIG, true);
    try { lstatSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }

    const text = readProjectText(root, CONFIG, 16_384, true);
    if (text === null) throw new Error("Semantic check configuration is unreadable or too large");
    const parsed = JSON.parse(text);
    if (parsed?.version !== 1 || !Array.isArray(parsed.checks) || parsed.checks.length < 1 || parsed.checks.length > 8)
        throw new Error("Expected version 1 and one to eight semantic checks");
    const ids = new Set<string>();
    const checks = parsed.checks.map((item: Partial<Check> | null): Check => {
        if (!item || typeof item.id !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(item.id) || ids.has(item.id) ||
            typeof item.executable !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(item.executable) ||
            !Array.isArray(item.args) || item.args.length > 24 || item.args.some(arg =>
                typeof arg !== "string" || arg.length > 512 || /[\x00-\x1f\x7f]/.test(arg)) ||
            !Number.isSafeInteger(item.timeoutMs) || item.timeoutMs! < 10 || item.timeoutMs! > 60_000) {
            throw new Error("Invalid semantic check. Supply a unique id, executable name, literal argv and timeoutMs (10–60000).");
        }
        ids.add(item.id);
        return { id: item.id, executable: item.executable, args: [...item.args], timeoutMs: item.timeoutMs! };
    });
    return { checks, fingerprint: createHash("sha256").update(text).digest("hex") };
}

function discoverChecks(root: string): Manifest | null {
    const checks: Check[] = [];
    let scripts: Record<string, unknown> | undefined;
    const packageText = readProjectText(root, "package.json");
    if (packageText) {
        try {
            const manifest = JSON.parse(packageText);
            scripts = manifest?.scripts;
            const test = scripts?.test;
            if (typeof test === "string" && test.trim() && !test.includes("no test specified")) {
                const manager = /^(npm|pnpm|yarn|bun)@/.exec(manifest.packageManager ?? "")?.[1] ?? "npm";
                checks.push({ id: "package-test", executable: manager, args: ["run", "test"], timeoutMs: 60_000 });
            }
        } catch { /* Invalid manifests are handled by the package checker. */ }
    }
    if (readProjectText(root, "go.mod") !== null) {
        checks.push({ id: "go-test", executable: "go", args: ["test", "./..."], timeoutMs: 60_000 });
    }
    const tox = readProjectText(root, "tox.ini") ?? "";
    const make = readProjectText(root, "Makefile") ?? "";
    if (/(?:\{envpython\}|\bpython3?)\s+-m\s+unittest\b/.test(`${tox}\n${make}`)) {
        checks.push({ id: "python-unittest", executable: "python3", args: ["-B", "-m", "unittest"], timeoutMs: 60_000 });
    }
    if (!checks.length) return null;
    const contract = { checks, scripts: checks.some(check => check.id === "package-test") ? scripts : undefined };
    return { checks, fingerprint: createHash("sha256").update(JSON.stringify(contract)).digest("hex") };
}

function describeChecks(manifest: Manifest): string {
    return manifest.checks.map(({ id, executable, args, timeoutMs }) =>
        `${id}: ${JSON.stringify([executable, ...args])} (timeout ${timeoutMs} ms)`).join("\n");
}

export async function withDiscoveredChecks<T>(root: string, approve: (description: string) => Promise<boolean>, run: () => Promise<T>): Promise<T> {
    const canonical = realpathSync(root);
    const unapproved = () => requirement.run({ root: canonical }, run);
    try { if (readManifest(canonical)) return unapproved(); }
    catch { return unapproved(); }
    const manifest = discoverChecks(canonical);
    if (!manifest || !await approve(describeChecks(manifest))) return unapproved();
    return approval.run({ root: canonical, manifest, discovered: true }, unapproved);
}

export async function withSemanticChecks<T>(root: string, approve: (description: string) => Promise<boolean>, run: () => Promise<T>): Promise<T> {
    const canonical = realpathSync(root);
    const manifest = readManifest(canonical);
    if (!manifest) throw new Error("Create .fixd-checks.json before enabling semantic checks");
    if (!await approve(describeChecks(manifest))) throw new Error("Semantic checks were declined");
    return approval.run({ root: canonical, manifest }, () => requirement.run({ root: canonical }, run));
}

function normalizeStatuses(root: string, results: Status[]): CheckRun[] {
    return normalizeChecks(root, "semantic", results.map(({ checker, status, reason, output }) => ({
        checker, status, passed: status === "passed", skipped: status === "unavailable", skipReason: reason,
        errors: status === "failed" ? [{ severity: "error" as const, code: "SEMANTIC_CHECK_FAILED",
            message: `Semantic check ${checker} failed`, raw: output ?? "" }] : [],
        warnings: [],
    })));
}

async function executeCheck(root: string, check: Check): Promise<Status> {
    const started = Date.now();
    let result: Status;
    try {
        consumeBudget({ toolCalls: 1 });
        await exec(check.executable, check.args, { cwd: root, env: commandEnvironment(), shell: false,
            timeout: toolDeadline(check.timeoutMs), signal: sessionInteraction()?.signal, maxBuffer: 256 * 1024 });
        result = { checker: check.id, status: "passed" };
    } catch (error) {
        const failure = error as {
            code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string;
        };
        const status = failure.code === "ENOENT" ? "unavailable"
            : failure.killed || failure.signal || typeof failure.code !== "number" ? "error" : "failed";
        const streams = [failure.stderr, failure.stdout].filter(Boolean).join("\n");
        let output: string | undefined;
        if (status === "failed" && streams) {
            const { endpoints } = await loadConfig();
            const keys = Array.isArray(endpoints)
                ? endpoints.map(endpoint => endpoint?.apiKey).filter((key): key is string => typeof key === "string" && key.length >= 8)
                : [];
            output = failureExcerpt(failure.stdout ?? "", failure.stderr ?? "", keys);
        }
        result = { checker: check.id, status, output, streams, reason: status === "failed"
            ? `Check exited with status ${failure.code}` : "Check could not complete within execution limits" };
    }
    if (sessionInteraction()) event("semantic-check", {
        check: check.id, status: result.status, durationMs: Date.now() - started,
    });
    return result;
}

const requirementCommand = ({ executable, args }: RequirementCheck): Check =>
    ({ id: REQUIREMENT_CHECK, executable, args, timeoutMs: 60_000 });

/** Forgets the previous answer's check so a newer request can replace it. */
export function clearRequirementCheck(): void {
    const active = requirement.getStore();
    if (active) active.check = active.unavailable = undefined;
}

/** Keeps later verdicts inconclusive when an answered requirement has no usable check. */
export function markRequirementUnverified(reason: string): void {
    const active = requirement.getStore();
    if (active) { active.check = undefined; active.unavailable = reason; }
}

/**
 * Runs an approved requirement check against the unedited project and adds it to every later verification.
 * A failure must carry the check's own message. Any other failure means the check itself is broken.
 */
export async function establishRequirementCheck(root: string, check: RequirementCheck) {
    const result = await executeCheck(root, requirementCommand(check));
    // Runtimes echo source lines on a crash, so only a line ending in the message counts as the assertion firing.
    const asserted = stripVTControlCharacters(result.streams ?? "").split(/\r?\n/).some(line => line.trimEnd().endsWith(check.failure));
    if (result.status !== "passed" && !(result.status === "failed" && asserted))
        return { usable: false as const, reason: result.output || result.reason || "The check did not run" };
    const active = requirement.getStore();
    if (!active || active.root !== realpathSync(root)) return { usable: false as const, reason: "Verification is not active for this project" };
    active.check = check;
    active.unavailable = undefined;
    return { usable: true as const, heldBefore: result.status === "passed" };
}

export async function runSemanticChecks(root: string): Promise<CheckRun[]> {
    const checks = await runProjectChecks(root);
    const active = requirement.getStore();
    if (!active || active.root !== realpathSync(root)) return checks;
    if (active.check) return [...checks, ...normalizeStatuses(root, [await executeCheck(root, requirementCommand(active.check))])];
    if (active.unavailable) return [...checks, ...normalizeStatuses(root,
        [{ checker: REQUIREMENT_CHECK, status: "unavailable", reason: active.unavailable }])];
    return checks;
}

async function runProjectChecks(root: string): Promise<CheckRun[]> {
    const state = approval.getStore();
    const normalize = (results: Status[]) => normalizeStatuses(root, results);
    function unavailable(reason: string) {
        return normalize((state?.manifest.checks ?? [{ id: "configuration" }]).map(({ id }) =>
            ({ checker: id, status: "unavailable", reason })));
    }
    let manifest: Manifest | null;
    const readApproved = () => {
        const explicit = readManifest(root);
        return state?.discovered ? explicit ? null : discoverChecks(root) : explicit;
    };
    try { manifest = readApproved(); }
    catch { return unavailable("Invalid semantic check configuration"); }
    if (!manifest && !state) return [];
    if (!state || state.root !== realpathSync(root)) return unavailable("Run doctor --semantic-checks to approve the configured commands");
    const pinned = state.manifest;
    const stillApproved = () => {
        try { return readApproved()?.fingerprint === pinned.fingerprint; } catch { return false; }
    };
    if (!manifest || !stillApproved()) return unavailable("Semantic check configuration changed. Review it in a new session.");

    const results: Status[] = [];
    for (const check of pinned.checks) {
        if (!stillApproved()) return unavailable("Semantic check configuration changed. Review it in a new session.");
        results.push(await executeCheck(root, check));
    }
    if (!stillApproved()) return unavailable("Semantic check configuration changed during verification");
    return normalize(results).map((result, index) => result.status === "failed"
        ? { ...result, contextArguments: pinned.checks[index].args }
        : result);
}
