import { loadJournal, restoreJournal, withJournalLock } from "./lib/file-journal.js";
import { printHeader, info, warn, success, confirm, closePrompt } from "./lib/display.js";

export async function runUndo(root = process.cwd(), expectedId?: string): Promise<void> {
    printHeader("undo");
    try {
        const reviewed = await loadJournal(root);
        if (expectedId && reviewed?.id !== expectedId) {
            warn("The repair transaction changed. Inspect the journal before restoring.");
            return;
        }
        if (!reviewed || reviewed.status === "rolled-back") {
            info("No completed file transaction to undo.");
            return;
        }
        if (reviewed.status !== "committed") {
            warn("An incomplete file transaction requires manual inspection of .fixd/file-journal.json.");
            return;
        }
        for (const entry of reviewed.entries) info(entry.path);
        if (!await confirm(`restore the files from transaction ${reviewed.id}?`)) return;
        await withJournalLock(root, async () => {
            const journal = await loadJournal(root);
            if (!journal || journal.id !== reviewed.id || journal.status !== "committed") {
                throw new Error("The reviewed transaction changed. Run undo again.");
            }
            await restoreJournal(root, journal);
        });
        success("File transaction restored.");
    } catch (error) {
        warn((error as Error).message);
    } finally {
        if (!expectedId) closePrompt();
    }
}
