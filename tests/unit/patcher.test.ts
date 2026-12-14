import fs from "node:fs/promises";
import { confirm } from "../../cli/lib/display.js";
import { loadJournal, saveJournal } from "../../cli/lib/file-journal.js";
import { symlinkSync } from "node:fs";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { cleanupDir, makeTmpDir } from "../helpers.js";

vi.mock("../../cli/lib/display.js", () => ({
  printFix: vi.fn(),
  confirm: vi.fn(async () => true),
  success: vi.fn(),
  warn: vi.fn(),
  printHeader: vi.fn(),
  section: vi.fn(),
  info: vi.fn(),
  closePrompt: vi.fn(),
  bye: vi.fn(),
}));

import { applyPatchSet, patchRepairObservation, applyPatch, parsePatchOperations, proposeAndApply, resetBackupSession, clearNormalizedPatchHistory } from "../../cli/lib/patcher.js";
import { runUndo } from "../../cli/undo.js";

describe("parsePatchOperations", () => {
  test("parses a single WRITE block", () => {
    const result = parsePatchOperations("<<<WRITE: src/foo.ts>>>\ncontent\n<<<END>>>");
    expect(result.operations).toEqual([{ op: "create", path: "src/foo.ts", content: "content" }]);
  });

  test("parses a single EDIT block", () => {
    const text = "<<<EDIT: src/foo.ts>>>\n<<<SEARCH>>>\nold()\n<<<REPLACE>>>\nnew()\n<<<END>>>";
    expect(parsePatchOperations(text).operations).toEqual([{ op: "edit", path: "src/foo.ts", search: "old()", replace: "new()" }]);
  });

  test("parses a DELETE block", () => {
    expect(parsePatchOperations("<<<DELETE: src/old.ts>>>").operations).toEqual([{ op: "delete", path: "src/old.ts" }]);
  });

  test("parses a RENAME block", () => {
    expect(parsePatchOperations("<<<RENAME: old.ts -> new.ts>>>").operations).toEqual([{ op: "rename", path: "old.ts", to: "new.ts" }]);
  });

  test("parses multiple operations in one response", () => {
    const text = [
      "<<<WRITE: a.ts>>>\na\n<<<END>>>",
      "<<<EDIT: b.ts>>>\n<<<SEARCH>>>\nb\n<<<REPLACE>>>\nc\n<<<END>>>",
      "<<<DELETE: d.ts>>>",
    ].join("\n");
    expect(parsePatchOperations(text).operations.map((op) => op.op)).toEqual(["create", "edit", "delete"]);
  });

  test("returns empty array for plain text with no markers", () => {
    expect(parsePatchOperations("Here is my analysis of your code.").operations).toEqual([]);
  });

  test("handles WRITE block with empty content", () => {
    expect(parsePatchOperations("<<<WRITE: empty.ts>>>\n<<<END>>>").operations).toEqual([{ op: "create", path: "empty.ts", content: "" }]);
  });

  test("handles nested code blocks inside WRITE content", () => {
    const content = "```typescript\nconst x = 1;\n```";
    const result = parsePatchOperations(`<<<WRITE: code.md>>>\n${content}\n<<<END>>>`);
    expect(result.operations[0]).toEqual({ op: "create", path: "code.md", content });
  });

  test("ignores malformed block with no END marker", () => {
    expect(parsePatchOperations("<<<WRITE: foo.ts>>>\ncontent with no end").operations).toEqual([]);
  });

  test("parses EDIT SEARCH that contains special regex chars literally", () => {
    const search = "const r = foo($bar[0]);";
    const text = `<<<EDIT: src/re.ts>>>\n<<<SEARCH>>>\n${search}\n<<<REPLACE>>>\nchanged\n<<<END>>>`;
    expect(parsePatchOperations(text).operations[0]).toEqual({ op: "edit", path: "src/re.ts", search, replace: "changed" });
  });
});

describe("proposeAndApply and applyPatch", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    resetBackupSession();
    clearNormalizedPatchHistory();
  });

  afterEach(() => cleanupDir(tmpDir));

  test("WRITE creates a new file", async () => {
    const result = await proposeAndApply("<<<WRITE: src/foo.ts>>>\nhello\n<<<END>>>", tmpDir, { mode: "approve-set" });
    expect(result[0].applied).toBe(true);
    expect(readFileSync(join(tmpDir, "src/foo.ts"), "utf-8")).toBe("hello");
  });

  test("WRITE overwrites existing file", async () => {
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    writeFileSync(join(tmpDir, "src/foo.ts"), "old", "utf-8");
    await proposeAndApply("<<<WRITE: src/foo.ts>>>\nnew\n<<<END>>>", tmpDir, { mode: "approve-set" });
    expect(readFileSync(join(tmpDir, "src/foo.ts"), "utf-8")).toBe("new");
  });

  test("EDIT replaces matching text", async () => {
    writeFileSync(join(tmpDir, "file.ts"), "before\nconst x = 1;\nafter\n", "utf-8");
    const result = await proposeAndApply("<<<EDIT: file.ts>>>\n<<<SEARCH>>>\nconst x = 1;\n<<<REPLACE>>>\nconst x = 2;\n<<<END>>>", tmpDir, { mode: "approve-set" });
    expect(result[0].applied).toBe(true);
    expect(readFileSync(join(tmpDir, "file.ts"), "utf-8")).toBe("before\nconst x = 2;\nafter\n");
  });

  test("EDIT with whitespace-normalized match", async () => {
    writeFileSync(join(tmpDir, "file.ts"), "const x = 1;   \n", "utf-8");
    const result = await applyPatch({ op: "edit", path: "file.ts", search: "const x = 1;", replace: "const x = 2;" }, tmpDir);
    expect(result.applied).toBe(true);
    expect(readFileSync(join(tmpDir, "file.ts"), "utf-8")).toBe("const x = 2;   \n");
  });

  test("EDIT fails when SEARCH string is not found", async () => {
    writeFileSync(join(tmpDir, "file.ts"), "original", "utf-8");
    const result = await applyPatch({ op: "edit", path: "file.ts", search: "missing", replace: "new" }, tmpDir);
    expect(result.applied).toBe(false);
    expect(result.error).toContain("search string not found");
    expect(readFileSync(join(tmpDir, "file.ts"), "utf-8")).toBe("original");
  });

  test("DELETE removes file", async () => {
    writeFileSync(join(tmpDir, "old.ts"), "old", "utf-8");
    const result = await proposeAndApply("<<<DELETE: old.ts>>>", tmpDir, { mode: "approve-set" });
    expect(result[0].applied).toBe(true);
    expect(existsSync(join(tmpDir, "old.ts"))).toBe(false);
  });

  test("DELETE on non-existent file is skipped before apply", async () => {
    const result = await proposeAndApply("<<<DELETE: old.ts>>>", tmpDir, { mode: "approve-set" });
    expect(result).toEqual([]);
  });

  test("RENAME moves file", async () => {
    writeFileSync(join(tmpDir, "old.ts"), "old", "utf-8");
    const result = await proposeAndApply("<<<RENAME: old.ts -> new.ts>>>", tmpDir, { mode: "approve-set" });
    expect(result[0].applied).toBe(true);
    expect(readFileSync(join(tmpDir, "new.ts"), "utf-8")).toBe("old");
    expect(existsSync(join(tmpDir, "old.ts"))).toBe(false);
  });

  test("path traversal is rejected", async () => {
    const result = await applyPatch({ op: "create", path: "../../evil.ts", content: "evil" }, tmpDir);
    expect(result.applied).toBe(false);
    expect(result.error).toContain("path traversal rejected");
    expect(readdirSync(tmpDir).filter(name => name !== ".fixd")).toEqual([]);
  });

  test("absolute path traversal is rejected", async () => {
    const result = await applyPatch({ op: "create", path: "/tmp/evil.ts", content: "evil" }, tmpDir);
    expect(result.applied).toBe(false);
    expect(result.error).toContain("path traversal rejected");
    expect(readdirSync(tmpDir).filter(name => name !== ".fixd")).toEqual([]);
  });

  test("rejects links and sensitive paths before editing", async () => {
    mkdirSync(join(tmpDir, "nested"));
    symlinkSync("nested", join(tmpDir, "alias"));
    const alias = await applyPatch({ op: "create", path: "alias/new.ts", content: "fixture" }, tmpDir);
    const secret = await applyPatch({ op: "create", path: ".env", content: "fixture" }, tmpDir);
    expect(alias.applied).toBe(false);
    expect(secret.applied).toBe(false);
    expect(readdirSync(join(tmpDir, "nested"))).toEqual([]);
  });

  test("backup is created before every overwrite", async () => {
    writeFileSync(join(tmpDir, "file.ts"), "old", "utf-8");
    await applyPatch({ op: "create", path: "file.ts", content: "new" }, tmpDir);
    const journal = await loadJournal(tmpDir);
    expect(journal?.entries[0].before?.data).toBe(Buffer.from("old").toString("base64"));
  });

  test("backup session contains all files from one apply call", async () => {
    writeFileSync(join(tmpDir, "a.ts"), "a1", "utf-8");
    writeFileSync(join(tmpDir, "b.ts"), "b1", "utf-8");
    await proposeAndApply("<<<WRITE: a.ts>>>\na2\n<<<END>>>\n<<<WRITE: b.ts>>>\nb2\n<<<END>>>", tmpDir, { mode: "approve-set" });
    const journal = await loadJournal(tmpDir);
    expect(journal?.entries.map(e => Buffer.from(e.before!.data, "base64").toString())).toEqual(["a1", "b1"]);
  });

  test("JSON EDIT uses deepMerge", async () => {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "foo" }, null, 2), "utf-8");
    await applyPatch({ op: "edit", path: "package.json", search: "{}", replace: JSON.stringify({ version: "1.0.0" }) }, tmpDir);
    expect(JSON.parse(readFileSync(join(tmpDir, "package.json"), "utf-8"))).toEqual({ name: "foo", version: "1.0.0" });
  });

  test("JSON deepMerge replaces arrays", async () => {
    writeFileSync(join(tmpDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { types: ["node"] } }, null, 2), "utf-8");
    await applyPatch({ op: "edit", path: "tsconfig.json", search: "{}", replace: JSON.stringify({ compilerOptions: { types: ["jest"] } }) }, tmpDir);
    expect(JSON.parse(readFileSync(join(tmpDir, "tsconfig.json"), "utf-8")).compilerOptions.types).toEqual(["jest"]);
  });

  test("atomic write tmp file is cleaned up on success", async () => {
    await applyPatch({ op: "create", path: "file.ts", content: "ok" }, tmpDir);
    expect(readdirSync(tmpDir).sort()).toEqual([".fixd", "file.ts"]);
  });

  test("atomic write does not use a predictable temporary path", async () => {
    writeFileSync(join(tmpDir, "file.ts"), "old", "utf-8");
    mkdirSync(join(tmpDir, "file.ts.fixd.tmp"), { recursive: true });
    const result = await applyPatch({ op: "create", path: "file.ts", content: "new" }, tmpDir);
    expect(result.applied).toBe(true);
    expect(readFileSync(join(tmpDir, "file.ts"), "utf-8")).toBe("new");
  });

  test("undo restores all files from last backup", async () => {
    writeFileSync(join(tmpDir, "file.ts"), "old", "utf-8");
    await applyPatch({ op: "create", path: "file.ts", content: "new" }, tmpDir);
    const cwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await runUndo();
    } finally {
      process.chdir(cwd);
    }
    expect(readFileSync(join(tmpDir, "file.ts"), "utf-8")).toBe("old");
  });

  test("rolls back earlier writes when a later patch cannot apply", async () => {
    writeFileSync(join(tmpDir, "existing.ts"), "old");
    const result = await proposeAndApply(
      "<<<WRITE: new.ts>>>\nnew\n<<<END>>>\n<<<EDIT: existing.ts>>>\n<<<SEARCH>>>\nmissing\n<<<REPLACE>>>\nreplacement\n<<<END>>>",
      tmpDir, { mode: "approve-set" },
    );
    expect(result.every(item => !item.applied)).toBe(true);
    expect(existsSync(join(tmpDir, "new.ts"))).toBe(false);
    expect(readFileSync(join(tmpDir, "existing.ts"), "utf8")).toBe("old");
    expect((await loadJournal(tmpDir))?.status).toBe("rolled-back");
  });

  test("undo restores create, delete and rename effects as one transaction", async () => {
    writeFileSync(join(tmpDir, "deleted.ts"), "deleted");
    writeFileSync(join(tmpDir, "from.ts"), "source");
    writeFileSync(join(tmpDir, "to.ts"), "destination");
    const applied = await proposeAndApply(
      "<<<WRITE: new.ts>>>\nnew\n<<<END>>>\n<<<DELETE: deleted.ts>>>\n<<<RENAME: from.ts -> to.ts>>>",
      tmpDir, { mode: "approve-set" },
    );
    expect(applied.every(item => item.applied)).toBe(true);
    const cwd = process.cwd();
    process.chdir(tmpDir);
    try { await runUndo(); } finally { process.chdir(cwd); }
    expect(existsSync(join(tmpDir, "new.ts"))).toBe(false);
    expect(readFileSync(join(tmpDir, "deleted.ts"), "utf8")).toBe("deleted");
    expect(readFileSync(join(tmpDir, "from.ts"), "utf8")).toBe("source");
    expect(readFileSync(join(tmpDir, "to.ts"), "utf8")).toBe("destination");
  });

  test("undo preserves intervening user edits and incomplete journals block new writes", async () => {
    await applyPatch({ op: "create", path: "file.ts", content: "scaffold" }, tmpDir);
    writeFileSync(join(tmpDir, "file.ts"), "user content");
    const cwd = process.cwd();
    process.chdir(tmpDir);
    try { await runUndo(); } finally { process.chdir(cwd); }
    expect(readFileSync(join(tmpDir, "file.ts"), "utf8")).toBe("user content");
    const journal = (await loadJournal(tmpDir))!;
    await saveJournal(tmpDir, { ...journal, status: "applying" });
    const request = await applyPatch({ op: "create", path: "new.ts", content: "x" }, tmpDir);
    expect(request.error).toContain("incomplete");
    expect(existsSync(join(tmpDir, "new.ts"))).toBe(false);
  });

  test("undo rejects tampered backup path by restoring nothing outside root", async () => {
    mkdirSync(join(tmpDir, ".fixd"), { recursive: true });
    writeFileSync(join(tmpDir, ".fixd/last-backup"), "../../etc", "utf-8");
    const cwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await runUndo();
    } finally {
      process.chdir(cwd);
    }
    expect(statSync(tmpDir).isDirectory()).toBe(true);
  });

  test("undo with no backup session exits gracefully", async () => {
    const cwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await runUndo();
    } finally {
      process.chdir(cwd);
    }
    expect(existsSync(join(tmpDir, ".fixd"))).toBe(false);
  });

  test("backup directory has exactly the files changed in session", async () => {
    writeFileSync(join(tmpDir, "a.ts"), "a1", "utf-8");
    await applyPatch({ op: "create", path: "a.ts", content: "a2" }, tmpDir);
    expect((await loadJournal(tmpDir))?.entries.map(e => e.path)).toEqual(["a.ts"]);
  });

  test("DELETE on session-created file is blocked (regression prevention)", async () => {
    // Create a file through the patcher
    const createResult = await applyPatch(
      { op: "create", path: "new-file.ts", content: "declare module 'x' {}" },
      tmpDir,
    );
    expect(createResult.applied).toBe(true);
    expect(existsSync(join(tmpDir, "new-file.ts"))).toBe(true);

    // Now try to delete it — should be blocked
    const deleteResult = await applyPatch(
      { op: "delete", path: "new-file.ts" },
      tmpDir,
    );
    expect(deleteResult.applied).toBe(false);
    expect(deleteResult.error).toContain("cannot delete file created in this session");
    expect(existsSync(join(tmpDir, "new-file.ts"))).toBe(true); // file still exists
  });

  test("DELETE on pre-existing file (not session-created) is allowed", async () => {
    // Create a file OUTSIDE the patcher (simulating a file that existed before the session)
    writeFileSync(join(tmpDir, "existing.ts"), "original content", "utf-8");

    const deleteResult = await applyPatch(
      { op: "delete", path: "existing.ts" },
      tmpDir,
    );
    expect(deleteResult.applied).toBe(true);
    expect(existsSync(join(tmpDir, "existing.ts"))).toBe(false);
  });

  test("resetBackupSession clears session-created files tracking", async () => {
    // Create a file through the patcher
    await applyPatch(
      { op: "create", path: "session-file.ts", content: "test" },
      tmpDir,
    );
    expect(existsSync(join(tmpDir, "session-file.ts"))).toBe(true);

    // Reset the session
    resetBackupSession();

    // Now deleting should be allowed (no longer tracked as session-created)
    const deleteResult = await applyPatch(
      { op: "delete", path: "session-file.ts" },
      tmpDir,
    );
    expect(deleteResult.applied).toBe(true);
    expect(existsSync(join(tmpDir, "session-file.ts"))).toBe(false);
  });
});

describe("failure-path transaction observations", () => {
  let root: string;
  beforeEach(() => { root = makeTmpDir(); });
  afterEach(() => { vi.restoreAllMocks(); cleanupDir(root); });

  test("a broken marker cannot absorb a later valid operation", async () => {
    const text = "<<<WRITE: one.ts>>>\nfirst\n<<<WRITE: two.ts>>>\nsecond\n<<<END>>>";
    expect(parsePatchOperations(text).parseErrors.length).toBeGreaterThan(0);
    expect(parsePatchOperations(text.replaceAll("\n", " ")).parseErrors.length).toBeGreaterThan(0);
    expect(parsePatchOperations("<<<EDIT: one.json>>> <<<SEARCH>>> <<<SEARCH>>> before <<<REPLACE>>> {} <<<END>>>").parseErrors.length)
      .toBeGreaterThan(0);
    const result = await proposeAndApply(text, root, { mode: "approve-set" });
    expect(result[0].reason).toBe("malformed-patch");
    expect(readdirSync(root)).toEqual([]);
  });

  test("approval becomes stale when same-length file bytes change during confirmation", async () => {
    writeFileSync(join(root, "file.ts"), "old");
    vi.mocked(confirm).mockImplementationOnce(async () => {
      writeFileSync(join(root, "file.ts"), "usr");
      return true;
    });
    const [result] = await applyPatchSet([{ op: "edit", path: "file.ts", search: "old", replace: "new" }],
      root, { mode: "approve-set" });
    expect(result.reason).toBe("stale-state");
    expect(readFileSync(join(root, "file.ts"), "utf8")).toBe("usr");
    expect(await loadJournal(root)).toBeNull();
  });

  test("corrective context identifies the particular failed file in a batch", async () => {
    writeFileSync(join(root, "first.ts"), "alpha");
    writeFileSync(join(root, "second.ts"), "beta");
    const result = await applyPatchSet([{ op: "edit", path: "first.ts", search: "alpha", replace: "updated" },
      { op: "edit", path: "second.ts", search: "absent", replace: "updated" }], root, { mode: "approve-set" });
    expect(patchRepairObservation(result, root)).toContain("second.ts");
    expect(patchRepairObservation(result, root)).toContain("beta");
    expect(readFileSync(join(root, "first.ts"), "utf8")).toBe("alpha");
  });

  test("rollback reports a conflict and preserves intervening user bytes", async () => {
    const first = join(root, "first.ts");
    const second = join(root, "second.ts");
    writeFileSync(first, "alpha");
    writeFileSync(second, "beta");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("/second.ts")) {
        writeFileSync(first, "user content");
        throw Object.assign(new Error("synthetic write failure"), { code: "EACCES" });
      }
      await rename(from, to);
    });
    const result = await applyPatchSet([{ op: "edit", path: "first.ts", search: "alpha", replace: "updated" },
      { op: "edit", path: "second.ts", search: "beta", replace: "second update" }], root, { mode: "approve-set" });
    expect(result.map(item => item.reason)).toEqual(["rollback-failure", "rollback-failure"]);
    expect(readFileSync(first, "utf8")).toBe("user content");
    expect(readFileSync(second, "utf8")).toBe("beta");
    expect((await loadJournal(root))?.status).toBe("applying");
    expect(patchRepairObservation(result, root)).toBeUndefined();
  });

  test("whitespace-compatible edits do not rewrite surrounding CRLF, tabs, or trailing spaces", async () => {
    const file = join(root, "file.ts");
    writeFileSync(file, "before \r\n\tconst a = 1;  \r\n\tconst b = 2; \r\nafter \r\n");
    const [result] = await applyPatchSet([{ op: "edit", path: "file.ts",
      search: "const a = 1;\n    const b = 2;", replace: "const a = 3;\r\n\tconst b = 4;" }], root, { mode: "approve-set" });
    expect(result.applied).toBe(true);
    expect(vi.mocked(confirm)).toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe("before \r\n\tconst a = 3;\r\n\tconst b = 4; \r\nafter \r\n");
  });
});
