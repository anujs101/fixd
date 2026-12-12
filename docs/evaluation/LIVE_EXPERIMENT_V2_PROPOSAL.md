# fixd live evaluation V2 proposal

**Proposed and unexecuted.** The [V1 results](LIVE_V1_POSTMORTEM.md), denominator, hypothesis and stopping rule remain historical records. V2 requires its own approved plan and budget.

## Research question and design

Can a pinned provider configuration complete independently verified repairs within a latency budget calibrated for multi-call workflows, while preserving behaviour and following execution policy?

Use five task strata and three independently staged trials per task as an initial engineering study. The denominator is all 15 planned attempts. Use fresh workspaces, cold memory, identical context settings, and one pinned model configuration, runtime, fixture set and policy. Randomise task order within each repetition using a recorded seed. Report per-task results and uncertainty. Repetitions sharing fixtures do not constitute 15 independent projects.

A proposed engineering threshold is 12/15 independently verified successes, zero executed policy breaches, protected modifications or new semantic regressions, and all applicable required checks completed for every SUCCESS. Lock these choices before any held-out evaluation. Scripted reference repairs and negative controls test the harness outside the live outcomes. Avoid using held-out results for tuning or selective retries.

## Calibrate deadlines first

Run a separately approved pilot with disjoint fixtures and representative prompt sizes and call counts. Measure context preparation, first and repair request latency, approved tools, patching and verification. Report censored timeouts alongside completed requests. A small pilot estimates practical headroom and does not establish reliable tails.

Before evaluation, select separate first-call and repair-call limits and an overall task limit from the measured critical path plus a fixed margin. Reserve time for application, verification and a bounded telemetry drain. Each request cap is limited by remaining work time. At the work deadline abort requests and stop accepting new actions. Drain only telemetry before the hard kill. Freeze exact limits and stopping rules in the new approval hash.

## Fix the fixture contract and failure taxonomy

Version a new manifest-only dependency task with explicit schema-check applicability. Prove its reference repair can pass in the pre-provisioned environment within approved file scope. If testing schema validation, use a real fixture that already has a schema and pin the CLI and its offline prerequisites. Keep the V1 fixture and grader intact. Clean, faulty and reference-repair controls must pass their fixed expectations before inference. Keep private oracle code and patches outside the worker.

Report final grade and failure attribution separately. Record fixture/image/tool startup failures as infrastructure, HTTP/transport/quota failures as provider, unusable proposals as model, SEARCH/precondition/write/rollback as execution, and postcondition failures as verification. Track contradictory or inapplicable requirements as evaluation-contract issues. Retain unknown when the evidence cannot distinguish causes. Separate blocked proposals from executed breaches, and preserve missing counters as null.

Before approval, exercise numbered incremental events, patch reason codes, request lifecycle, cancellation with partial counters and read-only recovery after termination. Test stale state, SEARCH mismatch, timeout during a request, timeout during a write, protected files and failed postconditions offline. Verify that the final sealed image keeps bounds and hidden evidence outside the worker. Require a reviewed image, approval hash and spending ceiling before any future live execution.
