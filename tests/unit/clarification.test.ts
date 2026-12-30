import { describe, expect, test } from "vitest";
import { assessmentPrompt, formatRequirements, parseAssessment } from "../../cli/lib/clarification.js";
import { evidenceEvent } from "../../cli/lib/replay-events.js";

describe("requirement assessment", () => {
    test("the instructions carry no vocabulary or rule from the reservation experiment", () => {
        const prompt = assessmentPrompt(undefined, [], [{ question: "Q?", answer: "A" }]);
        expect(prompt).not.toMatch(/reserv|cancel|inventor|stock|fulfil|retr(?:y|ies)|idempot|repeat|twice/i);
    });

    test("a check is requested only once an answer exists", () => {
        expect(assessmentPrompt("fix it", [], [])).not.toContain('"check"');
        expect(assessmentPrompt("fix it", [], [{ question: "Q?", answer: "A" }])).toContain('"check"');
        expect(assessmentPrompt("fix it", [], [], false)).not.toContain('"decision":"ask"');
        expect(formatRequirements([])).toBe("");
    });

    test("questions need distinct outcomes and cannot carry terminal control sequences", () => {
        const ask = (options: unknown, question = "Which?") => parseAssessment(JSON.stringify({ decision: "ask", question, options }));
        expect(ask(["a", "b"], "\u001b[31mWhich\u001b[0m\none?")).toEqual({ decision: "ask", question: "Which one?", options: ["a", "b"] });
        for (const options of [undefined, [], ["same", "same "], ["a", "b", "c", "d", "e"]])
            expect(ask(options)).toMatchObject({ decision: "invalid" });
        expect(ask(["a", "b"], " ")).toMatchObject({ decision: "invalid" });
    });

    test.each(["", "no json", "{", "[]", "null", '{"decision":"edit"}', "<<<EDIT: a>>>"])("rejects %j", reply => {
        expect(parseAssessment(reply)).toMatchObject({ decision: "invalid" });
    });

    test("checks accept multi-line literal arguments and reject paths, shell strings and missing failure text", () => {
        const proceed = (check: unknown) => parseAssessment("```json\n" + JSON.stringify({ decision: "proceed", check }) + "\n```");
        const check = { executable: "python3", args: ["-c", "import app\nassert app.ok(), 'rule broken'"], failure: "rule broken" };
        expect(proceed(check)).toEqual({ decision: "proceed", check, undecided: [] });
        for (const bad of [{ ...check, executable: "../run" }, { ...check, executable: "node -e" }, { ...check, args: "x" },
            { ...check, args: ["\u0000"] }, { ...check, failure: undefined }, { ...check, failure: "two\nlines" }])
            expect(proceed(bad)).toMatchObject({ decision: "invalid" });
        expect(proceed(null)).toEqual({ decision: "proceed", undecided: [] });
    });

    test("telemetry records the stage without question or answer text", () => {
        expect(evidenceEvent({ kind: "clarification", stage: "asked" })).toEqual({ kind: "clarification", stage: "asked" });
        expect(evidenceEvent({ kind: "clarification", stage: "asked", question: "private" }))
            .toEqual({ kind: "clarification", stage: "asked" });
    });
});
