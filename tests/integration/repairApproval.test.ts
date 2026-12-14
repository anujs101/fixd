import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runRepairLoop } from "../../cli/lib/doctor-phases/repair.js";
import { runScanPhase } from "../../cli/lib/doctor-phases/scan.js";
import { runCheckerPhase } from "../../cli/lib/doctor-phases/checkers.js";
import { buildIssueGraph } from "../../cli/lib/issue-graph.js";
import { loadMemory } from "../../cli/lib/memory.js";
import { scanProject } from "../../src/actions/scanFiles.js";
import { clearNormalizedPatchHistory, resetBackupSession } from "../../cli/lib/patcher.js";
import type { CheckerPlugin } from "../../cli/lib/checker-types.js";
import { confirm, info } from "../../cli/lib/display.js";
import { sendMessage } from "../../cli/lib/agent.js";
import { withSemanticChecks } from "../../cli/lib/semantic-checks.js";

vi.mock("../../cli/lib/agent.js", () => ({
    sendMessage: vi.fn(async () => [{ text: "<<<EDIT: sample.ts>>>\n<<<SEARCH>>>\nbefore\n<<<REPLACE>>>\nafter\n<<<END>>>" }]),
    setActiveProject: () => {},
    resetSession: () => {},
}));
vi.mock("../../cli/lib/display.js", () => ({
    confirm: vi.fn(),
    closePrompt: vi.fn(),
    printHeader: vi.fn(),
    printFix: vi.fn(),
    printIssue: vi.fn(),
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
    const knownStack = { signals: {}, detectedAt: "", projectHash: "" };
    await runRepairLoop(root, {
        allPlugins: [plugin], checkerResults, checkerGraph: buildIssueGraph(checkerResults, [plugin]),
        checkerContext: "", knownStack, currentMemory,
    }, { currentMemory, scan, projectLibraries: [], issues: [], autoFixable: [], manual: [], knownTypes: new Set(),
        diagContext: "", knownStack });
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

test("doctor prints safe semantic failure evidence and includes it in the repair prompt", async () => {
    const secret = "fixture-authentication-credential";
    const evidence = "Failed to resolve /src/bootstrap.tsx from index.html";
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(sendMessage).mockClear();
    await writeFile(path.join(root, ".fixd-checks.json"), JSON.stringify({ version: 1, checks: [
        { id: "vite-build", executable: "node", args: ["check.cjs"], timeoutMs: 1000 },
    ] }));
    await writeFile(path.join(root, "check.cjs"), `
if (require("node:fs").readFileSync("sample.ts", "utf8") !== "after") {
    console.error(${JSON.stringify(`${evidence}\nAuthorization: Bearer ${secret}`)});
    process.exitCode = 1;
}
`);
    await withSemanticChecks(root, async () => true, runFixture);
    expect(info).toHaveBeenCalledWith(expect.stringContaining(evidence));
    expect(sendMessage).toHaveBeenCalledWith(expect.stringContaining(evidence), "diagnose");
    expect(JSON.stringify(vi.mocked(info).mock.calls)).not.toContain(secret);
    expect(JSON.stringify(vi.mocked(sendMessage).mock.calls)).not.toContain(secret);
    expect(info).toHaveBeenCalledWith("Repair verification: FIXED (2 resolved, 0 introduced)");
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

test("doctor runs the real TypeScript compiler once before repair and once after", async () => {
    const binDir = path.join(root, "node_modules", ".bin");
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(root, "package.json"), '{"name":"compiler-fixture","private":true}');
    await writeFile(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true,"pretty":true,"types":[]},"files":["sample.ts"]}');
    const original = 'const value: "after" = "before";\n';
    const repaired = 'const value: "after" = "after";\n';
    await writeFile(file, original);
    const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    await writeFile(path.join(binDir, "tsc"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync("compiler-runs.jsonl", JSON.stringify(fs.readFileSync("sample.ts", "utf8")) + "\\n");
require(${JSON.stringify(compiler)});
`, { mode: 0o755 });

    vi.mocked(confirm).mockResolvedValue(true);
    const scan = await runScanPhase(root, await loadMemory(root));
    expect(scan.diagContext).toContain("sample.ts:1:7  TS2322");
    const checkers = await runCheckerPhase(root, scan);
    expect(checkers.checkerResults.find(result => result.checker === "typescript")).toBe(scan.typescriptResult);
    await runRepairLoop(root, checkers, scan);

    expect(await readFile(file, "utf8")).toBe(repaired);
    const runs = (await readFile(path.join(root, "compiler-runs.jsonl"), "utf8")).trim().split("\n");
    expect(runs.map(row => JSON.parse(row))).toEqual([original, repaired]);
    expect(info).toHaveBeenCalledWith("Repair verification: FIXED (1 resolved, 0 introduced)");
});
