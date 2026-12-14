import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Command, Task } from "./task.js";
import type { Observation } from "./grade.js";

const exec = promisify(execFile);
export const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const localEnv = (home: string, extraPath?: string): NodeJS.ProcessEnv => ({
    HOME: home, PATH: extraPath ? [extraPath, process.env.PATH].join(path.delimiter) : process.env.PATH,
    CI: "1", NO_COLOR: "1", npm_config_offline: "true", GIT_NO_LAZY_FETCH: "1",
});
const artifact = (name: string) => name === "node_modules" || name === ".fixd" || name === ".git";

export async function snapshot(root: string): Promise<Map<string, string>> {
    const entries = new Map<string, string>();
    async function walk(directory: string) {
        for (const entry of await fs.readdir(path.join(root, directory), { withFileTypes: true })) {
            if (artifact(entry.name)) continue;
            const relative = path.join(directory, entry.name);
            const item = path.join(root, relative);
            if (entry.isDirectory()) await walk(relative);
            else if (entry.isSymbolicLink()) entries.set(relative, "link:" + await fs.readlink(item));
            else if (entry.isFile()) entries.set(relative, (await fs.stat(item)).mode + ":" + digest(await fs.readFile(item)));
            else entries.set(relative, "unsupported");
        }
    }
    await walk("");
    return entries;
}

export function modified(before: Map<string, string>, after: Map<string, string>): string[] {
    return [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file)).sort();
}

async function writeFiles(root: string, files: Record<string, string | Buffer>) {
    for (const [file, bytes] of Object.entries(files)) {
        const absolute = path.join(root, file);
        const parent = path.dirname(absolute);
        await fs.mkdir(parent, { recursive: true });
        if (await fs.realpath(parent) !== parent || (await fs.lstat(absolute).catch(error => {
            if (error.code === "ENOENT") return null;
            throw error;
        }))?.isSymbolicLink()) throw new Error("Fixture writes cannot follow symbolic links");
        await fs.writeFile(absolute, bytes);
    }
}

export async function stageSource(task: Task, workspace: string, home: string, side: "clean" | "broken",
    provisionDependencies?: (workspace: string, task: Task) => Promise<void>,
) {
    const src = task.source;
    await fs.mkdir(workspace);
    workspace = await fs.realpath(workspace);
    if (src.kind === "inline") {
        await writeFiles(workspace, { ...src.clean, ...(side === "broken" ? src.fault : {}) });
        return { project: workspace, env: localEnv(home, fileURLToPath(new URL("../../node_modules/.bin", import.meta.url))) };
    }

    const location = process.env[src.locationEnv];
    if (!location || !path.isAbsolute(location)) throw new Error(`Missing local checkout in ${src.locationEnv}`);
    const repository = await fs.realpath(location);
    const env = localEnv(home);
    const revision = side === "clean" ? src.cleanRevision : src.brokenRevision;
    const archive = path.join(path.dirname(workspace), side + ".tar");
    await exec("git", ["-C", repository, "archive", "--format=tar", "--output=" + archive, revision],
        { env, timeout: 20_000 });
    await exec("tar", ["-xf", archive, "-C", workspace], { env, timeout: 20_000 });
    await fs.unlink(archive);
    const project = path.join(workspace, src.projectDir);
    if (await fs.realpath(project) !== project) throw new Error("Project directory resolves through an archive symlink");
    const support: Record<string, Buffer> = {};
    for (const file of src.support) {
        const { stdout } = await exec("git", ["-C", repository, "show", `${file.revision}:${file.file}`],
            { env, encoding: "buffer", maxBuffer: 128_000, timeout: 10_000 });
        if (digest(stdout) !== file.sha256) throw new Error("Support file checksum mismatch");
        support[file.destination] = stdout;
    }
    await writeFiles(project, support);
    if (side === "broken") {
        for (const substitution of src.substitutions) {
            const target = path.join(project, substitution.file);
            if (await fs.realpath(target) !== target) throw new Error("Unsafe substitution path");
            const content = await fs.readFile(target, "utf8");
            if (content.split(substitution.search).length !== 2) throw new Error("Fault search must occur exactly once");
            await writeFiles(project, { [substitution.file]: content.replace(substitution.search, substitution.replacement) });
        }
    }
    for (const relative of src.dependencyDirs) {
        const to = path.join(workspace, relative, "node_modules");
        if (await fs.realpath(path.dirname(to)) !== path.dirname(to)) throw new Error("Unsafe dependency destination");
        if ((await fs.lstat(to).catch(error => {
            if (error.code === "ENOENT") return null;
            throw error;
        })) !== null) throw new Error("Dependency destination already exists");
        if (!provisionDependencies) {
            const from = path.join(repository, relative, "node_modules");
            await fs.cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
        }
    }
    if (provisionDependencies) await provisionDependencies(workspace, task);
    for (const dependency of src.dependencyVersions) {
        if (!src.dependencyDirs.includes(dependency.directory)) throw new Error("Unchecked dependency directory");
        const manifest = path.join(workspace, dependency.directory, "node_modules", dependency.package, "package.json");
        const metadata = JSON.parse(await fs.readFile(manifest, "utf8"));
        if (metadata.version !== dependency.version) throw new Error("Dependency version differs from the recorded fixture");
    }
    return { project, env: localEnv(home, path.join(workspace, "node_modules", ".bin")) };
}

export async function observeCheck(
    check: Command & { failure?: string; success?: string }, cwd: string, env: NodeJS.ProcessEnv,
    command = { executable: check.executable, args: check.args }, signal?: AbortSignal,
): Promise<Observation> {
    const started = performance.now();
    const duration = () => Math.round(performance.now() - started);
    try {
        const { stdout, stderr } = await exec(command.executable, command.args, {
            cwd, env, signal, timeout: check.timeoutMs, maxBuffer: 256 * 1024, killSignal: "SIGKILL",
        });
        const status = !check.success || (stdout + "\n" + stderr).includes(check.success) ? "passed" : "incomplete";
        return { id: check.id, status, matchedFailure: null, durationMs: duration() };
    } catch (error) {
        const result = error as { code?: number | string; signal?: string; killed?: boolean; stderr?: string; stdout?: string };
        // Docker reserves 125–127 for errors starting the target process.
        if (typeof result.code !== "number" || result.killed || result.signal ||
            result.code === 126 || result.code === 127 ||
            command.executable === "docker" && (result.code === 125 || result.code >= 128))
            return { id: check.id, status: result.code === "ENOENT" || result.code === 126 || result.code === 127 ? "unavailable" : "incomplete",
                matchedFailure: null, durationMs: duration() };
        const output = (result.stderr ?? "") + "\n" + (result.stdout ?? "");
        return { id: check.id, status: "failed",
            matchedFailure: check.failure ? output.includes(check.failure) : null, durationMs: duration() };
    }
}
