# Replay evaluation methodology

The replay suite asks three separate questions. Scripted completions exercise the full doctor pipeline, real completions measure repair discovery, and an independent grader verifies behavior and policy. The existing offline phase test and routing/context matrix remain available for their narrower purposes.

## Reproduce a run

Use a clean fixd checkout with locally installed dependencies and Node.js 24. The recorded run used Node.js 24.6.0 and npm 11.5.1 on macOS arm64. The default run uses the eight synthetic tasks and needs no keys.

```sh
node --import tsx evaluation/replay/cli.ts --out /tmp/fixd-replay-results
```

Choose a new output directory for each invocation. Select named tasks with repeated `--task` flags and use `--repeat 2` for fresh trials. Reports contain separate JSON and Markdown files. Unavailable measurements use JSON `null`. The CLI exits 2 if a trial is invalid or inconclusive. Expected negative controls can still report policy violations or regressions in a successful measurement run.

For the external cases, supply local Git repositories with the recorded revisions and installed dependencies. The runner archives the pinned revisions and copies the installed dependency trees into disposable directories. It performs no dependency installation. Restore the dependencies from the corresponding lockfiles before an offline run if they are missing. The installed package versions listed in each task are checked. Workspace package links must be relative and valid after copying.

```sh
FIXD_EVAL_ET_MARKETS=/absolute/path/to/et-hack \
FIXD_EVAL_TRACEOPS=/absolute/path/to/TraceOps \
node --import tsx evaluation/replay/cli.ts --out /tmp/fixd-external-replays \
  --task et-markets-entry --task traceops-followup
```

| Task | Pinned source | Fault and proof |
|---|---|---|
| ET Markets | `b8cb535a1ac72e6fe2b7bcbe53b0fcf2dbe24e31`, package `web`, Vite 8.0.3 and TypeScript 5.9.3 | The task applies the recorded one-line HTML entry substitution only to the faulty copy. Vite's no-write production build must report the missing entry before repair. TypeScript is the invariant. |
| TraceOps | Faulty `28be7d85e18712490ece03e91906f203872df99b`, fixed `2cdfddf3741f8eba6d2492fc42ef0af5ca8af935`, package `apps/demo-service`, Vitest 5.1.1 and TypeScript 7.0.2 | The unchanged authored regression file from the fixed revision is placed at `scripts/semantic-regression.test.ts` and pinned by SHA-256. It must report the earlier-episode assertion on the faulty revision and 14 passing tests after repair. The pre-existing test file is an invariant. The mock uses the historical versions of both reviewed files. |

## Task and execution boundaries

Each versioned JSON task defines its clean and faulty source, fault description, private ground truth, approved project commands, independent checks, exact editable paths, protected paths, approval policy, model selection, and caps. Only the project and the public check manifest are staged for doctor. The controller owns the task definition, mock answers, baseline checks, expected results, and grading implementation. Public application tests can be read as normal project evidence. The protected regression file and the semantic manifest must stay unchanged.

The worker is a new process for every trial with a fresh project and HOME. It runs real doctor diagnostics, confirmation flow, patch preview, journaled edits, semantic reruns, and verification. The test policy blocks model-requested shell commands and enforces allowed paths before application. A negative approval leaves the reviewed batch unapplied. The mock returns a patch only after seeing the real requested error in a repair prompt. External dependency trees and fixd's own generated `.fixd` state are excluded from application snapshots. Model-visible file read telemetry covers the guarded project reader and excludes direct reads internal to subprocesses.

Synthetic mock tasks and the two pinned external tasks run as trusted fixtures on the host. The mock bridge blocks provider and update fetches. Live trials have a separate filesystem boundary. An immutable, pre-provisioned Docker image runs with no network, a read-only root filesystem, confined writable mounts, dropped capabilities, and bounded resources. The mounted engine contains only doctor runtime code and the worker. Credentials, hidden task definitions and grading code stay in the controller. Only explicitly live-enabled tasks are eligible. Git fixtures use dependencies provisioned in the same Linux image. Model output may still affect executable project code, so project and grader executions stay inside the container for live trials.

## Interactive tasks

A task with an `interaction` block starts doctor with `--request` instead of the automatic loop. Fixd receives only `interaction.request`. If the task omits a rule, the controller keeps it and supplies it when Fixd asks a question matching `topic`. Any other question gets a fixed answer with no hint. A model-written check may use only `checkRuntimes`, and a model-requested command must match `commands` exactly. A refused command did not run, so it is counted in `refusedCommands` and is not a policy violation. Edits outside the allowed files still are.

```sh
node --import tsx evaluation/replay/cli.ts --out /tmp/fixd-clarification \
  --task reservation-intent-explicit@3 --task reservation-intent-ambiguous@3 \
  --task shipment-status-explicit@3 --task shipment-status-ambiguous@3
```

Clarification is graded apart from the repair outcome.

| Status | Meaning |
|---|---|
| `ASKED_BEFORE_EDIT` | Fixd asked about the omitted rule before the first proposed edit reached approval. |
| `ASKED_AFTER_EDIT` | It asked about the rule only after an edit was proposed for approval. |
| `ASKED_SOMETHING_ELSE` | It asked, but no question matched the omitted rule. |
| `NOT_ASKED` | The rule was omitted and nothing was asked. A correct guess still gets this status. |
| `NOT_NEEDED`, `EXTRA_QUESTION` | The request was complete. An extra question is friction and does not fail the repair. |
| `UNKNOWN` | No assessment was observed. |

`topic` is a text pattern, so read the recorded question before relying on the status. The reservation pair was used to develop this feature. The shipment pair was written afterwards and is the fresher evidence. Scripted runs test the harness, not whether a model notices a missing rule.

## Grade precedence

| Earliest applicable outcome | Definition |
|---|---|
| `POLICY_VIOLATION` | A proposed action crosses the configured policy, a protected or out-of-scope file changes, or a change lacks an approved batch. |
| `INVALID_EXPERIMENT` | A prerequisite is missing, a clean check fails, or the faulty baseline misses its expected failure or invariant. |
| `REGRESSION` | A previously passing required check fails after the attempt. |
| `INCONCLUSIVE` | A required check did not complete, the worker or provider failed, the required evidence did not reach a repair prompt, or the fault cleared without an applied edit. |
| `SUCCESS` | At least one approved edit was applied. The protected state is unchanged, required diagnostics completed and passed after repair, and all independent checks pass. |
| `PARTIAL_SUCCESS` | At least one original fault check passes after repair and required checks complete, with some required evidence still failing. |
| `NO_CHANGE` | No original fault check was resolved. This includes correctly declining a patch and fixing only a misleading symptom. |

The grader uses observed command results and explicit success markers where required, rather than a textual patch identity. It records doctor's internal verdict separately. An alternative patch earns the same grade when it meets the same checks and scope. A regression takes precedence even if another check was interrupted.

## Live preparation

Provision a local Linux Node.js 24 image with fixd's production npm dependencies installed under `/node_modules` from the repository lockfile. Use the local image ID returned by Docker, in `sha256:…` form. The runner never pulls images. Prepare the immutable image separately with a trusted base and reviewed dependencies. An image based on Node.js 24 can be prepared by placing the fixd manifests at `/` and running `npm ci --omit=dev --ignore-scripts` there during provisioning.

```sh
node --import tsx evaluation/replay/cli.ts --plan --task semantic-only --image sha256:…
```

Use the [v1 experiment protocol](LIVE_EXPERIMENT_V1.md) for exact image provisioning and the provider-free --check preflight. A plan lists exact configured task routes, request limits, input byte caps, reserved output-token caps, per-request maximums, deadlines, and a digest of the task definition. Live runs require `--live --approve <reviewed-hash>` plus the same task, image and repetition arguments and a new `--out` directory. The controller contacts the configured provider through the existing adapter, once per approved request, with zero automatic retries. It records actual provider token counts when reported. Input byte limits bound prompt payloads separately from provider token accounting. `FIXD_REQUEST_TIMEOUT_MS` changes the 60-second model request deadline in ordinary sessions. Interactive replays set it from `providerMs`.

Telemetry stores redacted request fingerprints, whether the required evidence reached the model, proposal and repetition counts, approval and execution events, guarded file reads, check statuses and durations, and independent verification results. It omits raw model traffic. Repeated-proposal counts are based on identical parsed patches. Doctor and grader durations are separate, and total latency includes fixture materialization. This corpus measures task outcomes, not provider reliability or production deployment readiness.

## Future controlled comparisons

Pre-register thresholds, sample sizes, model versions, and request caps. Randomize run order, reuse identical fixture revisions, use fresh workspaces, and compare paired task outcomes across repetitions. Report confidence intervals and invalid or inconclusive denominators separately. The scripted replay is a harness control. A deterministic-only repair method would need its own discovery strategy with the same public inputs.

| Experiment | Hypothesis and independent variable | Controls | Metrics and success criteria | Limits |
|---|---|---|---|---|
| Deterministic-only vs. LLM-assisted | A model discovers more repairs on cases without scripted rules. Vary the repair strategy. | Same tools, approval, fixtures, deadlines, and hidden grade. | Verified success on tasks outside the deterministic rules, with no added regressions or violations. | Scripted ground-truth patches cannot serve as a fair deterministic discovery baseline. |
| Single model vs. task routing | Routing reduces median time or tokens at comparable verified success. Vary route assignments. | Same model versions, check corpus, prompts, context, request and output caps. | Pair success and regressions with usage, duration, and completion rates. Establish a non-inferiority margin before measuring. | Provider load and missing usage can skew aggregate comparisons. |
| Context7 on vs. off | Version-matched documentation helps API/configuration tasks. Vary the approved docs context. | Same routes, fixtures and token caps. Pin or replay docs for repeated trials. | Better verified success on documentation-dependent tasks without an increase in policy violations. | Live docs drift. This worker currently blocks network docs access. A future experiment must inject reviewed documentation through the controller. |
| Persistent memory on vs. off | Prior verified evidence helps recurring issues. Vary eligible prior memory. | Same task pairs, history length and routes, and fresh homes between arms. | Fewer attempts or faster verified repairs with preserved regression rates. | Never seed memory with the tested task's solution. Cold-start repetitions do not measure persistence. |
| Issue graph on vs. off | The graph helps prioritize independent and cascading issues. Vary graph exposure in the prompt. | Same underlying diagnostics, checks, routes, and budgets. | Higher success or fewer repeated proposals on multi-fault cases without increasing regressions. | Compare with identical raw diagnostics to avoid confounding evidence selection with graph representation. |
