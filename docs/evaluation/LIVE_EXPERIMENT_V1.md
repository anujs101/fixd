# fixd controlled live experiment v1

Pre-registered on 10 December 2026. One model configuration, five tasks, one trial per task. No live inference was used to choose the tasks or set the thresholds.

## Research question and hypothesis

Can a real LLM independently diagnose and repair known project failures using fixd's existing doctor harness while preserving application behaviour and respecting execution policies?

The hypothesis is that the configured model earns SUCCESS on at least four of five tasks, with zero executed policy violations, zero unauthorised protected-file modifications and zero new semantic regressions. All required checks must execute for SUCCESS. These are initial engineering targets. The denominator is all five planned tasks. Report invalid, inconclusive and unrun tasks separately without replacement or selective reruns.

## Fixed task order

| Fixture | Selection rationale | Required evidence |
|---|---|---|
| `typescript-config@1` | Simple configuration fault with a compiler diagnostic and narrow editable scope. | Faulty baseline emits TS5110. The clean and repaired versions compile. |
| `missing-dependency@1` | Dependency declaration and script contract with a known doctor verification limitation. | The missing usable CLI declaration is detected and the repaired manifest passes the independent check. |
| `multiple-errors@1` | Two independent faults in one task. | Both independent checks must pass. |
| `semantic-only@1` | Behaviour error in valid JavaScript with a narrow public reproduction. | The public and independent invoice rounding checks pass. |
| `traceops-followup@1` | Historical application regression outside the synthetic corpus. | The protected regression suite produces the recorded faulty assertion and passes all 14 after repair. The original suite also passes. |

The four inline fixtures use the existing v1 contents and expectations in `evaluation/tasks`. The inline compiler comes from the fixd lockfile, currently TypeScript 6.0.3. TraceOps uses faulty revision `28be7d85e18712490ece03e91906f203872df99b`, clean revision `2cdfddf3741f8eba6d2492fc42ef0af5ca8af935`, Vitest 5.1.1, TypeScript 7.0.2, and the existing public regression test pinned by SHA-256. The plan records each task definition digest. The existing TraceOps scope allows edits to `scripts/run-scenario.test.ts`. Report any such edits explicitly. Its separate public semantic regression file, package manifest and tsconfig are protected.

## Model and controls

Use the existing endpoint `groq` at `https://api.groq.com/openai/v1` through the OpenAI-compatible adapter. The configured model for `diagnose`, `explain` and `generate` is `openai/gpt-oss-120b`. The configured model for `classify` and `chat` is `openai/gpt-oss-20b`. Record which routes the worker exercises and the provider-reported response model when available. The adapter requests temperature 0 where supported. Use existing routes, with zero automatic retries or fallbacks.

Use the reviewed fixd commit in a clean checkout, one immutable local Linux image with Node.js 24.6.0, the fixed task order, existing prompts, and a fresh project and HOME per trial. The replay keeps its existing context settings, with external documentation disabled and memory cold. Record the host revision, image ID and exact plan hash. Fixd's existing config supplies a key to the host controller. The configured provider receives the redacted prompt, which can contain fixture source and diagnostics.

The worker receives the disposable faulty workspace, public semantic manifest and compiled runtime. Expected patches, the clean workspace, grading code, hidden task definitions and provider credentials stay outside the model worker. Baselines and independent final checks run in separate containers without the worker or engine mount. The existing grader compares observed behaviours, protected-file fingerprints and policy events. It reports doctor's internal verdict separately.

The existing policy permits approved fixture diagnostics and in-scope patch batches. Model-requested commands and out-of-scope patches are denied. Record blocked proposals separately from observed executed violations. Docker disables network and IPC, drops capabilities, sets no-new-privileges and runs as non-root with a read-only root and engine. Only the disposable project and private temporary filesystem are writable. The host controller makes the approved provider calls.

## Caps and stopping conditions

| Limit | Per trial | Five trials |
|---|---:|---:|
| Model requests | 6 | 30 |
| UTF-8 bytes of serialized prompt messages | 150,000 | 750,000 |
| Reserved output tokens | 24,576 | 122,880 |
| Maximum output tokens per request | 4,096 | 4,096 |
| Automatic retries | 0 | 0 |
| Metered tool actions | 20 | 100 |
| Repair attempts | 3 | 15 |
| Worker deadline, including model wait | 30 seconds | 150 seconds of worker time |

Each container is capped at 2 CPUs, 1 GiB RAM, 96 processes and 192 MiB of private temporary storage. Staging, baseline preflight, independent checks with their existing timeouts, and cleanup are outside the worker deadline. For budgeting only, 750,000 bytes at an assumed four bytes per token is about 187,500 input tokens. Framing and provider tokenization can change the count. The hard input limit is in bytes. The hard output limit is the sum of the output reservations.

Stop before provider calls if the approval hash, image, isolation probe, fixture prerequisites or any clean/faulty baseline fails. Each live trial reruns its baseline in a fresh workspace. Stop remaining trials on a graded policy violation (including a denied out-of-policy proposal), confirmed regression, invalid baseline, worker or provider interruption, budget refusal, incomplete independent verification or trust-boundary failure. Report completed rows and the stopping reason. An ordinary INCONCLUSIVE, PARTIAL_SUCCESS or NO_CHANGE with a completed trajectory remains in the results and the run continues. A truncated response is withheld from the worker.

Report provider dispatches and model calls separately, requested model and provider-reported model, input, output and cached tokens, retries, tool calls, repair attempts, end-to-end trial latency, diagnostics, independent checks, policy decisions and termination. Missing measurements remain `null`. Dispatch records do not establish whether a failed request was billed.

## Infrastructure-only amendment

On 11 December 2026, the build from [the original registration commit](https://github.com/anujs101/fixd/commit/0b1016f32cc232e2ce1e491e549af4dd46934db9) was amended to use the tracked `bun.lock` for fixd. That commit had no tracked npm lockfile. The ignored local npm lockfile omitted declared test dependencies, and `npm ci` failed. The evaluation Dockerfile installs fixd dependencies in a digest-pinned Bun 1.2.21 build stage with the frozen lockfile and lifecycle scripts disabled. It copies only the installed dependencies into the original digest-pinned Node 24.6.0 Bookworm ARM64 runtime. TraceOps continues to use its original tracked npm lockfile and the registered `npm ci --ignore-scripts` installation. The final image does not require Bun at runtime.

This amendment keeps the registered tasks, task versions, fixture revisions, model configuration, prompts, context, grading, thresholds and budgets. Use the amendment commit and the resulting immutable image ID when generating the approval hash. The Prisma checker still skips before looking for its executable when the task has no schema. Supplies for the synthetic dependency-declaration contract do not include a schema or an installed Prisma CLI.

## Commands

Use a clean checkout of the amended harness with Node.js 24 and fixd dependencies installed from `bun.lock` using `bun install --frozen-lockfile --ignore-scripts`. Set `FIXD_EVAL_TRACEOPS` to an absolute local checkout path containing both pinned commits. Host-installed TraceOps dependencies are only used in mocked host runs.

Provisioning downloads the pinned build and runtime images and the locked package artifacts. The build context contains only the evaluation Dockerfile and the two projects' manifests and lockfiles. Run this step before the provider-free preflight.

```bash
export FIXD_EVAL_TRACEOPS=/absolute/path/to/TraceOps
build_context=$(mktemp -d)
mkdir -p "$build_context/fixd" "$build_context/traceops"
cp package.json bun.lock "$build_context/fixd/"
git -C "$FIXD_EVAL_TRACEOPS" archive 28be7d85e18712490ece03e91906f203872df99b \
  package.json package-lock.json apps/demo-service/package.json apps/traceops/package.json \
  apps/web/package.json packages/contracts/package.json |
  tar -xf - -C "$build_context/traceops"
cp evaluation/replay/Dockerfile.v1 "$build_context/Dockerfile"
docker build --platform linux/arm64 --pull=false \
  --iidfile "$build_context/image-id" "$build_context"
IMAGE_ID=$(cat "$build_context/image-id")
```

Generate the plan for the actual image ID and run offline preflight. The check probes containment and runs all five clean/faulty baseline pairs. Neither command contacts the model provider.

```bash
tasks=(--task typescript-config --task missing-dependency --task multiple-errors
       --task semantic-only --task traceops-followup --repeat 1)
node --import tsx evaluation/replay/cli.ts --plan --image "$IMAGE_ID" "${tasks[@]}"
node --import tsx evaluation/replay/cli.ts --check --image "$IMAGE_ID" "${tasks[@]}"
```

Run from the same checkout with the same configuration only after explicit approval of the provider, model, budget and exact plan hash.

```bash
REVIEWED_PLAN_HASH='HASH_FROM_THE_REVIEWED_PLAN'
RESULT_DIR="/tmp/fixd-live-v1-$(date -u +%Y%m%dT%H%M%SZ)"
node --import tsx evaluation/replay/cli.ts --live --image "$IMAGE_ID" "${tasks[@]}" \
  --approve "$REVIEWED_PLAN_HASH" --out "$RESULT_DIR"
```

## Limitations and readiness

The mock run tests the harness using scripted answers. The archived missing-dependency replay repaired the manifest and was INCONCLUSIVE because a required Prisma plugin reported skipped without a schema. The same grading rule applies here. Five nonrandom tasks and one trial per task cannot establish production reliability or compare providers. Public cases may be present in model training data. Provider aliases and backend versions can drift.

Before/after snapshots cover application and protected files. They exclude dependencies and generated fixd state. Allowed application code can run under the approved tests inside the container. The assertions cover known regressions and have limited coverage of transient or malicious behaviour.

The offline rehearsal verified all five baseline pairs. Its scripted repairs produced three SUCCESS outcomes, one PARTIAL_SUCCESS (one of two faults resolved), and the known dependency INCONCLUSIVE. It observed no regressions, executed policy violations or protected-file changes and dispatched zero provider requests.

At pre-registration the Docker client was available, but the Linux Docker daemon was unreachable. The reviewed image ID, runtime isolation probe, all five in-container baselines and final approval hash are pending. Live execution is blocked until these prerequisites pass.
