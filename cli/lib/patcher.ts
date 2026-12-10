import { sessionInteraction } from "./session-interaction.js";
import { consumeBudget, event } from "./session-budget.js";
import { beginJournal, image, replaceFile, restoreJournal, saveJournal, withJournalLock } from "./file-journal.js";
// ─── fixd patcher ─────────────────────────────────────────────────────────────
// Parses agent-proposed file operations from structured markers, previews them
// as colored diffs, and applies them atomically with user approval.
//
// Security: all resolved paths are validated to be within projectRoot.
// Recovery: each approved file batch records before and after images.

import fs from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { projectFile } from "./project-path.js";
import path from "node:path";
import { printFix, confirm, success, warn } from "./display.js";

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

export interface PatchResult {
    op: PatchOperation["op"];
    path: string;
    applied: boolean;
    diff: string;
    error?: string;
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
    const operations: PatchOperation[] = [];
    const parseErrors: string[] = [];

    // ── <<<WRITE: path>>> ... <<<END>>> ──────────────────────────────────────
    // Note: \s* after >>> because some models don't output newlines (endpoint refactor regression fix)
    const writeRe = /<<<WRITE:\s*([^\n>]+)>>>\s*([\s\S]*?)<<<END>>>/g;
    let m: RegExpExecArray | null;
    while ((m = writeRe.exec(agentText)) !== null) {
        const filePath = m[1].trim();
        const content  = m[2].trim();
        if (!filePath) { parseErrors.push("WRITE: empty path"); continue; }
        operations.push({ op: "create", path: filePath, content });
    }

    // ── <<<EDIT: path>>> <<<SEARCH>>> ... <<<REPLACE>>> ... <<<END>>> ────────
    const editRe = /<<<EDIT:\s*([^\n>]+)>>>\s*<<<SEARCH>>>\s*([\s\S]*?)<<<REPLACE>>>\s*([\s\S]*?)<<<END>>>/g;
    while ((m = editRe.exec(agentText)) !== null) {
        const filePath = m[1].trim();
        const search   = m[2].trimEnd();
        const replace  = m[3].trimEnd();
        if (!filePath) { parseErrors.push("EDIT: empty path"); continue; }
        if (!search)   { parseErrors.push(`EDIT ${filePath}: empty search block`); continue; }
        operations.push({ op: "edit", path: filePath, search, replace });
    }

    // ── <<<DELETE: path>>> ───────────────────────────────────────────────────
    const deleteRe = /<<<DELETE:\s*([^\n>]+)>>>/g;
    while ((m = deleteRe.exec(agentText)) !== null) {
        const filePath = m[1].trim();
        if (!filePath) { parseErrors.push("DELETE: empty path"); continue; }
        operations.push({ op: "delete", path: filePath });
    }

    // ── <<<RENAME: old -> new>>> ─────────────────────────────────────────────
    const renameRe = /<<<RENAME:\s*([^\n>]+?)\s*->\s*([^\n>]+)>>>/g;
    while ((m = renameRe.exec(agentText)) !== null) {
        const from = m[1].trim();
        const to   = m[2].trim();
        if (!from || !to) { parseErrors.push("RENAME: empty path"); continue; }
        operations.push({ op: "rename", path: from, to });
    }

    return { operations, parseErrors };
}

// ─── Atomic write helper ──────────────────────────────────────────────────────

async function atomicWrite(filePath: string, content: string): Promise<void> {
    const mode = await fs.stat(filePath).then(stat => stat.mode & 0o777).catch(() => 0o600);
    await replaceFile(filePath, content, mode);
}

// ─── Diff helpers ─────────────────────────────────────────────────────────────

function prefixLines(lines: string[], prefix: string): string {
    return lines.map((l) => `${prefix}${l}`).join("\n");
}

function contextDiff(original: string, search: string, replace: string): string {
    const origLines  = original.split("\n");
    const searchIdx  = findSearchIndex(origLines, search.split("\n"));

    if (searchIdx === -1) {
        const rem = prefixLines(search.split("\n"),   "- ");
        const add = prefixLines(replace.split("\n"), "+ ");
        return `${rem}\n${add}`;
    }

    const searchLines  = search.split("\n");
    const replaceLines = replace.split("\n");
    const ctxBefore    = origLines.slice(Math.max(0, searchIdx - 3), searchIdx);
    const ctxAfter     = origLines.slice(searchIdx + searchLines.length, searchIdx + searchLines.length + 3);

    const parts: string[] = [];
    if (ctxBefore.length) parts.push(prefixLines(ctxBefore, "  "));
    parts.push(prefixLines(searchLines,  "- "));
    parts.push(prefixLines(replaceLines, "+ "));
    if (ctxAfter.length)  parts.push(prefixLines(ctxAfter,  "  "));

    return parts.join("\n");
}

// ─── Preview ──────────────────────────────────────────────────────────────────

export async function previewPatch(op: PatchOperation, projectRoot: string): Promise<string> {
    try {
        const abs = projectFile(projectRoot, op.path);
        if (op.op === "rename") projectFile(projectRoot, op.to);
        switch (op.op) {
            case "create": {
                const original = await fs.readFile(abs, "utf-8").catch(() => null);
                const added = prefixLines(op.content.split("\n"), "+ ");
                return original === null ? added : `${prefixLines(original.split("\n"), "- ")}\n${added}`;
            }
            case "edit": {
                const original = await fs.readFile(abs, "utf-8").catch(() => "");
                if (op.path.endsWith(".json")) {
                    try {
                        const current = JSON.parse(original);
                        return generateJsonDiff(current, deepMerge(current, JSON.parse(op.replace)));
                    } catch { /* Show the literal edit when it is not a JSON merge. */ }
                }
                return contextDiff(original, op.search, op.replace);
            }
            case "delete": {
                const content = await fs.readFile(abs, "utf-8").catch(() => "");
                return prefixLines(content.split("\n"), "- ");
            }
            case "rename": {
                return `  ${op.path} → ${op.to}`;
            }
            case "append": {
                return prefixLines(op.content.split("\n"), "+ ");
            }
            case "prepend": {
                return prefixLines(op.content.split("\n"), "+ ");
            }
        }
    } catch {
        return "  (preview unavailable)";
    }
}

// ─── Search helpers ───────────────────────────────────────────────────────────

function findSearchIndex(fileLines: string[], searchLines: string[]): number {
    outer: for (let i = 0; i <= fileLines.length - searchLines.length; i++) {
        for (let j = 0; j < searchLines.length; j++) {
            if (fileLines[i + j] !== searchLines[j]) continue outer;
        }
        return i;
    }
    return -1;
}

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
    const result = { ...base };
    for (const key of Object.keys(override)) {
        if (
            key in base &&
            typeof base[key] === "object" && base[key] !== null &&
            typeof override[key] === "object" && override[key] !== null &&
            !Array.isArray(base[key]) && !Array.isArray(override[key])
        ) {
            result[key] = deepMerge(base[key], override[key]);
        } else {
            result[key] = override[key];
        }
    }
    return result;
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

async function applyJsonPatch(
    op: Extract<PatchOperation, { op: "edit" }>,
    projectRoot: string,
    abs: string
): Promise<PatchResult> {
    try {
        const raw = await fs.readFile(abs, "utf-8");
        const current = JSON.parse(raw);

        let replacement: Record<string, any>;
        try {
            replacement = JSON.parse(op.replace);
        } catch {
            return applyStringPatch(op, projectRoot, abs, raw);
        }

        const merged = deepMerge(current, replacement);
        const newContent = JSON.stringify(merged, null, 2) + "\n";
        const diff = generateJsonDiff(current, merged);

        await atomicWrite(abs, newContent);

        return { op: "edit", path: op.path, applied: true, diff };
    } catch (err: any) {
        return { op: "edit", path: op.path, applied: false, diff: "", error: err.message };
    }
}

/**
 * String-based edit using positional splice — fixes the String.replace()
 * first-match-only bug. Uses findSearchIndex to locate the exact occurrence,
 * then splices with slice() for a deterministic, position-correct replacement.
 */
async function applyStringPatch(
    op: Extract<PatchOperation, { op: "edit" }>,
    projectRoot: string,
    abs: string,
    original?: string
): Promise<PatchResult> {
    const content = original ?? await fs.readFile(abs, "utf-8").catch(() => null);
    if (content === null) {
        return { op: "edit", path: op.path, applied: false, diff: "", error: "file not found" };
    }

    // ── Exact match — use positional splice (not String.replace) ─────────────
    const idx = content.indexOf(op.search);
    if (idx !== -1) {
        const updated = content.slice(0, idx) + op.replace + content.slice(idx + op.search.length);
        await atomicWrite(abs, updated);
        markNormalizedApplied(op);
        const diff = contextDiff(content, op.search, op.replace);
        return { op: "edit", path: op.path, applied: true, diff };
    }

    // ── Whitespace-normalised retry ───────────────────────────────────────────
    const normOrig   = normalizeWs(content);
    const normSearch = normalizeWs(op.search);
    const normIdx    = normOrig.indexOf(normSearch);
    if (normIdx !== -1) {
        const normReplace = normalizeWs(op.replace);
        const updated = normOrig.slice(0, normIdx) + normReplace + normOrig.slice(normIdx + normSearch.length);
        await atomicWrite(abs, updated);
        markNormalizedApplied(op);
        const diff = contextDiff(content, op.search, op.replace);
        return { op: "edit", path: op.path, applied: true, diff };
    }

    // ── Search failed — help the agent by showing what the file looks like ──
    const firstLine = op.search.split("\n")[0].trim().slice(0, 60);
    const filePreview = content.slice(0, 300).replace(/\n/g, "\\n");
    return {
      op: "edit", path: op.path, applied: false, diff: "",
      error: `search string not found in ${op.path}. File starts with: ${filePreview}... ` +
             `(searched for line starting with: "${firstLine}")`,
    };
}


// ─── Normalized dedup (Fix 2) ─────────────────────────────────────────────────

function normalizeContent(content: string): string {
  return content.replace(/\s+/g, " ").replace(/\s*([{}():=,])\s*/g, "$1").toLowerCase().trim();
}

const _normalizedPatchHashes = new Set<string>();

export function clearNormalizedPatchHistory(): void {
  _normalizedPatchHashes.clear();
}

function normalizedHash(op: PatchOperation): string {
  let content = "";
  if (op.op === "create" || op.op === "append" || op.op === "prepend") content = op.content;
  else if (op.op === "edit") content = `${op.search} → ${op.replace}`;
  return `${op.path}::${normalizeContent(content)}`;
}

/** Check only — doesn't add to the set. Use before applying. */
function checkNormalizedDuplicate(op: PatchOperation): boolean {
  return _normalizedPatchHashes.has(normalizedHash(op));
}

/** Mark as applied after successful write. Only called when patch actually touched disk. */
function markNormalizedApplied(op: PatchOperation): void {
  _normalizedPatchHashes.add(normalizedHash(op));
}

function isNormalizedDuplicate(op: PatchOperation): boolean {
  if (checkNormalizedDuplicate(op)) return true;
  markNormalizedApplied(op);
  return false;
}

async function mutatePatch(op: PatchOperation, projectRoot: string): Promise<PatchResult> {
    try {
        const abs = projectFile(projectRoot, op.path);
        switch (op.op) {
            case "create": {
                // Fix 2: Normalized duplicate detection (check only — don't mark yet)
                if (checkNormalizedDuplicate(op)) return { op: "create", path: op.path, applied: false, diff: "",
                  error: "Skipped: semantically identical patch already attempted" };
                const exists = await fs.stat(abs).then(() => true).catch(() => false);
                if (exists) {
                    await fs.mkdir(path.dirname(abs), { recursive: true });
                    await atomicWrite(abs, op.content);
                    markNormalizedApplied(op);
                    _sessionCreatedFiles.add(abs);
                    const diff = prefixLines(op.content.split("\n"), "+ ");
                    return { op: "create", path: op.path, applied: true, diff };
                }
                await fs.mkdir(path.dirname(abs), { recursive: true });
                await atomicWrite(abs, op.content);
                markNormalizedApplied(op);
                _sessionCreatedFiles.add(abs);
                const diff = prefixLines(op.content.split("\n"), "+ ");
                return { op: "create", path: op.path, applied: true, diff };
            }

            case "edit": {
                // Fix 2: Normalized duplicate detection (check only — don't mark yet)
                if (checkNormalizedDuplicate(op)) return { op: "edit", path: op.path, applied: false, diff: "",
                  error: "Skipped: semantically identical patch already attempted" };
                if (op.path.endsWith(".json")) {
                    return applyJsonPatch(op, projectRoot, abs);
                }
                return applyStringPatch(op, projectRoot, abs);
            }

            case "delete": {
                // Regression prevention: block deletion of files created in this session
                if (_sessionCreatedFiles.has(abs)) {
                    return { op: "delete", path: op.path, applied: false, diff: "",
                        error: "Blocked: cannot delete file created in this session (regression prevention)" };
                }
                let content = "";
                try { content = await fs.readFile(abs, "utf-8"); } catch { /* gone already */ }
                await fs.unlink(abs);
                const diff = prefixLines(content.split("\n"), "- ");
                return { op: "delete", path: op.path, applied: true, diff };
            }

            case "rename": {
                const dest = projectFile(projectRoot, op.to);
                await fs.mkdir(path.dirname(dest), { recursive: true });
                await fs.rename(abs, dest);
                return { op: "rename", path: op.path, applied: true, diff: `  ${op.path} → ${op.to}` };
            }

            case "append": {
                let existing = "";
                try { existing = await fs.readFile(abs, "utf-8"); } catch { /* new file */ }
                const updated = existing.endsWith("\n")
                    ? existing + op.content
                    : existing + "\n" + op.content;
                await atomicWrite(abs, updated);
                const diff = prefixLines(op.content.split("\n"), "+ ");
                return { op: "append", path: op.path, applied: true, diff };
            }

            case "prepend": {
                let existing = "";
                try { existing = await fs.readFile(abs, "utf-8"); } catch { /* new file */ }
                const updated = op.content + "\n" + existing;
                await atomicWrite(abs, updated);
                const diff = prefixLines(op.content.split("\n"), "+ ");
                return { op: "prepend", path: op.path, applied: true, diff };
            }
        }
    } catch (err: any) {
        return {
            op: op.op, path: op.path, applied: false, diff: "",
            error: err.message ?? "unknown error",
        };
    }
}

// ─── Apply patch set ──────────────────────────────────────────────────────────

function targets(op: PatchOperation): string[] {
    return op.op === "rename" ? [op.path, op.to] : [op.path];
}

async function fileState(root: string, relative: string): Promise<string | null> {
    const absolute = projectFile(root, relative);
    try {
        const stat = await fs.lstat(absolute);
        if (!stat.isFile()) throw new Error("Patch target is not a regular file");
        const bytes = await fs.readFile(absolute);
        return [stat.dev, stat.ino, stat.mode, createHash("sha256").update(bytes).digest("hex")].join(":");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
    }
}

export async function applyPatchSet(
    ops: PatchOperation[],
    projectRoot: string,
    policy: PatchPolicy = { mode: "approve-each" },
): Promise<PatchResult[]> {
    const batchId = randomUUID();
    let operations: PatchOperation[];
    const reject = (op: PatchOperation, error: string, diff = ""): PatchResult =>
        ({ op: op.op, path: op.path, applied: false, diff, error });

    try { operations = ops.map(checkedPatch); }
    catch (error) { return ops.map(op => reject(op, (error as Error).message)); }
    const interaction = sessionInteraction();
    if (interaction && !interaction.allowPatch(operations.map(op => ({ op: op.op, files: targets(op) }))))
        return operations.map(op => reject(op, "Action is outside the session policy"));
    if (policy.mode === "read-only") return operations.map(op => reject(op, "read-only"));
    if (operations.length === 0) return [];
    if (policy.mode === "approve-each" && operations.length > 1) {
        const results: PatchResult[] = [];
        for (const op of operations) results.push(...await applyPatchSet([op], projectRoot, policy));
        return results;
    }

    let prepared: Array<{ op: PatchOperation; files: string[]; states: Array<string | null>; diff: string }>;
    try {
        const seen = new Set<string>();
        prepared = [];
        for (const op of operations) {
            const files = targets(op);
            for (const file of files) {
                const key = path.resolve(projectRoot, file);
                if (seen.has(key)) throw new Error("Overlapping actions require separate approvals");
                seen.add(key);
            }
            const states = await Promise.all(files.map(file => fileState(projectRoot, file)));
            if (policy.mode === "automatic" &&
                (op.op !== "create" || states[0] !== null)) {
                throw new Error("Automatic scaffolding only permits creating new files");
            }
            const diff = await previewPatch(op, projectRoot);
            prepared.push({ op, files, states, diff });
        }
    } catch (error) {
        return operations.map(op => reject(op, (error as Error).message));
    }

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
            return prepared.map(({ op, diff }) => reject(op, "declined", diff));
        }
    }

    async function unchanged(item: typeof prepared[number]): Promise<boolean> {
        try {
            const current = await Promise.all(item.files.map(file => fileState(projectRoot, file)));
            return current.every((state, index) => state === item.states[index]);
        } catch {
            return false;
        }
    }

    for (const item of prepared) {
        if (!(await unchanged(item))) {
            return prepared.map(({ op, diff }) => reject(op, "File state changed. Review a fresh proposal.", diff));
        }
    }

    return applyTransaction(operations, projectRoot, index => unchanged(prepared[index]));
}

export async function applyPatch(op: PatchOperation, projectRoot: string): Promise<PatchResult> {
    try {
        return (await applyTransaction([checkedPatch(op)], projectRoot, async () => true))[0];
    } catch (error) {
        return { op: op.op, path: op.path, applied: false, diff: "", error: (error as Error).message };
    }
}

async function applyTransaction(ops: PatchOperation[], root: string, unchanged: (index: number) => Promise<boolean>): Promise<PatchResult[]> {
    const rejected = (op: PatchOperation, error: string): PatchResult =>
        ({ op: op.op, path: op.path, applied: false, diff: "", error });
    try {
        consumeBudget({ repairs: 1, toolCalls: ops.length });
        return await withJournalLock(root, async () => {
            for (const index of ops.keys()) {
                if (!(await unchanged(index))) return ops.map(op => rejected(op, "File state changed. Review a fresh proposal."));
            }
            const journal = await beginJournal(root, ops.flatMap(targets));
            const results: PatchResult[] = [];
            for (const [index, op] of ops.entries()) {
                const result = await unchanged(index)
                    ? await mutatePatch(op, root)
                    : rejected(op, "File state changed. Review a fresh proposal.");
                if (!result.applied) {
                    await restoreJournal(root, journal);
                    event("patch-batch", { transaction: journal.id, actions: ops.length, applied: false });
                    clearNormalizedPatchHistory();
                    _sessionCreatedFiles.clear();
                    return ops.map((pending, i) => rejected(pending, i === index
                        ? result.error ?? "Action failed"
                        : i < index ? "Rolled back after a failed action" : "Earlier action failed"));
                }
                for (const entry of journal.entries) {
                    if (targets(op).includes(entry.path)) entry.after = await image(root, entry.path);
                }
                await saveJournal(root, journal);
                results.push(result);
            }
            journal.status = "committed";
            await saveJournal(root, journal);
            event("patch-batch", { transaction: journal.id, actions: results.length, applied: true });
            for (const result of results) success(`applied: ${result.path}`);
            return results;
        });
    } catch (error) {
        return ops.map(op => rejected(op, (error as Error).message));
    }
}

// ─── extractPatchesFromResponse ───────────────────────────────────────────────

export async function extractPatchesFromResponse(
    agentText: string,
    projectRoot: string
): Promise<PatchOperation[]> {
    const { operations, parseErrors } = parsePatchOperations(agentText);

    if (parseErrors.length > 0) {
        for (const e of parseErrors) warn(`patcher parse error: ${e}`);
    }

    const valid: PatchOperation[] = [];
    for (const op of operations) {
        let abs: string;
        try {
            abs = projectFile(projectRoot, op.path);
            if (op.op === "rename") projectFile(projectRoot, op.to);
        } catch (error) {
            warn(`patcher: ${(error as Error).message}`);
            continue;
        }

        if (op.op === "edit" || op.op === "delete" || op.op === "rename" || op.op === "append" || op.op === "prepend") {
            const exists = await fs.stat(abs).then(() => true).catch(() => false);
            if (!exists) {
                warn(`patcher: ${op.path} not found — skipping ${op.op}`);
                continue;
            }
        }
        valid.push(op);
    }

    return valid;
}

// ─── proposeAndApply — top-level convenience ──────────────────────────────────

export async function proposeAndApply(
    agentText: string,
    projectRoot: string,
    policy: PatchPolicy = { mode: "approve-each" }
): Promise<PatchResult[]> {
    const ops = await extractPatchesFromResponse(agentText, projectRoot);
    if (ops.length === 0) return [];
    return applyPatchSet(ops, projectRoot, policy);
}

/** Reset session-scoped deletion protection. The durable journal is kept. */
export function resetBackupSession(): void {
    _sessionCreatedFiles.clear();
}
