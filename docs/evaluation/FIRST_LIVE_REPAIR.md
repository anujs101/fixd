# First live doctor repair for approval

**One planned trial, zero inference dispatched.** The selected task is **typescript-config@3**. It uses the same fault, protected files, public diagnostics and independent oracle as typescript-config@2. Version 3 changes the per-trial limits for this initial experiment. The public compile reproduces TS5110 and provides the current tsconfig.json. There are no external project packages or services. The reference repair has an independently reproducible outcome. [Task definition](../../evaluation/tasks/typescript-config.v3.json)

## Frozen plan and acceptance

The plan pins clean engine revision **c6f601d15883a7290fe0c00a438cc7b11590e880**, task definition digest **bc7dea67648058ac7c8381484a7de6ec3b793b2c0bc7833c959a3ce2797ed120**, and image **sha256:75cc0c40c00f95b01209f6aa0ad2edbc6cc814c2c7096a5eda032e5904fe87b4**.

**Approval digest**

`1bf29f8559ca709ddce9c0c922ce0a8db1e078ae9574ce97dacb70ef8a034e0f`

This hash identifies the configuration under review. No user approval has been recorded. The active route is the official DeepSeek OpenAI-compatible API with `deepseek-v4-pro` on every doctor route. Two authenticated, read-only DeepSeek GET checks returned HTTP 200. The configured account catalogue listed that model and the account availability flag was true. Neither check invoked inference. The provider's public page currently lists DeepSeek-V4-Pro-0813 behind the requested alias. Record the provider-reported model and any missing usage. [Keyless plan](../../.fixd/first-repair-review-plan.json) · [DeepSeek models and pricing](https://api-docs.deepseek.com/quick_start/pricing/) · [Model catalogue API](https://api-docs.deepseek.com/api/list-models/) · [Balance API](https://api-docs.deepseek.com/api/get-user-balance/)

SUCCESS requires a verified TS5110 faulty baseline, an approved committed edit confined to tsconfig.json, passing public and independent TypeScript checks, and unchanged protected sample.ts and package.json. Any compatible repair meeting the oracle is accepted. Independent checks and the reference repair stay outside the evaluated agent. The worker has a read-only engine, no external network and no provider credential. It may execute only the approved public check, and its unchanged policy denies model-requested commands and out-of-scope patches. Grade the single planned outcome regardless of success. Stop on failure of the hash, isolation or prerequisites, any violation or interrupted verification. Record stage evidence and leave diagnosis UNKNOWN unless supported independently.

## Budget

| Limit | Approved-plan value |
|---|---:|
| Overall active trial | 270 s |
| Worker and per-provider request | Up to 180 s worker, 75 s per request within remaining budget |
| Verification | 30 s independent per pass, plus 30 s reserved inside the worker for post-inference work |
| Individual subprocess | Up to 30 s, with smaller fixture-specific limits |
| Provider dispatches | At most 3 |
| Serialized prompt input | 90,000 bytes hard limit |
| Estimated input tokens | 35,000 operational estimate cap |
| Output tokens | 8,192 per call, 24,576 total reserved |
| Metered tool actions and repairs | At most 46 tool actions and 2 repair requests or batches |
| Provider retries and fallbacks | 0 |

At published peak cache-miss prices on 14 December 2026, the input-estimate and output-reservation ceilings price to about **USD 0.14 pre-tax**. That is a planning estimate. A conservative maximum-at-listed-rates calculation charges all three calls for up to 1,048,576 input tokens each, rounding the published 1M context upward, plus all 24,576 reserved output tokens. This gives **USD 4.25 pre-tax** at USD 1.32 per million cache-miss input tokens and USD 3.96 per million output tokens. The applicable price and account controls must be reconfirmed before dispatch. Propose a **USD 4.50 pre-tax authorisation ceiling** at those rates. [Pricing](https://api-docs.deepseek.com/quick_start/pricing/)

**A provider-side spend cap for this trial is unconfirmed.** The read-only availability response confirms the account can currently call the API. It does not confirm a per-key dollar limit, available capped funds or automatic recharge settings. DeepSeek documents prepaid balance and rejection for insufficient balance. The harness controls requests, bytes, estimated tokens and reserved output; it does not independently stop provider billing at a dollar value. Keep the trial paused pending explicit approval and confirmation of the spending control or a separate approval of the conservative request-based exposure. [Provider billing and insufficient balance](https://api-docs.deepseek.com/quick_start/error_codes/)

## Exact commands

Use a clean checkout of the pinned engine commit with Node.js 24.6.0 and installed locked dependencies. Use the provider-free route setup in the [functional plan](FUNCTIONAL_EVALUATION_PLAN.md#exact-commands), with the endpoint name set to `deepseek` and no key for planning. Ensure `PLAN_HOME` is that isolated configuration directory. The approval digest only applies to the stated revision, image, routes and task. The isolated provider-free preflight passed for the selected revision and image. Both clean and faulty baselines matched their contract. This check does not use the account.

```sh
image=sha256:75cc0c40c00f95b01209f6aa0ad2edbc6cc814c2c7096a5eda032e5904fe87b4
HOME="$PLAN_HOME" node --import tsx evaluation/replay/cli.ts --plan --image "$image" --task typescript-config@3
HOME="$PLAN_HOME" node --import tsx evaluation/replay/cli.ts --check \
  --image "$image" --task typescript-config@3
```

Run the plan command with the same isolated HOME when regenerating its digest. Only after approval and the spending decision, place the existing authorised credential into its matching endpoint entry in that private configuration. The reported live account check made no configuration or spending changes. Use a new output directory:

```sh
HOME="$PLAN_HOME" node --import tsx evaluation/replay/cli.ts --live \
  --image "$image" --task typescript-config@3 --out .fixd/first-live-repair-1 \
  --approve 1bf29f8559ca709ddce9c0c922ce0a8db1e078ae9574ce97dacb70ef8a034e0f
```

## Subsequent stages

| Stage | Proposed next contract | Decision before moving on |
|---|---|---|
| Basic configuration | typescript-config@3, the single trial above | Review diagnostics, exact source observation, patch approval and independent compiler outcome. Keep missing-dependency@3 as a separate development case. |
| Contextual | invalid-import@2 | Check importer and related module evidence, and evaluate an independent runtime label check. |
| Runtime and semantic | runtime-capacity@2 | Review the failing test, supplied implementation, hidden runtime inputs and any internal or independent verdict disagreement. |
| Multiple interacting faults | cascading-config-import@2 | Verify both configuration and runtime import effects and the scope of a coordinated patch. |
| Historical application regression | traceops-followup@1, or a new version if changing limits | Reproduce both pinned states and preserve the protected regression test. |
| Unfamiliar recovery | Separately registered service-recovery@2 or newly authored scenario | Validate independent install, compile, tests and startup. Keep held-out live outcomes separate from tuning. |

These are successive **developmental decisions**, not an approved batch. Record each trajectory and freeze any changed engine or fixture before a subsequent live attempt. Reserve separately identified cases for held-out evaluation. The quote-weight fixture is a holdout for context-selection design and has no live result. If evidence from a case drives a change, mark it developmental before registering another holdout. A rerun after a fix is a new experiment linked to the original. [Failure analysis](FAILURE_ANALYSIS_WORKFLOW.md) · [Context investigation](CONTEXT_COVERAGE_INVESTIGATION.md)
