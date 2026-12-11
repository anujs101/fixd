import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

const fixture = vi.hoisted(() => ({ root: "", events: [] as string[] }));

vi.mock("dotenv", () => ({ config: vi.fn() }));
vi.mock("../../cli/lib/versionCheck.js", () => ({
    getCurrentVersion: () => "test",
    checkForUpdate: vi.fn(async () => {}),
}));
vi.mock("../../cli/lib/session-budget.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/lib/session-budget.js")>();
    return { ...actual, withSessionBudget: (run: () => Promise<unknown>) => actual.withSessionBudget(run) };
});
vi.mock("../../cli/lib/endpoints.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/lib/endpoints.js")>();
    const config = actual.emptyConfig();
    config.endpoints = [
        { name: "unused", compatibility: "openai", baseUrl: "https://unused.test/v1", models: ["unused-model"] },
        { name: "repair", compatibility: "anthropic", baseUrl: "https://repair.test", models: ["repair-model"] },
    ];
    config.routing.diagnose = { endpoint: "repair", model: "repair-model" };
    return { ...actual, getConfig: async () => config, loadConfig: async () => config };
});
vi.mock("../../cli/lib/doctor-phases/scan.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/lib/doctor-phases/scan.js")>();
    return { ...actual, runScanPhase: vi.fn(actual.runScanPhase) };
});
vi.mock("../../cli/doctor.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/doctor.js")>();
    return { ...actual, runDoctor: (_cwd: string | undefined, fast: boolean, plan: boolean, options: { semanticChecks?: boolean }) =>
        actual.runDoctor(fixture.root, fast, plan, options) };
});
vi.mock("../../cli/lib/display.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/lib/display.js")>();
    return {
        ...actual,
        prompt: vi.fn(async () => "exit"),
        confirm: vi.fn(async (question: string) => { fixture.events.push(question); return true; }),
        section: vi.fn((heading: string) => fixture.events.push(heading)),
        warn: vi.fn((message: string) => fixture.events.push(message)),
        bye: vi.fn(),
        spin: vi.fn(() => ({ stop() {} })),
    };
});

test("doctor reports deterministic checks before trying only the requested repair route", async () => {
    fixture.root = await mkdtemp(path.join(tmpdir(), "fixd-provider-routing-"));
    await writeFile(path.join(fixture.root, "package.json"), "{ invalid json");
    const argv = process.argv;
    const calls: Array<[string, string]> = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
        const request = JSON.parse(String(init?.body));
        calls.push([String(url), request.model]);
        fixture.events.push("provider request");
        return new Response(JSON.stringify({ error: { message: "private provider payload" } }), { status: 401 });
    }));
    try {
        process.argv = [process.execPath, "fixd", "doctor"];
        const { bye } = await import("../../cli/lib/display.js");
        await import("../../cli/index.js");
        await vi.waitFor(() => expect(bye).toHaveBeenCalled(), { timeout: 5_000 });
        expect(calls).toEqual([["https://repair.test/v1/messages", "repair-model"]]);
        expect(fixture.events).toContain("checkers");
        expect(fixture.events[0]).toBe("Trust this checkout to run diagnostic tools for this session?");
        expect(fixture.events.filter(value => value.startsWith("Trust this checkout"))).toHaveLength(1);
        expect(fixture.events.indexOf("checkers")).toBeLessThan(fixture.events.indexOf("provider request"));
        expect(fixture.events.join("\n")).toContain('[diagnose @ "repair" / "repair-model"] Invalid API key');
        expect(fixture.events.join("\n")).not.toContain("private provider payload");
    } finally {
        process.argv = argv;
        vi.unstubAllGlobals();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 10_000);

test.each([false, true])("disallowed project tools stay on static checks (plan=%s)", async plan => {
    fixture.root = await mkdtemp(path.join(tmpdir(), "fixd-untrusted-project-"));
    await writeFile(path.join(fixture.root, "package.json"), "{ invalid json");
    const { runDoctor } = await import("../../cli/doctor.js");
    const { confirm, warn } = await import("../../cli/lib/display.js");
    const { runScanPhase } = await import("../../cli/lib/doctor-phases/scan.js");
    const { checkForUpdate } = await import("../../cli/lib/versionCheck.js");
    vi.mocked(runScanPhase).mockClear();
    vi.mocked(checkForUpdate).mockClear();
    vi.mocked(confirm).mockClear();
    vi.mocked(warn).mockClear();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
        // A declined checkout must not even load the requested semantic commands.
        vi.mocked(confirm).mockResolvedValueOnce(false);
        await runDoctor(fixture.root, true, plan, { semanticChecks: true });
        expect(confirm).toHaveBeenCalledTimes(plan ? 0 : 1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("package.json is not valid JSON"));
        expect(runScanPhase).not.toHaveBeenCalled();
        expect(checkForUpdate).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await readdir(fixture.root)).toEqual(["package.json"]);
    } finally {
        vi.mocked(confirm).mockReset();
        vi.unstubAllGlobals();
        await rm(fixture.root, { recursive: true, force: true });
    }
});
