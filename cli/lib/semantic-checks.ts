import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { discoverChecks, emptyRunReason, MAX_CHECK_MS, MAX_CHECKS, type Check, type Manifest } from "./check-discovery.js";
import { runCheckProcess } from "./check-process.js";
import { redactContext } from "./context-budget.js";
import { spinnerNote } from "./display.js";
import { loadConfig } from "./endpoints.js";
import { commandEnvironment } from "./execution-policy.js";
import { projectFile, readProjectText } from "./project-path.js";
import { consumeBudget, event, runOffClock } from "./session-budget.js";
import { sessionInteraction } from "./session-interaction.js";
import { normalizeChecks, type CheckRun, type CheckStatus } from "./verification.js";

const CONFIG = ".fixd-checks.json";
const MAX_FAILURE_OUTPUT = 2048;
const approval = new AsyncLocalStorage<{ root: string; manifest: Manifest; discovered?: boolean; timeouts: Map<string, number> }>();

/** An executable form of an answer the user gave. `failure` is what the command prints when the answer is violated. */
export type RequirementCheck = { executable: string; args: string[]; failure: string };
export const REQUIREMENT_CHECK = "confirmed-requirement";
const requirement = new AsyncLocalStorage<{ root: string; check?: RequirementCheck; unavailable?: string; declined?: boolean }>();
type Status = { checker: string; status: CheckStatus; reason?: string; output?: string; streams?: string; timedOut?: boolean };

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
    if (parsed?.version !== 1 || !Array.isArray(parsed.checks) || parsed.checks.length < 1 || parsed.checks.length > MAX_CHECKS)
        throw new Error("Expected version 1 and one to eight semantic checks");
    const ids = new Set<string>();
    const checks = parsed.checks.map((item: Partial<Check> | null): Check => {
        if (!item || typeof item.id !== "string" || !/^[a-z][a-z0-9_-]{0,39}$/.test(item.id) || ids.has(item.id) ||
            typeof item.executable !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(item.executable) ||
            !Array.isArray(item.args) || item.args.length > 24 || item.args.some(arg =>
                typeof arg !== "string" || arg.length > 512 || /[\x00-\x1f\x7f]/.test(arg)) ||
            !Number.isSafeInteger(item.timeoutMs) || item.timeoutMs! < 10 || item.timeoutMs! > MAX_CHECK_MS) {
            throw new Error(`Invalid semantic check. Supply a unique id, executable name, literal argv and timeoutMs (10–${MAX_CHECK_MS}).`);
        }
        ids.add(item.id);
        return { id: item.id, executable: item.executable, args: [...item.args], timeoutMs: item.timeoutMs!, configured: true };
    });
    return { checks, fingerprint: createHash("sha256").update(text).digest("hex") };
}

function duration(ms: number): string {
    const [amount, unit] = ms % 60_000 === 0 ? [ms / 60_000, "minute"] : [ms / 1000, "second"];
    return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

function describeChecks(manifest: Manifest): string {
    const lines = manifest.checks.map(({ id, executable, args, timeoutMs, directory }) =>
        `${id}: ${JSON.stringify([executable, ...args])}${directory ? ` in ${directory}` : ""} (up to ${duration(timeoutMs)})`);
    const { uncovered = [] } = manifest;
    if (uncovered.length) lines.push(`Not covered: ${uncovered.length} more workspace packages with tests (${uncovered.slice(0, 10).join(", ")}${uncovered.length > 10 ? ", …" : ""})`);
    return lines.join("\n");
}

export async function withDiscoveredChecks<T>(root: string, approve: (description: string) => Promise<boolean>, run: () => Promise<T>): Promise<T> {
    const canonical = realpathSync(root);
    const unapproved = () => requirement.run({ root: canonical }, run);
    try { if (readManifest(canonical)) return unapproved(); }
    catch { return unapproved(); }
    const manifest = discoverChecks(canonical);
    if (!manifest) return unapproved();
    if (!await approve(describeChecks(manifest))) return requirement.run({ root: canonical, declined: true }, run);
    return approval.run({ root: canonical, manifest, discovered: true, timeouts: new Map() }, unapproved);
}

/** Whether this session may run the project's tests, and if not, why. */
export function projectTests(): "approved" | "declined" | "none" {
    return approval.getStore() ? "approved" : requirement.getStore()?.declined ? "declined" : "none";
}

export async function withSemanticChecks<T>(root: string, approve: (description: string) => Promise<boolean>, run: () => Promise<T>): Promise<T> {
    const canonical = realpathSync(root);
    const manifest = readManifest(canonical);
    if (!manifest) throw new Error("Create .fixd-checks.json before enabling semantic checks");
    if (!await approve(describeChecks(manifest))) throw new Error("Semantic checks were declined");
    return approval.run({ root: canonical, manifest, timeouts: new Map() }, () => requirement.run({ root: canonical }, run));
}

function normalizeStatuses(root: string, results: Status[]): CheckRun[] {
    return normalizeChecks(root, "semantic", results.map(({ checker, status, reason, output }) => ({
        checker, status, passed: status === "passed", skipped: status === "unavailable", skipReason: reason,
        errors: status === "failed" ? [{ severity: "error" as const, code: "SEMANTIC_CHECK_FAILED",
            message: `Semantic check ${checker} failed`, raw: output ?? "" }] : [],
        warnings: [],
    })));
}

/** Shows which check is running once it takes long enough to wonder. */
function showProgress(id: string, started: number) {
    let shown = false;
    const timer = setInterval(() => {
        const seconds = Math.round((Date.now() - started) / 1000);
        if (seconds < 3) return;
        shown = true;
        spinnerNote(`${id}, ${seconds}s`);
    }, 1000);
    return () => { clearInterval(timer); if (shown) spinnerNote(""); };
}

async function runCheck(root: string, check: Check): Promise<Status> {
    const checker = check.id;
    consumeBudget({ toolCalls: 1 });
    let limit = 0;
    const outcome = await runOffClock(check.timeoutMs, deadline => {
        limit = Math.max(1, Math.round(deadline));
        return runCheckProcess(check.executable, check.args, { cwd: path.join(root, check.directory ?? ""), env: commandEnvironment(),
            timeoutMs: limit, signal: sessionInteraction()?.signal });
    });
    const { stdout, stderr, code, signal, stopped, startError } = outcome;
    if (startError) return startError.code === "ENOENT" ? { checker, status: "unavailable", reason: `${check.executable} is not installed` }
        : { checker, status: "error", reason: `${check.executable} could not be started (${startError.code})` };
    if (stopped === "cancelled") return { checker, status: "error", reason: "it was cancelled" };
    if (stopped === "timeout") return { checker, status: "error", timedOut: true, reason: limit < check.timeoutMs
        ? `it did not finish within ${duration(limit)}, the most this session allows`
        : `it did not finish within ${duration(limit)}. ${check.configured ? `timeoutMs in ${CONFIG}` : "FIXD_CHECK_TIMEOUT_MS"} changes this limit` };
    if (code === null) return { checker, status: "error", reason: `it was stopped by ${signal ?? "the system"}` };

    const streams = [stderr, stdout].filter(Boolean).join("\n");
    const empty = emptyRunReason(check, code, streams);
    if (empty) return { checker, status: "unavailable", reason: empty, streams };
    if (code === 0) return { checker, status: "passed" };
    let output: string | undefined;
    if (streams) {
        const { endpoints } = await loadConfig();
        const keys = Array.isArray(endpoints)
            ? endpoints.map(endpoint => endpoint?.apiKey).filter((key): key is string => typeof key === "string" && key.length >= 8)
            : [];
        output = failureExcerpt(stdout, stderr, keys);
    }
    return { checker, status: "failed", output, streams, reason: `Check exited with status ${code}` };
}

async function executeCheck(root: string, check: Check): Promise<Status> {
    const started = Date.now();
    const stopProgress = showProgress(check.id, started);
    const result = await runCheck(root, check)
        .catch((error: Error): Status => ({ checker: check.id, status: "error", reason: error.message }))
        .finally(stopProgress);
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
        const timeouts = state.timeouts.get(check.id) ?? 0;
        if (timeouts >= 2) {
            results.push({ checker: check.id, status: "unavailable", reason: "it ran out of time twice in this session, so it was not started again" });
            continue;
        }
        const result = await executeCheck(root, check);
        if (result.timedOut) state.timeouts.set(check.id, timeouts + 1);
        results.push(result);
    }
    if (!stillApproved()) return unavailable("Semantic check configuration changed during verification");
    return normalize(results).map((result, index) => result.status === "failed"
        ? { ...result, contextArguments: pinned.checks[index].args, directory: pinned.checks[index].directory }
        : result);
}
