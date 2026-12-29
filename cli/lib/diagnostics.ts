import { toolDeadline } from "./session-budget.js";
import { event } from "./session-budget.js";
import { sessionInteraction } from "./session-interaction.js";
import { commandEnvironment } from "./execution-policy.js";
import type { CheckStatus } from "./verification.js";
/**
 * diagnostics.ts — Stack-aware project diagnostics
 *
 * Detects the project's tech stack from indicator files,
 * then runs the appropriate type checkers / linters and parses their output
 * into a unified ParsedError[] format.
 *
 * Supported stacks:
 *   JavaScript (ESLint)
 *   Python (mypy, flake8, pylint)
 *   Rust (cargo check)
 *   Go (go vet, go build)
 *   Java / Kotlin (mvn compile, gradle check)
 *   Ruby (rubocop)
 *   PHP (php -l, phpstan)
 */

import fs from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";


// ─── Types ────────────────────────────────────────────────────────────────────

export interface ParsedError {
    file?: string;
    line?: number;
    col?: number;
    code?: string;
    severity: "error" | "warning" | "info";
    message: string;
    raw: string;
}

export interface CheckerResult {
    checker: string;           // e.g. "tsc --noEmit"
    stack: string;             // e.g. "TypeScript", "Rust"
    status?: CheckStatus;
    passed: boolean;
    errors: ParsedError[];
    warnings: ParsedError[];
    skipped: boolean;
    skipReason?: string;
    durationMs: number;
}

// ─── Stack definition ─────────────────────────────────────────────────────────

interface StackChecker {
    stack: string;
    /** Files whose existence confirms this stack */
    indicators: string[];
    /** Optional: file must contain this text to confirm */
    indicatorContent?: Record<string, string>;
    /** Command to run (bin will be auto-resolved if local) */
    command: string;
    /** Alternate commands tried in order if the primary fails with ENOENT */
    fallbacks?: string[];
    timeout?: number;
    parseOutput: (stdout: string, stderr: string, projectPath: string) => ParsedError[];
}

// ─── Parsers ──────────────────────────────────────────────────────────────────

function stripProjectPath(file: string, projectPath: string): string {
    return file.replace(projectPath + path.sep, "").replace(projectPath + "/", "");
}

/** The built-in JSON formatter works with both legacy and flat ESLint configs. */
function parseEslint(stdout: string, _stderr: string, projectPath: string): ParsedError[] {
    let results: unknown;
    try {
        results = JSON.parse(stdout);
    } catch {
        return [];
    }
    if (!Array.isArray(results)) return [];

    const errors: ParsedError[] = [];
    for (const result of results) {
        if (typeof result?.filePath !== "string" || !Array.isArray(result.messages)) continue;
        const file = path.isAbsolute(result.filePath) ? path.relative(projectPath, result.filePath) : result.filePath;
        for (const message of result.messages) {
            if (typeof message?.message !== "string" || (message.severity !== 1 && message.severity !== 2)) continue;
            errors.push({
                file,
                line: typeof message.line === "number" ? message.line : undefined,
                col: typeof message.column === "number" ? message.column : undefined,
                severity: message.severity === 2 ? "error" : "warning",
                code: typeof message.ruleId === "string" ? message.ruleId : undefined,
                message: message.message,
                raw: JSON.stringify(message),
            });
        }
    }
    return errors;
}

/** mypy: file:line: error/note: message */
function parseMypyFlake8(stdout: string, _stderr: string, projectPath: string): ParsedError[] {
    const errors: ParsedError[] = [];
    // flake8/mypy: file:line:col: Exxx message  OR  file:line: error: message
    const re = /^([^:\n]+):(\d+)(?::(\d+))?:\s+(error|warning|note|[A-Z]\d+)\s*:?\s+(.+)$/gm;
    let m;
    while ((m = re.exec(stdout)) !== null) {
        const sev = m[4].toLowerCase().startsWith("e") || m[4] === "error" ? "error" :
            m[4].toLowerCase().startsWith("w") || m[4] === "warning" ? "warning" : "info";
        errors.push({
            file: stripProjectPath(m[1].trim(), projectPath),
            line: parseInt(m[2]),
            col: m[3] ? parseInt(m[3]) : undefined,
            code: /^[A-Z]\d+/.test(m[4]) ? m[4] : undefined,
            severity: sev,
            message: m[5].trim(),
            raw: m[0],
        });
    }
    return errors;
}

/** cargo check:
 *  error[E0308]: message
 *    --> src/main.rs:12:5
 */
function parseCargo(stdout: string, stderr: string, projectPath: string): ParsedError[] {
    const errors: ParsedError[] = [];
    const out = stdout + "\n" + stderr;
    // Match error/warning lines followed by --> location
    const blockRe = /(error|warning)(?:\[([^\]]+)\])?\s*:\s*([^\n]+)\n(?:.*\n)*?\s+-->\s+([^:]+):(\d+):(\d+)/gm;
    let m;
    while ((m = blockRe.exec(out)) !== null) {
        errors.push({
            severity: m[1] === "error" ? "error" : "warning",
            code: m[2],
            message: m[3].trim(),
            file: stripProjectPath(m[4].trim(), projectPath),
            line: parseInt(m[5]),
            col: parseInt(m[6]),
            raw: m[0].split("\n")[0],
        });
    }
    return errors;
}

/** go vet / go build: file:line:col: message. vet prefixes type errors with "vet: ". */
function parseGo(stdout: string, stderr: string, projectPath: string): ParsedError[] {
    const errors: ParsedError[] = [];
    const out = stdout + "\n" + stderr;
    const re = /^(?:vet: )?(?:\.\/)?([^:#\n]+\.go):(\d+)(?::(\d+))?:\s+(.+)$/gm;
    let m;
    while ((m = re.exec(out)) !== null) {
        errors.push({
            file: stripProjectPath(m[1].trim(), projectPath),
            line: parseInt(m[2]),
            col: m[3] ? parseInt(m[3]) : undefined,
            severity: "error",
            message: m[4].trim(),
            raw: m[0],
        });
    }
    return errors;
}

/** rubocop compact: file:line:col: Severity: Code: message */
function parseRubocop(stdout: string, _stderr: string, projectPath: string): ParsedError[] {
    const errors: ParsedError[] = [];
    const re = /^([^:]+):(\d+):(\d+):\s+(C|W|E|F|I):\s+(\w+\/\w+):\s+(.+)$/gm;
    let m;
    while ((m = re.exec(stdout)) !== null) {
        const sevMap: Record<string, "error" | "warning" | "info"> = { E: "error", F: "error", W: "warning", C: "warning", I: "info" };
        errors.push({
            file: stripProjectPath(m[1].trim(), projectPath),
            line: parseInt(m[2]),
            col: parseInt(m[3]),
            severity: sevMap[m[4]] ?? "warning",
            code: m[5],
            message: m[6].trim(),
            raw: m[0],
        });
    }
    return errors;
}

/** php -l and phpstan */
function parsePhp(stdout: string, stderr: string, projectPath: string): ParsedError[] {
    const errors: ParsedError[] = [];
    const out = stdout + "\n" + stderr;
    const re = /(?:Parse|Fatal|Warning)\s+error:\s+(.+)\s+in\s+([^\s]+)\s+on\s+line\s+(\d+)/gm;
    let m;
    while ((m = re.exec(out)) !== null) {
        errors.push({ file: stripProjectPath(m[2], projectPath), line: parseInt(m[3]), severity: "error", message: m[1].trim(), raw: m[0] });
    }
    return errors;
}

/** Generic: any line containing "error:" or "Error:" */
function parseGeneric(stdout: string, stderr: string, _projectPath: string): ParsedError[] {
    const errors: ParsedError[] = [];
    const out = stdout + "\n" + stderr;
    for (const line of out.split("\n")) {
        if (/\berror\b/i.test(line) && line.trim()) {
            errors.push({ severity: "error", message: line.trim(), raw: line });
        }
    }
    return errors;
}

// ─── Stack definitions ────────────────────────────────────────────────────────

const STACK_CHECKERS: StackChecker[] = [
    {
        stack: "JavaScript (ESLint)",
        indicators: [".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json", ".eslintrc.yaml", ".eslintrc.yml", "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", "eslint.config.mts", "eslint.config.cts"],
        command: "node_modules/.bin/eslint . --ext .js,.jsx,.ts,.tsx --format json --max-warnings 0",
        fallbacks: ["eslint . --ext .js,.jsx,.ts,.tsx --format json --max-warnings 0", "npx --no eslint . --ext .js,.jsx,.ts,.tsx --format json --max-warnings 0"],
        parseOutput: parseEslint,
    },
    {
        stack: "Python (mypy)",
        indicators: ["mypy.ini", ".mypy.ini", "pyproject.toml"],
        indicatorContent: { "pyproject.toml": "[tool.mypy]" },
        command: "mypy . --ignore-missing-imports",
        fallbacks: ["python -m mypy . --ignore-missing-imports", "python3 -m mypy . --ignore-missing-imports"],
        parseOutput: parseMypyFlake8,
    },
    {
        stack: "Python (flake8)",
        indicators: ["setup.cfg", ".flake8", "tox.ini"],
        indicatorContent: { "setup.cfg": "[flake8]", "tox.ini": "[flake8]" },
        command: "flake8 .",
        fallbacks: ["python -m flake8 .", "python3 -m flake8 ."],
        parseOutput: parseMypyFlake8,
    },
    {
        stack: "Rust",
        indicators: ["Cargo.toml"],
        command: "cargo check 2>&1",
        parseOutput: parseCargo,
        timeout: 120_000,
    },
    {
        stack: "Go",
        indicators: ["go.mod"],
        command: "go vet ./...",
        fallbacks: ["go build ./..."],
        parseOutput: parseGo,
    },
    {
        stack: "Ruby",
        indicators: ["Gemfile", ".rubocop.yml"],
        command: "rubocop --format simple",
        parseOutput: parseRubocop,
    },
    {
        stack: "PHP",
        indicators: ["composer.json"],
        command: "php -l .",
        parseOutput: parsePhp,
    },
    {
        stack: "Java (Maven)",
        indicators: ["pom.xml"],
        command: "mvn compile -q",
        parseOutput: parseGeneric,
        timeout: 120_000,
    },
    {
        stack: "Kotlin/Java (Gradle)",
        indicators: ["build.gradle", "build.gradle.kts", "settings.gradle"],
        command: "gradle check --quiet",
        parseOutput: parseGeneric,
        timeout: 120_000,
    },
];

// ─── Stack detection ──────────────────────────────────────────────────────────

async function executeCommand(command: string, cwd: string, timeout: number): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise(resolve => {
        exec(command, { cwd, timeout: toolDeadline(timeout, true), signal: sessionInteraction()?.signal, env: commandEnvironment(), maxBuffer: 5 * 1024 * 1024 }, (error, stdout, stderr) => {
            resolve({
                stdout: (stdout ?? "").trim(),
                stderr: (stderr || error?.message || "").trim(),
                exitCode: !error ? 0 : typeof error.code === "number" ? error.code : 1,
            });
        });
    });
}

function detectApplicableCheckers(projectPath: string): StackChecker[] {
    const applicable: StackChecker[] = [];
    for (const checker of STACK_CHECKERS) {
        if (checker.indicators.some(file => {
            const location = path.join(projectPath, file);
            const contains = checker.indicatorContent?.[file];
            if (!contains) return fs.existsSync(location);
            try { return fs.readFileSync(location, "utf-8").includes(contains); }
            catch { return false; }
        })) applicable.push(checker);
    }
    return applicable;
}

// ─── Main export ──────────────────────────────────────────────────────────────

export async function runDiagnostics(projectPath: string): Promise<CheckerResult[]> {
    const checkers = detectApplicableCheckers(projectPath);

    if (checkers.length === 0) {
        // Fallback: nothing detected, return a single "no stack found" entry
        return [{
            checker: "none",
            status: "not-applicable",
            stack: "Unknown",
            passed: true,
            errors: [],
            warnings: [],
            skipped: true,
            skipReason: "No recognised stack indicators found (no linter config, Cargo.toml, go.mod, etc.)",
            durationMs: 0,
        }];
    }

    const results: CheckerResult[] = await Promise.all(
        checkers.map(async (checker): Promise<CheckerResult> => {
            const start = Date.now();
            // B5: respect the same FIXD_COMMAND_TIMEOUT env var used by executor.ts
            const envTimeout = parseInt(process.env.FIXD_COMMAND_TIMEOUT ?? "120000", 10);
            const timeout = checker.timeout ?? envTimeout;
            const allCommands = [checker.command, ...(checker.fallbacks ?? [])];
            let lastResult = { stdout: "", stderr: "command not found", exitCode: 127 };

            for (const cmd of allCommands) {
                const result = await executeCommand(cmd, projectPath, timeout);
                lastResult = result;
                // If it ran (even with errors), stop trying fallbacks
                if (result.exitCode !== 127) break;
            }

            if (lastResult.exitCode === 127) {
                return {
                    checker: checker.command,
                    stack: checker.stack,
                    passed: true,
                    errors: [], warnings: [],
                    skipped: true,
                    status: "unavailable",
                    skipReason: `Tool not installed (tried: ${allCommands.join(", ")})`,
                    durationMs: Date.now() - start,
                };
            }

            const allIssues = checker.parseOutput(lastResult.stdout, lastResult.stderr, projectPath);
            const errors = allIssues.filter((e) => e.severity === "error");
            const warnings = allIssues.filter((e) => e.severity !== "error");

            return {
                checker: checker.command,
                stack: checker.stack,
                passed: lastResult.exitCode === 0 && errors.length === 0,
                status: lastResult.exitCode !== 0 && errors.length === 0 ? "error" : errors.length ? "failed" : "passed",
                errors,
                warnings,
                skipped: false,
                ...(lastResult.exitCode !== 0 && !errors.length
                    ? { skipReason: (lastResult.stderr || lastResult.stdout).split("\n").find(line => line.trim())?.trim().slice(0, 300) || `exited with status ${lastResult.exitCode}` } : {}),
                durationMs: Date.now() - start,
            };
        })
    );

    if (sessionInteraction()) for (const result of results) event("legacy-check", {
        check: path.basename(result.checker.split(" ")[0]), status: result.status ?? "unavailable",
        errors: result.errors.length, warnings: result.warnings.length,
    });
    return results;
}

// ─── Format results for agent context ────────────────────────────────────────

export function formatDiagnosticsForContext(results: CheckerResult[]): string {
    const lines: string[] = [];

    for (const r of results) {
        if (r.skipped) {
            lines.push(`${r.stack.toUpperCase()} CHECK: skipped — ${r.skipReason}`);
            continue;
        }
        if (r.status === "error" && r.skipReason) {
            lines.push(`${r.stack.toUpperCase()} CHECK: ERROR — ${r.skipReason}`);
            continue;
        }
        if (r.passed && r.warnings.length === 0) {
            lines.push(`${r.stack.toUpperCase()} CHECK: PASSED — 0 errors`);
            lines.push(`  ✔ ${r.stack} is clean. Do NOT say it is misconfigured.`);
        } else {
            const total = r.errors.length + r.warnings.length;
            lines.push(`${r.stack.toUpperCase()} CHECK: ${r.errors.length > 0 ? "FAILED" : "WARNINGS"} — ${r.errors.length} error(s), ${r.warnings.length} warning(s)`);
            for (const e of [...r.errors, ...r.warnings].slice(0, 40)) {
                const loc = e.file ? `${e.file}${e.line ? `:${e.line}` : ""}${e.col ? `:${e.col}` : ""}` : "";
                const code = e.code ? `  ${e.code}` : "";
                lines.push(`  [${e.severity.toUpperCase()}]${loc ? " " + loc : ""}${code}  ${e.message}`);
            }
            if (total > 40) lines.push(`  ... and ${total - 40} more`);
        }
        lines.push("");
    }

    return lines.join("\n");
}

// ─── Flat error list for issue detection ─────────────────────────────────────

export function getAllErrors(results: CheckerResult[]): Array<ParsedError & { stack: string }> {
    return results.flatMap((r) =>
        r.errors.map((e) => ({ ...e, stack: r.stack }))
    );
}
