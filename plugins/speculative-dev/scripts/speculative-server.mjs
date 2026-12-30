#!/usr/bin/env node
/**
 * Speculative Dev Sidecar HTTP + SSE Server
 * =========================================
 *
 * Serves the Right Auxiliary Pane Inbox UI (`ui/index.html`) and JSON/SSE API
 * on `127.0.0.1:4778` (and `ANTIGRAVITY_SIDECAR_WEB_PORT` when launched as a
 * managed Antigravity sidecar). Re-reads disk state cleanly so hooks, CLI, and
 * side-pane UI stay synchronized in real time.
 *
 * Security hardening for localhost sidecar:
 *   - No wildcard CORS headers.
 *   - Strict loopback Host header allowlist (blocks DNS rebinding) with
 *     Antigravity sidecar proxy + `ANTIGRAVITY_SIDECAR_UI_TOKEN` support.
 *   - Strict loopback/sidecar Origin & Sec-Fetch-Site validation.
 *   - Strict `Content-Type: application/json` enforcement on POST endpoints.
 *   - Per-launch random CSRF token (`x-speculative-csrf`) required on all
 *     state-mutating POST routes, injected into served UI HTML via `<meta>`.
 *   - Arbitrary `testCommand` execution over HTTP is forbidden; `/verify` only
 *     runs auto-detected allowlisted repo test commands non-blockingly.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  clearAdcTokenCache,
  clearKeychainCache,
  isAdcReauthError,
  resolveDecisionsAuth,
  resolveDefaultAdcFilePath,
  resolveVertexAdcToken,
} from './decisions-client.mjs';
import { VALID_CROSS_REVIEW_TIERS } from './cross-review-gate.mjs';
import { fetchFleetBuildLogs, normalizeExecutorConfig, probeFleetJobs } from './fleet-executor.mjs';
import { findGitRootFast, hasUserTurnFast, scanBrainActivity } from './harvester.mjs';
import { resolveAgyModelSlug } from './ideator.mjs';
import {
  DEFAULT_STATE_PATH,
  DEFAULT_USER_CONFIG_PATH,
  PLUGIN_ROOT,
  buildViewPayload,
  clearStaleProposalAuthError,
  getBudgetSnapshot,
  isAdcAuthErrorText,
  isRepoIgnored,
  loadConfig,
  normalizeBacklogConfig,
  normalizeBacklogState,
  normalizePreferences,
  readJsonSafe,
  readState,
  releaseSpawnInflight,
  resolveProposalExpiryAnchorMs,
  todayKey,
  tryClaimSpawnInflight,
  withStateFileLock,
  writeState,
} from './ledger.mjs';
import {
  buildMonitorSnapshot,
  createMonitorRegistry,
  normalizeRepoRelativeFile,
  resolveRepoCanonicalKey,
} from './swarm-monitor.mjs';
import {
  buildFederatedWorkGraph,
  closeWorkNodeInState,
  collectFederatedRepoPaths,
  promoteWorkNodeToProposalInState,
  reconcileFederatedClosure,
  reopenWorkNodeInState,
} from './federated-backlog.mjs';
import {
  VALID_EXECUTOR_PREFERENCES,
  buildDagSchedule,
  buildHandoffContextSnapshot,
  buildTakeoverBrief,
  normalizeExecutorPreference,
} from './dag-scheduler.mjs';
import {
  buildMergeTrainSnapshot,
  healReadyBranch,
  inspectReadyBranchTrainState,
  isSpecWorktreePath,
  runMergeTrain,
  runProposalCrossAudit,
} from './merge-train.mjs';
import {
  addBacklogItem,
  addMemoryRule,
  adoptProposal,
  clearAllProposals,
  discardProposal,
  discoverBacklogRepos,
  dismissAllStaleProposals,
  dismissDiscardBlock,
  drainBuildQueue,
  enqueueSpeculativeBuild,
  flushWorktreeForProposalAsync,
  forgetMemoryRule,
  getProposalSpecPreview,
  launchExecutionWave,
  launchSpeculativeBuild,
  launchSpeculativeTournament,
  pinMemoryRule,
  pinProposal,
  pollActiveBuildsAndDrain,
  promoteQueuedBuild,
  rateProposal,
  reconcileBuildsOnStartup,
  refineSpeculativeProposal,
  refreshTasteMemory,
  registerBacklogRepo,
  removeBacklogItem,
  restoreDiscardBlockItem,
  restoreProposal,
  resumeSpeculativeBuild,
  runBacklogIdeationSweep,
  runCrossReviewForProposal,
  runProposalRotSweep,
  runSpeculativeScan,
  runValidityCheck,
  saveProposalSpecToRepo,
  setProposalExecutorPreference,
  setSpeculativeMode,
  startProposalDiscussion,
  submitDiscardBlockFeedback,
  syncRepoBacklog,
  unqueueSpeculativeBuild,
  unregisterBacklogRepo,
  updateBacklogItem,
  updateSpeculativeAutoship,
  updateSpeculativeBudget,
  updateSpeculativePreferences,
  withStateMutationLock,
} from './runner.mjs';

const __filename = fileURLToPath(import.meta.url);
export const UI_INDEX_PATH = path.join(PLUGIN_ROOT, 'ui', 'index.html');
const MAX_BODY_BYTES = 256 * 1024;
const MAX_SSE_CLIENTS = 6;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const SUBDOMAIN_LOCALHOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+localhost$/;
const PORT_DIGITS_RE = /^[1-9]\d{0,4}$/;
const QUOTA_SNAPSHOT_MAX_AGE_MS = 30 * 60_000;
const QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS = 60_000;
const QUOTA_EFFORT_SUFFIX_RE = /\s+(?:xhigh|high|medium|low|max|none|minimal|extra)$/;

function normalizeQuotaModelKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/[()_.\-/:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Fail-open check against the optional quota-governor cache (`state.json`).
 * Matches exact resolved effort tiers first; falls back to base-model matching
 * only when no group lists the exact tier. Rejects future timestamps past clock skew,
 * stale snapshots (>30m), symlinks, and non-numeric/out-of-range fractions.
 */
export function isQuotaGovernorConstrained(
  modelRef,
  { env = process.env, nowMs = Date.now(), statePath = '' } = {},
) {
  try {
    const resolvedPath =
      String(statePath || env?.AGY_QUOTA_STATE_PATH || '').trim() ||
      path.join(env?.HOME || os.homedir(), '.cache', 'agy-quota-governor', 'state.json');
    const st = fs.lstatSync(resolvedPath);
    if (!st.isFile()) return false;
    const snap = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
    if (!snap || !Array.isArray(snap.groups)) return false;
    const fetchedMs = Date.parse(snap.fetchedAt || '');
    const ageMs = nowMs - fetchedMs;
    if (
      !Number.isFinite(fetchedMs) ||
      ageMs < -QUOTA_SNAPSHOT_MAX_FUTURE_SKEW_MS ||
      ageMs > QUOTA_SNAPSHOT_MAX_AGE_MS
    ) {
      return false;
    }

    const reqKey = normalizeQuotaModelKey(modelRef);
    const reqEffort = reqKey.match(QUOTA_EFFORT_SUFFIX_RE)?.[0]?.trim() || '';
    const exactKeys = new Set();
    const baseKeys = new Set();
    const addRef = (ref, allowExact = true) => {
      const k = normalizeQuotaModelKey(ref);
      if (!k) return;
      const b = k.replace(QUOTA_EFFORT_SUFFIX_RE, '').trim();
      if (b) baseKeys.add(b);
      if (allowExact) {
        const eff = k.match(QUOTA_EFFORT_SUFFIX_RE)?.[0]?.trim() || '';
        // If caller requested a specific effort, never put a bare/different-effort alias in exactKeys.
        if (eff === reqEffort) {
          exactKeys.add(k);
        }
      }
    };
    addRef(modelRef, true);
    if (Array.isArray(snap.models)) {
      for (const m of snap.models) {
        const sk = normalizeQuotaModelKey(m?.slug);
        const dk = normalizeQuotaModelKey(m?.display);
        const sb = sk.replace(QUOTA_EFFORT_SUFFIX_RE, '').trim();
        const db = dk.replace(QUOTA_EFFORT_SUFFIX_RE, '').trim();
        if (exactKeys.has(sk) || exactKeys.has(dk)) {
          addRef(m?.slug, true);
          addRef(m?.display, true);
        } else if ((sb && baseKeys.has(sb)) || (db && baseKeys.has(db))) {
          addRef(m?.slug, false);
          addRef(m?.display, false);
        }
      }
    }

    const exactGroups = [];
    const baseGroups = [];
    for (const g of snap.groups) {
      const models = Array.isArray(g?.models) ? g.models : [];
      let isExact = false;
      let isBase = false;
      for (const gm of models) {
        const gk = normalizeQuotaModelKey(gm);
        if (!gk) continue;
        if (exactKeys.has(gk)) {
          isExact = true;
          break;
        }
        const gb = gk.replace(QUOTA_EFFORT_SUFFIX_RE, '').trim();
        if (gb && baseKeys.has(gb)) {
          isBase = true;
        }
      }
      if (isExact) exactGroups.push(g);
      else if (isBase) baseGroups.push(g);
    }

    const matchedGroups = exactGroups.length > 0 ? exactGroups : baseGroups;
    for (const g of matchedGroups) {
      for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
        const rawRem = b?.remainingFraction;
        if (typeof rawRem !== 'number' || !Number.isFinite(rawRem) || rawRem < 0 || rawRem > 1) {
          continue;
        }
        const resetMs = b?.resetTime ? Date.parse(b.resetTime) : NaN;
        if (Number.isFinite(resetMs) && nowMs >= resetMs) continue; // expired bucket
        const winSec = b?.windowSec;
        if (Number.isFinite(resetMs) && typeof winSec === 'number' && Number.isFinite(winSec) && winSec > 0) {
          const timeLeft = Math.min(1, Math.max(0, resetMs - nowMs) / (winSec * 1000));
          const pace = rawRem / Math.max(timeLeft, 0.05);
          if (rawRem < 0.05 || (rawRem < 0.35 && pace < 0.80)) return true;
        } else if (rawRem < 0.30) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}
const SIDECAR_ORIGIN_PROTOCOLS = new Set(['sidecar:', 'vscode-webview:', 'antigravity:']);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      const trimmed = raw.trim();
      if (!trimmed) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function computeViewEtag(view, hasStateFile = true) {
  const stable = {
    ...view,
    updatedAt: hasStateFile ? view.updatedAt : null,
    ambient: view.ambient ? { ...view.ambient, lastCheckAt: null } : null,
    monitor: view.monitor ? { ...view.monitor, updatedAt: null } : null,
    workGraph: view.workGraph ? { ...view.workGraph, updatedAt: null } : null,
    scheduler: view.scheduler ? { ...view.scheduler, updatedAt: null } : null,
    mergeTrain: view.mergeTrain ? { ...view.mergeTrain, updatedAt: null } : null,
  };
  return crypto.createHash('sha1').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

function etagMatchesHeader(ifNoneMatch, etag) {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch.trim()) return false;
  return ifNoneMatch
    .split(',')
    .map((part) => part.trim().replace(/^W\//, '').replace(/^"|"$/g, ''))
    .some((candidate) => candidate === '*' || candidate === etag);
}

function statMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function safeTokenEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLoopbackHostname(host) {
  const normalized = String(host || '').trim().toLowerCase();
  if (!normalized || normalized.length > 253) return false;
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  return SUBDOMAIN_LOCALHOST_RE.test(normalized);
}

function parseHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw || /\s/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const idx = raw.indexOf(']');
    if (idx === -1) return null;
    const host = raw.slice(0, idx + 1);
    const rest = raw.slice(idx + 1);
    if (!rest) return { host, port: 80 };
    if (!rest.startsWith(':')) return null;
    const portStr = rest.slice(1);
    if (!PORT_DIGITS_RE.test(portStr)) return null;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const firstColon = raw.indexOf(':');
  if (firstColon === -1) return { host: raw, port: 80 };
  if (raw.indexOf(':', firstColon + 1) !== -1) return null;
  const host = raw.slice(0, firstColon);
  const portStr = raw.slice(firstColon + 1);
  if (!host || !PORT_DIGITS_RE.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export function createSpeculativeServer(options = {}) {
  const statePath = options.statePath || DEFAULT_STATE_PATH;
  const userConfigPath = options.userConfigPath || DEFAULT_USER_CONFIG_PATH;
  const defaultsPath = options.defaultsPath;
  const uiIndexPath = options.uiIndexPath || UI_INDEX_PATH;
  const env = options.env || process.env;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const csrfToken = options.csrfToken || crypto.randomBytes(24).toString('hex');
  const serverBootId =
    typeof options.serverBootId === 'string' && options.serverBootId.trim()
      ? options.serverBootId.trim()
      : crypto.randomBytes(6).toString('hex');
  const sidecarUiToken = String(options.sidecarUiToken ?? env.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '').trim();

  let cachedUiStatKey = '';
  let cachedUiHash = '';
  function computeUiHashFromBuffer(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
  }
  function getUiHash() {
    try {
      const st = fs.statSync(uiIndexPath);
      const statKey = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
      if (statKey === cachedUiStatKey && cachedUiHash) {
        return cachedUiHash;
      }
      const buf = fs.readFileSync(uiIndexPath);
      cachedUiStatKey = statKey;
      cachedUiHash = computeUiHashFromBuffer(buf);
      return cachedUiHash;
    } catch {
      cachedUiStatKey = '';
      cachedUiHash = '';
      return '';
    }
  }
  const sseClients = new Set();
  const activeVerifications = new Set();
  const activeReviews = new Set();
  const activeHeals = new Set();
  const activeAudits = new Set();
  let mergeTrainInFlight = false;
  const activeResumes = new Set();
  const activeRefines = new Set();
  const activeDiscussions = new Set();
  const monitorRegistry = createMonitorRegistry(options.monitorOptions || {});
  const monitorGitCache = new Map();
  let cachedLsConversations = Array.isArray(options.initialLsConversations)
    ? options.initialLsConversations
    : [];
  let cachedFleetJobs = Array.isArray(options.initialFleetJobs)
    ? options.initialFleetJobs
    : [];
  let externalMonitorSeq = 0;
  let lastExternalMonitorRefreshMs = 0;
  let externalMonitorInFlight = false;
  let monitorBroadcastTimer = null;
  let cachedMonitorKey = '';
  let cachedMonitorSnap = null;
  let cachedMonitorAtMs = 0;
  let workGraphSeq = 0;
  let cachedWorkGraphKey = '';
  let cachedWorkGraphSnap = null;
  let cachedWorkGraphAtMs = 0;
  const authOpts = {};
  if (typeof options.readKeychainImpl === 'function') {
    authOpts.readKeychainImpl = options.readKeychainImpl;
  }
  if (typeof options.execFileSyncImpl === 'function') {
    authOpts.execFileSyncImpl = options.execFileSyncImpl;
  }
  if (typeof options.platform === 'string') {
    authOpts.platform = options.platform;
  }
  const hasAuthOpts = Object.keys(authOpts).length > 0;

  const initialCfg = loadConfig({ userConfigPath, defaultsPath });
  const initialDiskState = readState(statePath);
  const ambientEnabled =
    options.ambient === true ||
    (options.ambient !== false &&
      options.ambientDefault === true &&
      initialCfg.harvester?.ambientEnabled !== false &&
      !/^(1|true)$/i.test(String(env.SPECULATIVE_DEV_DISABLE_AMBIENT || '').trim()));
  const ambientPollIntervalMs = Math.max(
    100,
    Number(options.ambientPollIntervalMs ?? initialCfg.harvester?.ambientPollIntervalMs ?? 20_000),
  );
  const buildPollIntervalMs =
    options.buildPollIntervalMs !== undefined
      ? Math.max(50, Number(options.buildPollIntervalMs) || 0)
      : options.buildPoll === true || (!ambientEnabled && options.ambientDefault === true)
        ? Math.max(1000, Number(initialCfg.harvester?.buildPollIntervalMs ?? initialCfg.harvester?.ambientPollIntervalMs ?? 20_000))
        : 0;
  const ambientSettleMs = Math.max(0, Number(options.ambientSettleMs ?? 0));
  const ambientStartupDelayMs = Math.max(0, Number(options.ambientStartupDelayMs ?? 3_000));

  const ambientState = {
    enabled: Boolean(ambientEnabled),
    listening: Boolean(ambientEnabled),
    scanning: false,
    validityChecking: false,
    backlogIdeating: false,
    inFlightTokensApprox: 0,
    inFlightAgyTokensApprox: 0,
    inFlightDecisionTokensApprox: 0,
    pollIntervalMs: ambientPollIntervalMs,
    lastCheckAt: null,
    lastAmbientScanAt: initialDiskState.lastScanAt || null,
    lastValidityCheckAt: initialDiskState.lastValidityCheckAt || null,
    lastBacklogIdeationAt: initialDiskState.lastBacklogIdeationAt || null,
    lastTriggerReason: '',
    lastScanSummary: initialDiskState.lastScanSummary || '',
    lastValiditySummary: initialDiskState.lastValiditySummary || '',
    lastBacklogIdeationSummary: initialDiskState.lastBacklogIdeationSummary || '',
    lastRotSweepAt: initialDiskState.lastRotSweepAt || null,
    lastRotSweepSummary: initialDiskState.lastRotSweepSummary || '',
  };

  let closed = false;
  let ambientInFlight = false;
  let validityInFlight = false;
  let activeValidityPromise = null;
  let backlogIdeationInFlight = false;
  let activeBacklogIdeationPromise = null;
  let rotSweepInFlight = false;
  let buildPollInFlight = false;
  let reauthInProgress = false;
  let lastReauthError = '';
  let reauthChild = null;
  let reauthTimeoutTimer = null;
  let pendingAmbientTrigger = null;
  let pendingValidityTrigger = null;
  let pendingBacklogIdeationTrigger = null;
  let brainBaselineInitialized = false;
  let lastGlobalAmbientMs = 0;
  let lastReadyBranchAuditMs = 0;
  let lastValidityMs = 0;
  let lastBacklogIdeationMs = 0;
  let lastBacklogIdeationFailedAtMs = 0;
  let lastBacklogIdeationFailedStateMtimeMs = 0;
  let lastRotSweepMs = 0;
  let lastValidityFailedAtMs = 0;
  let lastValidityFailedStateMtimeMs = 0;
  let nextScanSeq = 0;
  const activeOpKeys = new Set();
  const activeScanTokens = new Map();
  const activeScanDecisionTokens = new Map();
  const seenTranscriptMtimes = new Map();
  const lastAmbientRunByKey = new Map();
  const lastAmbientRunByConv = new Map();

  function setScanInFlightTokens(scanKey, progressOrTokens) {
    let agyVal = 0;
    let decVal = 0;
    if (progressOrTokens && typeof progressOrTokens === 'object') {
      const hasSplit =
        progressOrTokens.approxAgyTokens !== undefined ||
        progressOrTokens.approxDecisionTokens !== undefined;
      if (hasSplit) {
        agyVal = Math.max(0, Math.round(Number(progressOrTokens.approxAgyTokens) || 0));
        decVal = Math.max(0, Math.round(Number(progressOrTokens.approxDecisionTokens) || 0));
      } else {
        agyVal = Math.max(0, Math.round(Number(progressOrTokens.approxTokens) || 0));
      }
    } else {
      agyVal = Math.max(0, Math.round(Number(progressOrTokens) || 0));
    }
    if (agyVal > 0) activeScanTokens.set(scanKey, agyVal);
    else activeScanTokens.delete(scanKey);
    if (decVal > 0) activeScanDecisionTokens.set(scanKey, decVal);
    else activeScanDecisionTokens.delete(scanKey);
    let agyTotal = 0;
    for (const v of activeScanTokens.values()) agyTotal += v;
    let decTotal = 0;
    for (const v of activeScanDecisionTokens.values()) decTotal += v;
    ambientState.inFlightAgyTokensApprox = agyTotal;
    ambientState.inFlightTokensApprox = agyTotal;
    ambientState.inFlightDecisionTokensApprox = decTotal;
  }

  function resolveEffectiveValidityMs(state) {
    const diskValidityIso = state?.lastValidityCheckAt || state?.validityCheck?.lastCheckAt || null;
    const diskValidityMs = diskValidityIso ? Date.parse(diskValidityIso) : 0;
    const validDiskMs = Number.isFinite(diskValidityMs) && diskValidityMs > 0 ? diskValidityMs : 0;
    if (validityInFlight || activeValidityPromise) {
      return Math.max(lastValidityMs || 0, validDiskMs);
    }
    if (validDiskMs > 0) {
      return validDiskMs;
    }
    if (lastValidityFailedAtMs > 0 && statMtimeMs(statePath) === lastValidityFailedStateMtimeMs) {
      return lastValidityFailedAtMs;
    }
    return 0;
  }

  function resolveEffectiveBacklogIdeationMs(state) {
    const diskIso = state?.lastBacklogIdeationAt || state?.backlogIdeation?.lastRunAt || null;
    const diskMs = diskIso ? Date.parse(diskIso) : 0;
    const validDiskMs = Number.isFinite(diskMs) && diskMs > 0 ? diskMs : 0;
    if (backlogIdeationInFlight || activeBacklogIdeationPromise) {
      return Math.max(lastBacklogIdeationMs || 0, validDiskMs);
    }
    if (validDiskMs > 0) {
      return validDiskMs;
    }
    if (
      lastBacklogIdeationFailedAtMs > 0 &&
      statMtimeMs(statePath) === lastBacklogIdeationFailedStateMtimeMs
    ) {
      return lastBacklogIdeationFailedAtMs;
    }
    return 0;
  }

  function resolveEffectiveRotSweepMs(state) {
    const diskRotIso = state?.lastRotSweepAt || state?.rotTracker?.lastSweepAt || null;
    const diskRotMs = diskRotIso ? Date.parse(diskRotIso) : 0;
    const validDiskMs = Number.isFinite(diskRotMs) && diskRotMs > 0 ? diskRotMs : 0;
    if (rotSweepInFlight) {
      return Math.max(lastRotSweepMs || 0, validDiskMs);
    }
    return validDiskMs;
  }

  function buildAmbientSnapshot(state, config) {
    const cooldownMin = Math.max(0, Number(config?.harvester?.scanCooldownMinutes ?? 15));
    const diskLastMs = state?.lastScanAt ? Date.parse(state.lastScanAt) : 0;
    const lastMs = Math.max(lastGlobalAmbientMs || 0, Number.isFinite(diskLastMs) ? diskLastMs : 0);
    const nextScanEligibleAt =
      ambientState.listening && cooldownMin > 0 && lastMs > 0
        ? new Date(lastMs + cooldownMin * 60_000).toISOString()
        : null;
    const validityEnabled = config?.harvester?.validityCheckEnabled !== false;
    const validityRaw = Number(config?.harvester?.validityCheckMinutes ?? 10);
    const validityIntervalMin = Number.isFinite(validityRaw)
      ? Math.max(0, Math.min(180, Math.round(validityRaw)))
      : 10;
    const effectiveValidityMs = resolveEffectiveValidityMs(state);
    const nextValidityCheckAt =
      ambientState.listening && validityEnabled && validityIntervalMin > 0 && effectiveValidityMs > 0
        ? new Date(effectiveValidityMs + validityIntervalMin * 60_000).toISOString()
        : null;
    const backlogCfg = normalizeBacklogConfig(config?.backlog || {});
    const backlogIdeationEnabled = backlogCfg.enabled && backlogCfg.ideationEnabled;
    const backlogIdeationIntervalMin = backlogCfg.ideationIntervalMinutes;
    const effectiveBacklogMs = resolveEffectiveBacklogIdeationMs(state);
    const nextBacklogIdeationAt =
      ambientState.listening &&
      backlogIdeationEnabled &&
      backlogIdeationIntervalMin > 0 &&
      effectiveBacklogMs > 0
        ? new Date(effectiveBacklogMs + backlogIdeationIntervalMin * 60_000).toISOString()
        : null;
    const rotSweepRaw = Number(config?.harvester?.rotSweepMinutes ?? 5);
    const rotSweepMinutes = Number.isFinite(rotSweepRaw)
      ? Math.max(0, Math.min(180, Math.round(rotSweepRaw)))
      : 5;
    const effectiveRotMs = resolveEffectiveRotSweepMs(state);
    const nextRotSweepAt =
      (ambientState.listening || buildPollIntervalMs > 0) && rotSweepMinutes > 0 && effectiveRotMs > 0
        ? new Date(effectiveRotMs + rotSweepMinutes * 60_000).toISOString()
        : null;
    return {
      ...ambientState,
      lastScanSummary: ambientState.lastScanSummary || state?.lastScanSummary || '',
      lastValiditySummary: ambientState.lastValiditySummary || state?.lastValiditySummary || '',
      lastBacklogIdeationSummary:
        ambientState.lastBacklogIdeationSummary || state?.lastBacklogIdeationSummary || '',
      verifyingProposalIds: Array.from(activeVerifications),
      reviewingProposalIds: Array.from(activeReviews),
      scanCooldownMinutes: cooldownMin,
      nextScanEligibleAt,
      validityCheckMinutes: validityIntervalMin,
      nextValidityCheckAt,
      backlogIdeationMinutes: backlogIdeationIntervalMin,
      nextBacklogIdeationAt,
      rotSweepMinutes,
      nextRotSweepAt,
      uiHash: getUiHash(),
      serverBootId,
    };
  }

  function scheduleMonitorBroadcast() {
    if (closed || sseClients.size === 0 || monitorBroadcastTimer) return;
    monitorBroadcastTimer = setTimeout(() => {
      monitorBroadcastTimer = null;
      if (!closed && sseClients.size > 0) {
        try {
          broadcast(getFreshView());
        } catch {
          // non-fatal
        }
      }
    }, 150);
    monitorBroadcastTimer.unref?.();
  }

  async function refreshExternalMonitorSources({ force = false } = {}) {
    if (closed || externalMonitorInFlight) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastExternalMonitorRefreshMs < 15_000) return;
    const inTestRunner = Boolean(
      process.env.NODE_TEST_CONTEXT ||
        env.NODE_TEST_CONTEXT ||
        process.env.VITEST ||
        process.env.JEST_WORKER_ID,
    );
    const hasCustomLs = typeof options.listConversationsImpl === 'function';
    const hasCustomFleet = typeof options.probeFleetJobsImpl === 'function';
    if (inTestRunner && !hasCustomLs && !hasCustomFleet && options.enableExternalMonitorInTests !== true) {
      return;
    }

    externalMonitorInFlight = true;
    lastExternalMonitorRefreshMs = nowMs;
    let changed = false;
    try {
      const cfg = loadConfig({ userConfigPath, defaultsPath });
      // 1. Optional live Antigravity ConversationService/ListConversations
      if (hasCustomLs) {
        try {
          const list = await options.listConversationsImpl();
          if (Array.isArray(list)) {
            const nextJson = JSON.stringify(list);
            if (nextJson !== JSON.stringify(cachedLsConversations)) {
              cachedLsConversations = list;
              changed = true;
            }
          }
        } catch {
          // fail open
        }
      } else {
        const lsAddr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
        const lsCsrf = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
        const fetchFn = options.fetchImpl || globalThis.fetch;
        if (lsAddr && lsCsrf && typeof fetchFn === 'function') {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 2500);
          try {
            const r = await fetchFn(
              `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Connect-Protocol-Version': '1',
                  'x-antigravity-csrf-token': lsCsrf,
                },
                body: JSON.stringify({ pageSize: 20, includeArchived: false }),
                signal: ctrl.signal,
              },
            );
            if (r.ok) {
              const parsed = await r.json().catch(() => null);
              const list = Array.isArray(parsed?.conversations) ? parsed.conversations : [];
              if (JSON.stringify(list) !== JSON.stringify(cachedLsConversations)) {
                cachedLsConversations = list;
                changed = true;
              }
            }
          } catch {
            // fail open
          } finally {
            clearTimeout(t);
          }
        }
      }

      // 2. Optional remote `agy-fleet jobs --json`
      if (hasCustomFleet) {
        try {
          const res = await options.probeFleetJobsImpl(cfg.executor || {});
          const jobs = Array.isArray(res?.jobs) ? res.jobs : Array.isArray(res) ? res : [];
          if (JSON.stringify(jobs) !== JSON.stringify(cachedFleetJobs)) {
            cachedFleetJobs = jobs;
            changed = true;
          }
        } catch {
          // fail open
        }
      } else if (cfg.executor?.mode === 'hybrid' || cfg.executor?.mode === 'fleet' || cfg.executor?.fleetBin) {
        try {
          const res = await probeFleetJobs(cfg.executor || {}, {
            env,
            probeTimeoutMs: 4000,
          });
          if (res.ok && Array.isArray(res.jobs)) {
            if (JSON.stringify(res.jobs) !== JSON.stringify(cachedFleetJobs)) {
              cachedFleetJobs = res.jobs;
              changed = true;
            }
          }
        } catch {
          // fail open
        }
      }

      if (changed) {
        externalMonitorSeq += 1;
        cachedMonitorKey = '';
        scheduleMonitorBroadcast();
      }
    } finally {
      externalMonitorInFlight = false;
    }
  }

  function buildServerMonitorSnapshot(state, config) {
    const nowMs = Date.now();
    const key = [
      statMtimeMs(statePath),
      statMtimeMs(userConfigPath),
      monitorRegistry.getSeq(),
      externalMonitorSeq,
      Array.from(activeVerifications).sort().join(','),
      state?.updatedAt || '',
    ].join('|');
    if (cachedMonitorSnap && cachedMonitorKey === key && nowMs - cachedMonitorAtMs < 2000) {
      return cachedMonitorSnap;
    }
    const snap = buildMonitorSnapshot({
      state,
      config,
      pulses: monitorRegistry.getPulses(nowMs),
      lsConversations: cachedLsConversations,
      fleetJobs: cachedFleetJobs,
      verifyingProposalIds: Array.from(activeVerifications),
      now: new Date(nowMs),
      gitCache: monitorGitCache,
      queryFootprintImpl: options.queryFootprintImpl,
      readDirtyFilesImpl: options.readDirtyFilesImpl,
      readBranchFilesImpl: options.readBranchFilesImpl,
      includeDirtyGit: options.includeDirtyGit !== false,
    });
    cachedMonitorKey = key;
    cachedMonitorSnap = snap;
    cachedMonitorAtMs = nowMs;
    return snap;
  }

  function slimWorkGraphForView(wg) {
    if (!wg || typeof wg !== 'object') return wg;
    return {
      ...wg,
      nodes: Array.isArray(wg.nodes)
        ? wg.nodes.map((n) => {
            const seenNotes = new Set();
            const noteLines = [];
            for (const rawLine of String(n.technicalNotes || '').split('\n')) {
              const cleaned = rawLine.replace(/^what'?s new:\s*/i, '').trim();
              if (!cleaned || /^[^:\s]+\.md:\d+:\s*-\s*\[\s\]\s+/i.test(cleaned)) continue;
              const key = cleaned.toLowerCase();
              if (seenNotes.has(key)) continue;
              seenNotes.add(key);
              noteLines.push(cleaned);
            }
            const displayNotes = noteLines.join(' · ').slice(0, 240);

            const seenLocs = new Set();
            const repoLocations = [];
            for (const src of Array.isArray(n.sources) ? n.sources : []) {
              if (!src || (src.kind !== 'manifest' && src.kind !== 'doc') || !src.file) continue;
              const loc =
                src.kind === 'doc' && Number(src.line) > 0
                  ? `${src.file}:${src.line}`
                  : src.file;
              if (seenLocs.has(loc)) continue;
              seenLocs.add(loc);
              repoLocations.push(loc);
              if (repoLocations.length >= 3) break;
            }

            return {
              id: n.id,
              key: n.key,
              repoPath: n.repoPath,
              repoName: n.repoName,
              title: n.title,
              summary: n.summary,
              ...(displayNotes ? { displayNotes } : {}),
              ...(repoLocations.length > 0 ? { repoLocations } : {}),
              primarySource: n.primarySource,
              sourceKinds: n.sourceKinds,
              files: n.files,
              intentFeature: n.intentFeature,
              priority: n.priority,
              ideaSize: n.ideaSize,
              status: n.status,
              blockedBy: n.blockedBy,
              unblocksCount: n.unblocksCount,
              astFootprint: n.astFootprint,
              linkedProposal: n.linkedProposal,
            };
          })
        : [],
    };
  }

  function buildServerWorkGraphSnapshot(state, config, { force = false } = {}) {
    const nowMs = Date.now();
    const key = [
      statMtimeMs(statePath),
      statMtimeMs(userConfigPath),
      state?.updatedAt || '',
      workGraphSeq,
    ].join('|');
    if (!force && cachedWorkGraphSnap && cachedWorkGraphKey === key && nowMs - cachedWorkGraphAtMs < 4000) {
      return cachedWorkGraphSnap;
    }
    const snap = buildFederatedWorkGraph({
      state,
      config,
      now: new Date(nowMs),
      includeTodos: options.includeWorkGraphTodos !== false,
      includeAstFootprints: options.includeWorkGraphAstFootprints !== false,
      queryInsightsImpl: options.queryInsightsImpl,
      queryFootprintImpl: options.queryFootprintImpl,
      readTodosImpl: options.readTodosImpl,
    });
    cachedWorkGraphKey = key;
    cachedWorkGraphSnap = snap;
    cachedWorkGraphAtMs = nowMs;
    return snap;
  }

  let cachedSchedulerKey = '';
  let cachedSchedulerSnap = null;
  let cachedSchedulerAtMs = 0;
  let mergeTrainSeq = 0;
  let cachedMergeTrainKey = '';
  let cachedMergeTrainSnap = null;
  let cachedMergeTrainAtMs = 0;

  function buildServerSchedulerSnapshot(state, config, monitor, workGraph, { force = false } = {}) {
    const nowMs = Date.now();
    const key = [
      statMtimeMs(statePath),
      statMtimeMs(userConfigPath),
      state?.updatedAt || '',
      monitorRegistry.getSeq(),
      externalMonitorSeq,
      workGraphSeq,
    ].join('|');
    if (
      !force &&
      cachedSchedulerSnap &&
      cachedSchedulerKey === key &&
      nowMs - cachedSchedulerAtMs < 4000
    ) {
      return cachedSchedulerSnap;
    }
    const snap = buildDagSchedule({
      state,
      config,
      monitor,
      workGraph,
      now: new Date(nowMs),
      astFootprintImpl: options.astFootprintImpl || options.queryFootprintImpl,
    });
    cachedSchedulerKey = key;
    cachedSchedulerSnap = snap;
    cachedSchedulerAtMs = nowMs;
    return snap;
  }

  function buildServerMergeTrainSnapshot(state, config, { force = false, repo = '' } = {}) {
    const nowMs = Date.now();
    const cleanRepo = String(repo || '').trim().toLowerCase();
    const key = [
      statMtimeMs(statePath),
      statMtimeMs(userConfigPath),
      state?.updatedAt || '',
      mergeTrainSeq,
      cleanRepo,
    ].join('|');
    if (
      !force &&
      !cleanRepo &&
      cachedMergeTrainSnap &&
      cachedMergeTrainKey === key &&
      nowMs - cachedMergeTrainAtMs < 4000
    ) {
      return cachedMergeTrainSnap;
    }
    const snap = buildMergeTrainSnapshot({
      state,
      config,
      repo: cleanRepo,
      now: new Date(nowMs),
      astFootprintImpl: options.astFootprintImpl || options.queryFootprintImpl,
      readAuditImpl: options.readAuditImpl,
    });
    if (!cleanRepo) {
      cachedMergeTrainKey = key;
      cachedMergeTrainSnap = snap;
      cachedMergeTrainAtMs = nowMs;
    }
    return snap;
  }

  function getFreshView() {
    const config = loadConfig({ userConfigPath, defaultsPath });
    const state = readState(statePath);
    const userRaw = readJsonSafe(userConfigPath);
    if (userRaw && (userRaw.mode === 'propose' || userRaw.mode === 'auto-budget')) {
      state.mode = userRaw.mode;
    }
    const baseView = buildViewPayload(state, config, env, {
      ...(hasAuthOpts ? authOpts : {}),
      inFlightTokensApprox: ambientState.inFlightAgyTokensApprox,
      agyInFlightTokensApprox: ambientState.inFlightAgyTokensApprox,
      decisionInFlightTokensApprox: ambientState.inFlightDecisionTokensApprox,
      ambient: buildAmbientSnapshot(state, config),
    });
    const monitor = buildServerMonitorSnapshot(state, config);
    const workGraph = buildServerWorkGraphSnapshot(state, config);
    const scheduler = buildServerSchedulerSnapshot(state, config, monitor, workGraph);
    const mergeTrain = buildServerMergeTrainSnapshot(state, config);
    return {
      ...baseView,
      decisionsReauthInProgress: Boolean(reauthInProgress),
      ...(lastReauthError ? { decisionsReauthActionError: lastReauthError } : {}),
      monitor,
      workGraph: slimWorkGraphForView(workGraph),
      scheduler,
      mergeTrain,
    };
  }

  function withAmbient(view) {
    if (!view || typeof view !== 'object') return getFreshView();
    const config = loadConfig({ userConfigPath, defaultsPath });
    const diskState = readState(statePath);
    const inFlightAgy = Math.max(0, Math.round(Number(ambientState.inFlightAgyTokensApprox || 0)));
    const inFlightDecision = Math.max(0, Math.round(Number(ambientState.inFlightDecisionTokensApprox || 0)));
    const agyUsed = Number(view.budget?.agyTokensUsed ?? view.budget?.tokensUsed ?? 0);
    const decUsed = Number(view.budget?.decisionTokensUsed || 0);
    const baseLifeAgy =
      view.stats?.lifetimeAgyTokensUsed !== undefined
        ? Number(view.stats.lifetimeAgyTokensUsed || 0)
        : Math.max(agyUsed, Math.max(0, Number(view.stats?.lifetimeTokensUsed || 0) - decUsed));
    const baseLifeDec =
      view.stats?.lifetimeDecisionTokensUsed !== undefined
        ? Number(view.stats.lifetimeDecisionTokensUsed || 0)
        : decUsed;
    const budget = view.budget
      ? {
          ...view.budget,
          inFlightTokensApprox: inFlightAgy,
          agyInFlightTokensApprox: inFlightAgy,
          decisionInFlightTokensApprox: inFlightDecision,
          tokensApproxTotal: agyUsed + inFlightAgy,
          agyTokensApproxTotal: agyUsed + inFlightAgy,
          decisionTokensApproxTotal: decUsed + inFlightDecision,
          lifetimeAgyTokensUsed: Math.max(agyUsed, baseLifeAgy) + inFlightAgy,
          lifetimeDecisionTokensUsed: Math.max(decUsed, baseLifeDec) + inFlightDecision,
          lifetimeTokensUsed:
            Math.max(
              agyUsed + decUsed,
              Number(view.stats?.lifetimeTokensUsed || 0),
              baseLifeAgy + baseLifeDec,
            ) +
            inFlightAgy +
            inFlightDecision,
        }
      : view.budget;
    const ambientSnap = buildAmbientSnapshot(view, config);
    const validityCheck = view.validityCheck
      ? {
          ...view.validityCheck,
          checking: Boolean(ambientState.validityChecking),
          nextCheckAt: ambientSnap.nextValidityCheckAt,
        }
      : view.validityCheck;
    const backlogIdeation = view.backlogIdeation
      ? {
          ...view.backlogIdeation,
          running: Boolean(ambientState.backlogIdeating),
          nextRunAt: ambientSnap.nextBacklogIdeationAt,
        }
      : view.backlogIdeation;
    const rotTracker = view.rotTracker
      ? {
          ...view.rotTracker,
          nextSweepAt: ambientSnap.nextRotSweepAt,
        }
      : view.rotTracker;
    const monitor = buildServerMonitorSnapshot(diskState, config);
    const workGraph = buildServerWorkGraphSnapshot(diskState, config);
    const scheduler = buildServerSchedulerSnapshot(diskState, config, monitor, workGraph);
    const mergeTrain = buildServerMergeTrainSnapshot(diskState, config);
    return {
      ...view,
      decisionsReauthInProgress: Boolean(reauthInProgress),
      ...(lastReauthError ? { decisionsReauthActionError: lastReauthError } : {}),
      budget,
      validityCheck,
      backlogIdeation,
      rotTracker,
      ambient: ambientSnap,
      monitor,
      workGraph: slimWorkGraphForView(workGraph),
      scheduler,
      mergeTrain,
    };
  }

  function computeDiskSig() {
    return `${todayKey()}:${statMtimeMs(statePath)}:${statMtimeMs(userConfigPath)}:${getUiHash()}:${monitorRegistry.getSeq()}:${externalMonitorSeq}`;
  }

  let lastDiskSig = computeDiskSig();

  function broadcast(view = getFreshView()) {
    lastDiskSig = computeDiskSig();
    const enriched = withAmbient(view);
    const frame = `data: ${JSON.stringify(enriched)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
    return enriched;
  }

  const runnerOpts = {
    statePath,
    userConfigPath,
    defaultsPath,
    env,
    fetchImpl: options.fetchImpl,
    agyExecImpl: options.agyExecImpl,
    existsSyncImpl: options.existsSyncImpl,
    fleetExecImpl: options.fleetExecImpl,
    ideator: options.ideator,
    brainDir: options.brainDir,
    brainDirs: options.brainDirs,
    readConversationTokens: options.readConversationTokens,
    readKeychainImpl: options.readKeychainImpl,
    resolveAdcTokenImpl: options.resolveAdcTokenImpl,
    execFileSyncImpl: options.execFileSyncImpl,
    platform: options.platform,
    crossReviewImpl: options.crossReviewImpl,
    requireCrossReview: options.requireCrossReview,
    globalLedgerPath: options.globalLedgerPath,
  };

  const ACTIVE_AUTH_STATUSES = new Set(['proposed', 'queued', 'building', 'ready_branch', 'stale']);

  function stateHasStaleAdcAuthSignals(st) {
    return (
      Boolean(st?.decisionsNeedsReauth) ||
      isAdcAuthErrorText(st?.lastScanError) ||
      (st?.proposals || []).some(
        (p) => p && ACTIVE_AUTH_STATUSES.has(p.status) && clearStaleProposalAuthError(p, { onlyAdc: false }) !== p,
      )
    );
  }

  async function verifyVertexAuthAndReconcile() {
    const config = loadConfig({ userConfigPath, defaultsPath });
    const auth = resolveDecisionsAuth(config.decisions, env, hasAuthOpts ? authOpts : {});
    if (auth.configured && auth.authType === 'vertex') {
      const resolveAdc =
        typeof options.resolveAdcTokenImpl === 'function'
          ? options.resolveAdcTokenImpl
          : resolveVertexAdcToken;
      const adcRes = await resolveAdc({
        env,
        fetchImpl: options.fetchImpl,
        execFileSyncImpl: options.execFileSyncImpl,
        platform: options.platform,
      });
      if (adcRes?.ok && adcRes.accessToken) {
        lastReauthError = '';
        await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const curState = readState(statePath);
            const clearErr = isAdcAuthErrorText(curState.lastScanError);
            const hasAuthErrorProposals = (curState.proposals || []).some(
              (p) =>
                p &&
                ACTIVE_AUTH_STATUSES.has(p.status) &&
                clearStaleProposalAuthError(p, { onlyAdc: false }) !== p,
            );
            const hasAdcAuthErrorProposals = (curState.proposals || []).some(
              (p) =>
                p &&
                p.status === 'proposed' &&
                p.decisionStatus === 'auth_error' &&
                !p.decision &&
                isAdcReauthError(p.decisionError || ''),
            );
            const hadBogusZeroTokenCalls =
              curState.dailyUsage?.authErrorCallsReconciled !== true &&
              Number(curState.dailyUsage?.decisionCalls || 0) > 0 &&
              Number(curState.dailyUsage?.decisionTokensUsed || 0) === 0 &&
              (Boolean(curState.decisionsNeedsReauth) || Boolean(clearErr) || hasAdcAuthErrorProposals);
            if (clearErr || curState.decisionsNeedsReauth || hasAuthErrorProposals || hadBogusZeroTokenCalls) {
              const refunded = hadBogusZeroTokenCalls ? Number(curState.dailyUsage?.decisionCalls || 0) : 0;
              const nextProposals = hasAuthErrorProposals
                ? (curState.proposals || []).map((p) =>
                    p && ACTIVE_AUTH_STATUSES.has(p.status)
                      ? clearStaleProposalAuthError(p, { onlyAdc: false })
                      : p,
                  )
                : curState.proposals;
              writeState(
                {
                  ...curState,
                  decisionsNeedsReauth: false,
                  lastScanStatus: clearErr && curState.lastScanStatus === 'error' ? 'ok' : curState.lastScanStatus,
                  lastScanError: clearErr ? '' : curState.lastScanError,
                  proposals: nextProposals,
                  ...(refunded > 0
                    ? {
                        dailyUsage: {
                          ...curState.dailyUsage,
                          decisionCalls: 0,
                          authErrorCallsReconciled: true,
                        },
                        stats: {
                          ...curState.stats,
                          decisionCallsTotal: Math.max(
                            0,
                            Number(curState.stats?.decisionCallsTotal || 0) - refunded,
                          ),
                        },
                      }
                    : {}),
                },
                statePath,
              );
            }
          }),
        );
        return { verified: true, authError: '', needsReauth: false };
      }
      const authError = adcRes?.error || 'Failed to resolve Google Cloud Vertex AI ADC access token.';
      const needsReauth = Boolean(adcRes?.needsReauth || isAdcReauthError(authError));
      await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const curState = readState(statePath);
          if (curState.lastScanError !== authError || curState.decisionsNeedsReauth !== needsReauth) {
            writeState(
              {
                ...curState,
                decisionsNeedsReauth: needsReauth,
                lastScanStatus: 'error',
                lastScanError: authError,
              },
              statePath,
            );
          }
        }),
      );
      return { verified: false, authError, needsReauth };
    }
    if (auth.configured) {
      lastReauthError = '';
      await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const curState = readState(statePath);
          const clearErr = isAdcAuthErrorText(curState.lastScanError);
          const hasStaleAdcProposals = (curState.proposals || []).some(
            (p) =>
              p &&
              ACTIVE_AUTH_STATUSES.has(p.status) &&
              clearStaleProposalAuthError(p, { onlyAdc: true }) !== p,
          );
          if (curState.decisionsNeedsReauth || clearErr || hasStaleAdcProposals) {
            const nextProposals = hasStaleAdcProposals
              ? (curState.proposals || []).map((p) =>
                  p && ACTIVE_AUTH_STATUSES.has(p.status)
                    ? clearStaleProposalAuthError(p, { onlyAdc: true })
                    : p,
                )
              : curState.proposals;
            writeState(
              {
                ...curState,
                decisionsNeedsReauth: false,
                lastScanStatus:
                  clearErr && curState.lastScanStatus === 'error' ? 'ok' : curState.lastScanStatus,
                lastScanError: clearErr ? '' : curState.lastScanError,
                proposals: nextProposals,
              },
              statePath,
            );
          }
        }),
      );
      return { verified: true, authError: '', needsReauth: false };
    }
    return { verified: false, authError: auth.error || '', needsReauth: false };
  }

  function maybeTriggerPostReauthRescore() {
    if (closed || options.autoRescoreOnReauth === false || ambientState.scanning) return;
    const cfgNow = loadConfig({ userConfigPath, defaultsPath });
    const prefsNow = normalizePreferences(cfgNow.preferences || {});
    const stNow = readState(statePath);
    const unscoredCandidates = (stNow.proposals || []).filter(
      (p) =>
        p &&
        p.status === 'proposed' &&
        !p.decision &&
        p.decisionStatus !== 'api_error' &&
        !isRepoIgnored(p, prefsNow.ignoreRepos),
    );
    if (unscoredCandidates.length === 0) return;
    const scanKey = `reauth-rescore-${++nextScanSeq}`;
    activeOpKeys.add(scanKey);
    ambientState.scanning = true;
    if (sseClients.size > 0 && !closed) broadcast(getFreshView());
    runSpeculativeScan({
      ...runnerOpts,
      workspaceRoot: options.workspaceRoot || env.SPECULATIVE_DEV_WORKSPACE || '',
      brainDir: options.brainDir,
      candidates: unscoredCandidates,
      forceIdeate: false,
      ideator: false,
      reuseExistingScores: true,
      onProgress: (evt = {}) => {
        setScanInFlightTokens(scanKey, evt);
        if (sseClients.size > 0 && !closed) broadcast(getFreshView());
      },
    })
      .then((scanRes) => {
        if (!closed && scanRes?.view) broadcast(scanRes.view);
      })
      .catch(() => {})
      .finally(() => {
        activeOpKeys.delete(scanKey);
        setScanInFlightTokens(scanKey, 0);
        ambientState.scanning =
          ambientInFlight ||
          activeOpKeys.size > 0 ||
          activeScanTokens.size > 0 ||
          activeScanDecisionTokens.size > 0;
        if (!closed) broadcast(getFreshView());
      });
  }

  const adcFilePath = resolveDefaultAdcFilePath(env, options.platform);
  let lastAdcMtimeMs = adcFilePath ? statMtimeMs(adcFilePath) : 0;
  let adcAutoReconcileInFlight = false;
  let pendingAdcReconcile = false;

  function runAdcAutoReconcileIfNeeded() {
    if (closed || reauthInProgress || adcAutoReconcileInFlight) return;
    const cfgNow = loadConfig({ userConfigPath, defaultsPath });
    const authNow = resolveDecisionsAuth(cfgNow.decisions, env, hasAuthOpts ? authOpts : {});
    const stNow = readState(statePath);
    if (!(authNow.configured && authNow.authType === 'vertex' && stateHasStaleAdcAuthSignals(stNow))) {
      return;
    }
    adcAutoReconcileInFlight = true;
    verifyVertexAuthAndReconcile()
      .then((verifyRes) => {
        if (!closed) broadcast(getFreshView());
        if (verifyRes?.verified) {
          maybeTriggerPostReauthRescore();
        }
      })
      .catch(() => {})
      .finally(() => {
        adcAutoReconcileInFlight = false;
        if (pendingAdcReconcile && !closed) {
          pendingAdcReconcile = false;
          clearAdcTokenCache();
          runAdcAutoReconcileIfNeeded();
        }
      });
  }

  let startupReconcileDone = options.reconcileOnStartup === false;
  let debounceTimer = null;
  function checkExternalChange() {
    if (closed || !startupReconcileDone) return;
    const nextAdcMtimeMs = adcFilePath ? statMtimeMs(adcFilePath) : 0;
    if (nextAdcMtimeMs > 0 && nextAdcMtimeMs !== lastAdcMtimeMs) {
      lastAdcMtimeMs = nextAdcMtimeMs;
      clearAdcTokenCache();
      if (adcAutoReconcileInFlight && !reauthInProgress) {
        pendingAdcReconcile = true;
      } else {
        runAdcAutoReconcileIfNeeded();
      }
    }
    const nextSig = computeDiskSig();
    if (nextSig !== lastDiskSig) {
      lastDiskSig = nextSig;
      if (sseClients.size > 0) {
        broadcast(getFreshView());
      }
    }
  }

  function scheduleExternalCheck() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(checkExternalChange, 40);
    debounceTimer.unref?.();
  }

  let fsWatcher = null;
  let uiFsWatcher = null;
  const stateWatchDir = path.dirname(statePath);
  const uiWatchDir = path.dirname(uiIndexPath);
  const sameUiWatchDir = path.resolve(stateWatchDir) === path.resolve(uiWatchDir);
  const uiBase = path.basename(uiIndexPath);

  try {
    if (fs.existsSync(stateWatchDir)) {
      const stateBase = path.basename(statePath);
      const configBase = path.basename(userConfigPath);
      fsWatcher = fs.watch(stateWatchDir, (_eventType, filename) => {
        if (
          filename &&
          filename !== stateBase &&
          filename !== configBase &&
          !(sameUiWatchDir && filename === uiBase)
        ) {
          return;
        }
        scheduleExternalCheck();
      });
      fsWatcher.on?.('error', () => {});
    }
  } catch {
    fsWatcher = null;
  }

  if (!sameUiWatchDir) {
    try {
      if (fs.existsSync(uiWatchDir)) {
        uiFsWatcher = fs.watch(uiWatchDir, (_eventType, filename) => {
          if (filename && filename !== uiBase) return;
          scheduleExternalCheck();
        });
        uiFsWatcher.on?.('error', () => {});
      }
    } catch {
      uiFsWatcher = null;
    }
  }

  const statTimer = setInterval(checkExternalChange, 500);
  statTimer.unref?.();

  const keepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  keepaliveTimer.unref?.();

  const fleetLogsCache = new Map();
  const fleetLogsInFlight = new Map();
  const FLEET_LOGS_CACHE_TTL_MS = 2500;

  function resolveSafeOptionalWorkspace(rawWorkspace) {
    if (typeof rawWorkspace !== 'string' || !rawWorkspace.trim() || rawWorkspace.includes('\0')) {
      return '';
    }
    try {
      const resolved = path.resolve(rawWorkspace.trim());
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return '';
      return findGitRootFast(resolved) || '';
    } catch {
      return '';
    }
  }

  async function executeAmbientScan({
    reason = 'ambient',
    workspaceRoot = '',
    conversationId = '',
  } = {}) {
    if (closed || ambientInFlight) return null;
    ambientInFlight = true;
    ambientState.scanning = true;
    ambientState.lastTriggerReason = reason;
    const scanKey = `ambient-${++nextScanSeq}`;
    const nowMs = Date.now();
    lastGlobalAmbientMs = nowMs;
    const inflightTtlMs = 180_000;
    const claimedGlobalInflight = tryClaimSpawnInflight(statePath, 'scan:global', nowMs, inflightTtlMs);
    const safeWs = resolveSafeOptionalWorkspace(workspaceRoot);
    if (safeWs) lastAmbientRunByKey.set(safeWs, nowMs);
    if (conversationId) lastAmbientRunByConv.set(conversationId, nowMs);
    if (sseClients.size > 0) broadcast(getFreshView());

    try {
      const config = loadConfig({ userConfigPath, defaultsPath });
      const beforeState = readState(statePath);
      const activity = scanBrainActivity({
        brainDir: options.brainDir,
        brainDirs: options.brainDirs,
        trackedSessions: beforeState.sessions,
        lookbackHours: config.harvester?.lookbackHours,
        nowMs,
      });
      for (const item of activity) {
        const prev = seenTranscriptMtimes.get(item.conversationId) || 0;
        if (item.mtimeMs > prev) seenTranscriptMtimes.set(item.conversationId, item.mtimeMs);
      }

      const result = await runSpeculativeScan({
        ...runnerOpts,
        workspaceRoot: '',
        preferredWorkspaceRoot: safeWs,
        brainDir: options.brainDir,
        reuseExistingScores: true,
        dispatchConversation: options.dispatchConversation,
        onProgress: (evt = {}) => {
          setScanInFlightTokens(scanKey, evt);
          if (sseClients.size > 0 && !closed) broadcast(getFreshView());
        },
      });
      setScanInFlightTokens(scanKey, 0);
      ambientState.lastAmbientScanAt = new Date().toISOString();
      ambientState.lastScanSummary = `harvested=${result.harvestedCount} creative=${result.ideatorCount ?? 0} stale=${result.staleMarkedCount ?? 0} scored=${result.scoredCount} reused=${result.reusedScoreCount ?? 0} active=${result.view.activeProposals.length}`;
      try {
        const latestDisk = readState(statePath);
        writeState({ ...latestDisk, lastScanSummary: ambientState.lastScanSummary }, statePath);
      } catch {
        // non-fatal
      }
      log(`[speculative-dev] ambient scan (${reason}): ${ambientState.lastScanSummary}`);
      broadcast(getFreshView());
      return result;
    } catch (err) {
      ambientState.lastScanSummary = `error: ${err?.message || 'scan failed'}`;
      log(`[speculative-dev] ambient scan (${reason}) failed: ${err?.message || err}`);
      return null;
    } finally {
      if (claimedGlobalInflight) {
        releaseSpawnInflight(statePath, 'scan:global', nowMs, inflightTtlMs);
      }
      setScanInFlightTokens(scanKey, 0);
      ambientInFlight = false;
      ambientState.scanning =
        activeOpKeys.size > 0 || activeScanTokens.size > 0 || activeScanDecisionTokens.size > 0;
      if (sseClients.size > 0 && !closed) broadcast(getFreshView());
      if (pendingAmbientTrigger && !closed) {
        const next = pendingAmbientTrigger;
        pendingAmbientTrigger = null;
        setImmediate(() => {
          triggerAmbientScan(next);
        });
      } else if (pendingValidityTrigger && !closed) {
        const next = pendingValidityTrigger;
        pendingValidityTrigger = null;
        setImmediate(() => {
          triggerValidityCheck(next);
        });
      } else if (pendingBacklogIdeationTrigger && !closed) {
        const next = pendingBacklogIdeationTrigger;
        pendingBacklogIdeationTrigger = null;
        setImmediate(() => {
          triggerBacklogIdeation(next);
        });
      }
    }
  }

  function hasEligibleValidityItems(state, config) {
    const prefs = normalizePreferences(config?.preferences || {});
    if (
      (Array.isArray(state?.proposals) ? state.proposals : []).some(
        (p) => p && p.status === 'proposed' && !isRepoIgnored(p, prefs.ignoreRepos),
      )
    ) {
      return true;
    }
    const backlogCfg = normalizeBacklogConfig(config?.backlog || {});
    const backlogState = normalizeBacklogState(state?.backlog);
    for (const reg of backlogCfg.registeredRepos) {
      if (isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos)) continue;
      const stored = backlogState.repos[reg.path];
      if (!stored || !Array.isArray(stored.items)) continue;
      if (stored.items.some((it) => it && (it.status === 'todo' || it.status === 'in_progress'))) {
        return true;
      }
    }
    return false;
  }

  function runServerValidityCheck({ reason = 'cadence', workspaceRoot = '', force = false } = {}) {
    if (activeValidityPromise) {
      return activeValidityPromise.then((res) =>
        res ? { ...res, coalesced: true, view: getFreshView() } : res,
      );
    }
    validityInFlight = true;
    ambientState.validityChecking = true;
    const scanKey = `validity-${reason}-${++nextScanSeq}`;
    lastValidityMs = Date.now();
    if (sseClients.size > 0) broadcast(getFreshView());

    const promise = (async () => {
      let result = null;
      try {
        result = await runValidityCheck({
          ...runnerOpts,
          workspaceRoot,
          force,
          trigger: reason,
          onProgress: (evt = {}) => {
            setScanInFlightTokens(scanKey, evt);
            if (sseClients.size > 0 && !closed) broadcast(getFreshView());
          },
        });
        lastValidityFailedAtMs = 0;
        lastValidityFailedStateMtimeMs = 0;
        const recordedAt = result?.state?.lastValidityCheckAt || new Date().toISOString();
        const parsedRecorded = Date.parse(recordedAt);
        lastValidityMs = Number.isFinite(parsedRecorded) ? parsedRecorded : Date.now();
        ambientState.lastValidityCheckAt = recordedAt;
        ambientState.lastValiditySummary = `checked=${result.checkedProposals}p+${result.checkedBacklogItems}b discarded=${result.discardedCount} status=${result.status}`;
        try {
          const latestDisk = readState(statePath);
          writeState({ ...latestDisk, lastValiditySummary: ambientState.lastValiditySummary }, statePath);
        } catch {
          // non-fatal
        }
        log(`[speculative-dev] validity check (${reason}): ${ambientState.lastValiditySummary}`);
      } catch (err) {
        lastValidityFailedAtMs = Date.now();
        lastValidityFailedStateMtimeMs = statMtimeMs(statePath);
        ambientState.lastValiditySummary = `error: ${err?.message || 'validity check failed'}`;
        log(`[speculative-dev] validity check (${reason}) failed: ${err?.message || err}`);
        throw err;
      } finally {
        activeOpKeys.delete(scanKey);
        setScanInFlightTokens(scanKey, 0);
        validityInFlight = false;
        activeValidityPromise = null;
        ambientState.validityChecking = false;
        if (!result && sseClients.size > 0 && !closed) {
          broadcast(getFreshView());
        }
        if (pendingAmbientTrigger && !closed) {
          const next = pendingAmbientTrigger;
          pendingAmbientTrigger = null;
          setImmediate(() => {
            triggerAmbientScan(next);
          });
        } else if (pendingBacklogIdeationTrigger && !closed) {
          const next = pendingBacklogIdeationTrigger;
          pendingBacklogIdeationTrigger = null;
          setImmediate(() => {
            triggerBacklogIdeation(next);
          });
        }
      }
      const view = closed ? getFreshView() : broadcast(getFreshView());
      return { ...result, view };
    })();

    activeValidityPromise = promise;
    return promise;
  }

  async function executeValidityCheck({ reason = 'cadence', workspaceRoot = '', force = false } = {}) {
    if (closed || validityInFlight || activeValidityPromise) return null;
    if (ambientInFlight) {
      pendingValidityTrigger = pendingValidityTrigger || { reason, workspaceRoot, force };
      return null;
    }
    try {
      return await runServerValidityCheck({ reason, workspaceRoot, force });
    } catch {
      return null;
    }
  }

  function triggerValidityCheck({ reason = 'cadence', workspaceRoot = '', force = false } = {}) {
    if (closed) return false;
    const config = loadConfig({ userConfigPath, defaultsPath });
    const rawInterval = Number(config.harvester?.validityCheckMinutes ?? 10);
    const intervalMin = Number.isFinite(rawInterval)
      ? Math.max(0, Math.min(180, Math.round(rawInterval)))
      : 10;
    if (!force) {
      if (config.harvester?.validityCheckEnabled === false) return false;
      if (intervalMin <= 0) return false;
    }
    const state = readState(statePath);
    if (!hasEligibleValidityItems(state, config)) return false;

    if (!force) {
      const budget = getBudgetSnapshot(state, config);
      if (budget.ideatorCallsRemaining <= 0 || budget.agyTokensRemaining <= 0) return false;
      if (
        config.harvester?.respectQuotaGovernor !== false &&
        isQuotaGovernorConstrained(resolveAgyModelSlug(config.ideator?.model, 'low'), { env })
      ) {
        return false;
      }
    }

    const nowMs = Date.now();
    if (!force && intervalMin > 0) {
      const lastMs = resolveEffectiveValidityMs(state);
      if (lastMs > 0 && nowMs - lastMs < intervalMin * 60_000) return false;
    }

    if (validityInFlight || activeValidityPromise) return false;
    if (ambientInFlight || ambientLaunchTimer) {
      pendingValidityTrigger = { reason, workspaceRoot, force };
      return true;
    }

    clearTimeout(validityLaunchTimer);
    validityLaunchTimer = setTimeout(() => {
      validityLaunchTimer = null;
      if (!closed) void executeValidityCheck({ reason, workspaceRoot, force });
    }, 60);
    validityLaunchTimer.unref?.();
    return true;
  }

  function hasEligibleBacklogIdeationRepos(config) {
    const backlogCfg = normalizeBacklogConfig(config?.backlog || {});
    if (!backlogCfg.enabled || backlogCfg.registeredRepos.length === 0) return false;
    const prefs = normalizePreferences(config?.preferences || {});
    return backlogCfg.registeredRepos.some(
      (reg) =>
        reg?.path &&
        !isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos) &&
        fs.existsSync(reg.path) &&
        fs.existsSync(path.join(reg.path, '.git')),
    );
  }

  function runServerBacklogIdeation({
    reason = 'cadence',
    repo = '',
    allRepos = false,
    reposPerSweep,
    maxIdeasPerRepo,
    ideator,
    ideatorSkippedReason = '',
    force = false,
  } = {}) {
    if (activeBacklogIdeationPromise) {
      return activeBacklogIdeationPromise.then((res) =>
        res ? { ...res, coalesced: true, view: getFreshView() } : res,
      );
    }
    backlogIdeationInFlight = true;
    ambientState.backlogIdeating = true;
    const scanKey = `backlog-ideate-${reason}-${++nextScanSeq}`;
    lastBacklogIdeationMs = Date.now();
    if (sseClients.size > 0) broadcast(getFreshView());

    const promise = (async () => {
      let result = null;
      try {
        result = await runBacklogIdeationSweep({
          ...runnerOpts,
          ...(repo ? { repo } : {}),
          allRepos: Boolean(allRepos),
          ...(reposPerSweep !== undefined ? { reposPerSweep } : {}),
          ...(maxIdeasPerRepo !== undefined ? { maxIdeasPerRepo } : {}),
          ...(ideator !== undefined ? { ideator } : {}),
          ...(ideatorSkippedReason ? { ideatorSkippedReason } : {}),
          force,
          onProgress: (evt = {}) => {
            setScanInFlightTokens(scanKey, evt);
            if (sseClients.size > 0 && !closed) broadcast(getFreshView());
          },
        });
        lastBacklogIdeationFailedAtMs = 0;
        lastBacklogIdeationFailedStateMtimeMs = 0;
        const recordedAt = result?.state?.lastBacklogIdeationAt || new Date().toISOString();
        const parsedRecorded = Date.parse(recordedAt);
        lastBacklogIdeationMs = Number.isFinite(parsedRecorded) ? parsedRecorded : Date.now();
        ambientState.lastBacklogIdeationAt = recordedAt;
        ambientState.lastBacklogIdeationSummary = result?.summary || '';
        log(`[speculative-dev] backlog sweep (${reason}): ${ambientState.lastBacklogIdeationSummary || result?.status}`);
      } catch (err) {
        lastBacklogIdeationFailedAtMs = Date.now();
        lastBacklogIdeationFailedStateMtimeMs = statMtimeMs(statePath);
        ambientState.lastBacklogIdeationSummary = `error: ${err?.message || 'backlog sweep failed'}`;
        log(`[speculative-dev] backlog sweep (${reason}) failed: ${err?.message || err}`);
        throw err;
      } finally {
        activeOpKeys.delete(scanKey);
        setScanInFlightTokens(scanKey, 0);
        backlogIdeationInFlight = false;
        activeBacklogIdeationPromise = null;
        ambientState.backlogIdeating = false;
        if (!result && sseClients.size > 0 && !closed) {
          broadcast(getFreshView());
        }
        if (pendingAmbientTrigger && !closed) {
          const next = pendingAmbientTrigger;
          pendingAmbientTrigger = null;
          setImmediate(() => {
            triggerAmbientScan(next);
          });
        } else if (pendingValidityTrigger && !closed) {
          const next = pendingValidityTrigger;
          pendingValidityTrigger = null;
          setImmediate(() => {
            triggerValidityCheck(next);
          });
        }
      }
      const view = closed ? getFreshView() : broadcast(getFreshView());
      return { ...result, view };
    })();

    activeBacklogIdeationPromise = promise;
    return promise;
  }

  async function executeBacklogIdeation(opts = {}) {
    if (closed || backlogIdeationInFlight || activeBacklogIdeationPromise) return null;
    if (ambientInFlight || validityInFlight) {
      pendingBacklogIdeationTrigger = pendingBacklogIdeationTrigger || opts;
      return null;
    }
    try {
      return await runServerBacklogIdeation(opts);
    } catch {
      return null;
    }
  }

  function triggerBacklogIdeation({
    reason = 'cadence',
    repo = '',
    allRepos = false,
    force = false,
  } = {}) {
    if (closed) return false;
    const config = loadConfig({ userConfigPath, defaultsPath });
    const backlogCfg = normalizeBacklogConfig(config.backlog || {});
    const intervalMin = backlogCfg.ideationIntervalMinutes;
    if (!force) {
      if (!backlogCfg.enabled || !backlogCfg.ideationEnabled || intervalMin <= 0) return false;
    }
    if (!repo && !hasEligibleBacklogIdeationRepos(config)) return false;

    const auth = resolveDecisionsAuth(
      config.decisions || {},
      env,
      hasAuthOpts ? authOpts : undefined,
    );
    if (!force && !auth.configured) return false;

    const state = readState(statePath);
    let promotionOnly = false;
    let ideatorSkippedReason = '';
    if (!force) {
      const budget = getBudgetSnapshot(state, config);
      if (budget.decisionBudgetExhausted) {
        return false;
      }
      // Allow the 4-hour cadence to proceed in zero-ideation promotion-only mode even
      // when daily ideation calls/AGY tokens are exhausted or quota governor is constrained,
      // so high-value backlog items still surface during heavy session-ideation days.
      if (budget.ideatorCallsRemaining <= 0) {
        promotionOnly = true;
        ideatorSkippedReason = 'Daily ideation call cap reached (gap ideation skipped; promoted existing backlog items).';
      } else if (budget.agyTokensRemaining <= 0) {
        promotionOnly = true;
        ideatorSkippedReason = 'Daily AGY token limit reached (gap ideation skipped; promoted existing backlog items).';
      } else if (
        config.harvester?.respectQuotaGovernor !== false &&
        isQuotaGovernorConstrained(
          resolveAgyModelSlug(config.ideator?.model, config.ideator?.thinkingLevel || 'medium'),
          { env },
        )
      ) {
        promotionOnly = true;
        ideatorSkippedReason = 'Daily quota governor constrained (gap ideation skipped; promoted existing backlog items).';
      }
      const lastMs = resolveEffectiveBacklogIdeationMs(state);
      if (lastMs > 0 && Date.now() - lastMs < intervalMin * 60_000) return false;
    }

    const triggerOpts = {
      reason,
      repo,
      allRepos,
      ...(promotionOnly ? { ideator: false, ideatorSkippedReason } : {}),
      force,
    };

    if (backlogIdeationInFlight || activeBacklogIdeationPromise) return false;
    if (ambientInFlight || ambientLaunchTimer || validityInFlight || validityLaunchTimer) {
      pendingBacklogIdeationTrigger = triggerOpts;
      return true;
    }

    clearTimeout(backlogIdeationLaunchTimer);
    backlogIdeationLaunchTimer = setTimeout(() => {
      backlogIdeationLaunchTimer = null;
      if (!closed) void executeBacklogIdeation(triggerOpts);
    }, 60);
    backlogIdeationLaunchTimer.unref?.();
    return true;
  }

  async function executeRotSweep({ reason = 'cadence', force = false } = {}) {
    if (closed || rotSweepInFlight) return null;
    rotSweepInFlight = true;
    try {
      const res = await runProposalRotSweep({
        ...runnerOpts,
        force,
        checkDeletedBranches: options.checkDeletedBranches,
        checkMergeRot: options.checkMergeRot,
      });
      if (res.skipped) return res;
      const nowIso = new Date().toISOString();
      lastRotSweepMs = Date.now();
      ambientState.lastRotSweepAt = res.state?.lastRotSweepAt || nowIso;
      ambientState.lastRotSweepSummary = res.summary || '';
      if (!closed && (res.changed || force)) {
        log(`[speculative-dev] rot sweep (${reason}): ${res.summary}`);
        broadcast(res.view);
      }
      return res;
    } catch (err) {
      log(`[speculative-dev] rot sweep (${reason}) failed: ${err?.message || err}`);
      return null;
    } finally {
      rotSweepInFlight = false;
    }
  }

  function triggerRotSweep({ reason = 'cadence', force = false } = {}) {
    if (closed) return false;
    const config = loadConfig({ userConfigPath, defaultsPath });
    const rawInterval = Number(config.harvester?.rotSweepMinutes ?? 5);
    const intervalMin = Number.isFinite(rawInterval)
      ? Math.max(0, Math.min(180, Math.round(rawInterval)))
      : 5;
    if (!force && intervalMin <= 0) return false;
    if (rotSweepInFlight) return false;
    const nowMs = Date.now();
    if (!force && intervalMin > 0) {
      const state = readState(statePath);
      const lastMs = resolveEffectiveRotSweepMs(state);
      if (lastMs > 0 && nowMs - lastMs < intervalMin * 60_000) return false;
    }
    clearTimeout(rotSweepLaunchTimer);
    rotSweepLaunchTimer = setTimeout(() => {
      rotSweepLaunchTimer = null;
      if (!closed) void executeRotSweep({ reason, force });
    }, 60);
    rotSweepLaunchTimer.unref?.();
    return true;
  }

  function triggerAmbientScan({
    reason = 'ambient',
    workspaceRoot = '',
    conversationId = '',
    force = false,
  } = {}) {
    if (!ambientEnabled || closed) return false;
    const config = loadConfig({ userConfigPath, defaultsPath });
    if (!force) {
      if (reason === 'active_conversation') {
        if (config.harvester?.autoScanWhileActive === false) return false;
      } else if (reason === 'brain_watcher' || reason === 'startup_catchup') {
        if (
          config.harvester?.autoScanWhileActive === false &&
          config.harvester?.autoScanOnStop === false
        ) {
          return false;
        }
      } else if (config.harvester?.autoScanOnStop === false) {
        return false;
      }
    }
    const auth = resolveDecisionsAuth(
      config.decisions || {},
      env,
      hasAuthOpts ? authOpts : undefined,
    );
    if (!auth.configured) return false;
    const state = readState(statePath);
    const budget = getBudgetSnapshot(state, config);
    if (budget.decisionBudgetExhausted) return false;
    if (
      !force &&
      config.harvester?.respectQuotaGovernor !== false &&
      isQuotaGovernorConstrained(
        resolveAgyModelSlug(config.ideator?.model, config.ideator?.thinkingLevel || 'medium'),
        { env },
      )
    ) {
      return false;
    }

    const nowMs = Date.now();
    const cooldownMs = Math.max(0, Number(config.harvester?.scanCooldownMinutes ?? 15) * 60_000);

    if (ambientInFlight) {
      if (force) {
        pendingAmbientTrigger = { reason, workspaceRoot, conversationId, force: true };
        return true;
      }
      if (
        cooldownMs <= 0 &&
        (reason === 'brain_watcher' || reason === 'stop_hook' || reason === 'active_conversation')
      ) {
        if (!pendingAmbientTrigger?.force) {
          pendingAmbientTrigger = { reason, workspaceRoot, conversationId, force: false };
        }
        return true;
      }
      return false;
    }

    if (!force && cooldownMs > 0) {
      const lastScanMs = state.lastScanAt ? Date.parse(state.lastScanAt) : 0;
      const globalLastMs = Math.max(
        lastGlobalAmbientMs || 0,
        Number.isFinite(lastScanMs) ? lastScanMs : 0,
      );
      if (reason === 'stop_hook' || reason === 'active_conversation') {
        const safeWs = resolveSafeOptionalWorkspace(workspaceRoot);
        const convPrevMs = conversationId ? lastAmbientRunByConv.get(conversationId) || 0 : 0;
        const wsIso = safeWs ? state.lastScanByWorkspace?.[safeWs] : null;
        const wsDiskMs = wsIso ? Date.parse(wsIso) : 0;
        const wsMemMs = safeWs ? lastAmbientRunByKey.get(safeWs) || 0 : 0;
        const lastMs = Math.max(wsDiskMs || 0, wsMemMs || 0, convPrevMs || 0, globalLastMs || 0);
        if (lastMs > 0 && nowMs - lastMs < cooldownMs) return false;
      } else if (reason === 'brain_watcher') {
        if (globalLastMs > 0 && nowMs - globalLastMs < cooldownMs) return false;
      } else {
        const safeWs = resolveSafeOptionalWorkspace(workspaceRoot);
        const wsIso = safeWs ? state.lastScanByWorkspace?.[safeWs] : null;
        const wsDiskMs = wsIso ? Date.parse(wsIso) : 0;
        const wsMemMs = safeWs ? lastAmbientRunByKey.get(safeWs) || 0 : 0;
        const lastMs = Math.max(wsDiskMs || 0, wsMemMs || 0, globalLastMs || 0);
        if (lastMs > 0 && nowMs - lastMs < cooldownMs) return false;
      }
    }

    clearTimeout(ambientLaunchTimer);
    ambientLaunchTimer = setTimeout(() => {
      ambientLaunchTimer = null;
      if (!closed) {
        void executeAmbientScan({ reason, workspaceRoot, conversationId });
      }
    }, 60);
    ambientLaunchTimer.unref?.();
    return true;
  }

  function pollBrainActivity() {
    if (!ambientEnabled || closed) return;
    const nowMs = Date.now();
    ambientState.lastCheckAt = new Date(nowMs).toISOString();
    const config = loadConfig({ userConfigPath, defaultsPath });
    const state = readState(statePath);
    const activity = scanBrainActivity({
      brainDir: options.brainDir,
      brainDirs: options.brainDirs,
      trackedSessions: state.sessions,
      lookbackHours: config.harvester?.lookbackHours,
      nowMs,
    });

    const findFreshActiveSession = () => {
      const staleMs =
        Math.max(1, Number(config.harvester?.activeThreadStaleMinutes ?? 10)) * 60_000;
      return (Array.isArray(state.sessions) ? state.sessions : []).find((s) => {
        if (!s || s.status !== 'active') return false;
        const ts = Date.parse(s.lastActivityAt || s.observedAt || '');
        return Number.isFinite(ts) && nowMs - ts <= staleMs && nowMs - ts >= -60_000;
      });
    };

    if (!brainBaselineInitialized) {
      brainBaselineInitialized = true;
      const lastScanMs = state.lastScanAt ? Date.parse(state.lastScanAt) : 0;
      let hasUnscannedSettled = false;
      for (const item of activity) {
        const settled = ambientSettleMs <= 0 || nowMs - item.mtimeMs >= ambientSettleMs;
        if (!settled) continue;
        if (!hasUserTurnFast(item.transcriptPath)) {
          seenTranscriptMtimes.set(item.conversationId, item.mtimeMs);
          continue;
        }
        if (!Number.isFinite(lastScanMs) || item.mtimeMs > lastScanMs) {
          hasUnscannedSettled = true;
        } else {
          seenTranscriptMtimes.set(item.conversationId, item.mtimeMs);
        }
      }
      if (hasUnscannedSettled) {
        triggerAmbientScan({ reason: 'startup_catchup' });
      } else {
        const activeSession = findFreshActiveSession();
        if (activeSession) {
          triggerAmbientScan({
            reason: 'active_conversation',
            workspaceRoot: activeSession.workspaceRoot || '',
            conversationId: activeSession.conversationId || '',
          });
        }
      }
      triggerValidityCheck({ reason: 'cadence' });
      triggerBacklogIdeation({ reason: 'cadence' });
      void pollBuildsOnce();
      return;
    }

    let hasSettledChange = false;
    for (const item of activity) {
      const prevMtime = seenTranscriptMtimes.get(item.conversationId) || 0;
      if (item.mtimeMs <= prevMtime) continue;
      if (ambientSettleMs > 0 && nowMs - item.mtimeMs < ambientSettleMs) continue;
      if (!hasUserTurnFast(item.transcriptPath)) {
        seenTranscriptMtimes.set(item.conversationId, item.mtimeMs);
        continue;
      }
      hasSettledChange = true;
      break;
    }
    if (hasSettledChange) {
      triggerAmbientScan({ reason: 'brain_watcher' });
    } else {
      const activeSession = findFreshActiveSession();
      if (activeSession) {
        triggerAmbientScan({
          reason: 'active_conversation',
          workspaceRoot: activeSession.workspaceRoot || '',
          conversationId: activeSession.conversationId || '',
        });
      }
    }
    triggerValidityCheck({ reason: 'cadence' });
    triggerBacklogIdeation({ reason: 'cadence' });
    void pollBuildsOnce();
  }

  const startupReconcilePromise =
    options.reconcileOnStartup === false
      ? Promise.resolve(null)
      : (async () => {
          try {
            const res = await reconcileBuildsOnStartup({
              ...runnerOpts,
              serverBootId,
              includeView: false,
            });
            lastDiskSig = computeDiskSig();
            if (res && !closed) {
              if (
                res.recoveredCount > 0 ||
                res.interruptedCount > 0 ||
                res.awaitingLsCount > 0 ||
                res.missingCount > 0
              ) {
                log(`[speculative-dev] startup reconcile: ${res.daemon?.lastReconcileSummary || 'done'}`);
              }
              if (res.changed && sseClients.size > 0) {
                broadcast(getFreshView());
              }
            }
            if (!closed && !reauthInProgress) {
              const cfgNow = loadConfig({ userConfigPath, defaultsPath });
              const authNow = resolveDecisionsAuth(cfgNow.decisions, env, hasAuthOpts ? authOpts : {});
              const stNow = readState(statePath);
              if (authNow.configured && authNow.authType === 'vertex' && stateHasStaleAdcAuthSignals(stNow)) {
                const adcMtimeAtCheck = adcFilePath ? statMtimeMs(adcFilePath) : 0;
                clearAdcTokenCache();
                const verifyRes = await verifyVertexAuthAndReconcile();
                lastDiskSig = computeDiskSig();
                lastAdcMtimeMs = adcMtimeAtCheck;
                if (!closed && verifyRes?.verified) {
                  if (sseClients.size > 0) {
                    broadcast(getFreshView());
                  }
                  maybeTriggerPostReauthRescore();
                }
              }
            }
            return res;
          } catch (err) {
            log(`[speculative-dev] startup reconcile failed: ${err?.message || err}`);
            return null;
          } finally {
            startupReconcileDone = true;
          }
        })();

  async function pollBuildsOnce(pollOpts = {}) {
    if (closed || buildPollInFlight) return null;
    if (!startupReconcileDone) {
      await startupReconcilePromise;
      if (closed || buildPollInFlight) return null;
    }
    const pollNow = pollOpts?.now instanceof Date ? pollOpts.now : undefined;
    const effectiveNow = pollNow || new Date();
    const effectiveNowMs = effectiveNow.getTime();
    const config = loadConfig({ userConfigPath, defaultsPath });
    const state = readState(statePath, effectiveNow);
    const userRaw = readJsonSafe(userConfigPath);
    const effectiveMode =
      userRaw && (userRaw.mode === 'propose' || userRaw.mode === 'auto-budget')
        ? userRaw.mode
        : state.mode;
    const remoteTtlMs =
      Math.max(1, Number(normalizeExecutorConfig(config.executor).remoteCleanupTtlHours || 12)) * 3600_000;
    const hasRelevant = state.proposals.some(
      (p) =>
        p.status === 'queued' ||
        (p.status === 'building' &&
          p.build?.executor === 'fleet' &&
          p.build?.fleetJobId &&
          !p.build?.fleetCollectedAt) ||
        (p.build?.fleetJobId &&
          p.build?.fleetRemoteRetained === true &&
          !p.build?.fleetRemoteCleanedAt &&
          (['adopted', 'steered', 'discarded', 'flushed_red', 'expired'].includes(p.status) ||
            (p.build?.fleetCollectedAt &&
              effectiveNowMs - Date.parse(p.build.fleetCollectedAt) >= remoteTtlMs))) ||
        (Array.isArray(p.build?.pendingRemoteCleanups) && p.build.pendingRemoteCleanups.length > 0) ||
        (p.status === 'building' &&
          p.build?.conversationId &&
          p.build?.recoveryState !== 'interrupted_on_restart' &&
          p.build?.recoveryState !== 'worktree_missing') ||
        (effectiveMode === 'auto-budget' &&
          p.status === 'proposed' &&
          p.gate?.heldByActiveThread === true &&
          !p.gate?.threadContinued),
    );
    const rotRaw = Number(config.harvester?.rotSweepMinutes ?? 5);
    const rotSweepMinutes = Number.isFinite(rotRaw) ? Math.max(0, Math.min(180, Math.round(rotRaw))) : 5;
    const effectiveRotMs = resolveEffectiveRotSweepMs(state);
    const rotSweepDue =
      rotSweepMinutes > 0 &&
      (effectiveRotMs <= 0 || effectiveNowMs - effectiveRotMs >= rotSweepMinutes * 60_000);

    const ttlHours = Math.max(0, Number(config.harvester?.proposalTtlHours ?? 48));
    const ttlMs = ttlHours * 3600_000;
    const staleTtlHours = Math.max(0, Number(config.harvester?.staleTtlHours ?? 24));
    const staleTtlMs = staleTtlHours * 3600_000;
    const hasExpiredTtl =
      rotSweepDue &&
      (ttlMs > 0 || staleTtlMs > 0) &&
      state.proposals.some((p) => {
        if (!p || (p.status !== 'proposed' && p.status !== 'stale') || p.pinned) return false;
        const limitMs = p.status === 'stale' ? staleTtlMs : ttlMs;
        if (limitMs <= 0) return false;
        const anchorMs = resolveProposalExpiryAnchorMs(p, effectiveNowMs);
        return Number.isFinite(anchorMs) && effectiveNowMs - anchorMs > limitMs;
      });
    const discardBlockTtlHours = Math.max(0, Number(config.harvester?.discardBlockTtlHours ?? 72));
    const discardBlockTtlMs = discardBlockTtlHours * 3600_000;
    const hasExpiredDiscardBlocks =
      rotSweepDue &&
      discardBlockTtlMs > 0 &&
      (Array.isArray(state.discardBlocks) ? state.discardBlocks : []).some((blk) => {
        if (!blk || blk.dismissedAt) return false;
        const hasPending = (blk.items || []).some((it) => !it.feedbackAt && !it.restoredAt);
        if (!hasPending) return false;
        const createdMs = Date.parse(blk.createdAt || '');
        return Number.isFinite(createdMs) && effectiveNowMs - createdMs > discardBlockTtlMs;
      });
    const hasBranchContextProposal =
      rotSweepDue &&
      state.proposals.some((p) => p && p.status === 'proposed' && p.branchContext && p.repoPath);
    const hasAuditableReadyBranch =
      rotSweepDue &&
      state.proposals.some(
        (p) => p && p.status === 'ready_branch' && p.build?.branch && (p.build?.repoRoot || p.repoPath),
      );
    if (
      !hasRelevant &&
      !hasExpiredTtl &&
      !hasExpiredDiscardBlocks &&
      !hasBranchContextProposal &&
      !hasAuditableReadyBranch
    ) {
      return null;
    }
    if (hasAuditableReadyBranch) {
      lastReadyBranchAuditMs = effectiveNowMs;
    }
    buildPollInFlight = true;
    try {
      const monitor = buildServerMonitorSnapshot(state, config);
      const res = await pollActiveBuildsAndDrain({
        ...runnerOpts,
        ...(pollNow ? { now: pollNow } : {}),
        monitor,
        astFootprintImpl: options.astFootprintImpl || options.queryFootprintImpl,
        activeVerifications,
        onVerificationChange: () => {
          if (!closed && sseClients.size > 0) {
            broadcast(getFreshView());
          }
        },
        activeReviews,
        onReviewChange: () => {
          if (!closed && sseClients.size > 0) {
            broadcast(getFreshView());
          }
        },
        dispatchConversation: options.dispatchConversation,
        minAgeMs: options.buildPollMinAgeMs,
      });
      if (res.rotSweepRan) {
        lastRotSweepMs = effectiveNowMs;
        ambientState.lastRotSweepAt = res.state?.lastRotSweepAt || effectiveNow.toISOString();
        ambientState.lastRotSweepSummary = res.rotSweepSummary || '';
      }
      if (res.changed && !closed) {
        log(
          `[speculative-dev] build poll: verified=${res.verified.length} drained=${res.drained.length} dropped=${res.droppedCount || 0} promoted=${res.promoted?.length || 0} prunedReady=${res.prunedReadyCount || 0} expired=${res.expiredCount || 0}`,
        );
        broadcast(res.view);
      }
      return res;
    } catch (err) {
      log(`[speculative-dev] build poll failed: ${err?.message || err}`);
      return null;
    } finally {
      buildPollInFlight = false;
    }
  }

  let ambientStartupTimer = null;
  let ambientPollTimer = null;
  let ambientLaunchTimer = null;
  let validityLaunchTimer = null;
  let backlogIdeationLaunchTimer = null;
  let rotSweepLaunchTimer = null;
  let buildPollTimer = null;
  if (ambientEnabled) {
    log(
      `[speculative-dev] ambient listener enabled (poll=${Math.round(ambientPollIntervalMs / 1000)}s, settle=${Math.round(ambientSettleMs / 1000)}s)`,
    );
    ambientStartupTimer = setTimeout(() => {
      pollBrainActivity();
    }, ambientStartupDelayMs);
    ambientStartupTimer.unref?.();
    ambientPollTimer = setInterval(pollBrainActivity, ambientPollIntervalMs);
    ambientPollTimer.unref?.();
  }
  if (buildPollIntervalMs > 0) {
    buildPollTimer = setInterval(() => {
      void pollBuildsOnce();
    }, buildPollIntervalMs);
    buildPollTimer.unref?.();
  }

  let server;

  function hasValidSidecarToken(req, url) {
    if (!sidecarUiToken) return false;
    const headerToken = req.headers['x-sidecar-token'];
    if (typeof headerToken === 'string' && safeTokenEqual(headerToken, sidecarUiToken)) {
      return true;
    }
    const queryToken = url?.searchParams?.get('token');
    if (typeof queryToken === 'string' && safeTokenEqual(queryToken, sidecarUiToken)) {
      return true;
    }
    return false;
  }

  function hasJsonContentType(req) {
    return /^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || '').trim());
  }

  function hasValidCsrf(req) {
    const raw = req.headers['x-speculative-csrf'];
    if (typeof raw !== 'string') return false;
    return safeTokenEqual(raw, csrfToken);
  }

  function isHostAllowed(req, url) {
    if (hasValidSidecarToken(req, url)) return true;
    const parsed = parseHostHeader(req.headers.host);
    if (!parsed || !isLoopbackHostname(parsed.host)) return false;
    return Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535;
  }

  function isOriginAllowed(req, url) {
    if (hasValidSidecarToken(req, url)) return true;
    const isReadOnly = req.method === 'GET' || req.method === 'HEAD';
    if (isReadOnly && (url.pathname === '/preload.js' || url.pathname === '/healthz' || url.pathname === '/favicon.ico')) {
      return true;
    }
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const fetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
    if (fetchSite === 'cross-site') {
      if (
        isReadOnly &&
        (url.pathname === '/' ||
          url.pathname === '/index.html' ||
          url.pathname === '/how-it-works' ||
          url.pathname === '/how-it-works/' ||
          url.pathname === '/how-it-works.html' ||
          url.pathname === '/settings' ||
          url.pathname === '/settings/' ||
          url.pathname === '/settings.html') &&
        fetchMode === 'navigate'
      ) {
        return true;
      }
      return false;
    }
    const originHeader = req.headers.origin;
    if (Array.isArray(originHeader)) return false;
    const origin = typeof originHeader === 'string' ? originHeader.trim() : '';
    if (!origin) return true;
    if (origin === 'null') {
      if (isReadOnly) return true;
      if (req.method === 'POST' && url.pathname === '/_sidecar/get-conversation-metadata') return true;
      return hasValidCsrf(req);
    }
    try {
      const u = new URL(origin);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        if (
          u.username ||
          u.password ||
          u.pathname !== '/' ||
          u.search ||
          u.hash ||
          origin.endsWith('/') ||
          origin.includes('?') ||
          origin.includes('#')
        ) {
          return false;
        }
        const host = u.hostname === '::1' ? '[::1]' : u.hostname.toLowerCase();
        if (!isLoopbackHostname(host)) return false;
        if (u.port) {
          if (!PORT_DIGITS_RE.test(u.port)) return false;
          const port = Number(u.port);
          if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
        }
        return true;
      }
      if (SIDECAR_ORIGIN_PROTOCOLS.has(u.protocol)) {
        if (isReadOnly) return true;
        if (req.method === 'POST' && url.pathname === '/_sidecar/get-conversation-metadata') return true;
        return hasValidCsrf(req);
      }
      return false;
    } catch {
      return false;
    }
  }

  const requestHandler = async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      return;
    }

    if (!isHostAllowed(req, url)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host header' });
      return;
    }

    if (!isOriginAllowed(req, url)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin request' });
      return;
    }

    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(405, { Allow: 'GET, HEAD, POST' });
      res.end();
      return;
    }

    try {
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
        res.end();
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/healthz') {
        const addr = server?.address?.();
        const boundPort =
          Number(req.socket?.localPort) ||
          (typeof addr === 'object' && addr ? addr.port : Number(options.port || 4778));
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendJson(res, 200, {
          ok: true,
          service: 'speculative-dev',
          port: boundPort,
          ambientListening: ambientState.listening,
        });
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/state') {
        const view = getFreshView();
        const etag = computeViewEtag(view, statMtimeMs(statePath) > 0);
        const queryEtag = (url.searchParams.get('etag') || '').trim();
        const baseHeaders = {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Content-Type-Options': 'nosniff',
          ETag: `"${etag}"`,
        };
        if (etagMatchesHeader(req.headers['if-none-match'], etag)) {
          res.writeHead(304, baseHeaders);
          res.end();
          return;
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, baseHeaders);
          res.end();
          return;
        }
        if (queryEtag && queryEtag === etag) {
          sendJson(res, 200, { unchanged: true, etag }, { ETag: `"${etag}"` });
          return;
        }
        sendJson(res, 200, view, { ETag: `"${etag}"` });
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/monitor') {
        void refreshExternalMonitorSources();
        const config = loadConfig({ userConfigPath, defaultsPath });
        const state = readState(statePath);
        const monitor = buildServerMonitorSnapshot(state, config);
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendJson(res, 200, { ok: true, monitor });
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/work-graph') {
        const config = loadConfig({ userConfigPath, defaultsPath });
        const state = readState(statePath);
        const forceRefresh = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const wg = buildServerWorkGraphSnapshot(state, config, { force: forceRefresh });
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        const repoFilter = String(url.searchParams.get('repo') || '').trim().toLowerCase();
        const sourceFilter = String(url.searchParams.get('source') || '').trim().toLowerCase();
        const needsFullScan =
          (Boolean(repoFilter) || (Boolean(sourceFilter) && sourceFilter !== 'all')) &&
          Number(wg.counts?.truncated || 0) > 0;
        const sourceGraph = needsFullScan
          ? buildFederatedWorkGraph({
              state,
              config,
              now: new Date(),
              includeTodos: options.includeWorkGraphTodos !== false,
              includeAstFootprints: options.includeWorkGraphAstFootprints !== false,
              queryInsightsImpl: options.queryInsightsImpl,
              queryFootprintImpl: options.queryFootprintImpl,
              readTodosImpl: options.readTodosImpl,
              maxNodes: Infinity,
            })
          : wg;
        let nodes = sourceGraph.nodes || [];
        if (repoFilter) {
          nodes = nodes.filter(
            (n) =>
              String(n.repoName || '').toLowerCase() === repoFilter ||
              String(n.repoPath || '').toLowerCase() === repoFilter,
          );
        }
        if (sourceFilter && sourceFilter !== 'all') {
          nodes = nodes.filter((n) => {
            const kinds = Array.isArray(n.sourceKinds) ? n.sourceKinds : [];
            if (sourceFilter === 'ast_intent') return kinds.includes('ast') || kinds.includes('intent');
            if (sourceFilter === 'backlog') return kinds.includes('backlog') || kinds.includes('manifest');
            return kinds.includes(sourceFilter);
          });
        }
        const filtered = { ...sourceGraph, nodes };
        sendJson(res, 200, { ok: true, workGraph: filtered, ...filtered });
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/scheduler') {
        const config = loadConfig({ userConfigPath, defaultsPath });
        const state = readState(statePath);
        const forceRefresh = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const monitor = buildServerMonitorSnapshot(state, config);
        const wg = buildServerWorkGraphSnapshot(state, config, { force: forceRefresh });
        const scheduler = buildServerSchedulerSnapshot(state, config, monitor, wg, { force: forceRefresh });
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        const repoFilter = String(url.searchParams.get('repo') || '').trim().toLowerCase();
        if (repoFilter) {
          const matchesRepo = (it) =>
            String(it.repoName || '').toLowerCase() === repoFilter ||
            String(it.repoPath || '').toLowerCase() === repoFilter;
          const filteredWaves = (scheduler.waves || [])
            .map((w) => ({ ...w, items: (w.items || []).filter(matchesRepo) }))
            .filter((w) => w.items.length > 0);
          const filtered = {
            ...scheduler,
            waves: filteredWaves,
            blocked: (scheduler.blocked || []).filter(matchesRepo),
            held: (scheduler.held || []).filter(matchesRepo),
          };
          sendJson(res, 200, { ok: true, scheduler: filtered, ...filtered });
          return;
        }
        sendJson(res, 200, { ok: true, scheduler, ...scheduler });
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/merge-train') {
        const config = loadConfig({ userConfigPath, defaultsPath });
        const state = readState(statePath);
        const forceRefresh = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
        const repoFilter = String(url.searchParams.get('repo') || '').trim();
        const mergeTrain = buildServerMergeTrainSnapshot(state, config, {
          force: forceRefresh,
          repo: repoFilter,
        });
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendJson(res, 200, { ok: true, mergeTrain, ...mergeTrain });
        return;
      }

      const fleetLogsMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/fleet-logs$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && fleetLogsMatch) {
        let proposalId;
        try {
          proposalId = decodeURIComponent(fleetLogsMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed proposal ID encoding.' });
          return;
        }
        const config = loadConfig({ userConfigPath, defaultsPath });
        const state = readState(statePath);
        const proposal = (state.proposals || []).find((p) => p && p.id === proposalId);
        if (!proposal) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` });
          return;
        }
        if (!proposal.build?.fleetJobId) {
          sendJson(res, 400, {
            ok: false,
            code: 'NO_FLEET_JOB',
            error: `Proposal "${proposalId}" has no agy-fleet job.`,
          });
          return;
        }
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        const includeRawEvents =
          url.searchParams.get('raw') === '1' || url.searchParams.get('raw') === 'true';
        const forceFresh =
          url.searchParams.get('fresh') === '1' || url.searchParams.get('fresh') === 'true';
        const cacheKey = `${proposal.build.fleetJobId}:${includeRawEvents ? 'raw' : 'summary'}`;
        const nowCacheMs = Date.now();
        let logsRes = null;
        if (!forceFresh) {
          const cached = fleetLogsCache.get(cacheKey);
          if (cached && nowCacheMs - cached.cachedAt < FLEET_LOGS_CACHE_TTL_MS) {
            logsRes = cached.data;
          }
        }
        if (!logsRes) {
          let pending = !forceFresh ? fleetLogsInFlight.get(cacheKey) : null;
          if (!pending) {
            pending = fetchFleetBuildLogs(proposal.build, config.executor, {
              ...runnerOpts,
              includeRawEvents,
            })
              .then((resData) => {
                fleetLogsCache.set(cacheKey, { data: resData, cachedAt: Date.now() });
                if (fleetLogsCache.size > 64) {
                  const oldestKey = fleetLogsCache.keys().next().value;
                  if (oldestKey) fleetLogsCache.delete(oldestKey);
                }
                return resData;
              })
              .finally(() => {
                if (fleetLogsInFlight.get(cacheKey) === pending) {
                  fleetLogsInFlight.delete(cacheKey);
                }
              });
            fleetLogsInFlight.set(cacheKey, pending);
          }
          logsRes = await pending;
        }
        sendJson(res, logsRes.ok ? 200 : 502, {
          ...logsRes,
          proposalId,
          fleetRemoteRetained: proposal.build.fleetRemoteRetained !== false && !proposal.build.fleetRemoteCleanedAt,
        });
        return;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/projects/discover') {
        const repos = discoverBacklogRepos({
          ...runnerOpts,
          scanRoots: options.scanRoots,
        });
        if (req.method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end();
          return;
        }
        sendJson(res, 200, { ok: true, repos });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        while (sseClients.size >= MAX_SSE_CLIENTS) {
          const oldest = sseClients.values().next().value;
          if (!oldest) break;
          sseClients.delete(oldest);
          try {
            oldest.end();
          } catch {
            // ignore
          }
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });
        res.flushHeaders?.();
        res.write(`data: ${JSON.stringify(getFreshView())}\n\n`);
        sseClients.add(res);
        const removeClient = () => {
          sseClients.delete(res);
        };
        req.on('close', removeClient);
        req.on('aborted', removeClient);
        res.on('close', removeClient);
        res.on('error', removeClient);
        return;
      }

      if (req.method === 'POST' && pathname === '/_sidecar/get-conversation-metadata') {
        await readJsonBody(req).catch(() => ({}));
        sendJson(res, 200, {
          response: { conversationMetadata: { metadata: { projectId: '' } } },
        });
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/')) {
        if (!hasJsonContentType(req)) {
          sendJson(res, 415, {
            ok: false,
            error: 'Content-Type must be application/json.',
          });
          return;
        }
        // Read-only disk refresh + optional ambient scan trigger called by local CLI/hooks; mutating routes require CSRF token.
        if (pathname === '/api/notify') {
          const body = await readJsonBody(req).catch(() => ({}));
          if (body && (body.conversationId || body.sessionId)) {
            monitorRegistry.recordPulse(body);
            cachedMonitorKey = '';
          }
          const isHookHeartbeat =
            body &&
            (body.monitorOnly === true ||
              body.event === 'pre-invocation' ||
              body.event === 'stop' ||
              body.event === 'pre-tool-use' ||
              body.event === 'post-tool-use' ||
              body.event === 'permission-request') &&
            body.refreshAuth !== true;
          // Hook heartbeats fire on every LLM turn/tool/stop and must preserve the 60s Keychain cache so
          // the sidecar does not fork `/usr/bin/security` on every turn; CLI auth commands omit `event`
          // or pass `refreshAuth: true` and still clear the cache immediately.
          if (!isHookHeartbeat) {
            clearKeychainCache();
          }
          if (body && body.monitorOnly === true) {
            scheduleMonitorBroadcast();
            sendJson(res, 200, {
              ok: true,
              monitorRecorded: Boolean(body.conversationId || body.sessionId),
              scanScheduled: false,
              validityScheduled: false,
              ambientListening: ambientState.listening,
            });
            return;
          }
          let scanScheduled = false;
          let validityScheduled = false;
          let backlogIdeationScheduled = false;
          if (body && body.triggerScan === true && ambientEnabled) {
            const notifyReason =
              body.event === 'stop'
                ? 'stop_hook'
                : body.event === 'pre-invocation' || body.event === 'active-conversation'
                  ? 'active_conversation'
                  : 'notify';
            scanScheduled = triggerAmbientScan({
              reason: notifyReason,
              workspaceRoot: typeof body.workspaceRoot === 'string' ? body.workspaceRoot : '',
              conversationId: typeof body.conversationId === 'string' ? body.conversationId : '',
            });
          }
          if (body && (body.triggerValidityCheck === true || body.triggerScan === true) && ambientEnabled) {
            validityScheduled = triggerValidityCheck({
              reason: typeof body.event === 'string' && body.event ? body.event : 'notify',
              workspaceRoot: typeof body.workspaceRoot === 'string' ? body.workspaceRoot : '',
            });
          }
          if (body && (body.triggerBacklogIdeation === true || body.triggerScan === true) && ambientEnabled) {
            backlogIdeationScheduled = triggerBacklogIdeation({
              reason: typeof body.event === 'string' && body.event ? body.event : 'notify',
            });
          }
          if (body && body.compact === true) {
            if (sseClients.size > 0) {
              setImmediate(() => {
                try {
                  if (sseClients.size > 0) broadcast(getFreshView());
                } catch {
                  // non-fatal background SSE refresh
                }
              });
            }
            sendJson(res, 200, {
              ok: true,
              scanScheduled,
              validityScheduled,
              backlogIdeationScheduled,
              ambientListening: ambientState.listening,
            });
            return;
          }
          const view = broadcast(getFreshView());
          sendJson(res, 200, {
            ok: true,
            scanScheduled,
            validityScheduled,
            backlogIdeationScheduled,
            ambientListening: ambientState.listening,
            view,
          });
          return;
        }
        if (!hasValidCsrf(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Missing or invalid x-speculative-csrf token.',
          });
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/merge-train/run') {
        const body = await readJsonBody(req);
        if (body.maxMerges !== undefined && (!Number.isInteger(body.maxMerges) || body.maxMerges < 1 || body.maxMerges > 20)) {
          sendJson(res, 400, { ok: false, code: 'INVALID_MAX_MERGES', error: 'maxMerges must be an integer between 1 and 20.' });
          return;
        }
        if (body.repo !== undefined && typeof body.repo !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repo must be a string.' });
          return;
        }
        if (body.autoHeal !== undefined && typeof body.autoHeal !== 'boolean') {
          sendJson(res, 400, { ok: false, code: 'INVALID_AUTO_HEAL', error: 'autoHeal must be a boolean.' });
          return;
        }
        if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
          sendJson(res, 400, { ok: false, code: 'INVALID_DRY_RUN', error: 'dryRun must be a boolean.' });
          return;
        }
        if (!body.dryRun && mergeTrainInFlight) {
          sendJson(res, 409, {
            ok: false,
            code: 'MERGE_TRAIN_IN_PROGRESS',
            error: 'A merge train run is already in progress.',
            view: getFreshView(),
          });
          return;
        }
        if (!body.dryRun) mergeTrainInFlight = true;
        let result;
        try {
          result = await runMergeTrain({
            ...runnerOpts,
            repo: body.repo || '',
            maxMerges: body.maxMerges,
            ...(body.autoHeal !== undefined ? { autoHeal: body.autoHeal } : {}),
            dryRun: Boolean(body.dryRun),
            astFootprintImpl: options.astFootprintImpl || options.queryFootprintImpl,
            readAuditImpl: options.readAuditImpl,
          });
        } finally {
          if (!body.dryRun) mergeTrainInFlight = false;
        }
        if (!body.dryRun && result.mergedCount > 0) {
          const curState = readState(statePath);
          const cfg = loadConfig({ userConfigPath, defaultsPath });
          const mon = buildServerMonitorSnapshot(curState, cfg);
          await drainBuildQueue({
            ...runnerOpts,
            monitor: mon,
            astFootprintImpl: options.astFootprintImpl || options.queryFootprintImpl,
            dispatchConversation: options.dispatchConversation,
          });
        }
        cachedMonitorKey = '';
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        cachedMergeTrainKey = '';
        mergeTrainSeq += 1;
        const view = body.dryRun ? getFreshView() : broadcast(getFreshView());
        sendJson(res, 200, {
          ok: result.ok,
          dryRun: Boolean(result.dryRun),
          planned: result.planned || [],
          mergedCount: result.mergedCount || 0,
          healedCount: result.healedCount || 0,
          skippedCount: result.skippedCount || 0,
          failedCount: result.failedCount || 0,
          merged: result.merged || [],
          healed: result.healed || [],
          skipped: result.skipped || [],
          failed: result.failed || [],
          reason: result.reason || '',
          mergeTrain: result.mergeTrain || view.mergeTrain,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/merge-train/heal') {
        const body = await readJsonBody(req);
        const proposalId = String(body.proposalId || '').trim();
        if (!proposalId) {
          sendJson(res, 400, { ok: false, code: 'MISSING_PROPOSAL_ID', error: 'proposalId is required.' });
          return;
        }
        if (activeVerifications.has(proposalId) || activeHeals.has(proposalId)) {
          sendJson(res, 409, {
            ok: false,
            code: 'HEAL_IN_PROGRESS',
            error: `Checks or healing already in progress for proposal "${proposalId}".`,
            view: getFreshView(),
          });
          return;
        }
        activeHeals.add(proposalId);
        let result;
        try {
          result = await healReadyBranch(proposalId, {
            ...runnerOpts,
            force: body.force === true,
          });
        } finally {
          activeHeals.delete(proposalId);
        }
        cachedMonitorKey = '';
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        cachedMergeTrainKey = '';
        mergeTrainSeq += 1;
        const view = broadcast(getFreshView());
        if (!result.ok) {
          const status =
            result.code === 'NOT_FOUND'
              ? 404
              : result.code === 'REBASE_CONFLICT' ||
                  result.code === 'VERIFY_FAILED' ||
                  result.code === 'DIRTY_WORKTREE' ||
                  result.code === 'GIT_OP_IN_PROGRESS' ||
                  result.code === 'ALREADY_RESOLVED' ||
                  result.code === 'NOT_HEALABLE_STATUS'
                ? 409
                : 400;
          sendJson(res, status, { ...result, view });
          return;
        }
        sendJson(res, 200, { ...result, view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/scheduler/launch-wave') {
        const body = await readJsonBody(req);
        if (body.maxItems !== undefined && (!Number.isInteger(body.maxItems) || body.maxItems < 1 || body.maxItems > 8)) {
          sendJson(res, 400, { ok: false, code: 'INVALID_MAX_ITEMS', error: 'maxItems must be an integer between 1 and 8.' });
          return;
        }
        if (body.repo !== undefined && typeof body.repo !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repo must be a string.' });
          return;
        }
        const config = loadConfig({ userConfigPath, defaultsPath });
        const curState = readState(statePath);
        const monitor = buildServerMonitorSnapshot(curState, config);
        const workGraph = buildServerWorkGraphSnapshot(curState, config);
        const result = await launchExecutionWave({
          ...runnerOpts,
          monitor,
          workGraph,
          maxItems: body.maxItems,
          repo: body.repo || '',
          includeWorkNodes: body.includeWorkNodes !== false,
          enqueueOverflow: Boolean(body.enqueueOverflow),
          dryRun: Boolean(body.dryRun),
          astFootprintImpl: options.astFootprintImpl || options.queryFootprintImpl,
          dispatchConversation: body.dispatchConversation ?? options.dispatchConversation,
        });
        if (!result.ok) {
          const status = result.code === 'BUDGET_EXHAUSTED' ? 429 : 400;
          sendJson(res, status, result);
          return;
        }
        cachedMonitorKey = '';
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        const view = body.dryRun ? getFreshView() : broadcast(result.view || getFreshView());
        sendJson(res, 200, {
          ok: true,
          dryRun: Boolean(result.dryRun),
          planned: result.planned || [],
          launchedCount: result.launchedCount || 0,
          queuedCount: result.queuedCount || 0,
          launched: result.launched || [],
          queued: result.queued || [],
          skipped: result.skipped || [],
          reason: result.reason || '',
          scheduler: result.scheduler || view.scheduler,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/monitor/handoff') {
        const body = await readJsonBody(req);
        if (body.conversationId !== undefined && typeof body.conversationId !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_CONVERSATION_ID', error: 'conversationId must be a string.' });
          return;
        }
        if (body.executorPreference !== undefined) {
          const rawPref = String(body.executorPreference || '').trim().toLowerCase();
          if (typeof body.executorPreference !== 'string' || !VALID_EXECUTOR_PREFERENCES.has(rawPref)) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_EXECUTOR_PREFERENCE',
              error: 'executorPreference must be one of: auto, local, fleet.',
            });
            return;
          }
        }
        const convId = String(body.conversationId || '').trim();
        const config = loadConfig({ userConfigPath, defaultsPath });
        const curState = readState(statePath);
        const mon = buildServerMonitorSnapshot(curState, config);
        const stream = convId
          ? mon.streams.find((s) => s.conversationId === convId || s.id === `session:${convId}`)
          : null;
        if (body.repoPath !== undefined && typeof body.repoPath !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repoPath must be a string.' });
          return;
        }
        const rawRepoPath = String(body.repoPath || stream?.repoPath || '').trim();
        const resolvedGitRoot =
          rawRepoPath && !rawRepoPath.includes('\0') ? findGitRootFast(path.resolve(rawRepoPath)) : '';
        const canonicalRepo = resolvedGitRoot ? resolveRepoCanonicalKey(resolvedGitRoot) : '';
        if (!canonicalRepo) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_REPO',
            error: 'A valid git repository path is required to hand off a chat stream.',
          });
          return;
        }
        if (body.title !== undefined && typeof body.title !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_TITLE', error: 'title must be a string.' });
          return;
        }
        const rawTitle = String(body.title || stream?.title || '').trim();
        if (!rawTitle) {
          sendJson(res, 400, {
            ok: false,
            code: 'INVALID_TITLE',
            error: 'A non-empty title is required to hand off work.',
          });
          return;
        }
        const rawFilesInput =
          Array.isArray(body.files) && body.files.length > 0
            ? body.files
            : Array.isArray(body.targetFiles) && body.targetFiles.length > 0
              ? body.targetFiles
              : stream?.activeFiles || [];
        const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 800) : '';
        const wgSnap = buildServerWorkGraphSnapshot(curState, config);
        const handoffContext = buildHandoffContextSnapshot({
          repoPath: canonicalRepo,
          branch:
            typeof body.branch === 'string' && body.branch.trim()
              ? body.branch.trim()
              : String(stream?.branch || '').trim(),
          files: rawFilesInput.filter((f) => typeof f === 'string'),
          conversationId: convId,
          notes,
          workGraph: wgSnap,
        });
        const branchContext = handoffContext.branch;
        const targetFiles = handoffContext.targetFiles;
        const executorPref = normalizeExecutorPreference(body.executorPreference);
        const dedupeFingerprint = `handoff:${canonicalRepo}:${convId || 'manual'}:${rawTitle.toLowerCase().slice(0, 48)}`;

        const persisted = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const latestState = readState(statePath);
            const existingHandoff = (Array.isArray(latestState.proposals) ? latestState.proposals : []).find(
              (p) =>
                p &&
                p.sourceKind === 'human_handoff' &&
                p.fingerprint === dedupeFingerprint &&
                ['proposed', 'queued', 'building', 'ready_branch'].includes(p.status),
            );
            if (existingHandoff && body.buildNow !== true) {
              return { deduplicated: true, proposal: existingHandoff };
            }
            if (existingHandoff && body.buildNow === true) {
              return { deduplicated: true, proposal: existingHandoff, runBuild: true };
            }
            const nowIso = new Date().toISOString();
            const repoName = path.basename(canonicalRepo);
            const proposalId = `prop_handoff_${crypto.randomBytes(4).toString('hex')}`;
            const newProposal = {
              id: proposalId,
              fingerprint: dedupeFingerprint,
              title: rawTitle.slice(0, 120),
              rationale:
                notes ||
                `Handed off from live human chat${convId ? ` (${convId.slice(0, 8)})` : ''} to finish in an isolated background worktree.`,
              impactSummary:
                notes ||
                `Continue and verify work from live chat${branchContext ? ` on ${branchContext}` : ''} in an isolated worktree.`,
              technicalNotes:
                notes ||
                [
                  targetFiles.length ? `Active files: ${targetFiles.join(', ')}` : '',
                  handoffContext.astSummary ? `AST: ${handoffContext.astSummary}` : '',
                ]
                  .filter(Boolean)
                  .join(' · '),
              sourceKind: 'human_handoff',
              angle: 'branch_momentum',
              ideaSize: targetFiles.length > 3 ? 'M' : 'S',
              repoPath: canonicalRepo,
              repoName,
              branchContext,
              files: targetFiles,
              targetFiles,
              ...(handoffContext.targetedTestCommand
                ? { targetedTestCommand: handoffContext.targetedTestCommand }
                : {}),
              ...(handoffContext.linkedWorkNodeId
                ? { federatedNodeId: handoffContext.linkedWorkNodeId }
                : {}),
              executorPreference: executorPref,
              handoffContext,
              sourceSessionIds: convId ? [convId] : [],
              linkedSessionIds: convId ? [convId] : [],
              status: 'proposed',
              pinned: true,
              decisionStatus: 'manual',
              createdAt: nowIso,
              updatedAt: nowIso,
            };
            const nextState = {
              ...latestState,
              proposals: [newProposal, ...(Array.isArray(latestState.proposals) ? latestState.proposals : [])],
              updatedAt: nowIso,
            };
            writeState(nextState, statePath);
            return { deduplicated: false, proposal: newProposal };
          }),
        );

        cachedMonitorKey = '';
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        if (persisted.deduplicated && body.buildNow !== true) {
          const view = getFreshView();
          sendJson(res, 200, {
            ok: true,
            deduplicated: true,
            proposal: persisted.proposal,
            handoffContext,
            view,
          });
          return;
        }

        if (body.buildNow === true) {
          const buildRes = await launchSpeculativeBuild(persisted.proposal.id, {
            ...runnerOpts,
            force: true,
            enqueueIfBusy: true,
            queuePriority: 'manual',
            executorPreference: executorPref,
            dispatchConversation: body.dispatchConversation ?? options.dispatchConversation,
          });
          const view = broadcast(buildRes.view || getFreshView());
          sendJson(res, 200, {
            ok: true,
            proposal: buildRes.proposal || persisted.proposal,
            handoffContext,
            queued: Boolean(buildRes.queued),
            branch: buildRes.branch || '',
            worktreePath: buildRes.worktreePath || '',
            executor: buildRes.executor || 'local',
            dispatchStatus: buildRes.dispatchStatus || '',
            view,
          });
          return;
        }
        const view = broadcast(getFreshView());
        sendJson(res, 200, { ok: true, proposal: persisted.proposal, handoffContext, view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/monitor/takeover') {
        const body = await readJsonBody(req);
        if (typeof body.proposalId !== 'string' || !body.proposalId.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_PROPOSAL_ID', error: 'proposalId must be a non-empty string.' });
          return;
        }
        const proposalId = body.proposalId.trim();
        const curState = readState(statePath);
        const proposal = (curState.proposals || []).find((p) => p && p.id === proposalId);
        if (!proposal) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` });
          return;
        }
        const worktreePath = String(proposal.build?.worktreePath || '').trim();
        const branch = String(proposal.build?.branch || proposal.branchContext || '').trim();
        const existingConvId = String(proposal.build?.conversationId || '').trim();
        const takeoverBrief = buildTakeoverBrief({
          proposal,
          worktreePath,
          branch,
          baseCommit: proposal.build?.baseCommit || '',
        });
        const isRemoteFleetConv = Boolean(
          existingConvId &&
            proposal.build?.executor === 'fleet' &&
            proposal.build?.conversationLocal !== true &&
            proposal.handoffState?.conversationId !== existingConvId,
        );
        if (existingConvId && !isRemoteFleetConv && body.forceNew !== true) {
          sendJson(res, 200, {
            ok: true,
            mode: 'existing_chat',
            conversationId: existingConvId,
            chatUrl: `conversation://${existingConvId}`,
            worktreePath,
            branch,
            takeoverBrief,
          });
          return;
        }
        const lsAddr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
        const lsCsrf = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
        const fetchFn = options.fetchImpl || globalThis.fetch;
        const handoffCommand = takeoverBrief.handoffCommand;

        if (lsAddr && lsCsrf && typeof fetchFn === 'function') {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 6000);
          try {
            const createBody = {
              title: `Takeover: ${String(proposal.title || 'build').slice(0, 72)}`,
              tags: ['speculative-dev', 'takeover'],
              prompt: [{ text: takeoverBrief.prompt }],
            };
            if (env.ANTIGRAVITY_PROJECT_ID) {
              createBody.projectId = String(env.ANTIGRAVITY_PROJECT_ID).trim();
            }
            const r = await fetchFn(
              `http://${lsAddr}/product.v1.ConversationService/CreateConversation`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Connect-Protocol-Version': '1',
                  'x-antigravity-csrf-token': lsCsrf,
                },
                body: JSON.stringify(createBody),
                signal: ctrl.signal,
              },
            );
            const parsed = await r.json().catch(() => null);
            const newConvId =
              parsed?.conversation?.id || parsed?.conversationId || parsed?.id || '';
            if (r.ok && newConvId) {
              await withStateMutationLock(statePath, () =>
                withStateFileLock(statePath, () => {
                  const latestState = readState(statePath);
                  const nowIso = new Date().toISOString();
                  const updatedProposals = (latestState.proposals || []).map((p) =>
                    p && p.id === proposalId
                      ? {
                          ...p,
                          updatedAt: nowIso,
                          handoffState: {
                            status: 'taken_over',
                            takenOverAt: nowIso,
                            conversationId: newConvId,
                            summary: takeoverBrief.summary,
                          },
                          build: { ...(p.build || {}), conversationId: newConvId, conversationLocal: true },
                        }
                      : p,
                  );
                  writeState({ ...latestState, proposals: updatedProposals, updatedAt: nowIso }, statePath);
                }),
              );
              cachedMonitorKey = '';
              const view = broadcast(getFreshView());
              sendJson(res, 200, {
                ok: true,
                mode: 'created_chat',
                conversationId: newConvId,
                chatUrl: `conversation://${newConvId}`,
                worktreePath,
                branch,
                takeoverBrief,
                view,
              });
              return;
            }
          } catch {
            // fall back cleanly to CLI handoff
          } finally {
            clearTimeout(t);
          }
        }
        sendJson(res, 200, {
          ok: true,
          mode: 'cli_handoff',
          conversationId: '',
          chatUrl: '',
          worktreePath,
          branch,
          handoffCommand,
          takeoverBrief,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/monitor/hold-collision') {
        const body = await readJsonBody(req);
        if (typeof body.proposalId !== 'string' || !body.proposalId.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_PROPOSAL_ID', error: 'proposalId must be a non-empty string.' });
          return;
        }
        const proposalId = body.proposalId.trim();
        const nowIso = new Date().toISOString();
        const reason =
          String(body.reason || '').trim().slice(0, 240) ||
          'Held due to live AST/file collision with an active stream.';
        const collisionId = String(body.collisionId || '').trim().slice(0, 80);
        const holdResult = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const curState = readState(statePath);
            const target = (curState.proposals || []).find((p) => p && p.id === proposalId);
            if (!target) {
              return { ok: false, status: 404, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
            }
            if (target.status !== 'queued' && target.status !== 'proposed') {
              return {
                ok: false,
                status: 409,
                code: 'NOT_HOLDABLE',
                error: `Only queued or proposed ideas can be held directly (current status: ${target.status}).`,
              };
            }
            let updatedProposal = null;
            const nextProposals = (curState.proposals || []).map((p) => {
              if (!p || p.id !== proposalId) return p;
              const next = {
                ...p,
                status: 'proposed',
                updatedAt: nowIso,
                gate: {
                  ...(p.gate || {}),
                  action: 'propose',
                  heldByCollision: true,
                  ...(collisionId ? { heldCollisionId: collisionId } : {}),
                  reason,
                },
              };
              delete next.queue;
              const cleaned = clearStaleProposalAuthError(next);
              updatedProposal = cleaned;
              return cleaned;
            });
            writeState({ ...curState, proposals: nextProposals, updatedAt: nowIso }, statePath);
            return { ok: true, proposal: updatedProposal };
          }),
        );
        if (!holdResult.ok) {
          sendJson(res, holdResult.status || 400, {
            ok: false,
            code: holdResult.code,
            error: holdResult.error,
          });
          return;
        }
        cachedMonitorKey = '';
        const view = broadcast(getFreshView());
        sendJson(res, 200, { ok: true, proposal: holdResult.proposal, view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/monitor/steer') {
        const body = await readJsonBody(req);
        if (typeof body.proposalId !== 'string' || !body.proposalId.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_PROPOSAL_ID', error: 'proposalId must be a non-empty string.' });
          return;
        }
        if (typeof body.note !== 'string' || !body.note.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_NOTE', error: 'Steering note must be a non-empty string.' });
          return;
        }
        const proposalId = body.proposalId.trim();
        const noteText = body.note.trim().replace(/\s+/g, ' ').slice(0, 500);
        const nowIso = new Date().toISOString();
        const steerResult = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const curState = readState(statePath);
            const target = (curState.proposals || []).find((p) => p && p.id === proposalId);
            if (!target) {
              return { ok: false, status: 404, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
            }
            if (target.status !== 'building') {
              return {
                ok: false,
                status: 409,
                code: 'NOT_BUILDING',
                error: `Guidance notes can only be attached to active building worktrees (current status: "${target.status}").`,
              };
            }
            const steeringEntry = { text: noteText, createdAt: nowIso };
            const prevNotes = Array.isArray(target.build?.steeringNotes) ? target.build.steeringNotes : [];
            const nextNotes = [...prevNotes, steeringEntry].slice(-12);
            let briefUpdated = false;
            const wtPath = String(target.build?.worktreePath || '').trim();
            if (wtPath && isSpecWorktreePath(wtPath) && fs.existsSync(wtPath)) {
              try {
                const briefPath = path.join(wtPath, '.speculative-brief.md');
                const addendum = `\n\n## Guidance Note (${nowIso})\n${noteText}\n`;
                fs.appendFileSync(briefPath, addendum, 'utf8');
                briefUpdated = true;
              } catch {
                briefUpdated = false;
              }
            }
            // Keep whole guidance lines (dropping oldest whole lines first) so line boundaries are never sliced mid-note.
            const guidanceLines = nextNotes.map((n) => n.text).filter(Boolean);
            while (guidanceLines.length > 1 && guidanceLines.join('\n').length > 1500) {
              guidanceLines.shift();
            }
            const nextGuidance = guidanceLines.join('\n').slice(0, 1500);
            let updatedProposal = null;
            const nextProposals = (curState.proposals || []).map((p) => {
              if (!p || p.id !== proposalId) return p;
              // Preserve `p.updatedAt` so the active build's elapsed-time indicator does not reset.
              updatedProposal = {
                ...p,
                userGuidance: nextGuidance,
                build: {
                  ...(p.build || {}),
                  steeringNotes: nextNotes,
                  lastSteeringAt: nowIso,
                },
              };
              return updatedProposal;
            });
            writeState({ ...curState, proposals: nextProposals, updatedAt: nowIso }, statePath);
            const isFleetRunning = Boolean(
              updatedProposal?.build?.executor === 'fleet' &&
                updatedProposal?.build?.fleetJobId &&
                !updatedProposal?.build?.fleetCollectedAt,
            );
            return {
              ok: true,
              proposal: updatedProposal,
              steeringNote: steeringEntry,
              briefUpdated,
              isFleetRunning,
              deliveryMode: isFleetRunning
                ? 'queued_for_next_fleet_turn'
                : 'saved_to_brief_and_guidance',
              chatUrl:
                updatedProposal?.build?.conversationId &&
                !(updatedProposal.build.executor === 'fleet' && updatedProposal.build.conversationLocal !== true)
                  ? `conversation://${updatedProposal.build.conversationId}`
                  : '',
            };
          }),
        );
        if (!steerResult.ok) {
          sendJson(res, steerResult.status || 400, {
            ok: false,
            code: steerResult.code,
            error: steerResult.error,
          });
          return;
        }
        cachedMonitorKey = '';
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          proposal: steerResult.proposal,
          steeringNote: steerResult.steeringNote,
          briefUpdated: steerResult.briefUpdated,
          deliveryMode: steerResult.deliveryMode,
          chatUrl: steerResult.chatUrl,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/work-graph/promote') {
        const body = await readJsonBody(req);
        if (typeof body.nodeId !== 'string' || !body.nodeId.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_NODE_ID', error: 'nodeId must be a non-empty string.' });
          return;
        }
        const promoted = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const config = loadConfig({ userConfigPath, defaultsPath });
            const curState = readState(statePath);
            const p = promoteWorkNodeToProposalInState({
              state: curState,
              config,
              nodeId: body.nodeId.trim(),
              queryInsightsImpl: options.queryInsightsImpl,
              readTodosImpl: options.readTodosImpl,
            });
            if (p.ok && !p.deduplicated) {
              writeState(p.state, statePath);
              workGraphSeq += 1;
              cachedWorkGraphKey = '';
              cachedMonitorKey = '';
            }
            return p;
          }),
        );
        if (!promoted.ok) {
          sendJson(res, promoted.code === 'NOT_FOUND' ? 404 : 400, promoted);
          return;
        }
        if (body.buildNow === true) {
          const buildRes = await launchSpeculativeBuild(promoted.proposal.id, {
            ...runnerOpts,
            force: true,
            enqueueIfBusy: true,
            queuePriority: 'manual',
            dispatchConversation: body.dispatchConversation ?? options.dispatchConversation,
          });
          workGraphSeq += 1;
          cachedWorkGraphKey = '';
          cachedMonitorKey = '';
          const view = broadcast(buildRes.view || getFreshView());
          sendJson(res, 200, {
            ok: true,
            deduplicated: Boolean(promoted.deduplicated),
            proposal: buildRes.proposal || promoted.proposal,
            queued: Boolean(buildRes.queued),
            branch: buildRes.branch || '',
            worktreePath: buildRes.worktreePath || '',
            dispatchStatus: buildRes.dispatchStatus || '',
            view,
          });
          return;
        }
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          deduplicated: Boolean(promoted.deduplicated),
          proposal: promoted.proposal,
          node: promoted.node,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/work-graph/add') {
        const body = await readJsonBody(req);
        const targetRepo = body.repoPath || body.repoName;
        if (typeof targetRepo !== 'string' || !targetRepo.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repoPath or repoName is required.' });
          return;
        }
        const writeToRepo = body.writeToRepo !== undefined ? body.writeToRepo : 'manifest';
        const result = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () =>
            addBacklogItem(
              targetRepo,
              {
                title: body.title,
                summary: body.summary,
                technicalNotes: body.technicalNotes,
                files: body.files,
                dependsOn: body.dependsOn,
                priority: body.priority,
                status: body.status,
                pinned: body.pinned !== false,
                writeToRepo,
                markdownFile: body.markdownFile,
                autoWatch: body.autoWatch !== false,
              },
              runnerOpts,
            ),
          ),
        );
        if (!result.ok) {
          const status =
            result.code === 'NOT_FOUND' ? 404 : result.code === 'SLOTS_FULL' ? 409 : 400;
          sendJson(res, status, result);
          return;
        }
        workGraphSeq += 1;
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          repo: result.repo,
          item: result.item,
          updated: Boolean(result.updated),
          autoWatched: Boolean(result.autoWatched),
          writeToRepo: result.writeToRepo,
          repoWrites: result.repoWrites || [],
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/work-graph/close') {
        const body = await readJsonBody(req);
        if (typeof body.nodeId !== 'string' || !body.nodeId.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_NODE_ID', error: 'nodeId must be a non-empty string.' });
          return;
        }
        if (body.reason !== undefined && typeof body.reason !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_REASON', error: 'reason must be a string.' });
          return;
        }
        const closedRes = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const config = loadConfig({ userConfigPath, defaultsPath });
            const curState = readState(statePath);
            const c = closeWorkNodeInState({
              state: curState,
              config,
              nodeId: body.nodeId.trim(),
              reason: body.reason || '',
              closedBy: 'manual',
              writeBackMarkdown: body.writeBackMarkdown !== false,
              allowDirtyMarkdown: false,
              queryInsightsImpl: options.queryInsightsImpl,
              readTodosImpl: options.readTodosImpl,
            });
            if (c.ok) {
              writeState(c.state, statePath);
              workGraphSeq += 1;
              cachedWorkGraphKey = '';
              cachedMonitorKey = '';
            }
            return c;
          }),
        );
        if (!closedRes.ok) {
          sendJson(res, closedRes.code === 'NOT_FOUND' ? 404 : 400, closedRes);
          return;
        }
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          closure: closedRes.closure,
          markdownCheckedOff: closedRes.markdownCheckedOff,
          manifestUpdated: closedRes.manifestUpdated || [],
          skippedDirtyFiles: closedRes.skippedDirtyFiles,
          writeBackWarnings: closedRes.writeBackWarnings || [],
          backlogMarkedDoneCount: closedRes.backlogMarkedDoneCount,
          staleProposalsCount: closedRes.staleProposalsCount,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/work-graph/reopen') {
        const body = await readJsonBody(req);
        if (typeof body.nodeId !== 'string' || !body.nodeId.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_NODE_ID', error: 'nodeId must be a non-empty string.' });
          return;
        }
        const reopenedRes = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const curState = readState(statePath);
            const r = reopenWorkNodeInState({
              state: curState,
              nodeId: body.nodeId.trim(),
              writeBackMarkdown: body.writeBackMarkdown !== false,
              allowDirtyMarkdown: false,
            });
            if (r.ok) {
              writeState(r.state, statePath);
              workGraphSeq += 1;
              cachedWorkGraphKey = '';
              cachedMonitorKey = '';
            }
            return r;
          }),
        );
        if (!reopenedRes.ok) {
          const status =
            reopenedRes.code === 'NOT_FOUND' ? 404 : reopenedRes.code === 'DIRTY_FILE' ? 409 : 400;
          sendJson(res, status, reopenedRes);
          return;
        }
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          reopened: reopenedRes.reopened,
          markdownReopened: reopenedRes.markdownReopened,
          manifestReopened: reopenedRes.manifestReopened || [],
          skippedDirtyFiles: reopenedRes.skippedDirtyFiles,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/work-graph/reconcile') {
        const body = await readJsonBody(req);
        if (body.repoPath !== undefined && typeof body.repoPath !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repoPath must be a string.' });
          return;
        }
        const recResult = await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const config = loadConfig({ userConfigPath, defaultsPath });
            const curState = readState(statePath);
            const repoPaths = [];
            if (typeof body.repoPath === 'string' && body.repoPath.trim()) {
              const rawRepo = body.repoPath.trim();
              if (!path.isAbsolute(rawRepo)) {
                return {
                  ok: false,
                  status: 400,
                  code: 'INVALID_REPO',
                  error: 'repoPath must be an absolute path to a watched or active repository.',
                };
              }
              const safeWs = resolveSafeOptionalWorkspace(rawRepo);
              const canonical = safeWs ? resolveRepoCanonicalKey(safeWs) : '';
              const allowedRepos = collectFederatedRepoPaths({ state: curState, config });
              if (!canonical || !allowedRepos.includes(canonical)) {
                return {
                  ok: false,
                  status: 400,
                  code: 'UNWATCHED_REPO',
                  error: 'repoPath must point to a watched or active repository in Speculative Dev.',
                };
              }
              repoPaths.push(canonical);
            }
            const rec = reconcileFederatedClosure({
              state: curState,
              config,
              repoPaths,
              writeBackMarkdown: body.writeBackMarkdown,
              allowDirtyMarkdown: false,
              readCommitsImpl: options.readCommitsImpl,
              queryInsightsImpl: options.queryInsightsImpl,
              readTodosImpl: options.readTodosImpl,
            });
            writeState(rec.state, statePath);
            workGraphSeq += 1;
            cachedWorkGraphKey = '';
            cachedMonitorKey = '';
            return { ok: true, rec };
          }),
        );
        if (!recResult.ok) {
          sendJson(res, recResult.status || 400, {
            ok: false,
            code: recResult.code,
            error: recResult.error,
          });
          return;
        }
        const rec = recResult.rec;
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          changed: rec.changed,
          closedCount: rec.closedCount,
          closedNodes: rec.closedNodes,
          markdownUpdatedCount: rec.markdownUpdatedCount,
          backlogMarkedDoneCount: rec.backlogMarkedDoneCount,
          staleProposalsCount: rec.staleProposalsCount,
          skippedDirtyFiles: rec.skippedDirtyFiles,
          summary: rec.summary,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/reauth') {
        await readJsonBody(req);
        const config = loadConfig({ userConfigPath, defaultsPath });
        const auth = resolveDecisionsAuth(config.decisions, env, hasAuthOpts ? authOpts : {});
        if (!auth.configured || auth.authType !== 'vertex') {
          sendJson(res, 400, {
            ok: false,
            code: 'NOT_VERTEX_AUTH',
            error: 'Browser re-authentication is only available when using Google Cloud Vertex AI ADC.',
          });
          return;
        }
        const reauthCommand = 'gcloud auth application-default login';
        if (reauthInProgress) {
          const view = getFreshView();
          sendJson(res, 200, {
            ok: true,
            started: false,
            alreadyRunning: true,
            command: reauthCommand,
            view,
          });
          return;
        }

        const spawnImpl = typeof options.spawnReauthImpl === 'function' ? options.spawnReauthImpl : spawn;
        const reauthTimeoutMs = Math.max(5_000, Number(options.reauthTimeoutMs || 5 * 60_000));
        reauthInProgress = true;
        lastReauthError = '';

        let child;
        try {
          child = spawnImpl('gcloud', ['auth', 'application-default', 'login'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env,
          });
        } catch (err) {
          reauthInProgress = false;
          lastReauthError =
            err?.code === 'ENOENT'
              ? 'gcloud CLI was not found on PATH. Run "gcloud auth application-default login" in a terminal where gcloud is installed.'
              : `Failed to launch gcloud sign-in: ${err?.message || String(err)}`;
          const view = broadcast(getFreshView());
          sendJson(res, 500, { ok: false, code: 'REAUTH_SPAWN_FAILED', error: lastReauthError, view });
          return;
        }

        reauthChild = child;
        let stderrTail = '';
        let finished = false;
        const finishReauth = async ({ code, err = null, timedOut = false } = {}) => {
          if (finished) return;
          finished = true;
          clearTimeout(reauthTimeoutTimer);
          reauthTimeoutTimer = null;
          reauthChild = null;
          reauthInProgress = false;

          if (err) {
            lastReauthError =
              err?.code === 'ENOENT'
                ? 'gcloud CLI was not found on PATH. Run "gcloud auth application-default login" in a terminal where gcloud is installed.'
                : `Failed to run gcloud sign-in: ${err?.message || String(err)}`;
            if (!closed) broadcast(getFreshView());
            return;
          }
          if (timedOut) {
            lastReauthError = 'Browser sign-in timed out after 5 minutes. Click Sign in with Google to try again.';
            if (!closed) broadcast(getFreshView());
            return;
          }
          if (code === 0) {
            clearAdcTokenCache();
            clearKeychainCache();
            const verifyRes = await verifyVertexAuthAndReconcile();
            if (!verifyRes.verified) {
              lastReauthError = verifyRes.authError || 'Sign-in finished, but ADC token verification still failed.';
            }
            if (!closed) broadcast(getFreshView());
            if (verifyRes.verified) {
              maybeTriggerPostReauthRescore();
            }
          } else {
            const firstErrLine = stderrTail
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(-1)[0];
            lastReauthError = firstErrLine
              ? `Google sign-in did not complete (${firstErrLine.slice(0, 180)}).`
              : `Google sign-in exited with code ${code}. Run "${reauthCommand}" in your terminal or try again.`;
            if (!closed) broadcast(getFreshView());
          }
        };

        child?.stderr?.on?.('data', (chunk) => {
          stderrTail = `${stderrTail}${String(chunk || '')}`.slice(-1024);
        });
        child?.on?.('error', (err) => {
          void finishReauth({ err });
        });
        child?.on?.('close', (code) => {
          void finishReauth({ code });
        });

        reauthTimeoutTimer = setTimeout(() => {
          try {
            child?.kill?.('SIGTERM');
          } catch {
            // ignore
          }
          void finishReauth({ timedOut: true });
        }, reauthTimeoutMs);
        reauthTimeoutTimer.unref?.();

        const view = broadcast(getFreshView());
        sendJson(res, 202, {
          ok: true,
          started: true,
          alreadyRunning: false,
          command: reauthCommand,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/auth/refresh') {
        const body = await readJsonBody(req);
        clearKeychainCache();
        clearAdcTokenCache();
        let verified = null;
        let authError = '';
        let needsReauth = false;
        if (body.verify === true) {
          const verifyRes = await verifyVertexAuthAndReconcile();
          verified = verifyRes.verified;
          authError = verifyRes.authError;
          needsReauth = verifyRes.needsReauth;
        }
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          decisionsConfigured: view.decisionsConfigured,
          decisionsAuthSource: view.decisionsAuthSource,
          ...(verified !== null ? { verified, authError, needsReauth } : {}),
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/mode') {
        const body = await readJsonBody(req);
        if (body.mode !== 'propose' && body.mode !== 'auto-budget') {
          sendJson(res, 400, {
            ok: false,
            error: 'Invalid mode. Expected "propose" or "auto-budget".',
          });
          return;
        }
        const result = setSpeculativeMode(body.mode, runnerOpts);
        const view = broadcast(result.view);
        sendJson(res, 200, { ok: true, mode: result.mode, autoship: result.autoship, view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/autoship') {
        const body = await readJsonBody(req);
        try {
          const result = updateSpeculativeAutoship(body, runnerOpts);
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            mode: result.mode,
            autoship: result.autoship,
            decisions: result.decisions,
            view,
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'Invalid autoship payload' });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/budget') {
        const body = await readJsonBody(req);
        try {
          const result = updateSpeculativeBudget(body, runnerOpts);
          const drain = await drainBuildQueue({
            ...runnerOpts,
            dispatchConversation: options.dispatchConversation,
          });
          const view = broadcast(
            drain.launchedCount > 0 || (drain.droppedCount || 0) > 0 ? drain.view : result.view,
          );
          sendJson(res, 200, {
            ok: true,
            budget: view.budget || result.budget,
            drainedCount: drain.launchedCount,
            droppedCount: (result.droppedCount || 0) + (drain.droppedCount || 0),
            view,
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'Invalid budget payload' });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/preferences') {
        const body = await readJsonBody(req);
        const result = updateSpeculativePreferences(body, runnerOpts);
        if (!result.ok) {
          sendJson(res, 400, result);
          return;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, { ok: true, preferences: result.preferences, view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/distill') {
        await readJsonBody(req);
        const scanKey = `distill-${++nextScanSeq}`;
        activeOpKeys.add(scanKey);
        ambientState.scanning = true;
        if (sseClients.size > 0) broadcast(getFreshView());
        let result;
        try {
          result = await refreshTasteMemory({
            ...runnerOpts,
            onProgress: (evt = {}) => {
              setScanInFlightTokens(scanKey, evt);
              if (sseClients.size > 0 && !closed) broadcast(getFreshView());
            },
          });
        } finally {
          activeOpKeys.delete(scanKey);
          setScanInFlightTokens(scanKey, 0);
          ambientState.scanning =
            ambientInFlight ||
            activeOpKeys.size > 0 ||
            activeScanTokens.size > 0 ||
            activeScanDecisionTokens.size > 0;
        }
        if (!result.ok) {
          const status =
            result.code === 'BUDGET_EXHAUSTED'
              ? 429
              : result.code === 'SLOTS_FULL'
                ? 409
                : result.code === 'NO_SIGNALS' || result.code === 'UNCONFIGURED'
                  ? 400
                  : 502;
          const view = result.view ? broadcast(result.view) : getFreshView();
          sendJson(res, status, { ok: false, code: result.code, error: result.error, view });
          return;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          rules: result.rules,
          usage: result.usage,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/memory/rules') {
        const body = await readJsonBody(req);
        const result = addMemoryRule(
          {
            text: body.text,
            kind: body.kind,
            repo: body.repo,
            pinned: body.pinned,
          },
          runnerOpts,
        );
        if (!result.ok) {
          sendJson(res, result.code === 'SLOTS_FULL' ? 409 : 400, result);
          return;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, { ok: true, rule: result.rule, view });
        return;
      }

      const memRuleMatch = pathname.match(/^\/api\/memory\/rules\/([^/]+)\/(pin|forget)$/);
      if (req.method === 'POST' && memRuleMatch) {
        let ruleId;
        try {
          ruleId = decodeURIComponent(memRuleMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed memory rule ID encoding.' });
          return;
        }
        const action = memRuleMatch[2];
        const body = await readJsonBody(req);
        if (action === 'pin') {
          const pinnedVal = typeof body.pinned === 'boolean' ? body.pinned : undefined;
          const result = pinMemoryRule(ruleId, pinnedVal, runnerOpts);
          if (!result.ok) {
            sendJson(res, result.code === 'NOT_FOUND' ? 404 : 400, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, { ok: true, rule: result.rule, view });
          return;
        }
        if (action === 'forget') {
          const result = forgetMemoryRule(ruleId, runnerOpts);
          if (!result.ok) {
            sendJson(res, result.code === 'NOT_FOUND' ? 404 : 400, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, { ok: true, removed: result.removed, view });
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/projects/register') {
        const body = await readJsonBody(req);
        const result = registerBacklogRepo(body.repoPath, runnerOpts);
        if (!result.ok) {
          const status =
            result.code === 'NOT_FOUND' ? 404 : result.code === 'LIMIT_REACHED' ? 409 : 400;
          sendJson(res, status, result);
          return;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          repo: result.repo,
          alreadyRegistered: result.alreadyRegistered,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/unregister') {
        const body = await readJsonBody(req);
        const result = unregisterBacklogRepo(body.repoPath || body.repoName, runnerOpts);
        if (!result.ok) {
          sendJson(res, result.code === 'NOT_FOUND' ? 404 : 400, result);
          return;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, { ok: true, removed: result.removed, view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/sync') {
        const body = await readJsonBody(req);
        const targetRepo = body.repoPath || body.repoName;
        if (typeof targetRepo !== 'string' || !targetRepo.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repoPath or repoName is required.' });
          return;
        }
        const scanKey = `backlog-sync-${++nextScanSeq}`;
        activeOpKeys.add(scanKey);
        ambientState.scanning = true;
        if (sseClients.size > 0) broadcast(getFreshView());
        let result;
        try {
          result = await syncRepoBacklog(targetRepo, {
            ...runnerOpts,
            force: Boolean(body.force),
            onProgress: (evt = {}) => {
              setScanInFlightTokens(scanKey, evt);
              if (sseClients.size > 0 && !closed) broadcast(getFreshView());
            },
          });
        } finally {
          activeOpKeys.delete(scanKey);
          setScanInFlightTokens(scanKey, 0);
          ambientState.scanning =
            ambientInFlight ||
            activeOpKeys.size > 0 ||
            activeScanTokens.size > 0 ||
            activeScanDecisionTokens.size > 0;
        }
        if (!result.ok) {
          const status =
            result.code === 'NOT_FOUND'
              ? 404
              : result.code === 'BUDGET_EXHAUSTED'
                ? 429
                : result.code === 'NO_DOCS' || result.code === 'UNCONFIGURED'
                  ? 400
                  : 502;
          const view = result.view ? broadcast(result.view) : getFreshView();
          sendJson(res, status, { ok: false, code: result.code, error: result.error, view });
          return;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          cached: Boolean(result.cached),
          partial: Boolean(result.partial),
          warning: result.warning || '',
          repo: result.repo,
          items: result.items,
          ambientSummary: result.ambientSummary || null,
          usage: result.usage,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/projects/items') {
        const body = await readJsonBody(req);
        const targetRepo = body.repoPath || body.repoName;
        if (typeof targetRepo !== 'string' || !targetRepo.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repoPath or repoName is required.' });
          return;
        }
        const result = addBacklogItem(
          targetRepo,
          {
            title: body.title,
            summary: body.summary,
            technicalNotes: body.technicalNotes,
            files: body.files,
            dependsOn: body.dependsOn,
            priority: body.priority,
            status: body.status,
            pinned: body.pinned,
            ...(body.writeToRepo !== undefined ? { writeToRepo: body.writeToRepo } : {}),
            ...(body.markdownFile !== undefined ? { markdownFile: body.markdownFile } : {}),
            ...(body.autoWatch !== undefined ? { autoWatch: Boolean(body.autoWatch) } : {}),
          },
          runnerOpts,
        );
        if (!result.ok) {
          const status =
            result.code === 'NOT_FOUND' ? 404 : result.code === 'SLOTS_FULL' ? 409 : 400;
          sendJson(res, status, result);
          return;
        }
        workGraphSeq += 1;
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          repo: result.repo,
          item: result.item,
          autoWatched: Boolean(result.autoWatched),
          writeToRepo: result.writeToRepo || 'local',
          repoWrites: result.repoWrites || [],
          view,
        });
        return;
      }

      const projectItemRemoveMatch = pathname.match(/^\/api\/projects\/items\/([^/]+)\/remove$/);
      if (req.method === 'POST' && projectItemRemoveMatch) {
        let itemId;
        try {
          itemId = decodeURIComponent(projectItemRemoveMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed backlog item ID encoding.' });
          return;
        }
        const body = await readJsonBody(req);
        const targetRepo = body.repoPath || body.repoName;
        if (typeof targetRepo !== 'string' || !targetRepo.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repoPath or repoName is required.' });
          return;
        }
        const result = removeBacklogItem(targetRepo, itemId, runnerOpts);
        if (!result.ok) {
          sendJson(res, result.code === 'NOT_FOUND' ? 404 : 400, result);
          return;
        }
        workGraphSeq += 1;
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        const view = broadcast(getFreshView());
        sendJson(res, 200, { ok: true, removed: result.removed, repoSync: result.repoSync || [], view });
        return;
      }

      const projectItemUpdateMatch = pathname.match(/^\/api\/projects\/items\/([^/]+)$/);
      if (req.method === 'POST' && projectItemUpdateMatch) {
        let itemId;
        try {
          itemId = decodeURIComponent(projectItemUpdateMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed backlog item ID encoding.' });
          return;
        }
        const body = await readJsonBody(req);
        const targetRepo = body.repoPath || body.repoName;
        if (typeof targetRepo !== 'string' || !targetRepo.trim()) {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repoPath or repoName is required.' });
          return;
        }
        const patch = {};
        if (body.status !== undefined) patch.status = body.status;
        if (body.priority !== undefined) patch.priority = body.priority;
        if (body.title !== undefined) patch.title = body.title;
        if (body.summary !== undefined) patch.summary = body.summary;
        if (body.technicalNotes !== undefined) patch.technicalNotes = body.technicalNotes;
        if (body.dependsOn !== undefined) patch.dependsOn = body.dependsOn;
        if (body.pinned !== undefined) patch.pinned = body.pinned;
        const result = updateBacklogItem(targetRepo, itemId, patch, runnerOpts);
        if (!result.ok) {
          sendJson(res, result.code === 'NOT_FOUND' ? 404 : 400, result);
          return;
        }
        workGraphSeq += 1;
        cachedWorkGraphKey = '';
        cachedSchedulerKey = '';
        const view = broadcast(getFreshView());
        sendJson(res, 200, { ok: true, item: result.item, repoSync: result.repoSync || [], view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        let workspaceRoot = options.workspaceRoot || env.SPECULATIVE_DEV_WORKSPACE || '';
        if (body.workspaceRoot !== undefined && body.workspaceRoot !== '') {
          if (typeof body.workspaceRoot !== 'string' || body.workspaceRoot.includes('\0')) {
            sendJson(res, 400, { ok: false, error: 'Invalid workspaceRoot.' });
            return;
          }
          const resolvedWs = path.resolve(body.workspaceRoot);
          if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
            sendJson(res, 400, { ok: false, error: 'workspaceRoot directory does not exist.' });
            return;
          }
          const gitRoot = findGitRootFast(resolvedWs);
          if (!gitRoot) {
            sendJson(res, 400, { ok: false, error: 'workspaceRoot must be inside a git repository.' });
            return;
          }
          workspaceRoot = gitRoot;
        }
        const scoreOnly = body.scoreOnly === true;
        let scoreOnlyCandidates;
        if (scoreOnly) {
          const cfgNow = loadConfig({ userConfigPath, defaultsPath });
          const prefsNow = normalizePreferences(cfgNow.preferences || {});
          const stNow = readState(statePath);
          scoreOnlyCandidates = (stNow.proposals || []).filter(
            (p) =>
              p &&
              p.status === 'proposed' &&
              !p.decision &&
              p.decisionStatus !== 'api_error' &&
              !isRepoIgnored(p, prefsNow.ignoreRepos),
          );
        }
        const scanKey = `manual-${++nextScanSeq}`;
        activeOpKeys.add(scanKey);
        ambientState.scanning = true;
        if (sseClients.size > 0) broadcast(getFreshView());
        let result;
        try {
          result = await runSpeculativeScan({
            ...runnerOpts,
            workspaceRoot,
            brainDir: options.brainDir,
            ...(scoreOnly
              ? { candidates: scoreOnlyCandidates, forceIdeate: false, ideator: false }
              : { forceIdeate: true }),
            reuseExistingScores: body.rescoreExisting === true ? false : true,
            autoBuild: body.autoBuild,
            dispatchConversation: body.dispatchConversation,
            onProgress: (evt = {}) => {
              setScanInFlightTokens(scanKey, evt);
              if (sseClients.size > 0 && !closed) broadcast(getFreshView());
            },
          });
        } finally {
          activeOpKeys.delete(scanKey);
          setScanInFlightTokens(scanKey, 0);
          ambientState.scanning =
            ambientInFlight ||
            activeOpKeys.size > 0 ||
            activeScanTokens.size > 0 ||
            activeScanDecisionTokens.size > 0;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          harvestedCount: result.harvestedCount,
          ideatorCount: result.ideatorCount ?? 0,
          staleMarkedCount: result.staleMarkedCount ?? 0,
          scoredCount: result.scoredCount,
          autoBuiltCount: result.autoBuiltCount,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/backlog/ideate') {
        const body = await readJsonBody(req);
        if (body.repo !== undefined && typeof body.repo !== 'string') {
          sendJson(res, 400, { ok: false, code: 'INVALID_REPO', error: 'repo must be a string.' });
          return;
        }
        if (body.allRepos !== undefined && typeof body.allRepos !== 'boolean') {
          sendJson(res, 400, { ok: false, code: 'INVALID_ALL_REPOS', error: 'allRepos must be a boolean.' });
          return;
        }
        clearTimeout(backlogIdeationLaunchTimer);
        backlogIdeationLaunchTimer = null;
        const result = await runServerBacklogIdeation({
          reason: 'manual',
          repo: typeof body.repo === 'string' ? body.repo.trim() : '',
          allRepos: body.allRepos === true,
          force: body.force !== false,
        });
        if (!result.ok && result.code === 'NOT_FOUND') {
          sendJson(res, 404, { ...result, view: result.view || getFreshView() });
          return;
        }
        sendJson(res, 200, {
          ok: result.ok,
          coalesced: Boolean(result.coalesced),
          skipped: Boolean(result.skipped),
          skippedReason: result.skippedReason || '',
          sweptRepos: result.sweptRepos || [],
          addedCount: result.addedCount || 0,
          promotedCount: result.promotedCount || 0,
          gapCount: result.gapCount || 0,
          scoredCount: result.scoredCount || 0,
          status: result.status || 'ok',
          summary: result.summary || '',
          error: result.error || '',
          view: result.view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/validity-check') {
        const body = await readJsonBody(req);
        clearTimeout(validityLaunchTimer);
        validityLaunchTimer = null;
        const result = await runServerValidityCheck({
          reason: 'manual',
          force: body.force !== false,
        });
        sendJson(res, 200, {
          ok: result.ok,
          coalesced: Boolean(result.coalesced),
          checkedProposals: result.checkedProposals,
          checkedBacklogItems: result.checkedBacklogItems,
          discardedCount: result.discardedCount,
          validatedCount: result.validatedCount || 0,
          block: result.block,
          status: result.status,
          skippedReason: result.skippedReason || '',
          error: result.error || '',
          view: result.view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/rot-sweep') {
        await readJsonBody(req);
        clearTimeout(rotSweepLaunchTimer);
        rotSweepLaunchTimer = null;
        const result = await runProposalRotSweep({
          ...runnerOpts,
          checkDeletedBranches: options.checkDeletedBranches,
          checkMergeRot: options.checkMergeRot,
        });
        lastRotSweepMs = Date.now();
        ambientState.lastRotSweepAt = result.state?.lastRotSweepAt || new Date().toISOString();
        ambientState.lastRotSweepSummary = result.summary || '';
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          archivedBranchCount: result.archivedBranchCount,
          prunedReadyCount: result.prunedReadyCount,
          readyCheckedCount: result.readyCheckedCount,
          conflictedReadyCount: result.conflictedReadyCount,
          alreadyMergedReadyCount: result.alreadyMergedReadyCount,
          expiredProposedCount: result.expiredProposedCount,
          expiredStaleCount: result.expiredStaleCount,
          expiredCount: result.expiredCount,
          expiredDiscardBlocksCount: result.expiredDiscardBlocksCount,
          expiredDiscardItemsCount: result.expiredDiscardItemsCount,
          summary: result.summary,
          view,
        });
        return;
      }

      const discardBlockRestoreMatch = pathname.match(
        /^\/api\/discard-blocks\/([^/]+)\/items\/([^/]+)\/restore$/,
      );
      if (req.method === 'POST' && discardBlockRestoreMatch) {
        let blockId;
        let itemId;
        try {
          blockId = decodeURIComponent(discardBlockRestoreMatch[1]);
          itemId = decodeURIComponent(discardBlockRestoreMatch[2]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed discard block or item ID encoding.' });
          return;
        }
        await readJsonBody(req);
        const result = await restoreDiscardBlockItem(blockId, itemId, runnerOpts);
        if (!result.ok) {
          const status =
            result.code === 'NOT_FOUND' ||
            result.code === 'ITEM_NOT_FOUND' ||
            result.code === 'PROPOSAL_NOT_FOUND' ||
            result.code === 'BACKLOG_NOT_FOUND'
              ? 404
              : result.code === 'ALREADY_RESTORED' || result.code === 'NOT_RESTORABLE'
                ? 409
                : 400;
          sendJson(res, status, status === 409 ? { ...result, view: getFreshView() } : result);
          return;
        }
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          block: result.block,
          item: result.item,
          proposal: result.proposal,
          backlogItem: result.backlogItem,
          view,
        });
        return;
      }

      const discardBlockActionMatch = pathname.match(
        /^\/api\/discard-blocks\/([^/]+)\/(feedback|dismiss)$/,
      );
      if (req.method === 'POST' && discardBlockActionMatch) {
        let blockId;
        try {
          blockId = decodeURIComponent(discardBlockActionMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed discard block ID encoding.' });
          return;
        }
        const action = discardBlockActionMatch[2];
        const body = await readJsonBody(req);
        if (action === 'feedback') {
          const result = await submitDiscardBlockFeedback(blockId, body, runnerOpts);
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND' || result.code === 'ITEM_NOT_FOUND'
                ? 404
                : result.code === 'ITEM_RESTORED' || result.code === 'NO_PENDING_ITEMS'
                  ? 409
                  : 400;
            sendJson(res, status, status === 409 ? { ...result, view: getFreshView() } : result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            block: result.block,
            updatedItems: result.updatedItems,
            view,
          });
          return;
        }
        if (action === 'dismiss') {
          const result = await dismissDiscardBlock(blockId, runnerOpts);
          if (!result.ok) {
            sendJson(res, result.code === 'NOT_FOUND' ? 404 : 400, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            block: result.block,
            view,
          });
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/proposals/stale/dismiss-all') {
        const body = await readJsonBody(req);
        const result = dismissAllStaleProposals({
          ...runnerOpts,
          reason: typeof body.reason === 'string' ? body.reason : '',
        });
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          dismissedCount: result.dismissedCount,
          dismissedIds: result.dismissedIds,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/proposals/clear') {
        await readJsonBody(req);
        const result = clearAllProposals(runnerOpts);
        lastValidityMs = 0;
        lastValidityFailedAtMs = 0;
        lastValidityFailedStateMtimeMs = 0;
        ambientState.lastValidityCheckAt = null;
        lastRotSweepMs = 0;
        ambientState.lastRotSweepAt = null;
        ambientState.lastRotSweepSummary = '';
        const view = broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          clearedCount: result.clearedCount,
          activeCleared: result.activeCleared,
          staleCleared: result.staleCleared,
          resolvedCleared: result.resolvedCleared,
          droppedCleared: result.droppedCleared,
          cleanedWorktrees: result.cleanedWorktrees,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/queue/drain') {
        const body = await readJsonBody(req);
        const config = loadConfig({ userConfigPath, defaultsPath });
        const curState = readState(statePath);
        const monitor = buildServerMonitorSnapshot(curState, config);
        const drain = await drainBuildQueue({
          ...runnerOpts,
          monitor,
          ignoreCollisions: Boolean(body.ignoreCollisions),
          astFootprintImpl: options.astFootprintImpl || options.queryFootprintImpl,
          dispatchConversation: options.dispatchConversation,
        });
        cachedMonitorKey = '';
        cachedSchedulerKey = '';
        const view = broadcast(drain.view);
        sendJson(res, 200, {
          ok: true,
          launchedCount: drain.launchedCount,
          launched: drain.launched.map((l) => ({
            proposalId: l.proposal?.id || '',
            branch: l.branch || '',
            dispatchStatus: l.dispatchStatus || '',
            workStolen: Boolean(l.workStolen),
          })),
          skipped: drain.skipped,
          view,
        });
        return;
      }

      const proposalSpecGetMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/spec$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && proposalSpecGetMatch) {
        let proposalId;
        try {
          proposalId = decodeURIComponent(proposalSpecGetMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed proposal ID encoding.' });
          return;
        }
        const preview = getProposalSpecPreview(proposalId, runnerOpts);
        if (!preview.ok) {
          sendJson(res, preview.code === 'NOT_FOUND' ? 404 : 400, preview);
          return;
        }
        sendJson(res, 200, {
          ok: true,
          proposalId: preview.proposal.id,
          specPath: preview.specPath,
          taskSpec: preview.taskSpec,
          markdown: preview.markdown,
        });
        return;
      }

      const proposalMatch = pathname.match(
        /^\/api\/proposals\/([^/]+)\/(build|resume|revise|refine|discuss|queue|unqueue|promote|verify|review|adopt|discard|restore|rate|pin|tournament|executor|heal|audit|save-spec)$/,
      );
      if (req.method === 'POST' && proposalMatch) {
        let proposalId;
        try {
          proposalId = decodeURIComponent(proposalMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed proposal ID encoding.' });
          return;
        }
        const action = proposalMatch[2];
        const body = await readJsonBody(req);
        if (body.instructions !== undefined && typeof body.instructions !== 'string') {
          sendJson(res, 400, {
            ok: false,
            error: 'Invalid instructions field. Expected string.',
          });
          return;
        }

        if (action === 'save-spec') {
          if (body.writeFeaturesIndex !== undefined && typeof body.writeFeaturesIndex !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'writeFeaturesIndex must be a boolean.' });
            return;
          }
          if (body.writeBacklog !== undefined && typeof body.writeBacklog !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'writeBacklog must be a boolean.' });
            return;
          }
          if (body.allowDirty !== undefined && typeof body.allowDirty !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'allowDirty must be a boolean.' });
            return;
          }
          const result = await saveProposalSpecToRepo(proposalId, {
            ...runnerOpts,
            writeFeaturesIndex: body.writeFeaturesIndex !== false,
            writeBacklog: body.writeBacklog !== false,
            allowDirty: body.allowDirty === true,
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'NO_REPO'
                  ? 409
                  : 400;
            sendJson(res, status, result);
            return;
          }
          cachedWorkGraphKey = '';
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            specPath: result.specPath,
            specWritten: Boolean(result.specWritten),
            specCreated: Boolean(result.specCreated),
            specUpdated: Boolean(result.specUpdated),
            featuresPath: result.featuresPath || '',
            featuresUpdated: Boolean(result.featuresUpdated),
            backlogPath: result.backlogPath || '',
            backlogUpdated: Boolean(result.backlogUpdated),
            skippedDirtyFiles: Array.isArray(result.skippedDirtyFiles) ? result.skippedDirtyFiles : [],
            proposal: result.proposal,
            view,
          });
          return;
        }

        if (action === 'executor') {
          const pref = String(body.preference ?? body.executorPreference ?? '').trim().toLowerCase();
          const result = await setProposalExecutorPreference(proposalId, pref, runnerOpts);
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'NOT_ELIGIBLE'
                  ? 409
                  : 400;
            sendJson(res, status, result);
            return;
          }
          cachedMonitorKey = '';
          cachedSchedulerKey = '';
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            executorPreference: result.executorPreference,
            view,
          });
          return;
        }

        if (action === 'heal') {
          if (body.testCommand !== undefined) {
            sendJson(res, 400, {
              ok: false,
              error: 'Custom testCommand is not permitted over HTTP.',
            });
            return;
          }
          if (activeVerifications.has(proposalId) || activeHeals.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'HEAL_IN_PROGRESS',
              error: `Checks or healing already in progress for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          activeHeals.add(proposalId);
          let result;
          try {
            result = await healReadyBranch(proposalId, {
              ...runnerOpts,
              force: body.force === true,
            });
          } finally {
            activeHeals.delete(proposalId);
          }
          cachedMonitorKey = '';
          cachedWorkGraphKey = '';
          cachedSchedulerKey = '';
          cachedMergeTrainKey = '';
          mergeTrainSeq += 1;
          const view = broadcast(getFreshView());
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'REBASE_CONFLICT' ||
                    result.code === 'VERIFY_FAILED' ||
                    result.code === 'DIRTY_WORKTREE' ||
                    result.code === 'GIT_OP_IN_PROGRESS' ||
                    result.code === 'ALREADY_RESOLVED' ||
                    result.code === 'NOT_HEALABLE_STATUS'
                  ? 409
                  : 400;
            sendJson(res, status, { ...result, view });
            return;
          }
          sendJson(res, 200, { ...result, view });
          return;
        }

        if (action === 'audit') {
          if (body.tier !== undefined && typeof body.tier !== 'string') {
            sendJson(res, 400, { ok: false, code: 'INVALID_TIER', error: 'tier must be a string.' });
            return;
          }
          if (body.force !== undefined && typeof body.force !== 'boolean') {
            sendJson(res, 400, { ok: false, code: 'INVALID_FORCE', error: 'force must be a boolean.' });
            return;
          }
          if (activeAudits.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'AUDIT_IN_PROGRESS',
              error: `Cross-family audit is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          activeAudits.add(proposalId);
          let result;
          try {
            result = await runProposalCrossAudit(proposalId, {
              ...runnerOpts,
              tier: body.tier,
              force: body.force === true,
              auditExecImpl: options.auditExecImpl,
              allowLiveAudit: options.allowLiveAudit,
              crossReviewScript: options.crossReviewScript,
            });
          } finally {
            activeAudits.delete(proposalId);
          }
          cachedMergeTrainKey = '';
          mergeTrainSeq += 1;
          const view = broadcast(getFreshView());
          if (!result.ok && !result.audit) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'ALREADY_RESOLVED'
                  ? 409
                  : result.code === 'CROSS_REVIEW_NOT_FOUND' || result.code === 'AUDIT_DISABLED_IN_ENV'
                    ? 503
                    : 400;
            sendJson(res, status, { ...result, view });
            return;
          }
          sendJson(res, 200, {
            ok: result.ok,
            reused: Boolean(result.reused),
            audit: result.audit || null,
            proposal: result.proposal || null,
            view,
          });
          return;
        }

        if (action === 'build') {
          const result = await launchSpeculativeBuild(proposalId, {
            ...runnerOpts,
            force: Boolean(body.force),
            enqueueIfBusy: body.enqueueIfBusy !== false,
            queuePriority: 'manual',
            ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
            dispatchConversation: body.dispatchConversation ?? options.dispatchConversation,
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'BUDGET_EXHAUSTED'
                  ? 429
                  : result.code === 'CONCURRENCY_LIMIT'
                    ? 409
                    : 400;
            sendJson(res, status, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            queued: Boolean(result.queued),
            alreadyQueued: Boolean(result.alreadyQueued),
            forNextDay: Boolean(result.forNextDay ?? result.proposal?.queue?.forNextDay),
            queuePosition: result.queuePosition ?? null,
            queueReason: result.queueReason || '',
            proposal: result.proposal,
            branch: result.branch || '',
            worktreePath: result.worktreePath || '',
            dispatchStatus: result.dispatchStatus || '',
            dispatchError: result.dispatchError || '',
            handoffCommand: result.handoffCommand || '',
            view,
          });
          return;
        }

        if (action === 'resume' || action === 'revise') {
          if (body.force !== undefined && typeof body.force !== 'boolean') {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid force flag. Expected boolean.',
            });
            return;
          }
          if (body.clearStaleLock !== undefined && typeof body.clearStaleLock !== 'boolean') {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid clearStaleLock flag. Expected boolean.',
            });
            return;
          }
          let executorTarget = '';
          if (body.executorTarget !== undefined || body.executorPreference !== undefined) {
            const rawTarget = body.executorTarget ?? body.executorPreference;
            const normTarget = typeof rawTarget === 'string' ? rawTarget.trim().toLowerCase() : '';
            if (!VALID_EXECUTOR_PREFERENCES.has(normTarget)) {
              sendJson(res, 400, {
                ok: false,
                code: 'INVALID_EXECUTOR_TARGET',
                error: 'executorTarget must be one of: auto, local, fleet.',
              });
              return;
            }
            executorTarget = normTarget;
          }
          if (activeVerifications.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'VERIFY_IN_PROGRESS',
              error: `Verification is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          if (activeReviews.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'REVIEW_IN_PROGRESS',
              error: `Cross-model review is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          if (activeResumes.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'RESUME_IN_PROGRESS',
              error: `Resume is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          activeResumes.add(proposalId);
          let result;
          try {
            result = await resumeSpeculativeBuild(proposalId, {
              ...runnerOpts,
              force: body.force === true,
              ...(body.clearStaleLock === true ? { clearStaleLock: true } : {}),
              ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
              ...(executorTarget ? { executorTarget } : {}),
              requireInstructions: action === 'revise',
              dispatchConversation: body.dispatchConversation ?? options.dispatchConversation,
            });
          } finally {
            activeResumes.delete(proposalId);
          }
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'BUDGET_EXHAUSTED'
                  ? 429
                  : result.code === 'DISPATCH_FAILED'
                    ? 503
                    : result.code === 'ALREADY_RESOLVED' ||
                        result.code === 'NOT_BUILDING' ||
                        result.code === 'BUILDER_ACTIVE' ||
                        result.code === 'RESUME_IN_PROGRESS' ||
                        result.code === 'DUPLICATE_REVISION' ||
                        result.code === 'CONCURRENCY_LIMIT' ||
                        result.code === 'NO_WORKTREE'
                      ? 409
                      : 400;
            const nextView = result.view ? broadcast(result.view) : getFreshView();
            const { state: _omitState, ...publicResult } = result;
            sendJson(res, status, { ...publicResult, view: nextView });
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            resumed: Boolean(result.resumed),
            revised: Boolean(result.revised),
            reopenedFromReady: Boolean(result.reopenedFromReady),
            ...(result.reconciledAsAdopted
              ? {
                  reconciledAsAdopted: true,
                  alreadyMergedExternally: true,
                  outcome: 'adopted',
                }
              : {}),
            dispatched: Boolean(result.dispatched),
            dispatchStatus: result.dispatchStatus || '',
            dispatchError: result.dispatchError || '',
            executor: result.executor || 'local',
            ...(result.fleetMode ? { fleetMode: result.fleetMode } : {}),
            ...(result.fleetJobId ? { fleetJobId: result.fleetJobId } : {}),
            ...(result.fleetWorker ? { fleetWorker: result.fleetWorker } : {}),
            ...(result.fleetTurnCount ? { fleetTurnCount: result.fleetTurnCount } : {}),
            ...(result.fleetRoutingReason ? { fleetRoutingReason: result.fleetRoutingReason } : {}),
            conversationId: result.conversationId || '',
            branch: result.branch || '',
            worktreePath: result.worktreePath || '',
            handoffCommand: result.handoffCommand || '',
            proposal: result.proposal,
            view,
          });
          return;
        }

        if (action === 'refine') {
          if (activeRefines.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'REFINE_IN_PROGRESS',
              error: `Refinement is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          activeRefines.add(proposalId);
          let result;
          try {
            result = await refineSpeculativeProposal(proposalId, body.instructions || '', {
              ...runnerOpts,
              force: body.force === true,
              refineImpl: options.refineImpl,
            });
          } finally {
            activeRefines.delete(proposalId);
          }
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'BUDGET_EXHAUSTED'
                  ? 429
                  : result.code === 'IDEATOR_DISABLED' || result.code === 'REFINE_FAILED'
                    ? 503
                    : result.code === 'ALREADY_RESOLVED' || result.code === 'NOT_ELIGIBLE'
                      ? 409
                      : 400;
            sendJson(res, status, { ...result, view: getFreshView() });
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            refinement: result.refinement,
            usage: result.usage,
            view,
          });
          return;
        }

        if (action === 'discuss') {
          if (body.newSession !== undefined && typeof body.newSession !== 'boolean') {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid newSession flag. Expected boolean.',
            });
            return;
          }
          if (activeDiscussions.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'DISCUSS_IN_PROGRESS',
              error: `Starting a discussion is already in progress for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          activeDiscussions.add(proposalId);
          let result;
          try {
            result = await startProposalDiscussion(proposalId, {
              ...runnerOpts,
              ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
              newSession: body.newSession === true,
              dispatchConversation: body.dispatchConversation ?? options.dispatchConversation,
            });
          } finally {
            activeDiscussions.delete(proposalId);
          }
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'ALREADY_RESOLVED'
                  ? 409
                  : result.code === 'DISPATCH_UNAVAILABLE' || result.code === 'DISPATCH_FAILED'
                    ? 503
                    : 400;
            sendJson(res, status, {
              ...result,
              view: result.view || getFreshView(),
            });
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            alreadyExists: Boolean(result.alreadyExists),
            conversationId: result.conversationId || '',
            chatUrl: result.chatUrl || '',
            handoffPrompt: result.handoffPrompt || '',
            proposal: result.proposal,
            view,
          });
          return;
        }

        if (action === 'queue') {
          const result = enqueueSpeculativeBuild(proposalId, {
            ...runnerOpts,
            priority: 'manual',
            reason: typeof body.reason === 'string' ? body.reason : '',
            ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'ALREADY_RESOLVED' || result.code === 'ALREADY_BUILDING'
                  ? 409
                  : 400;
            sendJson(res, status, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            queued: true,
            alreadyQueued: Boolean(result.alreadyQueued),
            forNextDay: Boolean(result.forNextDay ?? result.proposal?.queue?.forNextDay),
            queuePosition: result.queuePosition,
            queueReason: result.queueReason,
            proposal: result.proposal,
            view,
          });
          return;
        }

        if (action === 'unqueue') {
          const result = unqueueSpeculativeBuild(proposalId, runnerOpts);
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND' ? 404 : result.code === 'NOT_QUEUED' ? 409 : 400;
            sendJson(res, status, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            view,
          });
          return;
        }

        if (action === 'promote') {
          const result = promoteQueuedBuild(proposalId, runnerOpts);
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND' ? 404 : result.code === 'NOT_QUEUED' ? 409 : 400;
            sendJson(res, status, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            queuePosition: result.queuePosition,
            proposal: result.proposal,
            view,
          });
          return;
        }

        if (action === 'verify') {
          if (body.testCommand !== undefined) {
            sendJson(res, 400, {
              ok: false,
              error: 'Custom testCommand is not permitted over HTTP. Use CLI for custom verification commands.',
            });
            return;
          }
          if (body.maxDiffLines !== undefined) {
            sendJson(res, 400, {
              ok: false,
              error: 'Custom maxDiffLines is not permitted over HTTP. Diff caps are derived automatically from idea size.',
            });
            return;
          }
          if (body.force !== undefined && typeof body.force !== 'boolean') {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid force flag. Expected boolean.',
            });
            return;
          }
          if (body.clearStaleLock !== undefined && typeof body.clearStaleLock !== 'boolean') {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid clearStaleLock flag. Expected boolean.',
            });
            return;
          }
          if (body.ignoreAstRisk !== undefined && typeof body.ignoreAstRisk !== 'boolean') {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid ignoreAstRisk flag. Expected boolean.',
            });
            return;
          }
          if (body.ignoreDiffCap !== undefined && typeof body.ignoreDiffCap !== 'boolean') {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid ignoreDiffCap flag. Expected boolean.',
            });
            return;
          }
          if (
            body.ignoreUncoveredTests !== undefined &&
            typeof body.ignoreUncoveredTests !== 'boolean'
          ) {
            sendJson(res, 400, {
              ok: false,
              error: 'Invalid ignoreUncoveredTests flag. Expected boolean.',
            });
            return;
          }
          if (activeVerifications.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'VERIFY_IN_PROGRESS',
              error: `Verification is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          if (activeReviews.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'REVIEW_IN_PROGRESS',
              error: `Cross-model review is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          activeVerifications.add(proposalId);
          if (!closed && sseClients.size > 0) {
            broadcast(getFreshView());
          }
          let result;
          let verificationThrew = false;
          try {
            result = await flushWorktreeForProposalAsync(proposalId, {
              ...runnerOpts,
              guardActiveBuilder: true,
              force: body.force === true,
              ...(body.clearStaleLock === true ? { clearStaleLock: true } : {}),
              activeReviews,
              onReviewChange: () => {
                if (!closed && sseClients.size > 0) {
                  broadcast(getFreshView());
                }
              },
              ...(body.ignoreAstRisk === true ? { ignoreAstRiskCap: true } : {}),
              ...(body.ignoreDiffCap === true ? { ignoreDiffCap: true } : {}),
              ...(body.ignoreUncoveredTests === true ? { ignoreUncoveredTests: true } : {}),
            });
          } catch (err) {
            verificationThrew = true;
            throw err;
          } finally {
            activeVerifications.delete(proposalId);
            if (verificationThrew && !closed && sseClients.size > 0) {
              broadcast(getFreshView());
            }
          }
          if (result.code === 'NOT_FOUND') {
            const view = broadcast(getFreshView());
            sendJson(res, 404, { ...result, view });
            return;
          }
          if (result.code === 'ALREADY_RESOLVED') {
            const view = broadcast(getFreshView());
            sendJson(res, 409, { ...result, view });
            return;
          }
          if (result.code === 'BUILDER_ACTIVE') {
            const view = broadcast(getFreshView());
            sendJson(res, 409, {
              ok: false,
              code: 'BUILDER_ACTIVE',
              reason: result.reason,
              ...(result.staleLock !== undefined ? { staleLock: Boolean(result.staleLock) } : {}),
              ...(typeof result.lockAgeMs === 'number' ? { lockAgeMs: result.lockAgeMs } : {}),
              ...(result.heldByProcess !== undefined
                ? { heldByProcess: Boolean(result.heldByProcess) }
                : {}),
              activeTaskIds: result.activeTaskIds || [],
              ...(result.runState ? { runState: result.runState } : {}),
              error: result.error,
              proposal: result.proposal,
              view,
            });
            return;
          }
          if (result.code === 'NO_WORKTREE') {
            const view = broadcast(getFreshView());
            sendJson(res, 400, { ...result, view });
            return;
          }
          let drainedCount = 0;
          let latestView = result.view;
          if (
            result.outcome === 'ready_branch' ||
            result.outcome === 'flushed_red' ||
            result.outcome === 'auto_merged' ||
            result.outcome === 'adopted'
          ) {
            const drain = await drainBuildQueue({
              ...runnerOpts,
              dispatchConversation: options.dispatchConversation,
            });
            drainedCount = drain.launchedCount;
            if (drainedCount > 0) latestView = drain.view;
          }
          const view = broadcast(latestView);
          sendJson(res, 200, {
            ok: result.ok,
            outcome: result.outcome,
            ...(result.clearedStaleLock ? { clearedStaleLock: true } : {}),
            ...(result.autoMerged
              ? {
                  autoMerged: true,
                  mergeCommit: result.mergeCommit || '',
                  targetBranch: result.targetBranch || '',
                }
              : {}),
            ...(result.autoMergeReason ? { autoMergeReason: result.autoMergeReason } : {}),
            ...(result.crossReview || result.verification?.crossReview
              ? { crossReview: result.crossReview || result.verification?.crossReview }
              : {}),
            ...(result.reworkRound ? { reworkRound: result.reworkRound } : {}),
            verification: result.verification,
            mergeReadiness:
              result.verification?.mergeReadiness || result.proposal?.build?.mergeReadiness || null,
            proposal: result.proposal,
            drainedCount,
            view,
          });
          return;
        }

        if (action === 'review') {
          if (body.force !== undefined && typeof body.force !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'Invalid force flag. Expected boolean.' });
            return;
          }
          if (body.clearStaleLock !== undefined && typeof body.clearStaleLock !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'Invalid clearStaleLock flag. Expected boolean.' });
            return;
          }
          if (body.verifyAfter !== undefined && typeof body.verifyAfter !== 'boolean') {
            sendJson(res, 400, { ok: false, error: 'Invalid verifyAfter flag. Expected boolean.' });
            return;
          }
          let tierOverride;
          if (body.tier !== undefined && body.tier !== '') {
            if (typeof body.tier !== 'string' || !VALID_CROSS_REVIEW_TIERS.includes(body.tier.trim().toLowerCase())) {
              sendJson(res, 400, {
                ok: false,
                error: `Invalid tier "${body.tier}". Expected one of: ${VALID_CROSS_REVIEW_TIERS.join(', ')}.`,
              });
              return;
            }
            tierOverride = body.tier.trim().toLowerCase();
          }
          if (activeVerifications.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'VERIFY_IN_PROGRESS',
              error: `Checks are already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          if (activeReviews.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'REVIEW_IN_PROGRESS',
              error: `Cross-model review is already running for proposal "${proposalId}".`,
              view: getFreshView(),
            });
            return;
          }
          activeReviews.add(proposalId);
          if (!closed && sseClients.size > 0) {
            broadcast(getFreshView());
          }
          let result;
          let reviewThrew = false;
          try {
            result = await runCrossReviewForProposal(proposalId, {
              ...runnerOpts,
              guardActiveBuilder: true,
              force: body.force === true,
              ...(body.clearStaleLock === true ? { clearStaleLock: true } : {}),
              ...(tierOverride ? { tier: tierOverride } : {}),
              ...(body.verifyAfter !== undefined ? { verifyAfter: body.verifyAfter } : {}),
              activeReviews,
              onReviewChange: () => {
                if (!closed && sseClients.size > 0) {
                  broadcast(getFreshView());
                }
              },
            });
          } catch (err) {
            reviewThrew = true;
            throw err;
          } finally {
            activeReviews.delete(proposalId);
            if (reviewThrew && !closed && sseClients.size > 0) {
              broadcast(getFreshView());
            }
          }
          if (result.code === 'NOT_FOUND') {
            const view = broadcast(getFreshView());
            sendJson(res, 404, { ...result, view });
            return;
          }
          if (result.code === 'ALREADY_RESOLVED' || result.code === 'BUILDER_ACTIVE') {
            const view = broadcast(getFreshView());
            sendJson(res, 409, { ...result, view });
            return;
          }
          if (result.code === 'NO_WORKTREE') {
            const view = broadcast(getFreshView());
            sendJson(res, 400, { ...result, view });
            return;
          }
          let drainedCount = 0;
          let latestView = result.view;
          if (
            result.outcome === 'ready_branch' ||
            result.outcome === 'flushed_red' ||
            result.outcome === 'auto_merged' ||
            result.outcome === 'adopted'
          ) {
            const drain = await drainBuildQueue({
              ...runnerOpts,
              dispatchConversation: options.dispatchConversation,
            });
            drainedCount = drain.launchedCount;
            if (drainedCount > 0) latestView = drain.view;
          }
          const view = broadcast(latestView);
          sendJson(res, 200, {
            ok: Boolean(result.ok),
            outcome: result.outcome,
            crossReview: result.crossReview || result.verification?.crossReview || null,
            ...(result.verification ? { verification: result.verification } : {}),
            ...(result.autoMerged
              ? {
                  autoMerged: true,
                  mergeCommit: result.mergeCommit || '',
                  targetBranch: result.targetBranch || '',
                }
              : {}),
            proposal: result.proposal,
            drainedCount,
            view,
          });
          return;
        }

        if (action === 'adopt') {
          if (activeVerifications.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'VERIFY_IN_PROGRESS',
              error: `Checks are currently running for proposal "${proposalId}". Wait for them to finish before merging.`,
              view: getFreshView(),
            });
            return;
          }
          if (activeReviews.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'REVIEW_IN_PROGRESS',
              error: `Cross-model review is currently running for proposal "${proposalId}". Wait for it to finish before merging.`,
              view: getFreshView(),
            });
            return;
          }
          const result = adoptProposal(proposalId, {
            ...runnerOpts,
            readAuditImpl: options.readAuditImpl,
            reason: typeof body.reason === 'string' ? body.reason : '',
            ...(typeof body.merge === 'boolean' ? { merge: body.merge } : {}),
            ...(body.force === true ? { force: true } : {}),
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'ALREADY_RESOLVED' ||
                    result.code === 'NOT_READY' ||
                    result.code === 'NOT_CLEAN_TO_MERGE' ||
                    result.code === 'CHECKS_STALE' ||
                    result.code === 'AUDIT_REQUIRED' ||
                    result.code === 'CROSS_REVIEW_REQUIRED' ||
                    result.code === 'MERGE_BLOCKED' ||
                    result.code === 'MERGE_FAILED'
                  ? 409
                  : 400;
            const errView =
              (result.code === 'CHECKS_STALE' || result.code === 'CROSS_REVIEW_REQUIRED') && result.view
                ? broadcast(result.view)
                : getFreshView();
            sendJson(res, status, { ...result, view: errView });
            return;
          }
          cachedMergeTrainKey = '';
          mergeTrainSeq += 1;
          const drain = await drainBuildQueue({
            ...runnerOpts,
            dispatchConversation: options.dispatchConversation,
          });
          const view = broadcast(drain.launchedCount > 0 ? drain.view : result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            branch: result.branch,
            worktreePath: result.worktreePath,
            nextCommand: result.nextCommand,
            mergeCommand: result.mergeCommand || '',
            merged: Boolean(result.merged),
            alreadyMerged: Boolean(result.alreadyMerged),
            mergeCommit: result.mergeCommit || '',
            mergedIntoBranch: result.mergedIntoBranch || '',
            mergeMethod: result.mergeMethod || '',
            cleanedWorktree: Boolean(result.cleanedWorktree),
            ...(result.mergeWarning ? { mergeWarning: result.mergeWarning } : {}),
            mergeReadiness: result.mergeReadiness || null,
            drainedCount: drain.launchedCount,
            view,
          });
          return;
        }

        if (action === 'discard') {
          const result = discardProposal(proposalId, {
            ...runnerOpts,
            reason: typeof body.reason === 'string' ? body.reason : '',
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND' ? 404 : result.code === 'ALREADY_RESOLVED' ? 409 : 400;
            sendJson(res, status, result);
            return;
          }
          const drain = await drainBuildQueue({
            ...runnerOpts,
            dispatchConversation: options.dispatchConversation,
          });
          const view = broadcast(drain.launchedCount > 0 ? drain.view : result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            cleanedWorktree: result.cleanedWorktree,
            drainedCount: drain.launchedCount,
            view,
          });
          return;
        }

        if (action === 'restore') {
          const result = restoreProposal(proposalId, runnerOpts);
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'ALREADY_RESOLVED' || result.code === 'NOT_STALE'
                  ? 409
                  : 400;
            sendJson(res, status, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            view,
          });
          return;
        }

        if (action === 'rate') {
          const rawRating = body.rating === 'clear' || body.rating === '' ? null : body.rating;
          if (rawRating !== 'up' && rawRating !== 'down' && rawRating !== null) {
            sendJson(res, 400, {
              ok: false,
              code: 'INVALID_RATING',
              error: 'Invalid rating. Expected "up", "down", or null.',
            });
            return;
          }
          const result = rateProposal(proposalId, rawRating, {
            ...runnerOpts,
            note: typeof body.note === 'string' ? body.note : '',
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'ALREADY_RESOLVED'
                  ? 409
                  : 400;
            sendJson(res, status, result);
            return;
          }
          const view = broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            rating: result.rating,
            view,
          });
          return;
        }

        if (action === 'pin') {
          const result = pinProposal(proposalId, body.pinned, runnerOpts);
          return !result.ok ? sendJson(res, result.code === 'NOT_FOUND' ? 404 : result.code === 'ALREADY_RESOLVED' ? 409 : 400, result) : sendJson(res, 200, { ok: true, proposal: result.proposal, pinned: result.pinned, view: broadcast(result.view) });
        }
        if (action === 'tournament') {
          const result = await launchSpeculativeTournament(proposalId, { ...runnerOpts, variants: body.variants, count: body.count, dispatchConversation: body.dispatchConversation ?? options.dispatchConversation });
          return !result.ok ? sendJson(res, result.code === 'NOT_FOUND' ? 404 : result.code === 'NOT_ELIGIBLE' ? 409 : 400, result) : sendJson(res, 200, { ok: true, tournamentId: result.tournamentId, variants: result.variants, launchedCount: result.launchedCount, view: broadcast(result.view) });
        }
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/preload.js') {
        const sdkPreload = path.join(
          os.homedir(),
          '.gemini',
          'antigravity',
          'lib',
          'node_modules',
          'sidecar_sdk',
          'preload.js',
        );
        let js = `window.sidecar = window.sidecar || { ui: { toggleAuxPane(r) { window.parent.postMessage({ type: 'toggle-aux-pane', payload: r }, '*'); }, toggleConversation(conversationId, options) { const payload = options && typeof options === 'object' ? { conversationId, ...options } : { conversationId }; window.parent.postMessage({ type: 'toggle-conversation', payload }, '*'); } } };`;
        try {
          if (fs.existsSync(sdkPreload)) {
            js = fs.readFileSync(sdkPreload, 'utf8');
          }
        } catch {
          // use fallback shim
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(req.method === 'HEAD' ? undefined : js);
        return;
      }

      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        (pathname === '/' ||
          pathname === '/index.html' ||
          pathname === '/settings' ||
          pathname === '/settings/' ||
          pathname === '/settings.html' ||
          pathname === '/how-it-works' ||
          pathname === '/how-it-works/' ||
          pathname === '/how-it-works.html')
      ) {
        const rawBuf = fs.readFileSync(uiIndexPath);
        const uiHash = computeUiHashFromBuffer(rawBuf);
        const rawHtml = rawBuf.toString('utf8');
        let html = rawHtml.replace('__SPECULATIVE_CSRF_TOKEN__', () => csrfToken);
        const htmlAttrs = [];
        if (uiHash && !/<html\b[^>]*\bdata-ui-hash=/i.test(html)) {
          htmlAttrs.push(`data-ui-hash="${uiHash}"`);
        }
        if (serverBootId && !/<html\b[^>]*\bdata-server-boot=/i.test(html)) {
          htmlAttrs.push(`data-server-boot="${serverBootId}"`);
        }
        if (htmlAttrs.length > 0) {
          html = html.replace(/<html\b/i, `<html ${htmlAttrs.join(' ')}`);
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(req.method === 'HEAD' ? undefined : html);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { ok: false, error: err?.message || 'Internal Server Error' });
    }
  };

  server = http.createServer(requestHandler);
  server.keepAliveTimeout = 10_000;
  server.headersTimeout = 15_000;

  function cleanup() {
    closed = true;
    ambientState.listening = false;
    clearTimeout(debounceTimer);
    clearTimeout(monitorBroadcastTimer);
    clearTimeout(ambientStartupTimer);
    clearTimeout(ambientLaunchTimer);
    clearTimeout(validityLaunchTimer);
    clearTimeout(backlogIdeationLaunchTimer);
    clearTimeout(rotSweepLaunchTimer);
    clearTimeout(reauthTimeoutTimer);
    reauthTimeoutTimer = null;
    reauthInProgress = false;
    try {
      reauthChild?.kill?.('SIGTERM');
    } catch {
      // ignore
    }
    reauthChild = null;
    clearInterval(ambientPollTimer);
    clearInterval(buildPollTimer);
    clearInterval(statTimer);
    clearInterval(keepaliveTimer);
    try {
      fsWatcher?.close?.();
    } catch {
      // ignore
    }
    try {
      uiFsWatcher?.close?.();
    } catch {
      // ignore
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  }

  server.on('close', cleanup);

  return {
    server,
    csrfToken,
    serverBootId,
    getUiHash,
    requestHandler,
    broadcast,
    getView: getFreshView,
    ambientState,
    triggerAmbientScan,
    triggerValidityCheck,
    triggerBacklogIdeation,
    triggerRotSweep,
    pollBrainActivity,
    pollBuildsOnce,
    refreshExternalMonitorSources,
    monitorRegistry,
    startupReconcilePromise,
    close: () =>
      new Promise((resolve) => {
        cleanup();
        server.close(() => resolve());
      }),
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isMain) {
  const statePath = process.env.SPECULATIVE_DEV_STATE_PATH || undefined;
  const userConfigPath = process.env.SPECULATIVE_DEV_CONFIG_PATH || undefined;
  const config = loadConfig({ userConfigPath });
  const port = Number(process.env.SPECULATIVE_DEV_PORT || config.port || 4778);
  const sidecarWebPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const host = process.env.SPECULATIVE_DEV_HOST || '127.0.0.1';
  const { server, requestHandler, close } = createSpeculativeServer({
    port,
    statePath,
    userConfigPath,
    ambientDefault: true,
    log: (msg) => console.log(msg),
  });

  let webServer = null;
  if (sidecarWebPort && sidecarWebPort !== port) {
    webServer = http.createServer(requestHandler);
    webServer.keepAliveTimeout = 10_000;
    webServer.headersTimeout = 15_000;
    webServer.on('error', (err) => {
      console.error('[speculative-dev] Aux Pane Web UI server error:', err);
    });
    webServer.listen(sidecarWebPort, host, () => {
      const boundWebPort = webServer.address()?.port ?? sidecarWebPort;
      console.log(
        `[speculative-dev] Antigravity Aux Pane Web UI listening on http://${host}:${boundWebPort}`,
      );
    });
  }

  const shutdown = () => {
    try {
      webServer?.close?.();
    } catch {
      // ignore
    }
    close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      if (sidecarWebPort && sidecarWebPort !== port) {
        return;
      }
      process.exit(0);
    }
    console.error('[speculative-dev] Server error:', err);
    process.exit(1);
  });

  server.listen(port, host, () => {
    const boundPort = server.address()?.port ?? port;
    console.log(`[speculative-dev] Inbox sidecar listening on http://${host}:${boundPort}`);
  });
}
