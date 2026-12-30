import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

let home: string;
let folder: string;
let file: string;
beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "fixd-config-"));
    folder = path.join(home, ".config", "fixd");
    file = path.join(folder, "config.json");
    vi.stubEnv("HOME", home);
    vi.resetModules();
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });

const mode = async (target: string) => (await stat(target)).mode & 0o777;
const endpoint = { name: "local", baseUrl: "http://127.0.0.1:1", compatibility: "openai" as const, apiKey: "local-test-key", models: ["m"] };

test.skipIf(process.platform === "win32")("saved API keys can be read only by their owner", async () => {
    const { emptyConfig, loadConfig, saveConfig } = await import("../../cli/lib/endpoints.js");
    await saveConfig({ ...emptyConfig(), endpoints: [endpoint] });
    expect(await mode(file)).toBe(0o600);
    expect(await mode(folder)).toBe(0o700);
    expect((await loadConfig()).endpoints).toEqual([endpoint]);

    // A leftover temporary file from an interrupted save must not decide the permissions.
    await writeFile(`${file}.tmp`, "", { mode: 0o644 });
    await chmod(file, 0o644);
    await saveConfig({ ...emptyConfig(), endpoints: [endpoint] });
    expect(await mode(file)).toBe(0o600);
});

test.skipIf(process.platform === "win32")("a config file saved by an older version is made private when it is read", async () => {
    await mkdir(folder, { recursive: true });
    await writeFile(file, JSON.stringify({ version: 1, endpoints: [endpoint], routing: {} }), { mode: 0o644 });
    await chmod(file, 0o644);
    const { loadConfig } = await import("../../cli/lib/endpoints.js");
    expect((await loadConfig()).endpoints).toEqual([endpoint]);
    expect(await mode(file)).toBe(0o600);
    expect(await readdir(folder)).toEqual(["config.json"]);
});

test("a missing config file is still an empty config and is not created", async () => {
    const { emptyConfig, loadConfig } = await import("../../cli/lib/endpoints.js");
    expect(await loadConfig()).toEqual(emptyConfig());
    await expect(stat(file)).rejects.toThrow();
});
