import { mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { expect, test } from "vitest";
import { challenges, gradeChallenge } from "../../evaluation/challenge-fixtures.js";

const require = createRequire(import.meta.url);

test("two type-correct repairs differ on the compiled export's held-out order check", async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), "fixd-ordered-export-"));
    try {
        execFileSync(process.execPath, [
            require.resolve("typescript/bin/tsc"), "evaluation/fixtures/ordered-export/subject.ts",
            "--ignoreConfig", "--target", "es2022", "--module", "commonjs", "--strict", "--skipLibCheck", "--outDir", scratch,
        ], { timeout: 10_000 });
        const { exportRows } = require(path.join(scratch, "subject.js"));
        const task = challenges.find(task => task.id === "ordered-export")!;
        const run = (choice: string) => exportRows(["B", "A", "B", "C"], { ...task.faulty, ...task.candidates[choice] });
        expect(run("D")).toEqual(["B", "A", "C"]);
        expect(run("A")).toEqual(["A", "B", "C"]);
        expect(gradeChallenge(task, task.code, '{"choice":"A"}')).toMatchObject({
            outcome: "regression", regressed: ["firstSeenOrder"],
        });
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }
}, 15_000);
