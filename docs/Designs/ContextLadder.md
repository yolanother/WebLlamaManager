# Context ladder: on-demand context window for the Qwen4 worker

Epic T33072811df854, 2026-12-11. Code: `api/context-ladder.js` (planner and
`ContextLadder` coordinator), wired in `api/server.js`.

## Why

Qwen4-35B-A3B (`ggml-org_Qwen4-35B-A3B-GGUF`, served as `default-medium` and as the
duo worker) is trained to 1,048,576 tokens. Its KV cache costs about 20 KiB per
token. Running it at 1M all the time would hold about 20 GiB of KV that almost no
request uses. Running it at 65,536 failed on 2026-12-11 between 09:03 and 09:35Z:

- Headless `claude -p` calls asked for `max_tokens: 32000`.
- Four of them shared the 65,536-token unified KV of a 4-slot child and filled it.
- The MTP draft decoder crashed two of those tasks.
- The memory guard then unloaded both models.
- The clients had already aborted, but generation kept running, because
  `/v1/messages` never passed an abort signal.

## Behaviour

- **Rungs.** The base is the worker's configured preset `ctx-size` (65,536 today). The
  rungs above it are 262,144, 524,288 and 1,048,576.
- **Reservation.** Every local request to the worker, and every duo worker step, reserves
  its prompt estimate plus its output reservation before it queues.
  - The prompt estimate is the request JSON length divided by 4. Media in a `data:` URL
    or a `data` field counts as 1,500 tokens each, not its byte length.
  - The output reservation is `max_tokens`, `max_completion_tokens` or
    `max_output_tokens`. When none is set it is 8,192.
  - The output reservation is capped at 32,768 (`MAX_OUTPUT_RESERVATION`). A larger
    `max_tokens` is a ceiling, not a need: at 20–40 tok/s, 32k tokens is already 15–30
    minutes of output. Only a large prompt can grow the window. On 2026-12-11 a 7-token
    prompt with `max_tokens: 600000` reloaded Qwen4 at 1M on Frostburn, and that
    contributed to a kernel OOM kill.
- **Headroom.** Only 90% of a window can be reserved. The KV never runs full, which keeps
  the MTP draft out of the state that crashed it. The engine cannot switch MTP off per
  request (`--spec-type` is fixed at load), so the headroom is the guard.
- **Admission order:**
  1. If the request fits beside the work already in flight, it is served.
  2. If it fits alone but not beside the in-flight work, it waits. A step-up would also
     have to drain the in-flight work, so waiting is never worse.
  3. If it does not fit even alone, the ladder drains the in-flight work. It then rewrites
     the worker's preset `ctx-size` and calls the router's `GET /models?reload=1`. The
     router unloads only the changed child, which respawns at the new window on its next
     request. Other models and the router stay up.
  4. If no affordable rung fits the full budget, the request is planned again with its
     output reservation capped at the 8,192 default. Only when even that does not fit, because the prompt itself is too
     large, is the reservation clamped to the whole current window, so the request runs
     alone.
- **FIFO.** Admission is first-in, first-out, so a waiting large request is not starved by
  small ones that arrive after it.
- **Memory check.** A step is allowed only if MemAvailable minus the extra KV stays at or
  above the guard's shed line plus `guard.ctxLadderMarginGb` (default 8 GiB).
  - With the earlier 2 GiB margin, a 1M step on Frostburn passed with 0.1 GiB to spare.
    A release build running at the same time then drove MemAvailable to 4 GiB, and the
    OOM killer took a llama-server, which is the known trigger for the amdgpu panic.
  - No step is allowed while the memory guard is in `watch` or `shed`.
  - The extra KV is charged at 2× the GGUF figure (`LADDER_KV_FACTOR`). This was measured
    on Frostburn: Qwen4 costs 36.7 GiB to load at 65,536 and 45.2 GiB at 262,144. That is
    about 39.7 KiB per extra token, against the 20 KiB `kvFootprint` derives. The QSA
    indexer cache and the MTP draft's KV make up the rest.
  - What this means with Qwen4 loaded at 65k: about 7.5 GiB more for 256k, 17.5 GiB for
    512k and 37.5 GiB for 1M. With the shed line at 16 GiB and the 8 GiB margin, 1M needs
    about 61.5 GiB available. Frostburn rarely has that, so 1M requests normally go to
    drakemore.
  - **Strata as reclaimable memory.** On a box where Strata is the exclusive engine, its
    measured footprint (`hipFootprint`, the MemAvailable drop when it spawned) counts as
    reclaimable.
    - A step that fits only without Strata swaps Strata out first, then re-checks real
      memory, then reloads.
    - A step that fits beside Strata never swaps it out.
    - Background work never steps, so it never triggers the swap.
  - A refused rung is logged as `[ctx-ladder] … refused`, and the next rung up is tried.
- **Step-down.** After 10 idle minutes with nothing reserved, the window returns to the
  base and the KV is freed.
- **Where it is active.** The ladder runs only in router mode, and only when the default
  context lives in the preset (`resolveContextMode() === 'preset'`). A router CLI
  `--ctx-size` overrides every preset section, so the ladder turns itself off in that case.
- **Logs.** Look for `[ctx-ladder] ggml-org_Qwen4-35B-A3B-GGUF: context 65536 -> 262144 …`
  in the system log.

## Priority, overflow and drakemore (2026-12-11)

- **Background work never steps up.** A request with `x-llama-priority: background` (or
  `request_priority`) reserves within the current window. A step-up drains and reloads
  the child, which would stall interactive callers for low-priority work such as podcasts.
- **Overflow to a peer.** `resolveBackendRoute` keeps the Qwen4 worker local-first. This
  holds even though Frostburn's `backends.preferLocal` is false, and even when the local
  target is cold, because a peer serving it may have to swap out its own engine.
  - It offloads only when `ContextLadder.needsOverflow` says the request would queue
    behind another admission, wait for room, drain in-flight work for a step-up, or fit
    no affordable window.
  - A thermal or memory pause still offloads as before.
  - On Frostburn, `default-medium` lists the drakemore backend as its second target.
- **Strata swaps out on demand.** On a box where Strata is the exclusive engine, any
  operator alias that resolves to a real local llama model evicts Strata when the model
  cannot fit beside it (`ds4EvictionPlan` `swapOnDemand`).
  - This applies even to relayed work and even when another node could serve it.
  - Background requests still defer.
  - Deactivation drains Strata's in-flight request first.
  - DS4 keeps its cautious idle, remote and relay rules.
  - Strata comes back on demand: the next request that resolves to its preset
    re-activates it.
- **`default-current` (configuration only).** For jobs that accept any good model, such
  as podcasts, configure an alias whose targets are the acceptable models. The alias warm
  gate serves whichever target is resident and loads one only when none is.
  - drakemore: `[strata-qwen38-flash-iq3s, ggml-org_Qwen4-35B-A3B-GGUF]`.
  - Frostburn: `[drakemore backend default-current, local Qwen4]`.
  - Clients pair it with background priority.

## Limits

- The prompt estimate is a heuristic, not an exact count; the 10% headroom absorbs its
  error.
- A step-up waits for every in-flight request to finish, and those can be long
  generations.
- The duo planner still caps the duo chain's usable window at 262,144
  (`resolveQwen4WorkerContext`). The ladder lifts only the worker's own window.
- Ladder state does not survive a manager restart. It starts again at the base.
