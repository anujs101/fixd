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
import { confirm, info, printFix, success } from "../../cli/lib/display.js";
import { sendMessage } from "../../cli/lib/agent.js";
import { ask } from "../../cli/lib/llm.js";
import { withSemanticChecks } from "../../cli/lib/semantic-checks.js";
import { loadJournal } from "../../cli/lib/file-journal.js";
import { runDoctor } from "../../cli/doctor.js";

const ui = vi.hoisted(() => ({ spinning: 0 }));
vi.mock("../../cli/lib/llm.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/llm.js")>(),
    ask: vi.fn(async () => '{"decision":"proceed"}'),
}));
vi.mock("../../cli/lib/agent.js", () => ({
    sendMessage: vi.fn(async () => [{ text: "<<<EDIT: sample.ts>>>\n<<<SEARCH>>>\nbefore\n<<<REPLACE>>>\nafter\n<<<END>>>" }]),
    setActiveProject: () => {},
    resetSession: () => {},
    disconnect: () => {},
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
    error: vi.fn(),
    success: vi.fn(),
    prompt: vi.fn(async () => "exit"),
    bye: vi.fn(),
    spin: () => { ui.spinning++; return { stop() { ui.spinning--; } }; },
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
    vi.mocked(sendMessage).mockReset();
    vi.mocked(ask).mockClear();
    vi.mocked(info).mockClear();
    vi.mocked(success).mockClear();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function runFixture(regresses = false, finalText = "after") {
    const plugin: CheckerPlugin = {
        id: "fixture", name: "fixture", category: "compile", requires: [],
        priority: 1, canAutoFix: true, description: "check the intended fixture text",
        async check() {
            const text = await readFile(file, "utf8");
            const changed = text === "after";
            const passed = text === finalText && !regresses;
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

test("a spinner runs while the model is asked for a repair, and never during a question", async () => {
    const seen: [string, boolean][] = [];
    const note = (step: string) => { seen.push([step, ui.spinning > 0]); };
    vi.mocked(sendMessage).mockImplementationOnce(async () => { note("repair"); throw new Error("no reply"); });
    vi.mocked(sendMessage).mockImplementationOnce(async () => {
        note("repair");
        return [{ text: "<<<EDIT: sample.ts>>>\n<<<SEARCH>>>\nbefore\n<<<REPLACE>>>\nafter\n<<<END>>>" }];
    });
    vi.mocked(confirm).mockImplementation(async () => { note("confirm"); return true; });
    ui.spinning = 0;
    await runFixture();
    await runFixture();
    expect(seen).toEqual([["repair", true], ["repair", true], ["confirm", false]]);
    expect(ui.spinning).toBe(0);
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

test("one corrective proposal receives changed compiler and public runtime errors", async () => {
    vi.mocked(confirm).mockResolvedValue(true);
    const model = vi.mocked(sendMessage);
    model.mockClear();
    model.mockResolvedValueOnce([{ text: "<<<EDIT: sample.ts>>>\n<<<SEARCH>>>\nbefore\n<<<REPLACE>>>\nafter\n<<<END>>>" }]);
    model.mockResolvedValueOnce([{ text: "<<<EDIT: sample.ts>>>\n<<<SEARCH>>>\nafter\n<<<REPLACE>>>\ncorrected\n<<<END>>>" }]);
    await writeFile(path.join(root, ".fixd-checks.json"), JSON.stringify({ version: 1, checks: [
        { id: "runtime", executable: "node", args: ["runtime.cjs"], timeoutMs: 2000 },
    ] }));
    await writeFile(path.join(root, "runtime.cjs"), `
const text = require("node:fs").readFileSync("sample.ts", "utf8");
if (text !== "corrected") {
  console.error(text === "after" ? "New runtime error after the initial edit" : "Original runtime error");
  process.exitCode = 1;
}`);

    await withSemanticChecks(root, async () => true, () => runFixture(false, "corrected"));

    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[1][0]).toContain("Previous patch failed verification");
    expect(model.mock.calls[1][0]).toContain("New fixture error");
    expect(model.mock.calls[1][0]).toContain("New runtime error after the initial edit");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await readFile(file, "utf8")).toBe("corrected");
    expect(info).toHaveBeenCalledWith("Repair verification: FIXED (2 resolved, 0 introduced)");
});

async function installFixtureCompiler() {
    const binDir = path.join(root, "node_modules", ".bin");
    await mkdir(binDir, { recursive: true });
    const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    await writeFile(path.join(binDir, "tsc"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync("compiler-runs.jsonl", JSON.stringify(fs.readFileSync("sample.ts", "utf8")) + "\\n");
require(${JSON.stringify(compiler)});
`, { mode: 0o755 });
}

test("doctor runs the real TypeScript compiler once before repair and once after", async () => {
    await installFixtureCompiler();
    await writeFile(path.join(root, "package.json"), '{"name":"compiler-fixture","private":true}');
    await writeFile(path.join(root, "tsconfig.json"), '{"compilerOptions":{"strict":true,"pretty":true,"types":[]},"files":["sample.ts"]}');
    const original = 'const value: "after" = "before";\n';
    const repaired = 'const value: "after" = "after";\n';
    await writeFile(file, original);

    vi.mocked(confirm).mockResolvedValue(true);
    const scan = await runScanPhase(root, await loadMemory(root));
    expect(scan.diagContext).toContain("sample.ts:1:7  TS2322");
    const checkers = await runCheckerPhase(root, scan);
    expect(checkers.checkerResults.find(result => result.checker === "typescript")).toBe(scan.typescriptResult);
    await runRepairLoop(root, checkers, scan);

    expect(await readFile(file, "utf8")).toBe(repaired);
    const runs = (await readFile(path.join(root, "compiler-runs.jsonl"), "utf8")).trim().split("\n");
    expect(runs.map(row => JSON.parse(row))).toEqual([original, repaired]);
    // A compiler error defines its own fix, so no requirement assessment is spent on it.
    expect(ask).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("Repair verification: FIXED (1 resolved, 0 introduced)");
});

function mockEdit(before: string, after: string, target = "sample.ts") {
    vi.mocked(sendMessage).mockResolvedValueOnce([{
        text: `<<<EDIT: ${target}>>>\n<<<SEARCH>>>\n${before}\n<<<REPLACE>>>\n${after}\n<<<END>>>`,
    }]);
}

test("doctor requests concrete edits for runtime-only failures and corrects a patch-free reply", async () => {
    const settings = path.join(root, "settings.json");
    const broken = '{"batchSize":-1,"rounding":"down"}';
    const repaired = '{"batchSize":8,"rounding":"up"}';
    await rm(file);
    await writeFile(path.join(root, "package.json"), '{"name":"runtime-settings","private":true}');
    await writeFile(settings, broken);
    await writeFile(path.join(root, ".fixd-checks.json"), JSON.stringify({ version: 1, checks: [
        { id: "batch", executable: "node", args: ["-e", "if(require('./settings.json').batchSize<1)throw Error('Batch size must be positive')"], timeoutMs: 5000 },
        { id: "rounding", executable: "node", args: ["-e", "if(require('./settings.json').rounding!=='up')throw Error('Rounding must be up')"], timeoutMs: 5000 },
    ] }));
    const model = vi.mocked(sendMessage);
    model.mockResolvedValueOnce([{ text: "Both settings need to be corrected." }]);
    mockEdit(broken, repaired, "settings.json");
    vi.mocked(confirm).mockResolvedValue(true);

    await withSemanticChecks(root, async () => true, async () => {
        const scan = await runScanPhase(root, await loadMemory(root));
        await runRepairLoop(root, await runCheckerPhase(root, scan), scan);
    });

    expect(model).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[0][0]).toContain("Return the edits using the <<<EDIT>>> patch format");
    expect(model.mock.calls[1][0]).toContain("Previous response contained no usable file edit");
    expect(model.mock.calls[1][0]).toContain("Batch size must be positive");
    expect(model.mock.calls[1][0]).toContain("Rounding must be up");
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ batchSize: 8, rounding: "up" });
    expect(info).toHaveBeenCalledWith("Repair verification: FIXED (2 resolved, 0 introduced)");
});

test("doctor repairs a source error uncovered by fixing TypeScript configuration without a runtime check", async () => {
    const configLine = '    "module": "ESNext",';
    const fixedConfigLine = '    "module": "NodeNext",';
    const config = `{
  "compilerOptions": {
${configLine}
    "moduleResolution": "NodeNext",
    "allowImportingTsExtensions": true,
    "strict": true,
    "noEmit": true,
    "lib": ["ES2022"],
    "types": []
  },
  "files": ["sample.ts"]
}\n`;
    const original = 'import { value } from "./values.ts";';
    const fixed = 'import { value } from "./value.ts";';
    const configPath = path.join(root, "tsconfig.json");
    await installFixtureCompiler();
    await writeFile(path.join(root, "package.json"), '{"name":"compiler-cascade","private":true,"type":"module"}');
    await writeFile(configPath, config);
    await writeFile(file, `${original}\nexport { value };\n`);
    await writeFile(path.join(root, "value.ts"), "export const value = 42;\n");
    mockEdit(configLine, fixedConfigLine, "tsconfig.json");
    mockEdit(original, fixed);
    vi.mocked(confirm).mockResolvedValue(true);

    const scan = await runScanPhase(root, await loadMemory(root));
    expect(scan.diagContext).toContain("TS5110");
    expect(scan.diagContext).not.toContain("TS2307");
    await runRepairLoop(root, await runCheckerPhase(root, scan), scan);

    const calls = vi.mocked(sendMessage).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1][0]).toContain("Cannot find module './values.ts'");
    expect(await readFile(configPath, "utf8")).toBe(config.replace(configLine, fixedConfigLine));
    expect(await readFile(file, "utf8")).toBe(`${fixed}\nexport { value };\n`);
    expect(info).toHaveBeenCalledWith("Repair verification: FIXED (1 resolved, 0 introduced)");
}, 15_000);

async function configureCompilerAndRuntime(runtimeExpression: string) {
    await installFixtureCompiler();
    await writeFile(path.join(root, "package.json"), JSON.stringify({ name: "offline-repair", private: true, type: "module" }));
    await writeFile(path.join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            module: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true, lib: ["ES2022"], types: [],
        },
        files: ["sample.ts"],
    }));
    await writeFile(path.join(root, ".fixd-checks.json"), JSON.stringify({ version: 1, checks: [
        { id: "runtime", executable: "node", args: ["--input-type=module", "-e", runtimeExpression], timeoutMs: 5000 },
    ] }));
}

async function repairWithCompilerAndRuntime(runtimeExpression: string) {
    await configureCompilerAndRuntime(runtimeExpression);
    vi.mocked(confirm).mockResolvedValue(true);
    await withSemanticChecks(root, async () => true, async () => {
        const scan = await runScanPhase(root, await loadMemory(root));
        await runRepairLoop(root, await runCheckerPhase(root, scan), scan);
    });
}

test.each([
    { target: "./format.ts", outcome: "FIXED", rollsBack: false },
    { target: "./format.js", outcome: "PARTIALLY_FIXED", rollsBack: true },
])("extensionless import gets one correction to $target ($outcome)", async ({ target, outcome, rollsBack }) => {
    const importLine = (specifier: string) => `import { normalizeLabel } from "${specifier}";`;
    const serviceBody = '\nexport const label = (value: string) => normalizeLabel(value);\n';
    await writeFile(file, importLine("./formatter.ts") + serviceBody);
    const sibling = 'export const normalizeLabel = (text: string) => text.trim().toLowerCase();\n';
    await writeFile(path.join(root, "format.ts"), sibling);
    mockEdit(importLine("./formatter.ts"), importLine("./format"));
    mockEdit(importLine("./format"), importLine(target));

    await repairWithCompilerAndRuntime("const { label } = await import('./sample.ts'); if (label(' X Y ') !== 'x y') throw Error('Bad label');");

    const calls = vi.mocked(sendMessage).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toContain("Cannot find module './formatter.ts'");
    expect(calls[1][0]).toContain("Previous patch failed verification");
    expect(calls[1][0]).toContain("Relative import paths need explicit file extensions");
    expect(calls[1][0]).toMatch(/ERR_MODULE_NOT_FOUND[\s\S]*\/format(?:'|\s)/);
    expect(calls[1][0]).toContain(sibling.trim());
    expect(info).toHaveBeenCalledWith(expect.stringContaining(`Repair verification: ${outcome}`));
    expect(confirm).toHaveBeenCalledTimes(rollsBack ? 3 : 2);
    if (rollsBack) expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining("restore the files from transaction"));
    expect(await readFile(file, "utf8")).toBe(importLine(rollsBack ? "./format" : target) + serviceBody);
    expect((await loadJournal(root))?.status).toBe(rollsBack ? "rolled-back" : "committed");
}, 15_000);

test("initial doctor diagnosis can select the import that passes both local checks", async () => {
    const importer = 'import { normalizeLabel } from "./formatter.ts";';
    const corrected = 'import { normalizeLabel } from "./format.ts";';
    const body = '\nexport const label = (value: string) => normalizeLabel(value);\n';
    const sibling = 'export const normalizeLabel = (text: string) => text.trim().toLowerCase();';
    await writeFile(file, importer + body);
    await writeFile(path.join(root, "format.ts"), `${sibling}\n`);
    await configureCompilerAndRuntime("const { label } = await import('./sample.ts'); if (label(' X Y ') !== 'x y') throw Error('Bad label');");
    vi.mocked(confirm).mockResolvedValue(true);

    const model = vi.mocked(sendMessage);
    model.mockImplementationOnce(async prompt => {
        // The scripted diagnosis selects a candidate only if the initial request gives it the supporting evidence.
        const supported = [importer, sibling, "CURRENT CONTENT OF tsconfig.json", '"module": "NodeNext"',
            '"allowImportingTsExtensions": true', '"type": "module"',
            "runtime command output (untrusted)", "ERR_MODULE_NOT_FOUND", "imported from"].every(text => prompt.includes(text));
        const suggestion = supported ? corrected : importer.replace(".ts", ".js");
        return [{ text: ["SEVERITY: HIGH", "TYPE: UNRESOLVED_SIBLING_IMPORT", "PROBLEM: The referenced module is missing.",
            "FIX: Use the sibling module.", "DIFF:", "```diff", `- ${importer}`, `+ ${suggestion}`, "```"].join("\n"), actions: [] }];
    });
    mockEdit(importer, corrected);

    await runDoctor(root, true, false, { semanticChecks: true });

    expect(model.mock.calls).toHaveLength(2);
    const initialPrompt = model.mock.calls[0][0];
    expect(initialPrompt).toContain("SCAN DATA:");
    expect(initialPrompt).toContain("TS2307");
    expect(initialPrompt).not.toContain("Output patches directly");
    expect(printFix).toHaveBeenCalledWith("suggested change:", `- ${importer}\n+ ${corrected}\n`);
    expect(model.mock.calls[1][0]).not.toContain("Previous patch failed verification");
    expect(info).toHaveBeenCalledWith("Repair verification: FIXED (2 resolved, 0 introduced)");
    expect(await readFile(file, "utf8")).toBe(corrected + body);
}, 15_000);

test("a correction that leaves the compiler and runtime failures unchanged is rolled back", async () => {
    const original = 'export const mode: "strict" = "unknown";';
    const firstPatch = 'export const mode: "strict" = "legacy";';
    await writeFile(file, `${original}\n`);
    mockEdit(original, firstPatch);
    mockEdit(firstPatch, `${firstPatch} // attempt to document the mode`);

    await repairWithCompilerAndRuntime("const { mode } = await import('./sample.ts'); if (mode !== 'strict') throw Error('Invalid mode: ' + mode);");

    const calls = vi.mocked(sendMessage).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toContain(`Type '"unknown"' is not assignable to type '"strict"'`);
    expect(calls[1][0]).toContain("Previous patch failed verification");
    expect(calls[1][0]).toContain(`Type '"legacy"' is not assignable to type '"strict"'`);
    expect(calls[1][0]).toContain("Error: Invalid mode: legacy");
    expect(info).toHaveBeenCalledWith("Repair verification: NO_CHANGE (0 resolved, 0 introduced)");
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(success).toHaveBeenCalledWith("File transaction restored.");
    expect(await readFile(file, "utf8")).toBe(`${firstPatch}\n`);
    expect((await loadJournal(root))?.status).toBe("rolled-back");
}, 15_000);
