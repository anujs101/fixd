import env from "../../../checkers/env/plugin.js";
import manifest from "../../../checkers/package-json/plugin.js";
import dependencies from "../../../checkers/dependencies/plugin.js";
import docker from "../../../checkers/docker/plugin.js";
import { info, printHeader, warn } from "../display.js";
import { projectFile } from "../project-path.js";

const checks = [
    { plugin: env, files: [".env", ".env.example", "prisma/schema.prisma"] },
    { plugin: manifest, files: ["package.json"] },
    { plugin: dependencies, files: ["package.json"] },
    { plugin: docker, files: ["Dockerfile"] },
];

export async function runReadOnlyPlan(root: string): Promise<void> {
    printHeader("plan");
    info("Inspecting project files. External tools and model calls are disabled in this mode.");
    for (const { plugin, files } of checks) {
        try {
            for (const file of files) projectFile(root, file, true);
            const result = await plugin.check(root);
            for (const problem of [...result.errors, ...result.warnings]) {
                warn(`[${plugin.id}] ${problem.message}`);
            }
            if (result.skipped) info(`[${plugin.id}] skipped: ${result.skipReason ?? "not applicable"}`);
        } catch {
            warn(`[${plugin.id}] unavailable: a path is inaccessible or unsupported`);
        }
    }
    info("Compiler, Prisma CLI, repository commands and generated fixes require an interactive doctor session.");
}
