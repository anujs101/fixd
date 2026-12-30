import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const session = vi.hoisted(() => ({ allowTests: true, reply: "NO ISSUES FOUND", prompts: [] as string[] }));
vi.mock("../../cli/lib/versionCheck.js", () => ({ checkForUpdate: async () => {} }));
vi.mock("../../cli/lib/endpoints.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/endpoints.js")>(), loadConfig: async () => ({ endpoints: [], routing: {} }) }));
vi.mock("../../cli/lib/agent.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/agent.js")>(),
    sendMessage: async (text: string) => { session.prompts.push(text); return [{ text: session.reply }]; } }));
vi.mock("../../cli/lib/llm.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/llm.js")>(), ask: async () => '{"decision":"proceed"}' }));
vi.mock("../../cli/lib/display.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/display.js")>(),
    prompt: async () => "exit", spin: () => ({ stop() {} }),
    confirm: async (question: string) => question.startsWith("Trust") || question.startsWith("Allow these project commands") && session.allowTests }));

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), "fixd-findings-"))); });
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

async function doctor(files: Record<string, string>, { allowTests = true } = {}) {
    Object.assign(session, { allowTests, prompts: [] });
    for (const [file, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), text);
    }
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts) => { lines.push(stripVTControlCharacters(parts.join(" "))); });
    const { runDoctor } = await import("../../cli/doctor.js");
    await runDoctor(root, true);
    return lines.join("\n");
}

const pkg = (test?: string) => JSON.stringify({ name: "x", main: "index.js", scripts: { start: "node index.js", ...(test && { test }) } });

test("failing tests are reported before the model runs, and nothing claims the project is clean", async () => {
    const output = await doctor({ "package.json": pkg("node check.cjs"), "index.js": "", "check.cjs": 'console.error("total was wrong"); process.exit(1)' });
    expect(output).toMatch(/Problems found: package-test/);
    expect(output).not.toMatch(/No issues detected|looks clean/i);
    expect(session.prompts[0]).toContain("package-test failed");
    expect(session.prompts[0]).not.toContain("No issues detected");
});

test("a broken import is found and sent for repair without any tests", async () => {
    const output = await doctor({ "package.json": pkg(), "index.js": 'const { a } = require("./utlis.js");\n', "utils.js": "exports.a = 1;\n" });
    expect(output).toMatch(/Problems found: javascript/);
    expect(output).toContain('Cannot find "./utlis.js". Did you mean "./utils.js"?');
    expect(output).not.toMatch(/No issues detected|looks clean/i);
    const repair = session.prompts.find(text => text.includes("FRESH DIAGNOSTIC PASS"));
    expect(repair).toContain("CURRENT CONTENT OF utils.js");
});

test("a clean result says which tests passed", async () => {
    const output = await doctor({ "package.json": pkg("node -e 0"), "index.js": "" });
    expect(output).toMatch(/No issues detected\. Tests passed: package-test/);
});

test.each([
    ["none were found", pkg(), true, /no test command was found/],
    ["they were declined", pkg("node -e 0"), false, /project commands were declined/],
])("a result without tests says so when %s", async (_name, manifest, allowTests, reason) => {
    const output = await doctor({ "package.json": manifest, "index.js": "" }, { allowTests });
    expect(output).toMatch(reason);
    expect(output).not.toContain("No issues detected.");
});

test("a check that cannot run is named instead of being treated as clean", async () => {
    const output = await doctor({ "package.json": pkg("node -e 0"), "index.js": "", "Cargo.toml": "not valid toml [", "src/main.rs": "" });
    expect(output).toMatch(/Rust|cargo/);
    expect(output).not.toMatch(/No issues detected\. /);
});
