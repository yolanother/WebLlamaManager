// Llama Manager — source contract: /v1/messages cancels local generation on client abort.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// On 2026-12-11 headless `claude -p` calls (Anthropic Messages) kept generating in the
// local engine for minutes after their clients aborted, holding KV and slots until the
// memory guard unloaded the model. This pins that handleMessages' local path threads an
// abort signal into its queue slot and every upstream fetch. Reads server.js as text
// because importing it boots a real server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./server.js', import.meta.url), 'utf8');
const start = source.indexOf('async function handleMessages(req, res)');
const body = source.slice(start, source.indexOf('\nasync function ', start + 10));

test('handleMessages aborts when the client disconnects', () => {
  assert.match(body, /res\.once\('close', abortRequest\)/);
});

test('every local /v1/messages fetch carries the abort signal', () => {
  const localFetches = body.split('fetchWithRetry(`http://localhost:${LLAMA_PORT}/v1/messages`').slice(1);
  assert.ok(localFetches.length >= 2, 'expected the initial fetch and the load-failure retry');
  for (const call of localFetches) {
    assert.match(call.slice(0, 400), /label: 'messages', model: proxyBody\.model, signal: requestAbort\.signal/);
  }
});

test('the local queue slot is cancelled with the request', () => {
  assert.match(body, /endpoint: 'messages', activeReqId: null, priority: requestPolicy\.priority, signal: requestAbort\.signal/);
});
