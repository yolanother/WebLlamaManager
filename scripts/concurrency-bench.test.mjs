// Llama Manager — tests for the concurrency bench's result summary.
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Pins how scripts/concurrency-bench.mjs turns per-stream timings into the
// capacity numbers the Qwen4 evaluation reports: aggregate decode throughput is
// generated tokens over the window in which decoding actually ran (first token of
// the earliest stream to the last stream's end), not over wall time including
// prefill, so N slots and N processes are compared on the same footing.
// Run: node --test scripts/concurrency-bench.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from './concurrency-bench.mjs';

test('aggregate throughput spans first token to last end; per-stream uses engine decode rate', () => {
  const s = summarize([
    { startMs: 0, firstTokenMs: 1000, endMs: 3000, tokens: 100, decodeTps: 50 },
    { startMs: 0, firstTokenMs: 2000, endMs: 5000, tokens: 100, decodeTps: 40 },
  ]);
  assert.equal(s.streams, 2);
  assert.equal(s.aggregateTps, 50); // 200 tokens over 4 s (1000 -> 5000)
  assert.equal(s.perStreamTpsMin, 40);
  assert.equal(s.perStreamTpsMedian, 40); // nearest-rank, lower middle
  assert.equal(s.ttftMaxMs, 2000);
  assert.equal(s.failed, 0);
});

test('failed streams are counted and excluded from the rates', () => {
  const s = summarize([
    { startMs: 0, firstTokenMs: 500, endMs: 1500, tokens: 10, decodeTps: 10 },
    { startMs: 0, error: 'HTTP 503' },
  ]);
  assert.equal(s.streams, 2);
  assert.equal(s.failed, 1);
  assert.equal(s.aggregateTps, 10);
});
