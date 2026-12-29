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

test("a check that a repair makes applicable only leaves the result open when it does not pass", () => {
    const [old] = check(["old"]);
    const other = (status: "not-applicable" | "passed" | "failed" | "unavailable", messages: string[] = []) => check(messages)
        .map(run => ({ ...run, id: "plugin:other", status, diagnostics: run.diagnostics.map(d => ({ ...d, checker: "other" })) }))[0];
    const fixed = check([])[0];
    expect(compareChecks([old, other("not-applicable")], [fixed, other("passed")]).outcome).toBe("FIXED");
    expect(compareChecks([old, other("not-applicable")], [fixed, other("failed", ["revealed"])]).outcome).toBe("INCONCLUSIVE");
    expect(compareChecks([old, other("not-applicable")], [fixed, other("unavailable")]).outcome).toBe("INCONCLUSIVE");
    // Losing a check that used to run is not evidence of a fix.
    expect(compareChecks([old, other("passed")], [fixed, other("not-applicable")]).outcome).toBe("INCONCLUSIVE");
});
