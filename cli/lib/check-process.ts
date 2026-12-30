import { spawn } from "node:child_process";

export type CheckOutcome = {
    stdout: string;
    stderr: string;
    code: number | null;
    signal: NodeJS.Signals | null;
    /** Set when Fixd ended the check. */
    stopped?: "timeout" | "cancelled";
    /** Set when the command could not be started. */
    startError?: NodeJS.ErrnoException;
};

const KEEP_BYTES = 128 * 1024;
const GRACE_MS = 2000;
const LINGER_MS = 1000;

/** Keeps the start and end of a stream. Test suites can print far more than anyone reads. */
function capture(stream: NodeJS.ReadableStream) {
    const head: Buffer[] = [];
    let headBytes = 0;
    let tail: Buffer[] = [];
    let tailBytes = 0;
    let dropped = false;
    stream.on("data", (chunk: Buffer) => {
        const room = KEEP_BYTES - headBytes;
        if (room > 0) {
            head.push(chunk.subarray(0, room));
            headBytes += Math.min(room, chunk.length);
            chunk = chunk.subarray(room);
        }
        if (!chunk.length) return;
        tail.push(chunk);
        tailBytes += chunk.length;
        if (tailBytes > 2 * KEEP_BYTES) {
            tail = [Buffer.from(Buffer.concat(tail).subarray(-KEEP_BYTES))];
            tailBytes = KEEP_BYTES;
            dropped = true;
        }
    });
    return () => Buffer.concat(head).toString("utf8") + (dropped ? "\n[output truncated]\n" : "") + Buffer.concat(tail).toString("utf8");
}

/**
 * Runs one approved project command. It gets its own process group, so ending it, or Fixd itself ending,
 * also ends the compilers, test workers and servers it started.
 */
export function runCheckProcess(executable: string, args: string[], { cwd, env, timeoutMs, signal }: {
    cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal;
}): Promise<CheckOutcome> {
    signal?.throwIfAborted();
    return new Promise(resolve => {
        const grouped = process.platform !== "win32";
        // Without input, a command that asks a question ends instead of waiting for an answer nobody can give.
        const child = spawn(executable, args, { cwd, env, shell: false, detached: grouped, stdio: ["ignore", "pipe", "pipe"] });
        const stdout = capture(child.stdout);
        const stderr = capture(child.stderr);
        let stopped: CheckOutcome["stopped"];
        const timers: NodeJS.Timeout[] = [];

        const kill = (name: NodeJS.Signals) => {
            if (child.pid === undefined) return;
            try { if (grouped) process.kill(-child.pid, name); else child.kill(name); }
            catch { /* Everything in the group has already ended. */ }
        };
        const end = () => {
            kill("SIGKILL");
            child.stdout.destroy();
            child.stderr.destroy();
        };
        const cancel = () => { stopped ??= "cancelled"; end(); };
        const passOn = (name: NodeJS.Signals) => { kill("SIGKILL"); process.kill(process.pid, name); };
        const onExit = () => kill("SIGKILL");

        const finish = (code: number | null, exitSignal: NodeJS.Signals | null, startError?: NodeJS.ErrnoException) => {
            timers.forEach(clearTimeout);
            signal?.removeEventListener("abort", cancel);
            process.off("exit", onExit).off("SIGTERM", passOn).off("SIGHUP", passOn);
            resolve({ stdout: stdout(), stderr: stderr(), code, signal: exitSignal, stopped, startError });
        };
        signal?.addEventListener("abort", cancel, { once: true });
        process.once("exit", onExit).once("SIGTERM", passOn).once("SIGHUP", passOn);
        timers.push(setTimeout(() => {
            stopped ??= "timeout";
            kill("SIGTERM");
            timers.push(setTimeout(end, GRACE_MS));
        }, timeoutMs));
        // The command is done, but something it started may still hold its output open.
        child.once("exit", () => { timers.push(setTimeout(end, LINGER_MS)); });
        child.once("error", error => finish(null, null, error));
        child.once("close", finish);
    });
}
