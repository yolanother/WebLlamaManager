#!/usr/bin/env node
// Llama Manager — concurrent-stream throughput bench for llama-server engines.
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Fires N simultaneous streaming /v1/chat/completions requests and reports, per
// run, time-to-first-token, each stream's engine-measured decode rate, and the
// aggregate decode throughput of all streams together. Spreading the N streams
// round-robin over a comma-separated list of base URLs measures N separate engine
// processes; pointing all N at one URL measures one engine with N parallel slots —
// the two capacity modes the Qwen4 evaluation compares. Every stream decodes
// exactly max_tokens (ignore_eos) from a distinct prompt, so prompt-cache reuse and
// early stops cannot flatter a result. Node builtins only; prints one JSON line.
//
// Usage: node scripts/concurrency-bench.mjs <url[,url...]> <streams> [maxTokens=256] [model=bench]

/**
 * Nearest-rank median (lower middle for even counts).
 * @param {number[]} values Non-empty list.
 * @returns {number}
 */
function median(values) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.ceil(s.length / 2) - 1];
}

/**
 * Reduce per-stream timings to the run's capacity numbers.
 *
 * Aggregate throughput divides all generated tokens by the window in which
 * decoding ran (earliest first token to latest end), so slow prefill under load
 * shows up in TTFT rather than diluting the decode rate.
 *
 * @param {Array<{startMs:number, firstTokenMs?:number, endMs?:number, tokens?:number,
 *   decodeTps?:number, error?:string}>} results One entry per stream; `error` marks a failure.
 * @returns {{streams:number, failed:number, aggregateTps:number, perStreamTpsMin:number,
 *   perStreamTpsMedian:number, ttftMedianMs:number, ttftMaxMs:number}} Rates rounded to 0.1;
 *   zeros when every stream failed.
 */
export function summarize(results) {
  const ok = results.filter((r) => !r.error);
  const round = (n) => Math.round(n * 10) / 10;
  if (ok.length === 0) {
    return { streams: results.length, failed: results.length, aggregateTps: 0,
      perStreamTpsMin: 0, perStreamTpsMedian: 0, ttftMedianMs: 0, ttftMaxMs: 0 };
  }
  const windowMs = Math.max(...ok.map((r) => r.endMs)) - Math.min(...ok.map((r) => r.firstTokenMs));
  const tokens = ok.reduce((sum, r) => sum + r.tokens, 0);
  const ttfts = ok.map((r) => r.firstTokenMs - r.startMs);
  return {
    streams: results.length,
    failed: results.length - ok.length,
    aggregateTps: round(tokens / (windowMs / 1000)),
    perStreamTpsMin: round(Math.min(...ok.map((r) => r.decodeTps))),
    perStreamTpsMedian: round(median(ok.map((r) => r.decodeTps))),
    ttftMedianMs: Math.round(median(ttfts)),
    ttftMaxMs: Math.round(Math.max(...ttfts)),
  };
}

/**
 * Run one streaming completion and time it.
 * @param {string} base Engine base URL, e.g. http://127.0.0.1:5391.
 * @param {number} i Stream index; makes the prompt unique.
 * @param {number} maxTokens Tokens to decode (EOS ignored).
 * @param {string} model Model field to send.
 * @returns {Promise<object>} A summarize() input entry.
 */
async function runStream(base, i, maxTokens, model) {
  const startMs = performance.now();
  let firstTokenMs;
  let timings;
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model, stream: true, max_tokens: maxTokens, ignore_eos: true, temperature: 0.7,
        messages: [{ role: 'user', content: `Stream ${i}: write a long, detailed story about lighthouse keeper number ${i * 7919}.` }],
      }),
    });
    if (!res.ok) return { startMs, error: `HTTP ${res.status}` };
    let buf = '';
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
        const msg = JSON.parse(line.slice(5));
        const delta = msg.choices?.[0]?.delta ?? {};
        if (firstTokenMs === undefined && (delta.content || delta.reasoning_content)) firstTokenMs = performance.now();
        if (msg.timings) timings = msg.timings;
      }
    }
  } catch (err) {
    return { startMs, error: String(err.message ?? err) };
  }
  if (!timings || firstTokenMs === undefined) return { startMs, error: 'no tokens/timings' };
  return { startMs, firstTokenMs, endMs: performance.now(), tokens: timings.predicted_n, decodeTps: timings.predicted_per_second };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [urls, streamsArg, maxArg = '256', model = 'bench'] = process.argv.slice(2);
  if (!urls || !streamsArg) {
    console.error('usage: concurrency-bench.mjs <url[,url...]> <streams> [maxTokens] [model]');
    process.exit(2);
  }
  const bases = urls.split(',');
  const streams = Number(streamsArg);
  const results = await Promise.all(Array.from({ length: streams },
    (_, i) => runStream(bases[i % bases.length], i, Number(maxArg), model)));
  console.log(JSON.stringify({ engines: bases.length, maxTokens: Number(maxArg), ...summarize(results),
    errors: results.filter((r) => r.error).map((r) => r.error) }));
}
