# Evaluation results

Baseline software tests passed 177 of 177. The three new repair approval regression tests initially failed because the actual repair and patcher integration did not request consent. After the change the software suite passed 180 of 180. The regression fixture uses a mocked model and a real patch application boundary. No benchmark trials or live inference results are available.

## Offline corpus v1

On Node v24.6.0 and macOS arm64, two repetitions of three scripted cases yielded **6 valid trials**, **4 verified repairs**, **2 partial repairs**, and **0 unrelated modifications**. The two partials were the intentionally incorrect proposals. Both satisfied the structural check and failed the independent runtime assertion. Each trial used one scripted completion and one recorded approval. Mean trial time was 267.2 ms on this run. It includes fixture setup and independent Node checks. Input/output tokens, monetary cost, model diagnosis accuracy and live-provider repair quality were unmeasured.

## Live runner validation

Before the recorded live runs below, mocked HTTP tests verified the 30-request example matrix, exact plan-hash consent, pinned routing, evidence omissions, refusal of underfunded plans, and independent rejection of invalid proposals. Those checks validate execution and scoring behavior. They provide no evidence about a real model or provider.

## Recorded live pilot

The [DeepSeek v1 pilot](../../evaluation/baselines/deepseek-pilot-v1.json) records the reviewed plan, model IDs, fixture hash, all 15 scored trials, token counts and latency. Each variant verified 3/3 repairs and diagnosed 3/3 causes. The omission variants saved 16–17% input tokens against routed full context on the same three fixtures. This is a measurement on the synthetic pilot, with one repetition. It cannot distinguish differences in repair quality. DeepSeek reported 3,344 input tokens, including 128 cached tokens, and 160 output tokens.

The [Groq v1 transport run](../../evaluation/baselines/groq-pilot-v1.json) is separate. All 15 trials stopped with a request error and none were scored. The harness did not capture a cause for those errors.

## DeepSeek challenge v2 routing

The [routing archive](../../evaluation/baselines/deepseek-routing-v2.json) includes the reviewed plan, 40 scored trials and paired latency summary. Pro only and Flash → Pro each verified 20/20 repairs with zero regressions. Classification accuracy was 16/20 for Pro only and 20/20 for Flash → Pro. Flash → Pro took 1.639 s per trial on average versus 2.334 s for Pro only. It was faster in all 20 matched pairs, with a median paired saving of 708 ms. Provider usage was 6,520 input and 214 output tokens for Pro only, and 6,530 input and 222 output tokens for Flash → Pro. All 80 requests returned HTTP 200.

Both routes reached the repair ceiling. This run therefore supports a latency comparison on the challenge suite and does not distinguish repair quality. Context ablations require a separate run with routing held fixed.

## Disposable fixd CLI repair

The [archived repair trial](../../evaluation/baselines/deepseek-real-fixd-config-repair.json) used a disposable copy of fixd at `262ded8`. The clean CLI typecheck and 214 tests passed. A seeded `moduleResolution` mismatch reproduced TS5110. Flash classified the failure as configuration and Pro proposed restoring `Bundler`. The production patcher applied only that approved field. The CLI typecheck and all 214 tests passed again. A hash comparison across 137 tracked files found only the approved configuration file changed, and its parsed JSON matched the clean baseline. Both DeepSeek requests returned HTTP 200 with no retries. Provider usage totaled 539 input and 13 output tokens. This was one controlled repair with the provider adapters and patcher invoked directly.
