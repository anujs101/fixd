import { AsyncLocalStorage } from "node:async_hooks";

interface SessionInteraction {
    signal?: AbortSignal;
    commandHome?: string;
    confirm(question: string): Promise<boolean>;
    prompt(question: string): Promise<string>;
    allowPatch(operations: readonly { op: string; files: string[] }[]): boolean;
    allowCommand(executable: string, args: readonly string[], purpose?: "requirement-check"): boolean;
    fileRead(relative: string): void;
    observe(event: Record<string, string | number | boolean | null>): void;
}

const interaction = new AsyncLocalStorage<SessionInteraction>();
export const withSessionInteraction = <T>(options: SessionInteraction, run: () => T): T => interaction.run(options, run);
export const sessionInteraction = () => interaction.getStore();
