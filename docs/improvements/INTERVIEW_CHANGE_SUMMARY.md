# Interview change summary

## Patch approval

Repair previously disabled the interactive prompt without supplying approval. The integration fixture reproduced the problem by exercising the real patcher with a fixed model proposal and a fixture checker. The repaired workflow previews a batch, asks once, and validates file state again before writing. Chat still prompts per action. The default scaffolding option explicitly authorizes new-file creation.

A broad autoapproval flag would restore writes while bypassing review. A typed policy makes the intended authority visible in each caller. Fingerprints protect against stale approval, while a future filesystem transaction must address races and partial failures. Three integration cases cover approval, decline and invalidation after intervening edits.

Interview question: What does the user approve, and what happens when an affected file changes before the action executes?

## Model commands

Chat previously treated shell prefixes and model classification as sufficient authority to execute, and init poststeps entered the shell through a different path. The shared executor validates a literal argv action and requires confirmation before spawning it. Two tests cover rejected syntax, refusal and successful execution of a harmless version check. A fully typed provider action schema could support richer arguments in a later phase. The scope here is application policy for proposed commands. Approved binaries and repository scripts retain normal host permissions.

Interview question: Why can a script or test runner change files even when it takes ordinary arguments?

## Filesystem boundaries

The old patcher checked lexical prefixes. The new guard walks the path from a canonical project root and checks file types, including both sides of renames. A disposable regression test checks that an ordinary linked directory alias and a sensitive path are rejected. Exclusive temporary names avoid collisions with fixed suffixes. Node's path-based API leaves a race if another process changes a parent between validation and mutation.

Interview question: What can canonical validation establish, and what guarantee would require a stronger filesystem primitive or OS isolation?

## Scoped undo and rollback

Old backups could overwrite the original file or miss newly created files and rename destinations. The file transaction captures original content once per batch, records after images, restores a failed batch, and checks for conflicts before undo. Tests cover restoration after a later action fails, undo of several operation types, intervening edits and incomplete-state detection. A Git snapshot is an alternative, with different behavior for untracked files and working trees. The journal covers only the latest transaction and incomplete states require inspection.

Interview question: Why does rollback compare the current state to the recorded after image before restoring the original?

## Read-only plan

The earlier plan gate ran after memory and diagnostics and could omit plugin-only issues. Plan now uses a dedicated static-check path and exits before preflight, model calls and subprocesses. Two CLI tests confirm static evidence and no added project or home state. A sandboxed simulation could cover compiler diagnostics in the future. The current plan explicitly leaves executable checks to doctor.

Interview question: Why does the placement of a consent gate matter as much as the prompt text?

## Verification

The old count-based oracle could subtract a fixed error and add a regression without noticing. The new comparison uses checker, source, location, code, severity, message and duplicate occurrence. A regression test replaces one error with another while holding the total constant. Other cases cover repeated diagnostics and unavailable checks. The trade-off is sensitivity to diagnostics moving between lines. Semantic behavior still requires independent tests.

Interview question: What should a verifier conclude if a compiler that previously reported an error is skipped after the change?

## Budgets, endpoint probes and events

The previous retry layers could multiply requests and the provider adapters lacked deadlines. A session now reserves calls, retries and token estimates before sending requests, and adapters receive abort signals. Health requests address the actual endpoint with a configured model. Local doctor events capture route, request time, attempts, available usage, action approvals and verification. Mocked transport and budget tests establish the contract. Provider conformance and streaming-usage coverage require further testing.

Interview question: How do you distinguish a reserved output budget from provider-reported consumption?

## Offline evaluation

Passing mocked unit tests did not establish semantic correctness. The new fixture runner proves its grader can distinguish a structurally plausible patch from one that preserves expected runtime behavior. It independently checks clean and faulty baselines and compares file scope before and after repair. The scripted corpus validates the harness contract. It does not estimate stochastic model quality.

Interview question: Why include an intentionally bad repair in a grader test?

## Context and verified memory

Previously, project instructions entered the system message and a large newest message could disappear when history was trimmed. The new assembler keeps runtime authority separate, redacts common credentials and rejects over-budget requests. Tests check that the latest request remains present or errors explicitly, and that FIXD.md is user-level evidence. Context7 now uses relevance-selected IDs and caches each request size separately.

Memory adds records only when comparable checker evidence yields FIXED. A record identifies the original diagnostic, affected files, checker provenance and dependency signature. Tests verify that inconclusive fixes are excluded and dependency changes invalidate recall. The record summarizes the operation rather than retaining executable patch text. No benefit from memory or Context7 has been established in a controlled model experiment.

Interview question: Which constraints belong in the privileged prompt, and which must be enforced by application code regardless of what that prompt says?

## Regression recovery

Automatic repair now offers to restore the approved batch when an otherwise comparable check introduces a new blocker. Undo verifies that the displayed transaction is still current and that its after images match disk. The integration test drives the approval, repair, introduced diagnostic and restoration through the actual patcher and journal. Arbitrary command effects remain outside the recovery scope.

Interview question: What state should survive a crash between a file mutation and recording its after image?

## Semantic checks and controlled live experiments

A compiler or structural checker cannot prove target behavior. Doctor now accepts a reviewed list of project commands and compares their status alongside scanner and plugin diagnostics. The tests demonstrate a new behavioral regression at unchanged structural evidence, an unavailable binary, a timeout and invalidated consent after configuration changes.

Routing and context comparisons now have a separate opt-in live runner. The offline plan pins endpoint/model selections, fixture identity and budget. The grader accepts one fixture value, which keeps model output away from the shell and filesystem. The current synthetic corpus compares evidence snapshots rather than measuring live retrieval. Mocked HTTP verifies the runner without incurring provider charges.

Interview question: How would you interpret a higher verified/scored rate if the same variant had substantially more provider errors?

## Reproducible doctor replay

The replay runner starts at doctor's normal entry point with a fresh workspace and a mocked provider by default. It verifies normal checkout consent and patch approval, then independently checks clean and faulty baselines, behavior after repair, and protected file hashes. TraceOps exercises an unseeded historical test failure. ET Markets exercises a one-line seeded Vite build failure. Negative controls show that a successful patch application, fewer errors, or a passing subset of tests is insufficient evidence of a verified repair.

Unit tests still verify local contracts such as path checks and budget accounting. Replay evaluates the interaction between diagnosis, model requests, approvals, edits and external verification. Mocked outcomes establish harness behavior. Real model capability remains a separate, explicitly approved experiment.
