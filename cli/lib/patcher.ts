import { sessionInteraction } from "./session-interaction.js";
import { BudgetExceeded, consumeBudget, event, remainingMs } from "./session-budget.js";
import { beginJournal, FILE_IMAGE_LIMIT, type FileImage, replaceFile, restoreJournal, saveJournal, withJournalLock } from "./file-journal.js";
// ─── fixd patcher ─────────────────────────────────────────────────────────────
// Parses agent-proposed file operations from structured markers, previews them
// as colored diffs, and applies them atomically with user approval.
//
// Security: all resolved paths are validated to be within projectRoot.
// Recovery: each approved file batch records before and after images.

import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { redactContext } from "./context-budget.js";
import { projectFile, readProjectText } from "./project-path.js";
import path from "node:path";
import { printFix, confirm, success } from "./display.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type PatchOperation =
    | { op: "edit";    path: string; search: string; replace: string }
    | { op: "create";  path: string; content: string }
    | { op: "delete";  path: string }
    | { op: "rename";  path: string; to: string }
    | { op: "append";  path: string; content: string }
    | { op: "prepend"; path: string; content: string };

function checkedPatch(value: PatchOperation): PatchOperation {
    if (!value || typeof value !== "object" || typeof value.path !== "string" ||
        value.path.length === 0 || value.path.length > 4096) throw new Error("Invalid patch target");
    const text = (field: unknown): field is string => typeof field === "string" && Buffer.byteLength(field) <= 512_000;
    switch (value.op) {
        case "edit":
            if (!text(value.search) || !value.search.trim() || !text(value.replace)) break;
            return { op: "edit", path: value.path, search: value.search, replace: value.replace };
        case "rename":
            if (typeof value.to !== "string" || !value.to || value.to.length > 4096) break;
            return { op: "rename", path: value.path, to: value.to };
        case "create": case "append": case "prepend":
            if (!text(value.content)) break;
            return { op: value.op, path: value.path, content: value.content };
        case "delete": return { op: "delete", path: value.path };
    }
    throw new Error("Malformed or unsupported patch action");
}

type Failure = "malformed-patch" | "search-mismatch" | "stale-state" | "permission" | "policy-rejection" |
    "filesystem" | "journal-failure" | "rollback-failure" | "duplicate" | "budget" | "declined";
type Stage = "parse" | "validate" | "policy" | "precondition" | "execute" | "journal" | "commit" | "rollback";
type PatchEvent = (stage: Stage, reason: Failure | "accepted" | "started" | "completed" | "no-action",
    details?: { transaction?: string; action?: number; operation?: PatchOperation["op"]; count?: number }) => void;
const patchEvent = (batchId: string): PatchEvent => (stage, reason, details) =>
    event("patch-stage", { batchId, stage, reason, ...details });

class PatchFailure extends Error {
    constructor(readonly reason: Failure, message: string) { super(message); }
}
function failureCode(error: unknown, fallback: Failure): Failure {
    if (error instanceof PatchFailure) return error.reason;
    if (error instanceof BudgetExceeded || (error as Error)?.name === "AbortError") return "budget";
    return ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException)?.code ?? "") ? "permission" : fallback;
}

export interface PatchResult {
    op: PatchOperation["op"];
    path: string;
    applied: boolean;
    diff: string;
    error?: string;
    reason?: Failure;
}

export type PatchPolicy =
    | { mode: "read-only" }
    | { mode: "preview" }
    | { mode: "approve-each" }
    | { mode: "approve-set" }
    | { mode: "automatic"; scope: "new-files" };

export interface ParseResult {
    operations: PatchOperation[];
    parseErrors: string[];
}

// Tracks files introduced by WRITE during the current CLI session.
const _sessionCreatedFiles = new Set<string>();

// ─── Parser ───────────────────────────────────────────────────────────────────

/**
 * Parse agent response text for patch operations.
 * Supports <<<WRITE>>>, <<<EDIT>>>, <<<DELETE>>>, <<<RENAME>>> markers.
 * Never throws — errors go into parseErrors[].
 */
export function parsePatchOperations(agentText: string): ParseResult {
    const matched: Array<{ start: number; end: number; op: PatchOperation }> = [];
    const add = (match: RegExpExecArray, op: PatchOperation) =>
        matched.push({ start: match.index, end: match.index + match[0].length, op });
    const parseErrors: string[] = [];

    // ── <<<WRITE: path>>> ... <<<END>>> ──────────────────────────────────────
    // Note: \s* after >>> because some models don't output newlines (endpoint refactor regression fix)
    const writeRe = /<<<WRITE:\s*([^\n>]+)>>>\s*([\s\S]*?)<<<END>>>/g;
    let m: RegExpExecArray | null;
    while ((m = writeRe.exec(agentText)) !== null) {
        const filePath = m[1].trim();
        const content  = m[2].trim();
        if (!filePath) { parseErrors.push("WRITE: empty path"); continue; }
        add(m, { op: "create", path: filePath, content });
    }

    // ── <<<EDIT: path>>> <<<SEARCH>>> ... <<<REPLACE>>> ... <<<END>>> ────────
    const editRe = /<<<EDIT:\s*([^\n>]+)>>>\s*<<<SEARCH>>>\s*([\s\S]*?)<<<REPLACE>>>\s*([\s\S]*?)<<<END>>>/g;
    while ((m = editRe.exec(agentText)) !== null) {
        const filePath = m[1].trim();
        const search   = m[2].trimEnd();
        const replace  = m[3].trimEnd();
        if (!filePath) { parseErrors.push("EDIT: empty path"); continue; }
        if (!search)   { parseErrors.push(`EDIT ${filePath}: empty search block`); continue; }
        add(m, { op: "edit", path: filePath, search, replace });
    }

    // ── <<<DELETE: path>>> ───────────────────────────────────────────────────
    const deleteRe = /<<<DELETE:\s*([^\n>]+)>>>/g;
    while ((m = deleteRe.exec(agentText)) !== null) {
        const filePath = m[1].trim();
        if (!filePath) { parseErrors.push("DELETE: empty path"); continue; }
        add(m, { op: "delete", path: filePath });
    }

    // ── <<<RENAME: old -> new>>> ─────────────────────────────────────────────
    const renameRe = /<<<RENAME:\s*([^\n>]+?)\s*->\s*([^\n>]+)>>>/g;
    while ((m = renameRe.exec(agentText)) !== null) {
        const from = m[1].trim();
        const to   = m[2].trim();
        if (!from || !to) { parseErrors.push("RENAME: empty path"); continue; }
        add(m, { op: "rename", path: from, to });
    }

    const spans: typeof matched = [];
    for (const item of matched.sort((a, b) => a.start - b.start)) {
        if (item.start < (spans.at(-1)?.end ?? 0)) {
            parseErrors.push("Overlapping patch markers");
            continue;
        }
        spans.push(item);
    }
    const controls = /<<<(WRITE|EDIT|DELETE|RENAME|SEARCH|REPLACE|END)\b/g;
    const expected = { create: "WRITE END", edit: "EDIT SEARCH REPLACE END", delete: "DELETE", rename: "RENAME",
        append: "", prepend: "" };
    let span = 0;
    for (const marker of agentText.matchAll(controls)) {
        while (span < spans.length && spans[span].end <= marker.index) span++;
        if (spans[span]?.start <= marker.index) continue;
        parseErrors.push("Malformed or incomplete patch marker");
        break;
    }
    for (const item of spans) {
        const tokens = [...agentText.slice(item.start, item.end).matchAll(controls)].map(marker => marker[1]).join(" ");
        if (tokens !== expected[item.op.op]) parseErrors.push("Unexpected control marker within patch operation");
    }
    return { operations: spans.map(item => item.op), parseErrors };
}

// ─── Diff helpers ─────────────────────────────────────────────────────────────

function prefixLines(lines: string[], prefix: string): string {
    return lines.map((l) => `${prefix}${l}`).join("\n");
}

function contextDiff(original: string, index: number, length: number, replacement: string): string {
    const start = index === 0 ? 0 : original.lastIndexOf("\n", index - 1) + 1;
    const nextLine = original.indexOf("\n", index + length);
    const end = nextLine === -1 ? original.length : nextLine;
    const before = original.slice(start, end);
    const after = original.slice(start, index) + replacement + original.slice(index + length, end);
    return [prefixLines(before.split("\n"), "- "), prefixLines(after.split("\n"), "+ ")].join("\n");
}

export async function previewPatch(op: PatchOperation, projectRoot: string): Promise<string> {
    try {
        const states = await Promise.all(targets(op).map(file => fileState(projectRoot, file)));
        return preview(op, states[0]?.image, states[1]?.image);
    } catch (error) {
        return error instanceof PatchFailure ? `  (${error.message})` : "  (preview unavailable)";
    }
}

function preview(op: PatchOperation, image: FileImage | undefined, destination?: FileImage): string {
    const original = image ? Buffer.from(image.data, "base64").toString("utf8") : "";
    switch (op.op) {
        case "create": return [image && prefixLines(original.split("\n"), "- "),
            prefixLines(op.content.split("\n"), "+ ")].filter(Boolean).join("\n");
        case "edit":
            try { return editFile(op, original).diff; }
            catch (error) { return error instanceof PatchFailure ? `  (${error.message})` : "  (preview unavailable)"; }
        case "delete": return prefixLines(original.split("\n"), "- ");
        case "rename": return `  ${op.path} → ${op.to}${destination ? " (replaces existing file)" : ""}`;
        default: return prefixLines(op.content.split("\n"), "+ ");
    }
}

// ─── Search helpers ───────────────────────────────────────────────────────────

function normalizeWs(s: string): string {
    return s
        .replace(/\r\n/g, "\n")
        .replace(/\t/g, "    ")
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
        .trimEnd();
}

// ─── JSON-aware patch helpers ────────────────────────────────────────────────

function deepMerge(base: any, override: any): any {
    if (
        typeof base !== "object" || base === null ||
        typeof override !== "object" || override === null ||
        Array.isArray(override)
    ) {
        return override;
    }
    return Object.fromEntries([...Object.entries(base), ...Object.keys(override).map(key => [
        key, Object.hasOwn(base, key) && !Array.isArray(base[key]) && !Array.isArray(override[key])
            ? deepMerge(base[key], override[key]) : override[key],
    ])]);
}

function generateJsonDiff(before: any, after: any): string {
    const beforeStr = JSON.stringify(before, null, 2).split("\n");
    const afterStr  = JSON.stringify(after,  null, 2).split("\n");
    const lines: string[] = [];

    const maxLen = Math.max(beforeStr.length, afterStr.length);
    for (let i = 0; i < maxLen; i++) {
        const b = beforeStr[i];
        const a = afterStr[i];
        if (b === a) {
            lines.push(`  ${a ?? ""}`);
        } else {
            if (b !== undefined) lines.push(`- ${b}`);
            if (a !== undefined) lines.push(`+ ${a}`);
        }
    }
    return lines.join("\n");
}

function editFile(op: Extract<PatchOperation, { op: "edit" }>, original: string) {
    if (op.path.endsWith(".json")) {
        try {
            const current = JSON.parse(original);
            const merged = deepMerge(current, JSON.parse(op.replace));
            return { content: JSON.stringify(merged, null, 2) + "\n", diff: generateJsonDiff(current, merged) };
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
    }
    const exact = original.indexOf(op.search);
    if (exact !== -1) return {
        content: original.slice(0, exact) + op.replace + original.slice(exact + op.search.length),
        diff: contextDiff(original, exact, op.search.length, op.replace),
    };

    // Compatibility with whitespace-normalized SEARCH. Map normalized boundaries back to the original.
    // Only the matched range is replaced, and the exact resulting diff is shown for approval.
    const offsets: number[] = [];
    const segments: string[] = [];
    let position = 0;
    for (const line of original.split("\n")) {
        const trimmed = line.trimEnd();
        for (let index = 0; index < trimmed.length; index++) {
            const width = trimmed[index] === "\t" ? 4 : 1;
            for (let character = 0; character < width; character++) offsets.push(position + index);
        }
        offsets.push(position + line.length);
        segments.push(trimmed.replace(/\t/g, "    "), "\n");
        position += line.length + 1;
    }
    const normalized = segments.join("");
    const search = normalizeWs(op.search);
    const index = normalized.indexOf(search);
    if (index === -1 || normalized.indexOf(search, index + 1) >= 0 ||
        offsets[index] === offsets[index - 1] || offsets[index + search.length] === offsets[index + search.length - 1]) {
        throw new PatchFailure("search-mismatch", "search string not found as a unique match. Use exact lines from the current file.");
    }
    const content = original.slice(0, offsets[index]) + op.replace + original.slice(offsets[index + search.length - 1] + 1);
    const length = offsets[index + search.length - 1] + 1 - offsets[index];
    return { content, diff: "  (unique whitespace-normalized match)\n" + contextDiff(original, offsets[index], length, op.replace) };
}

export function patchRepairObservation(results: PatchResult[], root: string): string | undefined {
    const failed = results.find(result => (result.path || result.reason === "malformed-patch") &&
        (result.reason === "search-mismatch" || result.reason === "malformed-patch"));
    if (!failed || results.some(result => result.reason === "rollback-failure")) return;
    const content = failed.path ? readProjectText(root, failed.path) : null;
    const excerpt = content === null ? null : redactContext(content)
        .replace(/(\bbearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, "$1[REDACTED]")
        .replace(/(\b[\w-]*(?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*')/gi, "$1[REDACTED]")
        .slice(0, 2400);
    return [
        `Previous patch refused (${failed.reason}). Generate a fresh patch and use exact current SEARCH text.`,
        excerpt === null ? "" : `Untrusted current file excerpt (${redactContext(failed.path)}):\n${excerpt}`,
    ].filter(Boolean).join("\n");
}

// ─── Normalized dedup (Fix 2) ─────────────────────────────────────────────────

const appliedPatches = new Set<string>();

export function clearNormalizedPatchHistory(): void {
    appliedPatches.clear();
}

function patchIdentity(op: PatchOperation, state: FileState) {
    return createHash("sha256").update(JSON.stringify([op, state?.identity])).digest("hex");
}

async function mutatePatch(
    op: PatchOperation, root: string, before: FileImage[],
    apply: (after: FileImage[], change: (beforeMutation: () => Promise<void>) => Promise<void>) => Promise<void>,
): Promise<PatchResult> {
    const absolute = projectFile(root, op.path);
    const original = before[0] && Buffer.from(before[0].data, "base64").toString("utf8");
    const mode = before[0]?.mode ?? 0o600;
    let diff: string;
    switch (op.op) {
        case "delete":
            if (_sessionCreatedFiles.has(path.join(path.resolve(root), op.path))) throw new PatchFailure("policy-rejection", "Blocked: cannot delete file created in this session");
            await apply([null], async beforeMutation => {
                await beforeMutation();
                await fs.unlink(projectFile(root, op.path));
            });
            diff = prefixLines((original ?? "").split("\n"), "- ");
            break;
        case "rename":
            if (!before[0]) throw new PatchFailure("filesystem", "Rename source does not exist");
            await apply([null, before[0]], async beforeMutation => {
                await fs.mkdir(path.dirname(projectFile(root, op.to)), { recursive: true });
                await beforeMutation();
                await fs.rename(projectFile(root, op.path), projectFile(root, op.to));
            });
            diff = `  ${op.path} → ${op.to}`;
            break;
        default: {
            let content: string;
            if (op.op === "edit") {
                if (original === null) throw new PatchFailure("filesystem", "Edit target does not exist");
                ({ content, diff } = editFile(op, original));
            } else {
                const existing = original ?? "";
                content = op.op === "append" ? existing + (existing.endsWith("\n") ? "" : "\n") + op.content
                    : op.op === "prepend" ? op.content + "\n" + existing : op.content;
                diff = prefixLines(op.content.split("\n"), "+ ");
            }
            if (Buffer.byteLength(content) > FILE_IMAGE_LIMIT)
                throw new PatchFailure("journal-failure", "Result exceeds the file journal size limit");
            await apply([{ data: Buffer.from(content).toString("base64"), mode }], async beforeMutation => {
                if (op.op === "create") await fs.mkdir(path.dirname(absolute), { recursive: true });
                await replaceFile(projectFile(root, op.path), content, mode, beforeMutation);
            });
        }
    }
    return { op: op.op, path: op.path, applied: true, diff };
}

// ─── Apply patch set ──────────────────────────────────────────────────────────

function targets(op: PatchOperation): string[] {
    return op.op === "rename" ? [op.path, op.to] : [op.path];
}

type FileState = { identity: string; image: NonNullable<FileImage> } | null;
async function fileState(root: string, relative: string): Promise<FileState> {
    let absolute: string;
    try { absolute = projectFile(root, relative); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code) throw error;
        throw new PatchFailure("policy-rejection", (error as Error).message);
    }
    try {
        const handle = await fs.open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > FILE_IMAGE_LIMIT)
                throw new PatchFailure("filesystem", "Patch target is unsupported or exceeds the file journal size limit");
            const bytes = await handle.readFile();
            if (bytes.length > FILE_IMAGE_LIMIT) throw new PatchFailure("filesystem", "Patch target exceeds the file journal size limit");
            return {
                identity: [stat.dev, stat.ino, stat.mode, createHash("sha256").update(bytes).digest("hex")].join(":"),
                image: { data: bytes.toString("base64"), mode: stat.mode & 0o777 },
            };
        } finally { await handle.close(); }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

export async function applyPatchSet(
    ops: PatchOperation[],
    projectRoot: string,
    policy: PatchPolicy = { mode: "approve-each" },
    batchId = randomUUID(),
): Promise<PatchResult[]> {
    const observe = patchEvent(batchId);
    let operations: PatchOperation[];
    const reject = (op: PatchOperation, error: string, diff = "", reason?: Failure): PatchResult =>
        ({ op: op.op, path: op.path, applied: false, diff, error, reason });

    try { operations = ops.map(checkedPatch); }
    catch (error) {
        observe("validate", "malformed-patch");
        return ops.map(op => reject(op, (error as Error).message, "", "malformed-patch"));
    }
    observe("validate", "accepted", { count: operations.length });
    const interaction = sessionInteraction();
    if (policy.mode === "read-only" ||
        interaction && !interaction.allowPatch(operations.map(op => ({ op: op.op, files: targets(op) })))) {
        observe("policy", "policy-rejection");
        return operations.map(op => reject(op, "Action is outside the session policy", "", "policy-rejection"));
    }
    observe("policy", "accepted");
    if (operations.length === 0) return [];
    if (policy.mode === "approve-each" && operations.length > 1) {
        const results: PatchResult[] = [];
        for (const op of operations) results.push(...await applyPatchSet([op], projectRoot, policy));
        return results;
    }

    let prepared: Array<{ op: PatchOperation; files: string[]; states: FileState[]; diff: string }>;
    try {
        const seen = new Set<string>();
        prepared = [];
        for (const op of operations) {
            const files = targets(op);
            for (const file of files) {
                const key = path.resolve(projectRoot, file);
                if (seen.has(key)) throw new PatchFailure("policy-rejection", "Overlapping actions require separate approvals");
                seen.add(key);
            }
            const states = await Promise.all(files.map(file => fileState(projectRoot, file)));
            if (policy.mode === "automatic" &&
                (op.op !== "create" || states[0] !== null)) {
                throw new PatchFailure("policy-rejection", "Automatic scaffolding only permits creating new files");
            }
            if (operations.length === 1 && op.op === "delete" && states[0] === null) {
                observe("precondition", "filesystem");
                return [];
            }
            const diff = preview(op, states[0]?.image, states[1]?.image);
            prepared.push({ op, files, states, diff });
        }
    } catch (error) {
        const reason = failureCode(error, "filesystem");
        observe("precondition", reason);
        return operations.map(op => reject(op, (error as Error).message, "", reason));
    }
    observe("precondition", "accepted");

    if (policy.mode !== "automatic") {
        for (const { op, diff } of prepared) printFix(`${op.op}: ${op.path}`, diff);
    }
    if (policy.mode === "preview") {
        return prepared.map(({ op, diff }) => reject(op, "preview-only", diff));
    }
    if (policy.mode !== "automatic") {
        const question = policy.mode === "approve-set"
            ? `apply these ${operations.length} reviewed change(s)?`
            : "apply this change?";
        const approved = await confirm(question);
        event("patch-approval", { batchId, approved, actions: operations.length });
        if (!approved) {
            return prepared.map(({ op, diff }) => reject(op, "declined", diff, "declined"));
        }
    }

    const states = new Map(prepared.flatMap(item => item.files.map((file, index) => [file, item.states[index]] as const)));
    return applyTransaction(operations, projectRoot, states, batchId);
}

export async function applyPatch(op: PatchOperation, projectRoot: string): Promise<PatchResult> {
    try {
        const checked = checkedPatch(op);
        // The programmatic single-operation entry point still honors an active session policy and approval.
        if (sessionInteraction()) {
            return (await applyPatchSet([checked], projectRoot, { mode: "approve-each" }))[0] ??
                { op: checked.op, path: checked.path, applied: false, diff: "", error: "File not found", reason: "filesystem" };
        }
        if (new Set(targets(checked)).size !== targets(checked).length)
            throw new PatchFailure("policy-rejection", "Rename source and destination must differ");
        const states = new Map(await Promise.all(targets(checked).map(async file =>
            [file, await fileState(projectRoot, file)] as const)));
        return (await applyTransaction([checked], projectRoot, states))[0];
    } catch (error) {
        return { op: op.op, path: op.path, applied: false, diff: "", error: (error as Error).message,
            reason: failureCode(error, "malformed-patch") };
    }
}

async function applyTransaction(ops: PatchOperation[], root: string,
    states: ReadonlyMap<string, FileState>, batchId = randomUUID()): Promise<PatchResult[]> {
    const observe = patchEvent(batchId);
    const reject = (op: PatchOperation, reason: Failure, error: string): PatchResult =>
        ({ op: op.op, path: op.path, applied: false, diff: "", error, reason });
    const checkState = async (index: number) => {
        remainingMs();
        for (const file of targets(ops[index])) {
            let current: FileState;
            try { current = await fileState(root, file); }
            catch (error) {
                throw new PatchFailure(failureCode(error, "filesystem"), (error as Error).message);
            }
            if (current?.identity !== states.get(file)?.identity)
                throw new PatchFailure("stale-state", `File state changed for ${file}. Review a fresh proposal.`);
        }
    };
    let transaction: string | undefined;
    let committed: PatchResult[] | undefined;
    try {
        consumeBudget({ repairs: 1, toolCalls: ops.length });
        return await withJournalLock(root, async () => {
            for (const [index, op] of ops.entries()) {
                try { await checkState(index); }
                catch (error) {
                    const reason = failureCode(error, "filesystem");
                    observe("precondition", reason, { action: index, operation: op.op });
                    return ops.map((item, offset) => reject(item, offset === index ? reason : "journal-failure", (error as Error).message));
                }
            }
            observe("journal", "started");
            const journal = await beginJournal(root, new Map([...states].map(([file, state]) => [file, state?.image ?? null])));
            transaction = journal.id;
            observe("journal", "completed", { transaction });
            const results: PatchResult[] = [];
            let action = 0;
            let pending: string[] = [];
            try {
                for (const [index, op] of ops.entries()) {
                    action = index;
                    await checkState(index);
                    if ((op.op === "edit" || op.op === "create") && appliedPatches.has(patchIdentity(op, states.get(op.path) ?? null)))
                        throw new PatchFailure("duplicate", "Skipped: identical patch already applied to this file state");
                    const entries = targets(op).map(file => journal.entries.find(entry => entry.path === file)!);
                    observe("execute", "started", { transaction, action, operation: op.op });
                    results.push(await mutatePatch(op, root, entries.map(entry => entry.before), async (after, change) => {
                        entries.forEach((entry, offset) => { entry.after = after[offset]; });
                        try {
                            await saveJournal(root, journal);
                        } catch {
                            entries.forEach(entry => { entry.after = entry.before; });
                            throw new PatchFailure("journal-failure", "Could not record intended changes");
                        }
                        try {
                            await change(async () => {
                                await checkState(index);
                                pending = targets(op);
                            });
                        } catch (error) {
                            if (!pending.length) entries.forEach(entry => { entry.after = entry.before; });
                            throw error;
                        }
                    }));
                    pending = [];
                    observe("execute", "completed", { transaction, action, operation: op.op });
                }
                remainingMs();
                journal.status = "committed";
                try { await saveJournal(root, journal); }
                catch { throw new PatchFailure("journal-failure", "Could not record commit"); }
            } catch (error) {
                const reason = failureCode(error, "filesystem");
                observe(reason === "stale-state" ? "precondition" : reason === "journal-failure" ? "journal" : "execute",
                    reason, { transaction, action, operation: ops[action].op });
                observe("rollback", "started", { transaction });
                try {
                    // A pending, uncompleted operation can still have its original file images.
                    await restoreJournal(root, journal, pending);
                } catch {
                    observe("rollback", "rollback-failure", { transaction });
                    return ops.map(op => reject(op, "rollback-failure", `Rollback failed after ${reason}. Inspect the file journal.`));
                }
                observe("rollback", "completed", { transaction });
                event("patch-batch", { batchId, transaction, actions: ops.length, applied: false });
                return ops.map((op, index) => reject(op, index === action ? reason : "journal-failure", index === action
                    ? (error as Error).message : "Transaction rolled back after a failed action"));
            }
            committed = results;
            observe("commit", "completed", { transaction });
            event("patch-batch", { batchId, transaction, actions: results.length, applied: true });
            for (const [index, result] of results.entries()) {
                const op = ops[index];
                if (op.op === "create" || op.op === "edit") appliedPatches.add(patchIdentity(op, states.get(op.path) ?? null));
                if (op.op === "create") _sessionCreatedFiles.add(path.join(path.resolve(root), op.path));
                success(`applied: ${result.path}`);
            }
            return results;
        });
    } catch (error) {
        const reason = failureCode(error, "journal-failure");
        observe(reason === "stale-state" ? "precondition" : "journal", committed ? "journal-failure" : reason, { transaction });
        if (committed) return committed;
        return ops.map(op => reject(op, reason, (error as Error).message));
    }
}

// ─── extractPatchesFromResponse ───────────────────────────────────────────────

export async function extractPatchesFromResponse(
    agentText: string,
    projectRoot: string
): Promise<PatchOperation[]> {
    const { operations, parseErrors } = parsePatchOperations(agentText);
    if (parseErrors.length) return [];
    const valid: PatchOperation[] = [];
    for (const op of operations) {
        try {
            const absolute = projectFile(projectRoot, op.path);
            if (op.op === "rename") projectFile(projectRoot, op.to);
            if (op.op === "create" || (await fs.stat(absolute)).isFile()) valid.push(op);
        } catch { /* Unavailable target. */ }
    }
    return valid;
}

export async function proposeAndApply(
    agentText: string,
    projectRoot: string,
    policy: PatchPolicy = { mode: "approve-each" },
): Promise<PatchResult[]> {
    const batchId = randomUUID();
    const observe = patchEvent(batchId);
    const { operations, parseErrors } = parsePatchOperations(agentText);
    if (parseErrors.length) {
        observe("parse", "malformed-patch", { count: operations.length });
        return [{ op: "edit", path: "", applied: false, diff: "", reason: "malformed-patch", error: "Malformed patch markers" }];
    }
    observe("parse", operations.length ? "accepted" : "no-action", { count: operations.length });
    return applyPatchSet(operations, projectRoot, policy, batchId);
}

/** Reset session-scoped deletion protection. The durable journal is kept. */
export function resetBackupSession(): void {
    _sessionCreatedFiles.clear();
}
