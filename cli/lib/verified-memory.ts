import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "./file-journal.js";
import { projectFile, readProjectText } from "./project-path.js";
import type { Diagnostic, VerificationOutcome } from "./verification.js";

interface RepairRecord {
    diagnostic: string;
    dependencySignature: string;
    files: string[];
    verification: "FIXED";
    checkers: string[];
    createdAt: string;
    lastVerifiedAt: string;
}
const FILE = ".fixd/verified-repairs.json";

function dependencies(root: string): string {
    const hash = createHash("sha256");
    for (const name of ["package.json", "package-lock.json", "pnpm-lock.yaml", "bun.lock", "yarn.lock", "tsconfig.json", "prisma/schema.prisma"]) {
        hash.update(JSON.stringify([name, readProjectText(root, name, 2_000_000)]));
    }
    return hash.digest("hex");
}

async function records(root: string): Promise<RepairRecord[]> {
    const file = projectFile(root, FILE, true);
    try {
        if ((await fs.stat(file)).size > 128_000) return [];
        const value: unknown = JSON.parse(await fs.readFile(file, "utf8"));
        return Array.isArray(value) ? value.filter((r): r is RepairRecord =>
            r && typeof r.diagnostic === "string" && typeof r.dependencySignature === "string" &&
            r.verification === "FIXED" && Array.isArray(r.files) && r.files.every((f: unknown) => typeof f === "string") &&
            Array.isArray(r.checkers) && r.checkers.every((c: unknown) => typeof c === "string") &&
            typeof r.createdAt === "string" && typeof r.lastVerifiedAt === "string").slice(-30) : [];
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return [];
    }
}

export async function rememberVerifiedRepair(root: string, outcome: VerificationOutcome, resolved: Diagnostic[], files: string[]) {
    if (outcome !== "FIXED" || !resolved.length || !files.length) return;
    const latest = new Date().toISOString();
    const diagnostic = createHash("sha256").update(JSON.stringify(resolved.map(item => item.id).sort())).digest("hex");
    const dependencySignature = dependencies(root);
    const previous = await records(root);
    const match = previous.find(item => item.diagnostic === diagnostic && item.dependencySignature === dependencySignature);
    const updated: RepairRecord = {
        diagnostic, dependencySignature, files: [...new Set(files)].slice(0, 20),
        verification: "FIXED", checkers: [...new Set(resolved.map(item => `${item.source}:${item.checker}`))],
        createdAt: match?.createdAt ?? latest, lastVerifiedAt: latest,
    };
    const file = projectFile(root, FILE, true);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await replaceFile(projectFile(root, FILE, true),
        JSON.stringify([...previous.filter(item => item !== match), updated].slice(-30)), 0o600);
}

export async function verifiedRepairContext(root: string): Promise<string> {
    try {
        const signature = dependencies(root);
        const current = (await records(root)).filter(item => item.dependencySignature === signature).slice(-5);
        if (!current.length) return "";
        return "Historical checker-verified repairs under a matching dependency signature. Recheck all current evidence.\n" +
            current.map(item => `- Diagnostic ${item.diagnostic.slice(0, 12)}; checks: ${item.checkers.join(", ")}; affected files: ${item.files.join(", ")}`).join("\n");
    } catch {
        return "";
    }
}
