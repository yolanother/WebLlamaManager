// Llama Manager — source contract: the context ladder is wired into every Qwen4 path.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// Pins that server.js (read as text, since importing it boots a real server) reserves
// ladder context in the shared local admission point and in duo worker steps, releases
// it with the queue slot, feeds the worker's preset ctx-size to the ladder as its base,
// and reloads one child through the router's preset re-read rather than a full restart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./server.js', import.meta.url), 'utf8');
const fn = (name) => {
  const start = source.search(new RegExp(`\\n(async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} not found`);
  return source.slice(start, source.indexOf('\n}\n', start));
};

test('acquireLocalSlot reserves ladder context before the queue and releases it with the slot', () => {
  const body = fn('acquireLocalSlot');
  const admit = body.indexOf('ctxLadder.admit(req?.body');
  assert.match(body, /{ background: priority === 'background' }/, 'background work never steps the window');
  assert.ok(admit > 0 && admit < body.indexOf('llamaQueue.acquire('), 'admit precedes queue acquire');
  assert.match(body, /model === DUO_WORKER_ID && currentMode === 'router'/);
  assert.match(body, /catch \(error\) \{\s*releaseCtx\(\);\s*throw error;/);
  assert.match(body, /llamaQueue\.release\(slotId\);\s*releaseCtx\(\);/);
});

test('duo worker steps reserve ladder context around their fetch', () => {
  const body = fn('duoChainStepRequest');
  assert.match(body, /ctxLadder\.admit\(\{ messages, max_tokens: maxTokens \}\)/);
  assert.match(body, /finally \{\s*releaseCtx\(\);/);
});

test('the preset writer feeds the ladder its base and applies a stepped-up window', () => {
  const body = fn('writeModelsPresetFile');
  assert.match(body, /ctxLadder\.setBase\(/);
  assert.match(body, /ladderCtxOverride > ctxLadder\.base/);
  assert.match(body, /lastPresetFileArgs = \[contextSize, \{ rpcEndpoint \}\]/);
});

test('a ladder step reloads only the changed child via the router preset re-read', () => {
  const body = fn('applyLadderContext');
  assert.match(body, /\/models\?reload=1/);
  assert.doesNotMatch(body, /restartLlamaServer/);
});

test('an operator alias naming a llama model swaps Strata out on demand; DS4 keeps the cautious rules', () => {
  const body = fn('ensureDs4ForModel');
  assert.match(body, /swapOnDemand = activeExclusive\(\)\?\.type === ENGINE_TYPES\.STRATA && Boolean\(config\.aliases\?\.\[rawModel\]\)/);
  assert.match(body, /relayed: !!relay\?\.relayed,\s*swapOnDemand,/);
  assert.match(body, /plan\.action !== 'evict' \|\| !\(isAliasRequest \|\| swapOnDemand\)/);
});
