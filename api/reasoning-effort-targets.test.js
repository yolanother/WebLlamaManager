// Llama Manager — tests for alias-aware reasoning-effort target matching.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// The bug these pin: reasoning bounds are keyed by model family, callers ask by alias, and
// an alias name matches no family pattern — so `default-big` reached Qwen3.6-35B-A3B with
// no bound and spent its whole output budget reasoning. Pure input/output: no server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reasoningEffortMatchNames, qwen4Effort, qwen4ThinkingKwargs } from './reasoning-effort-targets.js';
import { modelPatternMatches } from './config-defaults.js';

/** The real Frostburn shape: `default-big` fronting the 35B, warm locally and on drakemore. */
const resolveBig = (name) =>
  name === 'default-big'
    ? {
        candidates: [
          { model: 'unsloth_Qwen3.6-35B-A3B-GGUF', host: 'local' },
          { model: 'unsloth_Qwen3.6-35B-A3B-GGUF', host: 'drakemore' },
        ],
      }
    : null;

test('an alias matches the family pattern of the model it resolves to', () => {
  const names = reasoningEffortMatchNames('default-big', resolveBig);
  // The exact production pattern from DEFAULT_MODEL_REASONING_EFFORT.
  assert.ok(
    names.some((n) => modelPatternMatches('*qwen3.6-35b*', n)),
    'default-big must match *qwen3.6-35b* via its resolved target',
  );
});

test('the requested name comes first and duplicates collapse', () => {
  assert.deepEqual(reasoningEffortMatchNames('default-big', resolveBig), [
    'default-big',
    'unsloth_Qwen3.6-35B-A3B-GGUF',
  ]);
});

test('a literal model id still matches with no alias routing', () => {
  const names = reasoningEffortMatchNames('unsloth_Qwen3.6-35B-A3B-GGUF', () => null);
  assert.deepEqual(names, ['unsloth_Qwen3.6-35B-A3B-GGUF']);
  assert.ok(names.some((n) => modelPatternMatches('*qwen3.6-35b*', n)));
});

test('an unrelated alias does not pick up another family bound', () => {
  const names = reasoningEffortMatchNames('default-small', (n) =>
    n === 'default-small' ? { candidates: [{ model: 'Qwen_Qwen3-8B-GGUF' }] } : null,
  );
  assert.equal(names.some((n) => modelPatternMatches('*qwen3.6-35b*', n)), false);
});

test('a throwing resolver degrades to the literal name', () => {
  const names = reasoningEffortMatchNames('default-big', () => {
    throw new Error('alias inventory unavailable');
  });
  assert.deepEqual(names, ['default-big']);
});

test('malformed candidates are ignored rather than thrown on', () => {
  const names = reasoningEffortMatchNames('a', () => ({
    candidates: [null, {}, { model: '' }, { model: 'real-model' }],
  }));
  assert.deepEqual(names, ['a', 'real-model']);
});

// Qwen4's chat template RAISES on any effort outside xhigh/high/low/off, so the OpenAI
// values clients send by default ('medium', 'minimal', 'none') would turn a request
// routed to Qwen4 into a template error. Measured against b13057's Qwen4-35B-A3B.jinja.
test('qwen4Effort maps OpenAI efforts onto Qwen4\'s scale only when Qwen4 serves the request', () => {
  const q4 = ['default-small', 'ggml-org_Qwen4-35B-A3B-GGUF'];
  assert.equal(qwen4Effort('medium', q4), 'high', "Qwen4's own default level");
  assert.equal(qwen4Effort('minimal', q4), 'off');
  assert.equal(qwen4Effort('none', q4), 'off');
  for (const native of ['xhigh', 'high', 'low', 'off']) assert.equal(qwen4Effort(native, q4), native);
  assert.equal(qwen4Effort('medium', ['unsloth_Qwen3.6-35B-A3B-GGUF']), 'medium', 'other families untouched');
});

test('qwen4ThinkingKwargs turns thinking off with effort off, because Qwen4 raises on the mix', () => {
  const q4 = ['default-medium', 'ggml-org_Qwen4-35B-A3B-GGUF'];
  assert.deepEqual(qwen4ThinkingKwargs({ reasoning_effort: 'off' }, q4), { reasoning_effort: 'off', enable_thinking: false });
  assert.deepEqual(qwen4ThinkingKwargs({ reasoning_effort: 'high' }, q4), { reasoning_effort: 'high' }, 'other levels untouched');
  assert.deepEqual(qwen4ThinkingKwargs({ reasoning_effort: 'off', enable_thinking: true }, q4),
    { reasoning_effort: 'off', enable_thinking: true }, "a caller's explicit choice is not overridden");
  assert.deepEqual(qwen4ThinkingKwargs({ reasoning_effort: 'off' }, ['unsloth_Qwen3.6-35B-A3B-GGUF']),
    { reasoning_effort: 'off' }, 'other families untouched');
  assert.equal(qwen4ThinkingKwargs(undefined, q4), undefined);
});
