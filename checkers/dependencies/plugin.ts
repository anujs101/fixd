// ─── Dependencies Checker ────────────────────────────────────────────────────
import type { CheckerPlugin, CheckerResult, ParsedError } from "../../cli/lib/checker-types.js";
import { declaredDependencies, dependencyTargets, hasInstalledScriptTool, toolsInScript, type PackageManifest } from "../../cli/lib/package-tools.js";
import fs from "node:fs";
import path from "node:path";

const depsChecker: CheckerPlugin = {
  id: "dependencies",
  name: "Dependency Validator",
  category: "deps",
  requires: [],   // always runs if package.json exists
  priority: 10,
  canAutoFix: false,
  description: "Checks lockfile consistency and missing dependencies",

  async check(projectPath: string): Promise<CheckerResult> {
    const start = Date.now();
    const errors: ParsedError[] = [];
    const warnings: ParsedError[] = [];

    const pkgPath = path.join(projectPath, "package.json");
    if (!fs.existsSync(pkgPath)) {
      return {
        checker: "dependencies", category: "deps", passed: true,
        errors: [], warnings: [], skipped: true,
        status: "not-applicable", skipReason: "No package.json found", durationMs: Date.now() - start,
      };
    }

    let pkg: PackageManifest | null;
    try { pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")); }
    catch {
      errors.push({ file: "package.json", severity: "error", code: "INVALID_JSON", message: "package.json is not valid JSON", raw: "INVALID_JSON" });
      return { checker: "dependencies", category: "deps", passed: false, errors, warnings, skipped: false, durationMs: Date.now() - start };
    }

    // Check lockfile exists
    const lockfiles = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];
    const hasLockfile = lockfiles.some(f => fs.existsSync(path.join(projectPath, f)));
    if (!hasLockfile) {
      warnings.push({
        file: "package.json", severity: "warning", code: "NO_LOCKFILE",
        message: "No lockfile found. Run install to generate one.", raw: "NO_LOCKFILE",
      });
    }

    // Check scripts reference available tools
    const dependencies = declaredDependencies(pkg);
    const targets = dependencyTargets(dependencies);
    for (const [name, script] of Object.entries(pkg?.scripts ?? {})) {
      if (typeof script !== "string") continue;
      for (const tool of toolsInScript(script)) {
        if (dependencies.has(tool) || targets.has(tool) || hasInstalledScriptTool(projectPath, tool)) continue;
        errors.push({
          file: "package.json", severity: "error", code: "MISSING_DEP",
          message: `Script "${name}" uses ${tool} but it's not in dependencies`, raw: `MISSING_DEP: ${tool}`,
        });
      }
    }

    return {
      checker: "dependencies", category: "deps",
      passed: errors.length === 0,
      errors, warnings, skipped: false, durationMs: Date.now() - start,
    };
  },
};

export default depsChecker;
