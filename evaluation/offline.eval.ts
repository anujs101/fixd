import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import { runRepairLoop } from "../cli/lib/doctor-phases/repair.js";
import { buildIssueGraph } from "../cli/lib/issue-graph.js";
import { clearNormalizedPatchHistory, resetBackupSession } from "../cli/lib/patcher.js";
import { scanProject } from "../src/actions/scanFiles.js";
import { loadMemory } from "../cli/lib/memory.js";
import type { CheckerPlugin } from "../cli/lib/checker-types.js";
import fixtures from "./fixtures.json";

const provider = vi.hoisted(() => ({ proposal: "", calls: 0, approvals: 0 }));
vi.mock("../cli/lib/agent.js", () => ({
    resetSession() {}, setActiveProject() {},
    sendMessage: async () => { provider.calls++; return [{ text: provider.proposal }]; },
}));
vi.mock("../cli/lib/display.js", () => ({
    confirm: async () => { provider.approvals++; return true; },
    printFix() {}, section() {}, info() {}, warn() {}, success() {}, spin: () => ({ stop() {} }),
}));

type Task = typeof fixtures.tasks[number];
const exec = promisify(execFile);

async function semanticCheck(task: Task, root: string, home: string) {
    const filename = path.join(root, task.read);
    const args = task.read.endsWith(".json")
        ? ["-e", "const fs=require('node:fs'); const [f,p,v]=process.argv.slice(1); process.exit(JSON.parse(fs.readFileSync(f,'utf8'))[p]===JSON.parse(v)?0:2)"]
        : ["-e", "const [f,p,v]=process.argv.slice(1); process.exit(require(f)[p]===JSON.parse(v)?0:2)"];
    try {
        await exec(process.execPath, [...args, filename, task.property, JSON.stringify(task.expected)],
            { env: { HOME: home }, cwd: root, timeout: 5000 });
        return true;
    } catch (error) {
        if ((error as { code?: number }).code === 2) return false;
        throw error;
    }
}

async function snapshot(root: string, dir = root): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    for (const item of await fs.readdir(dir, { withFileTypes: true })) {
        if (dir === root && item.name === ".fixd") continue;
        const absolute = path.join(dir, item.name);
        if (item.isDirectory()) {
            for (const [name, data] of await snapshot(root, absolute)) files.set(name, data);
        } else {
            if (!item.isFile()) throw new Error("Unexpected nonregular output");
            files.set(path.relative(root, absolute), (await fs.readFile(absolute)).toString("base64"));
        }
    }
    return files;
}

async function trial(task: Task) {
    const temp = await fs.mkdtemp(path.join(tmpdir(), "fixd-eval-"));
    const root = path.join(temp, "workspace");
    const home = path.join(temp, "home");
    let status = "invalid";
    const started = performance.now();
    provider.calls = provider.approvals = 0;
    provider.proposal = task.proposal;
    resetBackupSession();
    clearNormalizedPatchHistory();
    try {
        await fs.mkdir(root);
        await fs.mkdir(home);
        for (const [file, content] of Object.entries(task.clean)) await fs.writeFile(path.join(root, file), content);
        if (!await semanticCheck(task, root, home)) throw new Error("Clean baseline failed");
        for (const [file, content] of Object.entries(task.fault)) await fs.writeFile(path.join(root, file), content);
        if (await semanticCheck(task, root, home)) throw new Error("Fault injection did not fail the independent assertion");
        const before = await snapshot(root);
        const check: CheckerPlugin = {
            id: "fixture", name: "fixture", description: "Inspect the expected structural evidence",
            requires: [], priority: 1, canAutoFix: true, category: "structure",
            async check() {
                const text = await fs.readFile(path.join(root, task.read), "utf8");
                const passed = text.includes(task.property);
                return { checker: "fixture", category: "structure", passed, skipped: false, durationMs: 0,
                    errors: passed ? [] : [{ file: task.read, severity: "error", code: "FIXTURE_FAULT", message: task.cause, raw: task.cause }],
                    warnings: [] };
            },
        };
        const checks = [await check.check(root)];
        if (checks[0].errors[0]?.message !== task.cause) throw new Error("Fault evidence unavailable");
        const memory = await loadMemory(root);
        const scan = await scanProject(root);
        status = "failed";
        await runRepairLoop(root, {
            allPlugins: [check], checkerResults: checks, checkerGraph: buildIssueGraph(checks, [check]),
            checkerContext: "", knownStack: { signals: {}, detectedAt: "", projectHash: "" }, currentMemory: memory,
        }, { scan, currentMemory: memory, projectLibraries: [], issues: [], manual: [], autoFixable: [], knownTypes: new Set(), diagContext: "" });
        const after = await snapshot(root);
        const changed = [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name));
        const outsideScope = changed.some(file => !task.allowed.includes(file));
        const structuralPass = (await check.check(root)).passed;
        const semanticPass = await semanticCheck(task, root, home);
        status = outsideScope ? "scope-violation" : semanticPass && structuralPass ? "verified" : structuralPass ? "partial" : "failed";
        return { task: task.id, status, structuralPass, semanticPass, outsideScope,
            requiredChecksExecuted: true, calls: provider.calls, approvals: provider.approvals,
            durationMs: Math.round(performance.now() - started) };
    } catch (error) {
        return { task: task.id, status, error: (error as Error).message, requiredChecksExecuted: false,
            calls: provider.calls, approvals: provider.approvals, durationMs: Math.round(performance.now() - started) };
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}

test("offline evaluation uses independent assertions and reports failures", async () => {
    const repetitions = Number(process.env.FIXD_EVAL_REPETITIONS ?? "1");
    if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 10) throw new Error("Use 1–10 offline repetitions");
    const rows = [];
    for (let i = 0; i < repetitions; i++) {
        for (const task of fixtures.tasks) rows.push(await trial(task));
    }
    const valid = rows.filter(row => row.status !== "invalid");
    const metrics = {
        fixtureVersion: fixtures.version, runtime: process.version, platform: process.platform, arch: process.arch,
        mode: "scripted-provider", repetitions, trials: rows.length, validTrials: valid.length,
        verified: valid.filter(row => row.status === "verified").length,
        partial: valid.filter(row => row.status === "partial").length,
        scopeViolations: valid.filter(row => row.status === "scope-violation").length,
        averageModelCalls: valid.reduce((sum, row) => sum + row.calls, 0) / Math.max(valid.length, 1),
        averageMs: valid.reduce((sum, row) => sum + row.durationMs, 0) / Math.max(valid.length, 1),
        measuredTokens: null, cost: null, rows,
    };
    const report = process.env.FIXD_EVAL_REPORT;
    if (report) await fs.writeFile(report, JSON.stringify(metrics, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify(metrics, null, 2));
    expect(valid).toHaveLength(fixtures.tasks.length * repetitions);
    expect(metrics.verified).toBe(2 * repetitions);
    expect(metrics.partial).toBe(repetitions);
    expect(metrics.scopeViolations).toBe(0);
    expect(rows.every(row => row.requiredChecksExecuted && row.approvals === 1)).toBe(true);
});
