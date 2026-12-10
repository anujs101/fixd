import { expect, test } from "vitest";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { makeTmpDir, cleanupDir } from "../helpers.js";
import { normalizeChecks } from "../../cli/lib/verification.js";
import { rememberVerifiedRepair, verifiedRepairContext } from "../../cli/lib/verified-memory.js";

test("failed checks never prime repair memory and changed dependencies invalidate verified evidence", async () => {
    const root = makeTmpDir();
    try {
        const resolved = normalizeChecks(root, "plugin", [{
            checker: "fixture", passed: false, skipped: false, warnings: [],
            errors: [{ severity: "error", message: "missing fixture", raw: "missing fixture" }],
        }])[0].diagnostics;
        await rememberVerifiedRepair(root, "INCONCLUSIVE", resolved, ["config.ts"]);
        expect(await verifiedRepairContext(root)).toBe("");
        await rememberVerifiedRepair(root, "FIXED", resolved, ["config.ts"]);
        expect(await verifiedRepairContext(root)).toContain("config.ts");
        writeFileSync(path.join(root, "package.json"), "{}");
        expect(await verifiedRepairContext(root)).toBe("");
    } finally {
        cleanupDir(root);
    }
});
