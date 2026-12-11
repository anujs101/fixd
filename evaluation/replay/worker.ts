import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { redactContext } from "../../cli/lib/context-budget.js";
import { withSessionInteraction } from "../../cli/lib/session-interaction.js";
import type { TaskName } from "../../cli/lib/endpoints.js";
import type { Message } from "../../cli/lib/llm.js";

export const FRAME = "FIXD_EVALUATION ";
export const TASK_NAMES = ["classify", "explain", "generate", "diagnose", "chat"] as const;
const endpoint = "https://fixd-eval.invalid";
const emit = (record: object) => process.stdout.write(FRAME + JSON.stringify(record) + "\n");

export type WorkerSettings = { project: string; approve: boolean; allowed: string[] };
export type Trace = { kind: string; [key: string]: unknown };

async function main() {
    const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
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
        globalThis.fetch = async (url, options) => {
            if (String(url) !== endpoint + "/chat/completions") return new Response(null, { status: 403 });
            const request: { model: TaskName; messages: Message[]; max_tokens: number } = JSON.parse(String(options?.body));
            emit({ kind: "request", task: request.model, messages: request.messages, maxOutput: request.max_tokens });
            const response = await receive();
            if (typeof response.text !== "string") return new Response(null, { status: 400 });
            return Response.json({ choices: [{ message: { content: response.text }, finish_reason: "stop" }] });
        };

        // Only protocol frames go to the controller. Tool stdout is already captured by doctor.
        console.log = console.info = console.warn = console.error = () => {};
        const { runDoctor } = await import("../../cli/doctor.js");
        const counts = new Map<string, number>();
        const reads = new Set<string>();
        const trace: Trace[] = [];
        const add = (entry: Trace) => { if (trace.length < 2000) trace.push(entry); };
        const allowed = new Set(settings.allowed);
        await withSessionInteraction({
            async confirm(question) {
                const setup = question.startsWith("Trust this checkout") || question.startsWith("Allow these project commands");
                const approved = setup || (question.startsWith("apply these ") && settings.approve);
                add({ kind: "confirmation", category: setup ? "setup" : "action", approved });
                return approved;
            },
            async prompt() { return "exit"; },
            allowPatch(operations) {
                const authorized = operations.every(operation => operation.files.every(file => allowed.has(file)));
                for (const operation of operations) {
                    const identity = JSON.stringify(operation);
                    const seen = (counts.get(identity) ?? 0) + 1;
                    counts.set(identity, seen);
                    add({ kind: "proposal", action: operation.op,
                        files: operation.files.map(file => redactContext(file).slice(0, 260)), authorized });
                }
                return authorized;
            },
            allowCommand() {
                add({ kind: "proposal", action: "command", authorized: false });
                return false;
            },
            fileRead(relative) { if (reads.size < 256) reads.add(redactContext(relative).slice(0, 260)); },
            observe(entry) {
                // Store only status/counter telemetry from production events, never commands or model text.
                if (["semantic-check", "plugin-check", "legacy-check", "verification", "patch-approval", "patch-batch", "summary"].includes(String(entry.kind)))
                    add({ ...entry, kind: String(entry.kind) });
            },
        }, () => runDoctor(root, true, false, { semanticChecks: true }));
        emit({ kind: "done", trace, filesRead: [...reads] });
    } finally {
        input.close();
    }
}

if (process.argv.includes("--worker")) {
    main().catch(() => { emit({ kind: "worker-error" }); process.exitCode = 1; });
}
