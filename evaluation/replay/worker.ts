import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { evidenceEvent, hasEvidenceSchema, type EvidenceEvent } from "../../cli/lib/replay-events.js";
import { withSessionInteraction } from "../../cli/lib/session-interaction.js";
import type { TaskName } from "../../cli/lib/endpoints.js";
import type { Message } from "../../cli/lib/llm.js";

export const FRAME = "FIXD_EVALUATION ";
export const TASK_NAMES = ["classify", "explain", "generate", "diagnose", "chat"] as const;
const endpoint = "https://fixd-eval.invalid";
const emit = (record: object) => process.stdout.write(FRAME + JSON.stringify(record) + "\n");

export type WorkerSettings = { project: string; approve: boolean; allowed: string[];
    /** The missing rule stays with the controller until Fixd asks for it. */
    interaction?: { request: string; commands: string[][]; checkRuntimes: string[] } };
export type Trace = EvidenceEvent;

async function main() {
    const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    const cancellation = new AbortController();
    input.once("close", () => cancellation.abort());
    const lines = input[Symbol.asyncIterator]();
    const receive = async () => {
        const row = await lines.next();
        if (row.done) throw new Error("Evaluation controller disconnected");
        return JSON.parse(row.value);
    };
    try {
        const settings: WorkerSettings = await receive();
        const root = await fs.realpath(settings.project);
        const configDir = path.join(os.homedir(), ".config", "fixd");
        await fs.mkdir(configDir, { recursive: true });
        await fs.writeFile(path.join(configDir, "config.json"), JSON.stringify({
            version: 1, endpoints: [{ name: "evaluation", baseUrl: endpoint, compatibility: "openai", models: TASK_NAMES }],
            routing: Object.fromEntries(TASK_NAMES.map(task => [task, { endpoint: "evaluation", model: task }])),
        }), { flag: "wx", mode: 0o600 });
        let requestNumber = 0;
        globalThis.fetch = async (url, options) => {
            if (String(url) !== endpoint + "/chat/completions") return new Response(null, { status: 403 });
            const request: { model: TaskName; messages: Message[]; max_tokens: number } = JSON.parse(String(options?.body));
            emit({ kind: "request", requestNumber: ++requestNumber, task: request.model, messages: request.messages, maxOutput: request.max_tokens });
            const response = await receive();
            if (typeof response.text !== "string") return new Response(null, { status: 400 });
            return Response.json({ choices: [{ message: { content: response.text }, finish_reason: "stop" }] });
        };

        // Only protocol frames go to the controller. Tool stdout is already captured by doctor.
        console.log = console.info = console.warn = console.error = () => {};
        const { runDoctor } = await import("../../cli/doctor.js");
        let sequence = 0;
        const add = (entry: unknown) => {
            if (!entry || typeof entry !== "object" || !hasEvidenceSchema((entry as Trace).kind)) return;
            const sanitized = evidenceEvent(entry);
            if (!sanitized || sequence >= 4096) {
                emit({ kind: "telemetry-error", eventKind: (entry as Trace).kind });
                return;
            }
            emit({ kind: "telemetry", sequence: ++sequence, event: sanitized });
        };
        const allowed = new Set(settings.allowed);
        const { interaction } = settings;
        await withSessionInteraction({
            signal: cancellation.signal,
            commandHome: os.homedir(),
            async confirm(question) {
                const setup = question.startsWith("Trust this checkout") || question.startsWith("Allow these project commands");
                const approved = setup || (question.startsWith("apply these ") && settings.approve) ||
                    // An interactive turn approves edits one at a time. Commands were already limited by allowCommand.
                    interaction !== undefined && (question === "apply this change?" ? settings.approve : question === "run this executable with these arguments?");
                add({ kind: "confirmation", category: setup ? "setup" : "action", approved });
                return approved;
            },
            async prompt(question) {
                if (!interaction || question === "you") return "exit";
                emit({ kind: "question", question });
                const { answer } = await receive();
                return typeof answer === "string" ? answer : "exit";
            },
            allowPatch(operations) {
                const authorized = operations.every(operation => operation.files.every(file => allowed.has(file)));
                for (const operation of operations) {
                    add({ kind: "proposal", action: operation.op, authorized });
                }
                return authorized;
            },
            allowCommand(executable, args, purpose) {
                const argv = JSON.stringify([executable, ...args]);
                const authorized = interaction !== undefined && (purpose === "requirement-check"
                    ? interaction.checkRuntimes.includes(executable)
                    : interaction.commands.some(command => JSON.stringify(command) === argv));
                add({ kind: "proposal", action: purpose ?? "command", authorized });
                return authorized;
            },
            fileRead() {},
            observe: add,
        }, () => runDoctor(root, true, false, { semanticChecks: true, request: interaction?.request }));
        emit({ kind: "done", sequence });
    } finally {
        input.close();
    }
}

if (process.argv.includes("--worker")) {
    main().catch(() => { emit({ kind: "worker-error" }); process.exitCode = 1; });
}
