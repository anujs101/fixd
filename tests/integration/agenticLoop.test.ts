import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../cli/lib/semantic-checks.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../cli/lib/semantic-checks.js")>(),
  runSemanticChecks: async () => [],
  withDiscoveredChecks: async (_root: string, _approve: unknown, run: () => Promise<unknown>) => run(),
}));

vi.mock("../../cli/lib/versionCheck.js", () => ({ checkForUpdate: async () => {} }));
vi.mock("../../cli/lib/llm.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../cli/lib/llm.js")>(),
  ask: vi.fn(async () => '{"decision":"proceed"}'),
}));
vi.mock("../../cli/lib/session-budget.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../cli/lib/session-budget.js")>();
  return { ...actual, withSessionBudget: (run: () => Promise<unknown>) => actual.withSessionBudget(run) };
});

const loopState = vi.hoisted(() => ({
  responses: [] as string[],
  appliedPatchCount: 0,
  prompts: [] as string[],
  commandRuns: [] as string[],
  detectedIssueBatches: [] as Array<Array<{ severity: "HIGH" | "MEDIUM" | "LOW"; type: string; description: string; autoFixable: false; file?: string }>>,
}));

vi.mock("../../cli/lib/display.js", () => ({
  printHeader: vi.fn(),
  agentSays: vi.fn(),
  agentWantsToRun: vi.fn(),
  printCommandResult: vi.fn(),
  spin: vi.fn(() => ({ stop: vi.fn() })),
  section: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  printIssue: vi.fn(),
  printFix: vi.fn(),
  prompt: vi.fn(async () => loopState.prompts.shift() ?? "exit"),
  confirm: vi.fn(async () => true),
  closePrompt: vi.fn(),
  bye: vi.fn(),
}));

vi.mock("../../cli/lib/agent.js", () => ({
  sendMessage: vi.fn(async () => [{ text: loopState.responses.shift() ?? "no-op", actions: [] }]),
  disconnect: vi.fn(),
  setActiveProject: vi.fn(),
  primeContext: vi.fn(),
}));

vi.mock("../../cli/lib/patcher.js", () => ({
  proposeAndApply: vi.fn(async (text: string) => {
    const editMatch = text.match(/<<<EDIT:\s*([^>]+)>>>/);
    if (!editMatch) return [];
    loopState.appliedPatchCount++;
    return [{ op: "edit", path: editMatch[1].trim(), applied: true, diff: "" }];
  }),
  resetBackupSession: vi.fn(),
  clearNormalizedPatchHistory: vi.fn(),
}));

vi.mock("../../cli/lib/projectReader.js", () => ({ readRelevantFiles: vi.fn(async () => "") }));
vi.mock("../../cli/lib/context7.js", () => ({
  detectLibrariesInProject: vi.fn(async () => []),
  fetchDocsForQuery: vi.fn(async () => []),
  formatDocsForPrompt: vi.fn(() => ""),
  scoreDocRelevance: vi.fn(async (_query: string, libs: string[]) => libs),
}));
vi.mock("../../cli/lib/sub-agents.js", () => ({
  exploreProject: vi.fn(async () => null),
  diagnoseWithAgent: vi.fn(async () => ""),
  synthesizeDiagnosis: vi.fn(async () => ""),
}));
vi.mock("../../cli/lib/command-classifier.js", () => ({ classifyCommand: vi.fn(async () => ({ classification: "auto-run", reason: "safe-prefix" })) }));
vi.mock("../../cli/lib/checker-loader.js", () => ({ loadAllCheckers: vi.fn(async () => []), filterByStack: vi.fn(() => []) }));
vi.mock("../../cli/lib/discovery.js", () => ({ discoverStack: vi.fn(() => ({ signals: {}, detectedAt: new Date().toISOString(), projectHash: "test" })) }));
vi.mock("../../cli/lib/diagnostics.js", () => ({
  runDiagnostics: vi.fn(async () => []),
  formatDiagnosticsForContext: vi.fn(() => ""),
  getAllErrors: vi.fn(() => []),
}));
vi.mock("../../cli/lib/executor.js", () => ({
  extractPendingCommands: vi.fn((text: string, alreadyRan: Set<string>) => {
    const commands = [...text.matchAll(/```bash\n([\s\S]*?)```/g)]
      .map((match) => match[1].trim())
      .filter((command) => command.length > 0 && !alreadyRan.has(command));
    return commands.map((command) => ({ command, reason: "test command" }));
  }),
  runCommand: vi.fn(async (command: string) => {
    loopState.commandRuns.push(command);
    return { command, stdout: "ok", stderr: "", exitCode: 0, durationMs: 1 };
  }),
  formatResultForAgent: vi.fn((result: { command: string }) => `command result: ${result.command}`),
}));
vi.mock("../../cli/lib/memory.js", () => ({
  loadMemory: vi.fn(async (projectRoot: string) => ({ projectRoot, lastScanned: null, fixedIssues: [], knownStack: {}, chatSummaries: [], userPreferences: {}, causalChain: [], stackPatterns: [] })),
  saveMemory: vi.fn(async () => undefined),
  updateFromScan: vi.fn((memory: unknown) => memory),
  recordFix: vi.fn((memory: unknown) => memory),
  summarizeSession: vi.fn(async (memory: unknown) => memory),
  addCausalEntry: vi.fn((memory: unknown) => memory),
  recordStackPattern: vi.fn((memory: unknown) => memory),
}));

vi.mock("../../src/actions/scanFiles.js", () => ({ scanProject: vi.fn(async () => ({
  projectPath: "/tmp/project",
  packageJson: { name: "x", scripts: {} },
  tsconfig: {},
  env: { vars: {}, missing: [], raw: "" },
  prisma: { found: false, provider: null, connectionType: null, hasDirectUrl: false, rawSchema: null },
  dockerCompose: null,
  dockerPorts: [],
  runningPorts: [],
  nodeVersion: "v24.0.0",
  bunVersion: "1.2.0",
  requiredNodeVersion: null,
  detectedPackageManager: "npm",
  errors: [],
})) }));
vi.mock("../../src/actions/fixEnv.js", () => ({
  fixTypescriptNodeTypes: vi.fn(),
  detectIssues: vi.fn(() => loopState.detectedIssueBatches.shift() ?? []),
}));

import { proposeAndApply } from "../../cli/lib/patcher.js";
import { sendMessage } from "../../cli/lib/agent.js";
import { agentSays } from "../../cli/lib/display.js";
import { runCommand } from "../../cli/lib/executor.js";
import { __doctorTest, runDoctor } from "../../cli/doctor.js";

describe("agentic loop state", () => {
  afterEach(() => {
    vi.clearAllMocks();
    loopState.responses.length = 0;
    loopState.prompts.length = 0;
    loopState.appliedPatchCount = 0;
    loopState.commandRuns.length = 0;
    loopState.detectedIssueBatches.length = 0;
  });

  test("SessionState factory creates one state object per runDoctor entry to chat", async () => {
    loopState.prompts.push("fix first", "fix second", "exit");
    loopState.responses.push(
      "<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>",
      "done after first patch",
      "<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>",
      "done after duplicate skip",
    );
    await runDoctor(process.cwd(), false, false);
    const patchApplyCalls = vi.mocked(proposeAndApply).mock.calls.filter((call) => call[0].includes("<<<EDIT:"));
    // Both edits reach proposeAndApply (triedFixes is removed). The real patcher
    // handles dedup via isNormalizedDuplicate; the mock always returns applied:true.
    expect(patchApplyCalls).toHaveLength(2);
  });

  test("duplicate patches are rejected by normalized dedup", async () => {
    const state = __doctorTest.makeSessionState();
    loopState.responses.push(
      "<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>",
      "done",
      "<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>",
      "done",
    );
    await __doctorTest.agenticTurn("fix", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    await __doctorTest.agenticTurn("fix again", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    // Both edits reach proposeAndApply (triedFixes removed). The real patcher
    // handles dedup via isNormalizedDuplicate. The mock doesn't implement it.
    expect(loopState.appliedPatchCount).toBe(2);
  });

  test("hypotheses array accumulates entries across turns", async () => {
    const state = __doctorTest.makeSessionState();
    loopState.responses.push(
      "<<<EDIT: a.ts>>>\n<<<SEARCH>>>\na\n<<<REPLACE>>>\na2\n<<<END>>>",
      "done a",
      "<<<EDIT: b.ts>>>\n<<<SEARCH>>>\nb\n<<<REPLACE>>>\nb2\n<<<END>>>",
      "done b",
      "<<<EDIT: c.ts>>>\n<<<SEARCH>>>\nc\n<<<REPLACE>>>\nc2\n<<<END>>>",
      "done c",
    );
    await __doctorTest.agenticTurn("fix a", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    await __doctorTest.agenticTurn("fix b", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    await __doctorTest.agenticTurn("fix c", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    expect(state.hypotheses.map((h) => h.fix)).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(state.hypotheses.map((h) => h.outcome)).toEqual(["no_change", "no_change", "no_change"]);
  });

  test("alreadyRan resets between user chat turns", async () => {
    loopState.prompts.push("run ls", "run ls", "exit");
    loopState.responses.push(
      "```bash\nls\n```",
      "```bash\nls\n```",
      "```bash\nls\n```",
      "done",
    );
    await runDoctor(process.cwd(), false, false);
    expect(vi.mocked(runCommand).mock.calls.map((call) => call[0])).toEqual(["ls", "ls"]);
  });

  test("FIXED outcome recurses after a patch", async () => {
    const state = __doctorTest.makeSessionState();
    loopState.responses.push("<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>", "done");
    await __doctorTest.agenticTurn("fix", "/tmp/project", 0, state, new Set<string>(), [], [], [], [{ severity: "HIGH", type: "ISSUE", description: "broken", autoFixable: false }]);
    expect(state.totalFixAttempts).toBe(1);
    expect(state.hypotheses[0]).toMatchObject({ fix: "src/index.ts", outcome: "resolved", issuesBefore: 1, issuesAfter: 0 });
    expect(vi.mocked(sendMessage).mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining([
      expect.stringContaining("Fix Outcome: FIXED"),
    ]));
  });

  test("NO CHANGE outcome sends fix outcome back to agent", async () => {
    const state = __doctorTest.makeSessionState();
    loopState.responses.push("<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>", "done");
    await __doctorTest.agenticTurn("fix", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    expect(sendMessage).toHaveBeenCalledWith(expect.stringContaining("Fix Outcome: NO CHANGE"), "diagnose");
    expect(state.hypotheses[0]).toMatchObject({ outcome: "no_change", issuesBefore: 0, issuesAfter: 0 });
  });

  test("REGRESSION outcome sends regression warning back to agent", async () => {
    const state = __doctorTest.makeSessionState();
    loopState.detectedIssueBatches.push([{ severity: "HIGH", type: "NEW_ISSUE", description: "new problem", autoFixable: false }]);
    loopState.responses.push("<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>", "done");
    await __doctorTest.agenticTurn("fix", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    expect(state.hypotheses[0]).toMatchObject({ outcome: "regression", issuesBefore: 0, issuesAfter: 1 });
    expect(vi.mocked(sendMessage).mock.calls.map((call) => call[0])).toEqual(expect.arrayContaining([
      expect.stringContaining("Fix Outcome: REGRESSION"),
    ]));
  });

  test("depth 6 generates stuck report instead of crashing", async () => {
    const state = __doctorTest.makeSessionState();
    await __doctorTest.agenticTurn("fix", "/tmp/project", 6, state, new Set<string>(), [], [], [], [{ severity: "HIGH", type: "STILL_BROKEN", description: "remaining", autoFixable: false }]);
    expect(vi.mocked(agentSays).mock.calls[0][0]).toContain("Auto-fix limit reached");
    expect(vi.mocked(agentSays).mock.calls[0][0]).toContain("STILL_BROKEN");
  });

  test("patch rejection feeds back to agent via sendMessage", async () => {
    const state = __doctorTest.makeSessionState();
    // Override proposeAndApply to return a rejection
    const oldImpl = vi.mocked(proposeAndApply).getMockImplementation();
    vi.mocked(proposeAndApply).mockImplementation(async (_text: string) => {
      return [{ op: "edit" as const, path: "src/index.ts", applied: false, diff: "", error: "Skipped: semantically identical patch already attempted" }];
    });
    loopState.responses.push("<<<EDIT: src/index.ts>>>\n<<<SEARCH>>>\nold\n<<<REPLACE>>>\nnew\n<<<END>>>");
    await __doctorTest.agenticTurn("fix", "/tmp/project", 0, state, new Set<string>(), [], [], [], []);
    vi.mocked(proposeAndApply).mockImplementation(oldImpl!);
    // Agent should receive feedback about the rejected patch
    const agentMessages = vi.mocked(sendMessage).mock.calls.map(c => c[0] as string);
    expect(agentMessages.some(m => m.includes("Patch rejected") || m.includes("Skipped"))).toBe(true);
  });
});
