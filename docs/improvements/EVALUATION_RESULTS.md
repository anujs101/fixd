# Evaluation results

Baseline software tests passed 177 of 177. The three new repair approval regression tests initially failed because the actual repair and patcher integration did not request consent. After the change the software suite passed 180 of 180. The regression fixture uses a mocked model and a real patch application boundary. No benchmark trials or live inference results are available.

## Offline corpus v1

On Node v24.6.0 and macOS arm64, two repetitions of three scripted cases yielded **6 valid trials**, **4 verified repairs**, **2 partial repairs**, and **0 unrelated modifications**. The two partials were the intentionally incorrect proposals. Both satisfied the structural check and failed the independent runtime assertion. Each trial used one scripted completion and one recorded approval. Mean trial time was 267.2 ms on this run. It includes fixture setup and independent Node checks. Input/output tokens, monetary cost, model diagnosis accuracy and live-provider repair quality were unmeasured.

## Live runner validation

No live or paid experiment has been run. Mocked HTTP tests verified the 30-request example matrix, exact plan-hash consent, pinned routing, evidence omissions, refusal of underfunded plans, and independent rejection of invalid proposals. Those checks validate execution and scoring behavior. They provide no evidence about a real model or provider.
