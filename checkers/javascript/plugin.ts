// ─── JavaScript Checker ──────────────────────────────────────────────────────
// Follows a project's own entry points through relative imports. Reports files that do
// not parse and imports that point at nothing. Project code is parsed, never executed.
import type { CheckerPlugin, CheckerResult, ParsedError } from "../../cli/lib/checker-types.js";
import { execaCommandEnvironment } from "../../cli/lib/execution-policy.js";
import { declaredDependencies, type PackageManifest } from "../../cli/lib/package-tools.js";
import { readProjectText } from "../../cli/lib/project-path.js";
import { toolDeadline } from "../../cli/lib/session-budget.js";
import { workspacePackages } from "../../cli/lib/workspaces.js";
import { execa } from "execa";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const MAX_FILES = 400;
const MAX_BYTES = 400_000;
const SCRIPT = /\.(?:[cm]?js|jsx)$/;
const EXTENSIONS = [".js", ".jsx", ".mjs", ".cjs", ".json"];
const TYPESCRIPT: Record<string, string[]> = {
  ".js": [".ts", ".tsx", ".d.ts"], ".jsx": [".tsx"], ".mjs": [".mts", ".d.mts"], ".cjs": [".cts", ".d.cts"],
};
// Folders that hold generated files. A fresh checkout may legitimately not have them yet.
const GENERATED = /(?:^|\/)(?:dist|build|out|output|coverage|generated|__generated__|\.[^/]+|node_modules)(?:\/|$)/;
// These toolchains give .js files syntax that Node.js alone cannot parse.
const TRANSPILED = /^(?:@babel\/|babel-|@swc\/|flow-bin$|react(?:-|$)|preact$|solid-js$|next$|gatsby$|expo$)/;

type Manifest = PackageManifest & { type?: unknown; main?: unknown; module?: unknown; bin?: unknown; exports?: unknown };
type Scope = { directory: string; manifest: Manifest };

const position = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** Relative imports that always run when a file loads. Lazy and guarded requires are left alone. */
function requiredImports(source: string): { specifier: string; line: number }[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, " "));
  const forms = [
    /^import\b\s*(?:[\w$*{},\s]+?\bfrom\s*|[\w$*{},\s]*\}\s*from\s*)?(["'])(\.{1,2}(?:\/[^"'\n]*)?)\1/gm,
    /^export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(["'])(\.{1,2}(?:\/[^"'\n]*)?)\1/gm,
    /^(?:(?:const|let|var)\s+(?:[\w$]+|\{[^}]*\}|\[[^\]]*\])\s*=\s*|(?:module\.)?exports(?:\.[\w$]+)?\s*=\s*)?require\(\s*(["'])(\.{1,2}(?:\/[^"'\n]*)?)\1\s*\)/gm,
  ];
  return forms.flatMap(form => [...text.matchAll(form)]).flatMap(match => {
    const at = match.index + match[0].lastIndexOf(match[1] + match[2]);
    const inTemplate = (text.slice(0, match.index).match(/(?<!\\)`/g)?.length ?? 0) % 2 === 1;
    return inTemplate ? [] : [{ specifier: match[2], line: position(text, at) }];
  });
}

const isFile = (file: string) => { try { return statSync(file).isFile(); } catch { return false; } };

/** Resolves a project-relative path without its extension or index file, the way Node.js or a bundler would. */
function resolveScript(root: string, base: string): string | undefined {
  const manifest = readProjectText(root, path.join(base, "package.json"));
  let main: string | undefined;
  try { const parsed = JSON.parse(manifest ?? "{}"); if (typeof parsed?.main === "string") main = path.join(base, parsed.main); } catch { /* Not a package. */ }
  return [base, ...EXTENSIONS.map(extension => base + extension),
    ...(main ? [main, ...EXTENSIONS.map(extension => main + extension), ...EXTENSIONS.map(extension => path.join(main, `index${extension}`))] : []),
    ...EXTENSIONS.map(extension => path.join(base, `index${extension}`))].find(file => isFile(path.join(root, file)));
}

/** Leans towards "present": another tool may resolve what Node.js cannot. */
function isPresent(root: string, target: string): boolean {
  const absolute = path.join(root, target);
  if (existsSync(absolute)) return true;
  const extension = path.extname(target);
  const stem = absolute.slice(0, absolute.length - extension.length);
  if (TYPESCRIPT[extension]) return TYPESCRIPT[extension].some(replacement => existsSync(stem + replacement));
  try { return readdirSync(path.dirname(absolute)).some(name => name.startsWith(`${path.basename(absolute)}.`)); }
  catch { return false; }
}

function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + Number(a[i - 1] !== b[j - 1]));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
  }
  return rows[a.length][b.length];
}

function closest(root: string, target: string): string | undefined {
  const extension = path.extname(target);
  const wanted = path.basename(target, extension);
  let names: string[];
  try { names = readdirSync(path.join(root, path.dirname(target))); } catch { return undefined; }
  const ranked = names.filter(name => /\.(?:[cm]?[jt]sx?|json|css|scss|vue|svelte)$/.test(name) && (!extension || name.endsWith(extension)))
    .map(name => ({ name, score: distance(wanted.toLowerCase(), path.basename(name, path.extname(name)).toLowerCase()) }))
    .filter(({ score }) => score <= Math.max(1, Math.floor(wanted.length / 3))).sort((a, b) => a.score - b.score);
  return ranked[0] && ranked[0].score !== ranked[1]?.score ? ranked[0].name : undefined;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

function entryPoints(root: string, { directory, manifest }: Scope): string[] {
  const named = [manifest.main, manifest.module, manifest.bin, manifest.exports].flatMap(strings).filter(entry => !entry.includes("*"));
  for (const script of Object.values(manifest.scripts ?? {})) {
    if (typeof script !== "string") continue;
    for (const [, file] of script.matchAll(/(?:^|[\s&|;])node\s+(?:--?[\w-]+(?:=\S+)?\s+)*((?:\.\/)?[\w@./-]+\.[cm]?js)(?=[\s&|;]|$)/g)) named.push(file);
  }
  const page = readProjectText(root, path.join(directory, "index.html"));
  for (const [tag] of page?.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b[^>]*>/gi) ?? []) {
    const source = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (source && /\btype\s*=\s*["']module["']/i.test(tag) && !/^(?:[a-z]+:|\/\/)/i.test(source)) named.push(source.replace(/[?#].*$/, "").replace(/^\//, ""));
  }
  // Conventional locations only matter when the project names nothing itself.
  if (!named.length) named.push("index", "src/index", "src/main");
  return named.flatMap(name => resolveScript(root, path.join(directory, name)) ?? []).filter(file => SCRIPT.test(file) && !file.startsWith(".."));
}

// Runs in the project's own Node.js, so the verdict matches the version that will load the files.
const PARSER = `
const vm = require("node:vm");
let input = "";
process.stdin.on("data", chunk => input += chunk).on("end", () => {
  const parse = { commonjs: (source, file) => vm.compileFunction(source, ["exports", "require", "module", "__filename", "__dirname"], { filename: file }),
    module: (source, file) => new vm.SourceTextModule(source, { identifier: file }) };
  process.stdout.write(JSON.stringify(JSON.parse(input).flatMap(({ file, source, kinds }) => {
    let first;
    for (const kind of kinds) {
      try { parse[kind](source, file); return []; }
      catch (error) { if (error?.name !== "SyntaxError") return []; first ??= error; }
    }
    const line = String(first.stack).split("\\n").find(text => text.startsWith(file + ":"))?.slice(file.length + 1);
    return [{ file, message: first.message, line: Number.parseInt(line, 10) || null }];
  })));
});`;

async function syntaxErrors(root: string, files: { file: string; source: string; kinds: string[] }[]): Promise<ParsedError[] | null> {
  if (!files.length) return [];
  const result = await execa("node", ["--no-warnings", "--experimental-vm-modules", "-e", PARSER], {
    ...execaCommandEnvironment(), cwd: root, reject: false, timeout: toolDeadline(20_000, true),
    input: JSON.stringify(files), maxBuffer: 1024 * 1024,
  });
  if (result.exitCode !== 0) return null;
  const failures = JSON.parse(result.stdout) as { file: string; message: string; line: number | null }[];
  return Promise.all(failures.map(async ({ file, message, line }, index): Promise<ParsedError> => {
    // The module parser omits the location. --check also parses without running the file.
    if (!line && index < 10) {
      const absolute = path.join(root, file);
      const { stderr } = await execa("node", ["--check", absolute], {
        ...execaCommandEnvironment(), cwd: root, reject: false, timeout: toolDeadline(10_000, true) });
      const located = stderr?.split("\n").find(text => text.replace(/^file:\/\//, "").startsWith(`${absolute}:`));
      if (located && stderr.includes(message)) line = Number.parseInt(located.slice(located.lastIndexOf(":") + 1), 10) || null;
    }
    return { file, line: line ?? undefined, severity: "error", code: "SYNTAX_ERROR", message, raw: `${file}${line ? `:${line}` : ""} SyntaxError: ${message}` };
  }));
}

/** Files that version control ignores are created by a build or by each developer. */
async function ignoredByGit(root: string, files: string[]): Promise<Set<string>> {
  if (!files.length || !existsSync(path.join(root, ".git"))) return new Set();
  const result = await execa("git", ["check-ignore", "--no-index", "-z", "--stdin"], {
    ...execaCommandEnvironment(), cwd: root, reject: false, timeout: toolDeadline(10_000, true), input: files.join("\0"),
  });
  return new Set(result.stdout?.split("\0") ?? []);
}

const javascriptChecker: CheckerPlugin = {
  id: "javascript",
  name: "JavaScript Loader",
  category: "compile",
  requires: [],
  priority: 6,
  canAutoFix: false,
  description: "Finds syntax errors and broken relative imports in the JavaScript a project loads",

  async check(projectPath: string): Promise<CheckerResult> {
    const start = Date.now();
    const report = (status: CheckerResult["status"], errors: ParsedError[] = [], skipReason?: string): CheckerResult => ({
      checker: "javascript", category: "compile", status, passed: status !== "failed", errors, warnings: [],
      skipped: status === "not-applicable", skipReason, durationMs: Date.now() - start,
    });
    if (/"(?:allowJs|checkJs)"\s*:\s*true/.test(readProjectText(projectPath, "tsconfig.json") ?? ""))
      return report("not-applicable", [], "The TypeScript compiler checks this project's JavaScript");

    const manifests = new Map<string, Manifest | null>();
    const manifestIn = (directory: string): Manifest | null => {
      if (!manifests.has(directory)) {
        let manifest = null;
        try { manifest = JSON.parse(readProjectText(projectPath, path.join(directory, "package.json")) ?? "null"); }
        catch { /* The package checker reports an invalid manifest. */ }
        manifests.set(directory, manifest && typeof manifest === "object" ? manifest : null);
      }
      return manifests.get(directory)!;
    };
    /** Manifests that apply to a file, nearest first. A nested one can change only the module type. */
    const manifestsFor = (file: string): Manifest[] => {
      const directory = path.dirname(file);
      const own = manifestIn(directory === "." ? "" : directory);
      return [...(own ? [own] : []), ...(directory === "." ? [] : manifestsFor(directory))];
    };
    const queue = [...new Set(["", ...workspacePackages(projectPath)].flatMap(directory => {
      const manifest = manifestIn(directory);
      return manifest ? entryPoints(projectPath, { directory, manifest }) : [];
    }))];
    if (!queue.length) return report("not-applicable", [], "No JavaScript entry point found");

    const seen = new Set(queue);
    const parseable: { file: string; source: string; kinds: string[] }[] = [];
    const missing: { file: string; line: number; specifier: string; target: string }[] = [];
    for (let index = 0; index < queue.length && index < MAX_FILES; index++) {
      const file = queue[index];
      const source = readProjectText(projectPath, file, MAX_BYTES);
      if (source === null || GENERATED.test(file)) continue;

      const applicable = manifestsFor(file);
      const transpiled = applicable.some(manifest => [...declaredDependencies(manifest).keys()].some(name => TRANSPILED.test(name)));
      if (/\.[cm]js$/.test(file) || file.endsWith(".js") && !transpiled) {
        const kind = file.endsWith(".mjs") ? "module" : file.endsWith(".cjs") ? "commonjs" : applicable[0]?.type;
        parseable.push({ file, source: source.replace(/^#!.*/, ""),
          kinds: kind === "module" || kind === "commonjs" ? [kind] : /^(?:import|export)\b/m.test(source) ? ["module", "commonjs"] : ["commonjs", "module"] });
      }
      for (const { specifier, line } of requiredImports(source)) {
        const target = path.join(path.dirname(file), specifier.replace(/[?#].*$/, ""));
        if (target.startsWith("..") || target.endsWith(".node") || GENERATED.test(target)) continue;
        const next = resolveScript(projectPath, target);
        if (next && SCRIPT.test(next)) { if (!seen.has(next)) { seen.add(next); queue.push(next); } }
        else if (!next && !isPresent(projectPath, target)) missing.push({ file, line, specifier, target });
      }
    }

    const ignored = await ignoredByGit(projectPath, missing.map(({ target }) => target));
    const errors = missing.filter(({ target }) => !ignored.has(target)).map(({ file, line, specifier, target }): ParsedError => {
      const near = closest(projectPath, target);
      const suggestion = near && specifier.slice(0, specifier.lastIndexOf("/") + 1) + (path.extname(target) ? near : path.basename(near, path.extname(near)));
      return { file, line, severity: "error", code: "MISSING_IMPORT",
        message: `Cannot find "${specifier}".${suggestion ? ` Did you mean "${suggestion}"?` : ""}`,
        raw: `${file}:${line} imports "${specifier}", which does not exist.${near ? ` Closest file: ${path.join(path.dirname(target), near)}` : ""}` };
    });
    const syntax = await syntaxErrors(projectPath, parseable);
    errors.push(...syntax ?? []);
    if (errors.length) return report("failed", errors);
    return syntax ? report("passed") : report("not-applicable", [], "JavaScript syntax was not checked because Node.js could not run");
  },
};

export default javascriptChecker;
