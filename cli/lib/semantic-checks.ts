import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { promisify } from "node:util";
import { commandEnvironment } from "./execution-policy.js";
import { projectFile, readProjectText } from "./project-path.js";
import { consumeBudget, remainingMs } from "./session-budget.js";
import { normalizeChecks, type CheckRun, type CheckStatus } from "./verification.js";

const CONFIG = ".fixd-checks.json";
const exec = promisify(execFile);
type Check = { id: string; executable: string; args: string[]; timeoutMs: number };
type Manifest = { checks: Check[]; fingerprint: string };
const approval = new AsyncLocalStorage<{ root: string; manifest: Manifest }>();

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
    type Status = { checker: string; status: CheckStatus; reason?: string };
    const normalize = (results: Status[]) => normalizeChecks(root, "semantic", results.map(({ checker, status, reason }) => ({
        checker, status, passed: status === "passed", skipped: status === "unavailable", skipReason: reason,
        errors: status === "failed" ? [{ severity: "error" as const, code: "SEMANTIC_CHECK_FAILED",
            message: `Semantic check ${checker} failed`, raw: "" }] : [],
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
    for (const check of pinned.checks) {
        if (!stillApproved()) return unavailable("Semantic check configuration changed. Review it in a new session.");
        try {
            consumeBudget({ toolCalls: 1 });
            await exec(check.executable, check.args, { cwd: root, env: commandEnvironment(), shell: false,
                timeout: Math.min(check.timeoutMs, remainingMs()), maxBuffer: 256 * 1024 });
            results.push({ checker: check.id, status: "passed" });
        } catch (error) {
            const failure = error as { code?: number | string; killed?: boolean; signal?: string };
            const status = failure.code === "ENOENT" ? "unavailable"
                : failure.killed || failure.signal || typeof failure.code !== "number" ? "error" : "failed";
            results.push({ checker: check.id, status, reason: status === "failed"
                ? `Check exited with status ${failure.code}` : "Check could not complete within execution limits" });
        }
    }
    return stillApproved() ? normalize(results) : unavailable("Semantic check configuration changed during verification");
}
