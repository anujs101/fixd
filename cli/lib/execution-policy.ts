import { sessionInteraction } from "./session-interaction.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface CommandAction {
    readonly executable: string;
    readonly args: readonly string[];
}

const LOCAL_TOOLS = new Set(["tsc", "eslint", "jest", "prisma", "next", "vite", "ts-node"]);

// The legacy text protocol accepts a deliberately small argv grammar.
// Use a structured action for values that cannot be expressed in this grammar.
export function parseCommand(text: string, cwd: string): CommandAction {
    if (text.length > 2048 || /[^\x20-\x7e\t]/.test(text)) {
        throw new Error("Use one command with printable arguments");
    }
    const parts = text.trim().split(/[ \t]+/);
    if (!parts.every(part => /^[A-Za-z0-9_./:@%+,=~#-]+$/.test(part))) {
        throw new Error("Use a single executable with literal arguments. Shell operators and quoting are unsupported.");
    }
    const [name, ...args] = parts;
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) {
        throw new Error("Use an executable name on PATH");
    }
    const local = path.resolve(cwd, "node_modules", ".bin", name);
    return { executable: LOCAL_TOOLS.has(name) && existsSync(local) ? local : name, args };
}

/** Go cannot run without its cache folders and normally derives them from HOME, which commands do not receive. */
function goFolders(): NodeJS.ProcessEnv {
    const home = homedir();
    const cache = process.platform === "darwin" ? path.join(home, "Library", "Caches") : process.env.XDG_CACHE_HOME || path.join(home, ".cache");
    return {
        GOCACHE: process.env.GOCACHE || path.join(cache, "go-build"),
        GOPATH: process.env.GOPATH || path.join(home, "go"),
        ...(process.env.GOMODCACHE ? { GOMODCACHE: process.env.GOMODCACHE } : {}),
    };
}

export function commandEnvironment(): NodeJS.ProcessEnv {
    const home = sessionInteraction()?.commandHome;
    return {
        ...(home ? { HOME: home, npm_config_offline: "true" } : goFolders()),
        PATH: process.env.PATH,
        LANG: process.env.LANG,
        TERM: process.env.TERM,
    };
}


/** Execa otherwise merges process.env into an explicit environment. */
export function execaCommandEnvironment() {
    return { env: commandEnvironment(), extendEnv: false as const, cancelSignal: sessionInteraction()?.signal };
}
