// Llama Manager — unit tests for the exclusive-DS4-mode decision helpers.
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Verifies the pure pre-eviction budget + offload-routing logic in ds4-exclusive.js
// without booting the server or the 81GB ds4 model: model-name matching, the routing
// table (ds4 model → local, other → remote, unknown → 503), the reclaim-target budget,
// the injectable-clock reclaim poll loop (success / timeout / immediate), the embed-server
// residency budget, and the 503 error body shape.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DS4_EXCLUSIVE_ERROR,
  ds4InFlightCount,
  ds4EvictionPlan,
  ds4SwapRetryDecision,
  readRelayState,
  relayHeadersFor,
  mayRelayOnward,
  ds4EvictionReadiness,
  ds4ModelMatches,
  ds4RequestTarget,
  reclaimTargetBytes,
  reclaimSatisfied,
  pollForReclaim,
  shouldKeepEmbedServer,
  ds4Exclusive503Body,
  ds4ActivationDecision,
} from './ds4-exclusive.js';
import * as excNs from './ds4-exclusive.js';

const GB = 1024 * 1024 * 1024;

// ── ds4ModelMatches ──────────────────────────────────────────────────────────
test('ds4RequestTarget: a co-resident llama serves non-ds4 models locally', () => {
  // When DS4 stays resident because a small model fits beside it, that small
  // model has to actually be served. Without this branch the request falls
  // through to remote-or-503 — so keeping DS4 would have been WORSE than
  // evicting it, which is why the fit gate and this target ship together.
  const r = ds4RequestTarget({
    requestedModel: 'Qwen3-8B-Q4_K_M', ds4ModelIds: ['DeepSeek-V4-Flash.gguf'],
    hasViableRemote: false, llamaRunning: true,
  });
  assert.equal(r.target, 'local-llama');
});

test('ds4RequestTarget: the ds4 model still wins even when llama is co-resident', () => {
  const r = ds4RequestTarget({
    requestedModel: 'DeepSeek-V4-Flash.gguf', ds4ModelIds: ['DeepSeek-V4-Flash.gguf'],
    llamaRunning: true,
  });
  assert.equal(r.target, 'local-ds4');
});

test('ds4RequestTarget: unchanged when nothing is co-resident', () => {
  // The exclusive-mode behaviour must be exactly as before for hosts with no
  // headroom: offload if a remote can serve, otherwise refuse rather than queue.
  assert.equal(ds4RequestTarget({ requestedModel: 'other', ds4ModelIds: ['d.gguf'], hasViableRemote: true }).target, 'remote');
  assert.equal(ds4RequestTarget({ requestedModel: 'other', ds4ModelIds: ['d.gguf'], hasViableRemote: false }).target, 'reject');
});

test('ds4ModelMatches: exact and normalized matches', () => {
  assert.equal(ds4ModelMatches('deepseek-v4-flash', ['deepseek-v4-flash']), true);
  assert.equal(ds4ModelMatches('DeepSeek V4 Flash', ['deepseek-v4-flash']), true); // punctuation/case
  assert.equal(ds4ModelMatches('ds4-preset', ['ds4-preset', 'deepseek']), true);
});

test('ds4ModelMatches: substring relationship both directions', () => {
  assert.equal(ds4ModelMatches('deepseek', ['deepseek-v4-flash']), true); // request ⊂ id
  assert.equal(ds4ModelMatches('deepseek-v4-flash-q2', ['deepseek-v4-flash']), true); // id ⊂ request
});

test('ds4ModelMatches: non-matches and empty', () => {
  assert.equal(ds4ModelMatches('gpt-oss-120b', ['deepseek-v4-flash']), false);
  assert.equal(ds4ModelMatches('', ['deepseek-v4-flash']), false);
  assert.equal(ds4ModelMatches('deepseek', []), false);
});

// ── ds4RequestTarget (routing table) ─────────────────────────────────────────
test('ds4RequestTarget: ds4 model routes local', () => {
  const d = ds4RequestTarget({ requestedModel: 'deepseek-v4-flash', ds4ModelIds: ['deepseek-v4-flash'], hasViableRemote: false });
  assert.equal(d.target, 'local-ds4');
});

test('ds4RequestTarget: other model with viable remote offloads', () => {
  const d = ds4RequestTarget({ requestedModel: 'gpt-oss-120b', ds4ModelIds: ['deepseek-v4-flash'], hasViableRemote: true });
  assert.equal(d.target, 'remote');
});

test('ds4RequestTarget: other model with no remote is rejected (503)', () => {
  const d = ds4RequestTarget({ requestedModel: 'gpt-oss-120b', ds4ModelIds: ['deepseek-v4-flash'], hasViableRemote: false });
  assert.equal(d.target, 'reject');
  assert.equal(d.reason, 'exclusive-ds4-no-backend');
});

test('ds4RequestTarget: ds4 model wins even when a remote also exists', () => {
  const d = ds4RequestTarget({ requestedModel: 'deepseek-v4-flash', ds4ModelIds: ['deepseek-v4-flash'], hasViableRemote: true });
  assert.equal(d.target, 'local-ds4');
});

// ── reclaimTargetBytes / reclaimSatisfied ────────────────────────────────────
test('reclaimTargetBytes: model + headroom', () => {
  assert.equal(reclaimTargetBytes({ ds4ModelBytes: 81 * GB, headroomBytes: 8 * GB }), 89 * GB);
  assert.equal(reclaimTargetBytes({}), 0);
});

test('reclaimSatisfied: at/over target passes, under fails', () => {
  assert.equal(reclaimSatisfied({ memAvailableBytes: 90 * GB, targetBytes: 89 * GB }), true);
  assert.equal(reclaimSatisfied({ memAvailableBytes: 89 * GB, targetBytes: 89 * GB }), true);
  assert.equal(reclaimSatisfied({ memAvailableBytes: 60 * GB, targetBytes: 89 * GB }), false);
});

// ── pollForReclaim (injectable clock) ────────────────────────────────────────
test('pollForReclaim: succeeds once memory is reclaimed', async () => {
  // MemAvailable climbs as pages are freed: 40 → 70 → 90 GB.
  const readings = [40 * GB, 70 * GB, 90 * GB];
  let i = 0;
  let clock = 0;
  const res = await pollForReclaim({
    readMemAvailable: () => readings[Math.min(i++, readings.length - 1)],
    targetBytes: 89 * GB,
    timeoutMs: 60_000,
    intervalMs: 1000,
    sleep: async () => { clock += 1000; },
    now: () => clock,
  });
  assert.equal(res.ok, true);
  assert.equal(res.memAvailableBytes, 90 * GB);
  assert.equal(res.polls, 3);
});

test('pollForReclaim: immediate success (already enough free)', async () => {
  const res = await pollForReclaim({
    readMemAvailable: () => 100 * GB,
    targetBytes: 89 * GB,
    timeoutMs: 60_000,
    intervalMs: 1000,
    sleep: async () => {},
    now: () => 0,
  });
  assert.equal(res.ok, true);
  assert.equal(res.polls, 1);
});

test('pollForReclaim: times out when memory never reclaims (never spawns ds4)', async () => {
  let clock = 0;
  const res = await pollForReclaim({
    readMemAvailable: () => 40 * GB, // stuck — nothing ever frees
    targetBytes: 89 * GB,
    timeoutMs: 5000,
    intervalMs: 1000,
    sleep: async () => { clock += 1000; },
    now: () => clock,
  });
  assert.equal(res.ok, false);
  assert.equal(res.memAvailableBytes, 40 * GB);
  assert.ok(res.waitedMs >= 5000);
});

// ── shouldKeepEmbedServer ────────────────────────────────────────────────────
test('shouldKeepEmbedServer: off when flag disabled', () => {
  assert.equal(shouldKeepEmbedServer({ allowEmbedServer: false, ds4ModelBytes: 81 * GB, embedServerBytes: 5 * GB, totalBytes: 124 * GB, headroomBytes: 8 * GB }), false);
});

test('shouldKeepEmbedServer: kept when it fits the budget', () => {
  assert.equal(shouldKeepEmbedServer({ allowEmbedServer: true, ds4ModelBytes: 81 * GB, embedServerBytes: 5 * GB, totalBytes: 124 * GB, headroomBytes: 8 * GB }), true);
});

test('shouldKeepEmbedServer: evicted when it would blow the budget', () => {
  assert.equal(shouldKeepEmbedServer({ allowEmbedServer: true, ds4ModelBytes: 115 * GB, embedServerBytes: 5 * GB, totalBytes: 124 * GB, headroomBytes: 8 * GB }), false);
});

test('shouldKeepEmbedServer: unknown total honors the flag', () => {
  assert.equal(shouldKeepEmbedServer({ allowEmbedServer: true, ds4ModelBytes: 81 * GB, embedServerBytes: 5 * GB, totalBytes: 0, headroomBytes: 8 * GB }), true);
});

// ── ds4Exclusive503Body ──────────────────────────────────────────────────────
test('ds4Exclusive503Body: OpenAI-style error naming both models', () => {
  const b = ds4Exclusive503Body('gpt-oss-120b', 'deepseek-v4-flash');
  assert.equal(b.error.type, DS4_EXCLUSIVE_ERROR);
  assert.equal(b.error.code, DS4_EXCLUSIVE_ERROR);
  assert.equal(b.error.param, 'model');
  assert.match(b.error.message, /gpt-oss-120b/);
  assert.match(b.error.message, /deepseek-v4-flash/);
  assert.match(b.error.message, /exclusive DS4 mode/i);
});

// ── ds4ActivationDecision ─────────────────────────────────────────────────────
// The rollback rule that fixes the live activation race: once committed to ds4,
// a kill/reclaim hiccup must NEVER roll the box back to llama-router (which would
// re-admit a competing local model load during the ds4 load window). Only a genuine
// ds4-spawn failure — AFTER eviction truly succeeded — rolls back, and it stops the
// half-started ds4 before restoring llama so the two engines never co-reside.
test('ds4ActivationDecision: llama still resident after robust kill → abort but STAY exclusive (no llama resume)', () => {
  const d = ds4ActivationDecision({ residentAfterEvict: true, reclaimOk: false, spawnOk: undefined });
  assert.equal(d.action, 'abort-stay-exclusive');
  assert.equal(d.engine, 'ds4');   // engine stays ds4 — flood offloads, no local reload
  assert.equal(d.spawn, false);    // never spawn ds4 on top of a wedged llama
  assert.equal(d.stopDs4, false);  // nothing to stop; ds4 never started
  assert.equal(d.ok, false);
  assert.equal(d.reason, 'llama-wedged-resident');
});

test('ds4ActivationDecision: reclaim timeout (no resident, RAM never freed) → abort but STAY exclusive', () => {
  const d = ds4ActivationDecision({ residentAfterEvict: false, reclaimOk: false, spawnOk: undefined });
  assert.equal(d.action, 'abort-stay-exclusive');
  assert.equal(d.engine, 'ds4');
  assert.equal(d.spawn, false);
  assert.equal(d.ok, false);
  assert.equal(d.reason, 'reclaim-timeout');
});

test('ds4ActivationDecision: eviction succeeded but ds4 spawn failed → rollback to llama, stopping ds4 first', () => {
  const d = ds4ActivationDecision({ residentAfterEvict: false, reclaimOk: true, spawnOk: false });
  assert.equal(d.action, 'rollback-to-llama');
  assert.equal(d.engine, 'llama'); // only here do we resume llama — RAM is free, no race
  assert.equal(d.spawn, false);
  assert.equal(d.stopDs4, true);   // fully stop the half-started ds4 BEFORE restoring llama
  assert.equal(d.ok, false);
  assert.equal(d.reason, 'ds4-spawn-failed');
});

test('ds4ActivationDecision: eviction succeeded and ds4 spawned → proceed exclusive', () => {
  const d = ds4ActivationDecision({ residentAfterEvict: false, reclaimOk: true, spawnOk: true });
  assert.equal(d.action, 'spawn');
  assert.equal(d.engine, 'ds4');
  assert.equal(d.spawn, true);
  assert.equal(d.stopDs4, false);
  assert.equal(d.ok, true);
  assert.equal(d.reason, 'ok');
});

test('ds4ActivationDecision: resident wins over spawnOk (never spawn on a wedged llama)', () => {
  // Even if a spawn probe were optimistic, a resident llama forces abort-stay-exclusive.
  const d = ds4ActivationDecision({ residentAfterEvict: true, reclaimOk: true, spawnOk: true });
  assert.equal(d.action, 'abort-stay-exclusive');
  assert.equal(d.engine, 'ds4');
  assert.equal(d.spawn, false);
});

// ── ds4RequestTarget during the ds4 load window ───────────────────────────────
// While ds4 is loading (currentEngine=ds4, gate held), a NON-ds4 request must never
// resolve to a local llama load — it offloads to a remote or is rejected. This is
// what keeps a competing 60GB llama model off the box during the ~1-2 min ds4 load.
test('ds4RequestTarget: non-ds4 request during load window never targets local llama', () => {
  const ds4Ids = ['deepseek-v4-flash'];
  // With a viable remote → offload.
  assert.equal(ds4RequestTarget({ requestedModel: 'gpt-oss-120b', ds4ModelIds: ds4Ids, hasViableRemote: true }).target, 'remote');
  // Without a viable remote → reject (never load locally).
  const rej = ds4RequestTarget({ requestedModel: 'gpt-oss-120b', ds4ModelIds: ds4Ids, hasViableRemote: false });
  assert.equal(rej.target, 'reject');
  // The only local target this function can EVER return is the ds4 engine itself.
  const local = ds4RequestTarget({ requestedModel: 'deepseek-v4-flash', ds4ModelIds: ds4Ids, hasViableRemote: false });
  assert.equal(local.target, 'local-ds4');
});

test('ds4RequestTarget: an EMPTY ds4ModelIds misroutes the ds4 model to llama', () => {
  // This is the shape of a real regression, recorded so the cause stays visible.
  //
  // ds4RequestTarget was correct and its precedence test passed. The fault was in
  // the CALLER: ds4ModelIds came from ds4ModelIdsForPreset(currentPreset), and
  // restartLlamaServer() sets currentPreset = null when it starts router mode.
  // Once a llama server could be admitted beside DS4, that null arrived while
  // DS4 was still serving, so the id list was empty, the ds4 model matched
  // nothing, and every DS4 request was handed to the co-resident llama — which
  // answered "model not found" for an 87 GB model it had never loaded.
  //
  // The lesson the assertion encodes: with no ids to match, this function
  // CANNOT protect the ds4 route. The caller must pass ids owned by DS4, not
  // ids read from mutable llama state.
  const r = ds4RequestTarget({
    requestedModel: 'DeepSeek-V4-Flash.gguf', ds4ModelIds: [], llamaRunning: true,
  });
  assert.equal(r.target, 'local-llama', 'empty ids cannot match, so the ds4 model is misrouted');
});

test('ds4InFlightCount counts only requests being served by ds4', () => {
  assert.equal(ds4InFlightCount([]), 0);
  assert.equal(ds4InFlightCount(), 0);
  assert.equal(ds4InFlightCount([{ backend: 'ds4' }, { backend: 'local' }, { backend: 'ds4' }]), 2);
  assert.equal(ds4InFlightCount([{ backend: 'local' }, null, undefined]), 0);
});

test('ds4EvictionReadiness evicts immediately when ds4 is idle', () => {
  const r = ds4EvictionReadiness({ inFlight: 0, waitedMs: 0, maxWaitMs: 300000 });
  assert.equal(r.evict, true);
});

test('ds4EvictionReadiness waits while ds4 is answering', () => {
  // The case this exists for: a competing request evicted DS4 87s into a long
  // prefill, and the caller got "ds4-server request failed: fetch failed".
  const r = ds4EvictionReadiness({ inFlight: 1, waitedMs: 87000, maxWaitMs: 300000 });
  assert.equal(r.evict, false);
  assert.match(r.reason, /waiting for 1 in-flight/);
});

test('ds4EvictionReadiness gives up at the deadline so the box is not pinned', () => {
  // A wedged ds4 request must not starve the model waiting for its memory.
  const r = ds4EvictionReadiness({ inFlight: 2, waitedMs: 300000, maxWaitMs: 300000 });
  assert.equal(r.evict, true);
  assert.match(r.reason, /evicting anyway/);
});

test('ds4EvictionPlan co-resides whenever the model actually fits', () => {
  const r = ds4EvictionPlan({ fits: true, hasViableRemote: false, ds4IdleMs: 0 });
  assert.equal(r.action, 'co-reside');
});

test('ds4EvictionPlan offloads rather than evicting a recently-used DS4', () => {
  // The case this exists for: a low-priority default-small request, itself
  // already an offload from another node, threw away an 87 GB resident engine.
  const r = ds4EvictionPlan({
    fits: false, hasViableRemote: true, ds4IdleMs: 30_000, idleEvictAfterMs: 600_000,
  });
  assert.equal(r.action, 'offload');
});

test('ds4EvictionPlan evicts once DS4 has been idle long enough', () => {
  // Idle long enough that nobody is likely to miss it; a reload is then an
  // acceptable cost and keeping it resident just wastes the memory.
  const r = ds4EvictionPlan({
    fits: false, hasViableRemote: true, ds4IdleMs: 900_000, idleEvictAfterMs: 600_000,
  });
  assert.equal(r.action, 'evict');
});

test('ds4EvictionPlan evicts as a last resort when nothing else can serve it', () => {
  const r = ds4EvictionPlan({
    fits: false, hasViableRemote: false, ds4IdleMs: 0, requestPriority: 'interactive',
  });
  assert.equal(r.action, 'evict');
});

test('ds4EvictionPlan defers background work instead of evicting', () => {
  // 'offload' would be incoherent with no remote to offload to; background work
  // is deferrable by definition and must not cost an interactive caller a reload.
  const r = ds4EvictionPlan({
    fits: false, hasViableRemote: false, ds4IdleMs: 0, requestPriority: 'background',
  });
  assert.equal(r.action, 'defer');
});

test('ds4SwapRetryDecision re-serves a request our own swap killed', () => {
  // The observed failure: a request 300s into its work died with
  // "ds4-server request failed: fetch failed" because the drain deadline
  // expired and we stopped ds4-server underneath it.
  const r = ds4SwapRetryDecision({ swapOccurred: true, attempt: 0, maxRetries: 2 });
  assert.equal(r.retry, true);
});

test('ds4SwapRetryDecision does NOT retry a genuine backend fault', () => {
  // Retrying a broken model forever would turn one bad request into a loop.
  const r = ds4SwapRetryDecision({ swapOccurred: false, attempt: 0, maxRetries: 2 });
  assert.equal(r.retry, false);
  assert.match(r.reason, /not caused by an engine swap/);
});

test('ds4SwapRetryDecision cannot retry once bytes are on the wire', () => {
  const r = ds4SwapRetryDecision({ swapOccurred: true, attempt: 0, maxRetries: 2, bodyCommitted: true });
  assert.equal(r.retry, false);
  assert.match(r.reason, /already committed/);
});

test('ds4SwapRetryDecision gives up after the retry budget', () => {
  // A box swapping repeatedly must not trap a request in an endless re-serve.
  const r = ds4SwapRetryDecision({ swapOccurred: true, attempt: 2, maxRetries: 2 });
  assert.equal(r.retry, false);
  assert.match(r.reason, /giving up/);
});

test('ds4EvictionPlan will not evict DS4 for work relayed from another node', () => {
  // A default-small request that Frostburn already offloaded to us should not
  // cost this box an 87 GB reload: Frostburn had alternatives and picked us.
  const r = ds4EvictionPlan({
    fits: false, hasViableRemote: false, ds4IdleMs: 60_000,
    idleEvictAfterMs: 600_000, relayed: true,
  });
  assert.notEqual(r.action, 'evict');
  assert.match(r.reason, /relayed/);
});

test('ds4EvictionPlan still evicts an idle DS4 even for relayed work', () => {
  const r = ds4EvictionPlan({
    fits: false, hasViableRemote: false, ds4IdleMs: 900_000,
    idleEvictAfterMs: 600_000, relayed: true,
  });
  assert.equal(r.action, 'evict');
});

test('readRelayState reads hops and origin, defaulting to not-relayed', () => {
  assert.deepEqual(readRelayState({}), { relayed: false, hops: 0, origin: null });
  const r = readRelayState({ 'x-llama-manager-hops': '1', 'x-llama-manager-origin': 'frostburn' });
  assert.equal(r.relayed, true);
  assert.equal(r.hops, 1);
  assert.equal(r.origin, 'frostburn');
});

test('relayHeadersFor increments hops and preserves the original origin', () => {
  const first = relayHeadersFor({ hops: 0, origin: null }, 'frostburn');
  assert.equal(first['x-llama-manager-hops'], '1');
  assert.equal(first['x-llama-manager-origin'], 'frostburn');
  const second = relayHeadersFor({ hops: 1, origin: 'frostburn' }, 'drakemore');
  assert.equal(second['x-llama-manager-hops'], '2');
  assert.equal(second['x-llama-manager-origin'], 'frostburn', 'origin must survive the hop');
});

test('mayRelayOnward stops a request looping between nodes', () => {
  assert.equal(mayRelayOnward({ hops: 0 }, 2).allowed, true);
  assert.equal(mayRelayOnward({ hops: 2 }, 2).allowed, false);
  assert.match(mayRelayOnward({ hops: 2 }, 2).reason, /loop/);
});

// ── Strata generalization ────────────────────────────────────────────────────
test('ds4ModelMatches: default stays substring-tolerant, exact:true is exact-only (normalized)', () => {
  assert.equal(ds4ModelMatches('deepseek', ['deepseek-v4-flash']), true);
  assert.equal(ds4ModelMatches('deepseek', ['deepseek-v4-flash'], { exact: true }), false);
  assert.equal(ds4ModelMatches('Qwen3.8-Flash', ['qwen38flash'], { exact: true }), true);
  assert.equal(ds4ModelMatches('qwen38', ['qwen38flash'], { exact: true }), false);
  assert.equal(ds4ModelMatches('', ['x'], { exact: true }), false);
});

test('ds4RequestTarget: exactIds passes through to matching', () => {
  const base = { requestedModel: 'qwen', ds4ModelIds: ['qwen38flash'], hasViableRemote: true };
  assert.equal(ds4RequestTarget(base).target, 'local-ds4');
  assert.equal(ds4RequestTarget({ ...base, exactIds: true }).target, 'remote');
  assert.equal(ds4RequestTarget({ ...base, requestedModel: 'Qwen3.8-Flash', exactIds: true }).target, 'local-ds4');
});

test('ds4InFlightCount: backend argument selects which engine is counted', () => {
  const reqs = [{ backend: 'ds4' }, { backend: 'strata' }, { backend: 'strata' }, { backend: 'local' }, null];
  assert.equal(ds4InFlightCount(reqs), 1);
  assert.equal(ds4InFlightCount(reqs, 'strata'), 2);
  assert.equal(ds4InFlightCount(reqs, 'ds4'), 1);
});

test('ds4Exclusive503Body: engine label appears in the message, type/code stay exclusive_ds4_mode', () => {
  const b = ds4Exclusive503Body('gpt-x', 'qwen38', 'Strata');
  assert.match(b.error.message, /Strata/);
  assert.equal(b.error.type, 'exclusive_ds4_mode');
  assert.equal(b.error.code, 'exclusive_ds4_mode');
  assert.match(ds4Exclusive503Body('gpt-x', 'deepseek').error.message, /DS4/);
});

test('exclusiveUnavailable503Body: OpenAI-style 503 body naming the engine and model', () => {
  const b = excNs.exclusiveUnavailable503Body('Strata', 'qwen38', 'exhausted');
  assert.equal(typeof b.error.message, 'string');
  assert.match(b.error.message, /Strata/);
  assert.match(b.error.message, /qwen38/);
  assert.equal(typeof b.error.type, 'string');
  assert.equal(typeof b.error.code, 'string');
});

test('ds4EvictionPlan swaps on demand for an alias the operator pointed at a llama model', () => {
  // drakemore 2026-12-11: default-medium -> Qwen4 must replace a busy Strata, even for
  // work Frostburn relayed and even when another node could serve it.
  const r = ds4EvictionPlan({ fits: false, hasViableRemote: true, ds4IdleMs: 0, relayed: true, swapOnDemand: true });
  assert.equal(r.action, 'evict');
  assert.match(r.reason, /on demand/);
});

test('ds4EvictionPlan never swaps on demand for background work', () => {
  const r = ds4EvictionPlan({ fits: false, hasViableRemote: false, ds4IdleMs: 0, swapOnDemand: true, requestPriority: 'background' });
  assert.equal(r.action, 'defer');
});

test('ds4EvictionPlan still co-resides before swapping on demand', () => {
  assert.equal(ds4EvictionPlan({ fits: true, swapOnDemand: true }).action, 'co-reside');
});
