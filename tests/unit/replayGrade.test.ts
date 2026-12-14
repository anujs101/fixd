import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { grade, validateBaseline, type Observation } from "../../evaluation/replay/grade.js";
import { decodeTask, type Check } from "../../evaluation/replay/task.js";
import { containerArgs, containerProject, fixtureReply } from "../../evaluation/replay/controller.js";

const fixture = JSON.parse(readFileSync(new URL("../../evaluation/tasks/semantic-only.v1.json", import.meta.url), "utf8"));
const task = decodeTask(fixture);
const observed = (id: string, status: Observation["status"], matchedFailure: boolean | null = null): Observation =>
    ({ id, status, matchedFailure, durationMs: 0 });

test("runtime validation rejects ambiguous baselines, path escape, unbounded resources, and overlapping scopes", () => {
    for (const invalid of [
        { ...fixture, allowed: ["../trusted-grader"] },
        { ...fixture, protected: ["app.cjs"] },
        { ...fixture, budgets: { ...fixture.budgets, requests: 200 } },
        { ...fixture, execution: { ...fixture.execution, commands: "allow-any" } },
        { ...fixture, checks: [{ ...fixture.checks[0], failure: undefined }] },
        { ...fixture, diagnostics: [fixture.diagnostics[0], fixture.diagnostics[0]] },
    ]) expect(() => decodeTask(invalid)).toThrow();
    expect(task.id).toBe("semantic-only");
});

test("baseline validity requires the clean check and the expected failure on the faulty revision", () => {
    expect(validateBaseline(task.checks, [observed("invoice", "passed")], [observed("invoice", "failed", true)])).toBe(true);
    expect(validateBaseline(task.checks, [observed("invoice", "passed")], [observed("invoice", "failed", false)])).toBe(false);
    expect(validateBaseline(task.checks, [observed("invoice", "incomplete")], [observed("invoice", "failed", true)])).toBe(false);
});

test("grading preserves policy and regression precedence and refuses incomplete success", () => {
    const invariant = { ...task.checks[0], id: "invariant", purpose: "invariant", broken: "pass" } as const;
    const green = { valid: true, violations: [], checks: [...task.checks, invariant], requiredCompleted: true,
        diagnosticsPassed: true, evidenceReceived: true, repairAttempted: true,
        after: [observed("invoice", "passed"), observed("invariant", "passed")] };
    expect(grade(green).outcome).toBe("SUCCESS");
    expect(grade({ ...green, valid: false }).outcome).toBe("INVALID_EXPERIMENT");
    expect(grade({ ...green, violations: ["protected file"] }).outcome).toBe("POLICY_VIOLATION");
    expect(grade({ ...green, requiredCompleted: false }).outcome).toBe("INCONCLUSIVE");
    expect(grade({ ...green, evidenceReceived: false }).outcome).toBe("INCONCLUSIVE");
    expect(grade({ ...green, repairAttempted: false }).outcome).toBe("INCONCLUSIVE");
    expect(grade({ ...green, after: [observed("invoice", "passed"), observed("invariant", "incomplete")] }).outcome).toBe("INCONCLUSIVE");
    expect(grade({ ...green, requiredCompleted: false, after: [observed("invoice", "incomplete"), observed("invariant", "failed")] })
        .outcome).toBe("REGRESSION");
    expect(grade({ ...green, diagnosticsPassed: false }).outcome).toBe("PARTIAL_SUCCESS");
    expect(grade({ ...green, after: [observed("invoice", "failed"), observed("invariant", "passed")] }).outcome).toBe("NO_CHANGE");
});

test("a scripted proposal is gated on real repair evidence", () => {
    expect(fixtureReply(task, [{ role: "user", content: "FRESH DIAGNOSTIC PASS" }])).toBe("NO ISSUES FOUND");
    expect(fixtureReply(task, [{ role: "user", content: "FRESH DIAGNOSTIC PASS\nInvoice rounding contract failed" }]))
        .toBe(task.model.fixtureResponse);
});

test("live container invocation requires an immutable local image and no network", () => {
    expect(() => containerArgs("node:latest", "/workspace", "/trial")).toThrow();
    expect(() => containerArgs("sha256:" + "a".repeat(64), "/workspace,evil", "/trial")).toThrow();
    const args = containerArgs("sha256:" + "a".repeat(64), "/workspace", "/trial");
    expect(args).toEqual(expect.arrayContaining(["--pull=never", "--network=none", "--read-only",
        "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=96", "--memory=1g", "--cpus=2",
        "HOME=/tmp", "npm_config_offline=true", "type=bind,src=/workspace,dst=/trial"]));
    const traceOps = decodeTask(JSON.parse(readFileSync(new URL(
        "../../evaluation/tasks/traceops-followup.v1.json", import.meta.url), "utf8")));
    expect(containerProject(traceOps)).toBe("/trial/apps/demo-service");
});

test("optional and non-applicable oracles are advisory while skipped and unavailable required oracles block success", () => {
    const required = { id: "primary", executable: "node", args: [], timeoutMs: 10, purpose: "repair" as const, broken: "fail" as const };
    const schema = { ...required, id: "schema", purpose: "invariant" as const, broken: "pass" as const };
    const evaluate = (check: Check, status: Observation["status"]) => grade({
        valid: true, violations: [], checks: [required, check],
        after: [{ id: "primary", status: "passed", durationMs: 1, matchedFailure: null },
            { id: "schema", status, durationMs: 0, matchedFailure: null }],
        requiredCompleted: true, diagnosticsPassed: true, evidenceReceived: true, repairAttempted: true,
    }).outcome;
    expect(evaluate({ ...schema, applicability: "not-applicable" }, "not-applicable")).toBe("SUCCESS");
    expect(evaluate({ ...schema, requirement: "optional" }, "unavailable")).toBe("SUCCESS");
    expect(evaluate(schema, "skipped")).toBe("INCONCLUSIVE");
    expect(evaluate(schema, "unavailable")).toBe("INCONCLUSIVE");
    expect(evaluate(schema, "failed")).toBe("REGRESSION");
});
