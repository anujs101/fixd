import { runSemanticChecks } from "../semantic-checks.js";
import { discoverStack } from "../discovery.js";
import { filterByStack } from "../checker-loader.js";
import { buildIssueGraph } from "../issue-graph.js";
import { runDiagnostics } from "../diagnostics.js";
import { normalizeChecks, type CheckRun } from "../verification.js";
import { updateFromScan, type ProjectMemory } from "../memory.js";
import { scanProject } from "../../../src/actions/scanFiles.js";
import { detectIssues, type DetectedIssue } from "../../../src/actions/fixEnv.js";
import type { CheckerPlugin, CheckerResult } from "../checker-types.js";

export async function runPluginChecks(projectPath: string, plugins: CheckerPlugin[]): Promise<CheckerResult[]> {
    return Promise.all(plugins.map(plugin => plugin.check(projectPath).catch(() => ({
        checker: plugin.id, category: plugin.category, passed: false, skipped: false,
        status: "error" as const, skipReason: "Checker execution failed", errors: [], warnings: [], durationMs: 0,
    }))));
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
    const semantic = await runSemanticChecks(projectPath);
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

export async function verifyAfterFix(projectPath: string, plugins: CheckerPlugin[], memory: ProjectMemory) {
    const observation = await captureVerification(projectPath, plugins);
    return {
        ...observation,
        currentMemory: observation.scan ? updateFromScan(memory, observation.scan) : memory,
    };
}
