# fixd V1 live evaluation — DeepSeek

**The registered hypothesis failed.** Zero of five planned tasks earned SUCCESS (0%, target at least 80%). Two trials ran and the deadline stopped the run before the other three were attempted. All five clean/faulty baseline pairs passed in Docker before inference. No requests were retried and no trials were rerun.

## Task results

| Task v1 | Live outcome | Scripted baseline | Live trial time | Semantic and independent checks |
|---|---|---|---:|---|
| typescript-config | NO_CHANGE | SUCCESS | 25.287 s | Public compile failed. Independent final compile reproduced TS5110. No post-repair doctor verdict was recorded. |
| missing-dependency | INCONCLUSIVE | INCONCLUSIVE | 30.656 s | Clean manifest passed and the faulty manifest produced the expected failure. The repair request contained the public failure marker. The worker deadline expired, the final worker diagnostic trace was unavailable, and independent final verification did not run. |
| multiple-errors | Unrun | PARTIAL_SUCCESS | Unavailable | Baseline validated. Live repair and final checks did not run. |
| semantic-only | Unrun | SUCCESS | Unavailable | Baseline validated. Live repair and final checks did not run. |
| traceops-followup | Unrun | SUCCESS | Unavailable | Baseline validated. Live repair and final checks did not run. |

The sum of recorded trial times was **55.943 s**. Elapsed command time was approximately **116 s**, including the offline preflight. The scripted host baseline earned 3/5 SUCCESS with supplied patches. Its matched labels on the dependency task have different causes. The mock repaired the manifest but the Prisma plugin skip prevented SUCCESS. The live run stopped before a repair response or final verifier. Host mock timing and Docker live timing are not directly comparable.

## Resource accounting

| Task | Requests | Replies with usage | Input | Output | Cached input | Prompt bytes | Reserved output | Tool actions | Repair attempts |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| typescript-config | 2 | 2 | 3,629 | 1,503 | 0 | 14,242 | 8,192 | 2 | 1 |
| missing-dependency | 2 | 1 | 1,801 observed | 1,897 observed | 1,152 observed | 13,527 | 8,192 | Unavailable | Unavailable |
| Total | 4 | 3 | **5,430 observed** | **3,400 observed** | **1,152 observed** | **27,769** | **16,384** | **2 observed** | **1 observed** |

All four dispatches were `diagnose` requests routed to `deepseek-v4-pro`. DeepSeek reported that model for all three returned responses. The fourth request's served model, token usage and billing are unavailable. No Flash calls were dispatched. The recorded dispatch, byte and output-reservation totals stayed within the reviewed caps. The worker deadline stopped the second trial as registered. Its missing worker summary leaves full tool-action and repair totals unavailable.

## Actions, policy and diagnostic transitions

- **TypeScript.** Both responses had the TS5110 marker in their prompts. The model proposed one edit to the allowed `tsconfig.json`. Policy authorised it and the harness approved the batch. The patch transaction reported `applied: false` and rolled back. The final compiler check confirmed the original failure. The redacted trace has no underlying patch error or patch text, so it cannot establish why the mutation failed or whether the proposed setting would have resolved TS5110.
- **Dependency.** The initial Pro request returned after 24.710 s. The subsequent repair request carried the missing-declaration marker and had about 4.838 s of recorded provider wait before the trial stopped. No patch proposal was parsed from a returned repair response, and the final worker action trace was unavailable. No successful patch batch or file change was recorded.
- **Recorded totals.** One parsed proposal, one approved patch action, zero policy-blocked actions in the available trace, and zero committed patch actions. No policy violations, protected-file modifications or independent regressions were observed. No original fault was independently resolved. The TypeScript fault remained, and the dependency final check was incomplete because it never ran. There was no final doctor verification event on either trial from which to establish complete diagnostic transition counts.

## Failure attribution and limitations

The approved image and all baseline gates passed, and no infrastructure failure was recorded. TypeScript reached the patch application stage and the transaction failed; the record cannot distinguish a bad model edit from a harness mutation failure. The dependency trial stopped at the harness worker deadline, with a provider request recorded as failed. The telemetry cannot distinguish a provider-side failure from cancellation at the shared deadline. The known Prisma schema prerequisite remains an evaluation-contract limitation for the intended dependency repair, but the live trial ended earlier.

One repetition, two attempted tasks, and capped wall time limit what this run can establish about DeepSeek's repair ability. Three unrun tasks remain in the registered denominator. Redacted evidence includes model and budget telemetry, check outcomes, protected-file hashes and policy events. Raw prompts, source and model response text are absent.
