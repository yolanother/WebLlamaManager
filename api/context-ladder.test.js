// Llama Manager — tests for the on-demand context ladder planner.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// Covers rung construction, request token-demand estimation, and the admission
// decision (serve / wait / step / clamp) that keeps a shared KV cache from filling.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT_LADDER_RUNGS, ladderRungs, estimateRequestDemand, planContextAdmission,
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
