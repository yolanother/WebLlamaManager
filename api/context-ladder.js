// Llama Manager — on-demand context ladder planner.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// Pure decision logic for growing a router child's context window only when a
// request needs it: a model serves at its configured base window and steps up
// through 256k, 512k and 1M rungs when a request's prompt plus output reservation
// cannot fit. Requests reserve tokens against a shared KV cache with 10% headroom,
// so concurrent long generations wait instead of filling the cache (a full KV is
// what crashed the Qwen4 MTP draft decoder on 2026-12-11). planContextAdmission is the
// pure decision; ContextLadder holds the reservations, FIFO admission, drain-before-
// reload and idle step-down, with the reload and memory check injected by the server.

/** Rungs above the base window; Qwen4-35B-A3B's GGUF is trained to 1,048,576. */
export const CONTEXT_LADDER_RUNGS = Object.freeze([262144, 524288, 1048576]);

/** Output reservation when a request names no max-output field (the engine default is unbounded). */
export const DEFAULT_OUTPUT_RESERVATION = 8192;

/**
 * Most output budget a request is charged toward its window. At ~20-40 tok/s, 32k tokens
 * is 15-30 minutes of generation; a larger max_tokens is a ceiling, not a need, and must
 * not reload the model at 1M by itself (Frostburn OOM 2026-12-11).
 */
export const MAX_OUTPUT_RESERVATION = 32768;

/** Flat token charge for one base64/data-URL media string, instead of its byte length. */
const MEDIA_TOKEN_ESTIMATE = 1500;

/** Characters per token for the prompt estimate; matches the server's existing heuristic. */
const CHARS_PER_TOKEN = 4;

/**
 * Multiplier on the GGUF-derived KV bytes per token (kvFootprint) for what a window
 * really costs. Measured on Frostburn 2026-12-11: Qwen4-35B-A3B loads at 36.7 GiB with a
 * 65,536 window and 45.2 GiB at 262,144, i.e. ~39.7 KiB per extra token against
 * kvFootprint's 20 KiB. The QSA indexer cache and the MTP draft's KV make up the rest.
 */
export const LADDER_KV_FACTOR = 2;

/**
 * Whether memory can hold a bigger window without dropping below the floor.
 * @param {{fromCtx:number, toCtx:number, perTokenBytes:number, availableBytes:number,
 *   floorBytes:number}} p Current and candidate window, kvFootprint bytes per token,
 *   MemAvailable now, and the minimum MemAvailable to leave.
 *   `reclaimableBytes` (optional): memory an exclusive engine (Strata) would free if it
 *   were swapped out; a step that only fits after that is affordable with `evictFirst`.
 * @returns {{afford:boolean, evictFirst:boolean, extraBytes:number}} The verdict, whether
 *   the exclusive engine must go first, and the extra bytes charged.
 */
export function ladderStepAffordable({ fromCtx, toCtx, perTokenBytes, availableBytes, floorBytes, reclaimableBytes = 0 }) {
  const extraBytes = (toCtx - fromCtx) * perTokenBytes * LADDER_KV_FACTOR;
  if (availableBytes - extraBytes >= floorBytes) return { afford: true, evictFirst: false, extraBytes };
  const evictFirst = reclaimableBytes > 0 && availableBytes + reclaimableBytes - extraBytes >= floorBytes;
  return { afford: evictFirst, evictFirst, extraBytes };
}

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
  const outputTokens = Math.min(requested ?? DEFAULT_OUTPUT_RESERVATION, MAX_OUTPUT_RESERVATION);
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

/**
 * Stateful coordinator for one model's context ladder.
 *
 * Admissions are FIFO (a promise chain): a request waiting for room or for a step-up
 * blocks later arrivals, so a big request cannot be starved by a stream of small ones.
 * ponytail: one global FIFO per model; a small request that would fit waits behind a big
 * one. Add per-class lanes if that latency ever matters.
 * A step-up drains every in-flight reservation first, because reloading the child kills
 * whatever it is generating. After `idleStepDownMs` with nothing reserved, the window
 * returns to the base so the extra KV is given back.
 */
export class ContextLadder {
  #apply;
  #canAfford;
  #idleMs;
  #log;
  #chain = Promise.resolve();
  #listeners = new Set();
  #idleTimer = null;
  #pending = 0;
  /** The model's configured (idle) window; 0 disables the ladder. */
  base = 0;
  /** The window the child is serving (or will serve on its next spawn). */
  ctx = 0;
  /** Tokens reserved by admitted, unfinished requests. */
  reserved = 0;

  /**
   * @param {{applyContext:(ctx:number)=>Promise<void>, canAfford:(fromCtx:number, toCtx:number)=>boolean,
   *   idleStepDownMs?:number, log?:(msg:string)=>void}} deps Reloads the child at a new window,
   *   checks memory for a candidate window, idle delay before stepping down, and a logger.
   */
  constructor({ applyContext, canAfford, idleStepDownMs = 10 * 60_000, log = () => {} }) {
    this.#apply = applyContext;
    this.#canAfford = canAfford;
    this.#idleMs = idleStepDownMs;
    this.#log = log;
  }

  /**
   * Record the model's configured window. A non-positive value disables the ladder
   * (for example when the router's CLI context overrides every preset).
   * @param {number} base The configured window.
   */
  setBase(base) {
    this.base = Number.isSafeInteger(base) && base > 0 ? base : 0;
    if (!this.base) this.ctx = 0;
    else if (this.ctx < this.base) this.ctx = this.base;
  }

  /**
   * Wait until a request may run, stepping the window up when it needs more room.
   * @param {object} body The request body (chat, Responses or Messages).
   * @param {AbortSignal} [signal] Abandons the wait when the client goes away.
   * @param {{background?:boolean}} [options] Background work (podcasts) never steps the
   *   window up: a reload stalls every interactive caller for low-priority work.
   * @returns {Promise<() => void>} Idempotent release for the request's reservation.
   * @throws {DOMException} AbortError when `signal` aborts while waiting; or the
   *   applyContext error when a step-up reload fails.
   */
  admit(body, signal, { background = false } = {}) {
    if (!this.base) return Promise.resolve(() => {});
    const { promptTokens, outputTokens, total } = estimateRequestDemand(body);
    // An output budget no affordable rung can hold (some clients send their model's whole
    // window as max_tokens) is reserved as the default instead, so it cannot claim the
    // window exclusively and serialise every other request behind it.
    const fallback = promptTokens + Math.min(outputTokens, DEFAULT_OUTPUT_RESERVATION);
    const turn = this.#chain.then(() => this.#admitTurn(total, fallback, signal, background));
    this.#chain = turn.catch(() => {});
    this.#pending += 1;
    const settled = () => { this.#pending -= 1; };
    turn.then(settled, settled);
    return turn;
  }

  /**
   * Whether a peer that can serve this request now is the better choice than queueing it
   * here: another admission is already waiting, it would wait for room, a step-up would
   * have to drain in-flight work, or no affordable rung holds it. A step-up with nothing
   * in flight stays local. Does not reserve anything.
   * @param {object} body The request body.
   * @returns {boolean} True to prefer a peer.
   */
  needsOverflow(body) {
    if (!this.base) return false;
    if (this.#pending > 0) return true;
    const { total } = estimateRequestDemand(body);
    const plan = planContextAdmission({
      rungs: ladderRungs(this.base), currentCtx: this.ctx, reservedTokens: this.reserved, demand: total,
      canAfford: (to) => this.#canAfford(this.ctx, to, { quiet: true }),
    });
    if (plan.demand < total || plan.action === 'wait') return true;
    return plan.action === 'step' && this.reserved > 0;
  }

  async #admitTurn(demand, fallback, signal, background) {
    clearTimeout(this.#idleTimer);
    const planFor = (tokens) => planContextAdmission({
      rungs: ladderRungs(this.base), currentCtx: this.ctx, reservedTokens: this.reserved, demand: tokens,
      canAfford: (to) => !background && this.#canAfford(this.ctx, to),
    });
    for (;;) {
      if (signal?.aborted) throw abortError();
      let plan = planFor(demand);
      // Clamped means no affordable rung holds the full budget: retry with the fallback.
      if (plan.demand < demand && fallback < demand) plan = planFor(fallback);
      if (plan.action === 'serve') return this.#reserve(plan.demand);
      if (plan.action === 'wait' || this.reserved > 0) {
        await this.#nextRelease(signal);
        continue;
      }
      await this.#apply(plan.ctx);
      this.#log(`context ${this.ctx} -> ${plan.ctx} for a ~${demand}-token request`);
      this.ctx = plan.ctx;
    }
  }

  #reserve(tokens) {
    this.reserved += tokens;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.reserved -= tokens;
      for (const listener of [...this.#listeners]) listener();
      this.#scheduleStepDown();
    };
  }

  #nextRelease(signal) {
    return new Promise((resolve, reject) => {
      const onAbort = () => { this.#listeners.delete(onRelease); reject(abortError()); };
      const onRelease = () => {
        this.#listeners.delete(onRelease);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      this.#listeners.add(onRelease);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  #scheduleStepDown() {
    if (this.reserved > 0 || this.ctx <= this.base) return;
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      this.#chain = this.#chain.then(async () => {
        if (this.reserved > 0 || this.ctx <= this.base) return;
        try {
          await this.#apply(this.base);
          this.#log(`idle: context ${this.ctx} -> ${this.base}`);
          this.ctx = this.base;
        } catch (e) {
          this.#log(`idle step-down failed: ${e.message}`);
        }
      });
    }, this.#idleMs);
    this.#idleTimer.unref?.();
  }
}

function abortError() {
  return new DOMException('Request aborted while waiting for context', 'AbortError');
}
