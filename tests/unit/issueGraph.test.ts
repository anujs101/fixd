import { expect, test } from "vitest";
import { buildIssueGraph, formatGraphForPrompt } from "../../cli/lib/issue-graph.js";
import type { ParsedError } from "../../cli/lib/checker-types.js";

test("keeps unrelated file errors and distinct same-line imports visible in the diagnosis", () => {
    const missingImport: ParsedError = {
        file: "src/service.ts", line: 1, col: 10, code: "TS2307", severity: "error", raw: "",
        message: "Cannot find module './formatter.ts'",
    };
    const graph = buildIssueGraph([{
        checker: "typescript", category: "compile", passed: false, skipped: false, durationMs: 0, warnings: [],
        errors: [
            missingImport,
            missingImport,
            { ...missingImport, col: 45, message: "Cannot find module './other.ts'" },
            { ...missingImport, file: "src/settings.ts", code: "TS2322", message: "Invalid application setting" },
        ],
    }], []);

    expect(graph.nodes).toHaveLength(3);
    expect(graph.edges).toEqual([]);
    expect(graph.rootCauses).toEqual(graph.nodes);
    const diagnosis = formatGraphForPrompt(graph, "TypeScript", "diagnose");
    expect(diagnosis).toContain("Cannot find module './formatter.ts'");
    expect(diagnosis).toContain("Cannot find module './other.ts'");
    expect(diagnosis).toContain("Invalid application setting");
    expect(diagnosis).not.toContain("<<<EDIT>>>");
});
