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
const approval = new AsyncLocalStorage<{ root: string; manifest: Manifest }>();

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
    const head = 1400;
    return excerpt.slice(0, head) + marker + excerpt.slice(-(MAX_FAILURE_OUTPUT - head - marker.length));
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

export async function withSemanticChecks<T>(root: string, approve: (description: string) => Promise<boolean>, run: () => Promise<T>): Promise<T> {
    const canonical = realpathSync(root);
    const manifest = readManifest(canonical);
    if (!manifest) throw new Error("Create .fixd-checks.json before enabling semantic checks");
    const description = manifest.checks.map(({ id, executable, args, timeoutMs }) =>
        `${id}: ${JSON.stringify([executable, ...args])} (timeout ${timeoutMs} ms)`).join("\n");
    if (!await approve(description)) throw new Error("Semantic checks were declined");
    return approval.run({ root: canonical, manifest }, run);
}

export async function runSemanticChecks(root: string): Promise<CheckRun[]> {
    const state = approval.getStore();
    type Status = { checker: string; status: CheckStatus; reason?: string; output?: string };
    const normalize = (results: Status[]) => normalizeChecks(root, "semantic", results.map(({ checker, status, reason, output }) => ({
        checker, status, passed: status === "passed", skipped: status === "unavailable", skipReason: reason,
        errors: status === "failed" ? [{ severity: "error" as const, code: "SEMANTIC_CHECK_FAILED",
            message: `Semantic check ${checker} failed`, raw: output ?? "" }] : [],
        warnings: [],
    })));
    function unavailable(reason: string) {
        return normalize((state?.manifest.checks ?? [{ id: "configuration" }]).map(({ id }) =>
            ({ checker: id, status: "unavailable", reason })));
    }
    let manifest: Manifest | null;
    try { manifest = readManifest(root); }
    catch { return unavailable("Invalid semantic check configuration"); }
    if (!manifest && !state) return [];
    if (!state || state.root !== realpathSync(root)) return unavailable("Run doctor --semantic-checks to approve the configured commands");
    const pinned = state.manifest;
    const stillApproved = () => {
        try { return readManifest(root)?.fingerprint === pinned.fingerprint; } catch { return false; }
    };
    if (!manifest || !stillApproved()) return unavailable("Semantic check configuration changed. Review it in a new session.");

    const results: Status[] = [];
    let endpointKeys: string[] | undefined;
    for (const check of pinned.checks) {
        if (!stillApproved()) return unavailable("Semantic check configuration changed. Review it in a new session.");
        const started = Date.now();
        try {
            consumeBudget({ toolCalls: 1 });
            await exec(check.executable, check.args, { cwd: root, env: commandEnvironment(), shell: false,
                timeout: toolDeadline(check.timeoutMs), signal: sessionInteraction()?.signal, maxBuffer: 256 * 1024 });
            results.push({ checker: check.id, status: "passed" });
        } catch (error) {
            const failure = error as {
                code?: number | string; killed?: boolean; signal?: string; stdout?: string; stderr?: string;
            };
            const status = failure.code === "ENOENT" ? "unavailable"
                : failure.killed || failure.signal || typeof failure.code !== "number" ? "error" : "failed";
            let output: string | undefined;
            if (status === "failed" && (failure.stdout || failure.stderr)) {
                if (!endpointKeys) {
                    const { endpoints } = await loadConfig();
                    endpointKeys = Array.isArray(endpoints)
                        ? endpoints.map(endpoint => endpoint?.apiKey).filter((key): key is string => typeof key === "string" && key.length >= 8)
                        : [];
                }
                output = failureExcerpt(failure.stdout ?? "", failure.stderr ?? "", endpointKeys);
            }
            results.push({ checker: check.id, status, output, reason: status === "failed"
                ? `Check exited with status ${failure.code}` : "Check could not complete within execution limits" });
        }
        if (sessionInteraction()) event("semantic-check", {
            check: check.id, status: results.at(-1)!.status, durationMs: Date.now() - started,
        });
    }
    if (!stillApproved()) return unavailable("Semantic check configuration changed during verification");
    return normalize(results).map((result, index) => result.status === "failed"
        ? { ...result, contextArguments: pinned.checks[index].args }
        : result);
}
