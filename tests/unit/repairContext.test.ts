import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { collectRepairContext } from "../../cli/lib/doctor-phases/repair-context.js";
import type { CheckRun, Diagnostic } from "../../cli/lib/verification.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "fixd-repair-context-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function put(file: string, text: string) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), text);
}

function check(diagnostics: Partial<Diagnostic>[], args?: string[]): CheckRun {
    return {
        id: "fixture", status: "failed", contextArguments: args,
        diagnostics: diagnostics.map((d, index) => ({
            id: String(index), source: "semantic", checker: "fixture", status: "failed", raw: "", message: "fixture failure",
            severity: "error", ...d,
        })),
    };
}

test("reads blocking files ahead of unrelated warnings and follows a uniquely close sibling for a missing module", async () => {
    await put("lib/caller.ts", 'import { normalize } from "./normalizer.ts";');
    await put("lib/normalize.ts", "export const normalize = String;");
    await put("lib/unused.ts", "export const unused = true;");
    const blocks = collectRepairContext(root, [check([
        { severity: "warning", file: "lib/unused.ts" }, { file: "lib/caller.ts", line: 1, source: "plugin" },
    ])]);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain("CURRENT CONTENT OF lib/caller.ts");
    expect(blocks[1]).toContain("possible sibling of unresolved import");
    expect(blocks[1]).toContain("CURRENT CONTENT OF lib/normalize.ts");
});

test("follows approved check inputs and local references using fresh snapshots without reading restricted files", async () => {
    await put("tests/smoke.cjs", "require('../src/entry.cjs');");
    await put("src/entry.cjs", "require('./settings.cjs'); require('../.env'); require('./alias.cjs');");
    await put("src/settings.cjs", 'const secret="test-credential"; exports.mode="initial";');
    await put(".env", "PRIVATE_VALUE=hidden-value");
    await put("raw.cjs", "hidden-alias-target");
    await symlink("../raw.cjs", join(root, "src/alias.cjs"));
    const checks = [check([{}], ["--test", "tests/smoke.cjs"])];
    const first = collectRepairContext(root, checks).join("\n");
    expect(first).toContain("CURRENT CONTENT OF src/settings.cjs");
    expect(first).toContain('exports.mode="initial"');
    expect(first).not.toMatch(/test-credential|hidden-value|hidden-alias-target/);
    await put("src/settings.cjs", "exports.mode='updated';");
    const second = collectRepairContext(root, checks).join("\n");
    expect(second).toContain("exports.mode='updated'");
    expect(second).not.toContain('mode="initial"');
});

test("uses a bounded excerpt around the diagnostic when a full file cannot fit", async () => {
    await put("large.ts", Array.from({length: 300}, (_, i) => "// " + `line ${i + 1} `.padEnd(80, "a")).join("\n"));
    const [block] = collectRepairContext(root, [check([{ file: "large.ts", line: 240, source: "legacy" }])]);
    expect(block).toContain("CURRENT EXCERPT OF large.ts");
    expect(block).toContain("line 240");
    expect(block).not.toContain("line 1 ");
    expect(Buffer.byteLength(block)).toBeLessThanOrEqual(5000);
});

test("includes a public environment template for missing variables without exposing private values", async () => {
    await put(".env.example", "SHIPMENT_REGION=\n");
    await put(".env", "SHIPMENT_REGION=private-fixture-value\n");
    const failed = { ...check([{ file: ".env", source: "plugin", checker: "env" }]), id: "plugin:env" };
    const blocks = collectRepairContext(root, [failed]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toContain("CURRENT CONTENT OF .env.example");
    expect(blocks[0]).not.toContain("private-fixture-value");
});
