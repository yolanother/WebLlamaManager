// Llama Manager — on-demand context ladder planner.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// Pure decision logic for growing a router child's context window only when a
// request needs it: a model serves at its configured base window and steps up
// through 256k, 512k and 1M rungs when a request's prompt plus output reservation
// cannot fit. Requests reserve tokens against a shared KV cache with 10% headroom,
// so concurrent long generations wait instead of filling the cache (a full KV is
// what crashed the Qwen4 MTP draft decoder on 2026-12-11). No I/O lives here; the
// server owns reloads, memory checks and the reservation bookkeeping.

/** Rungs above the base window; Qwen4-35B-A3B's GGUF is trained to 1,048,576. */
export const CONTEXT_LADDER_RUNGS = Object.freeze([262144, 524288, 1048576]);

/** Output reservation when a request names no max-output field (the engine default is unbounded). */
export const DEFAULT_OUTPUT_RESERVATION = 8192;

/** Flat token charge for one base64/data-URL media string, instead of its byte length. */
const MEDIA_TOKEN_ESTIMATE = 1500;

/** Characters per token for the prompt estimate; matches the server's existing heuristic. */
const CHARS_PER_TOKEN = 4;

/**
 * Build the ladder for a model whose configured window is `base`.
 * @param {number} base The window the model serves at when idle.
 * @returns {number[]} Ascending windows, starting at `base`.
 */
export function ladderRungs(base) {
  return [base, ...CONTEXT_LADDER_RUNGS.filter((r) => r > base)];
}

/**
 * Estimate how many KV tokens a request can occupy.
 *
 * The prompt is charged by the serialized body length (system prompt, tools and every
 * message all count, and JSON punctuation errs on the safe side). Media payloads are
 * charged a flat estimate because their encoded size says nothing about their tokens.
 * The output is whatever the request reserves: OpenAI `max_tokens` /
 * `max_completion_tokens`, Responses `max_output_tokens`, else a default reservation.
 *
 * @param {object} body Chat, Responses or Anthropic Messages request body.
 * @returns {{promptTokens:number, outputTokens:number, total:number}} Token estimate.
 */
export function estimateRequestDemand(body) {
  let media = 0;
  // Media is a data: URL (OpenAI image_url / file) or a `data` field (Anthropic image
  // source, OpenAI input_audio). Sniffing for base64 characters would also catch prose.
  const json = JSON.stringify(body ?? {}, (key, value) => {
    if (typeof value === 'string' && value.length > 4096 && (key === 'data' || value.startsWith('data:'))) {
      media += 1;
      return '';
    }
    return value;
  });
  const promptTokens = Math.ceil(json.length / CHARS_PER_TOKEN) + media * MEDIA_TOKEN_ESTIMATE;
  const requested = [body?.max_tokens, body?.max_completion_tokens, body?.max_output_tokens]
    .find((v) => Number.isSafeInteger(v) && v > 0);
  const outputTokens = requested ?? DEFAULT_OUTPUT_RESERVATION;
  return { promptTokens, outputTokens, total: promptTokens + outputTokens };
}

/**
 * Decide how to admit a request against a model's shared KV window.
 *
 * - fits beside in-flight work        -> serve
 * - fits alone in the current window  -> wait (a step-up would have to drain anyway)
 * - needs more than the current window-> step to the smallest affordable rung that fits
 * - no affordable rung fits           -> clamp the reservation to the whole current
 *                                        window, so it runs alone
 *
 * @param {{rungs:number[], currentCtx:number, reservedTokens:number, demand:number,
 *   canAfford:(ctx:number)=>boolean, headroomFrac?:number}} params Ladder, current
 *   window, tokens reserved by in-flight requests, this request's demand, a memory
 *   check for a candidate window, and the fraction of each window kept free.
 * @returns {{action:'serve'|'wait'|'step', ctx?:number, demand:number}} The decision and
 *   the reservation (possibly clamped) the caller must hold while the request runs.
 */
export function planContextAdmission({ rungs, currentCtx, reservedTokens, demand, canAfford, headroomFrac = 0.1 }) {
  const usable = (ctx) => Math.floor(ctx * (1 - headroomFrac));
  if (demand <= usable(currentCtx)) {
    return { action: reservedTokens + demand <= usable(currentCtx) ? 'serve' : 'wait', demand };
  }
  const ctx = rungs.find((r) => r > currentCtx && demand <= usable(r) && canAfford(r));
  if (ctx) return { action: 'step', ctx, demand };
  const clamped = usable(currentCtx);
  return { action: reservedTokens === 0 ? 'serve' : 'wait', demand: clamped };
}
