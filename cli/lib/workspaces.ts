import { readdirSync } from "node:fs";
import path from "node:path";
import { projectFile, readProjectText } from "./project-path.js";

const MAX_PACKAGES = 100;

function patterns(root: string): string[] {
    const found: unknown[] = [];
    try {
        const { workspaces } = JSON.parse(readProjectText(root, "package.json") ?? "{}") ?? {};
        found.push(...(Array.isArray(workspaces) ? workspaces : Array.isArray(workspaces?.packages) ? workspaces.packages : []));
    } catch { /* The package checker reports an invalid manifest. */ }
    const pnpm = readProjectText(root, "pnpm-workspace.yaml") ?? "";
    const list = /^packages:[ \t]*(?:#.*)?\r?\n((?:[ \t]*(?:-.*|#.*)?(?:\r?\n|$))+)/m.exec(pnpm)?.[1] ?? "";
    for (const [, entry] of list.matchAll(/^[ \t]*-[ \t]*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s#]+))/gm).map(match => [match[0], match[1] ?? match[2] ?? match[3]]))
        found.push(entry);
    return found.filter((entry): entry is string => typeof entry === "string");
}

function matcher(pattern: string): RegExp {
    const source = pattern.replace(/^\.\//, "").replace(/\/+$/, "").split("/").map(part =>
        part === "**" ? "\0" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, "[^/]*")).join("/");
    return new RegExp(`^${source.replaceAll("\0/", "(?:[^/]+/)*").replaceAll("/\0", "(?:/[^/]+)*").replaceAll("\0", ".*")}$`);
}

/** Directories of the packages a JavaScript workspace declares, relative to the project and never outside it. */
export function workspacePackages(root: string): string[] {
    const declared = patterns(root);
    const included = declared.filter(pattern => !pattern.startsWith("!")).map(matcher);
    const excluded = declared.filter(pattern => pattern.startsWith("!")).map(pattern => matcher(pattern.slice(1)));
    if (!included.length) return [];
    const packages: string[] = [];
    function visit(directory: string, depth: number) {
        let entries;
        try { entries = readdirSync(path.join(root, directory), { withFileTypes: true }); }
        catch { return; }
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))) {
            if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules" || packages.length >= MAX_PACKAGES) continue;
            const child = directory ? `${directory}/${entry.name}` : entry.name;
            if (included.some(pattern => pattern.test(child)) && !excluded.some(pattern => pattern.test(child))) {
                try {
                    projectFile(root, `${child}/package.json`);
                    if (readProjectText(root, `${child}/package.json`) !== null) packages.push(child);
                } catch { /* Linked or reserved directories are not project packages. */ }
            }
            if (depth < 4) visit(child, depth + 1);
        }
    }
    visit("", 1);
    return packages;
}
