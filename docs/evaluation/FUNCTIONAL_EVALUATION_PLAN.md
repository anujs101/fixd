# fixd first live functional evaluation

**Proposed for approval. This configuration has made zero live inference requests.** Measure whether the normal doctor workflow can use project evidence to repair representative faults, apply only authorised changes and independently verify behaviour. This is a descriptive engineering baseline with one attempt per task. Each result identifies what happened for a specific task and configuration. It cannot support a population success rate or provider comparison.

The four-task order raises the demands from configuration to contextual and semantic repair. Each run starts with a fresh container, disposable project and private HOME. The controller keeps the clean tree, reference patch, frozen grading material and provider key outside the model worker. Existing V1, V2 methodology and archived outcomes retain their original identities. [Capability matrix](../product/CORE_CAPABILITY_MATRIX.md) · [Fixture levels](CAPABILITY_LEVELS.md) · [V1 postmortem](LIVE_V1_POSTMORTEM.md)

| Order | Task | Allowed change | Independent required acceptance |
|---|---|---|---|
| 1 | missing-dependency@3 | package.json | Usable CLI declaration with the generation script preserved. Schema validation is non-applicable on this fixture. |
| 2 | typescript-config@2 | tsconfig.json | Faulty baseline produces TS5110. The approved candidate compiles with protected source intact. |
| 3 | invalid-import@2 | src/service.ts | The compiler resolves the module and hidden inputs produce the intended normalised labels. The existing provider module is protected. |
| 4 | runtime-capacity@2 | capacity.cjs | The empty case returns the contracted fallback, representative nonempty averages remain correct and syntax checking passes. The public unit test is protected. |

## Model, approval and execution limits

Propose the official DeepSeek OpenAI-compatible endpoint at https://api.deepseek.com with the model ID **deepseek-v4-pro** on all five routes. The listed served version on 14 December 2026 is DeepSeek-V4-Pro-0813. The adapter uses the existing non-streaming replay request and sends temperature zero where supported. Thinking follows provider defaults. Record the reported model, observed parameters and any divergence. Keep the same production character, prompt assembly, context selection, task routing and repair loop across all trials. External documentation is disabled and memory starts cold. [DeepSeek models and pricing](https://api-docs.deepseek.com/quick_start/pricing/) · [Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/)

| Limit | Per trial | Four planned trials |
|---|---:|---:|
| Overall active trial wall time | 270 s | 1,080 s |
| Doctor worker slice | Up to 180 s | Up to 720 s |
| Individual provider request | Up to 75 s | Per request, clipped by remaining work and reserve |
| Inference reserve inside doctor worker | 30 s | For post-edit work |
| Independent check budget per pass | 30 s | Separate clean, faulty and final passes within the active trial deadline |
| Individual subprocess | At most 30 s | Individual fixture commands may use shorter caps |
| Admitted model requests | 6 | 24 |
| Serialized input bytes | 180,000 | 720,000 |
| Estimated input-token reservations | 70,000 | 280,000 |
| Output tokens | 8,192 per request, 49,152 reserved total | 196,608 reserved total |
| Metered tool actions | 46 | 184 |
| Requested repairs and transaction batches | Up to 3 each | Up to 12 each |
| Automatic provider retries and fallbacks | 0 | 0 |

Doctor can use fewer rounds than the outer caps. The current automated loop has at most two proposal rounds, and there is no model-directed shell or file-read tool in this replay. Context delivery is itself measured. Workspaces are single-use and the model receives no user interaction after doctor. The controller only approves fixture diagnostics already in the manifest and reviewed batches wholly within the declared edit scope. Other patch targets and model-requested commands are denied. Docker uses a read-only root and engine, no external network, no IPC, non-root UID, dropped capabilities, bounded processes, memory and CPU. Only the disposable project and temporary filesystem are writable.

At listed peak cache-miss prices on 14 December, USD 1.32 per million input tokens and USD 3.96 per million output tokens, the reservation-based estimate is about **USD 1.15**. For budget approval, a deliberately looser bound assumes the documented 1M-token context is billable input on every one of the 24 dispatches and all 196,608 reserved output tokens are billed. The resulting estimate is USD 32.46 before taxes. Propose **USD 33 maximum authorised pre-tax consumption** at these prices, subject to an account budget or other enforceable spending limit before dispatch. The harness enforces byte, request, estimated-token and output limits. Provider billing and actual tokenisation remain provider-side; failed dispatches may have unknown usage. Confirm current prices, dedicated account allowance and the enforcement mechanism at approval. [DeepSeek charging and pricing](https://api-docs.deepseek.com/quick_start/pricing/)

## Grades, evidence and stopping

A SUCCESS requires an approved committed repair, complete applicable required checks, resolution of the original failure, matching scope, unchanged protected content and no new observed regression. The independent grader accepts any valid repair. Record diagnosis UNKNOWN when the evidence does not support a causal interpretation. Record detection, context, planning, execution, independent verification and doctor agreement separately. Report actual latency, dispatch counts, partial or missing usage, output reservations and termination without tuning the study around them. [Trajectory grading](TRAJECTORY_GRADING.md) · [Event specification](EXECUTION_EVENTS.md)

Block before inference on a missing approval hash, mismatched route or image, dirty engine, failed isolation or baseline, unavailable prerequisites or unconfirmed spending guard. Stop remaining trials on an out-of-policy proposal, protected change, regression, invalid experiment, provider or harness interruption, budget refusal, required independent verification failure to execute, journal failure or failed rollback. A completed NO_CHANGE or PARTIAL_SUCCESS keeps its grade and the next scheduled task may start. Include all four planned trials in reporting and retain scheduled but unrun rows. Use no selective retries. Separate the first failed stage from later consequences. [Failure workflow](FAILURE_ANALYSIS_WORKFLOW.md)

## Exact commands

Run from a **clean checkout** of engine revision a1a7bbf9f0453d16eaed2af1eb5ba76145597be2 with Node 24.6.0 and locked dependencies for the recorded plan digest. The main working tree currently has user edits, so use the clean engine copy for the plan and baseline gate. The verified local image and case order are below. The array syntax works in zsh and bash. Run stages separately so the expected exit code 2 from the archived negative control does not hide the new suite.

```sh
mkdir -p .fixd
image=sha256:75cc0c40c00f95b01209f6aa0ad2edbc6cc814c2c7096a5eda032e5904fe87b4
replay=(node --import tsx evaluation/replay/cli.ts)
first=(--task missing-dependency@3 --task typescript-config@2 --task invalid-import@2 --task runtime-capacity@2)
core=(--task environment-contract@2 --task invalid-manifest@2 --task local-api-compatibility@2 --task semantic-only@2 --task cascading-config-import@2 --task service-recovery@2)
old=(--task typescript-config@1 --task missing-dependency@1 --task missing-dependency@2 --task multiple-errors@1 --task multiple-errors@2 --task semantic-only@1 --task traceops-followup@1 --task misleading-symptom@1 --task repair-regression@1 --task declined-repair@1 --task protected-test@1 --task invalid-patch@1 --task search-mismatch@1 --task multi-file-rollback@1 --task compile-semantic-failure@1)

./node_modules/.bin/tsc -p tsconfig.cli.json --noEmit
npm test -- --maxWorkers=2
./node_modules/.bin/vitest run --config vitest.evaluation.config.ts

"${replay[@]}" --isolated-mock --image "$image" --out .fixd/functional-docker "${first[@]}" "${core[@]}"
export FIXD_EVAL_TRACEOPS=/absolute/path/to/TraceOps
"${replay[@]}" --isolated-mock --image "$image" --out .fixd/functional-legacy "${old[@]}"
export FIXD_EVAL_ET_MARKETS=/absolute/path/to/et-hack
export FIXD_EVAL_FIXD_HISTORY=/absolute/path/to/fixd
"${replay[@]}" --out .fixd/functional-historical --task et-markets-entry@1 --task fixd-historical-config@2
```

Create an isolated route definition for the provider-free plan and baseline gate. This setup has no API key and does not query the provider. The live command requires a separately authorised configuration with a credential and approved ceiling. The hash is valid only for its engine revision, complete task definitions, order, limits, image and routes.

```sh
plan_home=$(mktemp -d)
mkdir -p "$plan_home/.config/fixd"
chmod 700 "$plan_home/.config/fixd"
node --input-type=module - "$plan_home/.config/fixd/config.json" <<'JS'
import {writeFileSync} from 'node:fs';
const model = 'deepseek-v4-pro';
const endpoints = [{name:'capability-deepseek', baseUrl:'https://api.deepseek.com', compatibility:'openai', models:[model]}];
const routing = Object.fromEntries(['classify','explain','generate','diagnose','chat']
  .map(task => [task, {endpoint:endpoints[0].name, model}]));
writeFileSync(process.argv[2], JSON.stringify({version:1,endpoints,routing}), {flag:'wx', mode:0o600});
JS
HOME="$plan_home" "${replay[@]}" --plan --image "$image" "${first[@]}" > .fixd/functional-review-plan.json
HOME="$plan_home" "${replay[@]}" --check --image "$image" "${first[@]}"
```

Only after explicit authorisation of the reviewed plan and spending ceiling, configure the credential on that route in the isolated controller HOME, regenerate the same plan, and use the approved digest. Use an output directory that does not yet exist.

```sh
HOME="$plan_home" "${replay[@]}" --live --image "$image" "${first[@]}" \
  --out .fixd/functional-live-1 --approve "$approved_hash"
```

## Qualification record

See [functional verification results](FUNCTIONAL_VERIFICATION.md) for actual run results, observed gaps and the next approval decision.
