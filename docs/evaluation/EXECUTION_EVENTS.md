# Structured execution evidence

The replay controller writes one mode-0600 JSONL file per trial in its private output directory. The directory is outside the worker mount. Worker events arrive in numbered frames as work happens. The controller bounds frame size, validates allowed fields, checks sequence and requires a valid terminal summary for a complete trajectory. Controller writes occur before dispatch and as results arrive. A partial JSON line at interruption can be discarded and complete preceding lines remain useful. Ordinary trusted doctor sessions also append schema-filtered records to a private .fixd/session file.

## Envelope and correlation

| Record | Correlation and fields |
|---|---|
| trial-started | Schema version, task and fixture version. The private filename identifies the staged trial. |
| worker-event | Controller session, increasing controller sequence and monotonic elapsed milliseconds, plus worker sequence and schema-filtered event. Worker events may carry a worker session and a separate worker-monotonic offset. A telemetry-loss record marks capped evidence and invalidates complete grading. |
| request-reserved | Controller request UUID and worker request ordinal, route task, byte and estimated input reservation, and output reservation. |
| request-dispatched, response-headers, request-finished | Controller request UUID. Completion includes returned flag, elapsed milliseconds, typed failure and nullable input, output and cached usage. A reservation can outlive a cancelled or incomplete response. |
| assessment, clarification-question | Interactive tasks only. The assessment decision and number of undecided results, then the redacted question, its options and whether it matched the omitted rule. |
| independent-check | Clean, faulty or final side, check ID, status, duration and whether the expected failure marker was observed. |
| recovered-journal | Available after worker interruption. Journal status and entry count with an optional transaction UUID. |
| termination | Worker returned, deadline, cancellation, provider failure, transport failure, telemetry fault, budget refusal or transaction failure. |

Patch stages carry a batch UUID. Approval uses the same UUID, and journal, execution, commit and rollback events add a transaction UUID where available. Operation index within the batch and operation kind identify the affected action without recording its target content. Worker request lifecycle records use the worker adapter UUID. Frames and controller dispatches can be aligned by the worker protocol request ordinal and their stream order. The controller and worker have independent clocks.

Reservations and tool or repair consumption emit cumulative counter snapshots. A terminal summary has the final observed counters. Otherwise the latest snapshot is a lower bound, and unavailable counters are null. Provider billing can remain unknown even after a dispatch is observed. Controller request limits count admitted requests. Worker-side model counters can also include a refused request presented to the controller.

## Reason codes and interpretation

| Layer | Codes and observations |
|---|---|
| Provider and response | Authentication, rate-limit, timeout, cancelled, network, unavailable, rejected and invalid-response. A truncated or over-reservation completion is withheld under model output limit. |
| Clarification | clear, asked, answered, declined and unassessed. Recorded before the first patch stage of a repair. declined means the user left a product decision open and nothing was edited. unassessed means no usable assessment was returned. Worker events exclude question and answer text. |
| Proposal | Parse accepted, no-action or malformed-patch. Runtime invalidity is recorded at validate. A marker-free response contains no actionable patch. |
| Policy and approval | Policy accepted or policy-rejection, and an explicit approval decision. A denied proposal never counts as an executed action. |
| Preconditions and I/O | stale-state identifies a changed approval snapshot. search-mismatch identifies an unmatched or ambiguous compatibility SEARCH. permission distinguishes EACCES, EPERM and EROFS from general filesystem errors. |
| Transaction | Journal started or completed, execute started or completed, commit completed, rollback started or completed. journal-failure and rollback-failure stop grading as a successful repair. |
| Verification | Per-check passed, failed, skipped, unavailable, not-applicable or incomplete and aggregate doctor verification. Independent failure markers and grading are separate. |
| Termination | Worker deadline, cancelled, worker transport, worker telemetry, budget stop or returned. External termination can preserve only the events already written. |

Storage excludes source contents, patch text, previews, command arguments, raw diagnostic output, provider bodies, and credentials. The ordinary trajectory report includes request digests, fixture marker matches, paths already present in the task contract, digests for out-of-scope paths, and redacted provider model metadata. Recovery reads journal metadata before staging is deleted and exports no journal file images. Raw capture is disabled and no exact-replay debug capture is provided. A failed SEARCH may supply the bounded redacted contents of the guarded file to a new repair prompt, where it is marked as untrusted evidence. The fresh operation goes through normal approval.

Incremental writes protect evidence from worker failure and controller process termination after a completed write. Power-loss durability, authentication against hostile same-user worker processes, and recovery from forced filesystem corruption remain limitations. Grading therefore checks file fingerprints, independent results, policy and the completed record together.
