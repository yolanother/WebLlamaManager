// Llama Manager — exclusive-DS4-mode decision helpers (pre-eviction budget + offload routing).
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Pure, side-effect-free decision logic for "exclusive DS4 mode": when a DeepSeek V4
// Flash (ds4) preset is active, the ~81GB model owns nearly all of the box's 124GB
// unified RAM, so nothing else may load locally. This module encodes the two policies
// that make that safe, kept out of server.js so they are unit-testable without a GPU:
//
//   1. Pre-eviction budget — how much MemAvailable must be reclaimed BEFORE ds4-server
//      is spawned (model size + guard headroom), whether the reclaim has been verified,
//      a poll loop that waits for the kernel to actually release the pages (injectable
//      clock/sleep/meminfo reader so it is deterministically testable), and whether the
//      small embed server may stay resident within the budget.
//   2. Offload routing table — while ds4 is active, a request naming the ds4 model is
//      served locally, a request for any other model is offloaded to a configured remote
//      backend, and a request for a model no backend can serve is rejected with a clear
//      503 (never queued forever, never loaded locally beside ds4).
//
// The server (server.js) supplies the live numbers (MemAvailable/MemTotal, on-disk model
// size, whether a viable remote exists) and performs the side effects (stop llama, spawn
// ds4, forward to remote); this module only decides.

/** OpenAI-style error `type`/`code` returned when the box is in exclusive DS4 mode. */
export const DS4_EXCLUSIVE_ERROR = 'exclusive_ds4_mode';

/** Normalize a model name for tolerant, punctuation-insensitive comparison. */
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * True when `requestedModel` refers to the currently-active ds4 model. Comparison is
 * normalized (lowercase, alphanumerics only) and tolerant of substring relationships so
 * a preset id, its display name, or the GGUF basename all match the same ds4 engine.
 * @param {string} requestedModel The resolved model name from the request.
 * @param {string[]} ds4ModelIds  Names that map to the local ds4 engine (preset id, basename, …).
 * @param {{exact?:boolean}} [opts] `exact` requires normalized equality (no substring tolerance), for
 *   engines whose model ids are short/overlapping (strata).
 * @returns {boolean}
 */
export function ds4ModelMatches(requestedModel, ds4ModelIds = [], { exact = false } = {}) {
  const t = norm(requestedModel);
  if (!t) return false;
  return ds4ModelIds.some((id) => {
    const n = norm(id);
    return !!n && (n === t || (!exact && (n.includes(t) || t.includes(n))));
  });
}

/**
 * Decide where a chat/completions (or sibling) request goes while ds4 owns the box.
 *   - ds4 model      → serve locally on ds4-server.
 *   - any other model + a viable remote backend exists → offload to remote.
 *   - any other model + no viable remote → reject (clean 503; never load locally).
 * @param {object} params
 * @param {string} params.requestedModel        Resolved model name from the request.
 * @param {string[]} [params.ds4ModelIds=[]]     Names that map to the local ds4 engine.
 * @param {boolean} [params.hasViableRemote=false] Whether some remote backend can serve requestedModel.
 * @param {boolean} [params.exactIds=false] When true, ds4ModelIds must match EXACTLY (normalized case/punctuation)
 *   instead of DS4's tolerant substring match (Strata uses this). Target names are unchanged: 'local-ds4' means "the local exclusive engine".
 * @returns {{target:'local-ds4'|'remote'|'reject', reason:string}}
 */
export function ds4RequestTarget({
  requestedModel, ds4ModelIds = [], hasViableRemote = false, llamaRunning = false, exactIds = false,
} = {}) {
  const local = ds4ModelMatches(requestedModel, ds4ModelIds, { exact: !!exactIds });
  if (local) return { target: 'local-ds4', reason: 'ds4-model' };
  // DS4 is exclusive by DEFAULT, not by necessity. When a llama model was
  // admitted beside it (see llamaFitsBesideDs4 — measured free memory, not an
  // assumption about the host), that model is running locally and should serve
  // its own requests. Without this branch, keeping DS4 resident would send the
  // small-model request to a remote backend or reject it, which is worse than
  // the eviction it was meant to avoid.
  if (llamaRunning) return { target: 'local-llama', reason: 'co-resident-llama' };
  if (hasViableRemote) return { target: 'remote', reason: 'offload' };
  return { target: 'reject', reason: 'exclusive-ds4-no-backend' };
}

/**
 * MemAvailable (bytes) the box must reach BEFORE ds4-server is spawned: the model's
 * on-disk weights plus the guard's headroom. Measured against live MemAvailable, which
 * already reflects anything still resident (e.g. a kept embed server), so no double count.
 * @param {object} params
 * @param {number} [params.ds4ModelBytes=0] On-disk size of the ds4 GGUF (summed splits).
 * @param {number} [params.headroomBytes=0] Guard headroom to keep free above the weights.
 * @returns {number}
 */
export function reclaimTargetBytes({ ds4ModelBytes = 0, headroomBytes = 0 } = {}) {
  return Math.max(0, Math.round(ds4ModelBytes + headroomBytes));
}

/**
 * Whether the box has reclaimed enough RAM to safely spawn ds4.
 * @param {object} params
 * @param {number} [params.memAvailableBytes=0] Current MemAvailable.
 * @param {number} [params.targetBytes=0]        Result of reclaimTargetBytes().
 * @returns {boolean}
 */
export function reclaimSatisfied({ memAvailableBytes = 0, targetBytes = 0 } = {}) {
  return memAvailableBytes >= targetBytes;
}

/**
 * Poll MemAvailable until it reaches `targetBytes` or a timeout elapses. Side-effect free
 * except for the injected `readMemAvailable`/`sleep`; the clock is injectable so the loop is
 * deterministically testable. NEVER spawns ds4 itself — the caller only proceeds on { ok:true }.
 * @param {object} params
 * @param {() => (number|Promise<number>)} params.readMemAvailable Reads current MemAvailable (bytes).
 * @param {number} params.targetBytes        Bytes that must be free (reclaimTargetBytes()).
 * @param {number} [params.timeoutMs=120000] Give up after this long.
 * @param {number} [params.intervalMs=1000]  Delay between polls.
 * @param {(ms:number)=>Promise<void>} [params.sleep] Delay function (injectable for tests).
 * @param {() => number} [params.now]         Clock (injectable for tests).
 * @returns {Promise<{ok:boolean, memAvailableBytes:number, waitedMs:number, polls:number}>}
 */
export async function pollForReclaim({
  readMemAvailable,
  targetBytes,
  timeoutMs = 120000,
  intervalMs = 1000,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
} = {}) {
  const start = now();
  let mem = await readMemAvailable();
  let polls = 1;
  while (!reclaimSatisfied({ memAvailableBytes: mem, targetBytes })) {
    const waited = now() - start;
    if (waited >= timeoutMs) return { ok: false, memAvailableBytes: mem, waitedMs: waited, polls };
    await sleep(intervalMs);
    mem = await readMemAvailable();
    polls++;
  }
  return { ok: true, memAvailableBytes: mem, waitedMs: now() - start, polls };
}

/**
 * Whether the small embedding server (~5GB) may stay resident alongside ds4. Only when the
 * operator allows it AND its footprint fits the memory budget (ds4 weights + embed + headroom
 * within total RAM). Unknown total RAM falls back to honoring the flag.
 * @param {object} params
 * @param {boolean} [params.allowEmbedServer=true] Operator flag (config.ds4.allowEmbedServer).
 * @param {number} [params.ds4ModelBytes=0]        On-disk ds4 weights.
 * @param {number} [params.embedServerBytes=0]     Approx resident footprint of the embed server.
 * @param {number} [params.totalBytes=0]           MemTotal (0 = unknown).
 * @param {number} [params.headroomBytes=0]        Guard headroom.
 * @returns {boolean}
 */
export function shouldKeepEmbedServer({
  allowEmbedServer = true,
  ds4ModelBytes = 0,
  embedServerBytes = 0,
  totalBytes = 0,
  headroomBytes = 0,
} = {}) {
  if (!allowEmbedServer) return false;
  if (!totalBytes) return true; // unknown total -> honor the flag
  return ds4ModelBytes + embedServerBytes + headroomBytes <= totalBytes;
}

/**
 * Decide the engine-state transition for an exclusive-DS4 activation attempt, given how
 * eviction and (if reached) ds4 spawn went. This encodes the fix for the live activation
 * race: once the box is committed to ds4, a kill/reclaim HICCUP must NEVER roll it back to
 * the llama router — doing so re-admits a competing local model load during the ~1-2 min ds4
 * load window and OOM-kills ds4. So:
 *   - a llama model still resident after the robust host kill (wedged / D-state)   → abort, but
 *     STAY exclusive (engine stays ds4 so the request flood offloads); do NOT spawn ds4 on top.
 *   - reclaim never reached target (no resident, RAM just didn't free in time)      → abort, STAY
 *     exclusive (retry/offload); do NOT spawn.
 *   - eviction TRULY succeeded (no resident + reclaim ok) but ds4 failed to spawn    → roll back to
 *     llama. Safe here only because RAM is already free, so restoring llama cannot race a load; the
 *     half-started ds4 is stopped FIRST (stopDs4) so the two engines never co-reside.
 *   - eviction succeeded and ds4 spawned                                            → proceed exclusive.
 * A resident llama always wins over an optimistic spawn signal (never spawn on a wedged llama).
 *
 * @param {object} params
 * @param {boolean} params.residentAfterEvict A llama-server model is still resident after the robust kill.
 * @param {boolean} params.reclaimOk MemAvailable reached the pre-spawn target.
 * @param {boolean|undefined} [params.spawnOk] Whether ds4-server spawned/verified (undefined until reached).
 * @returns {{action:'abort-stay-exclusive'|'rollback-to-llama'|'spawn', engine:'ds4'|'llama', spawn:boolean, stopDs4:boolean, ok:boolean, reason:string}}
 */
export function ds4ActivationDecision({ residentAfterEvict, reclaimOk, spawnOk } = {}) {
  if (residentAfterEvict) {
    return { action: 'abort-stay-exclusive', engine: 'ds4', spawn: false, stopDs4: false, ok: false, reason: 'llama-wedged-resident' };
  }
  if (!reclaimOk) {
    return { action: 'abort-stay-exclusive', engine: 'ds4', spawn: false, stopDs4: false, ok: false, reason: 'reclaim-timeout' };
  }
  if (spawnOk === false) {
    return { action: 'rollback-to-llama', engine: 'llama', spawn: false, stopDs4: true, ok: false, reason: 'ds4-spawn-failed' };
  }
  return { action: 'spawn', engine: 'ds4', spawn: true, stopDs4: false, ok: true, reason: 'ok' };
}

/**
 * OpenAI-style error body for a request rejected because the box is in exclusive DS4 mode
 * and no offload backend can serve the requested model. Returned with HTTP 503.
 * @param {string} requestedModel The model the client asked for.
 * @param {string} [ds4ModelName] The ds4 model currently served (for the message).
 * @param {string} [engineLabel='DS4'] Engine name for the message; type/code stay `exclusive_ds4_mode` (peers match on it).
 * @returns {{error:{message:string,type:string,code:string,param:string}}}
 */
export function ds4Exclusive503Body(requestedModel, ds4ModelName, engineLabel = 'DS4') {
  return {
    error: {
      message:
        `This host is in exclusive ${engineLabel} mode (serving '${ds4ModelName || String(engineLabel).toLowerCase()}'). ` +
        `The requested model '${requestedModel}' is not served locally and no remote ` +
        `offload backend can serve it. Configure a remote backend (config.backends) that ` +
        `maps '${requestedModel}', or switch the host off ${engineLabel} mode.`,
      type: DS4_EXCLUSIVE_ERROR,
      code: DS4_EXCLUSIVE_ERROR,
      param: 'model',
    },
  };
}

/**
 * OpenAI-style 503 body for a request to an exclusive engine that failed to load
 * (status `exhausted`/`failed`), as opposed to one that is merely busy or not selected.
 * @param {string} engineLabel Engine name for the message (e.g. 'Strata').
 * @param {string} modelName The model the client asked for.
 * @param {string} [status] Engine status (e.g. 'exhausted').
 * @returns {{error:{message:string,type:string,code:string,param:string}}}
 */
export function exclusiveUnavailable503Body(engineLabel, modelName, status) {
  return {
    error: {
      message: `${engineLabel} could not load '${modelName}'${status ? ` (status: ${status})` : ''}. ` +
        `The host is held in exclusive ${engineLabel} mode; check the ${engineLabel} engine logs or switch presets.`,
      type: DS4_EXCLUSIVE_ERROR,
      code: DS4_EXCLUSIVE_ERROR,
      param: 'model',
    },
  };
}

/**
 * Count the requests currently being served by ds4-server.
 *
 * Eviction previously looked only at the memory budget, so a competing request
 * for another model could SIGKILL ds4-server while it was mid-answer. The
 * caller saw `ds4-server request failed: fetch failed` after having already
 * waited out most of a long prefill — work thrown away, and a failure that
 * looks like a backend fault rather than a scheduling decision.
 *
 * @param {Iterable<{backend?:string}>} requests Active request records.
 * @param {string} [backend='ds4'] Backend id to count ('ds4' or 'strata').
 * @returns {number} How many are being served by that engine.
 */
export function ds4InFlightCount(requests = [], backend = 'ds4') {
  let n = 0;
  for (const r of requests) if (r && r.backend === backend) n += 1;
  return n;
}

/**
 * Whether DS4 may be evicted right now, or the caller should wait.
 *
 * Waiting is bounded: a wedged request must not pin DS4 forever and starve the
 * model that wants the memory, so past the deadline eviction proceeds and the
 * in-flight request is lost — the previous behaviour, but only as a last resort
 * rather than immediately.
 *
 * @param {{inFlight:number, waitedMs:number, maxWaitMs:number, label?:string}} p `label` names the engine in messages (default 'ds4').
 * @returns {{evict:boolean, reason:string}}
 */
export function ds4EvictionReadiness({ inFlight = 0, waitedMs = 0, maxWaitMs = 0, label = 'ds4' } = {}) {
  if (inFlight <= 0) return { evict: true, reason: `no ${label} requests in flight` };
  if (waitedMs >= maxWaitMs) {
    return {
      evict: true,
      reason: `${inFlight} ${label} request(s) still in flight after ${Math.round(waitedMs / 1000)}s — evicting anyway so the box is not pinned`,
    };
  }
  return {
    evict: false,
    reason: `waiting for ${inFlight} in-flight ${label} request(s) to finish before evicting`,
  };
}

/**
 * What to do when an alias points at a llama model while DS4 owns the box.
 *
 * Evicting DS4 is by far the most expensive option available: the weights are
 * ~87 GB, so a reload costs far more than serving the request somewhere else.
 * The decision used to consider only whether the new model fit beside DS4, so a
 * single low-priority request could throw away a resident engine that other
 * callers were actively using.
 *
 * Order of preference:
 *   1. co-reside, when the memory budget genuinely admits it;
 *   2. offload to another node, when one can serve the model — cheaper than a
 *      reload even if that node is slower;
 *   3. evict, only when nothing else can serve it, or when DS4 has been idle
 *      long enough that nobody is likely to miss it.
 *
 * A background-priority request never evicts DS4: by definition it is work that
 * can wait, and it should not cost an interactive caller an 87 GB reload.
 *
 * @param {object} p
 * @param {boolean} p.fits              Whether the llama model fits beside DS4.
 * @param {boolean} p.hasViableRemote   Whether some remote backend can serve it.
 * @param {number} p.ds4IdleMs          Time since DS4 last served a request.
 * @param {number} p.idleEvictAfterMs   Idle time past which eviction is cheap.
 * @param {string} p.requestPriority    'interactive' | 'background'.
 * @param {boolean} [p.relayed]         Whether another manager relayed this request to us.
 * @param {boolean} [p.swapOnDemand]    The engine is cheap to reload (Strata, ~1 min) and an
 *   operator alias names the llama model: swap on demand regardless of idle time, relaying
 *   or remotes (drakemore default-medium -> Qwen4, 2026-12-11). Background work still defers.
 * @returns {{action:'co-reside'|'offload'|'evict'|'defer', reason:string}}
 */
export function ds4EvictionPlan({
  fits = false, hasViableRemote = false, ds4IdleMs = 0,
  idleEvictAfterMs = 600000, requestPriority = 'interactive', relayed = false, swapOnDemand = false,
} = {}) {
  if (fits) {
    return { action: 'co-reside', reason: 'the model fits beside DS4' };
  }
  if (swapOnDemand) {
    return requestPriority === 'background'
      ? { action: 'defer', reason: 'background-priority work never swaps the exclusive engine out' }
      : { action: 'evict', reason: 'an operator alias names this llama model, so the engine swaps on demand' };
  }
  const idleMin = Math.round(ds4IdleMs / 60000);
  // Work another manager offloaded to us must not cost an 87 GB eviction. That
  // node had somewhere else to send it and chose us; evicting DS4 for relayed
  // traffic spends this box's most expensive resource on someone else's
  // scheduling decision. Idle DS4 is still fair game, checked next.
  if (relayed && ds4IdleMs < idleEvictAfterMs) {
    return {
      action: hasViableRemote ? 'offload' : 'defer',
      reason: `request was relayed from another node and DS4 was used ${idleMin} min ago — not evicting for relayed work`,
    };
  }
  if (ds4IdleMs >= idleEvictAfterMs) {
    return {
      action: 'evict',
      reason: `DS4 has been idle ${idleMin} min (>= ${Math.round(idleEvictAfterMs / 60000)} min), so reloading it later is an acceptable cost`,
    };
  }
  if (hasViableRemote) {
    return {
      action: 'offload',
      reason: `another node can serve this, and DS4 was used ${idleMin} min ago — offloading is cheaper than an 87 GB reload`,
    };
  }
  if (requestPriority === 'background') {
    // Nothing can serve it elsewhere, but background work is by definition
    // deferrable — and it must not cost an interactive caller an 87 GB reload.
    // 'offload' would be incoherent here: there is no backend to offload TO.
    return {
      action: 'defer',
      reason: 'background-priority work waits rather than evicting DS4',
    };
  }
  return {
    action: 'evict',
    reason: 'nothing else can serve this model and DS4 is in recent use — evicting as the last resort',
  };
}

/**
 * Whether a failed ds4 request should be retried internally after an engine swap.
 *
 * A caller has no idea this box hot-swaps engines, and should never be told
 * about it. When ds4-server is stopped to make room for another model, any
 * request it was answering dies with a transport error — observed as
 * `ds4-server request failed: fetch failed` after the caller had already waited
 * out most of a long prefill. That is not a backend fault; it is a scheduling
 * decision this manager made, and the request should be re-served once the swap
 * settles rather than failed.
 *
 * Only a swap-caused failure is retried. A genuine upstream error must still
 * surface, or a broken model would retry forever.
 *
 * Retrying is impossible once the response body has been committed — bytes are
 * already on the wire and the completion cannot be replaced.
 *
 * @param {object} p
 * @param {boolean} p.swapOccurred  Whether an engine swap ran during the request.
 * @param {number}  p.attempt       0-based attempt already made.
 * @param {number}  p.maxRetries    Extra attempts permitted.
 * @param {boolean} p.bodyCommitted Whether response bytes were already sent.
 * @param {boolean} [p.prefillStalled] The Strata prefill watchdog cancelled it: never replay.
 * @returns {{retry:boolean, reason:string}}
 */
export function ds4SwapRetryDecision({
  swapOccurred = false, attempt = 0, maxRetries = 2, bodyCommitted = false, prefillStalled = false,
} = {}) {
  if (prefillStalled) {
    return { retry: false, reason: 'the prefill watchdog cancelled it; replaying the same prompt would wedge the engine again' };
  }
  if (!swapOccurred) {
    return { retry: false, reason: 'failure was not caused by an engine swap' };
  }
  if (bodyCommitted) {
    return { retry: false, reason: 'response already committed; cannot re-serve' };
  }
  if (attempt >= maxRetries) {
    return { retry: false, reason: `engine swapped again after ${maxRetries} retries; giving up` };
  }
  return {
    retry: true,
    reason: `engine swapped mid-request — re-serving internally (attempt ${attempt + 2}/${maxRetries + 1})`,
  };
}

/** Header carrying how many manager hops a request has already taken. */
export const RELAY_HOPS_HEADER = 'x-llama-manager-hops';
/** Header naming the node a request originally entered the fleet through. */
export const RELAY_ORIGIN_HEADER = 'x-llama-manager-origin';
/** Maximum manager-to-manager hops before a request must be served or refused. */
export const MAX_RELAY_HOPS = 2;

/**
 * Read relay state from an inbound request's headers.
 *
 * A request that arrived by offload from another manager is materially
 * different from one a user sent us directly: another node already decided it
 * could not serve it, so bouncing it onward risks a loop, and paying an
 * expensive local eviction for someone else's relayed work is the wrong trade.
 *
 * @param {object} headers Inbound request headers (lower-cased keys).
 * @returns {{relayed:boolean, hops:number, origin:string|null}}
 */
export function readRelayState(headers = {}) {
  const raw = Number.parseInt(headers[RELAY_HOPS_HEADER], 10);
  const hops = Number.isFinite(raw) && raw > 0 ? raw : 0;
  return {
    relayed: hops > 0,
    hops,
    origin: headers[RELAY_ORIGIN_HEADER] || null,
  };
}

/**
 * Headers to attach when offloading a request to another manager.
 *
 * Increments the hop count and preserves the original entry node, so a request
 * cannot circulate between two nodes indefinitely.
 *
 * @param {{hops?:number, origin?:string|null}} inbound Relay state of the request we received.
 * @param {string} selfNodeId This node's identifier, used when we are the origin.
 * @returns {Object<string,string>} Headers to merge into the outbound request.
 */
export function relayHeadersFor(inbound = {}, selfNodeId = 'unknown') {
  return {
    [RELAY_HOPS_HEADER]: String((inbound.hops || 0) + 1),
    [RELAY_ORIGIN_HEADER]: inbound.origin || selfNodeId,
  };
}

/**
 * Whether this request may be offloaded onward to another manager.
 *
 * @param {{hops?:number}} inbound Relay state of the request we received.
 * @param {number} maxHops Hop ceiling.
 * @returns {{allowed:boolean, reason:string}}
 */
export function mayRelayOnward(inbound = {}, maxHops = MAX_RELAY_HOPS) {
  const hops = inbound.hops || 0;
  if (hops >= maxHops) {
    return { allowed: false, reason: `already relayed ${hops} hop(s); serving here to avoid a loop` };
  }
  return { allowed: true, reason: `${hops} hop(s) so far, under the ${maxHops}-hop ceiling` };
}
