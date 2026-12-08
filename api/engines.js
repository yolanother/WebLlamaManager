// Llama Manager — engine abstraction helpers (llama.cpp, ds4-server, strata).
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Pure, side-effect-free helpers that describe the inference engines this
// manager can supervise — the default llama.cpp router/preset engine, the
// ds4-server (DeepSeek V4 Flash) engine, the strata exclusive engine (preset
// validation, catalog entries, stall policy), and the laya decision sidecar's
// registry entry — behind one seam so the rest of the server can branch on an
// engine descriptor instead of scattering `if (ds4)` checks. Responsibilities:
// normalize a preset's declared engine, resolve the top-level `config.ds4`
// block (+ DS4_* env overrides), produce an engine descriptor ({ type, binPath,
// port, startScript, supportsSlots, supportsRouter, healthPath, modelsShape }),
// validate ds4 preset fields, resolve a ds4 GGUF model path under the dedicated
// ds4 gguf dir, shape the OpenAI `/v1/models` entry/list for an active ds4
// model, and build pure llama.cpp router preset descriptors for model-specific
// speculative acceleration. It selects complete Flash-Next shard sets from a
// caller-provided file predicate, shares the selected weights across routes, and
// gates Flash-Next serving catalog entries on complete installed weights.
// It also decides whether silence is a true
// generation stall or legitimate DS4 admission wait, and extracts the
// progress-bearing text (including reasoning/thinking output) from
// ds4-server's streamed chat and Responses deltas. Kept out of server.js so
// these policies are unit-testable without booting the server.

import { join } from 'node:path';

/** Canonical engine type identifiers. */
export const ENGINE_TYPES = { LLAMA: 'llama', DS4: 'ds4', STRATA: 'strata', DECISION: 'decision' };

/**
 * True for engine types that own the whole box while active (ds4, strata): one at a
 * time, no llama co-residence by default, one generation lane.
 * @param {string} type Engine type id.
 * @returns {boolean}
 */
export function isExclusiveEngine(type) {
  return type === ENGINE_TYPES.DS4 || type === ENGINE_TYPES.STRATA;
}

/**
 * `comm` values (as reported by /proc/<pid>/comm) of the local inference-engine
 * processes this manager supervises: the llama.cpp router/children/embed server
 * (all comm 'llama-server') and the ds4-server (DeepSeek V4 Flash). Used by the
 * guards to attribute memory + heat to "the llama stack" regardless of which
 * engine is active, so an 81GB ds4-server is not mistaken for external load.
 */
export const ENGINE_PROCESS_COMMS = ['llama-server', 'ds4-server', 'strata'];

/**
 * True when a /proc comm belongs to a supervised inference-engine process
 * (llama-server or ds4-server). Trims the trailing newline comm files carry.
 * @param {string} comm
 * @returns {boolean}
 */
export function isEngineProcessComm(comm) {
  return ENGINE_PROCESS_COMMS.includes(String(comm || '').trim());
}

/**
 * True when the given engine type exposes llama.cpp-style per-slot `/slots`
 * (llama does; ds4-server and strata do not). The slot-cache / slot-reaper / per-slot
 * proof-of-life machinery is llama-only and must no-op cleanly under ds4.
 * Unknown/empty engine defaults to slot-capable (the llama default) so a missing
 * engine flag never silently disables the llama slot guards.
 * @param {string} engineType
 * @returns {boolean}
 */
export function engineSupportsSlots(engineType) {
  return !isExclusiveEngine(String(engineType || '').toLowerCase());
}

/** Default ds4 configuration when neither config.ds4 nor DS4_* env is present. */
const DS4_DEFAULTS = {
  binPath: '/home/yolan/.local/bin/ds4-server',
  port: 5253,
  ggufDir: '/home/yolan/models-ds4/deepseek-v4-gguf',
  // ds4-server must run in the SAME container the live llama.cpp uses. The 7rc
  // container's HSA runtime segfaults on gfx1151 queue creation; 7.2.4 works
  // (the ds4 binary was built against ROCm 7.0 but the 7.2.4 sonames match).
  container: 'llama-rocm-7.2.4',
  runInDistrobox: true,
  // The small embedding server (~5GB) may stay resident alongside ds4 when RAM
  // headroom allows. Exclusive-DS4 activation counts it in the eviction budget.
  allowEmbedServer: true,
  // HuggingFace repos the ds4 downloader is permitted to fetch from. ds4 GGUFs
  // use a custom quantization and only load in ds4-server, so the download path
  // is hard-restricted to this allowlist (any other repo is rejected) — this
  // keeps arbitrary GGUFs out of the dedicated ds4 ggufDir.
  allowedRepos: ['antirez/deepseek-v4-gguf'],
  // Adaptive activation defaults (see ds4-adaptive.js). context floor before the
  // planner switches from shrinking ctx to SSD expert-streaming; the streaming
  // policy; the expert-cache size for streaming; whether OOM-driven ctx scaling is
  // enabled; and the memory-fit estimates (per-token KV, safety margin, streaming
  // resident-weight estimate) the planner uses. All operator-overridable.
  minContext: 8192,
  ssdStreaming: 'auto',
  ssdStreamingCacheExperts: '32GB',
  adaptiveContext: true,
  kvBytesPerToken: 128 * 1024,
  safetyBytes: 5 * 1024 * 1024 * 1024,
  streamingWeightBytes: 50 * 1024 * 1024 * 1024,
};

/** Coerce a value to a finite number, falling back to `d` for empty/NaN input. */
function num(v, d) {
  return v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? d : Number(v);
}

/** Interpret an env/config truthy flag ('1'/'true'/true → true). */
function boolFlag(v, d) {
  if (v === undefined || v === null || v === '') return d;
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

/**
 * Resolve the ds4 download repo allowlist. A DS4_ALLOWED_REPOS env value
 * (comma-separated) wins; otherwise a config array is honored; otherwise the
 * default. Always returns a fresh array so callers can't mutate the defaults.
 * @param {string|undefined} envVal Comma-separated env override.
 * @param {string[]|undefined} cfgVal config.ds4.allowedRepos array.
 * @param {string[]} dflt Built-in default allowlist.
 * @returns {string[]}
 */
function resolveAllowedRepos(envVal, cfgVal, dflt) {
  if (envVal !== undefined && envVal !== null && envVal !== '') {
    return String(envVal).split(',').map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(cfgVal)) return cfgVal.slice();
  return dflt.slice();
}

/**
 * Normalize a preset's declared engine. Defaults to 'llama'; an unknown value
 * (typo, unsupported engine) also degrades to 'llama' so a bad preset can never
 * silently route to a non-existent supervisor.
 * @param {object|null} preset
 * @returns {'llama'|'ds4'|'strata'}
 */
export function presetEngine(preset) {
  const e = String(preset?.engine || '').toLowerCase();
  if (e === ENGINE_TYPES.DS4) return ENGINE_TYPES.DS4;
  if (e === ENGINE_TYPES.STRATA) return ENGINE_TYPES.STRATA;
  return ENGINE_TYPES.LLAMA;
}

/** True when the preset declares the strata engine. */
export function isStrataPreset(preset) {
  return presetEngine(preset) === ENGINE_TYPES.STRATA;
}

/** True when the preset declares the ds4 engine. */
export function isDs4Preset(preset) {
  return presetEngine(preset) === ENGINE_TYPES.DS4;
}

/** Normalize an SSD-streaming policy to 'off' | 'on' | 'auto' (default 'auto'). */
export function normalizeSsdStreamingMode(mode, dflt = DS4_DEFAULTS.ssdStreaming) {
  if (mode === undefined || mode === null || mode === '') return dflt;
  const s = String(mode).toLowerCase();
  return s === 'off' || s === 'on' || s === 'auto' ? s : dflt;
}

/**
 * Resolve the ds4-server configuration from config.json + environment.
 * Env (DS4_*) overrides the config.ds4 block; both fall back to defaults.
 * @param {object} config Parsed config.json (may lack a `ds4` block).
 * @param {object} env Environment object (e.g. process.env).
 * @returns {{binPath:string, port:number, ggufDir:string, container:string, runInDistrobox:boolean,
 *   allowEmbedServer:boolean, allowedRepos:string[], minContext:number, ssdStreaming:('off'|'on'|'auto'),
 *   ssdStreamingCacheExperts:string, adaptiveContext:boolean, kvBytesPerToken:number, safetyBytes:number,
 *   streamingWeightBytes:number}}
 */
export function resolveDs4Config(config = {}, env = {}) {
  const d = config.ds4 || {};
  return {
    binPath: env.DS4_SERVER_BIN || d.binPath || DS4_DEFAULTS.binPath,
    port: num(env.DS4_PORT, num(d.port, DS4_DEFAULTS.port)),
    ggufDir: env.DS4_GGUF_DIR || d.ggufDir || DS4_DEFAULTS.ggufDir,
    container: env.DS4_CONTAINER || d.container || DS4_DEFAULTS.container,
    runInDistrobox: env.DS4_IN_DISTROBOX !== undefined
      ? boolFlag(env.DS4_IN_DISTROBOX, DS4_DEFAULTS.runInDistrobox)
      : boolFlag(d.runInDistrobox, DS4_DEFAULTS.runInDistrobox),
    allowEmbedServer: env.DS4_ALLOW_EMBED_SERVER !== undefined
      ? boolFlag(env.DS4_ALLOW_EMBED_SERVER, DS4_DEFAULTS.allowEmbedServer)
      : boolFlag(d.allowEmbedServer, DS4_DEFAULTS.allowEmbedServer),
    allowedRepos: resolveAllowedRepos(env.DS4_ALLOWED_REPOS, d.allowedRepos, DS4_DEFAULTS.allowedRepos),
    // ── Adaptive activation (see ds4-adaptive.js) ────────────────────────────
    // NOTE: the streaming MODE env is DS4_SSD_STREAMING_MODE. DS4_SSD_STREAMING
    // (0/1) is a distinct per-attempt flag the controller passes to start-ds4.sh.
    minContext: num(env.DS4_MIN_CONTEXT, num(d.minContext, DS4_DEFAULTS.minContext)),
    ssdStreaming: normalizeSsdStreamingMode(
      env.DS4_SSD_STREAMING_MODE !== undefined && env.DS4_SSD_STREAMING_MODE !== ''
        ? env.DS4_SSD_STREAMING_MODE
        : d.ssdStreaming
    ),
    ssdStreamingCacheExperts: env.DS4_SSD_STREAMING_CACHE_EXPERTS || d.ssdStreamingCacheExperts || DS4_DEFAULTS.ssdStreamingCacheExperts,
    adaptiveContext: env.DS4_ADAPTIVE_CONTEXT !== undefined
      ? boolFlag(env.DS4_ADAPTIVE_CONTEXT, DS4_DEFAULTS.adaptiveContext)
      : boolFlag(d.adaptiveContext, DS4_DEFAULTS.adaptiveContext),
    kvBytesPerToken: num(env.DS4_KV_BYTES_PER_TOKEN, num(d.kvBytesPerToken, DS4_DEFAULTS.kvBytesPerToken)),
    safetyBytes: num(env.DS4_SAFETY_BYTES, num(d.safetyBytes, DS4_DEFAULTS.safetyBytes)),
    streamingWeightBytes: num(env.DS4_STREAMING_WEIGHT_BYTES, num(d.streamingWeightBytes, DS4_DEFAULTS.streamingWeightBytes)),
  };
}

/**
 * Build an engine descriptor that later code branches on instead of inline
 * `if (ds4)` checks. llama keeps the current router/preset behavior; ds4 is a
 * single-model OpenAI-compatible server with no slots and no router.
 * @param {'llama'|'ds4'} type
 * @param {{ds4Config?:object, llamaPort?:(number|string)}} opts
 * @returns {{type:string, binPath:(string|null), port:(number|string), startScript:string,
 *   supportsSlots:boolean, supportsRouter:boolean, healthPath:string, modelsShape:string}}
 */
export function engineDescriptor(type, { ds4Config, llamaPort } = {}) {
  if (String(type).toLowerCase() === ENGINE_TYPES.DS4) {
    const ds4 = ds4Config || resolveDs4Config({}, {});
    return {
      type: ENGINE_TYPES.DS4,
      binPath: ds4.binPath,
      port: ds4.port,
      startScript: 'start-ds4.sh',
      supportsSlots: false,
      supportsRouter: false,
      healthPath: '/v1/models',
      modelsShape: 'single',
    };
  }
  return {
    type: ENGINE_TYPES.LLAMA,
    binPath: null,
    port: llamaPort ?? 8080,
    startScript: 'start-preset.sh',
    supportsSlots: true,
    supportsRouter: true,
    healthPath: '/health',
    modelsShape: 'router',
  };
}

/**
 * Human-readable byte size for gate reasons (GiB, one decimal).
 * @param {number} bytes
 * @returns {string}
 */
function gib(bytes) {
  return `${(Number(bytes || 0) / 1024 ** 3).toFixed(1)} GiB`;
}

/**
 * Decide whether ds4 can be OFFERED as an enable-able server. ds4 is never
 * auto-started; this only powers the "enable it" affordance in the tracking UI.
 * Streaming presets need only the resident streaming-weight estimate
 * (+ safety); non-streaming presets need the full on-disk weight (+ safety).
 *
 * Memory is NOT sufficient on its own. The appliance ships the ds4-server
 * binary but not the ~80GB of weights, and it has far more RAM than the gate
 * asks for, so a memory-only test advertised DS4 as available on a machine that
 * could never serve it -- the dashboard offered DS4 while the chat panel
 * correctly listed nothing. Callers that know whether the weights are on disk
 * pass `weightsPresent`; it defaults to true so a caller that cannot tell keeps
 * the previous memory-only behaviour rather than hiding a working engine.
 *
 * @param {{freeMemBytes?:number, ds4Config?:object, weightsPresent?:boolean}} params
 * @returns {{eligible:boolean, requiredBytes:number, freeBytes:number, streaming:boolean, weightsPresent:boolean, reason:string}}
 */
export function ds4EnableGate({ freeMemBytes = 0, ds4Config, weightsPresent = true } = {}) {
  const cfg = ds4Config || resolveDs4Config({}, {});
  const streaming = String(cfg.ssdStreaming ?? 'auto').toLowerCase() !== 'off';
  const weight = streaming
    ? num(cfg.streamingWeightBytes, 50 * 1024 ** 3)
    : num(cfg.weightBytes, 80 * 1024 ** 3);
  const requiredBytes = weight + num(cfg.safetyBytes, 5 * 1024 ** 3);
  const freeBytes = num(freeMemBytes, 0);
  const hasWeights = weightsPresent !== false;
  const enoughMemory = freeBytes >= requiredBytes;
  const eligible = hasWeights && enoughMemory;
  let reason;
  if (!hasWeights) {
    // Named explicitly: the operator's next step is to put weights THERE, and
    // a bare "unavailable" sends them looking at memory instead.
    reason = `DS4 model weights are not installed in ${cfg.ggufDir}.`;
  } else if (enoughMemory) {
    reason = `Enough memory to enable DS4 (needs ~${gib(requiredBytes)}, ${gib(freeBytes)} free).`;
  } else {
    reason = `Not enough memory to enable DS4: needs ~${gib(requiredBytes)}${streaming ? ' (SSD-streaming)' : ' (full weight)'}, only ${gib(freeBytes)} free.`;
  }
  return { eligible, requiredBytes, freeBytes, streaming, weightsPresent: hasWeights, reason };
}

/**
 * Build ONE uniform descriptor per LOCAL inference server the manager tracks —
 * the llama.cpp router (hosts general GGUF models AND gemma-4 via --mmproj+MTP),
 * the embeddings server, and ds4. Every entry has the SAME shape; the only
 * things that differ are the models each serves and its state. Pure: all live
 * inputs (running/healthy/models/queue/tps/requests, free memory) are passed in
 * so the server handler owns I/O and this stays unit-testable.
 *
 * `state` is one of: 'running' (up + healthy), 'degraded' (up, not healthy),
 * 'idle' (not running but ready to serve), 'available' (ds4 off but eligible to
 * enable), 'insufficient-memory' (ds4 off and cannot fit), 'down'.
 *
 * @param {{llama:object, embed:object, ds4:object, decision:(object|null)}} params
 * @param {object} [params.strata] Optional: `{running, healthy, port, models, mode, queue, tps, requests}`
 *   for the strata engine; omitted ⇒ no entry.
 * @param {object} [params.decision] Optional: `{running, healthy, runnable, reason, port,
 *   models}` from the decision supervisor; omitted ⇒ no entry.
 * @returns {Array<object>} uniform server descriptors, id-sorted
 */
export function buildLocalServerRegistry({ llama = {}, embed = {}, ds4 = {}, decision = null, strata = null } = {}) {
  /** Shape a plain (llama-family) local server entry into the uniform record. */
  const entry = (id, type, displayName, role, src, supports) => {
    const running = !!src.running;
    const healthy = running && src.healthy !== false;
    let state;
    if (running) state = healthy ? 'running' : 'degraded';
    else state = src.idleReady ? 'idle' : 'down';
    return {
      id,
      type,
      displayName,
      role,
      running,
      healthy,
      port: src.port ?? null,
      models: Array.isArray(src.models) ? src.models : [],
      mode: src.mode ?? null,
      queue: src.queue ?? null,
      tps: src.tps ?? null,
      requests: src.requests ?? null,
      supports,
      state,
      enable: null,
    };
  };

  const llamaEntry = entry('llama', ENGINE_TYPES.LLAMA, 'Llama.cpp Router', 'router',
    { ...llama, idleReady: llama.idleReady ?? true },
    { router: true, slots: true, vision: true, speculative: true });

  const embedEntry = entry('embeddings', ENGINE_TYPES.LLAMA, 'Embeddings', 'embeddings',
    { ...embed, idleReady: embed.idleReady ?? false },
    { router: false, slots: false, vision: false, speculative: false });

  // ds4: same uniform shape, plus an enable-gate when it's not running.
  const ds4cfg = ds4.ds4Config || resolveDs4Config({}, {});
  const ds4Entry = entry('ds4', ENGINE_TYPES.DS4, 'DS4 (DeepSeek V4 Flash)', 'single',
    { ...ds4, idleReady: false },
    { router: false, slots: false, vision: false, speculative: false });
  if (!ds4Entry.running) {
    const gate = ds4EnableGate({
      freeMemBytes: ds4.freeMemBytes,
      ds4Config: ds4cfg,
      weightsPresent: ds4.weightsPresent,
    });
    ds4Entry.enable = gate;
    // Three distinct states, because they need three different actions: install
    // the weights, free memory, or click enable. Collapsing the first into
    // 'insufficient-memory' would point the operator at the wrong problem.
    ds4Entry.state = gate.eligible
      ? 'available'
      : (gate.weightsPresent ? 'insufficient-memory' : 'model-missing');
  }

  const entries = [llamaEntry, embedEntry, ds4Entry];
  if (strata) {
    entries.push(entry('strata', ENGINE_TYPES.STRATA, 'Strata (Qwen3.8 Flash Next)', 'single',
      { ...strata, idleReady: false },
      { router: false, slots: false, vision: false, speculative: true }));
  }
  if (decision) {
    const decisionEntry = entry('decision', ENGINE_TYPES.DECISION, 'Decision (Laya)', 'decision',
      { ...decision, idleReady: !!decision.runnable },
      { router: false, slots: false, vision: false, speculative: false });
    if (!decision.runnable) decisionEntry.enable = { eligible: false, reason: decision.reason };
    entries.push(decisionEntry);
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Render a llama.cpp router `--models-preset` INI from section descriptors. The
 * router merges each `[model-name]` section onto the auto-generated per-model
 * preset (so --model/--mmproj/--ctx-size are preserved and these options are
 * ADDED). Keys are the long CLI flag with leading dashes stripped, matching the
 * router's own INI writer. Returns '' when there are no sections (caller then
 * omits --models-preset entirely).
 * @param {Array<{name:string, options:Object<string,string>}>} sections
 * @returns {string}
 */
export function renderModelsPresetIni(sections = []) {
  const real = (sections || []).filter(Boolean);
  if (!real.length) return '';
  return real
    .map((s) => `[${s.name}]\n` + Object.entries(s.options || {}).map(([k, v]) => `${k} = ${v}`).join('\n') + '\n')
    .join('\n');
}

/**
 * Build the models-preset section that enables MTP speculative decode for the
 * gemma-4-E2B model — the router auto-detects its --mmproj but cannot infer a
 * draft model, so we declare the 78M Gemma-4 assistant/MTP drafter here. n_max=1
 * is the measured optimum (~124-140 tok/s vs ~100 without). Returns null when
 * the drafter GGUF is absent so the router just serves gemma un-accelerated.
 * @param {{modelsDir:string, draftExists:boolean}} params
 * @returns {{name:string, options:Object<string,string>}|null}
 */
export function gemmaMtpPresetSection({ modelsDir, draftExists } = {}) {
  if (!draftExists) return null;
  return {
    name: 'google_gemma-4-E2B-it-qat-q4_0-gguf',
    options: {
      'model-draft': `${modelsDir}/google_gemma-4-E2B-it-assistant/gemma-4-E2B-it-assistant-BF16.gguf`,
      'spec-type': 'draft-mtp',
      'spec-draft-n-max': '1',
      'gpu-layers-draft': '99',
    },
  };
}

/**
 * Build the models-preset section that enables Qwen3.8's MTP draft model and
 * modified n-gram speculation. The router discovers the primary and multimodal
 * projector itself, while this descriptor supplies the separately downloaded,
 * flattened MTP GGUF and the measured Strix Halo starting profile. Returns null
 * when the server reports that draft unavailable so Qwen remains normally
 * servable without speculative acceleration. This helper performs no filesystem
 * access; callers own all availability checks.
 *
 * @param {{modelsDir:string, draftExists:boolean}} params Model root and caller-verified draft availability.
 * @returns {{name:string, options:Object<string,string>}|null} Router section descriptor or null.
 */
export function qwen38MtpPresetSection({ modelsDir, draftExists } = {}) {
  if (!draftExists) return null;
  return {
    name: 'unsloth_Qwen3.8-27B-GGUF',
    options: {
      'model-draft': `${modelsDir}/unsloth_Qwen3.8-27B-GGUF/mtp-Qwen3.8-27B-Q4_0.gguf`,
      'spec-type': 'draft-mtp,ngram-mod',
      'spec-draft-n-max': '12',
      'spec-ngram-mod-n-min': '24',
      'parallel': '1',
      'gpu-layers-draft': '99',
    },
  };
}

/**
 * Build the models-preset section that enables DFlash speculative decoding and
 * the published sampling defaults for Muse Glimmer 30B. The router auto-detects
 * the primary GGUF and its mmproj (vision) but cannot infer the DFlash drafter
 * that unsloth ships alongside (`dflash-kquant.gguf`), nor the model card's
 * sampling (temp 1.0, top-p 0.95, top-k 64). Measured on Strix Halo with
 * UD-Q4_K_XL: 11.7 tok/s with DFlash vs 8.2 without (acceptance ~0.46). Returns
 * null when the drafter is absent so the router serves it un-accelerated. No
 * filesystem access; callers own the existence check.
 * @param {{modelsDir:string, draftExists:boolean}} params Model root and caller-verified drafter availability.
 * @returns {{name:string, options:Object<string,string>}|null} Router section descriptor or null.
 */
export function museGlimmerDflashPresetSection({ modelsDir, draftExists } = {}) {
  if (!draftExists) return null;
  return {
    name: 'unsloth_Muse-Glimmer-30B-GGUF',
    options: {
      'model-draft': `${modelsDir}/unsloth_Muse-Glimmer-30B-GGUF/dflash-kquant.gguf`,
      'spec-type': 'draft-dflash',
      'gpu-layers-draft': '99',
      'temp': '1.0',
      'top-p': '0.95',
      'top-k': '64',
    },
  };
}

/**
 * Select the first shard of a complete installed Qwen3.8 Flash-Next weight set.
 * Prefer UD-IQ4_XS, retaining UD-IQ3_XXS as a fallback when the replacement is
 * absent or incomplete. The caller supplies filesystem checks so selection is
 * testable without booting the manager or accessing its model directory.
 * @param {{modelsDir:string, fileExists:function(string):boolean}} params Model
 *   root and a predicate that confirms each shard is present.
 * @returns {string|null} Selected first-shard path, or null if neither set is complete.
 */
export function selectQwen38FlashNextWeights({ modelsDir, fileExists }) {
  for (const quantization of ['UD-IQ4_XS', 'UD-IQ3_XXS']) {
    const shards = ['00001', '00002', '00003'].map((part) => join(
      modelsDir, 'unsloth_Qwen3.8-Flash-Next-GGUF',
      `Qwen3.8-Flash-Next-${quantization}-${part}-of-00003.gguf`
    ));
    if (shards.every(fileExists)) return shards[0];
  }
  return null;
}

/**
 * Decide whether a serving catalog may publish a Flash-Next model entry.
 * Canonical, podcast, and repo-relative Flash-Next entries require a complete
 * selected planner set; incomplete inventory rows stay out of serving catalogs.
 * Unrelated models retain their existing catalog behavior.
 * @param {{modelId:string, incomplete?:boolean, plannerExists:boolean}} params
 *   Catalog identifier, inventory completeness marker, and verified planner availability.
 * @returns {boolean} Whether the entry may be advertised for serving.
 */
export function qwen38FlashNextCatalogEntryAvailable({ modelId, incomplete, plannerExists }) {
  const plannerId = 'unsloth_Qwen3.8-Flash-Next-GGUF';
  const isFlashNext = modelId === plannerId || modelId === 'podcast-qwen3.8-16k'
    || modelId?.startsWith(`${plannerId}/`);
  return !isFlashNext || (Boolean(plannerExists) && !incomplete);
}

/**
 * Build the models-preset section for the Qwen3.8-Flash-Next planner — the large
 * half of duo mode.
 *
 * This model (arch `qwen4_exp`) is 177B on disk but only 125B of it is a network.
 * The remaining 51B is `per_layer_token_embd`, an n-gram lookup table carried over
 * from Gemma's tensor naming: a pure GET_ROWS read with no matmul, prefetchable
 * because the model knows the previous tokens before it starts the next one. Most of
 * it is never touched at all on a given request.
 *
 * `lazy-mode on` is llama.cpp's purpose-built handling for exactly this — its own
 * documentation names per-layer embeddings as the use case, and it reads the rows of
 * such tensors from disk on demand rather than keeping them resident. It REQUIRES
 * mmap, which is why `load-mode mmap` is set alongside it and why any mmap-disabling
 * flag on the router command line silently defeats the whole arrangement (the router
 * merges its own CLI args over every per-model preset). Together these are what make
 * the legacy 82GB UD-IQ3_XXS weights runnable on a box that cannot hold them.
 * Those legacy observations do not establish the memory fit of UD-IQ4_XS.
 *
 * `cpu-moe` sends the 512-expert MoE weights (10 active per token) to the CPU side,
 * leaving the GPU holding only the tensors that run on every token. `fit off` stops
 * the auto-fitter from second-guessing these placements.
 *
 * Deliberately absent: `mtp` (measured at under +1 tok/s while taking memory better
 * spent on experts) and any mmap-disabling flag.
 *
 * No filesystem access; the caller owns the weights-existence check.
 *
 * @param {{modelsDir:string, weightsExist:boolean, weightsPath?:string|null,
 *   threads:number, contextSize?:number}} params Model root, caller-verified weight
 *   availability, optional selected first-shard path (null omits the route), and the
 *   PHYSICAL core count from the hardware profile (never the logical count — see
 *   hardware-profile.js). Context is the requested serving window, capped at the
 *   trained maximum; omitting it retains the full-window default.
 *   Omitting weightsPath retains legacy caller behavior.
 * @returns {{name:string, options:Object<string,string>}|null} Section descriptor, or
 *   null when the weights are absent so the router serves its other models normally.
 */
export function qwen38FlashNextPresetSection({ modelsDir, weightsExist, weightsPath, threads, contextSize } = {}) {
  if (weightsPath === null || (weightsPath === undefined && !weightsExist)) return null;
  return {
    name: 'unsloth_Qwen3.8-Flash-Next-GGUF',
    options: {
      ...(weightsPath === undefined ? {} : { 'model': weightsPath }),
      'load-mode': 'mmap',
      'lazy-mode': 'on',
      'cpu-moe': '1',
      'threads': String(threads),
      'fit': 'off',
      'parallel': '1',
      // This model reads files and large inputs, so its window is its binding constraint.
      // It inherited the box-wide default (65536) -- a quarter of what it was trained for.
      'ctx-size': String(resolveQwen38Context(contextSize)),
    },
  };
}

/**
 * The context window Qwen3.8 Flash-Next was trained for, from its own GGUF metadata
 * (`qwen4exp.context_length`).
 *
 * Measured on drakemore with the legacy UD-IQ3_XXS weights before adopting it:
 * loading at this size took the box from 25 GB
 * used to 85 GB with 38 GB still free, and the engine's /props reported n_ctx = 262144, so
 * the full window fit alongside those 77 GB of weights with real headroom. This is
 * legacy-quantization evidence, not a full-window memory measurement for UD-IQ4_XS.
 * @type {number}
 */
export const QWEN38_FLASH_NEXT_CONTEXT = 262144;

/**
 * Resolve the context for Qwen3.8 Flash-Next, clamped to what the model can actually do.
 *
 * A box with less memory can ask for less. Nothing can ask for MORE than the trained
 * window: exceeding it does not fail loudly, it degrades output quality silently, which is
 * the worst way for a limit to be enforced.
 *
 * @param {*} contextSize Requested size, or anything at all.
 * @returns {number} A positive integer no greater than {@link QWEN38_FLASH_NEXT_CONTEXT};
 *   the full window when the request is missing or nonsensical.
 */
export function resolveQwen38Context(contextSize) {
  if (!Number.isSafeInteger(contextSize) || contextSize <= 0) return QWEN38_FLASH_NEXT_CONTEXT;
  return Math.min(contextSize, QWEN38_FLASH_NEXT_CONTEXT);
}

/**
 * Build the models-preset section for the Qwen4-35B-A3B worker — the fast half of duo
 * mode, which executes the planner's steps. It replaced Qwen3.6-35B-A3B on 2026-12-07
 * (operator decision, epic T32f4a7a4c381f).
 *
 * Like the planner it is arch `qwen4exp` and carries a per-layer n-gram table (20B rows,
 * ~12 GiB at IQ4_NL). Unlike the planner it keeps that table RESIDENT (`lazy-mode off`;
 * the engine's `auto` would turn lazy on for any tensor over 4 GiB). Measured on
 * drakemore's Strix Halo iGPU with b13057: lazy reads save ~11.5 GiB but hold aggregate
 * decode at ~41 tok/s for 1, 2 and 4 concurrent streams, against 43 / 119 tok/s at 1 / 4
 * resident — and a second lazily-read table would compete with the planner's 51B one for
 * page cache, which is what made lazy throughput unstable between runs. Duo's budget
 * absorbs the difference: with the Qwen3.6 worker the pair left 76 GB available, and this
 * worker costs ~4 GB more net (+11.5 GiB table, −6 GiB of KV at the duo window).
 *
 * The weights are sharded, so the caller names the first shard; llama.cpp resolves the
 * rest. Threads come from the hardware profile's PHYSICAL core count.
 *
 * No filesystem access; the caller owns the weights-existence check.
 *
 * @param {{modelsDir:string, weightsExist:boolean, weightsPath?:string, threads:number,
 *   contextSize?:number}} params Model root, caller-verified weight availability, optional
 *   first-shard path (omitted: the router's own discovery picks the file), physical core
 *   count, and requested serving context capped at the duo window (default when omitted).
 * @returns {{name:string, options:Object<string,string>}|null} Section descriptor, or null
 *   when the weights are absent.
 */
export function qwen4WorkerPresetSection({ modelsDir, weightsExist, weightsPath, threads, contextSize } = {}) {
  if (!weightsExist) return null;
  return {
    name: 'ggml-org_Qwen4-35B-A3B-GGUF',
    options: {
      ...(weightsPath ? { 'model': weightsPath } : {}),
      'lazy-mode': 'off',
      'threads': String(threads),
      // duo is planner -> worker -> reviewer, so the chain's usable window is
      // min(planner, worker). Raising only the planner (e0683b4) raised nothing a caller
      // could use: a 93,401-token request still failed here with the engine's own
      // "request (98827 tokens) exceeds the available context size (65536 tokens)".
      'ctx-size': String(resolveQwen4WorkerContext(contextSize)),
    },
  };
}

/**
 * The worker's serving window: the planner's trained 262144, which bounds the whole chain.
 *
 * Qwen4-35B-A3B's own GGUF declares 1,048,576, but duo can never use more than the planner
 * offers, and the extra window would only spend ~15 GiB of KV (20 KiB/token) for nothing.
 * @type {number}
 */
export const QWEN4_WORKER_CONTEXT = 262144;

/**
 * Resolve the worker's context, clamped to the duo window.
 *
 * Same contract as {@link resolveQwen38Context}: a smaller box may ask for less, nothing may
 * ask for more, because a worker window past the planner's buys nothing the chain can use.
 *
 * @param {*} contextSize Requested size, or anything at all.
 * @returns {number} A positive integer no greater than {@link QWEN4_WORKER_CONTEXT}.
 */
export function resolveQwen4WorkerContext(contextSize) {
  if (!Number.isSafeInteger(contextSize) || contextSize <= 0) return QWEN4_WORKER_CONTEXT;
  return Math.min(contextSize, QWEN4_WORKER_CONTEXT);
}

/** Flags the manager owns for strata; a preset may not set them. */
const STRATA_RESERVED_FLAGS = ['--expert-cache', '--max-context', '--port'];
/**
 * Engine flags a Strata preset may carry. POST/PUT /api/presets are reachable from the LAN, so
 * the args are an allowlist, not a denylist: Strata has flags that write files or open sockets
 * (e.g. --expert-profile-save), and the args are passed to the engine as argv. Model and tuning
 * flags only; executables, env and lib dirs come from config.strata.
 */
const STRATA_ALLOWED_FLAGS = new Set([
  '--pack', '--native', '--native-dense-gguf', '--ple-gguf', '--embd-gguf', '--expert-profile',
  '--prefill', '--spec', '--spec-min-p', '--mtp', '--kv', '--kv-resident', '--mtp-window',
  '--lookup-chain', '--mtp-q4', '--resident-budget-gib', '--rope-scaling', '--rope-scale',
  '--mmap-experts', '--resident-experts', '--kv-streaming', '--draft-vocab',
]);

/** Upper bound for a strata preset's context window. */
const STRATA_MAX_CONTEXT = 1048576;

/**
 * Validate the strata branch of a preset request body (see StrataEngine.md §5.2).
 * @param {object} body Request body with a `strata` block and optional `context`.
 * @returns {{ok:true, engine:'strata', strata:object, context:number}|{ok:false, error:string}}
 */
function validateStrataPresetFields(body) {
  const st = body.strata;
  if (!st || typeof st !== 'object' || Array.isArray(st)) {
    return { ok: false, error: 'strata presets require a strata object ({ args, tokenizer }).' };
  }
  const { args, tokenizer, modelName } = st;
  if (!Array.isArray(args) || args.length < 1 || args.length > 200
      || args.some((a) => typeof a !== 'string' || a === '')) {
    return { ok: false, error: 'strata.args must be an array of 1-200 non-empty strings.' };
  }
  const reserved = args.find((a) => STRATA_RESERVED_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
  if (reserved) {
    return { ok: false, error: `strata.args must not contain ${reserved.split('=')[0]} (managed by the manager).` };
  }
  const unknown = args.find((a) => a.startsWith('-') && !/^-\d/.test(a) && !STRATA_ALLOWED_FLAGS.has(a.split('=')[0]));
  if (unknown) {
    return { ok: false, error: `strata.args flag ${unknown.split('=')[0]} is not allowed (model/tuning flags only).` };
  }
  if (typeof tokenizer !== 'string' || !tokenizer.startsWith('/')) {
    return { ok: false, error: 'strata.tokenizer must be a non-empty absolute path.' };
  }
  if (modelName !== undefined && modelName !== null && typeof modelName !== 'string') {
    return { ok: false, error: 'strata.modelName must be a string.' };
  }
  let context = QWEN38_FLASH_NEXT_CONTEXT;
  if (body.context !== undefined && body.context !== null && body.context !== '') {
    const c = Number(body.context);
    if (!Number.isInteger(c) || c <= 0 || c > STRATA_MAX_CONTEXT) {
      return { ok: false, error: `strata context must be a positive integer <= ${STRATA_MAX_CONTEXT}.` };
    }
    context = c;
  }
  return { ok: true, engine: ENGINE_TYPES.STRATA, strata: { args: [...args], tokenizer, modelName }, context };
}

/**
 * Validate the engine-related fields of a preset create/update request body.
 * Returns the normalized engine and (for ds4) a validated ds4 field block, or a
 * human-readable error. Does NOT touch the filesystem — existence checks stay in
 * the server handler so this remains pure/testable.
 * @param {object} body Request body ({ engine, modelPath, context, power, ... }).
 * @returns {{ok:true, engine:'llama'}|{ok:true, engine:'ds4', ds4:object}|
 *   {ok:true, engine:'strata', strata:{args:string[],tokenizer:string,modelName:(string|undefined)}, context:number}|
 *   {ok:false, error:string}}
 */
export function validatePresetEngineFields(body = {}) {
  const engineRaw = body.engine === undefined || body.engine === null || body.engine === ''
    ? ENGINE_TYPES.LLAMA
    : String(body.engine).toLowerCase();

  if (engineRaw !== ENGINE_TYPES.LLAMA && engineRaw !== ENGINE_TYPES.DS4 && engineRaw !== ENGINE_TYPES.STRATA) {
    return { ok: false, error: `Unsupported engine '${body.engine}'. Must be 'llama', 'ds4' or 'strata'.` };
  }
  if (engineRaw === ENGINE_TYPES.LLAMA) return { ok: true, engine: ENGINE_TYPES.LLAMA };
  if (engineRaw === ENGINE_TYPES.STRATA) return validateStrataPresetFields(body);

  // ds4 validation.
  if (!body.modelPath || typeof body.modelPath !== 'string') {
    return { ok: false, error: 'ds4 presets require a modelPath (GGUF file under the ds4 ggufDir).' };
  }
  // modelPath lands in the ds4 argv too, and reaches the same distrobox eval.
  if (!ds4ArgIsShellSafe(body.modelPath)) {
    return { ok: false, error: 'ds4 modelPath must not contain shell metacharacters.' };
  }
  const ds4 = { modelPath: body.modelPath };

  if (body.context !== undefined && body.context !== null && body.context !== '') {
    if (Number.isNaN(Number(body.context)) || Number(body.context) < 0) {
      return { ok: false, error: 'ds4 context must be a non-negative number.' };
    }
    ds4.context = Number(body.context);
  }
  if (body.power !== undefined && body.power !== null && body.power !== '') {
    const p = Number(body.power);
    if (Number.isNaN(p) || p < 1 || p > 100) {
      return { ok: false, error: 'ds4 power must be a number between 1 and 100.' };
    }
    ds4.power = p;
  }
  if (body.kvDiskDir !== undefined && body.kvDiskDir !== null && body.kvDiskDir !== '') {
    if (typeof body.kvDiskDir !== 'string') return { ok: false, error: 'ds4 kvDiskDir must be a string path.' };
    if (!ds4ArgIsShellSafe(body.kvDiskDir)) {
      return { ok: false, error: 'ds4 kvDiskDir must not contain shell metacharacters.' };
    }
    ds4.kvDiskDir = body.kvDiskDir;
  }
  if (body.kvDiskSpaceMb !== undefined && body.kvDiskSpaceMb !== null && body.kvDiskSpaceMb !== '') {
    const m = Number(body.kvDiskSpaceMb);
    if (Number.isNaN(m) || m < 0) return { ok: false, error: 'ds4 kvDiskSpaceMb must be a non-negative number.' };
    ds4.kvDiskSpaceMb = m;
  }
  if (body.extraSwitches !== undefined && body.extraSwitches !== null && body.extraSwitches !== '') {
    if (typeof body.extraSwitches !== 'string') return { ok: false, error: 'ds4 extraSwitches must be a string.' };
    // These reach ds4-server through `distrobox enter`, which eval's its command
    // string — so an unchecked value here is remote command execution as the
    // service account for anyone who can write a preset.
    if (!ds4ArgIsShellSafe(body.extraSwitches)) {
      return { ok: false, error: 'ds4 extraSwitches must not contain shell metacharacters.' };
    }
    ds4.extraSwitches = body.extraSwitches;
  }
  // Adaptive activation fields (see ds4-adaptive.js).
  if (body.minContext !== undefined && body.minContext !== null && body.minContext !== '') {
    const m = Number(body.minContext);
    if (Number.isNaN(m) || m < 0) return { ok: false, error: 'ds4 minContext must be a non-negative number.' };
    ds4.minContext = m;
  }
  if (body.ssdStreaming !== undefined && body.ssdStreaming !== null && body.ssdStreaming !== '') {
    const s = String(body.ssdStreaming).toLowerCase();
    if (s !== 'off' && s !== 'on' && s !== 'auto') {
      return { ok: false, error: "ds4 ssdStreaming must be one of 'off', 'on', or 'auto'." };
    }
    ds4.ssdStreaming = s;
  }
  if (body.ssdStreamingCacheExperts !== undefined && body.ssdStreamingCacheExperts !== null && body.ssdStreamingCacheExperts !== '') {
    if (typeof body.ssdStreamingCacheExperts !== 'string') {
      return { ok: false, error: 'ds4 ssdStreamingCacheExperts must be a string (e.g. "32GB").' };
    }
    ds4.ssdStreamingCacheExperts = body.ssdStreamingCacheExperts;
  }
  if (body.adaptiveContext !== undefined && body.adaptiveContext !== null && body.adaptiveContext !== '') {
    if (typeof body.adaptiveContext !== 'boolean') {
      return { ok: false, error: 'ds4 adaptiveContext must be a boolean.' };
    }
    ds4.adaptiveContext = body.adaptiveContext;
  }
  return { ok: true, engine: ENGINE_TYPES.DS4, ds4 };
}

/**
 * Resolve a ds4 model reference to an absolute path. Absolute paths pass through;
 * a bare/relative name is resolved under the dedicated ds4 ggufDir (never ~/models,
 * which the llama router scans).
 * @param {string} modelPath
 * @param {string} ggufDir
 * @returns {string}
 */
export function resolveDs4ModelPath(modelPath, ggufDir) {
  if (!modelPath) return modelPath;
  if (modelPath.startsWith('/')) return modelPath;
  const base = String(ggufDir || '').replace(/\/+$/, '');
  return `${base}/${modelPath}`;
}

/**
 * Build the OpenAI `/v1/models` entry for a ds4 or strata preset's model (a preset
 * without `engine` stays ds4).
 * @param {object} preset The active ds4/strata preset.
 * @param {{created?:number}} [opts]
 * @returns {object}
 */
export function ds4ModelEntry(preset, { created } = {}) {
  return {
    id: preset.id,
    object: 'model',
    created: created ?? Math.floor(Date.now() / 1000),
    owned_by: preset.engine === ENGINE_TYPES.STRATA ? ENGINE_TYPES.STRATA : ENGINE_TYPES.DS4,
    meta: null,
    n_ctx: preset.context || null,
    displayName: preset.name || preset.id,
    status: 'loaded',
    alias: null,
    engine: preset.engine === ENGINE_TYPES.STRATA ? ENGINE_TYPES.STRATA : ENGINE_TYPES.DS4,
  };
}

/**
 * When ds4 is the active engine and a ds4 preset is current, return the model
 * list to advertise ([ds4 model]); otherwise return null so callers keep the
 * normal llama listing path.
 * @param {object} config Parsed config.json.
 * @param {{currentEngine:string, currentPreset:(string|null), created?:number}} state
 * @returns {object[]|null}
 */
export function ds4ModelsList(config, { currentEngine, currentPreset, created } = {}) {
  if (currentEngine !== ENGINE_TYPES.DS4 && currentEngine !== ENGINE_TYPES.STRATA) return null;
  const preset = config?.presets?.[currentPreset];
  if (!preset) return null;
  return [ds4ModelEntry(preset, { created })];
}

/**
 * Serving catalog for the strata engine: one entry per strata preset in config
 * (same entry shape as ds4ModelsList), so every strata model is listed whether or
 * not it is the active one. Returns [] when no strata presets exist.
 * @param {object} config Parsed config.json.
 * @param {{currentEngine?:string, currentPreset?:(string|null), created?:number}} [state]
 *   `currentEngine`/`currentPreset` mark the active model's `status` ('loaded' vs 'unloaded').
 * @returns {object[]}
 */
export function strataCatalogEntries(config, { currentEngine, currentPreset, created } = {}) {
  return Object.values(config?.presets || {})
    .filter((p) => p && isStrataPreset(p))
    .map((p) => {
      const e = ds4ModelEntry(p, { created });
      if (!(currentEngine === ENGINE_TYPES.STRATA && currentPreset === p.id)) e.status = 'unloaded';
      return e;
    });
}

/**
 * Build a loopback URL to the ds4-server for a given path.
 * @param {number|string} port
 * @param {string} path e.g. '/v1/chat/completions' or 'v1/models'.
 * @returns {string}
 */
export function ds4TargetUrl(port, path) {
  const p = String(path || '').replace(/^\/+/, '');
  return `http://127.0.0.1:${port}/${p}`;
}

/**
 * True when `repo` is present in the ds4 download allowlist. Exact string match
 * (HF `owner/name`); an empty/missing repo or a non-array allowlist is never
 * allowed. This is the sole gate that keeps the ds4 downloader restricted to the
 * approved DeepSeek V4 repo(s).
 * @param {string} repo HuggingFace repo id.
 * @param {string[]} allowedRepos Allowlist from resolveDs4Config().
 * @returns {boolean}
 */
export function isDs4RepoAllowed(repo, allowedRepos) {
  if (!repo || typeof repo !== 'string' || !Array.isArray(allowedRepos)) return false;
  return allowedRepos.includes(repo);
}

/**
 * List the GGUF files present in the ds4 ggufDir. Pure w.r.t. the filesystem
 * primitives injected via `fsImpl` so it is unit-testable against a temp dir.
 * Non-existent dir → empty list. Entries are sorted by name and carry a size.
 * @param {string} ggufDir Absolute ds4 gguf directory.
 * @param {{existsSync:Function, readdirSync:Function, statSync:Function}} fsImpl
 * @returns {{name:string, path:string, sizeBytes:(number|null)}[]}
 */
/**
 * Resolve a requested model name to a DS4 model reference, using only the GGUFs
 * actually present in the ds4 directory.
 *
 * DS4 is meant to behave like every other model: if its weights are downloaded
 * it appears in the model list, and requesting it loads it — "exclusive" means
 * it evicts the resident models, not that an operator must hand-build a preset
 * first. Activation only needs a `modelPath`, so a listed file is enough; this
 * returns the same `{presetId, preset}` shape a stored preset would.
 *
 * Matching is deliberately EXACT (with or without the `.gguf` suffix) against
 * the listed files. This gates an ~87GB load that evicts everything resident,
 * so a fuzzy match would swap the whole box on a near-miss name.
 *
 * @param {string} modelName The model id from the request.
 * @param {Array<{name:string}>} ggufFiles Files from listDs4GgufFiles().
 * @returns {{presetId:string, preset:{engine:string, modelPath:string}}|null}
 */
/**
 * Decide whether a llama model can be served ALONGSIDE a resident DS4, instead
 * of evicting DS4 to make room.
 *
 * DS4 is exclusive by default: any llama request tore down an ~80 GB engine and
 * paid a full reload to come back. On a machine dedicated to llama-manager that
 * is usually unnecessary — DS4 resident still leaves ~16 GiB free, and
 * default-small is under 5 GiB.
 *
 * The decision is made from MEASURED free memory at the moment of the request,
 * never from a per-host assumption. The same code then does the right thing on a
 * dedicated box (plenty of headroom, keep DS4) and on a contended one running
 * containers beside the manager (little headroom, evict as before).
 *
 * Budget: model weights + KV cache for the requested context + a safety margin.
 * The KV term matters — omitting it admits a model that fits at load and then
 * runs the box out of memory partway through its first long request.
 *
 * An unknown model size (resolveModelSizeBytes yields 0) is never treated as
 * fitting: the caller falls back to evicting DS4, which is the previous, safe
 * behaviour.
 *
 * @param {{freeMemBytes:number, modelBytes:number, contextTokens:number,
 *          kvBytesPerToken:number, safetyBytes:number}} p
 * @returns {{fits:boolean, requiredBytes:number, freeBytes:number, reason:string}}
 */
export function llamaFitsBesideDs4({
  freeMemBytes = 0, modelBytes = 0, contextTokens = 0,
  kvBytesPerToken = 0, safetyBytes = 0,
} = {}) {
  const freeBytes = num(freeMemBytes, 0);
  const weights = num(modelBytes, 0);
  if (weights <= 0) {
    return {
      fits: false, requiredBytes: 0, freeBytes,
      reason: 'Model size is unknown, so co-residency cannot be admitted safely; DS4 will be evicted.',
    };
  }
  const kv = num(contextTokens, 0) * num(kvBytesPerToken, 0);
  const requiredBytes = weights + kv + num(safetyBytes, 0);
  const fits = freeBytes >= requiredBytes;
  return {
    fits,
    requiredBytes,
    freeBytes,
    reason: fits
      ? `Fits beside DS4 (needs ~${gib(requiredBytes)}, ${gib(freeBytes)} free) — keeping DS4 resident.`
      : `Not enough free memory to run beside DS4: needs ~${gib(requiredBytes)}, only ${gib(freeBytes)} free.`,
  };
}

// Characters that are dangerous in a ds4 launch argument.
//
// ds4 arguments do not reach ds4-server as a clean argv: `distrobox enter`
// builds a command string and eval's it (verified on the appliance — an
// extraSwitches value of `--flag$(touch /tmp/canary)` created the canary, i.e.
// arbitrary execution as the llama-manager account). Both extraSwitches and
// modelPath are settable through the preset API, so anyone who can reach the
// dashboard could run commands on the box.
//
// Pre-quoting was measured and rejected: printf %q blocks the substitution but
// the backslashes survive the eval, so a legitimate path with a space arrives
// corrupted as `one\ two`. Refusing the metacharacters at the boundary is the
// fix that neither breaks real values nor depends on distrobox's quoting.
//
// These fields hold flags, numbers and filenames. None of the rejected
// characters has a legitimate use in them.
const DS4_UNSAFE_ARG_CHARS = /[$`;|&<>(){}\n\r\\'"*?~!#]/;

/**
 * Whether a model id names a multimodal projector (mmproj) rather than a model.
 *
 * The llama.cpp router auto-discovers every GGUF in the models directory, which
 * includes the `mmproj-*.gguf` vision/audio projectors that ship alongside
 * multimodal models. A projector holds no language model and cannot answer a
 * chat request: selecting one returns
 * `model '<name>' not found` from the router, which reaches the caller as an
 * empty completion. They must never be offered as selectable models.
 *
 * Matches the conventional placements of the token — `mmproj-Model-Q8_0.gguf`,
 * `Model.mmproj.gguf`, `Model-mmproj.gguf` — while leaving any name that merely
 * contains the letters (e.g. `mmprojector-chat`) alone.
 *
 * @param {string} id Model id or file name, optionally repo-prefixed.
 * @returns {boolean} True when the id names a projector companion file.
 */
export function isProjectorModelId(id) {
  const base = String(id || '').split('/').pop().replace(/\.gguf$/i, '');
  return /(^|[-_.])mmproj([-_.]|$)/i.test(base);
}

/**
 * Whether a ds4 launch argument is safe to pass through the distrobox eval.
 *
 * @param {string} value An extraSwitches string or a model path.
 * @returns {boolean} False when it contains a shell metacharacter.
 */
export function ds4ArgIsShellSafe(value) {
  if (value === undefined || value === null || value === '') return true;
  return !DS4_UNSAFE_ARG_CHARS.test(String(value));
}

// Launch knobs applied to a DS4 model selected straight from the model list
// (no stored preset). Mirrors the defaults the Presets editor writes, so an
// implicitly-selected model launches the same way a hand-built preset does —
// --rocm in particular is what selects the ROCm backend on this hardware.
const DS4_IMPLICIT_PRESET_CONFIG = {
  power: 100,
  kvDiskDir: '',
  kvDiskSpaceMb: 0,
  extraSwitches: '--rocm --cors',
};

export function ds4ModelRef(modelName, ggufFiles) {
  if (typeof modelName !== 'string' || !modelName) return null;
  const want = modelName.toLowerCase().replace(/\.gguf$/i, '');
  for (const f of ggufFiles || []) {
    const have = String(f?.name || '');
    if (!have) continue;
    if (have.toLowerCase().replace(/\.gguf$/i, '') === want) {
      // Carries every field the ds4 supervisor reads off a preset, not just
      // modelPath: `id` (it logs "preset: ${preset.id}", which printed
      // "undefined" and made a real launch failure unreadable) and `config`
      // (the ds4 launch knobs, notably extraSwitches). `context` is left unset
      // deliberately — the adaptive controller overrides DS4_CTX per attempt,
      // so pinning one here would fight the planner.
      return {
        presetId: have,
        preset: {
          id: have,
          name: have,
          engine: ENGINE_TYPES.DS4,
          modelPath: have,
          config: { ...DS4_IMPLICIT_PRESET_CONFIG },
        },
      };
    }
  }
  return null;
}

export function listDs4GgufFiles(ggufDir, fsImpl = {}) {
  const { existsSync, readdirSync, statSync } = fsImpl;
  if (!ggufDir || typeof existsSync !== 'function' || !existsSync(ggufDir)) return [];
  const base = String(ggufDir).replace(/\/+$/, '');
  let names = [];
  try { names = readdirSync(ggufDir); } catch { return []; }
  return names
    .filter((n) => /\.gguf$/i.test(n))
    .map((name) => {
      const full = `${base}/${name}`;
      let sizeBytes = null;
      try { sizeBytes = statSync(full).size; } catch { /* unreadable — leave null */ }
      return { name, path: full, sizeBytes };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Validate a ds4 download request and resolve its HF include patterns, dedup
 * downloadId, and target directory. Enforces the repo allowlist (any repo not in
 * `ds4Config.allowedRepos` is rejected with status 400) and HARD-PINS the target
 * directory to the ds4 ggufDir so a ds4 download can never write into ~/models.
 * Pure — no filesystem or process side effects; the server wires the result to the
 * shared HF download plumbing.
 * @param {object} body Request body ({ repo, filename?, pattern?, quantization? }).
 * @param {{ggufDir:string, allowedRepos:string[]}} ds4Config Resolved ds4 config.
 * @returns {{ok:false, status:number, error:string}
 *   |{ok:true, repo:string, includePatterns:string[], downloadId:string, targetDir:string}}
 */
export function validateDs4DownloadRequest(body = {}, ds4Config = {}) {
  const repo = body.repo;
  if (!repo || typeof repo !== 'string') {
    return { ok: false, status: 400, error: 'Missing repo parameter' };
  }
  if (!isDs4RepoAllowed(repo, ds4Config.allowedRepos)) {
    const allowed = Array.isArray(ds4Config.allowedRepos) ? ds4Config.allowedRepos.join(', ') : '';
    return {
      ok: false,
      status: 400,
      error: `Repo '${repo}' is not in the ds4 allowlist${allowed ? ` (allowed: ${allowed})` : ''}.`,
    };
  }

  let includePatterns;
  let downloadId;
  if (body.filename) {
    includePatterns = [body.filename];
    downloadId = `${repo}:${body.filename}`;
  } else if (body.pattern) {
    includePatterns = [body.pattern];
    downloadId = `${repo}:${body.pattern}`;
  } else if (body.quantization) {
    const q = String(body.quantization);
    includePatterns = [`*${q.toUpperCase()}*.gguf`, `*${q.toLowerCase()}*.gguf`];
    downloadId = `${repo}:${q}`;
  } else {
    includePatterns = ['*.gguf'];
    downloadId = `${repo}:all`;
  }

  return { ok: true, repo, includePatterns, downloadId, targetDir: ds4Config.ggufDir };
}

/**
 * Measured prefill throughput used to size the remote stall window.
 *
 * ~250 tokens/sec on the Strix Halo boxes, from timed runs on drakemore at
 * ctx 65536: a 36,636-token prompt took 158-287s and a 50,636-token prompt 228s.
 * Deliberately conservative — underestimating the rate shortens the window and
 * risks killing healthy work, which is the failure this replaces.
 */
export const PREFILL_TOKENS_PER_SEC = 250;

/**
 * How long a remote request may emit nothing before it is treated as stalled.
 *
 * A long prompt produces NO tokens during prefill, so a fixed threshold cannot
 * distinguish a wedged backend from one legitimately working: at 65,536 tokens
 * prefill alone is over four minutes. The previous flat 120s aborted healthy
 * long-context work with "This operation was aborted", which surfaced to the
 * caller as a backend failure and looked, from outside, like a proxy timeout.
 *
 * The window therefore scales with the context the box is configured for, since
 * that bounds how much prefill any single request can owe. The floor preserves
 * the old behaviour for ordinary contexts.
 *
 * The trade-off is explicit: on a box configured for a very large context, a
 * genuinely wedged remote is detected later. That is the right way round —
 * killing work that would have succeeded is worse than being slow to notice a
 * backend that is already broken, and the caller's own timeout still bounds it.
 *
 * @param {{contextTokens?:number, floorMs?:number, safetyFactor?:number}} p
 * @returns {number} Idle milliseconds to allow before declaring a remote stalled.
 */
export function remoteStallMs({ contextTokens = 0, floorMs = 120000, safetyFactor = 1.5 } = {}) {
  const tokens = Number(contextTokens) > 0 ? Number(contextTokens) : 0;
  const prefillMs = (tokens / PREFILL_TOKENS_PER_SEC) * 1000 * safetyFactor;
  return Math.max(floorMs, Math.round(prefillMs));
}

/**
 * Fixed idle-time ceiling for a ds4-backed request that has produced ZERO
 * tokens, independent of `config.contextSize`.
 *
 * remoteStallMs() scales with the box's configured context because that
 * genuinely bounds a proxied remote request's legitimate prefill time. ds4's
 * own target context happens to track that same config.contextSize today
 * (see the `targetContext` chain in the ds4 adaptive spawn path in
 * server.js), so in practice the two ceilings have been coincidentally
 * close. But ds4's real zero-token wait should be bounded by what ds4
 * ACTUALLY does, not by an unrelated system knob that could be raised for
 * the local llama.cpp lane alone (or a ds4 preset requesting its own larger
 * `context`), which would silently stretch how long a stuck request can
 * block the box's single ds4 generation slot.
 *
 * Anchored to measured drakemore timings (see PREFILL_TOKENS_PER_SEC's
 * JSDoc): a 36,636-token prompt took up to 287s at ctx 65536, plus ~25s ds4
 * cold-load = 312s baseline. Applying the same 1.5x safety factor
 * remoteStallMs() uses for exactly this kind of uncertainty gives 468s,
 * rounded up to a clean 480s (8 min). Keep this comfortably above the
 * measured worst case — cutting the margin thin is the mistake that made a
 * 15s probe timeout false-negative a healthy backend elsewhere in this
 * project; do not repeat it here.
 */
export const DS4_ZERO_TOKEN_STALL_MS = 480_000;

/** Zero-token idle ceiling for strata-backed requests (long prefill on a 262k window). */
export const STRATA_ZERO_TOKEN_STALL_MS = 900_000;

/**
 * Idle ceiling for a remote-backed request that has produced NOTHING yet.
 *
 * A remote backend is frequently another llama-manager, and those run at
 * concurrency 1 — so a relayed request routinely sits in THAT backend's queue
 * emitting nothing until it is admitted. From this side that is
 * indistinguishable from a stall, which is exactly the distinction the ds4
 * branch of remoteStallVerdict already draws ("silence here is admission wait,
 * not a stall"). Generic remotes never got the same treatment, and there is no
 * cross-manager probe to ask with, so — as with ds4 — they get a fixed, generous
 * zero-token ceiling instead.
 *
 * Measured 2026-09-22: the diary podcast's evidence-preservation re-author was
 * killed as "aborting remote request (backend: drakemore-mtj8prpy, model:
 * default-big, 0 tokens, idle 395s >= 393s)" and the episode failed with
 * "Podcast script author correction did not return JSON". Drakemore was healthy
 * throughout: probed directly with the same shape of request (22k-token prompt,
 * whole-dialogue grammar, 20k output budget) it answered in 105s and prefilled at
 * ~890 tok/s. Nothing was wrong except that this side counted queue wait as idle.
 *
 * Once ANY token has arrived the generic, context-scaled ceiling applies again —
 * silence after generation has started is a real mid-stream stall.
 */
export const REMOTE_ZERO_TOKEN_STALL_MS = 900_000;

/**
 * Choose the idle-time ceiling the stall watchdog applies to a non-local
 * (remote or ds4) activeRequests entry.
 *
 * ds4 has no llama.cpp-style `/slots` probe, so — unlike the local branch,
 * which can verify real upstream progress — zero tokens is the only signal
 * available for a ds4-backed request. It gets its own fixed ceiling
 * (DS4_ZERO_TOKEN_STALL_MS) rather than the generic, context-scaled
 * remoteStallMs() value used for other remote backends.
 *
 * @param {{backend?:string}} entry activeRequests entry (only `backend` is read).
 * @param {number} genericRemoteStallMs currentRemoteStallMs() — applied to any non-ds4 remote backend.
 * @returns {number} Idle milliseconds to allow before declaring the entry stalled.
 */
export function remoteStallCeilingMs(entry, genericRemoteStallMs) {
  if (entry?.backend === 'ds4') return DS4_ZERO_TOKEN_STALL_MS;
  if (entry?.backend === 'strata') return STRATA_ZERO_TOKEN_STALL_MS;
  if (!entry?.tokens) return Math.max(genericRemoteStallMs, REMOTE_ZERO_TOKEN_STALL_MS);
  return genericRemoteStallMs;
}

/**
 * Extract the progress-bearing text from one ds4-server chat/completions SSE
 * delta, treating its THINKING-phase output as progress alongside its answer.
 *
 * ds4-server (see ds4_server.c's sse_chat_delta_n call sites) streams thinking
 * text under `delta.reasoning_content` and only starts sending `delta.content`
 * once thinking closes. A caller that reads only `delta.content` sees zero
 * tokens for as long as ds4 is thinking — which DS4_ZERO_TOKEN_STALL_MS then
 * mistakes for a genuine stall and kills, even though generation is healthy.
 *
 * @param {{content?:string, reasoning_content?:string}} [delta] One SSE chunk's `choices[0].delta`.
 * @returns {string} The text to count as progress, or '' if the delta carries none.
 */
export function ds4ChatDeltaText(delta) {
  return delta?.content || delta?.reasoning_content || '';
}

/**
 * Extract the progress-bearing text from one ds4-server Responses-API SSE
 * event, treating its reasoning-summary deltas as progress alongside its
 * output-text deltas.
 *
 * ds4-server's Responses stream (see ds4_server.c's responses_sse_reasoning_delta
 * and responses_sse_output_text_delta) reports THINKING-phase text as its own
 * event type, `response.reasoning_summary_text.delta`, never folded into
 * `response.output_text.delta`. A caller that reacts only to output-text deltas
 * sees zero tokens for as long as ds4 is thinking.
 *
 * @param {{type?:string, delta?:string}} [event] One parsed SSE event.
 * @returns {string} The text to count as progress, or '' if the event carries none.
 */
export function ds4ResponsesEventText(event) {
  if (!event?.delta) return '';
  if (event.type === 'response.output_text.delta' || event.type === 'response.reasoning_summary_text.delta') {
    return event.delta;
  }
  return '';
}

/**
 * Decide whether the stall watchdog should act on a non-local activeRequests
 * entry — and, for ds4, from WHEN its silence should be measured.
 *
 * The zero-token ceiling bounds a request that is *generating nothing while
 * holding the generation slot*. It was previously applied to every ds4-backed
 * entry from the moment the request arrived, which is a different quantity:
 * ds4 serializes to one generation (ds4Queue), so a second request sits in the
 * admission queue producing no tokens for a reason that has nothing to do with
 * being stuck. Killing it there punishes a request for someone else's work and
 * — when the request came from another manager — sends the caller back to the
 * end of this same queue.
 *
 * So: a ds4 entry WAITING IN ds4Queue is not a stall candidate at all (its wait
 * is bounded by the holder's own ceiling times the queue depth), and one that
 * holds the slot is measured from slot acquisition, not from arrival.
 * `slotAcquiredAt` is stamped when ds4Queue grants the slot; taking the max of
 * the anchors keeps this correct even if a caller stamps only lastActivityAt.
 *
 * The exemption is deliberately tied to real queue membership, not to "isn't
 * holding the slot": an entry that is neither holding nor queued has nothing
 * legitimately keeping it silent (an orphaned entry whose handler died after
 * the slot was released, say), and must still be reaped on the normal ceiling
 * rather than sitting in activeRequests forever.
 *
 * @param {object} p
 * @param {{backend?:string, startTime?:number, lastActivityAt?:number, slotAcquiredAt?:number}} p.entry activeRequests entry.
 * @param {boolean} [p.holdsDs4Slot] Whether this entry currently owns the ds4Queue slot.
 * @param {boolean} [p.queuedForDs4Slot] Whether it is waiting in ds4Queue for that slot.
 * @param {number} p.now Epoch ms.
 * @param {number} p.genericRemoteStallMs currentRemoteStallMs() — the ceiling for non-ds4 remotes.
 * @returns {{action:'skip'|'stalled', idleMs:number, limitMs:number, reason:string}}
 */
export function remoteStallVerdict({ entry, holdsDs4Slot = false, queuedForDs4Slot = false, now, genericRemoteStallMs }) {
  const limitMs = remoteStallCeilingMs(entry, genericRemoteStallMs);
  const isDs4 = entry?.backend === 'ds4' || entry?.backend === 'strata';
  if (isDs4 && !holdsDs4Slot && queuedForDs4Slot) {
    return {
      action: 'skip',
      idleMs: 0,
      limitMs,
      reason: 'queued for the ds4 generation slot — silence here is admission wait, not a stall',
    };
  }
  const anchors = [entry?.lastActivityAt, entry?.startTime];
  if (isDs4 && holdsDs4Slot) anchors.push(entry?.slotAcquiredAt);
  const known = anchors.filter((t) => Number.isFinite(t));
  const since = known.length ? Math.max(...known) : now;
  const idleMs = Math.max(0, now - since);
  if (idleMs < limitMs) {
    return { action: 'skip', idleMs, limitMs, reason: 'within the idle ceiling' };
  }
  return {
    action: 'stalled',
    idleMs,
    limitMs,
    reason: `idle ${Math.round(idleMs / 1000)}s >= ${Math.round(limitMs / 1000)}s`,
  };
}

/**
 * Decide whether the stall watchdog should log its remoteStallVerdict() for
 * one ds4-backed activeRequests entry this tick.
 *
 * Live-polling a ds4 entry mid-incident and guessing whether it's stuck (three
 * separate wrong guesses in one night, all against a request that was working
 * fine — see the ds4-reasoning-tokens task) is exactly what a log line removes:
 * logging the verdict every tick, unthrottled, is too noisy to read back later,
 * so this logs on every action/reason CHANGE (a request flipping from 'skip'
 * to 'stalled' is never silent) plus a periodic heartbeat while the verdict
 * holds steady, so a long wait is still visible without a line every 5s tick.
 *
 * @param {{action:string, reason:string}} verdict Latest remoteStallVerdict() result.
 * @param {{action?:string, reason?:string}|null|undefined} lastLogged Verdict last written to the log, or null/undefined if never logged.
 * @param {number|null|undefined} lastLogAt When that line was written (epoch ms), or null/undefined if never logged.
 * @param {number} now Epoch ms.
 * @param {number} [heartbeatMs] Max silence before a heartbeat re-logs an unchanged verdict.
 * @returns {boolean} True when this tick should emit a log line.
 */
export function shouldLogDs4Verdict(verdict, lastLogged, lastLogAt, now, heartbeatMs = 60_000) {
  const changed = !lastLogged || lastLogged.action !== verdict.action || lastLogged.reason !== verdict.reason;
  const heartbeatDue = lastLogAt == null || (now - lastLogAt) >= heartbeatMs;
  return changed || heartbeatDue;
}

/**
 * Largest context a llama model can take while DS4 stays resident.
 *
 * Co-residency was all-or-nothing: the model was budgeted at the box's FULL
 * configured context and refused if that did not fit. Raising the system
 * context to 65,536 therefore stopped an 8B model fitting beside DS4 at all —
 * its KV cache alone grew from ~1.1 GiB to ~9 GiB, taking the total past the
 * ~15 GiB DS4 leaves free, so every small request evicted an 87 GB engine.
 *
 * A co-resident model does not need the whole context. Fitting the largest
 * power-of-two-stepped context that the free memory actually admits keeps both
 * engines up, which is far more valuable than the difference between a 32k and
 * a 64k window on a small model.
 *
 * @param {object} p
 * @param {number} p.freeMemBytes      Measured MemAvailable.
 * @param {number} p.modelBytes        Model weights on disk.
 * @param {number} p.kvBytesPerToken   KV cache cost per token.
 * @param {number} p.safetyBytes       Margin to keep free.
 * @param {number} p.desiredContext    Context we would like (the system default).
 * @param {number} p.minContext        Below this, co-residency is not worth it.
 * @returns {{context:number, fits:boolean, requiredBytes:number, reason:string}}
 */
export function largestContextBesideDs4({
  freeMemBytes = 0, modelBytes = 0, kvBytesPerToken = 0, safetyBytes = 0,
  desiredContext = 0, minContext = 4096,
} = {}) {
  const free = num(freeMemBytes, 0);
  const weights = num(modelBytes, 0);
  const kvRate = num(kvBytesPerToken, 0);
  const safety = num(safetyBytes, 0);
  if (weights <= 0) {
    return { context: 0, fits: false, requiredBytes: 0, reason: 'Model size is unknown, so co-residency cannot be admitted safely.' };
  }
  const budget = free - weights - safety;
  if (budget <= 0 || kvRate <= 0) {
    return {
      context: 0, fits: false, requiredBytes: weights + safety,
      reason: `Weights alone (${gib(weights)}) do not fit in ${gib(free)} free.`,
    };
  }
  const affordable = Math.floor(budget / kvRate);
  // Step down in halves from the desired context so the chosen window is a
  // familiar size rather than an arbitrary token count.
  let ctx = Math.max(num(desiredContext, 0), 0);
  while (ctx > minContext && ctx > affordable) ctx = Math.floor(ctx / 2);
  if (ctx > affordable) {
    return {
      context: 0, fits: false, requiredBytes: weights + (minContext * kvRate) + safety,
      reason: `Even ${minContext} tokens of context do not fit beside DS4 (${gib(free)} free).`,
    };
  }
  const requiredBytes = weights + (ctx * kvRate) + safety;
  return {
    context: ctx,
    fits: true,
    requiredBytes,
    reason: ctx < desiredContext
      ? `Fits beside DS4 at a reduced ${ctx}-token context (needs ~${gib(requiredBytes)}, ${gib(free)} free); the full ${desiredContext} would not fit.`
      : `Fits beside DS4 at the full ${ctx}-token context (needs ~${gib(requiredBytes)}, ${gib(free)} free).`,
  };
}

/**
 * Global preset section carrying the default context for every model.
 *
 * llama.cpp treats the section literally named `*` as a global preset that cascades
 * underneath every model preset, so a per-model `ctx-size` can override it. This
 * exists because the router merges its OWN CLI ARGS LAST over every model preset
 * (server-models.cpp, `preset.merge(base_preset)`, and common_preset::merge
 * overwrites): a `--ctx-size` on the router command line silently overwrites any
 * per-model context back to the global value, which made per-model contexts
 * impossible to express. Moving the default here keeps the same effective default
 * while letting a section such as the bounded podcast alias choose its own.
 *
 * @param {{contextSize?: number}} [params] Default context for models that set none.
 * @returns {{name: string, options: Record<string,string>}|null} Section, or null.
 */
export function globalContextPresetSection({ contextSize } = {}) {
  const ctx = Number(contextSize) || 0;
  if (ctx <= 0) return null;
  return { name: '*', options: { 'ctx-size': String(ctx) } };
}

/**
 * Bounded-context route over the Qwen3.8-Flash-Next weights, for podcast
 * author/reviewer calls that are deliberately capped.
 *
 * Those calls need roughly 13k tokens, but the canonical entry is configured at
 * 262144. Oversizing costs real memory and buys nothing for a bounded workload.
 * Historically, the legacy IQ3 route at 65536 carried ~16 GiB of KV in the admission
 * estimate that refused it at "needs ~95.3 GiB but only ~94.4 free"; that estimate
 * does not establish the memory fit of IQ4 weights. A preset section whose name is not a
 * directory under --models-dir becomes its own model entry, so this is a distinct,
 * separately selectable catalog id over the same weights rather than an alias
 * sharing the canonical model's instance and context.
 *
 * It carries the same load settings as the canonical section because they are what
 * make this architecture load at all: mmap plus lazy-mode stream the 51B n-gram
 * table from disk, and cpu-moe puts the experts CPU-side.
 *
 * @param {{modelsDir?:string, weightsExist?:boolean, weightsPath?:string|null,
 *   threads?:number}} [params] Inputs; weightsPath is the caller-verified selected
 *   first shard, null omits the route, and omission retains legacy caller behavior.
 * @returns {{name: string, options: Record<string,string>}|null} Section, or null when
 *   the weights are absent.
 */
export function podcastQwen38PresetSection({ modelsDir, weightsExist, weightsPath, threads } = {}) {
  if (weightsPath === null || (weightsPath === undefined && !weightsExist)) return null;
  return {
    name: 'podcast-qwen3.8-16k',
    options: {
      // Explicit: this entry does not correspond to a scanned directory, so the
      // router has no auto-detected --model for it.
      'model': weightsPath ?? `${modelsDir}/unsloth_Qwen3.8-Flash-Next-GGUF/Qwen3.8-Flash-Next-UD-IQ3_XXS-00001-of-00003.gguf`,
      'ctx-size': '16384',
      'load-mode': 'mmap',
      'lazy-mode': 'on',
      'cpu-moe': '1',
      'threads': String(threads),
      'fit': 'off',
      'parallel': '1',
    },
  };
}

/**
 * Drivers whose cards the locally-built engine enumerates as its own devices.
 *
 * The engine on this appliance is HIP-built, so it sees amdgpu cards and nothing else. An
 * NVIDIA card in the same box is invisible to it however the kernel binds it, and is
 * reachable ONLY as an RPC device served by a CUDA `ggml-rpc-server`. That asymmetry is the
 * whole reason a pin cannot always be expressed as a `*_VISIBLE_DEVICES` variable.
 * @type {string[]}
 */
export const LOCALLY_ENUMERABLE_DRIVERS = ['amdgpu'];

/**
 * The `--device` name for a pinned card, when that card is only reachable over RPC.
 *
 * `--list-devices` names an attached RPC server `RPC<n>`, where n is the card's position in
 * the comma-separated `--rpc` list the router was started with. The index is therefore
 * assignment order and MUST be derived from that list -- hardcoding `RPC0` breaks the moment
 * a second endpoint is configured, and breaks silently, by pinning to the wrong machine.
 *
 * @param {object} params
 * @param {{driver?: string}} params.card The card the pin resolved to.
 * @param {string[]} [params.rpcEndpoints] Endpoints passed to `--rpc`, in order.
 * @param {?string} [params.endpoint] The endpoint serving this card.
 * @returns {?string} `RPC<n>`, or null when the card is locally enumerable (the existing
 *   device-selector path applies), or when no RPC endpoint serves it (the pin cannot be
 *   expressed at all and the caller must say so rather than emit a name that does not exist).
 */
export function resolvePinDevice({ card, rpcEndpoints = [], endpoint = null } = {}) {
  const driver = card?.driver || '';
  if (LOCALLY_ENUMERABLE_DRIVERS.includes(driver)) return null;
  if (!endpoint || !Array.isArray(rpcEndpoints)) return null;
  const index = rpcEndpoints.indexOf(endpoint);
  return index >= 0 ? `RPC${index}` : null;
}

/**
 * Merge per-model `device` pins into the models-preset sections.
 *
 * Merges rather than appends: a model may ALREADY have a section (an MTP drafter, a context
 * override), and emitting a second section with the same name would leave two presets of the
 * same name in one INI -- at best redundant, at worst shadowing the first.
 *
 * @param {Array<{name:string, options:Object<string,string>}>} sections Existing sections.
 * @param {?Object<string,string>} pins Model id -> device name, from {@link resolvePinDevice}.
 * @returns {Array<{name:string, options:Object<string,string>}>} Sections in their original
 *   order, each pinned model carrying `device`, plus a new section per pinned model that had
 *   none. Returns the input untouched when there are no pins.
 */
export function applyDevicePins(sections = [], pins = null) {
  const entries = Object.entries(pins || {});
  if (entries.length === 0) return sections;
  const out = (sections || []).map((s) => {
    const device = pins[s.name];
    return device ? { ...s, options: { ...s.options, device } } : s;
  });
  const present = new Set(out.map((s) => s.name));
  for (const [name, device] of entries) {
    if (!present.has(name)) out.push({ name, options: { device } });
  }
  return out;
}

/**
 * Whether a `*_VISIBLE_DEVICES` pin is meaningful for this card.
 *
 * Those variables FILTER what a backend enumerates; they cannot introduce a device the
 * backend never had. For a card the engine cannot enumerate, emitting one is not merely
 * useless -- ROCm's HIP runtime honours `CUDA_VISIBLE_DEVICES` as an alias, so restricting
 * the engine to a device it never sees can leave it with no usable device at all and drop
 * it silently to CPU. Such a card is reached with `--device RPC<n>` instead; see
 * {@link resolvePinDevice}.
 *
 * @param {?{driver?: string}} card The pinned card.
 * @returns {boolean} True only when the engine's own backend enumerates this card.
 */
export function pinEnvApplies(card) {
  return LOCALLY_ENUMERABLE_DRIVERS.includes(card?.driver || '');
}
