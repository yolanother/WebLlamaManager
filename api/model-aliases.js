// Llama Manager — model alias groups: resolution, warmth gating, validation.
// Copyright (c) Llama Manager project. See the LICENSE file in the repo root.
//
// Implements the unified alias table (`config.aliases`): a client-facing alias name
// maps to an ORDERED list of targets, each naming a host ('local' or a backend id)
// and a model (an exact name or a `*`/`?` glob). This module turns a requested alias
// into the ordered list of concrete candidates the existing `resolveBackend()` ranking
// consumes, and partitions those candidates into warm/cold tiers so a cold local load
// can never evict a resident model while a warm alternative exists.
//
// It supersedes `api/default-models.js` (two hardcoded single-target aliases) and the
// per-backend `modelMapping` glob resolver formerly inline in `api/server.js`, unifying
// local models, local llama/ds4 presets, and remote backend models behind one name.
//
// It also picks the stand-in for Claude Code's built-in `claude-*` model ids on this offline
// gateway (`claudeStandIn`): a resident local chat model, so auto mode's safety checks never
// trigger a load or memory swap.
//
// Pure and synchronous: the world (local models, presets, residency, per-backend model
// lists) arrives through the injected `inventory`, and the only import is the engine
// classifier. That is what makes routing unit-testable, mirroring `api/resource-guard.js`.

import { isDs4Preset } from './engines.js';
import { SYSTEM1_PROVIDERS } from './decision.js';

/** Names owned by the chat-router classifier; never valid alias names. */
export const RESERVED_ALIAS_NAMES = ['auto', 'default-router'];

/** Alias resolving to the operator's preferred large model. */
export const BIG_ALIAS = 'default-big';

/** Alias resolving to the operator's preferred small model. */
export const SMALL_ALIAS = 'default-small';

/** Laya router-question domains a smart alias target may be tagged with. */
export const SMART_DOMAINS = Object.freeze(['code', 'math_or_logic', 'writing', 'factual_lookup', 'data_analysis', 'chitchat']);

/**
 * @typedef {{host: string, model: string}} AliasTarget
 *   host  — 'local' or a backend id.
 *   model — an exact model name, or a glob using `*` (any run) and `?` (one char).
 *
 * @typedef {{targets: AliasTarget[]}} AliasGroup
 *
 * @typedef {{
 *   localModels?: string[],
 *   presets?: Object<string, object>,
 *   residentModels?: string[],
 *   backends?: Array<{
 *     id: string, enabled: boolean, tested: boolean,
 *     remoteModels?: string[], available?: boolean
 *   }>
 * }} Inventory the injected view of what exists right now; `available` defaults true.
 *
 * @typedef {{
 *   host: string,
 *   model: string,
 *   kind: ('model'|'preset'|'ds4'),
 *   backendId: (string|null),
 *   order: number
 * }} Candidate a concrete, glob-expanded routing candidate; `order` is the index of the
 *   authored target that produced it.
 */

/** Characters that make a pattern a glob rather than a literal name. */
const WILDCARD_PATTERN = /[*?]/;

/** Regex metacharacters to escape in a glob's literal parts (`*` and `?` excluded). */
const REGEX_METACHARS = /[.+^${}()|[\]\\]/g;

/**
 * Returns a non-empty trimmed string, or null when the value is unusable.
 * @param {*} v candidate string value
 * @returns {string|null}
 */
function cleanString(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length ? t : null;
}

/** @returns {boolean} true when `obj` carries `key` as an own property. */
function hasOwn(obj, key) {
  return !!obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Translate a glob pattern into an anchored RegExp, matching the semantics of the
 * outgoing `resolveModelMapping()`: `*` → `.*`, `?` → `.`, anchored `^...$`. Regex
 * metacharacters in the literal part are escaped first, so `gemma4.1:*` cannot match
 * `gemma4X1:12b`.
 *
 * @param {string} pattern glob pattern
 * @returns {RegExp} anchored matcher
 */
function globToRegExp(pattern) {
  const literal = pattern.replace(REGEX_METACHARS, '\\$&');
  return new RegExp('^' + literal.replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
}

/**
 * Classify a concrete local model name against the configured presets, following the
 * engine's existing rule: a preset id shadows a bare model of the same name.
 *
 * @param {Object<string, object>} presets the preset table (`inventory.presets`)
 * @param {string} model concrete local model or preset name
 * @returns {('ds4'|'preset'|'model')} 'ds4'/'preset' when the name is a preset, else 'model'
 */
function classifyLocal(presets, model) {
  if (!hasOwn(presets, model)) return 'model';
  const preset = presets[model];
  if (!preset) return 'model';
  return isDs4Preset(preset) ? 'ds4' : 'preset';
}

/**
 * Collect the known local model names used for the alias-shadows-a-real-model warning in
 * {@link validateAlias}. Prefers the caller-injected list and falls back to
 * `config.localModels`; accepts either bare strings or scanned records (`{name}` / `{id}`),
 * and yields an empty list when neither source supplies one.
 *
 * @param {object|null|undefined} config server config, optionally carrying `localModels`
 * @param {Array<string|object>} [localModels] caller's local model list (takes precedence)
 * @returns {string[]} known local model names (possibly empty)
 */
function knownLocalModelNames(config, localModels) {
  const raw = Array.isArray(localModels) && localModels.length ? localModels : config?.localModels;
  if (!Array.isArray(raw)) return [];
  const names = [];
  for (const entry of raw) {
    const name = typeof entry === 'string' ? cleanString(entry) : cleanString(entry?.name ?? entry?.id);
    if (name) names.push(name);
  }
  return names;
}

/**
 * Expand a target model pattern against a list of known names.
 *
 * A pattern containing no `*` or `?` is EXACT and is returned unconditionally as its own
 * single-element list — an exact target is never filtered against the inventory, because
 * a model can legitimately be requested before it appears in any listing. A pattern that
 * does contain a wildcard returns every entry of `names` it matches, in `names` order
 * (duplicates in `names` are preserved; de-duplication is the caller's job).
 *
 * @param {string} pattern exact model name or glob (`*` = any run, `?` = one char)
 * @param {string[]} names known model names to match a glob against
 * @returns {string[]} concrete model names (empty when the pattern is unusable or matches nothing)
 */
export function expandGlob(pattern, names) {
  if (typeof pattern !== 'string' || !pattern.length) return [];
  if (!WILDCARD_PATTERN.test(pattern)) return [pattern];
  if (!Array.isArray(names)) return [];
  const matcher = globToRegExp(pattern);
  return names.filter(n => typeof n === 'string' && matcher.test(n));
}

/**
 * Resolve an alias name into the ordered list of concrete routing candidates.
 *
 * The alias name is looked up EXACTLY in `config.aliases` (alias names never glob), so an
 * unknown name — or a group with no usable targets — yields `[]` and the caller proceeds
 * with the requested model unchanged. Each target is expanded in authored order:
 *
 * - `host: 'local'` expands against the local models plus the preset ids, and each result
 *   is classified 'ds4' / 'preset' / 'model' (a preset id shadows a bare model).
 * - any other host must name a backend that exists and is enabled AND tested — otherwise
 *   the whole target is dropped — and expands against that backend's `remoteModels`.
 *
 * Results are de-duplicated on the `(host, model)` pair keeping the FIRST occurrence, so
 * the returned `order` values reflect authored intent.
 *
 * @param {string} name the requested alias name
 * @param {{aliases?: Object<string, AliasGroup>}|null|undefined} config server config
 * @param {Inventory|null|undefined} inventory injected view of local/remote availability
 * @returns {Candidate[]} concrete candidates in authored order (possibly empty)
 */
export function resolveAliasCandidates(name, config, inventory) {
  if (typeof name !== 'string' || !name.length) return [];
  const aliases = config?.aliases;
  if (!hasOwn(aliases, name)) return [];
  const targets = Array.isArray(aliases[name]?.targets) ? aliases[name].targets : [];
  if (!targets.length) return [];

  const presets = inventory?.presets && typeof inventory.presets === 'object' ? inventory.presets : {};
  const localNames = [
    ...(Array.isArray(inventory?.localModels) ? inventory.localModels : []),
    ...Object.keys(presets)
  ];
  const backends = Array.isArray(inventory?.backends) ? inventory.backends : [];

  const candidates = [];
  const seen = new Set();
  const emit = candidate => {
    const key = `${candidate.host}\u0000${candidate.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  targets.forEach((target, order) => {
    const host = cleanString(target?.host);
    const model = cleanString(target?.model);
    if (!host || !model) return;
    if (host === 'local') {
      for (const concrete of expandGlob(model, localNames)) {
        emit({ host: 'local', model: concrete, kind: classifyLocal(presets, concrete), backendId: null, order });
      }
      return;
    }
    const backend = backends.find(b => b?.id === host);
    if (!backend || !backend.enabled || !backend.tested) return;
    const remoteModels = Array.isArray(backend.remoteModels) ? backend.remoteModels : [];
    for (const concrete of expandGlob(model, remoteModels)) {
      emit({ host, model: concrete, kind: 'model', backendId: host, order });
    }
  });

  return candidates;
}

/**
 * Split candidates into the warm and cold tiers of the routing gate, preserving input
 * order within each bucket. Ranking runs over `warm` and only falls through to `cold`
 * when `warm` is empty, which is what stops an alias from evicting a resident model.
 *
 * A local candidate is warm only while its model is resident. A REMOTE candidate is warm
 * whenever its backend is available (`available !== false`) — remote residency is the
 * remote host's concern, not the manager's, so a load-on-demand host still counts as warm.
 *
 * @param {Candidate[]} candidates candidates from {@link resolveAliasCandidates}
 * @param {Inventory|null|undefined} inventory injected view carrying `residentModels`/`backends`
 * @returns {{warm: Candidate[], cold: Candidate[]}} the two tiers, input order preserved
 */
export function partitionByWarmth(candidates, inventory) {
  const list = Array.isArray(candidates) ? candidates : [];
  const resident = new Set(
    (Array.isArray(inventory?.residentModels) ? inventory.residentModels : []).filter(m => typeof m === 'string')
  );
  const backends = Array.isArray(inventory?.backends) ? inventory.backends : [];

  const warm = [];
  const cold = [];
  for (const candidate of list) {
    if (!candidate || typeof candidate !== 'object') continue;
    let isWarm;
    if (candidate.host === 'local') {
      isWarm = resident.has(candidate.model);
    } else {
      const backend = backends.find(b => b?.id === (candidate.backendId ?? candidate.host));
      isWarm = !backend || backend.available !== false;
    }
    (isWarm ? warm : cold).push(candidate);
  }
  return { warm, cold };
}

/**
 * Validate an alias name and its target list for the alias CRUD API.
 *
 * Rejected outright: a non-string or blank name; one of {@link RESERVED_ALIAS_NAMES},
 * which the chat-router classifier owns; a `targets` value that is not a non-empty array;
 * a target that is not an object or lacks a non-empty string `host`/`model`; and two
 * targets sharing the same host + model.
 *
 * Accepted with warnings: a name colliding with a preset id or a known local model (the
 * alias shadows the real model, since alias resolution runs first), and a target naming a
 * host that is neither 'local' nor a configured backend id.
 *
 * For smart aliases (group.type === 'smart'), validates `system1` against SYSTEM1_PROVIDERS,
 * and per-target `domain` and `sizeB` fields against SMART_DOMAINS and positive number constraint.
 * Blank `domain`, `sizeB`, and `system1` values are treated as unset.
 *
 * The known-local-model list comes from the `localModels` argument, falling back to
 * `config.localModels`. Callers MUST pass it explicitly (the server's `scanLocalModels()`
 * names): local models are scanned at runtime and are not a field on the persisted config,
 * so relying on the fallback silently disables the shadowing warning.
 *
 * @param {{presets?: Object<string, object>, backends?: {directory?: Array<{id?: string}>}, localModels?: Array<string|object>}|null|undefined} config server config
 * @param {*} name the proposed alias name
 * @param {*} targets the proposed target list with optional smart-alias fields (domain, sizeB)
 * @param {Array<string|object>} [localModels] known local model names, bare or scanned records
 * @param {{type?: string, system1?: string}} [group] alias-level fields: type ('smart') and system1 provider
 * @returns {{ok: true, value: {targets, type?, system1?}, warnings: string[]}|{ok: false, error: string}}
 *   on success for failover aliases: `value = {targets: [...]}` with targets normalized to `{host, model}` only.
 *   on success for smart aliases: `value = {type: 'smart', system1?, targets: [...]}` where targets keep `domain` and `sizeB` fields if present.
 */
export function validateAlias(config, name, targets, localModels = [], group = {}) {
  if (typeof name !== 'string') return { ok: false, error: 'alias name must be a string' };
  const alias = name.trim();
  if (!alias) return { ok: false, error: 'alias name must not be blank' };
  if (RESERVED_ALIAS_NAMES.includes(alias)) {
    return { ok: false, error: `'${alias}' is reserved by the chat router and cannot be used as an alias name` };
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, error: `alias '${alias}' must have at least one target` };
  }

  const type = group?.type ?? null;
  if (type !== null && type !== 'smart') return { ok: false, error: `unknown alias type '${type}'; the only type is 'smart'` };
  const smart = type === 'smart';
  const system1 = group?.system1 == null || group.system1 === '' ? null : group.system1;
  if (system1 !== null && !smart) return { ok: false, error: 'system1 applies only to smart aliases' };
  if (system1 !== null && !SYSTEM1_PROVIDERS.includes(system1)) {
    return { ok: false, error: `system1 must be one of ${SYSTEM1_PROVIDERS.join(', ')}` };
  }

  const normalized = [];
  const seen = new Set();
  for (const target of targets) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) {
      return { ok: false, error: 'each target must be an object with a host and a model' };
    }
    const host = cleanString(target.host);
    if (!host) return { ok: false, error: 'each target must have a non-empty host' };
    const model = cleanString(target.model);
    if (!model) return { ok: false, error: 'each target must have a non-empty model' };
    const key = `${host}\u0000${model}`;
    if (seen.has(key)) return { ok: false, error: `duplicate target '${host}' / '${model}'` };
    seen.add(key);

    const extra = {};
    if (target.domain != null && target.domain !== '') {
      if (!smart) return { ok: false, error: 'domain applies only to smart aliases' };
      if (!SMART_DOMAINS.includes(target.domain)) return { ok: false, error: `domain must be one of ${SMART_DOMAINS.join(', ')}` };
      extra.domain = target.domain;
    }
    if (target.sizeB != null && target.sizeB !== '') {
      if (!smart) return { ok: false, error: 'sizeB applies only to smart aliases' };
      const n = Number(target.sizeB);
      if (!Number.isFinite(n) || n <= 0) return { ok: false, error: 'sizeB must be a positive number of billions of parameters' };
      extra.sizeB = n;
    }
    normalized.push({ host, model, ...extra });
  }

  const warnings = [];
  if (hasOwn(config?.presets, alias)) {
    warnings.push(`alias '${alias}' shadows the preset of the same name`);
  }
  if (knownLocalModelNames(config, localModels).includes(alias)) {
    warnings.push(`alias '${alias}' shadows the local model of the same name`);
  }
  const backendIds = new Set(
    (Array.isArray(config?.backends?.directory) ? config.backends.directory : [])
      .map(b => cleanString(b?.id))
      .filter(Boolean)
  );
  for (const target of normalized) {
    if (target.host !== 'local' && !backendIds.has(target.host)) {
      warnings.push(`target host '${target.host}' is not a configured backend`);
    }
  }

  const value = smart
    ? { type: 'smart', ...(system1 ? { system1 } : {}), targets: normalized }
    : { targets: normalized };
  return { ok: true, value, warnings };
}

/**
 * The smallest window among an alias's targets, or null when any one is unknown.
 *
 * @param {Array<{host:string, model:string}>} targets resolved alias targets
 * @param {Object<string, number>|null|undefined} contextByModelId resolved window per model id
 * @returns {number|null} the window every target can satisfy, or null when unknowable
 */
function smallestTargetContext(targets, contextByModelId) {
  if (!contextByModelId || typeof contextByModelId !== 'object') return null;
  let smallest = null;
  for (const target of targets) {
    const window = contextByModelId[target.model];
    if (!Number.isFinite(window) || window <= 0) return null;
    smallest = smallest === null ? window : Math.min(smallest, window);
  }
  return smallest;
}

/**
 * Build the synthetic `/v1/models` rows advertising every configured alias, one row per
 * alias holding at least one usable target, in `Object.keys(config.aliases)` order.
 *
 * Replaces `defaultModelListEntries()` and keeps its field shape — including the scalar
 * `aliasTarget` (the first target's model) that capability resolution reads — so existing
 * `/v1/models` consumers keep working; `targets` is additive and carries the full group.
 * `engine` is 'ds4' only when the FIRST target is a local ds4 preset.
 *
 * `n_ctx` is the SMALLEST window among the alias's targets. A request to an alias can
 * land on any one of them, so the smallest is the only window a caller may rely on;
 * advertising the largest would invite a request that cannot fit the target it reaches.
 * When any target's window is unknown the entry stays null, because an unknown target
 * could be smaller than every known one, and a bound that might be wrong is worse than
 * no bound at all — a caller trusts what it is told.
 *
 * @param {{aliases?: Object<string, AliasGroup>, presets?: Object<string, object>}|null|undefined} config server config
 * @param {number} nowSeconds current unix time in seconds (passed in to keep this pure)
 * @param {Object<string, number>|null} [contextByModelId] resolved window per model id;
 *   omitted by callers that cannot resolve one, which keeps every alias's window null
 * @returns {Array<object>} OpenAI-style model entries (possibly empty)
 */
export function aliasListEntries(config, nowSeconds, contextByModelId = null) {
  const aliases = config?.aliases;
  if (!aliases || typeof aliases !== 'object') return [];

  const entries = [];
  for (const name of Object.keys(aliases)) {
    const raw = Array.isArray(aliases[name]?.targets) ? aliases[name].targets : [];
    const targets = [];
    for (const target of raw) {
      const host = cleanString(target?.host);
      const model = cleanString(target?.model);
      if (host && model) targets.push({ host, model });
    }
    if (!targets.length) continue;
    const first = targets[0];
    const firstPreset = first.host === 'local' && hasOwn(config?.presets, first.model)
      ? config.presets[first.model]
      : null;
    entries.push({
      id: name,
      object: 'model',
      created: nowSeconds,
      owned_by: aliases[name]?.type === 'smart' ? 'smart-alias' : 'llamacpp',
      meta: null,
      n_ctx: smallestTargetContext(targets, contextByModelId),
      displayName: name,
      status: 'alias',
      alias: null,
      aliasTarget: first.model,
      engine: firstPreset && isDs4Preset(firstPreset) ? 'ds4' : 'llama',
      targets
    });
  }
  return entries;
}

/** Claude Code's built-in model ids (`claude-sonnet-5`, `claude-haiku-5-5`, ...). */
const CLAUDE_MODEL_NAME = /^claude-/i;

// ponytail: name heuristic for resident models that cannot answer a chat turn; replace with a capability flag if one appears.
const NON_CHAT_MODEL = /embed|bge|rerank|assistant|draft/i;

/**
 * Pick the local model that answers a `claude-*` request this gateway cannot serve.
 *
 * Claude Code sends its own built-in Claude model ids for side work such as auto mode's
 * safety checks. On an offline gateway those names match nothing, so the request would fail
 * and the action would be denied. Instead, serve the request with a model that is already
 * loaded, so it never triggers a load or memory swap: the preferred model if resident, else
 * any other resident chat model, else the preferred model cold.
 *
 * @param {unknown} name the model name exactly as the client sent it.
 * @param {{known?: string[], preferred?: (string|null), resident?: string[]}} [options]
 *   known: real local model names (a real `claude-*` model is never replaced);
 *   preferred: the concrete model to favour and fall back to, or null for no fallback;
 *   resident: models loaded right now, in priority order.
 * @returns {string|null} the concrete model to serve, or null to leave the request unchanged.
 */
export function claudeStandIn(name, { known = [], preferred = null, resident = [] } = {}) {
  if (typeof name !== 'string' || !CLAUDE_MODEL_NAME.test(name) || known.includes(name)) return null;
  if (preferred && resident.includes(preferred)) return preferred;
  return resident.find(m => typeof m === 'string' && !NON_CHAT_MODEL.test(m)) ?? preferred ?? null;
}
