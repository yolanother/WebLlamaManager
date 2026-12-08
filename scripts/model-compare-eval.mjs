#!/usr/bin/env node
// Llama Manager — small, auto-scored capability eval for comparing worker models.
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Runs a fixed set of worker-shaped cases against an OpenAI-compatible endpoint and
// prints one JSON line of pass rates: tool selection and arguments, restraint when no
// tool is needed, JSON-schema extraction, three Python coding tasks executed against
// assertions, and a three-step agent tool loop driven with scripted tool results.
// Each case runs `repeats` times in non-thinking mode (the duo worker's mode), so the
// result is a pass rate rather than one lucky sample. Built to decide whether
// Qwen4-35B-A3B should replace Qwen3.6-35B-A3B as the duo worker; any model works.
// Generated code runs in a throwaway temp dir under `python3 -I` with a timeout.
// Node builtins only.
//
// Usage: node scripts/model-compare-eval.mjs <base-url> [repeats=3] [model=eval]

import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Pull the code out of a model reply: the first fenced block if there is one,
 * otherwise the whole reply.
 * @param {string} text Model reply.
 * @returns {string} Code, trimmed.
 */
export function extractCode(text) {
  const m = /```[a-zA-Z0-9]*\n([\s\S]*?)```/.exec(text ?? '');
  return (m ? m[1] : text ?? '').trim();
}

/**
 * First tool call of an assistant message, with its arguments parsed.
 * @param {object} message Chat completion `message`.
 * @returns {{name:string, args:object|null}|null} null when the model called no tool;
 *   `args` is null when the arguments are not valid JSON.
 */
export function toolCall(message) {
  const fn = message?.tool_calls?.[0]?.function;
  if (!fn) return null;
  let args = null;
  try { args = JSON.parse(fn.arguments); } catch { /* scored as a failure by the case */ }
  return { name: fn.name, args };
}

const TOOLS = [
  { type: 'function', function: { name: 'get_weather', description: 'Current weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } },
  { type: 'function', function: { name: 'convert_currency', description: 'Convert an amount between ISO currency codes',
    parameters: { type: 'object', properties: { amount: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' } },
      required: ['amount', 'from', 'to'] } } },
  { type: 'function', function: { name: 'search_docs', description: 'Search internal documentation',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } },
];

const AGENT_TOOLS = [
  { type: 'function', function: { name: 'get_order', description: 'Look up an order; returns carrier and tracking number',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } } },
  { type: 'function', function: { name: 'get_eta', description: 'Delivery estimate for a carrier tracking number',
    parameters: { type: 'object', properties: { carrier: { type: 'string' }, tracking: { type: 'string' } },
      required: ['carrier', 'tracking'] } } },
];

/**
 * Run Python source plus its assertions; true when it exits 0 within 10 s.
 * @param {string} code Model-written function(s).
 * @param {string} asserts Assertion lines appended after the code.
 * @returns {boolean}
 */
function pythonPasses(code, asserts) {
  const dir = mkdtempSync(join(tmpdir(), 'eval-'));
  try {
    writeFileSync(join(dir, 'case.py'), `${code}\n\n${asserts}\n`);
    execFileSync('python3', ['-I', 'case.py'], { cwd: dir, timeout: 10_000, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CODE_ONLY = 'Reply with only one Python code block, no explanation.';

/** The cases: each sends one request (or a short loop) and returns pass/fail. */
const CASES = {
  'tool:weather': async (chat) => {
    const c = toolCall(await chat([{ role: 'user', content: 'What is the weather in Wellington right now?' }], { tools: TOOLS }));
    return c?.name === 'get_weather' && /wellington/i.test(c.args?.city ?? '');
  },
  'tool:choose': async (chat) => {
    const c = toolCall(await chat([{ role: 'user', content: 'Convert 250 New Zealand dollars to US dollars.' }], { tools: TOOLS }));
    return c?.name === 'convert_currency' && Number(c.args?.amount) === 250
      && /^nzd$/i.test(c.args?.from ?? '') && /^usd$/i.test(c.args?.to ?? '');
  },
  'tool:restraint': async (chat) => {
    const m = await chat([{ role: 'user', content: 'What is 17 + 25? Just the number.' }], { tools: TOOLS });
    return !m.tool_calls?.length && /\b42\b/.test(m.content ?? '');
  },
  'json:extract': async (chat) => {
    const schema = { type: 'object', additionalProperties: false, required: ['name', 'age', 'languages'],
      properties: { name: { type: 'string' }, age: { type: 'integer' }, languages: { type: 'array', items: { type: 'string' } } } };
    const m = await chat([{ role: 'user', content: 'Extract the person: "Aroha Ngata, 34, writes Rust and Go, and some Python on weekends."' }],
      { response_format: { type: 'json_schema', json_schema: { name: 'person', schema } } });
    try {
      const p = JSON.parse(m.content);
      const langs = (p.languages ?? []).map((l) => l.toLowerCase()).sort();
      return /aroha ngata/i.test(p.name) && p.age === 34 && langs.join() === 'go,python,rust';
    } catch { return false; }
  },
  'json:classify': async (chat) => {
    const schema = { type: 'object', additionalProperties: false, required: ['sentiment', 'urgent'],
      properties: { sentiment: { enum: ['positive', 'neutral', 'negative'] }, urgent: { type: 'boolean' } } };
    const m = await chat([{ role: 'user', content: 'Classify this ticket: "The invoice export has been broken since this morning and payroll runs at 3pm. Please help!"' }],
      { response_format: { type: 'json_schema', json_schema: { name: 'ticket', schema } } });
    try { const p = JSON.parse(m.content); return p.sentiment === 'negative' && p.urgent === true; } catch { return false; }
  },
  'code:intervals': async (chat) => {
    const m = await chat([{ role: 'user', content: `Write merge_intervals(intervals) that merges overlapping [start, end] integer intervals (touching ones merge too) and returns them sorted. ${CODE_ONLY}` }]);
    return pythonPasses(extractCode(m.content),
      'assert merge_intervals([[1,3],[2,6],[8,10],[15,18]]) == [[1,6],[8,10],[15,18]]\nassert merge_intervals([[1,4],[4,5]]) == [[1,5]]\nassert merge_intervals([]) == []\nassert merge_intervals([[5,7],[1,2]]) == [[1,2],[5,7]]');
  },
  'code:roman': async (chat) => {
    const m = await chat([{ role: 'user', content: `Write roman_to_int(s) converting a Roman numeral string (I..MMMCMXCIX) to an int. ${CODE_ONLY}` }]);
    return pythonPasses(extractCode(m.content),
      "assert roman_to_int('III') == 3\nassert roman_to_int('LVIII') == 58\nassert roman_to_int('MCMXCIV') == 1994\nassert roman_to_int('MMMCMXCIX') == 3999");
  },
  'code:lru': async (chat) => {
    const m = await chat([{ role: 'user', content: `Write a class LRUCache with __init__(self, capacity), get(self, key) returning -1 when missing, and put(self, key, value), evicting the least recently used key when over capacity. ${CODE_ONLY}` }]);
    return pythonPasses(extractCode(m.content),
      'c = LRUCache(2)\nc.put(1, 1); c.put(2, 2)\nassert c.get(1) == 1\nc.put(3, 3)\nassert c.get(2) == -1\nc.put(4, 4)\nassert c.get(1) == -1\nassert c.get(3) == 3 and c.get(4) == 4');
  },
  'agent:loop': async (chat) => {
    const msgs = [{ role: 'user', content: 'When will order 1042 arrive? Use the tools.' }];
    const results = {
      get_order: (a) => (String(a?.order_id).includes('1042') ? { carrier: 'NZ Post', tracking: 'NZ7731' } : { error: 'not found' }),
      get_eta: (a) => (/nz7731/i.test(a?.tracking ?? '') ? { eta: 'Thursday 11 December' } : { error: 'unknown tracking' }),
    };
    const seen = [];
    for (let turn = 0; turn < 5; turn++) {
      const m = await chat(msgs, { tools: AGENT_TOOLS });
      if (!m.tool_calls?.length) return seen.join() === 'get_order,get_eta' && /thursday/i.test(m.content ?? '');
      msgs.push({ role: 'assistant', content: m.content ?? '', tool_calls: m.tool_calls });
      for (const tc of m.tool_calls) {
        const c = toolCall({ tool_calls: [tc] });
        seen.push(c.name);
        msgs.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(results[c.name]?.(c.args) ?? { error: 'no such tool' }) });
      }
    }
    return false;
  },
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const [base, repeatsArg = '3', model = 'eval'] = process.argv.slice(2);
  if (!base) { console.error('usage: model-compare-eval.mjs <base-url> [repeats] [model]'); process.exit(2); }
  const chat = async (messages, extra = {}) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, max_tokens: 1500, temperature: 0.7, top_p: 0.8, top_k: 20,
        reasoning_effort: 'off', chat_template_kwargs: { enable_thinking: false }, ...extra }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()).choices[0].message;
  };
  const scores = {};
  for (const [name, run] of Object.entries(CASES)) {
    let pass = 0;
    for (let i = 0; i < Number(repeatsArg); i++) {
      try { if (await run(chat)) pass++; } catch { /* counted as a failure */ }
    }
    scores[name] = `${pass}/${repeatsArg}`;
  }
  const total = Object.values(scores).reduce((s, v) => s + Number(v.split('/')[0]), 0);
  console.log(JSON.stringify({ base, total: `${total}/${Object.keys(CASES).length * Number(repeatsArg)}`, scores }));
}
