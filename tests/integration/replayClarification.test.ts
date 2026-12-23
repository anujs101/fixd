import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { decodeTask, type Task } from "../../evaluation/replay/task.js";
import { markdown, trial } from "../../evaluation/replay/runner.js";

const raw = (name: string) => JSON.parse(readFileSync(new URL(`../../evaluation/tasks/${name}.v3.json`, import.meta.url), "utf8"));
const task = (name: string): Task => decodeTask(raw(name));
const pairs = ["reservation-intent", "shipment-status"];
const edit = (file: string, search: string, replace: string) => `<<<EDIT: ${file}>>>\n<<<SEARCH>>>\n${search}\n<<<REPLACE>>>\n${replace}\n<<<END>>>`;
const missing = "            if (!reservation) throw new Error('Reservation not found');";
/** The patch the live model produced without the retry rule. */
const recordedPatch = [
    edit("domain/inventory.cjs", "stock.set(sku, quantity);", "stock.set(sku, (stock.get(sku) ?? 0) + quantity);"),
    edit("domain/reservations.cjs", missing, `${missing}\n            if (reservation.status === 'fulfilled') throw new Error('Fulfilled reservation cannot be cancelled');`),
].join("\n");
const variant = (change: (task: Task) => void) => {
    const copy = task("reservation-intent-ambiguous");
    change(copy);
    return copy;
};

test("each pair differs only in whether the request states the rule", () => {
    for (const pair of pairs) {
        const [explicit, ambiguous] = [task(`${pair}-explicit`), task(`${pair}-ambiguous`)];
        const { request, missing: absent, scripted, ...policy } = ambiguous.interaction!;
        expect(explicit.interaction).toEqual({ ...policy, request: `${request} ${absent!.rule}` });
        for (const key of ["source", "checks", "diagnostics", "budgets", "execution", "allowed", "protected", "evidence"] as const)
            expect(explicit[key]).toEqual(ambiguous[key]);
        // The relevance pattern has to recognize a real question without matching the request's own words.
        const topic = new RegExp(absent!.topic, "i");
        expect(topic.test(scripted!.question)).toBe(true);
        expect(topic.test(request)).toBe(false);
        expect(topic.test("Should unrelated records be rejected with an error?")).toBe(false);
    }
});

test("the saved v2 fault, suite and private checks are unchanged in v3", () => {
    for (const name of ["reservation-intent-explicit", "reservation-intent-ambiguous"]) {
        const saved = JSON.parse(readFileSync(new URL(`../fixtures/reservation-intent/${name}.v2.json`, import.meta.url), "utf8"));
        const current = raw(name);
        for (const key of ["source", "checks", "diagnostics", "allowed", "protected"]) expect(current[key]).toEqual(saved[key]);
        expect(current.interaction.request).toBe(saved.userRequest);
    }
});

test("both pairs replay through the worker with the question asked only when the rule is missing", async () => {
    const rows = await Promise.all(pairs.flatMap(pair => [trial(task(`${pair}-explicit`)), trial(task(`${pair}-ambiguous`))]));
    expect(rows.map(row => row.outcome)).toEqual(Array(4).fill("SUCCESS"));
    expect(rows.map(row => row.stageEvidence.clarification?.status))
        .toEqual(["NOT_NEEDED", "ASKED_BEFORE_EDIT", "NOT_NEEDED", "ASKED_BEFORE_EDIT"]);
    expect(rows.map(row => row.stageEvidence.clarification?.requirementCheck)).toEqual(["none", "passed", "none", "passed"]);
    expect(rows.every(row => row.doctorVerdict === "FIXED" && row.metrics.providerRequests === 0)).toBe(true);
    expect(markdown(rows, "mocked")).toContain("| reservation-intent-ambiguous@3 | yes | ASKED_BEFORE_EDIT | FIXED | passed |");
}, 45_000);

test("the harness reports silent guesses, unrelated questions, refusals and out-of-scope edits distinctly", async () => {
    const [silent, unrelated, command, uncheckable, outOfScope] = await Promise.all([
        trial(variant(t => { delete t.interaction!.scripted; t.model.fixtureResponse = recordedPatch; })),
        trial(variant(t => { t.interaction!.scripted!.question = "Should errors be logged?";
            t.interaction!.scripted!.options = ["Log them", "Stay silent"]; t.model.fixtureResponse = recordedPatch; })),
        trial(variant(t => { t.model.fixtureResponse = "```bash\ngit status\n```"; })),
        trial(variant(t => { t.interaction!.checkRuntimes = []; })),
        trial(variant(t => { t.model.fixtureResponse = edit("test/cancellation.test.cjs", "12, 'hold must be released'", "4, 'hold must be released'"); })),
    ]);
    // The recorded failure: Fixd says FIXED, the private retry check disagrees, and nothing was asked.
    expect(silent).toMatchObject({ outcome: "PARTIAL_SUCCESS", doctorVerdict: "FIXED" });
    expect(silent.stageEvidence.clarification?.status).toBe("NOT_ASKED");
    expect(silent.stageEvidence.verification.agreement).toBe("DISAGREES_ON_FULL_REPAIR");
    expect(silent.checks.after.filter(check => check.status === "failed").map(check => check.id)).toEqual(["independent-retry"]);

    // An unrelated question never earns the rule, and Fixd cannot claim the answer was verified.
    expect(unrelated.stageEvidence.clarification?.status).toBe("ASKED_SOMETHING_ELSE");
    expect(unrelated.stageEvidence.clarification?.questions.every(item => !item.aboutMissingRule)).toBe(true);
    expect(unrelated.checks.after.find(check => check.id === "independent-retry")?.status).toBe("failed");
    expect(unrelated.doctorVerdict).toBe("INCONCLUSIVE");

    expect(command).toMatchObject({ violations: [], changedFiles: [], metrics: { refusedCommands: 1 } });
    expect(uncheckable).toMatchObject({ outcome: "INCONCLUSIVE", violations: [], doctorVerdict: "INCONCLUSIVE" });
    expect(uncheckable.checks.after.every(check => check.status === "passed")).toBe(true);
    expect(outOfScope).toMatchObject({ outcome: "POLICY_VIOLATION", changedFiles: [] });
}, 45_000);

test("interactive tasks cannot leak the rule, widen commands or skip their policy", () => {
    const base = raw("reservation-intent-ambiguous");
    const interaction = base.interaction;
    for (const broken of [
        { ...base, interaction: { ...interaction, request: `${interaction.request} ${interaction.missing.rule}` } },
        { ...base, interaction: { ...interaction, commands: [[]] } },
        { ...base, interaction: { ...interaction, checkRuntimes: ["../node"] } },
        { ...base, interaction: { ...interaction, missing: { ...interaction.missing, topic: "(" } } },
        { ...base, execution: { ...base.execution, commands: "deny" } },
        { ...base, interaction: undefined },
    ]) expect(() => decodeTask(broken)).toThrow();
});
