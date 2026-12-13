// Llama Manager — source contract: unknown claude-* model names get a resident stand-in.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// Pins that server.js (read as text, since importing it boots a real server) resolves
// every request model through claudeStandIn when the name is not a live alias, so Claude
// Code's built-in claude-* side requests (e.g. auto mode's safety checks) are served by a
// loaded local model, preferring default-medium's, instead of failing with model not found.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('./server.js', import.meta.url), 'utf8');

test('resolveRequestModel falls back to a resident claude stand-in only when no alias matched', () => {
  const start = source.indexOf('\nfunction resolveRequestModel(');
  assert.ok(start >= 0, 'resolveRequestModel not found');
  const body = source.slice(start, source.indexOf('\n}\n', start));
  assert.match(body, /claudeStandIn\(rawModel, \{/, 'claude-* names go through the stand-in picker');
  assert.match(body, /known: localModelNames\(\)/, 'a real local claude-* model is never replaced');
  assert.match(body, /resolveAliasRouting\('default-medium'\)\?\.localTarget/, 'default-medium is preferred');
  assert.match(body, /residentModels/, 'loaded models win so nothing new loads');
  assert.ok(body.indexOf('claudeStandIn(') > body.indexOf('resolveAliasRouting(rawModel)'), 'aliases resolve first');
});
