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
  // Own property only: a model named 'constructor' must not count as an alias and evict Strata.
  assert.match(body, /swapOnDemand = activeExclusive\(\)\?\.type === ENGINE_TYPES\.STRATA\s*&& Object\.hasOwn\(config\.aliases \|\| \{\}, rawModel\) && Array\.isArray\(config\.aliases\[rawModel\]\?\.targets\)/);
  assert.match(body, /&& Boolean\(bestLocalModelMatch\(resolvedModel\)\)/, 'only for a real local model');
  assert.match(body, /relayed: !!relay\?\.relayed,\s*swapOnDemand,/);
  assert.match(body, /plan\.action !== 'evict' \|\| !\(isAliasRequest \|\| swapOnDemand\)/);
});

test('routing keeps the ladder model local-first and overflows only on the ladder\'s say-so', () => {
  const body = fn('resolveBackendRoute');
  assert.match(body, /const ladderRoute = requestedModel === DUO_WORKER_ID && currentMode === 'router' && ctxLadder\.base > 0;/);
  assert.match(body, /if \(ladderRoute && hasViableRemote && ctxLadder\.needsOverflow\(body\)\) \{\s*shouldOffload = true;/);
  assert.match(body, /if \(!ladderRoute && alias && hasViableRemote && alias\.warm\.length > 0/, 'cold local Qwen4 does not bounce to a peer');
  assert.match(body, /\(!ladderRoute \|\| guardDispatchPaused \|\| guardMemPaused\) && pref\.tryRemoteFirst/, 'preferLocal:false does not apply, pauses still do');
});

test('ladder steps keep a real margin, wait out memory pressure, and may swap Strata out first', () => {
  const check = fn('ladderStepCheck');
  assert.match(check, /config\.guard\?\.ctxLadderMarginGb \?\? 8/, 'default margin 8 GiB above the shed line');
  assert.match(check, /guardMemState !== 'normal'/, 'no step while the memory guard is in watch or shed');
  assert.match(check, /activeExclusive\(\)\?\.type === ENGINE_TYPES\.STRATA/, 'only Strata counts as reclaimable');
  assert.match(check, /runtime\(\)\?\.hipFootprint/, 'reclaim uses the measured footprint');
  assert.match(check, /Math\.min\(hip\.measuredBytes \|\| Infinity, hip\.estimatedBytes \|\| Infinity\)/, 'the conservative of measured and estimated, so a borderline step never swaps Strata out for nothing');
  const apply = fn('applyLadderContext');
  assert.match(apply, /evictFirst[\s\S]*\.deactivate\(\)/, 'Strata is swapped out before the reload');
  assert.match(apply, /reclaim: false/, 're-checks real memory after the swap');
});
