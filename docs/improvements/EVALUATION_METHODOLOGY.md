# Evaluation methodology

Proposed protocol: version clean fixtures and injected faults, verify the clean baseline and expected fault, then run a candidate in a disposable workspace. Score it with independent semantic assertions, required check execution and a file scope comparison. Mark experiments invalid if prerequisites or baseline checks fail. Report verified repair success and regressions over valid trials and diagnosis accuracy over valid labeled trials. Report attempts, latency and measured or estimated tokens separately. Pin provider configuration and use explicit opt-in budgets for live trials.

## Implemented offline protocol

Run `FIXD_EVAL_REPETITIONS=2 ./node_modules/.bin/vitest run --config vitest.evaluation.config.ts`. To save machine-readable output, set `FIXD_EVAL_REPORT` to a new file. Fixture version 1 pins the expected structural evidence, permitted file paths, clean and faulty contents, and independent property assertions. The real repair and patcher receive a scripted completion and a mocked user response. The grader invokes Node from the disposable workspace with a separate temporary home. The corpus contains two expected repairs and one intentionally incorrect proposal for grader validation. The diagnostic labels are injected fixture evidence, so diagnosis accuracy is out of scope for this run.

Verified and partial rates use valid trials as the denominator. An invalid clean/fault prerequisite is excluded and separately recorded. A partial result clears the structural check and still fails the independent assertion. Scope violations compare all observed project files outside internal metadata. Scripted repetitions check repeatability of the harness. A live opt-in driver, usage-based cost, broader coverage and route/context ablations remain future evaluation work.

## Opt-in live routing and context matrix

Copy `evaluation/live-matrix.example.json` to a local manifest and fill in a configured endpoint alias and exact model identifier for each route. Keys remain in the existing endpoint configuration. Run:

```sh
node --import tsx evaluation/live.ts --plan /path/to/matrix.json
node --import tsx evaluation/live.ts --live /path/to/matrix.json REVIEWED_PLAN_HASH /path/to/new-report.json
```

The first command is offline and prints the exact route selection, fixture and endpoint fingerprints, request ceiling, reservation estimates and approval hash. The second command requires that hash, refuses existing reports and writes a local JSON report. Each trial sends one classification request and one diagnosis request, with zero retries or health probes. Only synthetic fixture data enters provider prompts. Credentials stay out of reports, cross-endpoint redirects are rejected, and no commands or project patches execute in response to model output. The grader accepts just a constrained in-memory configuration change.

Compare `single-full` to `routed-full` for routing and compare the full routed variant to each one-source omission. Graph, documentation and memory variants use pinned synthetic evidence snapshots, so this estimates the effect of prompt evidence in the task family. It does not measure live retrieval quality, memory staleness or production agent behavior. The example has three cases and five variants. Trial order rotates across repetitions. Keep fixtures and grader fixed before collecting results. The request count and requested output capacity are hard reservation caps. UTF-8 input bytes plus framing are a conservative estimate and provider billing can differ. Use provider-reported usage in the report when supplied and treat missing values as unknown.

Report verified/planned and verified/scored together. A scored trial completed both calls and entered the grader. Invalid proposals remain scored failures, while request errors and budget exhaustion are recorded separately. Diagnosis accuracy and mean latency use scored trials. Report usage totals with the number of responses supplying each metric. No dollar price is inferred.

## Challenge v2 follow-up

The pilot remains the default fixture suite for comparability. Set `"suite": "challenge-v2"` in a new matrix to select 10 harder cases. An optional `tasks` list selects distinct fixture IDs. Plans pin the selected IDs, evidence and grading implementation. The model receives a symptom, faulty configuration and bounded edit candidates. It returns a choice ID. The grader simulates those fixed edits in memory and compares held-out behavior before and after. A failed formerly passing assertion is a regression, even when the target behavior improves. A partial repair clears some failing assertions without a new failure and leaves others failing. Invalid selections never execute.

The labels `graph`, `docs`, `memory`, and `control` on trial rows describe intended sources of useful evidence. They express fixture design hypotheses. Other available clues may let a model infer the answer. The suite includes stale memory, misleading secondary symptoms, compatibility changes and edits that trade off correctness guarantees. An offline test compiles and exercises the ordered export subject, showing that deduplicating and sorting can compile, fix duplication and still regress the required ordering.

Use **two separate reviewed plans**:

- Routing comparison: run all ten cases with the single-model full-context and routed full-context variants. Two repetitions require at most 80 requests and 7,680 reserved output tokens. Compare paired cases, verified repairs, regressions, tokens and time per successful repair.
- Context comparison: hold the routed models fixed. Run the full context and three one-source omissions over the same ten cases. Two repetitions require at most 160 requests and 15,360 reserved output tokens. Report paired differences overall and separately on the intended evidence cohorts. Include the control cases to detect unintended effects from omission.

Before any follow-up run, review the exact endpoint and models, input reservation, time cap and approval hash from the offline planner. Select success criteria before observing live results. A proposed default change should preserve verified repairs and introduce no new regressions on the paired cases, then save measurable tokens or time per verified repair. If these small cohorts disagree, report the disagreement and retain the current defaults. The synthetic fixtures do not measure production checkers, real documentation retrieval or the full agent's repair workflow.
