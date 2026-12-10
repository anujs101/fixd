import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

const fixture = vi.hoisted(() => ({ root: "", events: [] as string[] }));

vi.mock("dotenv", () => ({ config: vi.fn() }));
vi.mock("../../cli/lib/versionCheck.js", () => ({
    getCurrentVersion: () => "test",
    checkForUpdate: async () => {},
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
vi.mock("../../cli/doctor.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/doctor.js")>();
    return { ...actual, runDoctor: (_cwd: string | undefined, fast: boolean, plan: boolean) =>
        actual.runDoctor(fixture.root, fast, plan) };
});
vi.mock("../../cli/lib/display.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/lib/display.js")>();
    return {
        ...actual,
        prompt: vi.fn(async () => "exit"),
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
        expect(fixture.events.indexOf("checkers")).toBeLessThan(fixture.events.indexOf("provider request"));
        expect(fixture.events.join("\n")).toContain('[diagnose @ "repair" / "repair-model"] Invalid API key');
        expect(fixture.events.join("\n")).not.toContain("private provider payload");
    } finally {
        process.argv = argv;
        vi.unstubAllGlobals();
        await rm(fixture.root, { recursive: true, force: true });
    }
}, 10_000);
