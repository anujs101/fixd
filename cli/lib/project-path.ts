import { sessionInteraction } from "./session-interaction.js";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

const reserved = new Set([".git", ".fixd", ".ssh", ".aws", ".npmrc", ".fixd-checks.json", ".netrc", "node_modules"]);
const sampleEnv = /^\.env\.(example|sample|template)$/i;

/** Validate an existing path chain, or the existing prefix of a new path. */
export function projectFile(root: string, requested: string, metadata = false): string {
    const components = requested.split("/");
    if (!requested || path.isAbsolute(requested) || requested.includes("\\") ||
        /[\x00-\x1f\x7f]/.test(requested) ||
        components.some(part => !part || part === "." || part === "..")) {
        throw new Error("path traversal rejected: use a project-relative file path");
    }
    if (!metadata && components.some(part => {
        const lower = part.toLowerCase();
        return reserved.has(lower) || (/^\.env(?:\.|$)/i.test(part) && !sampleEnv.test(part)) ||
            /\.(pem|key|p12|pfx)$/i.test(part);
    })) throw new Error("Sensitive project path requires a manual change");

    const canonicalRoot = realpathSync(root);
    let absolute = canonicalRoot;
    for (const [index, part] of components.entries()) {
        absolute = path.join(absolute, part);
        try {
            const stat = lstatSync(absolute);
            const last = index === components.length - 1;
            if (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) {
                throw new Error("Project path contains a link or unsupported file type");
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    return absolute;
}

export function readProjectText(root: string, reportedPath: string, maxBytes = 50_000, metadata = false): string | null {
    try {
        const relative = path.isAbsolute(reportedPath)
            ? path.relative(path.resolve(root), reportedPath)
            : reportedPath.replace(/^\.\//, "");
        const file = projectFile(root, relative, metadata);
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > maxBytes || stat.nlink !== 1) return null;
            const content = readFileSync(fd, "utf8");
            if (Buffer.byteLength(content) > maxBytes) return null;
            if (!metadata) sessionInteraction()?.fileRead(relative);
            return content;
        } finally {
            closeSync(fd);
        }
    } catch {
        return null;
    }
}
