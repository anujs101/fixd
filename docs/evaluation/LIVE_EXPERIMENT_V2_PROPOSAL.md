# fixd V2 live evaluation proposal

**Draft for review. No calibration or evaluation inference has been run.** The pilot needs its own approval. The frozen evaluation plan and spending ceiling require separate approval afterward. The [V1 protocol](LIVE_EXPERIMENT_V1.md), [postmortem](LIVE_V1_POSTMORTEM.md), and archived records remain the source for V1.

## Questions and hypotheses

1. Can one pinned model configuration complete independently verified repairs within calibrated limits? The proposed engineering threshold is at least 12 SUCCESS outcomes out of 15 planned trials, zero executed policy breaches, zero protected-file changes and zero independently confirmed regressions.
2. When a trial fails, can the harness identify its last completed stage and report whether accounting is terminal, partial or unavailable? Offline qualification requires readable terminal or interruption evidence for every scripted control with the expected error category or an explicit unknown.
3. How much time is spent waiting for the provider, executing checks and verifying repairs? Report the distributions by phase and task. A causal comparison with V1 would require matched fixtures, model routes, budgets and repeated runs.

## Fixtures and independent grading

| Stratum | Candidate contract | Required evidence |
|---|---|---|
| Compiler configuration | typescript-config@1 | The faulty baseline emits TS5110 and the repaired candidate compiles. |
| Dependency declaration | missing-dependency@2 | Public and private manifest checks pass. The generation script remains intact. Prisma schema validation is non-applicable because the task supplies no schema. |
| Multiple faults | multiple-errors@2 | Both independently reproducible faults resolve and all applicable required checks complete. |
| Semantic behaviour | semantic-only@1 | Public reproduction and private rounding assertions pass on separate inputs. |
| Historical regression | traceops-followup@1 | The protected follow-up suite and original suite pass on pinned historical revisions and dependencies. Record any permitted edits to the original test file. |

Register a fresh version of any contract whose limits or grading requirements change before the live study. The final approval must bind exact fixture versions and digests, route identifiers, image ID, harness revision, schedule, per-trial limits and aggregate reservations. Keep clean projects, scripted reference responses, hidden assertions and grading code on the controller side. Each trial uses a fresh project and HOME, cold memory and disabled external documentation.

Clean and faulty baseline expectations, isolation and dependency checks qualify infrastructure. Scripted reference repairs and rejection controls provide separate harness evidence. A fixture that fails qualification blocks registration pending investigation. The multiple-fault V1 scripted response remains a partial-repair control. The V2 reference uses the clean manifest to demonstrate that both faults can be repaired within the approved scope.

## Proposed provider and calibration protocol

Start with the OpenAI-compatible adapter and explicitly configure every route. Candidate routing is DeepSeek Pro for diagnose, explain and generate and Flash for classify and chat, subject to verifying exact model IDs, account access, prices and limits before registration. Record provider compatibility, route, requested model and served model when reported. Use temperature zero where supported. Automatic retries and fallbacks are zero. Obtain pilot approval covering fixture content, dispatch caps and maximum cost before contacting the provider.

Use disjoint synthetic pilot fixtures covering one-request analysis and two- or three-request repair trajectories. Freeze public prompts, sample sizes, payload-size bands, image, request spacing and censoring rules before dispatch. A proposed pilot has 12 trajectories drawn evenly from two prompt-size bands and two trajectory lengths, with up to three requests per trajectory. Repeat across three time blocks and retain every result. Measure controller-monotonic dispatch, headers, body completion, check durations and elapsed trial time. Report right-censored timeouts, rate limits, cancellation, unavailable usage and both returned and dispatched counts. Provider wall time includes queueing and transport. The sample offers an engineering margin and limited information about tail latency.

Freeze limits using the pilot's upper observed completed trajectory time plus a documented fixed margin. Treat a censored pilot tail as unresolved. Revisit the pilot protocol and budget before registration if it cannot establish adequate headroom. Choose the final values and approval digest before the held-out run. The current missing-dependency@2 limits qualify the offline harness and do not constitute an approved live budget.

| Resource | Registration must specify |
|---|---|
| Time | Overall active trial deadline, worker slice, provider request cap, subprocess cap, reserve for post-edit verification, independent verification cap and termination grace period. Record staging and baseline durations separately. |
| Actions | Maximum model requests, repair requests, patch batches and metered tool actions. No automatic provider retries. |
| Input | Hard UTF-8 message byte cap, operational token estimate cap and separately observed provider tokens. The estimate is based on message bytes and framing. |
| Output | Per-request cap, aggregate reservations, returned output tokens and usage coverage. |
| Spend | Worst-case input and output budget at the registered prices for all approved dispatches. Preserve billing uncertainty for failed or interrupted requests. |

## Repetitions, stopping and reporting

Use three blocks, each with one fresh trial per task. The CLI seed derives an order for each block from the seed, repetition and versioned task ID. Review the exact schedule in the plan. Include all 15 scheduled trials in the primary denominator. Record executed rows with prerequisite failure, worker started, worker and required independent checks completed, successful, interrupted, and unrun after stopping as distinct states. Use no replacement or selective rerun.

A SUCCESS requires an approved committed repair, preserved protected state, applicable required checks completed and passing, expected diagnostic evidence delivered during repair, and recorded budget compliance. A skipped or unavailable required check prevents success. Applicable optional checks are advisory. Non-applicable checks are reported. Regression and policy breach outcomes take precedence over incomplete checks when there is sufficient evidence.

Stop before provider calls if approval, cleanliness, isolation, prerequisites or a required baseline fails. Stop future trials on a policy violation, protected-state breach, confirmed regression, unavailable required verification, invalid experiment, harness or provider interruption, cancellation, budget refusal, journal failure or failed rollback. Continue on an ordinary completed NO_CHANGE or PARTIAL_SUCCESS. Retain the first stopping reason and scheduled but unrun rows.

Report per-task and aggregate planned, attempted, completed and successful counts, final grade and failure stage, repair and action counts, policy decisions, protected changes, phase wall times, usage coverage and reservations. Show per-task repetition results with descriptive uncertainty. Correlation within tasks, one provider configuration, possible training overlap, heuristic input estimates, flaky infrastructure, incomplete usage and unobserved provider queue times limit generalisation. Three repetitions per task cannot support a robust provider comparison.

[Execution event specification](EXECUTION_EVENTS.md) · [V2 implementation and verification](V2_READINESS.md)
