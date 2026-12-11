// Llama Manager — tests for the on-demand context ladder planner.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// Covers rung construction, request token-demand estimation, and the admission
// decision (serve / wait / step / clamp) that keeps a shared KV cache from filling.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_LADDER_RUNGS, ContextLadder, LADDER_KV_FACTOR, MAX_OUTPUT_RESERVATION, ladderRungs, ladderStepAffordable, estimateRequestDemand, planContextAdmission,
} from './context-ladder.js';

const RUNGS = ladderRungs(65536);
const always = () => true;
const never = () => false;

test('ladderRungs starts at the configured base and climbs to 1M', () => {
  assert.deepEqual(CONTEXT_LADDER_RUNGS, [262144, 524288, 1048576]);
  assert.deepEqual(RUNGS, [65536, 262144, 524288, 1048576]);
  assert.deepEqual(ladderRungs(300000), [300000, 524288, 1048576]);
});

test('estimateRequestDemand reads every max-output field and defaults to 8192', () => {
  const prompt = 'x'.repeat(4000);
  assert.equal(estimateRequestDemand({ messages: [{ role: 'user', content: prompt }], max_tokens: 32000 }).outputTokens, 32000);
  assert.equal(estimateRequestDemand({ input: prompt, max_output_tokens: 500 }).outputTokens, 500);
  assert.equal(estimateRequestDemand({ messages: [], max_completion_tokens: 700 }).outputTokens, 700);
  const d = estimateRequestDemand({ messages: [{ role: 'user', content: prompt }] });
  assert.equal(d.outputTokens, 8192);
  assert.ok(d.promptTokens >= 1000 && d.promptTokens < 1100, `promptTokens ${d.promptTokens}`);
  assert.equal(d.total, d.promptTokens + d.outputTokens);
});

test('estimateRequestDemand counts system prompts and tools, not just messages', () => {
  const big = 'y'.repeat(40000);
  assert.ok(estimateRequestDemand({ system: big, messages: [] }).promptTokens >= 10000);
  assert.ok(estimateRequestDemand({ tools: [{ name: 't', description: big }], messages: [] }).promptTokens >= 10000);
});

test('estimateRequestDemand does not charge base64 media by its byte length', () => {
  const image = `data:image/png;base64,${'A'.repeat(2_000_000)}`;
  const d = estimateRequestDemand({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: image } }] }], max_tokens: 10 });
  assert.ok(d.promptTokens < 5000, `promptTokens ${d.promptTokens}`);
});

test('serves when the request fits beside in-flight work', () => {
  const p = planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 20000, demand: 30000, canAfford: always });
  assert.deepEqual(p, { action: 'serve', demand: 30000 });
});

test('waits (never steps) when the request fits alone but not beside in-flight work', () => {
  const p = planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 40000, demand: 30000, canAfford: always });
  assert.deepEqual(p, { action: 'wait', demand: 30000 });
});

test('keeps 10% headroom so the KV never fills (the MTP-draft crash guard)', () => {
  // 4 x 16k = 64k fits 65536 exactly but not the 58982-token usable window.
  const p = planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 48000, demand: 16000, canAfford: always });
  assert.equal(p.action, 'wait');
});

test('steps to the smallest affordable rung that fits the request alone', () => {
  assert.deepEqual(
    planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 0, demand: 70000, canAfford: always }),
    { action: 'step', ctx: 262144, demand: 70000 });
  assert.deepEqual(
    planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 0, demand: 300000, canAfford: always }),
    { action: 'step', ctx: 524288, demand: 300000 });
  assert.deepEqual(
    planContextAdmission({ rungs: RUNGS, currentCtx: 262144, reservedTokens: 0, demand: 900000, canAfford: always }),
    { action: 'step', ctx: 1048576, demand: 900000 });
});

test('skips rungs memory cannot afford', () => {
  const p = planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 0, demand: 70000, canAfford: (c) => c !== 262144 });
  assert.deepEqual(p, { action: 'step', ctx: 524288, demand: 70000 });
});

test('with no affordable rung, clamps to the current window and runs alone', () => {
  assert.deepEqual(
    planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 0, demand: 70000, canAfford: never }),
    { action: 'serve', demand: 58982 });
  assert.deepEqual(
    planContextAdmission({ rungs: RUNGS, currentCtx: 65536, reservedTokens: 100, demand: 70000, canAfford: never }),
    { action: 'wait', demand: 58982 });
  // Beyond the top rung: clamp at the top.
  assert.deepEqual(
    planContextAdmission({ rungs: RUNGS, currentCtx: 1048576, reservedTokens: 0, demand: 2_000_000, canAfford: always }),
    { action: 'serve', demand: 943718 });
});

// ---- ContextLadder: the stateful coordinator around planContextAdmission ----

const body = (maxTokens, chars = 400) => ({ messages: [{ role: 'user', content: 'x'.repeat(chars) }], max_tokens: maxTokens });
const tick = () => new Promise((r) => setImmediate(r));

function ladderFixture(overrides = {}) {
  const applied = [];
  const ladder = new ContextLadder({
    applyContext: async (ctx) => { applied.push(ctx); },
    canAfford: () => true,
    idleStepDownMs: 60_000,
    log: () => {},
    ...overrides,
  });
  ladder.setBase(65536);
  return { ladder, applied };
}

test('ContextLadder is a no-op until a base window is known', async () => {
  const ladder = new ContextLadder({ applyContext: async () => { throw new Error('no'); }, canAfford: () => true });
  const release = await ladder.admit(body(10_000_000));
  release();
  assert.equal(ladder.ctx, 0);
});

test('ContextLadder admits requests that fit side by side', async () => {
  const { ladder, applied } = ladderFixture();
  const a = await ladder.admit(body(20000));
  const b = await ladder.admit(body(20000));
  assert.ok(ladder.reserved > 40000);
  a(); b(); a();
  assert.equal(ladder.reserved, 0, 'release is idempotent');
  assert.deepEqual(applied, []);
});

test('ContextLadder holds a request that only fits once in-flight work releases', async () => {
  const { ladder } = ladderFixture();
  const a = await ladder.admit(body(32000));
  let admitted = false;
  const pending = ladder.admit(body(32000)).then((r) => { admitted = true; return r; });
  await tick();
  assert.equal(admitted, false);
  a();
  (await pending)();
  assert.equal(admitted, true);
});

test('ContextLadder drains, steps up once, then serves the big request', async () => {
  const { ladder, applied } = ladderFixture();
  const small = await ladder.admit(body(1000));
  let admitted = false;
  const big = ladder.admit(body(32000, 160000)).then((r) => { admitted = true; return r; });
  await tick();
  assert.equal(admitted, false, 'must not reload under an in-flight request');
  assert.deepEqual(applied, []);
  small();
  (await big)();
  assert.deepEqual(applied, [262144]);
  assert.equal(ladder.ctx, 262144);
});

test('ContextLadder is FIFO: a later small request does not jump a waiting step', async () => {
  const { ladder, applied } = ladderFixture();
  const first = await ladder.admit(body(1000));
  const order = [];
  const big = ladder.admit(body(32000, 160000)).then((r) => { order.push('big'); return r; });
  const small = ladder.admit(body(10)).then((r) => { order.push('small'); return r; });
  await tick();
  assert.deepEqual(order, []);
  first();
  (await big)(); (await small)();
  assert.deepEqual(order, ['big', 'small']);
  assert.deepEqual(applied, [262144]);
});

test('ContextLadder abandons a waiting request when its client aborts', async () => {
  const { ladder } = ladderFixture();
  const a = await ladder.admit(body(50000));
  const controller = new AbortController();
  const waiting = ladder.admit(body(50000), controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  a();
  (await ladder.admit(body(50000)))();
});

test('ContextLadder steps back to the base window after an idle period', async () => {
  const { ladder, applied } = ladderFixture({ idleStepDownMs: 20 });
  (await ladder.admit(body(32000, 160000)))();
  assert.deepEqual(applied, [262144]);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(applied, [262144, 65536]);
  assert.equal(ladder.ctx, 65536);
});

test('ContextLadder keeps the window and propagates a failed reload', async () => {
  let fail = true;
  const { ladder } = ladderFixture({ applyContext: async () => { if (fail) throw new Error('reload failed'); } });
  await assert.rejects(ladder.admit(body(32000, 160000)), /reload failed/);
  assert.equal(ladder.ctx, 65536);
  fail = false;
  (await ladder.admit(body(10)))();
});

test('ContextLadder passes the current and candidate window to canAfford', async () => {
  const seen = [];
  const { ladder } = ladderFixture({ canAfford: (from, to) => { seen.push([from, to]); return to !== 262144; } });
  (await ladder.admit(body(32000, 160000)))();
  assert.deepEqual(seen, [[65536, 262144], [65536, 524288]]);
  assert.equal(ladder.ctx, 524288);
});

test('ContextLadder does not let an absurd max_tokens take the window exclusively', async () => {
  // A 2M-token budget is charged at most MAX_OUTPUT_RESERVATION, so the request is admitted
  // beside in-flight work instead of clamping to the whole window and serialising everyone.
  const { ladder, applied } = ladderFixture({ canAfford: () => false });
  const other = await ladder.admit(body(1000));
  let admitted = false;
  const greedy = ladder.admit(body(2_000_000)).then((r) => { admitted = true; return r; });
  await tick();
  assert.equal(admitted, true, 'admitted beside in-flight work');
  assert.ok(ladder.reserved <= MAX_OUTPUT_RESERVATION + 2000, `reserved ${ladder.reserved}`);
  (await greedy)(); other();
  assert.deepEqual(applied, []);
});

test('ContextLadder never steps up for a huge max_tokens alone (Frostburn OOM 2026-12-11)', async () => {
  // A 7-token prompt asking for 600k output reloaded Qwen4 at 1M and, beside a release
  // build, drove MemAvailable to 4 GiB and the OOM-killer. Output budget counts up to
  // MAX_OUTPUT_RESERVATION toward a step; only a genuinely large prompt grows the window.
  const { ladder, applied } = ladderFixture();
  (await ladder.admit(body(600_000)))();
  assert.deepEqual(applied, []);
  assert.equal(estimateRequestDemand(body(600_000)).outputTokens, MAX_OUTPUT_RESERVATION);
});

test('ContextLadder still steps to 1M for a prompt that needs it', async () => {
  const { ladder, applied } = ladderFixture();
  (await ladder.admit(body(4096, 2_400_000)))(); // ~600k prompt tokens
  assert.deepEqual(applied, [1048576]);
});

test('ContextLadder never steps up for background work (podcasts must not cost interactive a reload)', async () => {
  const { ladder, applied } = ladderFixture();
  (await ladder.admit(body(32000, 160000), undefined, { background: true }))();
  assert.deepEqual(applied, []);
  assert.equal(ladder.ctx, 65536);
});

test('ladderStepAffordable charges the measured 2x KV and keeps the floor', () => {
  const GiB = 2 ** 30;
  const base = { fromCtx: 65536, perTokenBytes: 20480, availableBytes: 27 * GiB, floorBytes: 18 * GiB };
  const to256 = ladderStepAffordable({ ...base, toCtx: 262144 });
  assert.equal(to256.extraBytes, 7.5 * GiB);
  assert.equal(to256.afford, true);
  assert.equal(ladderStepAffordable({ ...base, toCtx: 524288 }).afford, false);
  assert.equal(LADDER_KV_FACTOR, 2);
});

test('needsOverflow: local when it fits or a step needs no drain, peer when it must wait or cannot fit', async () => {
  const { ladder } = ladderFixture();
  assert.equal(ladder.needsOverflow(body(1000)), false, 'fits now');
  assert.equal(ladder.needsOverflow(body(32000, 160000)), false, 'step with nothing in flight is local');
  const a = await ladder.admit(body(40000));
  assert.equal(ladder.needsOverflow(body(30000)), true, 'would wait for room');
  assert.equal(ladder.needsOverflow(body(32000, 160000)), true, 'step would drain in-flight work');
  a();
  const poor = ladderFixture({ canAfford: () => false }).ladder;
  assert.equal(poor.needsOverflow(body(32000, 160000)), true, 'no affordable rung holds it');
  const off = new ContextLadder({ applyContext: async () => {}, canAfford: () => true });
  assert.equal(off.needsOverflow(body(10_000_000)), false, 'disabled ladder never overflows');
});

test('needsOverflow: a queued admission means busy', async () => {
  const { ladder } = ladderFixture();
  const a = await ladder.admit(body(50000));
  const waiting = ladder.admit(body(50000));
  await tick();
  assert.equal(ladder.needsOverflow(body(10)), true);
  a(); (await waiting)();
  assert.equal(ladder.needsOverflow(body(10)), false);
});

test('ladderStepAffordable: a step that only fits once the exclusive engine is gone says evict first', () => {
  const GiB = 2 ** 30;
  // drakemore with Strata resident: 48 GiB available, 1M needs 37.5 GiB more, floor 24 GiB.
  const p = { fromCtx: 65536, toCtx: 1048576, perTokenBytes: 20480, availableBytes: 48 * GiB, floorBytes: 24 * GiB };
  assert.deepEqual(
    [ladderStepAffordable(p).afford, ladderStepAffordable(p).evictFirst], [false, false], 'nothing to reclaim');
  const withStrata = ladderStepAffordable({ ...p, reclaimableBytes: 70 * GiB });
  assert.equal(withStrata.afford, true);
  assert.equal(withStrata.evictFirst, true);
  const fitsAlready = ladderStepAffordable({ ...p, toCtx: 262144, reclaimableBytes: 70 * GiB });
  assert.equal(fitsAlready.evictFirst, false, 'never evict when the step fits beside it');
  assert.equal(ladderStepAffordable({ ...p, reclaimableBytes: 5 * GiB }).afford, false, 'reclaim too small');
});
