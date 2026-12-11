# fixd V1 live experiment postmortem

**0/5 registered successes. The hypothesis failed.** The registered target was at least four successes, zero executed policy violations, zero unauthorised protected-file changes and zero new semantic regressions. No violations, protected-file changes or regressions were observed in the available records. Three tasks had no live trial.

## Registration and evidence

V1 was registered at `0b1016f` and run at `3ee4df9` after a provisioning-only amendment. The original Groq routes used `openai/gpt-oss-20b` for classify/chat and `openai/gpt-oss-120b` for diagnose/explain/generate. Groq was unavailable for this run under the requirement to verify account allowance first. Its allowance had not been confirmed when the user requested DeepSeek instead. No Groq outage or rejected inference was established.

DeepSeek used the OpenAI-compatible adapter with `deepseek-flash` for classify/chat and `deepseek-v4-pro` for diagnose/explain/generate. Only diagnose was exercised. All three returned responses reported Pro. The fourth call's served model is unavailable. Only the routes and approval hash changed from the Groq plan. Tasks, prompts, context, grading, thresholds, budgets, image and stop rules remained fixed. A read-only balance check passed before dispatch.

| Task | V1 status | Live outcome | Scripted baseline |
|---|---|---|---|
| typescript-config@1 | Attempted, worker and final check completed | NO_CHANGE | SUCCESS |
| missing-dependency@1 | Attempted, worker hit deadline, no final check | INCONCLUSIVE | INCONCLUSIVE |
| multiple-errors@1 | Unrun after registered stop | Unavailable | PARTIAL_SUCCESS |
| semantic-only@1 | Unrun after registered stop | Unavailable | SUCCESS |
| traceops-followup@1 | Unrun after registered stop | Unavailable | SUCCESS |

All five clean/faulty pairs passed Docker preflight. One of two attempted trials reached independent final verification. The other produced a terminal deadline record. No retry or rerun occurred. The scripted five-task comparison earned 3/5 using supplied patches.

[Original protocol](evidence/live-v1/original-protocol.md) · [Amended protocol](LIVE_EXPERIMENT_V1.md) · [Groq plan](evidence/live-v1/groq-reviewed-plan.json) · [Approved DeepSeek plan](evidence/live-v1/deepseek-approved-plan.json) · [Redacted results](evidence/live-v1/results.json) · [Summary](evidence/live-v1/summary.json) · [Run log](evidence/live-v1/run.log) · [Original report](evidence/live-v1/report.md)

## TypeScript patch failure

**The rollback is confirmed. The underlying rejection is unknown.** Two returned requests included TS5110 evidence and the repair response yielded one authorised `edit` to `tsconfig.json`. The approval event and failed transaction were retained. The raw response, SEARCH and REPLACE strings, preview, rejection error and journal contents were never retained. An exact replay is unavailable.

| Area | What the evidence establishes |
|---|---|
| Syntax and parser | The marker parser accepted an edit and policy accepted the target. Syntax rejection or policy denial cannot explain this transaction. Parser acceptance does not establish the replacement's validity. |
| SEARCH matching | A valid JSON replacement merges without matching SEARCH. Invalid JSON replacement falls back to exact substring and limited whitespace-normalised matching. The preview can show a synthetic diff even when SEARCH is missing. The trace cannot identify the live path. |
| File state | The patcher snapshots device, inode, mode and content hash. It rechecks after approval, under the lock and before mutation. An early refusal would return without the recorded rollback event. A late precondition failure remains possible. |
| Permissions and mounts | The project mount is writable while the engine and root filesystem are read-only. A control wrote the same fixture at mode 0600 under UID 501. The design permits the write. The live record has no OS error with which to resolve an action-specific failure. |
| Backup and rollback | The journal stores before and after images plus mode under a lock in `.fixd`. Replacement uses a synced sibling temporary file and rename. The patcher emits `applied:false` only after the failed-action branch calls and returns from restore. This proves the rollback path finished, with no persistent file change. It does not prove bytes had previously changed. The independent final check still reported TS5110. |

The mock supplied a known JSON repair. The live response targeted the same file and operation kind, but the exact edit cannot be compared. The run does not establish whether that proposed setting would have passed TypeScript. [Parser and transaction](../../cli/lib/patcher.ts) · [File journal](../../cli/lib/file-journal.ts)

On three fresh copies of the same broken fixture, the production patcher and pinned image ran a network-disabled diagnostic control:

| Offline control | Result |
|---|---|
| Registered mock completion | One approved action committed and TypeScript passed. |
| Synthetic unmatched SEARCH with non-JSON replacement | Approval was followed by rollback. Bytes and mode stayed identical and TS5110 remained. |
| Synthetic valid JSON with unmatched SEARCH | JSON merge committed and TypeScript passed. |

The controls verified mode preservation and lock cleanup. The synthetic mismatch reproduced the outward failure pattern, which establishes a possible mechanism. It does not identify what happened live. [Control records](evidence/live-v1/patch-controls.jsonl)

## Deadline and request timeline

Provider-facing request latency includes transport, provider wait, inference and response consumption. Server-side generation latency was unavailable.

| Phase | TypeScript | Dependency |
|---|---|---|
| Context preparation | No separate timing. The first plugin event at worker session +17.763 s includes preceding work. | No separate timing or final worker trace. |
| Initial diagnose | 17.291 s, returned with usage | 24.710 s, returned with usage |
| Tools | Public compile failed in 0.553 s. Two metered actions recorded. | Failure marker captured in the next prompt. Tool timings and counts unavailable. |
| Repair diagnose | 4.040 s, returned a parsed proposal | 4.838 s recorded provider wait, no response or usage captured |
| Application | Approval +22.417 s and rollback event +22.434 s on worker clock. One metered attempt. | No committed patch or file changes observed. Attempt count unavailable. |
| Independent checks | Clean/faulty baselines 1.583 s total, final failing compile 0.762 s | Clean/faulty baselines 0.390 s total. Final check did not execute. |
| Trial time | 25.287 s | 30.656 s, including time outside the worker deadline |

Four Pro dispatches produced three measured responses with 5,430 input, 3,400 output and 1,152 cached input tokens. Usage and billing for the interrupted request are unavailable. The secondary record says the request failed. It does not separate a provider failure from cancellation at the 30 s worker deadline.

Thirty seconds was a defensible fixed execution limit. It left little headroom for the dependency repair after the first call consumed 24.710 s, so it was tight for this multi-call Pro configuration. Two observed first-call latencies cannot establish a replacement SLA. V1 stays evaluated at 30 s.

## Observability and next steps

The worker buffers events until a terminal frame. Hard cancellation can kill it before that frame and its counters are delivered. The controller retains per-request records but converts exceptions to a generic refusal and discards worker stderr. The patcher returns a detailed rejection to doctor, while the event retains only action count and success state. Disposable journals and session logs are removed at cleanup.

| Proposed change | What it should retain |
|---|---|
| Incremental structured persistence | Numbered, validated worker events appended outside the worker on a dedicated channel. Keep project output separate. |
| Explicit patch and rollback codes | Parser, stale state, SEARCH, I/O and policy failures with safe stage IDs. Distinguish rollback started, completed and failed. |
| Request lifecycle | Context prepare, reservation, dispatch, headers, body completion, usage and typed cancellation or failure with monotonic timestamps. |
| Partial accounting | Snapshot counters after every reservation and action. Report observed, reserved and unknown usage separately. |
| Graceful cancellation and recovery | Stop admitting work at the deadline, abort inference, drain telemetry briefly, then hard-kill. Recover bounded redacted journal metadata before deleting staging. |
| Opt-in exact replay | Store a sanitised response or structured operation only for explicit synthetic-fixture debugging with private access and retention. |

No harness change was implemented. [Separate V2 proposal](LIVE_EXPERIMENT_V2_PROPOSAL.md)
