import { event } from "../session-budget.js";
import { sessionInteraction } from "../session-interaction.js";
import { spin } from "../display.js";
import { projectTests, runSemanticChecks } from "../semantic-checks.js";
import { discoverStack } from "../discovery.js";
import { filterByStack } from "../checker-loader.js";
import { buildIssueGraph } from "../issue-graph.js";
import { runDiagnostics } from "../diagnostics.js";
import { normalizeChecks, type CheckRun } from "../verification.js";
import { scanProject } from "../../../src/actions/scanFiles.js";
import { detectIssues, type DetectedIssue } from "../../../src/actions/fixEnv.js";
import type { CheckerPlugin, CheckerResult } from "../checker-types.js";

export async function runPluginChecks(
    projectPath: string,
    plugins: CheckerPlugin[],
    typescriptResult?: CheckerResult,
): Promise<CheckerResult[]> {
    const results = await Promise.all(plugins.map(async plugin => {
        if (plugin.id === "typescript" && typescriptResult) return typescriptResult;
        return plugin.check(projectPath).catch(() => ({
            checker: plugin.id, category: plugin.category, passed: false, skipped: false,
            status: "error" as const, skipReason: "Checker execution failed", errors: [], warnings: [], durationMs: 0,
        }));
    }));
    if (sessionInteraction()) for (const result of results) event("plugin-check", {
        check: result.checker, status: result.status ?? (result.skipped ? "skipped" : result.passed ? "passed" : "failed"),
        errors: result.errors.length, warnings: result.warnings.length,
    });
    return results;
}

export function scannerCheck(root: string, issues: DetectedIssue[] | null): CheckRun[] {
    const errors = (issues ?? []).map(issue => ({
        code: issue.type, file: issue.file, message: issue.description, raw: issue.description,
        severity: issue.severity === "HIGH" ? "error" as const : "warning" as const,
    }));
    return normalizeChecks(root, "scanner", [{
        checker: "project", passed: issues !== null && !errors.some(e => e.severity === "error"),
        skipped: false, status: issues === null ? "error" : undefined,
        errors: errors.filter(e => e.severity === "error"), warnings: errors.filter(e => e.severity === "warning"),
    }]);
}

export async function captureVerification(projectPath: string, allPlugins: CheckerPlugin[], scannerBaseline?: DetectedIssue[]) {
    const scan = scannerBaseline ? null : await scanProject(projectPath).catch(() => null);
    const issues = scannerBaseline ?? (scan ? detectIssues(scan, projectPath) : null);
    const activePlugins = filterByStack(allPlugins, discoverStack(projectPath));
    const [results, legacy] = await Promise.all([
        runPluginChecks(projectPath, activePlugins),
        runDiagnostics(projectPath),
    ]);
    const spinner = projectTests() === "approved" ? spin("running the project's tests...") : undefined;
    const semantic = await runSemanticChecks(projectPath).finally(() => spinner?.stop());
    return {
        checks: [
            ...scannerCheck(projectPath, issues),
            ...normalizeChecks(projectPath, "plugin", results),
            ...normalizeChecks(projectPath, "legacy", legacy),
            ...semantic,
        ],
        issues: issues ?? [],
        graph: buildIssueGraph(results, activePlugins),
        scan,
    };
}
