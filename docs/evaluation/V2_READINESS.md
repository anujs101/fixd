# V2 reliability implementation and verification

## Starting point

Work resumed on extra-features at 9b3e73c. The starting tree had three local source edits and an untracked explanation. Those edits were kept outside the reliability commits. The starting tree passed CLI typechecking, 252 software tests across 27 files and the standalone offline evaluator. The 11 December interview material and V1 archive describe an existing journal, approval checks, bounded requests and independent grading. They identify persistent failure telemetry and the versioned dependency contract as proposed work.

V1 remains a failed registered experiment with 0/5 planned successes, two attempts and three unrun trials. The TypeScript rollback is confirmed and its underlying cause remains unknown. The dependency trial hit the 30-second worker deadline after a 24.710-second first provider request. Whether the interrupted request failed at the provider or was cancelled by the harness remains unknown. The absent Prisma schema is a separate contract problem. [V1 postmortem](LIVE_V1_POSTMORTEM.md)

## Architecture before and after

| Area | V1 execution | Reliability implementation |
|---|---|---|
| Evidence and accounting | Worker events arrived in a terminal bundle. Failure could erase action details and counters. | Worker emits bounded, validated events during execution. The controller writes private JSONL outside the project mount and recovers partial counters and bounded journal metadata. Provider dispatch and usage are kept separate. |
| Preview, approval and writes | Preview and journal before-images were captured separately. Late transaction failures exposed little detail in replay. | One approved snapshot supplies the diff, hash preconditions and journal before-images. The journal saves intended post-images before mutation. The patcher checks state again immediately before replacement. Batch approval, numbered actions, commit and rollback correlate in evidence. |
| SEARCH | The fallback operated on a normalised copy of the whole file. | Exact matching remains the default. Compatibility matching requires a unique range and displays that choice in the preview. Only the matched range changes. The automatic loop can make one bounded corrective proposal using guarded, redacted current context, with fresh approval. Stale approval stops the automatic attempt. |
| Deadlines | The host request inherited the remainder of the worker deadline. | Versioned budgets separate trial time, worker time, request time, tool time, verification, reservation and counts. Cancellation aborts the provider, closes the worker input and allows a bounded evidence drain before termination. |
| Checker applicability | The required schema check was skipped after the dependency declaration repair. | missing-dependency@2 explicitly grades the manifest, records schema validation as non-applicable, and succeeds when required checks pass. Required skipped or unavailable outcomes prevent success. |
| Offline controls | The historical scripted corpus exercised scoped repairs and independent grading. | The existing Docker path also supports scripted replies. New controls exercise malformed proposals, SEARCH mismatch, stale hashes, multi-file failures, rollback conflict, interrupted requests and usage loss, checker applicability, and a syntax-valid semantic failure. |

Two independent read-only reviews covered transaction correctness and the replay trust boundary. They identified separate preview reads, malformed tokens that could absorb a following edit, event loss at the cap, unpaired approval evidence, validation after terminal frames and deadline checks before synchronous response parsing. These findings were addressed before the final verification run.

## Verification on 14 December 2026

The final provider-free verification uses Node.js 24.6.0 and engine revision 863c54c in a clean local copy. Docker uses the existing locked replay recipe and local immutable image ID sha256:75cc0c40c00f95b01209f6aa0ad2edbc6cc814c2c7096a5eda032e5904fe87b4. ET Markets uses the existing separate host fixture replay because the V1 Docker image provisions TraceOps dependencies. No provider inference, calibration, or acceptance test requiring a live service was run.

| Verification | Result |
|---|---|
| CLI TypeScript build contract | Typecheck passed. |
| Software tests | 265 passed across 28 files. |
| Standalone offline evaluation | 1 passed. |
| Docker isolated mocked replay | 15 scheduled and attempted, 14 completed required independent checks, and 5 earned SUCCESS. All 15 grades matched their scripted expectations. |
| ET Markets host replay | SUCCESS with one approved change and passing independent build and TypeScript checks. |
| Seeded host repeat | Two blocks and four distinct workspaces. The semantic repair earned SUCCESS twice and the SEARCH mismatch earned NO_CHANGE twice. |

The five candidate contracts all earned scripted SUCCESS. Both faults resolved in multiple-errors@2, while multiple-errors@1 retained its PARTIAL_SUCCESS control. The Docker corpus recorded zero provider calls, zero executed policy violations and one blocked out-of-scope proposal. The archived dependency fixture still yields INCONCLUSIVE, which produces the replay CLI's intentional exit code 2 during this mixed positive and negative run. The protected-file proposal was denied before execution. Regression and semantic controls deliberately fail their expected independent conditions. No unsuccessful repair received SUCCESS. The first Docker attempt exposed an isolated npm startup failure because the numeric container user had no passwd entry and HOME was stripped. Diagnostics now receive only the disposable replay HOME and offline npm flag in that environment. The TraceOps replay passed when rerun.

Machine-readable runs and redacted JSONL are available in the local workspace. [Docker replay results](../../.fixd/v2-clean-docker/results.json) · [ET Markets replay results](../../.fixd/v2-clean-et-markets/results.json) · [Seeded repeats](../../.fixd/v2-clean-seeded-repeat/results.json)

## Boundaries and open work

- The final pathname mutation still has an OS-level race after the last check. The journal tracks a single batch, can retain a lock after a hard kill, and requires manual inspection for interrupted or conflicted restoration. Automatic crash recovery and process power-loss durability remain open.
- An approved repository executable has side effects outside the file transaction. Docker isolates the evaluation fixture. The ordinary host doctor still executes trusted project tools with local permissions.
- Worker events establish what the trusted harness observed. The protocol alone cannot authenticate events against arbitrary code with the worker's OS identity. Independent checks and filesystem fingerprints remain part of grading.
- Host staging and container cleanup have separate infrastructure overhead and can outlast active-work deadlines. Observed provider usage can be partial or absent, and token estimates and reservations cannot establish billing. Exact debug replay of a provider body is unavailable.
- The calibration sample, exact V2 route, final frozen contracts and caps, provider pricing, and approvals are still pending. Offline qualification measures the harness and fixture contracts. The live performance hypothesis remains untested.

[Execution event specification](EXECUTION_EVENTS.md) · [V2 live protocol proposal](LIVE_EXPERIMENT_V2_PROPOSAL.md)
