import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";

const exec = promisify(execFile);
const cli = path.resolve("cli/index.ts");
let root: string, home: string, log: string;

// The npm package named fixd belongs to another project. A newer version of it is
// always "available" here, and any attempt to look it up or install it is recorded.
beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "fixd-update-"));
    home = path.join(root, "home");
    log = path.join(root, "calls.log");
    await mkdir(path.join(home, ".config", "fixd"), { recursive: true });
    await mkdir(path.join(root, "bin"));
    await writeFile(log, "");
    for (const tool of ["npm", "npx", "bun", "pnpm", "yarn"]) {
        const file = path.join(root, "bin", tool);
        await writeFile(file, `#!/bin/sh\necho "run ${tool} $*" >> "${log}"\n`);
        await chmod(file, 0o755);
    }
    await writeFile(path.join(root, "network.mjs"), `
        import { appendFileSync } from "node:fs";
        globalThis.fetch = async url => {
            appendFileSync(${JSON.stringify(log)}, "fetch " + url + "\\n");
            return Response.json({ version: "99.0.0" });
        };
    `);
});

afterEach(() => rm(root, { recursive: true, force: true }));

async function fixd(...args: string[]) {
    const result = await exec(process.execPath, [
        "--import", import.meta.resolve("tsx"), "--import", path.join(root, "network.mjs"), cli, ...args,
    ], { cwd: root, env: { HOME: home, PATH: [path.join(root, "bin"), "/usr/bin", "/bin"].join(path.delimiter),
        // Blank values stop the CLI from picking up keys in this checkout's own .env.
        GROQ_API_KEY: "", OPENROUTER_API_KEY: "", CLARIFAI_PAT: "" } })
        .then(done => ({ ...done, code: 0 }), failed => failed as { stdout: string; stderr: string; code: number });
    return { ...result, calls: await readFile(log, "utf8") };
}

test("update explains how to update from source without looking up or installing a package", async () => {
    const { stdout, code, calls } = await fixd("update");
    expect(calls).toBe("");
    expect(code).toBe(1);
    expect(stdout).toContain("git pull");
    expect(stdout).toContain("npm run build");
    expect(stdout).toContain("https://github.com/anujs101/fixd");
    expect(stdout).not.toMatch(/fixd@|npm install (-g|--global)/);
});

test("other commands do not advertise the package, even with a version cached by an older release", async () => {
    const cache = path.join(home, ".config", "fixd", "version-check.json");
    await writeFile(cache, JSON.stringify({ checkedAt: new Date().toISOString(), latestVersion: "99.0.0" }));
    for (const saved of [true, false]) {
        if (!saved) await rm(cache);
        const { stdout, code, calls } = await fixd("status");
        expect(code).toBe(0);
        expect(stdout).toContain("No endpoints configured");
        expect(stdout).not.toMatch(/update available|fixd update|99\.0\.0/i);
        expect(calls).toBe("");
    }
    expect(await readdir(path.join(home, ".config", "fixd"))).not.toContain("version-check.json");
});
