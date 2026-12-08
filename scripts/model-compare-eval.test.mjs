// Llama Manager — tests for the model comparison eval's scoring helpers.
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Pins the pure parts of scripts/model-compare-eval.mjs that decide pass/fail:
// pulling the code block out of a model reply, and judging a tool call. Scoring
// that silently drifts would make a Qwen4-vs-Qwen3.6 swap decision rest on noise.
// Run: node --test scripts/model-compare-eval.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractCode, toolCall } from './model-compare-eval.mjs';

test('extractCode prefers the fenced python block and falls back to the raw text', () => {
  assert.equal(extractCode('Here:\n```python\ndef f():\n    return 1\n```\nDone.'), 'def f():\n    return 1');
  assert.equal(extractCode('```\nx = 2\n```'), 'x = 2');
  assert.equal(extractCode('def g(): pass'), 'def g(): pass');
});

test('toolCall returns the first call with parsed arguments, or null', () => {
  const msg = { tool_calls: [{ function: { name: 'convert_currency', arguments: '{"amount":250,"from":"NZD","to":"USD"}' } }] };
  assert.deepEqual(toolCall(msg), { name: 'convert_currency', args: { amount: 250, from: 'NZD', to: 'USD' } });
  assert.equal(toolCall({ content: 'no tools' }), null);
  assert.deepEqual(toolCall({ tool_calls: [{ function: { name: 'x', arguments: 'not json' } }] }), { name: 'x', args: null });
});
