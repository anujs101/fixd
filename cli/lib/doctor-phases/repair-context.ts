import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactContext } from "../context-budget.js";
import { projectFile, readProjectText } from "../project-path.js";
import type { CheckRun } from "../verification.js";

const SOURCE = /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|html|css|scss|prisma|env(?:\.(?:example|sample|template))?|py|go|rs|rb)$/i;
const MODULE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".json"];
const MAX_FILES = 10;
const MAX_PROBES = 80;
const MAX_SOURCE_BYTES = 16_000;
const TS_IMPORT_DIAGNOSTICS = new Set(["TS2307", "TS2834", "TS2835", "TS5097", "TS7016"]);

type Candidate = { file: string; origin: string; depth: number; line?: number };
type SourceReference = { specifier: string; relativeToFile: boolean };

function references(text: string): SourceReference[] {
    const syntax = /(?:\b(?:require|import)\s*\(\s*|\b(?:from|import)\s+)["'](\.[^"'\r\n]+)["']|\b(?:readFile|readFileSync)\s*\(\s*["']([^"'\r\n]+)["']/g;
    return Array.from(text.matchAll(syntax), match => ({
        specifier: match[1] ?? match[2],
        relativeToFile: !!match[1],
    })).slice(0, 8);
}

function currentText(file: string, text: string): string {
    if (file.endsWith(".json")) {
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* Preserve invalid JSON for exact SEARCH. */ }
    }
    return redactContext(text)
        .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
        .replace(/(\b[\w-]*(?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
            "$1[REDACTED]");
}

function clip(text: string, bytes: number) {
    if (Buffer.byteLength(text) <= bytes) return text;
    return Buffer.from(text).subarray(0, bytes).toString("utf8").replace(/\ufffd$/, "");
}

function sourceBlock(item: Candidate, text: string, bytes: number): string {
    const content = currentText(item.file, text);
    const provenance = `Source ${item.file} (${item.origin}`;
    const complete = `${provenance})\n--- CURRENT CONTENT OF ${item.file} ---\n${content}\n--- END ${item.file} ---`;
    if (Buffer.byteLength(complete) <= bytes) return complete;
    const lines = content.split("\n");
    const start = Math.min(lines.length - 1, Math.max(0, (item.line ?? 1) - 5));
    const around = lines.slice(start, start + 16).join("\n");
    const prefix = `${provenance}, excerpt from line ${start + 1})\n--- CURRENT EXCERPT OF ${item.file} ---\n`;
    const suffix = `\n--- END ${item.file} ---`;
    const limit = bytes - Buffer.byteLength(prefix + suffix);
    return limit > 64 ? prefix + clip(around, limit) + suffix : "";
}

/** Uses only local evidence from the current check pass. Reading never runs or imports a project module. */
export function collectRepairContext(root: string, checks: CheckRun[]): string[] {
    const candidates = new Map<string, Candidate>();
    const snapshots = new Map<string, string | null>();
    function read(file: string): string | null {
        if (snapshots.has(file)) return snapshots.get(file)!;
        if (snapshots.size >= MAX_PROBES || !SOURCE.test(file)) return null;
        const text = readProjectText(root, file);
        snapshots.set(file, text);
        return text;
    }

    function add(reported: string, origin: string, depth = 0, line?: number) {
        if (candidates.size >= MAX_PROBES) return;
        try {
            const name = reported.startsWith("file://") ? fileURLToPath(reported) : reported;
            const file = path.relative(root, path.resolve(root, name));
            if (!SOURCE.test(file) || candidates.has(file)) return;
            projectFile(root, file);
            candidates.set(file, { file, origin, depth, line });
        } catch { /* Unsafe paths and non-text files are not context. */ }
    }

    function resolveReference(from: Candidate, ref: SourceReference) {
        let base: string;
        try {
            const relative = ref.relativeToFile ? path.resolve(root, path.dirname(from.file), ref.specifier) : path.resolve(root, ref.specifier);
            base = path.relative(root, relative);
            // Directory packages are resolved with guarded reads of their manifest and literal entry.
            projectFile(root, base + (path.extname(base) ? "" : "/package.json"));
        } catch { return; }
        const dependency = `local reference from ${from.file}`;
        const ext = path.extname(base);
        const candidatesToTry = ext === ".js" ? [base, base.slice(0, -3) + ".ts", base.slice(0, -3) + ".tsx"]
            : ext ? [base] : MODULE_EXTENSIONS.map(extension => base + extension);
        const found = candidatesToTry.find(candidate => read(candidate) !== null);
        if (found) { add(found, dependency, from.depth + 1); return; }
        if (!ext && ref.relativeToFile) {
            const manifest = path.join(base, "package.json");
            const content = read(manifest);
            let main: string | undefined;
            if (content !== null) {
                add(manifest, dependency, from.depth + 1);
                try {
                    const parsed = JSON.parse(content);
                    if (typeof parsed?.main === "string" && !path.isAbsolute(parsed.main) &&
                        !parsed.main.split("/").includes("..")) main = path.join(base, parsed.main);
                } catch { /* A malformed manifest can itself be evidence. */ }
            }
            const index = [main, ...MODULE_EXTENSIONS.map(extension => path.join(base, "index" + extension))]
                .find(file => file !== undefined && read(file) !== null);
            if (index) { add(index, dependency, from.depth + 1); return; }
        }

        // An unresolved relative import can implicate a nearby misspelled module. Show only a unique close sibling.
        if (!ref.relativeToFile || (ext && !MODULE_EXTENSIONS.includes(ext))) return;
        try {
            const directory = path.dirname(base);
            projectFile(root, path.join(directory, ".fixd-context-probe"));
            const wanted = path.basename(base, ext);
            const nearby = readdirSync(path.resolve(root, directory), { withFileTypes: true })
                .filter(entry => entry.isFile() && MODULE_EXTENSIONS.includes(path.extname(entry.name)))
                .map(entry => {
                    const stem = path.basename(entry.name, path.extname(entry.name));
                    let prefix = 0;
                    while (prefix < wanted.length && wanted[prefix] === stem[prefix]) prefix++;
                    return { name: entry.name, score: prefix >= 4 ? prefix / Math.max(wanted.length, stem.length) : 0 };
                }).filter(entry => entry.score >= 0.65).sort((a, b) => b.score - a.score);
            if (nearby[0] && nearby[0].score > (nearby[1]?.score ?? 0))
                add(path.join(directory, nearby[0].name), `possible sibling of unresolved import in ${from.file}`, from.depth + 1);
        } catch { /* The import may point at an absent or inaccessible directory. */ }
    }

    const failed = checks.filter(check => check.status === "failed");
    for (const check of failed) for (const diagnostic of check.diagnostics) {
        if (diagnostic.severity === "error" && diagnostic.file)
            add(diagnostic.file, "blocking diagnostic", 0, diagnostic.line);
    }
    const typescript = failed.find(check => check.id === "plugin:typescript");
    const importFailure = typescript?.diagnostics.some(d => d.code && TS_IMPORT_DIAGNOSTICS.has(d.code));
    if (importFailure || typescript?.diagnostics.some(d => !d.file)) add("tsconfig.json", "compiler configuration");
    if (importFailure) add("package.json", "module type");
    for (const check of failed) {
        for (const diagnostic of check.diagnostics) {
            if (diagnostic.severity !== "error") continue;
            for (const match of diagnostic.raw.matchAll(/(?:file:\/\/)?[^\s"'()<>]+?\.(?:[cm]?[jt]sx?|json|html|py|go|rs|rb)(?=[:(]\d|[\s)]|$)/g)) {
                if (match[0].startsWith("node:")) continue;
                const line = /^[:(](\d+)/.exec(diagnostic.raw.slice(match.index + match[0].length));
                if (check.directory && !/^(?:\/|file:)/.test(match[0]))
                    add(path.join(check.directory, match[0]), "diagnostic output", 0, line ? Number(line[1]) : undefined);
                add(match[0], "diagnostic output", 0, line ? Number(line[1]) : undefined);
            }
            for (const [, file, line] of diagnostic.raw.matchAll(/\bFile "([^"\r\n]+\.py)", line (\d+)/g)) {
                add(file, "Python traceback", 0, Number(line));
            }
        }
        for (const arg of check.contextArguments ?? []) {
            const located = (file: string) => check.directory ? path.join(check.directory, file) : file;
            if (/^(?:\.\/)?[\w@./-]+$/.test(arg)) add(located(arg), "approved failing check");
            for (const reference of references(arg)) add(located(reference.specifier), "approved failing check");
        }
    }
    // Configuration can be implicated even when a compiler or manifest parser emits no file location.
    if (failed.some(check => check.id === "plugin:package-json")) add("package.json", "manifest checker");
    if (failed.some(check => check.id === "plugin:env")) add(".env.example", "environment template");

    const blocks: string[] = [];
    let remaining = MAX_SOURCE_BYTES;
    for (const item of candidates.values()) {
        if (blocks.length >= MAX_FILES || remaining < 256) break;
        const content = read(item.file);
        if (content === null) continue;
        const block = sourceBlock(item, content, Math.min(remaining, item.depth === 0 ? 5000 : 3000));
        if (!block) continue;
        blocks.push(block);
        remaining -= Buffer.byteLength(block) + 2;
        if (item.file.endsWith("_test.go")) add(item.file.replace(/_test\.go$/, ".go"), `implementation beside ${item.file}`, item.depth + 1);
        if (item.depth < 2) for (const reference of references(content)) resolveReference(item, reference);
    }
    return blocks;
}
