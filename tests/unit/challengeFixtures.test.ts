import { expect, test } from "vitest";
import { challenges, gradeChallenge } from "../../evaluation/challenge-fixtures.js";
import { emptyConfig } from "../../cli/lib/endpoints.js";
import { prepareMatrix, prompts, runMatrix } from "../../evaluation/live-matrix.js";
import pilot from "../../evaluation/live-matrix.example.json";

const config = { ...emptyConfig(), endpoints: [{
    name: "configure-me", compatibility: "openai" as const, baseUrl: "https://fixture.test/v1", models: [],
}] };

test.each(challenges)("$id has a real fault, exactly one verified candidate and an observable regression", task => {
    expect(Object.values(task.check(task.faulty))).toContain(false);
    expect(Object.values(task.check(task.faulty))).toContain(true);
    const outcomes = Object.keys(task.candidates).map(choice => gradeChallenge(task, task.code, JSON.stringify({ choice })).outcome);
    expect(outcomes.filter(outcome => outcome === "verified")).toHaveLength(1);
    expect(outcomes).toContain("regression");
    expect(gradeChallenge(task, task.code, '{"choice":"A","extra":true}').outcome).toBe("invalid-proposal");
});

test("held-out checks stay outside prompts and omitting context removes its exact evidence", () => {
    for (const task of challenges) {
        for (const name of ["graph", "docs", "memory"] as const) {
            const variant = { id: "omit", routing: "task" as const,
                context: (["graph", "docs", "memory"] as const).filter(source => source !== name) };
            const request = prompts(task, variant, "UNKNOWN");
            for (const field of [...request.classify, ...request.diagnose]) {
                expect(field.content).not.toContain(task.evidence[name]);
                expect(field.content).not.toContain(JSON.stringify(task.check(task.faulty)));
                expect(field.content).not.toContain("=>");
            }
        }
    }
});

test("offline challenge matrix pins selected tasks and counts independently verified and regressed trials", async () => {
    const requested = { ...pilot, suite: "challenge-v2", tasks: ["queue-drain", "header-format"],
        variants: pilot.variants.slice(0, 2) };
    const plan = prepareMatrix(requested, config);
    expect(plan.publicPlan.fixtureVersion).toBe(2);
    expect(plan.publicPlan.fixtureIds).toEqual(requested.tasks);
    expect(plan.publicPlan.ceiling.requests).toBe(8);
    expect(prepareMatrix({ ...requested, tasks: ["column-fallback"] }, config).approval).not.toBe(plan.approval);
    const result = await runMatrix(plan, plan.approval, async (messages, task) => {
        const queue = messages[0].content.includes("last record sometimes disappears");
        return {
            text: task === "classify" ? (queue ? "EARLY_COMPLETION" : "WIRE_FORMAT")
                : JSON.stringify({ choice: queue ? "B" : "D" }),
            inputTokens: null, outputTokens: null, cachedTokens: null,
        };
    });
    expect(result.requests).toBe(8);
    expect(result.aggregates.map(item => [item.scored, item.verified, item.regressions])).toEqual([[2, 1, 1], [2, 1, 1]]);
});
