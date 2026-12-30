# Architecture changes

Repair offers a reviewed batch, chat approves individual patches, and interactive scaffolding approves a reviewed batch. The explicit default scaffold option limits automatic writes to new files. The patcher copies proposal values and fingerprints affected files before preview, including both sides of a rename. It checks state again after approval and before each action. Overlapping targets in a batch require separate approval.

The typed contract also supports read-only rejection and preview-only operations. Full command policy, unified verification and the evaluation harness are separate phases.

Both plan entry points run static checks before endpoint preflight and memory. They return a report of available static evidence. Applying a fix requires starting an interactive doctor session.

Verification compares diagnostic identities independently of graph grouping. A new blocker on a comparable check is a regression even when the count stays constant. Missing or incomplete required execution yields inconclusive evidence. With comparable checks, removing every blocker yields fixed and removing some yields partially fixed. Remaining outcomes are no change. These verdicts apply only to executed checks.

```mermaid
flowchart LR
  A[Project evidence] --> B[Context budget and redaction]
  B --> C[Configured model route]
  C --> D[Parse and validate action]
  D --> E[Policy and user approval]
  E --> F[File transaction or argv execution]
  F --> G[Independent diagnostic comparison]
  G --> H[Local events and verified memory]
  G --> B
```

Run doctor with `FIXD_CONTEXT_DOCS=off`, `FIXD_CONTEXT_MEMORY=off` or `FIXD_CONTEXT_GRAPH=off` to disable selected prompt sources for comparison. Graph formatting inside automatic repair remains active, so the graph switch currently affects interactive context. These switches leave approval and filesystem policy in force.

## Project-defined semantic checks

Create `.fixd-checks.json` at the project root. For example:

```json
{
  "version": 1,
  "checks": [
    {"id": "behavior", "executable": "node", "args": ["--test", "test/behavior.test.js"], "timeoutMs": 30000}
  ]
}
```

Run `fixd doctor --semantic-checks` and review the displayed argv before enabling it. The authorization covers the exact configuration in that session, after which the checks can run before and after repairs or approved commands. The manifest is reserved from model file access. If the manifest changes, the result becomes unavailable until reviewed again. Configured checks without session approval contribute unavailable evidence. `timeoutMs` may be at most 1800000 (30 minutes). An exit of zero passes, a completed nonzero exit creates a blocking diagnostic, and a missing binary or interrupted execution is incomplete. Output is excluded from prompts and telemetry. Static plan mode remains offline.

Approved semantic checks use the project's working directory and a reduced inherited environment. Package scripts and test commands are executable project code and inherit the user's OS permissions. Build outputs or other side effects can interfere with later checks and fall outside file rollback. Use trusted projects and checks with controlled side effects.

## Doctor provider checks

After checkout approval, doctor starts with local diagnostics. Each inference task uses only its configured endpoint and model when a completion is needed. A failed request identifies the task, endpoint alias and configured model. The shared provider layer distinguishes configuration, authentication, rate limits, timeouts, connection failures, temporary unavailability, rejected requests and invalid completions. It records route and attempt metadata without echoing provider error bodies. Use `fixd status` for deliberate checks across all configured endpoints.


## Trusting a checkout

Each interactive doctor session asks for an explicit `y` or `yes` before it runs project diagnostics. This applies to `--fast` as well. Declining or providing no answer shows the static plan without running project tools, invoking a model, or writing project session state. Both `fixd plan` and `fixd doctor --plan` skip the prompt and remain static. The approval expires with the session. Exact semantic commands, model-generated commands and patches still have their separate approvals. Approved project tools run with the current account's permissions.
