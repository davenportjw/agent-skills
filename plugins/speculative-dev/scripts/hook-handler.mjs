#!/usr/bin/env node
/**
 * Speculative Dev — Antigravity Lifecycle Hook Handler
 * ====================================================
 *
 * Wired by `hooks.json`:
 *   node ./scripts/hook-handler.mjs session-start
 *   node ./scripts/hook-handler.mjs stop
 *
 * Contract:
 *   - Reads JSON from stdin, writes strict protojson to stdout, never logs
 *     plain text to stdout, and always exits 0.
 *   - Filters out Antigravity subagents (`lastUserInput === ""` on Stop, or
 *     `isSubagent === true` / `parentConversationId`) and headless runs.
 *   - `session-start`: fast disk read; if readyBranches > 0 or proposed > 0,
 *     emits `{ injectSteps: [{ systemMessage: { systemMessage } }] }` (never
 *     setting `systemMessage.metadata`). On a fresh unconfigured install
 *     (`!decisionsConfigured && !state.onboardingNotifiedAt`), emits a one-time
 *     onboarding notice and persists `onboardingNotifiedAt` so subsequent
 *     sessions stay quiet. Empty configured inbox emits `{}`.
 *   - `pre-invocation` / `stop`: records session observation to disk, best-effort
 *     notifies the local sidecar on `127.0.0.1:${port}/api/notify`, and when the
 *     sidecar is offline falls back to spawning a detached CLI `scan --quiet` /
 *     `validity-check --quiet` once cooldown elapses. Uses an atomic mutex +
 *     90s debounce stamp (`${statePath}.spawn-inflight.json`) claimed *before*
 *     Keychain lookup so parallel turns and unconfigured/timed-out Keychains
 *     never fork `security` repeatedly or launch duplicate scans.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  findGitRootFast,
  isSafeConversationId,
  preferCompactTranscriptPath,
  readNonDefaultGitBranchFast,
} from './fast-utils.mjs';
import { extractTouchedFilesFromToolPayload } from './swarm-monitor.mjs';
import { inspectRepoFeatureDocs } from './spec-store.mjs';

let ledgerModPromise = null;
function loadLedger() {
  return (ledgerModPromise ??= import('./ledger.mjs'));
}

let decisionsModPromise = null;
function loadDecisionsClient() {
  return (decisionsModPromise ??= import('./decisions-client.mjs'));
}

let federatedBacklogModPromise = null;
function loadFederatedBacklog() {
  return (federatedBacklogModPromise ??= import('./federated-backlog.mjs'));
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_SCRIPT = path.join(__dirname, 'speculative-cli.mjs');

const ACTIVE_HOOK_EVENTS = new Set([
  'pre-invocation',
  'preinvocation',
  'user-prompt-submit',
  'userpromptsubmit',
  'turn-started',
]);

const MONITOR_TOOL_EVENTS = new Set([
  'pre-tool-use',
  'pretooluse',
  'post-tool-use',
  'posttooluse',
  'permission-request',
  'permissionrequest',
  'notification',
]);

const ABNORMAL_STOP_REASONS = new Set([
  'USER_CANCELED',
  'ERROR',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'TERMINAL_STEP_TYPE',
  'TERMINAL_CUSTOM_HOOK',
]);

export function parseHookStdin(rawStdin = '', eventArg = '') {
  const trimmed = String(rawStdin || '').trim();
  let payload = {};
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed;
      }
    } catch {
      payload = {};
    }
  }

  const ev = String(eventArg || payload.hookEventName || payload.hook_event_name || '')
    .toLowerCase()
    .trim();
  const isSessionStart = ev === 'session-start' || ev === 'sessionstart';

  const artifactDirectoryPath =
    typeof payload.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath.trim() : '';

  const rawConversationId =
    (typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '') ||
    (typeof payload.session_id === 'string' ? payload.session_id.trim() : '') ||
    (typeof payload.threadId === 'string' ? payload.threadId.trim() : '') ||
    (artifactDirectoryPath ? path.basename(artifactDirectoryPath) : '');
  const hadInvalidConversationId = Boolean(rawConversationId && !isSafeConversationId(rawConversationId));
  const conversationId = hadInvalidConversationId ? '' : rawConversationId;

  const rawWorkspaceRoot =
    (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string'
      ? payload.workspacePaths[0].trim()
      : '') ||
    (typeof payload.cwd === 'string' ? payload.cwd.trim() : '');
  const workspaceRoot = rawWorkspaceRoot.includes('\0') ? '' : rawWorkspaceRoot;

  let transcriptPath =
    typeof payload.transcript_path === 'string'
      ? payload.transcript_path.trim()
      : typeof payload.transcriptPath === 'string'
        ? payload.transcriptPath.trim()
        : '';

  if (transcriptPath) {
    transcriptPath = preferCompactTranscriptPath(transcriptPath);
  }
  if (!transcriptPath && artifactDirectoryPath) {
    const candidate = path.join(artifactDirectoryPath, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(candidate)) transcriptPath = candidate;
  }
  if (!transcriptPath && conversationId) {
    const candidate = path.join(
      os.homedir(),
      '.gemini',
      'antigravity',
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    if (fs.existsSync(candidate)) transcriptPath = candidate;
  }

  const lastUserInput =
    typeof payload.lastUserInput === 'string'
      ? payload.lastUserInput
      : typeof payload.prompt === 'string'
        ? payload.prompt
        : undefined;

  const fullyIdle = payload.fullyIdle === false ? false : true;
  const terminationReason =
    typeof payload.terminationReason === 'string' ? payload.terminationReason.trim() : '';
  const invocationNum =
    payload.invocationNum !== undefined && Number.isFinite(Number(payload.invocationNum))
      ? Number(payload.invocationNum)
      : undefined;
  const initialNumSteps =
    payload.initialNumSteps !== undefined && Number.isFinite(Number(payload.initialNumSteps))
      ? Number(payload.initialNumSteps)
      : undefined;

  const rawParentConversationId =
    typeof payload.parentConversationId === 'string' ? payload.parentConversationId.trim() : '';
  const parentConversationId =
    rawParentConversationId && isSafeConversationId(rawParentConversationId)
      ? rawParentConversationId
      : '';
  const toolName =
    typeof payload.toolName === 'string'
      ? payload.toolName.trim()
      : typeof payload.tool_name === 'string'
        ? payload.tool_name.trim()
        : typeof payload.tool === 'string'
          ? payload.tool.trim()
          : '';
  const touchedFiles = extractTouchedFilesFromToolPayload(payload, workspaceRoot);

  const isSubagent =
    payload.isSubagent === true ||
    Boolean(rawParentConversationId) ||
    ev === 'subagent-stop' ||
    ev === 'subagentstop' ||
    (!isSessionStart &&
      !MONITOR_TOOL_EVENTS.has(ev) &&
      typeof payload.lastUserInput === 'string' &&
      payload.lastUserInput.trim() === '');

  return {
    event: ev,
    conversationId,
    hadInvalidConversationId,
    parentConversationId,
    workspaceRoot,
    artifactDirectoryPath,
    transcriptPath,
    lastUserInput,
    toolName,
    touchedFiles,
    fullyIdle,
    terminationReason,
    invocationNum,
    initialNumSteps,
    isSubagent,
    payload,
  };
}

export function isHeadlessHook(info = {}, env = process.env) {
  const e = env || {};
  const isTruthy = (v) => v === true || /^(1|true|yes|on)$/i.test(String(v || '').trim());
  if (
    isTruthy(e.SPECULATIVE_DEV_DISABLE) ||
    isTruthy(e.SPECULATIVE_DEV_HEADLESS) ||
    isTruthy(e.AGY_HEADLESS) ||
    isTruthy(e.ANTIGRAVITY_HEADLESS)
  ) {
    return true;
  }
  const p = info.payload || {};
  return (
    isTruthy(p.headless) ||
    isTruthy(p.isHeadless) ||
    isTruthy(p.printMode) ||
    isTruthy(p.nonInteractive) ||
    String(p.mode || '').trim().toLowerCase() === 'print'
  );
}

async function notifySidecarBestEffort(port, timeoutMs = 250, payload = {}) {
  const { default: http } = await import('node:http');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result = { notified: false, scanScheduled: false }) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    try {
      const body = JSON.stringify(payload || {});
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: '/api/notify',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
          timeout: timeoutMs,
        },
        (res) => {
          let raw = '';
          res.on('data', (chunk) => {
            if (raw.length < 16384) raw += chunk.toString('utf8');
          });
          res.on('end', () => {
            let parsed = null;
            try {
              parsed = raw ? JSON.parse(raw) : null;
            } catch {
              parsed = null;
            }
            finish({
              notified: res.statusCode === 200,
              scanScheduled: Boolean(parsed?.scanScheduled),
              validityScheduled: Boolean(parsed?.validityScheduled),
              backlogIdeationScheduled: Boolean(parsed?.backlogIdeationScheduled),
              ambientListening: parsed?.ambientListening !== false,
            });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy();
        finish();
      });
      req.on('error', () => finish());
      req.end(body);
    } catch {
      finish();
    }
    setTimeout(() => finish(), timeoutMs + 50).unref?.();
  });
}

function resolveWorkspaceKey(rawWorkspace) {
  if (typeof rawWorkspace !== 'string' || !rawWorkspace.trim()) return '';
  const resolved = path.resolve(rawWorkspace.trim());
  const gitRoot = findGitRootFast(resolved) || resolved;
  try {
    return fs.realpathSync(gitRoot);
  } catch {
    return gitRoot;
  }
}

const DEFAULT_SPAWN_INFLIGHT_DEBOUNCE_MS = 90_000;
const GLOBAL_SCAN_INFLIGHT_KEY = 'scan:global';

function resolveInflightDebounceMs(options = {}) {
  if (options.inflightDebounceMs !== undefined) {
    return Number(options.inflightDebounceMs);
  }
  return typeof options.spawnFn === 'function' ? 0 : DEFAULT_SPAWN_INFLIGHT_DEBOUNCE_MS;
}

async function shouldSpawnBackgroundScan(state, config, env, nowMs, options = {}, ledger) {
  const trigger = options.trigger || 'stop';
  if (trigger === 'active') {
    if (config.harvester?.autoScanWhileActive === false) return false;
  } else {
    if (!config.harvester?.autoScanOnStop) return false;
  }
  const budget = ledger.getBudgetSnapshot(state, config, { now: new Date(nowMs) });
  if (budget.decisionBudgetExhausted) {
    return false;
  }
  const cooldownMin = Number(config.harvester?.scanCooldownMinutes ?? 15);
  const wsKey = resolveWorkspaceKey(options.workspaceRoot);
  const wsMap = state.lastScanByWorkspace || {};
  const hasWsHistory = Object.keys(wsMap).length > 0;
  let lastIso = null;
  if (wsKey && hasWsHistory) {
    lastIso = wsMap[wsKey] || null;
    if (!lastIso) {
      for (const [k, v] of Object.entries(wsMap)) {
        if (resolveWorkspaceKey(k) === wsKey) {
          lastIso = v;
          break;
        }
      }
    }
  } else {
    lastIso = state.lastScanAt;
  }
  let lastMs = lastIso ? Date.parse(lastIso) : 0;
  if (!Number.isFinite(lastMs)) lastMs = 0;
  if (state.lastScanAt) {
    const globalMs = Date.parse(state.lastScanAt);
    if (Number.isFinite(globalMs) && globalMs > lastMs) {
      lastMs = globalMs;
    }
  }
  if (lastMs > 0 && nowMs - lastMs < cooldownMin * 60_000) {
    return false;
  }
  // Atomically claim the global 90s slot BEFORE Keychain lookup so parallel sessions
  // across workspaces and unconfigured/timed-out Keychains never fork `security`
  // repeatedly or launch simultaneous cross-repo CLI scans.
  if (
    !ledger.tryClaimSpawnInflight(
      options.statePath,
      GLOBAL_SCAN_INFLIGHT_KEY,
      nowMs,
      options.inflightDebounceMs,
    )
  ) {
    return false;
  }
  const { resolveDecisionsAuth } = await loadDecisionsClient();
  const auth = resolveDecisionsAuth(config.decisions, env, options);
  if (!auth.configured) return false;
  return true;
}

function hasPendingValidityAuditItems(state, config, ledger) {
  const prefs = ledger.normalizePreferences(config?.preferences || {});
  if (
    (Array.isArray(state?.proposals) ? state.proposals : []).some(
      (p) => p && p.status === 'proposed' && !ledger.isRepoIgnored(p, prefs.ignoreRepos),
    )
  ) {
    return true;
  }
  const backlogCfg = ledger.normalizeBacklogConfig(config?.backlog || {});
  const backlogState = ledger.normalizeBacklogState(state?.backlog);
  for (const reg of backlogCfg.registeredRepos) {
    if (ledger.isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos)) continue;
    const stored = backlogState.repos[reg.path];
    if (!stored || !Array.isArray(stored.items)) continue;
    if (stored.items.some((it) => it && (it.status === 'todo' || it.status === 'in_progress'))) {
      return true;
    }
  }
  return false;
}

function shouldSpawnBackgroundValidityCheck(state, config, _env, nowMs, options = {}, ledger) {
  if (config.harvester?.validityCheckEnabled === false) return false;
  const rawMin = Number(config.harvester?.validityCheckMinutes ?? 10);
  const intervalMin = Number.isFinite(rawMin) ? Math.max(0, Math.min(180, Math.round(rawMin))) : 10;
  if (intervalMin <= 0) return false;
  if (!hasPendingValidityAuditItems(state, config, ledger)) return false;
  const budget = ledger.getBudgetSnapshot(state, config, { now: new Date(nowMs) });
  if (budget.agyTokensRemaining <= 0 || budget.ideatorCallsRemaining <= 0) {
    return false;
  }
  const lastValidityMs = state.lastValidityCheckAt ? Date.parse(state.lastValidityCheckAt) : 0;
  if (Number.isFinite(lastValidityMs) && lastValidityMs > 0 && nowMs - lastValidityMs < intervalMin * 60_000) {
    return false;
  }
  if (!ledger.tryClaimSpawnInflight(options.statePath, 'validity', nowMs, options.inflightDebounceMs)) {
    return false;
  }
  return true;
}

function hasWatchedReposForBacklogIdeation(config, ledger) {
  const backlogCfg = ledger.normalizeBacklogConfig(config?.backlog || {});
  if (!backlogCfg.enabled || !backlogCfg.ideationEnabled || backlogCfg.ideationIntervalMinutes <= 0) {
    return false;
  }
  const prefs = ledger.normalizePreferences(config?.preferences || {});
  return backlogCfg.registeredRepos.some(
    (reg) =>
      reg?.path &&
      !ledger.isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos) &&
      fs.existsSync(reg.path),
  );
}

async function shouldSpawnBackgroundBacklogIdeation(state, config, env, nowMs, options = {}, ledger) {
  const backlogCfg = ledger.normalizeBacklogConfig(config?.backlog || {});
  if (!backlogCfg.enabled || !backlogCfg.ideationEnabled) return false;
  const intervalMin = backlogCfg.ideationIntervalMinutes;
  if (intervalMin <= 0) return false;
  if (!hasWatchedReposForBacklogIdeation(config, ledger)) return false;
  const budget = ledger.getBudgetSnapshot(state, config, { now: new Date(nowMs) });
  // Allow the 4-hour cadence to fire even when daily ideation calls/AGY tokens are exhausted:
  // `runBacklogIdeationSweep` deterministically promotes existing unblocked backlog items with 0 ideation calls.
  if (budget.decisionBudgetExhausted) {
    return false;
  }
  const lastMs = state.lastBacklogIdeationAt ? Date.parse(state.lastBacklogIdeationAt) : 0;
  if (Number.isFinite(lastMs) && lastMs > 0 && nowMs - lastMs < intervalMin * 60_000) {
    return false;
  }
  if (!ledger.tryClaimSpawnInflight(options.statePath, 'backlog_ideation', nowMs, options.inflightDebounceMs)) {
    return false;
  }
  const { resolveDecisionsAuth } = await loadDecisionsClient();
  const auth = resolveDecisionsAuth(config.decisions, env, options);
  if (!auth.configured) return false;
  return true;
}

export async function handleHookEvent(eventArg = '', rawStdin = '', options = {}) {
  const env = options.env || process.env;
  const info = parseHookStdin(rawStdin, eventArg);
  const headless = isHeadlessHook(info, env);
  const ev = info.event || String(eventArg || '').toLowerCase().trim();
  const isStopEvent = ev === 'stop' || ev === 'subagent-stop' || ev === 'subagentstop';
  const isMonitorToolEvent = MONITOR_TOOL_EVENTS.has(ev);

  // Fast-exit headless hooks BEFORE loading ledger.mjs or parsing state.json.
  if (headless) {
    return {
      stdout: isStopEvent ? { decision: 'allow' } : {},
      spawnedScan: false,
    };
  }

  // Ultra-fast monitor-only path for PreToolUse / PostToolUse / PermissionRequest:
  // Zero state.json writes, zero Keychain lookups, zero scan spawns — just a 120ms best-effort
  // telemetry pulse to the local sidecar so the Unified Swarm Monitor sees active tools & edited files.
  if (isMonitorToolEvent) {
    let monitorNotified = false;
    if (options.notify !== false && info.conversationId) {
      const port = Number(options.port || env.SPECULATIVE_DEV_PORT || 4778);
      const branch = info.workspaceRoot ? readNonDefaultGitBranchFast(info.workspaceRoot) : '';
      const notifyRes = await notifySidecarBestEffort(port, Number(options.notifyTimeoutMs || 120), {
        event: ev,
        monitorOnly: true,
        compact: true,
        conversationId: info.conversationId,
        parentConversationId: info.parentConversationId,
        isSubagent: info.isSubagent,
        workspaceRoot: info.workspaceRoot,
        branch,
        toolName: info.toolName,
        touchedFiles: info.touchedFiles,
      });
      monitorNotified = Boolean(notifyRes.notified);
    }
    return { stdout: {}, spawnedScan: false, monitorNotified };
  }

  // Fast-exit subagent hooks BEFORE loading ledger.mjs or parsing state.json, while optionally
  // sending a lightweight monitor-only pulse for linked `/swarm` workers & subagents when enabled.
  if (info.isSubagent) {
    const inTestRunner = Boolean(
      process.env.NODE_TEST_CONTEXT || env.NODE_TEST_CONTEXT || process.env.VITEST || process.env.JEST_WORKER_ID,
    );
    const shouldPulseSubagent =
      Boolean(info.conversationId && info.parentConversationId) &&
      (options.notify === true || (options.notify !== false && !inTestRunner));
    if (shouldPulseSubagent) {
      const port = Number(options.port || env.SPECULATIVE_DEV_PORT || 4778);
      const branch = info.workspaceRoot ? readNonDefaultGitBranchFast(info.workspaceRoot) : '';
      await notifySidecarBestEffort(port, Number(options.notifyTimeoutMs || 120), {
        event: ev,
        monitorOnly: true,
        compact: true,
        conversationId: info.conversationId,
        parentConversationId: info.parentConversationId,
        isSubagent: true,
        workspaceRoot: info.workspaceRoot,
        branch,
        lastUserInput: info.lastUserInput || '',
        fullyIdle: info.fullyIdle,
        terminationReason: info.terminationReason,
      });
    }
    return {
      stdout: isStopEvent ? { decision: 'allow' } : {},
      spawnedScan: false,
    };
  }

  const isKnownEvent =
    ev === 'session-start' || ev === 'sessionstart' || ACTIVE_HOOK_EVENTS.has(ev) || isStopEvent;
  if (!isKnownEvent) {
    return { stdout: {}, spawnedScan: false };
  }

  const ledger = await loadLedger();
  const statePath = options.statePath || ledger.DEFAULT_STATE_PATH;
  const userConfigPath = options.userConfigPath || ledger.DEFAULT_USER_CONFIG_PATH;
  const defaultsPath = options.defaultsPath;
  const now = options.now || new Date();

  const config = ledger.loadConfig({ userConfigPath, defaultsPath });
  const userRaw = ledger.readJsonSafe(userConfigPath);
  const state = ledger.readState(statePath, now);
  if (userRaw && (userRaw.mode === 'propose' || userRaw.mode === 'auto-budget')) {
    state.mode = userRaw.mode;
  }

  if (ev === 'session-start' || ev === 'sessionstart') {
    const readyBranches = state.proposals.filter((p) => p.status === 'ready_branch').length;
    const queued = state.proposals.filter((p) => p.status === 'queued').length;
    const proposed = state.proposals.filter((p) => p.status === 'proposed').length;
    const pendingFeedbackItems = (Array.isArray(state.discardBlocks) ? state.discardBlocks : []).reduce(
      (sum, blk) => {
        if (!blk || blk.dismissedAt || !Array.isArray(blk.items)) return sum;
        return sum + blk.items.filter((it) => it && !it.feedbackAt && !it.restoredAt).length;
      },
      0,
    );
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

    let showOnboardingNotice = false;
    let reauthNotice = '';
    const unscoredProposed = state.proposals.filter(
      (p) => p && p.status === 'proposed' && !p.decision,
    ).length;
    const hasPotentialReauthSignal =
      Boolean(state.decisionsNeedsReauth) ||
      Boolean(state.lastScanError) ||
      state.proposals.some(
        (p) => p && p.status === 'proposed' && !p.decision && p.decisionStatus === 'auth_error',
      );
    if (!state.onboardingNotifiedAt || hasPotentialReauthSignal) {
      const { resolveDecisionsAuth, isAdcReauthError } = await loadDecisionsClient();
      const auth = resolveDecisionsAuth(
        config.decisions || {},
        env,
        Object.keys(authOpts).length > 0 ? authOpts : undefined,
      );
      if (!state.onboardingNotifiedAt && !auth.configured) {
        showOnboardingNotice = true;
        const latestState = ledger.readState(statePath, now);
        ledger.writeState({ ...latestState, onboardingNotifiedAt: now.toISOString() }, statePath);
      }
      if (auth.source === 'vertex-adc') {
        const adcErrProposal = state.proposals.find(
          (p) =>
            p &&
            p.status === 'proposed' &&
            !p.decision &&
            p.decisionStatus === 'auth_error' &&
            isAdcReauthError(p.decisionError),
        );
        const reauthErr = isAdcReauthError(state.lastScanError)
          ? state.lastScanError
          : state.decisionsNeedsReauth && state.lastScanError
            ? state.lastScanError
            : adcErrProposal?.decisionError || '';
        if (state.decisionsNeedsReauth || reauthErr) {
          const missingAdc = /not found/i.test(reauthErr);
          const unscoredSuffix =
            unscoredProposed > 0
              ? ` (${unscoredProposed} unscored ${unscoredProposed === 1 ? 'idea' : 'ideas'})`
              : '';
          reauthNotice = missingAdc
            ? `ACTION REQUIRED: Google Cloud ADC missing — scoring paused${unscoredSuffix}. Run \`gcloud auth application-default login\` or click Sign in in the Inbox.`
            : `ACTION REQUIRED: Google Cloud Vertex AI auth expired — scoring paused${unscoredSuffix}. Run \`gcloud auth application-default login\` or click Sign in in the Inbox.`;
        }
      }
    }

    let sharedBacklogHint = '';
    let repoFeaturesHint = '';
    if (info.workspaceRoot) {
      try {
        const { detectRepoSharedBacklog } = await loadFederatedBacklog();
        const shared = detectRepoSharedBacklog(info.workspaceRoot);
        if (shared && Array.isArray(shared.sources) && shared.sources.length > 0) {
          const activeSources = shared.sources.filter((s) => s.openCount > 0 || s.kind === 'manifest');
          if (activeSources.length > 0) {
            const formatted = activeSources
              .map((s) => `${s.relPath} (${s.openCount} open)`)
              .join(', ');
            sharedBacklogHint = `Shared repo backlog: ${formatted}`;
          }
        }
      } catch {
        // never fail SessionStart hook on optional backlog detection
      }
      try {
        const repoDocs = inspectRepoFeatureDocs(info.workspaceRoot);
        if (repoDocs && (repoDocs.hasFeaturesIndex || repoDocs.featureSpecs.length > 0)) {
          const featParts = [];
          if (repoDocs.hasFeaturesIndex) featParts.push(repoDocs.featuresIndexPath);
          if (repoDocs.featureSpecs.length > 0) {
            featParts.push(
              `${repoDocs.featureSpecs.length} feature ${repoDocs.featureSpecs.length === 1 ? 'spec' : 'specs'} in docs/features/`,
            );
          }
          repoFeaturesHint = `Repo features: ${featParts.join(' (')}${repoDocs.hasFeaturesIndex && repoDocs.featureSpecs.length > 0 ? ')' : ''}`;
        }
      } catch {
        // never fail SessionStart hook on optional feature-doc detection
      }
    }

    const repoDocHints = [sharedBacklogHint, repoFeaturesHint].filter(Boolean).join(' · ');

    if (readyBranches === 0 && queued === 0 && proposed === 0 && pendingFeedbackItems === 0) {
      if (!showOnboardingNotice && !reauthNotice && !repoDocHints) {
        return { stdout: {}, spawnedScan: false };
      }
      const msgParts = [];
      if (reauthNotice) msgParts.push(reauthNotice);
      if (repoDocHints) msgParts.push(`${repoDocHints}.`);
      if (showOnboardingNotice) {
        msgParts.push(
          'Connect a Gemini API key in OS Keychain to score follow-ups with gemini-decision-2. Run `/speculate` or open',
        );
      }
      const msg = showOnboardingNotice
        ? `Speculative Dev: ${msgParts.join(' ')} [Speculative Inbox](sidecar://speculative-dev/speculative-daemon/).`
        : `Speculative Dev: ${msgParts.join(' · ')} [Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)`;
      return {
        stdout: {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: msg,
              },
            },
          ],
        },
        spawnedScan: false,
      };
    }

    const parts = [];
    if (readyBranches > 0) {
      parts.push(`${readyBranches} ready ${readyBranches === 1 ? 'branch' : 'branches'}`);
    }
    if (queued > 0) {
      parts.push(`${queued} queued`);
    }
    if (proposed > 0) {
      parts.push(`${proposed} ${proposed === 1 ? 'proposal' : 'proposals'}`);
    }
    if (pendingFeedbackItems > 0) {
      parts.push(
        `${pendingFeedbackItems} discarded ${pendingFeedbackItems === 1 ? 'idea' : 'ideas'} awaiting feedback`,
      );
    }
    const onboardingSuffix = showOnboardingNotice
      ? ' Connect a Gemini API key via `/speculate` to enable scoring.'
      : '';
    const reauthPrefix = reauthNotice ? `${reauthNotice} · ` : '';
    const repoDocSuffix = repoDocHints ? ` · ${repoDocHints}.` : '';
    const msg = `Speculative Dev: ${reauthPrefix}${parts.join(', ')} (${state.mode}).${repoDocSuffix}${onboardingSuffix} [Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)`;
    return {
      stdout: {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: msg,
            },
          },
        ],
      },
      spawnedScan: false,
    };
  }

  if (ACTIVE_HOOK_EVENTS.has(ev)) {
    const hasRealWorkspaceOrTranscript = Boolean(
      info.transcriptPath || (info.workspaceRoot && findGitRootFast(info.workspaceRoot)),
    );
    const convId = info.hadInvalidConversationId
      ? ''
      : info.conversationId || (hasRealWorkspaceOrTranscript ? `session_${now.getTime()}` : '');
    let nextState = state;
    let heldQueuedIds = [];

    if (convId) {
      const prevSession = (state.sessions || []).find((s) => s && s.conversationId === convId);
      const prevActivityMs = prevSession
        ? Date.parse(prevSession.lastActivityAt || prevSession.observedAt || '')
        : 0;
      const incomingInput =
        info.lastUserInput !== undefined
          ? String(info.lastUserInput || '').slice(0, 240)
          : String(prevSession?.lastUserInput || '').slice(0, 240);
      const isRedundantActive =
        Boolean(prevSession) &&
        prevSession.status === 'active' &&
        incomingInput === String(prevSession.lastUserInput || '') &&
        Number.isFinite(prevActivityMs) &&
        now.getTime() - prevActivityMs >= 0 &&
        now.getTime() - prevActivityMs < 5000;

      const branch = info.workspaceRoot ? readNonDefaultGitBranchFast(info.workspaceRoot) : '';
      const observed = ledger.recordSessionObservation(
        state,
        {
          conversationId: convId,
          workspaceRoot: info.workspaceRoot,
          transcriptPath: info.transcriptPath,
          lastUserInput: info.lastUserInput,
          status: 'active',
          branch,
        },
        now,
      );
      const holdRes = ledger.holdAutoQueuedBuildsForThread(
        observed,
        convId,
        `Held: thread ${convId.slice(0, 8)} continued after this idea was generated; requires manual approval.`,
        now,
      );
      nextState = holdRes.state;
      heldQueuedIds = holdRes.heldIds;

      if (!isRedundantActive || heldQueuedIds.length > 0) {
        ledger.writeState(nextState, statePath);
      }
    }

    let notifyRes = {
      notified: false,
      scanScheduled: false,
      validityScheduled: false,
      backlogIdeationScheduled: false,
      ambientListening: false,
    };
    const validityEnabledForHook =
      config.harvester?.validityCheckEnabled !== false &&
      Number(config.harvester?.validityCheckMinutes ?? 10) > 0;
    const backlogIdeationEnabledForHook = hasWatchedReposForBacklogIdeation(config, ledger);
    if (options.notify !== false) {
      const port = Number(options.port || env.SPECULATIVE_DEV_PORT || config.port || 4778);
      const branch = info.workspaceRoot ? readNonDefaultGitBranchFast(info.workspaceRoot) : '';
      notifyRes = await notifySidecarBestEffort(port, Number(options.notifyTimeoutMs || 250), {
        event: 'pre-invocation',
        compact: true,
        conversationId: info.conversationId,
        parentConversationId: info.parentConversationId,
        workspaceRoot: info.workspaceRoot,
        branch,
        lastUserInput: info.lastUserInput || '',
        transcriptPath: info.transcriptPath,
        active: true,
        triggerScan: config.harvester?.autoScanWhileActive !== false,
        triggerValidityCheck: validityEnabledForHook,
        triggerBacklogIdeation: backlogIdeationEnabledForHook,
      });
    }

    const daemonOwnsAmbient = Boolean(notifyRes.notified && notifyRes.ambientListening);
    const inflightDebounceMs = resolveInflightDebounceMs(options);
    const scanInflightKey = GLOBAL_SCAN_INFLIGHT_KEY;
    const nowMs = options.now ? now.getTime() : Date.now();
    let spawnedScan = false;
    let spawnedValidityCheck = false;
    let spawnedBacklogIdeation = false;
    if (
      !daemonOwnsAmbient &&
      !notifyRes.scanScheduled &&
      options.allowSpawn !== false &&
      (await shouldSpawnBackgroundScan(
        nextState,
        config,
        env,
        nowMs,
        {
          trigger: 'active',
          readKeychainImpl: options.readKeychainImpl,
          workspaceRoot: info.workspaceRoot,
          statePath,
          inflightDebounceMs,
        },
        ledger,
      ))
    ) {
      const spawnFn = options.spawnFn || spawn;
      const args = [CLI_SCRIPT, 'scan', '--quiet'];
      if (info.workspaceRoot) args.push('--workspace', info.workspaceRoot);
      if (options.statePath) args.push('--state', options.statePath);
      if (options.userConfigPath) args.push('--config', options.userConfigPath);
      try {
        const child = spawnFn(process.execPath, args, {
          detached: true,
          stdio: 'ignore',
          env,
        });
        child?.on?.('error', () => {});
        child?.unref?.();
        spawnedScan = true;
      } catch {
        spawnedScan = false;
        ledger.releaseSpawnInflight(statePath, scanInflightKey, nowMs, inflightDebounceMs);
      }
    }
    if (
      !daemonOwnsAmbient &&
      !notifyRes.validityScheduled &&
      options.allowSpawn !== false &&
      shouldSpawnBackgroundValidityCheck(
        nextState,
        config,
        env,
        nowMs,
        {
          readKeychainImpl: options.readKeychainImpl,
          statePath,
          inflightDebounceMs,
        },
        ledger,
      )
    ) {
      const spawnFn = options.spawnFn || spawn;
      const args = [CLI_SCRIPT, 'validity-check', '--quiet'];
      if (options.statePath) args.push('--state', options.statePath);
      if (options.userConfigPath) args.push('--config', options.userConfigPath);
      try {
        const child = spawnFn(process.execPath, args, {
          detached: true,
          stdio: 'ignore',
          env,
        });
        child?.on?.('error', () => {});
        child?.unref?.();
        spawnedValidityCheck = true;
      } catch {
        spawnedValidityCheck = false;
        ledger.releaseSpawnInflight(statePath, 'validity', nowMs, inflightDebounceMs);
      }
    }
    if (
      !daemonOwnsAmbient &&
      !notifyRes.backlogIdeationScheduled &&
      options.allowSpawn !== false &&
      (await shouldSpawnBackgroundBacklogIdeation(
        nextState,
        config,
        env,
        nowMs,
        {
          readKeychainImpl: options.readKeychainImpl,
          statePath,
          inflightDebounceMs,
        },
        ledger,
      ))
    ) {
      const spawnFn = options.spawnFn || spawn;
      const args = [CLI_SCRIPT, 'backlog-ideate', '--quiet'];
      if (options.statePath) args.push('--state', options.statePath);
      if (options.userConfigPath) args.push('--config', options.userConfigPath);
      try {
        const child = spawnFn(process.execPath, args, {
          detached: true,
          stdio: 'ignore',
          env,
        });
        child?.on?.('error', () => {});
        child?.unref?.();
        spawnedBacklogIdeation = true;
      } catch {
        spawnedBacklogIdeation = false;
        ledger.releaseSpawnInflight(statePath, 'backlog_ideation', nowMs, inflightDebounceMs);
      }
    }

    return {
      stdout: {},
      spawnedScan,
      spawnedValidityCheck,
      spawnedBacklogIdeation,
      daemonScanScheduled: notifyRes.scanScheduled,
      daemonValidityScheduled: Boolean(notifyRes.validityScheduled),
      daemonBacklogIdeationScheduled: Boolean(notifyRes.backlogIdeationScheduled),
      heldQueuedIds,
    };
  }

  if (isStopEvent) {
    const stillActive =
      info.fullyIdle === false && !ABNORMAL_STOP_REASONS.has(info.terminationReason);
    let nextState = state;
    const hasRealStopContext = Boolean(
      info.transcriptPath || (info.workspaceRoot && findGitRootFast(info.workspaceRoot)),
    );
    if (!info.hadInvalidConversationId && (info.conversationId || hasRealStopContext)) {
      const convId = info.conversationId || `session_${now.getTime()}`;
      const branch = info.workspaceRoot ? readNonDefaultGitBranchFast(info.workspaceRoot) : '';
      nextState = ledger.recordSessionObservation(
        state,
        {
          conversationId: convId,
          workspaceRoot: info.workspaceRoot,
          transcriptPath: info.transcriptPath,
          lastUserInput: info.lastUserInput || '',
          status: stillActive ? 'active' : 'idle',
          branch,
        },
        now,
      );
      if (stillActive) {
        nextState = ledger.holdAutoQueuedBuildsForThread(
          nextState,
          convId,
          `Held: conversation thread ${convId.slice(0, 8)} is still active.`,
          now,
        ).state;
      }
      ledger.writeState(nextState, statePath);
    }

    let notifyRes = {
      notified: false,
      scanScheduled: false,
      validityScheduled: false,
      backlogIdeationScheduled: false,
      ambientListening: false,
    };
    const validityEnabledForHook =
      config.harvester?.validityCheckEnabled !== false &&
      Number(config.harvester?.validityCheckMinutes ?? 10) > 0;
    const backlogIdeationEnabledForHook = hasWatchedReposForBacklogIdeation(config, ledger);
    if (options.notify !== false) {
      const port = Number(options.port || env.SPECULATIVE_DEV_PORT || config.port || 4778);
      const branch = info.workspaceRoot ? readNonDefaultGitBranchFast(info.workspaceRoot) : '';
      notifyRes = await notifySidecarBestEffort(port, Number(options.notifyTimeoutMs || 250), {
        event: 'stop',
        compact: true,
        conversationId: info.conversationId,
        parentConversationId: info.parentConversationId,
        workspaceRoot: info.workspaceRoot,
        branch,
        lastUserInput: info.lastUserInput || '',
        fullyIdle: info.fullyIdle,
        terminationReason: info.terminationReason,
        transcriptPath: info.transcriptPath,
        active: stillActive,
        triggerScan: Boolean(config.harvester?.autoScanOnStop),
        triggerValidityCheck: validityEnabledForHook,
        triggerBacklogIdeation: backlogIdeationEnabledForHook,
      });
    }

    // When the live ambient sidecar daemon acknowledged /api/notify, let the daemon's
    // authoritative timer govern ambient scans instead of spawning a duplicate CLI fallback
    // that would bypass the timer.
    const daemonOwnsAmbient = Boolean(notifyRes.notified && notifyRes.ambientListening);
    const inflightDebounceMs = resolveInflightDebounceMs(options);
    const scanInflightKey = GLOBAL_SCAN_INFLIGHT_KEY;
    const nowMs = options.now ? now.getTime() : Date.now();
    let spawnedScan = false;
    let spawnedValidityCheck = false;
    let spawnedBacklogIdeation = false;
    if (
      !daemonOwnsAmbient &&
      !notifyRes.scanScheduled &&
      options.allowSpawn !== false &&
      (await shouldSpawnBackgroundScan(
        nextState,
        config,
        env,
        nowMs,
        {
          readKeychainImpl: options.readKeychainImpl,
          workspaceRoot: info.workspaceRoot,
          statePath,
          inflightDebounceMs,
        },
        ledger,
      ))
    ) {
      const spawnFn = options.spawnFn || spawn;
      const args = [CLI_SCRIPT, 'scan', '--quiet'];
      if (info.workspaceRoot) args.push('--workspace', info.workspaceRoot);
      if (options.statePath) args.push('--state', options.statePath);
      if (options.userConfigPath) args.push('--config', options.userConfigPath);
      try {
        const child = spawnFn(process.execPath, args, {
          detached: true,
          stdio: 'ignore',
          env,
        });
        child?.on?.('error', () => {});
        child?.unref?.();
        spawnedScan = true;
      } catch {
        spawnedScan = false;
        ledger.releaseSpawnInflight(statePath, scanInflightKey, nowMs, inflightDebounceMs);
      }
    }
    if (
      !daemonOwnsAmbient &&
      !notifyRes.validityScheduled &&
      options.allowSpawn !== false &&
      shouldSpawnBackgroundValidityCheck(
        nextState,
        config,
        env,
        nowMs,
        {
          readKeychainImpl: options.readKeychainImpl,
          statePath,
          inflightDebounceMs,
        },
        ledger,
      )
    ) {
      const spawnFn = options.spawnFn || spawn;
      const args = [CLI_SCRIPT, 'validity-check', '--quiet'];
      if (options.statePath) args.push('--state', options.statePath);
      if (options.userConfigPath) args.push('--config', options.userConfigPath);
      try {
        const child = spawnFn(process.execPath, args, {
          detached: true,
          stdio: 'ignore',
          env,
        });
        child?.on?.('error', () => {});
        child?.unref?.();
        spawnedValidityCheck = true;
      } catch {
        spawnedValidityCheck = false;
        ledger.releaseSpawnInflight(statePath, 'validity', nowMs, inflightDebounceMs);
      }
    }
    if (
      !daemonOwnsAmbient &&
      !notifyRes.backlogIdeationScheduled &&
      options.allowSpawn !== false &&
      (await shouldSpawnBackgroundBacklogIdeation(
        nextState,
        config,
        env,
        nowMs,
        {
          readKeychainImpl: options.readKeychainImpl,
          statePath,
          inflightDebounceMs,
        },
        ledger,
      ))
    ) {
      const spawnFn = options.spawnFn || spawn;
      const args = [CLI_SCRIPT, 'backlog-ideate', '--quiet'];
      if (options.statePath) args.push('--state', options.statePath);
      if (options.userConfigPath) args.push('--config', options.userConfigPath);
      try {
        const child = spawnFn(process.execPath, args, {
          detached: true,
          stdio: 'ignore',
          env,
        });
        child?.on?.('error', () => {});
        child?.unref?.();
        spawnedBacklogIdeation = true;
      } catch {
        spawnedBacklogIdeation = false;
        ledger.releaseSpawnInflight(statePath, 'backlog_ideation', nowMs, inflightDebounceMs);
      }
    }

    return {
      stdout: { decision: 'allow' },
      spawnedScan,
      spawnedValidityCheck,
      spawnedBacklogIdeation,
      daemonScanScheduled: notifyRes.scanScheduled,
      daemonValidityScheduled: Boolean(notifyRes.validityScheduled),
      daemonBacklogIdeationScheduled: Boolean(notifyRes.backlogIdeationScheduled),
    };
  }

  return { stdout: {}, spawnedScan: false };
}

function readStdinAll() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    const timer = setTimeout(() => resolve(data), 1500);
    timer.unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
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
  const eventArg = process.argv[2] || '';
  const fallback = eventArg.toLowerCase() === 'stop' ? { decision: 'allow' } : {};
  try {
    const rawStdin = await readStdinAll();
    const result = await handleHookEvent(eventArg, rawStdin, {
      statePath: process.env.SPECULATIVE_DEV_STATE_PATH || undefined,
      userConfigPath: process.env.SPECULATIVE_DEV_CONFIG_PATH || undefined,
    });
    process.stdout.write(`${JSON.stringify(result.stdout || fallback)}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify(fallback)}\n`);
  }
  process.exit(0);
}
