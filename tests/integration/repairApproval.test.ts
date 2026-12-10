import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runRepairLoop } from "../../cli/lib/doctor-phases/repair.js";
import { buildIssueGraph } from "../../cli/lib/issue-graph.js";
import { loadMemory } from "../../cli/lib/memory.js";
import { scanProject } from "../../src/actions/scanFiles.js";
import { clearNormalizedPatchHistory, resetBackupSession } from "../../cli/lib/patcher.js";
import type { CheckerPlugin } from "../../cli/lib/checker-types.js";
import { confirm } from "../../cli/lib/display.js";

vi.mock("../../cli/lib/agent.js", () => ({
    sendMessage: async () => [{ text: "<<<EDIT: sample.ts>>>\n<<<SEARCH>>>\nbefore\n<<<REPLACE>>>\nafter\n<<<END>>>" }],
    setActiveProject: () => {},
    resetSession: () => {},
}));
vi.mock("../../cli/lib/display.js", () => ({
    confirm: vi.fn(),
    closePrompt: vi.fn(),
    printHeader: vi.fn(),
    printFix: vi.fn(),
    section: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    success: vi.fn(),
    spin: () => ({ stop() {} }),
}));

let root: string;
let file: string;
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "fixd-repair-approval-"));
    file = path.join(root, "sample.ts");
    await writeFile(file, "before");
    clearNormalizedPatchHistory();
    resetBackupSession();
    vi.mocked(confirm).mockReset();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function runFixture(regresses = false) {
    const plugin: CheckerPlugin = {
        id: "fixture", name: "fixture", category: "compile", requires: [],
        priority: 1, canAutoFix: true, description: "check the intended fixture text",
        async check() {
            const changed = await readFile(file, "utf8") === "after";
            const passed = changed && !regresses;
            return {
                checker: "fixture", category: "compile", passed, skipped: false, durationMs: 0,
                errors: passed ? [] : [{ file: "sample.ts", severity: "error", message: changed ? "New fixture error" : "Wrong fixture text", raw: "" }],
                warnings: [],
            };
        },
    };
    const currentMemory = await loadMemory(root);
    const scan = await scanProject(root);
    const checkerResults = [await plugin.check(root)];
    await runRepairLoop(root, {
        allPlugins: [plugin], checkerResults, checkerGraph: buildIssueGraph(checkerResults, [plugin]),
        checkerContext: "", knownStack: { signals: {}, detectedAt: "", projectHash: "" }, currentMemory,
    }, { currentMemory, scan, projectLibraries: [], issues: [], autoFixable: [], manual: [], knownTypes: new Set(), diagContext: "" });
}

test("repair previews and applies an approved patch through the real patcher", async () => {
    vi.mocked(confirm).mockResolvedValue(true);
    await runFixture();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await readFile(file, "utf8")).toBe("after");
});

test("repair stops after the user declines", async () => {
    vi.mocked(confirm).mockResolvedValue(false);
    await runFixture();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await readFile(file, "utf8")).toBe("before");
});

test("the reviewed batch expires if a file changes while approval is pending", async () => {
    vi.mocked(confirm).mockImplementation(async () => {
        await writeFile(file, "user edit");
        return true;
    });
    await runFixture();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(await readFile(file, "utf8")).toBe("user edit");
});


test("repair offers guarded rollback for an independently observed regression", async () => {
    vi.mocked(confirm).mockResolvedValue(true);
    await runFixture(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await readFile(file, "utf8")).toBe("before");
});
