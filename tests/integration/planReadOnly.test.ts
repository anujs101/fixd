import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

const exec = promisify(execFile);

test.each([["plan"], ["doctor", "--plan"]])("runs %j offline without creating project state", async (...args) => {
    const root = await mkdtemp(path.join(tmpdir(), "fixd-plan-"));
    const fixture = path.join(root, "project");
    const home = path.join(root, "home");
    try {
        await mkdir(fixture);
        await mkdir(home);
        await writeFile(path.join(fixture, ".env.example"), "FIXTURE_REQUIRED=\n");
        await writeFile(path.join(fixture, "package.json"), "{}");
        const { stdout } = await exec(process.execPath, [
            "--import", import.meta.resolve("tsx"), path.resolve("cli/index.ts"), ...args,
        ], { cwd: fixture, env: { HOME: home, PATH: process.env.PATH }, timeout: 5_000 });
        expect(stdout).toContain("Missing required environment variable: FIXTURE_REQUIRED");
        expect(stdout).not.toContain("Trust this checkout");
        expect(await readdir(fixture)).toEqual([".env.example", "package.json"]);
        expect(await readdir(home)).toEqual([]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test.each(["", "yikes\n"])("doctor fails closed without an explicit yes (%j)", async input => {
    const fixture = await mkdtemp(path.join(tmpdir(), "fixd-trust-prompt-"));
    try {
        await writeFile(path.join(fixture, "package.json"), "{ invalid json");
        const run = exec(process.execPath, [
            "--import", import.meta.resolve("tsx"), path.resolve("cli/index.ts"), "doctor", "--fast",
        ], { cwd: fixture, timeout: 5_000 });
        run.child.stdin?.end(input);
        const { stdout } = await run;
        expect(stdout).toContain("Trust this checkout");
        expect(stdout).toContain("Project tools declined");
        expect(stdout).toContain("package.json is not valid JSON");
        expect(await readdir(fixture)).toEqual(["package.json"]);
    } finally {
        await rm(fixture, { recursive: true, force: true });
    }
});
