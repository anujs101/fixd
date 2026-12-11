import { expect, test, vi } from "vitest";
import { runCommand } from "../../cli/lib/executor.js";
import { confirm } from "../../cli/lib/display.js";

vi.mock("../../cli/lib/display.js", () => ({ agentWantsToRun: vi.fn(), confirm: vi.fn() }));

test("accepts literal argv only and rejects unsupported syntax before prompting", async () => {
    vi.mocked(confirm).mockClear();
    const result = await runCommand("echo first | echo second", process.cwd());
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("single executable");
    expect(confirm).not.toHaveBeenCalled();
});

test("requires approval for valid commands and executes the reviewed argv", async () => {
    vi.mocked(confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const declined = await runCommand("node --version", process.cwd());
    expect(declined.stderr).toContain("declined");
    const approved = await runCommand("node --version", process.cwd());
    expect(approved.exitCode).toBe(0);
    expect(approved.stdout).toBe(process.version);
    expect(JSON.parse(approved.resolvedCommand)).toEqual(["node", "--version"]);
});
