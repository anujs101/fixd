# Failure-driven improvement workflow

For each failed or interrupted trial preserve the exact engine revision, task version, approval and image digests, schedule, reported route, result row and available JSONL. Retain partial counters and explicit nulls. Mark planned, attempted, completed and unrun separately. Keep the original record when a later reproduction differs.

| Class | First question | Reproduction decision |
|---|---|---|
| Infrastructure | Did fixture staging, an independent baseline, isolation, or a required tool start fail? | Reproduce the fixture and tool environment before attributing a model failure. |
| Provider | Did a request dispatch, get headers, return usable output, or hit a rate limit, timeout or cancellation? | Use the simulated provider or abort control. Preserve ambiguous billing and incomplete usage. |
| Diagnostic | Was the intended fault reproducible with an applicable checker? Did an irrelevant diagnostic obscure it? | Run the clean and faulty variants and compare check identities and durations. |
| Context | Did the failing marker and necessary current source get into the repair request? | Reproduce the collector with the same bounded input and inspect the relevant guarded evidence. Treat unobserved blocks and stale content separately. |
| Reasoning | Is there evidence the response confused a symptom with the cause? | Require evidence for this attribution. Mark UNKNOWN if the recorded trajectory cannot distinguish reasoning from omitted context. |
| Planning | Did a valid proposal target the required files and preserve independent invariants? | Use the observed safe proposal shape when available. Keep a new synthetic counterexample distinct from historical evidence. |
| Execution | Did approval match the action, did preconditions hold, and did execution or rollback fail? | Use a disposable fixture with the matching error category, transaction state and byte hashes. Preserve operator changes. |
| Verification | Did applicable required checks run, catch the original fault and preserve passing invariants? | Compare independent and internal evidence. Isolate broken oracle assumptions from an incorrect repair. |

1. Identify the earliest evidenced failing stage, contributory stages and remaining UNKNOWNs. Record both the independent grade and the cause classification.
2. Reduce deterministic faults to an offline reproduction. Add a regression test demonstrating the original failure and, where appropriate, a negative control showing that an incomplete or regressing repair still fails.
3. Make the smallest change supported by the reproduction. Run typechecking, software tests, affected fixtures and independent verifiers. Record the new harness and fixture versions and preserve prior raw evidence under its existing privacy controls.
4. Check development and held-out contracts against separately frozen protocols. Before examining a holdout outcome, decide its grading and stopping rules. If evidence from it is used to tune the harness, move it to development and replace it with a new held-out fixture.
5. Register a new live matrix and cost ceiling for subsequent inference. Keep old failed and unrun rows in their original denominators. Reproducibility studies can repeat a task under an explicitly new experiment identity.

The V1 TypeScript rollback is a concrete example. Offline SEARCH failure is a reproduction of a possible mechanism and the live cause remains UNKNOWN. The V1 dependency case shows a worker deadline and a separate inapplicable-schema contract issue. A repaired fixture contract does not change the V1 outcome. [V1 postmortem](LIVE_V1_POSTMORTEM.md) · [Trajectory grading](TRAJECTORY_GRADING.md)
