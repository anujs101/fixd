import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { projectFile } from "./project-path.js";

export type FileImage = { data: string; mode: number } | null;
interface Entry { path: string; before: FileImage; after: FileImage }
export interface FileJournal {
    version: 1;
    id: string;
    status: "applying" | "committed" | "restoring" | "rolled-back";
    entries: Entry[];
}

const JOURNAL = ".fixd/file-journal.json";
const LOCK = ".fixd/file-journal.lock";
export const FILE_IMAGE_LIMIT = 8 * 1024 * 1024;

function isMissing(error: unknown): boolean {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function replaceFile(absolute: string, data: string | Buffer, mode: number, beforeRename?: () => Promise<void>): Promise<void> {
    const temp = `${absolute}.fixd-${randomUUID()}.tmp`;
    const handle = await fs.open(temp, "wx", mode);
    try {
        await handle.writeFile(data);
        await handle.chmod(mode);
        await handle.sync();
        await handle.close();
        await beforeRename?.();
        await fs.rename(temp, absolute);
    } finally {
        await handle.close().catch(() => {});
        await fs.unlink(temp).catch(() => {});
    }
}

export async function image(root: string, file: string): Promise<FileImage> {
    const absolute = projectFile(root, file);
    try {
        const stat = await fs.lstat(absolute);
        if (!stat.isFile() || stat.size > FILE_IMAGE_LIMIT) throw new Error(`Cannot journal ${file}: unsupported file or size`);
        const content = await fs.readFile(absolute);
        if (content.length > FILE_IMAGE_LIMIT) throw new Error(`Cannot journal ${file}: size limit exceeded`);
        return { data: content.toString("base64"), mode: stat.mode & 0o777 };
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

function matches(a: FileImage, b: FileImage): boolean {
    return a === null || b === null ? a === b : a.mode === b.mode && a.data === b.data;
}

function validImage(value: unknown): value is FileImage {
    if (value === null) return true;
    if (!value || typeof value !== "object") return false;
    const item = value as NonNullable<FileImage>;
    return typeof item.data === "string" && Buffer.from(item.data, "base64").toString("base64") === item.data &&
        Number.isInteger(item.mode) && item.mode >= 0 && item.mode <= 0o777;
}

export async function loadJournal(root: string): Promise<FileJournal | null> {
    try {
        const file = projectFile(root, JOURNAL, true);
        if ((await fs.stat(file)).size > 32 * 1024 * 1024) throw new Error("File journal exceeds size limit");
        const journal: FileJournal = JSON.parse(await fs.readFile(file, "utf8"));
        if (journal.version !== 1 || typeof journal.id !== "string" ||
            !["applying", "committed", "restoring", "rolled-back"].includes(journal.status) ||
            !Array.isArray(journal.entries) || journal.entries.some(entry =>
                typeof entry.path !== "string" || !validImage(entry.before) || !validImage(entry.after))) {
            throw new Error("File journal is invalid");
        }
        return journal;
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

/** Only bounded structural metadata may leave an interrupted trial's workspace. */
export async function journalEvidence(root: string) {
    try {
        const journal = await loadJournal(root);
        if (!journal) return null;
        return { status: journal.status, entries: journal.entries.length,
            transaction: /^[0-9a-f-]{36}$/.test(journal.id) ? journal.id : null };
    } catch { return { status: "unavailable" }; }
}

export async function saveJournal(root: string, journal: FileJournal): Promise<void> {
    const content = JSON.stringify(journal);
    if (Buffer.byteLength(content) > 32 * 1024 * 1024) throw new Error("File journal exceeds size limit");
    await replaceFile(projectFile(root, JOURNAL, true), content, 0o600);
}

export async function withJournalLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const lock = projectFile(root, LOCK, true);
    await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
    const handle = await fs.open(projectFile(root, LOCK, true), "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new Error("A file transaction is running or was interrupted. Inspect .fixd before proceeding.");
        throw error;
    });
    try {
        return await operation();
    } finally {
        await handle.close();
        await fs.unlink(lock);
    }
}

export async function beginJournal(root: string, files: ReadonlyMap<string, FileImage>): Promise<FileJournal> {
    const previous = await loadJournal(root);
    if (previous?.status === "applying" || previous?.status === "restoring") {
        throw new Error("An incomplete file transaction requires manual inspection");
    }
    const entries: Entry[] = [];
    for (const [file, before] of files) entries.push({ path: file, before, after: before });
    const journal: FileJournal = { version: 1, id: randomUUID(), status: "applying", entries };
    await saveJournal(root, journal);
    return journal;
}

export async function restoreJournal(root: string, journal: FileJournal, pending?: string[]): Promise<void> {
    const entries: Entry[] = [];
    for (const entry of journal.entries) {
        if (pending && matches(entry.before, entry.after)) continue;
        const current = await image(root, entry.path);
        if (pending?.includes(entry.path) && matches(current, entry.before)) continue;
        if (!matches(current, entry.after))
            throw new Error(`Restore refused because ${entry.path} changed since the patch`);
        if (!matches(entry.before, entry.after)) entries.push(entry);
    }
    journal.status = "restoring";
    await saveJournal(root, journal);
    for (const entry of entries) {
        if (!matches(await image(root, entry.path), entry.after))
            throw new Error(`Restore interrupted because ${entry.path} changed`);
        const absolute = projectFile(root, entry.path);
        if (entry.before === null) await fs.unlink(absolute);
        else {
            await fs.mkdir(path.dirname(absolute), { recursive: true });
            await replaceFile(projectFile(root, entry.path), Buffer.from(entry.before.data, "base64"), entry.before.mode, async () => {
                if (!matches(await image(root, entry.path), entry.after))
                    throw new Error(`Restore interrupted because ${entry.path} changed`);
            });
        }
    }
    journal.status = "rolled-back";
    await saveJournal(root, journal);
}
