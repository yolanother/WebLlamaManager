# Qwen4-35B-A3B: concurrency and capacity on Strix Halo + RTX 3090

Measured 2026-12-07 for epic `T32f4a7a4c381f`, which evaluated Qwen4-35B-A3B as the
duo worker. The operator approved replacing Qwen3.6-35B-A3B with it the same day.
This document records the install, the engine requirement, the measurements behind
the swap, and how many instances each box can run in parallel.

## Installed artifacts

Source: [`ggml-org/Qwen4-35B-A3B-GGUF`](https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF),
Q4_K_M, in `~/models/ggml-org_Qwen4-35B-A3B-GGUF/`. The router model key is
`ggml-org_Qwen4-35B-A3B-GGUF`.

| Role | File | Bytes |
|---|---|---:|
| Weights, shard 1 of 3 (metadata only) | `Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf` | 10,948,032 |
| Weights, shard 2 of 3 | `Qwen4-35B-A3B-Q4_K_M-00002-of-00003.gguf` | 27,989,660,224 |
| Weights, shard 3 of 3 | `Qwen4-35B-A3B-Q4_K_M-00003-of-00003.gguf` | 4,897,230,240 |
| Vision projector | `mmproj-Qwen4-35B-A3B-Q8_0.gguf` | 614,194,208 |
| MTP sidecar | `mtp-Qwen4-35B-A3B-Q8_0.gguf` | 2,006,806,176 |

`SHA256SUMS` in the same directory records the hashes, which match the Hugging Face
LFS object ids. The `hf` CLI was broken on Frostburn, so the files were downloaded
with `aria2c -x16` (~66 MiB/s). aria2c saved them under xet hash names, and they were
renamed after verification.

## Model shape

- Architecture `qwen4exp`: 40 layers, of which 30 are Gated DeltaNet and 10 are
  attention. It is a mixture of experts with 256 experts, 8 routed plus 1 shared
  active, and about 3B active parameters.
- KV cache is about 20 KiB per token. The trained context is 1,048,576 tokens. The
  duo worker asks for 262,144, the planner's window, because a larger window would
  only spend about 15 GiB more KV that the chain cannot use. Since 2026-12-11 the
  worker serves at its configured window (65,536) and steps up to 256k, 512k and
  1M only when a request needs it. See
  [Context ladder](../Designs/ContextLadder.md).
- It has a per-layer n-gram embedding table of about 20B rows, about 12 GiB at
  IQ4_NL. This table is the memory lever covered below.
- The chat template accepts only the reasoning efforts `xhigh`, `high`, `low` and
  `off`, and **raises** on anything else, including OpenAI's `medium`. The manager
  translates `medium` to `high` and `minimal`/`none` to `off`
  (`api/reasoning-effort-targets.js`, `qwen4Effort`). Duo steps get the same
  translation in `api/duo-chain.js`.
- The template also raises on effort `off` while `enable_thinking` is true, and
  `enable_thinking` defaults to true. So the proxy adds `enable_thinking: false`
  whenever a Qwen4 request's effort ends up `off` and the caller did not set
  `enable_thinking` (`qwen4ThinkingKwargs`).

## Engine requirement

Qwen4 needs llama.cpp with upstream `74e7f4465 model: qwen4 (#33626)`.
`.llama-cpp-version` now pins tag **b13057** (`05446fd8bd`). It passed the three-model
bump gate (Qwen3-8B text, Gemma-4 E2B vision+MTP, Muse Glimmer+mmproj). Qwen3-8B
decoded faster on it: 21.4 tok/s against 18.2 on b10752.

## The n-gram table: resident vs lazy

| Mode | Flags | Memory per process | Multi-stream decode |
|---|---|---|---|
| Resident (default) | none, or `--lazy-mode off` | ~32 GiB, anonymous RAM, not shared | scales |
| Lazy | `--load-mode mmap --lazy-mode on` | ~21 GiB | flat ~41 tok/s at 1, 2 and 4 streams |

At one stream, lazy loses little (39 vs 42 tok/s), so it is easy to conclude it is
free. It is not: it holds aggregate decode flat until about 8 streams. Lazy numbers
also varied between runs with page-cache warmth. The engine's default `auto` mode
turns lazy on for any tensor over 4 GiB, so the duo worker sets `lazy-mode = off`
explicitly.

## Measurements

These runs used `scripts/concurrency-bench.mjs`: streaming requests with distinct
prompts, 256 tokens each, `ignore_eos`. Aggregate tok/s is total tokens divided by
the time from the first token to the last. Each figure is the median of 3 reps.
Strata kept running on drakemore throughout (the operator chose coexistence), and its
CPU ticks were logged for each run to flag contamination. Frostburn was not used,
because knowledge-sync traffic contended for its GPU.

### drakemore Strix Halo iGPU, one server with N slots (aggregate tok/s)

| Streams | Qwen4 lazy (21 GiB) | Qwen4 resident (32 GiB) | Qwen3.6-35B-A3B |
|---:|---:|---:|---:|
| 1 | 41.7 | 43.0 | 54.5 |
| 2 | 40.7 | — | 52.5 |
| 4 | 41.3 | 119.1 | 87.6 |
| 8 | 112 | 154 | 129.7 |
| 16 | 175.5 | — | 231.7 |

### drakemore RTX 3090 (24 GB)

Qwen4 under auto-fit. Pods held 4.2 GB of the card, so some experts went to the CPU.
`-ngl 99` ran out of memory on the 19.86 GiB buffer. The card was locked at priority
80 through the GPU reservations API for the duration.

| Streams | Aggregate tok/s |
|---:|---:|
| 1 | 74.3 |
| 2 | 78.8 |
| 4 | 85.4 |
| 8 | 174.9 |

### MTP speculative decoding, single stream (Frostburn iGPU, 2026-12-09)

The router attaches `mtp-Qwen4-35B-A3B-Q8_0.gguf` as `--model-draft` on its own, so
`default-medium` runs MTP with llama.cpp's default draft depth (`--spec-draft-n-max 3`).
b13057 has no per-request override, so each setting below ran on its own standalone
server (b13057 ROCm, `-c 8192`, the router's copy unloaded). Each figure is the mean of 3
non-thinking requests of 512 tokens. "Code" is an LRU-cache task at temperature 0; "story"
is creative prose at temperature 0.7.

| Draft setting | Code tok/s | Code acceptance | Story tok/s | Story acceptance |
|---|---:|---:|---:|---:|
| MTP off (`--spec-type none`) | 40.5 | — | 41.2 | — |
| n_max 2 | 70.7 | 0.86 | 47.9 | 0.40 |
| **n_max 3 (router default)** | **79.2** | 0.81 | 44.8 | 0.30 |
| n_max 4 | 76.5 | 0.74 | 39.7 | 0.25 |
| n_max 3, p-min 0.5 | 74.1 | 0.83 | 42.8 | 0.44 |
| n_max 4, p-min 0.75 | 73.8 | 0.89 | 40.7 (1 run) | 0.60 |

- MTP roughly doubles decode on predictable text (code, structured output). On creative
  sampling it adds only 10-16%.
- The default depth of 3 is the best setting for code. Depth 2 is about 3 tok/s faster on
  prose but 8 tok/s slower on code. A `--spec-draft-p-min` cutoff never helped.
- So the "70+ tok/s" public reports for Strix Halo describe MTP on code-like output.
  Without MTP this engine does about 41 tok/s.
- The p-min 0.75 at depth 3 and p-min 0.9 at depth 6 runs did not finish: the router
  reloaded Qwen4 for a live client, and the memory watchdog stopped the test server.

### Capability (scripts/model-compare-eval.mjs, 3 repeats, non-thinking)

| Model | Score |
|---|---|
| Qwen4-35B-A3B | 27/27 |
| Qwen3.6-35B-A3B | 26/27 (one `code:intervals` miss) |

The eval is saturated and does not separate the two models. It shows that Qwen4
regresses nothing that the worker role needs: tool choice, tool restraint, JSON
schema output, small coding tasks, and a three-step agent loop.

## How many instances in parallel

- **One server with N slots beats N processes.** Each process holds its own resident
  table (~32 GiB), while slots share the weights and add only KV. The resident iGPU
  server reached 154 tok/s at 8 slots.
- **Multiple processes were not measured.** With Strata coexisting on drakemore, a
  second process would have pushed available memory below the 12 GiB floor that
  guards against the amdgpu OOM-kill panic. The capacity figures below are estimates
  from per-process memory, not measured throughput.
- **A free 128 GB Strix Halo** fits about 3 resident or about 4 lazy processes,
  leaving the 12 GiB floor.
- **The 3090 fits 1 process**, with part of the experts on the CPU.
- **In duo:** before the swap, the planner plus the Qwen3.6 worker left 76 GB
  available. The resident Qwen4 worker costs about 4 GB more net (+11.5 GiB of table,
  −6 GiB of KV at the duo window).

## Tradeoff accepted by the swap

Qwen3.6-35B-A3B decodes about 27% faster at one stream on the iGPU (54.5 vs 43). With
the table resident, Qwen4 is faster at 4 and 8 streams (119 vs 88 at 4). Qwen4 also
brings a 1M trained context, an MTP sidecar and vision. Given this report, the operator
chose Qwen4.
