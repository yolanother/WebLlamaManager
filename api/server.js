// Llama Manager — management API, inference supervision, and web application host.
// Copyright (c) Llama Manager project. Use of this file is governed by the
// LICENSE file in the repository root.
//
// This process serves the dashboard and OpenAI-compatible API, supervises the
// llama.cpp, DS4 and Strata inference engines (DS4 and Strata are exclusive
// engines behind one EXCLUSIVE_ENGINES handle; Strata runs on the HIP backend
// here), manages models and configuration, and
// persists operational analytics, including distinct per-request decode,
// prefill, first-token, cache, workload, speculative-decoding,
// and serving runtime and GPU placement evidence. It also
// retrieves operational telemetry and generation analytics from configured peers.
// Mutable resources are resolved through the
// package-safe runtime path contract so installed application files stay immutable.
// Engine shutdown is ownership-scoped so passive secondary manager instances
// cannot terminate workers supervised by a different manager.
// OpenAI routes support both /api/v1 and bare /v1 paths, with URL-based media
// expanded into standard multimodal parts before chat inference.
// Manager extensions provide bounded, replayable process-local background
// Responses, scope-safe prepared-context append reuse, and vetted text slot snapshots.
// Fleet proxy requests carry a correlation id so a router can distinguish
// downstream DS4 admission wait from active zero-token generation and renew
// deadlines without re-enqueueing healthy work.
// The same application is served on API_PORT and, best-effort, on the appliance
// mirror port ALT_PORT (default 80) when the process is allowed to bind it.
// Flash-Next availability and both planner routes share a complete installed
// shard-set selection, preferring IQ4 weights with a legacy IQ3 fallback. Serving
// catalogs omit incomplete Flash-Next weights while local inventory retains them.

import express from 'express';
import { reasoningEffortMatchNames, qwen4Effort, qwen4ThinkingKwargs } from './reasoning-effort-targets.js';
import cors from 'cors';
import { spawn, exec, execFile, execSync, execFileSync } from 'child_process';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, statSync, renameSync, rmdirSync, unlinkSync, realpathSync, readlinkSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join, basename, isAbsolute, relative, resolve } from 'path';
import { createServer } from 'http';
import { createConnection } from 'net';
import { WebSocketServer } from 'ws';
import { cpus, totalmem, freemem, loadavg, hostname as systemHostname, networkInterfaces, homedir } from 'os';
import { EventEmitter } from 'events';
import { createHash, randomUUID } from 'crypto';
import { lookup as dnsLookup } from 'dns/promises';
import pty from 'node-pty';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { Agent: UndiciAgent } = require('undici');

// Custom dispatcher with extended timeouts for slow/large models (e.g. 120B reasoning models)
// Default undici headersTimeout is 300s which is too short for prompt processing on large models
const llamaDispatcher = new UndiciAgent({
  headersTimeout: 0,   // Disable headers timeout — large models can take minutes to start generating
  bodyTimeout: 0,      // Disable body timeout — streaming can have long pauses between tokens
  keepAliveTimeout: 60000,
  keepAliveMaxTimeout: 600000
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = dirname(__dirname);

// Load .env from project root (optional) to make DISTROBOX_CONTAINER configurable
import dotenv from 'dotenv';
import { resolveEmbedConfig, embedTargetUrl, estimateEmbedTokens, buildEmbedLogEntry } from './embeddings.js';
import { resolveDecisionConfig, peerOffersDecision, advertisedEngines } from './decision.js';
import { createDecisionSupervisor } from './decision-supervisor.js';
import { createDecisionRouter } from './decision-router.js';
import { routeSmartAlias, candidateSize, smartAliasRouting } from './smart-alias.js';
import { askSystem1 } from './system1.js';
import { resolveHfToken, maskToken, redactConfig, actionableDownloadError, isGatedOutput, hfModelUrl } from './hf-token.js';
import { normalizeModelKey, modelDirectoryKey } from './model-identity.js';
import { checkModelFit, thermalDecision, planMemoryRecovery, dispatchPreference, memoryPressureDecision, DEFAULTS as GUARD_DEFAULTS, reclaimableMemoryBytes, modelAdmissionKnobs, exclusiveCriticalStopDecision } from './resource-guard.js';
import { restartDecision, RESTART_DEFAULTS } from './restart-governor.js';
import { buildStorageStats } from './drive-health.js';
import { parseRssKb, parseProcCpuJiffies, parseTotalCpuJiffies, appMemoryPercent, appCpuPercent } from './app-usage.js';
import { findLeakedSlots, activeRequestHoldsSlot } from './slot-reaper.js';
import { ds4Queue, acquireDs4Slot, setDs4SlotGrantedObserver } from './ds4-slot.js';
import {
  RELAY_REQUEST_ID_HEADER, relayRequestIdFor, readRelayRequestId,
  probeDownstreamQueue, downstreamWaitDecision, createExtendableDeadline,
} from './downstream-wait.js';
import {
  resolveAliasCandidates, partitionByWarmth, validateAlias, aliasListEntries, expandGlob, claudeStandIn,
  BIG_ALIAS, SMALL_ALIAS, RESERVED_ALIAS_NAMES,
} from './model-aliases.js';
import { remoteModelWindows } from './remote-model-windows.js';
import { migrateModelMappings, synthesizeModelMapping, foldModelMapping } from './alias-migration.js';
import { injectBaseChatPrompt, routeAutoModel } from './chat-router.js';
import { readCompletionText,
  BOOTSTRAP_NAME,
  normalizeNodeName,
  hostnameFor,
  urlFor,
  nameFromHostname,
  suggestNames,
} from './node-identity.js';
import {
  SERVICE_FILE_PATH,
  nodeIdFrom,
  capabilityFrom,
  advertisementTxt,
  buildServiceFile,
  excludeSelf,
} from './fleet-advertisement.js';
import { browse as browseFleet } from './mdns-discovery.js';
import {
  ROLE_MAIN,
  electMain,
  roleFor,
  designationTxt,
} from './fleet-designation.js';
import { mergeFleetModels, resolveTargets } from './fleet-models.js';
import { addModelCapabilityMetadata, createModelCapabilityResolver } from './model-capabilities.js';
import { upstreamRetryPlan } from './upstream-retry.js';
import { shouldDeferMemRestart, shouldRestartForResidentLeak } from './mem-watchdog.js';
import { slotCacheFilename, shouldRestoreSlot } from './slot-cache.js';
import { protectResidentDecision, DEFAULT_PROTECT_MIN_BYTES } from './protect-resident.js';
import { remoteOnlyAliasFallback } from './remote-only-alias.js';
import { remoteFailoverDecision, countsAsBackendFailure, managerHealthStatus } from './remote-failover.js';
import { exclusiveRecoveryDecision } from './exclusive-recovery.js';
import { requestPodsIdleRelease } from './pods-release.js';
import { configUpdateRefusal } from './config-write-guard.js';
import { seedStrataPreset, STRATA_PRESET_ID } from './strata-seed.js';
import { kvFootprint, readGgufAttentionMetadata } from './gguf-kv.js';
import { normalizeModelPresetOptions, applyModelPresetOptions, modelContextOverride, wantsPresetContextMode } from './model-preset-options.js';
import {
  annotateModelResidency,
  modelResidencyDecision,
  modelResidencyStatus,
  modelsEligibleForUnload,
  normalizeDesiredModels,
  residencyMutationDecision,
} from './model-residency.js';
import { aggregateRequestStats, buildRequestSeries, normalizeWorkload } from './request-stats.js';
import { createMediaRouter } from './media.js';
import { createAudioTranscriptionHandler } from './audio-transcriptions.js';
import { renderLlmsFullReference, renderLlmsIndex } from './api-spec.js';
import { expandMessages } from './multimodal-expand.js';
import {
  composePreparedContextAppend,
  ContextUpstreamError,
  contextPrefixRequestHash,
  managerControlledContextBody,
  requestExactInputTokens,
  requestRenderedPrefix,
} from './context-endpoints.js';
import { InferenceJobStore, assertResponsesPreparedContextAbsent } from './async-inference.js';
import {
  canonicalHash,
  compatibilityFingerprint,
  deriveConversationCacheIdentity,
  conversationLineageKey,
  deriveCacheScope,
  PreparedContextStore,
  SlotAffinityRegistry,
  validateConversationCacheKey,
  CONTEXT_CACHE_CONTRACT_VERSION,
} from './context-cache.js';
import {
  contextPrepareAdmission,
  contextPrepareEngineDecision,
  normalizeContextPreparePriority,
  resolveContextResidency,
} from './context-prepare-policy.js';
import { DurableSlotCacheRegistry } from './slot-cache-registry.js';
import {
  eraseSlotForColdAssignment,
  fetchModelSlotsWhenReady,
  restoreModelSlotWhenReady,
} from './slot-ownership.js';
import { contextCapabilities, modelSupportsSlotOperations } from './context-capabilities.js';
import { ContextLadder, ladderStepAffordable } from './context-ladder.js';
import {
  TIMING_EVIDENCE_PROFILES,
  TIMING_UNSUPPORTED_REASONS,
  TimingEvidenceRecorder,
  createRequestTimingRecorder,
  tokenizerRevision,
} from './timing-evidence.js';
import { parseQueueItemId, PriorityRequestQueue, mergeModelDepths } from './request-queue.js';
import { managerRequestPolicy, stripManagerRequestFields } from './request-policy.js';
import {
  QUESTION_MARK_ONLY_OUTPUT_ERROR,
  createChatCompletionStreamGuard,
  validateChatCompletionPayload,
  corruptionIsChildFault,
  DEGENERATE_OUTPUT_ERROR,
} from './completion-output-guard.js';
import {
  createResponsesStreamGuard,
  validateResponsesPayload,
} from './responses-output-guard.js';
import {
  ENGINE_TYPES, presetEngine, isDs4Preset, isStrataPreset, isExclusiveEngine, strataCatalogEntries, resolveDs4Config,
  validatePresetEngineFields, ds4ModelsList, ds4TargetUrl,
  isEngineProcessComm, engineSupportsSlots,
  listDs4GgufFiles, ds4ModelRef, llamaFitsBesideDs4, validateDs4DownloadRequest, isDs4RepoAllowed,
  isProjectorModelId, remoteStallMs, remoteStallCeilingMs, remoteStallVerdict, largestContextBesideDs4,
  ds4ChatDeltaText, ds4ResponsesEventText, shouldLogDs4Verdict,
  buildLocalServerRegistry, renderModelsPresetIni, gemmaMtpPresetSection,
  qwen38MtpPresetSection,
  museGlimmerDflashPresetSection,
  selectQwen38FlashNextWeights,
  qwen38FlashNextCatalogEntryAvailable,
  qwen38FlashNextPresetSection,
  qwen4WorkerPresetSection,
  podcastQwen38PresetSection,
  globalContextPresetSection,
  resolvePinDevice,
  applyDevicePins,
  LOCALLY_ENUMERABLE_DRIVERS,
  pinEnvApplies,
} from './engines.js';
import { buildHardwareProfile } from './hardware-profile.js';
import {
  duoChainModelEntry, duoAliasTargets, DUO_CHAIN_ID,
  isDuoChainRequest, buildPlanPrompt, buildExecutePrompt, buildReviewPrompt,
  duoConversation, duoStepMessages, duoStepStats, duoChainStats, duoStepText, duoStepBudget,
  reviewCollapsed, duoFailureContext, duoAnswer, duoStepControls,
  duoResponsesInputMessages, duoResponsesEnvelope, duoResponsesStreamEvents,
  duoStepBody,
  duoStepFailure,
} from './duo-chain.js';
import { DUO_PLANNER_ID, DUO_WORKER_ID, DUO_WORKER_FILE } from './duo-exclusive.js';
import { loopingTextReason } from './degenerate-output.js';
import { createDs4Supervisor, createEngineSupervisor } from './ds4-supervisor.js';
import {
  resolveStrataConfig, strataServerConfig, strataConfigPath, strataLaunchSpec, strataHealthReady, effectiveStrataBlock,
  strataHipExpertCache, strataHipFootprintBytes, strataGrowDecision, sizeStrataHipCache,
} from './strata-engine.js';
import {
  STRATA_HOLDER, parseComputeApps, otherComputeVramBytes, blockingClaim, strataBackendDecision, cudaAdmission,
  waitForCudaLeaseRelease, strataPrefillVerdict, prefillStalledError, isPrefillStalled, prefillStalledSseFrame,
} from './strata-policy.js';
import { createDs4Updater } from './ds4-updater.js';
import { resolveDs4ModelPath } from './engines.js';
import { buildRepoRecommendations, computeCapacityBytes } from './repo-recommendations.js';
import {
  ds4ModelMatches, ds4RequestTarget, reclaimTargetBytes, pollForReclaim,
  shouldKeepEmbedServer, ds4Exclusive503Body, exclusiveUnavailable503Body, ds4ActivationDecision,
  ds4InFlightCount, ds4EvictionReadiness, ds4EvictionPlan, ds4SwapRetryDecision,
  readRelayState, relayHeadersFor, DS4_EXCLUSIVE_ERROR
} from './ds4-exclusive.js';
import { createSseLineSplitter, pushCapped, createThrottledProbe, selectBootExclusive } from './exclusive-support.js';
import { planDs4Attempts, runDs4AdaptivePlan } from './ds4-adaptive.js';
import { killEngineByComm, enginePids } from './engine-kill.js';
import { shouldRunGlobalEngineCleanup } from './engine-cleanup-policy.js';
import { queueAdmissionDecision, DEFAULT_MAX_QUEUE_DEPTH, DEFAULT_HARD_MAX, DEFAULT_STALL_MS } from './queue-admission.js';
import { resolveRuntimePaths } from './runtime-paths.js';
import {
  packagedDs4UpdateStatus,
  packagedDs4UpdateRejection,
  packagedLlamaUpdateStatus,
  resolveDistributionPolicy,
} from './distribution-policy.js';
import { beginLlamaUpdate, createLlamaSourceUpdateSpec } from './llama-update-controller.js';
import { applyConfigDefaults,
  modelPatternMatches,
} from './config-defaults.js';
import { scheduleAutoStart } from './auto-start.js';
import { resolveAltPort, listenBestEffort } from './alt-port.js';
import { shouldIdleShutdown } from './idle-shutdown.js';
import { resolveIdleMinutes } from './idle-policy.js';
import { resolveNamingModel } from './naming-model.js';
import { seedDefaultAliases } from './seed-aliases.js';
import {
  buildInventory, parsePciApertureBytes, parseLspciNames, describeCardName,
  NVIDIA_VENDOR_ID,
  NVIDIA_SMI_QUERY,
  parseNvidiaSmi,
  resolveGpuSeries,
  gpuMemoryUsagePercent,
  perCardKeys,
  historyCardKeys,
} from './gpu-inventory.js';
import { normalizePoolConfig, resolvePools } from './gpu-pools.js';
import { GpuReservations, LLAMA_MANAGER_HOLDER, normalizeReservationPriority, reservationView } from './gpu-reservations.js';
import { drainPlan, reservationsNeedingDrain } from './gpu-drain.js';
import { normalizeAliasGpu, poolPinPlan } from './alias-gpu.js';
import { normalizeGpuPowerSettings, createGpuPowerController, POWER_QUERY_ARGS, gpuPowerUnitName, isForeignOrigin, isAllowedHost, GPU_POWER_WRITE_HEADER } from './gpu-power.js';
import { acceleratorPlan, rpcRouterArgs,
  engineSupportsRpc,
  parseEngineNeededLibs,
  DEFAULT_RPC_PORT,
  normalizeDuoSettings,
} from './duo-accelerator.js';
import {
  resolveRpcServerBin, rpcServerCommand, supervisorAction, rpcEndpointGate,
} from './rpc-supervisor.js';
dotenv.config({ path: join(PROJECT_ROOT, '.env') });

const RUNTIME_PATHS = resolveRuntimePaths(process.env, {
  projectRoot: PROJECT_ROOT,
  home: process.env.HOME || '/root',
});
const RUNTIME_ENV = {
  ...process.env,
  MODELS_DIR: RUNTIME_PATHS.modelsDir,
  DS4_GGUF_DIR: RUNTIME_PATHS.ds4ModelsDir,
  DS4_STATE_DIR: RUNTIME_PATHS.ds4StateDir,
  SLOT_SAVE_PATH: RUNTIME_PATHS.slotCacheDir,
};
const DISTRIBUTION_POLICY = resolveDistributionPolicy(RUNTIME_ENV);

// Safety net: log unhandled rejections instead of crashing the process. Node's
// default behavior on unhandledRejection (since Node 16) is to terminate. We'd
// rather log and keep serving — a stray promise rejection from one request
// shouldn't take down every other in-flight request. The underlying handler
// fixes (try/catch around acquireLocalSlot, etc.) should prevent these, but
// this is a backstop for ones we miss.
process.on('unhandledRejection', (reason, promise) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

const app = express();
const httpServer = createServer(app);
const wss = new WebSocketServer({ server: httpServer, path: '/ws' });

/**
 * Why a GPU power-cap request must be refused, or null to proceed. Every gpu-power
 * request must name this manager in Host (DNS rebinding) and carry no foreign Origin
 * (CSRF). A write must also carry the X-Llama-Manager intent header -- a non-safelisted
 * header a foreign page cannot get past the refused preflight below -- and come from
 * loopback, since the server has no other inbound auth (as for `strata` on /api/config).
 * @param {import('express').Request} req The request.
 * @param {{write: boolean}} opts Whether the request changes the schedule.
 * @returns {{code: string, error: string}|null}
 */
function gpuPowerRefusal(req, { write }) {
  const me = {
    port: API_PORT,
    hostname: systemHostname(),
    addresses: Object.values(networkInterfaces()).flat().filter(Boolean).map((a) => a.address),
  };
  if (!isAllowedHost(req.headers.host, me)) {
    return { code: 'UNKNOWN_HOST', error: 'The GPU power schedule only answers to this machine\'s own host names.' };
  }
  if (isForeignOrigin(req)) {
    return { code: 'FOREIGN_ORIGIN', error: 'Cross-origin access to the GPU power schedule is not allowed.' };
  }
  if (write && req.headers[GPU_POWER_WRITE_HEADER] === undefined) {
    return { code: 'MISSING_INTENT_HEADER', error: `Changing the GPU power schedule requires the ${GPU_POWER_WRITE_HEADER} header.` };
  }
  if (write && !isLoopbackRequest(req)) {
    return { code: 'NOT_LOOPBACK', error: 'The GPU power schedule may only be changed from this machine.' };
  }
  return null;
}

// Mounted BEFORE the open cors() so neither of these is ever answered with a wildcard:
// the GPU power-cap status route (and its preflight) is refused for a foreign Origin or an
// unknown Host, and no foreign page may preflight the gpuPower write header anywhere.
app.use('/api/gpu-power', (req, res, next) => {
  const refusal = gpuPowerRefusal(req, { write: false });
  if (refusal) return res.status(403).json(refusal);
  next();
});
app.use((req, res, next) => {
  const asked = String(req.headers['access-control-request-headers'] || '').toLowerCase().split(',').map((h) => h.trim());
  if (req.method === 'OPTIONS' && asked.includes(GPU_POWER_WRITE_HEADER) && isForeignOrigin(req)) {
    return res.status(403).json({ code: 'FOREIGN_ORIGIN', error: 'Cross-origin GPU power schedule writes are not allowed.' });
  }
  next();
});
app.use(cors());
app.use(express.json({ limit: '200mb' }));

// Request logging middleware
const REQUEST_LOG_SKIP_PATHS = new Set(['/ws', '/api/stats', '/api/analytics', '/api/analytics/history', '/health', '/api/v1/health']);
const STATIC_EXTENSIONS = /\.(js|css|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|map)$/;

app.use((req, res, next) => {
  const path = req.path;
  if (REQUEST_LOG_SKIP_PATHS.has(path)) return next();
  if (!path.startsWith('/api/') && STATIC_EXTENSIONS.test(path)) return next();

  // Always track basic request stats for analytics, even when detailed logging is off
  if (!config.requestLogging) {
    const origEnd = res.end;
    res.end = function(chunk, ...args) {
      requestStatsAccum.total++;
      if (res.statusCode < 400) {
        requestStatsAccum.ok++;
      } else {
        requestStatsAccum.err++;
      }
      const sc = String(res.statusCode);
      requestStatsAccum.statusCodes[sc] = (requestStatsAccum.statusCodes[sc] || 0) + 1;
      return origEnd.apply(this, [chunk, ...args]);
    };
    return next();
  }

  const start = Date.now();
  let responseSize = 0;

  const origWrite = res.write;
  const origEnd = res.end;

  let errorBody = '';

  res.write = function(chunk, ...args) {
    if (chunk) {
      responseSize += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      // Capture error response body (limit to 4KB)
      if (res.statusCode >= 400 && errorBody.length < 4096) {
        errorBody += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      }
    }
    return origWrite.apply(this, [chunk, ...args]);
  };

  res.end = function(chunk, ...args) {
    if (chunk) {
      responseSize += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (res.statusCode >= 400 && errorBody.length < 4096) {
        errorBody += typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
      }
    }
    const duration = Date.now() - start;

    // Try to extract a readable error message from the response body
    let errorMessage = null;
    if (res.statusCode >= 400) {
      try {
        const parsed = JSON.parse(errorBody);
        errorMessage = parsed?.error?.message || parsed?.error || parsed?.message || errorBody;
        if (typeof errorMessage === 'object') errorMessage = JSON.stringify(errorMessage);
      } catch {
        errorMessage = errorBody || res.statusMessage;
      }
      if (errorMessage && errorMessage.length > 4096) errorMessage = errorMessage.slice(0, 4096) + '...';
    }

    const entry = {
      id: Date.now() + Math.random(),
      timestamp: new Date().toISOString(),
      method: req.method,
      path: req.originalUrl || req.path,
      status: res.statusCode,
      duration,
      requestSize: req.headers['content-length'] ? parseInt(req.headers['content-length']) : 0,
      responseSize,
      ip: req.ip || req.connection?.remoteAddress,
      userAgent: req.headers['user-agent'] || '',
      model: req.body?.model || null,
      stream: req.body?.stream || false,
      error: errorMessage,
      retries: req._retryInfo?.retries || 0,
      retryErrors: req._retryInfo?.retryErrors || [],
      restarted: req._retryInfo?.restarted || false,
      backend: req._backend || 'local'
    };

    // Track request stats for analytics
    requestStatsAccum.total++;
    if (res.statusCode < 400) {
      requestStatsAccum.ok++;
    } else {
      requestStatsAccum.err++;
    }
    const sc = String(res.statusCode);
    requestStatsAccum.statusCodes[sc] = (requestStatsAccum.statusCodes[sc] || 0) + 1;

    addRequestLog(entry);
    return origEnd.apply(this, [chunk, ...args]);
  };

  next();
});

// Serve static files from the UI build
const UI_BUILD_PATH = join(PROJECT_ROOT, 'ui', 'dist');
if (existsSync(UI_BUILD_PATH)) {
  app.use(express.static(UI_BUILD_PATH));
}

app.use('/api/media', createMediaRouter({ dataDir: RUNTIME_PATHS.dataDir }));

// Configuration
const CONFIG_PATH = RUNTIME_PATHS.configPath;
const MODELS_DIR = RUNTIME_PATHS.modelsDir;
const resolveModelCapabilities = createModelCapabilityResolver(MODELS_DIR);
const CONTAINER_NAME = process.env.DISTROBOX_CONTAINER || 'llama-rocm-7rc-rocwmma';
const API_PORT = process.env.API_PORT || 3001;
const LLAMA_PORT = process.env.LLAMA_PORT || 8080;

// How long to wait for the engine after we have just launched it ourselves.
//
// On the packaged appliance the engine does not start in-process: it starts a
// container, and distrobox re-runs its own initialization every time that
// container goes from stopped to running. On a cold container that takes
// minutes -- it upgrades util-linux and pam, and the first attempt at that
// transaction fails and only succeeds on distrobox's retry. At the old 60s the
// manager gave up in the middle of a start that was progressing normally,
// killed it, and reported a bare "exit code 125" with no cause, which reads as
// a crash rather than a timeout.
//
// The wait polls /health and returns the moment the engine answers, so a
// generous ceiling costs a healthy machine nothing; it only changes how long a
// genuinely slow first start is allowed to take before being called a failure.
const ENGINE_START_WAIT_MS = 300000;
const EMBED_PORT = process.env.EMBED_PORT || 5252;
const LLAMA_UI_URL = process.env.LLAMA_UI_URL || null; // Optional override for llama.cpp UI URL
const handleAudioTranscription = createAudioTranscriptionHandler({
  resolveModelCapabilities,
  chatCompletionsUrl: `http://127.0.0.1:${API_PORT}/api/v1/chat/completions`,
});
app.post('/api/v1/audio/transcriptions', handleAudioTranscription);
app.post('/v1/audio/transcriptions', handleAudioTranscription);

// Python venv for huggingface CLI (created by install.sh)
const VENV_PATH = join(PROJECT_ROOT, '.venv');
// Newer versions use 'hf', older versions use 'huggingface-cli'
const HF_CLI_PATH = existsSync(join(VENV_PATH, 'bin', 'hf'))
  ? join(VENV_PATH, 'bin', 'hf')
  : join(VENV_PATH, 'bin', 'huggingface-cli');

// State
let llamaProcess = null;
/** Launch attribution for the manager-owned llama child. */
const llamaLaunches = new WeakMap();
let embedProcess = null;
let embedRestartInProgress = false;
let embedIntentionalStop = false;
let downloadProcesses = new Map();
let currentMode = 'router'; // 'router' or 'single'
let currentPreset = null;
// On-demand context window for the Qwen4 worker (default-medium), epic T33072811df854:
// it serves at its configured window and steps up to 256k / 512k / 1M when a request's
// prompt + output reservation needs it. Declared here, before anything can write the
// models preset, because writeModelsPresetFile reads it.
const ctxLadder = new ContextLadder({
  applyContext: applyLadderContext,
  canAfford: ladderCanAfford,
  log: (msg) => addLog('system', `[ctx-ladder] ${DUO_WORKER_ID}: ${msg}`),
});
/** The window the ladder last applied to the worker's preset section (0 = none). */
let ladderCtxOverride = 0;
/** Arguments of the last writeModelsPresetFile call, so a ladder step rewrites it identically. */
let lastPresetFileArgs = null;
// The preset DS4 is actually serving, tracked separately from `currentPreset`.
//
// `currentPreset` is shared llama state: restartLlamaServer() sets it to null
// when it starts router mode. Once a llama server could be admitted BESIDE DS4
// (llamaFitsBesideDs4), that null began landing while DS4 was still serving, so
// ds4ModelIdsForPreset() returned [] and a request for the DS4 model itself no
// longer matched — it was routed to the co-resident llama, which answered
// "model not found" for an 87 GB model it had never loaded.
let ds4ActivePresetId = null;
// When ds4-server last finished serving a request. Eviction weighs this: an
// engine in active use is expensive to throw away (~87 GB to reload), while one
// nobody has touched for a long time is cheap to reload later.
let ds4LastServedAt = 0;
/** Idle time past which evicting DS4 is considered an acceptable cost (ms). */
const DS4_IDLE_EVICT_AFTER_MS = 600000;
// Below this context a co-resident llama is not useful enough to justify the
// memory, so DS4 eviction is reconsidered instead.
const DS4_CORESIDENT_MIN_CONTEXT = 8192;
// Incremented every time the ds4 engine is activated or deactivated. A request
// that fails while this has moved was killed by our own hot-swap, not by a
// broken backend, and is re-served internally instead of being failed.
let ds4SwapGeneration = 0;
/** Internal re-serve attempts after a hot-swap kills a ds4 request. */
const DS4_SWAP_MAX_RETRIES = 2;
// Which inference engine is currently serving: 'llama' (llama.cpp router/preset,
// the default) or 'ds4' (ds4-server, DeepSeek V4 Flash). Set by preset activation.
// While 'ds4', llama-server is stopped and the ds4 supervisor owns the box.
let currentEngine = ENGINE_TYPES.LLAMA;
// In-flight ds4 engine swap (activation or deactivation). While set, incoming
// OpenAI requests await it so mid-swap traffic is held and served after readiness
// rather than 404'd or mis-routed (established queue-during-swap operator rule).
// Cleared back to null once the swap settles. Resolves (never rejects) for awaiters.
let ds4SwapPromise = null;
// Settled adaptive-DS4 runtime state (set by activateDs4Exclusive's adaptive plan;
// cleared on deactivation). Exposes the operator's TARGET (configured max context +
// streaming policy) alongside the EFFECTIVE settled config (the context + streaming
// the ladder actually landed on and is serving), plus a status the UI surfaces
// ('loading' | 'ready' | 'exhausted'). See ds4-adaptive.js.
let ds4SettledRuntime = null;

/**
 * Strata's routing and runtime state (the DS4 equivalents are the loose `ds4*`
 * variables above, whose names are pinned by tests). `runtime` is
 * `{status:'loading'|'ready'|'swapping'|'exhausted'|'stop-unconfirmed', presetId,
 * backend:'cuda'|'hip'|null, attempts:[{backend,outcome}], settledAt, cuda:null}`.
 * The cuda* fields are reserved for the CUDA backend leaf (S3); nothing here sets them yet.
 */
const strataState = {
  activePresetId: null, swapPromise: null, swapGeneration: 0, lastServedAt: 0, deadSinceMs: 0,
  runtime: null,
  cudaLeaseId: null, cudaCard: null, idleSinceMs: null, cudaFailedAt: null,
  memAvailableBeforeSpawn: 0,
  // Start of Strata's idle streak for the HIP grow-back decision (strataGrowDecision).
  growIdleSinceMs: null,
  // Prefill watchdog state ({reqId, read, total, since, cancelledAt}, strataPrefillVerdict); null when not reading.
  prefillWatch: null,
  // Lane hold armed by a prefill cancel (holdStrataLane); null when the lane is free.
  prefillHold: null,
  // Backoff state while the runtime is `exhausted` ({since, attempts, nextAt, lastReason}); null when healthy.
  recovery: null,
};

/**
 * One handle per exclusive engine (an engine that owns the box while active:
 * llama-server is stopped, one generation slot, other models offload or 503).
 * Only one is active at a time (`currentEngine`). DS4's entry reads the DS4
 * state above through accessors so its names and behaviour stay as they were;
 * request routing, the swap gate, drain and deactivation go through this handle
 * so a second exclusive engine can be added as one more entry (see
 * docs/Designs/StrataEngine.md §2.2).
 *
 * `armSwapGate({force})` arms the traffic gate and returns its settle function,
 * or null when a swap is already in flight and `force` is not set.
 * `admitsLlamaBeside(rawModel)` says whether a request for a llama model may be
 * served by a co-resident llama beside this engine.
 */
const EXCLUSIVE_ENGINES = {
  [ENGINE_TYPES.DS4]: {
    type: 'ds4',
    label: 'DS4',
    servesMessages: false,
    servesCompletions: true,
    exactIds: false,
    activePresetId: () => ds4ActivePresetId || currentPreset,
    modelIds: () => ds4ModelIdsForPreset(ds4ActivePresetId || currentPreset),
    displayName: () => config.presets?.[currentPreset]?.name || currentPreset || 'ds4',
    port: () => resolveDs4Config(config, RUNTIME_ENV).port,
    swapPromise: () => ds4SwapPromise,
    swapGeneration: () => ds4SwapGeneration,
    armSwapGate: ({ force = false } = {}) => {
      if (ds4SwapPromise && !force) return null;
      let releaseGate;
      ds4SwapPromise = new Promise((resolve) => { releaseGate = resolve; });
      return () => { releaseGate(); ds4SwapPromise = null; };
    },
    markServed: () => { ds4LastServedAt = Date.now(); },
    lastServedAt: () => ds4LastServedAt,
    supervisor: () => getDs4Supervisor(),
    health: () => getDs4Health(),
    runtime: () => ds4SettledRuntime,
    refForModel: (model) => ds4PresetForModel(config, model),
    activate: (presetId, preset) => activateDs4Exclusive(presetId, preset),
    stop: () => stopDs4Server(),
    clear: () => { ds4SettledRuntime = null; ds4ActivePresetId = null; ds4SwapGeneration += 1; },
    admitsLlamaBeside: (rawModel) => rawModel === BIG_ALIAS || rawModel === SMALL_ALIAS,
    deactivate: () => deactivateExclusive(EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4]),
  },
  [ENGINE_TYPES.STRATA]: {
    type: 'strata',
    label: 'Strata',
    servesMessages: true,
    servesCompletions: false,      // serve/server.py has chat, messages, responses — no /v1/completions
    exactIds: true,
    activePresetId: () => strataState.activePresetId,
    modelIds: () => strataModelIdsForPreset(strataState.activePresetId),
    displayName: () => config.presets?.[strataState.activePresetId]?.name || strataState.activePresetId || 'strata',
    port: () => strataConfig().port,
    swapPromise: () => strataState.swapPromise,
    swapGeneration: () => strataState.swapGeneration,
    armSwapGate: ({ force = false } = {}) => {
      if (strataState.swapPromise && !force) return null;
      let releaseGate;
      strataState.swapPromise = new Promise((resolve) => { releaseGate = resolve; });
      return () => { releaseGate(); strataState.swapPromise = null; };
    },
    markServed: () => { strataState.lastServedAt = Date.now(); },
    lastServedAt: () => strataState.lastServedAt,
    supervisor: () => getStrataSupervisor(),
    health: () => getStrataSupervisor().health(),
    runtime: () => strataState.runtime,
    refForModel: (model) => strataPresetForModel(config, model),
    activate: (presetId, preset) => activateStrataSingleFlight(presetId, preset),
    stop: () => stopStrataServer(),
    clear: () => { strataState.runtime = null; strataState.activePresetId = null; strataState.swapGeneration += 1; },
    admitsLlamaBeside: () => true,
    deactivate: () => deactivateExclusive(EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA]),
  },
};

/** Per-engine throttled recovery probes for exclusiveUnavailableBody, keyed by engine type. */
const exclusiveRecoveryProbes = new Map();

/**
 * Persist the exclusive preset that just settled 'ready' so the next manager boot
 * can re-activate it (see selectBootExclusive). Cleared by deactivateExclusive.
 * @param {string} presetId Preset id that is now serving.
 */
function rememberExclusivePreset(presetId) {
  if (!presetId || config.lastExclusivePreset === presetId) return;
  config.lastExclusivePreset = presetId;
  try { saveConfig(config); } catch (err) { console.warn(`[exclusive] could not persist last preset: ${err.message}`); }
}

/** @returns {object|null} the handle of the exclusive engine currently owning the box, else null. */
function activeExclusive() { return EXCLUSIVE_ENGINES[currentEngine] || null; }

/**
 * 503 body when an exclusive engine failed to load (runtime exhausted or its
 * stop was not confirmed), else null. Local requests get this instead of a
 * doomed proxy attempt that would surface as a 502.
 * 'exhausted' is sticky, so if the engine has since come up outside the ladder
 * (operator start, updater restart, supervisor) a throttled health probe (at most
 * once per 5 s per engine) flips the runtime back to 'ready'.
 * @param {object} engine An EXCLUSIVE_ENGINES handle.
 * @returns {Promise<object|null>} Error body for a 503, or null when the engine is usable.
 */
async function exclusiveUnavailableBody(engine) {
  const status = engine.runtime()?.status;
  if (status !== 'exhausted' && status !== 'stop-unconfirmed') return null;
  let probe = exclusiveRecoveryProbes.get(engine.type);
  if (!probe) {
    probe = createThrottledProbe(async () => (await engine.health())?.status === 'ok', 5000);
    exclusiveRecoveryProbes.set(engine.type, probe);
  }
  if (await probe()) {
    const rt = engine.runtime();
    if (rt && (rt.status === 'exhausted' || rt.status === 'stop-unconfirmed')) {
      rt.status = 'ready';
      console.log(`[${engine.type}] engine healthy again; clearing sticky ${status} status`);
    }
    return null;
  }
  return exclusiveUnavailable503Body(engine.label, engine.displayName(), status);
}

/**
 * Wait for any in-flight exclusive-engine swap (activation or deactivation) to
 * settle, so mid-swap requests are held rather than 404'd or mis-routed.
 * @returns {Promise<void>}
 */
async function exclusiveSwapsSettled() {
  for (const e of Object.values(EXCLUSIVE_ENGINES)) {
    const p = e.swapPromise();
    if (p) { try { await p; } catch { /* settle */ } }
  }
}
let lastUsedModel = null;   // most recently used model name
let lastUsedModelTime = 0;  // timestamp of last use
// When the router process last started. Idle time is measured from the LATER of
// this and lastUsedModelTime, so an engine that has never served a request is
// not treated as idle since the epoch. See api/idle-shutdown.js.
let llamaStartedAt = 0;
let activeLocalModel = null; // model currently being processed/loaded on local backend
// Background-refreshed snapshot of the models the local router currently has resident,
// as [{ id, sizeBytes }]. Read synchronously on the routing hot path by the
// protect-resident offload gate (see protect-resident.js) so that gate never does I/O.
// Refreshed off the hot path by refreshLoadedModelsSnapshot(); stale-on-error (kept, not
// cleared) so a transient router blip can't toggle protection and cause an evict/reload.
let loadedModelsSnapshot = [];
let idleShutdown = false;   // true when server was stopped due to idle timeout

const llamaQueue = new PriorityRequestQueue(1); // default: 1 concurrent request

// Timestamp of the most recent LOCAL request completion (slot release). Used by the
// queue-admission policy to tell a deep-but-DRAINING queue (completions still happening)
// from a STALLED/wedged model (nothing completing while the backlog grows). Seeded to the
// process start time so a first request that wedges before anything ever completes still
// trips the stall guard once the queue is deep.
let lastLocalCompletionAt = Date.now();

// Stall watchdog defaults: if a local request gets no token for this long, abort it.
// `localStallMs` in config.json overrides the default; 0 disables the watchdog.
const DEFAULT_LOCAL_STALL_MS = 60_000;
const STALL_WATCHDOG_INTERVAL = 5_000;

// === Conversation affinity ========================================================
// Stable caller identities remain opaque and are scoped by Authorization. Clients
// without the extension use a hashed conversation head, which remains unchanged as
// turns grow and fixes the former per-turn prefix-key drift. The initial user turn is
// pinned so its KV state cannot be selected from a slot owned by another scope.
const slotAffinity = new SlotAffinityRegistry({ maxLineages: 256 });
const modelSlotCapabilityCache = new Map();

/** Cache one router descriptor's concrete slot-operation support. */
function rememberModelSlotCapability(model) {
  const supported = modelSupportsSlotOperations(model);
  if (model?.id) modelSlotCapabilityCache.set(model.id, { supported, checkedAt: Date.now() });
  return supported;
}

/**
 * Resolve whether the concrete router child implements llama.cpp `/slots`.
 * Multimodal/mmproj children return 501 for those operations; lookup failures
 * disable affinity safely without affecting ordinary generation.
 */
async function modelHasSlotOperations(modelId) {
  const cached = modelSlotCapabilityCache.get(modelId);
  if (cached && Date.now() - cached.checkedAt < 30_000) return cached.supported;
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/models`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return false;
    const payload = await response.json();
    const descriptor = (payload.data || []).find(model => model.id === modelId);
    return rememberModelSlotCapability(descriptor);
  } catch {
    return false;
  }
}

/**
 * Check the deployed router's own build before enabling Qwen4 multimodal slots.
 * Only the locally qualified build and text-only chat payloads are eligible.
 * @param {string} model Concrete router model id.
 * @param {Object[]} messages Normalized chat messages.
 * @returns {Promise<boolean>} Whether the vetted text persistence path is available.
 */
async function vettedQwenTextSlots(model, messages) {
  if (currentMode !== 'router' || llamaQueue.concurrency !== 1 || !/qwen4-35b-a3b/i.test(model)
    || !messages.every(msg => msg && (typeof msg.content === 'string' || msg.content == null
      || (Array.isArray(msg.content) && msg.content.every(part => part?.type === 'text'))))) return false;
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/props`, { signal: AbortSignal.timeout(3000) });
    return response.ok && (await response.json()).build_info === 'b13057-05446fd8b';
  } catch {
    return false;
  }
}

// Slot count for the loaded llama-server (cached). Discovered by hitting /slots.
// Default 4 (matches the n_parallel we observed) until we can probe.
let llamaSlotCount = 4;
let _slotCountProbed = false;
async function probeSlotCount(model) {
  if (_slotCountProbed) return;
  try {
    const r = await fetch(`http://localhost:${LLAMA_PORT}/slots?model=${encodeURIComponent(model)}`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return;
    const data = await r.json();
    if (Array.isArray(data) && data.length > 0) {
      llamaSlotCount = data.length;
      _slotCountProbed = true;
      console.log(`[prefix-cache] Detected ${llamaSlotCount} llama.cpp slots for ${model}`);
    }
  } catch { /* ignore */ }
}

/** Resolve and assign a scope-safe, stable conversation lineage. */
function lookupOrAssignSlot(model, body, headers, slotCount = llamaSlotCount, useOpenCodeSession = false) {
  const openCodeSession = useOpenCodeSession ? headers?.['x-opencode-session-id'] : undefined;
  const openCodeKey = typeof openCodeSession === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(openCodeSession)
    ? `opencode:${openCodeSession}` : undefined;
  const identity = deriveConversationCacheIdentity({
    explicitKey: body?.conversation_cache_key ?? body?.prompt_cache_key ?? openCodeKey,
    messages: body?.messages,
  });
  if (!identity) return null;
  const scope = deriveCacheScope(headers);
  const lineageKey = conversationLineageKey({
    scopeId: scope.id,
    resolvedModel: model,
    conversationCacheKey: identity.key,
  });
  const assignment = slotAffinity.assign({ model, lineageKey, scopeId: scope.id, slotCount });
  return { ...assignment, key: lineageKey, lineageKey, scopeId: scope.id, identitySource: identity.source };
}

// === Slot KV-cache disk persistence =================================================
// The `--models-dir` router evicts + reloads child llama-server processes as
// models are swapped under MODELS_MAX (the 65GB gpt-oss-120b is the worst hit).
// Every reload drops all per-slot KV caches, so a previously-warmed conversation
// is re-prefilled COLD on its next turn — the dominant latency cost on this box.
// llama.cpp can persist a slot's KV cache to disk (`--slot-save-path` +
// `POST /slots/{id}?action=save|restore`). We save the active conversation's
// slot after each completed local request and, on a later request whose slot is
// cold (i.e. the child was reloaded since), restore it BEFORE proxying so the
// already-seen prefix is skipped instead of re-prefilled.
//
// SLOT_SAVE_DIR must match the router's --slot-save-path. distrobox shares $HOME,
// so the host path and the in-container path are identical; the router writes the
// dumps and this manager (running on the host) reads their sizes / evicts them.
const SLOT_SAVE_DIR = RUNTIME_PATHS.slotCacheDir;
const SLOT_CACHE_DEFAULTS = { enabled: true, maxBytes: 24 * 1024 * 1024 * 1024, maxCount: 64 };
try { mkdirSync(SLOT_SAVE_DIR, { recursive: true }); } catch { /* best-effort */ }
const slotCacheRegistry = new DurableSlotCacheRegistry({
  directory: SLOT_SAVE_DIR,
  maxBytes: SLOT_CACHE_DEFAULTS.maxBytes,
  maxCount: SLOT_CACHE_DEFAULTS.maxCount,
});
try { slotCacheRegistry.load(); } catch { /* corrupt or inaccessible storage fails cold */ }
const modelCompatibilityCache = new Map();
const preparedContexts = new PreparedContextStore({
  ttlMs: 15 * 60_000,
  maxEntries: 128,
  maxEntriesPerScope: 32,
});

/** Resolve the effective slot-cache config (config.slotCache overrides defaults). */
function slotCacheCfg() {
  return { ...SLOT_CACHE_DEFAULTS, ...(config?.slotCache || {}) };
}

/** Resolve a short-lived fingerprint of live model/template/tokenizer properties. */
async function modelCompatibilityHash(model) {
  return (await modelServingRevisions(model)).compatibility;
}

/**
 * Resolve the short-lived compatibility and tokenizer revisions of one concrete
 * model from a single live `/props` probe. Both revisions share the cache entry
 * so timing evidence and cache fingerprints always describe the same probe.
 *
 * @param {string} model Concrete resolved model id.
 * @returns {Promise<{compatibility:string,tokenizer:string|null}>} Serving revisions.
 */
async function modelServingRevisions(model) {
  const cached = modelCompatibilityCache.get(model);
  if (cached && Date.now() - cached.checkedAt < 60_000) return cached;
  let props = null;
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/props?model=${encodeURIComponent(model)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) props = await response.json();
  } catch { /* a conservative model-only fingerprint still prevents cross-model reuse */ }
  const hash = compatibilityFingerprint({
    resolvedModel: model,
    engine: ENGINE_TYPES.LLAMA,
    template: props?.chat_template ?? props?.default_generation_settings?.chat_template ?? null,
    tokenizer: props ? {
      model: props['tokenizer.ggml.model'] ?? props?.tokenizer?.model ?? null,
      vocabulary: props.n_vocab ?? props?.tokenizer?.n_vocab ?? null,
      bos: props.bos_token ?? null,
      eos: props.eos_token ?? null,
    } : null,
    projector: props?.modalities ?? props?.model_meta?.projector ?? null,
    adapters: props?.adapters ?? null,
    runtime: { build: props?.build_info ?? null, settings: props?.default_generation_settings ?? null },
  });
  const revisions = { compatibility: hash, tokenizer: tokenizerRevision(props), checkedAt: Date.now() };
  modelCompatibilityCache.set(model, revisions);
  return revisions;
}

/**
 * Restore a conversation's saved slot dump into its assigned llama.cpp slot when
 * that slot is cold (empty + idle), e.g. right after a child reload. Skips warm
 * or busy slots (shouldRestoreSlot). Best-effort: any failure falls through to a
 * normal cold prefill. MUST be called while holding the local queue slot so no
 * other local request races the slot. Returns true iff a restore was performed.
 * @param {string} model - The requested model id (router child to target).
 * @param {{slotId:number,key:string}|null} slotAssignment - From lookupOrAssignSlot.
 */
async function maybeRestoreSlot(model, slotAssignment) {
  if (!slotCacheCfg().enabled) return false;
  if (!slotAssignment || slotAssignment.slotId == null || !slotAssignment.key) return false;
  const rec = slotCacheRegistry.find({
    scopeId: slotAssignment.scopeId,
    resolvedModel: model,
    lineageKey: slotAssignment.lineageKey,
    compatibilityHash: slotAssignment.compatibilityHash,
  });
  if (!rec) return false;
  try {
    // Probe the assigned slot's current state to decide cold-vs-warm.
    const slots = await fetchModelSlotsWhenReady({
      baseUrl: `http://localhost:${LLAMA_PORT}`,
      model,
      signal: AbortSignal.timeout(MODEL_LOAD_WAIT_MS),
      waitForReady: readyModel => waitForModelReady(readyModel, { label: 'slot-cache' }),
    });
    const slotState = slots?.find(slot => slot.id === slotAssignment.slotId) || null;
    if (!slotState || slotState.is_processing) return false;
    if (slotAssignment.hit && !shouldRestoreSlot({ savedFile: rec, slotState })) return false;
    const restored = await restoreModelSlotWhenReady({
      baseUrl: `http://localhost:${LLAMA_PORT}`,
      model,
      slotId: slotAssignment.slotId,
      filename: rec.filename,
      signal: AbortSignal.timeout(MODEL_LOAD_WAIT_MS),
      waitForReady: readyModel => waitForModelReady(readyModel, { label: 'slot-cache' }),
    });
    if (restored) {
      console.log(`[slot-cache] RESTORE model=${model} slot=${slotAssignment.slotId} file=${rec.filename} n_restored=${restored.n_restored ?? '?'}`);
      return true;
    }
    // Restore failed (missing/stale dump, ctx mismatch). Drop the dangling record.
    console.warn(`[slot-cache] restore failed slot=${slotAssignment.slotId} file=${rec.filename}`);
    slotCacheRegistry.invalidate({
      scopeId: slotAssignment.scopeId,
      resolvedModel: model,
      lineageKey: slotAssignment.lineageKey,
    });
  } catch { /* best-effort */ }
  return false;
}

// Last generation verified to own each vetted physical slot.
const vettedSlotOwners = new Map();

/**
 * Read the trusted local slot task ids for a serialized generation.
 * @param {string} model Concrete router model id.
 * @returns {Promise<Object[]|null>} Slot records, or null on probe failure.
 */
async function readPersistenceSlots(model) {
  try {
    const url = `http://localhost:${LLAMA_PORT}/slots?model=${encodeURIComponent(model)}`;
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    const slots = await response.json();
    return Array.isArray(slots) ? slots : null;
  } catch {
    return null;
  }
}

/**
 * Publish a completed local request's snapshot while it still owns the queue.
 * A staged write can fail without replacing the previous usable file.
 * @param {string} model Concrete router model id.
 * @param {Object} assignment Manager-owned conversation slot assignment.
 * @param {Object[]|null} before Trusted slot state before inference.
 * @returns {Promise<void>} Resolves even if best-effort persistence fails.
 */
async function saveSlotAfterRequest(model, assignment, before) {
  if (!before || !assignment || llamaQueue.concurrency !== 1 || !slotCacheCfg().enabled) return;
  const after = await readPersistenceSlots(model);
  const old = before.find(slot => slot.id === assignment.slotId);
  const next = after?.find(slot => slot.id === assignment.slotId);
  if (!old || !next || next.is_processing || next.id_task == null || old.id_task === next.id_task
    || after.some(slot => slot.is_processing || (slot.id !== next.id
      && before.find(previous => previous.id === slot.id)?.id_task !== slot.id_task))) return;

  vettedSlotOwners.set(`${model}:${assignment.slotId}`, {
    task: next.id_task,
    lineage: assignment.lineageKey,
  });
  const filename = slotCacheFilename(`${assignment.key}:${assignment.compatibilityHash}`);
  const staging = slotCacheFilename(randomUUID());
  const stagePath = join(SLOT_SAVE_DIR, staging);
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/slots/${assignment.slotId}?action=save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: staging, model }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return;
    const result = await response.json();
    if (result.id_slot !== assignment.slotId || !(result.n_saved > 0)) return;
    const saved = (await readPersistenceSlots(model))?.find(slot => slot.id === assignment.slotId);
    if (!saved || saved.is_processing || saved.id_task !== next.id_task) return;
    const bytes = statSync(stagePath).size;
    if (!bytes || bytes > slotCacheCfg().maxBytes) return;
    renameSync(stagePath, join(SLOT_SAVE_DIR, filename));
    slotCacheRegistry.put({
      filename,
      scopeId: assignment.scopeId,
      lineageKey: assignment.lineageKey,
      resolvedModel: model,
      compatibilityHash: assignment.compatibilityHash,
      prefixHash: assignment.prefixHash,
      slotId: assignment.slotId,
      savedAt: Date.now(),
    });
    console.log(`[slot-cache] SAVE model=${model} slot=${assignment.slotId} file=${filename} n_saved=${result.n_saved}`);
  } catch { /* best-effort */ }
  finally {
    try { unlinkSync(stagePath); } catch { /* already moved or never created */ }
  }
}

// === Pre-tokenization queue =========================================================
// Tokenizing happens on CPU; while a request waits in the local queue for the
// GPU to be free, we can spend that CPU time tokenizing its prompt. Results
// are stashed on the activeRequest entry and (when present) sent to llama.cpp
// as a pre-tokenized `prompt` array so its own tokenizer pass is skipped.
//
// Tokenization is best-effort: if it fails (model not loaded, timeout, etc.)
// we silently fall through to letting llama.cpp tokenize as normal.
async function preTokenize(model, messages, signal) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  // Flatten messages to a single string for tokenize — llama.cpp's /tokenize
  // doesn't know the chat template, so this gives an approximate count + the
  // raw text token IDs we can use for cache key chunking later.
  let text = '';
  for (const m of messages) {
    const role = m.role || '';
    const c = m.content;
    text += `\n${role}: `;
    if (typeof c === 'string') text += c;
    else if (Array.isArray(c)) text += c.map(p => p.type === 'text' ? p.text : '').join('');
  }
  try {
    const r = await fetch(`http://localhost:${LLAMA_PORT}/tokenize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: text, model, add_special: false }),
      signal: signal || AbortSignal.timeout(15000)
    });
    if (!r.ok) return null;
    const data = await r.json();
    if (Array.isArray(data?.tokens)) return data.tokens;
    return null;
  } catch { return null; }
}

// Remote backend load balancing
const backendQueues = new Map();  // backend.id -> RequestQueue
const backendStats = new Map();   // backend.id -> { totalRequests, successRequests, errorRequests, ... }
let offloadCounter = 0; // rolling counter for percentage-based offloading
const contextRoutingStats = { offloadSuppressedLocalOnly: 0, localOnlyRejected: 0 };

function initBackendQueues() {
  backendQueues.clear();
  const dir = config?.backends?.directory || [];
  for (const backend of dir) {
    backendQueues.set(backend.id, new PriorityRequestQueue(backend.maxConcurrentRequests || 5));
    if (!backendStats.has(backend.id)) {
      backendStats.set(backend.id, {
        id: backend.id,
        totalRequests: 0,
        successRequests: 0,
        errorRequests: 0,
        totalPromptTokens: 0,
        totalCompletionTokens: 0,
        totalCostUsd: 0,
        totalDurationMs: 0,
        avgTokPerSec: 0,
        lastUsed: null,
        recentLatencies: []
      });
    }
  }
}

// ── Alias inventory sources ──────────────────────────────────────────────────
// Alias resolution is pure (see api/model-aliases.js): it needs the world injected
// as an `Inventory`. The two pieces that are expensive or not otherwise persisted
// are cached here so the routing hot path never touches the filesystem or network.

/** TTL for the cached local model-name list used to expand `host:'local'` globs. */
const LOCAL_MODEL_NAMES_TTL_MS = 30_000;

/** @type {{names: string[], bytes: Object<string, number>, at: number}} last scan of the models directory. */
let localModelNamesCache = { names: [], bytes: {}, at: 0 };

/**
 * Bare local model names for alias glob expansion, cached for
 * {@link LOCAL_MODEL_NAMES_TTL_MS} because `scanLocalModels()` walks the models
 * directory. A failed scan keeps the previous list rather than reporting "no local
 * models", which would silently strip every local target out of every alias.
 *
 * @param {boolean} [force] rescan immediately, ignoring the TTL.
 * @returns {string[]} local model names (possibly empty on a cold, failed first scan).
 */
function localModelNames(force = false) {
  const now = Date.now();
  if (!force && now - localModelNamesCache.at < LOCAL_MODEL_NAMES_TTL_MS) return localModelNamesCache.names;
  try {
    const models = scanLocalModels().filter(m => m?.name);
    localModelNamesCache = {
      names: models.map(m => m.name),
      bytes: Object.fromEntries(models.map(m => [m.name, m.size])),
      at: now,
    };
  } catch {
    localModelNamesCache = { ...localModelNamesCache, at: now };
  }
  return localModelNamesCache.names;
}

/** Local model name → GGUF bytes, from the same TTL cache as localModelNames(). */
function localModelBytes() {
  localModelNames();
  return localModelNamesCache.bytes || {};
}

/**
 * Per-backend model catalogs, keyed by backend id, populated whenever a backend is
 * probed or tested. Only glob targets (`{host:'<backend>', model:'qwen*'}`) consult
 * it — an exact target expands to itself without any inventory lookup — so an empty
 * cache degrades to "exact alias targets still route, globs match nothing yet".
 * @type {Map<string, string[]>}
 */
const remoteModelsCache = new Map();

/**
 * Advertised context window per model, per backend, from the same probe that fills
 * {@link remoteModelsCache}. Kept separately so the name-only cache keeps its shape
 * and its glob-expansion behaviour.
 * @type {Map<string, Object<string, number>>}
 */
const remoteModelWindowsCache = new Map();

/**
 * Every remote window this box has been told, flattened across backends.
 *
 * A model id served by two backends resolves to the SMALLEST window between them,
 * for the same reason an alias takes the smallest of its targets: a request may
 * reach either, so only the smaller is safe to promise.
 *
 * @returns {Object<string, number>} model id to window.
 */
function knownRemoteWindows() {
  const merged = {};
  for (const windows of remoteModelWindowsCache.values()) {
    for (const [id, window] of Object.entries(windows || {})) {
      merged[id] = merged[id] === undefined ? window : Math.min(merged[id], window);
    }
  }
  return merged;
}

/**
 * Record a backend's advertised model list for alias glob expansion.
 *
 * @param {string} backendId backend the list belongs to.
 * @param {string[]|undefined} models model names reported by the backend.
 * @returns {void}
 */
function cacheRemoteModels(backendId, models, windows) {
  if (!backendId || !Array.isArray(models)) return;
  remoteModelsCache.set(backendId, models.filter(m => typeof m === 'string' && m));
  if (windows && typeof windows === 'object') remoteModelWindowsCache.set(backendId, windows);
}

/**
 * Snapshot the live world alias resolution needs injected: the local model catalog,
 * the preset table, what the local router currently has resident, and every backend's
 * eligibility plus its cached model catalog.
 *
 * `available` maps onto the circuit breaker: a backend whose circuit is open is not
 * reachable right now, so its candidates land in the COLD tier and stop counting as a
 * warm alternative that could hold a cold local load back.
 *
 * @returns {import('./model-aliases.js').Inventory} the inventory for this instant.
 */
function buildAliasInventory() {
  return {
    localModels: localModelNames(),
    presets: config.presets || {},
    // The active exclusive engine's preset is resident too: without it a warm remote could beat the local engine that is serving.
    residentModels: [...loadedModelsSnapshot.map(m => m.id), ...[activeExclusive()?.activePresetId()].filter(Boolean)],
    backends: (config.backends?.directory || []).map(b => ({
      id: b.id,
      enabled: !!b.enabled,
      tested: !!b.tested,
      remoteModels: remoteModelsCache.get(b.id) || [],
      available: !isBackendCircuitOpen(b.id),
    })),
  };
}

/**
 * @typedef {{
 *   name: string,
 *   candidates: import('./model-aliases.js').Candidate[],
 *   warm: import('./model-aliases.js').Candidate[],
 *   cold: import('./model-aliases.js').Candidate[],
 *   ranked: import('./model-aliases.js').Candidate[],
 *   localTarget: (string|null)
 * }} AliasRouting the resolved routing tiers for one alias request.
 *   ranked      — the tier routing may choose from: `warm` unless it is empty, else `cold`.
 *   localTarget — the concrete local model/preset the local engine would serve, or null
 *                 for a remote-only alias.
 */

/**
 * Resolve a requested name through the alias table into its warm/cold routing tiers.
 *
 * This is the entry point every routing decision goes through. A name that is not a
 * configured alias — or an alias whose targets all resolve away (backend disabled,
 * untested, or a glob matching nothing) — returns null, and the caller treats the name
 * as a literal model exactly as it did before alias groups existed.
 *
 * @param {string} name the requested model name, which may be an alias.
 * @returns {AliasRouting|null} the routing tiers, or null when `name` is not a live alias.
 */
function resolveAliasRouting(name) {
  const inventory = buildAliasInventory();
  const candidates = resolveAliasCandidates(name, config, inventory);
  if (!candidates.length) return null;
  const { warm, cold } = partitionByWarmth(candidates, inventory);
  const ranked = warm.length ? warm : cold;
  const localTarget = (ranked.find(c => c.host === 'local') ?? candidates.find(c => c.host === 'local'))?.model ?? null;
  return { name, candidates, warm, cold, ranked, localTarget };
}

/**
 * Resolve an incoming request's model name through the alias table.
 *
 * Replaces the retired two-alias default-model resolver: where that mapped two hardcoded aliases onto a
 * single configured target, this maps ANY configured alias onto the concrete name the
 * LOCAL engine would serve, and hands back the routing tiers so the caller can pass
 * them into `resolveBackend()` instead of making it re-derive them from a name that no
 * longer identifies the alias.
 *
 * @param {string} rawModel the model name exactly as the client sent it.
 * @param {AliasRouting|null} [pinned] a smart alias's one-candidate routing that replaces
 *   the table lookup, e.g. from {@link smartRouting}. Omit for the normal table lookup.
 * An unknown `claude-*` name (Claude Code's built-in side requests) is served by a
 * resident local model instead, preferring default-medium's — see {@link claudeStandIn}.
 *
 * @returns {{requestedModel: string, aliasRouting: AliasRouting|null}} the name to serve
 *   locally (unchanged for a non-alias or remote-only alias) and the routing tiers.
 */
function resolveRequestModel(rawModel, pinned = null) {
  const aliasRouting = pinned ?? (typeof rawModel === 'string' ? resolveAliasRouting(rawModel) : null);
  if (aliasRouting) return { requestedModel: aliasRouting.localTarget ?? rawModel, aliasRouting };
  // Claude Code's built-in claude-* side requests (auto mode's safety checks) on this offline gateway.
  const standIn = claudeStandIn(rawModel, {
    known: localModelNames(),
    preferred: resolveAliasRouting('default-medium')?.localTarget ?? null,
    resident: buildAliasInventory().residentModels,
  });
  return { requestedModel: standIn ?? rawModel, aliasRouting: null };
}

/**
 * The model name `backend` must be sent for this request, or null when it cannot serve it.
 *
 * This replaces the retired per-backend mapping resolver and splits its two jobs cleanly:
 *
 * - For an ALIAS request the answer comes from the alias's own candidates, restricted to
 *   the tier being ranked. A backend not named by the alias cannot serve it — in
 *   particular `acceptsAny` is deliberately NOT consulted, so a catch-all host never
 *   absorbs an alias whose own targets are all down.
 * - For a DIRECT model request the only remaining mechanism is `backend.acceptsAny` (the
 *   migrated `'*'` mapping key), which names the model to send for anything.
 *
 * @param {{id: string, acceptsAny?: string}} backend the backend under consideration.
 * @param {AliasRouting|null|undefined} aliasRouting routing tiers when the request is an alias.
 * @returns {string|null} the remote model name to send, or null when this backend is out.
 */
function remoteTargetModel(backend, aliasRouting) {
  if (aliasRouting) {
    return aliasRouting.ranked.find(c => c.backendId === backend?.id)?.model ?? null;
  }
  const anyModel = typeof backend?.acceptsAny === 'string' ? backend.acceptsAny.trim() : '';
  return anyModel || null;
}

/**
 * Classify a resolved LOCAL model name against the configured presets: when it names an
 * existing ds4-engine preset, return the activation ref so callers can trigger exclusive
 * DS4 activation instead of a llama load; otherwise null (a llama model name or a llama
 * preset takes the normal llama path).
 *
 * This is the `kind: 'ds4'` classification from alias resolution, expressed over a single
 * concrete name so the direct-model-request path (which never resolves an alias) keeps
 * behaving identically.
 *
 * @param {{presets?: Object<string, object>}|null|undefined} cfg server config.
 * @param {string} modelName the already alias-resolved local model or preset name.
 * @returns {{presetId: string, preset: object}|null} the ds4 activation ref, or null.
 */
function ds4PresetForModel(cfg, modelName) {
  if (!cfg || typeof modelName !== 'string') return null;
  const preset = cfg.presets?.[modelName];
  if (preset && isDs4Preset(preset)) return { presetId: modelName, preset };
  // No stored preset: fall back to the GGUFs actually present in the ds4
  // directory. A downloaded DS4 is meant to be usable straight away — it shows
  // in the model list and loading it is what "request the model" means, with
  // exclusivity evicting the resident models. Requiring a hand-built preset is
  // what left a downloaded DS4 showing Available and still unusable.
  try {
    const ds4cfg = resolveDs4Config(cfg, RUNTIME_ENV);
    const files = listDs4GgufFiles(ds4cfg.ggufDir, { existsSync, readdirSync, statSync });
    return ds4ModelRef(modelName, files);
  } catch {
    return null;
  }
}

/**
 * Classify a resolved local model name as a Strata preset: Strata model ids are the
 * preset ids (exact match, no GGUF directory fallback like DS4).
 *
 * @param {{presets?: Object<string, object>}|null|undefined} cfg server config.
 * @param {string} modelName the already alias-resolved local model or preset name.
 * @returns {{presetId: string, preset: object, engine: string}|null} the activation ref, or null.
 */
function strataPresetForModel(cfg, modelName) {
  if (!cfg || typeof modelName !== 'string') return null;
  const preset = cfg.presets?.[modelName];
  if (preset && isStrataPreset(preset)) return { presetId: modelName, preset, engine: ENGINE_TYPES.STRATA };
  return null;
}

/** Model names (exact-matched, normalized) that route to the active Strata preset. */
function strataModelIdsForPreset(presetId) {
  const preset = config.presets?.[presetId];
  if (!preset) return presetId ? [presetId] : [];
  return [presetId, preset.name].filter(Boolean);
}

let strataDefaultsText;
/**
 * Read the packaged Strata defaults file once per process.
 * @param {string} p Defaults file path.
 * @returns {string|null} File text, or null when absent/unreadable.
 */
function readStrataDefaultsOnce(p) {
  if (strataDefaultsText === undefined) {
    try { strataDefaultsText = readFileSync(p, 'utf-8'); } catch { strataDefaultsText = null; }
  }
  return strataDefaultsText;
}

/** Resolved `config.strata` block (see strata-engine.js); `enabled` is false when unusable. */
function strataConfig() {
  // An empty/absent config.strata falls back to the packaged defaults file (read once, never persisted).
  const strata = effectiveStrataBlock(config.strata, { env: process.env, readText: readStrataDefaultsOnce });
  return resolveStrataConfig(strata === config.strata ? config : { ...config, strata }, {
    dataDirDefault: join(RUNTIME_PATHS.dataDir, 'strata'),
    // A HIP expert cache that cannot fit in RAM is refused here rather than swapping the box.
    memTotalBytes: memTotalBytes(), headroomBytes: ds4HeadroomBytes(),
  });
}

/**
 * Project a `default-big` / `default-small` alias group back down to the single scalar
 * target `/api/settings` has always carried, so the General tab keeps working unchanged.
 * The first usable target's model wins.
 *
 * @param {string} name the alias name (`default-big` or `default-small`).
 * @returns {string|null} the target model name, or null when the alias is unset.
 */
function defaultAliasTarget(name) {
  const targets = config.aliases?.[name]?.targets;
  if (!Array.isArray(targets)) return null;
  const hit = targets.find(t => typeof t?.model === 'string' && t.model.trim());
  return hit ? hit.model.trim() : null;
}

/**
 * Write a `/api/settings` scalar `defaultBigModel` / `defaultSmallModel` value through to
 * its alias group in single-target form. A blank or null value deletes the group, matching
 * the old "empty string clears the alias" behavior.
 *
 * The target is stored as `{host:'local', model}` because both legacy keys always named a
 * local model or preset. Unlike the retired default-model target validator, a llama preset
 * id is now accepted: an alias target may legitimately name a tuned launch config.
 *
 * @param {string} name the alias name to write (`default-big` or `default-small`).
 * @param {*} target the requested scalar target.
 * @returns {{ok: true, warnings: string[]}|{ok: false, error: string}} validation outcome.
 */
function setDefaultAliasTarget(name, target) {
  if (target !== null && target !== undefined && typeof target !== 'string') {
    return { ok: false, error: 'target must be a string or null' };
  }
  const model = typeof target === 'string' ? target.trim() : '';
  if (!model) {
    if (config.aliases) delete config.aliases[name];
    return { ok: true, warnings: [] };
  }
  const result = validateAlias(config, name, [{ host: 'local', model }], localModelNames());
  if (!result.ok) return result;
  if (!config.aliases || typeof config.aliases !== 'object') config.aliases = {};
  // This is a write-view onto the TARGET only. The group's GPU binding is carried over,
  // because retargeting default-big from the General tab must not silently unpin it from
  // the card the operator put it on.
  const existing = config.aliases[name];
  config.aliases[name] = {
    ...result.value,
    ...(typeof existing?.gpu === 'string' ? { gpu: existing.gpu } : {}),
    ...(Number.isSafeInteger(existing?.gpuPriority) ? { gpuPriority: existing.gpuPriority } : {}),
  };
  return { ok: true, warnings: result.warnings };
}

/**
 * Lowest authored target index this backend contributes to the ranked tier, used as the
 * final ranking tiebreak so an operator's target ordering decides between otherwise
 * indistinguishable backends.
 *
 * @param {{id: string}} backend the backend under consideration.
 * @param {AliasRouting|null|undefined} aliasRouting routing tiers when the request is an alias.
 * @returns {number} the authored order, or 0 when the request is not an alias.
 */
function aliasOrderFor(backend, aliasRouting) {
  if (!aliasRouting) return 0;
  const orders = aliasRouting.ranked.filter(c => c.backendId === backend?.id).map(c => c.order);
  return orders.length ? Math.min(...orders) : Number.MAX_SAFE_INTEGER;
}

// Conservative queue/offload estimates. Image cost is a fixed placeholder,
// while audio is charged by duration at the normalized 16 kHz mono PCM rate.
const IMAGE_INPUT_TOKEN_ESTIMATE = 1024;
const AUDIO_INPUT_TOKENS_PER_SECOND = 32;
const NORMALIZED_AUDIO_BYTES_PER_SECOND = 32_000;
const DEFAULT_AUDIO_DURATION_SECONDS = 30;
const TEXT_CHARS_PER_TOKEN_ESTIMATE = 4;

/**
 * Estimate decoded bytes represented by an inline base64 payload.
 *
 * @param {*} value raw base64 or data-URL value.
 * @returns {number} approximate decoded byte count, or zero when absent.
 */
function estimateBase64Bytes(value) {
  if (typeof value !== 'string' || !value) return 0;
  const commaIndex = value.indexOf(',');
  const encoded = (commaIndex >= 0 ? value.slice(commaIndex + 1) : value).trim();
  if (!encoded) return 0;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
}

/**
 * Estimate audio duration from explicit metadata or normalized inline bytes.
 * URL-only and malformed parts receive a documented nonzero fallback duration.
 *
 * @param {object} part OpenAI-compatible audio content part.
 * @returns {number} estimated positive duration in seconds.
 */
function estimateAudioDurationSeconds(part) {
  const descriptor = part?.input_audio || part?.audio_url || part?.audio || {};
  const explicitDuration = Number(
    descriptor.duration_seconds ?? descriptor.durationSec ?? part?.duration_seconds ?? part?.durationSec,
  );
  if (Number.isFinite(explicitDuration) && explicitDuration > 0) return explicitDuration;
  const decodedBytes = estimateBase64Bytes(descriptor.data);
  if (decodedBytes > 0) return Math.max(1, decodedBytes / NORMALIZED_AUDIO_BYTES_PER_SECOND);
  return DEFAULT_AUDIO_DURATION_SECONDS;
}

/**
 * Estimate request input tokens for queue admission and remote-offload sizing.
 * Text uses the existing four-characters heuristic, while every image and audio
 * part incurs a nonzero model-agnostic estimate.
 *
 * @param {object|null|undefined} body OpenAI-compatible request body.
 * @returns {number} non-negative estimated input token count.
 */
function estimateInputTokens(body) {
  let chars = 0;
  let multimodalTokens = 0;
  if (body?.messages && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      const content = msg.content;
      if (typeof content === 'string') chars += content.length;
      else if (Array.isArray(content)) {
        for (const c of content) {
          if (c.type === 'text') chars += (c.text || '').length;
          if (c.type === 'image_url' || c.type === 'input_image' || c.type === 'image') {
            multimodalTokens += IMAGE_INPUT_TOKEN_ESTIMATE;
          }
          if (c.type === 'input_audio' || c.type === 'audio_url' || c.type === 'audio') {
            multimodalTokens += Math.ceil(
              estimateAudioDurationSeconds(c) * AUDIO_INPUT_TOKENS_PER_SECOND,
            );
          }
        }
      }
    }
  } else if (body?.prompt) {
    chars = typeof body.prompt === 'string' ? body.prompt.length : JSON.stringify(body.prompt).length;
  }
  return Math.ceil(chars / TEXT_CHARS_PER_TOKEN_ESTIMATE) + multimodalTokens;
}

// Estimate how long a request will take locally based on recent performance
function estimateLocalProcessingMs(inputTokens) {
  // Get recent local prompt processing speed
  const recentLocal = tokenStats.recentRequests.filter(r => r.promptTokens > 10 && r.duration > 100);
  if (recentLocal.length < 3) return 0; // not enough data to estimate

  // Average prompt tokens per second from recent requests
  const promptSpeeds = recentLocal.slice(-10).map(r => r.promptTokens / (r.duration / 1000));
  const avgPromptTps = promptSpeeds.reduce((a, b) => a + b, 0) / promptSpeeds.length;
  if (avgPromptTps <= 0) return 0;

  // Estimated prompt processing time + queue wait
  const promptMs = (inputTokens / avgPromptTps) * 1000;
  const queueWaitMs = llamaQueue.pending > 0
    ? llamaQueue.pending * (recentLocal.slice(-5).reduce((s, r) => s + r.duration, 0) / Math.min(5, recentLocal.length))
    : 0;

  return promptMs + queueWaitMs;
}

/**
 * Resolve which backend should handle a request: the local engine, or one of the remote
 * backends the request's alias (or `acceptsAny` policy) makes eligible.
 *
 * @param {string} requestedModel the concrete model the LOCAL engine would serve.
 * @param {string} endpoint the OpenAI endpoint path, e.g. 'chat/completions'.
 * @param {object|null} body the request body, used only for size-based offload estimates.
 * @param {{localOnly?: boolean, aliasRouting?: AliasRouting|null, inboundRelay?:object|null, excludeBackendIds?:Set<string>}} [options] `aliasRouting`
 *   is the tiers resolved from the ORIGINAL request name; pass it explicitly whenever the
 *   alias name differs from `requestedModel`, since it cannot be re-derived from the
 *   resolved name. Omit it and it is derived from `requestedModel`. `excludeBackendIds`
 *   are remote backends that already refused this request (remote-failover.js).
 * @returns {object} a routing decision: `{remote:false}` for local, a remote routing
 *   envelope from `buildRemoteRouting()`, or a blocked marker (residency conflict, or a
 *   remote-only alias with no member available — see remoteOnlyAliasRouting()). A
 *   remote-only alias never gets a local routing: the raw alias would 400 in llama.cpp.
 */
function resolveBackend(requestedModel, endpoint, body, options = {}) {
  const aliasRouting = options.aliasRouting !== undefined ? options.aliasRouting : resolveAliasRouting(requestedModel);
  const routing = resolveBackendRoute(requestedModel, endpoint, body, { ...options, aliasRouting });
  if (routing.remote || routing.blocked) return routing;
  return remoteOnlyAliasRouting(routing, aliasRouting, endpoint, options);
}

/**
 * The routing policy behind resolveBackend(): offload checks, candidate ranking, and the
 * local fallback. It may return a local routing for a remote-only alias (every member
 * full or tripped); resolveBackend() corrects that, so call resolveBackend(), not this.
 *
 * @param {string} requestedModel see resolveBackend().
 * @param {string} endpoint see resolveBackend().
 * @param {object|null} body see resolveBackend().
 * @param {{localOnly?: boolean, aliasRouting?: AliasRouting|null, inboundRelay?:object|null}} [options] see resolveBackend().
 * @returns {object} a routing decision, as resolveBackend() documents.
 */
function resolveBackendRoute(requestedModel, endpoint, body, { localOnly = false, aliasRouting, inboundRelay = null, excludeBackendIds = new Set() } = {}) {
  const alias = aliasRouting !== undefined ? aliasRouting : resolveAliasRouting(requestedModel);
  const backends = config.backends || {};
  const desiredModels = desiredResidentModels();
  const residencyApplies = endpoint !== 'embeddings';
  if (!backends.enabled || !backends.directory?.length) {
    if (residencyApplies) {
      const residency = modelResidencyDecision({
        requestedModel,
        desiredModels,
        loadedModels: loadedModelsSnapshot,
        modelsMax: config.modelsMax || 2,
        hasViableRemote: false,
      });
      if (residency.action === 'reject') return blockedResidencyRouting(residency);
      if (residency.action === 'force-local') return { remote: false, forceLocal: true };
    }
    return { remote: false };
  }

  // Check for explicit backend prefix: "backendId/modelName"
  const slashIdx = requestedModel.indexOf('/');
  if (slashIdx > 0) {
    const prefix = requestedModel.substring(0, slashIdx);
    const explicitBackend = backends.directory.find(b => b.id === prefix && b.enabled && b.tested);
    if (explicitBackend) {
      if (localOnly) {
        contextRoutingStats.offloadSuppressedLocalOnly++;
        return { remote: false, localOnly: true, offloadSuppressed: true, suppressionReason: 'explicit_remote_backend' };
      }
      const remoteModel = requestedModel.substring(slashIdx + 1);
      return buildRemoteRouting(explicitBackend, remoteModel, endpoint, inboundRelay);
    }
  }

  // Evaluate offload policy
  const policy = backends.offloadPolicy || 'overflow';
  let shouldOffload = false;

  if (policy === 'manual') {
    // Only offload via explicit prefix (handled above)
    return { remote: false };
  }

  // Try a remote BEFORE taking the local slot when either the operator
  // configured prefer-remote (preferLocal=false) OR the local APU is thermally
  // throttled. preferLocal=false means "spread offloadable work to remote
  // whenever possible" — reserve the local slot for non-offloadable models. The
  // thermal case offloads work off the hot APU so it cools instead of holding
  // the request in the up-to-2-minute thermal dispatch pause. Either way we fall
  // back to local automatically if no remote candidate is viable (mapping
  // missing, circuit open, queue full, etc.).
  const preferLocal = backends.preferLocal !== false;
  // Memory pressure offloads for the same reason thermal pressure does: keep
  // clients served from a remote while the local box is too starved to take work.
  const pref = dispatchPreference({ preferLocal, thermalPaused: guardDispatchPaused || guardMemPaused });
  // Whether some enabled/tested/non-tripped/under-capacity remote backend can serve the
  // requested model. Computed once here and reused by both the try-remote-first path and the
  // protect-resident gate below (which both need it).
  const viableRemoteEndpointKey = endpoint.replace(/\//g, '/');
  const hasViableRemote = backends.directory.some(b => {
    if (!b.enabled || !b.tested) return false;
    if (isBackendCircuitOpen(b.id) || excludeBackendIds.has(b.id)) return false;
    if (b.supportedEndpoints && !b.supportedEndpoints.includes(viableRemoteEndpointKey)) return false;
    if (!remoteTargetModel(b, alias)) return false;
    const queue = backendQueues.get(b.id);
    if (queue && queue.active >= queue.concurrency) return false;
    return true;
  });

  // ── Alias warm gate ──────────────────────────────────────────────────────────
  // An alias ranks its WARM members only (see partitionByWarmth): a local target is
  // warm while it is resident, a remote target is warm while its backend is reachable.
  // The cold tier is a last resort, consulted only when nothing in the group is warm.
  //
  // The candidate filter below enforces that for remote members implicitly, because
  // remoteTargetModel() searches `alias.ranked`. This is the other half: when the warm
  // tier holds no LOCAL candidate, the alias's local target is cold, and loading it
  // would evict whatever is currently resident — so offload to the warm member instead.
  // That is what stops a conversational alias from evicting a resident 65GB model.
  //
  // Deliberately additive: it only ever sets shouldOffload, so an explicitly desired
  // resident model (checked immediately below) still outranks it.
  // A GPU reservation is taking the card this model runs on. Prefer a peer that can
  // actually serve it over waiting out the drain. Deliberately additive and gated on
  // hasViableRemote: a model with nowhere else to go falls through and PARKS in
  // acquireLocalSlot instead, because a reservation must never fail a caller's request.
  if (gpuDrainedModels.has(requestedModel) && hasViableRemote) {
    shouldOffload = true;
    console.log(`[routing] GPU drain: "${requestedModel}" is on a card being reserved away; serving from a peer`);
  }

  // Context ladder (Qwen4 worker): local-first even when preferLocal is false or the local
  // target is cold, because a peer serving it may have to swap out its own engine (drakemore
  // evicts Strata). Overflow to a peer only when the ladder would make this request wait,
  // drain in-flight work for a step-up, or cannot hold it in any affordable window.
  const ladderRoute = requestedModel === DUO_WORKER_ID && currentMode === 'router' && ctxLadder.base > 0;
  if (ladderRoute && hasViableRemote && ctxLadder.needsOverflow(body)) {
    shouldOffload = true;
    console.log(`[routing] ctx-ladder: "${requestedModel}" would wait or cannot fit locally; serving from a peer`);
  }

  if (!ladderRoute && alias && hasViableRemote && alias.warm.length > 0 && !alias.warm.some(c => c.host === 'local')) {
    shouldOffload = true;
    console.log(`[routing] alias warm-gate: '${alias.name}' has no warm local target; serving from a warm remote member rather than loading "${requestedModel}"`);
  }

  if (residencyApplies) {
    const residency = modelResidencyDecision({
      requestedModel,
      desiredModels,
      loadedModels: loadedModelsSnapshot,
      modelsMax: config.modelsMax || 2,
      hasViableRemote,
    });
    if (residency.action === 'force-local') {
      return { remote: false, forceLocal: true };
    }
    if (residency.action === 'reject' || (residency.action === 'offload' && localOnly)) {
      return blockedResidencyRouting(residency);
    }
    if (residency.action === 'offload') {
      shouldOffload = true;
      console.log(`[routing] desired residency: keeping ${residency.protectedModel} resident, offloading ${requestedModel}`);
    }
  }
  // The ladder model ignores only the preferLocal preference; a thermal/memory pause still offloads it.
  if ((!ladderRoute || guardDispatchPaused || guardMemPaused) && pref.tryRemoteFirst && hasViableRemote) {
    shouldOffload = true;
    console.log(`[routing] Try-remote (${pref.reason}): "${requestedModel}" has a viable remote backend; keeping local slot free`);
  }

  if (!shouldOffload) {
    if (policy === 'overflow') {
      // Offload when local queue is at capacity (active requests >= concurrency limit).
      // This triggers offload for the current request that would otherwise have to wait.
      shouldOffload = llamaQueue.active >= llamaQueue.concurrency;
    } else if (policy === 'threshold') {
      const queueDepth = backends.offloadThresholdQueueDepth ?? 2;
      const waitMs = backends.offloadThresholdWaitMs ?? 5000;
      shouldOffload = llamaQueue.pending >= queueDepth;
      // Estimate wait based on average recent request duration
      if (!shouldOffload && waitMs > 0) {
        const recentDurations = tokenStats.recentRequests.slice(-10).map(r => r.duration || 0);
        if (recentDurations.length > 0) {
          const avgDuration = recentDurations.reduce((a, b) => a + b, 0) / recentDurations.length;
          const estimatedWait = llamaQueue.pending * avgDuration;
          shouldOffload = estimatedWait > waitMs;
        }
      }
    } else if (policy === 'percentage') {
      const pct = backends.offloadPercentage || 0;
      if (pct > 0) {
        offloadCounter = (offloadCounter + 1) % 100;
        shouldOffload = offloadCounter < pct;
      }
    }
  }

  // Queue-overflow offload: if the local queue has reached its soft capacity and a viable
  // remote can serve this request, offload rather than piling onto a deep local queue (or
  // failing later with QUEUE_FULL in acquireLocalSlot). This mirrors the queue-admission
  // decision so an overflowing request that CAN go remote never has to wait behind a deep
  // local backlog. Models with no viable remote (e.g. gpt-oss-120b) fall through and queue
  // locally, where acquireLocalSlot keeps them queued (deeper) unless the model is stalled.
  if (!shouldOffload && hasViableRemote) {
    const _gc = guardCfg();
    const admission = queueAdmissionDecision({
      pending: llamaQueue.pending,
      active: llamaQueue.active,
      hasViableRemote: true,
      maxQueueDepth: _gc.maxQueueDepth,
      hardMax: _gc.maxQueueHardCeiling,
      msSinceLastCompletion: Date.now() - lastLocalCompletionAt,
      stallMs: _gc.queueStallMs,
    });
    if (admission.action === 'offload') {
      shouldOffload = true;
      console.log(`[routing] Queue-overflow offload: local queue pending=${llamaQueue.pending} >= ${_gc.maxQueueDepth}, offloading "${requestedModel}" to remote`);
    }
  }

  // For all policies: if a different model is currently being processed or was last used,
  // prefer offloading to avoid the expensive model-switch wait.
  // Uses activeLocalModel (what's in-flight right now) over lastUsedModel (last completed),
  // so we detect conflicts even while a heavy model is still loading.
  if (!shouldOffload && llamaQueue.active > 0) {
    const effectiveModel = activeLocalModel || lastUsedModel;
    if (effectiveModel && effectiveModel !== requestedModel) {
      shouldOffload = true;
      console.log(`[routing] Model-switch offload: local is processing "${effectiveModel}", request wants "${requestedModel}"`);
    }
  }

  // Estimate-based offload: if input is large and local processing would be slow,
  // offload to a remote backend even if the queue isn't full
  if (!shouldOffload && body && llamaQueue.active > 0) {
    const inputTokens = estimateInputTokens(body);
    const offloadThresholdMs = backends.offloadEstimateThresholdMs ?? 10000;
    if (inputTokens > 500) { // only estimate for non-trivial inputs
      const estimatedMs = estimateLocalProcessingMs(inputTokens);
      if (estimatedMs > offloadThresholdMs) {
        shouldOffload = true;
        console.log(`[routing] Offloading: ~${inputTokens} input tokens, estimated ${Math.round(estimatedMs)}ms local processing > ${offloadThresholdMs}ms threshold`);
      }
    }
  }

  // Protect-resident gate (anti-thrash for the big model). If a large model (e.g. the 65GB
  // gpt-oss-120b) is resident locally and the local slots are full, loading a DIFFERENT model
  // would evict it -> slow reload + amdgpu suspend-wedge risk. When a remote can serve this
  // request instead, offload it and keep the big model resident. This is an ADDITIONAL offload
  // reason layered on top of the policy checks above: it only fires when nothing else already
  // chose to offload, and is a strict no-op whenever no protected model is resident (or when a
  // free slot fits, or no viable remote exists) per protectResidentDecision().
  if (!shouldOffload) {
    const prCfg = backends.protectResident || {};
    const prDecision = protectResidentDecision({
      requestedModel,
      loadedModels: loadedModelsSnapshot,
      modelsMax: parseInt(process.env.MODELS_MAX) || 2,
      hasViableRemote,
      protectMinBytes: prCfg.minBytes ?? DEFAULT_PROTECT_MIN_BYTES,
      enabled: prCfg.enabled !== false,
    });
    if (prDecision.offload) {
      shouldOffload = true;
      const bigModel = prDecision.reason.replace(/^protect-resident:/, '');
      console.log(`[routing] protect-resident: keeping ${bigModel} resident, offloading ${requestedModel} to remote (${prDecision.reason})`);
    }
  }

  if (!shouldOffload) {
    return { remote: false, localOnly };
  }

  if (localOnly) {
    contextRoutingStats.offloadSuppressedLocalOnly++;
    console.log(`[routing] offload-suppressed(local_only): keeping "${requestedModel}" on the local lane`);
    return { remote: false, localOnly: true, offloadSuppressed: true, suppressionReason: 'local_only' };
  }

  // Pick best backend (must be enabled, tested, have capacity, and be able to serve the model)
  const endpointKey = endpoint.replace(/\//g, '/');
  const candidates = backends.directory.filter(b => {
    if (!b.enabled) return false;
    if (!b.tested) return false; // Must pass a connectivity test before use
    if (isBackendCircuitOpen(b.id)) return false; // Skip backends with tripped circuit breaker
    if (excludeBackendIds.has(b.id)) return false; // already failed this request (remote-failover.js)
    if (b.supportedEndpoints && !b.supportedEndpoints.includes(endpointKey)) return false;
    // Alias request → this backend must be one of the alias's own ranked targets.
    // Direct request → only an acceptsAny host can serve it.
    if (!remoteTargetModel(b, alias)) return false;
    // Backpressure: skip backends whose queue is at capacity so we don't pile
    // work onto an overloaded endpoint. If ALL backends are full, we fall through
    // to local processing rather than making things worse.
    const queue = backendQueues.get(b.id);
    if (queue && queue.active >= queue.concurrency) {
      console.log(`[routing] Skipping backend ${b.name}: queue full (${queue.active}/${queue.concurrency} active, ${queue.pending} pending)`);
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return { remote: false };
  }

  // Sort by: priority (lower = better), then token speed (higher = better),
  // then sharedResourceWeight (lower = better), then lowest active queue count.
  // Token speed uses the exponential moving average from completed requests,
  // so faster backends are preferred over slower ones at the same priority level.
  candidates.sort((a, b) => {
    const pa = a.priority ?? 50;
    const pb = b.priority ?? 50;
    if (pa !== pb) return pa - pb;
    // Prefer faster backends (higher avgTokPerSec is better, so sort descending)
    const tpsA = backendStats.get(a.id)?.avgTokPerSec || 0;
    const tpsB = backendStats.get(b.id)?.avgTokPerSec || 0;
    if (tpsA !== tpsB) return tpsB - tpsA;
    const wa = a.sharedResourceWeight ?? 0;
    const wb = b.sharedResourceWeight ?? 0;
    if (wa !== wb) return wa - wb;
    const qa = backendQueues.get(a.id)?.active || 0;
    const qb = backendQueues.get(b.id)?.active || 0;
    if (qa !== qb) return qa - qb;
    // Final tiebreak: the operator's authored target order within the alias group.
    return aliasOrderFor(a, alias) - aliasOrderFor(b, alias);
  });

  const chosen = candidates[0];
  const chosenQueue = backendQueues.get(chosen.id);
  const chosenStats = backendStats.get(chosen.id);
  console.log(`[routing] Selected backend: ${chosen.name} (${chosenQueue?.active || 0}/${chosenQueue?.concurrency || '?'} active, ${Math.round(chosenStats?.avgTokPerSec || 0)} tok/s, priority=${chosen.priority ?? 50})`);
  return buildRemoteRouting(chosen, remoteTargetModel(chosen, alias), endpoint, inboundRelay);
}

/**
 * Stop a remote-only alias from reaching the local engine under its raw alias name.
 *
 * resolveBackendRoute() falls back to local when no remote member has free capacity (or
 * none offloads at all), but an alias with no local member has nothing llama.cpp can
 * load, so forwarding it yields 400 "model not found". Per remoteOnlyAliasFallback(),
 * queue on a reachable-but-full member instead, or reject with a retryable 503 when every
 * member is down or tripped.
 *
 * @param {object} routing the local routing resolveBackendRoute() returned.
 * @param {AliasRouting|null} alias the request's alias routing tiers, or null.
 * @param {string} endpoint the OpenAI endpoint path, e.g. 'chat/completions'.
 * @param {{localOnly?: boolean, inboundRelay?: object|null}} [options] resolveBackend() options.
 * @returns {object} `routing` unchanged, a remote routing envelope, or a blocked rejection
 *   (`{remote:false, blocked:true, status, code, type, message}`) for sendBlockedResidency().
 */
function remoteOnlyAliasRouting(routing, alias, endpoint, { localOnly = false, inboundRelay = null, excludeBackendIds = new Set() } = {}) {
  if (!alias || alias.localTarget) return routing;
  const backends = config.backends || {};
  const reachable = (backends.enabled ? backends.directory || [] : []).filter(b =>
    b.enabled && b.tested && !isBackendCircuitOpen(b.id) && !excludeBackendIds.has(b.id) &&
    (!b.supportedEndpoints || b.supportedEndpoints.includes(endpoint)) &&
    remoteTargetModel(b, alias));
  const decision = remoteOnlyAliasFallback({
    alias,
    localOnly,
    members: reachable.map(b => ({
      id: b.id,
      priority: b.priority ?? 50,
      active: backendQueues.get(b.id)?.active || 0,
      pending: backendQueues.get(b.id)?.pending || 0,
    })),
  });
  if (decision.action === 'local') return routing;
  if (decision.action === 'queue') {
    const backend = reachable.find(b => b.id === decision.backendId);
    console.log(`[routing] remote-only alias '${alias.name}': every member is busy; queueing on ${backend.name} rather than forwarding the alias locally`);
    return buildRemoteRouting(backend, remoteTargetModel(backend, alias), endpoint, inboundRelay);
  }
  console.log(`[routing] remote-only alias '${alias.name}': ${decision.message} (${decision.status})`);
  addLog('backends', `remote-only alias '${alias.name}' rejected ${decision.status} ${decision.code}`);
  return {
    remote: false,
    blocked: true,
    status: decision.status,
    code: decision.code,
    type: decision.status === 503 ? 'model_unavailable' : 'invalid_request_error',
    message: decision.message,
  };
}

/** Return a stable routing rejection for a local load that would evict a desired model. */
function blockedResidencyRouting(decision) {
  return {
    remote: false,
    blocked: true,
    status: 409,
    code: 'RESIDENT_MODEL_PROTECTED',
    message: `Model load blocked to keep desired resident model '${decision.protectedModel}' loaded`,
    protectedModel: decision.protectedModel,
  };
}

/** Send a blocked routing returned by resolveBackend (residency conflict or unavailable alias). */
function sendBlockedResidency(res, routing) {
  return res.status(routing.status || 409).json({
    error: {
      message: routing.message,
      type: routing.type || 'model_residency_conflict',
      code: routing.code || 'RESIDENT_MODEL_PROTECTED',
    },
    protected_model: routing.protectedModel,
  });
}

/** Return validated persisted desired-model ids; malformed legacy config fails closed to none. */
function desiredResidentModels() {
  try {
    return normalizeDesiredModels(config.modelResidency?.desiredModels || [], {
      modelsMax: config.modelsMax || 2,
    });
  } catch (error) {
    console.error(`[residency] Ignoring invalid desired-model config: ${error.message}`);
    return [];
  }
}

/**
 * How long to wait on a remote backend before aborting the attempt (ms).
 *
 * This was 120s, which is shorter than a legitimate long-context request. The
 * boxes prefill at roughly 250 tokens/sec, measured on drakemore:
 *
 *     36,636-token prompt -> 287s
 *     50,636-token prompt -> 228s
 *
 * so with a 65,536-token context the prefill alone can approach five minutes
 * before a single token is generated. At 120s an offloaded request was aborted
 * mid-prefill and reported as a backend failure, even though the far side was
 * working correctly and would have answered.
 *
 * Ten minutes covers a full context at the measured rate with headroom. It is a
 * per-attempt ceiling for a wedged backend, not a target: a healthy small
 * request still returns in seconds, and `backend.timeoutMs` still overrides it
 * per backend.
 */
const REMOTE_BACKEND_TIMEOUT_MS = 600000;

function buildRemoteRouting(backend, remoteModel, endpoint, inboundRelay = null) {
  const baseUrl = backend.url.replace(/\/+$/, '');
  const apiKey = backend.apiKeyEnvVar ? process.env[backend.apiKeyEnvVar] : null;
  const headers = { 'Content-Type': 'application/json' };
  // Carry the hop count and original entry node so the receiving manager knows
  // this is relayed work — it must not pay an expensive local eviction for it,
  // and the count is what stops a request circulating between two nodes.
  Object.assign(headers, relayHeadersFor(inboundRelay || {}, config.nodeId || systemHostname()));
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  // Forward extra headers if configured
  if (backend.extraHeaders) {
    Object.assign(headers, backend.extraHeaders);
  }
  return {
    remote: true,
    backend,
    targetUrl: `${baseUrl}/${endpoint}`,
    targetModel: remoteModel,
    headers
  };
}

/**
 * Find the fastest available remote backend with capacity for a given model and endpoint.
 *
 * @param {string} requestedModel the model to serve; used to derive the alias tiers when
 *   `aliasRouting` is omitted.
 * @param {string} endpoint the OpenAI endpoint path, e.g. 'chat/completions'.
 * @param {AliasRouting|null} [aliasRouting] pre-resolved alias tiers from the ORIGINAL
 *   request name. Pass it whenever the alias name differs from `requestedModel`.
 * @returns {object|null} the best candidate backend config object, or null if none available.
 */
function findFastestAvailableBackend(requestedModel, endpoint, aliasRouting) {
  const alias = aliasRouting !== undefined ? aliasRouting : resolveAliasRouting(requestedModel);
  const backends = config.backends || {};
  if (!backends.enabled || !backends.directory?.length) return null;

  const endpointKey = endpoint.replace(/\//g, '/');
  const candidates = backends.directory.filter(b => {
    if (!b.enabled || !b.tested) return false;
    if (isBackendCircuitOpen(b.id)) return false;
    if (b.supportedEndpoints && !b.supportedEndpoints.includes(endpointKey)) return false;
    if (!remoteTargetModel(b, alias)) return false;
    const queue = backendQueues.get(b.id);
    if (queue && queue.active >= queue.concurrency) return false;
    return true;
  });

  if (candidates.length === 0) return null;

  // Sort by token speed (fastest first)
  candidates.sort((a, b) => {
    const tpsA = backendStats.get(a.id)?.avgTokPerSec || 0;
    const tpsB = backendStats.get(b.id)?.avgTokPerSec || 0;
    return tpsB - tpsA;
  });

  return candidates[0];
}

// Backfill race: when a request stalls with no output, race it against the fastest
// available remote backend. Whichever produces a response first wins; the loser is aborted.
// Called from the local handler path. Also triggered event-driven when other requests complete.
function setupBackfillRace(req, res, { requestedModel, endpoint, proxyBody, isStreaming, startTime, activeReqId, aliasRouting }) {
  const backends = config.backends || {};
  if (!backends.enabled || !backends.directory?.length) return null;

  const stallMs = backends.backfillStallMs ?? 15000;
  const entry = activeRequests.get(activeReqId);
  if (!entry) return null;

  const doBackfill = async () => {
    if (res.headersSent) return;
    if (entry._backfillStarted) return;
    if (entry.tokens > 0) return;
    entry._backfillStarted = true;

    // Re-resolve the tiers at STALL time, not at setup time: a backend may have come
    // back (or the local model may have been evicted) during the stall window.
    const alias = aliasRouting !== undefined
      ? (aliasRouting && resolveAliasRouting(aliasRouting.name))
      : resolveAliasRouting(requestedModel);
    const chosen = findFastestAvailableBackend(requestedModel, endpoint, alias);
    if (!chosen) {
      entry._backfillStarted = false; // allow retry when another request completes
      return;
    }

    const remoteModel = remoteTargetModel(chosen, alias);
    const routing = buildRemoteRouting(chosen, remoteModel, endpoint);
    const remoteBody = { ...proxyBody, model: remoteModel };
    const elapsed = Date.now() - startTime;

    console.log(`[backfill] Request ${activeReqId} stalled ${elapsed}ms with 0 tokens, racing on ${chosen.name} (${Math.round(backendStats.get(chosen.id)?.avgTokPerSec || 0)} tok/s)`);
    addLog('backends', `Backfill: racing stalled ${requestedModel} request on ${chosen.name} after ${Math.round(elapsed / 1000)}s`);

    try {
      const { response, backend } = await fetchRemoteBackend(chosen, routing.targetUrl, {
        method: 'POST',
        headers: { ...routing.headers },
        body: JSON.stringify(remoteBody)
      }, { label: 'backfill', model: remoteModel });

      // Primary might have won while we were fetching
      if (res.headersSent) {
        console.log(`[backfill] Primary won while backfill was fetching from ${chosen.name}`);
        try { if (response.body) { const r = response.body.getReader(); while (!(await r.read()).done); } } catch {}
        return;
      }

      if (!response.ok) {
        const errText = await response.text();
        console.log(`[backfill] ${chosen.name} returned ${response.status}, letting primary continue`);
        entry._backfillStarted = false;
        return;
      }

      // === BACKFILL WINS ===
      console.log(`[backfill] Won! Serving ${requestedModel} from ${chosen.name}, aborting primary after ${Date.now() - startTime}ms`);
      addLog('backends', `Backfill won: ${chosen.name} beat ${entry.backend} for ${requestedModel} after ${Math.round((Date.now() - startTime) / 1000)}s`);

      // Abort the primary request so its handler bails out
      if (entry.abortController) entry.abortController.abort();
      entry.backend = chosen.id;

      if (isStreaming) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const outputGuard = createChatCompletionStreamGuard();
        let completionTokens = 0, promptTokens = 0, responseText = '';

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = decoder.decode(value, { stream: true });

            // Normalize model field in streaming chunks
            const lines = chunk.split('\n');
            const rewrittenLines = [];
            let needsRewrite = false;
            for (const line of lines) {
              if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                try {
                  const data = JSON.parse(line.slice(6));
                  const delta = data.choices?.[0]?.delta;
                  if (delta) {
                    const text = delta.content || delta.reasoning_content || delta.reasoning || '';
                    if (text) { completionTokens++; responseText += text; updateActiveRequest(activeReqId, text); }
                  }
                  if (data.usage) { promptTokens = data.usage.prompt_tokens || promptTokens; completionTokens = data.usage.completion_tokens || completionTokens; }
                  if (data.model && data.model !== requestedModel) {
                    data.model = requestedModel;
                    needsRewrite = true;
                  }
                  rewrittenLines.push(needsRewrite ? 'data: ' + JSON.stringify(data) : line);
                } catch {
                  rewrittenLines.push(line);
                }
              } else {
                rewrittenLines.push(line);
              }
            }
            const outputChunk = needsRewrite ? rewrittenLines.join('\n') : chunk;
            writeGuardedCompletionFragments(res, outputGuard.push(outputChunk));
          }
          const decoderTail = decoder.decode();
          if (decoderTail) writeGuardedCompletionFragments(res, outputGuard.push(decoderTail));
          writeGuardedCompletionFragments(res, outputGuard.finish());
          const outputCorrupted = outputGuard.corrupted;
          res.end();

          const duration = Date.now() - startTime;
          if (outputCorrupted) {
            addLlmLog({
              endpoint, model: requestedModel, stream: true,
              status: outputError.status, duration,
              promptTokens, completionTokens, tokensPerSecond: 0,
              messages: req.body.messages || null, prompt: null, response: null,
              error: outputError.body.error.message,
              backend: chosen.id, requestBody: req.body, backfill: true,
            });
            endActiveRequest(activeReqId, { status: 'error' });
            return;
          }
          const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
          recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: requestedModel, duration, backend: chosen.name });
          updateBackendTokenStats(chosen.id, promptTokens, completionTokens, duration, chosen);
          addLlmLog({
            endpoint, model: requestedModel, stream: true, status: 200, duration, promptTokens, completionTokens,
            tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
            messages: req.body.messages || null, prompt: null, response: responseText, error: null,
            backend: chosen.id, requestBody: req.body, backfill: true
          });
          endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText });
        } catch (e) {
          console.error(`[backfill] Stream error from ${chosen.name}:`, e.message);
          if (!res.writableEnded) res.end();
          endActiveRequest(activeReqId, { status: 'error' });
        }
      } else {
        // Non-streaming backfill response
        const data = await response.json();
        const outputError = validateChatCompletionPayload(data);
        if (outputError) {
          const duration = Date.now() - startTime;
          addLlmLog({
            endpoint, model: requestedModel, stream: false,
            status: outputError.status, duration,
            promptTokens: data.usage?.prompt_tokens || 0,
            completionTokens: data.usage?.completion_tokens || 0,
            tokensPerSecond: 0,
            messages: req.body.messages || null, prompt: null, response: null,
            error: outputError.body.error.message,
            backend: chosen.id, requestBody: req.body, backfill: true,
          });
          endActiveRequest(activeReqId, { status: 'error' });
          sendQuestionMarkOnlyOutputError(res, outputError);
          return;
        }
        const duration = Date.now() - startTime;
        const usage = data.usage || {};
        const bfPromptTokens = usage.prompt_tokens || 0;
        const bfCompletionTokens = usage.completion_tokens || 0;
        const tokensPerSecond = duration > 0 ? (bfCompletionTokens / (duration / 1000)) : 0;

        recordTokenStats({ promptTokens: bfPromptTokens, completionTokens: bfCompletionTokens, tokensPerSecond, model: requestedModel, duration, backend: chosen.name });
        updateBackendTokenStats(chosen.id, bfPromptTokens, bfCompletionTokens, duration, chosen);
        addLlmLog({
          endpoint, model: requestedModel, stream: false, status: 200, duration,
          promptTokens: bfPromptTokens, completionTokens: bfCompletionTokens,
          tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
          messages: req.body.messages || null, prompt: null,
          response: data.choices?.[0]?.message?.content || null, error: null,
          backend: chosen.id, requestBody: req.body, backfill: true
        });

        if (data.model) data.model = requestedModel;
        data._llama_manager = enrichLlamaManagerMeta(
          { duration, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, backend: chosen.id, backfill: true },
          { completionTokens: bfCompletionTokens }
        );
        endActiveRequest(activeReqId, { status: 'complete', tokens: bfCompletionTokens, responseText: data.choices?.[0]?.message?.content || '' });
        res.json(data);
      }
    } catch (err) {
      console.log(`[backfill] Failed on ${chosen.name}: ${err.message}`);
      entry._backfillStarted = false;
    }
  };

  // Store callback for event-driven trigger (when other requests complete)
  entry._triggerBackfill = doBackfill;

  // Timer-based trigger
  const timer = setTimeout(doBackfill, stallMs);
  return timer;
}

// Fetch from a remote backend with retry and per-backend queue
// Circuit breaker state per backend
const backendCircuitBreakers = new Map(); // backend.id -> { failures, lastFailure, trippedAt }
const CIRCUIT_BREAKER_THRESHOLD = 3;     // consecutive failures to trip
const CIRCUIT_BREAKER_RESET_MS = 60000;  // try again after 60s

function isBackendCircuitOpen(backendId) {
  const cb = backendCircuitBreakers.get(backendId);
  if (!cb || !cb.trippedAt) return false;
  // Allow retry after reset period (half-open)
  if (Date.now() - cb.trippedAt > CIRCUIT_BREAKER_RESET_MS) return false;
  return true;
}

function recordBackendSuccess(backendId) {
  backendCircuitBreakers.set(backendId, { failures: 0, lastFailure: 0, trippedAt: null });
}

// ---------------------------------------------------------------------------
// LLM-response metadata enrichment.
//
// Callers want to see whether a request actually ran on GPU and to be warned
// when throughput drops into "this almost certainly fell back to CPU"
// territory. We compute three derived fields from the base
// `_llama_manager` envelope:
//
//   compute  — "local-gpu" | "local-cpu" | "remote"
//   warning  — string when tok/s implies CPU fallback (else undefined)
//   slow     — boolean, true when tokensPerSecond < SLOW_TPS_THRESHOLD
//
// "local-cpu" detection is heuristic: a local backend that produced more
// than a handful of tokens but at <5 tok/s is overwhelmingly likely to be
// running on CPU. The threshold (`LOCAL_CPU_TPS_CEILING`) is conservative —
// any real GPU run on Strix Halo / consumer NVIDIA easily clears 10 tok/s
// for the kinds of models we run, so 5 is a safe floor.
// ---------------------------------------------------------------------------

const SLOW_TPS_THRESHOLD = 1;           // tok/s under which we flag the caller
const LOCAL_CPU_TPS_CEILING = 5;        // local backend running below this = CPU
const MIN_TOKENS_FOR_TPS_TRUST = 8;     // smaller samples are too noisy to classify

function enrichLlamaManagerMeta(meta, opts = {}) {
  if (!meta || typeof meta !== 'object') return meta;
  const tps = Number(meta.tokensPerSecond) || 0;
  const completionTokens = Number(opts.completionTokens) || 0;
  const isLocal = meta.backend === 'local' || meta.backend === undefined;

  let compute;
  if (!isLocal) {
    compute = 'remote';
  } else if (completionTokens >= MIN_TOKENS_FOR_TPS_TRUST && tps > 0 && tps < LOCAL_CPU_TPS_CEILING) {
    compute = 'local-cpu';
  } else if (completionTokens >= MIN_TOKENS_FOR_TPS_TRUST && tps >= LOCAL_CPU_TPS_CEILING) {
    compute = 'local-gpu';
  } else {
    compute = isLocal ? 'local-unknown' : 'remote';
  }
  meta.compute = compute;

  if (tps > 0 && tps < SLOW_TPS_THRESHOLD && completionTokens >= MIN_TOKENS_FOR_TPS_TRUST) {
    meta.slow = true;
    meta.warning = `Sub-${SLOW_TPS_THRESHOLD} tok/s (${tps.toFixed(2)}) — request almost certainly ran on CPU. See dashboard for GPU health.`;
  } else {
    meta.slow = false;
  }
  return meta;
}

function recordBackendFailure(backendId, backendName, { trip = false } = {}) {
  const cb = backendCircuitBreakers.get(backendId) || { failures: 0, lastFailure: 0, trippedAt: null };
  cb.failures++;
  cb.lastFailure = Date.now();
  // `trip` is for failures that prove the backend is unusable RIGHT NOW rather
  // than merely flaky — a stall that produced ZERO tokens, for instance. Waiting
  // for CIRCUIT_BREAKER_THRESHOLD strikes there costs one stall timeout per
  // strike (~394s each, measured 2026-09-22) and every one of them kills the
  // request that drew the dead host. The CIRCUIT_BREAKER_RESET_MS half-open
  // retry still applies, so a backend that recovers comes back on its own.
  if ((trip || cb.failures >= CIRCUIT_BREAKER_THRESHOLD) && !cb.trippedAt) {
    cb.trippedAt = Date.now();
    console.log(`[circuit-breaker] Backend ${backendName} tripped after ${cb.failures} consecutive failures — pausing for ${CIRCUIT_BREAKER_RESET_MS / 1000}s`);
    addLog('backends', `Circuit breaker tripped for ${backendName} — ${cb.failures} consecutive failures, pausing ${CIRCUIT_BREAKER_RESET_MS / 1000}s`);
  }
  backendCircuitBreakers.set(backendId, cb);
}

/** Fallback request counter for forwards that don't register an activeRequest. */
let untrackedRelayCounter = 0;

/**
 * Ask a provider manager whether it is holding our forwarded request in its
 * ADMISSION queue rather than actually working on it.
 *
 * Only a positive answer counts. An unreachable backend, a non-manager backend,
 * a request the provider does not report, or one it reports as active all
 * return false, leaving the caller's normal give-up behaviour intact. See
 * downstream-wait.js for why silence alone must not be read as a wedge.
 *
 * @param {object} backend Backend directory entry (needs `url`, `name`, `id`).
 * @param {string|null} relayRequestId Id we forwarded with the request.
 * @param {{since:(number|null), lastLogAt?:number}} waitState Mutable per-request wait bookkeeping.
 * @param {string} [label] Log label.
 * @returns {Promise<boolean>} True only when the provider says it is still queued.
 */
async function forwardedRequestIsQueuedDownstream(backend, relayRequestId, waitState, label = 'remote') {
  if (!backend?.url || !relayRequestId) return false;
  const { item } = await probeDownstreamQueue({ backendUrl: backend.url, relayRequestId });
  const now = Date.now();
  const decision = downstreamWaitDecision({ item, waitingSince: waitState.since, now });
  if (!decision.extend) {
    waitState.since = null;
    return false;
  }
  if (waitState.since == null) waitState.since = now;
  // One line a minute: enough to see a long provider queue wait in the log
  // without a line every watchdog tick for the whole wait.
  if (!waitState.lastLogAt || now - waitState.lastLogAt > 60_000) {
    waitState.lastLogAt = now;
    const waitedS = Math.round((now - waitState.since) / 1000);
    const msg = `Holding request ${relayRequestId} on ${backend.name || backend.id}: ${decision.reason} (queued ${waitedS}s)`;
    console.log(`[${label}] ${msg}`);
    addLog('backends', msg);
  }
  return true;
}

async function fetchRemoteBackend(backend, url, options, { label = 'remote', model, externalSignal, activeReqId = null } = {}) {
  const queue = backendQueues.get(backend.id);
  if (!queue) {
    throw new Error(`No queue for backend ${backend.id}`);
  }

  // Check circuit breaker before queuing
  if (isBackendCircuitOpen(backend.id)) {
    throw new Error(`Backend ${backend.name} circuit breaker is open (consecutive failures)`);
  }

  const queueStart = Date.now();
  const queueId = await queue.acquire({ signal: externalSignal });
  const queueWait = Date.now() - queueStart;
  if (queueWait > 100) {
    console.log(`[${label}][${backend.name}] Queued for ${queueWait}ms`);
  }

  const stats = backendStats.get(backend.id);
  const startTime = Date.now();

  // Carry a stable id for this request across the hop, and remember it on the
  // activeRequests entry. It lets both give-up clocks on this side (the
  // per-attempt deadline below and the stall watchdog) ask the provider whether
  // our request is queued rather than wedged. A request we are relaying onward
  // keeps the id it arrived with, so the whole chain stays correlated.
  const entry = activeReqId != null ? activeRequests.get(activeReqId) : null;
  // Endpoints that don't register an activeRequest (completions, embeddings,
  // messages, the responses remote path) still get an id from the untracked
  // counter: the per-attempt deadline below can use it even though the stall
  // watchdog, which works off activeRequests, cannot.
  const relayRequestId = entry?.relayRequestId
    || relayRequestIdFor(
      selfNodeId() || config?.nodeId || systemHostname(),
      activeReqId != null ? activeReqId : `u${++untrackedRelayCounter}`,
    );
  if (entry) entry.relayRequestId = relayRequestId;
  options = { ...options, headers: { ...(options?.headers || {}), [RELAY_REQUEST_ID_HEADER]: relayRequestId } };
  const deadlineWait = { since: null };

  try {
    let lastError;
    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // Create a FRESH controller + timeout per attempt. The old code reused
      // one controller across retries, so once it aborted (first timeout or
      // first cancellation), every subsequent retry immediately threw
      // "This operation was aborted" without actually contacting the backend.
      const controller = new AbortController();
      // A per-backend timeoutMs is operator intent, but it was configured before
      // large contexts existed and can be shorter than the minimum time any
      // request could possibly take: Drakemore carried 120000 while a 36k-token
      // prompt needs ~160s of prefill, so every attempt aborted, retried, and
      // re-paid the prefill from scratch — four full prefills, then failure,
      // reported as "Failed to reach remote backend". A ceiling below the
      // floor is not a policy, so take whichever is larger.
      const attemptTimeoutMs = Math.max(
        backend.timeoutMs || REMOTE_BACKEND_TIMEOUT_MS,
        currentRemoteStallMs(),
      );
      // Not a plain setTimeout: the attempt window is renewed for as long as the
      // provider positively reports this request as still QUEUED for its
      // generation slot. Aborting there would not rescue anything — it would
      // just make the caller resend and land at the back of that same queue,
      // which is the retry churn this deadline was blamed for. A provider that
      // is actually working, unreachable, or silent still times out on schedule.
      const timeout = createExtendableDeadline({
        timeoutMs: attemptTimeoutMs,
        onExpire: () => forwardedRequestIsQueuedDownstream(backend, relayRequestId, deadlineWait, label),
        onTimeout: () => controller.abort(),
      });
      // Compose with the caller's externalSignal (e.g. activeRequest's
      // abortController) so the watchdog or a user-initiated kill can also
      // tear down a hung remote fetch — including after headers arrive but
      // the body stream stops sending data.
      let externalAbortHandler = null;
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else {
          externalAbortHandler = () => controller.abort();
          externalSignal.addEventListener('abort', externalAbortHandler, { once: true });
        }
      }
      // dispatcher: llamaDispatcher disables undici's default 300s
      // headersTimeout/bodyTimeout (see llamaDispatcher's definition above) —
      // without it, a slow-but-healthy remote backend gets torn down by
      // undici at ~300s regardless of attemptTimeoutMs/REMOTE_BACKEND_TIMEOUT_MS.
      const fetchOptions = { ...options, dispatcher: llamaDispatcher, signal: controller.signal };
      try {
        const response = await fetch(url, fetchOptions);
        timeout.cancel();
        // Keep externalAbortHandler active — caller's signal may still need
        // to tear down a stalled body stream after headers arrive. We remove
        // it in the response-consumer (the proxy handler) via a `.finally`.

        // If the external signal aborted DURING our fetch but before headers
        // arrived (race), don't count as a backend failure — the caller gave
        // up. This happens when the client disconnects mid-fetch.
        if (externalSignal?.aborted) {
          if (externalAbortHandler) {
            try { externalSignal.removeEventListener('abort', externalAbortHandler); } catch {}
          }
          throw new Error('External signal aborted (client cancelled)');
        }

        const duration = Date.now() - startTime;
        if (stats) {
          stats.totalRequests++;
          stats.lastUsed = Date.now();
          if (response.ok) {
            stats.successRequests++;
            recordBackendSuccess(backend.id);
          } else {
            stats.errorRequests++;
            // Only a backend fault counts toward the breaker: a 4xx is the request's, and a
            // REASONING_EXHAUSTED 502 is the caller's token budget. Three of those from
            // narration tripped drakemore and 503'd the podcast's default-big (2026-10-31).
            // clone() leaves the body readable for the caller.
            const errorText = await response.clone().text().catch(() => '');
            if (countsAsBackendFailure(response.status, errorText)) recordBackendFailure(backend.id, backend.name);
          }
          stats.totalDurationMs += duration;
          stats.recentLatencies.push(duration);
          if (stats.recentLatencies.length > 20) stats.recentLatencies.shift();
        }

        return { response, retries: attempt, backend };
      } catch (err) {
        timeout.cancel();
        if (externalAbortHandler && externalSignal) {
          try { externalSignal.removeEventListener('abort', externalAbortHandler); } catch {}
        }
        lastError = err;
        // Caller-side abort (client disconnect, watchdog-from-client side):
        // not a backend failure. Don't retry, don't count toward the
        // consecutive-failures counter that would trip the circuit breaker.
        if (externalSignal?.aborted) {
          throw err;
        }
        // If the breaker tripped while we were retrying, stop early — no
        // point hammering a backend we just decided to back off from.
        if (isBackendCircuitOpen(backend.id)) {
          break;
        }
        if (attempt < maxRetries) {
          const delay = 1000 * Math.pow(2, attempt);
          console.log(`[${label}][${backend.name}] Retry ${attempt + 1}/${maxRetries}: ${err.message}`);
          await new Promise(r => setTimeout(r, delay));
        }
      }
    }

    if (stats) {
      stats.totalRequests++;
      stats.errorRequests++;
      stats.lastUsed = Date.now();
    }
    recordBackendFailure(backend.id, backend.name);
    throw lastError;
  } finally {
    queue.release(queueId);
  }
}

// Calculate cost for a remote backend request
function calculateBackendCost(backend, promptTokens, completionTokens) {
  const costs = backend.costs || {};
  const inputCost = (promptTokens / 1_000_000) * (costs.inputTokenCostPer1M || 0);
  const outputCost = (completionTokens / 1_000_000) * (costs.outputTokenCostPer1M || 0);
  return inputCost + outputCost;
}

// Update backend stats after a completed request with token info
function updateBackendTokenStats(backendId, promptTokens, completionTokens, duration, backend) {
  const stats = backendStats.get(backendId);
  if (!stats) return;
  stats.totalPromptTokens += promptTokens;
  stats.totalCompletionTokens += completionTokens;
  if (duration > 0 && completionTokens > 0) {
    const tps = completionTokens / (duration / 1000);
    // Exponential moving average for tok/s
    stats.avgTokPerSec = stats.avgTokPerSec === 0 ? tps : stats.avgTokPerSec * 0.8 + tps * 0.2;
  }
  if (backend) {
    const cost = calculateBackendCost(backend, promptTokens, completionTokens);
    stats.totalCostUsd += cost;
  }
  // Track in per-minute accumulator
  requestStatsAccum.offloaded++;
  requestStatsAccum.backendCounts[backendId] = (requestStatsAccum.backendCounts[backendId] || 0) + 1;
}

// Analytics data storage (circular buffers for time-series data)
const MAX_ANALYTICS_POINTS = 300; // 5 minutes at 1 second intervals
// Describes the per-GPU fields the analytics samples carry, so a chart can
// label and colour them without inferring anything from key names. Empty on a
// single-GPU machine, which records no per-card fields at all. Rebuilt on every
// broadcast, so adding or removing a card is picked up without a restart.
let analyticsGpuSeries = [];

const analyticsData = {
  temperature: [],   // { timestamp, gpu, cpu }
  power: [],         // { timestamp, watts }
  memory: [],        // { timestamp, vram, gtt, system }
  tokens: [],        // { timestamp, promptTokens, completionTokens, tokensPerSecond, model }
  context: [],       // { timestamp, usedContext, totalContext, usage }
  queue: [],         // { timestamp, active, pending, concurrency }
  usage: []          // { timestamp, gpu, cpu }  -- compute utilization %
};

// Persistent analytics storage (minute-level aggregates in JSONL file)
const ANALYTICS_DIR = RUNTIME_PATHS.dataDir;
const ANALYTICS_FILE = join(ANALYTICS_DIR, 'analytics.jsonl');
const MAX_ANALYTICS_HISTORY = 525600; // 1 year of minute-level data
let analyticsHistory = [];

// Crash event log — tracks which models were active when crashes occur
const CRASH_LOG_FILE = join(ANALYTICS_DIR, 'crashes.jsonl');
let crashHistory = [];

function loadCrashHistory() {
  try {
    if (existsSync(CRASH_LOG_FILE)) {
      const lines = readFileSync(CRASH_LOG_FILE, 'utf-8').split('\n').filter(l => l.trim());
      for (const line of lines) {
        try { crashHistory.push(JSON.parse(line)); } catch { /* skip */ }
      }
      console.log(`[analytics] Loaded ${crashHistory.length} crash events`);
    }
  } catch (err) {
    console.error('[analytics] Failed to load crash history:', err.message);
  }
}

function recordCrashEvent({ exitCode, trigger, model }) {
  // Gather info about what was running at crash time
  const activeReqs = Array.from(activeRequests.values()).map(r => ({
    model: r.model, endpoint: r.endpoint, tokens: r.tokens,
    duration: Date.now() - r.startTime
  }));

  const event = {
    ts: Date.now(),
    exitCode,
    trigger, // 'exit_handler' or 'fetch_retry'
    mode: currentMode,
    preset: currentPreset || null,
    model: model || null, // model that triggered the crash (from fetch context)
    activeRequests: activeReqs,
    activeModels: [...new Set(activeReqs.map(r => r.model))],
    queueActive: llamaQueue.active,
    queuePending: llamaQueue.pending
  };

  crashHistory.push(event);
  try {
    if (!existsSync(ANALYTICS_DIR)) mkdirSync(ANALYTICS_DIR, { recursive: true });
    appendFileSync(CRASH_LOG_FILE, JSON.stringify(event) + '\n');
  } catch (err) {
    console.error('[analytics] Failed to write crash event:', err.message);
  }

  // Broadcast to dashboard
  const message = JSON.stringify({ type: 'crashEvent', data: event });
  for (const client of connectedClients) {
    if (client.readyState === client.OPEN) client.send(message);
  }

  console.log(`[crash] Recorded crash event: trigger=${trigger}, models=${event.activeModels.join(',') || 'none'}, mode=${currentMode}`);
  return event;
}

// Load existing analytics history on startup
function loadAnalyticsHistory() {
  try {
    if (!existsSync(ANALYTICS_DIR)) {
      mkdirSync(ANALYTICS_DIR, { recursive: true });
    }
    if (existsSync(ANALYTICS_FILE)) {
      const lines = readFileSync(ANALYTICS_FILE, 'utf-8').split('\n').filter(l => l.trim());
      for (const line of lines) {
        try {
          analyticsHistory.push(JSON.parse(line));
        } catch { /* skip malformed lines */ }
      }
      // Cap and sort
      analyticsHistory.sort((a, b) => a.ts - b.ts);
      if (analyticsHistory.length > MAX_ANALYTICS_HISTORY) {
        analyticsHistory = analyticsHistory.slice(-MAX_ANALYTICS_HISTORY);
      }
      console.log(`[analytics] Loaded ${analyticsHistory.length} historical data points`);
    }
  } catch (err) {
    console.error('[analytics] Failed to load history:', err.message);
  }
}
loadAnalyticsHistory();
loadCrashHistory();

// Per-request performance samples. The minute-level analytics records above
// only keep per-model AVERAGE tok/s, which cannot yield median/min/max or
// TTFT, so every completed generation also appends one compact record here:
//   { ts, m, b, tps, prompt_per_second, ttft, draft_n_accepted, draft_n,
//     dur, pt, ct, cached, workload }
// ts = completion time, m = model key, b = backend, tps = tok/s, ttft =
// prompt-processing (prefill) ms when the engine reported timings,
// prompt_per_second = prompt tok/s, draft_n_accepted/draft_n = accepted/total
// speculative draft tokens, dur = generation duration ms, pt/ct =
// prompt/completion tokens, cached = measured cached tokens (null when
// unavailable), and workload = the disclosed benchmark scenario.
const REQUEST_SAMPLES_FILE = join(ANALYTICS_DIR, 'requests.jsonl');
const MAX_REQUEST_SAMPLES = 200000;
let requestSamples = [];

/**
 * Load persisted per-request samples on startup, trimming both memory and the
 * file to MAX_REQUEST_SAMPLES so the store stays bounded across restarts.
 */
function loadRequestSamples() {
  try {
    if (!existsSync(REQUEST_SAMPLES_FILE)) return;
    const lines = readFileSync(REQUEST_SAMPLES_FILE, 'utf-8').split('\n').filter(l => l.trim());
    for (const line of lines) {
      try { requestSamples.push(JSON.parse(line)); } catch { /* skip malformed lines */ }
    }
    requestSamples.sort((a, b) => a.ts - b.ts);
    if (requestSamples.length > MAX_REQUEST_SAMPLES) {
      requestSamples = requestSamples.slice(-MAX_REQUEST_SAMPLES);
      // Rewrite the file so it does not grow without bound.
      writeFileSync(REQUEST_SAMPLES_FILE, requestSamples.map(s => JSON.stringify(s)).join('\n') + '\n');
    }
    console.log(`[analytics] Loaded ${requestSamples.length} per-request samples`);
  } catch (err) {
    console.error('[analytics] Failed to load request samples:', err.message);
  }
}
loadRequestSamples();

/**
 * Append one completed generation to the per-request store (memory + JSONL).
 *
 * @param {Object} sample - The compact record described above.
 */
function recordRequestSample(sample) {
  requestSamples.push(sample);
  if (requestSamples.length > MAX_REQUEST_SAMPLES) requestSamples.shift();
  try {
    if (!existsSync(ANALYTICS_DIR)) mkdirSync(ANALYTICS_DIR, { recursive: true });
    appendFileSync(REQUEST_SAMPLES_FILE, JSON.stringify(sample) + '\n');
  } catch (err) {
    console.error('[analytics] Failed to write request sample:', err.message);
  }
}

// Request stats accumulator (per-minute tallies)
const requestStatsAccum = {
  total: 0,
  ok: 0,
  err: 0,
  retries: 0,
  restarts: 0,
  statusCodes: {},
  modelCounts: {},  // per-model request counts for this minute
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  offloaded: 0,     // requests sent to remote backends this minute
  backendCounts: {}, // per-backend request counts this minute
  watchdogKills: 0   // local requests killed by the stall watchdog this minute
};

// Cumulative watchdog stats (since process start) — surfaced via /api/stats
const watchdogStats = {
  totalKills: 0,
  lastKillAt: null,
  lastKillModel: null,
  lastKillStallMs: null
};

// Flush minute-level aggregate to persistent storage
// One record field per GPU for a metric, averaged over only the samples that
// carried a value for that card. A card with nothing to report in the whole
// minute contributes no field at all, so the chart draws a gap rather than a
// zero that would read as idle or stone cold.
function perCardRecordFields(prefix, points, avgPresent) {
  const out = {};
  for (const key of perCardKeys(points)) {
    const value = avgPresent(points, key);
    if (value !== null) out[`${prefix}_${key.slice(4)}`] = Math.round(value * 10) / 10;
  }
  return out;
}

function flushAnalyticsMinute() {
  const now = Date.now();
  const cutoff = now - 60000;

  // Aggregate 1-second samples from the last minute
  const tempPoints = analyticsData.temperature.filter(p => p.timestamp > cutoff);
  const powerPoints = analyticsData.power.filter(p => p.timestamp > cutoff);
  const memPoints = analyticsData.memory.filter(p => p.timestamp > cutoff);
  const tokenPoints = analyticsData.tokens.filter(p => p.timestamp > cutoff);
  const ctxPoints = analyticsData.context.filter(p => p.timestamp > cutoff);
  const queuePoints = analyticsData.queue.filter(p => p.timestamp > cutoff);

  const avg = (arr, key) => arr.length > 0 ? arr.reduce((s, p) => s + (p[key] || 0), 0) / arr.length : 0;
  // Same, but over only the samples that HAVE the key. A per-card field is
  // absent whenever that card could not measure the metric, and zero-filling
  // those would drag the card's average toward zero -- reporting a GPU as
  // cooler or idler than it was, which is the failure this whole readout
  // exists to avoid.
  const avgPresent = (arr, key) => {
    const values = arr.map((p) => p[key]).filter((v) => typeof v === 'number');
    return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;
  };
  const max = (arr, key) => arr.length > 0 ? Math.max(...arr.map(p => p[key] || 0)) : 0;

  const record = {
    ts: now,
    pwr: Math.round(avg(powerPoints, 'watts') * 10) / 10,
    mv: Math.round(avg(memPoints, 'vram') * 10) / 10,
    mg: Math.round(avg(memPoints, 'gtt') * 10) / 10,
    ms: Math.round(avg(memPoints, 'system') * 10) / 10,
    tg: Math.round(avg(tempPoints, 'gpu') * 10) / 10,
    tc: Math.round(avg(tempPoints, 'cpu') * 10) / 10,
    // One field per GPU per metric, so the long-range charts can draw a line
    // per card instead of one line for the inference card. The keys are
    // discovered from the samples, because card ids differ per machine -- and
    // this file is append-only, so records written before a card was fitted
    // simply lack its keys and the chart shows a gap rather than a zero.
    ...perCardRecordFields('pwr', powerPoints, avgPresent),
    ...perCardRecordFields('tg', tempPoints, avgPresent),
    ...perCardRecordFields('mg', memPoints, avgPresent),
    tps: Math.round(avg(tokenPoints, 'tokensPerSecond') * 10) / 10,
    tpsMax: Math.round(max(tokenPoints, 'tokensPerSecond') * 10) / 10,
    // Per-model average tok/s (only from actual generation points, not zero-fill)
    mtps: (() => {
      const byModel = {};
      for (const p of tokenPoints) {
        if (!p.model || !isRankingThroughput(p.tokensPerSecond)) continue;
        if (!byModel[p.model]) byModel[p.model] = { sum: 0, count: 0 };
        byModel[p.model].sum += p.tokensPerSecond;
        byModel[p.model].count++;
      }
      const result = {};
      for (const [m, v] of Object.entries(byModel)) {
        result[m] = Math.round(v.sum / v.count * 10) / 10;
      }
      return result;
    })(),
    qA: Math.round(avg(queuePoints, 'active') * 10) / 10,
    qP: Math.round(avg(queuePoints, 'pending') * 10) / 10,
    qMx: Math.round(max(queuePoints, 'active')),
    qMxP: Math.round(max(queuePoints, 'pending')),
    cxU: Math.round(avg(ctxPoints, 'usedContext')),
    cxT: Math.round(avg(ctxPoints, 'totalContext')),
    cxP: Math.round(avg(ctxPoints, 'usage') * 10) / 10,
    rT: requestStatsAccum.total,
    rOk: requestStatsAccum.ok,
    rErr: requestStatsAccum.err,
    rRt: requestStatsAccum.retries,
    rRs: requestStatsAccum.restarts,
    sc: { ...requestStatsAccum.statusCodes },
    tp: requestStatsAccum.totalPromptTokens,
    tcc: requestStatsAccum.totalCompletionTokens,
    mc: { ...requestStatsAccum.modelCounts },
    rOf: requestStatsAccum.offloaded,  // requests offloaded to remote backends
    bc: { ...requestStatsAccum.backendCounts },  // per-backend request counts
    // Per-backend cumulative stats snapshot
    be: Object.fromEntries([...backendStats.entries()].map(([id, s]) => [id, {
      rT: s.totalRequests, tPS: Math.round(s.avgTokPerSec * 10) / 10,
      pT: s.totalPromptTokens, cT: s.totalCompletionTokens,
      cost: Math.round(s.totalCostUsd * 10000) / 10000
    }]))
  };

  // Append to in-memory history
  analyticsHistory.push(record);
  if (analyticsHistory.length > MAX_ANALYTICS_HISTORY) {
    analyticsHistory.shift();
  }

  // Append to file
  try {
    if (!existsSync(ANALYTICS_DIR)) {
      mkdirSync(ANALYTICS_DIR, { recursive: true });
    }
    appendFileSync(ANALYTICS_FILE, JSON.stringify(record) + '\n');
  } catch (err) {
    console.error('[analytics] Failed to write history:', err.message);
  }

  // Reset accumulator
  requestStatsAccum.total = 0;
  requestStatsAccum.ok = 0;
  requestStatsAccum.err = 0;
  requestStatsAccum.retries = 0;
  requestStatsAccum.restarts = 0;
  requestStatsAccum.statusCodes = {};
  requestStatsAccum.modelCounts = {};
  requestStatsAccum.totalPromptTokens = 0;
  requestStatsAccum.totalCompletionTokens = 0;
  requestStatsAccum.offloaded = 0;
  requestStatsAccum.backendCounts = {};
  requestStatsAccum.watchdogKills = 0;
}

// Flush every 60 seconds
setInterval(flushAnalyticsMinute, 60000);

// Token stats aggregation
const tokenStats = {
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  totalRequests: 0,
  recentRequests: [] // Last 100 requests for averaging
};
const MAX_RECENT_REQUESTS = 100;

// Log buffer (circular buffer for recent logs)
const MAX_LOG_LINES = 500;
let logBuffer = [];
let lastLogEntry = null;
let lastLogCount = 0;

// Default log patterns to filter out. These are llama.cpp's per-slot/per-request
// access-log lines that our own probe/watchdog/proxy hits on a tight cadence —
// they swamp the Server logs tab and aren't actionable. LLM completion details
// go on the dedicated LLM Logs tab; this just keeps the server tab signal-only.
const DEFAULT_LOG_FILTERS = [
  // Llama.cpp HTTP access log noise from our own polling
  'GET /health.*200',
  'GET /models.*200',
  'srv  log_server_r: (request|done request): GET /slots',
  'srv  log_server_r: (request|done request): GET /props',
  'srv  log_server_r: (request|done request): GET /models',
  'srv  log_server_r: (request|done request): GET /health',
  // Internal proxy chatter — every chat completion logs this twice
  'srv  proxy_reques: proxying request',
];

function shouldFilterLog(line, customFilters = []) {
  const allFilters = [...DEFAULT_LOG_FILTERS, ...customFilters];
  return allFilters.some(pattern => {
    try {
      return new RegExp(pattern, 'i').test(line);
    } catch {
      // Invalid regex, try as plain string match
      return line.includes(pattern);
    }
  });
}

function addLog(source, message) {
  const timestamp = new Date().toISOString();
  const lines = message.toString().split('\n').filter(l => l.trim());

  for (const line of lines) {
    // Skip noisy polling log entries
    if (shouldFilterLog(line, config.logFilters || [])) continue;
    // Check if this is a repeat of the last message
    if (lastLogEntry && lastLogEntry.source === source && lastLogEntry.message === line) {
      lastLogCount++;
      lastLogEntry.count = lastLogCount;
      lastLogEntry.timestamp = timestamp; // Update timestamp to latest
      // Broadcast update to existing entry
      broadcastLog({ ...lastLogEntry, type: 'update' });
    } else {
      // Flush the previous entry if it had repeats
      if (lastLogEntry && lastLogCount > 1) {
        // The entry is already in the buffer with count, just finalize it
      }

      // Create new entry
      const logEntry = { timestamp, source, message: line, count: 1, id: Date.now() + Math.random() };
      logBuffer.push(logEntry);
      if (logBuffer.length > MAX_LOG_LINES) {
        logBuffer.shift();
      }

      lastLogEntry = logEntry;
      lastLogCount = 1;

      // Broadcast new entry
      broadcastLog(logEntry);
    }
  }
}

function broadcastLog(logEntry) {
  const message = JSON.stringify({ type: 'log', data: logEntry });
  for (const client of connectedClients) {
    if (client.readyState === client.OPEN) {
      client.send(message);
    }
  }
}

// Request log buffer (circular buffer for HTTP request logs)
const MAX_REQUEST_LOG_ENTRIES = 200;
let requestLogBuffer = [];

function addRequestLog(entry) {
  if (!config.requestLogging) return;
  requestLogBuffer.push(entry);
  if (requestLogBuffer.length > MAX_REQUEST_LOG_ENTRIES) {
    requestLogBuffer.shift();
  }
  broadcastRequestLog(entry);
}

function broadcastRequestLog(entry) {
  const message = JSON.stringify({ type: 'requestLog', data: entry });
  for (const client of connectedClients) {
    if (client.readyState === client.OPEN) {
      client.send(message);
    }
  }
}

// LLM conversation log buffer (stores full conversation context)
const MAX_LLM_LOG_ENTRIES = 50;
let llmLogBuffer = [];

function addLlmLog(entry) {
  entry.id = Date.now() + Math.random();
  entry.timestamp = new Date().toISOString();
  llmLogBuffer.push(entry);
  if (llmLogBuffer.length > MAX_LLM_LOG_ENTRIES) {
    llmLogBuffer.shift();
  }
  broadcastLlmLog(entry);
}

function broadcastLlmLog(entry) {
  const message = JSON.stringify({ type: 'llmLog', data: entry });
  for (const client of connectedClients) {
    if (client.readyState === client.OPEN) {
      client.send(message);
    }
  }
}

// Active request tracking — broadcast to dashboard via WebSocket + SSE
let activeRequests = new Map(); // id -> { id, model, endpoint, userMessage, responseText, startTime, status }
let activeRequestIdCounter = 0;
const activeRequestEvents = new EventEmitter();
activeRequestEvents.setMaxListeners(100);

function broadcastActiveRequest(event, data) {
  const message = JSON.stringify({ type: 'activeRequest', event, data });
  for (const client of connectedClients) {
    if (client.readyState === client.OPEN) {
      client.send(message);
    }
  }
}

function startActiveRequest({ model, endpoint, messages, prompt, backend, priority = 'interactive', routing = 'auto', aliasModel = null, relayRequestId = null }) {
  const id = ++activeRequestIdCounter;
  // Extract last user message for display
  let userMessage = '';
  if (messages && Array.isArray(messages)) {
    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    userMessage = lastUser?.content || '';
    if (typeof userMessage !== 'string') {
      // Handle array content (e.g. vision messages)
      userMessage = Array.isArray(userMessage)
        ? userMessage.filter(c => c.type === 'text').map(c => c.text).join(' ')
        : String(userMessage);
    }
  } else if (prompt) {
    userMessage = typeof prompt === 'string' ? prompt : String(prompt);
  }
  const abortController = new AbortController();
  // Store full context for debugging (messages array or prompt)
  const fullContext = messages && Array.isArray(messages) ? messages : (prompt ? [{ role: 'user', content: prompt }] : []);
  const now = Date.now();
  // lastActivityAt is updated on every token (updateActiveRequest); the stall watchdog
  // aborts entries where (now - lastActivityAt) exceeds config.localStallMs.
  // slotAcquiredAt is set when the local queue slot is granted (in acquireLocalSlot);
  // null while waiting in the queue. UI shows "active" elapsed = now - slotAcquiredAt
  // vs "total" elapsed = now - startTime, so the operator can tell queue-wait from
  // actual upstream work.
  // upstreamProbe captures the latest llama.cpp /slots state for this request —
  // proof-of-life during long prompt processing (no tokens yet but slot busy).
  // aliasModel keeps the ORIGINAL alias name when the request came in through one, so
  // the reroute scanner can re-resolve the alias group later — `model` by then holds the
  // concrete local target and no longer identifies the group.
  // relayRequestId identifies this request across manager hops. Inbound, it is
  // the id our upstream router sent (echoed in /api/queue so that router can see
  // whether we have it queued or generating); outbound, fetchRemoteBackend
  // stamps the same field with the id it forwards. See downstream-wait.js.
  const entry = { id, model, aliasModel, endpoint, userMessage, fullContext, responseText: '', startTime: now, lastActivityAt: now, slotAcquiredAt: null, upstreamProbe: null, status: 'processing', tokens: 0, backend: backend || 'local', priority, routing, relayRequestId: relayRequestId || null, abortController };
  activeRequests.set(id, entry);
  // Track which model is actively being processed on the local backend
  // This is used by the offload logic to detect model-switch conflicts while a model is still loading
  if ((backend || 'local') === 'local') {
    activeLocalModel = model;
  }
  // Broadcast without non-serializable fields (abortController)
  const { abortController: _ac, ...broadcastData } = entry;
  broadcastActiveRequest('start', broadcastData);
  return id;
}

// Get the abort signal for an active request (used by proxy endpoints)
function getActiveRequestSignal(id) {
  const entry = activeRequests.get(id);
  return entry?.abortController?.signal;
}

/**
 * Start a request's "actively generating" clock.
 *
 * Called when a generation slot is granted — by acquireLocalSlot for the
 * llama.cpp lane and, via setDs4SlotGrantedObserver below, for the ds4 lane.
 * Queue-wait time before this point belongs to `startTime` (totalElapsed) and
 * must never count toward a no-token stall ceiling.
 *
 * @param {number|string|null|undefined} activeReqId activeRequests key, if the caller tracks one.
 */
function markGenerationSlotAcquired(activeReqId) {
  if (activeReqId == null) return;
  const entry = activeRequests.get(activeReqId);
  if (!entry) return;
  const now = Date.now();
  entry.lastActivityAt = now;
  entry.slotAcquiredAt = now;
}

// ds4 serializes to a single generation slot; a request waiting for it is not
// stalled, it is queued. Stamping the entry on grant is what lets /api/queue
// report waiting time apart from generation time, and what anchors the ds4
// zero-token ceiling (remoteStallVerdict) to the slot rather than to arrival.
setDs4SlotGrantedObserver(({ activeReqId }) => markGenerationSlotAcquired(activeReqId));

function updateActiveRequest(id, text) {
  const entry = activeRequests.get(id);
  if (!entry) return;
  entry.responseText += text;
  entry.tokens++;
  // Reset stall watchdog clock on each token — the request is making progress.
  entry.lastActivityAt = Date.now();
  // Emit for SSE watchers on every token
  activeRequestEvents.emit(`update:${id}`, { id, responseText: entry.responseText, tokens: entry.tokens, duration: Date.now() - entry.startTime });
  // Throttle WebSocket broadcasts: every 5 tokens to avoid flooding
  if (entry.tokens % 5 === 0 || text.includes('\n')) {
    broadcastActiveRequest('update', { id, responseText: entry.responseText, tokens: entry.tokens, duration: Date.now() - entry.startTime });
  }
}

function endActiveRequest(id, { status = 'complete', tokens = 0, responseText } = {}) {
  const entry = activeRequests.get(id);
  if (!entry) return;
  entry.status = status;
  if (tokens) entry.tokens = tokens;
  if (responseText !== undefined) entry.responseText = responseText;
  entry.duration = Date.now() - entry.startTime;
  // Track last used model
  if (entry.model && status === 'complete') {
    lastUsedModel = entry.model;
    lastUsedModelTime = Date.now();
  }
  broadcastActiveRequest('end', { id, status, tokens: entry.tokens, duration: entry.duration, responseText: entry.responseText });
  activeRequestEvents.emit(`end:${id}`, { id, status, tokens: entry.tokens, duration: entry.duration, responseText: entry.responseText });
  activeRequestEvents.removeAllListeners(`update:${id}`);
  activeRequestEvents.removeAllListeners(`end:${id}`);
  activeRequests.delete(id);
  // Update activeLocalModel: find the most recent local request still in-flight, or clear it
  if (entry.backend === 'local') {
    const remainingLocal = [...activeRequests.values()].filter(r => r.backend === 'local');
    activeLocalModel = remainingLocal.length > 0 ? remainingLocal[remainingLocal.length - 1].model : null;
  }

  // Event-driven backfill trigger: when a request completes, check if any other
  // requests are stalled and could benefit from backfill racing on a faster backend.
  // This catches cases where the timer hasn't fired yet but we know a backend is free.
  const backfillStallMs = config?.backends?.backfillStallMs ?? 15000;
  const now = Date.now();
  for (const [otherId, otherEntry] of activeRequests) {
    if (otherEntry.tokens > 0) continue; // already producing output
    if (otherEntry._backfillStarted) continue; // already racing
    if (now - otherEntry.startTime < backfillStallMs) continue; // not stalled long enough
    if (otherEntry._triggerBackfill) {
      console.log(`[backfill] Request ${otherId} stalled, triggered by completion of request ${id}`);
      otherEntry._triggerBackfill();
      break; // one at a time to avoid overwhelming backends
    }
  }
}

// Add analytics data point
function addAnalyticsPoint(category, data) {
  const point = { timestamp: Date.now(), ...data };
  analyticsData[category].push(point);
  if (analyticsData[category].length > MAX_ANALYTICS_POINTS) {
    analyticsData[category].shift();
  }
}

/**
 * Return the first finite engine measurement while preserving an explicit zero.
 *
 * @param {...unknown} values Candidate values in preference order.
 * @returns {number|null} The first finite number, or null when unreported.
 */
function firstFiniteMeasurement(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

/**
 * Read and safely normalize the optional dashboard benchmark scenario header.
 *
 * @param {import('express').Request} req Express request.
 * @returns {'general'|'repetition-assisted'} Supported workload label.
 */
function requestWorkload(req) {
  return normalizeWorkload(req.get('X-Llama-Manager-Workload'));
}

/** Upper bound in tok/s for samples used by model speed rankings. */
const MAX_RANKING_TOKENS_PER_SECOND = 10_000;

/**
 * Check whether a raw rate or historical bucket can contribute to a ranking.
 * @param {unknown} rate Candidate tokens per second.
 * @returns {boolean} Whether the rate is finite, positive and within range.
 */
function isRankingThroughput(rate) {
  return Number.isFinite(rate) && rate > 0 && rate <= MAX_RANKING_TOKENS_PER_SECOND;
}

/**
 * Record aggregate counters and append one compact durable generation sample.
 * Engine-only measurements stay nullable so remote and historical rows do not
 * acquire invented zero values.
 *
 * @param {Object} stats Completed request measurements and routing metadata.
 */
function recordTokenStats(stats) {
  const {
    promptTokens, completionTokens, tokensPerSecond, model, duration, backend, ttftMs,
    queueWaitMs, priority, cachedTokens, cacheHitKind, routingOutcome,
    promptTokensPerSecond, measuredDecodeTps, placement, draftAccepted, draftTotal, workload,
  } = stats;

  tokenStats.totalPromptTokens += promptTokens || 0;
  tokenStats.totalCompletionTokens += completionTokens || 0;
  tokenStats.totalRequests++;

  // Also accumulate into per-minute request stats
  requestStatsAccum.totalPromptTokens += promptTokens || 0;
  requestStatsAccum.totalCompletionTokens += completionTokens || 0;
  // Prepend backend name for offloaded requests so telemetry shows where it ran
  const modelKey = backend && backend !== 'local' ? `${backend}/${model || 'unknown'}` : (model || 'unknown');
  requestStatsAccum.modelCounts[modelKey] = (requestStatsAccum.modelCounts[modelKey] || 0) + 1;

  // Throughput/perf telemetry is generation-only. Embeddings requests
  // (completionTokens == 0) are still counted above (token totals + per-model
  // request counts) but must NOT enter the tok/s time-series or the recent
  // performance window, where their zero rate would deflate chat throughput
  // charts and the local processing-time estimate.
  if ((completionTokens || 0) > 0) {
    const requestRecord = {
      timestamp: Date.now(),
      promptTokens: promptTokens || 0,
      completionTokens: completionTokens || 0,
      tokensPerSecond: tokensPerSecond || 0,
      model: modelKey,
      duration: duration || 0
    };

    tokenStats.recentRequests.push(requestRecord);
    if (tokenStats.recentRequests.length > MAX_RECENT_REQUESTS) {
      tokenStats.recentRequests.shift();
    }

    // Add to time-series
    addAnalyticsPoint('tokens', requestRecord);

    // Durable per-request sample for the model performance table. Only the
    // local llama paths report engine timings, so ttft is null for remote
    // backends and ds4 rather than a misleading zero.
    recordRequestSample({
      ts: requestRecord.timestamp,
      m: modelKey,
      b: backend || 'local',
      tps: Math.round((tokensPerSecond || 0) * 10) / 10,
      prompt_per_second: Number.isFinite(promptTokensPerSecond)
        ? Math.round(promptTokensPerSecond * 10) / 10
        : null,
      ...(Number.isFinite(measuredDecodeTps) && measuredDecodeTps >= 0
        ? { measuredDecodeTps: Math.round(measuredDecodeTps * 10) / 10 }
        : {}),
      ...placement,
      ttft: Number.isFinite(ttftMs) ? Math.round(ttftMs) : null,
      draft_n_accepted: Number.isFinite(draftAccepted) ? draftAccepted : null,
      draft_n: Number.isFinite(draftTotal) ? draftTotal : null,
      dur: Math.round(duration || 0),
      pt: promptTokens || 0,
      ct: completionTokens || 0,
      qw: Number.isFinite(queueWaitMs) ? Math.round(queueWaitMs) : null,
      pc: priority || 'interactive',
      cached: Number.isFinite(cachedTokens) ? cachedTokens : null,
      cache: cacheHitKind || 'none',
      routing: routingOutcome || (backend && backend !== 'local' ? 'offloaded' : 'local'),
      workload: normalizeWorkload(workload),
    });
  }
}

// Default presets - seeded on first run, can be deleted by user
const DEFAULT_PRESETS = {
  gpt120: {
    id: 'gpt120',
    name: 'GPT-OSS 120B',
    description: 'Large reasoning model with high effort mode',
    hfRepo: 'Unsloth/gpt-oss-120b-GGUF:Q5_K_M',
    context: 131072,
    config: {
      chatTemplateKwargs: '{"reasoning_effort": "high"}',
      reasoningFormat: 'deepseek',
      temp: 1.0,
      topP: 1.0,
      topK: 0,
      minP: 0,
      extraSwitches: '--jinja'
    }
  },
  qwen3: {
    id: 'qwen3',
    name: 'Qwen3 Coder 30B-A3B',
    description: 'Fast MoE coding model with 30B total / 3B active params',
    hfRepo: 'Unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q5_K_M',
    context: 0,
    config: {
      chatTemplateKwargs: '',
      reasoningFormat: 'deepseek',
      temp: 0.7,
      topP: 1.0,
      topK: 20,
      minP: 0,
      extraSwitches: '--jinja'
    }
  },
  'qwen2.5': {
    id: 'qwen2.5',
    name: 'Qwen 2.5 Coder 32B',
    description: 'Dense 32B coding model, high quality',
    hfRepo: 'Qwen/Qwen2.5-Coder-32B-Instruct-GGUF:Q5_K_M',
    context: 0,
    config: {
      chatTemplateKwargs: '',
      reasoningFormat: 'deepseek',
      temp: 0.7,
      topP: 1.0,
      topK: 20,
      minP: 0,
      extraSwitches: '--jinja'
    }
  },
  'muse-glimmer-30b': {
    id: 'muse-glimmer-30b',
    name: 'Muse Glimmer 30B (vision)',
    description: 'Meta dense 30B reasoning + vision model; needs llama.cpp >= b10353. -hf also fetches the mmproj.',
    hfRepo: 'unsloth/Muse-Glimmer-30B-GGUF:UD-Q4_K_XL',
    context: 131072,
    config: {
      chatTemplateKwargs: '',
      reasoningFormat: 'deepseek',
      temp: 1.0,
      topP: 0.95,
      topK: 64,
      minP: 0,
      extraSwitches: '--jinja'
    }
  }
};

// Ensure models directory exists
if (!existsSync(MODELS_DIR)) {
  mkdirSync(MODELS_DIR, { recursive: true });
}

// Load or initialize config
function loadConfig() {
  let persisted = {};
  if (existsSync(CONFIG_PATH)) {
    persisted = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  }
  const cfg = applyConfigDefaults(persisted, process.env);

  // Migration: rename customPresets to presets
  if (cfg.customPresets) {
    if (cfg.presets) {
      // Both customPresets and presets exist; merge and log a warning.
      console.warn(
        'Config contains both "customPresets" and "presets". ' +
        'Merging them and removing "customPresets".'
      );
      cfg.presets = { ...cfg.customPresets, ...cfg.presets };
    } else {
      cfg.presets = cfg.customPresets;
    }
    delete cfg.customPresets;
    saveConfig(cfg);
  }

  // Seed default presets only once on first installation
  if (!cfg.presetsSeeded) {
    let updated = false;

    // Only seed defaults if presets is empty or doesn't exist
    if (!cfg.presets || Object.keys(cfg.presets).length === 0) {
      cfg.presets = { ...DEFAULT_PRESETS };
      updated = true;
    }

    cfg.presetsSeeded = true;
    // Save if we seeded presets or if we're upgrading an old config to include the flag
    saveConfig(cfg);
  }

  // Migration: fold the per-backend `modelMapping` tables and the legacy
  // defaultBigModel/defaultSmallModel keys into the unified `config.aliases` table,
  // which is now the only routing mechanism (see api/alias-migration.js). Idempotent
  // — keyed on `aliases` already existing — so every boot after the first is a no-op.
  // The local model list is passed so a mapping key that names a real local model
  // keeps a local target and does not become remote-only.
  const aliasMigration = migrateModelMappings(cfg, localModelNames(true));
  if (aliasMigration.migrated) {
    for (const warning of aliasMigration.warnings) {
      console.warn(`[aliases] migration: ${warning}`);
    }
    console.log(`[aliases] migrated ${Object.keys(cfg.aliases || {}).length} alias group(s) from modelMapping / default-model config`);
    saveConfig(cfg);
  }

  return cfg;
}

function saveConfig(config) {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

let config = loadConfig();

// Seed the top-level `ds4` engine block (ds4-server / DeepSeek V4 Flash) with
// resolved defaults so it is visible/editable in config.json. resolveDs4Config
// still applies defaults + DS4_* env at read time, so this is purely for
// discoverability and persistence — non-destructive to any operator overrides.
if (!config.ds4) {
  config.ds4 = resolveDs4Config(config, RUNTIME_ENV);
  try { saveConfig(config); } catch { /* best-effort seed */ }
}

// Point the default aliases at duo once its weights are on the box: `default-big`
// becomes the plan -> execute -> review chain, and `default-small` points straight at
// duo's OWN worker rather than an unrelated small model. That second half is the
// important one — under duo the worker is already resident, so a small request is
// served without a load and without evicting the planner.
//
// Seeded exactly once, keyed on `duoAliasesSeeded`, so an operator who later repoints
// either alias keeps their choice on every subsequent boot.
if (!config.duoAliasesSeeded) {
  const duoWeights = duoWeightPaths();
  if (duoWeights.plannerExists && duoWeights.workerExists) {
    if (!config.aliases || typeof config.aliases !== 'object') config.aliases = {};
    for (const [name, targets] of Object.entries(duoAliasTargets())) {
      config.aliases[name] = { targets };
    }
    config.duoAliasesSeeded = true;
    try {
      saveConfig(config);
      console.log(`[aliases] duo present: ${BIG_ALIAS} -> ${DUO_CHAIN_ID}, ${SMALL_ALIAS} -> ${DUO_WORKER_ID}`);
    } catch { /* best-effort seed */ }
  }
}

// ── Resource guard (memory fit + thermal governor) ───────────────────────────
// Added after the gpt-oss-120b incident (system RAM 99.9%, APU 98-99C, crash
// loop). Runtime protections: thermal throttle/unload, bounded queue, earlier
// memory threshold, plus a coarse pre-flight that hard-refuses models whose
// weights alone cannot fit. All thresholds are configurable via config.guard.
let guardThermalState = 'normal';
let guardDispatchPaused = false;
let guardLast = { state: 'normal', maxTempC: 0, gpuC: 0, cpuC: 0, paused: false, at: 0 };

// Memory-pressure governor state. Separate from the thermal state above because
// the two shed differently: thermal NEVER unloads (an idle model is not a heat
// source), whereas memory pressure MUST unload — on kernel 7.0.0-28 letting the
// kernel OOM-kill llama-server panics the whole box (NULL deref in
// amdgpu_hmm_range_valid via the KFD SVM teardown race).
let guardMemState = 'normal';
let guardMemPaused = false;
let guardMemLastShedAt = 0;
let guardMemLast = { state: 'normal', availableBytes: 0, shed: false, at: 0, reason: '' };

/** Resolve guard config merged with conservative defaults. */
function guardCfg() {
  const g = (config && config.guard) || {};
  return {
    enabled: g.enabled !== false,
    warnC: g.warnC ?? GUARD_DEFAULTS.warnC,
    resumeC: g.resumeC ?? GUARD_DEFAULTS.resumeC,
    criticalC: g.criticalC ?? GUARD_DEFAULTS.criticalC,
    // Heat-attribution + hard-safety knobs (shared CPU/iGPU die). See thermalDecision.
    gpuWarnC: g.gpuWarnC ?? GUARD_DEFAULTS.gpuWarnC,
    appCpuHeatPct: g.appCpuHeatPct ?? GUARD_DEFAULTS.appCpuHeatPct,
    hardCriticalC: g.hardCriticalC ?? GUARD_DEFAULTS.hardCriticalC,
    headroomFrac: g.headroomFrac ?? GUARD_DEFAULTS.headroomFrac,
    reservedHeadroomGb: g.reservedHeadroomGb ?? null,
    kvBytesPerToken: g.kvBytesPerToken ?? GUARD_DEFAULTS.kvBytesPerToken,
    overheadBytes: g.overheadBytes ?? GUARD_DEFAULTS.overheadBytes,
    minContext: g.minContext ?? GUARD_DEFAULTS.minContext,
    memThresholdPct: g.memThresholdPct ?? 90,
    // Runtime memory-pressure governor (see memoryPressureDecision). Bytes of
    // MemAvailable; configured in GiB for operator sanity.
    memShedBelowBytes: (g.memShedBelowGb ?? 16) * (2 ** 30),
    memCriticalBelowBytes: (g.memCriticalBelowGb ?? 6) * (2 ** 30),
    memWatchBelowBytes: (g.memWatchBelowGb ?? 24) * (2 ** 30),
    memResumeAboveBytes: (g.memResumeAboveGb ?? 32) * (2 ** 30),
    memShedCooldownMs: g.memShedCooldownMs ?? GUARD_DEFAULTS.memShedCooldownMs,
    // ds4-server memory watchdog: ds4 holds ~81GB resident by design, so a system
    // memory threshold breach at its baseline is NOT a leak (a restart reloads the
    // same 81GB). The watchdog only restarts ds4 when its RSS exceeds its expected
    // baseline (ds4ExpectedResidentGb) by ds4MemLeakMarginFrac — a genuine leak.
    ds4ExpectedResidentGb: g.ds4ExpectedResidentGb ?? 85,
    ds4MemLeakMarginFrac: g.ds4MemLeakMarginFrac ?? 0.15,
    // Absolute GiB of free RAM required ABOVE the ds4 model weights before spawning
    // ds4 (the pre-eviction reclaim gate). Absolute, NOT a fraction of total RAM: the
    // ds4 model is ~65% of a 124GB box, so a percentage headroom (guard.headroomFrac,
    // used for llama fitting) demands more free RAM than a shared box can ever reach
    // and the gate never opens. A small absolute margin suffices — the mem-watchdog
    // handles runtime growth after load. Default 8 GiB.
    ds4ReclaimHeadroomGb: g.ds4ReclaimHeadroomGb ?? 8,
    // Soft local-queue cap. Raised well above the old fixed 8: at/over this we offload to a
    // remote (if one can serve the request) or — for models with no remote (e.g. gpt-oss-120b)
    // — keep queuing DEEPER instead of failing. Requests are only rejected when the model is
    // genuinely stalled (queueStallMs below) or the hard ceiling is hit. See queue-admission.js.
    maxQueueDepth: g.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH,
    // Absolute runaway backstop for the local queue — reject beyond this no matter what.
    maxQueueHardCeiling: g.maxQueueHardCeiling ?? DEFAULT_HARD_MAX,
    // "Not draining" window: if nothing completes locally within this long while the queue is
    // deep, the model is treated as stalled/wedged and new requests are rejected.
    queueStallMs: g.queueStallMs ?? DEFAULT_STALL_MS,
    // Memory-recovery knobs: when a model would be refused for lack of free RAM
    // but the RAM is reclaimable (held by other loaded models / a stale stack),
    // free it and retry instead of returning 507. recoveryEnabled gates the
    // whole behaviour; recoveryRestartCooldownMs throttles the restart fallback
    // so a burst of requests can't kill/restart in a loop.
    recoveryEnabled: g.recovery !== false,
    recoveryRestartCooldownMs: g.recoveryRestartCooldownMs ?? 30000
  };
}

/** Currently-available system memory in bytes (MemAvailable), 0 if unreadable. */
function memAvailableBytes() {
  try {
    const m = readFileSync('/proc/meminfo', 'utf8');
    return (parseInt(m.match(/MemAvailable:\s+(\d+)/)?.[1] || '0', 10)) * 1024;
  } catch { return 0; }
}

/** Total system memory in bytes (MemTotal), 0 if unreadable. */
function memTotalBytes() {
  try {
    const m = readFileSync('/proc/meminfo', 'utf8');
    return (parseInt(m.match(/MemTotal:\s+(\d+)/)?.[1] || '0', 10)) * 1024;
  } catch { return 0; }
}

/** Best-effort: on-disk size (bytes) of the GGUF backing a model id (0 = unknown). */
function resolveModelSizeBytes(modelId) {
  return bestLocalModelMatch(modelId)?.size || 0;
}

/**
 * The largest local GGUF entry whose name matches `modelId` (normalized, either way a
 * substring), i.e. the model's weights rather than a projector beside them.
 * @param {string} modelId model id as the router names it.
 * @returns {{name:string, path:string, size:number}|null} the scanLocalModels() entry, or null.
 */
function bestLocalModelMatch(modelId) {
  if (!modelId) return null;
  try {
    const norm = normalizeModelKey;
    const target = norm(modelId);
    let best = null;
    for (const m of scanLocalModels()) {
      const n = norm(m.name);
      if ((n === target || n.includes(target) || target.includes(n)) && (m.size || 0) > (best?.size || 0)) best = m;
    }
    return best;
  } catch { return null; }
}

// path -> on-disk size cache so the loaded-models snapshot refresher never re-stats an
// unchanged GGUF. Sizes only change when a file is replaced, which is rare relative to the
// per-few-seconds refresh, so a simple unbounded cache keyed by absolute path is fine.
const ggufFileSizeCache = new Map();

/**
 * Best-effort on-disk size (bytes) of the GGUF at `modelPath`, summing split parts
 * (`-00001-of-000NN.gguf`) so a multi-part big model isn't undercounted below the protect
 * threshold. Cached by path; returns 0 on any failure (treated as "unknown" -> not protected).
 * @param {string} modelPath Absolute path to the (first) GGUF file, from `--model <path>`.
 * @returns {number} Total bytes, or 0 if unreadable.
 */
function ggufFileSizeBytes(modelPath) {
  if (!modelPath) return 0;
  if (ggufFileSizeCache.has(modelPath)) return ggufFileSizeCache.get(modelPath);
  let size = 0;
  try {
    const split = modelPath.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/);
    if (split) {
      const total = parseInt(split[3], 10);
      for (let i = 1; i <= total; i++) {
        const part = `${split[1]}-${String(i).padStart(5, '0')}-of-${split[3]}.gguf`;
        try { size += statSync(part).size; } catch {}
      }
    } else {
      size = statSync(modelPath).size;
    }
  } catch { size = 0; }
  ggufFileSizeCache.set(modelPath, size);
  return size;
}

/**
 * Pure: turn a router `/v1/models` `data` array into the `[{ id, sizeBytes }]` shape that
 * protectResidentDecision() consumes. Keeps only models the router reports as resident
 * (`status.value === 'loaded'`) and resolves each size via the injected `sizeOf` resolver,
 * extracting the GGUF path from the model's `--model <path>` launch arg. Side-effect free so
 * it can be unit-tested against captured router responses.
 * @param {Array<object>} modelsData The `data` array from a router /v1/models response.
 * @param {(path: (string|null), id: string) => number} sizeOf Resolves bytes for a model.
 * @returns {Array<{id: string, sizeBytes: number}>} Resident models with sizes.
 */
function buildLoadedModels(modelsData, sizeOf) {
  if (!Array.isArray(modelsData)) return [];
  return modelsData
    .filter(m => m && m.status?.value === 'loaded')
    .map(m => {
      const args = Array.isArray(m.status?.args) ? m.status.args : [];
      const i = args.indexOf('--model');
      const path = i >= 0 && i + 1 < args.length ? args[i + 1] : null;
      return { id: m.id, sizeBytes: sizeOf(path, m.id) };
    });
}

/**
 * Refresh loadedModelsSnapshot from the local router's model list. Runs off the routing hot
 * path (interval + at boot). Sizes come from the on-disk GGUF (cached); if the GGUF path is
 * missing/unreadable it falls back to name-matching the local model catalog. On any fetch/parse
 * error the previous snapshot is intentionally KEPT (not cleared) so a transient router blip
 * can't briefly disable protect-resident and trigger an evict/reload of the big model.
 */
async function refreshLoadedModelsSnapshot() {
  try {
    const res = await fetch(`http://localhost:${LLAMA_PORT}/models`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return;
    const data = await res.json();
    loadedModelsSnapshot = buildLoadedModels(
      data.data,
      (path, id) => ggufFileSizeBytes(path) || resolveModelSizeBytes(id)
    );
  } catch { /* keep the last good snapshot; tolerate transient failures */ }
}
setInterval(refreshLoadedModelsSnapshot, 5000).unref?.();
refreshLoadedModelsSnapshot();

let desiredResidencyRestorePromise = null;
/** Restore persisted desired models after the llama router becomes ready. */
async function restoreDesiredResidentModels() {
  if (desiredResidencyRestorePromise) return desiredResidencyRestorePromise;
  desiredResidencyRestorePromise = (async () => {
    const desiredModels = desiredResidentModels();
    if (desiredModels.length === 0 || currentEngine !== ENGINE_TYPES.LLAMA) return;
    // Never restore residency while the memory governor is shedding — it would
    // reload the exact weights just freed and oscillate the box back toward the
    // OOM kill we are avoiding. Recovery is lazy: the next request reloads.
    if (guardMemState !== 'normal') {
      addLog('models', `Desired residency restore deferred: memory governor is ${guardMemState} (${guardMemLast.reason})`);
      return;
    }
    const ready = await waitForServerReady({ maxWait: ENGINE_START_WAIT_MS, label: 'residency-restore' });
    if (!ready) {
      addLog('models', 'Desired residency restore deferred: llama router is not ready');
      return;
    }
    await refreshLoadedModelsSnapshot();
    for (const model of desiredModels) {
      if (loadedModelsSnapshot.some((loaded) => loaded.id === model)) continue;
      const response = await fetch(`http://127.0.0.1:${API_PORT}/api/models/load`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
      });
      if (!response.ok) {
        const detail = await response.text();
        addLog('models', `Desired residency unavailable for ${model}: ${detail}`);
      }
    }
    await refreshLoadedModelsSnapshot();
  })();
  try {
    await desiredResidencyRestorePromise;
  } finally {
    desiredResidencyRestorePromise = null;
  }
}

/** Total resident memory (bytes) held by all running llama-server processes. */
function llamaServerRssBytes() {
  return commRssBytes('llama-server');
}

/**
 * Total resident memory (bytes) held by all running ds4-server processes. Used by
 * the memory watchdog to measure ds4's residency against its expected 81GB
 * baseline (a restart only reclaims memory when ds4 has leaked ABOVE baseline).
 */
function ds4ServerRssBytes() {
  return commRssBytes('ds4-server');
}

/** Sum VmRSS (bytes) across all /proc processes whose comm matches `name`. */
function commRssBytes(name) {
  let kb = 0;
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let comm;
      try { comm = readFileSync(`/proc/${pid}/comm`, 'utf-8').trim(); } catch { continue; }
      if (comm !== name) continue;
      try { kb += parseRssKb(readFileSync(`/proc/${pid}/status`, 'utf-8')); } catch {}
    }
  } catch {}
  return kb * 1024;
}

/** Ids of the models the router currently reports as loaded ([] on any error). */
async function listLoadedModelIds() {
  try {
    const res = await fetch(`http://localhost:${LLAMA_PORT}/models`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.data || []).filter(m => m.status?.value === 'loaded').map(m => m.id);
  } catch { return []; }
}

/**
 * Bytes that unloading the OTHER resident models would free, for the admission guard.
 *
 * The guard's refuse-vs-reclaim decision used llama-server RSS alone, which understates
 * mmap-backed weights by a wide margin (26.5 GB RSS for a resident 82 GB model, because
 * the weights are page cache rather than anonymous memory). It therefore refused models
 * it could have served by evicting. Router model ids are repo DIRECTORIES while the disk
 * scan reports the files inside them, so sizes are summed per directory.
 *
 * @param {string} modelId The model being admitted, excluded from the total.
 * @returns {Promise<number>} Reclaimable bytes.
 */
async function reclaimableBytesForLoad(modelId) {
  let sizes = [];
  try {
    const loaded = (await listLoadedModelIds()).filter(id => id !== modelId);
    const local = scanLocalModels();
    sizes = loaded.map(id => local
      .filter(m => m.name === id || m.name.startsWith(`${id}/`))
      .reduce((total, m) => total + (m.size || 0), 0));
  } catch { /* best effort: fall back to RSS alone */ }
  return reclaimableMemoryBytes({ rssBytes: llamaServerRssBytes(), residentModelBytes: sizes });
}

/** Format bytes as a 1-decimal GiB string for guard log/error messages. */
function gibStr(n) { return (n / (2 ** 30)).toFixed(1); }

/** Throw the MODEL_TOO_LARGE (507) error with the standard message. */
function throwModelTooLarge(modelId, requiredBytes, budgetBytes) {
  const err = new Error(`Model "${modelId}" is too large to serve safely: needs ~${gibStr(requiredBytes)} GiB but only ~${gibStr(budgetBytes)} GiB is free. Use a smaller quant or free memory.`);
  err.code = 'MODEL_TOO_LARGE';
  err.statusCode = 507;
  throw err;
}

/** Log the coarse context-cap warning when the requested context may not fit. */
function warnContextMayNotFit(modelId, contextSize, cfg) {
  const fileBytes = resolveModelSizeBytes(modelId);
  if (!fileBytes) return;
  const fit = checkModelFit({
    fileBytes, contextSize: contextSize || cfg.minContext, availableBytes: memAvailableBytes(),
    kvBytesPerToken: cfg.kvBytesPerToken, overheadBytes: cfg.overheadBytes,
    headroomFrac: cfg.headroomFrac,
    totalBytes: memTotalBytes(),
    reservedHeadroomBytes: cfg.reservedHeadroomGb > 0 ? cfg.reservedHeadroomGb * (2 ** 30) : undefined,
    minContext: cfg.minContext,
    mmapped: modelUsesMmap()
  });
  if (fit.fits || fit.recommendedContext === null) return;
  addLog('system', `[guard] ${modelId}: context ${contextSize} may not fit (~${gibStr(fit.requiredBytes)} GiB vs budget ${gibStr(fit.budgetBytes)} GiB); recommended <= ${fit.recommendedContext}. Monitoring memory at runtime.`);
}

// Timestamp of the last memory-recovery restart, so a burst of requests for an
// oversized model can't drive a kill/restart loop (the cooldown forces a refuse
// instead once we've already restarted recently).
let lastRecoveryRestartAt = 0;

/**
 * Pre-flight memory guard with graceful recovery. Decides, via planMemoryRecovery,
 * whether the requested model can be served at the current MemAvailable. When it
 * can't but the shortfall is reclaimable (RAM held by other loaded models or a
 * stale llama stack), it frees memory and retries instead of refusing:
 *   1. unload other loaded models via the router API (fast, keeps the router warm),
 *   2. if that isn't enough, restart llama-server (the proven recovery), throttled
 *      by a cooldown so it can't thrash.
 * Only when the weights cannot fit even on a fully-freed box does it throw
 * MODEL_TOO_LARGE (507). Already-loaded models are served. Unknown sizes fail
 * open for compatibility unless the caller requires a known local footprint.
 *
 * @param {string} modelId Exact local model identifier.
 * @param {number} contextSize Requested context length.
 * @param {{requireKnownSize?:boolean}} [options] Admission strictness.
 * @returns {Promise<void>}
 * @throws {Error} With statusCode 503/507 when admission cannot be proven safe.
 */
async function preflightModelGuard(modelId, contextSize, { requireKnownSize = false } = {}) {
  const cfg = guardCfg();
  if (!cfg.enabled) return;
  const loaded = await listLoadedModelIds();
  if (loaded.includes(modelId)) return;
  const fileBytes = resolveModelSizeBytes(modelId);
  if (!fileBytes) {
    if (!requireKnownSize) return;
    const error = new Error(`Cannot safely preload model "${modelId}": local model size is unknown.`);
    error.code = 'MODEL_SIZE_UNKNOWN';
    error.statusCode = 503;
    throw error;
  }

  // Size THIS model: KV from its GGUF attention metadata (a hybrid such as Qwen3.6-35B-A3B
  // needs 20 KiB/token, not the flat 256), its own context when the operator set one, and
  // no mmap discount when every layer lives in GTT anyway. Unknown models keep the flat knobs.
  const gguf = bestLocalModelMatch(modelId)?.path;
  const meta = gguf ? readGgufAttentionMetadata(gguf) : null;
  const model = modelAdmissionKnobs({
    kv: kvFootprint(meta), blockCount: meta?.blockCount, gpuLayers: config.gpuLayers || 99,
    loadModeMmap: modelUsesMmap(), flatKvBytesPerToken: cfg.kvBytesPerToken, overheadBytes: cfg.overheadBytes,
    contextSize: contextSize || cfg.minContext,
    contextOverride: modelContextOverride(normalizeModelPresetOptions(config.modelPresetOptions).options, modelId),
  });
  const knobs = {
    kvBytesPerToken: model.kvBytesPerToken, overheadBytes: model.overheadBytes,
    headroomFrac: cfg.headroomFrac,
    totalBytes: memTotalBytes(),
    reservedHeadroomBytes: cfg.reservedHeadroomGb > 0 ? cfg.reservedHeadroomGb * (2 ** 30) : undefined,
    minContext: cfg.minContext,
    mmapped: model.mmapped
  };
  const ctx = model.contextSize;

  const plan = planMemoryRecovery({
    fileBytes, contextSize: ctx, availableBytes: memAvailableBytes(),
    alreadyLoaded: false, reclaimableBytes: await reclaimableBytesForLoad(modelId), ...knobs
  });

  if (plan.action === 'serve') { warnContextMayNotFit(modelId, contextSize, cfg); return; }
  if (plan.action === 'refuse') {
    // Refusing to serve is the single most important guard event to leave a trace of, and
    // it was the one that logged nothing: the operator got a 502 and the server said
    // nothing about why. Debugging the refusal that prompted this meant reconstructing the
    // arithmetic by hand from the error string. Log the inputs, not just the verdict.
    addLog('system', `[guard] ${modelId}: REFUSED — needs ~${gibStr(plan.requiredBytes)} GiB, `
      + `budget ~${gibStr(plan.budgetBytes)} GiB, ~${gibStr(plan.reclaimableBudgetBytes)} GiB `
      + `even after reclaiming (${plan.reason}).`);
    throwModelTooLarge(modelId, plan.requiredBytes, plan.budgetBytes);
  }

  // plan.action === 'reclaim': free RAM and retry. Honour the recovery toggle —
  // if disabled, fall back to the original hard refuse.
  if (!cfg.recoveryEnabled) throwModelTooLarge(modelId, plan.requiredBytes, plan.budgetBytes);

  addLog('system', `[guard] ${modelId} needs ~${gibStr(plan.requiredBytes)} GiB but only ~${gibStr(plan.budgetBytes)} GiB free; reclaiming memory (budget after free ~${gibStr(plan.reclaimableBudgetBytes)} GiB) and retrying.`);

  // Step 1: unload other loaded models (fast, no restart). Give the kernel a
  // moment to reclaim the pages, then re-measure.
  const unloaded = await unloadOtherModels(modelId);
  if (unloaded) {
    await new Promise(r => setTimeout(r, 1500));
    if (planMemoryRecovery({ fileBytes, contextSize: ctx, availableBytes: memAvailableBytes(), alreadyLoaded: false, reclaimableBytes: await reclaimableBytesForLoad(modelId), ...knobs }).action === 'serve') {
      addLog('system', `[guard] ${modelId}: freed enough memory by unloading other models; serving.`);
      warnContextMayNotFit(modelId, contextSize, cfg);
      return;
    }
  }

  // Step 2: restart llama-server to free everything (the proven fix), throttled
  // by a cooldown so a request burst can't kill/restart in a loop.
  const sinceRestart = Date.now() - lastRecoveryRestartAt;
  if (sinceRestart < cfg.recoveryRestartCooldownMs) {
    addLog('system', `[guard] ${modelId}: still short after unload but restarted ${Math.round(sinceRestart / 1000)}s ago (cooldown ${Math.round(cfg.recoveryRestartCooldownMs / 1000)}s); refusing to avoid restart thrash.`);
    throwModelTooLarge(modelId, plan.requiredBytes, plan.budgetBytes);
  }
  addLog('system', `[guard] ${modelId}: unload insufficient; restarting llama-server to free memory.`);
  lastRecoveryRestartAt = Date.now();
  await restartLlamaServer({ governed: false });

  // Re-evaluate on the freshly-restarted (nothing-loaded) box.
  const after = planMemoryRecovery({
    fileBytes, contextSize: ctx, availableBytes: memAvailableBytes(),
    alreadyLoaded: false, reclaimableBytes: await reclaimableBytesForLoad(modelId), ...knobs
  });
  if (after.action === 'serve') { warnContextMayNotFit(modelId, contextSize, cfg); return; }
  throwModelTooLarge(modelId, after.requiredBytes, after.budgetBytes);
}

// Apply configured concurrency limit
if (config.maxConcurrentRequests) {
  llamaQueue.setConcurrency(config.maxConcurrentRequests);
}

// Initialize remote backend queues
initBackendQueues();

// WebSocket stats broadcasting
const STATS_INTERVAL = parseInt(process.env.STATS_INTERVAL) || 1000; // Default 1 second
const GPU_STATS_CACHE_MS = parseInt(process.env.GPU_STATS_CACHE_MS) || 5000;
let statsInterval = null;
let connectedClients = new Set();
let statsBroadcastInFlight = false;

// Get CPU temperature from thermal zones
function getCpuTemperature() {
  // Prefer the AMD APU die sensor (k10temp "Tctl") — the authoritative CPU/APU thermal
  // signal the governor should act on. The generic /sys/class/thermal thermal_zone0 is
  // 'acpitz' on this board (a chassis sensor) which reads several degrees hotter than the
  // die; using it made the governor pause too early and, worse, HOLD the pause after
  // cooling (acpitz stayed above the resume threshold while the die was already cool),
  // so local dispatch never resumed.
  try {
    for (const h of readdirSync('/sys/class/hwmon')) {
      try {
        if (readFileSync(`/sys/class/hwmon/${h}/name`, 'utf-8').trim() !== 'k10temp') continue;
        const milli = parseInt(readFileSync(`/sys/class/hwmon/${h}/temp1_input`, 'utf-8').trim());
        if (milli > 0) return Math.round(milli / 100) / 10;
      } catch { continue; }
    }
  } catch { /* fall through to thermal zones */ }
  // Fallback: first /sys/class/thermal zone with a reading (non-AMD hosts).
  try {
    for (const f of readdirSync('/sys/class/thermal/')) {
      if (!f.startsWith('thermal_zone')) continue;
      try {
        const temp = parseInt(readFileSync(`/sys/class/thermal/${f}/temp`, 'utf-8').trim());
        if (temp > 0) return Math.round(temp / 100) / 10;
      } catch { continue; }
    }
  } catch {
    // Thermal sensors not available
  }
  return null;
}

// Path of the JSON snapshot written by the root health-snapshot timer. The API
// only ever READS this: SMART, /dev/kmsg and pstore are all root-only, and a
// drive in the act of failing can wedge an nvme command indefinitely, so that
// work must not sit in the request path.
const HEALTH_SNAPSHOT_PATH = process.env.HEALTH_SNAPSHOT_PATH || '/run/llama-manager/health-snapshot.json';

// Read per-NVMe-controller temperature straight from hwmon.
//
// This needs no privilege at all -- verified on the appliance -- so temperature
// keeps reporting on a freshly flashed box whose snapshot timer has never fired.
// Each controller links its own hwmon (/sys/class/nvme/nvme1/hwmon3), which is
// what ties a sensor to a drive; matching by index would be a guess. "Composite"
// is the drive-level reading, preferred over the individual sensors.
function getDriveTemperatures() {
  const out = {};
  let names;
  try {
    names = readdirSync('/sys/class/nvme').filter((n) => /^nvme\d+$/.test(n));
  } catch { return out; }
  for (const name of names) {
    try {
      const hw = readdirSync(`/sys/class/nvme/${name}`).find((e) => /^hwmon\d+$/.test(e));
      if (!hw) continue;
      const dir = `/sys/class/nvme/${name}/${hw}`;
      let composite = null;
      let first = null;
      for (const entry of readdirSync(dir)) {
        const m = entry.match(/^temp(\d+)_input$/);
        if (!m) continue;
        const milli = parseInt(readFileSync(`${dir}/${entry}`, 'utf-8').trim());
        if (!Number.isFinite(milli)) continue;
        const degrees = Math.round(milli / 100) / 10;
        if (first === null) first = degrees;
        let label = '';
        try { label = readFileSync(`${dir}/temp${m[1]}_label`, 'utf-8').trim(); } catch { /* unlabeled */ }
        if (label === 'Composite') composite = degrees;
      }
      const value = composite ?? first;
      if (value !== null) out[name] = value;
    } catch { continue; }
  }
  return out;
}

// Read the privileged snapshot. Absent is normal and not an error: the timer may
// not have fired yet, or nvme-cli may be missing. Returns null so the caller
// renders health as unknown rather than as healthy.
function readHealthSnapshot() {
  try {
    return JSON.parse(readFileSync(HEALTH_SNAPSHOT_PATH, 'utf-8'));
  } catch { return null; }
}

// lspci's slot -> name map, resolved AT MOST ONCE for the life of the process.
// /api/system is polled continuously and every card is described on every poll,
// so spawning lspci per card per poll would be a real regression. The PCI bus
// does not change under a running kernel, so one read is also the correct one.
// null means "not attempted yet"; an empty map means lspci is absent, which is
// an ordinary outcome and not retried.
let lspciNamesCache = null;
function lspciNames() {
  if (lspciNamesCache) return lspciNamesCache;
  try {
    // stderr is discarded: on a box without lspci the shell's "not found" would
    // otherwise land in the appliance log as if something had gone wrong.
    lspciNamesCache = parseLspciNames(execSync('lspci -mm', { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    lspciNamesCache = {}; // not installed, or it failed -- either way, stop asking
  }
  return lspciNamesCache;
}

// Live telemetry for every NVIDIA card, refreshed off the request path.
//
// nvidia-smi is the ONLY source of an NVIDIA card's temperature, power,
// utilisation, memory-in-use and clocks: the 610 open driver registers no
// hwmon at all (verified on the appliance after installing it), so the sysfs
// reads that serve every AMD card return nothing here.
//
// The FIRST call is synchronous, so the very first /api/stats already carries
// the exact VRAM figure instead of briefly showing the PCI-aperture estimate
// and then correcting itself. Every refresh after that is asynchronous: this
// runs once per stats broadcast (1s by default), and a synchronous spawn on
// that cadence would block the event loop for tens of milliseconds each time.
// Callers get the last good sample while a refresh is in flight.
//
// One spawn covers ALL cards, never one per card.
let nvidiaSmiCards = {};
let nvidiaSmiFetchedAt = 0;
let nvidiaSmiInflight = false;
// Absent nvidia-smi is the normal case on an AMD appliance. After the first
// failure we stop asking entirely rather than spawning a doomed process every
// second for the life of the box.
let nvidiaSmiUsable = true;
const NVIDIA_SMI_CMD = `nvidia-smi --query-gpu=${NVIDIA_SMI_QUERY} --format=csv,noheader,nounits`;

function nvidiaSmiTelemetry() {
  if (!nvidiaSmiUsable) return nvidiaSmiCards;

  if (nvidiaSmiFetchedAt === 0) {
    // First use only: pay one blocking call to get VRAM right immediately.
    try {
      nvidiaSmiCards = parseNvidiaSmi(execSync(NVIDIA_SMI_CMD, {
        encoding: 'utf-8',
        timeout: 5000,
        // stderr discarded: "nvidia-smi: not found" in the log of an AMD-only
        // appliance reads as a fault rather than as the normal case.
        stdio: ['ignore', 'pipe', 'ignore'],
      }));
    } catch {
      nvidiaSmiUsable = false;
    }
    nvidiaSmiFetchedAt = Date.now();
    return nvidiaSmiCards;
  }

  if (!nvidiaSmiInflight && Date.now() - nvidiaSmiFetchedAt >= STATS_INTERVAL) {
    nvidiaSmiInflight = true;
    exec(NVIDIA_SMI_CMD, { encoding: 'utf-8', timeout: 5000 }, (err, stdout) => {
      nvidiaSmiInflight = false;
      nvidiaSmiFetchedAt = Date.now();
      // A transient failure keeps the last sample rather than blanking the
      // card; only the very first call decides the tool is absent.
      if (!err) nvidiaSmiCards = parseNvidiaSmi(stdout);
    });
  }
  return nvidiaSmiCards;
}

// One card's telemetry, matched on the bus:device.function tail because
// nvidia-smi zero-pads the PCI domain to eight digits where sysfs uses four.
function nvidiaSmiCard(slot) {
  const tail = String(slot || '').toLowerCase().split(':').slice(-2).join(':');
  return nvidiaSmiTelemetry()[tail] || null;
}

// Describe ONE DRM card from sysfs, whatever vendor and driver it has.
//
// This used to require an hwmon named exactly `amdgpu` and return null without
// one. nouveau on a GA102 registers NO hwmon at all, so an OCuLink-attached RTX
// 3090 was discarded here -- before the (correct) multi-GPU inventory ever saw
// it -- and the machine reported hardware it does not have missing. Vendor
// identity, driver, and memory are therefore all read vendor-neutrally, and the
// card is described even when nothing on it reports telemetry.
//
// Telemetry a card cannot report is null, NEVER 0: a confident 0 W / 0 °C on a
// working 3090 reads as a broken card, which is worse than an honest unknown.
// Returns { card, name, pci, vendorId, deviceId, uniqueId, driver, available,
// temperature, power, coreClock, busyPercent, vramBytes, vramSource, gttBytes,
// gttUsedBytes }. The pci/vendorId/deviceId/uniqueId handles are what
// api/gpu-pools.js matches a named GPU pool on and what a device pin binds by.
function readCardSysfs(card) {
  const dev = `/sys/class/drm/${card}/device`;
  const readOpt = (p) => { try { const v = parseInt(readFileSync(p, 'utf-8').trim()); return Number.isFinite(v) ? v : null; } catch { return null; } };
  const readText = (p) => { try { return readFileSync(p, 'utf-8').trim(); } catch { return null; } };

  // Any hwmon the card publishes, preferring amdgpu when several are present so
  // an AMD card reads exactly as it always has. No hwmon is not a disqualifier.
  let hwmon = null;
  try {
    for (const hw of readdirSync(`${dev}/hwmon`)) {
      const path = `${dev}/hwmon/${hw}`;
      if (!hwmon) hwmon = path;
      if (readText(`${path}/name`) === 'amdgpu') { hwmon = path; break; }
    }
  } catch { /* no hwmon on this card -- normal for nouveau */ }

  let slot = '';
  try { slot = basename(realpathSync(dev)); } catch { /* fixture tree, or gone */ }
  let driver = '';
  try { driver = basename(readlinkSync(`${dev}/driver`)); } catch { /* nothing bound */ }
  const vendorId = readText(`${dev}/vendor`);
  const deviceId = readText(`${dev}/device`);

  // Dedicated VRAM, most trustworthy source first: the driver's own figure,
  // then nvidia-smi for NVIDIA cards only, then the PCI aperture. Which one
  // answered is recorded, because the aperture OVER-reports (a 24 GiB card can
  // expose a 32 GiB BAR) and must be presented as an estimate.
  let vramSource = null;
  let vramBytes = readOpt(`${dev}/mem_info_vram_total`);
  if (vramBytes !== null) {
    vramSource = 'sysfs';
  } else {
    if (vendorId === NVIDIA_VENDOR_ID) {
      vramBytes = nvidiaSmiCard(slot)?.vramBytes ?? null;
      if (vramBytes !== null) vramSource = 'nvidia-smi';
    }
    if (vramBytes === null) {
      vramBytes = parsePciApertureBytes(readText(`${dev}/resource`));
      if (vramBytes !== null) vramSource = 'aperture';
    }
  }

  const names = lspciNames();
  const lspciName = names[slot] || names[slot.slice(5)] || null;
  const temp = hwmon ? readOpt(`${hwmon}/temp1_input`) : null;
  const power = hwmon ? readOpt(`${hwmon}/power1_average`) : null;
  const clock = hwmon ? readOpt(`${hwmon}/freq1_input`) : null;

  // An NVIDIA card has NO hwmon -- verified on the appliance with the 610 open
  // driver loaded -- so every reading above is null for it and nvidia-smi is
  // the only source. Consulted for NVIDIA cards only, so no other vendor can
  // ever be handed an NVIDIA card's numbers.
  const smi = vendorId === NVIDIA_VENDOR_ID ? nvidiaSmiCard(slot) : null;

  return {
    card,
    // sysfs product_name when the driver publishes one (it is empty on Strix
    // Halo), otherwise the vendor-neutral name the kiosk panel shows.
    name: readText(`${dev}/product_name`) || describeCardName({ vendorId, deviceId, lspciName }),
    // The card's stable handles, computed above and — until GPU pools needed
    // them — thrown away. The PCI address survives a DRM renumber, and the
    // vendor:device pair identifies the card's CLASS, which survives a re-plug
    // into another slot as well. api/gpu-pools.js matches on these; nothing may
    // key a GPU on card0/card1, which reorders between the APU and an OCuLink
    // card. Empty string, not null, where sysfs said nothing, matching `driver`.
    pci: slot,
    vendorId,
    deviceId,
    // amdgpu's own stable identifier for the physical card. It is the only
    // non-positional handle ROCm accepts for device selection, so it is what a
    // pin binds an AMD card by; NVIDIA cards have none and are bound by `pci`.
    uniqueId: readText(`${dev}/unique_id`),
    driver,
    // A card the running kernel has not bound cannot be used. Say so WITH the
    // reason rather than dropping it: hardware that is physically present and
    // silently missing from the readout is the hardest kind of fault to chase.
    available: Boolean(driver),
    // hwmon first so an AMD card reads exactly as it always has; nvidia-smi
    // fills in only where sysfs published nothing.
    temperature: temp === null ? (smi?.temperature ?? null) : Math.round(temp / 100) / 10, // m°C -> °C
    power: power === null ? (smi?.power ?? null) : Math.round(power / 1000000),            // µW -> W
    coreClock: clock === null ? (smi?.coreClock ?? null) : Math.round(clock / 1000000),    // Hz -> MHz
    // Only amdgpu publishes a memory clock in sysfs; for an NVIDIA card this is
    // the first source there has ever been for it.
    memClock: smi?.memClock ?? null,
    busyPercent: readOpt(`${dev}/gpu_busy_percent`) ?? smi?.usage ?? null,
    vramBytes,
    vramSource,
    // How much of the card's own VRAM is in use. sysfs publishes this for
    // amdgpu; nvidia-smi is the only source for an NVIDIA card.
    vramUsedBytes: readOpt(`${dev}/mem_info_vram_used`) ?? smi?.vramUsedBytes ?? null,
    gttBytes: readOpt(`${dev}/mem_info_gtt_total`),
    gttUsedBytes: readOpt(`${dev}/mem_info_gtt_used`),
  };
}

// Read EVERY DRM card from sysfs, in DRM enumeration order.
//
// This used to return on the first card it found. DRM cards enumerate in kernel
// order, so an OCuLink-attached discrete card can sort AHEAD of the APU -- and
// the dashboard then showed the discrete card's temperature, power and memory
// under the iGPU's label while the thermal governor throttled on the same
// numbers. Wrong values, not missing ones.
// Returns [] when the machine has no DRM card at all.
function getAllGpuSysfsStats() {
  const cards = [];
  try {
    for (const card of readdirSync('/sys/class/drm')) {
      if (!/^card\d+$/.test(card)) continue;
      const stats = readCardSysfs(card);
      if (stats) cards.push(stats);
    }
  } catch {
    // sysfs not available
  }
  return cards;
}

// The INFERENCE card's stats, in the shape every existing caller expects. The
// thermal governor and the dashboard's headline figures both read this, so it
// must describe the card the model actually runs on rather than card0.
// Returns zeroes when no GPU is present, as it always has.
function getGpuSysfsStats() {
  const out = { temperature: 0, power: 0, coreClock: 0, busyPercent: 0 };
  const cards = getAllGpuSysfsStats();
  if (cards.length === 0) return out;
  const systemBytes = memTotalBytes();
  const inference = buildInventory(cards, systemBytes)[0];
  const chosen = cards.find((c) => c.card === inference.card) || cards[0];
  // This readout's contract is NUMBERS -- the thermal governor compares them and
  // the dashboard's headline cells render them. Per-card telemetry is now null
  // when a sensor cannot answer, so coerce here rather than making every caller
  // of the governor handle a null. The per-card gpus[] readout keeps the honest
  // null; this is the one place a 0 is the established meaning of "no reading".
  out.temperature = chosen.temperature ?? 0;
  out.power = chosen.power ?? 0;
  out.coreClock = chosen.coreClock ?? 0;
  out.busyPercent = chosen.busyPercent ?? 0;
  return out;
}

// Resolve a GPU usage % from sysfs: prefer the kernel's busy counter when it's moving,
// otherwise fall back to a package-power proxy (idle ~35W -> 0%, ~130W -> 100%) since
// power is the signal that reliably tracks compute load on this iGPU.
function gpuUsageFromSysfs(sysfs) {
  if (sysfs.busyPercent > 0) return sysfs.busyPercent;
  if (sysfs.power > 35) return Math.max(0, Math.min(100, Math.round(((sysfs.power - 35) / (130 - 35)) * 100)));
  return 0;
}

// System stats collection
// Previous CPU sample for the app-usage delta (pid -> jiffies, plus total).
let prevAppCpuSample = null;

/**
 * Measure the local inference stack's own memory and CPU footprint by scanning
 * /proc for the engine processes — comm "llama-server" (the model router, its
 * per-model child processes, and the embedding server) AND comm "ds4-server"
 * (the DeepSeek V4 Flash engine), all host-visible since distrobox shares the
 * host PID namespace. Counting ds4-server here is what lets the thermal governor
 * attribute ds4's iGPU/CPU heat to "the llama stack" (app load) rather than
 * mis-reading it as external heat it must not throttle. CPU is a delta between
 * broadcasts, so the first call returns 0% for CPU. Pure parsing/math lives in
 * app-usage.js; this only does the /proc reads.
 * @param {number} totalMemKb Total system memory in kB.
 * @returns {{memUsage:number, cpuUsage:number}} Percentages 0..100 (1 decimal).
 */
function getAppUsage(totalMemKb) {
  const rssKbList = [];
  const curProc = {};
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let comm;
      try { comm = readFileSync(`/proc/${pid}/comm`, 'utf-8').trim(); } catch { continue; }
      if (!isEngineProcessComm(comm)) continue;
      try { rssKbList.push(parseRssKb(readFileSync(`/proc/${pid}/status`, 'utf-8'))); } catch {}
      try { curProc[pid] = parseProcCpuJiffies(readFileSync(`/proc/${pid}/stat`, 'utf-8')); } catch {}
    }
  } catch {}
  let curTotal = 0;
  try { curTotal = parseTotalCpuJiffies(readFileSync('/proc/stat', 'utf-8')); } catch {}

  const memUsage = appMemoryPercent(rssKbList, totalMemKb);
  const cpuUsage = prevAppCpuSample
    ? appCpuPercent(prevAppCpuSample.proc, curProc, prevAppCpuSample.total, curTotal)
    : 0;
  prevAppCpuSample = { proc: curProc, total: curTotal };
  return { memUsage: Math.round(memUsage * 10) / 10, cpuUsage: Math.round(cpuUsage * 10) / 10 };
}

async function getSystemStats() {
  const cpuCores = cpus();
  const cpuUsage = cpuCores.reduce((acc, cpu) => {
    const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
    const idle = cpu.times.idle;
    return acc + ((total - idle) / total) * 100;
  }, 0) / cpuCores.length;

  const totalMem = totalmem();
  const freeMem = freemem();
  const usedMem = totalMem - freeMem;
  const memUsage = (usedMem / totalMem) * 100;

  // App's own memory + CPU footprint (llama.cpp router + children + embed).
  const appUsage = getAppUsage(totalMem / 1024);

  // Get CPU temperature
  const cpuTemp = getCpuTemperature();
  const storageStats = buildStorageStats({ snapshot: readHealthSnapshot(), temps: getDriveTemperatures() });

  // Get GPU/VRAM stats from rocm-smi inside the container
  let gpuStats = null;
  try {
    gpuStats = await getGpuStats();
  } catch (e) {
    // GPU stats not available
  }

  // Get llama.cpp specific stats if running
  let llamaStats = null;
  let contextStats = null;
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/health`);
    if (response.ok) {
      llamaStats = await response.json();
    }
    // Get context usage from loaded models
    contextStats = await getContextStats();
  } catch {
    // Server not running
  }

  // Dedicated embedding server health (null/disabled if not configured).
  let embedStats = null;
  try { embedStats = await getEmbedHealth(); } catch { /* embed down */ }

  // Keep this node's fleet advertisement in step with its engine. Hung off the
  // one place all state is already assembled rather than wired into each of the
  // several sites engine state changes, and idempotent, so it reaches the disk
  // only on a real transition.
  //
  // ponytail: this refreshes when something reads stats — the dashboard socket
  // or /api/stats. A headless node with nobody watching republishes its engine
  // field on the next read rather than the instant it changes; peers wanting
  // live state fetch it over HTTP, which is what the TXT record defers to.
  advertiseToFleet();

  let ds4Stats = null;
  if (currentEngine === ENGINE_TYPES.DS4) {
    try { ds4Stats = await getDs4Health(); } catch { /* ds4 down */ }
  }

  // Strata is probed only while it is the active engine (its /health is cheap but
  // there is nothing to report while stopped). `backend` comes from the runtime.
  let strataStats = null;
  if (currentEngine === ENGINE_TYPES.STRATA) {
    try {
      const h = await getStrataSupervisor().health();
      strataStats = { ...h, backend: strataState.runtime?.backend ?? null };
    } catch { /* strata down */ }
  }

  // Uniform per-local-server view: the llama.cpp router (hosts general GGUF
  // models AND gemma-4 via --mmproj+MTP), the embeddings server, and ds4 — all
  // in one shape, differing only by their models and state. Remote backends are
  // intentionally out of scope here; ds4 is offered as an enable-gated option
  // (never auto-started) when unified-memory headroom allows.
  const ds4DescriptorConfig = resolveDs4Config(config, process.env);
  const servers = buildLocalServerRegistry({
    llama: {
      running: llamaProcess !== null && !llamaProcess.killed,
      healthy: !!llamaStats && (llamaStats.status ? llamaStats.status === 'ok' : true),
      port: LLAMA_PORT,
      models: loadedModelsSnapshot.map((m) => m.id),
      mode: currentMode,
    },
    embed: {
      running: !!embedStats,
      healthy: !!embedStats && embedStats.status !== 'error',
      port: EMBED_PORT,
      models: embedStats?.model ? [embedStats.model] : [],
    },
    ds4: {
      ds4Config: ds4DescriptorConfig,
      running: currentEngine === ENGINE_TYPES.DS4 && !!ds4Stats,
      healthy: !!ds4Stats,
      freeMemBytes: memAvailableBytes(),
      // Whether the weights are actually on disk. Without this the enable-gate
      // sees only free memory, and the appliance -- which ships the ds4-server
      // binary but not the ~80GB of weights, on a box with plenty of RAM --
      // advertised DS4 as available while the chat panel correctly had nothing
      // to offer.
      weightsPresent: ds4WeightsPresent(ds4DescriptorConfig.ggufDir),
      models: ds4Stats?.model ? [ds4Stats.model] : [],
    },
    decision: (() => {
      const dc = decisionConfig();
      return { ...decisionSupervisor.status(), runnable: dc.runnable, reason: dc.reason, port: dc.port, models: [`laya-${dc.checkpoint}`] };
    })(),
    // Present only once Strata is configured, so a box without it has no 'strata' entry.
    strata: strataConfig().enabled ? {
      running: currentEngine === ENGINE_TYPES.STRATA && !!strataStats && strataStats.status !== 'stopped',
      healthy: strataStats?.status === 'ok',
      port: strataConfig().port,
      models: strataState.activePresetId ? [strataState.activePresetId] : [],
      mode: strataState.runtime?.backend ?? null,
    } : null,
  });

  return {
    timestamp: Date.now(),
    servers,
    cpu: {
      usage: Math.round(cpuUsage * 10) / 10,
      appUsage: appUsage.cpuUsage,
      cores: cpuCores.length,
      loadAvg: loadavg(),
      temperature: cpuTemp
    },
    memory: {
      total: totalMem,
      used: usedMem,
      free: freeMem,
      usage: Math.round(memUsage * 10) / 10,
      appUsage: appUsage.memUsage
    },
    gpu: gpuStats,
    // Every card in the machine, inference card first. `gpu` above is that same
    // card in its original shape -- unchanged, because the whole dashboard reads
    // it. A single-GPU box gets a one-entry array and looks exactly as it did.
    gpus: buildInventory(getAllGpuSysfsStats(), memTotalBytes()),
    // Storage, assembled from two independent sources so one can fail without
    // the other: temperature is read from hwmon on this request and needs no
    // privilege, while health and crash history come from the root-written
    // snapshot, which may be absent or stale. Feeds /api/stats and every /ws
    // broadcast from this single insertion.
    drives: storageStats.drives,
    storageHealth: storageStats.health,
    llama: llamaStats,
    embed: embedStats,
    ds4: ds4Stats,
    ds4Runtime: ds4SettledRuntime,
    strata: strataStats,
    strataRuntime: strataState.runtime,
    strataRecovery: strataState.recovery,
    engine: currentEngine,
    guard: guardLast,
    memoryGuard: guardMemLast,
    context: contextStats,
    queue: {
      active: llamaQueue.active,
      pending: llamaQueue.pending,
      concurrency: llamaQueue.concurrency,
      totalQueued: llamaQueue.queuedCount,
      byPriority: llamaQueue.getItems().reduce((counts, item) => {
        counts[item.priority] = (counts[item.priority] || 0) + 1;
        return counts;
      }, { realtime: 0, interactive: 0, background: 0 }),
      byModel: mergeModelDepths(llamaQueue.getModelDepths(), ds4Queue.getModelDepths()),
      routing: { ...contextRoutingStats },
    },
    watchdog: {
      totalKills: watchdogStats.totalKills,
      lastKillAt: watchdogStats.lastKillAt,
      lastKillModel: watchdogStats.lastKillModel,
      lastKillStallMs: watchdogStats.lastKillStallMs,
      stallMs: config?.localStallMs ?? DEFAULT_LOCAL_STALL_MS
    },
    prefixCache: (() => {
      const { entries, affinityHits, assignments } = slotAffinity.stats();
      return {
        entries,
        slots: llamaSlotCount,
        slotsDetected: _slotCountProbed,
        affinityHits,
        assignments,
        hitRate: affinityHits + assignments > 0
          ? Math.round((affinityHits / (affinityHits + assignments)) * 1000) / 10
          : null
      };
    })(),
    activeModel: activeRequests.size > 0 ? [...activeRequests.values()][0]?.model : null,
    lastUsedModel,
    lastUsedModelTime,
    llamaPort: LLAMA_PORT,
    llamaUiUrl: LLAMA_UI_URL,
    mode: currentMode,
    preset: currentPreset ? config.presets[currentPreset] : null,
    downloads: Object.fromEntries(
      Array.from(downloadProcesses.entries()).map(([id, info]) => [
        id,
        { progress: info.progress, status: info.status, error: info.error, output: info.output, startedAt: info.startedAt, gatedUrl: info.gatedUrl || null, needsHfToken: !!info.needsHfToken }
      ])
    ),
    backends: config.backends?.enabled ? Object.fromEntries(
      [...backendStats.entries()].map(([id, s]) => {
        const cb = backendCircuitBreakers.get(id);
        return [id, {
          active: backendQueues.get(id)?.active || 0,
          pending: backendQueues.get(id)?.pending || 0,
          tokPerSec: Math.round(s.avgTokPerSec * 10) / 10,
          totalCost: Math.round(s.totalCostUsd * 10000) / 10000,
          totalRequests: s.totalRequests,
          errors: s.errorRequests,
          circuitOpen: isBackendCircuitOpen(id),
          consecutiveFailures: cb?.failures || 0
        }];
      })
    ) : null
  };
}

// Best-effort per-slot occupied-context token count. llama.cpp's /slots shape
// varies by build: newer router builds (e.g. the v9820 engine) return a minimal
// slot object ({ id, n_ctx, speculative, is_processing }) with no token counts,
// while older/verbose builds expose occupancy fields and/or a `next_token` array.
// Probe the known numeric fields in priority order, then fall back to the legacy
// next_token shape. Returns 0 when the build exposes no occupancy data.
function slotUsedTokens(slot) {
  if (!slot || typeof slot !== 'object') return 0;
  // Direct numeric occupancy fields, most-meaningful first.
  // n_past = tokens currently in the KV cache (true context occupancy);
  // n_decoded / n_prompt_tokens are processing-time fallbacks.
  for (const key of ['n_past', 'n_decoded', 'n_prompt_tokens']) {
    const v = slot[key];
    if (typeof v === 'number' && v > 0) return v;
  }
  // Legacy verbose shape: array of pending decode entries.
  if (Array.isArray(slot.next_token)) {
    let sum = 0;
    for (const nt of slot.next_token) sum += nt?.n_decoded || 0;
    return sum;
  }
  return 0;
}

// Pure context-stats reducer (no IO, so it can be unit-tested in isolation).
// Given the router's loaded models and the slots data fetched for each (keyed by
// model id), compute per-model and aggregate context totals. A null entry in
// slotsByModel means the /slots fetch failed; an empty/absent array means the
// build returned no slots — in both cases the model is still reported as loaded
// using its configured --ctx-size so the dashboard Context card shows it.
//
// @param {Array<{id: string, status?: {args?: string[]}}>} loadedModels
// @param {Map<string, Array<object>|null>} slotsByModel
// @returns {{models: Array, totalContext: number, usedContext: number, usage: number}}
function computeContextStats(loadedModels, slotsByModel) {
  const modelStats = [];
  let totalContext = 0;
  let usedContext = 0;

  for (const model of loadedModels) {
    // Extract the configured context window from the spawn args as a fallback.
    const args = model.status?.args || [];
    const ctxIndex = args.indexOf('--ctx-size');
    const configuredCtx = ctxIndex >= 0 ? (parseInt(args[ctxIndex + 1]) || 0) : 0;

    const slots = slotsByModel.get(model.id);

    if (Array.isArray(slots) && slots.length > 0) {
      let modelTotalCtx = 0;
      let modelUsedCtx = 0;
      for (const slot of slots) {
        modelTotalCtx += slot.n_ctx || 0;
        modelUsedCtx += slotUsedTokens(slot);
      }
      // Builds that omit n_ctx fall back to the configured context size.
      if (modelTotalCtx === 0 && configuredCtx > 0) modelTotalCtx = configuredCtx;

      modelStats.push({
        id: model.id,
        slots: slots.length,
        totalContext: modelTotalCtx,
        usedContext: modelUsedCtx,
        usage: modelTotalCtx > 0 ? Math.round((modelUsedCtx / modelTotalCtx) * 1000) / 10 : 0
      });
      totalContext += modelTotalCtx;
      usedContext += modelUsedCtx;
    } else {
      // Slots unavailable (fetch failed, or build returned none). Still surface
      // the model as loaded with its configured context window.
      const stat = {
        id: model.id,
        slots: 0,
        totalContext: configuredCtx,
        usedContext: 0,
        usage: 0
      };
      if (slots === null) stat.error = 'unreachable';
      modelStats.push(stat);
      totalContext += configuredCtx;
    }
  }

  return {
    models: modelStats,
    totalContext,
    usedContext,
    usage: totalContext > 0 ? Math.round((usedContext / totalContext) * 1000) / 10 : 0
  };
}

// Get context usage stats from loaded models. Fetches the router's model list,
// then asks the router's /slots proxy for each loaded model's slot info.
//
// IMPORTANT: slots MUST be fetched from the router (LLAMA_PORT) using
// `/slots?model=<id>`, NOT from the child server's --port pulled out of
// status.args. The child --port is internal to the router and is not reachable
// from the manager, so the old per-child-port fetch always failed — which left
// modelStats empty and made the dashboard report "No models loaded" even when
// models were loaded. This mirrors how fetchSlots()/isUpstreamProcessing()/
// probeSlotCount() talk to the router elsewhere in this file.
async function getContextStats() {
  try {
    // Get list of models from the router.
    const modelsResponse = await fetch(`http://localhost:${LLAMA_PORT}/models`);
    if (!modelsResponse.ok) return null;

    const modelsData = await modelsResponse.json();
    const models = modelsData.data || [];

    const loadedModels = models.filter(m => m.status?.value === 'loaded');
    if (loadedModels.length === 0) return { models: [], totalContext: 0, usedContext: 0, usage: 0 };

    // Fetch slot info per loaded model via the router's /slots proxy.
    const slotsByModel = new Map();
    for (const model of loadedModels) {
      try {
        const slotsResponse = await fetch(
          `http://localhost:${LLAMA_PORT}/slots?model=${encodeURIComponent(model.id)}`,
          { signal: AbortSignal.timeout(2000) }
        );
        slotsByModel.set(model.id, slotsResponse.ok ? await slotsResponse.json() : null);
      } catch {
        // Router busy or unreachable for this model.
        slotsByModel.set(model.id, null);
      }
    }

    return computeContextStats(loadedModels, slotsByModel);
  } catch {
    return null;
  }
}

// Read GTT (Graphics Translation Table) memory stats from sysfs
// This is the relevant metric for APUs with unified memory
async function getGttStats() {
  // Was: the first card exposing mem_info_gtt_total. On a two-GPU box that can
  // be the discrete card, whose small GTT aperture then stood in for the APU's
  // unified memory and made the dashboard's headline memory figure wrong.
  const cards = getAllGpuSysfsStats();
  if (cards.length === 0) return { total: 0, used: 0, usage: 0 };
  const inference = buildInventory(cards, memTotalBytes())[0];
  const chosen = cards.find((c) => c.card === inference.card) || cards[0];
  const total = chosen.gttBytes || 0;
  const used = chosen.gttUsedBytes || 0;
  if (total <= 0) return { total: 0, used: 0, usage: 0 };
  return { total, used, usage: Math.round((used / total) * 1000) / 10 };
}

let gpuStatsCache = { at: 0, value: null };
let gpuStatsInflight = null;

async function collectGpuStats() {
  // Get GTT stats first (important for APUs with unified memory)
  const gttStats = await getGttStats();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timeout = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      resolve(value);
    };

    const cmd = spawn('/usr/local/bin/distrobox', [
      'enter', CONTAINER_NAME, '--',
      'bash', '-c',
      'rocm-smi --showmeminfo vram --showuse --showtemp --showpower --showclocks --json 2>/dev/null || echo "{}"'
    ], {
      env: { ...RUNTIME_ENV, PATH: '/usr/local/bin:/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let output = '';
    cmd.stdout.on('data', (data) => {
      output += data.toString();
    });

    // rocm-smi returns nothing on Strix Halo (kernel 6.18+), so build the GPU compute
    // stats from amdgpu sysfs for every result branch below. (memClock has no simple
    // sysfs file, so it stays 0 — the dashboard tolerates it.)
    const sysfs = getGpuSysfsStats();
    const gpuFromSysfs = (extra = {}) => ({
      temperature: sysfs.temperature,
      usage: gpuUsageFromSysfs(sysfs),
      usageRaw: sysfs.busyPercent,
      power: sysfs.power,
      coreClock: sysfs.coreClock,
      memClock: 0,
      vram: { total: 0, used: 0, usage: 0 },
      gtt: gttStats,
      isAPU: true,
      ...extra,
    });

    cmd.on('close', (code) => {
      try {
        // Parse rocm-smi JSON output
        const data = JSON.parse(output.trim() || '{}');
        if (data.card0 || data['card0']) {
          const card = data.card0 || data['card0'];
          const vramTotal = parseInt(card['VRAM Total Memory (B)'] || 0);
          const vramUsed = parseInt(card['VRAM Total Used Memory (B)'] || 0);
          const vramUsage = vramTotal > 0 ? Math.round((vramUsed / vramTotal) * 1000) / 10 : 0;

          // Parse power (watts)
          const powerStr = card['Current Socket Graphics Package Power (W)'] || card['Average Graphics Package Power (W)'] || '0';
          const power = parseFloat(powerStr) || 0;

          // Parse clock speeds (extract MHz from strings like "(1000Mhz)")
          const sclkStr = card['sclk clock speed:'] || '';
          const mclkStr = card['mclk clock speed:'] || '';
          const sclkMatch = sclkStr.match(/\((\d+)Mhz\)/i);
          const mclkMatch = mclkStr.match(/\((\d+)Mhz\)/i);
          const coreClock = sclkMatch ? parseInt(sclkMatch[1]) : 0;
          const memClock = mclkMatch ? parseInt(mclkMatch[1]) : 0;

          // For systems with unified memory (APUs, MI300A, etc.), GTT is the primary memory for LLM inference
          // If GTT is larger than VRAM, prefer showing GTT as it represents usable memory
          const isAPU = gttStats.total > vramTotal;

          // Strix Halo + ROCm 7 quirk: rocm-smi's "GPU use (%)" reads 0 even
          // during active inference. The kernel's gpu_busy_percent and sclk
          // (which sticks at 600 MHz reported value) are equally broken on
          // this iGPU. Power is the only signal that actually moves: idle
          // sits around 25-35W, active compute pushes 100-130W. Derive a
          // usage proxy from package power. If we see a real rocm-smi GPU%
          // number, prefer that (other GPUs report this correctly).
          const reportedUsage = parseFloat(card['GPU use (%)'] || card.gpu_use || 0);
          let usage = reportedUsage;
          if (reportedUsage === 0 && isAPU && power > 0) {
            // Map power 35W -> 0%, 130W -> 100%.
            const POWER_IDLE = 35;
            const POWER_MAX = 130;
            usage = Math.max(0, Math.min(100,
              Math.round(((power - POWER_IDLE) / (POWER_MAX - POWER_IDLE)) * 100)
            ));
          }
          finish({
            temperature: parseFloat(card['Temperature (Sensor edge) (C)'] || card.temperature || 0),
            usage,
            usageRaw: reportedUsage,
            power,
            coreClock,
            memClock,
            vram: {
              total: vramTotal,
              used: vramUsed,
              usage: vramUsage
            },
            gtt: gttStats,
            isAPU
          });
        } else {
          // rocm-smi returned no card data (normal on Strix Halo) — use amdgpu sysfs.
          finish(gttStats.total > 0 ? gpuFromSysfs() : null);
        }
      } catch {
        // Even if parsing fails, return amdgpu sysfs stats (+ GTT) if a GPU is present.
        finish(gttStats.total > 0 ? gpuFromSysfs() : null);
      }
    });

    cmd.on('error', () => {
      finish(gttStats.total > 0 ? gpuFromSysfs() : null);
    });

    timeout = setTimeout(() => {
      try { cmd.kill('SIGTERM'); } catch {}
      finish(gttStats.total > 0 ? gpuFromSysfs({ stale: true }) : null);
    }, 3000);
  });
}

async function getGpuStats({ maxAgeMs = GPU_STATS_CACHE_MS } = {}) {
  const now = Date.now();
  if (gpuStatsCache.at > 0 && now - gpuStatsCache.at <= maxAgeMs) {
    return gpuStatsCache.value;
  }
  if (gpuStatsInflight) return gpuStatsInflight;

  gpuStatsInflight = collectGpuStats()
    .then((value) => {
      gpuStatsCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      gpuStatsInflight = null;
    });
  return gpuStatsInflight;
}

// WebSocket connection handling
wss.on('connection', (ws) => {
  console.log('[ws] Client connected');
  connectedClients.add(ws);
  startStatsBroadcast();

  // Send initial stats immediately
  getSystemStats().then(stats => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'stats', data: stats }));
    }
  });

  ws.on('close', () => {
    console.log('[ws] Client disconnected');
    connectedClients.delete(ws);
    stopStatsBroadcast();
  });

  ws.on('error', (err) => {
    console.error('[ws] Error:', err);
    connectedClients.delete(ws);
    stopStatsBroadcast();
  });
});

// Broadcast stats to all connected clients
async function broadcastStats() {
  if (connectedClients.size === 0) return;
  if (statsBroadcastInFlight) return;

  statsBroadcastInFlight = true;
  try {
    const stats = await getSystemStats();

    // Record analytics data points
    if (stats.gpu) {
      // One extra field per GPU on a multi-card machine, so every graph can
      // draw a line for each card instead of one line for whichever card
      // inference happens to run on. Empty on a single-GPU appliance, which
      // therefore records exactly the fields it always did.
      //
      // A card that cannot measure a metric contributes NO field rather than a
      // zero: Recharts leaves a gap for a missing value, where a 0 would draw
      // the card flat along the axis and read as "idle" or "stone cold".
      const series = resolveGpuSeries(stats.gpus);
      const perCard = (pick) => {
        const out = {};
        for (const entry of series) {
          const gpu = stats.gpus.find((g) => g.card === entry.card);
          const value = gpu ? pick(gpu) : null;
          if (value !== null && value !== undefined) out[entry.key] = value;
        }
        return out;
      };

      addAnalyticsPoint('temperature', {
        gpu: stats.gpu.temperature || 0,
        cpu: stats.cpu?.temperature || 0,
        ...perCard((g) => g.temperature),
      });
      addAnalyticsPoint('power', {
        watts: stats.gpu.power || 0,
        ...perCard((g) => g.power),
      });
      addAnalyticsPoint('memory', {
        vram: stats.gpu.vram?.usage || 0,
        gtt: stats.gpu.gtt?.usage || 0,
        system: stats.memory?.usage || 0,
        app: stats.memory?.appUsage || 0,
        ...perCard(gpuMemoryUsagePercent),
      });
      addAnalyticsPoint('usage', {
        gpu: stats.gpu.usage || 0,
        cpu: stats.cpu?.usage || 0,
        appCpu: stats.cpu?.appUsage || 0,
        ...perCard((g) => g.usage),
      });
      // The descriptor the charts need to label and colour those fields. Kept
      // beside the buffers rather than repeated in every sample.
      analyticsGpuSeries = series;
    } else if (stats.cpu?.temperature) {
      addAnalyticsPoint('temperature', {
        gpu: 0,
        cpu: stats.cpu.temperature
      });
    }

    // Record context usage
    if (stats.context) {
      addAnalyticsPoint('context', {
        usedContext: stats.context.usedContext || 0,
        totalContext: stats.context.totalContext || 0,
        usage: stats.context.usage || 0
      });
    }

    // Record queue stats
    addAnalyticsPoint('queue', {
      active: llamaQueue.active,
      pending: llamaQueue.pending,
      concurrency: llamaQueue.concurrency
    });

    // Add a zero-value token point if no recent token data exists,
    // so the chart shows a continuous timeline instead of "Collecting data..."
    const now = Date.now();
    const lastTokenPoint = analyticsData.tokens[analyticsData.tokens.length - 1];
    if (!lastTokenPoint || (now - lastTokenPoint.timestamp) > 2000) {
      addAnalyticsPoint('tokens', {
        promptTokens: 0,
        completionTokens: 0,
        tokensPerSecond: 0,
        model: '',
        duration: 0
      });
    }

    const message = JSON.stringify({ type: 'stats', data: stats });

    for (const client of connectedClients) {
      if (client.readyState === client.OPEN) {
        client.send(message);
      }
    }
  } catch (err) {
    console.error('[ws] Broadcast error:', err);
  } finally {
    statsBroadcastInFlight = false;
  }
}

// Start stats broadcasting when first client connects
function startStatsBroadcast() {
  if (statsInterval) return;
  statsInterval = setInterval(broadcastStats, STATS_INTERVAL);
  console.log(`[ws] Stats broadcast started (interval: ${STATS_INTERVAL}ms)`);
}

// Stop when no clients
function stopStatsBroadcast() {
  if (statsInterval && connectedClients.size === 0) {
    clearInterval(statsInterval);
    statsInterval = null;
    console.log('[ws] Stats broadcast stopped');
  }
}

// Check if a filename is a split model part (e.g., model-00002-of-00004.gguf)
function isSplitModelPart(filename) {
  // Match patterns like: name-00001-of-00004.gguf or name.Q4_K_M-00001-of-00002.gguf
  const splitPattern = /-(\d{5})-of-(\d{5})\.gguf$/i;
  const match = filename.match(splitPattern);
  if (!match) return null;
  return {
    partNum: parseInt(match[1]),
    totalParts: parseInt(match[2]),
    baseName: filename.replace(splitPattern, '.gguf')
  };
}

// Scan local models directory
function scanLocalModels() {
  const models = [];
  const splitModels = new Map(); // Track split models to combine them

  function scanDir(dir, prefix = '') {
    if (!existsSync(dir)) return;

    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath, prefix ? `${prefix}/${entry.name}` : entry.name);
      } else if (entry.name.endsWith('.gguf')) {
        const stats = statSync(fullPath);
        const modelName = prefix ? `${prefix}/${entry.name}` : entry.name;

        // Check if this is a split model part
        const splitInfo = isSplitModelPart(entry.name);
        if (splitInfo) {
          const baseModelName = prefix ? `${prefix}/${splitInfo.baseName}` : splitInfo.baseName;

          if (!splitModels.has(baseModelName)) {
            splitModels.set(baseModelName, {
              name: baseModelName,
              path: fullPath, // Use first part's path for loading
              size: 0,
              modified: stats.mtime,
              parts: [],
              totalParts: splitInfo.totalParts
            });
          }

          const splitModel = splitModels.get(baseModelName);
          splitModel.size += stats.size;
          splitModel.parts.push({
            partNum: splitInfo.partNum,
            path: fullPath,
            size: stats.size
          });

          // Update modified time to most recent
          if (stats.mtime > splitModel.modified) {
            splitModel.modified = stats.mtime;
          }
        } else {
          // Regular single-file model
          models.push({
            name: modelName,
            path: fullPath,
            size: stats.size,
            modified: stats.mtime
          });
        }
      }
    }
  }

  scanDir(MODELS_DIR);

  // Add split models to the list (using first part's path for loading)
  for (const [name, splitModel] of splitModels) {
    // Sort parts and use the first part's path
    splitModel.parts.sort((a, b) => a.partNum - b.partNum);
    if (splitModel.parts.length > 0) {
      splitModel.path = splitModel.parts[0].path;
      // Get the first part's filename relative to MODELS_DIR for llama.cpp router mode
      splitModel.firstPartName = splitModel.parts[0].path.replace(MODELS_DIR + '/', '');
    }

    // Only include if we have all parts
    if (splitModel.parts.length === splitModel.totalParts) {
      models.push({
        name: splitModel.name,
        path: splitModel.path,
        size: splitModel.size,
        modified: splitModel.modified,
        isSplit: true,
        partCount: splitModel.totalParts,
        firstPartName: splitModel.firstPartName // For llama.cpp to load correctly
      });
    } else {
      // Incomplete split model - still show it but mark as incomplete
      models.push({
        name: splitModel.name,
        path: splitModel.path,
        size: splitModel.size,
        modified: splitModel.modified,
        isSplit: true,
        partCount: splitModel.totalParts,
        partsFound: splitModel.parts.length,
        incomplete: true,
        firstPartName: splitModel.firstPartName
      });
    }
  }

  // Add aliases from config
  const aliases = config.modelAliases || {};
  return models.map(model => ({
    ...model,
    alias: aliases[model.name] || null
  }));
}

// API Routes

// Get settings
app.get('/api/settings', (req, res) => {
  res.json({
    settings: {
      contextSize: config.contextSize,
      modelsMax: config.modelsMax,
      autoStart: config.autoStart,
      noWarmup: config.noWarmup || false,
      flashAttn: config.flashAttn || false,
      gpuLayers: config.gpuLayers || 99,
      requestLogging: config.requestLogging || false,
      maxConcurrentRequests: config.maxConcurrentRequests || 1,
      // Named GPU pools. Absent from config on every box that has never configured one,
      // and reported as an empty array there rather than omitted, so a client can tell
      // "no pools" from "this server is too old to have them".
      gpus: Array.isArray(config.gpus) ? config.gpus : [],
      // READ-ONLY view of the alias table, carrying each group's optional `gpu` /
      // `gpuPriority`. The alias routes are the only writer — PUT /api/aliases/:name —
      // and a second writer here is exactly how two surfaces for one table drift apart.
      aliases: config.aliases && typeof config.aliases === 'object' ? config.aliases : {},
    // Readable as well as writable: the accelerator switch is what makes a pin to a
    // discrete card reachable, so an operator must be able to see its current state.
    duo: {
      useAccelerator: !!config.duo?.useAccelerator,
      acceleratorPriority: config.duo?.acceleratorPriority || 'agent-first',
    },
      localStallMs: config.localStallMs ?? DEFAULT_LOCAL_STALL_MS,
      defaultReasoningEffort: config.defaultReasoningEffort || null,
      modelReasoningEffort: config.modelReasoningEffort || {},
      // Scalar read-views onto the default-big / default-small alias groups. The alias
      // table is the source of truth; these two fields are kept so the General tab and
      // existing API clients need no change.
      defaultBigModel: defaultAliasTarget(BIG_ALIAS),
      defaultSmallModel: defaultAliasTarget(SMALL_ALIAS),
      fullscreenInterval: config.fullscreenInterval || 30000,
      // GPU power-cap schedule (api/gpu-power.js). Reported normalized even when never
      // configured, so a client sees "disabled" rather than a missing key.
      gpuPower: { enabled: false, defaultWatts: null, timezone: '', windows: [], ...(config.gpuPower || {}) },
      // HuggingFace token: never return the raw value — only whether one is set
      // and a masked preview for display.
      hasHfToken: !!resolveHfToken(config, process.env),
      hfTokenMask: maskToken(resolveHfToken(config, process.env)),
      hfTokenSource: (config.hfToken && config.hfToken.trim()) ? 'settings' : (process.env.HF_TOKEN ? 'env' : null),
      backends: {
        enabled: config.backends?.enabled || false,
        offloadPolicy: config.backends?.offloadPolicy || 'overflow',
        offloadThresholdQueueDepth: config.backends?.offloadThresholdQueueDepth ?? 2,
        offloadThresholdWaitMs: config.backends?.offloadThresholdWaitMs ?? 5000,
        offloadPercentage: config.backends?.offloadPercentage || 0,
        preferLocal: config.backends?.preferLocal !== false,
        directory: (config.backends?.directory || []).map(b => ({
          ...b,
          // Deprecated view synthesized from the alias table (see GET /api/backends).
          modelMapping: synthesizeModelMapping(config, b.id),
          apiKeyConfigured: !!(b.apiKeyEnvVar && process.env[b.apiKeyEnvVar])
        }))
      }
    },
    // Include environment defaults for reference
    defaults: {
      contextSize: parseInt(process.env.CONTEXT_SIZE) || 8192,
      modelsMax: parseInt(process.env.MODELS_MAX) || 2
    }
  });
});

// Update settings
app.post('/api/settings', (req, res) => {
  const { contextSize, modelsMax, autoStart, noWarmup, flashAttn, gpuLayers, requestLogging, maxConcurrentRequests, localStallMs, defaultReasoningEffort, modelReasoningEffort, defaultBigModel, defaultSmallModel, fullscreenInterval, hfToken, gpus, duo, gpuPower } = req.body;

  // `gpuPower` drives a root action (the llama-manager-gpu-power@ unit): Host allowlist,
  // no foreign Origin, the X-Llama-Manager intent header, and loopback only -- see
  // gpuPowerRefusal. Checked before any field below mutates config, so a refused request
  // changes nothing. Every other field keeps its existing access rules.
  if (gpuPower !== undefined) {
    const refusal = gpuPowerRefusal(req, { write: true });
    if (refusal) return res.status(403).json(refusal);
  }

  // Validate and update settings
  if (contextSize !== undefined) {
    const size = parseInt(contextSize);
    if (size >= 512 && size <= 262144) {
      config.contextSize = size;
    } else {
      return res.status(400).json({ error: 'Context size must be between 512 and 262144' });
    }
  }

  if (modelsMax !== undefined) {
    const max = parseInt(modelsMax);
    if (max >= 1 && max <= 10) {
      config.modelsMax = max;
    } else {
      return res.status(400).json({ error: 'Max models must be between 1 and 10' });
    }
  }

  if (autoStart !== undefined) {
    config.autoStart = Boolean(autoStart);
  }

  if (noWarmup !== undefined) {
    config.noWarmup = Boolean(noWarmup);
  }

  if (flashAttn !== undefined) {
    config.flashAttn = Boolean(flashAttn);
  }

  if (gpuLayers !== undefined) {
    const layers = parseInt(gpuLayers);
    if (layers >= 0 && layers <= 999) {
      config.gpuLayers = layers;
    } else {
      return res.status(400).json({ error: 'GPU layers must be between 0 and 999' });
    }
  }

  if (duo !== undefined) {
    // The accelerator is what attaches a discrete card over RPC, so this is the switch that
    // makes an NVIDIA pin reachable at all. Rejected loudly rather than coerced: silently
    // substituting a policy is how a card gets taken from something already using it.
    try {
      config.duo = { ...(config.duo || {}), ...normalizeDuoSettings(duo) };
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
  }

  if (requestLogging !== undefined) {
    config.requestLogging = Boolean(requestLogging);
  }

  if (maxConcurrentRequests !== undefined) {
    const n = parseInt(maxConcurrentRequests);
    if (n >= 1 && n <= 32) {
      config.maxConcurrentRequests = n;
      llamaQueue.setConcurrency(n);
    } else {
      return res.status(400).json({ error: 'Max concurrent requests must be between 1 and 32' });
    }
  }

  if (localStallMs !== undefined) {
    // 0 (or any non-positive number) disables the watchdog. Allow up to 1 hour as a safety upper bound.
    const ms = parseInt(localStallMs);
    if (!Number.isFinite(ms) || ms < 0 || ms > 3_600_000) {
      return res.status(400).json({ error: 'localStallMs must be between 0 (disabled) and 3600000 (1 hour)' });
    }
    config.localStallMs = ms;
  }

  if (defaultReasoningEffort !== undefined) {
    const valid = [null, 'low', 'medium', 'high'];
    if (!valid.includes(defaultReasoningEffort)) {
      return res.status(400).json({ error: 'defaultReasoningEffort must be null, "low", "medium", or "high"' });
    }
    config.defaultReasoningEffort = defaultReasoningEffort;
  }

  if (modelReasoningEffort !== undefined) {
    if (typeof modelReasoningEffort !== 'object' || Array.isArray(modelReasoningEffort)) {
      return res.status(400).json({ error: 'modelReasoningEffort must be an object mapping model patterns to effort levels' });
    }
    const validEfforts = ['low', 'medium', 'high'];
    for (const [pattern, effort] of Object.entries(modelReasoningEffort)) {
      if (!validEfforts.includes(effort)) {
        return res.status(400).json({ error: `Invalid effort "${effort}" for pattern "${pattern}". Must be "low", "medium", or "high"` });
      }
    }
    config.modelReasoningEffort = modelReasoningEffort;
  }

  // Named GPU pools. Validated through the same normalizer the resolver uses, entry by
  // entry, so a 400 can name the one that is wrong rather than rejecting the whole array
  // with "invalid". The operator's own text is stored; normalization folds selectors for
  // comparison and its output is not what should be written back to the settings file.
  if (gpus !== undefined) {
    if (!Array.isArray(gpus)) {
      return res.status(400).json({ error: 'gpus must be an array of GPU pool entries' });
    }
    for (const [index, entry] of gpus.entries()) {
      try {
        normalizePoolConfig(entry);
      } catch (err) {
        return res.status(400).json({ error: `gpus[${index}] (${entry?.id || 'unnamed'}): ${err.message}` });
      }
    }
    const ids = gpus.map((entry) => entry.id.trim());
    const duplicate = ids.find((id, index) => ids.indexOf(id) !== index);
    if (duplicate) {
      return res.status(400).json({ error: `gpus has two entries with the id "${duplicate}"; a GPU id is the handle every caller uses and must be unique` });
    }
    config.gpus = gpus;
  }

  // GPU power-cap schedule. Merged over the stored block so `{gpuPower:{windows:[...]}}`
  // edits the hours alone, and checked against the cards' own min/max so an
  // out-of-range cap is a 400 here rather than an nvidia-smi failure every minute.
  // Access to this field is checked at the top of the handler.
  if (gpuPower !== undefined) {
    try {
      config.gpuPower = normalizeGpuPowerSettings(
        { ...(config.gpuPower || {}), ...(gpuPower || {}) },
        { limits: gpuPowerController.limits() },
      );
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  if (fullscreenInterval !== undefined) {
    const interval = parseInt(fullscreenInterval);
    if (interval >= 5000 && interval <= 300000) {
      config.fullscreenInterval = interval;
    } else {
      return res.status(400).json({ error: 'Fullscreen interval must be between 5000 and 300000 ms' });
    }
  }

  // Scalar write-views onto the default-big / default-small alias groups. Accept a plain
  // (possibly not-yet-downloaded) model name, a llama preset id, or a ds4 preset id — an
  // empty/blank string deletes the group. Stored as a single {host:'local'} target.
  const aliasWarnings = [];
  if (defaultBigModel !== undefined) {
    const r = setDefaultAliasTarget(BIG_ALIAS, defaultBigModel);
    if (!r.ok) return res.status(400).json({ error: `defaultBigModel: ${r.error}` });
    aliasWarnings.push(...r.warnings);
  }

  if (defaultSmallModel !== undefined) {
    const r = setDefaultAliasTarget(SMALL_ALIAS, defaultSmallModel);
    if (!r.ok) return res.status(400).json({ error: `defaultSmallModel: ${r.error}` });
    aliasWarnings.push(...r.warnings);
  }

  // HuggingFace token: store in config (preferred over the HF_TOKEN env var).
  // An explicit empty string clears it (revert to env/none).
  if (hfToken !== undefined) {
    config.hfToken = typeof hfToken === 'string' ? hfToken.trim() : '';
  }

  saveConfig(config);
  // Re-resolve against the cards actually present, so a pool edited here takes effect
  // without a restart and the reservation layer never arbitrates over a stale pool list.
  if (gpus !== undefined) refreshGpuPools();
  // A new cap or new hours take effect now, not at the next minute tick.
  if (gpuPower !== undefined) gpuPowerController.tick('settings change').catch(() => {});
  // Never log the raw token.
  const logBody = { ...req.body };
  if ('hfToken' in logBody) logBody.hfToken = logBody.hfToken ? '<redacted>' : '';
  addLog('manager', `Settings updated: ${JSON.stringify(logBody)}`);

  res.json({
    success: true,
    settings: redactConfig(config), // strip raw hfToken from the response
    ...(aliasWarnings.length ? { warnings: aliasWarnings } : {}),
    message: 'Settings saved. Restart the server for changes to take effect.'
  });
});

// ========== GPU pools and reservations ==========
// Named GPU pools (api/gpu-pools.js) resolved against the cards sysfs reports, leased
// through the reservation state machine (api/gpu-reservations.js), drained by the pure
// plan in api/gpu-drain.js and exposed over the seven routes below. Every part of this
// section is inert on a box with no `gpus` configured: `resolvePools([], ...)` returns no
// pools, so no reservation can be created, no drain can run, and no pin can be emitted.

/** How often TTLs are swept. Frequent enough that a crashed holder frees its card fast. */
const GPU_SWEEP_INTERVAL_MS = 5000;
/** Default lease length when a caller names none, in seconds. */
const GPU_DEFAULT_TTL_SECONDS = 300;
/** Default wait for lock/wait when a caller names none, in seconds. */
const GPU_DEFAULT_TIMEOUT_SECONDS = 30;
/** Poll interval while waiting for a pending reservation to become held. */
const GPU_WAIT_POLL_MS = 250;
/**
 * How long a drain lets in-flight local work finish before stopping the engine anyway.
 * A generation in progress holds the card, and killing it would fail a caller for someone
 * else's scheduling decision — but a wedged request must not strand a holder forever.
 */
const GPU_DRAIN_INFLIGHT_WAIT_MS = 120000;
/** Ceiling on how long a request parks waiting for its card to come back. */
const GPU_DRAIN_PARK_MAX_MS = 300000;
/** Label for the one engine child a drain can stop: the local llama.cpp router. */
const GPU_ENGINE_CHILD = 'llama-server router';

/** Resolved pools, refreshed from settings and from the sysfs card list. */
let gpuPools = [];
/**
 * Which models each pool pins and at what priority, with every contest between a pool's
 * own `pinnedModels` and an alias bound to a pool already decided — see
 * `poolPinPlan` in api/alias-gpu.js. This, not `pool.pinnedModels`, is what the pin path
 * reads: an alias bound to a pool contributes its local targets here exactly as a
 * `pinnedModels` entry does, and the two are reconciled in one place rather than at each
 * of the three call sites.
 * @type {Array<{id: string, models: Array<string>, priority: number}>}
 */
let gpuPinPlan = [];
/** Last plan commentary logged, so an unchanged plan does not restate itself every sweep. */
let gpuPinPlanLog = '';
/** Pool id -> the id of llama-manager's own internal reservation for that pool's pins. */
const gpuPinReservations = new Map();

/**
 * Reservation ids whose drain is currently running.
 *
 * A route handler starts a drain for the claim it just created; the sweep starts one for a
 * claim the state machine promoted off the waiting list behind everyone's back. Both must
 * consult this, because two concurrent drains for one reservation race each other over
 * stopping the engine child.
 * @type {Set<string>}
 */
const gpuDrainsInFlight = new Set();
/**
 * Model id -> 'offload' | 'queue' while its card is reserved away. `resolveBackend` reads
 * it to prefer a peer, and `acquireLocalSlot` reads it to PARK rather than fail. Empty
 * whenever nothing is drained, which is always on a box with no pools configured.
 */
const gpuDrainedModels = new Map();
/** Reservation ids whose drain stopped the local engine, so release knows to restart it. */
const gpuDrainStoppedEngine = new Set();

/**
 * The reservation state machine. Preemption is cooperative: a victim is told here and the
 * card is actually surrendered by the drain that follows.
 */
const gpuReservations = new GpuReservations({
  onPreempt: (reservation, reason) => {
    addLog('system', `GPU ${reservation.gpu} taken from ${reservation.holder} (${reason})`);
    endGpuReservation(reservation);
  },
});
// NOTHING in this section may call back INTO gpuReservations from onPreempt. The callback
// fires mid-transaction, after the victim has been moved out of the way but BEFORE the
// claim that displaced it is bound to the card, so a reserve() from inside it sees a free
// card that is about to be taken and hands it out twice — observed live as two holders on
// a capacity-1 pool. Re-establishing llama-manager's own pin is therefore deferred to the
// sweep timer below, which is the one place that runs outside any transaction.

/**
 * Re-resolve the pools from settings and the cards present, and hand them to the state
 * machine. Safe to call at any time; a hotplug or a settings edit both land here.
 *
 * A malformed stored `gpus` array is logged and treated as no pools rather than thrown:
 * POST /api/settings validates before persisting, so bad config can only arrive by hand,
 * and a hand-edited file must not stop the server from serving models.
 *
 * @returns {void}
 */
function refreshGpuPools() {
  try {
    gpuPools = resolvePools(config.gpus, getAllGpuSysfsStats());
  } catch (err) {
    gpuPools = [];
    addLog('system', `GPU pools disabled: ${err.message}`);
  }
  gpuReservations.setPools(gpuPools);
  // Fold the alias bindings in before anything reserves: a pin taken at the pool's own
  // priority and corrected afterwards would briefly hold the card at the wrong rank.
  const plan = poolPinPlan(gpuPools, config.aliases);
  gpuPinPlan = plan.pools;
  const commentary = [...plan.warnings, ...plan.notes];
  const rendered = commentary.join('\n');
  if (rendered !== gpuPinPlanLog) {
    for (const line of commentary) addLog('system', line);
    gpuPinPlanLog = rendered;
  }
  syncGpuPinReservations();
}

/**
 * Give every pool that pins models llama-manager's own reservation on it.
 *
 * Model pins ARE reservations — one mechanism, not two — so an external claim at a higher
 * priority preempts a pin through exactly the same path as it preempts anything else, and
 * the pin retakes the card when that claim ends. The pin has no TTL: it is llama-manager's
 * own lease and there is no crashed holder to protect against. A no-expiry lease is
 * deliberately NOT offered over HTTP, where a crashed remote holder could strand a card.
 *
 * @returns {void}
 */
function syncGpuPinReservations() {
  // A pin whose pool has left the plan -- the alias that bound it was deleted or
  // retargeted, or the pool itself was removed from settings -- must give the card back.
  // Nothing else revisits it, and a lease with no expiry and no owner holds a card forever.
  for (const [poolId, id] of gpuPinReservations) {
    if (gpuPinPlan.some((p) => p.id === poolId)) continue;
    gpuReservations.release(id);
    gpuPinReservations.delete(poolId);
    addLog('system', `GPU pin for "${poolId}" released: nothing pins that pool any more`);
  }
  for (const planned of gpuPinPlan) {
    const existing = gpuPinReservations.get(planned.id);
    const active = existing && ['pending', 'held'].includes(gpuReservations.get(existing)?.state)
      ? gpuReservations.get(existing)
      : null;
    if (active) {
      // An alias whose gpuPriority was just edited must actually take effect. The lease
      // already exists at the old rank and nothing else would ever revisit it, so it is
      // dropped and retaken; a rank that has not moved is left strictly alone.
      if (active.priority === planned.priority) continue;
      addLog('system', `GPU pin for "${planned.id}" moves from priority ${active.priority} to ${planned.priority}`);
      gpuReservations.release(existing);
      gpuPinReservations.delete(planned.id);
    }
    try {
      const pin = gpuReservations.reserve({
        gpu: planned.id,
        holder: LLAMA_MANAGER_HOLDER,
        priority: planned.priority,
        ttlMs: null,
        reason: `model pin: ${planned.models.join(', ')}`,
      });
      gpuPinReservations.set(planned.id, pin.id);
      // llama-manager is already the thing occupying its own card, so there is nothing to
      // drain from itself and the pin is held the moment it is granted.
      if (pin.card) gpuReservations.markHeld(pin.id);
    } catch (err) {
      addLog('system', `GPU pin for "${planned.id}" not granted: ${err.message}`);
    }
  }
}

/**
 * The pool and card the local engine is pinned to right now, if any.
 *
 * The local llama.cpp router is ONE process serving every model, so it can be bound to one
 * card only; the first pool that pins models and currently holds a card supplies that
 * binding. Per-model placement across several cards would need a router per card, which
 * this appliance does not run.
 *
 * @returns {?{pool: object, card: object}} The pin, or null when nothing is pinned or the
 *   pinning reservation is not currently held.
 */
function activeGpuPin() {
  for (const planned of gpuPinPlan) {
    const pool = gpuPools.find((p) => p.id === planned.id);
    if (!pool) continue;
    const held = gpuReservations.get(gpuPinReservations.get(pool.id));
    // The state must be checked, not just the card: a preempted reservation KEEPS the
    // `card` it was bound to as a record of what it lost, so testing the card alone would
    // report the engine as pinned to a card another holder has just taken.
    if (held?.state !== 'held' || !held.card) continue;
    const card = pool.cards.find((c) => c.card === held.card);
    if (card) return { pool, card };
  }
  return null;
}

/**
 * Environment carrying the active GPU pin into the engine.
 *
 * Empty on every box with no pin, so the spawn environment is byte-identical to what it
 * has always been. The handles are deliberately non-positional: `LLAMA_GPU_PCI` is the
 * card's PCI address, which CUDA_VISIBLE_DEVICES accepts directly, and `LLAMA_GPU_UUID` is
 * amdgpu's sysfs unique_id, which ROCR_VISIBLE_DEVICES accepts as `GPU-<uuid>`. A DRM or
 * backend index is never used — indices reordering is the fault this mechanism exists to
 * survive. container-start.sh does the mapping; see the block there.
 *
 * @returns {Object<string,string>} Variables to merge into the engine's environment.
 */
/**
 * Per-model `device` pins for the models-preset INI.
 *
 * `gpuPinEnv()` handles the card the engine can enumerate itself. This handles the card it
 * CANNOT: an NVIDIA card is invisible to the HIP-built engine however the kernel binds it,
 * so `*_VISIBLE_DEVICES` can never name it, and the only handle that works is llama.cpp's
 * own `--device RPC<n>` -- carried per model by the preset INI. Without this a pin to the
 * discrete card reserved the card correctly and then silently did nothing.
 *
 * A pin that cannot be expressed is LOGGED and skipped, so the model still serves on the
 * default device rather than failing; silence is what this whole area is being cured of.
 *
 * @param {?string} rpcEndpoint The endpoint `--rpc` was given, or null when the accelerator
 *   is not running.
 * @returns {Object<string,string>} Model id -> `RPC<n>`, empty when nothing is pinned to a
 *   remotely-served card.
 */
function gpuPinPresetDevices(rpcEndpoint) {
  const rpcEndpoints = rpcEndpoint ? [rpcEndpoint] : [];
  const pins = {};
  for (const planned of gpuPinPlan) {
    const pool = gpuPools.find((p) => p.id === planned.id);
    if (!pool) continue;
    for (const card of pool.cards || []) {
      const device = resolvePinDevice({ card, rpcEndpoints, endpoint: rpcEndpoint });
      if (device) {
        for (const model of planned.models) pins[model] = device;
        break;
      }
      if (!LOCALLY_ENUMERABLE_DRIVERS.includes(card.driver || '')) {
        addLog('system', `GPU pin for "${pool.id}" cannot be applied: ${card.card} (${card.driver || 'no driver'}) `
          + 'is not enumerable by this engine and no RPC endpoint serves it. '
          + `${planned.models.join(', ')} will run on the default device. `
          + 'Enable the duo accelerator so the card is attached over RPC.');
      }
    }
  }
  return pins;
}

function gpuPinEnv() {
  const pin = activeGpuPin();
  if (!pin) return {};
  // A card this engine cannot enumerate is reached with `--device RPC<n>` from the models
  // preset, never with a *_VISIBLE_DEVICES filter -- see pinEnvApplies. Emitting both would
  // contradict itself in the log AND risk restricting the engine to a device it never sees.
  if (!pinEnvApplies(pin.card)) return {};
  const env = {};
  if (pin.card.pci) env.LLAMA_GPU_PCI = pin.card.pci;
  if (pin.card.uniqueId) env.LLAMA_GPU_UUID = pin.card.uniqueId;
  if (Object.keys(env).length) {
    addLog('system', `GPU pin: engine bound to ${pin.card.card} (${pin.pool.id}) via ${Object.keys(env).join(', ')}`);
  }
  return env;
}

/**
 * Environment carrying duo's optional discrete-GPU accelerator into the engine.
 *
 * This is where api/duo-accelerator.js is finally consulted — before this it was imported
 * by nothing. `rpcRouterArgs` decides whether an endpoint is emitted at all, so a box with
 * no NVIDIA card, the accelerator switched off, the pods agent holding the card, or a
 * reservation outranking duo all produce an empty environment and no `--rpc` flag reaches
 * the router.
 *
 * It is also where the rpc-server process is started and stopped, and where the endpoint
 * is PROVED live before it is emitted. Nothing is emitted on the strength of having just
 * started the server: llama.cpp aborts on a refused endpoint while parsing its own command
 * line, so the last word belongs to an actual connection.
 *
 * @returns {Promise<Object<string,string>>} `{LLAMA_RPC_ENDPOINT}` or nothing.
 */
/**
 * The engine binary the router will launch, mirroring start-llama.sh's own resolution.
 * Packaged installs run /usr/local/bin/llama-server from INSIDE the container; a source
 * checkout runs the host-visible one under ~/.local/bin.
 * @type {string}
 */
const LLAMA_SERVER_BIN = process.env.LLAMA_SERVER_BIN
  || (RUNTIME_PATHS.packaged ? '/usr/local/bin/llama-server' : join(homedir(), '.local/bin/llama-server'));

/** Cached RPC-backend probe: `{ key, supported }`, keyed by engine path + mtime. */
let engineRpcProbe = null;

/**
 * Whether the engine binary we are about to launch has an RPC backend linked in.
 *
 * THREE-STATE on purpose. `false` means we looked and the backend is definitively absent,
 * so `--rpc` would parse and then silently do nothing. `null` means we could not look at
 * all -- which is the NORMAL case on a packaged appliance, where the engine lives inside
 * the container and this host-side path does not exist. Treating unprobeable as absent
 * would disable a working accelerator on every appliance; treating it as present restores
 * the old silent failure. So the caller emits the flag and logs that it could not verify.
 *
 * Cached against path + mtime, so a rebuild is picked up without re-running readelf on
 * every engine start.
 *
 * @returns {?boolean} True linked, false definitively absent, null unprobeable.
 */
function engineHasRpcBackend() {
  let key;
  try {
    key = `${LLAMA_SERVER_BIN}:${statSync(LLAMA_SERVER_BIN).mtimeMs}`;
  } catch {
    return null; // not on this filesystem -- packaged/containerised engine
  }
  if (engineRpcProbe?.key === key) return engineRpcProbe.supported;
  let supported = null;
  try {
    const out = execFileSync('readelf', ['-d', LLAMA_SERVER_BIN], {
      encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const needed = parseEngineNeededLibs(out);
    // An ELF with no NEEDED entries at all means readelf told us nothing useful.
    supported = needed.length === 0 ? null : engineSupportsRpc(needed);
  } catch {
    supported = null; // no readelf, or not an ELF we can read
  }
  engineRpcProbe = { key, supported };
  return supported;
}

/**
 * The running rpc-server child, or null. `card` is the DRM card it was started for, so a
 * reservation that preempts duo can tell whether this process is the thing in its way.
 * @type {?{process: import('child_process').ChildProcess, card: ?string, port: number}}
 */
let rpcServer = null;

/** How long a TCP probe waits before calling the endpoint dead. */
const RPC_PROBE_TIMEOUT_MS = 1500;

/** How long to keep probing after a start before giving up on it. */
const RPC_START_TIMEOUT_MS = 20_000;

/**
 * Whether something is accepting TCP connections at `host:port` right now.
 *
 * The one question that matters before `--rpc` is emitted. Resolves false on refusal,
 * timeout, DNS failure and every other error: the caller treats anything short of a
 * completed connection as dead, because the engine SIGABRTs on a refused endpoint while
 * parsing its own command line.
 *
 * @param {string} endpoint `host:port`.
 * @param {number} [timeoutMs] Probe timeout.
 * @returns {Promise<boolean>} True only when the connection completed.
 */
function probeTcpEndpoint(endpoint, timeoutMs = RPC_PROBE_TIMEOUT_MS) {
  const idx = String(endpoint || '').lastIndexOf(':');
  if (idx <= 0) return Promise.resolve(false);
  const host = endpoint.slice(0, idx);
  const port = Number(endpoint.slice(idx + 1));
  if (!Number.isFinite(port) || port <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* already gone */ }
      resolve(ok);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Stop the rpc-server, if one is running.
 *
 * NEVER call this while an engine is attached to it. A dying rpc-server aborts its client
 * on the client's next request — ggml-rpc.cpp:566, measured 2026-09-08 — so the engine has
 * to be stopped first, and every caller here does that.
 *
 * @param {string} why Operator-readable reason, logged.
 * @returns {Promise<void>} Resolves once the child has exited or been given up on.
 */
async function stopRpcServer(why) {
  const current = rpcServer;
  if (!current) return;
  rpcServer = null;
  addLog('system', `Duo accelerator: stopping the rpc-server — ${why}`);
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { current.process.kill('SIGKILL'); } catch { /* already gone */ }
      resolve();
    }, 5000);
    current.process.once('exit', () => { clearTimeout(timer); resolve(); });
    try { current.process.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

/**
 * Start the rpc-server and wait for it to accept a connection.
 *
 * Returns only once the endpoint is genuinely up, because the caller's next act is to hand
 * that endpoint to an engine that aborts if it is not.
 *
 * @param {string} bin Path to the rpc-server binary.
 * @param {number} port Port to listen on.
 * @param {?string} card The DRM card this server is being started for.
 * @returns {Promise<boolean>} True when the endpoint is accepting connections.
 */
async function startRpcServer(bin, port, card) {
  const recipe = rpcServerCommand({ bin, port, env: process.env });
  const child = spawn(recipe.command, recipe.args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...recipe.env },
    detached: false,
  });
  rpcServer = { process: child, card, port };
  child.stdout.on('data', (d) => addLog('system', `[rpc-server] ${String(d).trim()}`));
  child.stderr.on('data', (d) => addLog('system', `[rpc-server] ${String(d).trim()}`));
  child.on('exit', (code, signal) => {
    if (rpcServer?.process !== child) return; // stopRpcServer already accounted for it
    rpcServer = null;
    // Deliberately NOT restarted here. Any engine attached to this server is already
    // doomed — it aborts on its next request — and a fresh rpc-server does not heal that
    // connection. The engine's own restart brings both halves back up together, and this
    // line is what makes that restart explicable instead of a mystery crash loop.
    addLog('system', `Duo accelerator: the rpc-server exited (code ${code}, signal ${signal}). `
      + 'Any engine attached to it will abort on its next request and be restarted without '
      + 'the accelerator until an rpc-server is up again.');
  });
  child.on('error', (err) => addLog('system', `Duo accelerator: rpc-server failed to launch: ${err.message}`));

  const endpoint = `127.0.0.1:${port}`;
  const deadline = Date.now() + RPC_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (rpcServer?.process !== child) return false; // exited or was stopped while we waited
    if (await probeTcpEndpoint(endpoint)) {
      addLog('system', `Duo accelerator: rpc-server listening on ${endpoint} (${bin})`);
      return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  await stopRpcServer(`it did not start listening on ${endpoint} within ${RPC_START_TIMEOUT_MS / 1000}s`);
  return false;
}

async function gpuAcceleratorEnv() {
  const duo = config.duo || {};
  if (!duo.useAccelerator) {
    // The switch was turned off while a server was running; free the card.
    await stopRpcServer('the operator switched the accelerator off');
    return {};
  }
  const cards = getAllGpuSysfsStats();
  const nvidia = cards.find((c) => c.vendorId === NVIDIA_VENDOR_ID);
  const plan = acceleratorPlan({
    profile: resolveHardwareProfile(),
    settings: duo,
    gpu: nvidia ? { totalBytes: nvidia.vramBytes, usedBytes: nvidia.vramUsedBytes } : null,
    reservations: nvidia ? gpuReservations.list().filter((r) => r.card === nvidia.card) : null,
  });
  const engineRpc = engineHasRpcBackend();
  // Only a definitive `false` blocks the flag; `null` (unprobeable) still emits, with a
  // warning, so a packaged appliance is never silently deprived of its accelerator.
  const args = rpcRouterArgs(plan, { engineSupportsRpc: engineRpc !== false });
  if (plan.startRpc && engineRpc === null) {
    addLog('system', `Duo accelerator: could not verify that ${LLAMA_SERVER_BIN} has an RPC `
      + 'backend linked in, so --rpc is being passed unverified. If the card is never used, '
      + 'check the engine was built with -DGGML_RPC=ON.');
  }
  if (args.length === 0) {
    // Distinguish "policy said no" from "the engine physically cannot", because the second
    // is an operator action (rebuild) and the first is working as designed.
    const why = plan.startRpc && !engineRpc
      ? `the engine at ${LLAMA_SERVER_BIN} has no RPC backend linked in (built without `
        + '-DGGML_RPC=ON), so --rpc would parse and then silently do nothing. '
        + 'Rebuild with scripts/build-llama-cpp.sh — see docs/llama-cpp-cuda-rpc-build-and-deployment.md'
      : plan.reason;
    addLog('system', `Duo accelerator not started: ${why}`);
    await stopRpcServer(why);
    return {};
  }

  // The process half. Everything above decided whether the card MAY be borrowed; nothing
  // until now started or stopped the thing that actually borrows it.
  const port = rpcServer?.port || DEFAULT_RPC_PORT;
  const bin = resolveRpcServerBin({ env: process.env, packaged: RUNTIME_PATHS.packaged });
  const binAvailable = !!bin && existsSync(bin);
  const act = supervisorAction({ wanted: true, running: !!rpcServer, binAvailable });
  if (act.action === 'stop') await stopRpcServer(act.reason);
  if (act.action === 'none' && !rpcServer) addLog('system', `Duo accelerator not started: ${act.reason}`);
  if (act.action === 'start') await startRpcServer(bin, port, nvidia?.card ?? null);

  // The gate. Not "did we start it" but "is anything answering right now", because a
  // refused endpoint does not disable the accelerator, it aborts the engine mid-parse.
  const endpoint = rpcServer ? `127.0.0.1:${rpcServer.port}` : args[1];
  const gate = rpcEndpointGate({
    wanted: true,
    endpoint,
    reachable: rpcServer ? await probeTcpEndpoint(endpoint) : false,
  });
  if (!gate.emit) {
    addLog('system', `Duo accelerator not attached: ${gate.reason}`);
    return {};
  }
  return { LLAMA_RPC_ENDPOINT: gate.endpoint };
}

/**
 * The DRM card the local engine is currently running on.
 *
 * With a pin in force that is the pinned card; without one the engine gets the machine's
 * default device, which is the same card the inventory calls the inference card.
 *
 * @returns {?string} The DRM card name, or null when the machine reports no card.
 */
function engineBoundCard() {
  const pin = activeGpuPin();
  if (pin) return pin.card.card;
  const cards = getAllGpuSysfsStats();
  if (cards.length === 0) return null;
  return buildInventory(cards, memTotalBytes())[0]?.card ?? null;
}

/**
 * Drain a pending reservation's card and mark it held.
 *
 * Executes the plan api/gpu-drain.js returns: models a peer can serve are marked for
 * offload, the rest are marked to park, in-flight work is given time to finish, and the
 * engine child bound to the card is stopped. Nothing here refuses a request.
 *
 * @param {string} reservationId The pending reservation to drain for.
 * @returns {Promise<void>} Resolves once the reservation is held, or immediately when it
 *   is no longer pending (released or preempted while the drain was running).
 */
async function runGpuDrain(reservationId) {
  const reservation = gpuReservations.get(reservationId);
  if (!reservation || reservation.state !== 'pending' || !reservation.card) return;
  // Tracked here rather than at each call site so no future caller can forget it.
  if (gpuDrainsInFlight.has(reservationId)) return;
  gpuDrainsInFlight.add(reservationId);
  try {
    await drainForReservation(reservationId, reservation);
  } finally {
    gpuDrainsInFlight.delete(reservationId);
  }
}

/**
 * The drain itself. Split from {@link runGpuDrain} only so the in-flight bookkeeping above
 * cannot be bypassed by an early return in here.
 *
 * @param {string} reservationId The pending reservation to drain for.
 * @param {object} reservation Its record, already validated as pending and card-bound.
 * @returns {Promise<void>} Resolves once the reservation is held, or immediately when it
 *   stops being pending (released or preempted while the drain was running).
 */
async function drainForReservation(reservationId, reservation) {
  // Strata on this card must leave BEFORE the claim is marked held (R5): the state machine
  // already preempted its lease, but its engine still has the card until it is stopped.
  if (strataState.cudaCard && strataState.cudaCard === reservation.card && reservationId !== strataState.cudaLeaseId) {
    // Wait for the lease (released by the verified stop), not the swap gate: a swap in flight
    // holds the gate through the whole HIP load, long after Strata left the card.
    await waitForCudaLeaseRelease({
      isHeld: () => strataState.cudaCard === reservation.card && !!strataState.cudaLeaseId,
      swapInFlight: () => !!strataState.swapPromise,
      leave: () => strataLeaveCuda(`preempted by ${reservation.holder}`),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: Date.now,
      timeoutMs: strataConfig().policy.drainMaxWaitMs + 60000,
    });
  }
  // The accelerator card is NOT the card the engine is bound to — the engine runs on the
  // APU and borrows the NVIDIA card through the rpc-server — so drainPlan below never sees
  // it and would hand the holder a card still owned by our rpc-server. Handled here
  // instead, and in this order: the engine first, the rpc-server second. Reversing them
  // aborts the engine, because a client whose rpc-server disappears dies on its next
  // request (ggml-rpc.cpp:566, measured 2026-09-08).
  if (rpcServer && rpcServer.card && rpcServer.card === reservation.card) {
    if (llamaProcess) {
      await stopLlamaServer({ explicitReclaim: true });
      gpuDrainStoppedEngine.add(reservationId);
    }
    await stopRpcServer(`${reservation.holder} reserved ${reservation.gpu} at priority ${reservation.priority}`);
  }

  const engineOnCard = engineBoundCard() === reservation.card;
  const plan = drainPlan({
    models: engineOnCard
      ? loadedModelsSnapshot.map((model) => ({
        id: model.id,
        hasViableRemote: !!findFastestAvailableBackend(model.id, 'chat/completions'),
      }))
      : [],
    children: engineOnCard && llamaProcess ? [GPU_ENGINE_CHILD] : [],
  });

  // Marked BEFORE anything is waited on: a request admitted during the drain must already
  // see it, or it would take a local slot on a card that is about to disappear.
  for (const model of plan.offload) gpuDrainedModels.set(model, 'offload');
  for (const model of plan.queue) gpuDrainedModels.set(model, 'queue');

  if (plan.ready) {
    gpuReservations.markHeld(reservationId);
    return;
  }
  addLog('system', `GPU ${reservation.gpu} (${reservation.card}) draining for ${reservation.holder}: ${plan.reason}`);

  const deadline = Date.now() + GPU_DRAIN_INFLIGHT_WAIT_MS;
  while (llamaQueue.active > 0 && Date.now() < deadline) {
    if (gpuReservations.get(reservationId)?.state !== 'pending') return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (gpuReservations.get(reservationId)?.state !== 'pending') return;

  if (plan.stop.length > 0) {
    await stopLlamaServer({ explicitReclaim: true });
    gpuDrainStoppedEngine.add(reservationId);
  }
  if (gpuReservations.markHeld(reservationId)) {
    addLog('system', `GPU ${reservation.gpu} (${reservation.card}) is now held by ${reservation.holder}`);
  }
}

/**
 * Undo a drain when a reservation ends, however it ended.
 *
 * Released, expired and preempted are the same event from llama-manager's side: the card
 * is available again, so parked requests are let go and an engine stopped for this holder
 * is brought back — which reloads the pinned models and drains the queue behind it.
 *
 * Deliberately does NOT re-establish llama-manager's model pin: this runs from onPreempt,
 * mid-transaction, and reserving from there double-books the card. The sweep timer picks
 * the pin back up within a tick.
 *
 * @param {object} reservation The reservation that ended.
 * @returns {void}
 */
function endGpuReservation(reservation) {
  gpuDrainedModels.clear();
  if (!gpuDrainStoppedEngine.delete(reservation.id)) return;
  // Ungoverned: this restart is an explicit scheduling decision, not a crash loop, and the
  // restart governor exists to damp the latter.
  restartLlamaServer({ governed: false }).catch((err) => {
    addLog('system', `Engine restart after GPU release failed: ${err.message}`);
  });
}

/**
 * Whether a request arrived over the loopback interface.
 *
 * Reads the SOCKET's peer address, never `req.ip` and never `X-Forwarded-For`. This server
 * sets no `trust proxy`, so the two agree today; should one ever be enabled, `req.ip`
 * becomes client-settable through a forwarded header and would hand any remote caller the
 * loopback grant. The socket address cannot be spoofed by the client.
 *
 * This is the whole of the inbound authorization story for now — the operator's choice of
 * "open on localhost, authenticate from off-box" — so it lives in one function that real
 * key auth can replace in one place.
 *
 * @param {import('express').Request} req The request.
 * @returns {boolean} True for 127.0.0.0/8, ::1 and the IPv4-mapped form of either.
 */
function isLoopbackRequest(req) {
  const address = req.socket?.remoteAddress || '';
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.');
}

/**
 * Guard a mutating GPU route, answering 403 itself when the caller is not local.
 * @param {import('express').Request} req The request.
 * @param {import('express').Response} res The response.
 * @returns {boolean} True when the handler may proceed.
 */
function requireLoopback(req, res) {
  if (isLoopbackRequest(req)) return true;
  res.status(403).json({
    error: 'GPU reservations may only be changed from this machine. Off-box callers are read-only until API-key authentication lands.',
    code: 'NOT_LOOPBACK',
  });
  return false;
}

/**
 * Turn a reservation-layer refusal into its HTTP response.
 *
 * The state machine throws Errors carrying `.code` and `.statusCode` precisely so the
 * mapping lives here and not in five handlers. A TypeError from a malformed body carries
 * neither and is a 400.
 *
 * @param {import('express').Response} res The response.
 * @param {Error} err The thrown refusal.
 * @returns {import('express').Response} The sent response.
 */
function sendGpuError(res, err) {
  return res.status(err.statusCode || 400).json({ error: err.message, code: err.code || 'INVALID_REQUEST' });
}

/**
 * Parse a seconds-valued body field into milliseconds.
 *
 * The wire uses SECONDS for both `ttlSeconds` and `timeoutSeconds` while the state machine
 * works in milliseconds; converting at this boundary keeps one unit on the documented
 * public surface and one inside.
 *
 * @param {unknown} value The field as it arrived.
 * @param {number} fallbackSeconds Used when the field is absent.
 * @returns {number} Milliseconds.
 * @throws {TypeError} When the value is present but not a positive finite number.
 */
function gpuSecondsToMs(value, fallbackSeconds) {
  if (value == null || value === '') return fallbackSeconds * 1000;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new TypeError('ttlSeconds and timeoutSeconds must be a positive number of seconds');
  }
  return Math.round(seconds * 1000);
}

/**
 * Live per-card telemetry keyed by DRM card name, for the pool readout.
 * @returns {{cards: Object<string,object>, telemetry: Object<string,object>}} The raw card
 *   records and the VRAM figures `describe()` reads for its soft-claim column.
 */
function gpuCardTelemetry() {
  const cards = {};
  const telemetry = {};
  for (const card of getAllGpuSysfsStats()) {
    cards[card.card] = card;
    telemetry[card.card] = { totalBytes: card.vramBytes, usedBytes: card.vramUsedBytes };
  }
  return { cards, telemetry };
}

/**
 * Render one pool for the GPU API, joining the reservation readout to live card load.
 *
 * Per-card `vramBytes`, `vramUsedBytes` and `busyPercent` are carried so a client that
 * would rather route elsewhere than wait can see what the card is doing, and `free` is the
 * boolean it actually branches on: whether a reservation would be granted on this card
 * right now. A SOFT claim deliberately does not clear it — `reserve()` ignores soft claims
 * entirely, so reporting free:false for one would say a claim will fail when it will
 * succeed. The advisory signal stays visible in the pool's own `softClaimed` list, which
 * is where a caller weighing whether the card is worth taking should read it. Pool
 * `warnings` stay plain strings — an operator readout is their consumer.
 *
 * @param {object} described One entry from `GpuReservations#describe`.
 * @param {Object<string,object>} liveCards Card records keyed by DRM name.
 * @returns {object} The pool as the API reports it.
 */
function gpuPoolView(described, liveCards) {
  const pool = gpuPools.find((p) => p.id === described.id);
  const bound = new Set([...described.held, ...described.pending].map((r) => r.card).filter(Boolean));
  return {
    ...described,
    // describe() hands back raw records carrying the internal `ttlMs`; the published
    // contract is seconds, so both lists are projected on the way out.
    held: described.held.map(reservationView),
    pending: described.pending.map(reservationView),
    pinnedModels: pool?.pinnedModels ?? [],
    defaultPriority: pool?.defaultPriority ?? 0,
    cards: (pool?.cards ?? []).map((card) => {
      const live = liveCards[card.card] || card;
      return {
        card: card.card,
        pci: live.pci || null,
        name: live.name || null,
        driver: live.driver || null,
        available: live.available !== false,
        vramBytes: live.vramBytes ?? null,
        vramUsedBytes: live.vramUsedBytes ?? null,
        busyPercent: live.busyPercent ?? null,
        free: !bound.has(card.card),
      };
    }),
  };
}

/**
 * Block until a pending reservation resolves one way or another.
 *
 * A timeout does NOT cancel the lease: the claim stays pending in its pool's waiting list
 * and the caller may wait again or release it. Cancelling on timeout would lose a claim's
 * place in the queue every time a client blinked.
 *
 * @param {string} id Reservation id.
 * @param {number} timeoutMs How long to wait.
 * @returns {Promise<{status: number, reservation: ?object}>} 200 held, 409 no longer
 *   pending (preempted, released or expired), 408 still pending at the deadline, 404 gone.
 */
async function waitForGpuReservation(id, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    gpuReservations.sweep();
    const reservation = gpuReservations.get(id);
    if (!reservation) return { status: 404, reservation: null };
    if (reservation.state === 'held') return { status: 200, reservation };
    if (reservation.state !== 'pending') return { status: 409, reservation };
    if (Date.now() >= deadline) return { status: 408, reservation };
    await new Promise((resolve) => setTimeout(resolve, GPU_WAIT_POLL_MS));
  }
}

// Every named pool with its live load, holders and warnings. Read-only and open to any
// caller, exactly like /api/stats. `?gpu=` and `?state=` project the reservation list.
app.get('/api/gpus', (req, res) => {
  gpuReservations.sweep();
  const { cards, telemetry } = gpuCardTelemetry();
  res.json({
    gpus: gpuReservations.describe({ telemetry }).map((pool) => gpuPoolView(pool, cards)),
    reservations: gpuReservations.list({ gpu: req.query.gpu, state: req.query.state }).map(reservationView),
  });
});

// Heartbeat: push a lease's expiry out by its TTL. Registered ahead of the `/:gpu` routes
// so `reservations` is never read as a pool id.
app.post('/api/gpus/reservations/:reservationId/renew', (req, res) => {
  if (!requireLoopback(req, res)) return;
  try {
    const reservation = gpuReservations.renew(req.params.reservationId);
    res.json({ reservation: reservationView(reservation), expiresAt: reservation.expiresAt });
  } catch (err) {
    sendGpuError(res, err);
  }
});

// Block until a pending claim is genuinely the caller's, or is lost, or the wait runs out.
app.post('/api/gpus/reservations/:reservationId/wait', async (req, res) => {
  if (!requireLoopback(req, res)) return;
  let timeoutMs;
  try {
    timeoutMs = gpuSecondsToMs(req.body?.timeoutSeconds, GPU_DEFAULT_TIMEOUT_SECONDS);
  } catch (err) {
    return sendGpuError(res, err);
  }
  if (!gpuReservations.get(req.params.reservationId)) {
    return res.status(404).json({ error: `unknown reservation "${req.params.reservationId}"`, code: 'UNKNOWN_RESERVATION' });
  }
  const { status, reservation } = await waitForGpuReservation(req.params.reservationId, timeoutMs);
  if (status === 404) {
    return res.status(404).json({ error: `unknown reservation "${req.params.reservationId}"`, code: 'UNKNOWN_RESERVATION' });
  }
  if (status === 408) {
    return res.status(408).json({
      error: `reservation "${reservation.id}" is still pending after ${Math.round(timeoutMs / 1000)}s; it remains queued and may be waited on again`,
      code: 'WAIT_TIMEOUT',
      reservation: reservationView(reservation),
    });
  }
  if (status === 409) {
    return res.status(409).json({ error: `reservation "${reservation.id}" is ${reservation.state}`, code: 'RESERVATION_INACTIVE', reservation: reservationView(reservation) });
  }
  res.json({ reservation: reservationView(reservation), state: reservation.state });
});

// Give a card back. Parked requests are let go and an engine stopped for this holder
// comes back with its pinned models.
app.delete('/api/gpus/reservations/:reservationId', (req, res) => {
  if (!requireLoopback(req, res)) return;
  const reservation = gpuReservations.get(req.params.reservationId);
  if (!reservation) {
    return res.status(404).json({ error: `unknown reservation "${req.params.reservationId}"`, code: 'UNKNOWN_RESERVATION' });
  }
  if (!gpuReservations.release(req.params.reservationId)) {
    return res.status(409).json({ error: `reservation "${reservation.id}" is ${reservation.state}`, code: 'RESERVATION_INACTIVE', reservation: reservationView(reservation) });
  }
  endGpuReservation(reservation);
  res.json({ state: 'released', reservation: reservationView(gpuReservations.get(req.params.reservationId)) });
});

// One named pool. `?state=` projects that pool's reservation list.
app.get('/api/gpus/:gpu', (req, res) => {
  gpuReservations.sweep();
  const { cards, telemetry } = gpuCardTelemetry();
  const described = gpuReservations.describe({ telemetry }).find((pool) => pool.id === req.params.gpu);
  if (!described) return res.status(404).json({ error: `unknown GPU id "${req.params.gpu}"`, code: 'UNKNOWN_GPU' });
  res.json({
    gpu: gpuPoolView(described, cards),
    reservations: gpuReservations.list({ gpu: req.params.gpu, state: req.query.state }).map(reservationView),
  });
});

// Claim a card without waiting for it. Returns 202: the card is BOUND but not yet yours —
// llama-manager still has to get off it. Wait or lock is how a caller finds out when it is.
app.post('/api/gpus/:gpu/reserve', (req, res) => {
  if (!requireLoopback(req, res)) return;
  try {
    const reservation = gpuReservations.reserve({
      gpu: req.params.gpu,
      holder: String(req.body?.holder || '').trim() || 'api',
      priority: normalizeReservationPriority(req.body?.priority),
      ttlMs: gpuSecondsToMs(req.body?.ttlSeconds, GPU_DEFAULT_TTL_SECONDS),
      reason: String(req.body?.reason || ''),
      noWait: Boolean(req.body?.noWait),
    });
    // Fire and forget: the caller asked NOT to wait, and wait/lock are how it finds out.
    runGpuDrain(reservation.id).catch((err) => addLog('system', `GPU drain failed: ${err.message}`));
    res.status(202).json({
      reservationId: reservation.id,
      state: reservation.state,
      gpu: reservation.gpu,
      card: reservation.card,
      pci: reservation.pci,
      expiresAt: reservation.expiresAt,
      reservation: reservationView(reservation),
    });
  } catch (err) {
    sendGpuError(res, err);
  }
});

// Reserve and wait in one call: returns 200 only when the card is genuinely the caller's.
app.post('/api/gpus/:gpu/lock', async (req, res) => {
  if (!requireLoopback(req, res)) return;
  let reservation;
  let timeoutMs;
  try {
    timeoutMs = gpuSecondsToMs(req.body?.timeoutSeconds, GPU_DEFAULT_TIMEOUT_SECONDS);
    reservation = gpuReservations.reserve({
      gpu: req.params.gpu,
      holder: String(req.body?.holder || '').trim() || 'api',
      priority: normalizeReservationPriority(req.body?.priority),
      ttlMs: gpuSecondsToMs(req.body?.ttlSeconds, GPU_DEFAULT_TTL_SECONDS),
      reason: String(req.body?.reason || ''),
      noWait: Boolean(req.body?.noWait),
    });
  } catch (err) {
    return sendGpuError(res, err);
  }
  runGpuDrain(reservation.id).catch((err) => addLog('system', `GPU drain failed: ${err.message}`));
  const result = await waitForGpuReservation(reservation.id, timeoutMs);
  if (result.status === 200) {
    return res.json({
      reservationId: reservation.id,
      state: 'held',
      gpu: result.reservation.gpu,
      card: result.reservation.card,
      pci: result.reservation.pci,
      reservation: reservationView(result.reservation),
    });
  }
  if (result.status === 408) {
    return res.status(408).json({
      error: `GPU "${req.params.gpu}" did not become available within ${Math.round(timeoutMs / 1000)}s; reservation ${reservation.id} remains queued`,
      code: 'WAIT_TIMEOUT',
      reservationId: reservation.id,
      reservation: reservationView(result.reservation),
    });
  }
  res.status(409).json({
    error: `reservation "${reservation.id}" is ${result.reservation?.state}`,
    code: 'RESERVATION_INACTIVE',
    reservation: reservationView(result.reservation),
  });
});

// TTLs only expire because something sweeps them; this is that something. It also promotes
// a model pin that has just been handed its card back by a departing holder.
setInterval(() => {
  for (const expired of gpuReservations.sweep()) {
    addLog('system', `GPU reservation ${expired.id} on ${expired.gpu} expired (holder ${expired.holder})`);
    endGpuReservation(expired);
  }
  // Strata's CUDA-vs-HIP policy poll; async and non-reentrant, so it never blocks the sweep.
  strataBackendTick().catch((err) => addLog('presets', `strata backend tick failed: ${err.message}`));
  // Outside any transaction, so this is where a pin preempted away is re-established.
  syncGpuPinReservations();
  for (const [poolId, id] of gpuPinReservations) {
    const pin = gpuReservations.get(id);
    if (pin?.state === 'pending' && pin.card && gpuReservations.markHeld(id)) {
      addLog('system', `GPU pin for "${poolId}" retook ${pin.card}`);
    }
  }
  // An EXTERNAL claim promoted off the waiting list is bound to a card by the state
  // machine, inside a transaction no route handler sees. Without this it would stay
  // pending until its TTL ran out -- holding the card, and answering every `wait` with a
  // 408. Pins are handled above and are already held by the time we get here.
  for (const id of reservationsNeedingDrain(gpuReservations.list(), gpuDrainsInFlight)) {
    if (gpuPinReservations.get(gpuReservations.get(id)?.gpu) === id) continue;
    // Strata drives its own lease's drain from startStrataAttempt (R7).
    if (id === strataState.cudaLeaseId) continue;
    runGpuDrain(id).catch((err) => addLog('system', `GPU drain failed: ${err.message}`));
  }
}, GPU_SWEEP_INTERVAL_MS).unref?.();

refreshGpuPools();

// ========== GPU power-cap schedule ==========
// Caps every discrete NVIDIA card at `gpuPower.defaultWatts`, raised (or lowered) inside
// the configured hour windows. The schedule and its fail-safe live in api/gpu-power.js;
// this section only supplies the two side effects. Reading uses plain nvidia-smi. Writing
// needs root, which this service does not have, so it starts the package-owned oneshot
// llama-manager-gpu-power@<watts>.service that the polkit rule lets this account start.
// Inert on any box where `gpuPower.enabled` is not true.

/** How often the schedule is re-applied; windows are minute-granular. */
const GPU_POWER_TICK_MS = 60_000;

/**
 * Runs a command and resolves stdout, rejecting with stderr in the message.
 * @param {string} cmd Executable.
 * @param {string[]} args Arguments (no shell).
 * @param {number} timeout Milliseconds.
 * @returns {Promise<string>}
 */
function execFileText(cmd, args, timeout) {
  return new Promise((resolveRun, rejectRun) => {
    execFile(cmd, args, { encoding: 'utf-8', timeout }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${err.message.split('\n')[0]}${stderr ? `: ${stderr.trim()}` : ''}`;
        rejectRun(err);
      } else {
        resolveRun(stdout);
      }
    });
  });
}

const gpuPowerController = createGpuPowerController({
  getSettings: () => config.gpuPower,
  run: () => execFileText('nvidia-smi', POWER_QUERY_ARGS, 5000),
  // gpuPowerUnitName throws unless watts is an integer inside the card range, so nothing
  // malformed can become part of the root unit's instance name.
  apply: async (watts) => {
    await execFileText('systemctl', ['start', gpuPowerUnitName(watts, gpuPowerController.limits())], 40_000);
  },
  log: (line) => {
    console.log(`[gpu-power] ${line}`);
    addLog('system', line);
  },
});

gpuPowerController.tick('service start').catch(() => {});
setInterval(() => gpuPowerController.tick('minute').catch(() => {}), GPU_POWER_TICK_MS).unref?.();

/**
 * GET /api/gpu-power — the schedule's state as of the last evaluation (start, settings
 * change, or the minute tick; see `checkedAt`): each NVIDIA card's limit, draw and range,
 * the target cap, the active window, the next change time, and the last change or error.
 * READ-ONLY: it returns the cached status and never starts the privileged unit. Foreign
 * origins are refused by the middleware mounted ahead of cors().
 */
app.get('/api/gpu-power', (req, res) => {
  res.json(gpuPowerController.status());
});

// ========== Model Alias Groups ==========
// The single routing mechanism: an alias name maps to an ORDERED list of targets, each
// naming a host ('local' or a backend id) and a model (exact or a */? glob). These three
// endpoints are the operator's editor for config.aliases; everything else in the server
// only reads it. See api/model-aliases.js for resolution and the warm gate.

/**
 * Render one alias group with a live preview of what it currently resolves to, so the
 * operator can see whether a target is reachable without issuing a request.
 *
 * `gpu` and `gpuPriority` are reported as null when the alias binds no pool, rather than
 * omitted, so a client can tell "runs anywhere" from "this server is too old to bind an
 * alias to a pool at all".
 *
 * @param {string} name the alias name.
 * @param {{targets: Array<{host: string, model: string}>, gpu?: string, gpuPriority?: number,
 *   type?: string, system1?: string}} group the stored group.
 * @returns {object} the group plus its resolved candidates split into warm and cold, and
 *   `type` ('smart' or 'failover') / `system1` (the alias's provider override, or null). Each
 *   target also carries `inferredSizeB`: what {@link candidateSize} would size the target at
 *   ignoring any manually authored `sizeB`, so the UI can show "≈14B inferred" beside a blank
 *   size field instead of leaving it merely empty.
 */
function aliasView(name, group) {
  const routing = resolveAliasRouting(name);
  return {
    name,
    targets: Array.isArray(group?.targets)
      ? group.targets.map(t => ({ ...t, inferredSizeB: candidateSize({ host: t?.host, model: t?.model }, {}, localModelBytes()) }))
      : [],
    gpu: typeof group?.gpu === 'string' ? group.gpu : null,
    gpuPriority: Number.isSafeInteger(group?.gpuPriority) ? group.gpuPriority : null,
    candidates: routing?.candidates ?? [],
    warm: routing?.warm ?? [],
    cold: routing?.cold ?? [],
    resolvable: !!routing,
    localTarget: routing?.localTarget ?? null,
    type: group?.type === 'smart' ? 'smart' : 'failover',
    system1: group?.system1 ?? null,
  };
}

// List every configured alias group with its resolved candidate preview.
app.get('/api/aliases', (req, res) => {
  const aliases = config.aliases && typeof config.aliases === 'object' ? config.aliases : {};
  res.json({
    aliases: Object.keys(aliases).map(name => aliasView(name, aliases[name])),
    reserved: RESERVED_ALIAS_NAMES,
  });
});

// Create or replace an alias group. The body carries the full target list; a PUT is a
// replace, not a merge, so removing a target is expressed by omitting it.
app.put('/api/aliases/:name', (req, res) => {
  const result = validateAlias(config, req.params.name, req.body?.targets, localModelNames(), { type: req.body?.type, system1: req.body?.system1 });
  if (!result.ok) return res.status(400).json({ error: result.error });

  const name = req.params.name.trim();
  // The optional GPU binding. Validated against the pools that actually exist, so an alias
  // naming a pool that does not is a 400 naming both — never a field quietly dropped on
  // the way to disk, which is the failure this area has been cured of twice.
  let binding;
  try {
    binding = normalizeAliasGpu(name, { gpu: req.body?.gpu, gpuPriority: req.body?.gpuPriority }, gpuPools.map(p => p.id));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  if (!config.aliases || typeof config.aliases !== 'object') config.aliases = {};
  const existed = Object.prototype.hasOwnProperty.call(config.aliases, name);
  const rebound = binding.gpu !== (config.aliases[name]?.gpu ?? null);
  // An alias that binds no pool is stored as `{targets}` and nothing else, byte-identical
  // to every alias written before this field existed.
  config.aliases[name] = {
    ...result.value,
    ...(binding.gpu ? { gpu: binding.gpu } : {}),
    ...(binding.gpuPriority === null ? {} : { gpuPriority: binding.gpuPriority }),
  };
  saveConfig(config);
  // Only when a pool binding is involved: re-resolving reads sysfs, and an ordinary alias
  // edit has nothing to do with the cards.
  if (rebound || binding.gpu) refreshGpuPools();
  addLog('backends', `${result.value.type === 'smart' ? '(smart) ' : ''}${existed ? 'Updated' : 'Created'} alias '${name}' -> ${result.value.targets.map(t => `${t.host}/${t.model}`).join(', ')}`
    + (binding.gpu ? ` on GPU pool '${binding.gpu}'${binding.gpuPriority === null ? '' : ` at priority ${binding.gpuPriority}`}` : ''));
  for (const warning of result.warnings) addLog('backends', `Alias '${name}': ${warning}`);

  res.json({
    success: true,
    created: !existed,
    alias: aliasView(name, config.aliases[name]),
    warnings: result.warnings,
  });
});

// Delete an alias group. Clients requesting the name afterwards fall back to treating it
// as a literal model name, which is the pre-alias behavior.
app.delete('/api/aliases/:name', (req, res) => {
  const name = String(req.params.name || '').trim();
  if (!config.aliases || !Object.prototype.hasOwnProperty.call(config.aliases, name)) {
    return res.status(404).json({ error: 'Alias not found' });
  }
  const removed = config.aliases[name];
  delete config.aliases[name];
  saveConfig(config);
  // A deleted alias must give its card back; nothing else revisits the pin plan.
  if (removed?.gpu) refreshGpuPools();
  addLog('backends', `Removed alias '${name}'`);
  res.json({ success: true, removed: { name, targets: removed?.targets ?? [] } });
});

// ========== Remote Backend Management ==========

// List all backends with status.
// `modelMapping` is DEPRECATED and no longer stored on the backend: it is synthesized
// from the global alias table so existing clients keep working for a release cycle.
// Use GET /api/aliases instead — it shows local targets and multi-host groups, which a
// flat per-backend mapping cannot express.
app.get('/api/backends', (req, res) => {
  const dir = config.backends?.directory || [];
  const result = dir.map(b => ({
    ...b,
    modelMapping: synthesizeModelMapping(config, b.id),
    apiKeyConfigured: !!(b.apiKeyEnvVar && process.env[b.apiKeyEnvVar]),
    queue: {
      active: backendQueues.get(b.id)?.active || 0,
      pending: backendQueues.get(b.id)?.pending || 0,
      concurrency: b.maxConcurrentRequests || 5
    },
    stats: backendStats.get(b.id) || null
  }));
  res.json({ backends: result, routing: {
    enabled: config.backends?.enabled || false,
    offloadPolicy: config.backends?.offloadPolicy || 'overflow',
    offloadThresholdQueueDepth: config.backends?.offloadThresholdQueueDepth ?? 2,
    offloadThresholdWaitMs: config.backends?.offloadThresholdWaitMs ?? 5000,
    offloadPercentage: config.backends?.offloadPercentage || 0,
    preferLocal: config.backends?.preferLocal !== false
  }});
});

// Add a new backend
app.post('/api/backends', (req, res) => {
  const { name, url, enabled, priority, apiKeyEnvVar, modelMapping, supportedEndpoints, costs, sharedResourceWeight, maxConcurrentRequests, timeoutMs, extraHeaders } = req.body;

  if (!name || !url) {
    return res.status(400).json({ error: 'name and url are required' });
  }

  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-' + Date.now().toString(36);
  const backend = {
    id,
    name,
    url: url.replace(/\/+$/, ''),
    enabled: enabled !== false,
    priority: Math.max(1, Math.min(100, parseInt(priority) || 10)),
    apiKeyEnvVar: apiKeyEnvVar || '',
    supportedEndpoints: supportedEndpoints || ['chat/completions', 'completions', 'embeddings', 'responses'],
    costs: {
      inputTokenCostPer1M: parseFloat(costs?.inputTokenCostPer1M) || 0,
      outputTokenCostPer1M: parseFloat(costs?.outputTokenCostPer1M) || 0,
      currency: costs?.currency || 'USD'
    },
    sharedResourceWeight: Math.max(0, Math.min(100, parseInt(sharedResourceWeight) || 0)),
    maxConcurrentRequests: Math.max(1, Math.min(100, parseInt(maxConcurrentRequests) || 5)),
    timeoutMs: Math.max(5000, Math.min(600000, parseInt(timeoutMs) || 120000))
  };
  if (extraHeaders) backend.extraHeaders = extraHeaders;

  if (!config.backends) {
    config.backends = { enabled: false, offloadPolicy: 'overflow', offloadThresholdQueueDepth: 2, offloadThresholdWaitMs: 5000, offloadPercentage: 0, preferLocal: true, directory: [] };
  }
  config.backends.directory.push(backend);
  // Deprecated: a mapping supplied at creation folds straight into the alias table.
  const mappingWarnings = modelMapping ? foldModelMapping(config, backend.id, modelMapping).warnings : [];
  for (const warning of mappingWarnings) addLog('backends', `Backend '${backend.id}': ${warning}`);
  saveConfig(config);
  initBackendQueues();
  addLog('backends', `Added backend: ${backend.name} (${backend.id})`);
  res.json({
    success: true,
    backend: { ...backend, modelMapping: synthesizeModelMapping(config, backend.id) },
    ...(mappingWarnings.length ? { warnings: mappingWarnings } : {}),
  });
});

// Update a backend
app.put('/api/backends/:id', (req, res) => {
  if (!config.backends?.directory) {
    return res.status(404).json({ error: 'No backends configured' });
  }
  const idx = config.backends.directory.findIndex(b => b.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Backend not found' });
  }

  const existing = config.backends.directory[idx];
  const updates = req.body;

  // Merge updates into existing backend
  if (updates.name !== undefined) existing.name = updates.name;
  if (updates.url !== undefined) existing.url = updates.url.replace(/\/+$/, '');
  if (updates.enabled !== undefined) existing.enabled = Boolean(updates.enabled);
  if (updates.priority !== undefined) existing.priority = Math.max(1, Math.min(100, parseInt(updates.priority) || 10));
  if (updates.apiKeyEnvVar !== undefined) existing.apiKeyEnvVar = updates.apiKeyEnvVar;
  // Deprecated write path: fold the flat mapping into the global alias table rather than
  // storing it on the backend. Each key becomes or joins an alias group with this backend
  // as a target, and '*' is diverted to backend.acceptsAny.
  const mappingWarnings = [];
  if (updates.modelMapping !== undefined) {
    mappingWarnings.push(...foldModelMapping(config, existing.id, updates.modelMapping).warnings);
    for (const warning of mappingWarnings) addLog('backends', `Backend '${existing.id}': ${warning}`);
    delete existing.modelMapping;
  }
  if (updates.supportedEndpoints !== undefined) existing.supportedEndpoints = updates.supportedEndpoints;
  if (updates.costs !== undefined) {
    existing.costs = {
      inputTokenCostPer1M: parseFloat(updates.costs.inputTokenCostPer1M) || 0,
      outputTokenCostPer1M: parseFloat(updates.costs.outputTokenCostPer1M) || 0,
      currency: updates.costs.currency || 'USD'
    };
  }
  if (updates.sharedResourceWeight !== undefined) existing.sharedResourceWeight = Math.max(0, Math.min(100, parseInt(updates.sharedResourceWeight) || 0));
  if (updates.maxConcurrentRequests !== undefined) existing.maxConcurrentRequests = Math.max(1, Math.min(100, parseInt(updates.maxConcurrentRequests) || 5));
  if (updates.timeoutMs !== undefined) existing.timeoutMs = Math.max(5000, Math.min(600000, parseInt(updates.timeoutMs) || 120000));
  if (updates.extraHeaders !== undefined) existing.extraHeaders = updates.extraHeaders;

  config.backends.directory[idx] = existing;
  saveConfig(config);
  initBackendQueues();
  addLog('backends', `Updated backend: ${existing.name} (${existing.id})`);
  res.json({
    success: true,
    backend: { ...existing, modelMapping: synthesizeModelMapping(config, existing.id) },
    ...(mappingWarnings.length ? { warnings: mappingWarnings } : {}),
  });
});

// Delete a backend
app.delete('/api/backends/:id', (req, res) => {
  if (!config.backends?.directory) {
    return res.status(404).json({ error: 'No backends configured' });
  }
  const idx = config.backends.directory.findIndex(b => b.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Backend not found' });
  }
  const removed = config.backends.directory.splice(idx, 1)[0];
  saveConfig(config);
  backendQueues.delete(removed.id);
  backendStats.delete(removed.id);
  addLog('backends', `Removed backend: ${removed.name} (${removed.id})`);
  res.json({ success: true, removed });
});

// Test backend connectivity
// Fetch available models from a remote backend
app.get('/api/backends/:id/models', async (req, res) => {
  const backend = config.backends?.directory?.find(b => b.id === req.params.id);
  if (!backend) {
    return res.status(404).json({ error: 'Backend not found' });
  }

  const apiKey = backend.apiKeyEnvVar ? process.env[backend.apiKeyEnvVar] : null;
  const headers = {};
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  if (backend.extraHeaders) Object.assign(headers, backend.extraHeaders);
  const baseUrl = backend.url.replace(/\/+$/, '');

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const response = await fetch(`${baseUrl}/models`, { headers, signal: controller.signal });
    clearTimeout(timeout);
    if (!response.ok) {
      return res.json({ models: [], error: `Backend returned ${response.status}` });
    }
    const data = await response.json();
    const models = (data.data || data.models || []).map(m => typeof m === 'string' ? m : m.id || m.name || '').filter(Boolean);
    cacheRemoteModels(backend.id, models);   // feed the alias inventory for glob targets
    res.json({ models });
  } catch (err) {
    res.json({ models: [], error: err.message });
  }
});

// Test backend connectivity — fetches models list first, then sends a test chat request
// Probe a remote backend's /v1/models list — NO chat completion required.
// Independent of /test so the UI can populate the model-mapping dropdown
// before any mapping exists (escapes the chicken-and-egg where /test
// needed a model that picking a mapping needed this list to populate).
//
// Works for both saved and unsaved backends:
//   - body.url present  → probe that URL directly (new-backend form)
//   - else              → look up backend by params.id (saved backend)
// Body may also include { apiKeyEnvVar, extraHeaders } overrides.
async function probeBackendModels({ url, apiKeyEnvVar, extraHeaders }) {
  const apiKey = apiKeyEnvVar ? process.env[apiKeyEnvVar] : null;
  const baseUrl = String(url || '').replace(/\/+$/, '');
  const startTime = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const r = await fetch(`${baseUrl}/models`, {
      headers: {
        ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
        ...(extraHeaders || {})
      },
      signal: controller.signal
    });
    clearTimeout(timeout);
    const latencyMs = Date.now() - startTime;
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      return { success: false, status: r.status, latencyMs, remoteModels: [],
        error: `Backend returned HTTP ${r.status}: ${body.slice(0, 200)}` };
    }
    const data = await r.json();
    const remoteModels = (data.data || data.models || [])
      .map(m => (typeof m === 'string' ? m : m.id || m.name || ''))
      .filter(Boolean)
      .sort();
    // The windows are in this same payload. Dropping them is what leaves an alias
    // whose target lives on this backend permanently unable to state one.
    return { success: true, status: r.status, latencyMs, remoteModels, remoteWindows: remoteModelWindows(data) };
  } catch (err) {
    clearTimeout(timeout);
    return { success: false, status: 0, latencyMs: Date.now() - startTime, remoteModels: [],
      error: err.name === 'AbortError' ? 'Timeout fetching /v1/models (10s)' : err.message };
  }
}

// Existing backend by id — uses its stored URL unless body overrides.
app.post('/api/backends/:id/refresh-models', async (req, res) => {
  const backend = config.backends?.directory?.find(b => b.id === req.params.id);
  const url = req.body?.url || backend?.url;
  if (!url) return res.status(404).json({ error: 'Backend not found and no url in body' });
  const probe = await probeBackendModels({
    url,
    apiKeyEnvVar: req.body?.apiKeyEnvVar ?? backend?.apiKeyEnvVar,
    extraHeaders: req.body?.extraHeaders ?? backend?.extraHeaders
  });
  // Feed the alias inventory so glob targets on this backend can expand.
  if (probe.success && backend) cacheRemoteModels(backend.id, probe.remoteModels, probe.remoteWindows);
  res.json(probe);
});

// Unsaved backend — caller supplies the URL in the body.
app.post('/api/backends/refresh-models', async (req, res) => {
  if (!req.body?.url) return res.status(400).json({ error: 'Missing url' });
  res.json(await probeBackendModels(req.body));
});

/**
 * Choose the model name to probe when testing a backend's connectivity.
 *
 * `backend.modelMapping` is deprecated and no longer stored (it migrated into the global
 * alias table), so probing it always finds nothing and used to fall back to an arbitrary
 * first remote model — which can legitimately be refused by the backend (e.g. exclusive
 * DS4 mode rejecting a model it isn't currently serving), producing a false "backend
 * down" result. This instead synthesizes the backend's live alias mapping the same way
 * `GET /api/backends` does, preferring the `default-big` target since that is the alias
 * production routing depends on, then any other configured target, and only falls back
 * to an arbitrary remote model when the backend has no alias target at all.
 *
 * @param {{id: string}|null|undefined} backend the backend under test.
 * @param {object|null|undefined} cfg server config, read for the global alias table.
 * @param {string[]} remoteModels models the backend just reported to `/models` (used to
 *   expand a glob alias target, and as the last-resort fallback).
 * @returns {string} the model name to send, or '' when nothing is known to probe.
 */
function selectBackendTestModel(backend, cfg, remoteModels) {
  const mapping = synthesizeModelMapping(cfg, backend?.id);
  const ordered = [mapping[BIG_ALIAS], ...Object.values(mapping)];
  const seen = new Set();
  for (const pattern of ordered) {
    if (!pattern || pattern === '*' || seen.has(pattern)) continue;
    seen.add(pattern);
    const [concrete] = expandGlob(pattern, remoteModels);
    if (concrete) return concrete;
  }
  return remoteModels[0] || '';
}

app.post('/api/backends/:id/test', async (req, res) => {
  const backend = config.backends?.directory?.find(b => b.id === req.params.id);
  if (!backend) {
    return res.status(404).json({ error: 'Backend not found' });
  }

  const apiKey = backend.apiKeyEnvVar ? process.env[backend.apiKeyEnvVar] : null;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  if (backend.extraHeaders) Object.assign(headers, backend.extraHeaders);

  const baseUrl = backend.url.replace(/\/+$/, '');
  const startTime = Date.now();

  try {
    // Step 1: Fetch available models from the backend
    const modelsController = new AbortController();
    const modelsTimeout = setTimeout(() => modelsController.abort(), 10000);
    let remoteModels = [];
    try {
      const modelsRes = await fetch(`${baseUrl}/models`, {
        headers: { ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}), ...(backend.extraHeaders || {}) },
        signal: modelsController.signal
      });
      clearTimeout(modelsTimeout);
      if (modelsRes.ok) {
        const modelsData = await modelsRes.json();
        remoteModels = (modelsData.data || modelsData.models || []).map(m => typeof m === 'string' ? m : m.id || m.name || '').filter(Boolean);
        cacheRemoteModels(backend.id, remoteModels);   // feed the alias inventory for glob targets
      }
    } catch {
      clearTimeout(modelsTimeout);
    }

    // Step 2: Pick a test model. An explicit override in the request body always wins
    // (documented here, not silently ignored); otherwise prefer a configured alias
    // target for this backend, falling back to an arbitrary remote model only when the
    // backend has no alias target at all. See selectBackendTestModel() for why
    // `backend.modelMapping` itself is never consulted.
    const bodyTestModel = typeof req.body?.testModel === 'string' ? req.body.testModel.trim() : '';
    const testModel = bodyTestModel || selectBackendTestModel(backend, config, remoteModels);

    if (!testModel) {
      const duration = Date.now() - startTime;
      return res.json({
        success: false,
        status: 0,
        latencyMs: duration,
        remoteModels,
        error: 'No model available for testing. Configure a model mapping or ensure the backend has models loaded.',
        message: 'No model available for testing'
      });
    }

    // Step 3: Send a test chat completion. A cold DS4/large-model backend can take well
    // over a minute just to load before it answers even this 5-token probe (~25s measured
    // on Drakemore), so this reuses the same generous ceiling REMOTE_BACKEND_TIMEOUT_MS
    // gives every other remote backend call rather than a probe-specific short fuse.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REMOTE_BACKEND_TIMEOUT_MS);
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: testModel,
        messages: [{ role: 'user', content: 'Hello' }],
        max_tokens: 5,
        stream: false
      }),
      signal: controller.signal
    });
    clearTimeout(timeout);

    const duration = Date.now() - startTime;
    const body = await response.text();
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = null; }

    // A 503 exclusive_ds4_mode rejection proves the backend answered — it refused this
    // particular probe model because the box is pinned to its ds4 model, not because the
    // backend is down. Treat it as reachable/healthy rather than a failed test, so a
    // still-imperfect probe-model choice can't untest a live backend (T31078a98ec6a2).
    const isDs4ExclusiveRejection = response.status === 503 &&
      (parsed?.error?.type === DS4_EXCLUSIVE_ERROR || parsed?.error?.code === DS4_EXCLUSIVE_ERROR);

    if (response.ok || isDs4ExclusiveRejection) {
      // Mark backend as tested
      const idx = config.backends.directory.findIndex(b => b.id === backend.id);
      if (idx !== -1) {
        config.backends.directory[idx].tested = true;
        config.backends.directory[idx].lastTestTime = Date.now();
        saveConfig(config);
      }

      res.json({
        success: true,
        status: response.status,
        latencyMs: duration,
        model: parsed?.model || testModel,
        remoteModels,
        message: isDs4ExclusiveRejection
          ? `Backend reachable in ${duration}ms, but is in exclusive DS4 mode and refused '${testModel}'`
          : `Connected successfully in ${duration}ms (model: ${parsed?.model || testModel})`
      });
    } else {
      // Mark test as failed
      const idx = config.backends.directory.findIndex(b => b.id === backend.id);
      if (idx !== -1) {
        config.backends.directory[idx].tested = false;
        config.backends.directory[idx].lastTestTime = Date.now();
        saveConfig(config);
      }

      res.json({
        success: false,
        status: response.status,
        latencyMs: duration,
        remoteModels,
        error: body.slice(0, 500),
        message: `Backend returned ${response.status}`
      });
    }
  } catch (err) {
    const duration = Date.now() - startTime;

    // A timeout (our own AbortController firing) means "still loading" — the eventual
    // ds4-mode fix for T31078a98ec6a2 already proved a backend can legitimately take
    // ~25s+ to answer a cold probe. That is evidence of "slow or busy", not "unreachable",
    // so it must not flip a live backend out of routing the way a real connection failure
    // (DNS, ECONNREFUSED, TLS, etc.) should. Only the latter clears `tested`.
    const isTimeout = err?.name === 'AbortError';
    if (!isTimeout) {
      const idx = config.backends?.directory?.findIndex(b => b.id === backend.id);
      if (idx !== undefined && idx !== -1) {
        config.backends.directory[idx].tested = false;
        config.backends.directory[idx].lastTestTime = Date.now();
        saveConfig(config);
      }
    }

    res.json({
      success: false,
      status: 0,
      latencyMs: duration,
      error: err.message,
      message: isTimeout
        ? `Backend did not respond within ${REMOTE_BACKEND_TIMEOUT_MS}ms (still loading?); leaving previous tested state unchanged`
        : `Connection failed: ${err.message}`
    });
  }
});

// Get per-backend stats
app.get('/api/backends/stats', (req, res) => {
  const stats = {};
  for (const [id, s] of backendStats) {
    stats[id] = { ...s };
  }
  // Add local stats
  stats.local = {
    id: 'local',
    totalRequests: tokenStats.totalRequests,
    totalPromptTokens: tokenStats.totalPromptTokens,
    totalCompletionTokens: tokenStats.totalCompletionTokens,
    totalCostUsd: 0,
    avgTokPerSec: tokenStats.recentRequests.length > 0
      ? tokenStats.recentRequests.slice(-10).reduce((a, r) => a + (r.tokensPerSecond || 0), 0) / Math.min(10, tokenStats.recentRequests.length)
      : 0,
    queue: { active: llamaQueue.active, pending: llamaQueue.pending, concurrency: llamaQueue.concurrency }
  };
  res.json({ stats });
});

// Get/set routing policy
app.get('/api/backends/routing', (req, res) => {
  res.json({
    enabled: config.backends?.enabled || false,
    offloadPolicy: config.backends?.offloadPolicy || 'overflow',
    offloadThresholdQueueDepth: config.backends?.offloadThresholdQueueDepth ?? 2,
    offloadThresholdWaitMs: config.backends?.offloadThresholdWaitMs ?? 5000,
    offloadPercentage: config.backends?.offloadPercentage || 0,
    preferLocal: config.backends?.preferLocal !== false
  });
});

app.post('/api/backends/routing', (req, res) => {
  if (!config.backends) {
    config.backends = { enabled: false, offloadPolicy: 'overflow', offloadThresholdQueueDepth: 2, offloadThresholdWaitMs: 5000, offloadPercentage: 0, preferLocal: true, directory: [] };
  }

  const { enabled, offloadPolicy, offloadThresholdQueueDepth, offloadThresholdWaitMs, offloadPercentage, preferLocal } = req.body;

  if (enabled !== undefined) config.backends.enabled = Boolean(enabled);
  if (offloadPolicy !== undefined) {
    const validPolicies = ['overflow', 'threshold', 'percentage', 'manual'];
    if (!validPolicies.includes(offloadPolicy)) {
      return res.status(400).json({ error: `Invalid policy. Must be one of: ${validPolicies.join(', ')}` });
    }
    config.backends.offloadPolicy = offloadPolicy;
  }
  if (offloadThresholdQueueDepth !== undefined) {
    const v = parseInt(offloadThresholdQueueDepth);
    if (v >= 0 && v <= 100) config.backends.offloadThresholdQueueDepth = v;
  }
  if (offloadThresholdWaitMs !== undefined) {
    const v = parseInt(offloadThresholdWaitMs);
    if (v >= 0 && v <= 300000) config.backends.offloadThresholdWaitMs = v;
  }
  if (offloadPercentage !== undefined) {
    const v = parseInt(offloadPercentage);
    if (v >= 0 && v <= 100) config.backends.offloadPercentage = v;
  }
  if (preferLocal !== undefined) config.backends.preferLocal = Boolean(preferLocal);

  saveConfig(config);
  addLog('backends', `Routing policy updated: ${JSON.stringify(req.body)}`);
  res.json({ success: true, routing: config.backends });
});

// Get server status
app.get('/api/status', async (req, res) => {
  try {
    const llamaStatus = await fetchLlamaStatus();
    res.json({
      apiRunning: true,
      llamaRunning: llamaProcess !== null && !llamaProcess.killed,
      llamaHealthy: llamaStatus.healthy,
      llamaPort: LLAMA_PORT,
      modelsDir: MODELS_DIR,
      mode: currentMode,
      currentPreset: currentPreset ? config.presets[currentPreset] : null,
      modelResidency: currentModelResidencyStatus(),
      downloads: Object.fromEntries(
        Array.from(downloadProcesses.entries()).map(([id, info]) => [
          id,
          { progress: info.progress, status: info.status, error: info.error, gatedUrl: info.gatedUrl || null, needsHfToken: !!info.needsHfToken }
        ])
      ),
      queue: {
        concurrency: llamaQueue.concurrency,
        active: llamaQueue.active,
        pending: llamaQueue.pending,
        totalQueued: llamaQueue.queuedCount
      }
    });
  } catch (error) {
    res.json({
      apiRunning: true,
      llamaRunning: false,
      llamaHealthy: false,
      llamaPort: LLAMA_PORT,
      modelsDir: MODELS_DIR,
      mode: currentMode,
      currentPreset: currentPreset ? config.presets[currentPreset] : null,
      modelResidency: currentModelResidencyStatus(),
      error: error.message
    });
  }
});

async function fetchLlamaStatus() {
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/health`);
    return { healthy: response.ok };
  } catch {
    return { healthy: false };
  }
}

// Health check for the manager API itself — lightweight, suitable for load balancers
app.get('/health', async (req, res) => {
  const llamaRunning = llamaProcess !== null && !llamaProcess.killed;
  const llamaStatus = await fetchLlamaStatus();
  const memPercent = getSystemMemoryPercent();

  // An exclusive engine (DS4/Strata) serving with llama stopped is healthy, not 'down'.
  const status = managerHealthStatus({
    idle: idleShutdown, llamaRunning, llamaHealthy: llamaStatus.healthy,
    exclusiveStatus: activeExclusive()?.runtime()?.status,
  });
  const httpStatus = status === 'down' ? 503 : 200;

  res.status(httpStatus).json({
    status,
    uptime: process.uptime(),
    modelResidency: currentModelResidencyStatus(),
    llama: {
      running: llamaRunning,
      healthy: llamaStatus.healthy,
      mode: currentMode,
      preset: currentPreset || null
    },
    exclusive: activeExclusive() ? { engine: currentEngine, status: activeExclusive().runtime()?.status ?? null } : null,
    queue: {
      active: llamaQueue.active,
      pending: llamaQueue.pending,
      concurrency: llamaQueue.concurrency,
      totalQueued: llamaQueue.queuedCount
    },
    system: {
      memoryPercent: Math.round(memPercent * 10) / 10,
      watchdog: {
        threshold: MEM_WATCHDOG_THRESHOLD,
        cooldown: memWatchdogCooldown
      },
      idle: {
        shutdown: idleShutdown,
        timeoutMinutes: IDLE_SHUTDOWN_MINUTES,
        idleMinutes: lastUsedModelTime ? Math.round((Date.now() - lastUsedModelTime) / 60_000) : null
      }
    }
  });
});

// Local GPU health check — surfaces the Strix Halo /dev/kfd EINVAL state
// so the dashboard can alarm on it and operators can correlate sub-1
// tok/s requests with a broken local accelerator. Returns:
//   { healthy: boolean, kfd: 'ok'|'einval'|'unavailable', detail: string,
//     gpuBusyPercent: number|null, gpuVramUsedBytes: number|null }
app.get('/api/health/gpu', async (req, res) => {
  let kfd = 'unavailable';
  let detail = '';
  try {
    const { promisify } = await import('util');
    const fs = await import('fs');
    const openAsync = promisify(fs.open);
    const closeAsync = promisify(fs.close);
    const fd = await openAsync('/dev/kfd', 'r+');
    await closeAsync(fd);
    kfd = 'ok';
  } catch (e) {
    if (e && (e.code === 'EINVAL' || e.errno === -22)) {
      kfd = 'einval';
      detail = '/dev/kfd open returned EINVAL — KFD state wedged. ' +
               'If you blacklisted amdxdna recently, REBOOT is required ' +
               'for the iGPU to come back. See docs/GOTCHAS.md.';
    } else if (e && e.code === 'ENOENT') {
      kfd = 'unavailable';
      detail = '/dev/kfd not present (no AMD compute GPU on this host?)';
    } else {
      detail = `open /dev/kfd: ${e && (e.code || e.message)}`;
    }
  }

  let gpuBusyPercent = null;
  let gpuVramUsedBytes = null;
  try {
    const fs = await import('fs/promises');
    const dirs = (await fs.readdir('/sys/class/drm'))
      .filter(d => /^card\d+$/.test(d))
      .map(d => `/sys/class/drm/${d}/device`);
    for (const dir of dirs) {
      try {
        const vendor = (await fs.readFile(`${dir}/vendor`, 'utf8')).trim();
        if (vendor !== '0x1002') continue; // only AMD
        const busy = (await fs.readFile(`${dir}/gpu_busy_percent`, 'utf8')).trim();
        const used = (await fs.readFile(`${dir}/mem_info_vram_used`, 'utf8')).trim();
        gpuBusyPercent = parseInt(busy, 10);
        gpuVramUsedBytes = parseInt(used, 10);
        break;
      } catch { /* keep looking */ }
    }
  } catch { /* fall through, leave nulls */ }

  const healthy = kfd === 'ok';
  res.status(healthy ? 200 : 503).json({
    healthy, kfd, detail,
    gpuBusyPercent, gpuVramUsedBytes
  });
});

// Proxy llama.cpp backend /health — returns raw llama-server health status
app.get('/api/v1/health', async (req, res) => {
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/health`, {
      signal: AbortSignal.timeout(5000)
    });
    const data = await response.json().catch(() => null);
    res.status(response.status).json(data || { status: response.ok ? 'ok' : 'error' });
  } catch (err) {
    res.status(503).json({ status: 'unavailable', error: err.message });
  }
});

// Flush the request queue — reject all pending requests
app.post('/api/queue/flush', (req, res) => {
  const flushed = llamaQueue.flush();
  const msg = `Queue flushed: ${flushed} pending request(s) cancelled`;
  console.log(`[queue] ${msg}`);
  addLog('system', msg);
  res.json({ flushed });
});

// List all queue items (active + pending) with metadata
app.get('/api/queue', (req, res) => {
  const detail = req.query.detail === 'full';

  // Resolve backend id -> name for display
  const backendDir = config?.backends?.directory || [];
  const backendNameMap = {};
  for (const b of backendDir) backendNameMap[b.id] = b.name || b.id;

  // Build a set of activeRequest IDs that currently hold a local llamaQueue slot
  // (i.e. actually streaming from llama-cpp). Anything else marked as backend=local
  // is sitting in the JS queue waiting on acquire() — display it as pending so the
  // UI doesn't claim 7 requests are simultaneously hitting the GPU when only 1 is.
  const localSlotHolders = new Set();
  for (const item of llamaQueue.activeItems.values()) {
    if (item.activeReqId != null) localSlotHolders.add(item.activeReqId);
  }
  // Same idea for the local ds4-server engine: it also serializes to one
  // concurrent generation (via ds4Queue), so only requests actually holding
  // that slot are "active" — the rest are queued behind it, not simultaneously
  // running. See activeRequestHoldsSlot for why plain isOffloaded is wrong here.
  const ds4SlotHolders = new Set();
  for (const item of ds4Queue.activeItems.values()) {
    if (item.activeReqId != null) ds4SlotHolders.add(item.activeReqId);
  }

  // Items from the activeRequests map (covers both local and remote). For local
  // requests we split into actively-streaming (holds a slot) vs queued (doesn't).
  const activeItems = [];
  const pendingFromActive = [];
  for (const ar of activeRequests.values()) {
    const backendId = ar.backend || 'local';
    const isOffloaded = backendId !== 'local';
    const holdsSlot = activeRequestHoldsSlot(ar, ar.id, localSlotHolders, ds4SlotHolders);
    const status = holdsSlot ? 'active' : 'pending';
    const backendName = isOffloaded
      ? (backendNameMap[backendId] || backendId)
      : (holdsSlot ? 'local' : 'local (queued)');
    const result = {
      id: ar.id,
      model: ar.model || 'unknown',
      endpoint: ar.endpoint || '',
      enqueuedAt: ar.startTime,
      startedAt: holdsSlot ? ar.startTime : null,
      status,
      elapsed: Date.now() - ar.startTime,
      userMessage: detail ? (ar.userMessage || '') : ((ar.userMessage || '').slice(0, 200)),
      // Not a liveness signal: entry.tokens is only ever incremented inside the
      // SSE delta-parsing loop (updateActiveRequest), so a non-streaming
      // request legitimately reports 0 here for its entire lifetime even while
      // the engine is actively decoding.
      tokens: ar.tokens || 0,
      activeRequestId: ar.id,
      backend: backendId,
      backendName,
      offloaded: isOffloaded,
      // Echo the id our upstream router forwarded (null for a request a client
      // sent us directly). That router polls this endpoint to tell "queued
      // behind another request" from "wedged" before it gives up on us — see
      // downstream-wait.js.
      relayRequestId: ar.relayRequestId || null
    };
    if (detail) {
      result.responseText = ar.responseText || '';
      result.startTime = ar.startTime;
      result.fullContext = ar.fullContext || [];
    }
    // Pre-tokenization visibility: show how many tokens we computed in the
    // background while the request was queued/processing.
    if (ar.preTokenized != null) {
      result.preTokenized = ar.preTokenized;
      result.preTokenizedAt = ar.preTokenizedAt;
    } else {
      result.preTokenized = null;
    }
    // Two timing fields: total = since proxy entered the handler (includes
    // queue wait); active = since the local queue slot was acquired (true
    // time in llama.cpp's hands). For remote-routed requests, both are equal.
    result.totalElapsed = result.elapsed;
    if (ar.slotAcquiredAt) {
      result.activeElapsed = Date.now() - ar.slotAcquiredAt;
    } else if (isOffloaded && holdsSlot) {
      // Routing to another box has no separate "slot acquire" step on our side;
      // the total elapsed is also the active elapsed. A ds4 request that has NOT
      // been granted the local generation slot yet is excluded by holdsSlot: it
      // is waiting, not generating, and reporting its queue wait as active time
      // is exactly what let a queued request look like a stalled one.
      result.activeElapsed = result.elapsed;
    } else {
      result.activeElapsed = null;
    }
    // Proof-of-life: latest upstream slot probe (only present for local
    // chat/completions while in flight). Tells the UI whether llama.cpp is
    // currently prompt-processing or decoding.
    if (ar.upstreamProbe) {
      result.upstreamProbe = ar.upstreamProbe;
    }
    if (holdsSlot) activeItems.push(result);
    else pendingFromActive.push(result);
  }

  // Surface "invisible" local slot holders: llamaQueue items that hold the slot
  // but don't have a matching entry in activeRequests. These are completions /
  // responses / messages handlers which don't call startActiveRequest, so without
  // this they'd hold the slot silently and pending requests would look mysteriously
  // stuck. Show them as active rows with a synthetic id so the user can see what's
  // actually running on the local backend.
  const trackedActiveReqIds = new Set([...activeRequests.keys()]);
  for (const item of llamaQueue.activeItems.values()) {
    if (item.activeReqId != null && trackedActiveReqIds.has(item.activeReqId)) continue;
    const start = item.startedAt || item.enqueuedAt;
    activeItems.push({
      id: `slot${item.id}`,
      queueItemId: item.id,
      model: item.model || 'unknown',
      endpoint: item.endpoint || '',
      enqueuedAt: start,
      startedAt: start,
      status: 'active',
      elapsed: Date.now() - start,
      userMessage: '',
      tokens: 0,
      activeRequestId: null,
      backend: 'local',
      backendName: `local (${item.endpoint || 'untracked'})`,
      offloaded: false
    });
  }

  // Pending requests from the local queue (waiting for a slot). Skip any whose
  // activeReqId is already represented via pendingFromActive (chat/completions
  // path); keep only those that lack an activeRequest entry (e.g. completions,
  // responses, messages handlers that don't call startActiveRequest).
  // Build a position lookup so each pending row can display "you are #N in line".
  const positionByActiveReqId = new Map();
  const positionByQueueItemId = new Map();
  llamaQueue.queue.forEach((item, idx) => {
    if (item.activeReqId != null) positionByActiveReqId.set(item.activeReqId, idx);
    positionByQueueItemId.set(item.id, idx);
  });
  // Same lookup for the ds4 lane — a ds4 request that doesn't hold the slot is
  // waiting in ds4Queue, not llamaQueue, so its position must come from there.
  const ds4PositionByActiveReqId = new Map();
  ds4Queue.queue.forEach((item, idx) => {
    if (item.activeReqId != null) ds4PositionByActiveReqId.set(item.activeReqId, idx);
  });
  // Annotate pendingFromActive with their queue position (1-based for display).
  for (const p of pendingFromActive) {
    const inDs4Lane = isExclusiveEngine(p.backend); // ds4 and strata share the one exclusive lane
    const idx = (inDs4Lane ? ds4PositionByActiveReqId : positionByActiveReqId).get(p.activeRequestId);
    if (idx != null) p.queuePosition = idx + 1;
    p.queueLength = (inDs4Lane ? ds4Queue.queue : llamaQueue.queue).length;
  }
  const seenActiveReqIds = new Set(pendingFromActive.map(p => p.activeRequestId));
  const pendingItems = [
    ...pendingFromActive,
    ...llamaQueue.queue
      .filter(item => item.activeReqId == null || !seenActiveReqIds.has(item.activeReqId))
      .map(item => ({
        // Prefix the id so it can't collide with an activeRequest id; the cancel
        // endpoint parses the numeric portion off (see DELETE /api/queue/:id below).
        id: `q${item.id}`,
        queueItemId: item.id,
        model: item.model || 'unknown',
        endpoint: item.endpoint || '',
        enqueuedAt: item.enqueuedAt,
        startedAt: null,
        status: 'pending',
        elapsed: Date.now() - item.enqueuedAt,
        userMessage: '',
        tokens: 0,
        activeRequestId: null,
        backend: 'local',
        backendName: 'local (queued)',
        offloaded: false,
        queuePosition: (positionByQueueItemId.get(item.id) ?? 0) + 1,
        queueLength: llamaQueue.queue.length
      }))
  ];
  // Sort pending items by queue position so the display order matches FIFO order.
  pendingItems.sort((a, b) => (a.queuePosition ?? 1e9) - (b.queuePosition ?? 1e9));

  // Pending requests from remote backend queues
  const remotePendingItems = [];
  for (const [backendId, queue] of backendQueues) {
    const name = backendNameMap[backendId] || backendId;
    for (const item of queue.queue) {
      remotePendingItems.push({
        id: item.id,
        model: item.model || 'unknown',
        endpoint: item.endpoint || '',
        enqueuedAt: item.enqueuedAt,
        startedAt: null,
        status: 'pending',
        elapsed: Date.now() - item.enqueuedAt,
        userMessage: '',
        tokens: 0,
        activeRequestId: null,
        backend: backendId,
        backendName: `${name} (queued)`,
        offloaded: true
      });
    }
  }

  res.json({
    items: [...activeItems, ...pendingItems, ...remotePendingItems],
    concurrency: llamaQueue.concurrency,
    totalQueued: llamaQueue.queuedCount
  });
});

// Cancel a specific pending queue item
app.delete('/api/queue/:id', (req, res) => {
  const id = parseQueueItemId(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Invalid queue item ID' });
  const cancelled = llamaQueue.cancel(id);
  if (cancelled) {
    const msg = `Queue item ${id} cancelled`;
    console.log(`[queue] ${msg}`);
    addLog('system', msg);
    res.json({ cancelled: true, id });
  } else {
    res.status(404).json({ error: 'Queue item not found or already active (only pending items can be cancelled)' });
  }
});

// Kill an active (processing) request by its activeRequest ID
app.delete('/api/queue/active/:id', (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid request ID' });
  const entry = activeRequests.get(id);
  if (!entry) return res.status(404).json({ error: 'Active request not found' });
  if (entry.abortController) {
    entry.abortController.abort();
    const msg = `Active request ${id} (model: ${entry.model}) killed`;
    console.log(`[queue] ${msg}`);
    addLog('system', msg);
    endActiveRequest(id, { status: 'cancelled' });
    res.json({ killed: true, id });
  } else {
    res.status(400).json({ error: 'Request cannot be aborted (no abort controller)' });
  }
});

// SSE stream for watching an active request's live output
app.get('/api/queue/watch/:id', (req, res) => {
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ error: 'Invalid request ID' });

  const entry = activeRequests.get(id);
  if (!entry) return res.status(404).json({ error: 'Active request not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering

  // Send initial state with full context
  const { abortController: _ac, ...safeEntry } = entry;
  res.write(`data: ${JSON.stringify({ event: 'init', ...safeEntry })}\n\n`);

  // Stream updates
  const onUpdate = (data) => {
    res.write(`data: ${JSON.stringify({ event: 'update', ...data })}\n\n`);
  };
  const onEnd = (data) => {
    res.write(`data: ${JSON.stringify({ event: 'end', ...data })}\n\n`);
    cleanup();
  };

  activeRequestEvents.on(`update:${id}`, onUpdate);
  activeRequestEvents.on(`end:${id}`, onEnd);

  const cleanup = () => {
    activeRequestEvents.off(`update:${id}`, onUpdate);
    activeRequestEvents.off(`end:${id}`, onEnd);
    res.end();
  };

  req.on('close', cleanup);
});

// Get model aliases
app.get('/api/models/aliases', (req, res) => {
  res.json({ aliases: config.modelAliases || {} });
});

// Set a model alias
app.put('/api/models/aliases/:modelName(*)', (req, res) => {
  const modelName = req.params.modelName;
  const { alias } = req.body;

  if (!config.modelAliases) {
    config.modelAliases = {};
  }

  if (alias === null || alias === '') {
    // Remove alias
    delete config.modelAliases[modelName];
  } else {
    // Set alias
    config.modelAliases[modelName] = alias;
  }

  saveConfig(config);
  res.json({ success: true, aliases: config.modelAliases });
});

// Delete a model alias
app.delete('/api/models/aliases/:modelName(*)', (req, res) => {
  const modelName = req.params.modelName;

  if (config.modelAliases && config.modelAliases[modelName]) {
    delete config.modelAliases[modelName];
    saveConfig(config);
  }

  res.json({ success: true, aliases: config.modelAliases || {} });
});

// This machine's hardware profile. The duo config panel reads it to decide what to
// render: where `hasNvidia` is false the GPU-acceleration controls are omitted entirely
// rather than shown disabled, and `threads` supplies the physical-core default so the UI
// never hardcodes a number that is only right on one box.
app.get('/api/hardware-profile', (req, res) => {
  try {
    const profile = resolveHardwareProfile();
    const duo = duoWeightPaths();
    res.json({
      ...profile,
      duo: {
        plannerPresent: duo.plannerExists,
        workerPresent: duo.workerExists,
        available: duo.plannerExists && duo.workerExists,
        chainId: DUO_CHAIN_ID,
        plannerId: DUO_PLANNER_ID,
        workerId: DUO_WORKER_ID,
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get models from llama-server (loaded/available)
app.get('/api/models', async (req, res) => {
  try {
    // Get models from llama-server
    let serverModels = [];
    // When ds4 is the active engine, llama-server is stopped — the served model is
    // the ds4 preset's model, not llama's /models shape.
    const ds4List = ds4ModelsList(config, { currentEngine, currentPreset, created: Math.floor(Date.now() / 1000) });
    if (ds4List) {
      serverModels = ds4List;
    } else {
      try {
        const response = await fetch(`http://localhost:${LLAMA_PORT}/models`);
        if (response.ok) {
          const data = await response.json();
          serverModels = data.data || data || [];
        }
      } catch {
        // Server not running, that's ok
      }
    }

    // Get local models from filesystem
    const localModels = scanLocalModels();
    const duoWeights = duoWeightPaths();
    serverModels = serverModels.filter((model) => qwen38FlashNextCatalogEntryAvailable({
      modelId: model.id,
      incomplete: model.incomplete || localModels.some((local) => local.incomplete && (
        normalizeModelKey(local.name) === normalizeModelKey(model.id)
        || normalizeModelKey(local.firstPartName) === normalizeModelKey(model.id)
      )),
      plannerExists: duoWeights.plannerExists,
    }));

    // Duo is a workflow across two resident models, not a file, so it is not something
    // scanLocalModels() can find. Offer it only when both halves are downloaded.
    const duoEntry = duoChainModelEntry(duoWeights);
    if (duoEntry) localModels.unshift(duoEntry);

    res.json({
      serverModels,
      localModels,
      modelsDir: MODELS_DIR,
      lastUsedModel,
      lastUsedModelTime
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Return every GGUF path represented by one exact local-model inventory row.
 * Split paths are reconstructed from the scanner's declared part count;
 * regular models contain only their one scanned path.
 *
 * @param {Object} model Exact entry returned by {@link scanLocalModels}.
 * @returns {string[]} Existing GGUF paths owned by that model entry.
 */
function localModelFiles(model) {
  if (!model?.isSplit) return model?.path ? [model.path] : [];
  const match = model.path?.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
  if (!match) return model.path ? [model.path] : [];
  const total = Number(model.partCount) || Number(match[3]);
  return Array.from({ length: total }, (_unused, index) =>
    `${match[1]}-${String(index + 1).padStart(5, '0')}-of-${match[3]}.gguf`
  ).filter(path => existsSync(path));
}

/**
 * Verify a scanned model path remains strictly inside the configured model
 * directory. This is defense in depth: callers also resolve only exact names
 * returned by the inventory scanner.
 *
 * @param {string} path Candidate file path.
 * @returns {boolean} True only for a descendant of MODELS_DIR.
 */
function isManagedModelPath(path) {
  const child = relative(resolve(MODELS_DIR), resolve(path));
  return child.length > 0 && !child.startsWith('..') && !isAbsolute(child);
}

// Delete exactly one installed model selected from the filesystem inventory.
// Loaded and desired-resident models are protected so removal never races an
// engine or violates the configured residency contract.
app.delete('/api/models/:model(*)', async (req, res) => {
  const modelName = req.params.model;
  if (!modelName || modelName.startsWith('/') || modelName.split('/').includes('..')) {
    return res.status(400).json({ error: 'Invalid installed model name' });
  }

  const installed = scanLocalModels().find(model => model.name === modelName);
  if (!installed) return res.status(404).json({ error: `Installed model not found: ${modelName}` });

  await refreshLoadedModelsSnapshot();
  const protectedIds = new Set([
    modelName,
    installed.name,
    installed.firstPartName,
    basename(installed.path || ''),
  ].filter(Boolean));
  const isLoaded = loadedModelsSnapshot.some(model => protectedIds.has(model.id))
    || [...activeRequests.values()].some(request => protectedIds.has(request.model));
  const isDesired = desiredResidentModels().some(model => protectedIds.has(model));
  if (isLoaded || isDesired) {
    return res.status(409).json({
      error: `Model is ${isDesired ? 'desired-resident' : 'loaded'}; unload it and remove residency before deletion`,
      model: modelName,
    });
  }

  const files = localModelFiles(installed);
  if (files.length === 0 || files.some(path => !isManagedModelPath(path))) {
    return res.status(400).json({ error: 'Installed model resolved outside the managed model directory' });
  }

  try {
    const bytes = files.reduce((total, path) => total + statSync(path).size, 0);
    for (const path of files) unlinkSync(path);
    localModelNamesCache = { names: localModelNamesCache.names.filter(name => name !== modelName), at: 0 };
    addLog('models', `Deleted installed model: ${modelName} (${files.length} file${files.length === 1 ? '' : 's'})`);
    return res.json({
      success: true,
      model: modelName,
      deletedFiles: files.map(path => relative(resolve(MODELS_DIR), resolve(path))),
      deletedBytes: bytes,
    });
  } catch (error) {
    console.error(`[models/delete] ${modelName}: ${error.message}`);
    return res.status(500).json({ error: `Failed to delete installed model: ${error.message}` });
  }
});

/** Return current desired-model residency readiness from the last router snapshot. */
function currentModelResidencyStatus() {
  return modelResidencyStatus({
    desiredModels: desiredResidentModels(),
    loadedModels: loadedModelsSnapshot,
  });
}

// Desired exact-model residency configuration and readiness.
app.get('/api/models/residency', async (req, res) => {
  await refreshLoadedModelsSnapshot();
  res.json(currentModelResidencyStatus());
});

app.get('/api/models/residency/ready', async (req, res) => {
  await refreshLoadedModelsSnapshot();
  const status = currentModelResidencyStatus();
  res.status(status.ready ? 200 : 503).json(status);
});

app.put('/api/models/residency', (req, res) => {
  let desiredModels;
  try {
    desiredModels = normalizeDesiredModels(req.body?.models, {
      modelsMax: config.modelsMax || 2,
    });
  } catch (error) {
    return res.status(400).json({
      error: {
        message: error.message,
        type: 'invalid_request_error',
        code: 'INVALID_MODEL_RESIDENCY',
      },
    });
  }

  config.modelResidency = { desiredModels };
  saveConfig(config);
  addLog('models', `Desired model residency updated: ${desiredModels.join(', ') || '(none)'}`);
  if (desiredModels.length > 0) {
    restoreDesiredResidentModels().catch((error) => {
      console.error(`[residency] Restore failed: ${error.message}`);
    });
  }
  return res.status(202).json(currentModelResidencyStatus());
});

// Load a model in llama-server (router mode)
// In router mode, models are loaded on-demand when chat completions are requested.
// This endpoint pre-loads a model by making a minimal completion request.
app.post('/api/models/load', async (req, res) => {
  const { model } = req.body;

  if (!model) {
    return res.status(400).json({ error: 'Missing model parameter' });
  }

  const residency = modelResidencyDecision({
    requestedModel: model,
    desiredModels: desiredResidentModels(),
    loadedModels: loadedModelsSnapshot,
    modelsMax: config.modelsMax || 2,
    hasViableRemote: false,
  });
  if (residency.action === 'reject') {
    return sendBlockedResidency(res, blockedResidencyRouting(residency));
  }

  // Resolve model name to full path to verify it exists
  const modelPath = join(MODELS_DIR, model);
  console.log(`[models/load] Attempting to load model: ${model}`);
  console.log(`[models/load] Full path: ${modelPath}`);
  addLog('models', `Loading model: ${model} (${modelPath})`);

  // Verify model exists
  if (!existsSync(modelPath)) {
    console.error(`[models/load] Model file not found: ${modelPath}`);
    addLog('models', `Model file not found: ${modelPath}`);
    return res.status(404).json({ error: `Model file not found: ${model}` });
  }

  try {
    await acquireLocalSlot(req, res, {
      model,
      endpoint: 'models/load',
    });
    await ensureModelServed(model, { requireKnownSize: true });

    // In router mode, trigger model loading by making a minimal completion request
    // llama.cpp will load the model on-demand
    const response = await fetch(`http://localhost:${LLAMA_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1
      })
    });

    if (!response.ok) {
      const error = await response.text();
      console.error(`[models/load] llama.cpp error (${response.status}): ${error}`);
      addLog('models', `Failed to load model: ${error}`);
      return res.status(response.status).json({ error: `Failed to load model: ${error}` });
    }

    // Consume the response
    await response.text();
    await refreshLoadedModelsSnapshot();

    console.log(`[models/load] Model loaded successfully: ${model}`);
    addLog('models', `Model loaded: ${model}`);
    res.json({ success: true, model });
  } catch (error) {
    console.error(`[models/load] Error: ${error.message}`);
    addLog('models', `Error loading model: ${error.message}`);
    res.status(error.statusCode || 500).json({
      error: {
        message: error.message,
        type: 'model_load_error',
        code: error.code || 'MODEL_LOAD_FAILED',
      },
    });
  }
});

// Unload a model from llama-server (router mode)
// In router mode, models are automatically unloaded when new models need to be loaded
// and the max model limit is reached. This endpoint attempts to use the unload API
// if available, otherwise returns a message about automatic unloading.
app.post('/api/models/unload', async (req, res) => {
  const { model } = req.body;

  if (!model) {
    return res.status(400).json({ error: 'Missing model parameter' });
  }

  const mutation = residencyMutationDecision({
    removedModels: [model],
    desiredModels: desiredResidentModels(),
  });
  if (!mutation.allowed) {
    return sendBlockedResidency(res, blockedResidencyRouting({
      protectedModel: mutation.protectedModel,
    }));
  }

  console.log(`[models/unload] Attempting to unload model: ${model}`);
  addLog('models', `Unloading model: ${model}`);

  try {
    // Try the unload endpoint (may not exist in router mode)
    const response = await fetch(`http://localhost:${LLAMA_PORT}/models/unload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model })
    });

    if (response.ok) {
      const data = await response.json();
      await refreshLoadedModelsSnapshot();
      console.log(`[models/unload] Model unloaded successfully: ${model}`);
      addLog('models', `Model unloaded: ${model}`);
      res.json({ success: true, ...data });
    } else if (response.status === 404) {
      // Endpoint doesn't exist in router mode - this is expected
      console.log(`[models/unload] Unload endpoint not available (router mode). Model will be unloaded automatically when needed.`);
      res.json({
        success: true,
        message: 'In router mode, models are automatically unloaded when new models need to be loaded. The model will be unloaded when the slot is needed.'
      });
    } else {
      const error = await response.text();
      console.error(`[models/unload] Error: ${error}`);
      return res.status(response.status).json({ error });
    }
  } catch (error) {
    console.error(`[models/unload] Error: ${error.message}`);
    res.status(500).json({ error: error.message });
  }
});

// Get available presets
app.get('/api/presets', (req, res) => {
  const presets = config.presets || {};
  res.json({
    presets: Object.values(presets),
    currentPreset: currentPreset,
    mode: currentMode
  });
});

// Create a preset
app.post('/api/presets', (req, res) => {
  const { id, name, description, modelPath, hfRepo, context, config: presetConfig } = req.body;

  // ── strata engine preset ───────────────────────────────────────────────────
  // Handled BEFORE the required-field check below: a strata preset carries a
  // tokenizer + argv instead of modelPath/hfRepo, so that check would reject it.
  if (String(req.body.engine || '').toLowerCase() === ENGINE_TYPES.STRATA) {
    if (!id || !name) return res.status(400).json({ error: 'Missing required fields: id and name' });
    if (config.presets && config.presets[id]) {
      return res.status(409).json({ error: `Preset with ID '${id}' already exists. Use PUT to update or choose a different ID.` });
    }
    const strataCheck = validatePresetEngineFields(req.body);
    if (!strataCheck.ok) return res.status(400).json({ error: strataCheck.error });
    const preset = {
      id,
      name,
      engine: ENGINE_TYPES.STRATA,
      description: description || `Preset for ${name}`,
      context: strataCheck.context,
      strata: strataCheck.strata,
    };
    if (!config.presets) config.presets = {};
    config.presets[id] = preset;
    saveConfig(config);
    console.log(`[presets] Created strata preset: ${id}`);
    addLog('presets', `Created strata preset: ${name}`);
    return res.json({ success: true, preset });
  }

  // Either modelPath or hfRepo must be provided
  if (!id || !name || (!modelPath && !hfRepo)) {
    return res.status(400).json({ error: 'Missing required fields: id, name, and either modelPath or hfRepo' });
  }

  // Check if preset ID already exists
  if (config.presets && config.presets[id]) {
    return res.status(409).json({ error: `Preset with ID '${id}' already exists. Use PUT to update or choose a different ID.` });
  }

  // Validate the engine field (+ ds4-specific fields). Defaults to 'llama'.
  const engineCheck = validatePresetEngineFields(req.body);
  if (!engineCheck.ok) {
    return res.status(400).json({ error: engineCheck.error });
  }

  // ── ds4 engine preset ──────────────────────────────────────────────────────
  // ds4 models live under the dedicated ds4 ggufDir (NEVER ~/models). Store the
  // absolute path + ds4 launch knobs under config so the ds4 supervisor can run it.
  if (engineCheck.engine === ENGINE_TYPES.DS4) {
    const ds4 = resolveDs4Config(config, RUNTIME_ENV);
    const d = engineCheck.ds4;
    const ds4ModelPath = d.modelPath.startsWith('/') ? d.modelPath : `${ds4.ggufDir}/${d.modelPath}`;
    if (!existsSync(ds4ModelPath)) {
      return res.status(404).json({ error: `ds4 model file not found: ${ds4ModelPath}` });
    }
    const preset = {
      id,
      name,
      engine: ENGINE_TYPES.DS4,
      description: description || `Preset for ${name}`,
      modelPath: ds4ModelPath,
      hfRepo: null,
      context: d.context ?? (context || 0),
      config: {
        power: d.power,
        kvDiskDir: d.kvDiskDir,
        kvDiskSpaceMb: d.kvDiskSpaceMb,
        extraSwitches: d.extraSwitches || '--rocm --cors',
        // Adaptive activation knobs (see ds4-adaptive.js); undefined → config.ds4 defaults.
        minContext: d.minContext,
        ssdStreaming: d.ssdStreaming,
        ssdStreamingCacheExperts: d.ssdStreamingCacheExperts,
        adaptiveContext: d.adaptiveContext
      }
    };
    if (!config.presets) config.presets = {};
    config.presets[id] = preset;
    saveConfig(config);
    console.log(`[presets] Created ds4 preset: ${id} for model ${ds4ModelPath}`);
    addLog('presets', `Created ds4 preset: ${name}`);
    return res.json({ success: true, preset });
  }

  let fullModelPath = null;

  // If using local file path, validate it exists
  // When hfRepo is provided, we prioritize that and ignore modelPath
  if (modelPath && !hfRepo) {
    fullModelPath = modelPath.startsWith('/') ? modelPath : join(MODELS_DIR, modelPath);
    if (!existsSync(fullModelPath)) {
      return res.status(404).json({ error: `Model file not found: ${modelPath}` });
    }
  }

  // Create the preset
  // Note: When hfRepo is provided, modelPath is intentionally set to null
  // as the model will be downloaded from Hugging Face
  const preset = {
    id,
    name,
    engine: ENGINE_TYPES.LLAMA,
    description: description || `Preset for ${name}`,
    modelPath: fullModelPath,
    hfRepo: hfRepo || null, // e.g., "unsloth/Qwen3-Coder-Next-GGUF:Q5_K_M"
    context: context || 0,
    config: {
      chatTemplateKwargs: presetConfig?.chatTemplateKwargs || '',
      reasoningFormat: presetConfig?.reasoningFormat || '',
      temp: presetConfig?.temp ?? 0.7,
      topP: presetConfig?.topP ?? 1.0,
      topK: presetConfig?.topK ?? 20,
      minP: presetConfig?.minP ?? 0,
      extraSwitches: presetConfig?.extraSwitches || '--jinja'
    }
  };

  // Save to config
  if (!config.presets) {
    config.presets = {};
  }
  config.presets[id] = preset;
  saveConfig(config);

  const modelInfo = hfRepo || modelPath;
  console.log(`[presets] Created preset: ${id} for model ${modelInfo}`);
  addLog('presets', `Created preset: ${name}`);

  res.json({ success: true, preset });
});

// Update a preset
app.put('/api/presets/:presetId', (req, res) => {
  const { presetId } = req.params;
  const updates = req.body;

  if (!config.presets || !config.presets[presetId]) {
    return res.status(404).json({ error: `Preset '${presetId}' not found` });
  }

  // If the engine field is being set/changed, validate it (+ ds4 fields). Merge
  // the effective body so a ds4-field-only update still validates against the
  // stored engine.
  if ('engine' in updates || presetEngine(config.presets[presetId]) !== ENGINE_TYPES.LLAMA) {
    const merged = { ...config.presets[presetId], ...updates };
    const engineCheck = validatePresetEngineFields(merged);
    if (!engineCheck.ok) {
      return res.status(400).json({ error: engineCheck.error });
    }
  }

  // Update the preset
  config.presets[presetId] = {
    ...config.presets[presetId],
    ...updates,
    id: presetId // Preserve ID
  };
  saveConfig(config);

  console.log(`[presets] Updated preset: ${presetId}`);
  res.json({ success: true, preset: config.presets[presetId] });
});

// Delete a preset
app.delete('/api/presets/:presetId', (req, res) => {
  const { presetId } = req.params;

  if (!config.presets || !config.presets[presetId]) {
    return res.status(404).json({ error: `Preset '${presetId}' not found` });
  }

  // Prevent deletion of currently active preset
  if (currentPreset === presetId) {
    return res.status(400).json({ error: `Cannot delete preset '${presetId}' while it is active. Switch to router mode or another preset first.` });
  }

  delete config.presets[presetId];
  saveConfig(config);

  console.log(`[presets] Deleted preset: ${presetId}`);
  res.json({ success: true });
});

// Helper to stop llama server
// Tracks consecutive container-exec (distrobox/podman) timeouts. Once the podman
// layer is wedged, issuing more `distrobox enter` kills just piles up D-state
// processes INSIDE the container (under conmon) — group-killing the host-side
// client can't reap them, and that accumulation is what locked the host. So after
// a couple of timeouts we stop issuing container execs entirely and rely on the
// host-side kills, which reach the container's processes anyway (distrobox shares
// the host PID namespace) and free the port (host networking). Reset on success.
let containerExecWedged = 0;
const CONTAINER_EXEC_WEDGED_LIMIT = 2;

// Robust host-PID engine kill (see engine-kill.js). A host `kill -9` reaches the
// container's llama-server/ds4-server workers (distrobox shares the host PID
// namespace) WITHOUT a container exec that can wedge in D-state under load, so this
// is the PRIMARY reclaim path; the in-container pkill is only a secondary fallback.
// The wait window is long enough to actually see a 60GB model unmap rather than
// "timing out and giving up" while it is still resident.
const ENGINE_KILL_TIMEOUT_MS = parseInt(process.env.ENGINE_KILL_TIMEOUT_MS) || 20_000;
const ENGINE_KILL_INTERVAL_MS = parseInt(process.env.ENGINE_KILL_INTERVAL_MS) || 250;

/** Snapshot the host /proc table as [{pid, comm}] rows (distrobox procs are host-visible). */
function hostEngineProcTable() {
  const rows = [];
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let comm;
      try { comm = readFileSync(`/proc/${pid}/comm`, 'utf-8').trim(); } catch { continue; }
      rows.push({ pid: Number(pid), comm });
    }
  } catch {}
  return rows;
}

/** Host PIDs currently resident for an engine comm (exact match; never cross-engine). */
function residentEnginePids(comm) {
  return enginePids(hostEngineProcTable(), comm);
}

/**
 * Robustly reclaim an engine ('llama-server' | 'ds4-server') by host PID: SIGKILL the
 * matching pids and poll /proc until they are gone (bounded). Returns { ok, remainingPids }
 * — ok:false means a pid persisted (likely D-state / wedged GPU), so the caller must NOT
 * stack a second engine on top of it.
 */
async function killEnginePidsRobust(comm, { timeoutMs = ENGINE_KILL_TIMEOUT_MS } = {}) {
  return killEngineByComm({
    comm,
    readProcTable: hostEngineProcTable,
    kill: (pid, sig) => process.kill(pid, sig),
    timeoutMs,
    intervalMs: ENGINE_KILL_INTERVAL_MS,
    log: (m) => console.log(m),
  });
}

/**
 * Run a kill command with a hard timeout. On timeout the spawned process GROUP is
 * SIGKILLed so a hung exec is never leaked. Container execs that time out bump the
 * wedge counter; a clean exit resets it.
 * @returns {Promise<'exit'|'error'|'timeout'>}
 */
function runKillCommand({ label, command, useContainer, timeoutMs = 4000 }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status) => { if (!settled) { settled = true; resolve(status); } };
    let child;
    try {
      child = useContainer
        ? spawn('/usr/local/bin/distrobox', ['enter', CONTAINER_NAME, '--', 'bash', '-c', command],
            { cwd: PROJECT_ROOT, env: { ...RUNTIME_ENV, PATH: '/usr/local/bin:/usr/bin:/bin' }, stdio: 'pipe', detached: true })
        : spawn('bash', ['-c', command], { stdio: 'pipe', detached: true });
    } catch (err) {
      console.error(`[stop] ${label} spawn failed: ${err.message}`);
      return finish('error');
    }
    child.on('exit', () => { if (useContainer) containerExecWedged = 0; finish('exit'); });
    child.on('error', (err) => { console.error(`[stop] ${label} error: ${err.message}`); finish('error'); });
    setTimeout(() => {
      // Kill the whole spawned process group so the hung exec client is never leaked.
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
      if (useContainer) {
        containerExecWedged++;
        console.warn(`[stop] ${label} timed out (container exec wedged x${containerExecWedged})`);
      } else {
        console.warn(`[stop] ${label} timed out`);
      }
      finish('timeout');
    }, timeoutMs);
  });
}

/**
 * Stop the llama-server engine. Defaults to ownership-scoped shutdown: an
 * instance that spawned no engine of its own (`ownsEngine` false) skips the
 * host-wide PID sweep entirely, per {@link shouldRunGlobalEngineCleanup}. Pass
 * `explicitReclaim: true` ONLY for an operator-facing action that is
 * deliberately taking supervision of a possibly-stale engine slot (process
 * exit already opts out explicitly with `false`; no caller here needs `true`
 * today — every existing call site owns the engine it starts).
 *
 * Also stops duo's rpc-server, because a stopped engine is the only safe moment to do it
 * and a card held behind a stopped engine is not a shared card.
 *
 * @param {{explicitReclaim?:boolean}} [params] Shutdown options.
 * @param {boolean} [params.explicitReclaim=false] Authorize host-wide cleanup
 *   even when this instance does not own the running engine.
 * @returns {Promise<{ok:boolean, remainingPids:number[]}>} Whether the stop
 *   completed cleanly and any pids that survived.
 */
async function stopLlamaServer({ explicitReclaim = false } = {}) {
  console.log('[stop] Stopping llama server...');
  intentionalStop = true;
  const ownsEngine = Boolean(llamaProcess);

  if (!shouldRunGlobalEngineCleanup({ ownsEngine, explicitReclaim })) {
    console.log('[stop] Skipping unowned llama-server cleanup');
    return { ok: true, remainingPids: [] };
  }

  // First, kill the Node.js spawned process if any
  if (llamaProcess && !llamaProcess.killed) {
    console.log('[stop] Killing spawned process...');
    llamaProcess.kill('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 1000));
    if (!llamaProcess.killed) {
      llamaProcess.kill('SIGKILL');
    }
  }
  llamaProcess = null;

  // The engine has detached, so the rpc-server is both useless and safe to stop — and
  // this is the ONLY moment it is safe, because a live client aborts if its server
  // disappears. Leaving it up would hold VRAM on a shared card behind a stopped engine,
  // which is exactly what the accelerator's separate-process design exists to avoid; an
  // idle box would keep the card from the pods agent indefinitely. A restart pays ~250ms
  // to bring it back, measured on drakemore.
  await stopRpcServer('the engine it serves has stopped');

  // Primary kill — robust host-PID reap. distrobox shares the host PID namespace, so
  // a host `kill -9` reaches the container's (dynamic-port) llama-server workers, and
  // it polls /proc until they are actually GONE (up to ENGINE_KILL_TIMEOUT_MS) instead
  // of firing a fire-and-forget pkill that can "succeed" while a 60GB model is still
  // unmapping. Never touches the podman exec layer, so it can't hang in D-state.
  console.log('[stop] Killing all llama-server processes (host, by PID)...');
  const kill = await killEnginePidsRobust('llama-server');
  // Free the port on the host network (best-effort; host fuser can't wedge).
  await runKillCommand({ label: 'host fuser', command: `fuser -k ${LLAMA_PORT}/tcp 2>/dev/null || true`, useContainer: false });

  // Secondary fallback ONLY if a pid survived the host SIGKILL wait and the container
  // exec layer is still healthy. If it has wedged recently, skip it — issuing more
  // container execs is exactly what piled up D-state processes and locked the host.
  if (!kill.ok) {
    if (containerExecWedged < CONTAINER_EXEC_WEDGED_LIMIT) {
      console.warn(`[stop] llama-server pids [${kill.remainingPids.join(', ')}] survived host SIGKILL — trying container pkill fallback`);
      await runKillCommand({ label: 'container pkill', command: 'pkill -9 -f "llama-server" || true', useContainer: true });
      await new Promise(resolve => setTimeout(resolve, 500));
    } else {
      console.warn(`[stop] llama-server pids [${kill.remainingPids.join(', ')}] survived and exec wedged (x${containerExecWedged}); relying on host kills — may be D-state/wedged GPU`);
    }
  }

  console.log(kill.ok ? '[stop] Llama server stopped' : '[stop] Llama server stop incomplete (pids may persist)');
  return { ok: kill.ok, remainingPids: residentEnginePids('llama-server') };
}

// Restart llama server in its current mode (router or preset)
// Used by fetchWithRetry when the server appears to have crashed
let restartInProgress = false;
// Timestamps of recent governed restarts, fed to the restart governor so a
// stampede of failing local requests can't drive an infinite kill/restart loop
// (the gpt-oss-120b wedge). Reset implicitly by time/window aging, not on every
// "ready" — a restart that brings the router up but still can't serve the model
// must still count toward the breaker.
let llamaRestartHistory = [];
// Consecutive governed restarts that failed to become ready. Together with
// containerExecWedged this forms the "wedged" signal handed to the restart
// governor: a wedged exec layer or repeated ready-failures means probing every
// cooldown is futile and harmful, so the governor escalates to a long hold.
let consecutiveFailedRestarts = 0;
const FAILED_RESTART_LIMIT = 3;
// Find the preset that should serve the given model name, if any.
// Only considers presets with autoActivate=true so manual presets (like
// the qwen3-coder-next preset) don't auto-trigger on every related request.
// Match by autoActivateModels array, or fall back to the model-dir name
// derived from preset.modelPath.
function findPresetForModel(modelName) {
  if (!modelName || !config.presets) return null;
  for (const [id, p] of Object.entries(config.presets)) {
    if (!p.autoActivate) continue;
    if (Array.isArray(p.autoActivateModels) && p.autoActivateModels.includes(modelName)) {
      return id;
    }
    if (p.modelPath) {
      const dirName = p.modelPath.split('/').slice(-2, -1)[0];
      if (dirName === modelName) return id;
    }
  }
  return null;
}

// Does the given preset serve the given model name? Used to detect when
// we're in single-mode for the wrong model. Match by autoActivateModels
// array (if set) or by model-dir name derived from modelPath.
function presetServesModel(preset, modelName) {
  if (!preset || !modelName) return false;
  if (Array.isArray(preset.autoActivateModels) && preset.autoActivateModels.includes(modelName)) return true;
  if (Array.isArray(preset.servesModels) && preset.servesModels.includes(modelName)) return true;
  if (preset.modelPath) {
    const dirName = preset.modelPath.split('/').slice(-2, -1)[0];
    if (dirName === modelName) return true;
  }
  return false;
}

// Auto-switch between router mode and preset (single-model) mode based on
// the incoming request's model. Concurrent callers share the same swap
// promise so we don't kick off multiple restarts; the existing llamaQueue
// + acquireLocalSlot path serializes new requests during the window.
let modeSwitchPromise = null;
/**
 * Ensure the correct ENGINE is active for a request, following the configured
 * default-big/default-small target, so the "preferred big model" alias drives the
 * box across the llama↔ds4 seam. Two symmetric directions:
 *
 *  - The (alias-resolved) model names a ds4-engine preset and ds4 is not already
 *    active → trigger the exclusive DS4 activation from task 3 (activateDs4Exclusive)
 *    — the engine-level equivalent of how a normal request triggers ensureModelServed.
 *  - The request used the `default-big`/`default-small` ALIAS, that alias now points
 *    at a llama target (not a ds4 preset), and ds4 IS active → reverse exclusive mode
 *    (deactivateDs4Exclusive from task 3) so llama serves it. Gated to the ALIAS only:
 *    a non-alias request for some other model while ds4 is active still offloads to a
 *    remote backend (task-3 exclusivity), it does NOT tear ds4 down.
 *
 * Idempotent: a no-op when ds4 already serves the requested ds4 preset, or when a
 * non-alias request resolves to a llama model (the normal llama path handles it).
 *
 * LIVE VERIFICATION PENDING: exercises activateDs4Exclusive/deactivateDs4Exclusive
 * (GPU + 81GB model), so the side-effect wiring is verified via the pure helpers'
 * unit tests plus a live smoke on the box (see task report), not in `node --test`.
 *
 * @param {string} rawModel the ORIGINAL request model (pre-alias-resolution).
 * @param {string} resolvedModel the alias-resolved model name.
 * @returns {Promise<null|{ok:true}|{ok:false,status:number,error:string}>} the
 *   activation result when a ds4 activation was attempted, else null.
 */
async function ensureDs4ForModel(rawModel, resolvedModel, { requestPriority = 'interactive', relay = null } = {}) {
  const ds4Ref = ds4PresetForModel(config, resolvedModel);
  const ref = ds4Ref
    ? { ...ds4Ref, engine: ds4Ref.engine || ENGINE_TYPES.DS4 }
    : strataPresetForModel(config, resolvedModel);
  if (ref) {
    const target = EXCLUSIVE_ENGINES[ref.engine];
    const desiredModels = desiredResidentModels();
    if (desiredModels.length > 0 && !desiredModels.includes(resolvedModel)) {
      return {
        ok: false,
        status: 409,
        error: `${target.label} activation blocked to preserve desired resident model '${desiredModels[0]}'`,
      };
    }
    if (currentEngine === ref.engine) return null; // the target engine is already active → served downstream
    // A different exclusive engine owns the box: reverse it (verified reclaim) first.
    const active = activeExclusive();
    if (active) await active.deactivate();
    console.log(`[${target.type}] default-model request for ${target.type} preset '${ref.presetId}' — activating exclusive ${target.type} mode`);
    addLog('presets', `Request for ${target.type} preset '${ref.presetId}' (via default-model alias or name) — activating exclusive ${target.type} mode`);
    return target.activate(ref.presetId, ref.preset);
  }
  // ds4PresetForModel() found no ref for resolvedModel. That does NOT prove the
  // alias/model has moved to llama: for a ds4 model with no hand-built preset
  // entry (this deployment's case — see config.presets, which never keys a ds4
  // GGUF by its full filename), ds4PresetForModel falls back to re-listing the
  // ggufDir from disk on every call, and a transient miss there (or simply an
  // idle box, where ds4LastServedAt being unset makes ds4EvictionPlan's idle
  // clock read as "forever" and evict unconditionally) was misread as a genuine
  // re-point. That evicted a live, correctly-serving ds4 engine and dropped the
  // very next request straight onto the local llama router, which answered
  // "model not found" for a request that was never actually routing wrong in
  // the first place — the fall-through this incident exposed. Cross-check
  // against the model actually active before ever treating a ref-miss as a
  // real re-point.
  if (currentEngine === ENGINE_TYPES.DS4
    && ds4ModelMatches(resolvedModel, ds4ModelIdsForPreset(ds4ActivePresetId || currentPreset))) {
    return null; // still the ds4 model; nothing to reverse
  }
  if (currentEngine === ENGINE_TYPES.STRATA
    && ds4ModelMatches(resolvedModel, strataModelIdsForPreset(strataState.activePresetId), { exact: true })) {
    return null; // still the strata model; nothing to reverse
  }
  // Resolved target is a llama model. An exclusive engine may admit it beside itself:
  // DS4 only for the default alias requests (rawModel === BIG_ALIAS || rawModel === SMALL_ALIAS),
  // Strata for any llama model. Reverse the exclusive engine ONLY for an alias request
  // whose target has been re-pointed at llama — the alias follows the operator's
  // preferred-big choice. Arbitrary non-alias models keep offloading (task-3) and a
  // Strata non-alias miss that does not fit never evicts Strata.
  const exclusive = activeExclusive();
  const isAliasRequest = rawModel === BIG_ALIAS || rawModel === SMALL_ALIAS;
  // Strata reloads in about a minute, so any operator alias that names a llama model swaps
  // it out on demand (drakemore default-medium -> Qwen4). DS4 (~87 GB) keeps the cautious rules.
  // Own property only, so a model named e.g. 'constructor' is not mistaken for an alias.
  const swapOnDemand = activeExclusive()?.type === ENGINE_TYPES.STRATA
    && Object.hasOwn(config.aliases || {}, rawModel) && Array.isArray(config.aliases[rawModel]?.targets)
    && Boolean(bestLocalModelMatch(resolvedModel)); // and its target is a real local model
  if (exclusive && exclusive.admitsLlamaBeside(rawModel)) {
    // Free memory is only meaningful once the engine has taken its share: while it is loading
    // (swap gate held) or settled non-ready, admitting llama would overcommit and get one OOM-killed.
    // Return null → the caller's offload / 503 path, never block the handler on the gate here.
    const exclusiveRuntime = exclusive.runtime();
    if (exclusive.swapPromise() || (exclusiveRuntime && exclusiveRuntime.status !== 'ready')) return null;
    // Evict DS4 only if the llama target genuinely cannot run beside it. On a
    // host dedicated to llama-manager, DS4 resident still leaves room for a
    // small model, and tearing down an ~80GB engine to serve default-small
    // costs a full reload for nothing. On a contended host the same check
    // measures less headroom and evicts exactly as before — the decision comes
    // from free memory now, not from an assumption about the machine.
    const ds4cfg = resolveDs4Config(config, RUNTIME_ENV);
    // Fit the largest context that actually works rather than demanding the
    // box default. All-or-nothing budgeting meant raising the system context to
    // 65,536 stopped an 8B model fitting beside DS4 at all — its KV alone grew
    // from ~1.1 GiB to ~9 GiB — so every small request evicted an 87 GB engine.
    // A reduced window on the small model is a far better trade than that.
    const fit = largestContextBesideDs4({
      freeMemBytes: memAvailableBytes(),
      modelBytes: resolveModelSizeBytes(resolvedModel),
      kvBytesPerToken: ds4cfg.kvBytesPerToken,
      safetyBytes: ds4cfg.safetyBytes,
      desiredContext: config.contextSize || 0,
      minContext: DS4_CORESIDENT_MIN_CONTEXT,
    });
    if (fit.fits) {
      console.log(`[${exclusive.type}] keeping ${exclusive.label} resident for '${rawModel}' -> '${resolvedModel}': ${fit.reason}`);
      addLog('presets', `Serving '${resolvedModel}' beside ${exclusive.label} rather than evicting it. ${fit.reason}`);
      // Keeping DS4 is only half the job: DS4's own activation evicted llama, so
      // without starting it back up the request would be offloaded to a remote
      // backend or rejected — worse than the eviction this avoids. Bring llama
      // up beside DS4 now that the memory budget has admitted it.
      if (!llamaProcess) {
        console.log(`[${exclusive.type}] starting llama beside ${exclusive.label} to serve '${resolvedModel}' at context ${fit.context}`);
        await restartLlamaServer({ governed: false, contextOverride: fit.context, besideExclusive: true });
      }
    } else {
      // The model does not fit beside DS4 — but eviction is the most expensive
      // option on the table (~87 GB to reload), not the automatic one. Prefer
      // another node that can already serve this, unless DS4 has been idle long
      // enough that reloading it later is cheap.
      const plan = ds4EvictionPlan({
        fits: false,
        // aliasRouting is a local of the chat handler and is NOT in scope here;
        // findFastestAvailableBackend resolves it itself when omitted.
        hasViableRemote: !!findFastestAvailableBackend(resolvedModel, 'chat/completions'),
        ds4IdleMs: exclusive.lastServedAt() ? Date.now() - exclusive.lastServedAt() : Number.MAX_SAFE_INTEGER,
        idleEvictAfterMs: DS4_IDLE_EVICT_AFTER_MS,
        requestPriority,
        // A request another manager already offloaded to us must not cost an
        // 87 GB eviction: that node had alternatives and chose us, and bouncing
        // relayed work around the fleet is how a loop starts.
        relayed: !!relay?.relayed,
        swapOnDemand,
      });
      if (plan.action !== 'evict' || !(isAliasRequest || swapOnDemand)) {
        // Leave DS4 exactly as it is. ds4RequestTarget then routes this request
        // to a remote backend (or refuses it cleanly), which is what the
        // exclusive-mode path already does for any non-alias model.
        console.log(`[${exclusive.type}] keeping ${exclusive.label} for '${rawModel}' -> '${resolvedModel}': ${plan.reason} (${fit.reason})`);
        addLog('presets', `Kept ${exclusive.label} rather than evicting it for '${resolvedModel}': ${plan.reason}`);
        return null;
      }
      console.log(`[${exclusive.type}] default-model alias '${rawModel}' now points at llama target '${resolvedModel}' — deactivating exclusive ${exclusive.type} mode (${plan.reason}; ${fit.reason})`);
      addLog('presets', `default-model alias '${rawModel}' re-pointed at llama target '${resolvedModel}' — reversing exclusive ${exclusive.type} mode. ${plan.reason} ${fit.reason}`);
      await exclusive.deactivate();
      // Symmetric to the fit branch above, and for the same reason. Evicting
      // DS4 frees the box but leaves NO local engine running, so the request
      // then waits out the whole load timeout against a server that never
      // starts: observed as ECONNREFUSED on :8080 followed by
      // "did not finish loading within 180s", and — because that is slower than
      // the non-streaming heartbeat — delivered to the caller as an empty 200.
      //
      // This hid behind the fit branch until now: whenever a llama server was
      // already co-resident the alias switch appeared to work, because the
      // router it needed happened to be up already.
      if (!llamaProcess) {
        console.log(`[${exclusive.type}] starting llama to serve '${resolvedModel}' after evicting ${exclusive.label}`);
        await restartLlamaServer({ governed: false });
      }
    }
  }
  return null;
}

/**
 * Prepare the active llama mode and memory budget to serve an exact model.
 *
 * @param {string} modelName Exact local model identifier.
 * @param {{requireKnownSize?:boolean}} [options] Whether unknown footprints must be rejected.
 * @returns {Promise<void>}
 * @throws {Error} When memory admission or a required mode switch fails.
 */
async function ensureModelServed(modelName, { requireKnownSize = false } = {}) {
  // A llama model that was ADMITTED to run beside DS4 (llamaFitsBesideDs4, from
  // measured free memory) is allowed through the normal path — that is the whole
  // point of not evicting DS4 for a model that fits. Everything else still
  // early-returns below.
  if (activeExclusive() && llamaProcess) {
    return;
  }
  // While the ds4 engine owns the box, do NOT run any llama mode-switch/restart:
  // starting llama-server alongside ds4 would OOM (ds4's 81GB model + a llama
  // model can't coexist in 124GB RAM). ds4 chat requests are served upstream in
  // the chat handler; other llama-only endpoints simply don't serve while ds4 is
  // active (full offload routing for non-ds4 requests lands in a later task).
  if (activeExclusive()) return;

  // Pre-flight memory guard with graceful recovery: if the model doesn't fit the
  // current free RAM but the shortfall is reclaimable, free memory (unload other
  // models, then restart llama-server) and retry; only refuse (MODEL_TOO_LARGE)
  // when the weights can't fit even on a fully-freed box.
  await preflightModelGuard(modelName, config.contextSize, { requireKnownSize });

  // Two correctness rules:
  //   (1) If the model has an autoActivate preset and we're not in it -> swap to it.
  //   (2) If we're in a single-mode preset that doesn't serve this model -> swap
  //       BACK to router. Router can dynamically load any model, so it's the
  //       only safe fallback. Without this we'd silently serve the request
  //       with whatever model the preset has loaded — wrong-model output.
  while (true) {
    const targetPreset = findPresetForModel(modelName);

    // Rule 1: target preset matches; swap to it if not already there.
    if (targetPreset && !(currentMode === 'single' && currentPreset === targetPreset)) {
      if (modeSwitchPromise) { try { await modeSwitchPromise; } catch {} continue; }
      const fromDesc = currentMode === 'single' ? `preset=${currentPreset}` : 'router';
      console.log(`[mode-switch] ${fromDesc} -> preset=${targetPreset} for model ${modelName}`);
      addLog('system', `Auto-switching llama-server mode: ${fromDesc} -> preset=${targetPreset} (triggered by request for ${modelName})`);
      modeSwitchPromise = (async () => {
        try { currentMode = 'single'; currentPreset = targetPreset; await restartLlamaServer({ governed: false }); }
        finally { modeSwitchPromise = null; }
      })();
      await modeSwitchPromise;
      return;
    }

    // Rule 2: we're in a single-mode preset that doesn't serve this model.
    // Swap to router so the right model gets loaded. The manually-activated
    // preset has to give way — otherwise we'd serve wrong-model output.
    if (currentMode === 'single' && currentPreset && !targetPreset) {
      const preset = config.presets?.[currentPreset];
      if (preset && !presetServesModel(preset, modelName)) {
        if (modeSwitchPromise) { try { await modeSwitchPromise; } catch {} continue; }
        console.log(`[mode-switch] preset=${currentPreset} cannot serve ${modelName}, swapping to router`);
        addLog('system', `Auto-switching llama-server mode: preset=${currentPreset} -> router (preset cannot serve ${modelName})`);
        modeSwitchPromise = (async () => {
          try { currentMode = 'router'; currentPreset = null; await restartLlamaServer({ governed: false }); }
          finally { modeSwitchPromise = null; }
        })();
        await modeSwitchPromise;
        return;
      }
    }

    return; // already at correct mode (or router, which can serve anything)
  }
}

/**
 * Write the router's `--models-preset` INI (into the DATA dir, which is the
 * service account's $HOME when packaged and so is mounted into the distrobox
 * where the engine runs — the cache dir is NOT, see below) enabling
 * model-specific speculative decode when a known
 * draft GGUF is present. The router auto-detects primary models and --mmproj but
 * cannot infer separate draft models, so this file adds Gemma MTP, Qwen3.8
 * MTP/n-gram and Muse Glimmer DFlash (+ its published sampling) profiles without
 * changing unaccelerated serving when drafts are absent. Returns the file path, or '' when there is nothing to configure
 * (caller then omits MODELS_PRESET so the router behaves exactly as before).
 * @returns {string}
 */
/**
 * Selected planner first-shard path, worker path, and their availability.
 *
 * The planner requires all three shards of one quantization. Prefer a complete
 * UD-IQ4_XS set, falling back to a complete legacy UD-IQ3_XXS set; llama.cpp
 * resolves the remaining shards from the selected first shard.
 * Shared by the models-preset writer and the model list so the two can never disagree
 * about whether duo is available.
 *
 * @returns {{plannerPath:string|null, workerPath:string, plannerExists:boolean, workerExists:boolean}}
 */
function duoWeightPaths() {
  const plannerPath = selectQwen38FlashNextWeights({ modelsDir: MODELS_DIR, fileExists: existsSync });
  const workerPath = join(MODELS_DIR, DUO_WORKER_ID, DUO_WORKER_FILE);
  return {
    plannerPath,
    workerPath,
    plannerExists: plannerPath !== null,
    workerExists: existsSync(workerPath),
  };
}

/**
 * The router's LOAD_MODE (see container-start.sh).
 *
 * Returns 'per-model' only when duo's weights are on the box. The duo planner keeps its
 * 51GB n-gram table on disk via `--lazy-mode`, which REQUIRES mmap, and the router merges
 * its own CLI args over every per-model preset section — so a global `--no-mmap` would
 * silently defeat it. 'per-model' emits no global load flag at all, letting each [model]
 * section choose and leaving unsectioned models on llama.cpp's own default.
 *
 * Everywhere else this stays 'none', which is the long-standing `--no-mmap` behaviour, so
 * a box without duo sees no change whatsoever.
 *
 * @returns {string} Value for the router's LOAD_MODE environment variable.
 */
function resolveLoadMode() {
  const duo = duoWeightPaths();
  return (duo.plannerExists && duo.workerExists) ? 'per-model' : 'none';
}

/**
 * Where the default context size is configured.
 *
 * 'cli' passes --ctx-size to the router, which merges its own CLI args LAST over
 * every model preset and therefore makes per-model contexts impossible to express.
 * 'preset' writes the default into the preset's global [*] section instead, so a
 * bounded route such as podcast-qwen3.8-16k can override it.
 *
 * Only claimed when the planner weights exist, because that is the only case where
 * we actually emit the bounded route; otherwise nothing needs the indirection and
 * the simpler CLI path stays in force. container-start.sh independently refuses to
 * drop --ctx-size unless a preset file is genuinely in use.
 *
 * @returns {'cli'|'preset'} Where the router should get its default context.
 */
function resolveContextMode() {
  // An operator per-model ctx-size (config.modelPresetOptions) is only honoured when the
  // default context lives in the preset's [*] section, not on the router CLI.
  return duoWeightPaths().plannerExists || wantsPresetContextMode(normalizeModelPresetOptions(config.modelPresetOptions).options)
    ? 'preset' : 'cli';
}

/**
 * Whether child servers load their weights through mmap, which decides how the
 * memory guard charges for them.
 *
 * This is a board-level property, not a per-model one: 'none' makes
 * container-start.sh pass --no-mmap to the router, which applies to every child,
 * while 'per-model' emits nothing and llama.cpp then defaults to mmap. Under mmap
 * the weights are file-backed page cache rather than anonymous memory, so charging
 * the full weight file as required FREE memory refuses models that would run
 * comfortably — Qwen3.8-Flash-Next was refused at "needs ~95.3 GiB but only ~94.4
 * free" while serving in 32.9 GiB resident.
 *
 * @returns {boolean} True when weights are mmap-backed and only partly resident.
 */
function modelUsesMmap() {
  return resolveLoadMode() === 'per-model';
}

let hardwareProfileCache = null;

/**
 * Resolve this machine's hardware profile, cached for the process lifetime because
 * none of it changes at runtime. Performs the side effects (running `lscpu`, reading
 * sysfs, querying the OS) that hardware-profile.js deliberately does not.
 *
 * The value that matters most is `threads`: the PHYSICAL core count, which is what a
 * large MoE with CPU-side experts must use. Running one thread per LOGICAL core makes
 * hyperthread siblings spin-wait on each other instead of computing — roughly a 50%
 * throughput loss. `nproc`/`cpus().length` report logical cores and are the wrong
 * number, so the profile parses `lscpu` and only falls back to logical when that fails.
 *
 * @returns {{physicalCores:number|null, logicalCores:number, threads:number,
 *            threadsDerived:boolean, memTotalBytes:number, modelsFreeBytes:number,
 *            hasNvidia:boolean}} The cached profile.
 */
function resolveHardwareProfile() {
  if (hardwareProfileCache) return hardwareProfileCache;

  let lscpuText = '';
  try {
    lscpuText = execSync('lscpu', { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    // lscpu absent or failed; the profile falls back to logical cores and says so.
  }

  const vendors = [];
  try {
    for (const card of readdirSync('/sys/class/drm')) {
      if (!/^card\d+$/.test(card)) continue;
      try {
        vendors.push(readFileSync(`/sys/class/drm/${card}/device/vendor`, 'utf-8'));
      } catch {
        // A card without a readable vendor id simply does not vote.
      }
    }
  } catch {
    // No sysfs (container without /sys, non-Linux): treated as "no NVIDIA card".
  }

  hardwareProfileCache = buildHardwareProfile({
    lscpuText,
    logicalCores: cpus().length,
    memTotalBytes: totalmem(),
    vendors,
  });

  if (!hardwareProfileCache.threadsDerived) {
    console.warn(
      `[hardware] could not derive physical core count from lscpu; falling back to ${hardwareProfileCache.threads} logical threads. ` +
      'Large-MoE decode may be materially slower than it should be.'
    );
  }
  return hardwareProfileCache;
}

/**
 * Reload the Qwen4 worker at a new context window without restarting the router.
 *
 * Rewrites the models preset with the new ctx-size, then asks the router to re-read it
 * (`GET /models?reload=1`). The router unloads only children whose preset changed and
 * respawns them lazily on their next request, so other models keep serving. The caller
 * (ContextLadder) has already drained every in-flight request to this model.
 *
 * @param {number} ctx The window to serve at.
 * @returns {Promise<void>}
 * @throws {Error} When the preset cannot be written or the router refuses the reload; the
 *   previous window is restored in the preset file first.
 */
async function applyLadderContext(ctx) {
  if (!lastPresetFileArgs) throw new Error('models preset has not been written yet');
  const from = ctxLadder.ctx;
  if (ctx > from && ladderStepCheck(from, ctx, { quiet: true }).evictFirst) {
    const exclusive = activeExclusive();
    addLog('system', `[ctx-ladder] ${DUO_WORKER_ID}: swapping ${exclusive.label} out to make room for ${ctx}`);
    await exclusive.deactivate();
    if (!ladderStepCheck(from, ctx, { reclaim: false }).afford) throw new Error(`${ctx} still does not fit after swapping ${exclusive.label} out`);
  }
  const previous = ladderCtxOverride;
  ladderCtxOverride = ctx;
  try {
    if (!writeModelsPresetFile(...lastPresetFileArgs)) throw new Error('could not write the models preset');
    const response = await fetch(`http://localhost:${LLAMA_PORT}/models?reload=1`, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`router reload returned HTTP ${response.status}`);
  } catch (error) {
    ladderCtxOverride = previous;
    writeModelsPresetFile(...lastPresetFileArgs);
    throw error;
  }
}

/**
 * Whether memory can hold the Qwen4 worker's KV at a bigger window, and whether the
 * exclusive engine has to be swapped out first.
 *
 * Charges the extra KV from the model's GGUF attention shape (20 KiB/token for Qwen4) times
 * the measured LADDER_KV_FACTOR. The box must stay above the memory guard's shed line plus
 * a margin (guard.ctxLadderMarginGb, default 8 GiB): a step that passed with 0.1 GiB to
 * spare OOM-killed llama-server on Frostburn (2026-12-11). No step while the guard is in
 * watch or shed. On a Strata box, Strata's measured footprint counts as reclaimable, so an
 * interactive 512k/1M step swaps it out rather than clamping (background never steps).
 *
 * @param {number} fromCtx Current window.
 * @param {number} toCtx Candidate window.
 * @param {{quiet?:boolean, reclaim?:boolean}} [options] `quiet` skips the refusal log
 *   (routing probes call this per request); `reclaim:false` ignores Strata's memory.
 * @returns {{afford:boolean, evictFirst:boolean}} The verdict and whether Strata must go first.
 */
function ladderStepCheck(fromCtx, toCtx, { quiet = false, reclaim = true } = {}) {
  const cfg = guardCfg();
  if (guardMemState !== 'normal') {
    if (!quiet) addLog('system', `[ctx-ladder] ${DUO_WORKER_ID}: ${toCtx} refused — memory guard is in ${guardMemState}.`);
    return { afford: false, evictFirst: false };
  }
  const gguf = bestLocalModelMatch(DUO_WORKER_ID)?.path;
  const perTokenBytes = kvFootprint(gguf ? readGgufAttentionMetadata(gguf) : null)?.perTokenBytes || cfg.kvBytesPerToken;
  const floorBytes = cfg.memShedBelowBytes + (config.guard?.ctxLadderMarginGb ?? 8) * (2 ** 30);
  const availableBytes = memAvailableBytes();
  // What a swap frees: the smaller of Strata's measured MemAvailable drop at spawn and its
  // estimate, so a borderline step is refused rather than swapping Strata out for nothing.
  const hip = activeExclusive()?.type === ENGINE_TYPES.STRATA ? activeExclusive().runtime()?.hipFootprint : null;
  const conservative = hip ? Math.min(hip.measuredBytes || Infinity, hip.estimatedBytes || Infinity) : 0;
  const reclaimableBytes = reclaim && Number.isFinite(conservative) ? Math.max(0, conservative) : 0;
  const result = ladderStepAffordable({ fromCtx, toCtx, perTokenBytes, availableBytes, floorBytes, reclaimableBytes });
  if (!result.afford && !quiet) {
    addLog('system', `[ctx-ladder] ${DUO_WORKER_ID}: ${toCtx} refused — needs ~${gibStr(result.extraBytes)} GiB more KV, `
      + `${gibStr(availableBytes)} GiB available${reclaimableBytes ? ` (+${gibStr(reclaimableBytes)} GiB reclaimable)` : ''}, floor ${gibStr(floorBytes)} GiB.`);
  }
  return result;
}

/**
 * ContextLadder's affordability callback: see ladderStepCheck.
 * @param {number} fromCtx Current window.
 * @param {number} toCtx Candidate window.
 * @param {{quiet?:boolean}} [options] Skip the refusal log.
 * @returns {boolean} True when the step fits (possibly after swapping Strata out).
 */
function ladderCanAfford(fromCtx, toCtx, options) {
  return ladderStepCheck(fromCtx, toCtx, options).afford;
}

/**
 * Write the per-model preset INI the router reads.
 *
 * @param {number} [contextSize] Default context to publish in the global [*] section,
 *   which must match the context this router would otherwise have received on its CLI.
 * @returns {string} Path to the written file, or '' when there is nothing to write.
 */
function writeModelsPresetFile(contextSize = (config.contextSize || 8192), { rpcEndpoint = null } = {}) {
  try {
    const profile = resolveHardwareProfile();
    const gemmaDraftPath = join(MODELS_DIR, 'google_gemma-4-E2B-it-assistant', 'gemma-4-E2B-it-assistant-BF16.gguf');
    const qwenDir = join(MODELS_DIR, 'unsloth_Qwen3.8-27B-GGUF');
    const qwenDraftPath = join(qwenDir, 'mtp-Qwen3.8-27B-Q4_0.gguf');
    const museDraftPath = join(MODELS_DIR, 'unsloth_Muse-Glimmer-30B-GGUF', 'dflash-kquant.gguf');
    // Duo mode: the Qwen3.8-Flash-Next planner and its Qwen4-35B-A3B worker.
    // Require a complete planner shard set and the worker's first shard, so an absent or
    // incomplete model simply contributes no section.
    const duoWeights = duoWeightPaths();
    const sections = [
      gemmaMtpPresetSection({ modelsDir: MODELS_DIR, draftExists: existsSync(gemmaDraftPath) }),
      qwen38MtpPresetSection({
        modelsDir: MODELS_DIR,
        draftExists: existsSync(qwenDir) && existsSync(qwenDraftPath),
      }),
      museGlimmerDflashPresetSection({ modelsDir: MODELS_DIR, draftExists: existsSync(museDraftPath) }),
      qwen38FlashNextPresetSection({
        modelsDir: MODELS_DIR,
        weightsExist: duoWeights.plannerExists,
        weightsPath: duoWeights.plannerPath,
        threads: profile.threads,
        contextSize,
      }),
      qwen4WorkerPresetSection({
        modelsDir: MODELS_DIR,
        weightsExist: duoWeights.workerExists,
        weightsPath: duoWeights.workerPath,
        threads: profile.threads,
        contextSize,
      }),
      // Bounded route for podcast author/reviewer calls: same weights, 16384
      // context. Only meaningful when the default context lives in the preset,
      // since the router's CLI --ctx-size would otherwise overwrite it.
      resolveContextMode() === 'preset'
        ? podcastQwen38PresetSection({
          modelsDir: MODELS_DIR,
          weightsExist: duoWeights.plannerExists,
          weightsPath: duoWeights.plannerPath,
          threads: profile.threads,
        })
        : null,
    ].filter(Boolean);
    // The global section must lead: it carries the default context that every model
    // without its own ctx-size inherits once --ctx-size leaves the router CLI.
    if (resolveContextMode() === 'preset') {
      sections.unshift(globalContextPresetSection({ contextSize }));
    }
    // Operator per-model ctx-size / cache-ram (config.modelPresetOptions) win over generated values.
    const presetOptions = normalizeModelPresetOptions(config.modelPresetOptions);
    for (const warning of presetOptions.warnings) addLog('system', `[presets] ${warning}`);
    const finalSections = applyModelPresetOptions(sections, presetOptions.options);
    // Context ladder: the worker's configured ctx-size is the ladder's base; a stepped-up
    // window overrides it. Only in preset mode — a router CLI --ctx-size beats every section.
    lastPresetFileArgs = [contextSize, { rpcEndpoint }];
    const ladderSection = resolveContextMode() === 'preset'
      ? finalSections.find((s) => s.name === DUO_WORKER_ID) : null;
    ctxLadder.setBase(ladderSection ? Number(ladderSection.options['ctx-size']) : 0);
    if (ladderSection && ladderCtxOverride > ctxLadder.base) {
      ladderSection.options = { ...ladderSection.options, 'ctx-size': String(ladderCtxOverride) };
    }
    const ini = renderModelsPresetIni(applyDevicePins(finalSections, gpuPinPresetDevices(rpcEndpoint)));
    if (!ini) return '';
    // MUST live under a path the ENGINE can see. The engine runs inside the
    // distrobox, which mounts only $HOME and /run/host. On a packaged appliance
    // cacheDir is /var/cache/llama-manager -- neither of those -- so a file
    // written there exists on the host and is invisible to the engine, and
    // container-start.sh's `[ -f "$MODELS_PRESET" ]` guard then drops
    // --models-preset without a word. That silently disabled EVERY section
    // (Gemma MTP, Qwen3.8 MTP, Muse Glimmer DFlash) on every appliance, while
    // continuing to work on a dev box where cacheDir happens to sit under $HOME.
    // dataDir is /var/lib/llama-manager when packaged, which IS the service
    // account's $HOME, and is under the project root on dev: visible in both.
    const path = join(RUNTIME_PATHS.dataDir, 'models-preset.ini');
    mkdirSync(RUNTIME_PATHS.dataDir, { recursive: true });
    writeFileSync(path, ini);
    return path;
  } catch (e) {
    console.warn(`[router] could not write models-preset (serving without MTP): ${e.message}`);
    return '';
  }
}

/**
 * (Re)start the local llama server for the current mode, or hand a ds4 restart to
 * its supervisor. While Strata owns the box and llama is not running, a restart
 * is refused unless `besideExclusive` is set: only the fit-admission paths (which
 * measured that a llama model fits beside Strata) may start llama next to it;
 * crash, watchdog and idle-wake restarts must not.
 *
 * @param {{governed?:boolean, contextOverride?:number, besideExclusive?:boolean}} [opts]
 * @returns {Promise<void>}
 */
async function restartLlamaServer({ governed = true, contextOverride = 0, besideExclusive = false } = {}) {
  // When the active engine is ds4, "restart the local server" means restart the
  // ds4 supervisor's process, NOT llama-server (which is stopped). The ds4
  // supervisor runs its own governor, so we bypass the llama governor here.
  if (currentEngine === ENGINE_TYPES.DS4) {
    const preset = config.presets?.[currentPreset];
    if (preset && isDs4Preset(preset)) {
      await restartDs4Server(preset);
      return;
    }
  }

  if (currentEngine === ENGINE_TYPES.STRATA && !llamaProcess && !besideExclusive) {
    console.log('[restart] Strata owns the box; not starting llama-server beside it without a fit admission');
    return;
  }

  if (restartInProgress) {
    console.log('[restart] Restart already in progress, waiting for it to complete...');
    // Wait for the in-progress restart to finish
    while (restartInProgress) {
      await new Promise(r => setTimeout(r, 1000));
    }
    return;
  }

  // Restart governor: collapse stampedes (debounce) and back off sustained restart
  // loops (circuit breaker) so a failing local model can't wedge the manager. Only
  // auto/crash/fetch-retry paths are governed; explicit mode-switches, idle wake,
  // and the memory watchdog pass { governed: false } and always run.
  if (governed) {
    const knobs = { ...RESTART_DEFAULTS, ...(config.guard?.restart || {}) };
    // The exec/GPU layer is wedged when container execs keep timing out (un-killable
    // D-state) or restarts repeatedly fail to become ready. In that state the governor
    // holds for the long wedgedCooldownMs instead of probing every 60s onto a locked GPU.
    const wedged = containerExecWedged >= CONTAINER_EXEC_WEDGED_LIMIT
      || consecutiveFailedRestarts >= FAILED_RESTART_LIMIT;
    const decision = restartDecision({ history: llamaRestartHistory, now: Date.now(), wedged, ...knobs });
    if (!decision.allow) {
      const secs = Math.ceil(decision.retryAfterMs / 1000);
      if (decision.reason === 'wedged-hold') {
        const mins = Math.ceil(decision.retryAfterMs / 60_000);
        console.warn(`[restart] Held by governor (wedged-hold); GPU/exec layer appears wedged. Holding ~${mins}m and serving remote backends only. Manual recovery may be needed (restart llama-manager / SIGKILL gpu-manager).`);
        addLog('system', `Restart HELD (wedged-hold): GPU/exec layer wedged (execWedged=${containerExecWedged}, failedRestarts=${consecutiveFailedRestarts}); holding ~${mins}m to avoid freezing the host. Manual recovery may be needed.`);
      } else if (decision.reason === 'sustained-thrash') {
        const mins = Math.ceil(decision.retryAfterMs / 60_000);
        console.warn(`[restart] Held by governor (sustained-thrash); a slow restart loop is churning (router restarts ready but the model stays unservable). Holding ~${mins}m and serving remote backends only. Check why the local model won't serve (thermal / OOM / model load failure).`);
        addLog('system', `Restart HELD (sustained-thrash): slow restart loop detected; holding ~${mins}m and staying remote-only. Investigate why the local model won't serve.`);
      } else {
        console.warn(`[restart] Suppressed by governor (${decision.reason}); retry in ~${secs}s. Router keeps serving remote backends.`);
        addLog('system', `Restart suppressed (${decision.reason}); backing off ~${secs}s to avoid restart thrash`);
      }
      return;
    }
    llamaRestartHistory = decision.history;
  }

  restartInProgress = true;
  try {
    console.log(`[restart] Restarting llama server (mode: ${currentMode}, preset: ${currentPreset || 'none'})...`);
    addLog('system', `Auto-restarting llama server (mode: ${currentMode}, preset: ${currentPreset || 'none'})`);

    await stopLlamaServer();

    // Only llama presets launch via start-preset.sh; a stored ds4/exclusive preset falls through to router mode.
    if (currentMode === 'single' && currentPreset && config.presets?.[currentPreset]
      && presetEngine(config.presets[currentPreset]) === ENGINE_TYPES.LLAMA) {
      const preset = config.presets[currentPreset];
      const startScript = join(PROJECT_ROOT, 'start-preset.sh');
      const env = {
        ...RUNTIME_ENV,
        PORT: String(LLAMA_PORT),
        MODELS_DIR,
        HF_REPO: preset.hfRepo || '',
        MODEL_PATH: preset.hfRepo ? '' : (preset.modelPath || ''),
        CONTEXT: String(preset.context || 0),
        TEMP: String(preset.config?.temp ?? 0.7),
        TOP_P: String(preset.config?.topP ?? 1.0),
        TOP_K: String(preset.config?.topK ?? 20),
        MIN_P: String(preset.config?.minP ?? 0),
        CHAT_TEMPLATE_KWARGS: preset.config?.chatTemplateKwargs || '',
        EXTRA_SWITCHES: preset.config?.extraSwitches || '--jinja'
      };

      console.log(`[restart] Starting preset: ${currentPreset}`);
      llamaProcess = spawnLlamaChild(startScript, env);
    } else {
      const startScript = join(PROJECT_ROOT, 'start-llama.sh');
      // Resolved BEFORE the preset is written: the preset needs the RPC endpoint to name
      // the device a pinned model runs on, and object literals evaluate top to bottom.
      const accelEnv = await gpuAcceleratorEnv();
      const env = {
        ...RUNTIME_ENV,
        MODELS_DIR,
        MODELS_MAX: String(config.modelsMax || 2),
        // contextOverride lets a llama server admitted BESIDE DS4 run a
        // smaller window than the box default, which is what makes
        // co-residency possible at all on a box configured for 65k.
        CONTEXT: String(contextOverride || config.contextSize || 8192),
        PORT: String(LLAMA_PORT),
        NO_WARMUP: config.noWarmup ? '1' : '',
        FLASH_ATTN: config.flashAttn ? '1' : '',
        GPU_LAYERS: String(config.gpuLayers || 99),
        MODELS_PRESET: writeModelsPresetFile(contextOverride || config.contextSize || 8192,
          { rpcEndpoint: accelEnv.LLAMA_RPC_ENDPOINT || null }),
        LOAD_MODE: resolveLoadMode(),
        CONTEXT_MODE: resolveContextMode(),
        HF_TOKEN: resolveHfToken(config, process.env),
        // Both spread empty on a box with no GPU pool configured and no duo accelerator
        // enabled, so the router's environment there is byte-identical to what it has
        // always been. start-llama.sh forwards these explicitly into the container.
        ...gpuPinEnv(),
        ...accelEnv
      };

      console.log('[restart] Starting router mode');
      currentMode = 'router';
      currentPreset = null;
      llamaProcess = spawnLlamaChild(startScript, env);
    }

    llamaProcess.stdout.on('data', (data) => {
      addLog('llama', data);
    });
    llamaProcess.stderr.on('data', (data) => {
      addLog('llama', data);
    });
    attachLlamaExitHandler(llamaProcess);
    intentionalStop = false;

    // Wait for server to become healthy
    const ready = await waitForServerReady({ maxWait: ENGINE_START_WAIT_MS, label: 'restart' });
    if (ready) {
      consecutiveFailedRestarts = 0; // recovery cleared the wedge signal
      console.log('[restart] Llama server restarted successfully');
      addLog('system', 'Llama server restarted successfully');
      await restoreDesiredResidentModels();
    } else {
      consecutiveFailedRestarts++;
      console.error(`[restart] Llama server failed to become ready after restart (consecutive failures: ${consecutiveFailedRestarts})`);
      addLog('system', `Llama server failed to become ready after restart (consecutive failures: ${consecutiveFailedRestarts})`);
    }
  } finally {
    restartInProgress = false;
  }
}

// Auto-restart llama server on unexpected exit
let intentionalStop = false; // Set true during stopLlamaServer to suppress auto-restart
function attachLlamaExitHandler(proc) {
  proc.on('exit', (code) => {
    addLog('system', `llama-server exited with code ${code} (mode: ${currentMode}, preset: ${currentPreset || 'none'})`);
    // Do NOT reset currentMode/currentPreset here — restartLlamaServer needs them to restore the same mode
    // Auto-restart if the exit was unexpected (not during intentional stop/restart)
    if (!intentionalStop && !restartInProgress && code !== 0) {
      console.log(`[auto-restart] llama-server crashed (exit code ${code}), scheduling restart...`);
      addLog('system', `llama-server crashed (exit code ${code}), auto-restarting in 3s...`);
      recordCrashEvent({ exitCode: code, trigger: 'exit_handler' });
      setTimeout(() => {
        if (!restartInProgress && !intentionalStop) {
          restartLlamaServer().catch(err => {
            console.error('[auto-restart] Failed to restart:', err.message);
            addLog('system', `Auto-restart failed: ${err.message}`);
          });
        }
      }, 3000);
    }
  });
}

// ── Dedicated embedding server supervisor ────────────────────────────────
// Runs a second llama-server with --embeddings on EMBED_PORT, independent of
// the chat router. Started automatically on boot (no user command).

/** Spawn the embed server from config (if runnable). Idempotent: no-op if already running. */
function startEmbedServer() {
  const ec = resolveEmbedConfig(config, RUNTIME_ENV);
  if (!ec.runnable) {
    console.log('[embed] Not started (disabled or no model selected).');
    return;
  }
  if (embedProcess && !embedProcess.killed) return;
  const startScript = join(PROJECT_ROOT, 'start-embed.sh');
  const env = {
    ...RUNTIME_ENV,
    MODELS_DIR,
    EMBED_MODEL: ec.model,
    EMBED_PORT: String(ec.port),
    EMBED_GPU_LAYERS: String(ec.gpuLayers),
    EMBED_CTX: String(ec.ctxSize),
    HF_TOKEN: resolveHfToken(config, process.env)
  };
  console.log(`[embed] Starting embed server on :${ec.port} (model: ${ec.model})`);
  addLog('system', `Starting embedding server on :${ec.port} (model: ${ec.model})`);
  embedIntentionalStop = false;
  // Capture the spawned process locally so a delayed exit from a superseded
  // process (e.g. a slow SIGKILL landing after a restart already spawned a new
  // one) cannot null the current process or schedule a spurious restart.
  const proc = spawn('bash', [startScript], { cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'pipe'], env, detached: false });
  embedProcess = proc;
  proc.stdout.on('data', (d) => addLog('embed', d));
  proc.stderr.on('data', (d) => addLog('embed', d));
  proc.on('exit', (code) => {
    if (embedProcess !== proc) return; // superseded by a newer process; ignore
    console.log(`[embed] embed server exited (code ${code})`);
    const wasIntentional = embedIntentionalStop;
    embedProcess = null;
    if (!wasIntentional) {
      // Auto-restart with a small backoff (mirrors the router's resiliency).
      setTimeout(() => { startEmbedServer(); }, 5000);
    }
  });
}

/** Stop the embed server (no auto-restart). */
async function stopEmbedServer() {
  if (embedProcess && !embedProcess.killed) {
    embedIntentionalStop = true;
    embedProcess.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 1500));
    if (embedProcess && !embedProcess.killed) embedProcess.kill('SIGKILL');
    embedProcess = null;
  }
}

/** Restart the embed server (used after the selected model changes). */
async function restartEmbedServer() {
  if (embedRestartInProgress) return;
  embedRestartInProgress = true;
  try { await stopEmbedServer(); startEmbedServer(); }
  finally { embedRestartInProgress = false; }
}

/** Fetch embed server health (null if down). */
async function getEmbedHealth() {
  const ec = resolveEmbedConfig(config, RUNTIME_ENV);
  if (!ec.runnable) return { status: 'disabled', model: ec.model || null, port: ec.port };
  try {
    const r = await fetch(`http://localhost:${ec.port}/health`, { signal: AbortSignal.timeout(3000) });
    const body = await r.json().catch(() => null);
    return { status: r.ok ? (body?.status || 'ok') : 'error', model: ec.model, port: ec.port };
  } catch {
    return { status: 'unavailable', model: ec.model, port: ec.port };
  }
}

// ── System 1 decision engine (laya-server container) ─────────────────────
/** Current decision engine config (config.json `decision` + DECISION_* env). */
function decisionConfig() {
  return resolveDecisionConfig(config, process.env);
}

/** Run a one-shot podman command (rm/stop); rejects on non-zero exit. */
function runPodman(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('podman', args, { stdio: 'ignore' });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`podman ${args[0]} exited ${code}`))));
  });
}

const decisionSupervisor = createDecisionSupervisor({
  spawn,
  runPodman,
  getConfig: decisionConfig,
  cacheDir: RUNTIME_PATHS.decisionDir,
  log: (msg) => addLog('decision', msg),
});

const decisionRouter = createDecisionRouter({
  supervisor: decisionSupervisor,
  getConfig: decisionConfig,
  updateConfig: (patch) => {
    config.decision = { ...(config.decision || {}), ...patch };
    saveConfig(config);
    if (patch.enabled === false) decisionSupervisor.stop().catch(() => {});
  },
  nodeName: () => describeNodeIdentity().name,
  memAvailableBytes,
  isLoopback: isLoopbackRequest,
  // W6-T3: only operator-configured decision.peers are tried before local;
  // this resolves a name-only peer entry against the fleet peers currently
  // advertising system_one. Read lazily — lastKnownPeers is declared with
  // `let` further below and refreshed on an interval; by the time a request
  // reaches this router the module has finished loading, so the closure sees
  // its current value rather than hitting the temporal dead zone.
  fleetPeers: () => lastKnownPeers
    .filter((peer) => peer.address && peerOffersDecision(peer))
    .map((peer) => ({ name: peer.txt?.name || peer.instance, url: `http://${peer.address}:${peer.port}` })),
});
app.use(decisionRouter);

/**
 * Route a request made to a `type: 'smart'` alias: ask System 1 (per the alias or
 * global provider) to classify the prompt, pick a candidate, stamp the
 * x-llama-smart-choice / x-llama-smart-reason headers, and return a
 * one-candidate AliasRouting for resolveRequestModel/resolveBackend, built by
 * {@link smartAliasRouting} (see its doc for the localTarget/I2 rationale).
 * @param {import('express').Request} req the request (body.model may be a smart alias)
 * @param {import('express').Response} res the response, for the headers
 * @param {'chat'|'completions'|'responses'|'messages'} endpoint body shape
 * @returns {Promise<AliasRouting|null>} null when body.model is not a routable smart alias
 */
async function smartRouting(req, res, endpoint) {
  const name = req.body?.model;
  if (typeof name !== 'string' || config.aliases?.[name]?.type !== 'smart') return null;
  const decision = resolveDecisionConfig(config, process.env);
  const inventory = buildAliasInventory();
  const routed = await routeSmartAlias({ name, endpoint, body: req.body }, {
    config,
    inventory,
    localBytes: localModelBytes(),
    defaultProvider: decision.provider,
    askSystem1: (questions, state, opts) => askSystem1(questions, state, opts, {
      fetchImpl: fetch, jevApiKey: decision.jevApiKey, jevModel: decision.jevModel,
      askLaya: (body, o) => decisionRouter.askLaya(body, o),
    }),
    warmSystem1: (provider) => {
      if (provider === 'jev' || !decision.runnable || memAvailableBytes() < decision.minFreeMemBytes) return;
      decisionSupervisor.ensureStarted().catch((err) => addLog('decision', `smart-alias warm-up failed: ${err.message}`));
    },
  });
  if (!routed) return null;
  const { candidate, reason } = routed;
  res.setHeader('x-llama-smart-choice', `${candidate.host}/${candidate.model}`);
  res.setHeader('x-llama-smart-reason', reason);
  addLog('backends', `smart alias '${name}' → ${candidate.host}/${candidate.model} (${reason})`);
  const candidates = resolveAliasCandidates(name, config, inventory);
  return smartAliasRouting(name, candidate, candidates, inventory);
}

// ── ds4-server supervisor (DeepSeek V4 Flash engine) ─────────────────────────
// A second supervised process alongside llama-server/embed. ds4-server is a
// single-model OpenAI-compatible engine with its own flag set and NO
// /health//slots//props — readiness is GET /v1/models. The state machine lives
// in ds4-supervisor.js (unit-tested); here we wire it to the real spawn/fetch,
// the shared restart governor, and a host-side kill that frees the ds4 port
// WITHOUT ever matching the llama-server process pattern.

/** Host-side reap of any ds4-server process + free the ds4 port. Never matches "llama-server". */
async function ds4RunKill() {
  const ds4 = resolveDs4Config(config, RUNTIME_ENV);
  // Primary: robust host-PID reap that waits until the ds4-server pids are gone (an 81GB
  // model takes real time to unmap). Exact comm match — never touches llama-server.
  const kill = await killEnginePidsRobust('ds4-server');
  await runKillCommand({ label: 'ds4 host fuser', command: `fuser -k ${ds4.port}/tcp 2>/dev/null || true`, useContainer: false });
  // Secondary container fallback only if a pid survived and the exec layer is healthy.
  if (!kill.ok && containerExecWedged < CONTAINER_EXEC_WEDGED_LIMIT) {
    console.warn(`[stop] ds4-server pids [${kill.remainingPids.join(', ')}] survived host SIGKILL — trying container pkill fallback`);
    await runKillCommand({ label: 'ds4 container pkill', command: 'pkill -9 -f "ds4-server" || true', useContainer: true });
  }
  return { ok: kill.ok, remainingPids: residentEnginePids('ds4-server') };
}

let ds4Supervisor = null;
/** Lazily construct the singleton ds4 supervisor (deps are defined by now). */
function getDs4Supervisor() {
  if (!ds4Supervisor) {
    ds4Supervisor = createDs4Supervisor({
      spawn,
      fetchFn: fetch,
      getConfig: () => config,
      env: RUNTIME_ENV,
      projectRoot: PROJECT_ROOT,
      restartDecision,
      restartDefaults: RESTART_DEFAULTS,
      log: (m) => console.log(m),
      addLog,
      runKill: ds4RunKill,
      // Same wedged-GPU signal the llama restart path uses: hold ds4 restarts for
      // the long wedgedCooldownMs when the exec/GPU layer is wedged (commit e960d04).
      getWedged: () => containerExecWedged >= CONTAINER_EXEC_WEDGED_LIMIT
        || consecutiveFailedRestarts >= FAILED_RESTART_LIMIT,
      now: () => Date.now(),
      // A crash-driven auto-restart or an explicit restart() (the ds4 auto-updater)
      // never went through activateDs4Exclusive, so ds4SwapPromise — the gate
      // handleChatCompletions/handleCompletions/handleResponses await before routing —
      // stayed null the whole time and requests were sent straight at a ds4-server
      // that was mid-restart, landing "model not found" instead of queueing. Arm the
      // SAME gate here (skip if a swap is already in flight) and clear it once the
      // restart reaches a terminal outcome, reusing waitDs4AttemptOutcome rather than
      // duplicating its health-poll loop.
      onRestartBegin: () => {
        if (ds4SwapPromise) return;
        let releaseGate;
        ds4SwapPromise = new Promise((resolve) => { releaseGate = resolve; });
        (async () => {
          try { await waitDs4AttemptOutcome(); }
          finally { releaseGate(); ds4SwapPromise = null; }
        })();
      },
    });
  }
  return ds4Supervisor;
}

/** Spawn the ds4 server for a ds4 preset (idempotent). */
function startDs4Server(preset) { return getDs4Supervisor().start(preset); }
/** Stop the ds4 server (no auto-restart) and free its port. */
async function stopDs4Server() { return getDs4Supervisor().stop(); }
/** Restart the ds4 server in place (governed by the ds4 supervisor). */
async function restartDs4Server(preset) { return getDs4Supervisor().restart(preset); }
/** Fetch ds4 server health (probe GET /v1/models; ds4 has no /health). */
async function getDs4Health() { return getDs4Supervisor().health(); }

// ── ds4 auto-updater (track upstream, rebuild, smoke, atomic swap) ───────────
// Keeps the local antirez/ds4 build current with github.com/antirez/ds4 without
// ever serving a broken binary. The pure state machine lives in ds4-updater.js
// (unit-tested); here we wire the real shell exec, a supervised ds4 restart, an
// idle probe (so the memory-hungry smoke+swap only runs with no in-flight
// requests — the 81GB model can't coexist with a resident big model), and a
// prominent alert sink. Versioned builds live under ~/.local/share/ds4/builds/
// with a `current` symlink that start-ds4.sh resolves for the binary path.

/** Absolute state dir for the ds4 updater (versioned builds + current symlink + state.json). */
const DS4_STATE_DIR = RUNTIME_PATHS.ds4StateDir;

/** Promisified shell exec returning {code,stdout,stderr}; never rejects (build/git steps
 *  report failure via a nonzero code the updater state machine handles). */
function ds4UpdaterExec(cmd, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    exec(cmd, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

/** Prominent alert sink for ds4 update failures (louder than a routine log line). */
function ds4UpdaterAlert(msg, meta) {
  console.error(`[ds4-update][ALERT] ${msg}`, meta || '');
  addLog('system', `⚠️ ds4 auto-update: ${msg}`);
}

let ds4Updater = null;
let ds4UpdateInFlight = false;
/** Lazily construct the singleton ds4 updater (config + deps are defined by now). */
function getDs4Updater() {
  if (!ds4Updater) {
    const ds4cfg = resolveDs4Config(config, RUNTIME_ENV);
    // Model for the smoke test: env override, else any configured ds4 preset's model,
    // else the documented DeepSeek V4 Flash GGUF under the ds4 gguf dir.
    let smokeModel = process.env.DS4_MODEL || '';
    if (!smokeModel) {
      const dp = Object.values(config.presets || {}).find((p) => isDs4Preset(p));
      if (dp?.modelPath) smokeModel = resolveDs4ModelPath(dp.modelPath, ds4cfg.ggufDir);
    }
    if (!smokeModel) {
      smokeModel = `${ds4cfg.ggufDir}/DeepSeek-V4-Flash-IQ2XXS-w2Q2K-AProjQ8-SExpQ8-OutQ8-chat-v2-imatrix.gguf`;
    }
    ds4Updater = createDs4Updater({
      exec: ds4UpdaterExec,
      isIdle: () => activeRequests.size === 0 && llamaQueue.active === 0 && llamaQueue.pending === 0,
      // Only restart ds4 if it is the running engine; otherwise the symlink flip
      // alone suffices and the next ds4 activation picks up `current`.
      restartDs4: async () => {
        if (currentEngine === ENGINE_TYPES.DS4 && getDs4Supervisor().isRunning()) {
          await restartDs4Server(getDs4Supervisor().getActivePreset());
        }
      },
      alert: ds4UpdaterAlert,
      log: (m) => console.log(m),
      addLog,
      paths: {
        repoDir: process.env.DS4_REPO_DIR || join(process.env.HOME || '/var/lib/llama-manager', 'workspace', 'ai', 'ds4'),
        stateDir: DS4_STATE_DIR,
        buildsDir: join(DS4_STATE_DIR, 'builds'),
        currentLink: join(DS4_STATE_DIR, 'current'),
        statePath: join(DS4_STATE_DIR, 'state.json'),
        modelPath: smokeModel,
      },
      buildContainer: process.env.DS4_BUILD_CONTAINER || 'llama-rocm-7rc-rocwmma',
      runContainer: ds4cfg.container,
    });
  }
  return ds4Updater;
}

// Status: current/upstream commit, last check, last result, history.
app.get('/api/ds4/update/status', (req, res) => {
  const packagedStatus = packagedDs4UpdateStatus(DISTRIBUTION_POLICY);
  if (packagedStatus) return res.json(packagedStatus);
  try { res.json(getDs4Updater().getStatus()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual "check now": git fetch + compare, no build. Cheap; runs synchronously.
app.post('/api/ds4/update/check', async (req, res) => {
  const rejection = packagedDs4UpdateRejection(DISTRIBUTION_POLICY, 'check');
  if (rejection) return res.status(rejection.status).json(rejection.body);
  try {
    const r = await getDs4Updater().check();
    res.json({ ...r, status: getDs4Updater().getStatus() });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual "update now": kick off build/smoke/swap in the BACKGROUND (a build can
// take minutes) and return 202 immediately; poll /status for progress. `force`
// rebuilds+swaps even when already up to date.
app.post('/api/ds4/update/apply', (req, res) => {
  const rejection = packagedDs4UpdateRejection(DISTRIBUTION_POLICY, 'apply');
  if (rejection) return res.status(rejection.status).json(rejection.body);
  const up = getDs4Updater();
  if (ds4UpdateInFlight) {
    return res.status(409).json({ error: 'ds4 update already in progress', status: up.getStatus() });
  }
  const force = req.body?.force === true;
  ds4UpdateInFlight = true;
  up.apply({ force })
    .catch((e) => console.error('[ds4-update] apply failed', e))
    .finally(() => { ds4UpdateInFlight = false; });
  res.status(202).json({ started: true, force, status: up.getStatus() });
});

// ── Exclusive-DS4-mode orchestration ─────────────────────────────────────────
// Verified pre-eviction on activation, verified reclaim on deactivation, and a
// swap gate so mid-swap requests are held (not 404'd). Pure decisions live in
// ds4-exclusive.js; here we wire them to the real stop/reclaim/spawn side effects.

/** Reclaim poll knobs. The 81GB ds4 model needs the kernel to actually free the
 *  pages the evicted llama model held before we spawn ds4 (which sets
 *  oom_score_adj=1000 and would be OOM-killed if we over-commit). */
const DS4_RECLAIM_TIMEOUT_MS = parseInt(process.env.DS4_RECLAIM_TIMEOUT_MS) || 180_000;
const DS4_RECLAIM_INTERVAL_MS = parseInt(process.env.DS4_RECLAIM_INTERVAL_MS) || 2000;
// HIP Strata waits only this long for its configured footprint after evicting llama, then
// starts at the largest expert cache that fits (docs/Designs/ResourceArbiter.md section 1).
const STRATA_HIP_SETTLE_MS = 30_000;
/** How long to wait for ds4 /v1/models readiness before releasing the swap gate. */
const DS4_READY_TIMEOUT_MS = parseInt(process.env.DS4_READY_TIMEOUT_MS) || 600_000;
const DS4_READY_INTERVAL_MS = parseInt(process.env.DS4_READY_INTERVAL_MS) || 3000;
/** Approx resident footprint of the embed server, counted in the eviction budget. */
const DS4_EMBED_APPROX_BYTES = 5 * 1024 * 1024 * 1024;
/** Fallback ds4 weight size when the GGUF can't be stat'd (DeepSeek V4 Flash q2 ~81GB). */
const DS4_MODEL_FALLBACK_BYTES = 81 * 1024 * 1024 * 1024;

/** Model names (normalized-compared) that route to the local ds4 engine. */
function ds4ModelIdsForPreset(presetId) {
  const preset = config.presets?.[presetId];
  if (!preset) return presetId ? [presetId] : [];
  const ids = [presetId, preset.name].filter(Boolean);
  const mp = preset.modelPath ? String(preset.modelPath).split('/').pop().replace(/\.gguf$/i, '') : '';
  if (mp) ids.push(mp);
  return ids;
}

/** Guard headroom in bytes (fraction of MemTotal the guard keeps free). */
function ds4HeadroomBytes() {
  const gc = guardCfg();
  // Small ABSOLUTE margin above the ds4 model's weight footprint that must be free
  // before spawn — NOT total*headroomFrac. The 80GB model is ~65% of RAM, so a
  // percentage headroom demands more free RAM than a shared box can provide and the
  // reclaim gate never opens (observed: target 99.4 GiB vs ~95 GiB achievable). The
  // mem-watchdog governs runtime growth. See guard.ds4ReclaimHeadroomGb.
  const gb = gc.ds4ReclaimHeadroomGb ?? 8;
  return Math.round(gb * 1024 * 1024 * 1024);
}

/**
 * Wait for the CURRENT adaptive-plan attempt to reach a terminal outcome: 'ready'
 * (ds4 answered /v1/models), 'load-failure' (the process exited before ever serving —
 * an OOM/crash at the ~80GB load tail), or 'timeout' (never became ready within the
 * ceiling). The adaptive controller advances on anything but 'ready'. Reuses the
 * supervisor's sawReady/exit signal — health() flips sawReady on a 200; isRunning()
 * goes false once the child exits.
 * @param {object} engine An EXCLUSIVE_ENGINES handle (its health() and supervisor() are polled).
 * @returns {Promise<'ready'|'load-failure'|'timeout'>}
 */
async function waitEngineAttemptOutcome(engine) {
  const start = Date.now();
  const sup = engine.supervisor();
  while (Date.now() - start < DS4_READY_TIMEOUT_MS) {
    let h;
    try { h = await engine.health(); } catch { /* not up yet */ }
    if (h?.status === 'ok') return 'ready';
    if (!sup.isRunning()) return 'load-failure'; // exited before serving = load failure
    await new Promise((r) => setTimeout(r, DS4_READY_INTERVAL_MS));
  }
  return 'timeout';
}

/** DS4 wrapper kept by name: waitEngineAttemptOutcome over the DS4 handle. */
async function waitDs4AttemptOutcome() { return waitEngineAttemptOutcome(EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4]); }

/**
 * Resolve the effective adaptive-activation settings for a ds4 preset: per-preset
 * overrides (stored under preset.config by the create handler, or accepted top-level
 * by a raw update) win over the resolved config.ds4 defaults.
 * @param {object} preset The ds4 preset.
 * @param {object} ds4cfg resolveDs4Config() result (defaults).
 * @returns {{minContext:number, ssdStreaming:string, ssdStreamingCacheExperts:string, adaptiveContext:boolean}}
 */
function ds4AdaptiveSettings(preset, ds4cfg) {
  const pc = preset.config || {};
  const pick = (k) => (pc[k] !== undefined && pc[k] !== null ? pc[k]
    : (preset[k] !== undefined && preset[k] !== null ? preset[k] : undefined));
  return {
    minContext: pick('minContext') ?? ds4cfg.minContext,
    ssdStreaming: pick('ssdStreaming') ?? ds4cfg.ssdStreaming,
    ssdStreamingCacheExperts: pick('ssdStreamingCacheExperts') ?? ds4cfg.ssdStreamingCacheExperts,
    adaptiveContext: pick('adaptiveContext') ?? ds4cfg.adaptiveContext,
  };
}

/**
 * Evict every local llama model (and, unless `keepEmbed`, the embed server) for an
 * exclusive engine: robust host-PID kill, one bounded retry for a survivor, then
 * wait for MemAvailable to reclaim to `targetBytes`. Never rolls back to llama;
 * the caller decides what a failed eviction means (see ds4ActivationDecision).
 * Shared by activateDs4Exclusive and the Strata HIP attempt.
 *
 * @param {{label:string, targetBytes:number, keepEmbed?:boolean, timeoutMs?:number}} opts `label` prefixes the log
 *   lines ('ds4'|'strata'); `timeoutMs` bounds the reclaim wait (default DS4_RECLAIM_TIMEOUT_MS).
 * @returns {Promise<{resident:number[], residentAfterEvict:boolean, reclaimOk:boolean}>}
 *   `resident` lists llama-server pids that survived; `reclaimOk` is only measured when none did.
 */
async function evictLlamaForExclusive({ label, targetBytes, keepEmbed = false, timeoutMs = DS4_RECLAIM_TIMEOUT_MS }) {
  await stopLlamaServer();
  if (!keepEmbed) {
    addLog('presets', `${label}: stopping embed server — does not fit the exclusive-${label.toUpperCase()} memory budget`);
    await stopEmbedServer();
  } else {
    addLog('presets', `${label}: keeping embed server resident (fits the memory budget)`);
  }

  let resident = residentEnginePids('llama-server');
  if (resident.length) {
    addLog('presets', `${label}: llama-server pids [${resident.join(', ')}] still resident after eviction — retrying robust host kill (staying exclusive, not resuming llama)`);
    await killEnginePidsRobust('llama-server');
    resident = residentEnginePids('llama-server');
  }
  const residentAfterEvict = resident.length > 0;

  // Only measure reclaim once the model process is actually gone.
  let reclaimOk = false;
  if (!residentAfterEvict) {
    addLog('presets', `${label}: waiting for memory reclaim — need MemAvailable ≥ ${gibStr(targetBytes)} GiB before spawn`);
    const poll = await pollForReclaim({
      readMemAvailable: memAvailableBytes,
      targetBytes,
      timeoutMs,
      intervalMs: DS4_RECLAIM_INTERVAL_MS,
    });
    reclaimOk = poll.ok;
    if (reclaimOk) addLog('presets', `${label}: reclaim verified (MemAvailable ${gibStr(poll.memAvailableBytes)} GiB ≥ ${gibStr(targetBytes)} GiB); spawning ${label === 'ds4' ? 'ds4-server' : label}`);
    else addLog('presets', `${label}: reclaim short (MemAvailable ${gibStr(poll.memAvailableBytes)} GiB < ${gibStr(targetBytes)} GiB after ${Math.round(poll.waitedMs / 1000)}s)`);
  }
  return { resident, residentAfterEvict, reclaimOk };
}

/**
 * Activate a ds4 preset in TRUE exclusive mode, hardened against the live-traffic
 * activation race (see task 7IPwBy3JqbPfBkDaf4LfL). Flip the engine to ds4 IMMEDIATELY
 * (so ensureModelServed early-returns and the request flood offloads instead of starting
 * a competing local llama load), robustly EVICT llama-server by host PID (waiting until
 * the model actually unmaps), verify no llama model is still resident AND that
 * MemAvailable reclaimed to (model + headroom) BEFORE spawning ds4, then run an
 * ADAPTIVE load ladder in the background (see ds4-adaptive.js): size a context that
 * fits from live MemAvailable, step it down on each actual OOM, and switch to SSD
 * expert-streaming when the non-streaming ladder bottoms out — settling on the first
 * config that serves and recording it (ds4SettledRuntime) for the UI + auto-restart.
 *
 * The eviction-phase rollback semantics are driven by ds4ActivationDecision():
 *   - A kill/reclaim HICCUP (a llama model that won't die → possible wedged GPU, or RAM
 *     that won't free in time) does NOT roll the box back to the llama router. Rolling
 *     back re-admits local loads and is exactly what OOM-killed ds4 in the field. Instead
 *     the box STAYS in exclusive-DS4 mode (engine=ds4, flood offloads) and the activation
 *     reports a 503; nothing reloads a llama model on top of the in-progress state.
 *   - Once eviction succeeds, the adaptive ladder owns the load. If EVERY attempt fails
 *     to serve, the box STAYS exclusive (engine=ds4, clean 503 for local ds4 requests) —
 *     it never rolls back to a competing local llama load. The supervisor's load-failure
 *     circuit breaker bounds any post-settle auto-restart thrash.
 *
 * @returns {Promise<{ok:true}|{ok:false,status:number,error:string,stayedExclusive?:boolean}>}
 */
async function activateDs4Exclusive(presetId, preset) {
  const ds4cfg = resolveDs4Config(config, RUNTIME_ENV);
  const modelAbs = resolveDs4ModelPath(preset.modelPath || '', ds4cfg.ggufDir);
  const ds4ModelBytes = ggufFileSizeBytes(modelAbs) || DS4_MODEL_FALLBACK_BYTES;
  const headroomBytes = ds4HeadroomBytes();
  const totalBytes = memTotalBytes();
  const keepEmbed = shouldKeepEmbedServer({
    allowEmbedServer: ds4cfg.allowEmbedServer,
    ds4ModelBytes, embedServerBytes: DS4_EMBED_APPROX_BYTES, totalBytes, headroomBytes,
  });

  // Flip engine + mode immediately so ensureModelServed early-returns and no new
  // local llama load can race the eviction. Held for the ENTIRE load window below.
  // Traffic is gated on ds4SwapPromise.
  currentMode = 'single';
  currentPreset = presetId;
  ds4ActivePresetId = presetId;
  ds4SwapGeneration += 1;
  currentEngine = ENGINE_TYPES.DS4;

  let releaseGate;
  ds4SwapPromise = new Promise((resolve) => { releaseGate = resolve; });
  const settleGate = () => { if (releaseGate) releaseGate(); ds4SwapPromise = null; };

  addLog('presets', `Activating ds4 EXCLUSIVE mode: ${preset.name} (evicting local models by host PID, verifying reclaim before spawn)`);

  // ── Eviction phase ──────────────────────────────────────────────────────────
  // Robust host-PID kill of llama-server (waits until gone), then a bounded retry
  // if a model survives the first SIGKILL window. A hiccup here NEVER rolls back.
  const targetBytes = reclaimTargetBytes({ ds4ModelBytes, headroomBytes });
  const { resident, residentAfterEvict, reclaimOk } = await evictLlamaForExclusive({ label: 'ds4', targetBytes, keepEmbed });

  // ── Decide whether eviction cleared the way to spawn ──────────────────────────
  const evict = ds4ActivationDecision({ residentAfterEvict, reclaimOk, spawnOk: undefined });
  if (evict.action === 'abort-stay-exclusive') {
    // STAY exclusive (engine remains ds4): the flood offloads to remotes and NOTHING
    // reloads a local llama model. Do NOT spawn ds4 (would OOM on top of the resident
    // model / short RAM). This is the anti-rollback that fixes the field OOM.
    settleGate();
    const msg = evict.reason === 'llama-wedged-resident'
      ? `ds4 activation blocked: llama-server pids [${resident.join(', ')}] would not die after SIGKILL (possible D-state / wedged GPU). NOT spawning ds4 on top; box stays in exclusive-DS4 offload mode. Manual recovery may be needed (restart llama-manager / SIGKILL gpu-manager).`
      : `ds4 activation deferred: memory did not reclaim to ${gibStr(targetBytes)} GiB before spawn; NOT spawning ds4 to avoid OOM/swap. Box stays in exclusive-DS4 offload mode; retry once RAM frees.`;
    addLog('presets', msg);
    return { ok: false, status: 503, error: msg, stayedExclusive: true };
  }

  // ── Adaptive spawn phase (eviction truly succeeded: no resident model + RAM free) ─
  // Build a memory-fit attempt ladder from LIVE MemAvailable + the weight size: a
  // descending non-streaming context ladder, then (when allowed) an SSD-streaming
  // ladder that re-raises context. The controller drives the retries; the supervisor's
  // own auto-restart breaker is suppressed during the plan (planMode) and becomes the
  // backstop only after settle. currentEngine stays ds4 for the WHOLE plan, so a
  // request flood keeps offloading and never re-admits a competing local llama load.
  const adaptive = ds4AdaptiveSettings(preset, ds4cfg);
  // Context target: an explicit preset value wins, then the system-wide
  // contextSize, and only then the adaptive floor.
  //
  // The system setting was missing from this chain, and a DS4 preset selected
  // from the model list carries no `context` of its own (the adaptive
  // controller sets DS4_CTX per attempt), so DS4 always fell through to
  // minContext — 8192. Raising the system context to 65536 moved the router but
  // left DS4 rejecting anything over 8k, with nothing in the settings UI to
  // explain why. The ladder below still steps the target down when the memory
  // budget cannot hold it, so honouring the setting requests more context
  // without promising it.
  const targetContext = Number(preset.context)
    || Number(config.contextSize)
    || adaptive.minContext;
  const plan = planDs4Attempts({
    configuredContext: targetContext,
    minContext: adaptive.minContext,
    availBytes: memAvailableBytes(),
    weightBytes: ds4ModelBytes,
    kvBytesPerToken: ds4cfg.kvBytesPerToken,
    safetyBytes: ds4cfg.safetyBytes,
    ssdStreamingMode: adaptive.ssdStreaming,
    streamingWeightBytes: ds4cfg.streamingWeightBytes,
    ssdStreamingCacheExperts: adaptive.ssdStreamingCacheExperts,
    adaptiveContext: adaptive.adaptiveContext,
  });
  const target = { context: targetContext, ssdStreamingMode: adaptive.ssdStreaming, minContext: adaptive.minContext };
  ds4SettledRuntime = { target, effective: null, status: 'loading', plannedAttempts: plan.length, attemptsMade: 0, settledAt: null };
  addLog('presets', `ds4: adaptive plan (${plan.length} attempt${plan.length === 1 ? '' : 's'}): ${plan.map((a) => `${a.context}${a.ssdStreaming ? '/stream' : ''}`).join(' → ')}`);

  // Run the ladder in the background, holding the swap gate until it settles or
  // exhausts. Return {ok:true} now — the activate response reports the plan started;
  // the flood is held on ds4SwapPromise until a settled ds4-server is serving.
  (async () => {
    const sup = getDs4Supervisor();
    try {
      const result = await runDs4AdaptivePlan({
        attempts: plan,
        startAttempt: (attempt) => {
          addLog('presets', `ds4: trying ctx=${attempt.context}${attempt.ssdStreaming ? ` + SSD streaming (cache ${attempt.cacheExperts})` : ''}`);
          sup.start(preset, { planMode: true, override: attempt });
        },
        waitForOutcome: () => waitDs4AttemptOutcome(),
        // Propagate stopDs4Server()'s confirmation rather than swallowing it: an
        // {ok:false} (old process/port not confirmed dead — D-state/wedged) must
        // abort the ladder instead of spawning a second ds4-server on top of it.
        // See runDs4AdaptivePlan's stop-unconfirmed handling.
        stopAttempt: async () => {
          try { return await stopDs4Server(); } catch { return { ok: true, remainingPids: [] }; }
        },
        onAttempt: (attempt, i) => {
          if (i > 0) addLog('presets', `ds4: previous attempt failed to load; stepping to attempt ${i + 1}/${plan.length}`);
        },
      });
      if (result.ok) {
        sup.endPlan({ settled: result.settled });
        ds4SettledRuntime = {
          target,
          effective: { context: result.settled.context, ssdStreaming: result.settled.ssdStreaming, cacheExperts: result.settled.cacheExperts },
          status: 'ready', plannedAttempts: plan.length, attemptsMade: result.attemptsMade, settledAt: Date.now(),
        };
        rememberExclusivePreset(presetId);
        addLog('presets', `ds4: SETTLED — serving at ctx=${result.settled.context}${result.settled.ssdStreaming ? ` with SSD streaming (cache ${result.settled.cacheExperts})` : ' (no streaming)'} after attempt ${result.attemptsMade}/${plan.length}`);
      } else {
        // Aborted without serving — either every attempt was tried (exhausted) or a
        // stop between attempts couldn't confirm the old process/port was actually
        // gone (stop-unconfirmed, see runDs4AdaptivePlan). STAY exclusive (engine=ds4)
        // either way: the flood offloads / returns a clean 503 — never re-admit a
        // local llama load.
        sup.endPlan({ settled: null });
        try { await stopDs4Server(); } catch { /* already gone */ }
        const status = result.reason === 'stop-unconfirmed' ? 'stop-unconfirmed' : 'exhausted';
        ds4SettledRuntime = {
          target, effective: null, status,
          plannedAttempts: plan.length, attemptsMade: result.attemptsMade, settledAt: Date.now(),
        };
        if (status === 'stop-unconfirmed') {
          // Do NOT blame OOM here — this is a DIFFERENT failure: the previous
          // ds4-server (or its port) could not be confirmed dead between attempts,
          // so the ladder stopped rather than risk two engines fighting over the
          // GPU/port. Misreporting this as "OOM at the load tail" is exactly the
          // kind of misdiagnosis that cost hours tonight.
          addLog('presets', `ds4 activation aborted after attempt ${result.attemptsMade}/${plan.length}: the previous ds4-server process/port could not be confirmed stopped (possible D-state/wedged GPU). Box stays in exclusive-DS4 offload mode; local ds4 requests get a clean 503. Manual recovery may be needed.`);
        } else {
          addLog('presets', `ds4 activation exhausted all ${plan.length} attempt(s) without serving (OOM at the load tail each time). Box stays in exclusive-DS4 offload mode; local ds4 requests get a clean 503. Consider a dedicated box, a higher minContext floor, or forcing SSD streaming (ssdStreaming='on').`);
        }
      }
    } catch (err) {
      sup.endPlan({ settled: null });
      addLog('presets', `ds4 adaptive plan errored: ${err.message}; staying exclusive`);
    } finally {
      settleGate();
    }
  })();

  return { ok: true };
}

/**
 * Deactivate exclusive DS4 mode: stop ds4-server, free its port, flip the engine
 * back to llama, and VERIFY ds4's ~81GB actually reclaimed (to a headroom target)
 * before the caller starts llama-server. Gated on ds4SwapPromise so mid-swap
 * requests wait. Best-effort reclaim wait — llama's own preflight guard re-checks
 * per-model on the next request.
 */
/** How long to let in-flight ds4 requests finish before evicting anyway (ms). */
const DS4_DRAIN_MAX_WAIT_MS = 300000;

/**
 * Wait for ds4-server to finish answering before it is stopped.
 *
 * Eviction used to consult only the memory budget, so a request for a model
 * that did not fit beside DS4 would SIGKILL ds4-server mid-answer. Observed on
 * hardware: a long-context request was 87 seconds into its prefill when a
 * competing `default-small` request evicted DS4, and the caller received
 * `ds4-server request failed: fetch failed`. The expensive work was discarded
 * and the failure looked like a backend fault rather than a scheduling choice.
 *
 * The wait is bounded. A wedged request must not pin DS4 forever and starve the
 * model waiting for its memory, so past DS4_DRAIN_MAX_WAIT_MS eviction proceeds
 * regardless — the old behaviour, but as a last resort instead of the default.
 *
 * @returns {Promise<void>} Resolves once ds4 is idle or the deadline passes.
 */
async function drainExclusiveRequests(engine, maxWaitMs = DS4_DRAIN_MAX_WAIT_MS) {
  const startedAt = Date.now();
  let announced = false;
  for (;;) {
    const inFlight = ds4InFlightCount(activeRequests.values(), engine.type);
    const readiness = ds4EvictionReadiness({
      inFlight,
      waitedMs: Date.now() - startedAt,
      maxWaitMs,
      label: engine.type,
    });
    if (readiness.evict) {
      if (announced) {
        console.log(`[${engine.type}] ${readiness.reason}`);
        addLog('presets', `${engine.type}: ${readiness.reason}`);
      }
      return;
    }
    if (!announced) {
      announced = true;
      console.log(`[${engine.type}] ${readiness.reason}`);
      addLog('presets', `${engine.type}: ${readiness.reason}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/**
 * Deactivate an exclusive engine: drain its in-flight requests, stop it
 * (verified), clear its routing state, flip the engine back to llama and wait
 * for its memory to reclaim. Mid-swap requests are held on the engine's gate.
 *
 * @param {object} engine An EXCLUSIVE_ENGINES handle.
 * @returns {Promise<void>}
 */
async function deactivateExclusive(engine) {
  const settleGate = engine.armSwapGate({ force: true });
  try {
    addLog('presets', `${engine.type}: deactivating exclusive mode — stopping ${engine.type === 'ds4' ? 'ds4-server' : engine.type} and verifying reclaim`);
    await drainExclusiveRequests(engine);
    await engine.stop();
    engine.clear(); // no longer serving: drop runtime state, stop claiming its model routes locally
    if (config.lastExclusivePreset) { delete config.lastExclusivePreset; saveConfig(config); } // deliberate: do not re-activate at boot
    currentEngine = ENGINE_TYPES.LLAMA;
    const targetBytes = ds4HeadroomBytes();
    const poll = await pollForReclaim({
      readMemAvailable: memAvailableBytes,
      targetBytes,
      timeoutMs: DS4_RECLAIM_TIMEOUT_MS,
      intervalMs: DS4_RECLAIM_INTERVAL_MS,
    });
    if (poll.ok) addLog('presets', `${engine.type}: reclaim after deactivation verified (MemAvailable ${gibStr(poll.memAvailableBytes)} GiB)`);
    else addLog('presets', `${engine.type}: reclaim after deactivation still short (MemAvailable ${gibStr(poll.memAvailableBytes)} GiB); llama preflight guard will gate the next load`);
  } finally {
    settleGate();
  }
}

/** Deactivate exclusive DS4 mode. Name kept for callers/tests; see deactivateExclusive. */
function deactivateDs4Exclusive() { return deactivateExclusive(EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4]); }

// ── Strata engine (exclusive; HIP backend) ────────────────────────────────────
// Qwen3.8 Flash Next served by Strata's python front (serve/server.py), managed
// like DS4: exclusive, verified-reclaim eviction, swap gate, one generation slot.
// The pure pieces live in strata-engine.js; the supervisor is the generic
// createEngineSupervisor. Contract: docs/Designs/StrataEngine.md.
// CUDA runs on the 3090 through a GPU reservation lease (STRATA_HOLDER); strataBackendTick
// swaps CUDA <-> HIP with hysteresis (docs/Designs/StrataEngine.md section 8).

let strataSupervisor = null;

/**
 * Host-side reap of every `strata` process plus the Strata port. Matches the
 * exact comm 'strata', never 'llama-server'.
 * @returns {Promise<{ok:boolean, remainingPids:number[]}>} Confirmation the engine is gone.
 */
async function strataRunKill() {
  const cfg = strataConfig();
  const kill = await killEnginePidsRobust('strata');
  await runKillCommand({ label: 'strata host fuser', command: `fuser -k ${cfg.port}/tcp 2>/dev/null || true`, useContainer: false });
  return { ok: kill.ok, remainingPids: residentEnginePids('strata') };
}

/**
 * Lazily construct the singleton Strata supervisor. It spawns server.py directly
 * (argv, no shell) with a per-backend generated config JSON, and treats /health
 * as ready only once the model has loaded (strataHealthReady).
 * @returns {ReturnType<typeof createEngineSupervisor>}
 */
function getStrataSupervisor() {
  if (!strataSupervisor) {
    strataSupervisor = createEngineSupervisor({
      label: 'strata',
      processName: 'strata',
      launch: (preset, override) => {
        const cfg = strataConfig();
        const backend = override?.backend || 'hip';
        const path = strataConfigPath(cfg, backend);
        mkdirSync(cfg.dataDir, { recursive: true });
        writeFileSync(path, JSON.stringify(strataServerConfig({ cfg, preset, backend, expertCache: override?.expertCache }), null, 2));
        const spec = strataLaunchSpec({ cfg, configPath: path });
        return { cmd: spec.cmd, args: spec.args, opts: { cwd: spec.cwd, env: { ...RUNTIME_ENV } } };
      },
      probe: async ({ fetchFn, port }) => {
        const r = await fetchFn(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3000) });
        if (!r.ok) return { status: 'error' };
        const body = await r.json().catch(() => null);
        return {
          status: strataHealthReady(body) ? 'ok' : 'loading',
          detail: { loaded: body?.loaded === true, maxContext: Number(body?.max_context) || 0 },
        };
      },
      port: () => strataConfig().port,
      maxLoadFailures: () => config.guard?.strataMaxLoadFailures ?? 2,
      spawn,
      fetchFn: fetch,
      getConfig: () => config,
      restartDecision,
      restartDefaults: RESTART_DEFAULTS,
      log: (m) => console.log(m),
      addLog,
      runKill: strataRunKill,
      getWedged: () => containerExecWedged >= CONTAINER_EXEC_WEDGED_LIMIT
        || consecutiveFailedRestarts >= FAILED_RESTART_LIMIT,
      now: () => Date.now(),
      // A crash-driven auto-restart never went through activateStrataExclusive; arm the
      // same gate so requests queue behind the reload instead of hitting a loading engine.
      onRestartBegin: () => {
        const settle = EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA].armSwapGate();
        if (!settle) return;
        (async () => {
          try { await waitEngineAttemptOutcome(EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA]); }
          finally { settle(); }
        })();
      },
    });
  }
  return strataSupervisor;
}

/**
 * Release Strata's CUDA reservation lease, if it holds one, and forget the card. Idempotent.
 * Never restarts llama: Strata's drain marked no engine to bring back (it restarts lazily).
 */
function releaseStrataCudaLease() {
  const id = strataState.cudaLeaseId;
  if (!id) return;
  gpuReservations.release(id);
  gpuDrainStoppedEngine.delete(id);
  strataState.cudaLeaseId = null;
  strataState.cudaCard = null;
}

/**
 * Stop the Strata engine (verified: SIGTERM, SIGKILL, then comm + port reap), then release
 * the CUDA reservation lease: only once the stop is confirmed, since an unconfirmed engine
 * may still own the card.
 * @returns {Promise<{ok:boolean, remainingPids:number[]}>}
 */
async function stopStrataServer() {
  const result = await getStrataSupervisor().stop();
  if (result?.ok !== false) releaseStrataCudaLease();
  return result;
}

/**
 * Sample the foreign compute processes on the NVIDIA card. Deliberately independent of the
 * `nvidiaSmiUsable` latch (R20): a hiccup here means "blind" (null), never a disabled probe.
 * @returns {Promise<Array<{pid:number,name:string,usedBytes:number}>|null>} Null when unreadable.
 */
function sampleStrataComputeApps() {
  return new Promise((resolve) => {
    exec('nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits',
      { encoding: 'utf-8', timeout: 5000 },
      (err, stdout) => resolve(err ? null : parseComputeApps(stdout)));
  });
}

/**
 * Whether another pending/held claim on the CUDA pool would not yield to Strata.
 * @param {object} cfg Resolved Strata config with `cuda` set.
 * @returns {boolean}
 */
function strataCudaBlocked(cfg) {
  return blockingClaim(gpuReservations.list({ gpu: cfg.cuda.gpuPool }), cfg.cuda.reservationPriority, strataState.cudaLeaseId);
}

/** A restart of a serving HIP engine waits this long to keep its size (grow-back, prefill wedge). */
const STRATA_RESTART_KEEP_WAIT_MS = 30_000;

/**
 * Choose the HIP expert cache once llama is evicted: strataHipExpertCache's sizing with this
 * host's MemAvailable, reclaim poll and Pods release (sizeStrataHipCache in strata-engine.js;
 * docs/Designs/ResourceArbiter.md section 1).
 * @param {object} cfg Resolved Strata config with `hip`.
 * @param {number} headroomBytes Free memory kept beside Strata.
 * @param {{keepAtLeast?: number, maxSlots?: number}} [opts] A restart's previous size, and a cap
 *   (a grow restart's decided size).
 * @returns {Promise<{slots:number|null, reason:string}>} the size to launch, or null (refuse).
 */
function sizeHipCacheNow(cfg, headroomBytes, { keepAtLeast = 0, maxSlots = Infinity } = {}) {
  return sizeStrataHipCache({
    hip: cfg.hip, headroomBytes, keepAtLeast, maxSlots,
    readMemAvailable: memAvailableBytes,
    waitForBytes: async (targetBytes, timeoutMs) => (await pollForReclaim({
      readMemAvailable: memAvailableBytes, targetBytes, timeoutMs, intervalMs: DS4_RECLAIM_INTERVAL_MS,
    })).ok,
    releaseIdle: releaseIdlePodsWorkers,
    keepWaitMs: STRATA_RESTART_KEEP_WAIT_MS, floorWaitMs: DS4_RECLAIM_TIMEOUT_MS,
    log: (msg) => addLog('presets', `strata: ${msg}`),
  });
}

/**
 * Start one Strata backend attempt. Reaps stray `strata` pids (a previous manager
 * instance's orphans, since KillMode=process), then for HIP always evicts llama with
 * verified reclaim, then spawns. Never throws.
 *
 * @param {object} preset The strata preset.
 * @param {{backend:'hip'|'cuda', keepAtLeast?:number, maxSlots?:number}} attempt The backend to try;
 *   for HIP, a restart's previous size and a cap on the new one (sizeHipCacheNow).
 * @returns {Promise<{ok:true}|{ok:false, abort:boolean, reason:string}>} `abort` ends the whole ladder.
 */
async function startStrataAttempt(preset, { backend, keepAtLeast = 0, maxSlots = Infinity }) {
  const cfg = strataConfig();
  try {
    // 0. A missing interpreter fails every backend the same way: abort the ladder before
    // evicting llama or taking a CUDA lease for a spawn that cannot succeed.
    if (!existsSync(cfg.pythonPath)) {
      addLog('presets', `strata: pythonPath ${cfg.pythonPath} does not exist; aborting activation`);
      return { ok: false, abort: true, reason: 'python-missing' };
    }
    // 1. Reap strays; a survivor means a wedged resident engine: do not spawn on top of it.
    if (residentEnginePids('strata').length) {
      addLog('presets', `strata: stray strata pids [${residentEnginePids('strata').join(', ')}] resident before spawn — reaping`);
      await killEnginePidsRobust('strata');
      await runKillCommand({ label: 'strata host fuser', command: `fuser -k ${cfg.port}/tcp 2>/dev/null || true`, useContainer: false });
      if (residentEnginePids('strata').length) {
        addLog('presets', 'strata activation blocked: a stray strata process would not die after SIGKILL (possible D-state / wedged GPU). Box stays in exclusive-Strata mode; manual recovery may be needed.');
        return { ok: false, abort: true, reason: 'strata-wedged-resident' };
      }
    }
    let residentBytes;
    let evictNeeded = true;
    let reclaimTimeoutMs = DS4_RECLAIM_TIMEOUT_MS;
    const launch = { backend };
    if (backend === 'cuda' && cfg.cuda) {
      // 2. CUDA: take the 3090 through the GPU reservation state machine, drain it, and
      // evict llama only when host RAM is short (llama may co-reside on the iGPU).
      const skip = (reason) => {
        releaseStrataCudaLease();
        strataState.cudaFailedAt = Date.now();
        addLog('presets', `strata: cuda attempt skipped (${reason})`);
        return { ok: false, abort: false, reason };
      };
      let lease;
      try {
        lease = gpuReservations.reserve({
          gpu: cfg.cuda.gpuPool, holder: STRATA_HOLDER, priority: cfg.cuda.reservationPriority,
          ttlMs: null, noWait: true, reason: 'strata cuda',
        });
      } catch (err) {
        return skip(`cuda-reserve-failed:${err.code || err.message}`);
      }
      strataState.cudaLeaseId = lease.id;
      strataState.cudaCard = lease.card;
      if (!lease.card) return skip('cuda-no-card');
      await runGpuDrain(lease.id);
      const waited = await waitForGpuReservation(lease.id, GPU_DRAIN_INFLIGHT_WAIT_MS + 30_000);
      if (waited.status !== 200) return skip(`cuda-not-held:${waited.status}`);
      gpuDrainStoppedEngine.delete(lease.id); // Strata restarts llama itself, lazily
      if (strataState.runtime) strataState.runtime.expertCache = null; // the HIP adaptive size does not apply on CUDA
      residentBytes = cfg.cuda.hostResidentBytes;
      evictNeeded = memAvailableBytes() < residentBytes + ds4HeadroomBytes();
    } else if (backend === 'hip' && cfg.hip) {
      // 3. HIP: unified memory, so llama is always evicted (verified reclaim), like DS4. The
      // configured cache is a target: after a short settle Strata starts at whatever fits
      // (strataHipExpertCache, docs/Designs/ResourceArbiter.md section 1).
      releaseStrataCudaLease();
      residentBytes = cfg.hip.residentBytes;
      reclaimTimeoutMs = STRATA_HIP_SETTLE_MS;
    } else {
      return { ok: false, abort: false, reason: `backend-unavailable:${backend}` };
    }
    if (evictNeeded) {
      const headroomBytes = ds4HeadroomBytes();
      const targetBytes = reclaimTargetBytes({ ds4ModelBytes: residentBytes, headroomBytes });
      const keepEmbed = shouldKeepEmbedServer({
        allowEmbedServer: resolveDs4Config(config, RUNTIME_ENV).allowEmbedServer,
        ds4ModelBytes: residentBytes, embedServerBytes: DS4_EMBED_APPROX_BYTES,
        totalBytes: memTotalBytes(), headroomBytes,
      });
      const { resident, residentAfterEvict, reclaimOk } = await evictLlamaForExclusive({ label: 'strata', targetBytes, keepEmbed, timeoutMs: reclaimTimeoutMs });
      let fit = null;
      if (backend === 'hip' && !residentAfterEvict) {
        fit = await sizeHipCacheNow(cfg, headroomBytes, { keepAtLeast, maxSlots });
        addLog('presets', `strata: hip expert cache ${fit.slots ?? 'refused'} (${fit.reason})`);
        if (fit.slots !== null) {
          launch.expertCache = fit.slots;
          if (strataState.runtime) strataState.runtime.expertCache = { configured: cfg.hip.expertCache, effective: fit.slots, reason: fit.reason, at: Date.now() };
        }
      }
      const evict = ds4ActivationDecision({ residentAfterEvict, reclaimOk: fit ? fit.slots !== null : reclaimOk, spawnOk: undefined });
      if (evict.action === 'abort-stay-exclusive') {
        addLog('presets', evict.reason === 'llama-wedged-resident'
          ? `strata activation blocked: llama-server pids [${resident.join(', ')}] would not die after SIGKILL. NOT spawning Strata on top; box stays in exclusive-Strata offload mode.`
          : `strata activation deferred: memory did not reclaim to ${gibStr(targetBytes)} GiB before spawn; NOT spawning Strata. Box stays in exclusive-Strata offload mode; retry once RAM frees.`);
        releaseStrataCudaLease();
        return { ok: false, abort: true, reason: evict.reason };
      }
    }

    // 4. Spawn on the chosen backend; the override makes a post-settle auto-restart reuse it.
    // MemAvailable now is the baseline recordStrataHipFootprint measures the real footprint against.
    strataState.memAvailableBeforeSpawn = memAvailableBytes();
    if (strataState.runtime) strataState.runtime.backend = backend;
    getStrataSupervisor().start(preset, { planMode: true, override: launch });
    return { ok: true };
  } catch (err) {
    addLog('presets', `strata: ${backend} attempt could not start: ${err.message}`);
    return { ok: false, abort: true, reason: `start-error:${err.message}` };
  }
}

/**
 * On a HIP settle, record the measured footprint (MemAvailable drop since spawn) beside
 * the estimate the reclaim gate used, and log both so `hip.baseGb` can be recalibrated.
 * @param {object} runtime The Strata runtime that just settled ready.
 * @param {object} cfg Resolved Strata config.
 */
function recordStrataHipFootprint(runtime, cfg) {
  if (runtime.backend !== 'hip' || !cfg.hip || !strataState.memAvailableBeforeSpawn) return;
  const effective = runtime.expertCache?.effective ?? cfg.hip.expertCache;
  runtime.hipFootprint = { estimatedBytes: strataHipFootprintBytes({ expertCache: effective, baseBytes: cfg.hip.baseBytes }), measuredBytes: strataState.memAvailableBeforeSpawn - memAvailableBytes() };
  addLog('presets', `strata: hip footprint measured ${gibStr(runtime.hipFootprint.measuredBytes)} GiB (MemAvailable drop) vs estimated ${gibStr(runtime.hipFootprint.estimatedBytes)} GiB`);
}

let strataPriorityWarned = false;
/** Log once when the configured CUDA lease priority sits outside the intended band (pin < ours < Pods 80). */
function warnStrataCudaPriority(cfg) {
  if (strataPriorityWarned || !cfg.cuda) return;
  const pin = gpuPinPlan.find((p) => p.id === cfg.cuda.gpuPool)?.priority;
  const prio = cfg.cuda.reservationPriority;
  if ((pin != null && prio <= pin) || prio >= 80) {
    strataPriorityWarned = true;
    addLog('presets', `strata: cuda.reservationPriority ${prio} should be above the ${cfg.cuda.gpuPool} pin priority${pin != null ? ` (${pin})` : ''} and below 80 (Pods)`);
  }
}

/**
 * Take Strata off the CUDA card: drain in-flight requests (bounded), abort what remains,
 * then a verified stop that releases the lease. Returns once Strata no longer holds the card.
 *
 * Called from a swap (pass its `swapGate`) or, without one, from a preemption: it then arms
 * the swap gate itself (waiting out any swap or load in flight) and, once the card is free,
 * starts the HIP load in the background under that same gate.
 *
 * @param {string} reason Why Strata is leaving.
 * @param {{swapGate?: ?function}} [opts] The caller's settle function when it already holds the gate.
 * @returns {Promise<void>}
 */
async function strataLeaveCuda(reason, { swapGate = null, drainMs = null } = {}) {
  const eng = EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA];
  let settle = swapGate;
  if (!settle) {
    while (!(settle = eng.armSwapGate())) await strataState.swapPromise;
    if (!strataState.cudaLeaseId) { settle(); return; } // already off the card
    strataState.swapGeneration += 1;
    if (strataState.runtime) strataState.runtime.status = 'swapping';
  }
  try {
    addLog('presets', `strata: leaving cuda (${reason})`);
    await drainExclusiveRequests(eng, drainMs ?? strataConfig().policy.drainMaxWaitMs);
    for (const entry of activeRequests.values()) {
      if (entry.backend === 'strata') entry.abortController?.abort();
    }
    const stopped = await stopStrataServer();
    if (stopped?.ok === false) {
      throw Object.assign(new Error('strata stop unconfirmed'), { stopUnconfirmed: true });
    }
  } catch (err) {
    if (!swapGate) settle();
    throw err;
  }
  if (!swapGate) runStrataLoadPhase('hip', reason, settle);
}

/**
 * Background load phase of a swap, run with the swap gate held and settled at the end.
 * @param {'cuda'|'hip'} target Preferred backend; a failed CUDA return falls back to HIP.
 * @param {string} reason Why the swap happened.
 * @param {function} settle The gate's settle function.
 * @param {{hipAttempts?: Array<{keepAtLeast?: number, maxSlots?: number}>}} [opts] For a restart of a
 *   serving HIP engine: its HIP attempts in order (e.g. the grown size, then the previous size).
 */
function runStrataLoadPhase(target, reason, settle, { hipAttempts = [{}] } = {}) {
  const runtime = strataState.runtime;
  (async () => {
    try {
      // Setup lives inside the try: a throw here must still settle the gate.
      const cfg = strataConfig();
      const preset = config.presets?.[strataState.activePresetId];
      const hip = cfg.hip ? hipAttempts.map((a) => ({ backend: 'hip', ...a })) : [];
      const attempts = (target === 'hip' ? hip : [cfg.cuda && { backend: 'cuda' }, ...hip]).filter(Boolean);
      if (!preset || !runtime || attempts.length === 0) {
        if (runtime) Object.assign(runtime, { status: 'exhausted', backend: null, settledAt: Date.now(), reason: 'swap-no-backend' });
        return;
      }
      addLog('presets', `strata: swapping to ${target} (${reason})`);
      const sup = getStrataSupervisor();
      const eng = EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA];
      const result = await runDs4AdaptivePlan({
        attempts,
        startAttempt: async (attempt) => {
          addLog('presets', `strata: trying ${attempt.backend}`);
          const started = await startStrataAttempt(preset, attempt);
          if (started.ok === false) pushCapped(runtime.attempts, { backend: attempt.backend, outcome: started.reason });
          return started;
        },
        waitForOutcome: async (attempt) => {
          const outcome = await waitEngineAttemptOutcome(eng);
          pushCapped(runtime.attempts, { backend: attempt.backend, outcome });
          return outcome;
        },
        stopAttempt: async () => {
          if (strataState.cudaLeaseId) strataState.cudaFailedAt = Date.now(); // next attempt is HIP
          try { return await stopStrataServer(); } catch { return { ok: true, remainingPids: [] }; }
        },
        onAttempt: (attempt, i) => {
          if (i > 0) addLog('presets', `strata: previous attempt failed to load; stepping to attempt ${i + 1}/${attempts.length}`);
        },
      });
      if (result.ok) {
        sup.endPlan({ settled: result.settled });
        Object.assign(runtime, { status: 'ready', backend: result.settled.backend, settledAt: Date.now() });
        recordStrataHipFootprint(runtime, cfg);
        rememberExclusivePreset(runtime.presetId);
        addLog('presets', `strata: SETTLED — serving on ${result.settled.backend} after attempt ${result.attemptsMade}/${attempts.length}`);
      } else {
        sup.endPlan({ settled: null });
        try { await stopStrataServer(); } catch { /* already gone */ }
        Object.assign(runtime, {
          status: result.reason === 'stop-unconfirmed' ? 'stop-unconfirmed' : 'exhausted',
          backend: null, settledAt: Date.now(), reason: result.reason,
        });
        addLog('presets', `strata activation did not serve (${result.reason}). Box stays in exclusive-Strata offload mode; local strata requests get a clean 503. Re-activate the preset to retry.`);
      }
    } catch (err) {
      getStrataSupervisor().endPlan({ settled: null });
      Object.assign(runtime, { status: 'exhausted', backend: null, settledAt: Date.now(), reason: err.message });
      addLog('presets', `strata swap errored: ${err.message}; staying exclusive`);
    } finally {
      settle();
    }
  })();
}

/**
 * Swap Strata between CUDA and HIP, one swap at a time (the swap gate is the lock). The
 * leave phase is awaited; the load phase continues in the background with the gate held, so
 * requests arriving mid-swap queue behind it.
 *
 * @param {'cuda'|'hip'} target Backend to move to.
 * @param {string} reason Why.
 * @param {{settle?: ?function, hipAttempts?: Array<{keepAtLeast?: number, maxSlots?: number}>, drainMs?: ?number}} [opts]
 *   `settle`: a gate the caller already armed (the prefill-wedge restart); `hipAttempts`: the HIP
 *   attempts of a restart (runStrataLoadPhase); `drainMs`: drain bound (0 for a wedged engine).
 * @returns {Promise<void>} Resolves when the leave phase is done; returns at once if a swap is in flight.
 */
async function strataSwapBackend(target, reason, { settle: armed = null, hipAttempts = [{}], drainMs = null } = {}) {
  const settle = armed || EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA].armSwapGate();
  if (!settle) return;
  const runtime = strataState.runtime;
  strataState.swapGeneration += 1;
  if (runtime) runtime.status = 'swapping';
  try {
    await strataLeaveCuda(reason, { swapGate: settle, drainMs }); // drain + abort + verified stop; also serves HIP -> CUDA
  } catch (err) {
    addLog('presets', `strata: leave phase failed (${err.message})`);
    if (runtime) Object.assign(runtime, { status: err.stopUnconfirmed ? 'stop-unconfirmed' : 'exhausted', backend: null, settledAt: Date.now(), reason: err.message });
    settle();
    return;
  }
  runStrataLoadPhase(target, reason, settle, { hipAttempts });
}

/**
 * Hold Strata's lane after a prefill cancel: reserve its single generation slot at the front of
 * the exclusive queue, so requests already queued for Strata wait instead of being sent into a
 * possibly wedged engine. Only Strata traffic waits: no swap gate is armed, so llama and remote
 * requests carry on.
 * @returns {{slot: Promise<?number>, controller: AbortController}} the hold.
 */
function holdStrataLane() {
  const controller = new AbortController();
  const slot = ds4Queue.acquire({
    model: 'strata-prefill-watchdog', endpoint: 'prefill-watchdog', priority: 'realtime', front: true, signal: controller.signal,
  }).catch(() => null);
  return { slot, controller };
}

/**
 * Release a lane hold from holdStrataLane: drop its reservation if still pending, else free the slot.
 * @param {?{slot: Promise<?number>, controller: AbortController}} hold the hold.
 * @returns {Promise<void>}
 */
async function releaseStrataLaneHold(hold) {
  if (!hold) return;
  hold.controller.abort();
  const id = await hold.slot;
  if (id != null) ds4Queue.release(id);
}

/**
 * Read the `live` block of Strata's JSON GET /metrics (state, prompt_read, prompt_total).
 * @param {number} port Strata's port.
 * @returns {Promise<?object>} the block, or null when Strata does not answer within 3 s.
 */
async function readStrataLive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/metrics`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(3000) });
    return r.ok ? (await r.json())?.live ?? null : null;
  } catch {
    return null;
  }
}

const podsReleaseState = {};

/** Host names this machine answers to, for configWriteTrusted. */
function configWriteLocalNames() {
  const h = systemHostname();
  return ['localhost', h, `${h}.local`];
}
/**
 * Ask the Pods coordinator to release this node's idle workers (behind config.podsRelease and
 * PODS_API_KEY, rate-limited; see pods-release.js). Logs what happened; never throws.
 * @param {string} reason Why the memory is needed.
 * @returns {Promise<{sent:boolean, released:string[], detail:string}>}
 */
async function releaseIdlePodsWorkers(reason) {
  const r = await requestPodsIdleRelease({ config, env: process.env, reason, fetchFn: fetch, state: podsReleaseState, now: Date.now() });
  if (r.sent) addLog('presets', `pods: asked the coordinator to release idle workers (${reason}): ${r.detail}`);
  return r;
}

let strataTickRunning = false;
/**
 * Periodic CUDA/HIP policy poll, called from the GPU sweep timer. Samples foreign compute
 * VRAM, asks {@link strataBackendDecision}, records `runtime.cuda`, and swaps when told to.
 * Non-reentrant; a no-op unless Strata is ready, CUDA is configured and no swap is in flight.
 * First, an `exhausted` runtime is re-activated with backoff (exclusive-recovery.js).
 * @returns {Promise<void>}
 */
async function strataBackendTick() {
  const cfg = strataConfig();
  const runtime = strataState.runtime;
  if (currentEngine === ENGINE_TYPES.STRATA && runtime && !strataState.swapPromise) {
    const rec = exclusiveRecoveryDecision({ status: runtime.status, state: strataState.recovery, now: Date.now(), reason: runtime.reason ?? null });
    strataState.recovery = rec.state;
    const preset = config.presets?.[runtime.presetId];
    if (rec.action === 'retry' && preset) {
      const msg = `strata: runtime exhausted since ${new Date(rec.state.since).toISOString()} (${rec.state.lastReason || 'unknown'}); auto re-activation attempt ${rec.state.attempts}, next in ${Math.round((rec.state.nextAt - Date.now()) / 60000)} min if it fails`;
      console.warn(`[strata] ${msg}`);
      addLog('presets', msg);
      activateStrataSingleFlight(runtime.presetId, preset).catch((err) => addLog('presets', `strata: auto re-activation failed to start: ${err.message}`));
      return;
    }
  }
  if (currentEngine === ENGINE_TYPES.STRATA && runtime?.status === 'ready' && !strataState.swapPromise) {
    // The supervisor gave up (load-failure breaker / governor): a ready runtime over a dead
    // engine would hold the CUDA lease forever. Debounced past the 3 s auto-restart delay.
    if (getStrataSupervisor().isRunning()) strataState.deadSinceMs = 0;
    else if (!strataState.deadSinceMs) strataState.deadSinceMs = Date.now();
    else if (Date.now() - strataState.deadSinceMs > 30000) {
      strataState.deadSinceMs = 0;
      Object.assign(runtime, { status: 'exhausted', backend: null, settledAt: Date.now(), reason: 'engine-stopped' });
      releaseStrataCudaLease();
      addLog('presets', 'strata: engine is no longer running and is not restarting; marked exhausted and released the CUDA lease. Re-activate the preset to retry.');
      return;
    }
  }
  if (currentEngine === ENGINE_TYPES.STRATA && runtime?.status === 'ready'
    && (strataState.prefillHold || (!strataState.swapPromise && ds4Queue.active > 0))) {
    // Prefill-hang watchdog (docs/Designs/ResourceArbiter.md section 4). The verdict is bound to the
    // request holding the exclusive slot. A cancel fails that request (never replayed) and holds
    // Strata's lane (its slot, front of the queue) so no queued request is sent into a possibly
    // wedged engine; progress or leaving 'reading' releases it; a confirmed wedge arms the swap
    // gate, aborts the queued Strata requests (they replay after the restart) and restarts.
    const holder = [...ds4Queue.activeItems.values()].find((item) => item.activeReqId != null);
    const pf = strataPrefillVerdict({
      live: await readStrataLive(cfg.port), prev: strataState.prefillWatch, reqId: holder?.activeReqId ?? null,
      now: Date.now(), stallMs: cfg.policy.prefillStallMs,
    });
    strataState.prefillWatch = pf.state;
    if (pf.action === 'cancel') {
      addLog('presets', `strata prefill stalled: ${pf.reason}; cancelling request ${holder?.activeReqId ?? '?'} and holding the lane`);
      strataState.prefillHold = holdStrataLane();
      if (holder) activeRequests.get(holder.activeReqId)?.abortController?.abort(prefillStalledError(pf.reason));
    } else if (pf.action === 'restart') {
      const hold = strataState.prefillHold;
      strataState.prefillHold = null;
      strataState.prefillWatch = null;
      addLog('presets', `strata prefill ${pf.reason}; restarting on ${runtime.backend}`);
      // Arm the gate first so the queued requests aborted next are replayed after the restart (they
      // have sent nothing); then free the slot, which none of them can now take.
      const settle = EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA].armSwapGate();
      if (settle) for (const entry of activeRequests.values()) if (entry.backend === 'strata') entry.abortController?.abort();
      await releaseStrataLaneHold(hold);
      if (!settle) return; // a swap already in flight restarts the engine itself
      const size = runtime.expertCache?.effective;
      await strataSwapBackend(runtime.backend, 'prefill-wedged', {
        settle, drainMs: 0, hipAttempts: [size ? { keepAtLeast: size, maxSlots: size } : {}],
      });
      return;
    } else if (strataState.prefillHold && !pf.state?.cancelledAt) {
      addLog('presets', `strata prefill: engine recovered after the cancel (${pf.reason}); releasing the lane`);
      const hold = strataState.prefillHold;
      strataState.prefillHold = null;
      await releaseStrataLaneHold(hold);
    }
  } else {
    if (strataState.prefillHold) {
      const hold = strataState.prefillHold;
      strataState.prefillHold = null;
      await releaseStrataLaneHold(hold);
    }
    strataState.prefillWatch = null;
  }
  if (currentEngine === ENGINE_TYPES.STRATA && runtime?.status === 'ready' && runtime.backend === 'hip'
    && runtime.expertCache && cfg.hip && !strataState.swapPromise) {
    // Grow a shrunk HIP cache back toward its target once memory frees and Strata is idle
    // (docs/Designs/ResourceArbiter.md section 1); the swap path drains, stops and reloads.
    const grow = strataGrowDecision({
      effective: runtime.expertCache.effective, configured: cfg.hip.expertCache, minSlots: cfg.hip.minExpertCache,
      availableBytes: memAvailableBytes(), baseBytes: cfg.hip.baseBytes, headroomBytes: ds4HeadroomBytes(),
      growMarginBytes: cfg.hip.growMarginBytes,
      busy: ds4Queue.active > 0 || ds4Queue.pending > 0 || [...activeRequests.values()].some((r) => r.backend === 'strata'),
      idleSinceMs: strataState.growIdleSinceMs, settledAt: runtime.settledAt ?? 0,
      now: Date.now(), growCooldownMs: cfg.hip.growCooldownMs,
    });
    strataState.growIdleSinceMs = grow.idleSinceMs;
    if (grow.action === 'grow') {
      addLog('presets', `strata: ${grow.reason}; restarting on hip between requests`);
      // Launch at most at the decided size (which left the grow margin free); if that load fails,
      // fall back to the size it was serving at instead of going exhausted.
      const prev = runtime.expertCache.effective;
      await strataSwapBackend('hip', grow.reason, {
        hipAttempts: [{ keepAtLeast: prev, maxSlots: grow.slots }, { keepAtLeast: prev, maxSlots: prev }],
      });
      return;
    }
  }
  if (strataTickRunning || currentEngine !== ENGINE_TYPES.STRATA || runtime?.status !== 'ready'
    || !cfg.cuda || strataState.swapPromise) return;
  strataTickRunning = true;
  try {
    const otherVramBytes = otherComputeVramBytes(await sampleStrataComputeApps(), [
      'strata', 'ggml-rpc-server', 'rpc-server', basename(cfg.cuda.exe), basename(cfg.pythonPath),
    ]);
    if (currentEngine !== ENGINE_TYPES.STRATA || strataState.runtime !== runtime
      || runtime.status !== 'ready' || strataState.swapPromise) return; // changed while sampling
    const now = Date.now();
    const lease = strataState.cudaLeaseId ? gpuReservations.get(strataState.cudaLeaseId) : null;
    const decision = strataBackendDecision({
      backend: runtime.backend, cudaConfigured: true, leaseState: lease?.state ?? null,
      blocking: strataCudaBlocked(cfg), otherVramBytes,
      baselineBytes: cfg.policy.idleBaselineBytes, growthBytes: cfg.policy.yieldGrowthBytes,
      idleSinceMs: strataState.idleSinceMs, cudaFailedAt: strataState.cudaFailedAt,
      busy: [...activeRequests.values()].some((r) => r.backend === 'strata'),
      now, returnAfterMs: cfg.policy.returnToCudaAfterMs,
    });
    strataState.idleSinceMs = decision.idleSinceMs;
    runtime.cuda = {
      leaseId: strataState.cudaLeaseId, leaseState: lease?.state ?? null, otherVramBytes,
      idleSinceMs: decision.idleSinceMs, cudaFailedAt: strataState.cudaFailedAt,
      lastDecision: { action: decision.action, reason: decision.reason, at: now },
    };
    if (decision.action === 'yield-to-hip') await strataSwapBackend('hip', decision.reason);
    else if (decision.action === 'return-to-cuda') {
      // A failed CUDA return falls back to HIP: keep the HIP size it was serving at.
      const size = runtime.expertCache?.effective;
      await strataSwapBackend('cuda', decision.reason, { hipAttempts: [size ? { keepAtLeast: size } : {}] });
    }
  } finally {
    strataTickRunning = false;
  }
}

/** In-flight Strata activation ({presetId, promise}), so concurrent callers share one flip. */
let strataActivating = null;

/**
 * Single-flight front for activateStrataExclusive: activateStrataExclusive awaits (nvidia-smi
 * sampling, DS4 deactivation) before it flips currentEngine and arms the swap gate, so two
 * concurrent callers would otherwise run two ladders and stomp each other's gate and CUDA lease.
 * A concurrent call for the same preset joins the in-flight one; a different preset is refused.
 *
 * @param {string} presetId preset to activate.
 * @param {object} preset the preset body.
 * @returns {Promise<{ok: boolean, status?: number, error?: string}>} the activation result.
 */
function activateStrataSingleFlight(presetId, preset) {
  if (strataActivating) {
    if (strataActivating.presetId === presetId) return strataActivating.promise;
    return Promise.resolve({ ok: false, status: 409, error: `Strata activation of '${strataActivating.presetId}' is already in progress` });
  }
  const promise = activateStrataExclusive(presetId, preset).finally(() => { strataActivating = null; });
  strataActivating = { presetId, promise };
  return promise;
}

/**
 * Activate a Strata preset in exclusive mode. Mirrors activateDs4Exclusive: flip the
 * engine and arm the swap gate immediately (so a request flood offloads instead of
 * racing a llama load), then run the attempt ladder in the background and settle the
 * gate. Failure stays exclusive (status 'exhausted'/'stop-unconfirmed', local Strata
 * requests get a 503); it never rolls back to a competing llama load.
 *
 * @param {string} presetId The strata preset id.
 * @param {object} preset The strata preset.
 * @returns {Promise<{ok:true}|{ok:false,status:number,error:string}>}
 */
async function activateStrataExclusive(presetId, preset) {
  const cfg = strataConfig();
  if (!cfg.enabled || !(cfg.cuda || cfg.hip)) {
    return { ok: false, status: 503, error: `Strata is not configured: ${[cfg.reason || 'no usable backend (cuda or hip) for this build', ...cfg.warnings].join('; ')}` };
  }
  const now = Date.now();
  const admission = cudaAdmission({
    cudaConfigured: !!cfg.cuda,
    blocking: cfg.cuda ? strataCudaBlocked(cfg) : false,
    otherVramBytes: cfg.cuda ? otherComputeVramBytes(await sampleStrataComputeApps()) : null,
    baselineBytes: cfg.policy.idleBaselineBytes, growthBytes: cfg.policy.yieldGrowthBytes,
    cudaFailedAt: strataState.cudaFailedAt, now, returnAfterMs: cfg.policy.returnToCudaAfterMs,
  });
  const attempts = [admission.admit && { backend: 'cuda' }, cfg.hip && { backend: 'hip' }].filter(Boolean);
  if (cfg.cuda) addLog('presets', `strata: cuda ${admission.admit ? 'admitted' : 'not admitted'} (${admission.reason})`);
  if (attempts.length === 0) {
    return { ok: false, status: 503, error: `Strata is not configured: cuda unavailable (${admission.reason}) and hip is not configured` };
  }
  warnStrataCudaPriority(cfg);
  const eng = EXCLUSIVE_ENGINES[ENGINE_TYPES.STRATA];
  if (currentEngine === ENGINE_TYPES.DS4) await deactivateDs4Exclusive();

  currentMode = 'single';
  currentPreset = presetId;
  strataState.activePresetId = presetId;
  strataState.swapGeneration += 1;
  currentEngine = ENGINE_TYPES.STRATA;
  const settleGate = eng.armSwapGate({ force: true });
  const runtime = { status: 'loading', presetId, backend: null, attempts: [], settledAt: null, cuda: null };
  strataState.runtime = runtime;
  // Deactivation (engine.clear()) or a newer activation replaces strataState.runtime;
  // this ladder must then neither start its next backend nor touch the engine.
  const superseded = () => strataState.runtime !== runtime || currentEngine !== ENGINE_TYPES.STRATA;
  addLog('presets', `Activating Strata EXCLUSIVE mode: ${preset.name} (evicting local models by host PID, verifying reclaim before spawn)`);

  (async () => {
    const sup = getStrataSupervisor();
    try {
      // Re-activation of a running engine is a restart: the spawn path reaps strays.
      if (sup.isRunning()) { try { await stopStrataServer(); } catch { /* already gone */ } }
      const result = await runDs4AdaptivePlan({
        attempts,
        startAttempt: async (attempt) => {
          if (superseded()) return { ok: false, reason: 'superseded' };
          addLog('presets', `strata: trying ${attempt.backend}`);
          const started = await startStrataAttempt(preset, attempt);
          if (started.ok === false) pushCapped(runtime.attempts, { backend: attempt.backend, outcome: started.reason });
          return started;
        },
        waitForOutcome: async (attempt) => {
          const outcome = await waitEngineAttemptOutcome(eng);
          pushCapped(runtime.attempts, { backend: attempt.backend, outcome });
          return outcome;
        },
        stopAttempt: async () => {
          if (superseded()) return { ok: true, remainingPids: [] }; // not a CUDA failure; the engine is not ours
          if (strataState.cudaLeaseId) strataState.cudaFailedAt = Date.now(); // next attempt is HIP
          try { return await stopStrataServer(); } catch { return { ok: true, remainingPids: [] }; }
        },
        onAttempt: (attempt, i) => {
          if (i > 0) addLog('presets', `strata: previous attempt failed to load; stepping to attempt ${i + 1}/${attempts.length}`);
        },
      });
      if (superseded()) {
        if (!strataState.runtime) sup.endPlan({ settled: null });
        addLog('presets', 'strata: activation superseded mid-load (deactivated or replaced); leaving the engine to its new owner');
        return;
      }
      if (result.ok) {
        sup.endPlan({ settled: result.settled });
        Object.assign(runtime, { status: 'ready', backend: result.settled.backend, settledAt: Date.now() });
        recordStrataHipFootprint(runtime, cfg);
        rememberExclusivePreset(runtime.presetId);
        addLog('presets', `strata: SETTLED — serving on ${result.settled.backend} after attempt ${result.attemptsMade}/${attempts.length}`);
      } else {
        sup.endPlan({ settled: null });
        try { await stopStrataServer(); } catch { /* already gone */ }
        Object.assign(runtime, {
          status: result.reason === 'stop-unconfirmed' ? 'stop-unconfirmed' : 'exhausted',
          backend: null, settledAt: Date.now(), reason: result.reason,
        });
        addLog('presets', `strata activation did not serve (${result.reason}). Box stays in exclusive-Strata offload mode; local strata requests get a clean 503. Re-activate the preset to retry.`);
      }
    } catch (err) {
      sup.endPlan({ settled: null });
      Object.assign(runtime, { status: 'exhausted', backend: null, settledAt: Date.now(), reason: err.message });
      addLog('presets', `strata activation errored: ${err.message}; staying exclusive`);
    } finally {
      settleGate();
    }
  })();

  return { ok: true };
}

// Start llama server in router mode (multi-model)
app.post('/api/server/start', async (req, res) => {
  idleShutdown = false;
  // Switching to router while an exclusive engine (ds4/strata) owns the box reverses
  // exclusive mode first (stop it, verify its memory reclaimed) so llama and the
  // engine never over-commit RAM.
  if (activeExclusive()) {
    await activeExclusive().deactivate();
  }
  await stopLlamaServer();

  try {
    currentMode = 'router';
    currentPreset = null;

    const startScript = join(PROJECT_ROOT, 'start-llama.sh');
    // Same ordering constraint as the restart path: the endpoint must be known before the
    // preset that names its device is written.
    const accelEnv = await gpuAcceleratorEnv();
    const env = {
      ...RUNTIME_ENV,
      MODELS_DIR,
      MODELS_MAX: String(config.modelsMax || 2),
      CONTEXT: String(config.contextSize || 8192),
      PORT: String(LLAMA_PORT),
      NO_WARMUP: config.noWarmup ? '1' : '',
      FLASH_ATTN: config.flashAttn ? '1' : '',
      GPU_LAYERS: String(config.gpuLayers || 99),
      MODELS_PRESET: writeModelsPresetFile(undefined, { rpcEndpoint: accelEnv.LLAMA_RPC_ENDPOINT || null }),
      LOAD_MODE: resolveLoadMode(),
      CONTEXT_MODE: resolveContextMode(),
      HF_TOKEN: resolveHfToken(config, process.env),
      // The GPU pin and duo accelerator, exactly as the restart path carries them; both
      // spread empty when neither is configured.
      ...gpuPinEnv(),
      ...accelEnv
    };

    llamaProcess = spawnLlamaChild(startScript, env);

    llamaProcess.stdout.on('data', (data) => {
      addLog('llama', data);
    });
    llamaProcess.stderr.on('data', (data) => {
      addLog('llama', data);
    });

    attachLlamaExitHandler(llamaProcess);
    intentionalStop = false;

    res.json({ success: true, mode: 'router', pid: llamaProcess.pid });
    restoreDesiredResidentModels().catch((error) => {
      console.error(`[residency] Router-start restore failed: ${error.message}`);
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Activate a preset (single-model mode)
app.post('/api/presets/:presetId/activate', async (req, res) => {
  const { presetId } = req.params;

  // Look up preset in config
  const preset = config.presets ? config.presets[presetId] : null;

  if (!preset) {
    return res.status(404).json({ error: `Preset '${presetId}' not found` });
  }

  const removedDesiredModels = desiredResidentModels().filter((model) => !presetServesModel(preset, model));
  const mutation = residencyMutationDecision({
    removedModels: removedDesiredModels,
    desiredModels: desiredResidentModels(),
  });
  if (!mutation.allowed) {
    return sendBlockedResidency(res, blockedResidencyRouting({
      protectedModel: mutation.protectedModel,
    }));
  }

  // ── ds4 engine preset ──────────────────────────────────────────────────────
  // TRUE exclusive mode: pre-evict all local llama models with VERIFIED memory
  // reclaim before spawning ds4 (its 81GB model + gpt-oss-120b cannot coexist in
  // 124GB), keep/drop the embed server per the budget, and hold mid-swap traffic
  // on ds4SwapPromise until ds4 is ready. See activateDs4Exclusive().
  if (isDs4Preset(preset)) {
    console.log(`[presets] Activating ds4 preset (exclusive): ${presetId} with model ${preset.modelPath}`);
    // The two exclusive engines never co-reside: reverse Strata first.
    if (currentEngine === ENGINE_TYPES.STRATA) await activeExclusive().deactivate();
    const result = await activateDs4Exclusive(presetId, preset);
    if (result.ok) {
      return res.json({
        success: true,
        mode: 'single',
        engine: ENGINE_TYPES.DS4,
        preset,
        pid: getDs4Supervisor().getPid()
      });
    }
    return res.status(result.status || 500).json({ error: result.error });
  }

  // ── strata engine preset ───────────────────────────────────────────────────
  // Exclusive like ds4: evict llama with verified reclaim, then load Strata in the
  // background while mid-swap traffic is held on the Strata gate.
  if (isStrataPreset(preset)) {
    console.log(`[presets] Activating strata preset (exclusive): ${presetId}`);
    const result = await activateStrataSingleFlight(presetId, preset);
    if (result.ok) {
      return res.json({
        success: true,
        mode: 'single',
        engine: ENGINE_TYPES.STRATA,
        preset,
        pid: getStrataSupervisor().getPid()
      });
    }
    return res.status(result.status || 500).json({ error: result.error });
  }

  // ── llama engine preset ────────────────────────────────────────────────────
  // If we were serving an exclusive engine, reverse exclusive mode with the same
  // verified-reclaim discipline (stop it, free its port, confirm its memory is
  // released) before we start a llama model, so the engines never co-reside /
  // over-commit RAM.
  if (activeExclusive()) {
    await activeExclusive().deactivate();
  }

  await stopLlamaServer();

  try {
    currentMode = 'single';
    currentPreset = presetId;
    ds4ActivePresetId = null;  // a llama preset now owns the box
    strataState.activePresetId = null;
    currentEngine = ENGINE_TYPES.LLAMA;

    // All presets use the same script with environment variables
    const startScript = join(PROJECT_ROOT, 'start-preset.sh');
    const env = {
      ...RUNTIME_ENV,
      PORT: String(LLAMA_PORT),
      MODELS_DIR,
      // Use HF_REPO if available, otherwise MODEL_PATH
      HF_REPO: preset.hfRepo || '',
      MODEL_PATH: preset.hfRepo ? '' : (preset.modelPath || ''),
      CONTEXT: String(preset.context || 0),
      TEMP: String(preset.config?.temp ?? 0.7),
      TOP_P: String(preset.config?.topP ?? 1.0),
      TOP_K: String(preset.config?.topK ?? 20),
      MIN_P: String(preset.config?.minP ?? 0),
      CHAT_TEMPLATE_KWARGS: preset.config?.chatTemplateKwargs || '',
      EXTRA_SWITCHES: preset.config?.extraSwitches || '--jinja'
    };

    const modelInfo = preset.hfRepo || preset.modelPath;
    console.log(`[presets] Activating preset: ${presetId} with model ${modelInfo}`);
    console.log(`[presets] EXTRA_SWITCHES: ${env.EXTRA_SWITCHES}`);
    addLog('presets', `Activating preset: ${preset.name}`);
    addLog('presets', `EXTRA_SWITCHES: ${env.EXTRA_SWITCHES}`);

    llamaProcess = spawnLlamaChild(startScript, env);

    llamaProcess.stdout.on('data', (data) => {
      addLog('llama', data);
    });
    llamaProcess.stderr.on('data', (data) => {
      addLog('llama', data);
    });

    attachLlamaExitHandler(llamaProcess);
    intentionalStop = false;

    res.json({
      success: true,
      mode: 'single',
      preset: preset,
      pid: llamaProcess.pid
    });
  } catch (error) {
    currentMode = 'router';
    currentPreset = null;
    res.status(500).json({ error: error.message });
  }
});

// Stop llama server
app.post('/api/server/stop', async (req, res) => {
  if (!llamaProcess || llamaProcess.killed) {
    currentMode = 'router';
    currentPreset = null;
    return res.json({ success: true, message: 'Server not running' });
  }

  await stopLlamaServer();
  currentMode = 'router';
  currentPreset = null;

  res.json({ success: true });
});

/**
 * Report whether any DS4 GGUF weight file is present in the configured directory.
 *
 * The DS4 enable-gate is otherwise a pure memory test, which is not enough on
 * its own: an appliance ships the ds4-server binary without the weights, so a
 * memory-only check offers an engine that cannot start.
 *
 * @param {string} ggufDir Directory DS4 weights are expected in.
 * @returns {boolean} True when at least one .gguf file is readable there.
 */
function ds4WeightsPresent(ggufDir) {
  if (!ggufDir) return false;
  try {
    return readdirSync(ggufDir).some((f) => f.toLowerCase().endsWith('.gguf'));
  } catch {
    // Missing or unreadable directory means no usable weights, which is exactly
    // what the gate needs to know.
    return false;
  }
}

// Update llama.cpp - pull latest and rebuild
let llamaUpdateProcess = null;
let llamaUpdateStatus = { status: 'idle', output: '', startedAt: null, completedAt: null };

app.get('/api/llama/update/status', (req, res) => {
  res.json(packagedLlamaUpdateStatus(DISTRIBUTION_POLICY) || llamaUpdateStatus);
});

/** Start and observe the mutable-checkout llama.cpp updater. */
function startLlamaSourceUpdate() {
  llamaUpdateStatus = { status: 'updating', output: '', startedAt: new Date().toISOString(), completedAt: null };

  const distrobox = existsSync('/usr/local/bin/distrobox') ? '/usr/local/bin/distrobox' : 'distrobox';
  const spec = createLlamaSourceUpdateSpec(RUNTIME_ENV, {
    distrobox,
    containerName: CONTAINER_NAME,
  });

  llamaUpdateProcess = spawn(spec.command, spec.args, {
    env: {
      ...RUNTIME_ENV,
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'
    }
  });

  llamaUpdateProcess.stdout.on('data', (data) => {
    const text = data.toString();
    llamaUpdateStatus.output += text;
    addLog('update', text);
    broadcast({ type: 'llama_update', data: { output: text, status: 'updating' } });
  });

  llamaUpdateProcess.stderr.on('data', (data) => {
    const text = data.toString();
    llamaUpdateStatus.output += text;
    addLog('update', text);
    broadcast({ type: 'llama_update', data: { output: text, status: 'updating' } });
  });

  llamaUpdateProcess.on('close', (code) => {
    llamaUpdateStatus.completedAt = new Date().toISOString();
    if (code === 0) {
      llamaUpdateStatus.status = 'success';
      addLog('update', 'llama.cpp update completed successfully');
    } else {
      llamaUpdateStatus.status = 'failed';
      addLog('update', `llama.cpp update failed with code ${code}`);
    }
    broadcast({ type: 'llama_update', data: { status: llamaUpdateStatus.status, code } });
    llamaUpdateProcess = null;
  });
}

app.post('/api/llama/update', async (req, res) => {
  const result = await beginLlamaUpdate({
    policy: DISTRIBUTION_POLICY,
    updateInProgress: Boolean(llamaUpdateProcess && !llamaUpdateProcess.killed),
    serverRunning: Boolean(llamaProcess && !llamaProcess.killed),
    stopServer: async () => {
      addLog('update', 'Stopping llama server before update...');
      await stopLlamaServer();
    },
    startSourceUpdate: startLlamaSourceUpdate,
  });

  res.status(result.status).json(result.body);
});

/**
 * Flattens nested GGUF files into a managed model directory and removes empty
 * non-cache subdirectories after all placement succeeds.
 *
 * @param {string} targetDir Managed model directory to finalize.
 * @returns {number} Number of nested GGUF files discovered.
 * @throws {Error} When local filesystem traversal or placement fails.
 */
function flattenGgufFiles(targetDir) {
  try {
    const findGgufRecursive = (dir, depth = 0) => {
      const files = [];
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          // Only recurse into non-hidden directories
          files.push(...findGgufRecursive(fullPath, depth + 1));
        } else if (entry.isFile() && entry.name.endsWith('.gguf') && depth > 0) {
          // Only collect GGUF files that are nested (depth > 0)
          files.push({ path: fullPath, name: entry.name });
        }
      }
      return files;
    };

    const nestedFiles = findGgufRecursive(targetDir);

    for (const file of nestedFiles) {
      const destPath = join(targetDir, file.name);
      if (!existsSync(destPath)) {
        console.log(`[download] Flattening: ${file.path} -> ${destPath}`);
        renameSync(file.path, destPath);
      } else {
        console.log(`[download] Skipping flatten (exists): ${file.name}`);
      }
    }

    // Clean up empty subdirectories (not .cache)
    const cleanEmptyDirs = (dir) => {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) {
          const subDir = join(dir, entry.name);
          cleanEmptyDirs(subDir);
          // Remove if empty
          try {
            const remaining = readdirSync(subDir);
            if (remaining.length === 0) {
              rmdirSync(subDir);
              console.log(`[download] Removed empty dir: ${subDir}`);
            }
          } catch (e) { /* ignore */ }
        }
      }
    };
    cleanEmptyDirs(targetDir);

    return nestedFiles.length;
  } catch (error) {
    console.error(`[download] Error flattening files: ${error.message}`);
    throw error;
  }
}

/**
 * Reports whether another managed download may still write beneath a target.
 * Completed, failed, and cancelled peers no longer rely on its nested paths.
 *
 * @param {string} downloadId Current download identifier.
 * @param {string} targetDir Shared managed model directory.
 * @returns {boolean} True while a same-target peer is starting or downloading.
 */
function hasActiveDownloadPeer(downloadId, targetDir) {
  for (const [peerId, peer] of downloadProcesses) {
    if (peerId !== downloadId && peer.targetDir === targetDir &&
        (peer.status === 'starting' || peer.status === 'downloading')) {
      return true;
    }
  }
  return false;
}

/**
 * Shared HuggingFace download runner used by /api/pull (→ ~/models) and
 * /api/ds4/download (→ the dedicated ds4 ggufDir). Dedup-checks an in-flight
 * download, spawns `hf download` (PTY for live progress bars, plain
 * child_process fallback), parses progress/completion into the downloadProcesses
 * map, flattens nested GGUFs on success, and writes the HTTP response. The CALLER
 * chooses repo/includePatterns/downloadId/targetDir — this function never picks
 * the directory, so each caller fully controls (and isolates) its write target.
 * @param {import('express').Response} res
 * @param {{downloadId:string, repo:string, includePatterns:string[], targetDir:string}} spec
 */
function handleHfDownload(res, { downloadId, repo, includePatterns, targetDir }) {
  if (downloadProcesses.has(downloadId)) {
    const existing = downloadProcesses.get(downloadId);
    if (existing.status === 'downloading' || existing.status === 'starting') {
      return res.json({
        success: true,
        downloadId,
        status: 'already_downloading',
        progress: existing.progress
      });
    }
  }

  const downloadInfo = {
    progress: 0,
    status: 'starting',
    output: '',
    error: null,
    startedAt: new Date().toISOString(),
    targetDir
  };
  downloadProcesses.set(downloadId, downloadInfo);

  try {
    // targetDir is chosen by the caller (~/models/<repo> for llama, the ds4
    // ggufDir for ds4) — this runner never writes outside it.
    mkdirSync(targetDir, { recursive: true });

    // Build include arguments for hf download
    const includeArgs = includePatterns.flatMap(p => ['--include', p]);
    const hfArgs = [
      'download', repo,
      ...includeArgs,
      '--local-dir', targetDir
    ];

    // Refuse before spawning: node-pty reports a missing binary as exit 1, not
    // 127, so without this the operator gets "check the output for a network or
    // model-path issue" for a downloader that was never installed. The appliance
    // image ships no Python venv, which is exactly this case.
    if (!existsSync(HF_CLI_PATH)) {
      const message = actionableDownloadError({ cliMissing: true, packaged: DISTRIBUTION_POLICY.packaged });
      addLog('download', message);
      return res.status(503).json({ error: message, cliMissing: true });
    }

    console.log(`[download] Starting: ${HF_CLI_PATH} ${hfArgs.join(' ')}`);
    addLog('download', `Starting download: ${repo} (${includePatterns.join(', ')})`);

    // Helper to strip ANSI escape sequences from PTY output
    const stripAnsi = (str) => str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');

    // Shared environment for the download process.
    const downloadEnv = {
      ...RUNTIME_ENV,
      HF_HUB_ENABLE_HF_TRANSFER: '1',
      HF_TOKEN: resolveHfToken(config, process.env),
      PYTHONUNBUFFERED: '1'
    };

    // Adapt a child_process to the node-pty interface (onData/onExit/kill) so the
    // downstream handlers work unchanged when we fall back to a non-PTY spawn.
    const adaptChildProcess = (cp) => ({
      pid: cp.pid,
      onData: (cb) => {
        cp.stdout?.on('data', (d) => cb(d.toString()));
        cp.stderr?.on('data', (d) => cb(d.toString()));
      },
      onExit: (cb) => { cp.on('close', (code) => cb({ exitCode: code ?? 0 })); },
      kill: (sig) => { try { cp.kill(sig); } catch { /* already gone */ } }
    });

    // Prefer node-pty for live progress; fall back to a plain child_process when
    // PTY allocation fails (e.g. forkpty(3) failed) so downloads still work.
    let downloadProcess;
    try {
      downloadProcess = pty.spawn(HF_CLI_PATH, hfArgs, { cwd: PROJECT_ROOT, env: downloadEnv, cols: 80, rows: 24 });
    } catch (err) {
      if (err.code === 'ENOENT') {
        console.error(`[download] Process error: ${err.message}`);
        downloadInfo.status = 'failed';
        downloadInfo.error = `huggingface-cli not found. Run ./install.sh to set up the Python environment.`;
        downloadInfo.output += `\nError: ${err.message}`;
        addLog('download', `Download failed: ${repo} (${err.message})`);
        setTimeout(() => downloadProcesses.delete(downloadId), 300000);
        return res.status(500).json({ error: downloadInfo.error });
      }
      // PTY unavailable (e.g. forkpty) — fall back to a non-PTY child process.
      console.warn(`[download] pty.spawn failed (${err.message}); falling back to child_process (no live progress)`);
      addLog('download', `PTY unavailable (${err.message}); downloading without live progress bars`);
      downloadInfo.output += `\n[notice] PTY unavailable (${err.message}); downloading without live progress.\n`;
      try {
        const cp = spawn(HF_CLI_PATH, hfArgs, { cwd: PROJECT_ROOT, env: downloadEnv });
        cp.on('error', (e) => {
          if (downloadInfo.status === 'cancelled') return;
          downloadInfo.status = 'failed';
          downloadInfo.error = e.code === 'ENOENT'
            ? `huggingface-cli not found. Run ./install.sh to set up the Python environment.`
            : `Failed to start download: ${e.message}`;
          addLog('download', `Download failed: ${repo} (${e.message})`);
        });
        downloadProcess = adaptChildProcess(cp);
      } catch (err2) {
        downloadInfo.status = 'failed';
        downloadInfo.error = err2.code === 'ENOENT'
          ? `huggingface-cli not found. Run ./install.sh to set up the Python environment.`
          : `Failed to start download: ${err2.message}`;
        downloadInfo.output += `\nError: ${err2.message}`;
        addLog('download', `Download failed: ${repo} (${err2.message})`);
        setTimeout(() => downloadProcesses.delete(downloadId), 300000);
        return res.status(500).json({ error: downloadInfo.error });
      }
    }

    // Store process handle for cleanup
    downloadInfo.process = downloadProcess;

    downloadProcess.onData((data) => {
      if (downloadInfo.status === 'cancelled') return;
      // Strip ANSI escape sequences before storing output for web UI display
      const cleanData = stripAnsi(data);
      downloadInfo.output += cleanData;
      downloadInfo.status = 'downloading';

      // Parse progress from huggingface-cli output
      // Split by newline (handling optional carriage return) and filter out empty lines
      const lines = cleanData.split(/\r?\n/).filter(line => line.length > 0);
      for (const line of lines) {
        // Look for patterns like "50%|" or "Downloading: 50%"
        const progressMatch = line.match(/(\d+)%/);
        if (progressMatch) {
          downloadInfo.progress = parseInt(progressMatch[1]);
        }

        // Check for completion indicators
        if (line.includes('Download complete') || line.includes('already exists') || line.includes('Fetching')) {
          if (line.includes('100%')) {
            downloadInfo.progress = 100;
          }
        }

        // Log important messages
        if (line.includes('Downloading') || line.includes('Error') || line.includes('complete')) {
          console.log(`[download] ${line.trim()}`);
        }

        if (line.includes('Error') || line.includes('error')) {
          console.error(`[download] ${line}`);
        }
      }
    });

    downloadProcess.onExit(({ exitCode }) => {
      if (downloadInfo.status === 'cancelled') {
        downloadInfo.process = null;
        return;
      }
      if (exitCode === 0) {
        try {
          // Finalization mutates nested directories, so only the last active
          // writer for this target may flatten files and remove empty paths.
          if (!hasActiveDownloadPeer(downloadId, targetDir)) {
            const flattened = flattenGgufFiles(targetDir);
            if (flattened > 0) {
              addLog('download', `Flattened ${flattened} nested GGUF file(s)`);
            }
          } else {
            addLog('download', `Deferring model directory finalization while a peer download is active: ${repo}`);
          }
          downloadInfo.status = 'completed';
          downloadInfo.progress = 100;
          addLog('download', `Download completed: ${repo}`);
        } catch (error) {
          downloadInfo.status = 'failed';
          downloadInfo.error = `Local download filesystem finalization failed: ${error.message}`;
          downloadInfo.output += `\nError: ${downloadInfo.error}`;
          addLog('download', `Download finalization failed: ${repo} (${error.message})`);
        }
      } else if (downloadInfo.status !== 'failed') {
        // Only update if status wasn't already set to 'failed' earlier
        downloadInfo.status = 'failed';
        // Provide helpful error messages for common exit codes.
        let errorMsg;
        if (exitCode === 127) {
          errorMsg = `Command not found (exit code 127). Run ./install.sh to set up the Python environment.`;
        } else if (/No such file or directory.*placing downloaded artifact/is.test(downloadInfo.output || '')) {
          errorMsg = `Local download filesystem placement failed (exit code ${exitCode}). Check the output for the missing destination path.`;
        } else {
          // Inspect output for gated/auth indicators and whether a token is set,
          // and point the operator at Settings when a token is needed.
          const hasHfToken = !!resolveHfToken(config, process.env);
          const cliMissing = !existsSync(HF_CLI_PATH);
          errorMsg = actionableDownloadError({
            output: downloadInfo.output || '',
            exitCode,
            hasToken: hasHfToken,
            cliMissing,
            packaged: DISTRIBUTION_POLICY.packaged
          });
          // No token configured at all: flag it so the UI can offer a direct
          // route to Settings, the same way gatedUrl offers a route to the
          // model's HF page. A failure the operator cannot act on is the thing
          // being fixed here, not the download itself.
          if (!hasHfToken) downloadInfo.needsHfToken = true;
          // Gated/approval-required model: surface a direct link to its HF page
          // so the operator can request access instead of just seeing a failure.
          if (isGatedOutput(downloadInfo.output || '')) {
            downloadInfo.gatedUrl = hfModelUrl(repo);
          }
        }
        downloadInfo.error = errorMsg;
        addLog('download', `Download failed: ${repo} (code ${exitCode})`);
      }
      // Clean up process reference and schedule deletion
      downloadInfo.process = null;
      setTimeout(() => downloadProcesses.delete(downloadId), 300000);
    });

    res.json({ success: true, downloadId, status: 'started', targetDir, patterns: includePatterns });
  } catch (error) {
    downloadInfo.status = 'failed';
    downloadInfo.error = error.message;
    res.status(500).json({ error: error.message });
  }
}

// Download a model from HuggingFace to ~/models
// Supports: quantization pattern, specific filename, or all GGUF files
app.post('/api/pull', (req, res) => {
  const { repo, quantization, filename, pattern } = req.body;

  if (!repo) {
    return res.status(400).json({ error: 'Missing repo parameter' });
  }

  // Determine what to download
  let includePatterns = [];
  let downloadId = repo;

  if (filename) {
    // Download specific file
    includePatterns = [filename];
    downloadId = `${repo}:${filename}`;
  } else if (quantization) {
    // Download by quantization pattern
    const quant = quantization.toUpperCase();
    const quantLower = quantization.toLowerCase();
    includePatterns = [`*${quant}*.gguf`, `*${quantLower}*.gguf`];
    downloadId = `${repo}:${quantization}`;
  } else if (pattern) {
    // Custom pattern
    includePatterns = [pattern];
    downloadId = `${repo}:${pattern}`;
  } else {
    // Download all GGUF files
    includePatterns = ['*.gguf'];
    downloadId = `${repo}:all`;
  }

  // Llama downloads land under ~/models/<repo>; they must NEVER touch the ds4
  // ggufDir (a normal GGUF there would poison the router's mode detection).
  const targetDir = join(MODELS_DIR, repo.replace('/', '_'));
  return handleHfDownload(res, { downloadId, repo, includePatterns, targetDir });
});

// ── DS4 model listing + allowlisted download ─────────────────────────────────
// ds4 GGUFs use a custom quantization that only loads in ds4-server, so they live
// in a DEDICATED ggufDir (never ~/models) and download only from an allowlisted
// HF repo. These two endpoints back the Downloads-tab DS4 section and the ds4
// preset model picker.

// List the GGUF files currently present in the ds4 ggufDir.
app.get('/api/ds4/models', (req, res) => {
  const ds4 = resolveDs4Config(config, RUNTIME_ENV);
  const models = listDs4GgufFiles(ds4.ggufDir, { existsSync, readdirSync, statSync });
  res.json({ ggufDir: ds4.ggufDir, allowedRepos: ds4.allowedRepos, models });
});

// Download a ds4 GGUF into the ds4 ggufDir. HARD-RESTRICTED to config.ds4.allowedRepos
// (default ["antirez/deepseek-v4-gguf"]) — any other repo is rejected with 400 — and
// the write target is pinned to the ggufDir so a ds4 download can never reach ~/models.
app.post('/api/ds4/download', (req, res) => {
  const ds4 = resolveDs4Config(config, RUNTIME_ENV);
  const decision = validateDs4DownloadRequest(req.body, ds4);
  if (!decision.ok) {
    return res.status(decision.status).json({ error: decision.error });
  }
  return handleHfDownload(res, {
    downloadId: decision.downloadId,
    repo: decision.repo,
    includePatterns: decision.includePatterns,
    targetDir: decision.targetDir,
  });
});

// Get download status
app.get('/api/pull/:downloadId(*)', (req, res) => {
  const downloadId = req.params.downloadId;
  const info = downloadProcesses.get(downloadId);

  if (!info) {
    return res.status(404).json({ error: 'Download not found' });
  }

  res.json({
    downloadId,
    progress: info.progress,
    status: info.status,
    error: info.error,
    output: info.output,
    cancelledAt: info.cancelledAt || null,
    gatedUrl: info.gatedUrl || null
  });
});

// Get all downloads
app.get('/api/downloads', (req, res) => {
  const downloads = Array.from(downloadProcesses.entries()).map(([id, info]) => ({
    id,
    progress: info.progress,
    status: info.status,
    error: info.error,
    output: info.output,
    startedAt: info.startedAt,
    cancelledAt: info.cancelledAt || null,
    gatedUrl: info.gatedUrl || null
  }));
  res.json({ downloads });
});

// Get one canonical download record. /api/pull/:downloadId remains available
// for compatibility, while this route keeps collection and item operations
// under the same resource for CLI and OpenAPI consumers.
app.get('/api/downloads/:downloadId(*)', (req, res) => {
  const downloadId = req.params.downloadId;
  const info = downloadProcesses.get(downloadId);

  if (!info) return res.status(404).json({ error: 'Download not found' });

  res.json({
    downloadId,
    progress: info.progress,
    status: info.status,
    error: info.error,
    output: info.output,
    startedAt: info.startedAt,
    cancelledAt: info.cancelledAt || null,
    gatedUrl: info.gatedUrl || null,
  });
});

// Cancel active work or clear an existing completed/failed record. Cancelled
// records remain visible during the normal retention period and repeated
// cancellation is idempotent.
app.delete('/api/downloads/:downloadId(*)', (req, res) => {
  const downloadId = req.params.downloadId;
  const info = downloadProcesses.get(downloadId);

  if (!info) {
    return res.status(404).json({ error: 'Download not found' });
  }

  if (info.status === 'downloading' || info.status === 'starting') {
    info.status = 'cancelled';
    info.error = 'Cancelled by operator';
    info.cancelledAt = new Date().toISOString();
    try { info.process?.kill('SIGTERM'); } catch (error) {
      console.error(`[download] Failed to signal cancellation for ${downloadId}: ${error.message}`);
    }
    addLog('download', `Download cancelled: ${downloadId}`);
    setTimeout(() => {
      if (downloadProcesses.get(downloadId)?.status === 'cancelled') downloadProcesses.delete(downloadId);
    }, 300000);
    return res.json({ success: true, downloadId, status: 'cancelled', progress: info.progress, error: info.error });
  }

  if (info.status === 'cancelled') {
    return res.json({ success: true, downloadId, status: 'cancelled', progress: info.progress, error: info.error });
  }

  downloadProcesses.delete(downloadId);
  res.json({ success: true, downloadId, status: 'cleared' });
});

// Search HuggingFace for GGUF models
app.get('/api/search', async (req, res) => {
  const { query } = req.query;

  if (!query) {
    return res.status(400).json({ error: 'Missing query parameter' });
  }

  try {
    const searchUrl = `https://huggingface.co/api/models?search=${encodeURIComponent(query)}&filter=gguf&sort=downloads&direction=-1&limit=20`;
    const response = await fetch(searchUrl);
    const models = await response.json();

    res.json({
      results: models.map(m => ({
        id: m.id,
        author: m.author,
        modelId: m.modelId,
        downloads: m.downloads,
        likes: m.likes,
        tags: m.tags
      }))
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get files in a HuggingFace repo (to find quantizations)
// Uses huggingface-cli for file listing, falls back to API for sizes
app.get('/api/repo/:author/:model/files', async (req, res) => {
  const { author, model } = req.params;
  const repoId = `${author}/${model}`;

  try {
    // First try using huggingface-cli to list files (fast but may not have sizes)
    let files = await listRepoFilesWithCli(repoId);

    // Check if CLI returned files but without sizes - fall back to API
    const hasAnySizes = files.some(f => f.size > 0);
    if (files.length > 0 && !hasAnySizes) {
      console.log('[repo/files] CLI returned files without sizes, falling back to API');
      files = await fetchRepoFilesRecursive(repoId);
    } else if (files.length === 0) {
      // No files from CLI, use API
      files = await fetchRepoFilesRecursive(repoId);
    }

    const ds4Config = resolveDs4Config(config, RUNTIME_ENV);
    const engine = isDs4RepoAllowed(repoId, ds4Config.allowedRepos) ? 'ds4' : 'llama';
    const capacityBytes = computeCapacityBytes(buildInventory(getAllGpuSysfsStats(), memTotalBytes()), memTotalBytes());
    const presentNames = engine === 'ds4'
      ? listDs4GgufFiles(ds4Config.ggufDir, { existsSync, readdirSync, statSync }).map((f) => f.name)
      : undefined;
    // The file a ds4 preset is configured to run is the strongest "recommended" signal.
    const preferredNames = engine === 'ds4'
      ? Object.values(config.presets || {}).filter((p) => isDs4Preset(p) && p.modelPath).map((p) => basename(p.modelPath))
      : undefined;

    res.json(buildRepoRecommendations({
      files,
      engine,
      ggufDir: engine === 'ds4' ? ds4Config.ggufDir : undefined,
      presentNames,
      preferredNames,
      capacityBytes,
    }));
  } catch (error) {
    console.error('[repo/files] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// List repo files using huggingface CLI (from project venv)
async function listRepoFilesWithCli(repoId) {
  return new Promise((resolve) => {
    // Check if hf CLI exists in venv
    if (!existsSync(HF_CLI_PATH)) {
      console.log('[repo/files] HuggingFace CLI not found in venv, falling back to API');
      resolve([]);
      return;
    }

    // Use 'hf models info --expand=siblings' to get file listing as JSON
    const cmd = spawn(HF_CLI_PATH, ['models', 'info', repoId, '--expand=siblings'], {
      env: {
        ...RUNTIME_ENV,
        HF_TOKEN: resolveHfToken(config, process.env)
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let output = '';
    let errorOutput = '';

    cmd.stdout.on('data', (data) => {
      output += data.toString();
    });

    cmd.stderr.on('data', (data) => {
      errorOutput += data.toString();
    });

    cmd.on('close', (code) => {
      if (code !== 0 || !output.trim()) {
        console.log('[repo/files] CLI failed or no output, falling back to API');
        resolve([]);
        return;
      }

      // Parse JSON output and extract gguf files from siblings
      const files = [];
      try {
        const data = JSON.parse(output);
        const siblings = data.siblings || [];
        for (const sibling of siblings) {
          const filename = sibling.rfilename || sibling.path || '';
          if (filename.endsWith('.gguf')) {
            // Size might be in sibling.size or sibling.lfs.size for large files
            const size = sibling.size || sibling.lfs?.size || 0;
            files.push({
              path: filename,
              size: size
            });
          }
        }
      } catch (e) {
        console.log('[repo/files] Failed to parse CLI JSON output, falling back to API');
        resolve([]);
        return;
      }

      resolve(files);
    });

    cmd.on('error', () => resolve([]));
    setTimeout(() => resolve([]), 15000);
  });
}

// Recursively fetch files from HuggingFace API
async function fetchRepoFilesRecursive(repoId, path = '') {
  const allFiles = [];

  try {
    const url = `https://huggingface.co/api/models/${repoId}/tree/main${path ? '/' + path : ''}`;
    const response = await fetch(url, {
      headers: (() => { const t = resolveHfToken(config, process.env); return t ? { 'Authorization': `Bearer ${t}` } : {}; })()
    });

    if (!response.ok) {
      console.error(`[repo/files] API error for ${url}: ${response.status}`);
      return allFiles;
    }

    const items = await response.json();

    for (const item of items) {
      if (item.type === 'directory') {
        // Recursively fetch subdirectory
        const subFiles = await fetchRepoFilesRecursive(repoId, item.path);
        allFiles.push(...subFiles);
      } else if (item.path && item.path.endsWith('.gguf')) {
        // Size might be in item.size or item.lfs.size for large files
        const size = item.size || item.lfs?.size || 0;
        allFiles.push({
          path: item.path,
          size: size
        });
      }
    }
  } catch (error) {
    console.error(`[repo/files] Error fetching ${path}:`, error.message);
  }

  return allFiles;
}

// Update config
app.post('/api/config', (req, res) => {
  const updates = req.body || {};
  // `strata` names executables and env that activation spawns; only this machine may set it
  // (cors() is open, so a LAN host or any visited web page could otherwise reach this).
  if ('strata' in updates && !isLoopbackRequest(req)) {
    return res.status(403).json({ error: 'The strata config may only be changed from this machine.', code: 'NOT_LOOPBACK' });
  }
  if (updates.strata?.hip) {
    // Refuse a HIP expert cache that could only run by swapping (2026-10-31: 48000 slots
    // drove drakemore to 122/124 GB + full swap and stalled sshd).
    const fit = resolveStrataConfig({ strata: updates.strata }, { memTotalBytes: memTotalBytes(), headroomBytes: ds4HeadroomBytes() });
    const tooBig = fit.warnings.find((w) => w.startsWith('strata.hip.expertCache'));
    if (tooBig) return res.status(400).json({ error: tooBig, code: 'STRATA_HIP_TOO_LARGE' });
  }
  // `podsRelease` (env-only target, pods-release.js) and `strata`: loopback, trusted Host/Origin, allowlist.
  const refusal = configUpdateRefusal({ updates, loopback: isLoopbackRequest(req), host: req.headers.host, origin: req.headers.origin, localNames: configWriteLocalNames() });
  if (refusal) return res.status(refusal.status).json(refusal.body);
  for (const [presetId, preset] of Object.entries(updates.presets || {})) {
    if (!preset || (preset.engine || ENGINE_TYPES.LLAMA) === ENGINE_TYPES.LLAMA) continue;
    const check = validatePresetEngineFields(preset);
    if (!check.ok) return res.status(400).json({ error: `preset '${presetId}': ${check.error}` });
  }
  config = { ...config, ...updates };
  saveConfig(config);
  res.json({ success: true, config: redactConfig(config) });
});


// ── Node identity ────────────────────────────────────────────────────────────
//
// An appliance has to be reachable with no configuration at all, which means it
// has to name itself. The name is published as the system hostname and avahi
// turns that into <name>-llama-manager.local; these routes are how the kiosk
// reads that identity, asks the local model for themed names, and changes it.
//
// Nothing here changes the hostname directly. The manager runs unprivileged, so
// it persists the name and restarts llama-manager-identity.service, which the
// package's polkit rule permits and which is the one component allowed to touch
// the hostname. Keeping the write in a single root script means the boot path and
// the rename path cannot drift apart.

const NODE_NAME_PATH = RUNTIME_PATHS.nodeNamePath;
const FLEET_PIN_PATH = RUNTIME_PATHS.fleetPinPath;

/** How long name generation waits on the local model before giving up. */
const NAME_GENERATION_TIMEOUT_MS = 90_000;

/**
 * Read the persisted node name.
 *
 * @returns {string|null} Normalized stored name, or null when nothing valid is
 *   stored — a missing, unreadable, or corrupt file all read as "not named yet".
 */
function readStoredNodeName() {
  try {
    return normalizeNodeName(readFileSync(NODE_NAME_PATH, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Describe the identity this node currently answers to.
 *
 * The stored name is authoritative because it is what the boot path applies; the
 * live hostname is reported alongside it so a machine whose hostname was changed
 * from underneath the manager is visible as such rather than silently wrong.
 *
 * "bootstrap" asks whether this node still answers to the unnamed default, not
 * whether a file exists: the boot path writes the resolved name back to the store
 * on every start, so the bootstrap name is itself stored from the first boot on.
 *
 * @returns {{name:string, hostname:string, url:string, bootstrap:boolean,
 *   systemHostname:string, published:boolean}} Current node identity.
 */
function describeNodeIdentity() {
  const stored = readStoredNodeName();
  const name = stored || BOOTSTRAP_NAME;
  const live = systemHostname();
  return {
    name,
    hostname: hostnameFor(name),
    url: urlFor(name),
    bootstrap: name === BOOTSTRAP_NAME,
    systemHostname: live,
    published: nameFromHostname(live) === name,
  };
}

/**
 * Report whether some other machine on this link already answers to a name.
 *
 * The probe is a plain hostname lookup, which reaches mDNS through nss-mdns on
 * the appliance image. It is bounded because an unanswered mDNS query simply
 * waits, and an address that turns out to be one of ours is this very node
 * answering about itself, not a collision.
 *
 * @param {string} name Candidate node name.
 * @returns {Promise<boolean>} True only when a different host clearly holds it.
 */
async function nodeNameIsTaken(name) {
  const target = `${hostnameFor(name)}.local`;
  const lookup = dnsLookup(target).then(({ address }) => address).catch(() => null);
  const address = await Promise.race([
    lookup,
    new Promise((done) => setTimeout(() => done(null), 1200)),
  ]);
  if (!address) return false;
  const ours = Object.values(networkInterfaces())
    .flat()
    .filter(Boolean)
    .map((entry) => entry.address);
  return !ours.includes(address);
}

/**
 * Run one non-streaming completion against whatever model is loaded locally.
 *
 * Deliberately loops back through this server's own OpenAI-compatible route
 * rather than hitting the engine directly, so name generation inherits the same
 * queueing, model routing, and engine-activation behaviour as any other request
 * and works whether the box is running llama.cpp or ds4.
 *
 * Bounded because the chat route will patiently wait out a cold model load for up
 * to three minutes, which is right for a real inference request and wrong for a
 * kiosk asking for name ideas: with no engine installed yet the operator would
 * watch a spinner instead of being told to type a name. The cap is generous
 * enough that a model which is merely still loading does finish in time.
 *
 * @param {Array<Object>} messages OpenAI-shaped chat messages.
 * @returns {Promise<string>} The assistant's message content.
 * @throws {Error} When the local model is unavailable or answers with an error.
 */
async function completeLocally(messages) {
  // Ask for a model that is actually loaded rather than the `auto` alias.
  // MEASURED on the appliance: `auto` resolved to an alias named
  // `default-small`, which the appliance does not define, so every naming
  // request failed upstream with "model 'default-small' not found" and the
  // kiosk reported "The model returned no usable names" -- blaming the model
  // for a request that never reached one. See api/naming-model.js.
  let models = [];
  try {
    const listed = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/models`, {
      signal: AbortSignal.timeout(5000),
    });
    if (listed.ok) {
      const payload = await listed.json();
      models = (payload?.data || []).map((item) => item?.id).filter(Boolean);
    }
  } catch {
    models = [];
  }
  const model = resolveNamingModel({ models });

  const response = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(NAME_GENERATION_TIMEOUT_MS),
    // A reasoning model needs room to think AND answer. At 200 tokens Qwen3
    // spent the entire budget reasoning and returned no content at all.
    body: JSON.stringify({ model, messages, temperature: 0.9, max_tokens: 700 }),
  });
  if (!response.ok) throw new Error(`local model returned ${response.status}`);
  const payload = await response.json();
  return readCompletionText(payload?.choices?.[0]?.message);
}

/**
 * Last advertisement written, and the last failure reported, so that a repeated
 * call neither churns avahi nor floods the log.
 */
let lastAdvertisement = null;
let lastAdvertisementError = null;

/**
 * Most recent view of the fleet, and how often it is refreshed.
 *
 * Designation needs this node to NOTICE peers arriving and leaving, which a
 * purely on-demand browse cannot do -- nothing would converge until somebody
 * happened to open the fleet screen. The cadence is deliberately slow: a desk
 * fleet changes when a box is switched on, not many times a minute, and each
 * browse costs a multicast round trip. The re-advertisement it triggers is
 * idempotent, so a steady fleet writes nothing and avahi stays quiet.
 */
const FLEET_REFRESH_MS = 30_000;
let lastKnownPeers = [];

/**
 * Read every GPU's PCI vendor id, its dedicated VRAM, and its GTT in one pass.
 *
 * Deliberately synchronous sysfs reads rather than the cached `getGpuStats()`:
 * this feeds an advertisement refresh that can happen on any engine transition,
 * and `getGpuStats()` spawns rocm-smi inside the distrobox container, which is
 * far too heavy to hang off a state change. Every failure degrades to "nothing
 * known", which the capability record reports honestly as zero.
 *
 * @returns {{vendors: string[], vramTotalBytes: number, gttTotalBytes: number}}
 *   What could be read about this node's graphics hardware.
 */
function readGpuHardware() {
  const vendors = [];
  let vramTotalBytes = 0;
  let gttTotalBytes = 0;
  try {
    for (const card of readdirSync('/sys/class/drm')) {
      if (!/^card\d+$/.test(card)) continue;
      const dir = `/sys/class/drm/${card}/device`;
      const read = (leaf) => {
        try {
          return readFileSync(`${dir}/${leaf}`, 'utf-8').trim();
        } catch {
          return '';
        }
      };
      const vendor = read('vendor');
      if (vendor) vendors.push(vendor);
      vramTotalBytes = Math.max(vramTotalBytes, parseInt(read('mem_info_vram_total'), 10) || 0);
      gttTotalBytes = Math.max(gttTotalBytes, parseInt(read('mem_info_gtt_total'), 10) || 0);
    }
  } catch {
    // No sysfs, or no permission to walk it. Reported as an unknown GPU.
  }
  return { vendors, vramTotalBytes, gttTotalBytes };
}

/**
 * Report which engine backends this node can actually run.
 *
 * llama.cpp is the base engine and is always present; ds4 is an optional
 * package, so its binary is probed for. This is what tells a peer in a mixed
 * fleet whether work can be placed here at all — an empty list is a node that
 * can receive nothing, which is a meaningfully different answer from "this node
 * did not say".
 *
 * @returns {string[]} Engine type identifiers this node can serve with.
 */
function installedEngines() {
  const engines = [ENGINE_TYPES.LLAMA];
  try {
    const ds4 = resolveDs4Config(config, process.env);
    if (ds4?.binPath && existsSync(ds4.binPath)) engines.push(ENGINE_TYPES.DS4);
  } catch {
    // ds4 not configured; the base engine still stands.
  }
  return engines;
}

/**
 * Describe this node's engine to the fleet.
 *
 * Coarse on purpose. mDNS carries only enough to find and triage a peer; a peer
 * that wants live detail fetches it over HTTP once discovery has produced a host
 * and a port, which is also what keeps this record from needing to be rewritten
 * on every small change.
 *
 * @returns {{engine: string, model: string|null}} Engine state and loaded model.
 */
function describeEngineForFleet() {
  const exclusive = activeExclusive();
  const running = exclusive
    ? !!exclusive.supervisor()?.isRunning()
    : llamaProcess !== null && !llamaProcess.killed;
  return { engine: running ? 'running' : 'idle', model: activeLocalModel || null };
}

/**
 * Publish this node to the fleet by writing the avahi service file.
 *
 * avahi watches its services directory and reloads on change by itself, so
 * writing the file IS the publication — there is no daemon to bounce and no
 * avahi-utils on the image to call. The path is fixed and always overwritten in
 * place: avahi refuses a service group whose instance name and type are already
 * claimed locally, so a second file under a different name would take this node
 * off the fleet rather than update it. Measured on the appliance.
 *
 * Best-effort throughout. A node that cannot advertise is a node its peers do
 * not see, which is exactly the working single-appliance behaviour we already
 * ship — never a reason to fail a request or a start-up.
 *
 * The write is idempotent: an unchanged advertisement is not rewritten. That is
 * what lets this be called from the routine stats tick instead of being wired
 * into each of the several places engine state changes — every avahi reload
 * costs a re-announcement, so only real transitions should reach the disk.
 *
 * @returns {boolean} Whether the advertisement is published and current.
 */
/**
 * Read the operator's sticky main-node override.
 *
 * @returns {boolean} True when this node was pinned as the fleet's main node.
 */
function readFleetPin() {
  try {
    return readFileSync(FLEET_PIN_PATH, 'utf-8').trim() === '1';
  } catch {
    return false;
  }
}

/**
 * Persist the operator's main-node override.
 *
 * Written rather than held in memory because the whole point of the override is
 * that it outlives a restart -- an operator who pinned the good box does not
 * expect the fleet to re-elect around them after a reboot.
 *
 * @param {boolean} pinned Whether this node is pinned as main.
 * @returns {boolean} Whether the choice was persisted.
 */
function writeFleetPin(pinned) {
  try {
    mkdirSync(dirname(FLEET_PIN_PATH), { recursive: true });
    writeFileSync(FLEET_PIN_PATH, pinned ? '1\n' : '0\n');
    return true;
  } catch (error) {
    console.error(`[fleet] could not persist the main-node choice: ${error.message}`);
    return false;
  }
}

/**
 * Describe this node's place in the fleet from the latest known view.
 *
 * @returns {{role: string, pinned: boolean, mainId: string|null}} Designation.
 */
function describeDesignation() {
  const selfId = selfNodeId();
  const pinned = readFleetPin();
  const view = { selfId, peers: lastKnownPeers, pinned };
  return { role: roleFor(view), pinned, mainId: electMain(view) };
}

/**
 * This node's stable fleet identity, derived from the machine id.
 *
 * @returns {string|null} The node id, or null when the machine id is unreadable.
 */
function selfNodeId() {
  try {
    return nodeIdFrom(readFileSync('/etc/machine-id', 'utf-8'));
  } catch {
    return null;
  }
}

function advertiseToFleet() {
  try {
    const identity = describeNodeIdentity();
    const hardware = readGpuHardware();
    const { engine, model } = describeEngineForFleet();

    const contents = buildServiceFile({
      port: API_PORT,
      txt: advertisementTxt({
        id: selfNodeId(),
        name: identity.name,
        ...designationTxt(describeDesignation()),
        engine,
        model,
        capability: capabilityFrom({ ...hardware, engines: advertisedEngines(installedEngines(), decisionConfig()) }),
      }),
    });
    if (!contents) return false;
    if (contents === lastAdvertisement) return true;

    writeFileSync(SERVICE_FILE_PATH, contents);
    lastAdvertisement = contents;
    console.log('[fleet] advertising this node as _llama-manager._tcp');
    return true;
  } catch (error) {
    // Logged once per distinct failure rather than on every stats tick: the
    // usual cause is a source checkout with no writable /etc/avahi/services,
    // where this is expected and must not fill the log.
    if (lastAdvertisementError !== error.message) {
      lastAdvertisementError = error.message;
      console.error(`[fleet] could not advertise this node: ${error.message}`);
    }
    return false;
  }
}

app.get('/api/node/identity', (req, res) => {
  res.json(describeNodeIdentity());
});

/**
 * Refresh this node's view of the fleet and re-publish what it implies.
 *
 * Kept deliberately quiet: the advertisement write is idempotent, so a fleet
 * that has not changed produces no disk write and no avahi reload. Failures are
 * swallowed because a browse that did not work is indistinguishable from an
 * empty link, and both mean "carry on as a fleet of one".
 *
 * @returns {Promise<void>} Resolves once the view has been refreshed.
 */
async function refreshFleetView() {
  try {
    lastKnownPeers = excludeSelf(await browseFleet(), selfNodeId());
    advertiseToFleet();
  } catch {
    // A fleet that cannot be seen is a fleet of one, which already works.
  }
}

setInterval(refreshFleetView, FLEET_REFRESH_MS);

/**
 * Ask one node in the fleet what models it holds and what it is fetching.
 *
 * A node that does not answer is reported unreachable rather than empty: those
 * are very different facts to an operator deciding where to send a
 * multi-gigabyte download.
 *
 * @param {{id:string, name:string, url:string}} node The node to ask.
 * @returns {Promise<Object>} Its model inventory, or an unreachable marker.
 */
async function fetchNodeModels(node) {
  try {
    const [models, downloads] = await Promise.all([
      fetch(`${node.url}/api/models`, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()),
      fetch(`${node.url}/api/downloads`, { signal: AbortSignal.timeout(8000) })
        .then((r) => r.json())
        .catch(() => ({})),
    ]);
    return {
      id: node.id,
      name: node.name,
      url: node.url,
      models: models?.localModels || [],
      downloads: downloads?.downloads || downloads || {},
      reachable: true,
    };
  } catch {
    return { id: node.id, name: node.name, url: node.url, reachable: false };
  }
}

/**
 * List this node and every peer, with the address each can be reached at.
 *
 * @returns {Array<{id:string, name:string, url:string}>} The whole fleet.
 */
function fleetEndpoints() {
  const identity = describeNodeIdentity();
  const self = {
    id: selfNodeId(),
    name: identity.name,
    url: `http://127.0.0.1:${API_PORT}`,
  };
  const peers = lastKnownPeers
    .filter((peer) => peer.address && peer.txt?.id)
    .map((peer) => ({
      id: peer.txt.id,
      name: peer.txt.name || peer.instance,
      url: `http://${peer.address}:${peer.port}`,
    }));
  return [self, ...peers];
}

app.get('/api/fleet/models', async (req, res) => {
  lastKnownPeers = excludeSelf(await browseFleet(), selfNodeId());
  const fleet = fleetEndpoints();
  const nodes = await Promise.all(fleet.map(fetchNodeModels));
  res.json({
    nodes: nodes.map(({ id, name, url, reachable }) => ({ id, name, url, reachable })),
    models: mergeFleetModels(nodes),
  });
});

app.post('/api/fleet/pull', async (req, res) => {
  const { repo, quantization, filename, pattern, targets } = req.body || {};
  if (!repo) return res.status(400).json({ error: 'Missing repo parameter' });

  const fleet = fleetEndpoints();
  const chosen = resolveTargets(targets, fleet);
  if (!chosen.length) {
    // Never defaulted to the whole fleet: a mis-typed target would otherwise
    // become simultaneous multi-gigabyte downloads on every box.
    return res.status(400).json({
      error: 'No reachable target nodes were named. Pass targets: "all" or a list of node ids.',
      fleet: fleet.map((node) => node.id),
    });
  }

  // The main node tells each node to fetch and does NOT proxy the bytes --
  // proxying would make this node's uplink the bottleneck for the whole fleet
  // at once, which is the entire reason downloads are delegated.
  const started = await Promise.all(chosen.map(async (id) => {
    const node = fleet.find((entry) => entry.id === id);
    try {
      const response = await fetch(`${node.url}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo, quantization, filename, pattern }),
        signal: AbortSignal.timeout(15000),
      });
      const body = await response.json().catch(() => ({}));
      return { node: id, ok: response.ok, ...body };
    } catch (error) {
      // One unreachable node must not fail the others; the operator gets a row
      // per node saying exactly which started and which did not.
      return { node: id, ok: false, error: error.message };
    }
  }));

  res.json({ repo, started });
});

app.post('/api/fleet/main', async (req, res) => {
  // Pinning is the operator overruling the election on purpose, so it is stored
  // before it is advertised -- a pin that vanished on restart would be worse
  // than no pin at all.
  const pinned = req.body?.pinned !== false;
  if (!writeFleetPin(pinned)) {
    return res.status(500).json({
      error: 'The main-node choice could not be saved.',
      designation: describeDesignation(),
    });
  }
  advertiseToFleet();
  res.json({ designation: describeDesignation() });
});

app.get('/api/fleet/peers', async (req, res) => {
  // A node that sees nobody is a fleet of one, which is a fully working
  // appliance. That is an empty list and a 200, never an error — the caller has
  // nothing different to do about it.
  const selfId = selfNodeId();
  // This node answers its own query, so it is always in the raw browse.
  const peers = excludeSelf(await browseFleet(), selfId);
  lastKnownPeers = peers;
  const designation = describeDesignation();
  const self = describeNodeIdentity();
  res.json({
    self: { ...self, id: selfId, ...designation },
    peers: peers.map((peer) => ({
      id: peer.txt.id || null,
      name: peer.txt.name || peer.instance,
      host: peer.host,
      address: peer.address,
      port: peer.port,
      url: peer.address ? `http://${peer.address}:${peer.port}` : null,
      role: peer.txt.role || null,
      pinned: peer.txt.pin === '1',
      main: !!designation.mainId && peer.txt.id === designation.mainId,
      engine: peer.txt.engine || null,
      model: peer.txt.model || null,
      capability: {
        gpu: peer.txt.gpu || null,
        vram: Number(peer.txt.vram) || 0,
        engines: peer.txt.engines ? peer.txt.engines.split(',') : [],
      },
    })),
  });
});

app.post('/api/node/name-suggestions', async (req, res) => {
  const result = await suggestNames({
    theme: req.body?.theme,
    complete: completeLocally,
    isTaken: nodeNameIsTaken,
  });
  // Always 200 with the current identity attached. Generation is a suggestion
  // service, not a state change: a failure has to leave the kiosk showing the
  // name and URL the node already answers to, never an error page with no way
  // back to a reachable address.
  res.json({ ...result, identity: describeNodeIdentity() });
});

app.post('/api/node/identity', async (req, res) => {
  const name = normalizeNodeName(req.body?.name);
  if (!name) {
    return res.status(400).json({
      error: 'A node name must contain at least one letter or digit.',
      identity: describeNodeIdentity(),
    });
  }

  try {
    mkdirSync(dirname(NODE_NAME_PATH), { recursive: true });
    writeFileSync(NODE_NAME_PATH, `${name}\n`);
  } catch (error) {
    console.error(`[node-identity] could not persist name: ${error.message}`);
    return res.status(500).json({
      error: 'The node name could not be saved.',
      identity: describeNodeIdentity(),
    });
  }

  // Restarting the identity unit is what actually publishes the name. A failure
  // here is not fatal and is reported as such: the name is already persisted, so
  // the node adopts it at the next boot even if it cannot adopt it right now.
  const applied = await new Promise((done) => {
    exec('systemctl restart llama-manager-identity.service', (error) => {
      if (error) console.error(`[node-identity] could not apply hostname: ${error.message}`);
      done(!error);
    });
  });

  // Re-advertise under the new name. The service file itself carries avahi's %h
  // wildcard so the instance name follows the hostname on its own, but the name
  // also appears in the TXT records a peer reads, and those are ours to update.
  advertiseToFleet();

  res.json({ applied, identity: describeNodeIdentity() });
});

app.get('/api/config', (req, res) => {
  res.json(redactConfig(config));
});

// Get system stats (REST endpoint for initial load)
app.get('/api/stats', async (req, res) => {
  try {
    const stats = await getSystemStats();
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Serve OpenAPI spec
app.get('/api/openapi.json', (req, res) => {
  const openapiPath = join(__dirname, 'openapi.json');
  if (existsSync(openapiPath)) {
    res.sendFile(openapiPath);
  } else {
    res.status(404).json({ error: 'OpenAPI spec not found' });
  }
});

/**
 * Serve the concise agent-readable API index as Markdown.
 *
 * @param {import('express').Request} _req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {void}
 */
function sendLlmsIndex(_req, res) {
  res.set('Content-Type', 'text/markdown; charset=utf-8').send(renderLlmsIndex());
}

/**
 * Serve the complete agent-readable API reference as Markdown.
 *
 * @param {import('express').Request} _req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {void}
 */
function sendLlmsFullReference(_req, res) {
  res.set('Content-Type', 'text/markdown; charset=utf-8').send(renderLlmsFullReference());
}

app.get('/llms.txt', sendLlmsIndex);
app.get('/api/llms.txt', sendLlmsIndex);
app.get('/llms-full.txt', sendLlmsFullReference);
app.get('/api/llms-full.txt', sendLlmsFullReference);

// Simple API info endpoint for agents
app.get('/api/info', (req, res) => {
  res.json({
    name: 'Llama Manager',
    version: '1.0.0',
    description: 'API for managing llama.cpp inference servers',
    openapi: '/api/openapi.json',
    docs: {
      index: '/llms.txt',
      full: '/llms-full.txt',
      apiAliases: ['/api/llms.txt', '/api/llms-full.txt'],
    },
    mcp: '/mcp',
    endpoints: {
      health: 'GET /health',
      llamaHealth: 'GET /api/v1/health',
      status: 'GET /api/status',
      stats: 'GET /api/stats',
      analytics: 'GET /api/analytics',
      models: 'GET /api/models',
      modelResidency: 'GET|PUT /api/models/residency',
      modelResidencyReady: 'GET /api/models/residency/ready',
      loadModel: 'POST /api/models/load',
      unloadModel: 'POST /api/models/unload',
      startServer: 'POST /api/server/start',
      stopServer: 'POST /api/server/stop',
      settings: 'GET|POST /api/settings',
      presets: 'GET /api/presets',
      activatePreset: 'POST /api/presets/:id/activate',
      search: 'GET /api/search',
      download: 'POST /api/pull',
      processes: 'GET /api/processes',
      logs: 'GET /api/logs',
      requestLogs: 'GET|DELETE /api/request-logs',
      chatCompletions: 'POST /api/v1/chat/completions',
      completions: 'POST /api/v1/completions'
    }
  });
});

// Get server logs
app.get('/api/logs', (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  const logs = logBuffer.slice(-limit);
  res.json({ logs });
});

// Get log filters
app.get('/api/logs/filters', (req, res) => {
  res.json({
    defaultFilters: DEFAULT_LOG_FILTERS,
    customFilters: config.logFilters || []
  });
});

// Add a log filter
app.post('/api/logs/filters', (req, res) => {
  const { pattern } = req.body;

  if (!pattern || typeof pattern !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid pattern' });
  }

  // Validate regex
  try {
    new RegExp(pattern);
  } catch (e) {
    return res.status(400).json({ error: `Invalid regex pattern: ${e.message}` });
  }

  if (!config.logFilters) {
    config.logFilters = [];
  }

  // Avoid duplicates
  if (config.logFilters.includes(pattern)) {
    return res.json({ success: true, message: 'Filter already exists', filters: config.logFilters });
  }

  config.logFilters.push(pattern);
  saveConfig(config);

  res.json({ success: true, filters: config.logFilters });
});

// Remove a log filter
app.delete('/api/logs/filters', (req, res) => {
  const { pattern } = req.body;

  if (!pattern) {
    return res.status(400).json({ error: 'Missing pattern' });
  }

  if (!config.logFilters) {
    config.logFilters = [];
  }

  const index = config.logFilters.indexOf(pattern);
  if (index === -1) {
    return res.status(404).json({ error: 'Filter not found' });
  }

  config.logFilters.splice(index, 1);
  saveConfig(config);

  res.json({ success: true, filters: config.logFilters });
});

// Get request logs
app.get('/api/request-logs', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  const logs = requestLogBuffer.slice(-limit);
  res.json({ logs });
});

// Clear request logs
app.delete('/api/request-logs', (req, res) => {
  requestLogBuffer = [];
  res.json({ success: true });
});

// Get LLM conversation logs
app.get('/api/llm-logs', (req, res) => {
  const limit = parseInt(req.query.limit) || 50;
  const logs = llmLogBuffer.slice(-limit);
  res.json({ logs });
});

// Clear LLM conversation logs
app.delete('/api/llm-logs', (req, res) => {
  llmLogBuffer = [];
  res.json({ success: true });
});

// Helper to get container info for a process
async function getContainerInfo(pid) {
  return new Promise((resolve) => {
    // Read cgroup to find container ID
    exec(`cat /proc/${pid}/cgroup 2>/dev/null`, (err, stdout) => {
      if (err || !stdout) {
        resolve({ container: null, containerId: null });
        return;
      }

      // Look for libpod (podman) container ID in cgroup
      const match = stdout.match(/libpod-([a-f0-9]+)/);
      if (!match) {
        resolve({ container: null, containerId: null });
        return;
      }

      const containerId = match[1];

      // Get container name from podman
      exec(`podman ps --filter id=${containerId.slice(0, 12)} --format "{{.Names}}" 2>/dev/null`, (err2, stdout2) => {
        const containerName = stdout2?.trim() || null;
        resolve({
          container: containerName,
          containerId: containerId.slice(0, 12)
        });
      });
    });
  });
}

// Get llama-server processes
app.get('/api/processes', async (req, res) => {
  try {
    const processes = await new Promise((resolve) => {
      // Get all llama-server processes with detailed info
      // Filter to only actual llama-server binaries (not wrapper scripts)
      exec('ps aux | grep -E "llama-server|llama_server" | grep -v grep', async (err, stdout) => {
        if (err || !stdout.trim()) {
          resolve([]);
          return;
        }

        const lines = stdout.trim().split('\n');
        const procs = [];

        for (const line of lines) {
          const parts = line.split(/\s+/);
          const user = parts[0];
          const pid = parseInt(parts[1]);
          const cpu = parseFloat(parts[2]);
          const mem = parseFloat(parts[3]);
          const vsz = parseInt(parts[4]) * 1024; // Convert KB to bytes
          const rss = parseInt(parts[5]) * 1024; // Convert KB to bytes
          const startTime = parts[8];
          const command = parts.slice(10).join(' ');

          // Skip wrapper processes (shell scripts, podman, distrobox)
          if (command.startsWith('/bin/sh') ||
              command.startsWith('podman ') ||
              command.includes('distrobox')) {
            continue;
          }

          // Parse port from command
          const portMatch = command.match(/--port\s+(\d+)/);
          const port = portMatch ? parseInt(portMatch[1]) : null;

          // Parse model/alias from command
          const aliasMatch = command.match(/--alias\s+(\S+)/);
          const hfMatch = command.match(/-hf\s+(\S+)/);
          const modelMatch = command.match(/-m\s+(\S+)/);
          const model = aliasMatch ? aliasMatch[1] : hfMatch ? hfMatch[1] : modelMatch ? modelMatch[1] : null;

          // Parse host
          const hostMatch = command.match(/--host\s+(\S+)/);
          const host = hostMatch ? hostMatch[1] : '0.0.0.0';

          // Get container info
          const containerInfo = await getContainerInfo(pid);

          procs.push({
            pid,
            user,
            cpu,
            mem,
            vsz,
            rss,
            startTime,
            port,
            host,
            model,
            container: containerInfo.container,
            containerId: containerInfo.containerId,
            command: command.length > 100 ? command.slice(0, 100) + '...' : command,
            isWorker: port !== parseInt(LLAMA_PORT)
          });
        }

        resolve(procs);
      });
    });

    res.json({ processes, llamaPort: parseInt(LLAMA_PORT) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Kill a specific process by PID
app.post('/api/processes/:pid/kill', async (req, res) => {
  const pid = parseInt(req.params.pid);
  if (isNaN(pid)) {
    return res.status(400).json({ error: 'Invalid PID' });
  }

  try {
    await new Promise((resolve, reject) => {
      exec(`kill -9 ${pid}`, (err) => {
        if (err) {
          reject(new Error(`Failed to kill process ${pid}`));
        } else {
          resolve();
        }
      });
    });

    addLog('manager', `Killed process ${pid}`);
    res.json({ success: true, message: `Process ${pid} killed` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// OpenAI API Wrapper (/api/v1/*)
// Proxies to llama.cpp server and tracks stats
// ============================================

// Get analytics data
app.get('/api/analytics', (req, res) => {
  const minutes = parseInt(req.query.minutes) || 5;
  const cutoff = Date.now() - (minutes * 60 * 1000);

  res.json({
    temperature: analyticsData.temperature.filter(p => p.timestamp > cutoff),
    power: analyticsData.power.filter(p => p.timestamp > cutoff),
    memory: analyticsData.memory.filter(p => p.timestamp > cutoff),
    tokens: analyticsData.tokens.filter(p => p.timestamp > cutoff),
    context: analyticsData.context.filter(p => p.timestamp > cutoff),
    queue: analyticsData.queue.filter(p => p.timestamp > cutoff),
    usage: analyticsData.usage.filter(p => p.timestamp > cutoff),
    // One entry per GPU when the machine has more than one; empty otherwise, so
    // a single-GPU dashboard renders precisely the chart it always has.
    gpuSeries: analyticsGpuSeries,
    tokenStats: {
      totalPromptTokens: tokenStats.totalPromptTokens,
      totalCompletionTokens: tokenStats.totalCompletionTokens,
      totalRequests: tokenStats.totalRequests,
      averageTokensPerSecond: tokenStats.recentRequests.length > 0
        ? tokenStats.recentRequests.reduce((sum, r) => sum + r.tokensPerSecond, 0) / tokenStats.recentRequests.length
        : 0,
      // Per-model average tok/s from recent requests
      modelAvgTps: (() => {
        const byModel = {};
        for (const r of tokenStats.recentRequests) {
          if (!r.model || r.tokensPerSecond <= 0) continue;
          if (!byModel[r.model]) byModel[r.model] = { sum: 0, count: 0 };
          byModel[r.model].sum += r.tokensPerSecond;
          byModel[r.model].count++;
        }
        const result = {};
        for (const [m, v] of Object.entries(byModel)) {
          result[m] = Math.round(v.sum / v.count * 10) / 10;
        }
        return result;
      })()
    }
  });
});

// Get historical analytics data with downsampling
app.get('/api/analytics/history', (req, res) => {
  const range = req.query.range || '1h';
  const now = Date.now();

  // Determine time window and downsample interval
  const rangeConfig = {
    '1h':  { ms: 3600000,       step: 1 },      // every minute, 60 points
    '1d':  { ms: 86400000,      step: 1 },      // every minute, 1440 points
    '1w':  { ms: 604800000,     step: 5 },      // every 5 minutes, ~2016 points
    '1m':  { ms: 2592000000,    step: 15 },     // every 15 minutes, ~2880 points
    '1y':  { ms: 31536000000,   step: 60 }      // every 60 minutes, ~8760 points
  };

  const cfg = rangeConfig[range] || rangeConfig['1h'];
  const cutoff = now - cfg.ms;

  // Filter to time range
  const filtered = analyticsHistory.filter(p => p.ts > cutoff);

  // Downsample by averaging within step-minute buckets
  let points;
  if (cfg.step === 1) {
    points = filtered;
  } else {
    const bucketMs = cfg.step * 60000;
    const buckets = new Map();
    for (const p of filtered) {
      const bucketKey = Math.floor(p.ts / bucketMs) * bucketMs;
      if (!buckets.has(bucketKey)) {
        buckets.set(bucketKey, []);
      }
      buckets.get(bucketKey).push(p);
    }

    points = [];
    for (const [ts, items] of buckets) {
      const avg = (key) => items.reduce((s, p) => s + (p[key] || 0), 0) / items.length;
      // Per-card fields are missing from every record written before that card
      // was fitted, so they are averaged over the records that carry them.
      const avgPresent = (key) => {
        const values = items.map((p) => p[key]).filter((v) => typeof v === 'number');
        return values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;
      };
      const sum = (key) => items.reduce((s, p) => s + (p[key] || 0), 0);
      const maxVal = (key) => Math.max(...items.map(p => p[key] || 0));

      // Merge status codes, model counts, and per-model tps across bucket
      const mergedSc = {};
      const mergedMc = {};
      const mergedMtps = {};
      const mtpsCounts = {};
      for (const item of items) {
        for (const [code, count] of Object.entries(item.sc || {})) {
          mergedSc[code] = (mergedSc[code] || 0) + count;
        }
        for (const [model, count] of Object.entries(item.mc || {})) {
          mergedMc[model] = (mergedMc[model] || 0) + count;
        }
        for (const [model, tps] of Object.entries(item.mtps || {})) {
          mergedMtps[model] = (mergedMtps[model] || 0) + tps;
          mtpsCounts[model] = (mtpsCounts[model] || 0) + 1;
        }
      }
      for (const model of Object.keys(mergedMtps)) {
        mergedMtps[model] = Math.round(mergedMtps[model] / mtpsCounts[model] * 10) / 10;
      }

      // Average each per-card field the same way as its scalar counterpart.
      // Discovered per bucket, so a card that appears partway through the range
      // starts contributing exactly where its records start.
      const perCard = {};
      for (const prefix of ['pwr', 'tg', 'mg']) {
        for (const key of historyCardKeys(items, prefix)) {
          const value = avgPresent(key);
          if (value !== null) perCard[key] = Math.round(value * 10) / 10;
        }
      }

      points.push({
        ts: ts + bucketMs / 2, // midpoint
        ...perCard,
        pwr: Math.round(avg('pwr') * 10) / 10,
        mv: Math.round(avg('mv') * 10) / 10,
        mg: Math.round(avg('mg') * 10) / 10,
        ms: Math.round(avg('ms') * 10) / 10,
        tg: Math.round(avg('tg') * 10) / 10,
        tc: Math.round(avg('tc') * 10) / 10,
        tps: Math.round(avg('tps') * 10) / 10,
        tpsMax: Math.round(maxVal('tpsMax') * 10) / 10,
        rT: sum('rT'),
        rOk: sum('rOk'),
        rErr: sum('rErr'),
        rRt: sum('rRt'),
        rRs: sum('rRs'),
        qA: Math.round(avg('qA') * 10) / 10,
        qP: Math.round(avg('qP') * 10) / 10,
        qMx: Math.round(maxVal('qMx')),
        qMxP: Math.round(maxVal('qMxP')),
        cxU: Math.round(avg('cxU')),
        cxT: Math.round(avg('cxT')),
        cxP: Math.round(avg('cxP') * 10) / 10,
        sc: mergedSc,
        mc: mergedMc,
        mtps: mergedMtps,
        tp: sum('tp'),
        tcc: sum('tcc')
      });
    }
    points.sort((a, b) => a.ts - b.ts);
  }

  // Compute summary
  const totalRequests = points.reduce((s, p) => s + (p.rT || 0), 0);
  const totalErrors = points.reduce((s, p) => s + (p.rErr || 0), 0);
  const totalRetries = points.reduce((s, p) => s + (p.rRt || 0), 0);
  const totalRestarts = points.reduce((s, p) => s + (p.rRs || 0), 0);
  const tpsPoints = points.filter(p => p.tps > 0);
  const avgTps = tpsPoints.length > 0 ? tpsPoints.reduce((s, p) => s + p.tps, 0) / tpsPoints.length : 0;
  const allStatusCodes = {};
  const allModelCounts = {};
  const allModelTps = {};
  const modelTpsCounts = {};
  for (const p of points) {
    for (const [code, count] of Object.entries(p.sc || {})) {
      allStatusCodes[code] = (allStatusCodes[code] || 0) + count;
    }
    for (const [model, count] of Object.entries(p.mc || {})) {
      allModelCounts[model] = (allModelCounts[model] || 0) + count;
    }
    for (const [model, tps] of Object.entries(p.mtps || {})) {
      allModelTps[model] = (allModelTps[model] || 0) + tps;
      modelTpsCounts[model] = (modelTpsCounts[model] || 0) + 1;
    }
  }
  const modelAvgTps = {};
  for (const model of Object.keys(allModelTps)) {
    modelAvgTps[model] = Math.round(allModelTps[model] / modelTpsCounts[model] * 10) / 10;
  }

  res.json({
    points,
    // Same descriptor the live charts use, so the long-range charts label and
    // colour their per-card lines identically. Empty on a single-GPU machine.
    gpuSeries: analyticsGpuSeries,
    summary: {
      totalRequests,
      totalErrors,
      totalRetries,
      totalRestarts,
      avgTps: Math.round(avgTps * 10) / 10,
      statusCodes: allStatusCodes,
      modelCounts: allModelCounts,
      modelAvgTps
    }
  });
});

/**
 * Fetch node-local analytics at a fixed management path on a configured backend.
 * @param {Object} backend A configured, enabled and tested backend.
 * @param {string} path The manager analytics path.
 * @param {Object} query Local analytics filters to forward.
 * @returns {Promise<Object>} The peer response, or a rejection if unavailable.
 */
async function fetchBackendAnalytics(backend, path, query = {}) {
  const endpoint = new URL(path, backend.url);
  if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error('Unsupported peer protocol');
  endpoint.search = new URLSearchParams(query).toString();
  const apiKey = backend.apiKeyEnvVar ? process.env[backend.apiKeyEnvVar] : null;
  const response = await fetch(endpoint, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('Peer analytics unavailable');
  return response.json();
}

// Dashboard peer metrics are local-only and expose no generic proxy path.
const peerAnalyticsMetrics = new Map([
  ['stats', ['/api/stats', []]],
  ['live', ['/api/analytics', ['minutes']]],
  ['history', ['/api/analytics/history', ['range']]],
  ['crashes', ['/api/analytics/crashes', ['range']]],
  ['request-stats', ['/api/analytics/request-stats', ['window']]],
  ['request-series', ['/api/analytics/request-series', ['window', 'model']]],
]);

app.get('/api/analytics/peers', async (req, res) => {
  const backends = (config.backends?.directory || []).filter(backend => backend.enabled && backend.tested);
  const peers = await Promise.all(backends.map(async ({ id, name, ...backend }) => {
    try {
      const stats = await fetchBackendAnalytics(backend, '/api/stats');
      if (!stats?.cpu || !stats?.queue) return { id, name, stats: null };
      const { gpu, cpu, activeModel, queue, guard, context } = stats;
      return { id, name, stats: { gpu, cpu, activeModel, queue, guard, context } };
    } catch {
      return { id, name, stats: null };
    }
  }));
  const identity = describeNodeIdentity();
  res.json({ peers, localName: identity.bootstrap ? identity.systemHostname : identity.name });
});

app.get('/api/analytics/peer/:id/:metric', async (req, res) => {
  const metric = peerAnalyticsMetrics.get(req.params.metric);
  const backend = config.backends?.directory?.find(
    entry => entry.id === req.params.id && entry.enabled && entry.tested
  );
  if (!metric || !backend) return res.status(404).json({ error: 'Analytics peer or metric not found' });

  const [path, allowed] = metric;
  const query = Object.fromEntries(allowed.filter(key => typeof req.query[key] === 'string')
    .map(key => [key, req.query[key]]));
  try {
    const data = await fetchBackendAnalytics(backend, path, query);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid peer analytics response');
    }
    return res.json(data);
  } catch {
    return res.status(502).json({ error: 'Peer analytics are unavailable' });
  }
});

// Per-model performance breakdown across 24h / 7d / 30d / all-time windows.
// Aggregates analyticsHistory minute records via request-count-weighted average
// of the per-model tok/s map (mtps) using mc (per-model request counts).
//
// Response shape:
//   {
//     models: [
//       {
//         name: "Dahaka Ollama/Qwen_Qwen3-8B-GGUF",
//         backend: "Dahaka Ollama",  // null when local
//         isRemote: true,
//         windows: {
//           "24h": { tps: 87.3, requests: 1240 },
//           "7d":  { tps: 84.1, requests: 9842 },
//           "30d": { tps: 83.2, requests: 41020 },
//           "all": { tps: 82.7, requests: 88203 }
//         }
//       },
//       ...
//     ]
//   }
// Sorted by 24h tps desc, falling back to all-time tps when the 24h window is empty.
app.get('/api/analytics/models', async (req, res) => {
  const now = Date.now();
  const windows = {
    '24h': 24 * 3600000,
    '7d': 7 * 86400000,
    '30d': 30 * 86400000,
    'all': null
  };

  // models[name] -> { windows: { key -> {sumTpsWeighted, totalRequests} } }
  const models = {};

  for (const rec of analyticsHistory) {
    if (!rec.mtps || !rec.mc) continue;
    for (const [name, tps] of Object.entries(rec.mtps)) {
      const count = rec.mc[name] || 0;
      if (count <= 0 || !isRankingThroughput(tps)) continue;
      if (!models[name]) {
        models[name] = {
          windows: Object.fromEntries(Object.keys(windows).map(k => [k, { sum: 0, requests: 0 }]))
        };
      }
      for (const [key, windowMs] of Object.entries(windows)) {
        if (windowMs != null && rec.ts < now - windowMs) continue;
        const slot = models[name].windows[key];
        slot.sum += tps * count;
        slot.requests += count;
      }
    }
  }

  let result = Object.entries(models).map(([name, agg]) => {
    const slashIdx = name.indexOf('/');
    const isRemote = slashIdx > 0;
    const backend = isRemote ? name.slice(0, slashIdx) : null;
    const displayModel = isRemote ? name.slice(slashIdx + 1) : name;
    const windowsOut = {};
    for (const [key, slot] of Object.entries(agg.windows)) {
      windowsOut[key] = {
        tps: slot.requests > 0 ? Math.round((slot.sum / slot.requests) * 10) / 10 : 0,
        requests: slot.requests
      };
    }
    return { name, backend, isRemote, model: displayModel, windows: windowsOut };
  });

  if (req.query.fleet === '1') {
    const peers = (config.backends?.directory || []).filter(backend => backend.enabled && backend.tested);
    const history = await Promise.allSettled(peers.map(async backend => {
      const payload = await fetchBackendAnalytics(backend, '/api/analytics/models');
      if (!Array.isArray(payload?.models)) throw new Error('Invalid peer model analytics');
      return payload.models.filter(row => row?.isRemote === false && row.backend == null).map(row => {
        if (typeof row.model !== 'string' || !row.model) throw new Error('Invalid peer model name');
        const modelWindows = Object.fromEntries(Object.keys(windows).map(key => {
          const value = row.windows?.[key];
          if (!Number.isFinite(value?.tps) || !Number.isFinite(value?.requests)) {
            throw new Error('Invalid peer performance window');
          }
          return [key, isRankingThroughput(value.tps) ? { tps: value.tps, requests: value.requests } : { tps: 0, requests: 0 }];
        }));
        return { name: `${backend.name}/${row.model}`, backend: backend.name,
          isRemote: true, model: row.model, windows: modelWindows };
      });
    }));
    const replacementRows = new Map();
    history.forEach((entry, index) => {
      if (entry.status === 'fulfilled') replacementRows.set(peers[index].name, entry.value);
    });
    result = result.filter(row => !replacementRows.has(row.backend))
      .concat([...replacementRows.values()].flat());
  }

  result.sort((a, b) => {
    const at = a.windows['24h'].tps || a.windows.all.tps;
    const bt = b.windows['24h'].tps || b.windows.all.tps;
    return bt - at;
  });

  res.json({ models: result });
});

// Per-model performance detail from the durable per-request store: request
// count, average/median/min/max tok/s, average duration and average TTFT,
// each model additionally broken down by concurrency ("slots"). Unlike
// /api/analytics/models — which averages minute-level snapshots and so can
// only report a mean — this reads individual requests, which is what makes
// median/min/max and TTFT possible.
app.get('/api/analytics/request-stats', (req, res) => {
  const window = req.query.window || '24h';
  res.json(aggregateRequestStats(requestSamples, { now: Date.now(), window }));
});

// Chronological per-request measurements for one model or all models. This is
// intentionally separate from request-stats so the established aggregate
// response remains backward-compatible for existing dashboard/CLI consumers.
app.get('/api/analytics/request-series', async (req, res) => {
  const window = req.query.window || '24h';
  const model = typeof req.query.model === 'string' && req.query.model.length > 0
    ? req.query.model
    : null;
  const peer = req.query.peer;
  if (peer === undefined) {
    return res.json(buildRequestSeries(requestSamples, { now: Date.now(), window, model }));
  }

  const backend = config.backends?.directory?.find(
    entry => entry.id === peer && entry.enabled && entry.tested
  );
  if (!backend) return res.status(404).json({ error: 'Analytics peer not found' });

  try {
    const series = await fetchBackendAnalytics(backend, '/api/analytics/request-series',
      model ? { window, model } : { window });
    if (typeof series?.window !== 'string' || !Array.isArray(series.models)
      || !Array.isArray(series.workloads) || !Array.isArray(series.points)) {
      throw new Error('Invalid peer analytics response');
    }
    return res.json({ window: series.window, model: series.model ?? null,
      models: series.models, workloads: series.workloads, points: series.points });
  } catch {
    return res.status(502).json({ error: 'Peer performance history is unavailable' });
  }
});

app.get('/api/analytics/crashes', (req, res) => {
  const range = req.query.range || '1w';
  const now = Date.now();
  const rangeMs = { '1h': 3600000, '1d': 86400000, '1w': 604800000, '1m': 2592000000, '1y': 31536000000 };
  const cutoff = now - (rangeMs[range] || rangeMs['1w']);
  const events = crashHistory.filter(e => e.ts > cutoff);

  // Aggregate crashes by model
  const byModel = {};
  for (const e of events) {
    const models = e.activeModels?.length ? e.activeModels : [e.model || e.preset || 'unknown'];
    for (const m of models) {
      byModel[m] = (byModel[m] || 0) + 1;
    }
  }

  res.json({
    events,
    summary: {
      total: events.length,
      byModel,
      byTrigger: {
        exit_handler: events.filter(e => e.trigger === 'exit_handler').length,
        fetch_retry: events.filter(e => e.trigger === 'fetch_retry').length
      }
    }
  });
});

// OpenAI-compatible models endpoint - returns models from llama.cpp that can be loaded
/**
 * List locally available, active, aliased, DS4, and embedding models.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after the model catalog response is sent.
 */
async function handleModels(req, res) {
  try {
    // ds4 engine active: llama-server is stopped and serves nothing. Advertise the
    // single ds4 model (owned_by 'ds4') plus any configured default aliases, and
    // skip the llama /models + disk-scan shape entirely.
    const ds4List = ds4ModelsList(config, { currentEngine, currentPreset, created: Math.floor(Date.now() / 1000) });
    if (ds4List) {
      const ds4Capabilities = contextCapabilities(currentEngine);
      const out = { object: 'list', data: ds4List.map(entry => ({ ...entry, context_management: ds4Capabilities })) };
      // The other Strata presets stay listed (unloaded) beside the active exclusive model.
      for (const entry of strataCatalogEntries(config, { currentEngine, currentPreset, created: Math.floor(Date.now() / 1000) })) {
        if (!out.data.some((m) => m.id === entry.id)) out.data.push({ ...entry, context_management: contextCapabilities(ENGINE_TYPES.STRATA, { slotCacheEnabled: slotCacheCfg().enabled, slotOperationsSupported: false }) });
      }
      // An alias can only advertise a window it can prove, so it is resolved from the
      // windows this response already reports for the real models behind it.
      const ds4Contexts = Object.fromEntries(
        ds4List.filter(entry => Number.isFinite(entry.n_ctx) && entry.n_ctx > 0).map(entry => [entry.id, entry.n_ctx]),
      );
      for (const entry of aliasListEntries(config, Math.floor(Date.now() / 1000), ds4Contexts)) {
        out.data.push({
          ...entry,
          context_management: contextCapabilities(entry.engine, { slotCacheEnabled: slotCacheCfg().enabled }),
        });
      }
      out.data = addModelCapabilityMetadata(out.data, resolveModelCapabilities);
      return res.json(out);
    }

    // Aliases from config
    const aliases = config.modelAliases || {};

    // Build a merged model list: the running router's models (authoritative,
    // with live status) take precedence, and every downloaded model on disk is
    // also listed so /v1/models reflects what is AVAILABLE even when the router
    // is idle/stopped (previously this returned nothing unless a model was loaded).
    const byId = new Map();
    // normalizeModelKey, not a local regex: the router names a model
    // "Qwen3-8B-Q4_K_M" while the file on disk is "Qwen3-8B-Q4_K_M.gguf", and a
    // key that keeps the extension makes those two look like different models —
    // which listed the same model twice in the chat picker.
    const norm = normalizeModelKey;
    const seenNorm = new Set();
    const duoWeights = duoWeightPaths();
    const localModels = scanLocalModels();

    // 1) Models reported by the running router (if it is up).
    try {
      const response = await fetch(`http://localhost:${LLAMA_PORT}/models`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const llamaModels = await response.json();
        for (const m of (llamaModels.data || [])) {
          if (!qwen38FlashNextCatalogEntryAvailable({
            modelId: m.id,
            incomplete: m.incomplete || localModels.some((local) => local.incomplete && (
              norm(local.name) === norm(m.id) || norm(local.firstPartName) === norm(m.id)
            )),
            plannerExists: duoWeights.plannerExists,
          })) continue;
          const args = m.status?.args || [];
          const ctxIndex = args.indexOf('--ctx-size');
          const n_ctx = ctxIndex >= 0 ? parseInt(args[ctxIndex + 1]) : null;
          byId.set(m.id, {
            id: m.id,
            object: 'model',
            created: m.created || Math.floor(Date.now() / 1000),
            owned_by: m.owned_by || 'llamacpp',
            meta: m.meta || null,
            n_ctx: n_ctx || config.contextSize || null,
            displayName: m.id,
            status: m.status?.value || 'unknown',
            alias: aliases[m.id] || null,
            context_management: contextCapabilities('llama', {
              slotCacheEnabled: slotCacheCfg().enabled,
              slotOperationsSupported: rememberModelSlotCapability(m),
            }),
          });
          seenNorm.add(norm(m.id));
        }
      }
    } catch {
      // Router idle/stopped — fall through to the filesystem list.
    }

    // 2) Downloaded models on disk that the router did not already report.
    for (const lm of localModels) {
      if (!qwen38FlashNextCatalogEntryAvailable({
        modelId: lm.name, incomplete: lm.incomplete, plannerExists: duoWeights.plannerExists,
      })) continue;
      if (byId.has(lm.name) || seenNorm.has(norm(lm.name))) continue;
      // A file inside a repo directory the router already serves is the SAME model. The
      // router serves the directory as one id; the disk scan sees the file within it, and
      // normalizeModelKey cannot collapse the two because a path normalises to
      // directory+file. Listing both advertised every model twice - once servable, once
      // not - and choosing the path form failed with "model '<dir>/<file>.gguf' not
      // found". It also exposed speculative-decoding drafters (dflash-kquant.gguf) as
      // though they were chat models.
      const dirKey = modelDirectoryKey(lm.name);
      if (dirKey && seenNorm.has(dirKey)) continue;
      byId.set(lm.name, {
        id: lm.name,
        object: 'model',
        created: Math.floor((lm.modified ? new Date(lm.modified).getTime() : Date.now()) / 1000),
        owned_by: 'llamacpp',
        meta: null,
        n_ctx: config.contextSize || null,
        displayName: lm.name,
        status: 'available',
        alias: aliases[lm.name] || null,
        size: lm.size || 0,
        context_management: contextCapabilities('llama', {
          slotCacheEnabled: slotCacheCfg().enabled,
          slotOperationsSupported: false,
        }),
      });
    }

    // 3) DS4 weights that are downloaded but not loaded. DS4 runs exclusively
    // and is never auto-started, so it is absent from both the router's list and
    // the MODELS_DIR scan (its GGUFs live in a dedicated dir because that quant
    // only loads in ds4-server). Listing them is what makes a downloaded DS4
    // selectable: requesting one activates DS4 and evicts the resident models.
    try {
      const ds4cfg = resolveDs4Config(config, RUNTIME_ENV);
      for (const f of listDs4GgufFiles(ds4cfg.ggufDir, { existsSync, readdirSync, statSync })) {
        if (byId.has(f.name) || seenNorm.has(norm(f.name))) continue;
        byId.set(f.name, {
          id: f.name,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'ds4',
          meta: null,
          n_ctx: null,
          displayName: f.name,
          status: currentEngine === ENGINE_TYPES.DS4 ? 'loaded' : 'available',
          alias: aliases[f.name] || null,
          size: f.sizeBytes || 0,
          engine: ENGINE_TYPES.DS4,
          context_management: contextCapabilities(ENGINE_TYPES.DS4, {
            slotCacheEnabled: slotCacheCfg().enabled,
            slotOperationsSupported: false,
          }),
        });
        seenNorm.add(norm(f.name));
      }
    } catch { /* ds4 not configured on this host — leave the list as-is */ }

    // 4) Strata presets: every configured one is listed, active or not (activating one
    // is what requesting it does, exactly like DS4).
    for (const entry of strataCatalogEntries(config, { currentEngine, currentPreset, created: Math.floor(Date.now() / 1000) })) {
      if (byId.has(entry.id)) continue;
      byId.set(entry.id, { ...entry, alias: aliases[entry.id] || null, context_management: contextCapabilities(ENGINE_TYPES.STRATA, { slotCacheEnabled: slotCacheCfg().enabled, slotOperationsSupported: false }) });
    }

    const data = { object: 'list', data: [...byId.values()] };

    // Duo is a workflow across two resident models, so the router does not know it and
    // no disk scan can find it — it has to be advertised explicitly. It MUST appear here
    // and not only on /api/models: the chat picker reads /v1/models (ui/src/pages/Chat.jsx),
    // so a duo listed only on the manager's own endpoint is invisible in the UI.
    const duoEntry = duoChainModelEntry(duoWeights);
    if (duoEntry) {
      data.data.push({
        id: duoEntry.name,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'llama-manager',
        meta: null,
        n_ctx: null,
        displayName: duoEntry.displayName,
        status: 'available',
        alias: null,
        size: 0,
        engine: ENGINE_TYPES.LLAMA,
        context_management: contextCapabilities(ENGINE_TYPES.LLAMA, {
          slotCacheEnabled: false,
          slotOperationsSupported: false,
        }),
      });
    }

    // Advertise the configured default-big/default-small aliases so clients can
    // discover them (only those with a configured target are listed).
    // Local models first, then anything a remote backend has told us. An alias
    // target on another host is invisible to the local catalogue, and that is the
    // ordinary case for a chained alias such as default-big.
    const contextByModelId = {
      ...knownRemoteWindows(),
      ...Object.fromEntries(
        [...byId.entries()]
          .filter(([, entry]) => Number.isFinite(entry?.n_ctx) && entry.n_ctx > 0)
          .map(([id, entry]) => [id, entry.n_ctx]),
      ),
    };
    for (const entry of aliasListEntries(config, Math.floor(Date.now() / 1000), contextByModelId)) {
      const aliasTarget = byId.get(entry.aliasTarget);
      data.data.push({
        ...entry,
        context_management: contextCapabilities(entry.engine, {
          slotCacheEnabled: slotCacheCfg().enabled,
          slotOperationsSupported: aliasTarget?.context_management?.conversation_affinity === true,
        }),
      });
    }
    // Append the dedicated embedding model so it is selectable by the orchestrator.
    const ec = resolveEmbedConfig(config, RUNTIME_ENV);
    if (ec.runnable) {
      let embedId = ec.model;
      try {
        const er = await fetch(`http://localhost:${ec.port}/models`, { signal: AbortSignal.timeout(3000) });
        if (er.ok) { const ej = await er.json(); embedId = ej.data?.[0]?.id || ec.model; }
      } catch { /* embed server down; fall back to configured id */ }
      data.data.push({
        id: embedId, object: 'model', created: Math.floor(Date.now() / 1000),
        owned_by: 'llamacpp', meta: null, n_ctx: ec.ctxSize || null,
        displayName: embedId, status: 'embedding', alias: (config.modelAliases || {})[embedId] || null,
        task: 'embedding', dimension: config.embed?.dimension || null,
        context_management: contextCapabilities('embedding'),
      });
    }
    // Drop mmproj projector companions. The router lists every GGUF it finds,
    // but a projector has no language model behind it: selecting one made the
    // router answer `model '<name>' not found`, which reached the caller as an
    // empty completion rather than an error.
    data.data = data.data.filter((m) => !isProjectorModelId(m?.id));
    data.data = annotateModelResidency(data.data, desiredResidentModels());
    data.data = addModelCapabilityMetadata(data.data, resolveModelCapabilities, localModels);
    res.json(data);
  } catch (error) {
    console.error('[v1/models] Error fetching from llama.cpp:', error.message);
    // Fallback to empty list if llama.cpp is not available
    res.json({ object: 'list', data: [] });
  }
}
app.get('/api/v1/models', handleModels);
app.get('/v1/models', handleModels);

/**
 * Proxy an exact input-token request to the concrete local llama.cpp model.
 * Remote and DS4 paths return explicit unsupported results because their
 * tokenizer/template state is not available to this manager process.
 * @param {'chat'|'responses'} kind OpenAI request family.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Completes the HTTP response.
 */
async function handleExactInputTokenRequest(kind, req, res) {
  const rawModel = req.body?.model || 'default';
  const { requestedModel: resolvedModel } = resolveRequestModel(rawModel);
  const endpoint = kind === 'chat' ? 'chat/completions' : 'responses';

  if (currentEngine !== ENGINE_TYPES.LLAMA || ds4PresetForModel(config, resolvedModel)) {
    res.status(501).json({
      error: {
        message: `exact ${kind} input counting is unsupported for the active ${activeExclusive()?.label || 'DS4'} engine`,
        type: 'unsupported_feature',
        code: 'exact_input_tokens_unsupported',
      },
      requested_model: rawModel,
      resolved_model: resolvedModel,
      engine: currentEngine,
    });
    return;
  }

  const routing = resolveBackend(resolvedModel, endpoint, req.body || {});
  if (routing.blocked) return sendBlockedResidency(res, routing);
  if (routing.remote) {
    res.status(501).json({
      error: {
        message: `exact ${kind} input counting is not advertised by remote backend ${routing.backend.id}`,
        type: 'unsupported_feature',
        code: 'exact_input_tokens_unsupported',
      },
      requested_model: rawModel,
      resolved_model: resolvedModel,
      engine: 'remote',
      backend: routing.backend.id,
    });
    return;
  }

  try {
    await acquireLocalSlot(req, res, { model: resolvedModel, endpoint: `${endpoint}/input_tokens` });
    await ensureModelServed(resolvedModel);
    const result = await requestExactInputTokens({
      kind,
      baseUrl: `http://localhost:${LLAMA_PORT}`,
      requestedModel: rawModel,
      resolvedModel,
      engine: ENGINE_TYPES.LLAMA,
      body: req.body || {},
      signal: req.signal,
    });
    res.json(result);
  } catch (error) {
    const status = error instanceof ContextUpstreamError ? error.status : (error.statusCode || 502);
    res.status(status).json({
      error: {
        message: error.message || 'exact input counting failed',
        type: status === 400 ? 'invalid_request_error' : 'upstream_error',
        code: 'exact_input_tokens_failed',
        ...(error.details ? { details: error.details } : {}),
      },
      requested_model: rawModel,
      resolved_model: resolvedModel,
      engine: ENGINE_TYPES.LLAMA,
    });
  }
}

app.post('/api/v1/chat/completions/input_tokens', (req, res) => handleExactInputTokenRequest('chat', req, res));
app.post('/api/v1/responses/input_tokens', (req, res) => handleExactInputTokenRequest('responses', req, res));

/** Return whether the concrete model is already resident without loading it. */
async function isLocalModelResident(model) {
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/v1/models`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return false;
    const payload = await response.json();
    return (payload.data || []).some(entry => entry.id === model && entry.status?.value === 'loaded');
  } catch {
    return false;
  }
}

/**
 * Remove current live-slot ownership for records selected by a cache deletion.
 * Erasure runs on the local execution lane and never loads a nonresident model;
 * a skipped erase remains safe because the mapping is invalidated and every
 * subsequent cold assignment erases before use.
 *
 * @param {Object[]} records Internal affinity records returned by listScope.
 * @returns {Promise<{invalidated:number,erased:number,deferred:number}>} Lifecycle counts.
 */
async function eraseOwnedAffinitySlots(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return { invalidated: 0, erased: 0, deferred: 0 };
  }
  let queueId = null;
  let erased = 0;
  let deferred = 0;
  try {
    queueId = await llamaQueue.acquire({
      model: records[0].model,
      endpoint: 'context/cache/delete',
      priority: 'interactive',
    });
    for (const record of records) {
      slotAffinity.invalidate(record.model, record.lineageKey);
      if (!(await isLocalModelResident(record.model))) {
        deferred++;
        continue;
      }
      try {
        await eraseSlotForColdAssignment({
          baseUrl: `http://localhost:${LLAMA_PORT}`,
          model: record.model,
          slotId: record.slotId,
        });
        erased++;
      } catch {
        deferred++;
      }
    }
  } catch {
    deferred = records.length;
    for (const record of records) slotAffinity.invalidate(record.model, record.lineageKey);
  } finally {
    if (queueId != null) llamaQueue.release(queueId);
  }
  return { invalidated: records.length, erased, deferred };
}

/**
 * Fold engine-reported prefill telemetry into a prepared lease's timing recorder
 * and return the finalized public evidence record. Engine timings are recorded
 * as a separate `engine_reported` dimension so they can never be conflated with
 * the manager-observed prefill window; leases without a recorder keep whatever
 * record they already published.
 *
 * @param {Object} lease Internal prepared-context lease.
 * @param {Object} [outcome] Prefill outcome.
 * @param {Object|null} [outcome.result] Parsed llama.cpp prefill response, when one arrived.
 * @returns {Record<string, unknown>|undefined} The finalized timing-evidence record.
 */
function finalizePreparedTiming(lease, { result = null } = {}) {
  const recorder = lease?.timingRecorder;
  if (!recorder) return lease?.timingEvidence;
  const timings = result?.timings || null;
  const cachedTokens = result?.usage?.prompt_tokens_details?.cached_tokens
    ?? timings?.cache_n ?? timings?.prompt_n_cached ?? 0;
  if (timings) {
    recorder.setEngineTimings({
      promptMs: timings.prompt_ms,
      predictedMs: timings.predicted_ms,
      promptN: timings.prompt_n,
      cacheN: Number(cachedTokens) || 0,
    });
  }
  // A concrete model differing from the certified one must invalidate the
  // record rather than silently certify a swapped model.
  if (result?.model) recorder.noteObservedModel(result.model);
  if (Number.isInteger(lease.inputTokens)) {
    recorder.setTokenAccounting({
      exactInputTokens: lease.inputTokens,
      cachedTokens: Math.min(Number(cachedTokens) || 0, lease.inputTokens),
      source: 'exact_input_tokens_endpoint',
    });
  }
  recorder.setCacheSignals({ cacheHitKind: lease.slotNeedsReset ? 'none' : 'affinity' });
  return recorder.build();
}

/** Run zero-output prefill on the background lane and update its opaque lease. */
async function schedulePreparedPrefill(leaseId, scopeId) {
  const lease = preparedContexts.getInternal(leaseId, scopeId);
  if (!lease) return;
  const controller = new AbortController();
  preparedContexts.update(leaseId, scopeId, { status: 'prefilling', abortController: controller, prefillStartedAt: Date.now() });
  let queueId = null;
  try {
    queueId = await llamaQueue.acquire({
      model: lease.resolvedModel,
      endpoint: 'context/prepare',
      priority: 'background',
      signal: controller.signal,
      onPreempt: reason => controller.abort(reason),
    });
    if (lease.slotNeedsReset) {
      await eraseSlotForColdAssignment({
        baseUrl: `http://localhost:${LLAMA_PORT}`,
        model: lease.resolvedModel,
        slotId: lease.internalSlotId,
        signal: controller.signal,
      });
    }
    lease.timingRecorder?.mark('prefill_started');
    const response = await fetch(`http://localhost:${LLAMA_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...managerControlledContextBody(lease.preparationBody, lease.resolvedModel),
        stream: false,
        // llama.cpp b9820 clamps a zero decode budget to one token and does not
        // retain a reusable prefix on its special n_predict=0 path. Request the
        // minimum explicitly, consume it privately, and never expose or append it.
        max_tokens: 1,
        n_predict: 1,
        cache_prompt: true,
        id_slot: lease.internalSlotId,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const details = (await response.text().catch(() => '')).slice(0, 500);
      throw new Error(`llama.cpp prefill failed (${response.status}): ${details}`);
    }
    const result = await response.json();
    lease.timingRecorder?.mark('prefill_completed');
    const discardedDecodeTokens = result.usage?.completion_tokens || result.timings?.predicted_n || 0;
    preparedContexts.update(leaseId, scopeId, {
      status: 'ready',
      preparationOutcome: 'prefilled',
      prefillMs: Date.now() - lease.prefillStartedAt,
      readyAt: Date.now(),
      discardedDecodeTokens,
      slotNeedsReset: false,
      abortController: null,
      preparationBody: null,
      timingEvidence: finalizePreparedTiming(lease, { result }),
    });
  } catch (error) {
    const cancelled = controller.signal.aborted;
    if (cancelled) lease.timingRecorder?.cancel(String(controller.signal.reason || 'cancelled'));
    preparedContexts.update(leaseId, scopeId, {
      status: cancelled ? 'cancelled' : 'failed',
      preparationOutcome: cancelled ? String(controller.signal.reason || 'cancelled') : 'upstream_error',
      error: cancelled ? undefined : String(error.message || error).slice(0, 500),
      abortController: null,
      preparationBody: null,
      timingEvidence: finalizePreparedTiming(lease),
    });
  } finally {
    if (queueId != null) llamaQueue.release(queueId);
  }
}

/** Prepare an exact counted prefix and optionally schedule cancellable resident-only prefill. */
app.post('/api/v1/context/prepare', async (req, res) => {
  const requestedModel = req.body?.model || 'default';
  const { requestedModel: resolvedModel } = resolveRequestModel(requestedModel);
  const scope = deriveCacheScope(req.headers);
  const mode = req.body?.mode || 'count';
  const timing = createRequestTimingRecorder({
    profile: mode === 'prefill' ? TIMING_EVIDENCE_PROFILES.PREFILL : TIMING_EVIDENCE_PROFILES.COUNT,
    requestedModel,
    resolvedModel,
    engine: currentEngine,
    priority: 'interactive',
    routingPolicy: 'local_only',
  });
  if (!['count', 'prefill'].includes(mode)) {
    return res.status(400).json({ error: { message: 'mode must be count or prefill', type: 'invalid_request_error' } });
  }
  if (!Array.isArray(req.body?.messages)) {
    return res.status(400).json({ error: { message: 'messages must be an array', type: 'invalid_request_error' } });
  }

  let priority;
  try {
    priority = normalizeContextPreparePriority(req.body?.priority ?? req.body?.request_priority);
  } catch (error) {
    return res.status(400).json({
      error: { message: error.message, type: 'invalid_request_error', code: error.code },
      requested_model: requestedModel,
      resolved_model: resolvedModel,
      context_cache_contract: CONTEXT_CACHE_CONTRACT_VERSION,
    });
  }
  // The evidence record certifies the priority class the request actually ran
  // under, not the compatible default assumed before the body was parsed.
  timing.setIdentity({ priority });
  const residency = resolveContextResidency({
    mode,
    priority,
    residentOnly: req.body?.resident_only,
    allowModelLoad: req.body?.allow_model_load,
  });

  // Engine support is decided before any upstream probe so an engine that cannot
  // prepare contexts never causes a llama.cpp round trip.
  const unsupportedEngine = contextPrepareEngineDecision(currentEngine);
  if (unsupportedEngine) {
    return res.status(unsupportedEngine.httpStatus).json({
      error: {
        message: unsupportedEngine.message,
        type: 'not_supported_error',
        code: unsupportedEngine.code,
      },
      requested_model: requestedModel,
      resolved_model: resolvedModel,
      engine: currentEngine,
      context_cache_contract: CONTEXT_CACHE_CONTRACT_VERSION,
    });
  }

  const slotOperationsSupported = await modelHasSlotOperations(resolvedModel);
  const capabilities = { exact_count: true, exact_render: true, kv_prefill: slotOperationsSupported };
  // Request identity is derived once, before any lease can be built, so every
  // projection this route can return — counted, prefilled, skipped, cancelled —
  // binds to the same request. A downstream verifier can then attest a refusal
  // as precisely as a successful count.
  const requestHash = contextPrefixRequestHash(req.body, resolvedModel);
  /** Build a terminal lease describing preparation that never touched the model. */
  const terminalLease = decision => preparedContexts.create({
    scopeId: scope.id,
    requestedModel,
    resolvedModel,
    engine: ENGINE_TYPES.LLAMA,
    mode,
    priority,
    residentOnly: residency.residentOnly,
    residencySource: residency.source,
    status: decision.status,
    preparationOutcome: decision.preparationOutcome,
    capabilities,
    requestHash,
    compatibilityHash: compatibilityFingerprint({ resolvedModel, engine: ENGINE_TYPES.LLAMA }),
    // A lease that never touched the model still publishes evidence: whatever
    // was measured (queue wait, when admission was reached) plus typed reasons
    // for every dimension that never ran.
    timingEvidence: timing.build(),
  });

  const preflight = contextPrepareAdmission({
    mode,
    engine: ENGINE_TYPES.LLAMA,
    slotOperationsSupported,
    residentOnly: residency.residentOnly,
    isResident: residency.residentOnly ? await isLocalModelResident(resolvedModel) : true,
  });
  if (preflight.decision === 'unsupported') {
    return res.status(preflight.httpStatus).json({
      error: { message: preflight.message, type: 'not_supported_error', code: preflight.code },
      requested_model: requestedModel,
      resolved_model: resolvedModel,
      engine: ENGINE_TYPES.LLAMA,
      context_cache_contract: CONTEXT_CACHE_CONTRACT_VERSION,
    });
  }
  if (preflight.decision === 'skip') {
    return res.status(preflight.httpStatus).json(terminalLease(preflight));
  }

  // Cancellation is cooperative: a realtime arrival preempts background
  // preparation, and the same controller aborts the upstream measurement calls.
  const controller = new AbortController();
  try {
    await acquireLocalSlot(req, res, {
      model: resolvedModel,
      endpoint: 'context/prepare',
      priority,
      signal: controller.signal,
      onPreempt: reason => {
        timing.cancel(String(reason ?? 'preempted'));
        controller.abort(reason);
      },
    });
    timing.mark('admitted');

    // Residency is re-verified INSIDE the lane. The preflight above is advisory:
    // only this check is ordered against model swaps and competing admissions.
    if (residency.residentOnly) {
      const admitted = contextPrepareAdmission({
        mode,
        engine: ENGINE_TYPES.LLAMA,
        slotOperationsSupported: await modelHasSlotOperations(resolvedModel),
        residentOnly: true,
        isResident: await isLocalModelResident(resolvedModel),
        stage: 'post_admission',
      });
      if (admitted.decision === 'skip') {
        return res.status(admitted.httpStatus).json(terminalLease(admitted));
      }
      if (admitted.decision === 'unsupported') {
        return res.status(admitted.httpStatus).json({
          error: { message: admitted.message, type: 'not_supported_error', code: admitted.code },
          requested_model: requestedModel,
          resolved_model: resolvedModel,
          engine: ENGINE_TYPES.LLAMA,
          context_cache_contract: CONTEXT_CACHE_CONTRACT_VERSION,
        });
      }
    } else {
      await ensureModelServed(resolvedModel);
    }

    const [count, rendered, revisions] = await Promise.all([
      requestExactInputTokens({
        kind: 'chat',
        baseUrl: `http://localhost:${LLAMA_PORT}`,
        requestedModel,
        resolvedModel,
        engine: ENGINE_TYPES.LLAMA,
        body: req.body,
        signal: controller.signal,
        recorder: timing,
      }),
      requestRenderedPrefix({
        baseUrl: `http://localhost:${LLAMA_PORT}`,
        resolvedModel,
        body: req.body,
        signal: controller.signal,
      }),
      modelServingRevisions(resolvedModel),
    ]);
    const compatibilityHash = revisions.compatibility;
    timing.setIdentity({ modelRevision: revisions.compatibility, tokenizerRevision: revisions.tokenizer });
    timing.setTokenAccounting({
      exactInputTokens: count.input_tokens,
      cachedTokens: 0,
      source: 'exact_input_tokens_endpoint',
    });
    const lease = preparedContexts.create({
      scopeId: scope.id,
      requestedModel,
      resolvedModel,
      engine: ENGINE_TYPES.LLAMA,
      mode,
      priority,
      residentOnly: residency.residentOnly,
      residencySource: residency.source,
      status: mode === 'prefill' ? 'queued' : 'ready',
      preparationOutcome: mode === 'prefill' ? 'prefill_scheduled' : 'counted',
      inputTokens: count.input_tokens,
      prefixHash: rendered.prefix_hash,
      compatibilityHash,
      requestHash,
      preparationBody: mode === 'prefill' ? req.body : null,
      retainedBody: mode === 'prefill' ? JSON.parse(JSON.stringify(req.body)) : null,
      capabilities,
      timingRecorder: mode === 'prefill' ? timing : null,
      timingEvidence: timing.build(),
    });

    if (mode === 'prefill') {
      const identity = deriveConversationCacheIdentity({
        explicitKey: req.body?.conversation_cache_key ?? req.body?.prompt_cache_key ?? lease.id,
        messages: req.body.messages,
      });
      const lineageKey = conversationLineageKey({
        scopeId: scope.id,
        resolvedModel,
        conversationCacheKey: identity.key,
      });
      const assignment = slotAffinity.assign({
        model: resolvedModel,
        lineageKey,
        scopeId: scope.id,
        slotCount: llamaSlotCount,
      });
      preparedContexts.update(lease.id, scope.id, {
        internalSlotId: assignment.slotId,
        lineageKey,
        slotNeedsReset: !assignment.hit,
      });
      queueMicrotask(() => schedulePreparedPrefill(lease.id, scope.id));
    }
    return res.status(mode === 'prefill' ? 202 : 201).json(preparedContexts.get(lease.id, scope.id));
  } catch (error) {
    // A preempted or client-cancelled measurement is a normal terminal outcome,
    // not an upstream failure: report it as a typed lease so the caller can tell
    // "realtime traffic took the lane" apart from "the engine broke".
    if (controller.signal.aborted) {
      return res.status(200).json(terminalLease({
        status: 'cancelled',
        preparationOutcome: String(controller.signal.reason || 'cancelled'),
      }));
    }
    const status = error instanceof ContextUpstreamError ? error.status : (error.statusCode || 502);
    return res.status(status).json({
      error: {
        message: error.message || 'context preparation failed',
        type: status === 400 ? 'invalid_request_error' : 'context_prepare_error',
        code: 'CONTEXT_PREPARE_FAILED',
        ...(error.details ? { details: error.details } : {}),
      },
      requested_model: requestedModel,
      resolved_model: resolvedModel,
      engine: ENGINE_TYPES.LLAMA,
      context_cache_contract: CONTEXT_CACHE_CONTRACT_VERSION,
    });
  }
});

/** Delete all prepared and persisted cache state owned by the caller scope. */
app.delete('/api/v1/context/cache', async (req, res) => {
  const scope = deriveCacheScope(req.headers);
  const resolvedModel = req.body?.model ? resolveRequestModel(req.body.model).requestedModel : undefined;
  const ownedSlots = slotAffinity.listScope(scope.id, resolvedModel);
  let deletedPrepared = 0;
  for (const lease of preparedContexts.list(scope.id)) {
    const internal = preparedContexts.getInternal(lease.id, scope.id);
    if (resolvedModel && internal?.resolvedModel !== resolvedModel) continue;
    if (preparedContexts.invalidate(lease.id, scope.id, 'scope_deleted')) deletedPrepared++;
  }
  const durable = slotCacheRegistry.invalidate({ scopeId: scope.id, resolvedModel });
  const live = await eraseOwnedAffinitySlots(ownedSlots);
  return res.json({
    deleted: {
      prepared: deletedPrepared,
      memory: live.invalidated,
      disk: durable.deleted,
      live_slots_erased: live.erased,
      live_slots_deferred: live.deferred,
    },
  });
});

/** Return scope-safe prepared lease status without revealing existence cross-scope. */
app.get('/api/v1/context/:id', (req, res) => {
  const lease = preparedContexts.get(req.params.id, deriveCacheScope(req.headers).id);
  return lease ? res.json(lease) : res.status(404).json({ error: { message: 'prepared context not found', code: 'CONTEXT_NOT_FOUND' } });
});

/** Invalidate one owned prepared lease and any attributable durable dump. */
app.delete('/api/v1/context/:id', async (req, res) => {
  const scope = deriveCacheScope(req.headers);
  const internal = preparedContexts.getInternal(req.params.id, scope.id);
  if (!internal) return res.status(404).json({ error: { message: 'prepared context not found', code: 'CONTEXT_NOT_FOUND' } });
  if (internal.lineageKey) {
    const owned = slotAffinity.get(internal.resolvedModel, internal.lineageKey);
    if (owned) await eraseOwnedAffinitySlots([owned]);
    slotCacheRegistry.invalidate({
      scopeId: scope.id,
      resolvedModel: internal.resolvedModel,
      lineageKey: internal.lineageKey,
    });
  }
  preparedContexts.invalidate(req.params.id, scope.id, 'client_deleted');
  return res.status(204).end();
});

// Sanitize messages for llama.cpp chat templates that reject both content+thinking on tool_calls
function sanitizeMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = 0;
  const result = messages.map(msg => {
    if (msg.role === 'assistant' && msg.tool_calls) {
      // Remove content key entirely if thinking is also present - even empty strings
      // The Jinja template checks key existence, not just truthiness
      if ('content' in msg && 'thinking' in msg) {
        changed++;
        const { content, thinking, ...rest } = msg;
        const merged = (thinking || '') + (content ? '\n' + content : '');
        return { ...rest, thinking: merged || '' };
      }
    }
    return msg;
  });
  console.log(`[sanitize] Processed ${messages.length} messages, fixed ${changed} tool_call messages`);
  return result;
}

// Check if an error is a template error that sanitization can fix
function isTemplateSanitizable(errorText) {
  return typeof errorText === 'string' &&
    errorText.includes('Cannot pass both content and thinking');
}

// Detect transient proxy/connection errors from llama.cpp (500 with connection-related messages)
function isProxyConnectionError(status, text) {
  if (status !== 500 || typeof text !== 'string') return false;
  const lower = text.toLowerCase();
  return lower.includes('could not establish connection') ||
    lower.includes('connection refused') ||
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('socket hang up') ||
    // llama.cpp upstream proxy errors — its embedded HTTP server emits these
    // when its slot subsystem fails to read/write the upstream KV proxy or
    // when a slot acquire-then-disconnect race fires. Treat them as
    // transient: retry (and on multiple failures restart the server).
    // Without this, an opencode streaming dispatch sees a raw HTTP-500
    // body mid-stream and Zod-rejects it as not-a-chat-chunk, killing
    // the worker.
    lower.includes('failed to read connection') ||
    lower.includes('failed to write connection') ||
    lower.includes('proxy error:');
}

// Wait for llama.cpp server to become healthy again (e.g. after OOM model reload)
async function waitForServerReady({ maxWait = 30000, pollInterval = 2000, label = 'proxy' } = {}) {
  const deadline = Date.now() + maxWait;
  console.log(`[${label}] Waiting up to ${maxWait / 1000}s for llama server to become ready...`);
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${LLAMA_PORT}/health`);
      if (res.ok) {
        console.log(`[${label}] Llama server is ready`);
        return true;
      }
    } catch { /* server not up yet */ }
    await new Promise(r => setTimeout(r, pollInterval));
  }
  console.error(`[${label}] Llama server did not become ready within ${maxWait / 1000}s`);
  return false;
}

// Max time to wait for a model to finish loading before giving up. A 65GB model
// (gpt-oss-120b) can take well over a minute to load, especially under contention —
// far longer than the old 30s ready window. Tunable via env.
const MODEL_LOAD_WAIT_MS = parseInt(process.env.MODEL_LOAD_WAIT_MS) || 180000;

// Is the llama.cpp ROUTER itself reachable? Used to distinguish "a model is still
// loading" (router up, child not yet serving — wait it out) from "the router crashed"
// (unreachable — restart). Checking the router's own /health (not the child) is what
// stops the restart-thrash that used to kill a loading 65GB child and loop.
async function isRouterHealthy() {
  try {
    const res = await fetch(`http://localhost:${LLAMA_PORT}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

// Poll the router until `model` reports status 'loaded'. Returns true once loaded,
// false on timeout. Lets a connection error during a model load be WAITED OUT instead
// of misread as a crash. Falls back to a plain readiness wait when no model is given.
async function waitForModelReady(model, { maxWait = MODEL_LOAD_WAIT_MS, pollInterval = 2000, label = 'proxy' } = {}) {
  if (!model) return waitForServerReady({ label, maxWait });
  const deadline = Date.now() + maxWait;
  console.log(`[${label}] Waiting up to ${maxWait / 1000}s for model "${model}" to finish loading...`);
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://localhost:${LLAMA_PORT}/v1/models`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json();
        const m = (data.data || []).find(x => x.id === model);
        if (m?.status?.value === 'loaded') {
          console.log(`[${label}] model "${model}" finished loading`);
          return true;
        }
      }
    } catch { /* router momentarily unreachable — keep polling */ }
    await new Promise(r => setTimeout(r, pollInterval));
  }
  console.error(`[${label}] model "${model}" did not finish loading within ${maxWait / 1000}s`);
  return false;
}

// Acquire a llamaQueue slot tied to the response lifecycle. The slot is held until
// the HTTP response closes or finishes — covering the full body stream so concurrency=1
// actually serializes GPU work. Returns { release, queueWait }. Safe to call once per
// proxy handler invocation; subsequent fetchWithRetry calls within the same handler
// share the held slot.
async function acquireLocalSlot(req, res, {
  model,
  endpoint,
  activeReqId,
  onWait,
  priority = 'interactive',
  onPreempt,
  beforeRelease,
  signal,
} = {}) {
  const queueStart = Date.now();

  // Guard: smart queue admission. We must NOT fail requests just because the queue is busy.
  // A deep-but-draining queue is allowed to grow (requests wait); we only reject as a LAST
  // RESORT when the model is genuinely STALLED (deep AND no local completion within stallMs)
  // or a runaway hard ceiling is hit. Requests that COULD offload to a remote were already
  // re-routed in resolveBackend, so by the time we reach acquireLocalSlot there is no viable
  // remote for this request (hasViableRemote: false → the decision is accept/reject only).
  // This preserves the original anti-pile-up-on-a-wedged-model protection via stall detection
  // instead of the crude fixed count that also failed healthy busy traffic.
  const _gc = guardCfg();
  if (_gc.enabled) {
    const admission = queueAdmissionDecision({
      pending: llamaQueue.pending,
      active: llamaQueue.active,
      hasViableRemote: false,
      maxQueueDepth: _gc.maxQueueDepth,
      hardMax: _gc.maxQueueHardCeiling,
      msSinceLastCompletion: Date.now() - lastLocalCompletionAt,
      stallMs: _gc.queueStallMs,
    });
    if (admission.action === 'reject') {
      const detail = admission.reason === 'stalled'
        ? `model appears stalled (no completion in ${Math.round(_gc.queueStallMs / 1000)}s)`
        : `hard queue ceiling ${_gc.maxQueueHardCeiling} reached`;
      const e = new Error(`Server busy: ${llamaQueue.pending} requests queued — ${detail}. Try again shortly.`);
      e.code = 'QUEUE_FULL'; e.statusCode = 503;
      throw e;
    }
  }

  // Guard: thermal throttle — hold new dispatch while the governor has paused us
  // (APU too hot), until it cools below the resume threshold or a max wait elapses.
  if (_gc.enabled && guardDispatchPaused) {
    const tStart = Date.now();
    while (guardDispatchPaused && (Date.now() - tStart) < 120000) {
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  // Guard: a GPU reservation has taken the card this model runs on, and no peer can serve
  // it. PARK the request until the card comes back rather than failing it — the same
  // contract as an engine mode swap, and the reason the drain plan queues a model instead
  // of erroring. Held before the queue slot is taken, mirroring the thermal gate above, so
  // a parked request does not occupy a slot it cannot use.
  if (gpuDrainedModels.get(model) === 'queue') {
    const gpuWaitStart = Date.now();
    while (gpuDrainedModels.get(model) === 'queue' && (Date.now() - gpuWaitStart) < GPU_DRAIN_PARK_MAX_MS) {
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  // Fire onWait every 5s while we're blocked on acquire(). Callers use this to
  // ship SSE keepalive comments so reverse proxies don't 504 on long queue waits.
  // The first tick happens after the first interval — short waits never trigger it.
  let waitTimer = null;
  if (typeof onWait === 'function') {
    const tick = () => {
      try {
        const position = llamaQueue.queue.findIndex(i => i.activeReqId === activeReqId);
        onWait({
          position: position >= 0 ? position : null,   // 0-based; null once acquired
          pending: llamaQueue.pending,
          active: llamaQueue.active,
          waitedMs: Date.now() - queueStart
        });
      } catch { /* keepalive must never throw */ }
    };
    waitTimer = setInterval(tick, 5000);
  }

  let slotId;
  // Context ladder (Qwen4 worker in router mode): reserve this request's KV tokens first,
  // waiting for room or stepping the window up. Inside the try so queue keepalives tick.
  let releaseCtx = () => {};
  try {
    if (model === DUO_WORKER_ID && currentMode === 'router') {
      releaseCtx = await ctxLadder.admit(req?.body, signal || getActiveRequestSignal(activeReqId), { background: priority === 'background' });
    }
    slotId = await llamaQueue.acquire({
      model: model || endpoint,
      endpoint,
      activeReqId,
      priority,
      onPreempt,
      signal: signal || getActiveRequestSignal(activeReqId),
    });
  } catch (error) {
    releaseCtx();
    throw error;
  } finally {
    if (waitTimer) clearInterval(waitTimer);
  }
  const queueWait = Date.now() - queueStart;
  if (queueWait > 100) {
    console.log(`[${endpoint}] Queued for ${queueWait}ms (active: ${llamaQueue.active}, pending: ${llamaQueue.pending})`);
  }
  // Reset the stall watchdog clock now that the request is actually about to hit
  // the upstream — queue-wait time shouldn't count toward the no-token timeout.
  // Also stamp slotAcquiredAt so the UI can show "active elapsed" separate from
  // "total elapsed" (which includes queue wait).
  markGenerationSlotAcquired(activeReqId);
  let released = false;
  let releasePending = false;
  const release = () => {
    if (released) return;
    released = true;
    // Record the completion so the queue-admission stall detector can tell a draining
    // queue (completions happening) from a wedged model (nothing completing).
    lastLocalCompletionAt = Date.now();
    llamaQueue.release(slotId);
    releaseCtx();
  };
  // Release when the HTTP response ends for any reason: clean finish, client disconnect,
  // socket error, abort. This guarantees the slot frees even if a downstream handler
  // forgets to call release() explicitly.
  if (res) {
    // Race fix: if the client disconnected WHILE we were waiting on
    // acquire(), the 'close' event already fired before we got here — our
    // listeners would never trigger and the slot would leak. Check
    // destroyed/writableEnded synchronously after attaching listeners and
    // release immediately if we're already past the point of no return.
    res.on('finish', async () => {
      if (released || releasePending) return;
      releasePending = true;
      try { await beforeRelease?.(); } catch { /* persistence is best effort */ }
      release();
    });
    res.on('close', () => {
      if (!releasePending) release();
    });
    if (res.destroyed || res.writableEnded) {
      release();
    }
  }
  return { slotId, release, queueWait };
}

/**
 * Start the managed llama child and retain the GPU restriction passed at launch.
 * Local visibility alone cannot describe placement when RPC is attached.
 *
 * @param {string} startScript Launcher script path.
 * @param {Object<string,string>} env Launcher environment.
 * @returns {import('child_process').ChildProcess} Supervised launcher.
 */
function spawnLlamaChild(startScript, env) {
  llamaStartedAt = Date.now();
  const child = spawn('bash', [startScript], {
    cwd: PROJECT_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    detached: false,
  });
  const localGpu = startScript.endsWith('/start-llama.sh') && env.LLAMA_GPU_UUID && !env.LLAMA_RPC_ENDPOINT
    ? (env.LLAMA_GPU_PCI || `GPU-${env.LLAMA_GPU_UUID}`)
    : null;
  llamaLaunches.set(child, {
    runtimeId: `${new Date(llamaStartedAt).toISOString()} (${child.pid})`,
    gpuDevices: localGpu ? [localGpu] : null,
  });
  return child;
}

// Retry fetch with backoff for transient connection failures (e.g. model switching in router mode)
// Also retries on proxy connection errors (500) with server health polling
// Returns { response, retries, retryErrors } so callers can log retry info
//
// NOTE: This no longer manages the llamaQueue slot. Callers in proxy handlers must
// acquire a slot via acquireLocalSlot() before calling fetchWithRetry on the local
// upstream. This ensures the slot is held through the streamed body, not just headers.
async function fetchWithRetry(url, options, { retries = 5, baseDelay = 1000, label = 'proxy', model, signal } = {}) {
  // Wake from idle shutdown if needed
  if (idleShutdown && (!llamaProcess || llamaProcess.killed)) {
    const msg = 'Waking llama-server from idle shutdown for incoming request...';
    console.log(`[idle] ${msg}`);
    addLog('system', msg);
    idleShutdown = false;
    await restartLlamaServer({ governed: false });
  }

  const result = await _fetchWithRetryInner(url, options, { retries, baseDelay, label, model, signal });
  // queueWait is filled in by acquireLocalSlot when applicable; default to 0 here
  result.queueWait = result.queueWait || 0;
  return result;
}

async function _fetchWithRetryInner(url, options, { retries = 5, baseDelay = 1000, label = 'proxy', model, signal } = {}) {
  const retryErrors = [];
  let hasRestarted = false;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      // Check if request was aborted before each attempt — if so, bail out
      // immediately. Continuing to retry with an already-aborted signal just
      // burns the backoff schedule (1+2+4+8+16s = 31s) on guaranteed-fail
      // attempts before giving up. Catch handles below treats abort as terminal.
      if (signal?.aborted) {
        const err = new DOMException('Request aborted (signal pre-check)', 'AbortError');
        err.name = 'AbortError';
        throw err;
      }
      const servingChild = llamaProcess;
      const response = await fetch(url, { ...options, dispatcher: llamaDispatcher, signal });
      const launch = response.ok && servingChild && servingChild === llamaProcess && llamaLaunches.get(servingChild);
      const placement = launch && typeof model === 'string' && model
        ? { instanceId: `${model} · ${launch.runtimeId}`, gpuDevices: launch.gpuDevices }
        : null;

      // Check for proxy connection errors (server may be reloading after OOM)
      if (response.status === 500 && attempt < retries) {
        // Clone before reading so we can return the original if it's not a proxy error
        const cloned = response.clone();
        const text = await cloned.text();
        if (isProxyConnectionError(500, text)) {
          const msg = text.slice(0, 300);
          console.log(`[${label}] Proxy connection error (attempt ${attempt + 1}/${retries + 1}): ${msg}`);
          addLog(label, `Proxy connection error, waiting for server to recover (attempt ${attempt + 1}/${retries + 1})`);
          retryErrors.push(msg);
          requestStatsAccum.retries++;
          // Track the upstream 500 in status codes so it appears in error code breakdown
          requestStatsAccum.statusCodes['500'] = (requestStatsAccum.statusCodes['500'] || 0) + 1;
          // A proxy-error 500 means the ROUTER responded (so it is UP) and a child
          // server is still loading the model. NEVER restart the router here — that
          // kills the loading child, so a large model (gemma-4-12b+mmproj, gpt-oss-120b)
          // can never finish loading. Just wait (the child keeps loading and stays warm)
          // and retry. Restarts are reserved for connection errors (router unreachable).
          const plan = upstreamRetryPlan({ kind: 'proxy', attempt, retries });
          console.log(`[${label}] Router proxy error (child loading); waiting ${plan.delayMs}ms then retrying (attempt ${attempt + 1}/${retries + 1})`);
          await new Promise(r => setTimeout(r, plan.delayMs));
          continue;
        }
        // Not a proxy error — return the original unconsumed response
        return { response, retries: attempt, retryErrors, restarted: hasRestarted, placement };
      }

      return { response, retries: attempt, retryErrors, restarted: hasRestarted, placement };
    } catch (err) {
      retryErrors.push(err.message);
      requestStatsAccum.retries++;
      // Abort is terminal — don't retry. The caller (or upstream client) gave
      // up; further retries on the same signal would instant-fail and waste
      // backoff seconds. Same fix as fetchRemoteBackend's retry loop.
      if (err.name === 'AbortError' || signal?.aborted) {
        err.retries = attempt;
        err.retryErrors = retryErrors;
        throw err;
      }
      // Node's fetch wraps errors: err.code may be undefined, real code is in err.cause.code
      const realCode = err.code || err.cause?.code || '';
      const isConnectionError = realCode === 'ECONNREFUSED' || realCode === 'ECONNRESET' ||
        err.message === 'fetch failed' || err.message?.includes('ECONNREFUSED') || err.message?.includes('ECONNRESET');
      // Track connection errors in status codes
      const errCodeLabel = isConnectionError ? (realCode || 'CONNFAIL') : '500';
      requestStatsAccum.statusCodes[errCodeLabel] = (requestStatsAccum.statusCodes[errCodeLabel] || 0) + 1;
      if (attempt === retries) {
        err.retries = attempt;
        err.retryErrors = retryErrors;
        throw err;
      }
      const delay = baseDelay * Math.pow(2, attempt);
      console.log(`[${label}] Connection failed (attempt ${attempt + 1}/${retries + 1}), retrying in ${delay}ms: ${err.message} (code: ${realCode || 'none'})`);
      // If connection failed, the model may simply still be LOADING (a 65GB model can
      // take far longer than the old 30s window). Only treat this as a crash + restart
      // if the ROUTER ITSELF is unreachable — restarting on a still-loading child killed
      // it and thrashed (each restart caused more ECONNREFUSED -> more restarts). If the
      // router answers /health, a child is loading/briefly unavailable: WAIT for the
      // model to finish loading instead of restarting.
      if (isConnectionError) {
        const routerHealthy = await isRouterHealthy();
        if (!routerHealthy && attempt >= 1 && !hasRestarted) {
          console.log(`[${label}] Router unreachable (${realCode || err.message}), restarting llama server...`);
          addLog(label, `Router unreachable (${realCode || err.message}), restarting llama server`);
          hasRestarted = true;
          requestStatsAccum.restarts++;
          recordCrashEvent({ exitCode: realCode || 'CONNFAIL', trigger: 'fetch_retry', model });
          await restartLlamaServer();
        } else {
          // Router is up (model still loading) or first attempt — wait it out.
          await waitForModelReady(model, { label });
        }
      } else {
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }
}

// Detect model load failure and unload other models to make room, then retry
function isModelLoadFailure(status, text) {
  return status === 500 && typeof text === 'string' && text.includes('failed to load');
}

async function unloadOtherModels(keepModel) {
  try {
    const modelsRes = await fetch(`http://localhost:${LLAMA_PORT}/models`);
    if (!modelsRes.ok) return false;
    const modelsData = await modelsRes.json();
    const loaded = modelsEligibleForUnload(modelsData.data || [], {
      keepModel,
      desiredModels: desiredResidentModels(),
    });
    if (loaded.length === 0) return false;

    console.log(`[model-switch] Unloading ${loaded.length} model(s) to make room for ${keepModel}`);
    for (const model of loaded) {
      console.log(`[model-switch] Unloading: ${model.id}`);
      addLog('models', `Auto-unloading ${model.id} to make room for ${keepModel}`);
      const unloadRes = await fetch(`http://localhost:${LLAMA_PORT}/models/unload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.id })
      });
      if (!unloadRes.ok) {
        const err = await unloadRes.text();
        console.error(`[model-switch] Failed to unload ${model.id}: ${err}`);
      }
    }
    return true;
  } catch (err) {
    console.error(`[model-switch] Error during unload: ${err.message}`);
    return false;
  }
}

/**
 * Inject reasoning_effort into chat_template_kwargs if configured, then make an effort of
 * 'off' safe for Qwen4, whose template raises unless enable_thinking is false as well.
 *
 * @param {Object} body Chat request body.
 * @returns {Object} The body to proxy.
 */
function injectReasoningEffort(body) {
  const result = injectReasoningEffortLevel(body);
  if (result.chat_template_kwargs?.reasoning_effort !== 'off') return result;
  const kwargs = qwen4ThinkingKwargs(result.chat_template_kwargs, reasoningEffortMatchNames(result.model || '', resolveAliasRouting));
  return kwargs === result.chat_template_kwargs ? result : { ...result, chat_template_kwargs: kwargs };
}

// Inject reasoning_effort into chat_template_kwargs if configured
function injectReasoningEffortLevel(body) {
  // Every effort that reaches chat_template_kwargs goes through qwen4Effort: Qwen4's
  // template raises on OpenAI's 'medium'/'minimal'/'none', whoever supplied them.
  const targetNames = () => reasoningEffortMatchNames(body.model || '', resolveAliasRouting);

  // 1. Top-level reasoning_effort (OpenAI format) → move to chat_template_kwargs
  if (body.reasoning_effort) {
    const effort = qwen4Effort(body.reasoning_effort, targetNames());
    const result = { ...body };
    delete result.reasoning_effort;
    result.chat_template_kwargs = { ...result.chat_template_kwargs, reasoning_effort: effort };
    return result;
  }

  // 2. Already set in chat_template_kwargs → keep it (translated for Qwen4 only)
  if (body.chat_template_kwargs?.reasoning_effort) {
    const given = body.chat_template_kwargs.reasoning_effort;
    const effort = qwen4Effort(given, targetNames());
    return effort === given ? body : { ...body, chat_template_kwargs: { ...body.chat_template_kwargs, reasoning_effort: effort } };
  }

  // 2b. The caller explicitly asked for NO thinking → honour it and inject nothing.
  //
  // `enable_thinking: false` and a seeded `reasoning_effort` are contradictory
  // instructions, and sending both let the model reason anyway. Measured on Frostburn
  // 2026-09-17: a strict-JSON podcast stage sent enable_thinking:false, this function
  // merged reasoning_effort "medium" alongside it, and the model spent its ENTIRE
  // 12,000-token budget on hidden reasoning to emit 1,320 characters of JSON that were
  // then truncated mid-array. The per-model default exists to BOUND a model that would
  // otherwise reason without limit; a caller that has switched reasoning off needs no
  // bound, and overriding that choice silently is worse than having no default at all.
  if (body.chat_template_kwargs?.enable_thinking === false) {
    return body;
  }

  // 3. Look up per-model pattern match, fall back to global default
  const model = body.model || '';
  const perModel = config.modelReasoningEffort || {};
  let effort = null;

  // Match the CONCRETE model(s) the request will actually be served by, not only the
  // name the client typed. Patterns here name model families (`*qwen3.6-35b*`), but a
  // client normally asks for an ALIAS (`default-big`), which matches no family pattern
  // — so the bound that family needs was silently skipped for exactly the callers that
  // go through aliases. Observed on Frostburn 2026-09-17: `default-big` requests reached
  // Qwen3.6-35B-A3B with no reasoning bound and burned their whole output budget on
  // reasoning, returning empty content on `length`.
  const names = reasoningEffortMatchNames(model, resolveAliasRouting);

  for (const [pattern, value] of Object.entries(perModel)) {
    // Glob wildcards only; every other character is literal and matching ignores case.
    // Both of those were silent bugs here — see modelPatternMatches.
    if (names.some(n => modelPatternMatches(pattern, n))) {
      effort = value;
      break;
    }
  }

  if (!effort) {
    effort = config.defaultReasoningEffort || null;
  }

  if (effort) {
    return { ...body, chat_template_kwargs: { ...body.chat_template_kwargs, reasoning_effort: qwen4Effort(effort, names) } };
  }

  return body;
}

// Apply model-specific sampling-parameter recommendations when the client
// didn't supply explicit values. Lets us match Unsloth / model-card guidance
// without forcing every caller to know the right knobs.
// Pattern-keyed; each rule is matched on the requested model name (glob).
const MODEL_SAMPLING_DEFAULTS = [
  // Gemma 4 (Unsloth): temp=1.0, top_p=0.95, top_k=64
  { pattern: /gemma-?4/i, params: { temperature: 1.0, top_p: 0.95, top_k: 64 } },
  // Qwen3.6 (Unsloth, thinking mode general): temp=1.0, top_p=0.95, top_k=20, min_p=0.0
  { pattern: /qwen3\.?6/i, params: { temperature: 1.0, top_p: 0.95, top_k: 20, min_p: 0.0 } },
];
function injectModelSamplingDefaults(body) {
  const model = body.model || '';
  for (const rule of MODEL_SAMPLING_DEFAULTS) {
    if (!rule.pattern.test(model)) continue;
    const out = { ...body };
    for (const [key, val] of Object.entries(rule.params)) {
      // Only set when the caller didn't already specify (undefined === unspecified).
      // We don't override an explicit 0 / null — only when the field is missing.
      if (out[key] === undefined) out[key] = val;
    }
    return out;
  }
  return body;
}

/**
 * Send the standard corrupted-upstream error through either an uncommitted JSON
 * response or a heartbeat-committed JSON body.
 *
 * @param {import('express').Response} res Express response.
 * @returns {void}
 */
/**
 * Evict a model whose child produced corrupt output, so the next request for it is
 * served by a freshly loaded child instead of the same broken one.
 *
 * A llama.cpp child can enter a persistent corrupt state and serve HTTP 200 garbage
 * indefinitely: on Drakemore a Qwen3.6-35B-A3B child emitted 12288 '/' tokens over
 * 304s for every request until it was evicted, while its sibling on the same GPU
 * answered correctly. Detecting the corruption without evicting only makes the next
 * request fail faster, so recovery has to happen here.
 *
 * Best-effort and never throws: this runs on an error path that has already decided
 * what to tell the caller, and a failed eviction must not mask the original fault.
 *
 * @param {string} model Concrete model id whose child produced corrupt output.
 * @param {string} reason Corruption CODE, both for the operator log and to decide whether
 *   eviction can help at all (see corruptionIsChildFault).
 * @returns {Promise<void>} Resolves once the eviction attempt has completed.
 */
async function recycleCorruptModel(model, reason) {
  if (!model) return;
  // Eviction replaces a child that would keep producing garbage. A code that is not the
  // child's fault gets a reload that changes nothing and repeats on the next request —
  // see corruptionIsChildFault for the loop this caused on Frostburn.
  if (!corruptionIsChildFault(reason)) return;
  addLog('models', `[corrupt-output] evicting ${model} so the next request reloads it — ${reason}`);
  console.warn(`[corrupt-output] evicting ${model}: ${reason}`);
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/models/unload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      addLog('models', `[corrupt-output] eviction of ${model} was refused (HTTP ${response.status}); it may keep serving corrupt output`);
      return;
    }
    await refreshLoadedModelsSnapshot();
    addLog('models', `[corrupt-output] evicted ${model}; the next request will load a fresh child`);
  } catch (error) {
    addLog('models', `[corrupt-output] eviction of ${model} failed: ${error.message}`);
  }
}

function sendQuestionMarkOnlyOutputError(res, descriptor = QUESTION_MARK_ONLY_OUTPUT_ERROR) {
  const { status, body } = descriptor;
  if (!res.headersSent) {
    res.status(status).json(body);
    return;
  }
  res.statusCode = status;
  if (!res.writableEnded) {
    res.write(JSON.stringify(body));
    res.end();
  }
}

/** Write each raw fragment released by an incremental completion stream guard. */
function writeGuardedCompletionFragments(res, fragments) {
  for (const fragment of fragments) res.write(fragment);
}

/**
 * Forward an OpenAI chat-completions request straight to the ds4-server, bypassing
 * ALL llama.cpp machinery (slot assignment, prefix cache, tokenize, resolveBackend,
 * fetchWithRetry error-sniffing). ds4 is a single-model OpenAI-compatible server, so
 * the request body (including its model field) is passed through unchanged. Handles
 * both streaming (SSE passthrough) and non-streaming responses and records an LLM log
 * entry with backend='ds4'.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{requestedModel:string, isStreaming:boolean, startTime:number, mediaMetadata?:object}} ctx
 */
/**
 * Serve a ds4 request, re-serving it internally if our own hot-swap kills it.
 *
 * A caller must never be told about hot-swaps. When ds4-server is stopped to
 * make room for another model, whatever it was answering dies with a transport
 * error; that is a scheduling decision this manager made, not a backend fault,
 * so the request is re-served once the swap settles. Only swap-caused failures
 * are retried — a genuine upstream error still surfaces.
 *
 * @param {import('express').Request} req Incoming request.
 * @param {import('express').Response} res Response to write.
 * @param {object} opts Same options as proxyChatToDs4.
 * @returns {Promise<void>}
 */
async function serveDs4WithSwapRecovery(req, res, opts) {
  const engine = opts.engine || EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4];
  for (let attempt = 0; ; attempt++) {
    const genBefore = engine.swapGeneration();
    try {
      const proxy = opts.proxy || proxyChatToDs4;
      return await proxy(req, res, opts);
    } catch (err) {
      const prefillStalled = isPrefillStalled(err);
      const decision = ds4SwapRetryDecision({
        swapOccurred: engine.swapGeneration() !== genBefore || !!engine.swapPromise(),
        attempt,
        maxRetries: DS4_SWAP_MAX_RETRIES,
        bodyCommitted: res.headersSent || res.writableEnded,
        prefillStalled,
      });
      if (!decision.retry) {
        console.warn(`[${engine.type}] not re-serving '${opts.requestedModel}': ${decision.reason} (${err.message})`);
        if (prefillStalled && !res.headersSent) {
          return res.status(504).json({ error: { message: err.message, type: 'prefill_stalled', code: 'prefill_stalled' } });
        }
        if (!res.headersSent) {
          return res.status(502).json({
            error: { message: `${engine.type}-server request failed: ${err.message}`, type: `${engine.type}_backend_error` },
          });
        }
        try { res.end(); } catch { /* ignore */ }
        return;
      }
      console.log(`[${engine.type}] ${decision.reason} — '${opts.requestedModel}' (${err.message})`);
      addLog('presets', `${engine.type} request re-served after an engine swap: ${decision.reason}`);
      // Let the swap finish before trying again, then make sure ds4 is the
      // engine for this model once more; the alias may since have moved.
      { const pending = engine.swapPromise(); if (pending) { try { await pending; } catch { /* settle */ } } }
      await ensureDs4ForModel(opts.rawModel || opts.requestedModel, opts.requestedModel, {
        requestPriority: opts.priority,
        relay: opts.relay,
      });
    }
  }
}

async function proxyChatToDs4(req, res, { requestedModel, isStreaming, startTime, mediaMetadata, engine = EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4] }) {
  const url = ds4TargetUrl(engine.port(), '/v1/chat/completions');
  console.log(`[chat/completions] ds4 engine active — forwarding to ${url}`);
  const activeReqId = startActiveRequest({ model: requestedModel, endpoint: 'chat/completions', messages: req.body.messages, backend: engine.type, relayRequestId: readRelayRequestId(req.headers) });
  // Reuse the controller stored on activeRequests. The stall watchdog aborts
  // that exact controller; a separate local controller would leave the DS4
  // fetch and its single generation slot alive after the watchdog killed it.
  const controller = activeRequests.get(activeReqId)?.abortController;
  res.on('close', () => { try { controller?.abort(); } catch { /* ignore */ } });

  // Gate through ds4Queue before touching ds4-server — it serializes to one
  // concurrent generation on the shared GPU. Without this, concurrent requests
  // fire straight at it and starve each other (the reported pile-up). release()
  // is guaranteed by acquireDs4Slot via res 'finish'/'close', on top of the
  // explicit release() in the finally below.
  let ds4Slot;
  try {
    ds4Slot = await acquireDs4Slot(res, { model: requestedModel, endpoint: 'chat/completions', activeReqId, signal: controller?.signal });
  } catch (err) {
    endActiveRequest(activeReqId, { status: 'error' });
    throw err;
  }

  try {
    // LIVE VERIFICATION PENDING: exercises a real ds4-server round-trip, which needs
    // the 81GB DeepSeek V4 Flash model loaded in an operator memory window (ds4 and
    // gpt-oss-120b cannot coexist in 124GB RAM). Mechanics below are unit-tested via
    // the routing helpers; the network hop itself is verified manually after merge.
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body),
      // dispatcher: llamaDispatcher disables undici's default 300s
      // headersTimeout/bodyTimeout — a large-context prompt can leave
      // ds4-server silent well past 300s during prefill, which otherwise
      // tears down this fetch regardless of the caller's own timeout/abort.
      dispatcher: llamaDispatcher,
      signal: controller?.signal
    });

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => '');
      addLlmLog({ endpoint: 'chat/completions', model: requestedModel, stream: isStreaming, status: upstream.status, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: req.body.messages || null, prompt: null, response: null, error: errText, backend: engine.type, requestBody: req.body });
      endActiveRequest(activeReqId, { status: 'error' });
      if (!res.headersSent) return res.status(upstream.status).send(errText);
      try { res.end(); } catch { /* ignore */ }
      return;
    }

    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      const reader = upstream.body.getReader(); const sse = createSseLineSplitter();
      const decoder = new TextDecoder();
      const outputGuard = createChatCompletionStreamGuard();
      let responseText = '';
      let completionTokens = 0;
      let promptTokens = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        for (const line of sse.push(chunk)) {
          if (line.startsWith('data: ') && line !== 'data: [DONE]') {
            try {
              const d = JSON.parse(line.slice(6));
              // Count reasoning/thinking output as progress too — ds4 can spend
              // thousands of tokens in delta.reasoning_content before any
              // delta.content appears. See ds4ChatDeltaText's JSDoc.
              const t = ds4ChatDeltaText(d.choices?.[0]?.delta);
              if (t) { completionTokens++; responseText += t; updateActiveRequest(activeReqId, t); }
              if (d.usage) { promptTokens = d.usage.prompt_tokens || promptTokens; completionTokens = d.usage.completion_tokens || completionTokens; }
            } catch { /* non-JSON keepalive line */ }
          }
        }
        writeGuardedCompletionFragments(res, outputGuard.push(chunk));
      }
      const decoderTail = decoder.decode();
      if (decoderTail) writeGuardedCompletionFragments(res, outputGuard.push(decoderTail));
      writeGuardedCompletionFragments(res, outputGuard.finish());
      const outputCorrupted = outputGuard.corrupted;
      try { res.end(); } catch { /* ignore */ }
      const dur = Date.now() - startTime;
      if (outputCorrupted) {
        addLlmLog({ endpoint: 'chat/completions', model: requestedModel, stream: true, status: outputError.status, duration: dur, promptTokens, completionTokens, tokensPerSecond: 0, messages: req.body.messages || null, prompt: null, response: null, error: outputError.body.error.message, backend: engine.type, requestBody: req.body });
        endActiveRequest(activeReqId, { status: 'error' });
        return;
      }
      addLlmLog({ endpoint: 'chat/completions', model: requestedModel, stream: true, status: 200, duration: dur, promptTokens, completionTokens, tokensPerSecond: completionTokens / ((dur / 1000) || 1), messages: req.body.messages || null, prompt: null, response: responseText, error: null, backend: engine.type, requestBody: req.body });
      engine.markServed();
    endActiveRequest(activeReqId, { status: 'complete' });
      return;
    }

    // Non-streaming.
    const data = await upstream.json();
    const outputError = validateChatCompletionPayload(data);
        if (outputError) {
      const dur = Date.now() - startTime;
      addLlmLog({ endpoint: 'chat/completions', model: requestedModel, stream: false, status: outputError.status, duration: dur, promptTokens: data.usage?.prompt_tokens || 0, completionTokens: data.usage?.completion_tokens || 0, tokensPerSecond: 0, messages: req.body.messages || null, prompt: null, response: null, error: outputError.body.error.message, backend: engine.type, requestBody: req.body });
      endActiveRequest(activeReqId, { status: 'error' });
      sendQuestionMarkOnlyOutputError(res, outputError);
      return;
    }
    if (mediaMetadata) {
      data.metadata = { ...data.metadata, llama_manager_media: mediaMetadata };
    }
    const dur = Date.now() - startTime;
    const usage = data.usage || {};
    addLlmLog({ endpoint: 'chat/completions', model: requestedModel, stream: false, status: 200, duration: dur, promptTokens: usage.prompt_tokens || 0, completionTokens: usage.completion_tokens || 0, tokensPerSecond: (usage.completion_tokens || 0) / ((dur / 1000) || 1), messages: req.body.messages || null, prompt: null, response: data.choices?.[0]?.message?.content || null, error: null, backend: engine.type, requestBody: req.body });
    engine.markServed();
    endActiveRequest(activeReqId, { status: 'complete' });
    return res.json(data);
  } catch (err) {
    endActiveRequest(activeReqId, { status: 'error' });
    addLlmLog({ endpoint: 'chat/completions', model: requestedModel, stream: isStreaming, status: 502, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: req.body.messages || null, prompt: null, response: null, error: err.message, backend: engine.type, requestBody: req.body });
    // Rethrow rather than answering here. serveDs4WithSwapRecovery decides
    // whether this was our own hot-swap killing the request (retry internally,
    // invisible to the caller) or a real backend fault (answer 502). Sending
    // the 502 here would make a swap indistinguishable from a broken engine.
    if (!res.headersSent) throw err;
    if (isPrefillStalled(err) && !res.writableEnded) { try { res.write(prefillStalledSseFrame('chat/completions', err.message)); } catch { /* client gone */ } }
    try { res.end(); } catch { /* ignore */ }
  } finally {
    ds4Slot.release();
  }
}

/**
 * Forward a legacy /v1/completions request to the local ds4-server while ds4 owns
 * the box. Compact passthrough (stream = raw SSE relay, else JSON) — ds4-server is
 * OpenAI-compatible, so the body/response shapes match. Logged with backend='ds4'.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{requestedModel:string, isStreaming:boolean, startTime:number}} ctx
 */
async function proxyCompletionsToDs4(req, res, { requestedModel, isStreaming, startTime, engine = EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4] }) {
  const url = ds4TargetUrl(engine.port(), '/v1/completions');
  const activeReqId = startActiveRequest({ model: requestedModel, endpoint: 'completions', messages: null, backend: engine.type, relayRequestId: readRelayRequestId(req.headers) });
  // Share the tracked controller for the same watchdog-to-fetch lifecycle used
  // by chat/completions and responses.
  const controller = activeRequests.get(activeReqId)?.abortController;
  res.on('close', () => { try { controller?.abort(); } catch { /* ignore */ } });
  // See proxyChatToDs4 above: ds4Queue serializes the single generation slot.
  let ds4Slot;
  try {
    ds4Slot = await acquireDs4Slot(res, { model: requestedModel, endpoint: 'completions', activeReqId, signal: controller?.signal });
  } catch (err) {
    endActiveRequest(activeReqId, { status: 'error' });
    throw err;
  }
  try {
    const upstream = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body),
      // See proxyChatToDs4 above: without this, undici's default 300s
      // headersTimeout/bodyTimeout can abort a healthy but slow ds4-server
      // response before it ever gets a chance to answer.
      dispatcher: llamaDispatcher,
      signal: controller?.signal,
    });
    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => '');
      addLlmLog({ endpoint: 'completions', model: requestedModel, stream: isStreaming, status: upstream.status, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: null, prompt: req.body.prompt || null, response: null, error: errText, backend: engine.type, requestBody: req.body });
      endActiveRequest(activeReqId, { status: 'error' });
      if (!res.headersSent) return res.status(upstream.status).send(errText);
      try { res.end(); } catch { /* ignore */ }
      return;
    }
    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      const reader = upstream.body.getReader(); const sse = createSseLineSplitter();
      const decoder = new TextDecoder();
      let responseText = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value);
        for (const line of sse.push(chunk)) {
          if (line.startsWith('data: ') && line !== 'data: [DONE]') {
            try { const d = JSON.parse(line.slice(6)); const t = d.choices?.[0]?.text || ''; if (t) { responseText += t; updateActiveRequest(activeReqId, t); } } catch { /* keepalive */ }
          }
        }
        res.write(chunk);
      }
      try { res.end(); } catch { /* ignore */ }
      addLlmLog({ endpoint: 'completions', model: requestedModel, stream: true, status: 200, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: null, prompt: req.body.prompt || null, response: responseText, error: null, backend: engine.type, requestBody: req.body });
      engine.markServed();
      endActiveRequest(activeReqId, { status: 'complete' });
      return;
    }
    const data = await upstream.json();
    if (data.model) data.model = requestedModel;
    addLlmLog({ endpoint: 'completions', model: requestedModel, stream: false, status: 200, duration: Date.now() - startTime, promptTokens: data.usage?.prompt_tokens || 0, completionTokens: data.usage?.completion_tokens || 0, tokensPerSecond: 0, messages: null, prompt: req.body.prompt || null, response: data.choices?.[0]?.text || null, error: null, backend: engine.type, requestBody: req.body });
    endActiveRequest(activeReqId, { status: 'complete' });
    return res.json(data);
  } catch (err) {
    endActiveRequest(activeReqId, { status: 'error' });
    addLlmLog({ endpoint: 'completions', model: requestedModel, stream: isStreaming, status: 502, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: null, prompt: req.body.prompt || null, response: null, error: err.message, backend: engine.type, requestBody: req.body });
    // Rethrow like proxyChatToDs4 so serveDs4WithSwapRecovery can tell our own
    // hot-swap from a real backend fault.
    if (!res.headersSent) throw err;
    if (isPrefillStalled(err) && !res.writableEnded) { try { res.write(prefillStalledSseFrame('completions', err.message)); } catch { /* client gone */ } }
    try { res.end(); } catch { /* ignore */ }
  } finally {
    ds4Slot.release();
  }
}

/**
 * Read already-probed serving revisions for a model without triggering a new
 * `/props` probe. An unprobed model yields nulls rather than a fabricated
 * revision, so evidence never certifies an unverified tokenizer.
 *
 * @param {string} model Concrete resolved model id.
 * @returns {{compatibility:string|null,tokenizer:string|null}} Cached revisions.
 */
function cachedServingRevisions(model) {
  const cached = modelCompatibilityCache.get(model);
  return cached && Date.now() - cached.checkedAt < 60_000
    ? { compatibility: cached.compatibility, tokenizer: cached.tokenizer }
    : { compatibility: null, tokenizer: null };
}

/**
 * Finalize the timing evidence of a served chat completion.
 *
 * A served generation gives the manager only two directly observable moments:
 * admission (the local queue slot was acquired) and first emitted content.
 * llama.cpp reports prompt-processing time but folds input tokenization into
 * it and never reports when decoding began, so tokenization and inference start
 * are declared unsupported with explicit typed reasons instead of being derived
 * from prompt timing or from an aggregate queue counter. Records from this path
 * are therefore observational: they stay `complete: false` by construction, and
 * certification must use the context-prepare measurement path.
 *
 * @param {import('./timing-evidence.js').TimingEvidenceRecorder} recorder Request recorder.
 * @param {Object} context Request outcome context.
 * @param {string|number} [context.requestId] Active request identifier.
 * @param {string} [context.requestedModel] Caller-supplied model or alias.
 * @param {string} [context.resolvedModel] Concrete model that served.
 * @param {string} [context.priority] Effective request priority class.
 * @param {string} [context.routingPolicy] Effective routing outcome.
 * @param {Object|null} [context.timings] llama.cpp `timings` payload, when reported.
 * @param {number} [context.promptTokens] Exact input tokens reported for the request.
 * @param {number} [context.cachedTokens] Reused prefix tokens reported for the request.
 * @param {string} [context.cacheHitKind] Manager cache hit classification.
 * @param {boolean} [context.reloaded] Whether a persisted KV dump was restored.
 * @returns {Record<string, unknown>|null} The public record, or null if unbuildable.
 */
function finalizeChatTiming(recorder, {
  requestId = null,
  requestedModel = null,
  resolvedModel = null,
  priority = null,
  routingPolicy = null,
  timings = null,
  promptTokens = 0,
  cachedTokens = 0,
  cacheHitKind = 'none',
  reloaded = false,
} = {}) {
  if (!recorder || !resolvedModel) return null;
  const revisions = cachedServingRevisions(resolvedModel);
  recorder.setRequestId(requestId == null ? null : String(requestId));
  recorder.setIdentity({
    requestedModel,
    resolvedModel,
    engine: currentEngine,
    modelRevision: revisions.compatibility,
    tokenizerRevision: revisions.tokenizer,
    priority,
    routingPolicy,
  });
  recorder.markDimensionUnsupported('tokenization', TIMING_UNSUPPORTED_REASONS.ENGINE_DOES_NOT_SEPARATE_TOKENIZATION);
  recorder.markDimensionUnsupported('prefill', TIMING_UNSUPPORTED_REASONS.MANAGER_CANNOT_SEPARATE_PREFILL);
  recorder.markDimensionUnsupported('inference_start', TIMING_UNSUPPORTED_REASONS.MANAGER_CANNOT_OBSERVE_INFERENCE_START);
  if (timings) {
    recorder.setEngineTimings({
      promptMs: timings.prompt_ms,
      predictedMs: timings.predicted_ms,
      promptN: timings.prompt_n,
      cacheN: Number(cachedTokens) || 0,
    });
  }
  const exactInputTokens = Number(promptTokens) || 0;
  recorder.setTokenAccounting({
    exactInputTokens,
    cachedTokens: Math.min(Number(cachedTokens) || 0, exactInputTokens),
    source: timings ? 'llama_cpp_timings' : 'openai_usage',
  });
  recorder.setCacheSignals({ cacheHitKind, reloaded });
  try {
    return recorder.build();
  } catch {
    return null;
  }
}

// OpenAI-compatible chat completions (streaming and non-streaming)
/**
 * Expand multimodal URL parts and proxy an OpenAI chat completion request.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after streaming begins or the response is sent.
 */
/**
 * Ask one duo model a single conversation through the local router.
 *
 * Goes back through the router over HTTP rather than calling the engine directly, so the
 * chain reuses the existing routing, residency and queueing machinery instead of
 * duplicating it. Both models duo names are resident, so this costs a request, not a load.
 *
 * The whole upstream body is returned alongside the text because the engine's own
 * `timings` are the only honest source for what the step actually ran at.
 *
 * @param {string} model Model id to ask (planner or worker).
 * @param {Array<{role:string, content:string}>} messages Conversation for this step, instruction last.
 * @param {number} maxTokens Upper bound on the reply.
 * @returns {Promise<{text:string, body:Object}>} The assistant text and the upstream body.
 * @throws {Error} When the step returns a non-OK status or an unusable body.
 */
async function duoChainStepRequest(model, messages, maxTokens, controls = null) {
  // Duo steps post straight to the router, past acquireLocalSlot, so the worker's steps
  // reserve their context here; otherwise the ladder could reload the child under them.
  const releaseCtx = model === DUO_WORKER_ID && currentMode === 'router'
    ? await ctxLadder.admit({ messages, max_tokens: maxTokens })
    : () => {};
  try {
    return await duoChainStepFetch(model, messages, maxTokens, controls);
  } finally {
    releaseCtx();
  }
}

/**
 * The HTTP half of {@link duoChainStepRequest}: one chat completion against the router.
 * @param {string} model Model id to ask (planner or worker).
 * @param {Array<{role:string, content:string}>} messages Conversation for this step.
 * @param {number} maxTokens Upper bound on the reply.
 * @param {Object|null} controls Duo step controls forwarded to duoStepBody.
 * @returns {Promise<{text:string, body:Object}>} The assistant text and the upstream body.
 * @throws {Error} When the step returns a non-OK status or an unusable body.
 */
async function duoChainStepFetch(model, messages, maxTokens, controls = null) {
  // Timed, so a failure message can say HOW LONG it ran. The one real failure of this path
  // correlated with duration rather than payload size, and that was invisible without it.
  const stepStartedAt = Date.now();
  let response;
  try {
    response = await fetch(`http://localhost:${LLAMA_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // duoStepBody carries two flags that are invisible in a normal response and easy to
    // lose: `timings_per_token` (the only honest source for tokens/sec — without it the
    // rate degrades to wall clock, including queueing and model load) and a bounded
    // `reasoning_effort` (without which the planner never stops thinking and returns no
    // answer at all on a substantial request). Both are pinned by tests in duo-chain.
    body: JSON.stringify(duoStepBody(model, messages, maxTokens, controls)),
    // dispatcher: llamaDispatcher disables undici's default 300s headersTimeout. A chain
    // step is a whole generation from a large model, so 300s is routinely too short — a
    // healthy planner step was aborted at exactly 300.9s as "fetch failed" without it.
      dispatcher: llamaDispatcher,
    });
  } catch (cause) {
    // A dropped connection is a DIFFERENT fault from an engine error and used to be
    // indistinguishable from one — both surfaced as a bare status-less failure.
    throw new Error(duoStepFailure({ model, elapsedMs: Date.now() - stepStartedAt, cause }));
  }
  if (!response.ok) {
    // The engine's own words, which were previously read and discarded.
    const body = await response.text().catch(() => '');
    throw new Error(duoStepFailure({
      model, status: response.status, elapsedMs: Date.now() - stepStartedAt, body,
    }));
  }
  const data = await response.json();
  // Both duo models are reasoning models, and a step that never reached an answer must not
  // be passed down the chain — see duoStepText for the two ways that goes wrong.
  const { text, error } = duoStepText(data?.choices?.[0]);
  if (error) throw new Error(`duo step '${model}' ${error}`);
  return { text, body: data };
}

/**
 * Run one chain step and record its throughput alongside the others.
 * @param {'plan'|'execute'|'review'} role Which step this is.
 * @param {string} model Model id to ask.
 * @param {Array<{role:string, content:string}>} messages Conversation for this step.
 * @param {number} maxTokens Upper bound on the reply.
 * @param {Array<Object>} collected Mutable list the step's stats are appended to.
 * @returns {Promise<string>} The step's text.
 * @throws {Error} When the step fails or produces nothing.
 */
async function duoChainStep(role, model, messages, maxTokens, collected, controls = null) {
  const startedAt = Date.now();
  // response_format describes the ANSWER, and only the review step produces it — see
  // duoStepControls for what forwarding it to the planner did.
  const stepControls = duoStepControls(controls, role);
  const { text, body } = await duoChainStepRequest(model, messages, maxTokens, stepControls);
  collected.push(duoStepStats({ role, model, elapsedMs: Date.now() - startedAt, body }));
  return text;
}

/**
 * Run all three steps buffered and return the reviewer's report with the chain's
 * internals.
 *
 * Every step is sent the conversation's earlier turns followed by its own instruction, so
 * no step can mistake an earlier question for the current request — the failure that let
 * the worker implement a question from three turns back while the reviewer judged the
 * newest one.
 *
 * @param {Array<{role:string, content:string}>} history Conversation turns before the request.
 * @param {string} request The operator's current request.
 * @param {number} maxTokens Per-step token budget.
 * @param {?Object} controls Caller-supplied generation controls (temperature, response_format,
 *   chat_template_kwargs, ...) forwarded to every step. See duoStepBody for what duo owns.
 * @returns {Promise<{plan:string, work:string, review:string, duo:Object}>} Step texts and the `duo` envelope.
 * @throws {Error} When any step fails or produces nothing.
 */
/**
 * The generation controls a caller set, forwarded to every duo step.
 *
 * duo used to build each step's body from scratch, so `enable_thinking`, `temperature`,
 * `response_format` and everything else the caller asked for was silently discarded — the
 * service never sent the instruction the caller was being told the model had ignored.
 * duoStepBody decides what duo keeps ownership of; this only gathers what to offer it.
 *
 * @param {object} body The inbound request body.
 * @returns {object} Controls to forward, empty when the caller set none.
 */
function duoCallerControls(body) {
  const out = {};
  for (const key of DUO_FORWARDED_CONTROLS) {
    if (body?.[key] !== undefined) out[key] = body[key];
  }
  return out;
}

/** Request fields duo forwards to each step; duoStepBody rejects the ones duo owns. */
const DUO_FORWARDED_CONTROLS = Object.freeze([
  'temperature', 'top_p', 'top_k', 'min_p', 'repeat_penalty',
  'presence_penalty', 'frequency_penalty', 'seed', 'stop',
  'response_format', 'chat_template_kwargs', 'reasoning_format',
]);

/**
 * Extra review attempts allowed when the reviewer collapses to a minimal answer.
 *
 * A retry is nearly FREE, which is why this is not 1. The retry re-sends a byte-identical
 * prompt, so it hits the engine's prompt cache: measured on drakemore, a review step that
 * took 47,514ms cold was retried in 1,463ms — 32x cheaper, not the full reviewer pass an
 * earlier revision of this comment assumed. Each additional attempt is therefore ~1.5s
 * against the chance of rescuing an answer that would otherwise be silently empty.
 *
 * Retries are independent draws: warm repeats of an identical prompt return different
 * outputs (one arm gave 942/945/317/464 completion tokens across four repeats, another
 * differed in outcome class), so a second attempt is a genuine second chance rather than a
 * replay. Where the distribution is heavily peaked they all agree — a measured 65k-token
 * run collapsed on both the review and the review-retry, returning 21 tokens each time —
 * and the reviewer's answer then stands, because overriding it would resurrect fabricated
 * work in the case where it was right to bin it.
 *
 * They are only ever paid on the narrow collapse signature, never on a healthy run.
 * The lever that actually prevents this is keeping the reviewer's prompt small; see
 * DUO_REVIEW_REQUEST_CHARS and docs/features/duo-chain-reliability.md.
 */
const DUO_REVIEW_RETRIES = 3;

async function runDuoChainSteps(history, request, maxTokens, controls = null) {
  const started = Date.now();
  const stepStats = [];
  try {
    return await runDuoChainStepsInner(history, request, maxTokens, controls, started, stepStats);
  } catch (cause) {
    // A failing chain used to drop every per-step measurement it had already taken, so the
    // one run that needed diagnosis reported the least. Re-throw with the completed steps
    // attached — see duoFailureContext for the measurement that prompted this.
    throw new Error(`${cause.message} — ${duoFailureContext(stepStats)}`, { cause });
  }
}

async function runDuoChainStepsInner(history, request, maxTokens, controls, started, stepStats) {
  const plan = await duoChainStep('plan', DUO_PLANNER_ID, duoStepMessages(history, buildPlanPrompt(request)), maxTokens, stepStats, controls);
  const work = await duoChainStep('execute', DUO_WORKER_ID, duoStepMessages(history, buildExecutePrompt(request, plan)), maxTokens, stepStats, controls);
  // A worker that collapses into a repetition loop must not reach the reviewer: the
  // reviewer answers anyway, in the exact shape asked for, and the caller cannot tell
  // that from a real answer. Failing here is the only honest outcome — see workDegenerate.
  const looping = loopingTextReason(work);
  if (looping) throw new Error(`duo execute step produced no answer: ${looping}`);
  const reviewMessages = duoStepMessages(history, buildReviewPrompt(request, plan, work));
  let review = await duoChainStep('review', DUO_PLANNER_ID, reviewMessages, maxTokens, stepStats, controls);
  // On a large prompt the reviewer intermittently answers with the minimal instance of the
  // shape it was asked for, discarding correct findings the worker had produced — see
  // reviewCollapsed for the measurement. Asking again is the only safe remedy: the chain
  // cannot tell a collapse from a reviewer legitimately binning fabricated work, and a
  // genuine rejection simply repeats itself while a collapse usually does not. If every
  // attempt collapses the reviewer's answer still stands, because overriding it would
  // resurrect fabrications in the case where it was right.
  for (let attempt = 0; attempt < DUO_REVIEW_RETRIES && reviewCollapsed(review, work); attempt += 1) {
    review = await duoChainStep('review-retry', DUO_PLANNER_ID, reviewMessages, maxTokens, stepStats, controls);
  }
  // `review` is now the ANSWER (the reviewer returns corrected work, not commentary),
  // so the envelope keeps plan and work for inspection. Nothing is lost: the caller
  // receives the answer it asked for, and both intermediate steps remain visible.
  // The reviewer is told to output ONLY the answer, and measurably does not always comply —
  // see duoAnswer, which unwraps a prose-wrapped JSON reply when the request was JSON-shaped.
  const answer = duoAnswer(review, request);
  return { plan, work, review: answer, duo: { plan, work, elapsedMs: Date.now() - started, stats: duoChainStats(stepStats) } };
}

/**
 * Run the duo chain: the planner writes exact steps, the worker carries them out, the
 * planner reviews the result. Returns the reviewer's report as an ordinary chat
 * completion, with the intermediate plan, work and per-step throughput attached under
 * `duo` so an operator can see what each half actually did and how fast it did it.
 *
 * @param {import('express').Request} req Inbound request.
 * @param {import('express').Response} res Response to write.
 * @returns {Promise<void>}
 */
async function runDuoChain(req, res) {
  const { history, request } = duoConversation(req.body?.messages);
  if (!request) {
    return res.status(400).json({
      error: { message: 'duo requires at least one user message', type: 'invalid_request_error' },
    });
  }
  const maxTokens = duoStepBudget(req.body?.max_tokens);
  const started = Date.now();

  // The chat UI always streams, so refusing to stream would make duo unusable from the
  // very place it is selected. The first two steps have no tokens worth showing (a plan
  // the worker consumes, and work the reviewer consumes), so they run buffered and the
  // REVIEW — the actual answer — is streamed through as it arrives.
  if (req.body?.stream === true) {
    try {
      const stepStats = [];
      const plan = await duoChainStep('plan', DUO_PLANNER_ID, duoStepMessages(history, buildPlanPrompt(request)), maxTokens, stepStats, controls);
      const work = await duoChainStep('execute', DUO_WORKER_ID, duoStepMessages(history, buildExecutePrompt(request, plan)), maxTokens, stepStats, controls);

      const reviewStartedAt = Date.now();
      const upstream = await fetch(`http://localhost:${LLAMA_PORT}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: DUO_PLANNER_ID,
          messages: duoStepMessages(history, buildReviewPrompt(request, plan, work)),
          max_tokens: maxTokens,
          stream: true,
          timings_per_token: true,
        }),
        // See duoChainStepRequest: without this the review is aborted at undici's default
        // 300s, mid-stream, after the first two steps have already been paid for.
        dispatcher: llamaDispatcher,
      });
      if (!upstream.ok || !upstream.body) {
        throw new Error(`duo review step failed with HTTP ${upstream.status}`);
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      // Forward line by line rather than byte by byte for two reasons: the engine reports
      // the review's `timings` on its final chunk, and `[DONE]` has to be held back so the
      // duo envelope can be appended after the answer but before the stream terminates.
      // A client that stops at `[DONE]` would otherwise never see the stats.
      let pending = '';
      let reviewBody = null;
      const forward = line => {
        const trimmed = line.trim();
        if (trimmed === 'data: [DONE]') return;
        if (trimmed.startsWith('data: ')) {
          try {
            const chunk = JSON.parse(trimmed.slice(6));
            if (chunk?.timings || chunk?.usage) {
              reviewBody = { timings: chunk.timings ?? reviewBody?.timings, usage: chunk.usage ?? reviewBody?.usage };
            }
          } catch { /* keepalive or partial payload */ }
        }
        // Rewrite the upstream model id so the client sees the chain it asked for, not the
        // planner that happened to produce the final turn.
        res.write(`${line.split(DUO_PLANNER_ID).join(DUO_CHAIN_ID)}\n`);
      };
      for await (const chunk of upstream.body) {
        pending += Buffer.from(chunk).toString('utf8');
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          forward(pending.slice(0, newline));
          pending = pending.slice(newline + 1);
        }
      }
      if (pending) forward(pending);

      stepStats.push(duoStepStats({
        role: 'review', model: DUO_PLANNER_ID, elapsedMs: Date.now() - reviewStartedAt, body: reviewBody,
      }));
      const duo = { plan, work, elapsedMs: Date.now() - started, stats: duoChainStats(stepStats) };
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-duo-${started}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: DUO_CHAIN_ID,
        choices: [{ index: 0, delta: {}, finish_reason: null }],
        duo,
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    } catch (error) {
      console.warn(`[duo] streaming chain failed: ${error.message}`);
      if (res.headersSent) return res.end();
      return res.status(502).json({
        error: { message: `duo chain failed: ${error.message}`, type: 'upstream_error', code: 'duo_chain_failed' },
      });
    }
  }

  try {
    const { review, duo } = await runDuoChainSteps(history, request, maxTokens, duoCallerControls(req.body));
    return res.json({
      id: `chatcmpl-duo-${Date.now()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: DUO_CHAIN_ID,
      choices: [{ index: 0, message: { role: 'assistant', content: review }, finish_reason: 'stop' }],
      duo,
    });
  } catch (error) {
    console.warn(`[duo] chain failed: ${error.message}`);
    return res.status(502).json({
      error: { message: `duo chain failed: ${error.message}`, type: 'upstream_error', code: 'duo_chain_failed' },
    });
  }
}

/**
 * Run the duo chain for a Responses-API request and reply in the Responses envelope.
 *
 * The chain itself is endpoint-agnostic — it is three chat turns either way — so only the
 * input normalization and the reply shape differ. Streaming replays the finished answer as
 * a well-formed Responses event sequence rather than forwarding a token stream: the first
 * two steps produce text the client must never see, and the review is the only step whose
 * output is the answer.
 *
 * Background (`background: true`) requests never reach here: they are queued first and the
 * job runner re-posts the same body without that flag, which lands on this path.
 *
 * @param {import('express').Request} req Inbound request.
 * @param {import('express').Response} res Response to write.
 * @returns {Promise<void>}
 */
async function runDuoChainResponses(req, res) {
  const { history, request } = duoConversation(duoResponsesInputMessages(req.body?.input));
  if (!request) {
    return res.status(400).json({
      error: { message: 'duo requires at least one user message in `input`', type: 'invalid_request_error' },
    });
  }
  const maxTokens = duoStepBudget(req.body?.max_output_tokens ?? req.body?.max_tokens);
  try {
    const { review, duo } = await runDuoChainSteps(history, request, maxTokens, duoCallerControls(req.body));
    const response = duoResponsesEnvelope({
      id: `resp_duo_${Date.now()}`,
      model: DUO_CHAIN_ID,
      text: review,
      promptTokens: duo.stats.promptTokens,
      completionTokens: duo.stats.completionTokens,
      duo,
    });
    if (req.body?.stream === true) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      for (const event of duoResponsesStreamEvents(response)) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return res.json(response);
  } catch (error) {
    console.warn(`[duo] responses chain failed: ${error.message}`);
    if (res.headersSent) return res.end();
    return res.status(502).json({
      error: { message: `duo chain failed: ${error.message}`, type: 'upstream_error', code: 'duo_chain_failed' },
    });
  }
}

async function handleChatCompletions(req, res) {
  // Duo is a workflow across two resident models, not a model the router can serve, so it
  // must be intercepted before any of the single-model machinery below runs. Resolve
  // through the alias table first: `default-big` points at the chain, and checking the
  // RAW name would let that request fall through and 400 as an unknown model.
  const smart = await smartRouting(req, res, 'chat');
  if (isDuoChainRequest(resolveRequestModel(req.body?.model, smart).requestedModel)) {
    return runDuoChain(req, res);
  }

  const startTime = Date.now();
  const workload = requestWorkload(req);
  const chatTiming = new TimingEvidenceRecorder({ profile: TIMING_EVIDENCE_PROFILES.GENERATION });
  chatTiming.mark('received');
  const isStreaming = req.body.stream === true;
  let requestPolicy;
  try {
    requestPolicy = managerRequestPolicy(req.body, req.headers);
  } catch (error) {
    return res.status(400).json({ error: { message: error.message, type: 'invalid_request_error', code: 'invalid_manager_policy' } });
  }
  const preparedContextMode = req.body?.prepared_context_mode;
  if (preparedContextMode != null && preparedContextMode !== 'append') {
    return res.status(400).json({
      error: {
        message: 'prepared_context_mode must be append when supplied',
        type: 'invalid_request_error',
        code: 'INVALID_PREPARED_CONTEXT_MODE',
      },
    });
  }
  const appendPreparedContext = preparedContextMode === 'append';
  if (appendPreparedContext && !req.body?.prepared_context_id) {
    return res.status(409).json({
      error: {
        message: 'append mode requires prepared_context_id',
        type: 'prepared_context_mismatch',
        code: 'PREPARED_CONTEXT_MISMATCH',
      },
    });
  }
  // Normalize messages: accept stringified JSON arrays for compatibility
  if (typeof req.body.messages === 'string') {
    try {
      req.body.messages = JSON.parse(req.body.messages);
    } catch {
      return res.status(400).json({ error: { message: 'messages must be a JSON array, got unparseable string', type: 'invalid_request_error' } });
    }
  }
  if (!Array.isArray(req.body.messages)) {
    return res.status(400).json({ error: { message: 'messages must be an array', type: 'invalid_request_error' } });
  }

  // An append request already carries the exact manager-retained prefix, so a
  // second base-prompt injection would mutate the prepared input and defeat KV
  // compatibility. Every pre-existing chat mode keeps the original behavior.
  if (!appendPreparedContext) injectBaseChatPrompt(req.body, req.headers);
  if (req.body.model === 'auto' || req.body.model === 'default-router') {
    const choice = await routeAutoModel(req.body, {
      config,
      listModels: async () => {
        const r = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/models`);
        if (!r.ok) throw new Error(`model catalog returned ${r.status}`);
        return r.json();
      },
      complete: async (model, messages, { signal, ...opts }) => {
        const r = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Llama-Manager-Workload': workload },
          signal,
          body: JSON.stringify({ model, messages, ...opts }),
        });
        if (!r.ok) throw new Error(`router completion returned ${r.status}`);
        return r.json();
      },
    });
    res.setHeader('x-llama-router-choice', choice);
  }

  // Resolve default-big/default-small aliases to the configured real target before
  // routing, and forward the resolved name to the backend so the alias never reaches
  // llama.cpp as an unknown model name. rawModel keeps the pre-resolution name so the
  // engine seam can tell an alias request from a direct model request.
  const rawModel = req.body.model || 'default';
  const { requestedModel, aliasRouting } = resolveRequestModel(rawModel, smart);
  if (req.body.model && req.body.model !== requestedModel) req.body.model = requestedModel;

  let appendPrepared = null;
  let appendScope = null;
  if (appendPreparedContext) {
    if (ds4PresetForModel(config, requestedModel)) {
      return res.status(501).json({
        error: {
          message: 'prepared contexts are unsupported by DS4',
          type: 'not_supported_error',
          code: 'CONTEXT_PREFILL_UNSUPPORTED',
        },
      });
    }
    appendScope = deriveCacheScope(req.headers);
    appendPrepared = preparedContexts.getInternal(req.body.prepared_context_id, appendScope.id);
    const prefixAvailable = appendPrepared && appendPrepared.status === 'ready' &&
      appendPrepared.mode === 'prefill' && appendPrepared.internalSlotId != null &&
      appendPrepared.resolvedModel === requestedModel && appendPrepared.retainedBody;
    if (!prefixAvailable) {
      return res.status(409).json({
        error: {
          message: 'prepared context is missing, not ready, or incompatible with this request',
          type: 'prepared_context_mismatch',
          code: 'PREPARED_CONTEXT_MISMATCH',
        },
      });
    }
    try {
      req.body = composePreparedContextAppend({
        preparedBody: appendPrepared.retainedBody,
        suffixBody: req.body,
      });
    } catch (error) {
      return res.status(error.statusCode || 409).json({
        error: {
          message: error.message,
          type: 'prepared_context_mismatch',
          code: error.code || 'PREPARED_CONTEXT_APPEND_CONFLICT',
        },
      });
    }
  }

  console.log(`[chat/completions] Request for model: ${requestedModel}`);

  // ── Engine activation for a ds4-backed default-big ───────────────────────────
  // If the alias-resolved model names a ds4 preset and ds4 isn't already active,
  // trigger exclusive DS4 activation before routing (the engine-level equivalent
  // of ensureModelServed). On activation failure, fail cleanly rather than falling
  // through to a stopped llama.
  // Did another manager already offload this to us? That changes what we are
  // willing to pay locally, and bounds how far it may travel onward.
  const inboundRelay = readRelayState(req.headers);
  const ds4Activation = await ensureDs4ForModel(rawModel, requestedModel, {
    requestPriority: requestPolicy.priority,
    relay: inboundRelay,
  });
  if (ds4Activation && !ds4Activation.ok) {
    return res.status(ds4Activation.status || 503).json({ error: { message: ds4Activation.error, type: 'server_error' } });
  }

  // ── Hold mid-swap traffic ────────────────────────────────────────────────────
  // If a ds4 engine swap (activation/deactivation) is in flight, await it so this
  // request is served after readiness rather than 404'd or routed to a half-up
  // engine. The promise resolves (never rejects) for awaiters.
  await exclusiveSwapsSettled();

  const mediaExpansion = await expandMessages(req.body.messages, {
    model: req.body.model || 'default',
    baseUrl: `http://127.0.0.1:${API_PORT}`,
  });
  if (mediaExpansion.messages !== req.body.messages) {
    req.body.messages = mediaExpansion.messages;
  }
  const mediaMetadata = mediaExpansion.media.length > 0 || mediaExpansion.warnings.length > 0
    ? {
        items: mediaExpansion.media,
        ...(mediaExpansion.warnings.length > 0 ? { warnings: mediaExpansion.warnings } : {}),
      }
    : null;
  if (isStreaming && mediaMetadata) {
    res.setHeader('x-llama-manager-media', JSON.stringify(mediaMetadata));
  }

  // Inject reasoning_effort if configured (shallow copy preserves req.body for logs)
  const proxyBody = injectModelSamplingDefaults(injectReasoningEffort(stripManagerRequestFields(req.body)));
  delete proxyBody.prepared_context_mode;

  // ── ds4 engine active (EXCLUSIVE mode) ───────────────────────────────────────
  // ds4 owns the box: a request for the ds4 model is served locally on ds4-server
  // (single-model, no slots/router — bypasses all llama machinery below); a request
  // for ANY other model is OFFLOADED to a configured remote backend (never loaded
  // locally beside ds4's 81GB); if no backend can serve it, 503 (never queue forever).
  let routing;
  const exclusive = activeExclusive();
  if (exclusive) {
    const decision = ds4RequestTarget({
      requestedModel,
      ds4ModelIds: exclusive.modelIds(),
      exactIds: exclusive.exactIds,
      hasViableRemote: !!findFastestAvailableBackend(requestedModel, 'chat/completions', aliasRouting),
      // A llama server admitted beside DS4 serves its own models locally rather
      // than being offloaded or refused.
      llamaRunning: !!llamaProcess,
    });
    if (decision.target === 'local-ds4') {
      const unavailable = await exclusiveUnavailableBody(exclusive);
      if (unavailable) return res.status(503).json(unavailable);
      if (req.body?.prepared_context_id && (req.body?.context_cache_strict === true || appendPreparedContext)) {
        return res.status(501).json({
          error: {
            message: 'prepared contexts are unsupported by DS4',
            type: 'not_supported_error',
            code: 'CONTEXT_PREFILL_UNSUPPORTED',
          },
        });
      }
      req.body = proxyBody;
      return serveDs4WithSwapRecovery(req, res, { requestedModel, isStreaming, startTime, mediaMetadata, engine: exclusive });
    }
    // A llama server was admitted beside DS4, so this model is served LOCALLY by
    // it. Skip the whole exclusive-mode offload block below: that path assumes
    // no local engine can take the request and hands a null backend to
    // buildRemoteRouting, which then throws on `.url`.
    if (decision.target === 'local-llama') {
      // Served LOCALLY by the llama server admitted beside DS4 — resolved the
      // same way as when DS4 is not running at all. This must skip every branch
      // below: they assume no local engine can take the request, and the
      // force-remote tail hands a null backend to buildRemoteRouting, which
      // throws on `.url`.
      console.log(`[chat/completions] serving '${requestedModel}' on the llama server co-resident with DS4`);
      routing = resolveBackend(requestedModel, 'chat/completions', req.body, { localOnly: requestPolicy.localOnly, aliasRouting });
    } else if (requestPolicy.localOnly) {
      contextRoutingStats.offloadSuppressedLocalOnly++;
      contextRoutingStats.localOnlyRejected++;
      addLog('backends', `offload-suppressed(local_only): ds4 exclusive cannot locally serve '${requestedModel}'`);
      return res.status(503).json({
        error: {
          message: `Local-only request cannot be served while ${exclusive.label} exclusively owns the local engine`,
          type: 'local_backend_unavailable',
          code: 'LOCAL_ONLY_UNAVAILABLE',
        },
        _llama_manager: { routing: 'local_only', routing_outcome: 'rejected', offload_suppressed: true },
      });
    } else if (decision.target === 'reject') {
      addLog('backends', `${exclusive.type} exclusive: no offload backend for '${requestedModel}' — returning 503`);
      return res.status(503).json(ds4Exclusive503Body(requestedModel, exclusive.displayName(), exclusive.label));
    } else {
      // Force remote (never local): build routing from the fastest viable backend.
      const backend = findFastestAvailableBackend(requestedModel, 'chat/completions', aliasRouting);
      const remoteModel = remoteTargetModel(backend, aliasRouting);
      routing = buildRemoteRouting(backend, remoteModel, 'chat/completions');
      console.log(`[chat/completions] ds4 exclusive: offloading non-ds4 model '${requestedModel}' to ${backend.name} (${remoteModel})`);
    }
  } else {
    // Resolve backend routing (local vs remote) the normal way.
    routing = resolveBackend(requestedModel, 'chat/completions', req.body, { localOnly: requestPolicy.localOnly, aliasRouting });
  }
  if (routing.blocked) return sendBlockedResidency(res, routing);
  if (routing.suppressionReason === 'explicit_remote_backend') {
    contextRoutingStats.localOnlyRejected++;
    return res.status(409).json({
      error: {
        message: 'local_only cannot be combined with an explicit remote backend model prefix',
        type: 'routing_conflict',
        code: 'LOCAL_ONLY_REMOTE_CONFLICT',
      },
      _llama_manager: { routing: 'local_only', routing_outcome: 'rejected', offload_suppressed: true },
    });
  }

  // Prefix-cache routing (local only): pin same-conversation requests to the
  // same llama.cpp slot so its per-slot KV cache auto-matches the prefix and
  // we only re-prompt-process the trailing user turn. id_slot is a hint —
  // llama.cpp may pick differently if our slot is busy.
  let slotAssignment = null;
  const cacheEnabled = requestPolicy.cachePrompt !== false;
  const slotOperationsSupported = cacheEnabled && !routing.remote && Array.isArray(req.body.messages)
    ? await modelHasSlotOperations(requestedModel)
    : false;
  const vettedTextSlots = cacheEnabled && !slotOperationsSupported && !routing.remote
    && Array.isArray(req.body.messages) && await vettedQwenTextSlots(requestedModel, req.body.messages);
  const affinityBody = { messages: req.body.messages,
    conversation_cache_key: req.body.conversation_cache_key, prompt_cache_key: req.body.prompt_cache_key };
  if (!cacheEnabled) proxyBody.cache_prompt = false;
  if (!slotOperationsSupported && req.body?.prepared_context_id &&
      (req.body?.context_cache_strict === true || appendPreparedContext)) {
    return res.status(501).json({
      error: {
        message: 'prepared contexts are unsupported by this concrete model child',
        type: 'not_supported_error',
        code: 'CONTEXT_PREFILL_UNSUPPORTED',
      },
    });
  }
  if (slotOperationsSupported) {
    try {
      const preparedId = req.body?.prepared_context_id;
      if (preparedId) {
        const scope = appendScope || deriveCacheScope(req.headers);
        const prepared = preparedContexts.getInternal(preparedId, scope.id);
        const currentCompatibility = await modelCompatibilityHash(requestedModel);
        const currentAffinity = appendPreparedContext && prepared?.lineageKey
          ? slotAffinity.get(requestedModel, prepared.lineageKey)
          : null;
        const requestCompatible = appendPreparedContext
          ? currentAffinity?.slotId === prepared?.internalSlotId
          : prepared?.requestHash === contextPrefixRequestHash(req.body, requestedModel);
        const reusable = prepared && prepared.status === 'ready' && prepared.mode === 'prefill' &&
          prepared.internalSlotId != null && prepared.resolvedModel === requestedModel &&
          requestCompatible && prepared.compatibilityHash === currentCompatibility;
        if (reusable) {
          slotAssignment = {
            slotId: prepared.internalSlotId,
            hit: true,
            prepared: true,
            key: prepared.lineageKey,
            lineageKey: prepared.lineageKey,
            scopeId: scope.id,
            compatibilityHash: currentCompatibility,
            prefixHash: prepared.prefixHash,
          };
        } else if (req.body?.context_cache_strict === true || appendPreparedContext) {
          return res.status(409).json({
            error: {
              message: 'prepared context is missing, not ready, or incompatible with this request',
              type: 'prepared_context_mismatch',
              code: 'PREPARED_CONTEXT_MISMATCH',
            },
          });
        }
      }
      if (!slotAssignment) slotAssignment = lookupOrAssignSlot(requestedModel, req.body, req.headers);
    } catch (error) {
      return res.status(400).json({ error: { message: error.message, type: 'invalid_request_error', code: 'invalid_conversation_cache_key' } });
    }
    if (slotAssignment && slotAssignment.slotId != null) {
      proxyBody.id_slot = slotAssignment.slotId;
      // Explicit; llama.cpp's default is also true. A caller may opt OUT (body
      // cache_prompt:false or the x-llama-cache-prompt:false header) so an agentic
      // turn cannot inherit a previous turn's cached context. Opting out is the only
      // caller-side choice: turning caching ON stays a manager resource decision.
      proxyBody.cache_prompt = requestPolicy?.cachePrompt !== false;
      if (slotAssignment.hit) {
        console.log(`[prefix-cache] HIT model=${requestedModel} slot=${slotAssignment.slotId} key=${slotAssignment.key}`);
      }
    }
    // Probe slot count in the background on first request per model
    if (!_slotCountProbed) probeSlotCount(requestedModel).catch(() => {});
  }
  // From this point onward logs and downstream helpers only see the OpenAI body;
  // opaque cache keys, prepared handles, routing pins, and raw slot controls are
  // manager-owned and intentionally excluded.
  req.body = stripManagerRequestFields(req.body);

  const activeReqId = startActiveRequest({
    model: requestedModel,
    aliasModel: aliasRouting?.name ?? null,
    endpoint: 'chat/completions',
    messages: req.body.messages,
    backend: routing.remote ? routing.backend.id : 'local',
    priority: requestPolicy.priority,
    routing: requestPolicy.routing,
    relayRequestId: readRelayRequestId(req.headers),
  });
  res.setHeader('x-llama-manager-priority', requestPolicy.priority);
  res.setHeader('x-llama-manager-routing', requestPolicy.routing);
  if (routing.offloadSuppressed) res.setHeader('x-llama-manager-offload-suppressed', 'local_only');
  if (slotAssignment?.prepared) res.setHeader('x-llama-manager-cache', 'prepared');
  else if (slotAssignment?.hit) res.setHeader('x-llama-manager-cache', 'affinity');
  // Record which llama.cpp slot we asked for, so the upstream probe can find
  // the right row instead of guessing.
  if (slotAssignment && slotAssignment.slotId != null) {
    const ar = activeRequests.get(activeReqId);
    if (ar) ar.idSlot = slotAssignment.slotId;
  }

  // Fire pre-tokenization in the background while we wait on the queue.
  // The result lands on the activeRequest entry so anyone curious can see
  // the real token count even before llama-cpp processes it. We don't
  // currently inject the pre-tokenized prompt — llama.cpp's chat-template
  // path needs the messages array, not raw tokens. But the result is still
  // useful for size estimation, prefix-cache hashing, and future work.
  if (!routing.remote && Array.isArray(req.body.messages)) {
    preTokenize(requestedModel, req.body.messages, getActiveRequestSignal(activeReqId))
      .then(tokens => {
        const ar = activeRequests.get(activeReqId);
        if (ar && tokens) {
          ar.preTokenized = tokens.length;
          ar.preTokenizedAt = Date.now();
        }
      })
      .catch(() => {});
  }
  // Ensure active request is cleaned up on any exit path. 'finish' fires
  // when res.end() is called cleanly. 'close' fires on client disconnect /
  // socket destroy. Both abort the upstream — leaving abandoned work running
  // saturates llama-cpp's parallel slots and any new request piles in
  // behind it. Tradeoff: 0 token work IS thrown away, but llama-cpp does
  // eventually free the slot via socket-close detection and a new request
  // gets the freed slot quickly. Net: faster response for fresh requests
  // when clients disconnect mid-stream.
  //
  // cancelReason is captured in handler closure scope so stream catches
  // can tell "client disconnected" (NOT a backend failure) from "backend
  // error" (counts toward circuit breaker).
  let cancelReason = null;
  const cleanupActive = (reason) => {
    if (!activeRequests.has(activeReqId)) return;
    const entry = activeRequests.get(activeReqId);
    cancelReason = reason;
    try { entry?.abortController?.abort(); } catch { /* ignore */ }
    endActiveRequest(activeReqId, { status: reason });
  };
  res.on('finish', () => cleanupActive(res.statusCode >= 400 ? 'error' : 'complete'));
  res.on('close', () => cleanupActive('client_disconnect'));
  // ===== REMOTE BACKEND PATH =====
  remotePath: if (routing.remote) {
    req._backend = routing.backend.id;
    console.log(`[chat/completions] Routing to remote backend: ${routing.backend.name} (model: ${routing.targetModel})`);
    addLog('backends', `Routing chat/completions to ${routing.backend.name} (queue: local=${llamaQueue.pending} pending)`);

    try {
      // A member that cannot serve right now (503 exclusive/exhausted, 502, 504, 429) fails
      // over to the alias's next member, then its local target, before the error reaches the
      // caller (remote-failover.js). Each refusing backend is excluded, so this terminates.
      const excludeBackendIds = new Set();
      let response;
      let backend;
      let error = null; // a refusal's body, read once: it decides failover and is what passes through
      for (;;) {
        let thrown = null; // no HTTP answer at all (connection error, timeout) after fetchRemoteBackend's retries
        try {
          ({ response, backend } = await fetchRemoteBackend(routing.backend, routing.targetUrl, {
            method: 'POST',
            headers: { ...routing.headers },
            body: JSON.stringify({ ...proxyBody, model: routing.targetModel })
          }, { label: 'chat/completions', model: routing.targetModel, externalSignal: getActiveRequestSignal(activeReqId), activeReqId }));
        } catch (err) {
          if (getActiveRequestSignal(activeReqId)?.aborted) throw err; // the client left: nothing to fail over for
          thrown = err;
          backend = routing.backend;
        }
        if (!thrown && response.ok) break;
        excludeBackendIds.add(backend.id);
        if (!thrown) error = await response.text();
        const failover = remoteFailoverDecision({
          status: thrown ? 0 : response.status,
          body: error ?? '',
          connectionError: !!thrown,
          next: resolveBackend(requestedModel, 'chat/completions', req.body, { localOnly: requestPolicy.localOnly, aliasRouting, excludeBackendIds }),
          exclusiveActive: !!exclusive,
        });
        if (failover.action === 'pass-through') {
          if (thrown) throw thrown; // the catch below answers 502 'Failed to reach remote backend'
          break;
        }
        const answered = thrown ? `failed (${thrown.message})` : `answered ${response.status}`;
        console.log(`[chat/completions] failover: ${backend.name} ${answered}; ${failover.action === 'remote' ? `retrying on ${failover.routing.backend.name}` : 'serving locally'}`);
        addLog('backends', `failover: ${backend.name} ${answered} for ${requestedModel}; ${failover.action === 'remote' ? `retrying on ${failover.routing.backend.name}` : 'serving locally'}`);
        routing = failover.routing;
        req._backend = routing.remote ? routing.backend.id : undefined;
        const entry = activeRequests.get(activeReqId);
        if (entry) entry.backend = routing.remote ? routing.backend.id : 'local';
        if (!routing.remote) break remotePath;
      }

      if (!response.ok) {
        error ??= await response.text();
        addLlmLog({
          endpoint: 'chat/completions', model: requestedModel, stream: isStreaming,
          status: response.status, duration: Date.now() - startTime,
          promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
          messages: req.body.messages || null, prompt: null, response: null, error,
          backend: backend.id, requestBody: req.body
        });
        endActiveRequest(activeReqId, { status: 'error' });
        return res.status(response.status).send(error);
      }

      if (isStreaming) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const outputGuard = createChatCompletionStreamGuard();
        let completionTokens = 0;
        let promptTokens = 0;
        let model = routing.targetModel;
        let responseText = '';

        // Same keepalive-during-silence trick as the local path. Remote
        // backends (especially Ollama under load) can take 30-90s for first
        // token; without periodic comment lines, clients with 60-90s read
        // timeouts abort and we log 502 'This operation was aborted'.
        let lastChunkAt = Date.now();
        const keepaliveTicker = setInterval(() => {
          if (Date.now() - lastChunkAt > 20_000 && !res.writableEnded) {
            try { res.write(`: processing waited=${Math.round((Date.now() - startTime) / 1000)}s backend=${backend.id}\n\n`); } catch {}
          }
        }, 10_000);

        const processStream = async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              lastChunkAt = Date.now();
              const chunk = decoder.decode(value, { stream: true });
              // Normalize model field in remote streaming chunks to match requested model
              const lines = chunk.split('\n');
              const rewrittenLines = [];
              let needsRewrite = false;
              for (const line of lines) {
                if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                  try {
                    const data = JSON.parse(line.slice(6));
                    const delta = data.choices?.[0]?.delta;
                    if (delta) {
                      // Same liveness rule as the local parser: a thinking-mode
                      // model streams its reasoning in fields beyond OpenAI's
                      // canonical `content`, and remote backends are no
                      // different. Miss one and entry.tokens stays 0 while the
                      // backend generates, so the stall watchdog tears down a
                      // live request (and now trips its circuit breaker).
                      const text = delta.content || delta.reasoning_content ||
                                   delta.reasoning || delta.thinking ||
                                   delta.text || '';
                      if (text) { completionTokens++; responseText += text; updateActiveRequest(activeReqId, text); }
                      else if (Object.keys(delta).length > 0) {
                        // tool_calls, a bare role, or an unrecognised shape:
                        // still proof the backend is alive. Refresh
                        // lastActivityAt so "no text field matched" is not
                        // read as "model is wedged".
                        updateActiveRequest(activeReqId, '');
                      }
                    }
                    if (data.usage) { promptTokens = data.usage.prompt_tokens || promptTokens; completionTokens = data.usage.completion_tokens || completionTokens; }
                    if (data.model && data.model !== requestedModel) {
                      data.model = requestedModel;
                      needsRewrite = true;
                    }
                    if (needsRewrite) {
                      rewrittenLines.push('data: ' + JSON.stringify(data));
                    } else {
                      rewrittenLines.push(line);
                    }
                  } catch {
                    rewrittenLines.push(line);
                  }
                } else {
                  rewrittenLines.push(line);
                }
              }
              const outputChunk = needsRewrite ? rewrittenLines.join('\n') : chunk;
              writeGuardedCompletionFragments(res, outputGuard.push(outputChunk));
            }
            const decoderTail = decoder.decode();
            if (decoderTail) writeGuardedCompletionFragments(res, outputGuard.push(decoderTail));
            writeGuardedCompletionFragments(res, outputGuard.finish());
            const outputCorrupted = outputGuard.corrupted;
            clearInterval(keepaliveTicker);
            res.end();
            const duration = Date.now() - startTime;
            if (outputCorrupted) {
              addLlmLog({
                endpoint: 'chat/completions', model, stream: true,
                status: outputError.status, duration,
                promptTokens, completionTokens, tokensPerSecond: 0,
                messages: req.body.messages || null, prompt: null, response: null,
                error: outputError.body.error.message,
                backend: backend.id, requestBody: req.body,
              });
              endActiveRequest(activeReqId, { status: 'error' });
              return;
            }
            const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
            recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model, duration, backend: backend.name, workload });
            updateBackendTokenStats(backend.id, promptTokens, completionTokens, duration, backend);
            addLlmLog({
              endpoint: 'chat/completions', model, stream: true, status: 200, duration, promptTokens, completionTokens,
              tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
              messages: req.body.messages || null, prompt: null, response: responseText, error: null,
              backend: backend.id, requestBody: req.body
            });
            endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText });
          } catch (e) {
            clearInterval(keepaliveTicker);
            const duration = Date.now() - startTime;
            addLlmLog({
              endpoint: 'chat/completions', model, stream: true, status: 500, duration, promptTokens, completionTokens, tokensPerSecond: 0,
              messages: req.body.messages || null, prompt: null, response: responseText || null, error: `Stream error: ${e.message}`,
              backend: backend.id, requestBody: req.body
            });
            // Stream-abort counts as a backend failure for circuit-breaker
            // purposes — UNLESS the cancel came from our own client (close
            // event). Client disconnects are not backend faults; counting
            // them would falsely trip the circuit breaker.
            if (cancelReason !== 'client_disconnect') {
              recordBackendFailure(backend.id, backend.name);
            }
            endActiveRequest(activeReqId, { status: 'error' });
            res.end();
          }
        };
        processStream();
      } else {
        // Non-streaming. Same heartbeat-whitespace trick as the local path
        // so opencode-style clients (60-90s TCP read timeout, stream:false)
        // don't abort during the remote backend's first-token wait.
        //
        // Headers are deliberately NOT flushed yet — the same fix the local path
        // already carries, which this branch never received. Flushing here committed
        // HTTP 200 before any upstream work had happened, so every later failure could
        // only be delivered as a 200 carrying an {error:...} body: a caller reading the
        // status saw success and neither failed over nor retried. Measured: a
        // REASONING_EXHAUSTED that should have been 502 arrived as 200 OK in 0.297s,
        // nowhere near the heartbeat interval. It matters most HERE, because with
        // backends.preferLocal false ordinary traffic routes remote by default.
        //
        // Arm the ticker and commit nothing. Nothing needs the headers until the first
        // interval elapses, so for the first 20s the real status code is still
        // available — which covers every error worth failing over on.
        let remoteHeadersCommitted = false;
        const heartbeatTicker = setInterval(() => {
          if (res.writableEnded) return;
          if (!remoteHeadersCommitted) {
            remoteHeadersCommitted = true;
            try {
              res.setHeader('Content-Type', 'application/json');
              res.setHeader('Transfer-Encoding', 'chunked');
              res.setHeader('X-Accel-Buffering', 'no');
              res.flushHeaders();
            } catch { /* headers already sent by another path */ }
          }
          try { res.write('\n'); } catch {}
        }, 20_000);
        let data;
        try {
          data = await response.json();
        } finally {
          clearInterval(heartbeatTicker);
        }
        const outputError = validateChatCompletionPayload(data);
        if (outputError) {
          const duration = Date.now() - startTime;
          addLlmLog({
            endpoint: 'chat/completions', model: requestedModel, stream: false,
            status: outputError.status, duration,
            promptTokens: data.usage?.prompt_tokens || 0,
            completionTokens: data.usage?.completion_tokens || 0,
            tokensPerSecond: 0,
            messages: req.body.messages || null, prompt: null, response: null,
            error: outputError.body.error.message,
            backend: backend.id, requestBody: req.body,
          });
          endActiveRequest(activeReqId, { status: 'error' });
          sendQuestionMarkOnlyOutputError(res, outputError);
          return;
        }
        const duration = Date.now() - startTime;
        const usage = data.usage || {};
        const promptTokens = usage.prompt_tokens || 0;
        const completionTokens = usage.completion_tokens || 0;
        const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
        recordTokenStats({
          promptTokens, completionTokens, tokensPerSecond, model: requestedModel, duration, backend: backend.name,
          priority: requestPolicy.priority, routingOutcome: 'offloaded', workload,
        });
        updateBackendTokenStats(backend.id, promptTokens, completionTokens, duration, backend);
        addLlmLog({
          endpoint: 'chat/completions', model: requestedModel, stream: false, status: 200, duration, promptTokens, completionTokens,
          tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
          messages: req.body.messages || null, prompt: null,
          response: data.choices?.[0]?.message?.content || data.choices?.[0]?.message?.reasoning_content || data.choices?.[0]?.message?.reasoning || null, error: null,
          backend: backend.id, requestBody: req.body
        });
        // Normalize model field to match what was requested
        if (data.model) data.model = requestedModel;
        if (mediaMetadata) {
          data.metadata = { ...data.metadata, llama_manager_media: mediaMetadata };
        }
        data._llama_manager = enrichLlamaManagerMeta(
          {
            duration,
            tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
            backend: backend.id,
            priority: requestPolicy.priority,
            routing: requestPolicy.routing,
            routingOutcome: 'offloaded',
            contextCacheContract: 1,
          },
          { completionTokens }
        );
        endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText: data.choices?.[0]?.message?.content || '' });
        // Headers already flushed; write JSON body and end manually.
        if (!res.writableEnded) { res.write(JSON.stringify(data)); res.end(); }
      }
    } catch (error) {
      endActiveRequest(activeReqId, { status: 'error' });
      addLlmLog({
        endpoint: 'chat/completions', model: requestedModel, stream: isStreaming,
        status: 502, duration: Date.now() - startTime,
        promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
        messages: req.body.messages || null, prompt: null, response: null, error: error.message,
        backend: routing.backend.id, requestBody: req.body
      });
      // Headers may already be flushed from the non-streaming heartbeat —
      // in that case write the error as a JSON object after the whitespace.
      if (!res.headersSent) {
        res.status(502).json({ error: `Failed to reach remote backend ${routing.backend.name}`, details: error.message });
      } else if (!res.writableEnded) {
        res.write(JSON.stringify({ error: `Failed to reach remote backend ${routing.backend.name}`, details: error.message }));
        res.end();
      }
    }
    return;
  }

  // ===== LOCAL BACKEND PATH (existing logic) =====
  let retryInfo = { retries: 0, retryErrors: [], restarted: false };
  function logLlm(entry) {
    addLlmLog({ ...entry, retries: retryInfo.retries, retryErrors: retryInfo.retryErrors, backend: 'local', requestBody: entry.requestBody || req.body });
  }
  // If this is a streaming request, flush SSE headers up front. That way we can
  // emit `:` comment lines while we're blocked on the local queue, keeping the
  // connection alive past any reverse-proxy read timeout. Comments are ignored
  // by SSE clients (including OpenAI-compatible ones) so this is invisible to
  // the consumer except for the kept-open socket.
  //
  // CAUTION: flushing headers makes res.headersSent === true, which several
  // downstream branches use as a "real body already committed" sentinel. We use
  // `sseKeepaliveActive` to distinguish these two states so the streaming/catch
  // paths can still finalize the response properly after keepalive started.
  let sseKeepaliveActive = false;
  const flushSseHeaders = () => {
    if (sseKeepaliveActive || res.headersSent) return;
    sseKeepaliveActive = true;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
    res.flushHeaders();
  };
  // bodyCommitted goes true the moment we start writing the actual upstream
  // response body (or sent json for non-streaming). Replaces res.headersSent
  // as the "already committed" check now that headers may be flushed early
  // for keepalive.
  let bodyCommitted = false;
  // For non-streaming requests, we need to keep the client's TCP socket alive
  // while llama-cpp builds the full JSON response (which can take 60-120s for
  // big prompts). HTTP/JSON trick: commit Content-Type: application/json with
  // Transfer-Encoding: chunked up front, then write `\n` heartbeat bytes
  // periodically. The client's socket sees activity (read timeout resets) and
  // JSON.parse happily skips leading whitespace when we eventually write the
  // real body. This MUST start before doFetch since for non-streaming the
  // entire wait is inside the fetch (llama-cpp doesn't send headers until the
  // full response is composed).
  let nonStreamingHeartbeatTicker = null;
  // Whether the heartbeat has actually flushed headers and thereby COMMITTED
  // HTTP 200 for this response. Distinct from the ticker being armed.
  let nonStreamingHeadersCommitted = false;
  if (!isStreaming) {
    // Headers are deliberately NOT flushed yet.
    //
    // This used to setHeader+flushHeaders immediately, which committed HTTP 200
    // before any upstream work had happened. Every later failure could then only
    // be delivered as a 200 carrying an {error:...} body, so a caller reading
    // choices[0].message.content saw an empty completion and a successful
    // status. Callers treat 200 as success: no failover fired, no retry
    // happened, and the fault surfaced far downstream as "the model did not
    // return JSON". That cost two debugging cycles before it was traced here.
    //
    // The heartbeat exists to stop an intermediate proxy timing out a long
    // generation, and nothing needs it until the first interval elapses. So arm
    // the timer but commit nothing: for the first 20s the real status code is
    // still available, which covers effectively every error worth failing over
    // on (a missing model or a refused upstream answers immediately). Only a
    // genuinely long generation commits 200 early, and that is the case the
    // heartbeat is for.
    try { req.socket?.setNoDelay?.(true); } catch {}
    nonStreamingHeartbeatTicker = setInterval(() => {
      if (res.writableEnded) return;
      if (!nonStreamingHeadersCommitted) {
        nonStreamingHeadersCommitted = true;
        try {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Transfer-Encoding', 'chunked');
          res.setHeader('X-Accel-Buffering', 'no'); // disable nginx buffering
          res.flushHeaders();
        } catch { /* headers already sent by another path */ }
      }
      try { res.write('\n'); } catch {}
    }, 20_000);
    // Auto-clear on any response end path (success, error, client disconnect)
    // so we don't leak intervals if a downstream branch forgets.
    const clearHeartbeat = () => {
      if (nonStreamingHeartbeatTicker) {
        clearInterval(nonStreamingHeartbeatTicker);
        nonStreamingHeartbeatTicker = null;
      }
    };
    res.on('close', clearHeartbeat);
    res.on('finish', clearHeartbeat);
  }
  // Acquire local queue slot for the lifetime of this response. Released automatically
  // via res.on('close'/'finish') even if the handler errors out partway.
  // Wrapped in try/catch because the queue can reject pending acquires (flush,
  // cancel, client disconnect) — without this catch the rejection propagates up
  // as an unhandled promise rejection and crashes the Node process.
  let initialQueueWait = 0;
  let persistenceSlots = null;
  let persistenceSuccess = false;
  try {
    const slot = await acquireLocalSlot(req, res, {
      model: requestedModel, endpoint: 'chat/completions', activeReqId,
      beforeRelease: () => persistenceSuccess
        ? saveSlotAfterRequest(requestedModel, slotAssignment, persistenceSlots)
        : undefined,
      priority: requestPolicy.priority,
      onPreempt: requestPolicy.priority === 'background' ? () => {
        const active = activeRequests.get(activeReqId);
        if (active) {
          active.preemptedByRealtime = true;
          try { active.abortController?.abort('realtime_request'); } catch { /* best effort */ }
        }
      } : null,
      onWait: isStreaming ? ({ position, pending, waitedMs }) => {
        flushSseHeaders();
        const pos = position != null ? position + 1 : '?';
        res.write(`: queued position=${pos}/${pending} waited=${Math.round(waitedMs / 1000)}s\n\n`);
      } : null
    });
    initialQueueWait = slot.queueWait;
    chatTiming.mark('admitted');
    if (isStreaming && !res.writableEnded) {
      flushSseHeaders();
      res.write(`: manager queue-wait-ms=${initialQueueWait} priority=${requestPolicy.priority}\n\n`);
    }
  } catch (err) {
    // Acquire was rejected (flush / cancel / reroute / client disconnect).
    // If the reroute scanner cancelled us because a remote backend opened up,
    // signal that to the client via 503 + Retry-After: 0 so it retries
    // immediately — and the retry's resolveBackend will land on remote.
    const entry = activeRequests.get(activeReqId);
    const wasReroute = !!entry?._rerouteHint;
    if (activeRequests.has(activeReqId)) {
      endActiveRequest(activeReqId, { status: 'cancelled' });
    }
    const reason = wasReroute
      ? `Rerouted: a remote backend now has capacity for ${requestedModel}. Retry.`
      : `Request cancelled while queued (${err.message})`;
    if (!res.headersSent) {
      if (wasReroute) res.setHeader('Retry-After', '0');
      if (requestPolicy.localOnly) contextRoutingStats.localOnlyRejected++;
      res.status(503).json({
        error: requestPolicy.localOnly ? {
          message: reason,
          type: 'local_backend_busy',
          code: 'LOCAL_ONLY_BUSY',
        } : reason,
        ...(requestPolicy.localOnly ? {
          _llama_manager: { routing: 'local_only', routing_outcome: 'rejected', offload_suppressed: !!routing.offloadSuppressed },
        } : {}),
      });
    } else if (!res.writableEnded) {
      if (sseKeepaliveActive) {
        // OpenAI-compatible streaming error envelope — see sendErrorIfPossible()
        // for why we don't use `event: error` + string payloads.
        try {
          res.write(`data: ${JSON.stringify({ error: { message: reason, type: wasReroute ? 'rerouted' : 'queue_cancelled', code: 503 } })}\n\n`);
          res.write('data: [DONE]\n\n');
        } catch {}
      } else if (nonStreamingHeadersCommitted || (res.headersSent && !isStreaming)) {
        try { res.write(JSON.stringify({ error: { message: reason, type: wasReroute ? 'rerouted' : 'queue_cancelled', code: 503 } })); } catch {}
      }
      try { res.end(); } catch {}
    }
    return;
  }
  let totalQueueWait = initialQueueWait;
  let diskRestored = false;

  // SSE keepalive ticker — for STREAMING requests, start writing
  // `: processing waited=Xs` comments BEFORE doFetch fires. Llama-cpp
  // on a slow/CPU backend can take 60-120s to even start responding
  // to its own /chat/completions endpoint while it processes the
  // prompt. During that gap, nginx (openresty in front of the proxy)
  // sees zero bytes from the upstream and times out at 60-90s,
  // returning 504 Gateway Time-out to the client.
  //
  // The non-streaming flow already handles this (line ~5779) by
  // committing chunked headers + JSON-whitespace heartbeats up front.
  // The streaming flow used to only emit keepalives during the local
  // queue wait via onWait, and again AFTER doFetch returned via the
  // per-chunk ticker — leaving the window between queue-acquire and
  // first-byte-from-llama-cpp wide open. Fixed by promoting the
  // ticker here so it covers doFetch as well.
  //
  // `lastChunkAt` is updated by the chunk-reading loop later so once
  // tokens flow normally we don't emit redundant comments.
  let lastChunkAt = Date.now();
  let streamingKeepaliveTicker = null;
  if (isStreaming) {
    flushSseHeaders();
    streamingKeepaliveTicker = setInterval(() => {
      if (Date.now() - lastChunkAt > 20_000 && !res.writableEnded) {
        try { res.write(`: processing waited=${Math.round((Date.now() - startTime) / 1000)}s\n\n`); } catch {}
      }
    }, 10_000);
    const clearStreamingKeepalive = () => {
      if (streamingKeepaliveTicker) {
        clearInterval(streamingKeepaliveTicker);
        streamingKeepaliveTicker = null;
      }
    };
    res.on('close', clearStreamingKeepalive);
    res.on('finish', clearStreamingKeepalive);
  }

  let chatPlacement = null;
  async function doFetch(body) {
    const result = await fetchWithRetry(`http://localhost:${LLAMA_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }, { label: 'chat/completions', model: body.model, signal: getActiveRequestSignal(activeReqId) });
    retryInfo = { retries: result.retries, retryErrors: result.retryErrors, restarted: result.restarted };
    req._retryInfo = retryInfo;
    chatPlacement = result.placement;
    return result.response;
  }

  // Start backfill race timer — if this request stalls (no tokens after backfillStallMs),
  // race it against the fastest available remote backend. Whoever responds first wins.
  const backfillTimer = requestPolicy.localOnly ? null : setupBackfillRace(req, res, {
    requestedModel, endpoint: 'chat/completions', proxyBody, isStreaming, startTime, activeReqId, aliasRouting
  });

  // Helper: send a JSON error response if we haven't started the real body yet.
  // Distinguishes "keepalive headers flushed" from "real response started" so
  // SSE keepalive doesn't accidentally short-circuit error reporting. When
  // keepalive is active, we send the error as an SSE event instead of HTTP json.
  const sendErrorIfPossible = (status, errText) => {
    if (bodyCommitted) return;
    bodyCommitted = true;
    if (sseKeepaliveActive) {
      // Headers already sent as SSE; emit the error in OpenAI's streaming
      // error envelope, then close. OpenAI-compatible client SDKs (opencode,
      // ai-sdk/openai-compatible) expect either {choices:[...]} or
      // {error:{message,type,code}} on data: lines — `error` must be an
      // OBJECT, never a string. Emitting `event: error` with a string
      // payload (the old shape) made the SDK's Zod schema reject every
      // data line and abort the worker mid-task.
      res.write(`data: ${JSON.stringify({ error: { message: errText, type: 'upstream_error', code: status } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else if (nonStreamingHeadersCommitted || (res.headersSent && !isStreaming)) {
      // Non-streaming heartbeat already flushed headers and may have written
      // whitespace bytes. Write the error as a JSON object — the leading
      // whitespace is valid before a JSON value, so the client's JSON.parse
      // still works. OpenAI-compatible non-stream error shape uses
      // {error:{message,type,code}} too.
      if (!res.writableEnded) {
        res.write(JSON.stringify({ error: { message: errText, type: 'upstream_error', code: status } }));
        res.end();
      }
    } else if (!res.headersSent) {
      res.status(status).send(errText);
    } else {
      res.end();
    }
  };

  try {
    // Auto-swap llama-server mode/preset if the requested model isn't served
    // by the currently-loaded mode. We hold the local queue slot here (only
    // one request runs at a time), so swapping won't kill anyone else's
    // in-flight inference. Pending requests stay queued during the swap.
    await ensureModelServed(requestedModel);
    if (vettedTextSlots) {
      const slots = await readPersistenceSlots(requestedModel);
      if (slots?.length && slots.every(slot => !slot.is_processing)) {
        slotAssignment = lookupOrAssignSlot(requestedModel, affinityBody, req.headers, slots.length, true);
        if (slotAssignment) {
          const physicalSlot = slots.find(slot => slot.id === slotAssignment.slotId);
          const owner = vettedSlotOwners.get(`${requestedModel}:${slotAssignment.slotId}`);
          slotAssignment.hit &&= owner?.task === physicalSlot?.id_task
            && owner?.lineage === slotAssignment.lineageKey;
          proxyBody.id_slot = slotAssignment.slotId;
          proxyBody.cache_prompt = cacheEnabled;
        }
      }
    }
    if (slotAssignment) {
      slotAssignment.compatibilityHash ||= await modelCompatibilityHash(requestedModel);
      slotAssignment.prefixHash ||= canonicalHash(managerControlledContextBody(req.body, requestedModel));
    }
    // Erase stale KV before a cold lineage reuses the slot — but ONLY once the model
    // actually has a child. This erase is itself what triggers the router's lazy child
    // load, so on a model that loads slowly it races that startup and returns 500; a
    // model that loads in seconds always wins the race, which is why this only ever bit
    // the large ones. The 82GB Qwen3.8-Flash-Next planner needs ~90-100s and lost it
    // every time, failing the whole request with a 502 even though the router loads it
    // perfectly well when simply asked for a completion.
    //
    // When the model is NOT resident the erase is skipped — but the slot assignment must
    // then be given up too, not silently reused. Skipping the erase alone was too
    // permissive: a not-resident model is precisely one about to be loaded into a slot a
    // DIFFERENT model previously occupied (both duo models are served at slot 0), and
    // reusing that assignment is how another model's KV could participate in this
    // request. The observed symptom of poisoned KV is a completion of one character
    // repeated at full generation speed, which is what the operator hit.
    //
    // So: resident -> erase as before, failing closed if the erase fails. Not resident ->
    // no erase (it would race the lazy child load and 502 a slow model, which is the bug
    // this guard was added for) AND no slot reuse, which costs only a cold prefill.
    if (slotAssignment && slotAssignment.slotId != null && !slotAssignment.hit) {
      let ready = await isLocalModelResident(requestedModel);
      if (ready) {
        try {
          await eraseSlotForColdAssignment({
            baseUrl: `http://localhost:${LLAMA_PORT}`,
            model: requestedModel,
            slotId: slotAssignment.slotId,
            signal: getActiveRequestSignal(activeReqId),
          });
        } catch (error) {
          if (!vettedTextSlots) throw error;
          ready = false;
        }
      }
      if (!ready) {
        slotAffinity.invalidate(requestedModel, slotAssignment.lineageKey);
        slotAssignment = null;
        delete proxyBody.id_slot;
        proxyBody.cache_prompt = false;
      }
    }
    // If this conversation has a disk-saved slot dump and its assigned slot is
    // now cold (the child was reloaded since we saved), restore the KV cache
    // before proxying so llama.cpp matches the prefix and skips re-prefill.
    // Safe here: we hold the local queue slot, so no other local request is
    // touching slots concurrently.
    if (slotAssignment && slotAssignment.slotId != null) {
      if (llamaQueue.concurrency === 1 && slotCacheCfg().enabled) {
        diskRestored = await maybeRestoreSlot(requestedModel, slotAssignment);
        persistenceSlots = await readPersistenceSlots(requestedModel);
      }
      if (diskRestored && !res.headersSent) res.setHeader('x-llama-manager-cache', 'disk_restore');
    }
    let response = await doFetch(proxyBody);
    let activeBody = proxyBody;

    // If backfill won while we were fetching, bail out
    if (bodyCommitted) {
      if (backfillTimer) clearTimeout(backfillTimer);
      return;
    }
    // Primary got a response — cancel backfill timer
    if (backfillTimer) clearTimeout(backfillTimer);

    // If model failed to load (e.g. too large), unload others and retry
    if (!response.ok) {
      const errorText = await response.text();
      if (isModelLoadFailure(response.status, errorText)) {
        console.log(`[chat/completions] Model load failure for ${requestedModel}, attempting to free memory`);
        const unloaded = await unloadOtherModels(requestedModel);
        if (unloaded) {
          response = await doFetch(proxyBody);
          if (!response.ok) {
            const retryError = await response.text();
            // Check for template error on retry
            if (isTemplateSanitizable(retryError) && proxyBody.messages) {
              const sanitizedBody = { ...proxyBody, messages: sanitizeMessages(proxyBody.messages) };
              activeBody = sanitizedBody;
              response = await doFetch(sanitizedBody);
            } else {
              console.error(`[chat/completions] Still failing after unload for ${requestedModel}: ${retryError}`);
              addLog('chat', `Chat completion failed for model ${requestedModel}: ${retryError}`);
              logLlm({
                endpoint: 'chat/completions', model: requestedModel, stream: isStreaming,
                status: response.status, duration: Date.now() - startTime,
                promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
                messages: req.body.messages || null, prompt: null, response: null, error: retryError
              });
              sendErrorIfPossible(response.status, retryError);
              return;
            }
          }
        } else {
          // Couldn't unload, return original error
          console.error(`[chat/completions] Error ${response.status} for model ${requestedModel}: ${errorText}`);
          addLog('chat', `Chat completion failed for model ${requestedModel}: ${errorText}`);
          logLlm({
            endpoint: 'chat/completions', model: requestedModel, stream: isStreaming,
            status: response.status, duration: Date.now() - startTime,
            promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
            messages: req.body.messages || null, prompt: null, response: null, error: errorText
          });
          sendErrorIfPossible(response.status, errorText);
          return;
        }
      } else if (isTemplateSanitizable(errorText) && proxyBody.messages) {
        // Template rejects the message format, retry with sanitized messages
        console.log(`[chat/completions] Template error, retrying with sanitized messages`);
        const sanitizedBody = { ...proxyBody, messages: sanitizeMessages(proxyBody.messages) };
        activeBody = sanitizedBody;
        response = await doFetch(sanitizedBody);
      } else {
        console.error(`[chat/completions] Error ${response.status} for model ${requestedModel}: ${errorText}`);
        addLog('chat', `Chat completion failed for model ${requestedModel}: ${errorText}`);
        logLlm({
          endpoint: 'chat/completions', model: requestedModel, stream: isStreaming,
          status: response.status, duration: Date.now() - startTime,
          promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
          messages: req.body.messages || null, prompt: null, response: null, error: errorText
        });
        sendErrorIfPossible(response.status, errorText);
        return;
      }
    }

    if (!response.ok) {
      const error = await response.text();
      console.error(`[chat/completions] Error ${response.status} for model ${requestedModel}: ${error}`);
      addLog('chat', `Chat completion failed for model ${requestedModel}: ${error}`);
      logLlm({
        endpoint: 'chat/completions', model: requestedModel, stream: isStreaming,
        status: response.status, duration: Date.now() - startTime,
        promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
        messages: req.body.messages || null, prompt: null, response: null, error
      });
      sendErrorIfPossible(response.status, error);
      return;
    }

    // Final commit check before streaming the real body
    if (bodyCommitted) return;
    bodyCommitted = true;

    if (isStreaming) {
      // Stream the response and track tokens. If keepalive already flushed SSE
      // headers, skip the setHeader calls (they'd throw on already-sent headers).
      if (!sseKeepaliveActive) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
      }

      // SSE keepalive: the streamingKeepaliveTicker started right after
      // queue-acquire (see above) is already covering the doFetch wait
      // AND will continue covering this streaming read loop. We share
      // its `lastChunkAt` clock — each chunk we read below updates it
      // so we only emit `: processing` comments during silent gaps.

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const outputGuard = createChatCompletionStreamGuard();
      let completionTokens = 0;
      let promptTokens = 0;
      let model = req.body.model || 'unknown';
      let responseText = '';
      let serverTimings = null;
      let firstContentMarked = false;
      let terminalSeen = false;
      let upstreamError = false;
      let terminalTail = '';

      const processStream = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            lastChunkAt = Date.now();

            const chunk = decoder.decode(value, { stream: true });
            const terminalText = terminalTail + chunk;
            terminalSeen ||= /(?:^|\n)data: \[DONE\]\r?\n/.test(terminalText);
            terminalTail = terminalText.slice(-32);

            // Normalize model field in streaming chunks: replace llama-server's
            // reported model (which may be a different loaded model) with what was requested
            let outputChunk = chunk;
            const lines = chunk.split('\n');
            const rewrittenLines = [];
            let needsRewrite = false;
            for (const line of lines) {
              if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                try {
                  const data = JSON.parse(line.slice(6));
                  if (data.error) upstreamError = true;
                  const delta = data.choices?.[0]?.delta;
                  if (delta) {
                    // Extract any field that carries model output. Qwen 3.6's
                    // thinking-mode streaming uses fields beyond OpenAI's
                    // canonical `content` — we've seen `reasoning_content`,
                    // `reasoning`, `thinking`, `text`. Without this the stall
                    // watchdog sees 0 tokens for the request and tears down
                    // an in-progress generation after stallMs (default 10
                    // min) because updateActiveRequest was never called.
                    const text = delta.content || delta.reasoning_content ||
                                 delta.reasoning || delta.thinking ||
                                 delta.text || '';
                    if (text) {
                      if (!firstContentMarked) { firstContentMarked = true; chatTiming.mark('first_content'); }
                      completionTokens++;
                      responseText += text;
                      updateActiveRequest(activeReqId, text);
                    } else if (Object.keys(delta).length > 0) {
                      // Delta exists with non-text payload (tool_calls, role,
                      // or some other thinking-mode shape). Still progress —
                      // refresh lastActivityAt so the stall watchdog doesn't
                      // mistake "no text field matched" for "model is wedged".
                      updateActiveRequest(activeReqId, '');
                    }
                  }
                  if (data.usage) {
                    promptTokens = data.usage.prompt_tokens || promptTokens;
                    completionTokens = data.usage.completion_tokens || completionTokens;
                  }
                  if (data.timings) {
                    serverTimings = data.timings;
                  }
                  // Normalize the model field to match the requested model
                  if (data.model && data.model !== requestedModel && requestedModel !== 'default') {
                    data.model = requestedModel;
                    needsRewrite = true;
                  }
                  if (needsRewrite) {
                    rewrittenLines.push('data: ' + JSON.stringify(data));
                  } else {
                    rewrittenLines.push(line);
                  }
                } catch (e) {
                  // Skip parse errors, pass line through unchanged
                  rewrittenLines.push(line);
                }
              } else {
                rewrittenLines.push(line);
              }
            }
            if (needsRewrite) {
              outputChunk = rewrittenLines.join('\n');
            }
            writeGuardedCompletionFragments(res, outputGuard.push(outputChunk));
            // A corrupt child generates to the token limit regardless, so close the
            // upstream connection rather than paying another 300 seconds for garbage.
            //
            // Cancel the body reader specifically; do NOT abort the request-wide
            // controller here. That controller is also aborted by cleanupActive on the
            // response's finish/close event, and aborting it mid-loop threw an
            // AbortError straight through res.end() into this function's catch block,
            // skipping the corruption handling below — so the client saw the error but
            // the corrupt child was never evicted.
            if (outputGuard.corrupted) {
              try { await reader.cancel(); } catch { /* upstream already gone */ }
              break;
            }
          }
          const decoderTail = decoder.decode();
          if (decoderTail) writeGuardedCompletionFragments(res, outputGuard.push(decoderTail));
          writeGuardedCompletionFragments(res, outputGuard.finish());
          const outputCorrupted = outputGuard.corrupted;
          persistenceSuccess = terminalSeen && !upstreamError && !outputCorrupted && !res.destroyed;
          if (streamingKeepaliveTicker) {
            clearInterval(streamingKeepaliveTicker);
            streamingKeepaliveTicker = null;
          }
          res.end();

          // Record stats after stream completes
          // Prefer server-reported timings (accurate inference time) over wall-clock (includes queue wait)
          const wallDuration = Date.now() - startTime;
          if (outputCorrupted) {
            const corruption = outputGuard.corruptionError || QUESTION_MARK_ONLY_OUTPUT_ERROR;
            logLlm({
              endpoint: 'chat/completions', model, stream: true,
              status: corruption.status, duration: wallDuration,
              promptTokens, completionTokens, tokensPerSecond: 0,
              messages: req.body.messages || null, prompt: null, response: null,
              error: corruption.body.error.message,
            });
            endActiveRequest(activeReqId, { status: 'error' });
            void recycleCorruptModel(model, corruption.body.error.code);
            return;
          }
          const inferDuration = serverTimings
            ? (serverTimings.prompt_ms || 0) + (serverTimings.predicted_ms || 0)
            : wallDuration - totalQueueWait;
          const tokensPerSecond = serverTimings?.predicted_per_second
            || (inferDuration > 0 ? (completionTokens / (inferDuration / 1000)) : 0);
          if (serverTimings) {
            promptTokens = serverTimings.prompt_n || promptTokens;
            completionTokens = serverTimings.predicted_n || completionTokens;
          }
          recordTokenStats({
            promptTokens,
            completionTokens,
            tokensPerSecond,
            model,
            duration: inferDuration,
            ttftMs: serverTimings?.prompt_ms,
            promptTokensPerSecond: serverTimings?.prompt_per_second,
            measuredDecodeTps: serverTimings?.predicted_per_second,
            placement: chatPlacement,
            draftAccepted: serverTimings?.draft_n_accepted,
            draftTotal: serverTimings?.draft_n,
            queueWaitMs: totalQueueWait,
            priority: requestPolicy.priority,
            cachedTokens: firstFiniteMeasurement(serverTimings?.cache_n, serverTimings?.prompt_n_cached),
            cacheHitKind: diskRestored ? 'disk_restore' : (slotAssignment?.prepared ? 'prepared' : (slotAssignment?.hit ? 'affinity' : 'none')),
            routingOutcome: routing.offloadSuppressed ? 'offload-suppressed(local_only)' : 'local',
            workload,
          });
          logLlm({
            endpoint: 'chat/completions', model, stream: true,
            status: 200, duration: wallDuration, promptTokens, completionTokens,
            tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
            messages: req.body.messages || null, prompt: null,
            response: responseText, error: null,
            timingEvidence: finalizeChatTiming(chatTiming, {
              requestId: activeReqId,
              requestedModel: rawModel,
              resolvedModel: requestedModel,
              priority: requestPolicy.priority,
              routingPolicy: routing.offloadSuppressed ? 'offload-suppressed(local_only)' : 'local',
              timings: serverTimings,
              promptTokens,
              cachedTokens: serverTimings?.cache_n || serverTimings?.prompt_n_cached || 0,
              cacheHitKind: diskRestored ? 'disk_restore' : (slotAssignment?.prepared ? 'prepared' : (slotAssignment?.hit ? 'affinity' : 'none')),
              reloaded: diskRestored,
            }),
          });
          endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText });
        } catch (e) {
          if (streamingKeepaliveTicker) {
            clearInterval(streamingKeepaliveTicker);
            streamingKeepaliveTicker = null;
          }
          console.error('[proxy] Stream error:', e);
          const duration = Date.now() - startTime;
          logLlm({
            endpoint: 'chat/completions', model, stream: true,
            status: 500, duration, promptTokens, completionTokens,
            tokensPerSecond: 0,
            messages: req.body.messages || null, prompt: null,
            response: responseText || null, error: `Stream error: ${e.message}`
          });
          endActiveRequest(activeReqId, { status: 'error' });
          // Send an OpenAI-style structured error before closing so the
          // client SDK doesn't interpret the abrupt FIN as an
          // AbortError. Without this the @ai-sdk/openai-compatible SDK
          // (and opencode) reports a generic "This operation was
          // aborted" UnknownError, the worker exits with no useful
          // diagnostic, and the dispatched task ends without writing a
          // report. Match the envelope shape used elsewhere in this
          // handler (sendErrorIfPossible, catch-block 502 path).
          if (!res.writableEnded) {
            try {
              res.write(`data: ${JSON.stringify({ error: { message: `Stream error: ${e.message}`, type: 'stream_aborted', code: 500 } })}\n\n`);
              res.write('data: [DONE]\n\n');
            } catch {}
          }
          res.end();
        }
      };

      processStream();
    } else {
      // Non-streaming response. Heartbeat ticker was started at the top of
      // the handler (before doFetch) so it's been keeping the client socket
      // alive throughout this whole flow. We just read the body and clear it.
      const data = await response.json();
      clearInterval(nonStreamingHeartbeatTicker);
      nonStreamingHeartbeatTicker = null;

      const corruption = validateChatCompletionPayload(data);
      if (corruption) {
        const wallDuration = Date.now() - startTime;
        logLlm({
          endpoint: 'chat/completions', model: requestedModel,
          stream: false, status: corruption.status,
          duration: wallDuration,
          promptTokens: data.usage?.prompt_tokens || 0,
          completionTokens: data.usage?.completion_tokens || 0,
          tokensPerSecond: 0,
          messages: req.body.messages || null, prompt: null, response: null,
          error: corruption.body.error.message,
        });
        endActiveRequest(activeReqId, { status: 'error' });
        sendQuestionMarkOnlyOutputError(res, corruption);
        void recycleCorruptModel(requestedModel, corruption.body.error.code);
        return;
      }

      // Extract token stats — prefer server-reported timings (excludes queue wait)
      const wallDuration = Date.now() - startTime;
      const usage = data.usage || {};
      const timings = data.timings || {};
      const promptTokens = timings.prompt_n || usage.prompt_tokens || 0;
      const completionTokens = timings.predicted_n || usage.completion_tokens || 0;
      const inferDuration = timings.predicted_ms
        ? (timings.prompt_ms || 0) + timings.predicted_ms
        : wallDuration - totalQueueWait;
      const tokensPerSecond = timings.predicted_per_second
        || (inferDuration > 0 ? (completionTokens / (inferDuration / 1000)) : 0);

      recordTokenStats({
        promptTokens,
        completionTokens,
        tokensPerSecond,
        model: requestedModel,
        duration: inferDuration,
        ttftMs: timings.prompt_ms,
        promptTokensPerSecond: timings.prompt_per_second,
        measuredDecodeTps: timings.predicted_per_second,
        placement: chatPlacement,
        draftAccepted: timings.draft_n_accepted,
        draftTotal: timings.draft_n,
        queueWaitMs: totalQueueWait,
        priority: requestPolicy.priority,
        cachedTokens: firstFiniteMeasurement(
          usage.prompt_tokens_details?.cached_tokens,
          timings.cache_n,
          timings.prompt_n_cached,
        ),
        cacheHitKind: diskRestored ? 'disk_restore' : (slotAssignment?.prepared ? 'prepared' : (slotAssignment?.hit ? 'affinity' : 'none')),
        routingOutcome: routing.offloadSuppressed ? 'offload-suppressed(local_only)' : 'local',
        workload,
      });

      // The non-streaming path has no per-token stream to observe, so the
      // manager's first-content moment is the arrival of the complete body.
      if (completionTokens > 0) chatTiming.mark('first_content');
      const timingEvidence = finalizeChatTiming(chatTiming, {
        requestId: activeReqId,
        requestedModel: rawModel,
        resolvedModel: requestedModel,
        priority: requestPolicy.priority,
        routingPolicy: routing.offloadSuppressed ? 'offload-suppressed(local_only)' : 'local',
        timings: data.timings || null,
        promptTokens,
        cachedTokens: usage.prompt_tokens_details?.cached_tokens || timings.cache_n || timings.prompt_n_cached || 0,
        cacheHitKind: diskRestored ? 'disk_restore' : (slotAssignment?.prepared ? 'prepared' : (slotAssignment?.hit ? 'affinity' : 'none')),
        reloaded: diskRestored,
      });

      logLlm({
        endpoint: 'chat/completions', model: requestedModel,
        stream: false, status: 200, duration: wallDuration, promptTokens, completionTokens,
        tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
        messages: req.body.messages || null, prompt: null,
        response: data.choices?.[0]?.message?.content || data.choices?.[0]?.message?.reasoning_content || data.choices?.[0]?.message?.reasoning || null, error: null,
        timingEvidence,
      });

      // Normalize model field: return what was requested, not what llama-server reports
      // (llama-server returns the currently-loaded model name which may differ during model switches)
      if (data.model && requestedModel !== 'default') {
        data.model = requestedModel;
      }
      if (mediaMetadata) {
        data.metadata = { ...data.metadata, llama_manager_media: mediaMetadata };
      }

      // Add our tracking info to response (with compute/warning derivation)
      data._llama_manager = enrichLlamaManagerMeta(
        {
          duration: wallDuration,
          tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
          backend: 'local',
          requestedModel: rawModel,
          resolvedModel: requestedModel,
          priority: requestPolicy.priority,
          queueWaitMs: totalQueueWait,
          routing: requestPolicy.routing,
          routingOutcome: routing.offloadSuppressed ? 'offload-suppressed(local_only)' : 'local',
          cache: {
            hitKind: diskRestored ? 'disk_restore' : (slotAssignment?.prepared ? 'prepared' : (slotAssignment?.hit ? 'affinity' : 'none')),
            reusedPrefixTokens: usage.prompt_tokens_details?.cached_tokens || timings.cache_n || timings.prompt_n_cached || 0,
            affinity: !!slotAssignment?.hit,
          },
          contextCacheContract: 1,
          timingEvidence,
        },
        { completionTokens }
      );

      persistenceSuccess = !res.destroyed;
      endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText: data.choices?.[0]?.message?.content || '' });
      // Headers were already flushed for the heartbeat; write the JSON body
      // and end manually instead of res.json() (which would try to set
      // Content-Type a second time).
      if (!res.writableEnded) {
        res.write(JSON.stringify(data));
        res.end();
      }
    }
  } catch (error) {
    if (backfillTimer) clearTimeout(backfillTimer);
    if (nonStreamingHeartbeatTicker) {
      clearInterval(nonStreamingHeartbeatTicker);
      nonStreamingHeartbeatTicker = null;
    }
    // Always finalize the activeRequest so it doesn't leak in the backfill
    // scan loop forever. (Pre-fix: an SSE-keepalive-active request that
    // errored would skip endActiveRequest because res.headersSent was true.)
    if (activeRequests.has(activeReqId)) {
      endActiveRequest(activeReqId, { status: 'error' });
    }
    if (error.retryErrors) retryInfo = { retries: error.retries, retryErrors: error.retryErrors };
    logLlm({
      endpoint: 'chat/completions', model: requestedModel, stream: isStreaming,
      status: 502, duration: Date.now() - startTime,
      promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
      messages: req.body.messages || null, prompt: null,
      response: null, error: error.message
    });
    // If body already committed (real streaming started, or backfill won), just close.
    // Otherwise send the 502 (handling SSE-keepalive-active path via sendErrorIfPossible).
    if (bodyCommitted) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (sseKeepaliveActive) {
      bodyCommitted = true;
      // OpenAI-compatible streaming error envelope: {error: {message, type, code}}
      // — see sendErrorIfPossible() for the rationale. Custom `event: error`
      // frames are silently dropped by the @ai-sdk/openai-compatible SDK; a
      // {status:N,error:"string"} data payload fails its Zod schema.
      res.write(`data: ${JSON.stringify({ error: { message: error.message, type: 'upstream_unreachable', code: 502 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } else if (!res.headersSent) {
      res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
    } else if (!res.writableEnded) {
      // Non-streaming heartbeat already flushed headers but no body yet.
      // Write the error as a JSON object — the leading heartbeat newlines
      // are valid whitespace before a JSON value.
      res.write(JSON.stringify({ error: 'Failed to reach llama server', details: error.message }));
      res.end();
    }
  }
}
app.post('/api/v1/chat/completions', handleChatCompletions);
app.post('/v1/chat/completions', handleChatCompletions);

// OpenAI-compatible completions (legacy endpoint)
/**
 * Proxy a legacy OpenAI text completion request to the selected backend.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after streaming begins or the response is sent.
 */
async function handleCompletions(req, res) {
  const startTime = Date.now();
  const workload = requestWorkload(req);
  let requestPolicy;
  try { requestPolicy = managerRequestPolicy(req.body, req.headers); }
  catch (error) { return res.status(400).json({ error: { message: error.message, code: 'invalid_manager_policy' } }); }
  req.body = stripManagerRequestFields(req.body);
  const smart = await smartRouting(req, res, 'completions');
  // Resolve default-big/default-small aliases and forward the resolved name downstream.
  const rawModel = req.body.model || 'unknown';
  const { requestedModel, aliasRouting } = resolveRequestModel(rawModel, smart);
  if (req.body.model && req.body.model !== requestedModel) req.body.model = requestedModel;
  const isStreaming = req.body.stream === true;

  // Activate/deactivate exclusive ds4 to follow the default-model target (see chat handler).
  // Did another manager already offload this to us? That changes what we are
  // willing to pay locally, and bounds how far it may travel onward.
  const inboundRelay = readRelayState(req.headers);
  const ds4Activation = await ensureDs4ForModel(rawModel, requestedModel, {
    requestPriority: requestPolicy.priority,
    relay: inboundRelay,
  });
  if (ds4Activation && !ds4Activation.ok) {
    return res.status(ds4Activation.status || 503).json({ error: { message: ds4Activation.error, type: 'server_error' } });
  }

  // Hold mid-swap traffic until any ds4 engine swap settles (see chat/completions).
  await exclusiveSwapsSettled();

  // ── ds4 engine active (EXCLUSIVE mode) ───────────────────────────────────────
  // ds4 model → local ds4-server; other model → remote offload (never local beside
  // ds4's 81GB); no viable backend → clean 503. Never fall through to a stopped llama.
  let routing;
  const exclusive = activeExclusive();
  if (exclusive) {
    const decision = ds4RequestTarget({
      requestedModel,
      ds4ModelIds: exclusive.modelIds(),
      exactIds: exclusive.exactIds,
      hasViableRemote: !!findFastestAvailableBackend(requestedModel, 'completions', aliasRouting),
      // A llama server admitted beside the exclusive engine serves its own models locally.
      llamaRunning: !!llamaProcess,
    });
    if (decision.target === 'local-ds4') {
      if (!exclusive.servesCompletions) {
        return res.status(501).json({
          error: {
            message: `the legacy completions API is unsupported by ${exclusive.label}; use /v1/chat/completions`,
            type: 'not_supported_error',
            code: 'COMPLETIONS_UNSUPPORTED',
          },
        });
      }
      const unavailable = await exclusiveUnavailableBody(exclusive);
      if (unavailable) return res.status(503).json(unavailable);
      return serveDs4WithSwapRecovery(req, res, { requestedModel, isStreaming, startTime, engine: exclusive, proxy: proxyCompletionsToDs4 });
    }
    if (decision.target === 'local-llama') {
      routing = resolveBackend(requestedModel, 'completions', req.body, { localOnly: requestPolicy.localOnly, aliasRouting });
    } else if (requestPolicy.localOnly) {
      contextRoutingStats.offloadSuppressedLocalOnly++;
      contextRoutingStats.localOnlyRejected++;
      return res.status(503).json({ error: { message: `local_only request is unavailable while ${exclusive.label} owns a different local model`, code: 'LOCAL_ONLY_UNAVAILABLE' } });
    } else if (decision.target === 'reject') {
      return res.status(503).json(ds4Exclusive503Body(requestedModel, exclusive.displayName(), exclusive.label));
    } else {
      const backend = findFastestAvailableBackend(requestedModel, 'completions', aliasRouting);
      routing = buildRemoteRouting(backend, remoteTargetModel(backend, aliasRouting), 'completions');
      console.log(`[completions] ${exclusive.type} exclusive: offloading non-${exclusive.type} model '${requestedModel}' to ${backend.name}`);
    }
  } else {
    // Route to remote backend if applicable
    routing = resolveBackend(requestedModel, 'completions', req.body, { localOnly: requestPolicy.localOnly, aliasRouting });
  }
  if (routing.blocked) return sendBlockedResidency(res, routing);
  if (routing.suppressionReason === 'explicit_remote_backend') {
    contextRoutingStats.localOnlyRejected++;
    return res.status(409).json({ error: { message: 'local_only conflicts with an explicit remote backend prefix', code: 'LOCAL_ONLY_REMOTE_CONFLICT' } });
  }
  if (routing.remote) {
    req._backend = routing.backend.id;
    const remoteBody = { ...req.body, model: routing.targetModel };
    try {
      const { response, backend } = await fetchRemoteBackend(routing.backend, routing.targetUrl, {
        method: 'POST', headers: { ...routing.headers }, body: JSON.stringify(remoteBody)
      }, { label: 'completions', model: routing.targetModel });

      if (!response.ok) {
        const error = await response.text();
        addLlmLog({ endpoint: 'completions', model: requestedModel, stream: isStreaming, status: response.status, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: null, prompt: req.body.prompt || null, response: null, error, backend: backend.id, requestBody: req.body });
        return res.status(response.status).send(error);
      }
      if (isStreaming) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let tokens = 0, responseText = '';
        const processStream = async () => {
          try {
            while (true) { const { done, value } = await reader.read(); if (done) break; const chunk = decoder.decode(value); res.write(chunk); const lines = chunk.split('\n'); for (const line of lines) { if (line.startsWith('data: ') && line !== 'data: [DONE]') { try { const data = JSON.parse(line.slice(6)); if (data.choices?.[0]?.text) responseText += data.choices[0].text; } catch { /* skip */ } } } tokens++; }
            res.end();
            const duration = Date.now() - startTime;
            const tokensPerSecond = duration > 0 ? tokens / (duration / 1000) : 0;
            recordTokenStats({ promptTokens: 0, completionTokens: tokens, tokensPerSecond, model: requestedModel, duration, backend: backend.name, workload });
            updateBackendTokenStats(backend.id, 0, tokens, duration, backend);
            addLlmLog({ endpoint: 'completions', model: requestedModel, stream: true, status: 200, duration, promptTokens: 0, completionTokens: tokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages: null, prompt: req.body.prompt || null, response: responseText, error: null, backend: backend.id, requestBody: req.body });
          } catch { res.end(); }
        };
        processStream();
      } else {
        const data = await response.json();
        const duration = Date.now() - startTime;
        const usage = data.usage || {};
        const promptTokens = usage.prompt_tokens || 0;
        const completionTokens = usage.completion_tokens || 0;
        const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
        recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: requestedModel, duration, backend: backend.name, workload });
        updateBackendTokenStats(backend.id, promptTokens, completionTokens, duration, backend);
        addLlmLog({ endpoint: 'completions', model: requestedModel, stream: false, status: 200, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages: null, prompt: req.body.prompt || null, response: data.choices?.[0]?.text || null, error: null, backend: backend.id, requestBody: req.body });
        if (data.model) data.model = requestedModel;
        res.json(data);
      }
    } catch (error) {
      addLlmLog({ endpoint: 'completions', model: requestedModel, stream: isStreaming, status: 502, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: null, prompt: req.body.prompt || null, response: null, error: error.message, backend: routing.backend.id, requestBody: req.body });
      res.status(502).json({ error: `Failed to reach remote backend ${routing.backend.name}`, details: error.message });
    }
    return;
  }

  // Hold a local queue slot for the lifetime of the response (released on res close/finish)
  let completionsQueueWait = 0;
  try {
    const slot = await acquireLocalSlot(req, res, {
      model: requestedModel, endpoint: 'completions', activeReqId: null, priority: requestPolicy.priority
    });
    completionsQueueWait = slot.queueWait;
  } catch (err) {
    if (!res.headersSent) return res.status(503).json({ error: 'Request cancelled while queued', details: err.message });
    if (!res.writableEnded) res.end();
    return;
  }

  try {
    await ensureModelServed(requestedModel);
    const { response, retries: fetchRetries, retryErrors: fetchRetryErrors, restarted: fetchRestarted, placement } = await fetchWithRetry(`http://localhost:${LLAMA_PORT}/v1/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    }, { label: 'completions', model: req.body.model });
    req._retryInfo = { retries: fetchRetries, retryErrors: fetchRetryErrors, restarted: fetchRestarted };
    const retryFields = { retries: fetchRetries, retryErrors: fetchRetryErrors, requestBody: req.body };

    if (!response.ok) {
      const error = await response.text();
      addLlmLog({
        endpoint: 'completions', model: requestedModel, stream: isStreaming,
        status: response.status, duration: Date.now() - startTime,
        promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
        messages: null, prompt: req.body.prompt || null, response: null, error,
        ...retryFields
      });
      return res.status(response.status).send(error);
    }

    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let tokens = 0;
      let responseText = '';
      let completionsServerTimings = null;

      const processStream = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = decoder.decode(value);
            res.write(chunk);

            const lines = chunk.split('\n');
            for (const line of lines) {
              if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                try {
                  const data = JSON.parse(line.slice(6));
                  if (data.choices?.[0]?.text) {
                    responseText += data.choices[0].text;
                  }
                  if (data.timings) completionsServerTimings = data.timings;
                } catch (e) { /* skip */ }
              }
            }
            tokens++;
          }
          res.end();

          const wallDuration = Date.now() - startTime;
          const inferDuration = completionsServerTimings
            ? (completionsServerTimings.prompt_ms || 0) + (completionsServerTimings.predicted_ms || 0)
            : wallDuration - (completionsQueueWait || 0);
          const tokensPerSecond = completionsServerTimings?.predicted_per_second
            || (inferDuration > 0 ? (tokens / (inferDuration / 1000)) : 0);
          recordTokenStats({
            promptTokens: completionsServerTimings?.prompt_n || 0,
            completionTokens: completionsServerTimings?.predicted_n || tokens,
            tokensPerSecond,
            model: requestedModel,
            duration: inferDuration,
            ttftMs: completionsServerTimings?.prompt_ms,
            promptTokensPerSecond: completionsServerTimings?.prompt_per_second,
            measuredDecodeTps: completionsServerTimings?.predicted_per_second,
            placement,
            draftAccepted: completionsServerTimings?.draft_n_accepted,
            draftTotal: completionsServerTimings?.draft_n,
            cachedTokens: firstFiniteMeasurement(
              completionsServerTimings?.cache_n,
              completionsServerTimings?.prompt_n_cached,
            ),
            workload,
          });
          addLlmLog({
            endpoint: 'completions', model: requestedModel, stream: true,
            status: 200, duration: wallDuration, promptTokens: 0, completionTokens: tokens,
            tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
            messages: null, prompt: req.body.prompt || null,
            response: responseText, error: null, ...retryFields
          });
        } catch (e) {
          res.end();
        }
      };

      processStream();
    } else {
      const data = await response.json();
      const wallDuration = Date.now() - startTime;
      const usage = data.usage || {};
      const timings = data.timings || {};
      const promptTokens = timings.prompt_n || usage.prompt_tokens || 0;
      const completionTokens = timings.predicted_n || usage.completion_tokens || 0;
      const inferDuration = timings.predicted_ms
        ? (timings.prompt_ms || 0) + timings.predicted_ms
        : wallDuration - (completionsQueueWait || 0);
      const tokensPerSecond = timings.predicted_per_second
        || (inferDuration > 0 ? (completionTokens / (inferDuration / 1000)) : 0);

      recordTokenStats({
        promptTokens,
        completionTokens,
        tokensPerSecond,
        model: requestedModel,
        duration: inferDuration,
        ttftMs: timings.prompt_ms,
        promptTokensPerSecond: timings.prompt_per_second,
        measuredDecodeTps: timings.predicted_per_second,
        placement,
        draftAccepted: timings.draft_n_accepted,
        draftTotal: timings.draft_n,
        cachedTokens: firstFiniteMeasurement(
          usage.prompt_tokens_details?.cached_tokens,
          timings.cache_n,
          timings.prompt_n_cached,
        ),
        workload,
      });

      addLlmLog({
        endpoint: 'completions', model: requestedModel,
        stream: false, status: 200, duration: wallDuration, promptTokens, completionTokens,
        tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
        messages: null, prompt: req.body.prompt || null,
        response: data.choices?.[0]?.text || null, error: null, ...retryFields
      });

      // Normalize model field to match requested model
      if (data.model && requestedModel !== 'unknown') {
        data.model = requestedModel;
      }
      res.json(data);
    }
  } catch (error) {
    addLlmLog({
      endpoint: 'completions', model: requestedModel, stream: isStreaming,
      status: 502, duration: Date.now() - startTime,
      promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
      messages: null, prompt: req.body.prompt || null,
      response: null, error: error.message, requestBody: req.body,
      retries: error.retries || 0, retryErrors: error.retryErrors || []
    });
    res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
  }
}
app.post('/api/v1/completions', handleCompletions);
app.post('/v1/completions', handleCompletions);

// OpenAI-compatible embeddings endpoint (served by the dedicated embed server).
// Mounted at the versioned path and an unversioned alias.
/**
 * Proxy an OpenAI embeddings request to a remote or dedicated local backend.
 * Rejects a `type: 'smart'` alias outright — smart aliases route text generation
 * only, so there is no candidate to pick between for an embedding request.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after the embedding response is sent.
 */
async function handleEmbeddings(req, res) {
  if (config.aliases?.[req.body?.model]?.type === 'smart') {
    return res.status(400).json({ error: { message: 'smart aliases route text generation only; name a model for embeddings', type: 'invalid_request_error', code: 'smart_alias_not_supported' } });
  }
  const startedAt = Date.now();
  let requestPolicy;
  try { requestPolicy = managerRequestPolicy(req.body, req.headers); }
  catch (error) { return res.status(400).json({ error: { message: error.message, code: 'invalid_manager_policy' } }); }
  req.body = stripManagerRequestFields(req.body);
  // Resolve default-big/default-small aliases and forward the resolved name downstream.
  const { requestedModel, aliasRouting } = resolveRequestModel(req.body.model || 'default');
  if (req.body.model && req.body.model !== requestedModel) req.body.model = requestedModel;

  // Route to a remote backend if configured (e.g. an Ollama host).
  const routing = resolveBackend(requestedModel, 'embeddings', req.body, { localOnly: requestPolicy.localOnly, aliasRouting });
  if (routing.blocked) return sendBlockedResidency(res, routing);
  if (routing.suppressionReason === 'explicit_remote_backend') {
    contextRoutingStats.localOnlyRejected++;
    return res.status(409).json({ error: { message: 'local_only conflicts with an explicit remote backend prefix', code: 'LOCAL_ONLY_REMOTE_CONFLICT' } });
  }
  if (routing.remote) {
    req._backend = routing.backend.id;
    const remoteBody = { ...req.body, model: routing.targetModel };
    try {
      const { response } = await fetchRemoteBackend(routing.backend, routing.targetUrl, {
        method: 'POST', headers: { ...routing.headers }, body: JSON.stringify(remoteBody)
      }, { label: 'embeddings', model: routing.targetModel });
      const text = await response.text();
      let usage = null; try { usage = JSON.parse(text).usage; } catch { /* ignore */ }
      addLlmLog(buildEmbedLogEntry({
        reqBody: req.body, usage, status: response.status, durationMs: Date.now() - startedAt,
        backend: routing.backend.id, error: response.ok ? null : text.slice(0, 500)
      }));
      if (response.ok) {
        recordTokenStats({ model: requestedModel, backend: routing.backend.id,
          promptTokens: usage?.prompt_tokens ?? estimateEmbedTokens(req.body.input),
          completionTokens: 0, duration: Date.now() - startedAt });
      }
      res.status(response.status).type('application/json').send(text);
    } catch (error) {
      addLlmLog(buildEmbedLogEntry({ reqBody: req.body, usage: null, status: 502,
        durationMs: Date.now() - startedAt, backend: routing.backend.id, error: error.message }));
      res.status(502).json({ error: `Failed to reach remote backend ${routing.backend.name}`, details: error.message });
    }
    return;
  }

  // Local path → dedicated embed server (EMBED_PORT), NOT the chat router.
  const ec = resolveEmbedConfig(config, RUNTIME_ENV);
  try {
    const response = await fetch(embedTargetUrl(ec.port), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req.body)
    });
    const text = await response.text();
    let usage = null; try { usage = JSON.parse(text).usage; } catch { /* ignore */ }
    addLlmLog(buildEmbedLogEntry({
      reqBody: req.body, usage, status: response.status, durationMs: Date.now() - startedAt,
      backend: 'local', error: response.ok ? null : text.slice(0, 500)
    }));
    if (response.ok) {
      recordTokenStats({ model: requestedModel, backend: 'local',
        promptTokens: usage?.prompt_tokens ?? estimateEmbedTokens(req.body.input),
        completionTokens: 0, duration: Date.now() - startedAt });
    }
    res.status(response.status).type('application/json').send(text);
  } catch (error) {
    addLlmLog(buildEmbedLogEntry({ reqBody: req.body, usage: null, status: 502,
      durationMs: Date.now() - startedAt, backend: 'local', error: error.message }));
    res.status(502).json({ error: 'Failed to reach embedding server', details: error.message,
      hint: ec.runnable ? undefined : 'No embedding model selected. Download/select one in the UI or run install.sh.' });
  }
}
app.post('/api/v1/embeddings', handleEmbeddings);
app.post('/v1/embeddings', handleEmbeddings);
app.post('/api/embeddings', handleEmbeddings); // unversioned convenience alias

// Health of the dedicated embed server (mirrors /api/v1/health).
app.get('/api/v1/embed/health', async (req, res) => {
  const h = await getEmbedHealth();
  const code = h.status === 'ok' || h.status === 'disabled' ? 200 : 503;
  res.status(code).json(h);
});

// Get/set the dedicated embedding model. Setting it persists config + restarts the embed server.
app.get('/api/embed/model', (req, res) => {
  const ec = resolveEmbedConfig(config, RUNTIME_ENV);
  res.json({ enabled: ec.enabled, model: ec.model, port: ec.port, dimension: config.embed?.dimension || null });
});
app.post('/api/embed/model', async (req, res) => {
  const { model, enabled } = req.body || {};
  config.embed = config.embed || {};
  if (model !== undefined) config.embed.model = model;
  if (enabled !== undefined) config.embed.enabled = Boolean(enabled);
  if (config.embed.port === undefined) config.embed.port = Number(EMBED_PORT);
  saveConfig(config);
  restartEmbedServer().catch(err => console.error('[embed] restart after model change failed:', err));
  res.json({ success: true, embed: config.embed });
});

// OpenAI-compatible single model retrieval
/**
 * Retrieve one OpenAI-compatible model descriptor from llama.cpp.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after the model response is sent.
 */
async function handleModel(req, res) {
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/models`);
    if (!response.ok) {
      throw new Error(`llama.cpp returned ${response.status}`);
    }
    const llamaModels = await response.json();
    const aliases = config.modelAliases || {};
    const modelId = req.params.model;

    const m = (llamaModels.data || []).find(m => m.id === modelId);
    if (!m) {
      return res.status(404).json({ error: { message: `Model '${modelId}' not found`, type: 'invalid_request_error', code: 'model_not_found' } });
    }

    const args = m.status?.args || [];
    const ctxIndex = args.indexOf('--ctx-size');
    const n_ctx = ctxIndex >= 0 ? parseInt(args[ctxIndex + 1]) : null;

    res.json({
      id: m.id,
      object: 'model',
      created: m.created || Math.floor(Date.now() / 1000),
      owned_by: m.owned_by || 'llamacpp',
      meta: m.meta || null,
      n_ctx: n_ctx || config.contextSize || null,
      displayName: m.id,
      status: m.status?.value || 'unknown',
      alias: aliases[m.id] || null,
      context_management: contextCapabilities('llama', {
        slotCacheEnabled: slotCacheCfg().enabled,
        slotOperationsSupported: rememberModelSlotCapability(m),
      }),
    });
  } catch (error) {
    console.error('[v1/models/:model] Error:', error.message);
    res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
  }
}
app.get('/api/v1/models/:model', handleModel);
app.get('/v1/models/:model', handleModel);

// OpenAI Responses API (proxied to llama.cpp)
/**
 * Execute background work through the existing Responses HTTP path.
 *
 * Streaming SSE is parsed into complete event objects for bounded retention;
 * the terminal event's whole Response becomes the pollable final result.
 *
 * @param {Object} input Private retained execution inputs.
 * @param {Record<string, unknown>} input.body Responses request without background.
 * @param {Record<string, string>} input.headers Retained authorization and policy headers.
 * @param {AbortSignal} input.signal Registry-owned cancellation signal.
 * @param {(event:Object)=>boolean} input.publish Retained event publisher.
 * @returns {Promise<{status:number,body:unknown}>} HTTP status and final Response or diagnostic.
 */
async function executeBackgroundResponse({ body, headers, signal, publish }) {
  const response = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
    // A background job is a WHOLE generation, and undici's default headersTimeout is
    // 300s. Without this dispatcher any job that runs longer dies as a bare "fetch
    // failed" that surfaces as a 502 — and it is the long jobs, the only reason to use
    // the background path at all, that are guaranteed to hit it. A duo chain measures
    // ~318s end to end, so it failed here every time. Same dispatcher the duo chain and
    // the router proxy already use.
    dispatcher: llamaDispatcher,
  });
  if (!body.stream || !response.ok) {
    const text = await response.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch { /* preserve bounded plain-text diagnostics */ }
    return { status: response.status, body: parsed };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let finalResponse = null;
  const consume = block => {
    for (const line of block.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let event;
      try { event = JSON.parse(payload); } catch { continue; }
      if (event?.response && ['response.completed', 'response.failed', 'response.cancelled', 'response.incomplete'].includes(event.type)) {
        finalResponse = event.response;
      }
      if (publish(event) === false) return false;
    }
    return true;
  };
  while (true) {
    const { done, value } = await reader.read();
    pending += decoder.decode(value || new Uint8Array(), { stream: !done }).replace(/\r\n/g, '\n');
    let boundary;
    while ((boundary = pending.indexOf('\n\n')) >= 0) {
      const block = pending.slice(0, boundary);
      pending = pending.slice(boundary + 2);
      if (!consume(block)) await reader.cancel('event capacity exceeded');
    }
    if (done) break;
  }
  if (pending.trim()) consume(pending);
  return { status: response.status, body: finalResponse };
}

const inferenceJobs = new InferenceJobStore({ execute: executeBackgroundResponse });

/**
 * Write a retained Responses event iterator as OpenAI-compatible SSE.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @param {(signal:AbortSignal)=>AsyncIterable<Object>} iterator Event iterator factory.
 * @returns {Promise<void>} Resolves after terminal state or disconnect.
 */
async function sendBackgroundResponseEvents(req, res, iterator) {
  const controller = new AbortController();
  const abort = () => controller.abort('client_disconnect');
  req.once('aborted', abort);
  res.once('close', abort);
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  try {
    for await (const event of iterator(controller.signal)) {
      if (controller.signal.aborted || res.writableEnded) break;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
  } finally {
    req.off('aborted', abort);
    res.off('close', abort);
    if (!res.writableEnded) res.end();
  }
}

/**
 * Send the stable OpenAI error envelope used by background Response routes.
 * @param {import('express').Response} res Express response.
 * @param {Error & {statusCode?:number,code?:string}} error Failure to serialize.
 * @param {string} [fallback] Fallback message.
 * @returns {import('express').Response} Sent response.
 */
function sendBackgroundResponseError(res, error, fallback = 'background Response request failed') {
  const status = error?.statusCode || 400;
  return res.status(status).json({
    error: {
      message: String(error?.message || fallback).slice(0, 1000),
      type: status === 429 ? 'capacity_error' : 'invalid_request_error',
      code: error?.code || 'INVALID_REQUEST',
    },
  });
}

/**
 * Forward a Responses request to DS4 while registering it for swap/eviction drain.
 *
 * The proxy preserves the OpenAI JSON or SSE body, records local DS4 activity,
 * and deliberately throws uncommitted transport failures so
 * `serveDs4WithSwapRecovery` can retry work interrupted by an engine swap.
 *
 * @param {import('express').Request} req Express request carrying the stripped upstream body.
 * @param {import('express').Response} res Express response.
 * @param {{requestedModel:string,isStreaming:boolean,startTime:number,priority:string,routing:string}} ctx Routing context.
 * @returns {Promise<void>} Resolves after the complete JSON or SSE response is delivered.
 */
async function proxyResponsesToDs4(req, res, {
  requestedModel,
  isStreaming,
  startTime,
  priority = 'interactive',
  routing = 'auto',
  engine = EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4],
}) {
  const url = ds4TargetUrl(engine.port(), '/v1/responses');
  const messages = req.body.input
    ? (Array.isArray(req.body.input) ? req.body.input : [{ role: 'user', content: req.body.input }])
    : null;
  const activeReqId = startActiveRequest({
    model: requestedModel,
    endpoint: 'responses',
    messages,
    backend: engine.type,
    priority,
    routing,
    relayRequestId: readRelayRequestId(req.headers),
  });
  const controller = activeRequests.get(activeReqId)?.abortController;
  const abort = () => { try { controller?.abort('client_disconnect'); } catch { /* best effort */ } };
  res.once('close', abort);

  // See proxyChatToDs4 above: ds4Queue serializes the single generation slot.
  let ds4Slot;
  try {
    ds4Slot = await acquireDs4Slot(res, { model: requestedModel, endpoint: 'responses', activeReqId, priority, signal: controller?.signal });
  } catch (err) {
    endActiveRequest(activeReqId, { status: 'error' });
    res.off('close', abort);
    throw err;
  }

  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body),
      signal: controller?.signal,
    });
    if (!upstream.ok) {
      const error = await upstream.text().catch(() => '');
      addLlmLog({ endpoint: 'responses', model: requestedModel, stream: isStreaming, status: upstream.status, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages, prompt: null, response: null, error, backend: engine.type, requestBody: req.body });
      endActiveRequest(activeReqId, { status: 'error' });
      return res.status(upstream.status).send(error);
    }

    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      const reader = upstream.body.getReader(); const sse = createSseLineSplitter();
      const decoder = new TextDecoder();
      let completionTokens = 0;
      let promptTokens = 0;
      let responseText = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        res.write(chunk);
        for (const line of sse.push(chunk)) {
          if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
          try {
            const event = JSON.parse(line.slice(6));
            // Count reasoning-summary deltas as progress too — ds4 reports its
            // THINKING phase as its own event type, never folded into
            // output_text.delta. See ds4ResponsesEventText's JSDoc.
            const text = ds4ResponsesEventText(event);
            if (text) {
              responseText += text;
              updateActiveRequest(activeReqId, text);
            }
            const usage = event.usage || event.response?.usage;
            if (usage) {
              promptTokens = usage.input_tokens || usage.prompt_tokens || promptTokens;
              completionTokens = usage.output_tokens || usage.completion_tokens || completionTokens;
            }
          } catch { /* non-JSON keepalive */ }
        }
      }
      const tail = decoder.decode();
      if (tail) res.write(tail);
      res.end();
      const duration = Date.now() - startTime;
      const tokensPerSecond = duration > 0 ? completionTokens / (duration / 1000) : 0;
      recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: requestedModel, duration, backend: engine.type });
      addLlmLog({ endpoint: 'responses', model: requestedModel, stream: true, status: 200, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages, prompt: null, response: responseText, error: null, backend: engine.type, requestBody: req.body });
      engine.markServed();
      endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText });
      return;
    }

    const data = await upstream.json();
    const duration = Date.now() - startTime;
    const usage = data.usage || {};
    const promptTokens = usage.input_tokens || usage.prompt_tokens || 0;
    const completionTokens = usage.output_tokens || usage.completion_tokens || 0;
    const tokensPerSecond = duration > 0 ? completionTokens / (duration / 1000) : 0;
    let responseText = '';
    for (const item of data.output || []) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        responseText = item.content.map(content => content.text || '').join('');
        break;
      }
    }
    recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: data.model || requestedModel, duration, backend: engine.type });
    addLlmLog({ endpoint: 'responses', model: data.model || requestedModel, stream: false, status: 200, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages, prompt: null, response: responseText, error: null, backend: engine.type, requestBody: req.body });
    data._llama_manager = enrichLlamaManagerMeta(
      { duration, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, backend: engine.type },
      { completionTokens },
    );
    engine.markServed();
    endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText });
    res.json(data);
  } catch (error) {
    endActiveRequest(activeReqId, { status: 'error' });
    addLlmLog({ endpoint: 'responses', model: requestedModel, stream: isStreaming, status: 502, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages, prompt: null, response: null, error: error.message, backend: engine.type, requestBody: req.body });
    if (!res.headersSent) throw error;
    if (isPrefillStalled(error) && !res.writableEnded) { try { res.write(prefillStalledSseFrame('responses', error.message)); } catch { /* client gone */ } }
    if (!res.writableEnded) res.end();
  } finally {
    res.off('close', abort);
    ds4Slot.release();
  }
}

/**
 * Proxy an OpenAI Responses API request to the selected backend.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after streaming begins or the response is sent.
 */
async function handleResponses(req, res) {
  try { assertResponsesPreparedContextAbsent(req.body); }
  catch (error) { return sendBackgroundResponseError(res, error); }
  if (req.body?.background === true) {
    try {
      const response = inferenceJobs.submit({
        scopeId: deriveCacheScope(req.headers).id,
        body: req.body,
        headers: req.headers,
      });
      const location = `/api/v1/responses/${encodeURIComponent(response.id)}`;
      res.setHeader('Location', location);
      if (req.body.stream === true) {
        return sendBackgroundResponseEvents(req, res, signal => inferenceJobs.follow(
          response.id,
          deriveCacheScope(req.headers).id,
          { signal },
        ));
      }
      return res.json(response);
    } catch (error) {
      return sendBackgroundResponseError(res, error);
    }
  }
  // Duo is a workflow across two resident models, not a model the router can serve, so it
  // must be intercepted before any of the single-model machinery below runs. Resolve
  // through the alias table first: `default-big` points at the chain, and checking the RAW
  // name would let that request fall through and 400 as an unknown model.
  //
  // This sits AFTER the background branch on purpose. A background request is queued
  // first and re-posted by the job runner with `background` stripped, so the chain runs on
  // that second pass and background/queued duo requests keep working unchanged.
  const smart = await smartRouting(req, res, 'responses');
  if (isDuoChainRequest(resolveRequestModel(req.body?.model, smart).requestedModel)) {
    return runDuoChainResponses(req, res);
  }
  const requestAbort = new AbortController();
  const abortRequest = () => requestAbort.abort('client_disconnect');
  req.once('aborted', abortRequest);
  res.once('close', abortRequest);
  const startTime = Date.now();
  const isStreaming = req.body.stream === true;
  const rawModel = req.body.model || 'default';
  let requestPolicy;
  try { requestPolicy = managerRequestPolicy(req.body, req.headers); }
  catch (error) { return res.status(400).json({ error: { message: error.message, code: 'invalid_manager_policy' } }); }
  req.body = stripManagerRequestFields(req.body);
  const { requestedModel, aliasRouting } = resolveRequestModel(rawModel, smart);
  if (req.body.model && req.body.model !== requestedModel) req.body.model = requestedModel;

  console.log(`[responses] Request for model: ${requestedModel}`);

  const inboundRelay = readRelayState(req.headers);
  const ds4Activation = await ensureDs4ForModel(rawModel, requestedModel, {
    requestPriority: requestPolicy.priority,
    relay: inboundRelay,
  });
  if (ds4Activation && !ds4Activation.ok) {
    return res.status(ds4Activation.status || 503).json({ error: { message: ds4Activation.error, type: 'server_error' } });
  }
  await exclusiveSwapsSettled();

  // Inject reasoning_effort if configured
  const proxyBody = injectModelSamplingDefaults(injectReasoningEffort(req.body));

  // Match Chat Completions alias and exclusive-engine routing semantics while
  // preserving the Responses wire format on the selected backend.
  let routing;
  const exclusive = activeExclusive();
  if (exclusive) {
    const decision = ds4RequestTarget({
      requestedModel,
      ds4ModelIds: exclusive.modelIds(),
      exactIds: exclusive.exactIds,
      hasViableRemote: !!findFastestAvailableBackend(requestedModel, 'responses', aliasRouting),
      llamaRunning: !!llamaProcess,
    });
    if (decision.target === 'local-ds4') {
      const unavailable = await exclusiveUnavailableBody(exclusive);
      if (unavailable) return res.status(503).json(unavailable);
      req.body = proxyBody;
      return serveDs4WithSwapRecovery(req, res, {
        engine: exclusive,
        proxy: proxyResponsesToDs4,
        rawModel,
        requestedModel,
        isStreaming,
        startTime,
        priority: requestPolicy.priority,
        routing: requestPolicy.routing,
        relay: inboundRelay,
      });
    } else if (decision.target === 'local-llama') {
      routing = resolveBackend(requestedModel, 'responses', req.body, {
        localOnly: requestPolicy.localOnly,
        aliasRouting,
        inboundRelay,
      });
    } else if (requestPolicy.localOnly) {
      contextRoutingStats.offloadSuppressedLocalOnly++;
      contextRoutingStats.localOnlyRejected++;
      return res.status(503).json({
        error: {
          message: `Local-only request cannot be served while ${exclusive.label} exclusively owns the local engine`,
          type: 'local_backend_unavailable',
          code: 'LOCAL_ONLY_UNAVAILABLE',
        },
        _llama_manager: { routing: 'local_only', routing_outcome: 'rejected', offload_suppressed: true },
      });
    } else if (decision.target === 'reject') {
      return res.status(503).json(ds4Exclusive503Body(requestedModel, exclusive.displayName(), exclusive.label));
    } else {
      const backend = findFastestAvailableBackend(requestedModel, 'responses', aliasRouting);
      const remoteModel = remoteTargetModel(backend, aliasRouting);
      routing = buildRemoteRouting(backend, remoteModel, 'responses', inboundRelay);
    }
  } else {
    routing = resolveBackend(requestedModel, 'responses', req.body, {
      localOnly: requestPolicy.localOnly,
      aliasRouting,
      inboundRelay,
    });
  }
  if (routing.blocked) return sendBlockedResidency(res, routing);
  if (routing.suppressionReason === 'explicit_remote_backend') {
    contextRoutingStats.localOnlyRejected++;
    return res.status(409).json({ error: { message: 'local_only conflicts with an explicit remote backend prefix', code: 'LOCAL_ONLY_REMOTE_CONFLICT' } });
  }
  if (routing.remote) {
    req._backend = routing.backend.id;
    const remoteBody = { ...proxyBody, model: routing.targetModel };
    try {
      const { response, backend } = await fetchRemoteBackend(routing.backend, routing.targetUrl, {
        method: 'POST', headers: { ...routing.headers }, body: JSON.stringify(remoteBody)
      }, { label: 'responses', model: routing.targetModel, externalSignal: requestAbort.signal });
      if (!response.ok) {
        const error = await response.text();
        addLlmLog({ endpoint: 'responses', model: requestedModel, stream: isStreaming, status: response.status, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: null, prompt: null, response: null, error, backend: backend.id, requestBody: req.body });
        return res.status(response.status).send(error);
      }
      if (isStreaming) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let completionTokens = 0, promptTokens = 0, model = routing.targetModel, responseText = '';
        const processStream = async () => {
          try {
            while (true) { const { done, value } = await reader.read(); if (done) break; const chunk = decoder.decode(value); res.write(chunk); const lines = chunk.split('\n'); for (const line of lines) { if (line.startsWith('data: ') && line !== 'data: [DONE]') { try { const data = JSON.parse(line.slice(6)); if (data.type === 'response.output_text.delta' && data.delta) responseText += data.delta; if (data.usage) { promptTokens = data.usage.input_tokens || data.usage.prompt_tokens || promptTokens; completionTokens = data.usage.output_tokens || data.usage.completion_tokens || completionTokens; } if (data.model) model = data.model; } catch { /* skip */ } } } }
            res.end();
            const duration = Date.now() - startTime;
            const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
            recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model, duration, backend: backend.name });
            updateBackendTokenStats(backend.id, promptTokens, completionTokens, duration, backend);
            addLlmLog({ endpoint: 'responses', model, stream: true, status: 200, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages: null, prompt: null, response: responseText, error: null, backend: backend.id, requestBody: req.body });
          } catch (e) { res.end(); }
        };
        processStream();
      } else {
        const data = await response.json();
        const duration = Date.now() - startTime;
        const usage = data.usage || {};
        const promptTokens = usage.input_tokens || usage.prompt_tokens || 0;
        const completionTokens = usage.output_tokens || usage.completion_tokens || 0;
        const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
        recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: data.model || routing.targetModel, duration, backend: backend.name });
        updateBackendTokenStats(backend.id, promptTokens, completionTokens, duration, backend);
        addLlmLog({ endpoint: 'responses', model: data.model || routing.targetModel, stream: false, status: 200, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages: null, prompt: null, response: null, error: null, backend: backend.id, requestBody: req.body });
        data._llama_manager = enrichLlamaManagerMeta(
          { duration, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, backend: backend.id },
          { completionTokens }
        );
        res.json(data);
      }
    } catch (error) {
      addLlmLog({ endpoint: 'responses', model: requestedModel, stream: isStreaming, status: 502, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: null, prompt: null, response: null, error: error.message, backend: routing.backend.id, requestBody: req.body });
      res.status(502).json({ error: `Failed to reach remote backend ${routing.backend.name}`, details: error.message });
    }
    return;
  }

  let totalRetries = 0;
  let allRetryErrors = [];
  let anyRestarted = false;
  // Hold a local queue slot for the lifetime of the response (released on res close/finish)
  try {
    await acquireLocalSlot(req, res, {
      model: requestedModel, endpoint: 'responses', activeReqId: null,
      priority: requestPolicy.priority, signal: requestAbort.signal
    });
  } catch (err) {
    if (!res.headersSent) return res.status(503).json({ error: 'Request cancelled while queued', details: err.message });
    if (!res.writableEnded) res.end();
    return;
  }
  try {
    await ensureModelServed(requestedModel);
    let result = await fetchWithRetry(`http://localhost:${LLAMA_PORT}/v1/responses`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(proxyBody),
    }, { label: 'responses', model: proxyBody.model, signal: requestAbort.signal });
    let response = result.response;
    totalRetries = result.retries;
    allRetryErrors = [...result.retryErrors];
    anyRestarted = anyRestarted || result.restarted;
    req._retryInfo = { retries: totalRetries, retryErrors: allRetryErrors, restarted: anyRestarted };
    const retryFields = () => ({ retries: totalRetries, retryErrors: allRetryErrors, requestBody: req.body });

    // If model failed to load, unload others and retry
    if (!response.ok) {
      const error = await response.text();
      if (isModelLoadFailure(response.status, error)) {
        console.log(`[responses] Model load failure for ${requestedModel}, attempting to free memory`);
        const unloaded = await unloadOtherModels(requestedModel);
        if (unloaded) {
          result = await fetchWithRetry(`http://localhost:${LLAMA_PORT}/v1/responses`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(proxyBody)
          }, { label: 'responses', model: proxyBody.model, signal: requestAbort.signal });
          response = result.response;
          totalRetries += result.retries;
          allRetryErrors.push(...result.retryErrors);
          anyRestarted = anyRestarted || result.restarted;
          req._retryInfo = { retries: totalRetries, retryErrors: allRetryErrors, restarted: anyRestarted };
        }
      }
      if (!response.ok) {
        const retryError = response.bodyUsed ? error : await response.text();
        console.error(`[responses] Error ${response.status} for model ${requestedModel}: ${retryError}`);
        addLog('responses', `Responses API failed for model ${requestedModel}: ${retryError}`);
        addLlmLog({
          endpoint: 'responses', model: requestedModel, stream: isStreaming,
          status: response.status, duration: Date.now() - startTime,
          promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
          messages: req.body.input ? (Array.isArray(req.body.input) ? req.body.input : [{ role: 'user', content: req.body.input }]) : null,
          prompt: null, response: null, error: retryError, ...retryFields()
        });
        return res.status(response.status).send(retryError);
      }
    }

    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      // /v1/responses had no corrupt-output guard at all, while chat did — and this is
      // the production podcast transport, including background jobs, which re-enter
      // this same handler. The guard forwards bytes unchanged and only terminates the
      // stream when a run of repeated characters or lines passes the shared threshold.
      const outputGuard = createResponsesStreamGuard();
      let completionTokens = 0;
      let promptTokens = 0;
      let model = requestedModel;
      let responseText = '';

      const processStream = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value);
            for (const fragment of outputGuard.push(chunk)) res.write(fragment);
            if (outputGuard.corrupted) {
              // Close the upstream connection rather than let a corrupt child keep
              // generating to its limit. Cancelling the reader avoids touching the
              // request-wide controller, which the response's own cleanup owns.
              try { await reader.cancel(); } catch { /* upstream already gone */ }
              break;
            }

            // Parse SSE data to count tokens
            const lines = chunk.split('\n');
            for (const line of lines) {
              if (line.startsWith('data: ') && line !== 'data: [DONE]') {
                try {
                  const data = JSON.parse(line.slice(6));
                  if (data.type === 'response.output_text.delta' && data.delta) {
                    responseText += data.delta;
                  }
                  if (data.usage) {
                    promptTokens = data.usage.input_tokens || data.usage.prompt_tokens || promptTokens;
                    completionTokens = data.usage.output_tokens || data.usage.completion_tokens || completionTokens;
                  }
                  if (data.model) {
                    model = data.model;
                  }
                } catch (e) {
                  // Skip parse errors
                }
              }
            }
          }
          for (const fragment of outputGuard.finish()) res.write(fragment);
          res.end();

          const duration = Date.now() - startTime;
          if (outputGuard.corrupted) {
            const corruption = outputGuard.corruptionError || DEGENERATE_OUTPUT_ERROR;
            addLlmLog({
              endpoint: 'responses', model, stream: true,
              status: corruption.status, duration, promptTokens, completionTokens,
              tokensPerSecond: 0,
              messages: req.body.input ? (Array.isArray(req.body.input) ? req.body.input : [{ role: 'user', content: req.body.input }]) : null,
              prompt: null, response: null, error: corruption.body.error.message, ...retryFields()
            });
            void recycleCorruptModel(model, corruption.body.error.code);
            return;
          }
          const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
          recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model, duration });
          addLlmLog({
            endpoint: 'responses', model, stream: true,
            status: 200, duration, promptTokens, completionTokens,
            tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
            messages: req.body.input ? (Array.isArray(req.body.input) ? req.body.input : [{ role: 'user', content: req.body.input }]) : null,
            prompt: null, response: responseText, error: null, ...retryFields()
          });
        } catch (e) {
          console.error('[responses] Stream error:', e);
          res.end();
        }
      };

      processStream();
    } else {
      const data = await response.json();
      const duration = Date.now() - startTime;
      const corruption = validateResponsesPayload(data);
      if (corruption) {
        addLlmLog({
          endpoint: 'responses', model: data.model || requestedModel,
          stream: false, status: corruption.status, duration,
          promptTokens: data.usage?.input_tokens || data.usage?.prompt_tokens || 0,
          completionTokens: data.usage?.output_tokens || data.usage?.completion_tokens || 0,
          tokensPerSecond: 0,
          messages: req.body.input ? (Array.isArray(req.body.input) ? req.body.input : [{ role: 'user', content: req.body.input }]) : null,
          prompt: null, response: null, error: corruption.body.error.message, ...retryFields()
        });
        void recycleCorruptModel(data.model || requestedModel, corruption.body.error.code);
        // Shaped as a Responses failure, not a bare error: a background job records a
        // final response only from a status-bearing response object, and would
        // otherwise hold null with status 200 — a silently empty result.
        res.status(corruption.status).json({
          ...data,
          status: 'failed',
          error: { ...corruption.body.error },
        });
        return;
      }
      const usage = data.usage || {};
      const promptTokens = usage.input_tokens || usage.prompt_tokens || 0;
      const completionTokens = usage.output_tokens || usage.completion_tokens || 0;
      const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;

      recordTokenStats({
        promptTokens,
        completionTokens,
        tokensPerSecond,
        model: data.model || requestedModel,
        duration
      });

      // Extract response text from Responses API output
      let respText = null;
      if (data.output) {
        for (const item of data.output) {
          if (item.type === 'message' && item.content) {
            respText = item.content.map(c => c.text || '').join('');
            break;
          }
        }
      }

      addLlmLog({
        endpoint: 'responses', model: data.model || requestedModel,
        stream: false, status: 200, duration, promptTokens, completionTokens,
        tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
        messages: req.body.input ? (Array.isArray(req.body.input) ? req.body.input : [{ role: 'user', content: req.body.input }]) : null,
        prompt: null, response: respText, error: null, ...retryFields()
      });

      data._llama_manager = enrichLlamaManagerMeta(
        {
          duration,
          tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
          backend: 'local'
        },
        { completionTokens }
      );

      res.json(data);
    }
  } catch (error) {
    addLlmLog({
      endpoint: 'responses', model: requestedModel, stream: isStreaming,
      status: 502, duration: Date.now() - startTime,
      promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
      messages: req.body.input ? (Array.isArray(req.body.input) ? req.body.input : [{ role: 'user', content: req.body.input }]) : null,
      prompt: null, response: null, error: error.message, requestBody: req.body,
      retries: error.retries || totalRetries, retryErrors: error.retryErrors || allRetryErrors
    });
    res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
  }
}
app.post('/api/v1/responses', handleResponses);
app.post('/v1/responses', handleResponses);

/**
 * Retrieve or resume one caller-owned background Response.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<unknown>} Resolves after JSON delivery or SSE completion.
 */
async function handleGetBackgroundResponse(req, res) {
  const scopeId = deriveCacheScope(req.headers).id;
  const response = inferenceJobs.get(req.params.responseId, scopeId);
  if (!response) return res.status(404).json({ error: { message: 'Response not found', type: 'not_found_error', code: 'response_not_found' } });
  if (req.query.stream !== 'true') return res.json(response);
  if (!inferenceJobs.isStreaming(req.params.responseId, scopeId)) {
    return res.status(400).json({ error: { message: 'Only a Response created with stream:true can be resumed as a stream', type: 'invalid_request_error', code: 'stream_not_available' } });
  }
  try {
    const startingAfter = req.query.starting_after == null ? 0 : Number(req.query.starting_after);
    inferenceJobs.replay(req.params.responseId, scopeId, { startingAfter });
    return await sendBackgroundResponseEvents(req, res, signal => inferenceJobs.follow(
      req.params.responseId,
      scopeId,
      { startingAfter, signal },
    ));
  } catch (error) {
    return sendBackgroundResponseError(res, error);
  }
}

/**
 * Idempotently cancel one caller-owned background Response.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {import('express').Response} Sent Response resource or not-found error.
 */
function handleCancelBackgroundResponse(req, res) {
  const response = inferenceJobs.cancel(req.params.responseId, deriveCacheScope(req.headers).id);
  if (!response) return res.status(404).json({ error: { message: 'Response not found', type: 'not_found_error', code: 'response_not_found' } });
  return res.json(response);
}

app.get('/api/v1/responses/:responseId', handleGetBackgroundResponse);
app.get('/v1/responses/:responseId', handleGetBackgroundResponse);
app.post('/api/v1/responses/:responseId/cancel', handleCancelBackgroundResponse);
app.post('/v1/responses/:responseId/cancel', handleCancelBackgroundResponse);

/**
 * Forward an Anthropic Messages request to the active exclusive engine, bypassing
 * the llama.cpp machinery (slots, retry, ensureModelServed). Streaming responses
 * are relayed as raw SSE; non-streaming as JSON. Shares the exclusive generation
 * lane (acquireDs4Slot) and rethrows uncommitted transport errors so
 * `serveDs4WithSwapRecovery` can re-serve work killed by an engine swap.
 *
 * @param {import('express').Request} req Express request carrying the stripped upstream body.
 * @param {import('express').Response} res Express response.
 * @param {{requestedModel:string,isStreaming:boolean,startTime:number,priority?:string,routing?:string,engine:object}} ctx Routing context; `engine` is an EXCLUSIVE_ENGINES handle.
 * @returns {Promise<void>} Resolves after the complete JSON or SSE response is delivered.
 */
async function proxyMessagesToExclusive(req, res, {
  requestedModel,
  isStreaming,
  startTime,
  priority = 'interactive',
  routing = 'auto',
  engine,
}) {
  const url = ds4TargetUrl(engine.port(), '/v1/messages');
  const activeReqId = startActiveRequest({
    model: requestedModel,
    endpoint: 'messages',
    messages: req.body.messages || null,
    backend: engine.type,
    priority,
    routing,
    relayRequestId: readRelayRequestId(req.headers),
  });
  const controller = activeRequests.get(activeReqId)?.abortController;
  const abort = () => { try { controller?.abort('client_disconnect'); } catch { /* best effort */ } };
  res.once('close', abort);

  let slot;
  try {
    slot = await acquireDs4Slot(res, { model: requestedModel, endpoint: 'messages', activeReqId, priority, signal: controller?.signal });
  } catch (err) {
    endActiveRequest(activeReqId, { status: 'error' });
    res.off('close', abort);
    throw err;
  }

  const log = (fields) => addLlmLog({ endpoint: 'messages', model: requestedModel, stream: isStreaming, status: 200, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: req.body.messages || null, prompt: null, response: null, error: null, backend: engine.type, requestBody: req.body, ...fields });
  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body),
      dispatcher: llamaDispatcher,
      signal: controller?.signal,
    });
    if (!upstream.ok) {
      const error = await upstream.text().catch(() => '');
      log({ status: upstream.status, error });
      endActiveRequest(activeReqId, { status: 'error' });
      if (!res.headersSent) return res.status(upstream.status).send(error);
      try { res.end(); } catch { /* ignore */ }
      return;
    }

    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
      const reader = upstream.body.getReader(); const sse = createSseLineSplitter();
      const decoder = new TextDecoder();
      let completionTokens = 0;
      let promptTokens = 0;
      let responseText = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        res.write(chunk);
        for (const line of sse.push(chunk)) {
          if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
          try {
            const event = JSON.parse(line.slice(6));
            const text = event.type === 'content_block_delta' ? (event.delta?.text || event.delta?.thinking || '') : '';
            if (text) { completionTokens++; responseText += text; updateActiveRequest(activeReqId, text); }
            const usage = event.usage || event.message?.usage;
            if (usage) {
              promptTokens = usage.input_tokens || promptTokens;
              completionTokens = usage.output_tokens || completionTokens;
            }
          } catch { /* non-JSON keepalive */ }
        }
      }
      const tail = decoder.decode();
      if (tail) res.write(tail);
      res.end();
      const duration = Date.now() - startTime;
      const tokensPerSecond = duration > 0 ? completionTokens / (duration / 1000) : 0;
      recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: requestedModel, duration, backend: engine.type });
      log({ stream: true, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, response: responseText });
      engine.markServed();
      endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText });
      return;
    }

    const data = await upstream.json();
    const duration = Date.now() - startTime;
    const usage = data.usage || {};
    const promptTokens = usage.input_tokens || 0;
    const completionTokens = usage.output_tokens || 0;
    const tokensPerSecond = duration > 0 ? completionTokens / (duration / 1000) : 0;
    const responseText = Array.isArray(data.content) ? data.content.map(c => c.text || '').join('') : '';
    recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: data.model || requestedModel, duration, backend: engine.type });
    log({ model: data.model || requestedModel, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, response: responseText });
    data._llama_manager = enrichLlamaManagerMeta(
      { duration, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, backend: engine.type },
      { completionTokens },
    );
    engine.markServed();
    endActiveRequest(activeReqId, { status: 'complete', tokens: completionTokens, responseText });
    res.json(data);
  } catch (error) {
    endActiveRequest(activeReqId, { status: 'error' });
    log({ status: 502, duration: Date.now() - startTime, error: error.message });
    // Rethrow so serveDs4WithSwapRecovery can tell our own hot-swap from a real fault.
    if (!res.headersSent) throw error;
    if (isPrefillStalled(error) && !res.writableEnded) { try { res.write(prefillStalledSseFrame('messages', error.message)); } catch { /* client gone */ } }
    if (!res.writableEnded) res.end();
  } finally {
    res.off('close', abort);
    slot.release();
  }
}

// Anthropic Messages API compatibility (proxied to llama.cpp)
/**
 * Proxy an Anthropic-compatible Messages request to the selected backend.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after streaming begins or the response is sent.
 */
async function handleMessages(req, res) {
  const startTime = Date.now();
  const isStreaming = req.body.stream === true;
  const smart = await smartRouting(req, res, 'messages');
  const rawModel = req.body.model || 'default';
  const { requestedModel, aliasRouting } = resolveRequestModel(rawModel, smart);
  if (req.body.model && req.body.model !== requestedModel) req.body.model = requestedModel;
  let requestPolicy;
  try { requestPolicy = managerRequestPolicy(req.body, req.headers); }
  catch (error) { return res.status(400).json({ error: { message: error.message, code: 'invalid_manager_policy' } }); }
  req.body = stripManagerRequestFields(req.body);

  console.log(`[messages] Request for model: ${requestedModel}`);

  // Inject reasoning_effort if configured
  const proxyBody = injectModelSamplingDefaults(injectReasoningEffort(req.body));

  // Follow the alias to its engine (same order as chat/completions): activate the
  // exclusive engine this model names, hold mid-swap traffic, then route.
  // A DS4 target can never serve /v1/messages: answer 501 BEFORE ensureDs4ForModel so a
  // probe does not cost a full engine swap.
  if (ds4PresetForModel(config, requestedModel)) {
    return res.status(501).json({
      error: {
        message: `the Anthropic Messages API is unsupported by ${EXCLUSIVE_ENGINES[ENGINE_TYPES.DS4].label}; use /v1/chat/completions`,
        type: 'not_supported_error',
        code: 'MESSAGES_UNSUPPORTED',
      },
    });
  }
  const inboundRelay = readRelayState(req.headers);
  const ds4Activation = await ensureDs4ForModel(rawModel, requestedModel, {
    requestPriority: requestPolicy.priority,
    relay: inboundRelay,
  });
  if (ds4Activation && !ds4Activation.ok) {
    return res.status(ds4Activation.status || 503).json({ error: { message: ds4Activation.error, type: 'server_error' } });
  }
  await exclusiveSwapsSettled();

  // Route to remote backend if applicable
  let routing;
  const exclusive = activeExclusive();
  if (exclusive) {
    const decision = ds4RequestTarget({
      requestedModel,
      ds4ModelIds: exclusive.modelIds(),
      exactIds: exclusive.exactIds,
      hasViableRemote: !!findFastestAvailableBackend(requestedModel, 'messages', aliasRouting),
      llamaRunning: !!llamaProcess,
    });
    if (decision.target === 'local-ds4') {
      if (!exclusive.servesMessages) {
        return res.status(501).json({
          error: {
            message: `the Anthropic Messages API is unsupported by ${exclusive.label}; use /v1/chat/completions`,
            type: 'not_supported_error',
            code: 'MESSAGES_UNSUPPORTED',
          },
        });
      }
      const unavailable = await exclusiveUnavailableBody(exclusive);
      if (unavailable) return res.status(503).json(unavailable);
      req.body = proxyBody;
      return serveDs4WithSwapRecovery(req, res, {
        engine: exclusive,
        proxy: proxyMessagesToExclusive,
        rawModel,
        requestedModel,
        isStreaming,
        startTime,
        priority: requestPolicy.priority,
        routing: requestPolicy.routing,
        relay: inboundRelay,
      });
    } else if (decision.target === 'local-llama') {
      routing = resolveBackend(requestedModel, 'messages', req.body, { localOnly: requestPolicy.localOnly, aliasRouting });
    } else if (requestPolicy.localOnly) {
      contextRoutingStats.offloadSuppressedLocalOnly++;
      contextRoutingStats.localOnlyRejected++;
      return res.status(503).json({ error: { message: `local_only request is unavailable while ${exclusive.label} owns a different local model`, code: 'LOCAL_ONLY_UNAVAILABLE' } });
    } else if (decision.target === 'reject') {
      return res.status(503).json(ds4Exclusive503Body(requestedModel, exclusive.displayName(), exclusive.label));
    } else {
      const backend = findFastestAvailableBackend(requestedModel, 'messages', aliasRouting);
      routing = buildRemoteRouting(backend, remoteTargetModel(backend, aliasRouting), 'messages', inboundRelay);
    }
  } else {
    routing = resolveBackend(requestedModel, 'messages', req.body, { localOnly: requestPolicy.localOnly, ...(aliasRouting ? { aliasRouting } : {}) });
  }
  if (routing.blocked) return sendBlockedResidency(res, routing);
  if (routing.suppressionReason === 'explicit_remote_backend') {
    contextRoutingStats.localOnlyRejected++;
    return res.status(409).json({ error: { message: 'local_only conflicts with an explicit remote backend prefix', code: 'LOCAL_ONLY_REMOTE_CONFLICT' } });
  }
  if (routing.remote) {
    req._backend = routing.backend.id;
    const remoteBody = { ...proxyBody, model: routing.targetModel };
    try {
      const { response, backend } = await fetchRemoteBackend(routing.backend, routing.targetUrl, {
        method: 'POST', headers: { ...routing.headers }, body: JSON.stringify(remoteBody)
      }, { label: 'messages', model: routing.targetModel });
      if (!response.ok) {
        const error = await response.text();
        addLlmLog({ endpoint: 'messages', model: requestedModel, stream: isStreaming, status: response.status, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: req.body.messages || null, prompt: null, response: null, error, backend: backend.id, requestBody: req.body });
        return res.status(response.status).send(error);
      }
      if (isStreaming) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let completionTokens = 0, promptTokens = 0, model = routing.targetModel, responseText = '';
        const processStream = async () => {
          try {
            while (true) { const { done, value } = await reader.read(); if (done) break; const chunk = decoder.decode(value); res.write(chunk); const lines = chunk.split('\n'); for (const line of lines) { if (line.startsWith('data: ') && line !== 'data: [DONE]') { try { const data = JSON.parse(line.slice(6)); if (data.type === 'content_block_delta' && data.delta?.text) { responseText += data.delta.text; completionTokens++; } if (data.usage) { promptTokens = data.usage.input_tokens || promptTokens; completionTokens = data.usage.output_tokens || completionTokens; } if (data.model) model = data.model; } catch { /* skip */ } } } }
            res.end();
            const duration = Date.now() - startTime;
            const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
            recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model, duration, backend: backend.name });
            updateBackendTokenStats(backend.id, promptTokens, completionTokens, duration, backend);
            addLlmLog({ endpoint: 'messages', model, stream: true, status: 200, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages: req.body.messages || null, prompt: null, response: responseText, error: null, backend: backend.id, requestBody: req.body });
          } catch (e) { res.end(); }
        };
        processStream();
      } else {
        const data = await response.json();
        const duration = Date.now() - startTime;
        const usage = data.usage || {};
        const promptTokens = usage.input_tokens || 0;
        const completionTokens = usage.output_tokens || 0;
        const tokensPerSecond = duration > 0 ? (completionTokens / (duration / 1000)) : 0;
        recordTokenStats({ promptTokens, completionTokens, tokensPerSecond, model: data.model || routing.targetModel, duration, backend: backend.name });
        updateBackendTokenStats(backend.id, promptTokens, completionTokens, duration, backend);
        addLlmLog({ endpoint: 'messages', model: data.model || routing.targetModel, stream: false, status: 200, duration, promptTokens, completionTokens, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, messages: req.body.messages || null, prompt: null, response: null, error: null, backend: backend.id, requestBody: req.body });
        data._llama_manager = enrichLlamaManagerMeta(
          { duration, tokensPerSecond: Math.round(tokensPerSecond * 10) / 10, backend: backend.id },
          { completionTokens }
        );
        res.json(data);
      }
    } catch (error) {
      addLlmLog({ endpoint: 'messages', model: requestedModel, stream: isStreaming, status: 502, duration: Date.now() - startTime, promptTokens: 0, completionTokens: 0, tokensPerSecond: 0, messages: req.body.messages || null, prompt: null, response: null, error: error.message, backend: routing.backend.id, requestBody: req.body });
      res.status(502).json({ error: `Failed to reach remote backend ${routing.backend.name}`, details: error.message });
    }
    return;
  }

  let totalRetries = 0;
  let allRetryErrors = [];
  let anyRestarted = false;
  // Cancel the queue wait and the upstream generation when the client goes away; without
  // it llama.cpp kept generating for minutes after headless clients aborted (2026-12-11).
  const requestAbort = new AbortController();
  const abortRequest = () => requestAbort.abort('client_disconnect');
  req.once('aborted', abortRequest);
  res.once('close', abortRequest);
  // Hold a local queue slot for the lifetime of the response (released on res close/finish)
  try {
    await acquireLocalSlot(req, res, {
      model: requestedModel, endpoint: 'messages', activeReqId: null, priority: requestPolicy.priority, signal: requestAbort.signal
    });
  } catch (err) {
    if (!res.headersSent) return res.status(503).json({ error: 'Request cancelled while queued', details: err.message });
    if (!res.writableEnded) res.end();
    return;
  }
  try {
    await ensureModelServed(requestedModel);
    let result = await fetchWithRetry(`http://localhost:${LLAMA_PORT}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(proxyBody)
    }, { label: 'messages', model: proxyBody.model, signal: requestAbort.signal });
    let response = result.response;
    totalRetries = result.retries;
    allRetryErrors = [...result.retryErrors];
    anyRestarted = anyRestarted || result.restarted;
    req._retryInfo = { retries: totalRetries, retryErrors: allRetryErrors, restarted: anyRestarted };
    const retryFields = () => ({ retries: totalRetries, retryErrors: allRetryErrors, requestBody: req.body });

    // If model failed to load, unload others and retry
    if (!response.ok) {
      const error = await response.text();
      if (isModelLoadFailure(response.status, error)) {
        console.log(`[messages] Model load failure for ${requestedModel}, attempting to free memory`);
        const unloaded = await unloadOtherModels(requestedModel);
        if (unloaded) {
          result = await fetchWithRetry(`http://localhost:${LLAMA_PORT}/v1/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(proxyBody)
          }, { label: 'messages', model: proxyBody.model, signal: requestAbort.signal });
          response = result.response;
          totalRetries += result.retries;
          allRetryErrors.push(...result.retryErrors);
          anyRestarted = anyRestarted || result.restarted;
          req._retryInfo = { retries: totalRetries, retryErrors: allRetryErrors, restarted: anyRestarted };
        }
      }
      if (!response.ok) {
        const retryError = response.bodyUsed ? error : await response.text();
        console.error(`[messages] Error ${response.status} for model ${requestedModel}: ${retryError}`);
        addLog('messages', `Messages API failed for model ${requestedModel}: ${retryError}`);
        addLlmLog({
          endpoint: 'messages', model: requestedModel, stream: isStreaming,
          status: response.status, duration: Date.now() - startTime,
          promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
          messages: req.body.messages || null, prompt: null, response: null, error: retryError,
          ...retryFields()
        });
        return res.status(response.status).send(retryError);
      }
    }

    if (isStreaming) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let inputTokens = 0;
      let outputTokens = 0;
      let model = requestedModel;
      let responseText = '';

      const processStream = async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            const chunk = decoder.decode(value);
            res.write(chunk);

            const lines = chunk.split('\n');
            for (const line of lines) {
              if (line.startsWith('data: ')) {
                try {
                  const data = JSON.parse(line.slice(6));
                  if (data.type === 'content_block_delta' && data.delta?.text) {
                    responseText += data.delta.text;
                  }
                  if (data.usage) {
                    inputTokens = data.usage.input_tokens || inputTokens;
                    outputTokens = data.usage.output_tokens || outputTokens;
                  }
                  if (data.message?.usage) {
                    inputTokens = data.message.usage.input_tokens || inputTokens;
                  }
                  if (data.model) {
                    model = data.model;
                  }
                } catch (e) {
                  // Skip parse errors
                }
              }
            }
          }
          res.end();

          const duration = Date.now() - startTime;
          const tokensPerSecond = duration > 0 ? (outputTokens / (duration / 1000)) : 0;
          recordTokenStats({ promptTokens: inputTokens, completionTokens: outputTokens, tokensPerSecond, model, duration });
          addLlmLog({
            endpoint: 'messages', model, stream: true,
            status: 200, duration, promptTokens: inputTokens, completionTokens: outputTokens,
            tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
            messages: req.body.messages || null, prompt: null,
            response: responseText, error: null, ...retryFields()
          });
        } catch (e) {
          console.error('[messages] Stream error:', e);
          res.end();
        }
      };

      processStream();
    } else {
      const data = await response.json();
      const duration = Date.now() - startTime;
      const usage = data.usage || {};
      const inputTokens = usage.input_tokens || 0;
      const outputTokens = usage.output_tokens || 0;
      const tokensPerSecond = duration > 0 ? (outputTokens / (duration / 1000)) : 0;

      recordTokenStats({
        promptTokens: inputTokens,
        completionTokens: outputTokens,
        tokensPerSecond,
        model: data.model || requestedModel,
        duration
      });

      addLlmLog({
        endpoint: 'messages', model: data.model || requestedModel,
        stream: false, status: 200, duration,
        promptTokens: inputTokens, completionTokens: outputTokens,
        tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
        messages: req.body.messages || null, prompt: null,
        response: data.content?.[0]?.text || null, error: null, ...retryFields()
      });

      data._llama_manager = enrichLlamaManagerMeta(
        {
          duration,
          tokensPerSecond: Math.round(tokensPerSecond * 10) / 10,
          backend: 'local'
        },
        { completionTokens: outputTokens }
      );

      res.json(data);
    }
  } catch (error) {
    addLlmLog({
      endpoint: 'messages', model: requestedModel, stream: isStreaming,
      status: 502, duration: Date.now() - startTime,
      promptTokens: 0, completionTokens: 0, tokensPerSecond: 0,
      messages: req.body.messages || null, prompt: null,
      response: null, error: error.message, requestBody: req.body,
      retries: error.retries || totalRetries, retryErrors: error.retryErrors || allRetryErrors
    });
    res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
  }
}
app.post('/api/v1/messages', handleMessages);
app.post('/v1/messages', handleMessages);

// Anthropic Messages token counting (proxied to llama.cpp)
/**
 * Proxy an Anthropic-compatible token-count request to llama.cpp.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after the token count response is sent.
 */
async function handleMessageTokenCount(req, res) {
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    });

    if (!response.ok) {
      const error = await response.text();
      return res.status(response.status).send(error);
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
  }
}
app.post('/api/v1/messages/count_tokens', handleMessageTokenCount);
app.post('/v1/messages/count_tokens', handleMessageTokenCount);

// OpenAI-compatible reranking endpoint
/**
 * Proxy an OpenAI-compatible rerank request to llama.cpp.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after the rerank response is sent.
 */
async function handleRerank(req, res) {
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/v1/rerank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    });

    if (!response.ok) {
      const error = await response.text();
      return res.status(response.status).send(error);
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
  }
}
app.post('/api/v1/rerank', handleRerank);
app.post('/v1/rerank', handleRerank);

// Reranking alias
/**
 * Proxy the alternate reranking route to llama.cpp.
 * @param {import('express').Request} req Express request.
 * @param {import('express').Response} res Express response.
 * @returns {Promise<void>} Resolves after the reranking response is sent.
 */
async function handleReranking(req, res) {
  try {
    const response = await fetch(`http://localhost:${LLAMA_PORT}/v1/reranking`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body)
    });

    if (!response.ok) {
      const error = await response.text();
      return res.status(response.status).send(error);
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: 'Failed to reach llama server', details: error.message });
  }
}
app.post('/api/v1/reranking', handleReranking);
app.post('/v1/reranking', handleReranking);

// Catch-all for SPA routing
app.get('*', (req, res) => {
  if (existsSync(join(UI_BUILD_PATH, 'index.html'))) {
    res.sendFile(join(UI_BUILD_PATH, 'index.html'));
  } else {
    res.status(404).json({ error: 'UI not built. Run: cd ui && npm install && npm run build' });
  }
});

// Start the API server with WebSocket support
httpServer.listen(API_PORT, '0.0.0.0', () => {
  console.log(`Llama Manager API running on http://0.0.0.0:${API_PORT}`);
  console.log(`WebSocket available at ws://0.0.0.0:${API_PORT}/ws`);
  console.log(`Models directory: ${MODELS_DIR}`);
  console.log(`Llama server will run on port ${LLAMA_PORT}`);
  console.log(`Stats interval: ${STATS_INTERVAL}ms`);

  // Publish this node to the fleet as soon as it is answering. Done here rather
  // than only from the stats path so a headless appliance nobody is watching is
  // still discoverable from the moment it boots. The first browse follows
  // immediately so the advertised role reflects a real view of the fleet rather
  // than the fleet-of-one every node assumes before it has looked.
  advertiseToFleet();
  refreshFleetView();

  // Auto-start llama only for an explicit boolean true. This keeps isolated
  // secondary managers passive even when a legacy config contains "false".
  // GIVE A FRESH APPLIANCE THE ALIAS ITS OWN ROUTING DEPENDS ON.
  //
  // `auto` resolves to `default-small`, and an appliance ships one model with an
  // EMPTY config, so that alias pointed at nothing: every request routed through
  // it failed upstream with {"code":400,"message":"model 'default-small' not
  // found"}. Node naming was the visible casualty -- the kiosk reported that the
  // model had returned no usable names, for a request that never reached a
  // model. Seeding here, once the local models are known, makes the appliance
  // answer its own routing out of the box.
  //
  // An alias the operator has already set is never touched; see seed-aliases.js.
  //
  // A Strata host (llama-manager-strata installed, model pack on /volumes) is seeded
  // first, once: its preset, default-big/default-small on it, and boot re-activation —
  // so a reflashed drakemore serves without hand edits. See strata-seed.js.
  try {
    const seeded = seedStrataPreset(config, { strataEnabled: strataConfig().enabled, exists: existsSync });
    if (seeded.changed) {
      saveConfig(config);
      console.log(`[strata] seeded preset ${STRATA_PRESET_ID}; default-big/default-small -> ${STRATA_PRESET_ID}`);
    } else if (seeded.missing.length) {
      console.log(`[strata] not seeding ${STRATA_PRESET_ID}: missing ${seeded.missing.join(', ')}`);
    }
  } catch (error) {
    console.warn(`[strata] could not seed the Strata preset: ${error.message}`);
  }
  try {
    const localModels = scanLocalModels().map((entry) => entry?.name).filter(Boolean);
    if (seedDefaultAliases(config, localModels)) {
      saveConfig(config);
      console.log(`[aliases] default-small now points at ${config.aliases['default-small'].targets[0].model}`);
    }
  } catch (error) {
    console.warn(`[aliases] could not seed default-small: ${error.message}`);
  }

  // Chosen before auto-start: POST /api/server/start deactivates any exclusive engine,
  // so a planned boot re-activation replaces the llama auto-start instead of racing it.
  const boot = selectBootExclusive(config);
  const autoStartScheduled = scheduleAutoStart({
    autoStart: boot ? false : config.autoStart,
    schedule: setTimeout,
    start: () => {
      fetch(`http://localhost:${API_PORT}/api/server/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }).catch(err => console.error('Auto-start failed:', err));
    },
  });
  if (autoStartScheduled) {
    console.log('Auto-starting llama server...');
  }

  // Always auto-start the dedicated embedding server (independent of the chat
  // router) when one is configured. No user command required.
  setTimeout(() => { startEmbedServer(); }, 1500);

  // Bring the last exclusive engine (Strata/DS4) back without waiting for the first
  // request to pay the cold load. Background, never blocks startup; the normal
  // activation path applies its own memory/thermal guards and may refuse.
  if (boot) {
    const preset = config.presets[boot.presetId];
    console.log(`boot: re-activating ${boot.engine} preset ${boot.presetId}`);
    addLog('presets', `boot: re-activating ${boot.engine} preset ${boot.presetId}`);
    Promise.resolve()
      .then(() => EXCLUSIVE_ENGINES[boot.engine].activate(boot.presetId, preset))
      .then((r) => { if (r && r.ok === false) console.warn(`[${boot.engine}] boot re-activation refused: ${r.error}`); })
      .catch((err) => console.warn(`[${boot.engine}] boot re-activation failed: ${err.message}`));
  }
});

// Appliance installs also answer on port 80 so a plain http://localhost lands on
// the dashboard. Best-effort only: an unprivileged run (dev box, container)
// simply logs the skip and keeps serving API_PORT.
const ALT_PORT = resolveAltPort({ env: process.env, primaryPort: API_PORT });
if (ALT_PORT !== null) {
  const altServer = createServer(app);
  altServer.on('upgrade', (req, socket, head) => {
    if (!wss.shouldHandle(req)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  listenBestEffort({ server: altServer, port: ALT_PORT });
}

// Memory watchdog — restart llama-server if system memory >= 95% and it's the heaviest process
const MEM_WATCHDOG_INTERVAL = 30_000; // check every 30s
let _memWatchdogLastDeferLogAt = 0; // throttles deferral log lines to one per minute
const MEM_WATCHDOG_THRESHOLD = 95; // percent
let memWatchdogCooldown = false;

function getSystemMemoryPercent() {
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const total = parseInt(meminfo.match(/MemTotal:\s+(\d+)/)?.[1] || '0', 10);
    const available = parseInt(meminfo.match(/MemAvailable:\s+(\d+)/)?.[1] || '0', 10);
    if (total === 0) return 0;
    return ((total - available) / total) * 100;
  } catch {
    return 0;
  }
}

/**
 * Whether the single heaviest-RSS process on the box has `name` in its comm.
 * The memory watchdog uses this to confirm the local engine (not some unrelated
 * process) is the memory hog before it restarts it.
 * @param {string} name comm substring to match (e.g. 'llama-server' | 'ds4-server').
 */
function isProcessHeaviest(name) {
  try {
    // Get top process by RSS, excluding kernel threads (pid 0) and this node process
    const output = execSync('ps -eo pid,rss,comm --sort=-rss --no-headers', { encoding: 'utf8', timeout: 5000 });
    const lines = output.trim().split('\n');
    if (lines.length === 0) return false;
    const top = lines[0].trim().split(/\s+/);
    // top = [pid, rss_kb, command]
    const topComm = top.slice(2).join(' ');
    return topComm.includes(name);
  } catch {
    return false;
  }
}

/** True when a llama-server process is the heaviest-RSS process on the box. */
function isLlamaServerHeaviestProcess() {
  return isProcessHeaviest('llama-server');
}

// Check llama-cpp's slots for the given model. Returns true if any slot is
// currently processing — meaning the upstream is genuinely working, just
// slowly. The watchdog uses this to avoid the cascade where killing a
// long-prompt-processing handler frees the JS slot, the next request starts
// a NEW upstream slot (llama-cpp doesn't notice TCP close during prompt
// processing), and we end up with N stuck slots competing for the GPU.
async function isUpstreamProcessing(model) {
  try {
    const r = await fetch(`http://localhost:${LLAMA_PORT}/slots?model=${encodeURIComponent(model)}`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return false;
    const slots = await r.json();
    return Array.isArray(slots) && slots.some(s => s.is_processing);
  } catch { return false; }
}

// Fetch full slot details for proof-of-life UI updates. Returns the raw slot
// array (or null on error). Short timeout (1.5s) so a busy llama-cpp doesn't
// gum up the probe cadence — we'd rather skip a tick than block forever.
async function fetchSlots(model) {
  try {
    const r = await fetch(`http://localhost:${LLAMA_PORT}/slots?model=${encodeURIComponent(model)}`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

// Periodic proof-of-life probe. For each active local request, query
// llama.cpp /slots once per model and stamp upstreamProbe so the UI can
// distinguish "alive, processing prompt" from "wedged". Runs every 3s; cheap
// because we batch by model (one HTTP call per model regardless of how many
// active requests share it).
const UPSTREAM_PROBE_INTERVAL_MS = 3000;
setInterval(async () => {
  // ds4-server has no llama.cpp /slots endpoint — the per-slot proof-of-life probe
  // is llama-only, so no-op cleanly while ds4 is the active engine (no /slots
  // fetches, no log spam). ds4 request liveness is surfaced via ds4 health.
  if (!engineSupportsSlots(currentEngine)) return;
  // Collect distinct models that have at least one active local slot holder
  const slotHolders = new Set();
  for (const item of llamaQueue.activeItems.values()) {
    if (item.activeReqId != null) slotHolders.add(item.activeReqId);
  }
  const modelsToProbe = new Set();
  for (const [id, entry] of activeRequests) {
    if (entry.backend !== 'local') continue;
    if (!slotHolders.has(id)) continue;
    if (entry.model) modelsToProbe.add(entry.model);
  }
  if (modelsToProbe.size === 0) return;

  // Probe each model in parallel (typically just 1)
  const probedAt = Date.now();
  const slotsByModel = new Map();
  await Promise.all([...modelsToProbe].map(async (model) => {
    const slots = await fetchSlots(model);
    if (slots) slotsByModel.set(model, slots);
  }));

  // Attach probe to each active entry
  for (const [id, entry] of activeRequests) {
    if (entry.backend !== 'local') continue;
    if (!slotHolders.has(id)) continue;
    const slots = slotsByModel.get(entry.model);
    if (!slots) continue;
    // Try to find the specific slot this request is on. If we injected
    // id_slot for prefix cache, we know it. Otherwise grab the first
    // processing slot for the model (best effort).
    let mySlot = null;
    if (entry.idSlot != null) {
      mySlot = slots.find(s => s.id === entry.idSlot);
    }
    if (!mySlot) {
      mySlot = slots.find(s => s.is_processing) || null;
    }
    const isProcessing = !!mySlot?.is_processing;
    const nDecoded = mySlot?.next_token?.[0]?.n_decoded ?? 0;
    const phase = !isProcessing ? 'idle' : (nDecoded > 0 ? 'decoding' : 'prompt-processing');
    entry.upstreamProbe = {
      probedAt,
      slotId: mySlot?.id ?? null,
      isProcessing,
      nDecoded,
      phase
    };
  }
}, UPSTREAM_PROBE_INTERVAL_MS);

// Reroute scanner: scans pending items in the local llamaQueue every few
// seconds and identifies any whose model is offloadable to a remote backend
// that now has capacity. Cancels those queue positions (the chat handler's
// acquireLocalSlot catch sees this, marks the response with Retry-After:0,
// and the client's retry hits resolveBackend fresh and lands on the remote
// backend). This prevents the scenario where 8B Qwens block a gemma in the
// local queue when Borethrax has just freed up.
const REROUTE_SCAN_INTERVAL_MS = 3000;
setInterval(() => {
  if (llamaQueue.queue.length === 0) return;
  const backends = config?.backends || {};
  if (!backends.enabled || !backends.directory?.length) return;
  // Pull these once per pass so the inner loop is cheap.
  const dir = backends.directory;
  for (const item of llamaQueue.queue) {
    if (item.activeReqId == null) continue;
    const entry = activeRequests.get(item.activeReqId);
    if (!entry || entry._rerouteHint || entry.routing === 'local_only') continue;
    const model = entry.model;
    if (!model) continue;
    // Find a remote backend that can serve this model AND has capacity AND circuit
    // is closed. If found, mark the entry and cancel the queue position. The alias is
    // re-resolved from the entry's original request name when it came in through one,
    // since the queued entry's `model` is the LOCAL target and no longer names the group.
    const alias = resolveAliasRouting(entry.aliasModel || model);
    const viable = dir.find(b => {
      if (!b.enabled || !b.tested) return false;
      if (isBackendCircuitOpen(b.id)) return false;
      if (!remoteTargetModel(b, alias)) return false;
      const q = backendQueues.get(b.id);
      return !q || q.active < q.concurrency;
    });
    if (!viable) continue;
    entry._rerouteHint = { backendId: viable.id, backendName: viable.name };
    console.log(`[reroute] Cancelling local queue position for activeReqId=${item.activeReqId} (model=${model}) — ${viable.name} has capacity`);
    llamaQueue.cancel(item.id);
  }
}, REROUTE_SCAN_INTERVAL_MS);

// Stall watchdog: scans active local requests every STALL_WATCHDOG_INTERVAL ms.
// Two-tier:
//  1. Soft tier (stallMs): if entry has gone stallMs without tokens AND
//     llama-cpp shows no active processing for the model, kill it.
//     If llama-cpp IS processing, extend lastActivityAt — prompt processing
//     for a long context can legitimately take many minutes.
//  2. Hard tier (stallMs * STALL_HARD_CAP_MULTIPLIER): kill regardless of
//     upstream state. Catches truly wedged llama-cpp (no progress at all).
const STALL_HARD_CAP_MULTIPLIER = 6; // e.g. 10min soft → 60min hard cap
// Remote backends use a tighter threshold: a wedged Ollama/etc. that accepts
// the request but never streams data has no GPU work to "extend" — we should
// give up fairly quickly and let the caller fail/retry/route elsewhere.
// Remote stall floor. 120s rather than 60s gives a slow-but-not-stuck Ollama
// backend a fair chance to deliver the first token under load. The effective
// window is remoteStallMs() below, which raises this floor in proportion to the
// configured context: a long prompt emits NOTHING during prefill, so a flat
// threshold cannot tell a wedged backend from one legitimately working. Truly
// wedged remotes still get torn down, just after a window sized to the work
// they were plausibly asked to do.
const REMOTE_STALL_FLOOR_MS = 120_000;

/** Effective remote stall window for the currently configured context. */
function currentRemoteStallMs() {
  return remoteStallMs({
    contextTokens: config?.contextSize || 0,
    floorMs: REMOTE_STALL_FLOOR_MS,
  });
}

setInterval(async () => {
  const stallMs = config?.localStallMs ?? DEFAULT_LOCAL_STALL_MS;
  if (!Number.isFinite(stallMs) || stallMs <= 0) return; // disabled
  const hardCapMs = stallMs * STALL_HARD_CAP_MULTIPLIER;
  const now = Date.now();
  // Local: only candidates that hold a real queue slot are eligible.
  const slotHolders = new Set();
  for (const item of llamaQueue.activeItems.values()) {
    if (item.activeReqId != null) slotHolders.add(item.activeReqId);
  }
  // Same rule for the ds4 lane: only the request that actually owns the single
  // ds4 generation slot is a stall candidate. The ones behind it are waiting
  // their turn, and their silence says nothing about whether they are stuck.
  const ds4SlotHolders = new Set();
  for (const item of ds4Queue.activeItems.values()) {
    if (item.activeReqId != null) ds4SlotHolders.add(item.activeReqId);
  }
  // …and who is genuinely WAITING in that queue. The exemption above is granted
  // for real queue membership, not merely for "isn't holding the slot", so an
  // orphaned ds4 entry that is in neither state is still reaped normally.
  const ds4SlotWaiters = new Set();
  for (const item of ds4Queue.queue) {
    if (item.activeReqId != null) ds4SlotWaiters.add(item.activeReqId);
  }
  // Leaked-slot detector: a chat slot whose activeReqId no longer maps to a live
  // activeRequest is a DEFINITIVE leak (handler ended without firing release()).
  // Reap it on a short grace (LEAK_REAP_GRACE_MS) rather than the generous
  // stallMs — a stuck slot blocks ALL local dispatch (concurrency is small), so
  // waiting the full prompt-processing window (up to localStallMs, e.g. 10min)
  // needlessly starves local serving. Non-chat slots (activeReqId null) can't be
  // told apart from legit long prompt-processing, so they only reap at hardCapMs.
  const LEAK_REAP_GRACE_MS = Math.min(stallMs, 10_000);
  // The leaked-slot reaper is llama-only (the llamaQueue serializes llama.cpp
  // dispatch). ds4 requests never take a llamaQueue slot (proxied directly, backend
  // 'ds4'), so it is a no-op under ds4 — skip it explicitly. Remote/ds4 request
  // stall handling below still runs.
  if (engineSupportsSlots(currentEngine)) {
    const liveReqIds = new Set(activeRequests.keys());
    const leakedSlotIds = findLeakedSlots({
      items: [...llamaQueue.activeItems.values()], liveReqIds, now,
      graceMs: LEAK_REAP_GRACE_MS, hardCapMs
    });
    for (const slotId of leakedSlotIds) {
      const item = llamaQueue.activeItems.get(slotId);
      if (!item) continue;
      const heldFor = now - (item.startedAt || item.enqueuedAt || now);
      const msg = `Stall watchdog: force-releasing leaked llamaQueue slot ${item.id} (model=${item.model}, endpoint=${item.endpoint}, held ${Math.round(heldFor / 1000)}s, activeReqId=${item.activeReqId})`;
      console.warn(`[watchdog] ${msg}`);
      addLog('system', msg);
      requestStatsAccum.watchdogKills++;
      watchdogStats.totalKills++;
      watchdogStats.lastKillAt = now;
      watchdogStats.lastKillModel = item.model;
      watchdogStats.lastKillStallMs = heldFor;
      llamaQueue.release(item.id);
    }
  }
  for (const [id, entry] of activeRequests) {
    if (entry._watchdogKilled) continue;
    const idle = now - (entry.lastActivityAt || entry.startTime);
    if (entry.backend === 'local') {
      if (!slotHolders.has(id)) continue;
      if (idle < stallMs) continue;
      const totalElapsed = now - entry.startTime;
      const hardCapHit = totalElapsed >= hardCapMs;
      if (!hardCapHit) {
        // Check llama-cpp slot state. is_processing=true on its own can be
        // a zombie slot — we've seen cases where llama-server shows slots
        // is_processing but n_decoded stays at 0 and the worker is at 0% CPU.
        // Real "upstream is making progress" means n_decoded ADVANCED since
        // we last looked, not just is_processing=true. Track it per entry.
        //
        // EXCEPTION — prompt-processing phase. For a big context on a
        // CPU-only backend (GPU wedged, or an unusually large opencode
        // tool-bundle prompt), llama.cpp can sit in pre-decode prompt
        // processing for 10-30 minutes. During that window every probed
        // slot reports is_processing=true with n_decoded=0. The "decoded
        // advanced" check above flips false from probe #2 onward
        // (-1 → 0 = advance on first probe, then 0 → 0 = no advance),
        // and the watchdog kills the request even though llama.cpp is
        // actively crunching the prompt. To distinguish this from a
        // true zombie, also extend when:
        //   * is_processing AND id_task is set (a real request is bound
        //     to the slot) AND
        //   * n_decoded is still 0 (we haven't started emitting tokens
        //     yet — i.e. we're in the prompt-processing window) AND
        //   * we haven't already extended for prompt processing more
        //     than PROMPT_PROCESSING_MAX_EXTENSIONS times (cap so a
        //     truly wedged slot eventually dies).
        const PROMPT_PROCESSING_MAX_EXTENSIONS = 6; // 60 min at 10-min stallMs
        const slots = await fetchSlots(entry.model);
        const procSlots = Array.isArray(slots) ? slots.filter(s => s.is_processing) : [];
        const totalDecoded = procSlots.reduce((s, x) => {
          const nt = x.next_token?.[0] || {};
          return s + (nt.n_decoded || 0);
        }, 0);
        const upstreamBusy = procSlots.length > 0;
        const inPromptProcessing = upstreamBusy &&
          totalDecoded === 0 &&
          procSlots.some(s => s.id_task != null);
        const lastDecoded = entry._lastUpstreamDecoded ?? -1;
        const advanced = totalDecoded > lastDecoded;
        entry._lastUpstreamDecoded = totalDecoded;
        if (upstreamBusy && advanced) {
          entry.lastActivityAt = now;
          if (!entry._extendedByWatchdog) {
            entry._extendedByWatchdog = true;
            const extendMsg = `Stall watchdog: extending request ${id} (model: ${entry.model}) — upstream is still processing (idle ${Math.round(idle / 1000)}s, hardcap ${Math.round(hardCapMs / 1000)}s)`;
            console.log(`[watchdog] ${extendMsg}`);
            addLog('system', extendMsg);
          }
          continue;
        }
        if (inPromptProcessing) {
          const promptExtensions = (entry._promptProcessingExtensions ?? 0) + 1;
          if (promptExtensions <= PROMPT_PROCESSING_MAX_EXTENSIONS) {
            entry._promptProcessingExtensions = promptExtensions;
            entry.lastActivityAt = now;
            const extendMsg = `Stall watchdog: extending request ${id} (model: ${entry.model}) — slot in prompt-processing phase (id_task set, n_decoded=0); extension ${promptExtensions}/${PROMPT_PROCESSING_MAX_EXTENSIONS}`;
            console.log(`[watchdog] ${extendMsg}`);
            addLog('system', extendMsg);
            continue;
          }
          // Cap hit — fall through to the kill path. Truly wedged prompt
          // processing (e.g. CPU 27B that's been pre-decoding for 60+
          // min) deserves to be reaped.
        }
      }
      entry._watchdogKilled = true;
      const reason = hardCapHit ? `hardcap ${Math.round(hardCapMs / 1000)}s` : `idle ${Math.round(idle / 1000)}s ≥ ${Math.round(stallMs / 1000)}s`;
      const msg = `Stall watchdog: aborting local request ${id} (model: ${entry.model}, ${entry.tokens} tokens, ${reason})`;
      console.warn(`[watchdog] ${msg}`);
      addLog('system', msg);
      requestStatsAccum.watchdogKills++;
      watchdogStats.totalKills++;
      watchdogStats.lastKillAt = now;
      watchdogStats.lastKillModel = entry.model;
      watchdogStats.lastKillStallMs = idle;
      try { entry.abortController?.abort(); } catch { /* ignore */ }
    } else {
      // Remote backend stall. Tighter threshold (60s default) — there's no
      // way to "verify upstream is processing" via /slots, and a wedged remote
      // (Dahaka's OpenAI compat layer hanging is the canonical case) just
      // ties up the request indefinitely. Abort propagates via the
      // activeRequest signal that we now pass to fetchRemoteBackend, which
      // tears down the fetch + body stream.
      //
      // ds4 gets its OWN fixed ceiling (remoteStallCeilingMs), not the
      // generic context-scaled one: a zero-token ds4 slot holder (including
      // an abandoned background /v1/responses job — those run through this
      // same proxy via a loopback HTTP call, so they land in activeRequests
      // just like any other request) blocks the box's single ds4 generation
      // slot for every request queued behind it. See DS4_ZERO_TOKEN_STALL_MS
      // for how that ceiling was derived.
      //
      // That ceiling bounds a request HOLDING the slot. remoteStallVerdict
      // applies it only to the holder, and measures it from slot acquisition:
      // a ds4 request still queued behind another one is not a stall candidate,
      // and killing it there only sends its caller back to the end of the same
      // queue it was already waiting in.
      const verdict = remoteStallVerdict({
        entry,
        holdsDs4Slot: ds4SlotHolders.has(id),
        queuedForDs4Slot: ds4SlotWaiters.has(id),
        now,
        genericRemoteStallMs: currentRemoteStallMs(),
      });
      // Observability only, no behavior change: make the watchdog's own
      // reasoning about a ds4 entry answerable from logs instead of live
      // polling a box that has already moved on. See shouldLogDs4Verdict.
      if (isExclusiveEngine(entry.backend) && shouldLogDs4Verdict(verdict, entry._lastLoggedVerdict, entry._verdictLogAt, now)) {
        entry._lastLoggedVerdict = { action: verdict.action, reason: verdict.reason };
        entry._verdictLogAt = now;
        const verdictMsg = `Stall watchdog verdict for ds4 request ${id}: action=${verdict.action} idleMs=${verdict.idleMs} limitMs=${verdict.limitMs} reason="${verdict.reason}"`;
        console.log(`[watchdog] ${verdictMsg}`);
        addLog('system', verdictMsg);
      }
      if (verdict.action === 'skip') continue;
      // Silence from ANOTHER manager is ambiguous in exactly the same way, and
      // unlike a wedge it can be checked: ask the provider before giving up.
      // While it reports our request as queued for its own generation slot,
      // hold the request open — aborting would not rescue it, it would resend
      // it to the back of that same queue. An unreachable or unhelpful backend
      // falls through to the kill, so a genuinely wedged remote still dies.
      if (entry.relayRequestId) {
        const backendCfg = (config?.backends?.directory || []).find(b => b.id === entry.backend);
        entry._downstreamWait = entry._downstreamWait || { since: null };
        if (await forwardedRequestIsQueuedDownstream(backendCfg, entry.relayRequestId, entry._downstreamWait, 'watchdog')) {
          // Keep provider queue wait out of the idle clock: this ceiling is for
          // time the far side is actually working on us.
          entry.lastActivityAt = Date.now();
          continue;
        }
      }
      entry._watchdogKilled = true;
      // verdict.idleMs, not the loop's `idle`: for a ds4 slot holder the clock
      // starts at slot acquisition, so this is the silence we actually acted on.
      const msg = `Stall watchdog: aborting remote request ${id} (backend: ${entry.backend}, model: ${entry.model}, ${entry.tokens} tokens, ${verdict.reason})`;
      console.warn(`[watchdog] ${msg}`);
      addLog('system', msg);
      requestStatsAccum.watchdogKills++;
      watchdogStats.totalKills++;
      watchdogStats.lastKillAt = now;
      watchdogStats.lastKillModel = entry.model;
      watchdogStats.lastKillStallMs = verdict.idleMs;
      // A remote backend that ACCEPTED this request and then produced nothing is
      // a failing backend, so tell the circuit breaker — otherwise the same dead
      // host is selected again on the very next request. Measured 2026-09-22:
      // drakemore accepted default-big, emitted 0 tokens for 393s, was aborted
      // here, and nothing marked it unhealthy; the caller just saw an empty body.
      // Only REMOTE stalls count: a local engine stall is not a backend fault and
      // there is no other backend to blame it on.
      if (entry.backend) {
        const stalledBackend = (config?.backends?.directory || []).find(b => b.id === entry.backend);
        // ZERO tokens means it accepted the work and produced nothing at all, so
        // trip on the first occurrence instead of burning two more stall timeouts
        // to reach the 3-strike threshold. A partial response is only flaky and
        // still counts normally.
        recordBackendFailure(
          entry.backend,
          stalledBackend?.name || entry.backend,
          { trip: entry.tokens === 0 },
        );
      }
      try { entry.abortController?.abort(); } catch { /* ignore */ }
    }
  }
}, STALL_WATCHDOG_INTERVAL);

setInterval(() => {
  if (memWatchdogCooldown || restartInProgress) return;

  const cfg = guardCfg();
  const memPercent = getSystemMemoryPercent();
  if (memPercent < cfg.memThresholdPct) return;

  // Identify the active local engine's process and confirm it is the memory hog
  // before restarting it. In ds4 mode llamaProcess is null (llama is stopped) and
  // ds4-server holds ~81GB by design, so the llama-only gate would leave ds4
  // unmonitored — branch on the active engine instead.
  const ds4Active = currentEngine === ENGINE_TYPES.DS4;
  let engineLabel;
  if (currentEngine === ENGINE_TYPES.STRATA) {
    // Strata never auto-restarts: a restart reloads the same weights, and HIP
    // allocations may not show in RSS (unified memory), so a threshold breach alone
    // proves nothing. Log (throttled) and HOLD; the operator decides.
    if (Date.now() - _memWatchdogLastDeferLogAt > 60_000) {
      _memWatchdogLastDeferLogAt = Date.now();
      const msg = `Memory watchdog (${ENGINE_TYPES.STRATA}): ${memPercent.toFixed(1)}% ≥ ${cfg.memThresholdPct}% — holding, never auto-restarting Strata (a restart would reload the same weights)`;
      console.warn(`[mem-watchdog] ${msg}`);
      addLog('system', msg);
    }
    return;
  }
  if (ds4Active) {
    // ds4's 81GB baseline means a threshold breach alone is NOT a leak: restarting
    // reloads the same weights and reclaims nothing. Only restart when ds4's RSS
    // has grown past its expected baseline (a genuine leak). See mem-watchdog.js.
    if (!getDs4Supervisor().isRunning()) return;
    if (!isProcessHeaviest('ds4-server')) return;
    const leak = shouldRestartForResidentLeak({
      memPercent,
      thresholdPct: cfg.memThresholdPct,
      residentBytes: ds4ServerRssBytes(),
      expectedResidentBytes: cfg.ds4ExpectedResidentGb * (2 ** 30),
      leakMarginFrac: cfg.ds4MemLeakMarginFrac,
    });
    if (!leak.restart) {
      if (Date.now() - _memWatchdogLastDeferLogAt > 60_000) {
        _memWatchdogLastDeferLogAt = Date.now();
        const msg = `Memory watchdog (ds4): ${memPercent.toFixed(1)}% ≥ ${cfg.memThresholdPct}% but ds4-server RSS is at baseline (≤ ${(leak.leakThresholdBytes / (2 ** 30)).toFixed(1)} GiB) — not a leak, holding (a restart would reload the same 81GB)`;
        console.warn(`[mem-watchdog] ${msg}`);
        addLog('system', msg);
      }
      return;
    }
    engineLabel = 'ds4-server';
  } else {
    if (!llamaProcess) return;
    if (!isLlamaServerHeaviestProcess()) return;
    engineLabel = 'llama-server';
  }

  // A restart tears down in-flight generations ("Stream error: terminated"
  // client-side), so defer while any request is actively progressing and memory
  // is still below the hard ceiling. Applies to both engines: ds4 requests share
  // the activeRequests map (backend 'ds4'). See api/mem-watchdog.js.
  const deferral = shouldDeferMemRestart({
    memPercent,
    thresholdPct: cfg.memThresholdPct,
    activeEntries: activeRequests.values(),
    nowMs: Date.now(),
  });
  if (deferral.defer) {
    if (Date.now() - _memWatchdogLastDeferLogAt > 60_000) {
      _memWatchdogLastDeferLogAt = Date.now();
      const deferMsg = `Memory watchdog: ${memPercent.toFixed(1)}% ≥ ${cfg.memThresholdPct}% but ${deferral.progressing} request(s) actively streaming — deferring restart (hard ceiling ${deferral.hardCeilingPct}%)`;
      console.warn(`[mem-watchdog] ${deferMsg}`);
      addLog('system', deferMsg);
    }
    return;
  }
  memWatchdogCooldown = true;
  const msg = `Memory watchdog triggered: system at ${memPercent.toFixed(1)}% and ${engineLabel} is heaviest process. Restarting...`;
  console.warn(`[mem-watchdog] ${msg}`);
  addLog('system', msg);
  recordCrashEvent({ exitCode: null, trigger: 'memory_watchdog' });

  // restartLlamaServer delegates to the ds4 supervisor when ds4 is the active
  // engine (see restartLlamaServer), so this one call restarts the right engine.
  restartLlamaServer({ governed: false })
    .then(() => {
      addLog('system', 'Memory watchdog restart completed successfully');
    })
    .catch(err => {
      console.error('[mem-watchdog] Restart failed:', err.message);
      addLog('system', `Memory watchdog restart failed: ${err.message}`);
    })
    .finally(() => {
      // Cooldown for 60s to avoid rapid-fire restarts
      setTimeout(() => { memWatchdogCooldown = false; }, 60_000);
    });
}, MEM_WATCHDOG_INTERVAL);

// ── Thermal governor ─────────────────────────────────────────────────────────
// Polls the shared-die APU temperature and protects the hardware WITHOUT harming
// service. This APU shares one die between the CPU cores and the iGPU, so the die
// temp (k10temp Tctl, the hotter of GPU/CPU) can be driven to redline by EXTERNAL
// CPU workloads while llama's iGPU is idle. Before throttling, the governor
// attributes the heat: it passes the iGPU temp (gpuC) and llama's own CPU share
// (appCpuPct) so thermalDecision can tell whether LLAMA is actually the heat
// source. If the heat is external, llama keeps serving (throttling can't cool a
// die llama isn't heating). If llama IS the source, it pauses new dispatch (warn)
// and offloads (critical) — but NEVER unloads: an idle loaded model generates ~no
// heat, so unloading it would not cool the die and would only destroy inference.
// An absolute die ceiling (hardCriticalC) pauses regardless of source to protect
// the hardware, still without unloading. Memory-pressure unloads are a SEPARATE
// path (planMemoryRecovery / unloadOtherModels) and are unaffected. Ignores
// all-zero readings (telemetry dark). Added after the APU sat at 98-99 C.
const THERMAL_INTERVAL = 5_000;
let thermalPollInFlight = false;
setInterval(async () => {
  if (thermalPollInFlight) return;
  const cfg = guardCfg();
  if (!cfg.enabled) { guardDispatchPaused = false; guardThermalState = 'normal'; return; }
  thermalPollInFlight = true;
  let gpuC = 0;
  try {
    try { const g = await getGpuStats(); gpuC = Number(g?.temperature) || 0; } catch { /* telemetry dark */ }
    const cpuC = Number(getCpuTemperature()) || 0;
    const maxTempC = Math.max(gpuC, cpuC);
    // llama-stack CPU share (% of total capacity) — used to attribute the heat.
    let appCpuPct = 0;
    try { appCpuPct = Number(getAppUsage(totalmem() / 1024)?.cpuUsage) || 0; } catch { /* usage dark */ }

    const prev = guardThermalState;
    const decision = thermalDecision({
      tempC: maxTempC, prevState: prev,
      warnC: cfg.warnC, resumeC: cfg.resumeC, criticalC: cfg.criticalC,
      // Heat attribution: iGPU temp is llama's direct thermal contribution; appCpuPct
      // is llama's CPU share. Only present when telemetry is live (else null => the
      // decision falls back to threshold-only, backward-compatible behavior).
      gpuC: gpuC > 0 ? gpuC : null,
      appCpuPct,
      gpuWarnC: cfg.gpuWarnC, appCpuHeatPct: cfg.appCpuHeatPct, hardCriticalC: cfg.hardCriticalC
    });
    guardThermalState = decision.state;
    guardDispatchPaused = decision.pauseDispatch && maxTempC > 0;
    guardLast = { state: decision.state, maxTempC, gpuC, cpuC, appCpuPct, paused: guardDispatchPaused, at: Date.now() };

    // Log only on transitions to avoid spamming every interval.
    if (decision.state !== prev) {
      if (decision.state === 'critical') {
        const hard = maxTempC >= cfg.hardCriticalC;
        addLog('system', `[thermal] CRITICAL ${maxTempC.toFixed(1)}C (gpu=${gpuC}, cpu=${cpuC}, llamaCpu=${appCpuPct}%) ${hard ? `>= hard ceiling ${cfg.hardCriticalC}C` : `>= ${cfg.criticalC}C`} — pausing new requests and offloading (model stays loaded) until <= ${cfg.resumeC}C`);
      } else if (decision.state === 'throttled') {
        addLog('system', `[thermal] throttling: ${maxTempC.toFixed(1)}C (gpu=${gpuC}, cpu=${cpuC}, llamaCpu=${appCpuPct}%) >= ${cfg.warnC}C — pausing new requests until <= ${cfg.resumeC}C`);
      } else if (decision.state === 'normal') {
        // Three ways to reach 'normal', and they are NOT interchangeable in a log an
        // operator reads during a thermal incident:
        //   - the die actually cooled to resumeC — a real recovery;
        //   - the die is above warnC but the heat is attributed elsewhere;
        //   - the die is BETWEEN resumeC and warnC and attribution released the throttle.
        // The third case used to print "recovered: 84.9C <= 80C", asserting a comparison
        // that is false. Measured on both boxes 2026-09-13 at 81.6C, 82.9C, 84.9C, 89.1C
        // and 92.6C, every one claiming to be at or below an 80C threshold.
        const cooled = maxTempC <= cfg.resumeC;
        const attribution = `gpu=${gpuC} < ${cfg.gpuWarnC}C, llamaCpu=${appCpuPct}% < ${cfg.appCpuHeatPct}%`;
        addLog('system', cooled
          ? `[thermal] recovered: ${maxTempC.toFixed(1)}C <= ${cfg.resumeC}C — resuming normal dispatch`
          : `[thermal] resuming at ${maxTempC.toFixed(1)}C, ABOVE the ${cfg.resumeC}C resume threshold — heat attributed elsewhere (${attribution}); llama is not being throttled`);
      }
    }
    // NOTE: the thermal path deliberately performs NO unload. Models stay loaded so
    // inference resumes instantly once the die cools; heat shedding is via the
    // dispatch pause + remote offload (dispatchPreference). Memory-pressure unloads
    // live in the separate planMemoryRecovery / unloadOtherModels path.
  } finally {
    thermalPollInFlight = false;
  }
}, THERMAL_INTERVAL);

// Memory-pressure governor — shed resident models BEFORE the kernel OOM-kills them.
//
// This is the counterpart to the thermal governor above, and it is a hard safety
// mechanism rather than a performance one. On kernel 7.0.0-28 an OOM kill of
// llama-server does not merely lose the model: the dying process's in-flight KFD
// SVM ioctl races with mmu-notifier teardown, range->notifier goes NULL, and
// amdgpu_hmm_range_valid dereferences NULL+0x50, panicking the host. Four hard
// resets (2026-07-30, 2026-08-02 x3) carry that identical trace, and in each one
// the PID chosen by the OOM killer is the PID that oopsed 0.4-0.8s later.
//
// A graceful `POST /models/unload` frees the weights in-process with an orderly
// teardown and never enters that race — so the governor's whole job is to win the
// race against the kernel. It polls fast (1s) because a parallel build can
// allocate tens of GiB in seconds, and freeing ~60 GiB is not instant.
const MEMORY_GOVERNOR_INTERVAL = 1_000;
let memGovernorInFlight = false;
setInterval(async () => {
  if (memGovernorInFlight) return;
  const cfg = guardCfg();
  if (!cfg.enabled) {
    guardMemPaused = false;
    guardMemState = 'normal';
    return;
  }
  memGovernorInFlight = true;
  try {
    const availableBytes = memAvailableBytes();
    const prev = guardMemState;
    const decision = memoryPressureDecision({
      availableBytes,
      modelLoaded: loadedModelsSnapshot.length > 0,
      prevState: prev,
      lastShedAt: guardMemLastShedAt,
      cooldownMs: cfg.memShedCooldownMs,
      shedBelowBytes: cfg.memShedBelowBytes,
      watchBelowBytes: cfg.memWatchBelowBytes,
      resumeAboveBytes: cfg.memResumeAboveBytes,
    });

    guardMemState = decision.state;
    guardMemPaused = decision.pauseDispatch;
    guardMemLast = {
      state: decision.state, availableBytes, shed: decision.shed,
      at: Date.now(), reason: decision.reason,
    };

    // Log transitions only — this ticks every second.
    if (decision.state !== prev) {
      addLog('system', `[memory] ${prev} -> ${decision.state}: ${decision.reason}`);
    }

    if (decision.shed) {
      guardMemLastShedAt = Date.now();
      addLog('system', `[memory] SHEDDING resident models — ${decision.reason}`);
      await shedResidentModelsForMemory(cfg);
    }

    // The exclusive engine is not a router model, so the shed above cannot free it.
    // Below the critical floor, stop it cleanly before the kernel's global OOM does it
    // messily (2026-10-31: that left PID 1 unresponsive for hours). Strata only: it is
    // the engine with automatic re-activation (exclusive-recovery.js).
    const critical = exclusiveCriticalStopDecision({
      availableBytes,
      exclusiveStatus: currentEngine === ENGINE_TYPES.STRATA ? strataState.runtime?.status : undefined,
      criticalBelowBytes: cfg.memCriticalBelowBytes,
      lastStopAt: guardMemLastCriticalStopAt,
      cooldownMs: cfg.memShedCooldownMs,
    });
    if (critical.stop) {
      guardMemLastCriticalStopAt = Date.now();
      await stopStrataForMemory(critical.reason);
    }
  } catch (error) {
    console.error(`[memory-governor] tick failed: ${error.message}`);
  } finally {
    memGovernorInFlight = false;
  }
}, MEMORY_GOVERNOR_INTERVAL);

let guardMemLastCriticalStopAt = 0;

/**
 * Stop Strata because MemAvailable fell below the critical floor. The runtime becomes
 * `exhausted` with reason 'memory-critical' and the preset stays remembered, so
 * exclusive-recovery.js re-activates it with backoff under the honest HIP gate once memory
 * allows. In-flight Strata requests fail; that is cheaper than a global OOM.
 * @param {string} reason why (logged).
 * @returns {Promise<void>}
 */
async function stopStrataForMemory(reason) {
  const runtime = strataState.runtime;
  const msg = `[memory] CRITICAL: stopping Strata to keep the kernel OOM killer away — ${reason}`;
  console.warn(msg);
  addLog('system', msg);
  addLog('presets', `strata: ${msg}`);
  try { await stopStrataServer(); } catch (err) { addLog('presets', `strata: critical stop failed: ${err.message}`); }
  releaseStrataCudaLease();
  if (runtime && strataState.runtime === runtime) {
    Object.assign(runtime, { status: 'exhausted', backend: null, settledAt: Date.now(), reason: 'memory-critical' });
  }
}

/**
 * Gracefully free resident models until MemAvailable clears the resume threshold.
 *
 * Unloads largest-first so the first unload buys the most headroom, and re-measures
 * between unloads so a small embedding model is not evicted needlessly once the big
 * one has already relieved the pressure. Uses the router's in-process unload
 * endpoint — never SIGTERM/SIGKILL, which is precisely the path that panics the box.
 *
 * @param {ReturnType<typeof guardCfg>} cfg Resolved guard configuration.
 * @returns {Promise<void>}
 */
async function shedResidentModelsForMemory(cfg) {
  const victims = [...loadedModelsSnapshot].sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
  if (victims.length === 0) return;

  for (const model of victims) {
    try {
      const res = await fetch(`http://localhost:${LLAMA_PORT}/models/unload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.id }),
      });
      if (!res.ok) {
        const detail = await res.text();
        addLog('system', `[memory] failed to shed ${model.id}: ${detail}`);
        continue;
      }
      addLog('system', `[memory] shed ${model.id} (~${((model.sizeBytes || 0) / (2 ** 30)).toFixed(1)} GiB)`);
    } catch (error) {
      addLog('system', `[memory] error shedding ${model.id}: ${error.message}`);
      continue;
    }

    // Re-measure: stop as soon as we are clear, so we shed the minimum needed.
    await refreshLoadedModelsSnapshot();
    if (memAvailableBytes() >= cfg.memResumeAboveBytes) {
      addLog('system', '[memory] pressure relieved — stopping shed');
      return;
    }
  }
  await refreshLoadedModelsSnapshot();
}

// Idle shutdown — stop llama-server after 15 min with no requests
// Minutes of inactivity before the router is stopped; 0 means never.
//
// A PACKAGED APPLIANCE DEFAULTS TO NEVER. It exists to answer: it boots, starts
// its engine, and waits for somebody to walk up. Stopping the engine after
// fifteen unattended minutes meant the kiosk greeted the first visitor with
// "the engine is here but not answering yet", and their opening question paid a
// ~29 second model load from USB. On a box with 124 GB of RAM, holding a 5 GB
// model resident is the cheaper trade by a wide margin. See api/idle-policy.js.
const IDLE_SHUTDOWN_MINUTES = resolveIdleMinutes({ env: process.env });
const IDLE_CHECK_INTERVAL = 60_000; // check every minute

setInterval(async () => {
  if (!llamaProcess || llamaProcess.killed || restartInProgress) return;
  if (activeRequests.size > 0) return; // requests in flight
  if (llamaQueue.active > 0 || llamaQueue.pending > 0) return;

  if (IDLE_SHUTDOWN_MINUTES <= 0) return; // never idle out (appliance default)
  const now = Date.now();
  if (!shouldIdleShutdown({
    now,
    lastUsedAt: lastUsedModelTime,
    startedAt: llamaStartedAt,
    idleMinutes: IDLE_SHUTDOWN_MINUTES,
  })) return;
  {
    const idleMs = now - Math.max(lastUsedModelTime || 0, llamaStartedAt || 0);
    const msg = `Idle shutdown: no requests for ${Math.round(idleMs / 60_000)} minutes. Stopping llama-server to save resources.`;
    console.log(`[idle] ${msg}`);
    addLog('system', msg);
    idleShutdown = true;
    intentionalStop = true;
    await stopLlamaServer();
    intentionalStop = false;
  }
}, IDLE_CHECK_INTERVAL);

// Source-install-only ds4 auto-update scheduler. Package installations use
// signed APT and never instantiate or schedule the git builder. Source mode
// evaluates every 30 min but only runs a check/cycle
// once the configured interval (config.ds4.update.intervalHours, default 6h) has
// elapsed since the last check. Disabled via config.ds4.update.enabled === false;
// auto-apply (build+smoke+swap on a new commit) via config.ds4.update.autoApply
// (default on). Smoke+swap are idle-gated inside the updater, so a busy box only
// builds (memory-light) and defers the memory-hungry swap. Never runs two updates
// at once (shares the ds4UpdateInFlight guard with the manual apply endpoint).
const DS4_UPDATE_TICK_MS = 30 * 60_000;
if (DISTRIBUTION_POLICY.ds4SelfUpdateAllowed) {
  setInterval(async () => {
    const u = config?.ds4?.update || {};
    if (u.enabled === false) return;
    if (ds4UpdateInFlight) return;
    const intervalMs = (Number(u.intervalHours) > 0 ? Number(u.intervalHours) : 6) * 3_600_000;
    const lastCheck = getDs4Updater().getStatus().lastCheck || 0;
    if (Date.now() - lastCheck < intervalMs) return;
    ds4UpdateInFlight = true;
    try {
      await getDs4Updater().runCycle({ autoApply: u.autoApply !== false });
    } catch (e) {
      console.error('[ds4-update] scheduled cycle failed', e);
    } finally {
      ds4UpdateInFlight = false;
    }
  }, DS4_UPDATE_TICK_MS).unref?.();
}

// Graceful shutdown with forced exit timeout
function shutdownWithTimeout(signal) {
  console.log(`Received ${signal}, shutting down...`);
  const forceExit = setTimeout(() => {
    console.log('Shutdown timeout, forcing exit');
    process.exit(1);
  }, 10000);
  forceExit.unref();
  Promise.allSettled([
    stopLlamaServer({ explicitReclaim: false }),
    stopEmbedServer(),
    decisionSupervisor.stop(),
    stopDs4Server(),
    stopStrataServer(),
  // Last, and only after the engine is down: the rpc-server outlives an abrupt manager
  // exit otherwise, holding VRAM on a card whose owner is gone.
  ]).then(() => stopRpcServer('llama-manager is shutting down')).finally(() => process.exit(0));
}

process.on('SIGTERM', () => shutdownWithTimeout('SIGTERM'));
process.on('SIGINT', () => shutdownWithTimeout('SIGINT'));
