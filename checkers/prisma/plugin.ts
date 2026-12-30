import { toolDeadline } from "../../cli/lib/session-budget.js";
import { execaCommandEnvironment } from "../../cli/lib/execution-policy.js";
import { redactContext } from "../../cli/lib/context-budget.js";
// ─── Prisma Checker ──────────────────────────────────────────────────────────
import type { CheckerPlugin, CheckerResult, ParsedError } from "../../cli/lib/checker-types.js";
import { execa } from "execa";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";

const prismaChecker: CheckerPlugin = {
  id: "prisma",
  name: "Prisma Validator",
  category: "schema",
  requires: ["Prisma"],
  priority: 15,
  canAutoFix: false,
  description: "Runs prisma validate",

  async check(projectPath: string): Promise<CheckerResult> {
    const start = Date.now();
    const errors: ParsedError[] = [];
    const warnings: ParsedError[] = [];
    let skipped = false;
    let skipReason = "";
    let failedToRun = false;

    const schemaPath = path.join(projectPath, "prisma", "schema.prisma");
    if (!fs.existsSync(schemaPath)) {
      return {
        checker: "prisma", category: "schema", passed: true,
        errors: [], warnings: [], skipped: true,
        status: process.env.FIXD_REPLAY_PRISMA_V1 === "1" ? "skipped" : "not-applicable",
        skipReason: "No prisma/schema.prisma found", durationMs: Date.now() - start,
      };
    }

    // Check for pooled connection without directUrl (migrated from fixEnv.ts)
    const schema = fs.readFileSync(schemaPath, "utf-8");
    if (schema.includes("url") && !schema.includes("directUrl")) {
      const urlMatch = schema.match(/url\s*=\s*env\(["']([^"']+)["']\)/);
      if (urlMatch) {
        const envKey = urlMatch[1];
        const envPath = path.join(projectPath, ".env");
        let urlValue = "";
        if (fs.existsSync(envPath)) {
          const envRaw = fs.readFileSync(envPath, "utf-8");
          const match = envRaw.match(new RegExp(`^${envKey}=(.+)$`, "m"));
          if (match) urlValue = match[1].trim();
        }
        // Neon/Supabase pooled URLs have pooler subdomain or port 6543
        if (urlValue.includes("pooler.") || urlValue.includes("-pooler.") || urlValue.includes(":6543")) {
          warnings.push({
            file: "prisma/schema.prisma", severity: "warning",
            code: "PRISMA_POOLED_WITHOUT_DIRECT_URL",
            message: "DATABASE_URL uses a pooled connection but no directUrl is set. Migrations will fail.",
            raw: "PRISMA_POOLED_WITHOUT_DIRECT_URL",
          });
        }
      }
    }

    // Find prisma CLI
    const localPrisma = path.join(projectPath, "node_modules", ".bin", "prisma");
    const prismaBin = fs.existsSync(localPrisma) ? localPrisma : "prisma";

    // prisma validate
    try {
      const { stdout, stderr, exitCode } = await execa(prismaBin, ["validate"], {
        ...execaCommandEnvironment(),
        cwd: projectPath, reject: false, timeout: toolDeadline(30_000, true),
      });
      if (exitCode !== 0) {
        const output = redactContext(stripVTControlCharacters(`${stderr ?? ""}\n${stdout ?? ""}`));
        const code = /^Error code: (P\d+)/m.exec(output)?.[1] ?? "PRISMA_VALIDATE_FAILED";
        const findings = output.matchAll(/^error:[ \t]*([^\r\n]+)(?:\r?\n[ \t]*-->[ \t]*(.+?):(\d+)(?::(\d+))?[ \t]*$)?/gm);
        for (const [, message, file, line, col] of findings) {
          errors.push({ file: file ?? "prisma/schema.prisma", line: line ? Number(line) : undefined,
            col: col ? Number(col) : undefined, severity: "error", code, message: message.trim(), raw: message.trim() });
        }
        if (!errors.length) {
          failedToRun = true;
          skipReason = output.trim().slice(0, 400) || "Prisma validation did not complete";
        }
      }
    } catch (err: any) {
      skipped = true;
      skipReason = `prisma CLI not found (run: npm install prisma)`;
    }

    return {
      checker: "prisma", category: "schema",
      passed: !failedToRun && !skipped && errors.length === 0,
      status: skipped ? "unavailable" : failedToRun ? "error" : errors.length ? "failed" : "passed",
      errors, warnings, skipped, skipReason, durationMs: Date.now() - start,
    };
  },
};

export default prismaChecker;
