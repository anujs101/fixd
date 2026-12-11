import { expect, test } from "vitest";
import { compareChecks, normalizeChecks } from "../../cli/lib/verification.js";

function check(messages: string[]) {
    return normalizeChecks(process.cwd(), "plugin", [{
        checker: "fixture", passed: !messages.length, skipped: false, warnings: [],
        errors: messages.map(message => ({ file: "fixture.ts", code: "PROBLEM", message, severity: "error", raw: message })),
    }]);
}

test("an equal count can hide a newly introduced blocking diagnostic", () => {
    const outcome = compareChecks(check(["old"]), check(["new"]));
    expect(outcome.outcome).toBe("REGRESSION");
    expect(outcome.resolved.map(d => d.message)).toEqual(["old"]);
    expect(outcome.introduced.map(d => d.message)).toEqual(["new"]);
});

test("distinct and repeated findings survive normalization", () => {
    const outcome = compareChecks(check(["A", "A", "B"]), check(["B"]));
    expect(outcome.outcome).toBe("PARTIALLY_FIXED");
    expect(outcome.resolved).toHaveLength(2);
    expect(outcome.unchanged).toHaveLength(1);
});

test("missing, skipped and failed execution cannot clear prior findings", () => {
    const before = check(["old"]);
    for (const after of [[], ...(["skipped", "error", "unavailable"] as const).map(status =>
        [{ ...check([])[0], status }])]) {
        const outcome = compareChecks(before, after);
        expect(outcome.outcome).toBe("INCONCLUSIVE");
        expect(outcome.resolved).toHaveLength(0);
    }
    expect(compareChecks(before, check([])).outcome).toBe("FIXED");
});
