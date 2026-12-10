import fs from "node:fs/promises";
import { loadConfig } from "../cli/lib/endpoints.js";
import { prepareMatrix, runMatrix } from "./live-matrix.js";

async function main() {
    const [mode, manifest, consent, report, ...extra] = process.argv.slice(2);
    if (!manifest || extra.length || (mode === "--plan" ? Boolean(consent) : mode !== "--live" || !consent || !report)) {
        throw new Error("Usage: evaluation/live.ts --plan manifest.json | --live manifest.json reviewed-plan-hash output.json");
    }
    if ((await fs.stat(manifest)).size > 32_768) throw new Error("Evaluation manifest is too large");
    const plan = prepareMatrix(JSON.parse(await fs.readFile(manifest, "utf8")), await loadConfig());
    if (mode === "--plan") {
        console.log(JSON.stringify({ ...plan.publicPlan, approval: plan.approval }, null, 2));
        return;
    }
    if (consent !== plan.approval) throw new Error("Live evaluation requires the exact reviewed plan hash");
    const output = await fs.open(report, "wx", 0o600);
    try {
        const result = await runMatrix(plan, consent);
        await output.writeFile(JSON.stringify(result, null, 2) + "\n");
        console.log(JSON.stringify(result.aggregates, null, 2));
    } finally {
        await output.close();
    }
}

main().catch(error => {
    console.error(error instanceof Error ? error.message : "Evaluation failed");
    process.exitCode = 1;
});
