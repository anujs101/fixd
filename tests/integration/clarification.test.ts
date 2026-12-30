import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// Scripted provider at the network boundary. Prompt assembly, patching, project checks and verification are real.
type Message = { role: string; content: string };
type Files = Record<string, string>;
type Task = {
    id: string; userRequest: string; clarificationReply?: string; groundTruth: string;
    source: { clean: Files; fault: Files };
    checks: { id: string; executable: string; args: string[]; timeoutMs: number; failure?: string }[];
};

const session = vi.hoisted(() => ({
    log: [] as string[],
    warnings: [] as string[],
    answers: [] as string[],
    questions: [] as string[],
    spinning: 0,
    approve: (_question: string): boolean => true,
    onQuestion: async () => {},
}));

vi.mock("../../cli/lib/endpoints.js", async importOriginal => {
    const actual = await importOriginal<typeof import("../../cli/lib/endpoints.js")>();
    const config = actual.emptyConfig();
    config.endpoints = [{ name: "scripted", compatibility: "openai", baseUrl: "https://scripted.invalid/v1", models: ["scripted"] }];
    config.routing = Object.fromEntries(Object.keys(config.routing)
        .map(task => [task, { endpoint: "scripted", model: "scripted" }])) as typeof config.routing;
    return { ...actual, getConfig: async () => config, loadConfig: async () => config };
});
vi.mock("../../cli/lib/display.js", async importOriginal => ({
    ...await importOriginal<typeof import("../../cli/lib/display.js")>(),
    printHeader: vi.fn(), printFix: vi.fn(), printIssue: vi.fn(), printCommandResult: vi.fn(), agentSays: vi.fn(),
    agentWantsToRun: vi.fn(), section: vi.fn(), info: vi.fn(), success: vi.fn(), bye: vi.fn(), closePrompt: vi.fn(),
    spin: () => { session.spinning++; return { stop() { session.spinning--; } }; },
    warn: vi.fn((message: string) => { session.warnings.push(message); }),
    confirm: vi.fn(async (question: string) => {
        const approved = session.approve(question);
        session.log.push(`confirm:${question}:${approved}`);
        return approved;
    }),
    prompt: vi.fn(async (question: string) => {
        if (question !== "you") {
            session.log.push("question");
            session.questions.push(question);
            await session.onQuestion();
        }
        return session.answers.shift() ?? "exit";
    }),
}));

import { __doctorTest, runDoctor } from "../../cli/doctor.js";
import { resetSession, setActiveProject } from "../../cli/lib/agent.js";
import { loadAllCheckers } from "../../cli/lib/checker-loader.js";
import { clearNormalizedPatchHistory, resetBackupSession } from "../../cli/lib/patcher.js";
import { withDiscoveredChecks } from "../../cli/lib/semantic-checks.js";

const exec = promisify(execFile);
// Every case runs the real doctor with project subprocesses.
vi.setConfig({ testTimeout: 20_000 });
const ASSESSMENT = "REQUIREMENT ASSESSMENT";
const CONFIRMED = "CONFIRMED REQUIREMENTS";
const loadTask = (variant: string): Task => JSON.parse(readFileSync(new URL(
    `../fixtures/reservation-intent/reservation-intent-${variant}.v2.json`, import.meta.url), "utf8"));
const explicit = loadTask("explicit");
const ambiguous = loadTask("ambiguous");
const RULE = ambiguous.clarificationReply!;

const edit = (file: string, search: string, replace: string) =>
    `<<<EDIT: ${file}>>>\n<<<SEARCH>>>\n${search}\n<<<REPLACE>>>\n${replace}\n<<<END>>>`;
const inventoryFix = edit("domain/inventory.cjs", "stock.set(sku, quantity);", "stock.set(sku, (stock.get(sku) ?? 0) + quantity);");
const missing = "            if (!reservation) throw new Error('Reservation not found');";
const fulfilled = "            if (reservation.status === 'fulfilled') throw new Error('Fulfilled reservation cannot be cancelled');";
const repeated = "            if (reservation.status === 'cancelled') return reservation;";
/** The repair the live model chose without the retry rule: green suite, duplicate release. */
const incompleteFix = [inventoryFix, edit("domain/reservations.cjs", missing, `${missing}\n${fulfilled}`)].join("\n");
const completeFix = [inventoryFix, edit("domain/reservations.cjs", missing, `${missing}\n${fulfilled}\n${repeated}`)].join("\n");
const followUpFix = edit("domain/reservations.cjs", fulfilled, `${fulfilled}\n${repeated}`);

const retryQuestion = {
    decision: "ask", question: "When an already cancelled reservation is cancelled again, what should happen to its stock?",
    options: ["Leave stock unchanged after the first release", "Release the quantity on every call"],
};
// Written by the scripted model from the answer. It shares no code, data or message with the private oracle.
const ruleCheck = {
    executable: "node", failure: "a second cancel changed stock",
    args: ["-e", "const d=require('./app.cjs').createDesk({pens:10});const r=d.reservations;r.reserve('a','pens',3);r.reserve('b','pens',2);r.cancel('a');try{r.cancel('a')}catch{}if(d.available('pens')!==8){console.error('a second cancel changed stock');process.exit(1)}"],
};

type Reply = (prompt: string, messages: Message[]) => string | undefined;
let root: string;
let requests: { kind: "assess" | "repair" | "other"; text: string }[];

/** Asks only when neither the request nor an answer states the rule. */
const assessReservation: Reply = prompt => JSON.stringify(!prompt.includes(RULE) ? retryQuestion
    : prompt.includes(CONFIRMED) ? { decision: "proceed", check: ruleCheck } : { decision: "proceed" });
/** Uses the rule only if it was delivered. */
const repairReservation: Reply = (_prompt, messages) => messages.some(m => m.content.includes(RULE)) ? completeFix : incompleteFix;

function scriptModel(assess: Reply, repair: Reply) {
    let repairs = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => {
        if (!String(url).startsWith("https://scripted.invalid/")) throw new Error("Unexpected network request");
        const { messages } = JSON.parse(init.body) as { messages: Message[] };
        const prompt = messages.findLast(m => m.role === "user")!.content;
        const assessing = prompt.includes(ASSESSMENT);
        const settled = prompt.includes("[Fix Outcome: FIXED") || prompt.includes("[Fix Outcome: INCONCLUSIVE");
        const repairing = !assessing && !settled && /FRESH DIAGNOSTIC PASS|Working directory/.test(prompt);
        const kind = assessing ? "assess" : repairing ? "repair" : "other";
        requests.push({ kind, text: messages.map(m => m.content).join("\n") });
        session.log.push(kind);
        if (kind === "repair" && ++repairs > 6) throw new Error("Runaway repair script");
        const content = (kind === "assess" ? assess : kind === "repair" ? repair : () => "Done.")(prompt, messages) ?? "Done.";
        return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
    }));
}

async function writeFiles(files: Files) {
    for (const [name, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await writeFile(path.join(root, name), content);
    }
}

async function chat(request: string) {
    const state = __doctorTest.makeSessionState();
    const plugins = await loadAllCheckers();
    await withDiscoveredChecks(root, async () => true, () => __doctorTest.agenticTurn(
        request, root, 0, state, new Set(), [], [], [], [], undefined, "", plugins));
    return state;
}

/** Private grading. Runs after Fixd returns and never enters a prompt. */
async function grade(task: Task) {
    const entries = await Promise.all(task.checks.map(async check => {
        try { await exec(check.executable, check.args, { cwd: root, timeout: check.timeoutMs }); return [check.id, "passed"]; }
        catch (error) {
            const { stdout, stderr } = error as { stdout: string; stderr: string };
            return [check.id, `${stdout}${stderr}`.includes(check.failure ?? "\0") ? "failed as expected" : "error"];
        }
    }));
    return Object.fromEntries(entries) as Record<string, string>;
}
const allPassed = Object.fromEntries(ambiguous.checks.map(check => [check.id, "passed"]));

function expectOracleHidden(task: Task) {
    const delivered = requests.map(request => request.text).join("\n");
    for (const check of task.checks.filter(item => item.id.startsWith("independent-"))) {
        expect(delivered).not.toContain(check.args[1]);
        if (check.failure) expect(delivered).not.toContain(check.failure);
        expect(delivered).not.toContain(check.id);
    }
}
const patchApprovals = () => session.log.filter(entry => entry.startsWith("confirm:apply"));
const firstPatch = () => session.log.findIndex(entry => entry.startsWith("confirm:apply"));

beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "fixd-clarification-")));
    requests = [];
    Object.assign(session, { log: [], warnings: [], answers: [], questions: [], approve: () => true, onQuestion: async () => {} });
    clearNormalizedPatchHistory();
    resetBackupSession();
    resetSession();
    setActiveProject(root);
});
afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
});

describe("reservation controls", () => {
    test("both variants share one faulty app and differ only in the stated rule", () => {
        expect(ambiguous.source).toEqual(explicit.source);
        expect(ambiguous.checks).toEqual(explicit.checks);
        expect(explicit.userRequest).toBe(`${ambiguous.userRequest} ${RULE}`);
    });

    test("explicit requirements go straight to a repair that passes the suite and independent checks", async () => {
        await writeFiles({ ...explicit.source.clean, ...explicit.source.fault });
        scriptModel(assessReservation, repairReservation);
        const state = await chat(explicit.userRequest);

        expect(session.questions).toEqual([]);
        expect(requests.filter(r => r.kind === "repair")).toHaveLength(1);
        expect(state.hypotheses.at(-1)?.outcome).toBe("resolved");
        expect(await grade(explicit)).toEqual(allPassed);
        expectOracleHidden(explicit);
    });

    test("a missing rule is asked for before any patch and the answered repair passes every check", async () => {
        await writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault });
        scriptModel(assessReservation, repairReservation);
        session.answers = [RULE];
        let atQuestion: string[] = [];
        session.onQuestion = async () => {
            atQuestion = [...session.log];
            for (const [name, content] of Object.entries(ambiguous.source.fault))
                expect(await readFile(path.join(root, name), "utf8")).toBe(content);
        };
        const state = await chat(ambiguous.userRequest);

        expect(session.questions).toEqual([expect.stringContaining(retryQuestion.question)]);
        expect(atQuestion).toEqual(["assess", "question"]);
        // The decision is made from the request, failing suite output and source under repair.
        for (const evidence of [ambiguous.userRequest, "hold must be released", "stock.set(sku, quantity)", "cancel(id)"])
            expect(requests[0].text).toContain(evidence);
        expect(requests[0].text).not.toContain(RULE);
        const repair = requests.find(r => r.kind === "repair")!;
        expect(repair.text).toContain(CONFIRMED);
        expect(repair.text).toContain(RULE);
        expect(state.hypotheses.at(-1)?.outcome).toBe("resolved");
        expect(await grade(ambiguous)).toEqual(allPassed);
        expectOracleHidden(ambiguous);
    });

    test("the private oracle still exposes the recorded failure if no question is asked", async () => {
        await writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault });
        scriptModel(() => '{"decision":"proceed"}', repairReservation);
        await chat(ambiguous.userRequest);
        expect(session.questions).toEqual([]);
        expect(await grade(ambiguous)).toEqual({ ...allPassed, "independent-retry": "failed as expected" });
    });
});

describe("answered requirements are verified", () => {
    beforeEach(() => writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault }));

    test("a repair that ignores the answer is not reported as fixed and gets corrected", async () => {
        const replies = [incompleteFix, followUpFix];
        session.answers = ["1"];
        // Selecting an option by number delivers its text.
        const option = retryQuestion.options[0];
        scriptModel(prompt => prompt.includes(`Answer: ${option}`)
            ? JSON.stringify({ decision: "proceed", check: ruleCheck }) : JSON.stringify(retryQuestion), () => replies.shift());
        const state = await chat(ambiguous.userRequest);

        expect(state.hypotheses.map(h => h.outcome)).toEqual(["partial", "resolved"]);
        expect(requests.some(r => r.text.includes("Fix Outcome: PARTIALLY FIXED") && r.text.includes(ruleCheck.failure))).toBe(true);
        expect(await grade(ambiguous)).toEqual(allPassed);
    });

    test("a spinner runs while the request is assessed, and never while the user is asked", async () => {
        await writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault });
        const spinning: Record<string, boolean[]> = { assess: [], question: [] };
        scriptModel((...input) => { spinning.assess.push(session.spinning > 0); return assessReservation(...input); }, repairReservation);
        session.answers = [RULE];
        session.onQuestion = async () => { spinning.question.push(session.spinning > 0); };
        session.spinning = 0;
        await chat(ambiguous.userRequest);
        expect(spinning.assess.length).toBeGreaterThan(1);
        expect(spinning.assess).not.toContain(false);
        expect(spinning.question).toEqual([false]);
        expect(session.spinning).toBe(0);
    });

    test("a declined requirement check keeps the verdict inconclusive", async () => {
        scriptModel(assessReservation, repairReservation);
        session.answers = [RULE];
        session.approve = question => question.startsWith("apply ");
        const state = await chat(ambiguous.userRequest);
        expect(state.hypotheses.at(-1)?.outcome).toBe("inconclusive");
        expect(session.warnings.join("\n")).toContain("could not be verified");
        expect(await grade(ambiguous)).toEqual(allPassed);
    });

    test("a broken check is replaced once instead of steering the repair", async () => {
        // Node echoes the crashing source line, so the failure text appears in the output without being asserted.
        const broken = { ...ruleCheck, args: ["-e", `undefinedHelper();console.error('${ruleCheck.failure}');process.exit(1)`] };
        const checks = [broken, ruleCheck];
        scriptModel((prompt, messages) => prompt.includes(RULE)
            ? JSON.stringify({ decision: "proceed", check: checks.shift() }) : assessReservation(prompt, messages), repairReservation);
        session.answers = [RULE];
        const state = await chat(ambiguous.userRequest);
        expect(checks).toEqual([]);
        expect(requests.filter(r => r.kind === "assess").at(-1)!.text).toContain("undefinedHelper is not defined");
        expect(state.hypotheses.at(-1)?.outcome).toBe("resolved");
    });
});

describe("edit gate", () => {
    beforeEach(() => writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault }));
    const unchanged = async () => {
        for (const [name, content] of Object.entries(ambiguous.source.fault))
            expect(await readFile(path.join(root, name), "utf8")).toBe(content);
    };

    test.each(["", "exit"])("leaving the question unanswered (%j) makes no edit", async answer => {
        scriptModel(assessReservation, repairReservation);
        session.answers = [answer];
        await chat(ambiguous.userRequest);
        expect(requests.map(r => r.kind)).toEqual(["assess"]);
        expect(patchApprovals()).toEqual([]);
        await unchanged();
    });

    test("a patch returned for a message that did not read as a fix request is held for the question", async () => {
        scriptModel(assessReservation, repairReservation);
        session.answers = [RULE];
        await chat("Cancelling a reservation should release the inventory it was holding.");
        expect(session.log.slice(0, 3)).toEqual(["repair", "assess", "question"]);
        expect(session.log.indexOf("question")).toBeLessThan(firstPatch());
        expect(patchApprovals()).toHaveLength(2);
        expect(await grade(ambiguous)).toMatchObject({ "independent-retry": "passed", "upstream-suite": "passed" });
    });

    test("an unusable assessment is reported and leaves the direct path available", async () => {
        scriptModel(() => "I would patch it.", repairReservation);
        await chat(explicit.userRequest);
        expect(requests.filter(r => r.kind === "assess")).toHaveLength(2);
        expect(session.questions).toEqual([]);
        expect(session.warnings.join("\n")).toContain("Could not assess");
        expect(await grade(explicit)).toEqual(allPassed);
    });
});

describe("a request stated up front", () => {
    beforeEach(() => writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault }));

    test("leads the repair instead of the automatic loop, whatever its wording", async () => {
        scriptModel(assessReservation, repairReservation);
        session.answers = [RULE, "exit"];
        // No verb that marks a chat message as a fix request.
        const request = "Cancelling a reservation should release the inventory it was holding.";
        await runDoctor(root, false, false, { request });
        expect(session.log.filter(entry => ["assess", "question", "repair"].includes(entry))).toEqual(["assess", "question", "assess", "repair"]);
        expect(requests[0].text).toContain(request);
        expect(requests.some(r => r.text.includes("FRESH DIAGNOSTIC PASS"))).toBe(false);
        expect(await grade(ambiguous)).toEqual(allPassed);
    });

    test("a complete request is repaired without a question, and the closing turn is not told to patch", async () => {
        scriptModel(assessReservation, repairReservation);
        await runDoctor(root, false, false, { request: explicit.userRequest });
        expect(session.questions).toEqual([]);
        const closing = requests.find(r => r.text.includes("[Fix Outcome: FIXED"))!;
        expect(closing.text.slice(closing.text.lastIndexOf("[Fix Outcome: FIXED"))).toContain("name any behavior you had to assume");
        expect(closing.text.slice(closing.text.lastIndexOf("[Fix Outcome: FIXED"))).not.toContain("Return the complete edit");
        expect(await grade(explicit)).toEqual(allPassed);
    });

    test("a verified repair does not relax the instruction for the next request", async () => {
        const replies = [completeFix];
        scriptModel(() => '{"decision":"proceed"}', () => replies.shift());
        session.answers = ["Fix the wording of the error", "exit"];
        await runDoctor(root, false, false, { request: explicit.userRequest });
        expect(requests.filter(r => r.kind === "repair").at(-1)!.text.split("Fix the wording of the error").at(-1)).toContain("Return the complete edit");
    });

    test("an unrelated detected issue adds a note and leaves the request in charge", async () => {
        scriptModel(assessReservation, repairReservation);
        const state = __doctorTest.makeSessionState();
        await __doctorTest.agenticTurn(explicit.userRequest, root, 0, state, new Set(), [], [], [],
            [{ severity: "HIGH", type: "MISSING_DATABASE_URL", description: "DATABASE_URL is missing", autoFixable: false }]);
        const repair = requests.find(r => r.kind === "repair")!;
        expect(repair.text).toContain("Return the complete edit as patch markers");
        expect(repair.text).not.toContain("Output ONLY");
    });

    test("the CLI rejects --request without a description", async () => {
        const cli = new URL("../../cli/index.ts", import.meta.url).pathname;
        const loader = new URL("../../node_modules/tsx/dist/loader.mjs", import.meta.url).pathname;
        await expect(exec(process.execPath, ["--import", loader, cli, "doctor", "--request"], { cwd: root, timeout: 10_000 }))
            .rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("Describe the repair after --request") });
    }, 15_000);
});

describe("assessment consistency", () => {
    beforeEach(() => writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault }));
    const undecided = JSON.stringify({ decision: "proceed", situations: [
        { situation: "Cancelling an already cancelled reservation", result: "", source: "undecided" }] });

    test("listing an undecided result and proceeding is sent back until it is asked", async () => {
        let first = true;
        scriptModel((prompt, messages) => first ? (first = false, undecided) : assessReservation(prompt, messages), repairReservation);
        session.answers = [RULE];
        await chat(ambiguous.userRequest);
        expect(requests[1].text).toContain("you proceeded but listed an undecided result: Cancelling an already cancelled reservation");
        expect(session.questions).toHaveLength(1);
        expect(await grade(ambiguous)).toEqual(allPassed);
    });

    test("if it is never asked, the user is told what stayed open", async () => {
        scriptModel(() => undecided, repairReservation);
        await chat(ambiguous.userRequest);
        expect(session.warnings.join("\n")).toContain("Neither the request nor the tests settle this: Cancelling an already cancelled reservation");
    });
});

describe("default doctor flow", () => {
    test("the automatic repair loop asks before its first patch and verifies the answer", async () => {
        await writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault });
        scriptModel(assessReservation, repairReservation);
        session.answers = [RULE, "exit"];
        await runDoctor(root);
        expect(session.log.indexOf("question")).toBeGreaterThan(-1);
        expect(session.log.indexOf("question")).toBeLessThan(session.log.indexOf("repair"));
        expect(session.log.indexOf("question")).toBeLessThan(firstPatch());
        expect(patchApprovals()).toHaveLength(1);
        expect(await grade(ambiguous)).toEqual(allPassed);
        expectOracleHidden(ambiguous);
    });

    test("the loop feeds a violated answer back instead of accepting a green suite", async () => {
        await writeFiles({ ...ambiguous.source.clean, ...ambiguous.source.fault });
        const replies = [incompleteFix, followUpFix];
        scriptModel(assessReservation, () => replies.shift());
        session.answers = [RULE, "exit"];
        await runDoctor(root);
        const repairs = requests.filter(r => r.kind === "repair");
        expect(repairs).toHaveLength(2);
        expect(repairs[1].text).toContain(ruleCheck.failure);
        expect(repairs[1].text).toContain(RULE);
        expect(session.questions).toHaveLength(1);
        expect(await grade(ambiguous)).toEqual(allPassed);
    });

    test("a different product decision uses the same path, with no rule from the reservation case", async () => {
        const source = "exports.lateFee = (daysLate, balance) => daysLate * 2 + balance;\n";
        await writeFiles({
            "package.json": '{"name":"late-fees","private":true,"scripts":{"test":"node check.cjs"}}',
            "package-lock.json": '{"name":"late-fees","lockfileVersion":3,"requires":true,"packages":{"":{"name":"late-fees"}}}',
            "check.cjs": "const {lateFee}=require('./fees.cjs');if(lateFee(3,100)!==6)throw Error('fee must be 2 per day late');\n",
            "fees.cjs": source,
        });
        const capped = "The fee never exceeds the outstanding balance";
        scriptModel(prompt => JSON.stringify(prompt.includes(`Answer: ${capped}`)
            ? { decision: "proceed", check: { executable: "node", failure: "fee above balance",
                args: ["-e", "if(require('./fees.cjs').lateFee(50,10)>10){console.error('fee above balance');process.exit(1)}"] } }
            : { decision: "ask", question: "Can a late fee grow past the outstanding balance?", options: ["The fee has no upper limit", capped] }),
        prompt => edit("fees.cjs", "daysLate * 2 + balance", prompt.includes(capped) ? "Math.min(daysLate * 2, balance)" : "daysLate * 2"));
        session.answers = ["2", "exit"];
        await runDoctor(root);
        expect(session.log.indexOf("question")).toBeLessThan(firstPatch());
        expect(session.warnings).toEqual([]);
        expect(await readFile(path.join(root, "fees.cjs"), "utf8")).toBe(source.replace("daysLate * 2 + balance", "Math.min(daysLate * 2, balance)"));
    });
});
