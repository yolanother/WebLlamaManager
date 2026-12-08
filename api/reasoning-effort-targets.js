// Llama Manager — model names a reasoning-effort pattern must be tested against.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// Per-model reasoning bounds are keyed by model FAMILY (e.g. `*qwen3.6-35b*`), but callers
// normally request an ALIAS (`default-big`, `default-small`). An alias name shares no
// substring with the family it resolves to, so matching only the requested name silently
// skipped the bound for every alias-based caller. This module answers the one question
// that fixes it: which concrete model names does this request actually stand for?

/**
 * Every model name a reasoning-effort pattern should be tested against.
 *
 * Returns the requested name first (so a literal model id keeps matching exactly as it
 * did), followed by each concrete target the alias resolves to. Remote targets are
 * included as well as local ones: an alias may resolve only to a remote backend, and that
 * model needs the same bound as if it had been asked for by name.
 *
 * Pure: the alias lookup is injected, so this is testable without a server, config, or
 * model inventory.
 *
 * @param {string} model The model name exactly as the client requested it.
 * @param {(name: string) => ({candidates?: Array<{model?: string}>}|null|undefined)} resolveRouting
 *   Alias resolver; returns routing whose `candidates` carry concrete `model` names.
 * @returns {string[]} The requested name plus each distinct alias target.
 */
export function reasoningEffortMatchNames(model, resolveRouting) {
  const requested = typeof model === 'string' ? model : '';
  const names = [requested];
  let routing;
  try {
    routing = resolveRouting?.(requested);
  } catch {
    // Alias inventory unavailable (early boot, config error). The literal name still
    // matches exactly as before, so this degrades to the previous behaviour.
    return names;
  }
  for (const candidate of routing?.candidates ?? []) {
    const target = candidate?.model;
    if (typeof target === 'string' && target && !names.includes(target)) names.push(target);
  }
  return names;
}

/** OpenAI effort names Qwen4 lacks, mapped onto the levels its template accepts. */
const QWEN4_EFFORT = Object.freeze({ medium: 'high', minimal: 'off', none: 'off' });

/**
 * Translate an effort level for a request that Qwen4 will serve.
 *
 * Qwen4's chat template accepts only xhigh/high/low/off and RAISES on anything else, so
 * the OpenAI values clients send by default would turn into a template error. 'medium'
 * becomes 'high' (Qwen4's own default, as 'medium' is OpenAI's); 'minimal'/'none' become
 * 'off'. Requests for any other family pass through unchanged.
 *
 * @param {string} effort Effort level about to be sent in chat_template_kwargs.
 * @param {string[]} names The request's concrete model names, from {@link reasoningEffortMatchNames}.
 * @returns {string} The level to send.
 */
export function qwen4Effort(effort, names) {
  if (!names.some((n) => /qwen4-35b/i.test(n))) return effort;
  return QWEN4_EFFORT[effort] ?? effort;
}
