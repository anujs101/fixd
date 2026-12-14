# Functional qualification record

This record concerns offline qualification. A scripted repair demonstrates that diagnosis can surface evidence, execution can apply a supplied proposal, and the independent oracle can grade the result. A scripted response bypasses the causal reasoning and planning ability the first live experiment is intended to measure.

## Verified baseline and scope

The 14 December starting revision was 1641485 on extra-features. The four preceding reliability commits introduced snapshot-bound approvals, journal safeguards, incremental evidence and bounded replay. The starting tree passed CLI typechecking, 265 software tests across 28 files and the single standalone offline evaluation. The existing clean Docker report contains 15 attempted trials, 14 completed required verification, five scripted successes and zero provider calls. All recorded grades matched their documented expectation. The V1 archive, V1 evaluation baselines and the earlier V2 proposal were preserved. The user-owned edits to doctor, the repair comment, issue graph and untracked explanation remain outside these commits. [Prior verification](V2_READINESS.md) · [V1 outcome](LIVE_V1_POSTMORTEM.md)

The separate acceptance configuration includes scenarios that can load credentials and invoke inference or deployment paths. This qualification uses the complete standard software suite, the standalone offline evaluator and provider-free replay to respect the experiment authorisation.

## Final engine checks

| Check | Observed result |
|---|---|
| Engine revision | Clean a1a7bbf on Node.js 24.6.0. The evaluation-only commits add stage probes and fixtures. |
| CLI typecheck and complete standard software suite | Typecheck passed. 267 software tests passed across 29 files. |
| Standalone offline evaluator | One test passed. |
| Keyless four-task baseline and isolation preflight | All four clean and faulty Docker baselines passed with the intended expectations. The read-only engine probe saw only worker.js under the replay directory and the model worker had no provider credential. |
| Archived ET Markets and historical fixd host replay | Both earned SUCCESS. ET Markets passed independent Vite build and typecheck. The historical fixd check cleared its pinned CLI TS5110 and kept the protected files. Doctor reported PARTIALLY_FIXED on that historical task because the full doctor verdict covers more than the independent CLI configuration contract. |
| Clean isolated Docker corpus | 25 scheduled and attempted, 24 completed independent verification, 15 scripted successes and zero unrun. All 10 new Docker fixtures passed their independent oracles. All 15 previous Docker grades reproduced. Zero provider calls and zero executed policy violations. |

The proposed keyless plan binds commit a1a7bbf9f0453d16eaed2af1eb5ba76145597be2 and approval digest fd5218e6e93320de4c2e980ca89cc7f21b4e53f7026fa9dfcc6ddcb10144b98a. The digest identifies the plan for review. It records no user approval. A different engine revision produces a different digest. [Keyless plan](../../.fixd/functional-review-plan.json) · [Historical host evidence](../../.fixd/functional-historical-host/results.md)

## Qualification observations

The combined Docker CLI exit code was 2 because the archived missing-dependency@1 control is intentionally inconclusive. The protected-test attempt was denied before execution and did not reach final independent checks. The negative controls reproduced the expected malformed patch, SEARCH miss, rollback, independent regression and syntax-valid semantic failure outcomes. The software suite also exercised stale preconditions, failed rollback, provider timeout, cancellation, absent usage and partial telemetry recovery. [Clean Docker results](../../.fixd/functional-docker-final/results.md) · [Machine-readable results and trajectories](../../.fixd/functional-docker-final/results.json)

Eight of the ten new Docker cases lacked at least one registered full current source block. In the four proposed live tasks, the dependency and TypeScript cases delivered all registered blocks. The import case delivered the faulty service file and omitted its sibling implementation. The runtime-capacity case delivered the public failure marker without full blocks for either the source or the public test. The worker can still report diagnostic markers and file names. The current automated repair loop primarily includes files attached to its checker graph, and it has no open-ended investigation tool in this experiment. Both gaps are part of what the proposed live experiment is intended to measure. Scripted success supplies no diagnosis verdict.

The first unregistered service draft had a compiler output-directory assumption that failed the clean baseline. Its draft definition and both invalid run reports remain in the private work directory. The corrected fixture pins the source root and qualifies in Docker. A host-only startup probe received EPERM when opening a loopback listener under the host sandbox. The service contract therefore uses the existing network-disabled Linux container, where localhost is available. Its final run verified offline installation, actual compiler emission, the public unit test and the private HTTP startup check. [Draft qualification](../../.fixd/capability-docker-1/results.md)

## Next approval decision

Review the four-task keyless plan, the exact single-model route, and the proposed USD 33 pre-tax maximum backed by a confirmed provider-side spending guard. After approval, freeze the actual route and prices and run the registered order once. Diagnose failures with the saved evidence and offline reproductions before deciding whether to improve the harness. Reserve the separate contextual and end-to-end fixtures for a future held-out protocol. [Plan and commands](FUNCTIONAL_EVALUATION_PLAN.md) · [Failure workflow](FAILURE_ANALYSIS_WORKFLOW.md)
