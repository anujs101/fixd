import { formatSemanticFailureOutput, runSemanticChecks } from "../semantic-checks.js";
import { sessionStopReason } from "../session-budget.js";
import { loadJournal } from "../file-journal.js";
import { runUndo } from "../../undo.js";
import { rememberVerifiedRepair } from "../verified-memory.js";
import { createHash } from "node:crypto";
import { compareChecks, normalizeChecks, type CheckRun } from "../verification.js";
import { runDiagnostics } from "../diagnostics.js";
import { runPluginChecks } from "./verify.js";
import { readProjectText } from "../project-path.js";
// ─── Phase 5: Repository-Driven Repair Loop ─────────────────────────────────
// Iterative fix+verify. Every iteration starts from current filesystem state.
// Stops when checkers pass or max iterations reached.

import chalk from "chalk";
import fs from "node:fs";
import path from "node:path";
import { spin, info, success, warn, section } from "../display.js";
import { discoverStack } from "../discovery.js";
import { filterByStack } from "../checker-loader.js";
import { buildIssueGraph, formatGraphForPrompt } from "../issue-graph.js";
import { sendMessage, setActiveProject } from "../agent.js";
import { patchRepairObservation, proposeAndApply } from "../patcher.js";
import { scanProject } from "../../../src/actions/scanFiles.js";
import { updateFromScan, type ProjectMemory } from "../memory.js";
import type { CheckerPlugin, CheckerResult } from "../checker-types.js";
import type { CheckerPhaseResult } from "./checkers.js";
import type { ScanResult } from "./scan.js";

export async function runRepairLoop(
  projectPath: string,
  checkerPhase: CheckerPhaseResult,
  scanResult: ScanResult,
): Promise<void> {
  const { allPlugins, checkerResults: initialResults, checkerGraph: initialGraph } = checkerPhase;
  let { currentMemory } = checkerPhase;
  let checkerResults = initialResults;
  let checkerGraph = initialGraph;
  let scan = scanResult.scan;



  section("repair loop");
  const MAX_ITERATIONS = 3;
  const attempted = new Set<string>();
  let prevGraphHash = "";
  let stallCount = 0;
  let beforeRepair: CheckRun[] | undefined;
  let patchedFiles: string[] = [];
  let reviewedTransaction: string | undefined;
  let correction: string | undefined;

  for (let iter = 1; iter <= MAX_ITERATIONS; iter++) {
    const stop = sessionStopReason();
    if (stop) { warn(stop); break; }
    const verifySpinner = spin(`repair iteration ${iter}/${MAX_ITERATIONS}...`);

    // Refresh state from filesystem
    try {
      const freshScan = await scanProject(projectPath).catch(() => null);
      if (freshScan) { scan = freshScan; currentMemory = updateFromScan(currentMemory, scan); }
    } catch { /* non-fatal */ }
    try {
      const freshStack = discoverStack(projectPath, beforeRepair ? undefined : checkerPhase.knownStack);
      currentMemory = { ...currentMemory, knownStack: freshStack as any };
    } catch { /* non-fatal */ }

    // Capture repo files
    const repoFiles = new Set<string>();
    (function collect(dir: string, base: string = dir) {
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith(".") || e.name === "node_modules") continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) collect(full, base);
        else repoFiles.add(path.relative(base, full));
      }
    })(projectPath);

    // The initial scan already compiled this state. Recompile after an applied patch.
    const activePlugins = filterByStack(allPlugins, currentMemory.knownStack as any);
    const [freshResults, legacy] = await Promise.all([
      runPluginChecks(projectPath, activePlugins, beforeRepair ? undefined : scanResult.typescriptResult),
      runDiagnostics(projectPath),
    ]);
    const semantic = await runSemanticChecks(projectPath);
    const semanticOutput = formatSemanticFailureOutput(semantic);
    const checks = [...normalizeChecks(projectPath, "plugin", freshResults),
      ...normalizeChecks(projectPath, "legacy", legacy), ...semantic];
    const freshGraph = buildIssueGraph(freshResults, activePlugins);
    verifySpinner.stop();
    if (semanticOutput) info(semanticOutput);

    const remainingErrors = checks.flatMap(check => check.diagnostics).filter(d => d.severity === "error").length;
    const remainingTotal = checks.flatMap(check => check.diagnostics).length;
    const verification = beforeRepair && compareChecks(beforeRepair, checks);
    if (verification) {
      info(`Repair verification: ${verification.outcome} (${verification.resolved.length} resolved, ${verification.introduced.length} introduced)`);
      if (verification.outcome === "FIXED") {
        await rememberVerifiedRepair(projectPath, verification.outcome, verification.resolved, patchedFiles)
          .catch(() => warn("Could not persist verified repair evidence"));
      }
      if (verification.outcome === "REGRESSION" && reviewedTransaction) {
        warn("Verification found a regression. Review whether to restore the last repair batch.");
        await runUndo(projectPath, reviewedTransaction);
      }
      if (verification.outcome === "REGRESSION" || verification.outcome === "INCONCLUSIVE" || verification.outcome === "FIXED") break;
    }
    for (const check of semantic) {
      if (check.status !== "passed") info(`${check.id}: ${check.status} (${check.reason ?? "see configuration"})`);
    }
    if (remainingErrors === 0) break;

    // Loop detection
    const graphHash = JSON.stringify(freshGraph.rootCauses.map(n => n.id).sort());
    if (graphHash === prevGraphHash) {
      stallCount++;
      if (stallCount >= 2) {
        warn("Doctor is no longer making progress.");
        info(`${remainingTotal} issue(s) persist after ${iter} repair attempts.`);
        for (const rc of freshGraph.rootCauses.slice(0, 5)) {
          console.log(`  ${chalk.yellow("●")} [${rc.category}] ${rc.message.slice(0, 100)}`);
        }
        info("Continue in interactive mode to resolve manually.");
        break;
      }
    } else { stallCount = 0; }
    prevGraphHash = graphHash;

    info(`${remainingErrors} error(s), ${remainingTotal - remainingErrors} warning(s) remain`);

    // LLM fix round. Auto-fixable issues are included in the checker report
    // so the LLM can generate patches (which go through proposeAndApply →
    // backupFile → atomicWrite). Direct fix!() calls bypass the backup
    // mechanism and break `fixd undo`.
    if (iter < MAX_ITERATIONS && remainingTotal > 0) {
      const freshReport = formatGraphForPrompt(freshGraph, Object.keys((currentMemory.knownStack as any)?.signals ?? {}).join(", "));
      const fileList = [...repoFiles].sort().slice(0, 30).join("\n");

      // Show current content of error files
      const errorFiles = [...new Set(freshGraph.rootCauses.filter(rc => rc.file).map(rc => rc.file!))].slice(0, 8);
      const fileContents: string[] = [];
      for (const f of errorFiles) {
        let content = readProjectText(projectPath, f);
        if (content !== null) {
          if (f.endsWith(".json") && content.trim().startsWith("{")) {
            try { content = JSON.stringify(JSON.parse(content), null, 2); } catch { /* leave as-is */ }
          }
          fileContents.push(`--- CURRENT CONTENT OF ${f} ---\n${content}\n--- END ${f} ---`);
        }
      }

      const fixPrompt = [
        `FRESH DIAGNOSTIC PASS — ignore any previous conversation.`,
        `The filesystem is authoritative. Trust only this data.`,
        `CURRENT REPOSITORY FILES:`, fileList || "(empty)",
        fileContents.length > 0 ? fileContents.join("\n\n") : "",
        freshReport,
        ...checks.flatMap(check => check.diagnostics.map(d => `[${d.source}/${d.checker}] ${d.message}`)),
        semanticOutput,
        correction,
      ].filter(Boolean).join("\n");

      const { resetSession } = await import("../agent.js");
      resetSession();
      setActiveProject(projectPath);

      const responses = await sendMessage(fixPrompt, "diagnose").catch(error => {
        warn(error instanceof Error ? error.message : "Repair model request failed");
        return null;
      });
      if (!responses) return;
      for (const msg of responses) {
        const clean = (msg.text ?? "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        if (!/<<<(?:WRITE|EDIT)\b/.test(clean)) continue;

        const errorIds = checks.flatMap(check => check.diagnostics.map(diagnostic => diagnostic.id)).sort();
        const signature = createHash("sha256").update(JSON.stringify([clean, errorIds, fileContents])).digest("hex");
        if (attempted.has(signature)) {
          warn("Repair stopped after repeating a proposal against the same observed diagnostics and files.");
          info(`Investigate the remaining ${remainingErrors} blocking diagnostic(s) before retrying.`);
          return;
        }
        attempted.add(signature);

        const results = await proposeAndApply(clean, projectPath, { mode: "approve-set" });
        if (!results.some(result => result.applied)) {
          for (const result of results) warn(`Repair did not apply ${result.path}: ${result.error}`);
          correction = correction ? undefined : patchRepairObservation(results, projectPath);
          if (!correction) return;
          break;
        }
        correction = undefined;
        beforeRepair = checks;
        patchedFiles = results.filter(result => result.applied).map(result => result.path);
        reviewedTransaction = (await loadJournal(projectPath).catch(() => null))?.id;
      }
    }

    checkerResults = freshResults;
    checkerGraph = freshGraph;
  }
}
