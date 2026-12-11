import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

export interface PackageManifest {
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
}

// Keep package names separate from import subpaths and dependency ranges.
const PACKAGE_NAME = "(?:@[\\w-][\\w.-]*/)?[\\w-][\\w.-]*";
const packageImport = new RegExp(`^(${PACKAGE_NAME})(?:/[^\\s]+)?$`);
const npmAlias = new RegExp(`^npm:(${PACKAGE_NAME})(?:@\\S+)?$`);
const workspaceAlias = new RegExp(`^workspace:(${PACKAGE_NAME})@\\S+$`);

export function declaredDependencies(manifest?: PackageManifest | null): Map<string, string> {
  return new Map(Object.entries({
    ...manifest?.peerDependencies, ...manifest?.dependencies,
    ...manifest?.devDependencies, ...manifest?.optionalDependencies,
  }).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

export function dependencyTargets(dependencies: Map<string, string>): Set<string> {
  const names = new Set<string>();
  for (const [name, spec] of dependencies) {
    const alias = npmAlias.exec(spec) ?? workspaceAlias.exec(spec);
    names.add(alias?.[1] ?? name);
  }
  return names;
}

/** Resolve the package name for a registry @types lookup, where the install hint would work. */
export function registryPackageForImport(specifier: string, dependencies: Map<string, string>): string | undefined {
  const name = packageImport.exec(specifier)?.[1];
  if (!name || isBuiltin(specifier) || isBuiltin(name)) return undefined;
  const spec = dependencies.get(name);
  if (!spec) return name;
  const alias = npmAlias.exec(spec);
  if (alias) return alias[1] === name ? name : undefined;
  // Local sources, workspace links and alternate protocols need their own declarations.
  return /[:/\\]|^\./.test(spec) ? undefined : name;
}

const scriptTools = new Set(["prisma", "vite"]);
const separators = new Set(["&&", "||", "&", "|", ";", "\n"]);
const assignments = /^[A-Za-z_]\w*=/;
const redirects = /^\d*(?:>>?|<)&?$/;

function commandTool(words: string[]): string | undefined {
  let index = 0;
  while (assignments.test(words[index] ?? "")) index++;
  if (words[index] === "env" || words[index] === "cross-env") {
    index++;
    while (assignments.test(words[index] ?? "")) index++;
  }
  const executable = words[index];
  if (executable === "npx" || (["npm", "pnpm", "yarn"].includes(executable) && words[index + 1] === "exec")) {
    index += executable === "npx" ? 1 : 2;
    while (["--no", "--no-install"].includes(words[index])) index++;
    if (words[index] === "--") index++;
  }

  const command = words[index]?.replace(/^(["'])(.*)\1$/, "$2")
    .replace(/^(?:\.\/)?node_modules\/\.bin\//, "").replace(/\.cmd$/, "");
  return command && scriptTools.has(command) ? command : undefined;
}

/** Identify supported executables in simple shell commands without expanding or running scripts. */
export function toolsInScript(script: string): Set<string> {
  // Keep quoted arguments and escaped delimiters together. Nested shell and heredocs are opaque.
  const tokens = script.match(/#[^\n]*|&&|\|\||<<|\d*(?:>>?|<)&?|[;&|\n()`]|(?:'[^']*'|"(?:\\.|[^"\\])*"|\\[^\n]|[^\s;&|<>()'"`\\])+|[^ \t\r]/g) ?? [];
  const tools = new Set<string>();
  let words: string[] = [];
  let redirectTarget = false;
  for (const token of [...tokens, "\n"]) {
    if (["(", ")", "`", "<<", "'", '"', "\\"].includes(token)) return new Set();
    if (token.startsWith("#")) continue;
    if (separators.has(token)) {
      const tool = commandTool(words);
      if (tool) tools.add(tool);
      words = [];
      redirectTarget = false;
    } else if (redirectTarget) {
      redirectTarget = false;
    } else if (redirects.test(token)) {
      redirectTarget = true;
    } else {
      words.push(token);
    }
  }
  return tools;
}

export function hasInstalledScriptTool(projectPath: string, tool: string): boolean {
  let dir = path.resolve(projectPath);
  while (true) {
    const bin = path.join(dir, "node_modules", ".bin", tool);
    if (existsSync(bin) || process.platform === "win32" && existsSync(bin + ".cmd")) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}
