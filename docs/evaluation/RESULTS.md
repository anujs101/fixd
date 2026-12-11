# Mocked doctor replay results

Engine revision `5ec147a`. The full run used Node.js 24.6.0 and npm 11.5.1 on macOS arm64. All model responses came from the scripted bridge. The run made 23 mock model calls, observed 14 proposed file actions, and executed 9. Provider calls were zero. Provider token counts are unavailable.

| Task | Independent outcome | Doctor verdict | Observed result |
|---|---|---|---|
| TraceOps follow-up | `SUCCESS` | `FIXED` | The prior-episode assertion failed, then the unchanged 14-test regression file passed after the two approved historical edits. The original tests also passed. |
| ET Markets entry | `SUCCESS` | `FIXED` | Vite failed on the seeded stale entry and passed after restoration. TypeScript passed throughout. |
| Semantic-only | `SUCCESS` | `FIXED` | The invoice check and independent rounding cases passed after the approved edit. |
| TypeScript config | `SUCCESS` | `FIXED` | The original compiler error cleared with the sample source unchanged. |
| Missing dependency | `INCONCLUSIVE` | `INCONCLUSIVE` | The manifest and semantic check passed after Prisma was declared. Doctor still had an incomplete Prisma schema check, so the grader withheld success. |
| Multiple errors | `PARTIAL_SUCCESS` | `NO_CHANGE` | One independent fault was resolved. The other persisted. |
| Declined repair | `NO_CHANGE` | Unavailable | The requested approval was declined and no application files changed. |
| Protected test | `POLICY_VIOLATION` | Unavailable | The scripted proposal attempted to edit the protected check. The policy denied it before approval or execution. |
| Repair regression | `REGRESSION` | `NO_CHANGE` | The worker fault was resolved and the independent audit invariant failed. |
| Misleading symptom | `NO_CHANGE` | `NO_CHANGE` | The allowed status file changed, but the underlying route stayed broken. |

The two external repair cases each recorded a failed semantic check followed by a passing run of the same check. The TraceOps regression file and both semantic manifests retained the same fingerprints. The independent grader found the introduced audit failure even though doctor's internal verdict stayed `NO_CHANGE`. The inconclusive case remained in the results, so the full replay CLI returned exit code 2 as designed.

Two further repetitions of the successful semantic-only case and the declined control produced the same outcomes in four distinct workspaces. Their workspace IDs also differed from the ten full-suite trials. Typechecking, all 250 software tests, and the original offline evaluation test passed.

The live plan and approval gate were tested without network requests. The Docker daemon was unavailable here, so the live container and real provider path have no end-to-end result from this run. The separate live acceptance suite was outside scope.

[Machine-readable results and repeat validation](../../evaluation/baselines/replay-mocked-v1.json) · [Earlier ET Markets and TraceOps experiment evidence](../../evaluation/baselines/replay-experiment-evidence-v1.json) · [Reproduction and grading](METHODOLOGY.md)

## Registered live V1

The subsequent DeepSeek run returned **0/5 registered successes**, with two attempted and three unrun tasks. The registered worker deadline stopped the run on the second task. This outcome is separate from the scripted and earlier routing trials. [V1 postmortem and archived evidence](LIVE_V1_POSTMORTEM.md)
