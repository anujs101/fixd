# fixd implementation progress

Baseline branch `extra-features`, HEAD `589004d8357900b8e8f9afad5204dc390acf46c8`. The working tree already contained changes to doctor, repair, verification and graph plus an untracked architecture note. Baseline default suite passed 177 tests in 12 files. CLI type checking passed. Acceptance and live inference were excluded because they can modify real configuration, install dependencies or incur costs.

## Approval contract

Expected behavior is that repair previews its exact proposed patch batch, waits for consent, and applies the reviewed batch only while its file preconditions hold. A disposable integration test drives the real repair and patch application paths with a fixture checker and mocked model output.

Before the change, all three repair integration tests failed because the real application boundary did not ask for approval. After the change, approval applies the patch, refusal stops the loop, and a changed file invalidates the reviewed proposal. The default suite passed 180 tests across 13 files and CLI type checking passed.

## Model command execution

Doctor chat and init setup now call the same argv executor. It rejects unsupported shell syntax, displays exact argv for approval, runs with a reduced environment, and never falls back to package installation to find an executable. A harmless pipeline is rejected in integration tests. A real Node version command runs only after the mocked consent prompt approves it. Default suite passed 182 tests in 14 files, type checking and the tracked diff check passed. Deploy retains its explicit Docker step flags and direct argv calls. Project diagnostic tools and the legacy fixed command helper still need separate trust review.

## Filesystem boundaries

Project file paths now reject traversal, linked components, nonregular targets and selected sensitive paths. The context reader and writable paths in patcher, scaffold and deploy use the guard. Internal memory writes re-anchor serialized state to the current project. Patch writes use exclusive temporary files. An intermediate run exposed the need to canonicalize the backup root on macOS and to replace a test coupled to the old temporary filename. After correction, 183 tests passed and CLI type checking passed.

## File transaction journal

The patcher prepares a before image for every affected file and both rename endpoints before mutation. The latest transaction records changes, mode bits and explicit applying/committed/restoring/rolled-back state. Undo refuses conflicting user edits and reports incomplete transactions. Tests now cover automatic rollback on a later patch failure, restoration across creation/deletion/rename, and conflict/incomplete behavior. Default suite passed 186 tests in 14 files, and CLI type checking passed.

## Offline plan

Both plan entry points now stop after static manifest, environment, dependency and Dockerfile checks. They skip preflight, project subprocesses and project memory. Real CLI subprocess tests use a temporary project and home, detect a plugin-only problem and verify both directory listings. An initial run timed out because display imported an eager readline interface. Lazy initialization removed that dependency. The full suite then passed 188 tests in 15 files and CLI type checking passed.

## Diagnostic verification

Legacy and plugin findings now normalize into execution status and stable diagnostic identities. Repair and interactive patch verification compare before and after observations. The previous working-tree verifier's node-count behavior was superseded by the requested identity comparison. The graph's independent working-tree changes remain unstaged. The first suite run caught an inaccurate child-process mock contract that the previous parser-based pass condition masked. Capturing the callback exit and streams explicitly restored the contract. The full suite then passed 192 tests in 16 files and CLI type checking passed.

## Session budgets, endpoint probes and telemetry

CLI sessions now reserve calls, retries, bytes-based input estimates and requested output capacity before inference. Proposed command actions and file transactions consume session allowances. Adapters use abort signals, and only the transport layer retries. Endpoint health sends a minimal request to the endpoint being checked. Doctor writes local event metadata and prints a summary. Tests cover request deadlines, shared retry exhaustion and independent endpoint routing. The suite passed 195 tests in 17 files and type checking passed.

## Offline evaluation

The separately invoked evaluation uses three checked-in cases and scores the real repair and patcher with independent Node assertions and a path scope snapshot. Two repetitions passed the evaluation assertions. Four of six trials met both structural and semantic criteria. The intentionally bad case produced both partial outcomes. No live provider requests were made by this evaluation.

## Context and verified memory

Context assembly budgets privileged instructions, recent conversation, project evidence, request and reserved output. It rejects oversized requests explicitly. Repository guidance and memory now enter as untrusted evidence and known credential forms are redacted. An initial large-message test exposed slow credential-pattern matching. The URL matcher now bounds the scheme and username and anchors its search to a word boundary. The corrected suite passed 195 tests in 18 files, type checking and offline evaluation passed.

Context7 now queries selected known library IDs consistently and keys its cache by library, sanitized topic and requested size. Verified repair records are separate from legacy notes. Only a FIXED outcome with resolved checker evidence adds a record. Dependency changes invalidate recall and init no longer marks scaffolding as a verified repair.

## Regression recovery and final verification

Repair offers rollback when comparable checks observe an introduced blocker. The restore prompt is tied to that journal ID and refuses conflicts. The integration test exercises approval, the real mutation, a new checker error and user-confirmed restore. Chat compares diagnostics across executed commands as well as patches. Budget exhaustion terminates repair and chat at their next loop boundary.

Final working-tree checks: 196 passed in 18 default files, CLI type checking passed, offline evaluator passed, and the tracked diff passed whitespace checks. The staged snapshot is checked separately so the local commits do not depend on the user's prior edits.

Remaining work: the offline runner uses scripted proposals. Live evaluation, deterministic versus live routed comparisons and model cascading are pending. Production semantic checks are not yet project-configurable. Provider error categories and streaming usage normalization are incomplete. Command/tool budgets do not provide a hard deadline for human input or all legacy checkers. Automatic recovery after process interruption is deliberately replaced by visible journal state and manual inspection. No acceptance, paid inference or deployment was run.

The first staged-only checkout exposed two extra arguments in the committed doctor path that the working-tree overlay had obscured. They were removed from the index and verification was repeated in a fresh checkout of the index. The final staged-only snapshot passed all 196 default tests, CLI type checking and offline evaluation. The preexisting issue graph file still matches its audit fingerprint. Doctor and repair retain unstaged user changes where they do not conflict with the new interfaces.

## Project checks and live experiment opt-in

Added project-scoped semantic verification and a live evaluator with offline manifest preview, explicit plan-hash consent, fixed synthetic cases, literal configuration grading, provider deadline and request/token reservations. Tests exercise actual local semantic commands and mocked evaluation transport. The first semantic integration run exposed that the chat test used a nonexistent working directory, so its no-manifest setup now mocks the semantic provider explicitly while separate tests use actual temporary roots. The full suite, CLI type checking and the original offline evaluation passed after correction. Live inference remains pending user approval.

## Challenge corpus after the DeepSeek pilot

Archived the credential-free DeepSeek baseline and the unscored Groq transport result. Added ten challenge cases with versioned evidence, fixed candidate changes and independent behavior checks. Challenge plans can select a fixture subset while preserving the original pilot as their default. The grader now records resolved and regressed behavior for challenge trials. Tests enumerate candidate outcomes, check evidence omission, verify matrix scoring with scripted responses, and compile and execute the ordered export fixture. The default suite passed 214 tests in 22 files. CLI type checking and the original offline evaluation passed. No paid inference was run for challenge v2.
