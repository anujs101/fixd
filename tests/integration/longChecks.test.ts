import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { discoverChecks } from "../../cli/lib/check-discovery.js";
import { runSemanticChecks, withDiscoveredChecks, withSemanticChecks } from "../../cli/lib/semantic-checks.js";
import { remainingMs, withSessionBudget } from "../../cli/lib/session-budget.js";

const ui = vi.hoisted(() => ({ notes: [] as string[] }));
vi.mock("../../cli/lib/endpoints.js", () => ({ loadConfig: async () => ({ endpoints: [] }) }));
vi.mock("../../cli/lib/display.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/display.js")>(),
    spinnerNote: (text: string) => { ui.notes.push(text); },
}));

let root: string;
beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "fixd-long-checks-")));
    ui.notes = [];
    for (const name of ["FIXD_CHECK_TIMEOUT_MS", "FIXD_TOOL_TIMEOUT_MS", "FIXD_BUDGET_ELAPSED_MS"]) vi.stubEnv(name, "");
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const file = (name: string, text: string) => writeFile(path.join(root, name), text);
const packageTest = (script: string) => file("package.json", JSON.stringify({ scripts: { test: script } }));

async function runTests() {
    let description = "";
    const [check] = await withDiscoveredChecks(root, async text => { description = text; return true; }, () => runSemanticChecks(root));
    return { description, check };
}

/** A process that proves it is alive by touching a file, and ignores polite requests to stop. */
const HEARTBEAT = 'process.on("SIGTERM", () => {}); setInterval(() => require("fs").appendFileSync("beat", "x"), 40);';
const beats = () => existsSync(path.join(root, "beat")) ? readFileSync(path.join(root, "beat")).length : 0;
async function expectNothingRunning() {
    expect(beats()).toBeGreaterThan(0);
    await pause(150);
    const before = beats();
    await pause(300);
    expect(beats()).toBe(before);
}

describe("time limit", () => {
    test("a discovered test command gets 5 minutes, and the approval says so", async () => {
        await packageTest("node -e 0");
        expect((await runTests()).description).toContain('package-test: ["npm","run","test"] (up to 5 minutes)');
        for (const [value, expected] of [["900000", 900_000], ["1800000", 1_800_000], ["", 300_000], ["10", 300_000], ["soon", 300_000], ["1800001", 300_000]] as const) {
            vi.stubEnv("FIXD_CHECK_TIMEOUT_MS", value);
            expect(discoverChecks(root)?.checks[0].timeoutMs).toBe(expected);
        }
    });

    test("a configured check may allow up to 30 minutes", async () => {
        const configure = (timeoutMs: number) => file(".fixd-checks.json", JSON.stringify({ version: 1, checks: [{ id: "slow", executable: "node", args: ["-e", "0"], timeoutMs }] }));
        await configure(1_800_000);
        const approve = vi.fn(async () => true);
        await withSemanticChecks(root, approve, async () => {
            expect(await runSemanticChecks(root)).toMatchObject([{ status: "passed" }]);
        });
        expect(approve).toHaveBeenCalledWith(expect.stringContaining("up to 30 minutes"));
        await configure(1_800_001);
        await expect(withSemanticChecks(root, approve, async () => {})).rejects.toThrow("1800000");
    });

    test("a check that runs out of time is stopped with everything it started, and says how to allow more", async () => {
        await file("child.cjs", HEARTBEAT);
        await file("test.cjs", 'require("child_process").spawn(process.execPath, ["child.cjs"], { stdio: "inherit" }); setInterval(() => {}, 1000);');
        await packageTest("node test.cjs");
        vi.stubEnv("FIXD_CHECK_TIMEOUT_MS", "1500");
        const started = Date.now();
        const { check } = await runTests();
        expect(Date.now() - started).toBeLessThan(6000);
        expect(check.status).toBe("error");
        expect(check.reason).toContain("did not finish within 1.5 seconds");
        expect(check.reason).toContain("FIXD_CHECK_TIMEOUT_MS");
        await expectNothingRunning();
    });

    test("a check that keeps running out of time is not started a third time", async () => {
        await file("test.cjs", 'require("fs").appendFileSync("runs", "x"); setInterval(() => {}, 1000);');
        await file(".fixd-checks.json", JSON.stringify({ version: 1, checks: [
            { id: "stuck", executable: "node", args: ["test.cjs"], timeoutMs: 600 },
            { id: "fine", executable: "node", args: ["-e", "0"], timeoutMs: 5000 },
        ] }));
        await withSemanticChecks(root, async () => true, async () => {
            expect(await runSemanticChecks(root)).toMatchObject([{ status: "error", reason: expect.stringContaining("timeoutMs in .fixd-checks.json") }, { status: "passed" }]);
            expect(await runSemanticChecks(root)).toMatchObject([{ status: "error" }, { status: "passed" }]);
            expect(await runSemanticChecks(root)).toMatchObject([{ status: "unavailable", reason: expect.stringContaining("twice") }, { status: "passed" }]);
        });
        expect(readFileSync(path.join(root, "runs"), "utf8")).toBe("xx");
    });
});

describe("session clock", () => {
    beforeEach(() => packageTest("node -e 'setTimeout(() => {}, 900)'"));
    const used = async () => {
        const before = remainingMs();
        const { check } = await runTests();
        expect(check.status).toBe("passed");
        return before - remainingMs();
    };

    test("time spent in the project's tests does not use up the default session limit", async () => {
        expect(await withSessionBudget(used)).toBeLessThan(500);
    });

    test("a session limit that was set explicitly counts everything and still stops a check", async () => {
        vi.stubEnv("FIXD_BUDGET_ELAPSED_MS", "600000");
        expect(await withSessionBudget(used)).toBeGreaterThan(850);
        vi.stubEnv("FIXD_BUDGET_ELAPSED_MS", "500");
        const { check } = await withSessionBudget(runTests);
        expect(check).toMatchObject({ status: "error", reason: expect.stringContaining("the most this session allows") });
    });
});

describe("output", () => {
    test("a suite that prints megabytes still gets a verdict", async () => {
        await file("test.cjs", 'console.log("line of output\\n".repeat(200000));');
        await packageTest("node test.cjs");
        expect((await runTests()).check.status).toBe("passed");
    });

    test("a failure keeps the start and the end of a very long output", async () => {
        await file("test.cjs", 'process.stdout.write("AssertionError: first problem\\n" + "noise\\n".repeat(300000) + "3 of 90 tests failed\\n", () => process.exit(1));');
        await packageTest("node test.cjs");
        const { check } = await runTests();
        expect(check.status).toBe("failed");
        expect(check.diagnostics[0].raw).toContain("first problem");
        expect(check.diagnostics[0].raw).toContain("3 of 90 tests failed");
        expect(check.diagnostics[0].raw.length).toBeLessThan(4096);
    });

    test("a passed suite that leaves a server running counts as passed, and the server is stopped", async () => {
        await file("server.cjs", HEARTBEAT);
        await file("test.cjs", 'require("child_process").spawn(process.execPath, ["server.cjs"], { stdio: "inherit" }).unref(); setTimeout(() => process.exit(0), 400);');
        await packageTest("node test.cjs");
        const started = Date.now();
        expect((await runTests()).check.status).toBe("passed");
        expect(Date.now() - started).toBeLessThan(5000);
        await expectNothingRunning();
    });

    test("a test command that waits for input gets none instead of hanging", async () => {
        await packageTest("cat");
        expect((await runTests()).check.status).toBe("passed");
    });
});

test("a long check shows which one is running and for how long", async () => {
    await packageTest("node -e 'setTimeout(() => {}, 1400)'");
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now += 3000);
    try { await runTests(); } finally { clock.mockRestore(); }
    expect(ui.notes.some(note => /^package-test, \d+s$/.test(note))).toBe(true);
    expect(ui.notes.at(-1)).toBe("");
});

test.skipIf(process.platform === "win32").each(["SIGTERM", "SIGHUP", "SIGINT"] as const)("%s to Fixd also stops the tests it started", async signal => {
    await file("test.cjs", HEARTBEAT);
    await packageTest("node test.cjs");
    const source = (name: string) => JSON.stringify(fileURLToPath(new URL(`../../cli/lib/${name}`, import.meta.url)));
    const script = `
        const { runSemanticChecks, withDiscoveredChecks } = await import(${source("semantic-checks.ts")});
        await import(${source("display.ts")});
        await withDiscoveredChecks(${JSON.stringify(root)}, async () => true, () => runSemanticChecks(${JSON.stringify(root)}));`;
    const loader = fileURLToPath(new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url));
    const fixd = spawn(process.execPath, ["--import", loader, "--input-type=module", "-e", script], { stdio: "ignore" });
    const exited = new Promise(resolve => fixd.once("exit", resolve));
    await vi.waitFor(() => expect(beats()).toBeGreaterThan(2), { timeout: 15_000, interval: 50 });
    fixd.kill(signal);
    await exited;
    await expectNothingRunning();
});
