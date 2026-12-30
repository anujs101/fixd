import path from "node:path";
import { error, info, section, success, warn } from "../display.js";
import { projectTests } from "../semantic-checks.js";
import type { CheckRun } from "../verification.js";

/** "semantic:go-test" → "go-test", "legacy:node_modules/.bin/eslint . --ext .js" → "eslint". */
function name(check: CheckRun): string {
    const [source, ...rest] = check.id.split(":");
    const id = rest.join(":");
    if (source !== "legacy") return id;
    const words = id.split(" ");
    const end = words.findIndex((word, index) => index > 0 && !/^[a-z]+$/.test(word));
    return [path.basename(words[0]), ...words.slice(1, end < 0 ? undefined : end)].join(" ");
}

export const failedChecks = (checks: CheckRun[]) =>
    checks.filter(check => check.status === "failed" && check.diagnostics.some(diagnostic => diagnostic.severity === "error"));

/** States what the completed checks support. A project only counts as clean when its own tests ran and passed. */
export function reportFindings(checks: CheckRun[], scanIssues: number): void {
    const tests = projectTests();
    const names = (selected: CheckRun[]) => [...new Set(selected.map(name))].join(", ");
    const failed = failedChecks(checks);
    const incomplete = checks.filter(check => check.status === "error" || check.status === "unavailable");
    const passedTests = checks.filter(check => check.id.startsWith("semantic:") && check.status === "passed");
    section("result");
    for (const check of incomplete) warn(`${name(check)} ${check.status === "error" ? "gave no result" : "could not run"}: ${check.reason ?? "no readable result"}`);
    if (failed.length) error(`Problems found: ${names(failed)}`);
    else if (scanIssues) error(`Problems found: project scan (${scanIssues})`);
    else if (incomplete.length) info("The checks that ran found no issues. The result is incomplete.");
    else if (passedTests.length) success(`No issues detected. Tests passed: ${names(passedTests)}`);
    else info(`The checks that ran found no issues, but behavior was not tested: ${tests === "declined"
        ? "project commands were declined" : tests === "none" ? "no test command was found" : "no test finished"}.`);
    console.log();
}
