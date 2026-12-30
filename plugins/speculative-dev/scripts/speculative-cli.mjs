#!/usr/bin/env node
/**
 * Speculative Dev CLI (`speculative-cli.mjs`)
 * ===========================================
 *
 * Commands:
 *   status                                         Show inbox, mode, and daily budget
 *   auth [status|set|clear|vertex]                 Inspect, save, verify, or configure Keychain / Vertex AI ADC
 *   scan [--workspace <dir>] [--quiet]             Harvest + score with gemini-decision-2
 *   mode [propose|auto-budget]                     Show or change operating mode
 *   executor [local|hybrid|fleet] [--os linux] [--tags a,b] [--no-fallback]
 *                                                  Show or configure local vs agy-fleet build executor
 *   budget [--tokens N] [--overflow drop|queue_next_day] [--concurrent N]
 *          [--decisions N] [--ideator N] [--interval M] [--no-drain]
 *                                                 Show or update daily token limit, overflow policy & concurrency
 *   build <id> [--force] [--no-queue]              Create isolated worktree or enqueue when busy
 *              [--no-dispatch]
 *   queue [list|add <id>|promote <id>|remove <id>|drain]
 *                                                  Inspect, reorder, or drain the speculative build queue
 *   unqueue <id>                                   Remove a queued proposal back to proposed
 *   check|verify <id> [--test-cmd "..."] [--max-diff N] [--force] [--clear-lock] [--no-ast-risk] [--ignore-diff-cap] [--ignore-uncovered-tests] [--no-drain]
 *                                                  Run diff-cap, test, cross-model review & merge-readiness checks & drain queue (--clear-lock removes an unheld stale index.lock)
 *   review <id> [--tier auto|quick|ui|api|cli|lib|recheck] [--parent <reviewId>] [--force] [--clear-lock] [--no-drain]
 *                                                  Run opposite-family cross-model review on a speculative worktree
 *   merge|adopt <id> [--reason "..."] [--no-merge] [--force] [--no-drain]
 *                                                  Merge checked branch into target branch, remove worktree/spec branch, mark complete & drain queue (use --no-merge to record completion only)
 *   discard <id> [--reason "..."] [--no-drain]     Discard proposal, remove worktree & drain queue
 *   rate <id> <up|down|clear> [--note "..."]       Rate proposal to train ideation & decision scoring
 *   prefs [show|set] [--focus a,b] [--avoid c,d]   Show or save setup preferences (impact focus, avoids, repos)
 *   memory [list|distill|add|pin|unpin|forget]     Inspect, refresh, pin, or forget learned taste memory rules
 *   projects [list|discover|add|remove|sync]       Manage watched repos and sync planning docs into dependency register
 *   backlog [list|add|done|todo|remove]            Inspect or edit dependency-ordered backlog items per repo
 *   restore <id>                                   Restore a stale proposal back to active inbox
 *   dismiss-stale [--reason "..."]                 Dismiss all stale proposals awaiting review
 *   clear                                          Clear all proposals & scan caches (useful when testing)
 *   stats                                          Show empirical calibration & token ROI
 *   serve [--port N]                               Start local sidecar HTTP/SSE server
 *
 * Global flags: --json, --state <path>, --config <path>
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_GET_KEY_URL,
  DEFAULT_KEYCHAIN_SERVICE,
  DEFAULT_VERTEX_DECISIONS_LOCATION,
  deleteKeychainSecret,
  formatUnsupportedVertexLocationError,
  inferIdeaSize,
  isAdcReauthError,
  isSafeGcpLocation,
  isSafeGcpProjectId,
  isSupportedVertexDecisionsLocation,
  resolveDecisionsAuth,
  verifyDecisionsConnection,
  writeKeychainSecret,
} from './decisions-client.mjs';
import {
  DEFAULT_STATE_PATH,
  DEFAULT_USER_CONFIG_PATH,
  DISCARD_FEEDBACK_REASONS,
  buildViewPayload,
  loadConfig,
  normalizeDiscardBlocks,
  readJsonSafe,
  readState,
  saveUserConfig,
  withStateFileLock,
  writeState,
} from './ledger.mjs';
import {
  buildFederatedWorkGraph,
  closeWorkNodeInState,
  promoteWorkNodeToProposalInState,
  reconcileFederatedClosure,
  reopenWorkNodeInState,
} from './federated-backlog.mjs';
import {
  buildDagSchedule,
  buildHandoffContextSnapshot,
  buildTakeoverBrief,
  normalizeExecutorPreference,
} from './dag-scheduler.mjs';
import {
  buildMergeTrainSnapshot,
  healReadyBranch,
  isSpecWorktreePath,
  runMergeTrain,
  runProposalCrossAudit,
} from './merge-train.mjs';
import { fetchFleetBuildLogs } from './fleet-executor.mjs';
import { buildMonitorSnapshot, resolveRepoCanonicalKey } from './swarm-monitor.mjs';
import { findGitRootFast } from './fast-utils.mjs';
import { VALID_CHAT_VIEWS, normalizeChatView, writeChatCard } from './chat-card.mjs';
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
  flushWorktreeForProposal,
  flushWorktreeForProposalAsync,
  forgetMemoryRule,
  getProposalSpecPreview,
  launchExecutionWave,
  launchSpeculativeBuild,
  pinMemoryRule,
  promoteQueuedBuild,
  rateProposal,
  refineSpeculativeProposal,
  refreshTasteMemory,
  registerBacklogRepo,
  removeBacklogItem,
  restoreDiscardBlockItem,
  restoreProposal,
  saveProposalSpecToRepo,
  resumeSpeculativeBuild,
  runBacklogIdeationSweep,
  runCrossReviewForProposal,
  runProposalRotSweep,
  runSpeculativeScan,
  runValidityCheck,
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
import { createSpeculativeServer } from './speculative-server.mjs';

export function parseArgs(argv = []) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (
      [
        'json',
        'quiet',
        'force',
        'no-dispatch',
        'no-auto-build',
        'no-queue',
        'no-drain',
        'no-ast-risk',
        'ignore-diff-cap',
        'rescore',
        'skip',
        'verify',
        'group-by-branch',
        'all',
        'new',
        'dry-run',
        'no-work-nodes',
        'no-markdown',
        'local',
        'enqueue-overflow',
        'live-only',
        'build',
        'raw',
        'help',
      ].includes(key)
    ) {
      flags[key] = true;
      continue;
    }
    const eq = key.indexOf('=');
    if (eq !== -1) {
      flags[key.slice(0, eq)] = key.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { command: positional[0] || 'status', args: positional.slice(1), flags };
}

function fetchDaemonMonitorBestEffort(port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/monitor',
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 512 * 1024) body += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            resolve(parsed?.monitor || null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

function notifyDaemonBestEffort(port) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/notify',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
        timeout: 150,
      },
      (res) => {
        res.resume();
        resolve();
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.on('error', () => resolve());
    req.end('{}');
  });
}

const RECONCILABLE_AUTH_STATUSES = new Set(['proposed', 'queued', 'building', 'ready_branch', 'stale']);

function reconcileAuthStateOnDisk(statePath, { onlyAdc = false } = {}) {
  if (!statePath || !fs.existsSync(statePath)) return false;
  const isAdcErr = (err) =>
    isAdcReauthError(err || '') || /ADC OAuth|Vertex AI ADC/i.test(String(err || ''));
  const isAuthOrUnconfiguredErr = (err) => {
    const s = String(err || '');
    if (!s) return false;
    return (
      isAdcErr(s) ||
      /\b(401|403|unauthenticated|unauthorized|forbidden|permission_denied|api_key_invalid|unconfigured)\b/i.test(s) ||
      /api key|not configured|auth set|auth vertex|keychain|credentials/i.test(s)
    );
  };
  let changed = false;
  withStateFileLock(statePath, () => {
    const curState = readState(statePath);
    const clearErr = Boolean(
      curState.lastScanError &&
        (onlyAdc ? isAdcErr(curState.lastScanError) : isAuthOrUnconfiguredErr(curState.lastScanError)),
    );
    const hasAuthErrorProposals = (curState.proposals || []).some(
      (p) =>
        p &&
        RECONCILABLE_AUTH_STATUSES.has(p.status) &&
        ((p.decisionStatus === 'auth_error' && !p.decision && (!onlyAdc || isAdcErr(p.decisionError))) ||
          (p.decision && isAdcErr(p.decisionError))),
    );
    if (curState.decisionsNeedsReauth || clearErr || hasAuthErrorProposals) {
      const nextProposals = hasAuthErrorProposals
        ? (curState.proposals || []).map((p) => {
            if (
              p &&
              RECONCILABLE_AUTH_STATUSES.has(p.status) &&
              p.decisionStatus === 'auth_error' &&
              !p.decision &&
              (!onlyAdc || isAdcErr(p.decisionError))
            ) {
              return { ...p, decisionStatus: 'unscored', decisionError: '' };
            }
            if (
              p &&
              RECONCILABLE_AUTH_STATUSES.has(p.status) &&
              p.decision &&
              isAdcErr(p.decisionError)
            ) {
              return { ...p, decisionError: '' };
            }
            return p;
          })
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
      changed = true;
    }
  });
  return changed;
}

function formatPct(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'n/a';
  return `${Math.round(Number(value) * 100)}%`;
}

function formatTokensApprox(value) {
  const n = Math.max(0, Math.round(Number(value) || 0));
  if (n < 1000) return `~${n}`;
  if (n < 100_000) return `~${(n / 1000).toFixed(1)}k`;
  return `~${Math.round(n / 1000)}k`;
}

function formatProposalOriginCli(proposal) {
  const prov = proposal?.provenance;
  if (prov && typeof prov === 'object') {
    const sessions = Array.isArray(prov.sessions) ? prov.sessions : [];
    if (prov.kind === 'code' || sessions.length === 0) {
      return prov.label || `Code only · ${prov.codeSource || 'Repository code'}`;
    }
    if (sessions.length === 1) {
      const s = sessions[0];
      const sid = s.displayId || s.shortId;
      return s.label ? `Session ${sid} ("${s.label}")` : `Session ${sid}`;
    }
    return `${sessions.length} sessions (${sessions.map((s) => s.displayId || s.shortId).join(', ')})`;
  }
  const ids = Array.isArray(proposal?.linkedSessionIds) ? proposal.linkedSessionIds : [];
  if (ids.length >= 2) return `${ids.length} sessions (${ids.join(', ')})`;
  if (ids.length === 1) return `Session ${ids[0]}`;
  if (proposal?.conversationId) return `Session ${String(proposal.conversationId).slice(0, 8)}`;
  return 'Code only';
}

function formatProposedLineCli(proposal) {
  const proposedAt = proposal?.proposedAt || proposal?.createdAt || '';
  const origin = formatProposalOriginCli(proposal);
  const parts = [];
  if (proposedAt) parts.push(`Proposed: ${proposedAt}`);
  if (origin) parts.push(`Origin: ${origin}`);
  return parts.join(' | ');
}

function formatAuthOverrideWarning(effectiveAuth, env = {}, target = { kind: 'keychain' }) {
  const notes = [];
  const label = target.kind === 'vertex' ? 'Google Cloud Vertex AI' : 'OS Keychain';
  const isTrue = (v) => /^(1|true)$/i.test(String(v ?? '').trim());
  if (effectiveAuth?.error) {
    notes.push(`Note: ${effectiveAuth.error}${target.kind === 'keychain' ? ' (blocks auth in this shell until fixed or unset).' : ''}`);
  } else if (effectiveAuth?.source === 'env') {
    const vars = effectiveAuth.envVars?.length ? effectiveAuth.envVars : [effectiveAuth.envVar].filter(Boolean);
    const desc = vars.length > 1 ? `${vars[0]} (also set: ${vars.slice(1).join(', ')})` : vars[0] || 'environment API key';
    notes.push(`Note: environment variable ${desc} currently overrides ${label} in this shell.`);
  } else if (target.kind === 'keychain' && effectiveAuth?.source === 'config') {
    notes.push('Note: decisions.apiKey in speculative-dev.json currently overrides OS Keychain.');
  } else if (target.kind === 'keychain' && effectiveAuth?.source === 'vertex-adc') {
    const vVars = [
      effectiveAuth.vertexProjectEnvVar === 'SPECULATIVE_DEV_VERTEX_PROJECT' && 'SPECULATIVE_DEV_VERTEX_PROJECT',
      isTrue(env.SPECULATIVE_DEV_USE_VERTEX) && 'SPECULATIVE_DEV_USE_VERTEX',
    ].filter(Boolean);
    const via = vVars.length ? `environment variable${vVars.length > 1 ? 's' : ''} ${vVars.join(', ')}` : 'decisions.useVertex in speculative-dev.json';
    notes.push(`Note: ${via} currently override${vVars.length > 1 ? '' : 's'} OS Keychain with Google Cloud Vertex AI.`);
  } else if (target.kind === 'keychain') {
    const optOuts = [isTrue(env.GEMINI_NO_KEYRING) && 'GEMINI_NO_KEYRING', isTrue(env.SPECULATIVE_DEV_NO_KEYCHAIN) && 'SPECULATIVE_DEV_NO_KEYCHAIN', target.useKeychain === false && 'decisions.useKeychain: false'].filter(Boolean);
    if (optOuts.length) notes.push(`Note: OS Keychain lookup is currently disabled (${optOuts.join(', ')}).`);
  } else if (target.kind === 'vertex' && effectiveAuth?.source === 'vertex-adc' && (effectiveAuth.vertexProject !== target.vertexProject || effectiveAuth.vertexLocation !== target.vertexLocation)) {
    const vars = [effectiveAuth.vertexProject !== target.vertexProject && effectiveAuth.vertexProjectEnvVar, effectiveAuth.vertexLocation !== target.vertexLocation && effectiveAuth.vertexLocationEnvVar].filter(Boolean);
    const list = vars.length ? vars : ['SPECULATIVE_DEV_VERTEX_PROJECT', 'SPECULATIVE_DEV_VERTEX_LOCATION'];
    notes.push(`Note: environment variable${list.length > 1 ? 's' : ''} ${list.join(', ')} currently override${list.length > 1 ? '' : 's'} config with ${effectiveAuth.vertexProject}/${effectiveAuth.vertexLocation} in this shell.`);
  }
  for (const w of effectiveAuth?.warnings || []) {
    if (w && w !== effectiveAuth?.error && !notes.includes(w)) notes.push(`Note: ${w}`);
  }
  return notes.join('\n');
}

export function filterViewByBranch(view, branchName = '') {
  const branch = String(branchName || '').trim();
  if (!branch) return view;
  const match = (p) => String(p?.branchContext || '').trim() === branch;
  const activeProposals = (view.activeProposals || []).filter(match);
  const staleProposals = (view.staleProposals || []).filter(match);
  return {
    ...view,
    branchFilter: branch,
    activeProposals,
    staleProposals,
    counts: {
      ...(view.counts || {}),
      readyBranches: activeProposals.filter((p) => p.status === 'ready_branch').length,
      building: activeProposals.filter((p) => p.status === 'building').length,
      queued: activeProposals.filter((p) => p.status === 'queued').length,
      proposed: activeProposals.filter((p) => p.status === 'proposed').length,
      stale: staleProposals.length,
    },
  };
}

function printStatus(view, { groupByBranch = false } = {}) {
  const sourceLabel =
    view.decisionsAuthSource && view.decisionsAuthSource !== 'none'
      ? ` (${view.decisionsAuthSource})`
      : '';
  const serviceName = view.decisionsKeychainService || 'gemini-api';
  const b = view.budget || {};
  const agyTokTotal = b.agyTokensApproxTotal ?? b.tokensApproxTotal ?? b.tokensUsed ?? 0;
  const agyTokCap = b.agyTokensCap ?? b.tokensCap ?? 400000;
  const agyBreakdown = `ideation ${formatTokensApprox(b.ideatorTokensUsed)}, builds ${formatTokensApprox(b.buildTokensUsed)}`;
  const decTokTotal = b.decisionTokensApproxTotal ?? b.decisionTokensUsed ?? 0;
  const decTokCap = b.decisionTokensCap ?? 200000;
  const runningCount = b.runningBuilds ?? view.counts?.building ?? 0;
  const maxConcurrent = b.maxConcurrentBuilds ?? view.policy?.maxConcurrentBuilds ?? 2;
  const queuedCount = b.queuedBuilds ?? view.counts?.queued ?? 0;
  const ship = view.autoship || {};
  const shipBuild = ship.effectiveAutoBuildMaxSize || (view.mode === 'auto-budget' ? ship.autoBuildMaxSize || 'S' : 'off');
  const shipMerge = ship.effectiveAutoMergeMaxSize || 'off';
  const lines = [
    `Speculative Dev (${view.mode}${view.executor?.mode && view.executor.mode !== 'local' ? ` · executor: ${view.executor.mode}` : ''})`,
    `Autoship: auto-build ${shipBuild === 'off' ? 'off' : `up to ${shipBuild}`} (P>=${formatPct(view.policy?.minAutoConfidence ?? 0.78)}, tax<=${view.policy?.maxAutoReviewTax ?? 1.25}), auto-merge ${shipMerge === 'off' ? 'off' : `up to ${shipMerge} (P>=${formatPct(ship.autoMergeMinConfidence ?? 0.85)}, tax<=${ship.autoMergeMaxReviewTax ?? 0.85}, <=${ship.autoMergeMaxDiffLines ?? 100}L)`}, cross-review ${view.crossReview?.required === false ? 'optional' : `required (${view.crossReview?.autoRun === false ? 'manual' : 'auto-run'})`}`,
    `Decisions API: ${view.decisionsConfigured ? `${view.decisionsModel}${sourceLabel}` : view.decisionsAuthError || `not configured (run "auth set --verify" to store in Keychain service "${serviceName}" or set GEMINI_API_KEY)`}`,
    `Daily budget: builds today ${b.buildsUsed ?? 0} (${runningCount}/${maxConcurrent} running${queuedCount > 0 ? `, ${queuedCount} queued` : ''}), ideation ${b.ideatorCallsUsed ?? 0}/${b.ideatorCallsCap ?? 24}, AGY tokens ${formatTokensApprox(agyTokTotal)}/${formatTokensApprox(agyTokCap)}${b.tokenLimitReached ? ' [limit reached]' : ''} (${agyBreakdown}), Decisions API ${formatTokensApprox(decTokTotal)}/${formatTokensApprox(decTokCap)}${b.decisionTokenLimitReached ? ' [token limit reached]' : ''} (${b.decisionCallsUsed}/${b.decisionCallsCap} calls${b.decisionCallsRemaining <= 0 ? ' [call cap reached]' : ''}), overflow ${b.tokenLimitOverflow || 'drop'}, scan interval ${b.scanCooldownMinutes ?? 15}m, validity check ${b.validityCheckMinutes ?? 10}m, diff caps XS≤150/S≤300/M≤700/L≤2500`,
    `Inbox: ${view.counts.readyBranches} ready, ${view.counts.building} building, ${queuedCount} queued, ${view.counts.proposed} proposed, ${view.counts.stale ?? 0} stale${(view.counts.pendingFeedbackItems ?? 0) > 0 ? `, ${view.counts.pendingFeedbackItems} awaiting feedback` : ''}`,
  ];
  if (queuedCount > 0 && view.buildQueue?.waitingReason) {
    lines.push(`Build queue: ${view.buildQueue.waitingReason}`);
  }
  const mem = view.tasteMemory || {};
  const rulesCount = Array.isArray(mem.rules) ? mem.rules.length : 0;
  const pinnedCount = Array.isArray(mem.rules) ? mem.rules.filter((r) => r.pinned).length : 0;
  lines.push(
    `Taste memory: ${rulesCount}/${mem.maxRules ?? 8} rules (${pinnedCount} pinned), ${mem.signalsSinceDistill ?? 0}/${mem.autoDistillEvery ?? 5} signals to auto-refresh`,
  );
  if (view.lastScanAt) {
    lines.push(`Last scan: ${view.lastScanAt} (${view.lastScanStatus})`);
  }
  if (view.backlogIdeation && view.backlogIdeation.watchedRepoCount > 0) {
    const bi = view.backlogIdeation;
    const cadenceLabel =
      bi.configEnabled && bi.intervalMinutes > 0
        ? `every ${bi.intervalMinutes}m (${bi.reposPerSweep} repos/sweep, <=${bi.maxIdeasPerRepo} ideas/repo)`
        : 'manual only';
    const lastPart = bi.lastRunAt
      ? ` | last sweep: ${bi.lastRunAt} (${bi.lastSummary || bi.lastStatus || 'ok'})`
      : '';
    lines.push(`Backlog sweep: ${cadenceLabel}${lastPart}`);
  }
  if (view.rotTracker) {
    const rt = view.rotTracker;
    const cadenceLabel = rt.intervalMinutes > 0 ? `sweep every ${rt.intervalMinutes}m` : 'manual only';
    const conflictNote =
      rt.conflictedReadyBranches > 0 ? `, ${rt.conflictedReadyBranches} conflicted ready branch${rt.conflictedReadyBranches === 1 ? '' : 'es'}` : '';
    const lastPart = rt.lastSweepAt ? ` | last sweep: ${rt.lastSweepAt} (${rt.lastSummary || 'ok'})` : '';
    lines.push(
      `Rot tracker: proposal TTL ${rt.proposalTtlHours}h, stale TTL ${rt.staleTtlHours}h, feedback TTL ${rt.discardBlockTtlHours}h, ${cadenceLabel}${conflictNote}${lastPart}`,
    );
  }
  if (view.lastScanError) {
    lines.push(`Notice: ${view.lastScanError}`);
  }
  const active = Array.isArray(view.activeProposals) ? view.activeProposals : [];
  if (active.length > 0) {
    lines.push('');
    lines.push(view.branchFilter ? `Active proposals (branch: ${view.branchFilter}):` : 'Active proposals:');
    const distinctBranches = new Set(active.map((p) => String(p.branchContext || '').trim()).filter(Boolean));
    const shouldGroup = groupByBranch || distinctBranches.size >= 2;
    const groups = new Map();
    for (const p of active) {
      const key = shouldGroup ? String(p.branchContext || '').trim() || 'unscoped' : '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    const indent = shouldGroup ? '    ' : '  ';
    for (const [branchKey, items] of groups.entries()) {
      if (shouldGroup) lines.push(`  [${branchKey}] (${items.length})`);
      for (const p of items) {
        const pAdopt = p.gate?.effectivePAdopt ?? p.decision?.pAdopt ?? null;
        const lane = p.decision?.lane || p.decisionStatus || 'unscored';
        const tax = p.decision ? ` tax=${p.decision.reviewTax.toFixed(2)}` : '';
        const ctxBranch = !shouldGroup && p.branchContext ? ` branch=${p.branchContext}` : '';
        const branch = p.build?.branch ? ` [${p.build.branch}]` : '';
        const rotTag =
          p.status === 'ready_branch' && p.build?.mergeRot?.status === 'conflicted'
            ? ` [merge conflict${p.build.mergeRot.commitsBehind > 0 ? ` · ${p.build.mergeRot.commitsBehind} behind` : ''}]`
            : p.status === 'ready_branch' && p.build?.mergeRot?.status === 'already_merged'
              ? ' [already merged]'
              : '';
        const rateTag = p.rating === 'up' ? ' [up]' : p.rating === 'down' ? ' [down]' : '';
        const heldTag =
          p.status === 'proposed' && p.gate?.heldByActiveThread
            ? p.gate.threadContinued
              ? ' [held: thread continued]'
              : ' [held: active thread]'
            : '';
        const sizeTag = `[${inferIdeaSize(p)}]`;
        const statusLabel =
          p.status === 'queued'
            ? `queued #${p.queuePosition ?? '?'} ${p.queue?.priority === 'auto' ? 'auto' : 'manual'}${p.queue?.forNextDay ? ' tomorrow' : ''}`
            : p.status === 'building' && p.build?.autoVerifyStatus === 'needs_attention'
              ? 'building · needs attention'
              : p.status;
        lines.push(`${indent}${p.id}  [${statusLabel}] ${sizeTag}${rateTag}${heldTag}${rotTag}  P=${formatPct(pAdopt)} lane=${lane}${tax}${ctxBranch}${branch}  ${p.title}`);
        const proposedLine = formatProposedLineCli(p);
        if (proposedLine) lines.push(`${indent}  ${proposedLine}`);
        if (p.challengeNote) lines.push(`${indent}  Challenge: ${p.challengeNote}`);
        if (p.userInstructions) lines.push(`${indent}  Instructions: ${p.userInstructions}`);
        if (p.discussion?.conversationId) {
          lines.push(`${indent}  Discussion: conversation://${p.discussion.conversationId}`);
        }
        if (p.impactSummary) lines.push(`${indent}  Impact: ${p.impactSummary}`);
        const techNotes = p.technicalNotes || p.implementationSketch;
        if (p.nonBuildable) {
          lines.push(`${indent}  Warning: ${p.nonBuildableReason || 'Non-buildable UI link or manual action.'}`);
        }
        if (techNotes) {
          const noteLabel = p.technicalNotesQuality === 'legacy' ? 'Legacy notes' : 'Notes';
          lines.push(`${indent}  ${noteLabel}: ${techNotes}`);
        }
        if (p.status === 'building' && p.build?.autoVerifyStatus === 'needs_attention') {
          const isCrHold = String(p.build?.holdKind || '').startsWith('cross_review_');
          const fixAction = isCrHold
            ? `run: speculative-cli.mjs review ${p.id}`
            : `${Number(p.build?.mergeReadiness?.commitsAhead ?? 0) > 0 ? 'remove/rewrite in commit' : 'fix in worktree'}, then run: speculative-cli.mjs verify ${p.id}`;
          lines.push(
            `${indent}  Needs review: ${p.build.verifyReason || 'Worktree has files needing manual review.'} (${fixAction})`,
          );
        }
        if ((p.status === 'ready_branch' || p.status === 'building') && p.build?.crossReview) {
          const cr = p.build.crossReview;
          const lineage =
            cr.authorFamily && (cr.verifierModel || cr.verifierFamily)
              ? `${cr.authorFamily} -> ${cr.verifierModel || cr.verifierFamily}`
              : cr.verifierModel || cr.verifierFamily || '';
          const roundTag = cr.round ? `r${cr.round}` : '';
          const prodTag = cr.verdict ? `prod=${cr.productUsed ? 'YES' : 'NO'}` : '';
          const meta = [lineage, roundTag, prodTag, cr.reviewId].filter(Boolean).join(' · ');
          const statusWord = cr.status === 'running' ? 'RUNNING' : cr.verdict || String(cr.status || 'unknown').toUpperCase();
          lines.push(`${indent}  Cross-review: ${statusWord}${meta ? ` (${meta})` : ''}`);
        }
        if (p.status === 'ready_branch' && p.build?.branch) {
          const mr = p.build.mergeReadiness;
          const targetBranch = mr?.baseBranch || p.build.baseBranch || 'base';
          const shortSha = mr?.headCommit ? String(mr.headCommit).slice(0, 7) : '';
          const commitsCount = Number(mr?.commitsAhead ?? 0);
          if (mr?.clean) {
            lines.push(
              `${indent}  Merge: clean into ${targetBranch} (${commitsCount} commit${commitsCount === 1 ? '' : 's'}${shortSha ? `, ${shortSha}` : ''})`,
            );
          }
          const mergeRoot = p.build.repoRoot || p.repoPath || '';
          if (mergeRoot) {
            const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;
            lines.push(`${indent}  Merge cmd: cd ${q(mergeRoot)} && git merge --no-ff ${q(p.build.branch)}`);
          }
        }
      }
    }
  } else if (view.branchFilter) {
    lines.push('');
    lines.push(`No active proposals for branch "${view.branchFilter}".`);
  }
  if (Array.isArray(view.staleProposals) && view.staleProposals.length > 0) {
    lines.push('');
    lines.push('Stale ideas to review:');
    for (const p of view.staleProposals) {
      const sizeTag = `[${inferIdeaSize(p)}]`;
      lines.push(`  ${p.id}  [stale] ${sizeTag}  ${p.title}`);
      const proposedLine = formatProposedLineCli(p);
      if (proposedLine) {
        lines.push(`    ${proposedLine}`);
      }
      if (p.staleReason) {
        lines.push(`    Why stale: ${p.staleReason}`);
      }
    }
  }
  if (Array.isArray(view.discardBlocks) && view.discardBlocks.length > 0) {
    lines.push('');
    lines.push('Auto-discarded ideas awaiting feedback:');
    for (const blk of view.discardBlocks) {
      lines.push(`  ${blk.id} (${blk.pendingCount} pending of ${blk.totalCount}) — ${blk.summary}`);
      for (const it of blk.items || []) {
        if (it.feedbackAt || it.restoredAt) continue;
        const repoTag = it.repoName ? ` [${it.repoName}]` : '';
        lines.push(`    - ${it.itemId} [${it.kind}]${repoTag} ${it.title}`);
        if (it.reason) lines.push(`      Why invalid (${it.category}): ${it.reason}`);
      }
    }
  }
  return lines.join('\n');
}

function printStats(view) {
  const c = view.calibration || {};
  const s = view.stats || {};
  const b = view.budget || {};
  return [
    'Speculative Dev Calibration & ROI',
    `  Adopted: ${s.adopted || 0}${s.autoMerged ? ` (${s.autoMerged} auto-merged)` : ''}  Steered: ${s.steered || 0}  Discarded: ${s.discarded || 0}  Flushed red: ${s.flushedRed || 0}  Stale flagged: ${s.staleMarked || 0}  Dropped: ${s.dropped || 0}`,
    `  Ratings: ${s.thumbsUp || 0} up / ${s.thumbsDown || 0} down`,
    `  Empirical prior: ${formatPct(c.posteriorMean)} (hit rate: ${formatPct(c.observedHitRate)}, resolved: ${c.resolved || 0})`,
    `  Decisions calls total: ${s.decisionCallsTotal || 0}`,
    `  AGY tokens today (subscription, approx): ${formatTokensApprox(b.agyTokensApproxTotal ?? b.tokensApproxTotal ?? b.tokensUsed)} / ${formatTokensApprox(b.agyTokensCap ?? b.tokensCap)} (ideation=${formatTokensApprox(b.ideatorTokensUsed)}, builds=${formatTokensApprox(b.buildTokensUsed)}, lifetime=${formatTokensApprox(b.lifetimeAgyTokensUsed ?? b.lifetimeTokensUsed)})`,
    `  Decisions API tokens today (billed, approx): ${formatTokensApprox(b.decisionTokensApproxTotal ?? b.decisionTokensUsed)} / ${formatTokensApprox(b.decisionTokensCap ?? 200000)} (calls=${b.decisionCallsUsed ?? 0}/${b.decisionCallsCap ?? 200}, lifetime=${formatTokensApprox(b.lifetimeDecisionTokensUsed ?? b.decisionTokensUsed)})`,
    `  Outcome tokens today: adopted=${b.tokensAdopted || 0}, wasted=${b.tokensWasted || 0}`,
  ].join('\n');
}

function readSecretFromStream(stdinStream, promptStream, { header = '', label = '' } = {}) {
  return new Promise((resolve, reject) => {
    const isTty = Boolean(stdinStream && stdinStream.isTTY);
    if (isTty && typeof stdinStream.setRawMode === 'function') {
      if (header && promptStream) promptStream.write(`${header}\n`);
      if (label && promptStream) promptStream.write(label);
      const wasRaw = Boolean(stdinStream.isRaw);
      let value = '';
      stdinStream.setRawMode(true);
      stdinStream.resume();
      stdinStream.setEncoding('utf8');
      const cleanup = () => {
        stdinStream.removeListener('data', onData);
        stdinStream.removeListener('error', onError);
        stdinStream.removeListener('end', onEnd);
        try {
          stdinStream.setRawMode(wasRaw);
        } catch {
          // ignore
        }
        stdinStream.pause();
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };
      const onEnd = () => {
        cleanup();
        if (promptStream) promptStream.write('\n');
        resolve(value.replace(/[\r\n]+$/, ''));
      };
      const onData = (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        for (const ch of text) {
          if (ch === '\u0003') {
            cleanup();
            if (promptStream) promptStream.write('\n');
            reject(Object.assign(new Error('Cancelled by user.'), { code: 'ABORTED' }));
            return;
          }
          if (ch === '\r' || ch === '\n') {
            cleanup();
            if (promptStream) promptStream.write('\n');
            resolve(value);
            return;
          }
          if (ch === '\u007f' || ch === '\b') {
            if (value.length > 0) value = value.slice(0, -1);
            continue;
          }
          value += ch;
        }
      };
      stdinStream.on('data', onData);
      stdinStream.on('error', onError);
      stdinStream.on('end', onEnd);
      return;
    }

    if (!stdinStream) {
      resolve('');
      return;
    }
    let raw = '';
    if (typeof stdinStream.setEncoding === 'function') {
      stdinStream.setEncoding('utf8');
    }
    stdinStream.on('data', (chunk) => {
      raw += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });
    stdinStream.on('end', () => {
      resolve(raw.replace(/[\r\n]+$/, ''));
    });
    stdinStream.on('error', reject);
    stdinStream.resume?.();
  });
}

function usageText() {
  return [
    'Usage: speculative-cli.mjs <command> [options]',
    '',
    'Commands:',
    '  status [--branch <name>] [--group-by-branch] Show mode, budget, and active proposals',
    '  auth status                                    Show Decisions API key / Vertex AI ADC status',
    '  auth set [--service S] [--account A] [--verify]',
    '                                                 Save Gemini API key to OS Keychain (TTY or stdin)',
    '  auth clear [--service S] [--account A]         Remove Gemini API key from OS Keychain',
    '  auth vertex [--project P] [--location L] [--verify] [--clear]',
    '                                                 Configure Google Cloud Vertex AI Decisions API (ADC)',
    '  scan [--workspace <dir>] [--rescore] [--quiet] Harvest candidates and score via gemini-decision-2',
    '  backlog-ideate [--repo <r>] [--all] [--force] [--quiet]',
    '                                                 Run scheduled Backlog & Gap sweep across watched repos (promotes unblocked backlog items & ideates missing gaps into Inbox)',
    '  validity-check [--force] [--quiet]             Audit active proposals & backlog items for validity',
    '  rot-sweep [--quiet]                            Run zero-LLM proposal rot & staleness cleanup sweep',
    '  feedback [list [--all]|submit <blockId> [--item <id>|--all] --reason <r> [--note "..."]|restore <blockId> <itemId>|dismiss <blockId>]',
    '                                                 Review auto-discarded blocks, explain why, or restore',
    '  mode [propose|auto-budget]                     Show or switch operating mode',
    '  autoship [off|XS|S|M] [--merge off|XS|S] [--min-confidence N] [--max-tax N]',
    '           [--merge-confidence N] [--merge-tax N] [--merge-max-diff N] [--require-clean-tree|--allow-dirty-tree]',
    '           [--require-cross-review|--allow-unreviewed]',
    '                                                 Show or configure two-stage autoship size ceilings & gates',
    '  executor [local|hybrid|fleet] [--os linux] [--pack name] [--tags a,b] [--no-fallback]',
    '                                                 Show or configure local vs agy-fleet build executor',
    '  budget [--tokens N] [--decision-tokens N] [--overflow drop|queue_next_day] [--concurrent N]',
    '         [--executor local|hybrid|fleet] [--decisions N] [--ideator N] [--interval M] [--validity-interval M]',
    '         [--backlog-ideation-interval M] [--backlog-ideation-repos N] [--backlog-ideation-max N]',
    '         [--ttl H] [--stale-ttl H] [--discard-ttl H] [--rot-interval M] [--thread-quiet M] [--no-drain]',
    '                                                 Show or update AGY & Decisions token limits, overflow policy, concurrency, TTLs & timers',
    '  build <id> [--instructions "..."] [--force] [--no-queue] [--no-dispatch]',
    '                                                 Create isolated worktree or enqueue when slots/cap full',
    '  refine <id> --instructions "..." [--force]     1-shot spec rewrite incorporating your modification',
    '  revise <id> --instructions "..." [--executor auto|local|fleet] [--force] [--clear-lock]',
    '                                                 Apply follow-up changes in an existing building/ready worktree (continues warm Fleet job when available)',
    '  fleet-logs <id> [--raw]                        Inspect live or cached agy-fleet job steps, diff stat, and logs for a proposal',
    '  discuss <id> [--instructions "..."] [--new]    Open a plan/discuss Antigravity chat seeded with this proposal',
    '  queue [list|add <id> [--reason "..."] [--instructions "..."]|promote <id>|remove <id>|drain]',
    '                                                 Inspect, enqueue, reorder, cancel, or drain build queue',
    '  unqueue <id>                                   Remove a queued proposal back to proposed',
    '  check|verify <id> [--test-cmd "..."] [--max-diff N] [--force] [--clear-lock] [--no-ast-risk] [--ignore-diff-cap] [--ignore-uncovered-tests] [--no-drain]',
    '                                                 Run diff-cap, test, cross-model review & merge-readiness checks & drain queue (--clear-lock removes an unheld stale index.lock)',
    '  review <id> [--tier auto|quick|ui|api|cli|lib|recheck] [--parent <reviewId>] [--force] [--clear-lock] [--no-drain]',
    '                                                 Run opposite-family cross-model review on a speculative worktree',
    '  merge|adopt <id> [--reason "..."] [--no-merge] [--force] [--no-drain]',
    '                                                 Merge checked branch into target branch, clean up worktree & spec/* branch, mark complete & drain queue (--no-merge or --force records completion without merging)',
    '  discard <id> [--reason "..."] [--no-drain]     Discard proposal, clean up worktree & drain queue',
    '  rate <id> <up|down|clear> [--note "..."]       Rate proposal to tune ideation & decision scoring',
    '  prefs [show|set] [--focus a,b] [--avoid c,d]   Show or save setup preferences (repos, focus, avoids)',
    '        [--focus-repos r1,r2] [--ignore-repos r3] [--guidance "..."] [--skip]',
    '  memory [list|distill|add|pin|unpin|forget]     Manage auto-distilled & pinned taste memory rules',
    '  projects [list|discover|add <dir>|remove <r>|sync [r] [--force]]',
    '                                                 Manage watched repos & sync planning docs into backlog',
    '  backlog [list [repo]|add <repo> "<title>" [--write-repo manifest|markdown|both|local] [--markdown-file <md>] [--why "..."] [--what "a;b"] [--step "s1;s2"] [--verify "..."] [--save-spec] [--files a,b] [--depends k1,k2] [--priority 1|2|3] [--notes "..."] [--local]]',
    '          [done <repo> <id>|todo <repo> <id>|remove <repo> <id>]',
    '                                                 Inspect or update repo-backed & dependency-ordered backlog items (defaults to .speculative/backlog.json; --save-spec also writes docs/features/<slug>.md)',
    '  spec [preview <id>|save <id> [--no-features] [--no-backlog] [--allow-dirty]]',
    '                                                 Preview or save a task spec (Why, What It Does, Detailed Checklist) to docs/features/<slug>.md, docs/FEATURES.md & docs/BACKLOG.md',
    '  work-graph [list [--repo <r>] [--source <s>]|add <repo> "<title>" [--write-repo manifest|markdown|both|local]|promote <id> [--build]|close <id> [--no-markdown]|reopen <id>|reconcile [--repo <dir>]]',
    '                                                 Inspect/add deduplicated federated backlog across docs/.speculative/backlog.json/reviews/AST/TODOs & run commit auto-closure',
    '  schedule [show [--repo <r>]|launch-wave [--max N] [--repo <r>] [--dry-run] [--no-work-nodes]]',
    '                                                 Inspect AST-aware conflict-free parallel execution waves or launch Wave 1',
    '  executor-pin <id> <auto|local|fleet>           Pin a proposed or queued item to local worktree, agy-fleet, or auto routing',
    '  takeover <id>                                  Print rich worktree diff/test takeover brief for handing a build back to human chat',
    '  merge-train [show [--repo <r>]|run [--repo <r>] [--max N] [--no-heal] [--dry-run]|heal <id> [--force]]',
    '                                                 Inspect AST-ordered merge train, rebase & re-verify drifted branches, or run sequential merges',
    '  audit <id> [--tier ui|api|cli|lib] [--force]   Run on-demand cross-family review (cross-review.mjs) on a ready branch worktree',
    '  monitor [--repo <r>] [--live-only]             Show live You (Human) vs AI Agents streams and AST collisions',
    '  note|steer <id> "<text>"                       Attach a guidance note to an active building worktree (carried across resume/revise)',
    '  handoff "<title>" [--repo <dir>] [--branch <b>] [--files a,b] [--conv <id>] [--notes "..."] [--executor auto|local|fleet] [--build]',
    '                                                 Hand off a human chat / workstream into the Inbox as a tracked human_handoff item',
    '  chat-card [overview|inbox|board|train|backlog|settings] [--view <v>] [--out <path>] [--repo <r>]',
    '                                                 Render a compact mobile-friendly <agent-embed> screen card + ask_question flow',
    '  restore <id>                                   Restore a stale proposal back to active inbox',
    '  dismiss-stale [--reason "..."]                 Dismiss all stale proposals awaiting review',
    '  clear                                          Clear all proposals & scan caches (useful when testing)',
    '  stats                                          Show empirical hit rate and token ROI',
    '  serve [--port N]                               Run local HTTP + SSE sidecar daemon',
    '',
    'Options: --json, --state <path>, --config <path>',
  ].join('\n');
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const { command, args, flags } = parseArgs(argv);
  const out = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const errOut = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const env = io.env || process.env;
  const statePath = flags.state || env.SPECULATIVE_DEV_STATE_PATH || DEFAULT_STATE_PATH;
  const userConfigPath = flags.config || env.SPECULATIVE_DEV_CONFIG_PATH || DEFAULT_USER_CONFIG_PATH;
  const authOpts = {};
  if (typeof io.readKeychainImpl === 'function') authOpts.readKeychainImpl = io.readKeychainImpl;
  if (typeof io.resolveAdcTokenImpl === 'function') authOpts.resolveAdcTokenImpl = io.resolveAdcTokenImpl;
  if (typeof io.execFileSyncImpl === 'function') authOpts.execFileSyncImpl = io.execFileSyncImpl;
  if (typeof io.platform === 'string') authOpts.platform = io.platform;
  const hasAuthOpts = Object.keys(authOpts).length > 0;
  const runnerOpts = {
    statePath,
    userConfigPath,
    env,
    fetchImpl: io.fetchImpl,
    agyExecImpl: io.agyExecImpl,
    existsSyncImpl: io.existsSyncImpl,
    fleetExecImpl: io.fleetExecImpl,
    readKeychainImpl: io.readKeychainImpl,
    crossReviewImpl: io.crossReviewImpl,
    requireCrossReview: io.requireCrossReview,
    globalLedgerPath: io.globalLedgerPath,
    resolveAdcTokenImpl: io.resolveAdcTokenImpl,
  };

  if (flags.help || command === 'help' || command === '-h') {
    out(usageText());
    return 0;
  }

  const getView = () => {
    const config = loadConfig({ userConfigPath });
    const state = readState(statePath);
    const userRaw = readJsonSafe(userConfigPath);
    if (userRaw && (userRaw.mode === 'propose' || userRaw.mode === 'auto-budget')) {
      state.mode = userRaw.mode;
    }
    return { view: buildViewPayload(state, config, env, hasAuthOpts ? authOpts : undefined), config, state };
  };

  if (command === 'auth') {
    if (flags.key !== undefined || flags['api-key'] !== undefined) {
      const msg =
        'Passing API keys via CLI flags (--key / --api-key) is disabled so secrets stay out of shell history and command logs. Run "speculative-cli.mjs auth set" interactively or pipe the key via stdin.';
      errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
      return 1;
    }

    const sub = args[0] || 'status';
    const config = loadConfig({ userConfigPath });

    if (sub === 'status') {
      const auth = resolveDecisionsAuth(
        config.decisions || {},
        env,
        hasAuthOpts ? authOpts : undefined,
      );
      const payload = {
        configured: Boolean(auth.configured),
        source: auth.source,
        keychainService: auth.keychainService,
        model: auth.model,
        getKeyUrl: DEFAULT_GET_KEY_URL,
        ...(auth.vertexProject
          ? { vertexProject: auth.vertexProject, vertexLocation: auth.vertexLocation }
          : {}),
        ...(auth.error ? { error: auth.error } : {}),
        ...(auth.warnings?.length ? { warnings: auth.warnings } : {}),
      };
      if (!flags.quiet) {
        if (flags.json) {
          out(JSON.stringify(payload, null, 2));
        } else {
          const lines = [
            'Gemini Decisions API Auth',
            `  Configured: ${payload.configured ? `yes (${payload.source})` : 'no'}`,
            `  Model: ${payload.model}`,
            ...(auth.vertexProject
              ? [`  Vertex AI: ${auth.vertexProject} (${auth.vertexLocation})`]
              : []),
            `  Keychain service: ${payload.keychainService}`,
            `  Get a key: ${payload.getKeyUrl}`,
            ...(auth.error ? [`  Error: ${auth.error}`] : []),
            ...(auth.warnings || []).filter((w) => w && w !== auth.error).map((w) => `  Warning: ${w}`),
          ];
          if (!payload.configured) {
            lines.push(
              '  Setup (Keychain): node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth set --verify',
              '  Setup (Vertex AI): node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth vertex --project <gcp-project-id> --verify',
            );
          }
          out(lines.join('\n'));
        }
      }
      return 0;
    }

    if (flags.service === true) {
      const msg = 'Missing value for --service.';
      errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
      return 1;
    }
    if (flags.account === true) {
      const msg = 'Missing value for --account.';
      errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
      return 1;
    }

    const service =
      (typeof flags.service === 'string' && flags.service) ||
      env.SPECULATIVE_DEV_KEYCHAIN_SERVICE ||
      config.decisions?.keychainService ||
      DEFAULT_KEYCHAIN_SERVICE;
    const account =
      typeof flags.account === 'string'
        ? flags.account
        : env.SPECULATIVE_DEV_KEYCHAIN_ACCOUNT || config.decisions?.keychainAccount || '';

    if (sub === 'set') {
      if (args.length > 1) {
        const msg =
          'Passing an API key as a positional argument is disabled so secrets stay out of shell history and command logs. Run "speculative-cli.mjs auth set" interactively or pipe the key via stdin.';
        errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
        return 1;
      }

      let apiKey = '';
      try {
        if (typeof io.readSecret === 'function') {
          apiKey = String(await io.readSecret());
        } else {
          const stdinStream = io.stdin !== undefined ? io.stdin : process.stdin;
          const promptStream = io.promptOut !== undefined ? io.promptOut : process.stderr;
          apiKey = await readSecretFromStream(stdinStream, promptStream, {
            header: `Save Gemini API key to OS Keychain (service: ${service})\nGet a key at: ${DEFAULT_GET_KEY_URL}`,
            label: 'Enter Gemini API key (input hidden): ',
          });
        }
      } catch (err) {
        const msg = err?.message || 'Failed to read API key.';
        errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
        return 1;
      }

      const writeFn =
        typeof io.writeKeychainImpl === 'function' ? io.writeKeychainImpl : writeKeychainSecret;
      const saveRes = writeFn({
        apiKey,
        service,
        account,
        platform: io.platform,
        execFileSyncImpl: io.execFileSyncImpl,
      });

      if (!saveRes.ok) {
        errOut(
          flags.json
            ? JSON.stringify({ ok: false, error: saveRes.error }, null, 2)
            : saveRes.error,
        );
        return 1;
      }

      const effectiveAuth = resolveDecisionsAuth(
        config.decisions || {},
        env,
        hasAuthOpts ? authOpts : undefined,
      );
      const overrideWarning = formatAuthOverrideWarning(effectiveAuth, env, {
        kind: 'keychain',
        useKeychain: config.decisions?.useKeychain,
      });

      if (flags.verify) {
        const verifyRes = await verifyDecisionsConnection({
          config: {
            ...(config.decisions || {}),
            keychainService: saveRes.service,
            keychainAccount: saveRes.account || account,
          },
          env,
          forceKeychain: true,
          fetchImpl: io.fetchImpl,
          readKeychainImpl: io.readKeychainImpl,
    crossReviewImpl: io.crossReviewImpl,
    requireCrossReview: io.requireCrossReview,
    globalLedgerPath: io.globalLedgerPath,
          execFileSyncImpl: io.execFileSyncImpl,
          platform: io.platform,
        });
        if (!verifyRes.ok) {
          if (io.notify !== false) await notifyDaemonBestEffort(config.port);
          const payload = {
            ok: false,
            saved: true,
            service: saveRes.service,
            account: saveRes.account,
            verification: verifyRes,
            ...(overrideWarning ? { warning: overrideWarning } : {}),
            error: verifyRes.error,
          };
          errOut(
            flags.json
              ? JSON.stringify(payload, null, 2)
              : [
                  `Saved Gemini API key to OS Keychain (service: ${saveRes.service}), but verification failed: ${verifyRes.error}`,
                  overrideWarning,
                ]
                  .filter(Boolean)
                  .join('\n'),
          );
          return 1;
        }
        reconcileAuthStateOnDisk(statePath, { onlyAdc: false });
        if (io.notify !== false) await notifyDaemonBestEffort(config.port);
        if (!flags.quiet) {
          out(
            flags.json
              ? JSON.stringify(
                  {
                    ok: true,
                    saved: true,
                    service: saveRes.service,
                    account: saveRes.account,
                    verification: verifyRes,
                    ...(overrideWarning ? { warning: overrideWarning } : {}),
                  },
                  null,
                  2,
                )
              : [
                  `Saved Gemini API key to OS Keychain (service: ${saveRes.service}${saveRes.account ? `, account: ${saveRes.account}` : ''}).`,
                  `Verified ${verifyRes.model} via ${verifyRes.source} (${verifyRes.latencyMs}ms).`,
                  overrideWarning,
                ]
                  .filter(Boolean)
                  .join('\n'),
          );
        }
        return 0;
      }

      if (effectiveAuth.source !== 'vertex-adc') {
        reconcileAuthStateOnDisk(statePath, { onlyAdc: true });
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);

      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  saved: true,
                  service: saveRes.service,
                  account: saveRes.account,
                  ...(overrideWarning ? { warning: overrideWarning } : {}),
                },
                null,
                2,
              )
            : [
                `Saved Gemini API key to OS Keychain (service: ${saveRes.service}${saveRes.account ? `, account: ${saveRes.account}` : ''}).`,
                overrideWarning,
              ]
                .filter(Boolean)
                .join('\n'),
        );
      }
      return 0;
    }

    if (sub === 'clear') {
      const deleteFn =
        typeof io.deleteKeychainImpl === 'function' ? io.deleteKeychainImpl : deleteKeychainSecret;
      const delRes = deleteFn({
        service,
        account,
        platform: io.platform,
        execFileSyncImpl: io.execFileSyncImpl,
      });
      if (!delRes.ok) {
        errOut(
          flags.json ? JSON.stringify({ ok: false, error: delRes.error }, null, 2) : delRes.error,
        );
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  cleared: true,
                  service: delRes.service,
                  account: delRes.account,
                },
                null,
                2,
              )
            : `Removed Gemini API key from OS Keychain (service: ${delRes.service}${delRes.account ? `, account: ${delRes.account}` : ''}).`,
        );
      }
      return 0;
    }

    if (sub === 'vertex') {
      if (flags.clear) {
        saveUserConfig(
          { decisions: { useVertex: false, vertexProject: '', vertexLocation: DEFAULT_VERTEX_DECISIONS_LOCATION } },
          userConfigPath,
        );
        reconcileAuthStateOnDisk(statePath, { onlyAdc: true });
        if (io.notify !== false) await notifyDaemonBestEffort(config.port);
        if (!flags.quiet) {
          out(
            flags.json
              ? JSON.stringify({ ok: true, cleared: true, useVertex: false }, null, 2)
              : 'Disabled Google Cloud Vertex AI Decisions mode (reverted to OS Keychain / API key).',
          );
        }
        return 0;
      }

      if (flags.project === true) {
        const msg = 'Missing value for --project.';
        errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
        return 1;
      }
      if (flags.location === true) {
        const msg = 'Missing value for --location.';
        errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
        return 1;
      }

      const [projectSource, rawProject] =
        [
          ['--project', typeof flags.project === 'string' ? flags.project.trim() : ''],
          ['SPECULATIVE_DEV_VERTEX_PROJECT', (env.SPECULATIVE_DEV_VERTEX_PROJECT || '').trim()],
          ['GOOGLE_CLOUD_PROJECT', (env.GOOGLE_CLOUD_PROJECT || '').trim()],
          ['GCP_PROJECT_ID', (env.GCP_PROJECT_ID || '').trim()],
          ['GCLOUD_PROJECT', (env.GCLOUD_PROJECT || '').trim()],
          ['config.decisions.vertexProject', (config.decisions?.vertexProject || '').trim()],
        ].find(([, val]) => Boolean(val)) || ['', ''];
      if (!rawProject || !isSafeGcpProjectId(rawProject)) {
        const msg = rawProject
          ? `Invalid Google Cloud project ID "${rawProject}" from ${projectSource}. Must be 2-100 chars matching [A-Za-z0-9][A-Za-z0-9._:-] without ".." or URL separators.`
          : 'Valid Google Cloud project ID required. Pass --project <gcp-project-id> or set SPECULATIVE_DEV_VERTEX_PROJECT / GOOGLE_CLOUD_PROJECT.';
        errOut(flags.json ? JSON.stringify({ ok: false, saved: false, error: msg }, null, 2) : msg);
        return 1;
      }
      const [locationSource, rawLocation] =
        [
          ['--location', typeof flags.location === 'string' ? flags.location.trim().toLowerCase() : ''],
          ['SPECULATIVE_DEV_VERTEX_LOCATION', (env.SPECULATIVE_DEV_VERTEX_LOCATION || '').trim().toLowerCase()],
          ['config.decisions.vertexLocation', (config.decisions?.vertexLocation || '').trim().toLowerCase()],
        ].find(([, val]) => Boolean(val)) || ['default', DEFAULT_VERTEX_DECISIONS_LOCATION];
      if (!isSafeGcpLocation(rawLocation) || !isSupportedVertexDecisionsLocation(rawLocation)) {
        const msg = !isSafeGcpLocation(rawLocation)
          ? `Invalid Google Cloud location "${rawLocation}" from ${locationSource}.`
          : formatUnsupportedVertexLocationError(rawLocation, locationSource);
        errOut(flags.json ? JSON.stringify({ ok: false, saved: false, error: msg }, null, 2) : msg);
        return 1;
      }

      const nextDecisionsCfg = {
        ...(config.decisions || {}),
        useVertex: true,
        vertexProject: rawProject,
        vertexLocation: rawLocation,
      };
      const effectiveAuth = resolveDecisionsAuth(
        nextDecisionsCfg,
        env,
        hasAuthOpts ? authOpts : undefined,
      );
      const overrideWarning = formatAuthOverrideWarning(effectiveAuth, env, {
        kind: 'vertex',
        vertexProject: rawProject,
        vertexLocation: rawLocation,
      });

      if (flags.verify) {
        const verifyRes = await verifyDecisionsConnection({
          config: nextDecisionsCfg,
          env,
          forceVertex: true,
          fetchImpl: io.fetchImpl,
          resolveAdcTokenImpl: io.resolveAdcTokenImpl,
          execFileSyncImpl: io.execFileSyncImpl,
          platform: io.platform,
        });
        if (!verifyRes.ok) {
          const payload = {
            ok: false,
            saved: false,
            vertexProject: rawProject,
            vertexLocation: rawLocation,
            verification: verifyRes,
            ...(overrideWarning ? { warning: overrideWarning } : {}),
            error: verifyRes.error,
          };
          errOut(
            flags.json
              ? JSON.stringify(payload, null, 2)
              : [
                  `Google Cloud Vertex AI ADC verification failed for ${rawProject}/${rawLocation} (config not modified): ${verifyRes.error}`,
                  overrideWarning,
                ]
                  .filter(Boolean)
                  .join('\n'),
          );
          return 1;
        }
        saveUserConfig(
          {
            decisions: {
              useVertex: true,
              vertexProject: rawProject,
              vertexLocation: rawLocation,
            },
          },
          userConfigPath,
        );
        reconcileAuthStateOnDisk(statePath, { onlyAdc: false });
        if (io.notify !== false) await notifyDaemonBestEffort(config.port);
        if (!flags.quiet) {
          out(
            flags.json
              ? JSON.stringify(
                  {
                    ok: true,
                    saved: true,
                    vertexProject: rawProject,
                    vertexLocation: rawLocation,
                    verification: verifyRes,
                    ...(overrideWarning ? { warning: overrideWarning } : {}),
                  },
                  null,
                  2,
                )
              : [
                  `Configured Google Cloud Vertex AI Decisions API (${rawProject}/${rawLocation}).`,
                  `Verified ${verifyRes.model} via ${verifyRes.source} (${verifyRes.latencyMs}ms).`,
                  overrideWarning,
                ]
                  .filter(Boolean)
                  .join('\n'),
          );
        }
        return 0;
      }

      const switchingVertexProjectOrEnabling =
        rawProject !== (config.decisions?.vertexProject || '').trim() ||
        config.decisions?.useVertex !== true;
      saveUserConfig(
        {
          decisions: {
            useVertex: true,
            vertexProject: rawProject,
            vertexLocation: rawLocation,
          },
        },
        userConfigPath,
      );
      if (switchingVertexProjectOrEnabling) {
        reconcileAuthStateOnDisk(statePath, { onlyAdc: true });
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  saved: true,
                  vertexProject: rawProject,
                  vertexLocation: rawLocation,
                  ...(overrideWarning ? { warning: overrideWarning } : {}),
                },
                null,
                2,
              )
            : [
                `Configured Google Cloud Vertex AI Decisions API (${rawProject}/${rawLocation}).`,
                overrideWarning,
              ]
                .filter(Boolean)
                .join('\n'),
        );
      }
      return 0;
    }

    const msg = `Unknown auth subcommand "${sub}". Expected: status, set, clear, or vertex.`;
    errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
    return 1;
  }

  if (command === 'status') {
    if (flags.branch === true) {
      const msg = 'Missing value for --branch.';
      errOut(flags.json ? JSON.stringify({ ok: false, error: msg }, null, 2) : msg);
      return 1;
    }
    const { view } = getView();
    const filtered = flags.branch ? filterViewByBranch(view, flags.branch) : view;
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(filtered, null, 2)
          : printStatus(filtered, { groupByBranch: Boolean(flags['group-by-branch']) }),
      );
    }
    return 0;
  }

  if (command === 'stats') {
    const { view } = getView();
    const payload = {
      calibration: view.calibration,
      stats: view.stats,
      budget: view.budget,
    };
    if (!flags.quiet) out(flags.json ? JSON.stringify(payload, null, 2) : printStats(view));
    return 0;
  }

  if (command === 'mode') {
    const target = args[0];
    if (!target) {
      const { view } = getView();
      if (!flags.quiet) out(flags.json ? JSON.stringify({ mode: view.mode }) : view.mode);
      return 0;
    }
    try {
      const res = setSpeculativeMode(target, runnerOpts);
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, mode: res.mode, autoship: res.autoship, view: res.view }, null, 2)
            : `Mode set to ${res.mode}.`,
        );
      }
      return 0;
    } catch (err) {
      errOut(err?.message || String(err));
      return 1;
    }
  }

  if (command === 'autoship') {
    const patch = {};
    if (args[0] !== undefined) patch.autoBuildMaxSize = args[0];
    if (flags.build !== undefined) patch.autoBuildMaxSize = flags.build;
    if (flags.merge !== undefined) patch.autoMergeMaxSize = flags.merge;
    if (flags['min-confidence'] !== undefined) patch.minAutoConfidence = flags['min-confidence'];
    if (flags['max-tax'] !== undefined) patch.maxAutoReviewTax = flags['max-tax'];
    if (flags['merge-confidence'] !== undefined) patch.autoMergeMinConfidence = flags['merge-confidence'];
    if (flags['merge-tax'] !== undefined) patch.autoMergeMaxReviewTax = flags['merge-tax'];
    if (flags['merge-max-diff'] !== undefined) patch.autoMergeMaxDiffLines = flags['merge-max-diff'];
    if (flags['require-clean-tree']) patch.requireCleanPrimaryTree = true;
    else if (flags['allow-dirty-tree']) patch.requireCleanPrimaryTree = false;
    if (flags['require-tests']) patch.requireTestsPassed = true;
    else if (flags['allow-untested']) patch.requireTestsPassed = false;
    if (flags['require-cross-review']) patch.requireCrossReview = true;
    else if (flags['allow-unreviewed']) patch.requireCrossReview = false;

    if (Object.keys(patch).length === 0) {
      const { view } = getView();
      const s = view.autoship || {};
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ mode: view.mode, autoship: s, policy: view.policy }, null, 2)
            : `Autoship (${view.mode}): auto-build=${s.effectiveAutoBuildMaxSize || 'off'} (P>=${formatPct(view.policy?.minAutoConfidence ?? 0.78)}, tax<=${view.policy?.maxAutoReviewTax ?? 1.25}), auto-merge=${s.effectiveAutoMergeMaxSize || 'off'} (P>=${formatPct(s.autoMergeMinConfidence ?? 0.85)}, tax<=${s.autoMergeMaxReviewTax ?? 0.85}, <=${s.autoMergeMaxDiffLines ?? 100}L, cleanTree=${s.requireCleanPrimaryTree !== false}, tests=${s.requireTestsPassed !== false}, crossReview=${s.requireCrossReview !== false})`,
        );
      }
      return 0;
    }
    try {
      const res = updateSpeculativeAutoship(patch, runnerOpts);
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      const s = res.view?.autoship || res.autoship;
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                { ok: true, mode: res.mode, autoship: s, decisions: res.decisions, view: res.view },
                null,
                2,
              )
            : `Autoship updated (${res.mode}): auto-build=${s.effectiveAutoBuildMaxSize || 'off'}, auto-merge=${s.effectiveAutoMergeMaxSize || 'off'} (P>=${formatPct(res.decisions?.minAutoConfidence ?? 0.78)}, tax<=${res.decisions?.maxAutoReviewTax ?? 1.25}).`,
        );
      }
      return 0;
    } catch (err) {
      errOut(err?.message || String(err));
      return 1;
    }
  }

  if (command === 'executor') {
    const target = args[0];
    const patch = {};
    if (target) patch.executorMode = target;
    if (flags.os !== undefined) patch.fleetOS = flags.os;
    if (flags.pack !== undefined) patch.fleetPack = flags.pack;
    if (flags.tags !== undefined) patch.fleetTags = flags.tags;
    if (flags.model !== undefined) patch.fleetModel = flags.model;
    if (flags.bin !== undefined) patch.fleetBin = flags.bin;
    if (flags['no-fallback']) patch.fleetFallbackToLocal = false;
    else if (flags.fallback) patch.fleetFallbackToLocal = true;

    if (Object.keys(patch).length === 0) {
      const { view } = getView();
      const ex = view.executor || { mode: 'local' };
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(ex, null, 2)
            : `Executor: ${ex.mode} (os=${ex.fleetOS || 'any'}, pack=${ex.fleetPack || 'any'}, tags=${(ex.fleetTags || []).join(',') || 'auto'}, fallbackToLocal=${ex.fallbackToLocal !== false}, bin=${ex.fleetBin})`,
        );
      }
      return 0;
    }
    try {
      const res = updateSpeculativeBudget(patch, runnerOpts);
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      const ex = res.view?.executor || res.config.executor;
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, executor: ex, view: res.view }, null, 2)
            : `Executor updated: mode=${ex.mode}, os=${ex.fleetOS || 'any'}, pack=${ex.fleetPack || 'any'}, tags=${(ex.fleetTags || []).join(',') || 'auto'}, fallbackToLocal=${ex.fallbackToLocal !== false}.`,
        );
      }
      return 0;
    } catch (err) {
      errOut(err?.message || String(err));
      return 1;
    }
  }

  if (command === 'budget') {
    const patch = {};
    // Legacy `--builds` flag is ignored gracefully (daily build count cap replaced by daily token limit).
    if (flags.concurrent !== undefined) patch.maxConcurrentBuilds = flags.concurrent;
    if (flags.executor !== undefined) patch.executorMode = flags.executor;
    if (flags.decisions !== undefined) patch.dailyDecisionCalls = flags.decisions;
    if (flags['decision-tokens'] !== undefined) patch.dailyDecisionTokenCap = flags['decision-tokens'];
    if (flags.ideator !== undefined) patch.dailyIdeatorCalls = flags.ideator;
    if (flags.tokens !== undefined) patch.dailyTokenEstimateCap = flags.tokens;
    else if (flags['agy-tokens'] !== undefined) patch.dailyTokenEstimateCap = flags['agy-tokens'];
    const rawOverflow = flags.overflow !== undefined ? flags.overflow : flags['on-limit'];
    if (rawOverflow !== undefined) patch.tokenLimitOverflow = rawOverflow;
    // Legacy `--max-diff` on `budget` is ignored (diff caps are derived per ideaSize tier).
    if (flags.interval !== undefined) patch.scanCooldownMinutes = flags.interval;
    if (flags['validity-interval'] !== undefined) patch.validityCheckMinutes = flags['validity-interval'];
    if (flags['backlog-ideation-interval'] !== undefined) {
      patch.backlogIdeationMinutes = flags['backlog-ideation-interval'];
    }
    if (flags['backlog-ideation-repos'] !== undefined) {
      patch.backlogIdeationReposPerSweep = flags['backlog-ideation-repos'];
    }
    if (flags['backlog-ideation-max'] !== undefined) {
      patch.backlogIdeationMaxIdeasPerRepo = flags['backlog-ideation-max'];
    }
    if (flags.ttl !== undefined) patch.proposalTtlHours = flags.ttl;
    if (flags['stale-ttl'] !== undefined) patch.staleTtlHours = flags['stale-ttl'];
    if (flags['discard-ttl'] !== undefined) patch.discardBlockTtlHours = flags['discard-ttl'];
    if (flags['rot-interval'] !== undefined) patch.rotSweepMinutes = flags['rot-interval'];
    if (flags['thread-quiet'] !== undefined) patch.threadQuietMinutes = flags['thread-quiet'];
    if (flags.model !== undefined) patch.builderModel = flags.model;

    if (Object.keys(patch).length === 0) {
      const { view } = getView();
      if (!flags.quiet) {
        const b = view.budget;
        out(
          flags.json
            ? JSON.stringify(b, null, 2)
            : `Running: ${b.runningBuilds ?? 0}/${b.maxConcurrentBuilds ?? 2} (${b.queuedBuilds ?? 0} queued) | Builds today: ${b.buildsUsed ?? 0} | Ideation: ${b.ideatorCallsUsed ?? 0}/${b.ideatorCallsCap ?? 24} | AGY tokens: ${formatTokensApprox(b.agyTokensApproxTotal ?? b.tokensApproxTotal ?? b.tokensUsed)}/${formatTokensApprox(b.agyTokensCap ?? b.tokensCap)}${b.tokenLimitReached ? ' [limit reached]' : ''} (ideation ${formatTokensApprox(b.ideatorTokensUsed)}, builds ${formatTokensApprox(b.buildTokensUsed)}) | Decisions API: ${formatTokensApprox(b.decisionTokensApproxTotal ?? b.decisionTokensUsed)}/${formatTokensApprox(b.decisionTokensCap ?? 200000)}${b.decisionTokenLimitReached ? ' [token limit reached]' : ''} (${b.decisionCallsUsed}/${b.decisionCallsCap} calls) | Overflow: ${b.tokenLimitOverflow || 'drop'} | Interval: ${b.scanCooldownMinutes ?? 15}m | Validity: ${b.validityCheckMinutes ?? 10}m | Backlog sweep: ${b.backlogIdeationMinutes ?? 240}m | TTL: ${b.proposalTtlHours ?? 48}h (stale ${b.staleTtlHours ?? 24}h, feedback ${b.discardBlockTtlHours ?? 72}h, rot sweep ${b.rotSweepMinutes ?? 5}m) | Diff caps: XS≤150/S≤300/M≤700/L≤2500`,
        );
      }
      return 0;
    }
    try {
      const res = updateSpeculativeBudget(patch, runnerOpts);
      let drainedCount = 0;
      let droppedCount = res.droppedCount || 0;
      let latestBudget = res.budget;
      if (!flags['no-drain']) {
        const drain = await drainBuildQueue({
          ...runnerOpts,
          dispatchConversation: flags['no-dispatch'] ? false : undefined,
        });
        drainedCount = drain.launchedCount;
        droppedCount += drain.droppedCount || 0;
        if ((drainedCount > 0 || (drain.droppedCount || 0) > 0) && drain.view?.budget) {
          latestBudget = drain.view.budget;
        }
      }
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      if (!flags.quiet) {
        const notes = [];
        if (drainedCount > 0) notes.push(`started ${drainedCount} queued build${drainedCount === 1 ? '' : 's'}`);
        if (droppedCount > 0) notes.push(`dropped ${droppedCount} auto-queued build${droppedCount === 1 ? '' : 's'}`);
        const extraNote = notes.length > 0 ? ` (${notes.join(', ')})` : '';
        out(
          flags.json
            ? JSON.stringify({ ok: true, budget: latestBudget, drainedCount, droppedCount }, null, 2)
            : `Updated budget: concurrent=${latestBudget.maxConcurrentBuilds}, agyTokens=${latestBudget.tokensCap}, decisionTokens=${latestBudget.decisionTokensCap}, overflow=${latestBudget.tokenLimitOverflow || 'drop'}, decisions=${latestBudget.decisionCallsCap}, ideation=${latestBudget.ideatorCallsCap}, interval=${latestBudget.scanCooldownMinutes}m, validity=${latestBudget.validityCheckMinutes}m, backlogSweep=${latestBudget.backlogIdeationMinutes ?? 240}m, ttl=${latestBudget.proposalTtlHours ?? 48}h, staleTtl=${latestBudget.staleTtlHours ?? 24}h, discardTtl=${latestBudget.discardBlockTtlHours ?? 72}h, rotSweep=${latestBudget.rotSweepMinutes ?? 5}m${extraNote}`,
        );
      }
      return 0;
    } catch (err) {
      errOut(err?.message || String(err));
      return 1;
    }
  }

  if (command === 'backlog-ideate' || (command === 'backlog' && args[0] === 'ideate')) {
    const repoArg = flags.repo || (command === 'backlog' ? args[1] : args[0]) || '';
    const res = await runBacklogIdeationSweep({
      ...runnerOpts,
      ...(repoArg ? { repo: repoArg } : {}),
      allRepos: Boolean(flags.all),
      force: Boolean(flags.force || repoArg || flags.all),
    });
    if (res.config?.port && io.notify !== false) await notifyDaemonBestEffort(res.config.port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: res.ok,
                skipped: Boolean(res.skipped),
                skippedReason: res.skippedReason || '',
                sweptRepos: res.sweptRepos || [],
                addedCount: res.addedCount || 0,
                promotedCount: res.promotedCount || 0,
                gapCount: res.gapCount || 0,
                scoredCount: res.scoredCount || 0,
                status: res.status || 'ok',
                summary: res.summary || '',
                error: res.error || '',
                usage: res.usage || {},
                view: res.view,
              },
              null,
              2,
            )
          : [
              res.summary || `Backlog sweep (${res.status}): +${res.addedCount || 0} proposals`,
              ...(Array.isArray(res.proposals)
                ? res.proposals.map(
                    (p) =>
                      `  - [${p.angle === 'backlog_gap' ? 'gap' : 'backlog'}] [${p.repoName}] ${p.title}`,
                  )
                : []),
              ...(res.error ? [`Notice: ${res.error}`] : []),
            ].join('\n'),
      );
    }
    return res.ok ? 0 : 1;
  }

  if (command === 'validity-check') {
    const res = await runValidityCheck({
      ...runnerOpts,
      force: Boolean(flags.force),
      trigger: 'cli',
    });
    if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: res.ok,
                checkedProposals: res.checkedProposals,
                checkedBacklogItems: res.checkedBacklogItems,
                discardedCount: res.discardedCount,
                validatedCount: res.validatedCount || 0,
                block: res.block,
                status: res.status,
                skippedReason: res.skippedReason || '',
                error: res.error || '',
                view: res.view,
              },
              null,
              2,
            )
          : [
              `Validity check (${res.status}): checked ${res.checkedProposals} proposal${res.checkedProposals === 1 ? '' : 's'}, ${res.checkedBacklogItems} backlog item${res.checkedBacklogItems === 1 ? '' : 's'}; discarded ${res.discardedCount}.`,
              ...(res.block
                ? [
                    `Created discard block ${res.block.id}: ${res.block.summary}`,
                    ...res.block.items.map(
                      (it) => `  - ${it.itemId} [${it.kind}] ${it.title} (${it.category}: ${it.reason})`,
                    ),
                  ]
                : []),
              ...(res.error ? [`Notice: ${res.error}`] : []),
            ].join('\n'),
      );
    }
    return res.ok ? 0 : 1;
  }

  if (command === 'rot-sweep') {
    const res = await runProposalRotSweep(runnerOpts);
    if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: res.ok,
                changed: res.changed,
                archivedBranchCount: res.archivedBranchCount,
                prunedReadyCount: res.prunedReadyCount,
                readyCheckedCount: res.readyCheckedCount,
                conflictedReadyCount: res.conflictedReadyCount,
                alreadyMergedReadyCount: res.alreadyMergedReadyCount,
                expiredProposedCount: res.expiredProposedCount,
                expiredStaleCount: res.expiredStaleCount,
                expiredCount: res.expiredCount,
                expiredDiscardBlocksCount: res.expiredDiscardBlocksCount,
                expiredDiscardItemsCount: res.expiredDiscardItemsCount,
                summary: res.summary,
                view: res.view,
              },
              null,
              2,
            )
          : `Rot sweep: ${res.summary}`,
      );
    }
    return 0;
  }

  if (command === 'feedback') {
    const sub = args[0] || 'list';
    if (sub === 'list') {
      const includeAll = Boolean(flags.all);
      const { view, state } = getView();
      let blocks;
      if (includeAll) {
        const reasonById = new Map(DISCARD_FEEDBACK_REASONS.map((r) => [r.id, r]));
        blocks = normalizeDiscardBlocks(state.discardBlocks).map((blk) => {
          const items = (blk.items || []).map((it) => {
            const reasonMeta = it.feedbackReasonId ? reasonById.get(it.feedbackReasonId) : null;
            return {
              ...it,
              ...(reasonMeta
                ? { feedbackLabel: reasonMeta.label, feedbackPolarity: reasonMeta.polarity }
                : {}),
            };
          });
          const pendingCount = items.filter((it) => !it.feedbackAt && !it.restoredAt).length;
          const answeredCount = items.filter((it) => Boolean(it.feedbackAt) && !it.restoredAt).length;
          const restoredCount = items.filter((it) => Boolean(it.restoredAt)).length;
          const status = blk.dismissedAt
            ? 'dismissed'
            : pendingCount === 0
              ? 'completed'
              : 'pending';
          return {
            ...blk,
            items,
            totalCount: items.length,
            pendingCount,
            answeredCount,
            restoredCount,
            isComplete: pendingCount === 0,
            status,
          };
        });
      } else {
        blocks = Array.isArray(view.discardBlocks) ? view.discardBlocks : [];
      }
      if (!flags.quiet) {
        if (flags.json) {
          out(
            JSON.stringify(
              {
                ok: true,
                ...(includeAll ? { includeAll: true } : {}),
                discardBlocks: blocks,
                reasons: DISCARD_FEEDBACK_REASONS,
              },
              null,
              2,
            ),
          );
        } else if (blocks.length === 0) {
          out(
            includeAll
              ? 'No auto-discarded blocks recorded.'
              : 'No auto-discarded blocks awaiting feedback.',
          );
        } else {
          const lines = [
            includeAll
              ? `Auto-discarded blocks (${blocks.length}):`
              : `Auto-discarded blocks awaiting feedback (${blocks.length}):`,
          ];
          for (const blk of blocks) {
            const blkStatus =
              blk.status || (blk.dismissedAt ? 'dismissed' : blk.pendingCount === 0 ? 'completed' : 'pending');
            const headerBadge = includeAll
              ? `[${blkStatus}] (${blk.pendingCount}/${blk.totalCount} pending)`
              : `(${blk.pendingCount}/${blk.totalCount} pending)`;
            lines.push(`  ${blk.id} ${headerBadge} — ${blk.summary}`);
            for (const it of blk.items || []) {
              const stateTag = it.restoredAt
                ? '[restored]'
                : it.feedbackAt
                  ? `[saved: ${it.feedbackLabel || it.feedbackReasonId}]`
                  : blk.dismissedAt
                    ? '[dismissed]'
                    : '[pending]';
              lines.push(`    ${stateTag} ${it.itemId} (${it.kind}${it.repoName ? `, ${it.repoName}` : ''}) ${it.title}`);
              if (it.reason) lines.push(`      Why invalid (${it.category}): ${it.reason}`);
              if (includeAll && !it.restoredAt) {
                lines.push(`      Restore: speculative-cli.mjs feedback restore ${blk.id} ${it.itemId}`);
              }
            }
          }
          lines.push(
            `Reasons: ${DISCARD_FEEDBACK_REASONS.map((r) => `${r.id} (${r.label})`).join(', ')}`,
          );
          out(lines.join('\n'));
        }
      }
      return 0;
    }
    if (sub === 'submit') {
      const blockId = args[1];
      const reasonId = typeof flags.reason === 'string' ? flags.reason.trim() : '';
      const note = typeof flags.note === 'string' ? flags.note : '';
      const itemId = typeof flags.item === 'string' ? flags.item.trim() : '';
      const applyToAll = Boolean(flags.all);
      if (!blockId || !reasonId || (!applyToAll && !itemId)) {
        errOut(
          'Usage: speculative-cli.mjs feedback submit <blockId> (--item <itemId> | --all) --reason <reasonId> [--note "..."]',
        );
        return 1;
      }
      const payload = applyToAll
        ? { applyToAll: true, reasonId, note }
        : { itemId, reasonId, note };
      const res = await submitDiscardBlockFeedback(blockId, payload, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                { ok: true, block: res.block, updatedItems: res.updatedItems },
                null,
                2,
              )
            : `Saved feedback (${reasonId}) for ${res.updatedItems.length} item${res.updatedItems.length === 1 ? '' : 's'} in ${blockId}.`,
        );
      }
      return 0;
    }
    if (sub === 'restore') {
      const blockId = args[1];
      const itemId = args[2];
      if (!blockId || !itemId) {
        errOut('Usage: speculative-cli.mjs feedback restore <blockId> <itemId>');
        return 1;
      }
      const res = await restoreDiscardBlockItem(blockId, itemId, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  block: res.block,
                  item: res.item,
                  proposal: res.proposal,
                  backlogItem: res.backlogItem,
                },
                null,
                2,
              )
            : `Restored ${itemId} from ${blockId}.`,
        );
      }
      return 0;
    }
    if (sub === 'dismiss') {
      const blockId = args[1];
      if (!blockId) {
        errOut('Usage: speculative-cli.mjs feedback dismiss <blockId>');
        return 1;
      }
      const res = await dismissDiscardBlock(blockId, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, block: res.block }, null, 2)
            : `Dismissed discard block ${blockId}.`,
        );
      }
      return 0;
    }
    errOut(`Unknown feedback subcommand "${sub}". Expected: list, submit, restore, or dismiss.`);
    return 1;
  }

  if (command === 'scan') {
    const res = await runSpeculativeScan({
      ...runnerOpts,
      workspaceRoot: flags.workspace || '',
      reuseExistingScores: flags.rescore ? false : true,
      autoBuild: flags['no-auto-build'] ? false : true,
      dispatchConversation: flags['no-dispatch'] ? false : undefined,
    });
    if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                harvestedCount: res.harvestedCount,
                ideatorCount: res.ideatorCount ?? 0,
                staleMarkedCount: res.staleMarkedCount ?? 0,
                scoredCount: res.scoredCount,
                autoBuiltCount: res.autoBuiltCount,
                view: res.view,
              },
              null,
              2,
            )
          : `Scan complete: harvested=${res.harvestedCount}, synthesized=${res.ideatorCount ?? 0}, stale=${res.staleMarkedCount ?? 0}, scored=${res.scoredCount}, autoBuilt=${res.autoBuiltCount}\n${printStatus(res.view)}`,
      );
    }
    return 0;
  }

  if (command === 'build') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs build <id>');
      return 1;
    }
    const res = await launchSpeculativeBuild(id, {
      ...runnerOpts,
      force: Boolean(flags.force),
      enqueueIfBusy: !flags['no-queue'],
      queuePriority: 'manual',
      ...(typeof flags.instructions === 'string' ? { instructions: flags.instructions } : {}),
      dispatchConversation: flags['no-dispatch'] ? false : undefined,
    });
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      if (res.queued) {
        const nextDayTag = res.forNextDay ? ' [tomorrow]' : '';
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  queued: true,
                  alreadyQueued: Boolean(res.alreadyQueued),
                  forNextDay: Boolean(res.forNextDay),
                  queuePosition: res.queuePosition,
                  queueReason: res.queueReason,
                  proposalId: res.proposal.id,
                },
                null,
                2,
              )
            : `Queued #${res.queuePosition}${nextDayTag}: ${res.proposal.id} (${res.proposal.title})${res.queueReason ? `\nReason: ${res.queueReason}` : ''}`,
        );
      } else {
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  queued: false,
                  proposalId: res.proposal.id,
                  branch: res.branch,
                  worktreePath: res.worktreePath,
                  dispatchStatus: res.dispatchStatus,
                  handoffCommand: res.handoffCommand,
                },
                null,
                2,
              )
            : `Worktree ready: ${res.worktreePath} (branch: ${res.branch}, dispatch: ${res.dispatchStatus})\nNext: ${res.handoffCommand}`,
        );
      }
    }
    return 0;
  }

  if (command === 'refine') {
    const id = args[0];
    const instructions = typeof flags.instructions === 'string' ? flags.instructions : args.slice(1).join(' ');
    if (!id || !instructions.trim()) {
      errOut('Usage: speculative-cli.mjs refine <id> --instructions "<modification>"');
      return 1;
    }
    const res = await refineSpeculativeProposal(id, instructions, {
      ...runnerOpts,
      force: Boolean(flags.force),
    });
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                proposalId: res.proposal.id,
                title: res.proposal.title,
                ideaSize: res.proposal.ideaSize,
                refinement: res.refinement,
                usage: res.usage,
              },
              null,
              2,
            )
          : `Refined ${res.proposal.id} [${res.proposal.ideaSize}]: ${res.proposal.title}\nChange: ${res.refinement?.changeSummary || 'Updated proposal.'}`,
      );
    }
    return 0;
  }

  if (command === 'revise') {
    const id = args[0];
    const instructions = typeof flags.instructions === 'string' ? flags.instructions : args.slice(1).join(' ');
    if (!id || !instructions.trim()) {
      errOut('Usage: speculative-cli.mjs revise <id> --instructions "<changes>" [--executor auto|local|fleet] [--force] [--clear-lock]');
      return 1;
    }
    const rawExec = typeof flags.executor === 'string' ? flags.executor.trim().toLowerCase() : '';
    if (rawExec && !['auto', 'local', 'fleet'].includes(rawExec)) {
      errOut('Invalid --executor target. Expected one of: auto, local, fleet.');
      return 1;
    }
    const res = await resumeSpeculativeBuild(id, {
      ...runnerOpts,
      instructions,
      requireInstructions: true,
      ...(rawExec ? { executorTarget: rawExec } : {}),
      force: Boolean(flags.force),
      ...(flags['clear-lock'] ? { clearStaleLock: true } : {}),
      dispatchConversation: flags['no-dispatch'] ? false : undefined,
    });
    if (res.fleetCleanupPromise) {
      await res.fleetCleanupPromise;
    }
    if (!res.ok) {
      const msg =
        res.code === 'BUILDER_ACTIVE' && res.reason === 'git_index_locked'
          ? `${res.error} (pass --clear-lock or --force to override)`
          : res.error;
      const { state: _omitState, view: _omitView, ...compactRes } = res;
      errOut(flags.json ? JSON.stringify(compactRes, null, 2) : msg);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      const fleetNote =
        res.executor === 'fleet'
          ? res.fleetMode === 'continued'
            ? ` (continued remote fleet job ${res.fleetJobId} on ${res.fleetWorker || 'worker'}, turn ${res.fleetTurnCount || 2})`
            : ` (dispatched to fleet worker ${res.fleetWorker || 'worker'}, job ${res.fleetJobId || ''})`
          : '';
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                revised: true,
                reopenedFromReady: Boolean(res.reopenedFromReady),
                proposalId: res.proposal.id,
                branch: res.branch,
                worktreePath: res.worktreePath,
                executor: res.executor || 'local',
                ...(res.fleetMode ? { fleetMode: res.fleetMode } : {}),
                ...(res.fleetJobId ? { fleetJobId: res.fleetJobId } : {}),
                ...(res.fleetWorker ? { fleetWorker: res.fleetWorker } : {}),
                ...(res.fleetTurnCount ? { fleetTurnCount: res.fleetTurnCount } : {}),
                conversationId: res.conversationId || '',
                dispatchStatus: res.dispatchStatus,
              },
              null,
              2,
            )
          : `Requested changes on ${res.proposal.id} (${res.branch}, dispatch: ${res.dispatchStatus})${fleetNote}${res.conversationId && res.executor !== 'fleet' ? `\nChat: conversation://${res.conversationId}` : ''}`,
      );
    }
    return 0;
  }

  if (command === 'fleet-logs') {
    const id = args[0];
    if (!id) {
      errOut('Usage: speculative-cli.mjs fleet-logs <id> [--raw] [--json]');
      return 1;
    }
    const config = loadConfig({ userConfigPath });
    const state = readState(statePath);
    const prop = (state.proposals || []).find((p) => p && p.id === id);
    if (!prop) {
      const msg = `Proposal "${id}" not found.`;
      errOut(flags.json ? JSON.stringify({ ok: false, code: 'NOT_FOUND', error: msg }, null, 2) : msg);
      return 1;
    }
    if (!prop.build?.fleetJobId) {
      const msg = `Proposal "${id}" has no agy-fleet job.`;
      errOut(flags.json ? JSON.stringify({ ok: false, code: 'NO_FLEET_JOB', error: msg }, null, 2) : msg);
      return 1;
    }
    const logsRes = await fetchFleetBuildLogs(prop.build, config.executor, {
      ...runnerOpts,
      includeRawEvents: Boolean(flags.raw),
    });
    if (!logsRes.ok) {
      errOut(flags.json ? JSON.stringify(logsRes, null, 2) : logsRes.error || 'Failed to load fleet logs.');
      return 1;
    }
    if (!flags.quiet) {
      if (flags.json) {
        out(JSON.stringify(logsRes, null, 2));
      } else {
        const lines = [
          `Fleet job: ${logsRes.jobId} (${logsRes.status}) on ${logsRes.worker || 'unknown'}`,
          ...(logsRes.turnCount ? [`Turns: ${logsRes.turnCount}`] : []),
          ...(logsRes.message ? [`Note: ${logsRes.message}`] : []),
        ];
        if (Array.isArray(logsRes.recentSteps) && logsRes.recentSteps.length > 0) {
          lines.push('Recent steps:');
          for (const st of logsRes.recentSteps) {
            const label = [st.toolName || st.stepType || st.event, st.state, st.summary].filter(Boolean).join(' · ');
            lines.push(`  - ${st.timestamp ? `[${st.timestamp}] ` : ''}${label}`);
          }
        }
        if (logsRes.diffStat) {
          lines.push('', 'Diff stat:', logsRes.diffStat);
        }
        if (logsRes.error) {
          lines.push('', `Error: ${logsRes.error}`);
        }
        out(lines.join('\n'));
      }
    }
    return 0;
  }

  if (command === 'discuss') {
    const id = args[0];
    if (!id) {
      errOut('Usage: speculative-cli.mjs discuss <id> [--instructions "<question or tweak>"] [--new]');
      return 1;
    }
    const instructions = typeof flags.instructions === 'string' ? flags.instructions : args.slice(1).join(' ');
    const res = await startProposalDiscussion(id, {
      ...runnerOpts,
      ...(instructions.trim() ? { instructions } : {}),
      newSession: Boolean(flags.new),
      dispatchConversation: flags['no-dispatch'] ? false : undefined,
    });
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                alreadyExists: Boolean(res.alreadyExists),
                proposalId: res.proposal.id,
                conversationId: res.conversationId,
                chatUrl: res.chatUrl,
              },
              null,
              2,
            )
          : `${res.alreadyExists ? 'Existing discussion' : 'Started discussion'} for ${res.proposal.id}: ${res.chatUrl}`,
      );
    }
    return 0;
  }

  if (command === 'unqueue') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs unqueue <id>');
      return 1;
    }
    const res = unqueueSpeculativeBuild(id, runnerOpts);
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify({ ok: true, proposalId: res.proposal.id, status: res.proposal.status }, null, 2)
          : `Unqueued ${res.proposal.id} (${res.proposal.title}).`,
      );
    }
    return 0;
  }

  if (command === 'queue') {
    const sub = args[0] || 'list';
    if (sub === 'list') {
      const { view } = getView();
      const q = view.buildQueue || {
        maxConcurrent: 2,
        running: 0,
        slotsRemaining: 2,
        queued: 0,
        manualQueued: 0,
        autoQueued: 0,
        tokensRemaining: 0,
        tokenLimitReached: false,
        tokenLimitOverflow: 'drop',
        waitingReason: '',
        items: [],
      };
      if (!flags.quiet) {
        if (flags.json) {
          out(JSON.stringify(q, null, 2));
        } else {
          const tokenStatus = q.tokenLimitReached
            ? 'token limit reached'
            : `${formatTokensApprox(q.tokensRemaining ?? 0)} tokens remaining`;
          const lines = [
            `Build Queue (${q.queued} waiting · ${q.running}/${q.maxConcurrent} running · ${tokenStatus} · overflow: ${q.tokenLimitOverflow || 'drop'})`,
          ];
          if (q.waitingReason) lines.push(`  Status: ${q.waitingReason}`);
          if (!q.items?.length) {
            lines.push('  (queue is empty)');
          } else {
            for (const item of q.items) {
              const repoTag = item.repoName ? ` (${item.repoName})` : '';
              const nextDayTag = item.forNextDay ? ' [tomorrow]' : '';
              const detail = item.lastError
                ? ` — last error: ${item.lastError}`
                : item.reason
                  ? ` — ${item.reason}`
                  : '';
              lines.push(`  #${item.position} [${item.priority}]${nextDayTag} ${item.id}${repoTag}  ${item.title}${detail}`);
            }
          }
          out(lines.join('\n'));
        }
      }
      return 0;
    }
    if (sub === 'add') {
      const id = args[1];
      if (!id) {
        errOut('Usage: speculative-cli.mjs queue add <id> [--reason "..."]');
        return 1;
      }
      const res = enqueueSpeculativeBuild(id, {
        ...runnerOpts,
        priority: 'manual',
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        ...(typeof flags.instructions === 'string' ? { instructions: flags.instructions } : {}),
      });
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        const nextDayTag = res.forNextDay ? ' [tomorrow]' : '';
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  queued: true,
                  alreadyQueued: Boolean(res.alreadyQueued),
                  forNextDay: Boolean(res.forNextDay),
                  queuePosition: res.queuePosition,
                  queueReason: res.queueReason,
                  proposalId: res.proposal.id,
                },
                null,
                2,
              )
            : `Queued #${res.queuePosition}${nextDayTag}: ${res.proposal.id} (${res.proposal.title}).`,
        );
      }
      return 0;
    }
    if (sub === 'remove' || sub === 'unqueue') {
      const id = args[1];
      if (!id) {
        errOut('Usage: speculative-cli.mjs queue remove <id>');
        return 1;
      }
      const res = unqueueSpeculativeBuild(id, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, proposalId: res.proposal.id, status: res.proposal.status }, null, 2)
            : `Unqueued ${res.proposal.id} (${res.proposal.title}).`,
        );
      }
      return 0;
    }
    if (sub === 'promote') {
      const id = args[1];
      if (!id) {
        errOut('Usage: speculative-cli.mjs queue promote <id>');
        return 1;
      }
      const res = promoteQueuedBuild(id, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, proposalId: res.proposal.id, queuePosition: res.queuePosition }, null, 2)
            : `Promoted ${res.proposal.id} to #${res.queuePosition} (${res.proposal.title}).`,
        );
      }
      return 0;
    }
    if (sub === 'drain') {
      const drain = await drainBuildQueue({
        ...runnerOpts,
        dispatchConversation: flags['no-dispatch'] ? false : undefined,
      });
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  launchedCount: drain.launchedCount,
                  launched: drain.launched.map((l) => ({
                    proposalId: l.proposal?.id || '',
                    branch: l.branch || '',
                    dispatchStatus: l.dispatchStatus || '',
                  })),
                  skipped: drain.skipped,
                },
                null,
                2,
              )
            : drain.launchedCount > 0
              ? `Started ${drain.launchedCount} queued build${drain.launchedCount === 1 ? '' : 's'}: ${drain.launched.map((l) => l.branch || l.proposal?.id).join(', ')}`
              : 'No queued builds started (slots full, daily cap reached, or queue empty).',
        );
      }
      return 0;
    }
    errOut(`Unknown queue subcommand "${sub}". Expected: list, add, remove, promote, or drain.`);
    return 1;
  }

  if (command === 'verify' || command === 'check') {
    const id = args[0];
    if (!id) {
      errOut(`Missing proposal id. Usage: speculative-cli.mjs ${command} <id>`);
      return 1;
    }
    const res = await flushWorktreeForProposalAsync(id, {
      ...runnerOpts,
      guardActiveBuilder: true,
      force: Boolean(flags.force),
      ...(flags['clear-lock'] ? { clearStaleLock: true } : {}),
      ...(flags['no-ast-risk'] ? { astRiskGate: false } : {}),
      ...(flags['ignore-diff-cap'] ? { ignoreDiffCap: true } : {}),
      ...(flags['ignore-uncovered-tests'] ? { ignoreUncoveredTests: true } : {}),
      testCommand: flags['test-cmd'] !== undefined ? String(flags['test-cmd']) : undefined,
      maxDiffLines: flags['max-diff'] !== undefined ? Number(flags['max-diff']) : undefined,
    });
    if (
      res.code === 'NOT_FOUND' ||
      res.code === 'NO_WORKTREE' ||
      res.code === 'ALREADY_RESOLVED' ||
      res.code === 'BUILDER_ACTIVE'
    ) {
      const msg =
        res.code === 'BUILDER_ACTIVE'
          ? res.reason === 'git_index_locked'
            ? `${res.error} (pass --clear-lock or --force to override)`
            : `${res.error} (pass --force to override)`
          : res.error;
      const jsonPayload =
        res.code === 'BUILDER_ACTIVE'
          ? {
              ok: false,
              code: res.code,
              reason: res.reason,
              ...(res.staleLock !== undefined ? { staleLock: Boolean(res.staleLock) } : {}),
              ...(typeof res.lockAgeMs === 'number' ? { lockAgeMs: res.lockAgeMs } : {}),
              ...(res.heldByProcess !== undefined
                ? { heldByProcess: Boolean(res.heldByProcess) }
                : {}),
              activeTaskIds: res.activeTaskIds || [],
              ...(res.runState ? { runState: res.runState } : {}),
              error: res.error,
            }
          : res;
      errOut(flags.json ? JSON.stringify(jsonPayload, null, 2) : msg);
      return 1;
    }
    let drainedCount = 0;
    if (
      !flags['no-drain'] &&
      (res.outcome === 'ready_branch' || res.outcome === 'flushed_red' || res.outcome === 'auto_merged')
    ) {
      const drain = await drainBuildQueue({
        ...runnerOpts,
        dispatchConversation: flags['no-dispatch'] ? false : undefined,
      });
      drainedCount = drain.launchedCount;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      const drainNote =
        drainedCount > 0
          ? `\nStarted ${drainedCount} queued build${drainedCount === 1 ? '' : 's'}.`
          : '';
      const mr = res.verification?.mergeReadiness || null;
      const shaNote =
        res.ok && res.autoMerged
          ? `\nAuto-merged into ${res.targetBranch || 'base'}${res.mergeCommit ? ` (${String(res.mergeCommit).slice(0, 7)})` : ''}`
          : res.ok && mr?.headCommit
            ? `\nCommit: ${String(mr.headCommit).slice(0, 7)} (${mr.commitsAhead ?? 1} commit${(mr.commitsAhead ?? 1) === 1 ? '' : 's'} ahead of ${mr.baseBranch || 'base'})`
            : '';
      const cr = res.crossReview || res.verification?.crossReview || null;
      const crNote = cr?.verdict
        ? `\nCross-review: ${cr.verdict} (${cr.authorFamily || '?'} -> ${cr.verifierModel || cr.verifierFamily || '?'}${cr.reviewId ? ` · ${cr.reviewId}` : ''})`
        : '';
      const lockNote = res.clearedStaleLock ? 'Cleared stale git lock · ' : '';
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: res.ok,
                outcome: res.outcome,
                ...(res.clearedStaleLock ? { clearedStaleLock: true } : {}),
                ...(res.autoMerged
                  ? {
                      autoMerged: true,
                      mergeCommit: res.mergeCommit || '',
                      targetBranch: res.targetBranch || '',
                    }
                  : {}),
                ...(res.autoMergeReason ? { autoMergeReason: res.autoMergeReason } : {}),
                ...(cr ? { crossReview: cr } : {}),
                ...(res.reworkRound ? { reworkRound: res.reworkRound } : {}),
                verification: res.verification,
                mergeReadiness: mr,
                drainedCount,
              },
              null,
              2,
            )
          : `${lockNote}${res.outcome}: ${res.verification.reason}${shaNote}${crNote}${drainNote}`,
      );
    }
    return res.ok ? 0 : 1;
  }

  if (command === 'review') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs review <id> [--tier auto|quick|ui|api|cli|lib|recheck] [--parent <reviewId>] [--force] [--clear-lock]');
      return 1;
    }
    const res = await runCrossReviewForProposal(id, {
      ...runnerOpts,
      guardActiveBuilder: true,
      force: Boolean(flags.force),
      ...(flags['clear-lock'] ? { clearStaleLock: true } : {}),
      ...(typeof flags.tier === 'string' && flags.tier.trim() ? { tier: flags.tier.trim() } : {}),
      ...(typeof flags.parent === 'string' && flags.parent.trim() ? { parentReviewId: flags.parent.trim() } : {}),
      ...(flags['no-verify'] ? { verifyAfter: false } : {}),
    });
    if (
      res.code === 'NOT_FOUND' ||
      res.code === 'NO_WORKTREE' ||
      res.code === 'ALREADY_RESOLVED' ||
      res.code === 'BUILDER_ACTIVE'
    ) {
      const msg =
        res.code === 'BUILDER_ACTIVE'
          ? res.reason === 'git_index_locked'
            ? `${res.error} (pass --clear-lock or --force to override)`
            : `${res.error} (pass --force to override)`
          : res.error;
      const jsonPayload =
        res.code === 'BUILDER_ACTIVE'
          ? {
              ok: false,
              code: res.code,
              reason: res.reason,
              ...(res.staleLock !== undefined ? { staleLock: Boolean(res.staleLock) } : {}),
              ...(typeof res.lockAgeMs === 'number' ? { lockAgeMs: res.lockAgeMs } : {}),
              ...(res.heldByProcess !== undefined
                ? { heldByProcess: Boolean(res.heldByProcess) }
                : {}),
              activeTaskIds: res.activeTaskIds || [],
              ...(res.runState ? { runState: res.runState } : {}),
              error: res.error,
            }
          : res;
      errOut(flags.json ? JSON.stringify(jsonPayload, null, 2) : msg);
      return 1;
    }
    let drainedCount = 0;
    if (
      !flags['no-drain'] &&
      (res.outcome === 'ready_branch' || res.outcome === 'flushed_red' || res.outcome === 'auto_merged')
    ) {
      const drain = await drainBuildQueue({
        ...runnerOpts,
        dispatchConversation: flags['no-dispatch'] ? false : undefined,
      });
      drainedCount = drain.launchedCount;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      const cr = res.crossReview || res.verification?.crossReview || null;
      const reportLine = cr?.reviewMd ? `\nReport: ${cr.reviewMd}` : '';
      const lineage = cr
        ? `${cr.authorFamily || '?'} -> ${cr.verifierModel || cr.verifierFamily || '?'} (${cr.verdict || cr.status || 'unknown'}${cr.reviewId ? ` · ${cr.reviewId}` : ''})`
        : res.verification?.reason || res.outcome;
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: Boolean(res.ok),
                outcome: res.outcome,
                crossReview: cr,
                ...(res.verification ? { verification: res.verification } : {}),
                drainedCount,
              },
              null,
              2,
            )
          : `review (${res.outcome}): ${lineage}${reportLine}`,
      );
    }
    return res.ok ? 0 : 1;
  }

  if (command === 'adopt' || command === 'merge') {
    const id = args[0];
    if (!id) {
      errOut(`Missing proposal id. Usage: speculative-cli.mjs ${command} <id>`);
      return 1;
    }
    const res = adoptProposal(id, {
      ...runnerOpts,
      reason: flags.reason || '',
      force: Boolean(flags.force),
      ...(flags['no-merge'] ? { merge: false } : {}),
    });
    if (res.fleetCleanupPromise) {
      await res.fleetCleanupPromise;
    }
    if (!res.ok) {
      const errMsg =
        res.code === 'CROSS_REVIEW_REQUIRED'
          ? `${res.error}\nNext: speculative-cli.mjs review ${id}`
          : res.error;
      errOut(flags.json ? JSON.stringify(res, null, 2) : errMsg);
      return 1;
    }
    let drainedCount = 0;
    if (!flags['no-drain']) {
      const drain = await drainBuildQueue({
        ...runnerOpts,
        dispatchConversation: flags['no-dispatch'] ? false : undefined,
      });
      drainedCount = drain.launchedCount;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      const drainNote =
        drainedCount > 0
          ? `\nStarted ${drainedCount} queued build${drainedCount === 1 ? '' : 's'}.`
          : '';
      const mr = res.mergeReadiness || null;
      const shortSha = res.mergeCommit ? String(res.mergeCommit).slice(0, 7) : '';
      const targetLabel = res.mergedIntoBranch || mr?.baseBranch || 'base branch';
      const mergeMetaLine =
        res.alreadyMerged
          ? `\nStatus: ${mr?.reason || `Already merged into ${targetLabel}`}`
          : res.merged
            ? `\nMerged into ${targetLabel}${shortSha ? ` (${shortSha})` : ''}${res.cleanedWorktree ? ' and removed temporary worktree' : ''}`
            : mr?.clean && mr.headCommit
              ? `\nCommit: ${String(mr.headCommit).slice(0, 7)} (${mr.commitsAhead ?? 1} commit${(mr.commitsAhead ?? 1) === 1 ? '' : 's'} ahead of ${mr.baseBranch || 'base'})`
              : '';
      const mergeCmdLine = res.mergeCommand ? `\nMerge: ${res.mergeCommand}` : '';
      const mergeWarnLine = res.mergeWarning ? `\nWarning: ${res.mergeWarning}` : '';
      const headline =
        res.merged || res.alreadyMerged
          ? `Merged & completed ${res.proposal.id}: ${res.proposal.title}`
          : `Completed ${res.proposal.id}: ${res.proposal.title}`;
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                proposalId: res.proposal.id,
                branch: res.branch,
                worktreePath: res.worktreePath,
                nextCommand: res.nextCommand,
                mergeCommand: res.mergeCommand || '',
                merged: Boolean(res.merged),
                alreadyMerged: Boolean(res.alreadyMerged),
                mergeCommit: res.mergeCommit || '',
                mergedIntoBranch: res.mergedIntoBranch || '',
                mergeMethod: res.mergeMethod || '',
                cleanedWorktree: Boolean(res.cleanedWorktree),
                ...(res.mergeWarning ? { mergeWarning: res.mergeWarning } : {}),
                mergeReadiness: mr,
                drainedCount,
              },
              null,
              2,
            )
          : `${headline}${mergeMetaLine}${mergeCmdLine}${mergeWarnLine}${res.nextCommand ? `\nNext: ${res.nextCommand}` : ''}${drainNote}`,
      );
    }
    return 0;
  }

  if (command === 'discard') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs discard <id>');
      return 1;
    }
    const res = discardProposal(id, { ...runnerOpts, reason: flags.reason || '' });
    if (res.fleetCleanupPromise) {
      await res.fleetCleanupPromise;
    }
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    let drainedCount = 0;
    if (!flags['no-drain']) {
      const drain = await drainBuildQueue({
        ...runnerOpts,
        dispatchConversation: flags['no-dispatch'] ? false : undefined,
      });
      drainedCount = drain.launchedCount;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      const drainNote =
        drainedCount > 0
          ? `\nStarted ${drainedCount} queued build${drainedCount === 1 ? '' : 's'}.`
          : '';
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                proposalId: res.proposal.id,
                cleanedWorktree: res.cleanedWorktree,
                drainedCount,
              },
              null,
              2,
            )
          : `Discarded ${res.proposal.id}${res.cleanedWorktree ? ' (removed isolated worktree)' : ''}.${drainNote}`,
      );
    }
    return 0;
  }

  if (command === 'rate') {
    const id = args[0];
    const rawRating = String(args[1] || '').trim().toLowerCase();
    if (!id || !['up', 'down', 'clear'].includes(rawRating)) {
      errOut('Usage: speculative-cli.mjs rate <id> <up|down|clear> [--note "..."]');
      return 1;
    }
    const ratingVal = rawRating === 'clear' ? null : rawRating;
    const res = rateProposal(id, ratingVal, {
      ...runnerOpts,
      note: typeof flags.note === 'string' ? flags.note : '',
    });
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify({ ok: true, proposalId: res.proposal.id, rating: res.rating }, null, 2)
          : res.rating
            ? `Rated ${res.proposal.id} thumbs ${res.rating}.`
            : `Cleared rating on ${res.proposal.id}.`,
      );
    }
    return 0;
  }

  if (command === 'prefs') {
    const sub = args[0] || 'show';
    const hasSetFlags =
      flags.focus !== undefined ||
      flags.avoid !== undefined ||
      flags['focus-repos'] !== undefined ||
      flags['ignore-repos'] !== undefined ||
      flags.guidance !== undefined ||
      flags.skip === true;

    if (sub === 'show' && !hasSetFlags) {
      const { view } = getView();
      if (!flags.quiet) {
        const p = view.preferences || {};
        out(
          flags.json
            ? JSON.stringify({ preferences: p, catalog: view.preferenceCatalog }, null, 2)
            : [
                `Preferences (${p.configured ? 'configured' : p.dismissedSetup ? 'skipped' : 'not configured'})`,
                `  Focus: ${p.impactFocus?.length ? p.impactFocus.join(', ') : '(all)'}`,
                `  Avoid: ${p.avoidWork?.length ? p.avoidWork.join(', ') : '(none)'}`,
                `  Focus repos: ${p.focusRepos?.length ? p.focusRepos.join(', ') : '(all active)'}`,
                `  Ignore repos: ${p.ignoreRepos?.length ? p.ignoreRepos.join(', ') : '(none)'}`,
                ...(p.customGuidance ? [`  Guidance: ${p.customGuidance}`] : []),
              ].join('\n'),
        );
      }
      return 0;
    }

    if (sub !== 'set' && !hasSetFlags) {
      errOut(`Unknown prefs subcommand "${sub}". Expected: show or set.`);
      return 1;
    }

    const splitCsv = (val) =>
      typeof val === 'string'
        ? val
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];

    const patch = {};
    if (flags.skip) {
      patch.dismissedSetup = true;
    }
    if (flags.focus !== undefined) patch.impactFocus = splitCsv(flags.focus);
    if (flags.avoid !== undefined) patch.avoidWork = splitCsv(flags.avoid);
    if (flags['focus-repos'] !== undefined) patch.focusRepos = splitCsv(flags['focus-repos']);
    if (flags['ignore-repos'] !== undefined) patch.ignoreRepos = splitCsv(flags['ignore-repos']);
    if (flags.guidance !== undefined) patch.customGuidance = String(flags.guidance || '');

    const res = updateSpeculativePreferences(patch, runnerOpts);
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify({ ok: true, preferences: res.preferences }, null, 2)
          : flags.skip && !res.preferences.configured
            ? 'Setup preferences skipped.'
            : `Saved preferences (focus=${res.preferences.impactFocus.join(',') || 'all'}, avoid=${res.preferences.avoidWork.join(',') || 'none'}).`,
      );
    }
    return 0;
  }

  if (command === 'memory') {
    const sub = args[0] || 'list';
    if (sub === 'list') {
      const { view } = getView();
      const mem = view.tasteMemory || {};
      if (!flags.quiet) {
        if (flags.json) {
          out(JSON.stringify(mem, null, 2));
        } else {
          const lines = [
            `Taste Memory (${mem.rules?.length ?? 0}/${mem.maxRules ?? 8} rules, ${mem.signalsSinceDistill ?? 0}/${mem.autoDistillEvery ?? 5} signals to auto-refresh)`,
          ];
          if (!mem.rules?.length) {
            lines.push('  (no learned rules yet — rate proposals or run "memory distill" / "memory add")');
          } else {
            for (const r of mem.rules) {
              const tags = [r.kind, r.repo, r.pinned ? 'pinned' : 'auto'].filter(Boolean).join(', ');
              lines.push(`  ${r.id}  [${tags}]  ${r.text}`);
            }
          }
          out(lines.join('\n'));
        }
      }
      return 0;
    }
    if (sub === 'distill') {
      const res = await refreshTasteMemory(runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, rules: res.rules, usage: res.usage }, null, 2)
            : `Refreshed taste memory (${res.rules.length} rules).`,
        );
      }
      return 0;
    }
    if (sub === 'add') {
      const text = args.slice(1).join(' ').trim();
      if (!text) {
        errOut('Usage: speculative-cli.mjs memory add "<rule text>" [--kind prefer|avoid] [--repo <name>]');
        return 1;
      }
      const res = addMemoryRule(
        {
          text,
          kind: flags.kind === 'avoid' ? 'avoid' : 'prefer',
          repo: typeof flags.repo === 'string' ? flags.repo : '',
          pinned: true,
        },
        runnerOpts,
      );
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, rule: res.rule }, null, 2)
            : `Added pinned rule ${res.rule.id}: ${res.rule.text}`,
        );
      }
      return 0;
    }
    if (sub === 'pin' || sub === 'unpin') {
      const id = args[1];
      if (!id) {
        errOut(`Usage: speculative-cli.mjs memory ${sub} <ruleId>`);
        return 1;
      }
      const res = pinMemoryRule(id, sub === 'pin', runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, rule: res.rule }, null, 2)
            : `${res.rule.pinned ? 'Pinned' : 'Unpinned'} rule ${res.rule.id}.`,
        );
      }
      return 0;
    }
    if (sub === 'forget') {
      const id = args[1];
      if (!id) {
        errOut('Usage: speculative-cli.mjs memory forget <ruleId>');
        return 1;
      }
      const res = forgetMemoryRule(id, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, removedId: id }, null, 2)
            : `Forgot taste memory rule ${id}.`,
        );
      }
      return 0;
    }
    errOut(`Unknown memory subcommand "${sub}". Expected: list, distill, add, pin, unpin, or forget.`);
    return 1;
  }

  if (command === 'projects') {
    const sub = args[0] || 'list';
    if (sub === 'list') {
      const { view } = getView();
      const b = view.backlog || {};
      const repos = b.registeredRepos || [];
      if (!flags.quiet) {
        if (flags.json) {
          out(JSON.stringify(b, null, 2));
        } else {
          const lines = [
            `Watched Projects (${repos.length}, ${b.readyTotal ?? 0} ready, ${b.blockedTotal ?? 0} blocked)`,
          ];
          if (repos.length === 0) {
            lines.push('  (none yet — run "projects discover" or "projects add ~/Github/<repo>")');
          } else {
            for (const r of repos) {
              const c = r.counts || {};
              const statusTag = r.ignored ? ' [ignored]' : '';
              lines.push(
                `  ${r.repoName}${statusTag}  (${c.ready ?? 0} ready, ${c.blocked ?? 0} blocked, ${c.done ?? 0} done)  ${r.repoPath}`,
              );
            }
          }
          out(lines.join('\n'));
        }
      }
      return 0;
    }
    if (sub === 'discover') {
      const repos = discoverBacklogRepos({
        ...runnerOpts,
        ...(flags.root ? { scanRoots: [String(flags.root)] } : {}),
      });
      if (!flags.quiet) {
        if (flags.json) {
          out(JSON.stringify({ repos }, null, 2));
        } else {
          const lines = [`Discovered Local Git Repos (${repos.length})`];
          for (const r of repos) {
            const tags = [
              r.registered ? 'watched' : '',
              r.ignored ? 'ignored' : '',
              r.hasPlanningDocs ? 'has-docs' : '',
            ].filter(Boolean);
            lines.push(`  ${r.repoName}${tags.length ? ` [${tags.join(', ')}]` : ''}  ${r.repoPath}`);
          }
          out(lines.join('\n'));
        }
      }
      return 0;
    }
    if (sub === 'add' || sub === 'register') {
      const repoPath = args[1];
      if (!repoPath) {
        errOut('Usage: speculative-cli.mjs projects add <repoPath>');
        return 1;
      }
      const res = registerBacklogRepo(repoPath, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, repo: res.repo, alreadyRegistered: res.alreadyRegistered }, null, 2)
            : `Watching project ${res.repo.name} (${res.repo.path}).`,
        );
      }
      return 0;
    }
    if (sub === 'remove' || sub === 'unregister') {
      const target = args[1];
      if (!target) {
        errOut('Usage: speculative-cli.mjs projects remove <repoPath|repoName>');
        return 1;
      }
      const res = unregisterBacklogRepo(target, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, removed: res.removed }, null, 2)
            : `Removed watched project ${res.removed.name}.`,
        );
      }
      return 0;
    }
    if (sub === 'sync') {
      const target = args[1];
      const force = Boolean(flags.force);
      if (target) {
        const res = await syncRepoBacklog(target, { ...runnerOpts, force });
        if (!res.ok) {
          errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
          return 1;
        }
        if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
        if (!flags.quiet) {
          out(
            flags.json
              ? JSON.stringify({ ok: true, cached: res.cached, repo: res.repo, items: res.items, usage: res.usage }, null, 2)
              : `Synced ${res.repo.name} (${res.items.length} items${res.cached ? ', cached' : ''}).`,
          );
        }
        return 0;
      }
      const config = loadConfig({ userConfigPath });
      const repos = config.backlog?.registeredRepos || [];
      if (repos.length === 0) {
        errOut('No watched projects registered. Run "projects add <repoPath>" first.');
        return 1;
      }
      const results = [];
      for (const r of repos) {
        const res = await syncRepoBacklog(r.path, { ...runnerOpts, force });
        results.push({ repo: r.name, ok: res.ok, cached: Boolean(res.cached), count: res.items?.length ?? 0, error: res.error || '' });
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: results.every((r) => r.ok), results }, null, 2)
            : results
                .map((r) => (r.ok ? `Synced ${r.repo} (${r.count} items${r.cached ? ', cached' : ''})` : `Failed ${r.repo}: ${r.error}`))
                .join('\n'),
        );
      }
      return results.every((r) => r.ok) ? 0 : 1;
    }
    errOut(`Unknown projects subcommand "${sub}". Expected: list, discover, add, remove, or sync.`);
    return 1;
  }

  if (command === 'backlog') {
    const sub = args[0] || 'list';
    if (sub === 'list') {
      const filterRepo = (args[1] || '').trim().toLowerCase();
      const { view } = getView();
      const repos = (view.backlog?.registeredRepos || []).filter(
        (r) => !filterRepo || r.repoName.toLowerCase() === filterRepo || r.repoPath.toLowerCase() === filterRepo,
      );
      if (!flags.quiet) {
        if (flags.json) {
          out(JSON.stringify({ repos }, null, 2));
        } else if (repos.length === 0) {
          out('No matching watched projects. Run "projects add <repoPath>" first.');
        } else {
          const lines = [];
          for (const r of repos) {
            lines.push(`${r.repoName} (${r.counts.ready} ready, ${r.counts.blocked} blocked, ${r.counts.done} done)`);
            if (r.items.length === 0) {
              lines.push('  (no items yet — run "projects sync" or "backlog add")');
            }
            for (const item of r.items) {
              if (item.effectiveStatus === 'dismissed') continue;
              const depStr =
                item.blockedBy?.length > 0
                  ? `  [waiting on: ${item.blockedBy.map((d) => d.key).join(', ')}]`
                  : item.unblocksCount > 0
                    ? `  [unblocks ${item.unblocksCount}]`
                    : '';
              lines.push(
                `  ${item.id}  [${item.effectiveStatus.toUpperCase()} P${item.priority}${item.pinned ? ' pinned' : ''}]  ${item.key}: ${item.title}${depStr}`,
              );
              if (item.technicalNotes) {
                const cleanNote = String(item.technicalNotes).replace(/^what'?s new:\s*/i, '').trim();
                lines.push(`    What's new: ${cleanNote}`);
              }
            }
          }
          out(lines.join('\n'));
        }
      }
      return 0;
    }
    if (sub === 'add') {
      const repo = args[1];
      const title = args.slice(2).join(' ').trim();
      if (!repo || !title) {
        errOut(
          'Usage: speculative-cli.mjs backlog add <repo> "<title>" [--write-repo manifest|markdown|both|local] [--markdown-file docs/BACKLOG.md] [--why "..."] [--what "a;b"] [--step "s1;s2"] [--verify "..."] [--save-spec] [--files f1,f2] [--depends k1,k2] [--priority 1|2|3] [--summary "..."] [--notes "..."] [--local]',
        );
        return 1;
      }
      const deps =
        typeof flags.depends === 'string' && flags.depends.trim()
          ? flags.depends.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
      const files =
        typeof flags.files === 'string' && flags.files.trim()
          ? flags.files.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
      const technicalNotes =
        typeof flags['technical-notes'] === 'string'
          ? flags['technical-notes']
          : typeof flags.notes === 'string'
            ? flags.notes
            : '';
      const writeToRepo = flags.local
        ? 'local'
        : typeof flags['write-repo'] === 'string'
          ? flags['write-repo']
          : typeof flags.target === 'string'
            ? flags.target
            : 'manifest';
      const markdownFile =
        typeof flags['markdown-file'] === 'string'
          ? flags['markdown-file']
          : typeof flags.markdown === 'string'
            ? flags.markdown
            : '';
      const splitPipeOrSemi = (raw) =>
        typeof raw === 'string' && raw.trim()
          ? raw
              .split(/\s*[;|]\s*/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const why = typeof flags.why === 'string' ? flags.why.trim() : '';
      const whatItDoes = splitPipeOrSemi(flags.what || flags['what-it-does']);
      const checklist = splitPipeOrSemi(flags.step || flags.steps || flags.checklist);
      const verification = splitPipeOrSemi(flags.verify || flags.verification);
      const saveSpec = Boolean(flags['save-spec']);
      const res = addBacklogItem(
        repo,
        {
          title,
          summary: typeof flags.summary === 'string' ? flags.summary : why,
          ...(why ? { why } : {}),
          ...(whatItDoes.length > 0 ? { whatItDoes } : {}),
          ...(checklist.length > 0 ? { checklist } : {}),
          ...(verification.length > 0 ? { verification } : {}),
          ...(typeof flags.kind === 'string' && flags.kind.trim() ? { kind: flags.kind.trim() } : {}),
          ...(technicalNotes ? { technicalNotes } : {}),
          ...(files.length > 0 ? { files } : {}),
          dependsOn: deps,
          priority: flags.priority !== undefined ? Number(flags.priority) : 2,
          pinned: true,
          writeToRepo,
          ...(markdownFile ? { markdownFile } : {}),
          saveSpec,
        },
        {
          ...runnerOpts,
          saveSpec,
          allowDirty: Boolean(flags['allow-dirty']),
          writeFeaturesIndex: !flags['no-features'],
          writeBacklog: !flags['no-backlog'],
        },
      );
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        if (flags.json) {
          out(
            JSON.stringify(
              {
                ok: true,
                repo: res.repo,
                item: res.item,
                updated: Boolean(res.updated),
                writeToRepo: res.writeToRepo,
                repoWrites: res.repoWrites || [],
                ...(res.specWrite ? { specWrite: res.specWrite } : {}),
              },
              null,
              2,
            ),
          );
        } else {
          const verb = res.updated ? 'Updated' : 'Added';
          const written = (res.repoWrites || []).map((w) =>
            w.kind === 'markdown' && w.line ? `${w.relPath}:${w.line}` : w.relPath,
          );
          const ignored = (res.repoWrites || []).filter((w) => w.ignored).map((w) => w.relPath);
          const writeNote = written.length > 0
            ? ` Saved to ${written.join(' + ')} (commit to share across agents & machines).`
            : ' Saved locally on this machine.';
          const ignoreWarn = ignored.length > 0
            ? ` Warning: ${ignored.join(', ')} is ignored by git — unignore to share via git.`
            : '';
          out(`${verb} backlog item ${res.item.id} (${res.item.key}) in ${res.repo.name}.${writeNote}${ignoreWarn}`);
        }
      }
      return 0;
    }
    if (sub === 'done' || sub === 'todo' || sub === 'in_progress') {
      const repo = args[1];
      const id = args[2];
      if (!repo || !id) {
        errOut(`Usage: speculative-cli.mjs backlog ${sub} <repo> <itemId|key>`);
        return 1;
      }
      const res = updateBacklogItem(repo, id, { status: sub }, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, item: res.item }, null, 2)
            : `Marked ${res.item.key} (${res.item.id}) as ${res.item.status} in ${res.repo.name}.`,
        );
      }
      return 0;
    }
    if (sub === 'remove') {
      const repo = args[1];
      const id = args[2];
      if (!repo || !id) {
        errOut('Usage: speculative-cli.mjs backlog remove <repo> <itemId|key>');
        return 1;
      }
      const res = removeBacklogItem(repo, id, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, removed: res.removed }, null, 2)
            : `Removed backlog item ${res.removed.key} from ${res.repo.name}.`,
        );
      }
      return 0;
    }
    errOut(`Unknown backlog subcommand "${sub}". Expected: list, add, done, todo, in_progress, or remove.`);
    return 1;
  }

  if (command === 'work-graph' || command === 'workgraph') {
    const sub = (args[0] || 'list').toLowerCase();
    const config = loadConfig({ userConfigPath });
    const state = readState(statePath);
    if (sub === 'list') {
      const wg = buildFederatedWorkGraph({ state, config, maxNodes: Infinity });
      let nodes = wg.nodes || [];
      if (flags.repo) {
        const rf = String(flags.repo).trim().toLowerCase();
        nodes = nodes.filter(
          (n) => String(n.repoName || '').toLowerCase() === rf || String(n.repoPath || '').toLowerCase() === rf,
        );
      }
      if (flags.source && String(flags.source).toLowerCase() !== 'all') {
        const sf = String(flags.source).trim().toLowerCase();
        nodes = nodes.filter((n) => {
          const kinds = Array.isArray(n.sourceKinds) ? n.sourceKinds : [];
          if (sf === 'ast_intent') return kinds.includes('ast') || kinds.includes('intent');
          if (sf === 'backlog') return kinds.includes('backlog') || kinds.includes('manifest');
          return kinds.includes(sf);
        });
      }
      if (flags.json) {
        out(JSON.stringify({ ok: true, ...wg, nodes }, null, 2));
      } else if (nodes.length === 0) {
        out('No open federated work items found across watched/active repositories.');
      } else {
        out(
          `Federated Backlog (${nodes.length} open/tracked · ${wg.counts.closed} closed across ${wg.repos.length} repo${wg.repos.length === 1 ? '' : 's'}):`,
        );
        for (const n of nodes) {
          const srcs = (n.sourceKinds || []).join('+');
          const statusTag = n.status === 'in_inbox' ? `[in inbox: ${n.linkedProposal?.status || 'proposed'}]` : `[${n.status}]`;
          out(`  ${n.id}  P${n.priority}  ${statusTag}  (${n.repoName} · ${srcs})  ${n.title}`);
        }
      }
      return 0;
    }
    if (sub === 'add') {
      const repo = args[1] || flags.repo || process.cwd();
      const title = (args[1] ? args.slice(2).join(' ') : '').trim();
      if (!repo || !title) {
        errOut(
          'Usage: speculative-cli.mjs work-graph add <repo> "<title>" [--write-repo manifest|markdown|both|local] [--markdown-file docs/BACKLOG.md] [--files f1,f2] [--depends k1,k2] [--priority 1|2|3] [--summary "..."] [--notes "..."] [--local]',
        );
        return 1;
      }
      const deps =
        typeof flags.depends === 'string' && flags.depends.trim()
          ? flags.depends.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
      const files =
        typeof flags.files === 'string' && flags.files.trim()
          ? flags.files.split(',').map((s) => s.trim()).filter(Boolean)
          : [];
      const technicalNotes =
        typeof flags['technical-notes'] === 'string'
          ? flags['technical-notes']
          : typeof flags.notes === 'string'
            ? flags.notes
            : '';
      const writeToRepo = flags.local
        ? 'local'
        : typeof flags['write-repo'] === 'string'
          ? flags['write-repo']
          : typeof flags.target === 'string'
            ? flags.target
            : 'manifest';
      const markdownFile =
        typeof flags['markdown-file'] === 'string'
          ? flags['markdown-file']
          : typeof flags.markdown === 'string'
            ? flags.markdown
            : '';
      const res = await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () =>
          addBacklogItem(
            repo,
            {
              title,
              summary: typeof flags.summary === 'string' ? flags.summary : '',
              ...(technicalNotes ? { technicalNotes } : {}),
              ...(files.length > 0 ? { files } : {}),
              dependsOn: deps,
              priority: flags.priority !== undefined ? Number(flags.priority) : 2,
              pinned: true,
              writeToRepo,
              ...(markdownFile ? { markdownFile } : {}),
              autoWatch: true,
            },
            runnerOpts,
          ),
        ),
      );
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (!flags.quiet) {
        if (flags.json) {
          out(
            JSON.stringify(
              {
                ok: true,
                repo: res.repo,
                item: res.item,
                updated: Boolean(res.updated),
                autoWatched: Boolean(res.autoWatched),
                writeToRepo: res.writeToRepo,
                repoWrites: res.repoWrites || [],
              },
              null,
              2,
            ),
          );
        } else {
          const verb = res.updated ? 'Updated' : 'Added';
          const written = (res.repoWrites || []).map((w) =>
            w.kind === 'markdown' && w.line ? `${w.relPath}:${w.line}` : w.relPath,
          );
          const ignored = (res.repoWrites || []).filter((w) => w.ignored).map((w) => w.relPath);
          const writeNote = written.length > 0
            ? ` Saved to ${written.join(' + ')} (commit to share across agents & machines).`
            : ' Saved locally on this machine.';
          const ignoreWarn = ignored.length > 0
            ? ` Warning: ${ignored.join(', ')} is ignored by git — unignore to share via git.`
            : '';
          out(`${verb} backlog item ${res.item.id} (${res.item.key}) in ${res.repo.name}.${writeNote}${ignoreWarn}`);
        }
      }
      return 0;
    }
    if (sub === 'promote') {
      const nodeId = args[1];
      if (!nodeId) {
        errOut('Missing nodeId. Usage: speculative-cli.mjs work-graph promote <nodeId> [--build]');
        return 1;
      }
      const res = await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const latestState = readState(statePath);
          const p = promoteWorkNodeToProposalInState({ state: latestState, config, nodeId });
          if (p.ok && !p.deduplicated) writeState(p.state, statePath);
          return p;
        }),
      );
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      let buildInfo = null;
      if (flags.build) {
        buildInfo = await launchSpeculativeBuild(res.proposal.id, {
          ...runnerOpts,
          force: true,
          enqueueIfBusy: true,
          queuePriority: 'manual',
        });
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (flags.json) {
        out(
          JSON.stringify(
            {
              ok: true,
              deduplicated: Boolean(res.deduplicated),
              proposalId: res.proposal.id,
              ...(buildInfo ? { branch: buildInfo.branch || '', queued: Boolean(buildInfo.queued) } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        out(
          `${res.deduplicated ? 'Already in Inbox' : 'Promoted to Inbox'}: ${res.proposal.id} (${res.proposal.title})${buildInfo?.branch ? ` -> ${buildInfo.branch}` : ''}`,
        );
      }
      return 0;
    }
    if (sub === 'close') {
      const nodeId = args[1];
      if (!nodeId) {
        errOut('Missing nodeId. Usage: speculative-cli.mjs work-graph close <nodeId> [--reason "..."] [--no-markdown]');
        return 1;
      }
      const res = await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const latestState = readState(statePath);
          const c = closeWorkNodeInState({
            state: latestState,
            config,
            nodeId,
            reason: flags.reason || '',
            writeBackMarkdown: !flags['no-markdown'],
          });
          if (c.ok) writeState(c.state, statePath);
          return c;
        }),
      );
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (flags.json) {
        out(
          JSON.stringify(
            {
              ok: true,
              nodeId,
              markdownCheckedOff: res.markdownCheckedOff,
              manifestUpdated: res.manifestUpdated || [],
              skippedDirtyFiles: res.skippedDirtyFiles,
              backlogMarkedDoneCount: res.backlogMarkedDoneCount,
            },
            null,
            2,
          ),
        );
      } else {
        const mdNote = res.markdownCheckedOff.length
          ? ` · checked off ${res.markdownCheckedOff.length} markdown line(s)`
          : '';
        const mfNote = res.manifestUpdated?.length
          ? ` · updated ${res.manifestUpdated.map((m) => m.relPath).join(', ')}`
          : '';
        const dirtyNote = res.skippedDirtyFiles?.length
          ? ` · skipped dirty repo file(s): ${res.skippedDirtyFiles.join(', ')}`
          : '';
        out(`Closed ${nodeId} (${res.node.title})${mdNote}${mfNote}${dirtyNote}.`);
      }
      return 0;
    }
    if (sub === 'reopen') {
      const nodeId = args[1];
      if (!nodeId) {
        errOut('Missing nodeId. Usage: speculative-cli.mjs work-graph reopen <nodeId>');
        return 1;
      }
      const res = await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const latestState = readState(statePath);
          const r = reopenWorkNodeInState({
            state: latestState,
            nodeId,
            writeBackMarkdown: !flags['no-markdown'],
          });
          if (r.ok) writeState(r.state, statePath);
          return r;
        }),
      );
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (flags.json) {
        out(
          JSON.stringify(
            {
              ok: true,
              nodeId,
              markdownReopened: res.markdownReopened,
              manifestReopened: res.manifestReopened || [],
            },
            null,
            2,
          ),
        );
      } else {
        const extra = [];
        if (res.markdownReopened?.length) extra.push(`unchecked ${res.markdownReopened.length} markdown line(s)`);
        if (res.manifestReopened?.length) extra.push(`reopened in ${res.manifestReopened.map((m) => m.relPath).join(', ')}`);
        out(`Reopened ${nodeId} (${res.reopened.title})${extra.length ? ` · ${extra.join(' · ')}` : ''}.`);
      }
      return 0;
    }
    if (sub === 'reconcile') {
      const repoPaths = flags.repo ? [path.resolve(String(flags.repo))] : [];
      const res = await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const latestState = readState(statePath);
          const rec = reconcileFederatedClosure({
            state: latestState,
            config,
            repoPaths,
            writeBackMarkdown: flags['no-markdown'] ? false : undefined,
          });
          writeState(rec.state, statePath);
          return rec;
        }),
      );
      if (io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (flags.json) {
        out(
          JSON.stringify(
            {
              ok: true,
              changed: res.changed,
              closedCount: res.closedCount,
              markdownUpdatedCount: res.markdownUpdatedCount,
              backlogMarkedDoneCount: res.backlogMarkedDoneCount,
              staleProposalsCount: res.staleProposalsCount,
              skippedDirtyFiles: res.skippedDirtyFiles,
              summary: res.summary,
            },
            null,
            2,
          ),
        );
      } else {
        out(res.summary);
      }
      return 0;
    }
    errOut(`Unknown work-graph subcommand "${sub}". Expected: list, add, promote, close, reopen, or reconcile.`);
    return 1;
  }

  if (command === 'schedule') {
    const sub = String(args[0] || 'show').trim().toLowerCase();
    const config = loadConfig({ userConfigPath });
    if (sub === 'show' || sub === 'list') {
      const state = readState(statePath);
      const monitor = buildMonitorSnapshot({ state, config, includeAstFootprints: true });
      const wg = buildFederatedWorkGraph({ state, config });
      const schedule = buildDagSchedule({ state, config, monitor, workGraph: wg });
      const repoFilter = String(flags.repo || '').trim().toLowerCase();
      const filteredWaves = repoFilter
        ? (schedule.waves || [])
            .map((w) => ({
              ...w,
              items: (w.items || []).filter(
                (it) =>
                  String(it.repoName || '').toLowerCase() === repoFilter ||
                  String(it.repoPath || '').toLowerCase() === repoFilter,
              ),
            }))
            .filter((w) => w.items.length > 0)
        : schedule.waves;
      const outSchedule = { ...schedule, waves: filteredWaves };
      if (flags.json) {
        out(JSON.stringify({ ok: true, scheduler: outSchedule, ...outSchedule }, null, 2));
      } else {
        const s = outSchedule.summary;
        out(
          `Execution Schedule: ${s.waveCount} wave${s.waveCount === 1 ? '' : 's'} · Wave 1 safe: ${s.wave1Count} (${s.wave1LaunchableCount} launchable now, ${outSchedule.slotsAvailable}/${outSchedule.maxConcurrentBuilds} slots free) · blocked: ${s.blockedCount} · held: ${s.heldCount}`,
        );
        for (const w of outSchedule.waves) {
          out(`\n${w.label} (${w.items.length} item${w.items.length === 1 ? '' : 's'}):`);
          for (const it of w.items) {
            const target = it.executorRoute?.target === 'fleet' ? 'fleet' : 'local';
            const waits = it.waitReasons?.length ? ` · ${it.waitReasons.join('; ')}` : '';
            out(
              `  - [${it.kind === 'proposal' ? it.proposalId : it.workNodeId}] ${it.repoName} · ${it.ideaSize} · ${target} · ${it.title}${waits}`,
            );
          }
        }
        if (outSchedule.blocked.length > 0) {
          out(`\nBlocked (${outSchedule.blocked.length}):`);
          for (const b of outSchedule.blocked) {
            out(`  - ${b.title} (${(b.waitReasons || []).join('; ')})`);
          }
        }
      }
      return 0;
    }
    if (sub === 'launch-wave' || sub === 'launch' || sub === 'run') {
      const maxItems = flags.max ? Number(flags.max) : undefined;
      const res = await launchExecutionWave({
        ...runnerOpts,
        maxItems: Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : undefined,
        repo: flags.repo || '',
        includeWorkNodes: !flags['no-work-nodes'],
        enqueueOverflow: Boolean(flags['enqueue-overflow']),
        dryRun: Boolean(flags['dry-run']),
        dispatchConversation: flags['no-dispatch'] ? false : undefined,
      });
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error || 'Failed to launch wave.');
        return 1;
      }
      if (!flags['dry-run'] && io.notify !== false) await notifyDaemonBestEffort(config.port);
      if (flags.json) {
        out(
          JSON.stringify(
            {
              ok: true,
              dryRun: Boolean(res.dryRun),
              planned: res.planned || [],
              launchedCount: res.launchedCount,
              queuedCount: res.queuedCount,
              launched: res.launched,
              queued: res.queued,
              skipped: res.skipped,
              reason: res.reason || '',
            },
            null,
            2,
          ),
        );
      } else if (res.dryRun) {
        out(`Dry run: ${res.planned.length} Wave 1 item${res.planned.length === 1 ? '' : 's'} would launch.`);
        for (const it of res.planned) {
          out(`  - ${it.repoName} · ${it.executorRoute?.target || 'local'} · ${it.title}`);
        }
      } else if (res.launchedCount === 0 && res.queuedCount === 0) {
        out(res.reason || 'No Wave 1 items launched.');
      } else {
        out(
          `Launched ${res.launchedCount} parallel build${res.launchedCount === 1 ? '' : 's'}${res.queuedCount ? ` and queued ${res.queuedCount}` : ''}.`,
        );
        for (const l of res.launched) {
          out(`  - ${l.proposalId} (${l.executor}) -> ${l.branch || l.worktreePath}`);
        }
      }
      return 0;
    }
    errOut(`Unknown schedule subcommand "${sub}". Expected: show or launch-wave.`);
    return 1;
  }

  if (command === 'executor-pin') {
    const id = args[0];
    const pref = args[1];
    if (!id || !pref) {
      errOut('Usage: speculative-cli.mjs executor-pin <proposalId> <auto|local|fleet>');
      return 1;
    }
    const res = await setProposalExecutorPreference(id, pref, runnerOpts);
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (flags.json) {
      out(JSON.stringify({ ok: true, proposalId: id, executorPreference: res.executorPreference }, null, 2));
    } else {
      out(`Pinned ${id} executor preference to "${res.executorPreference}".`);
    }
    return 0;
  }

  if (command === 'takeover') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs takeover <proposalId>');
      return 1;
    }
    const state = readState(statePath);
    const proposal = (state.proposals || []).find((p) => p && p.id === id);
    if (!proposal) {
      errOut(flags.json ? JSON.stringify({ ok: false, error: `Proposal "${id}" not found.` }) : `Proposal "${id}" not found.`);
      return 1;
    }
    const brief = buildTakeoverBrief({ proposal });
    if (flags.json) {
      out(
        JSON.stringify(
          {
            ok: true,
            proposalId: id,
            worktreePath: proposal.build?.worktreePath || '',
            branch: proposal.build?.branch || proposal.branchContext || '',
            takeoverBrief: brief,
          },
          null,
          2,
        ),
      );
    } else {
      out(brief.prompt);
      if (brief.handoffCommand) out(`\nShell handoff: ${brief.handoffCommand}`);
    }
    return 0;
  }

  if (command === 'merge-train') {
    const sub = String(args[0] || 'show').trim().toLowerCase();
    if (sub === 'show' || sub === 'list' || sub === 'status') {
      const config = loadConfig({ userConfigPath });
      const state = readState(statePath);
      const train = buildMergeTrainSnapshot({
        state,
        config,
        repo: flags.repo || '',
        astFootprintImpl: io.astFootprintImpl,
        readAuditImpl: io.readAuditImpl,
      });
      if (flags.json) {
        out(JSON.stringify({ ok: true, mergeTrain: train, ...train }, null, 2));
      } else {
        out(
          `Merge train: ${train.totalReady} ready · ${train.cleanCount} clean · ${train.needsHealCount + train.staleChecksCount} need rebase/re-check · ${train.needsAuditCount} need audit · ${train.conflictedCount} conflicted`,
        );
        if (train.availabilityReason) out(`  ${train.availabilityReason}`);
        for (const it of train.items) {
          const auditStr = it.audit?.available
            ? ` · audit:${it.audit.stale ? 'stale' : it.audit.verdict}`
            : it.auditGateRequired
              ? ' · audit:required'
              : '';
          out(
            `  #${it.order} [${it.status}] ${it.repoName}/${it.baseBranch} · ${it.branch || it.proposalId} · ${it.title}${auditStr}`,
          );
          if (it.statusReason) out(`      ${it.statusReason}`);
        }
      }
      return 0;
    }

    if (sub === 'heal') {
      const id = args[1];
      if (!id) {
        errOut('Missing proposal id. Usage: speculative-cli.mjs merge-train heal <proposalId> [--force]');
        return 1;
      }
      const res = await healReadyBranch(id, {
        ...runnerOpts,
        force: Boolean(flags.force),
        testCommand: flags['test-cmd'],
      });
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error || 'Heal failed.');
        return 1;
      }
      if (flags.json) {
        out(
          JSON.stringify(
            {
              ok: true,
              proposalId: id,
              healed: Boolean(res.healed),
              rebased: Boolean(res.rebased),
              alreadyUpToDate: Boolean(res.alreadyUpToDate),
              alreadyMerged: Boolean(res.alreadyMerged),
              headCommit: res.headCommit || '',
              baseCommit: res.baseCommit || '',
            },
            null,
            2,
          ),
        );
      } else if (res.alreadyUpToDate) {
        out(`Proposal ${id} is already up to date with base (${(res.baseCommit || '').slice(0, 7)}).`);
      } else if (res.alreadyMerged) {
        out(`Proposal ${id} is already merged into base.`);
      } else {
        out(
          `Healed ${id}: ${res.rebased ? `rebased onto ${(res.baseCommit || '').slice(0, 7)} and ` : ''}re-verified (${(res.headCommit || '').slice(0, 7)}).`,
        );
      }
      return 0;
    }

    if (sub === 'run') {
      const maxMerges = flags.max ? Number(flags.max) : undefined;
      const autoHeal = flags['no-heal'] ? false : undefined;
      const res = await runMergeTrain({
        ...runnerOpts,
        repo: flags.repo || '',
        maxMerges,
        ...(autoHeal !== undefined ? { autoHeal } : {}),
        dryRun: Boolean(flags['dry-run']),
        testCommand: flags['test-cmd'],
        astFootprintImpl: io.astFootprintImpl,
        readAuditImpl: io.readAuditImpl,
      });
      if (!flags['dry-run'] && io.notify !== false) {
        await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      }
      if (flags.json) {
        out(
          JSON.stringify(
            {
              ok: res.ok,
              dryRun: Boolean(res.dryRun),
              planned: res.planned || [],
              mergedCount: res.mergedCount || 0,
              healedCount: res.healedCount || 0,
              skippedCount: res.skippedCount || 0,
              failedCount: res.failedCount || 0,
              merged: res.merged || [],
              healed: res.healed || [],
              skipped: res.skipped || [],
              failed: res.failed || [],
              reason: res.reason || '',
            },
            null,
            2,
          ),
        );
      } else if (res.dryRun) {
        out(`Dry run: ${res.planned.length} branch${res.planned.length === 1 ? '' : 'es'} would merge.`);
        for (const p of res.planned) {
          out(`  #${p.order} ${p.repoName}/${p.baseBranch} · ${p.title}${p.willHeal ? ' (auto-heal)' : ''}`);
        }
        if (res.reason) out(`  ${res.reason}`);
      } else {
        out(
          `Merge train complete: ${res.mergedCount} merged · ${res.healedCount} auto-healed · ${res.skippedCount} skipped · ${res.failedCount} failed.`,
        );
        for (const m of res.merged || []) {
          out(`  ✓ ${m.repoName}/${m.mergedIntoBranch} <- ${m.branch} (${(m.mergeCommit || '').slice(0, 7)})`);
        }
        for (const f of res.failed || []) {
          out(`  ✗ ${f.repoName} · ${f.proposalId}: ${f.error}`);
        }
      }
      return res.ok ? 0 : 1;
    }

    errOut(`Unknown merge-train subcommand "${sub}". Expected: show, run, or heal.`);
    return 1;
  }

  if (command === 'audit') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs audit <proposalId> [--tier ui|api|cli|lib] [--force]');
      return 1;
    }
    const res = await runProposalCrossAudit(id, {
      ...runnerOpts,
      tier: flags.tier,
      force: Boolean(flags.force),
      auditExecImpl: io.auditExecImpl,
      allowLiveAudit: io.allowLiveAudit,
      crossReviewScript: io.crossReviewScript,
    });
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!res.ok && !res.audit) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error || 'Audit failed.');
      return 1;
    }
    if (flags.json) {
      out(JSON.stringify({ ok: res.ok, reused: Boolean(res.reused), proposalId: id, audit: res.audit }, null, 2));
    } else {
      const a = res.audit || {};
      out(
        `Audit ${res.reused ? '(reused fresh) ' : ''}for ${id}: ${a.verdict || a.status}${a.reviewId ? ` (${a.reviewId})` : ''}${a.verifier ? ` by ${a.verifier}` : ''}.`,
      );
    }
    return res.ok ? 0 : 1;
  }

  const resolveMonitorForCli = async (state, config) => {
    const canQueryLiveDaemon =
      io.fetchMonitor !== false &&
      !env.NODE_TEST_CONTEXT &&
      !flags.state &&
      !flags.config &&
      !env.SPECULATIVE_DEV_STATE_PATH;
    if (canQueryLiveDaemon) {
      const liveMon = await fetchDaemonMonitorBestEffort(config.port || 4778);
      if (liveMon && Array.isArray(liveMon.streams)) return liveMon;
    }
    return buildMonitorSnapshot({
      state,
      config,
      pulses: Array.isArray(io.pulses) ? io.pulses : [],
      lsConversations: Array.isArray(io.lsConversations) ? io.lsConversations : [],
      fleetJobs: Array.isArray(io.fleetJobs) ? io.fleetJobs : [],
      includeDirtyGit: io.includeDirtyGit !== false,
    });
  };

  if (command === 'monitor') {
    const config = loadConfig({ userConfigPath });
    const state = readState(statePath);
    const monitor = await resolveMonitorForCli(state, config);
    const repoFilter = String(flags.repo || '').trim().toLowerCase();
    const repoFilterBase = repoFilter ? path.basename(repoFilter).toLowerCase() : '';
    const matchRepo = (s) => {
      if (!repoFilter) return true;
      const rn = String(s?.repoName || '').toLowerCase();
      const rp = String(s?.repoPath || '').toLowerCase();
      const base = rp ? path.basename(rp).toLowerCase() : '';
      return (
        rn === repoFilter ||
        (repoFilterBase && rn === repoFilterBase) ||
        base === repoFilter ||
        (repoFilterBase && base === repoFilterBase) ||
        rp === repoFilter
      );
    };
    let streams = (monitor.streams || []).filter((s) => s && s.status !== 'queued' && matchRepo(s));
    if (flags['live-only']) {
      streams = streams.filter((s) => s.isLive === true);
    }
    const humanLive = streams.filter((s) => (s.driver === 'human' || s.kind === 'human_chat') && s.isLive);
    const humanRecent = streams.filter((s) => (s.driver === 'human' || s.kind === 'human_chat') && !s.isLive);
    const aiLive = streams.filter((s) => s.driver === 'ai' || s.kind !== 'human_chat');
    const liveCols = (monitor.collisions || []).filter((c) => c && c.isLive === true && matchRepo(c));
    const deferredCols = (monitor.collisions || []).filter((c) => c && c.isLive === false && matchRepo(c));

    if (flags.json) {
      out(
        JSON.stringify(
          {
            ok: true,
            summary: monitor.summary,
            humanLive,
            humanRecent,
            aiLive,
            liveCollisions: liveCols,
            deferredOverlapsCount: deferredCols.length,
            streams,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    out(
      `Live Monitor: ${humanLive.length} You (human) · ${aiLive.length} AI agents · ${monitor.summary?.queuedBuilds ?? 0} queued · ${liveCols.length} live conflicts${deferredCols.length > 0 ? ` · ${deferredCols.length} queued auto-deferred` : ''}`,
    );
    out('');
    out(`You · Human (${humanLive.length} live${humanRecent.length > 0 ? `, ${humanRecent.length} recent` : ''}):`);
    if (humanLive.length === 0) out('  (none active)');
    for (const s of humanLive) {
      out(`  - [${s.phase}] ${s.repoName || 'workspace'} · ${s.title}`);
    }
    out('');
    out(`AI Agents (${aiLive.length} running):`);
    if (aiLive.length === 0) out('  (none running)');
    for (const s of aiLive) {
      const tag = s.kind === 'swarm_worker' ? (s.swarmName ? `Subagent/${s.swarmName}` : 'Subagent') : s.kind === 'fleet_job' ? 'Fleet' : 'Build';
      out(`  - [${tag} · ${s.phase}] ${s.repoName || 'workspace'} · ${s.title}${s.proposalId ? ` (${s.proposalId})` : ''}`);
      if (s.lastSteeringNote) out(`      Note: ${s.lastSteeringNote}`);
    }
    if (liveCols.length > 0) {
      out('');
      out(`Live Conflicts (${liveCols.length}):`);
      for (const c of liveCols) {
        out(`  ! [${c.severity}] ${c.repoName}: ${c.summary} (${(c.streamTitles || []).join(' <-> ')})`);
      }
    }
    return 0;
  }

  if (command === 'note' || command === 'steer') {
    const proposalId = String(args[0] || '').trim();
    const rawNote = (args.slice(1).join(' ') || String(flags.note || flags.text || '')).trim();
    if (!proposalId || !rawNote) {
      errOut('Usage: speculative-cli.mjs note <proposalId> "<guidance note>"');
      return 1;
    }
    const noteText = rawNote.replace(/\s+/g, ' ').slice(0, 500);
    const nowIso = new Date().toISOString();
    const res = await withStateMutationLock(statePath, () =>
      withStateFileLock(statePath, () => {
        const curState = readState(statePath);
        const target = (curState.proposals || []).find((p) => p && p.id === proposalId);
        if (!target) {
          return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
        }
        if (target.status !== 'building') {
          return {
            ok: false,
            code: 'NOT_BUILDING',
            error: `Guidance notes can only be attached to active building worktrees (current status: "${target.status}").`,
          };
        }
        const entry = { text: noteText, createdAt: nowIso };
        const prevNotes = Array.isArray(target.build?.steeringNotes) ? target.build.steeringNotes : [];
        const nextNotes = [...prevNotes, entry].slice(-12);
        let briefUpdated = false;
        const wtPath = String(target.build?.worktreePath || '').trim();
        if (wtPath && isSpecWorktreePath(wtPath) && fs.existsSync(wtPath)) {
          try {
            fs.appendFileSync(
              path.join(wtPath, '.speculative-brief.md'),
              `\n\n## Guidance Note (${nowIso})\n${noteText}\n`,
              'utf8',
            );
            briefUpdated = true;
          } catch {
            briefUpdated = false;
          }
        }
        const guidanceLines = nextNotes.map((n) => n.text).filter(Boolean);
        while (guidanceLines.length > 1 && guidanceLines.join('\n').length > 1500) {
          guidanceLines.shift();
        }
        const nextGuidance = guidanceLines.join('\n').slice(0, 1500);
        let updatedProposal = null;
        const nextProposals = (curState.proposals || []).map((p) => {
          if (!p || p.id !== proposalId) return p;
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
        return {
          ok: true,
          proposalId,
          title: updatedProposal?.title || proposalId,
          executor: updatedProposal?.build?.executor || 'local',
          steeringNote: entry,
          briefUpdated,
          deliveryMode: 'saved_to_brief_and_guidance',
        };
      }),
    );
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (flags.json) {
      out(JSON.stringify(res, null, 2));
    } else {
      const fleetHint =
        res.executor === 'fleet'
          ? 'saved locally (remote fleet worker sees it on next resume/revision).'
          : `${res.briefUpdated ? 'appended to worktree brief and ' : ''}queued for next resume/revision.`;
      out(`Saved guidance note for "${res.title}" (${res.proposalId}) — ${fleetHint}`);
    }
    return 0;
  }

  if (command === 'handoff') {
    const rawTitle = (args.join(' ') || String(flags.title || '')).trim();
    if (!rawTitle) {
      errOut('Usage: speculative-cli.mjs handoff "<title>" [--repo <dir>] [--branch <b>] [--files a,b] [--conv <id>] [--notes "..."] [--build]');
      return 1;
    }
    if (flags.executor !== undefined) {
      const rawExec = String(flags.executor || '').trim().toLowerCase();
      if (!['auto', 'local', 'fleet'].includes(rawExec)) {
        const msg = 'Invalid --executor value. Must be one of: auto, local, fleet.';
        errOut(flags.json ? JSON.stringify({ ok: false, code: 'INVALID_EXECUTOR_PREFERENCE', error: msg }) : msg);
        return 1;
      }
    }
    const rawRepo = String(flags.repo || flags.workspace || process.cwd()).trim();
    const gitRoot = rawRepo && !rawRepo.includes('\0') ? findGitRootFast(path.resolve(rawRepo)) : '';
    const canonicalRepo = gitRoot ? resolveRepoCanonicalKey(gitRoot) : '';
    if (!canonicalRepo || !fs.existsSync(canonicalRepo)) {
      const msg = `Valid git repository path not found: ${rawRepo}`;
      errOut(flags.json ? JSON.stringify({ ok: false, code: 'INVALID_REPO', error: msg }) : msg);
      return 1;
    }
    const convId = String(flags.conv || flags.conversation || '').trim();
    const rawFiles = typeof flags.files === 'string' && flags.files.trim()
      ? flags.files.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const notes = typeof flags.notes === 'string' ? flags.notes.trim().slice(0, 800) : '';
    const executorPref = normalizeExecutorPreference(flags.executor);
    const config = loadConfig({ userConfigPath });
    const curState = readState(statePath);
    const wgSnap = buildFederatedWorkGraph({ state: curState, config, includeTodos: false });
    const handoffContext = buildHandoffContextSnapshot({
      repoPath: canonicalRepo,
      branch: typeof flags.branch === 'string' ? flags.branch.trim() : '',
      files: rawFiles,
      conversationId: convId,
      notes,
      workGraph: wgSnap,
    });
    const dedupeFingerprint = `handoff:${canonicalRepo}:${convId || 'manual'}:${rawTitle.toLowerCase().slice(0, 48)}`;
    const persisted = await withStateMutationLock(statePath, () =>
      withStateFileLock(statePath, () => {
        const latestState = readState(statePath);
        const existing = (latestState.proposals || []).find(
          (p) =>
            p &&
            p.sourceKind === 'human_handoff' &&
            p.fingerprint === dedupeFingerprint &&
            ['proposed', 'queued', 'building', 'ready_branch'].includes(p.status),
        );
        if (existing) return { deduplicated: true, proposal: existing };
        const nowIso = new Date().toISOString();
        const repoName = path.basename(canonicalRepo);
        const proposalId = `prop_handoff_${crypto.randomBytes(4).toString('hex')}`;
        const newProposal = {
          id: proposalId,
          fingerprint: dedupeFingerprint,
          title: rawTitle.slice(0, 120),
          rationale: notes || `Handed off from chat${convId ? ` (${convId.slice(0, 8)})` : ''} to finish in an isolated background worktree.`,
          impactSummary: notes || `Continue and verify work from chat${handoffContext.branch ? ` on ${handoffContext.branch}` : ''} in an isolated worktree.`,
          technicalNotes:
            notes ||
            [
              handoffContext.targetFiles.length ? `Active files: ${handoffContext.targetFiles.join(', ')}` : '',
              handoffContext.astSummary ? `AST: ${handoffContext.astSummary}` : '',
            ]
              .filter(Boolean)
              .join(' · '),
          sourceKind: 'human_handoff',
          angle: 'branch_momentum',
          ideaSize: handoffContext.targetFiles.length > 3 ? 'M' : 'S',
          repoPath: canonicalRepo,
          repoName,
          branchContext: handoffContext.branch,
          files: handoffContext.targetFiles,
          targetFiles: handoffContext.targetFiles,
          ...(handoffContext.targetedTestCommand ? { targetedTestCommand: handoffContext.targetedTestCommand } : {}),
          ...(handoffContext.linkedWorkNodeId ? { federatedNodeId: handoffContext.linkedWorkNodeId } : {}),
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
        writeState(
          { ...latestState, proposals: [newProposal, ...(latestState.proposals || [])], updatedAt: nowIso },
          statePath,
        );
        return { deduplicated: false, proposal: newProposal };
      }),
    );

    let buildResult = null;
    const alreadyActive =
      persisted.deduplicated && ['building', 'ready_branch'].includes(persisted.proposal.status);
    if (flags.build && !alreadyActive) {
      buildResult = await launchSpeculativeBuild(persisted.proposal.id, {
        ...runnerOpts,
        force: true,
        enqueueIfBusy: true,
        queuePriority: 'manual',
        executorPreference: executorPref,
        dispatchConversation: flags['no-dispatch'] ? false : io.dispatchConversation,
      });
    }
    if (io.notify !== false) await notifyDaemonBestEffort(config.port);
    if (buildResult && !buildResult.ok) {
      const errPayload = {
        ok: false,
        code: buildResult.code || 'BUILD_FAILED',
        error: buildResult.error || 'Failed to launch build after handoff.',
        deduplicated: persisted.deduplicated,
        proposal: persisted.proposal,
        handoffContext,
      };
      errOut(flags.json ? JSON.stringify(errPayload, null, 2) : errPayload.error);
      return 1;
    }
    const finalProp = buildResult?.proposal || persisted.proposal;
    if (flags.json) {
      out(
        JSON.stringify(
          {
            ok: true,
            deduplicated: persisted.deduplicated,
            ...(alreadyActive ? { alreadyActive: true } : {}),
            proposal: finalProp,
            handoffContext,
            ...(buildResult ? { queued: Boolean(buildResult.queued), branch: buildResult.branch || '', worktreePath: buildResult.worktreePath || '' } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      out(
        alreadyActive && flags.build
          ? `Already ${finalProp.status}: ${finalProp.id} (${finalProp.repoName}) — ${finalProp.title}`
          : buildResult
            ? `Handed off & ${buildResult.queued ? 'queued' : 'started'} ${finalProp.id} (${finalProp.repoName}): ${finalProp.title}`
            : `${persisted.deduplicated ? 'Already in Inbox' : 'Handed off to Inbox'}: ${finalProp.id} (${finalProp.repoName}) — ${finalProp.title}`,
      );
    }
    return 0;
  }

  if (command === 'chat-card') {
    if (flags.view === true) {
      const msg = `Missing value for --view. Expected one of: ${VALID_CHAT_VIEWS.join(', ')}.`;
      errOut(flags.json ? JSON.stringify({ ok: false, code: 'INVALID_VIEW', error: msg, validViews: VALID_CHAT_VIEWS }) : msg);
      return 1;
    }
    const rawView = String(typeof flags.view === 'string' ? flags.view : args[0] || 'overview').trim();
    const view = normalizeChatView(rawView, { strict: true });
    if (!view) {
      const msg = `Invalid chat-card view "${rawView}". Expected one of: ${VALID_CHAT_VIEWS.join(', ')}.`;
      errOut(flags.json ? JSON.stringify({ ok: false, code: 'INVALID_VIEW', error: msg, validViews: VALID_CHAT_VIEWS }) : msg);
      return 1;
    }
    const config = loadConfig({ userConfigPath });
    const state = readState(statePath);
    const monitor = await resolveMonitorForCli(state, config);
    const workGraph = buildFederatedWorkGraph({ state, config, includeTodos: io.includeTodos !== false });
    const scheduler = buildDagSchedule({ state, config, monitor, workGraph });
    const mergeTrain = buildMergeTrainSnapshot({ state, config, repo: flags.repo || '' });
    const outPath = typeof flags.out === 'string' && flags.out.trim() ? flags.out.trim() : '';
    const card = writeChatCard({
      outputPath: outPath,
      view,
      state,
      config,
      monitor,
      mergeTrain,
      scheduler,
      workGraph,
      repo: flags.repo || '',
      env,
      ...(hasAuthOpts ? authOpts : {}),
    });
    if (flags.json) {
      out(
        JSON.stringify(
          {
            ok: true,
            view: card.view,
            path: card.path,
            summary: card.summary,
            suggestedActions: card.suggestedActions,
            askQuestionFlow: card.askQuestionFlow,
            ...(outPath ? {} : { html: card.html }),
          },
          null,
          2,
        ),
      );
    } else if (card.path) {
      out(`Wrote Speculative ${card.view} chat card to ${card.path}`);
      for (const act of card.suggestedActions) {
        out(`  - ${act.label} (${act.command})`);
      }
    } else {
      out(card.html);
    }
    return 0;
  }

  if (command === 'spec') {
    const sub = (args[0] || '').toLowerCase();
    if (sub === 'preview') {
      const id = args[1];
      if (!id) {
        errOut('Usage: speculative-cli.mjs spec preview <proposalId>');
        return 1;
      }
      const res = getProposalSpecPreview(id, runnerOpts);
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(
                {
                  ok: true,
                  proposalId: res.proposal.id,
                  specPath: res.specPath,
                  taskSpec: res.taskSpec,
                  markdown: res.markdown,
                },
                null,
                2,
              )
            : res.markdown,
        );
      }
      return 0;
    }
    if (sub === 'save') {
      const id = args[1];
      if (!id) {
        errOut('Usage: speculative-cli.mjs spec save <proposalId> [--no-features] [--no-backlog] [--allow-dirty]');
        return 1;
      }
      const res = await saveProposalSpecToRepo(id, {
        ...runnerOpts,
        writeFeaturesIndex: !flags['no-features'],
        writeBacklog: !flags['no-backlog'],
        allowDirty: Boolean(flags['allow-dirty']),
      });
      if (!res.ok) {
        errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
        return 1;
      }
      if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
      if (!flags.quiet) {
        if (flags.json) {
          out(
            JSON.stringify(
              {
                ok: true,
                proposalId: res.proposal.id,
                specPath: res.specPath,
                specWritten: res.specWritten,
                featuresPath: res.featuresPath,
                featuresUpdated: res.featuresUpdated,
                backlogPath: res.backlogPath,
                backlogUpdated: res.backlogUpdated,
                skippedDirtyFiles: res.skippedDirtyFiles,
              },
              null,
              2,
            ),
          );
        } else {
          const updatedPaths = [
            res.specWritten ? res.specPath : '',
            res.featuresUpdated ? res.featuresPath : '',
            res.backlogUpdated ? res.backlogPath : '',
          ].filter(Boolean);
          const skipSuffix =
            res.skippedDirtyFiles?.length > 0
              ? ` (skipped dirty: ${res.skippedDirtyFiles.join(', ')})`
              : '';
          out(
            updatedPaths.length > 0
              ? `Saved spec for ${res.proposal.id}: ${updatedPaths.join(', ')}${skipSuffix}`
              : `No files changed for ${res.proposal.id}${skipSuffix}`,
          );
        }
      }
      return 0;
    }
    errOut('Usage: speculative-cli.mjs spec <preview|save> <proposalId> [--no-features] [--no-backlog] [--allow-dirty]');
    return 1;
  }

  if (command === 'restore') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs restore <id>');
      return 1;
    }
    const res = restoreProposal(id, runnerOpts);
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify({ ok: true, proposalId: res.proposal.id, status: res.proposal.status }, null, 2)
          : `Restored ${res.proposal.id} back to active inbox.`,
      );
    }
    return 0;
  }

  if (command === 'dismiss-stale') {
    const res = dismissAllStaleProposals({ ...runnerOpts, reason: flags.reason || '' });
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              { ok: true, dismissedCount: res.dismissedCount, dismissedIds: res.dismissedIds },
              null,
              2,
            )
          : `Dismissed ${res.dismissedCount} stale proposal${res.dismissedCount === 1 ? '' : 's'}.`,
      );
    }
    return 0;
  }

  if (command === 'clear') {
    const res = clearAllProposals(runnerOpts);
    if (res.fleetCleanupPromise) {
      await res.fleetCleanupPromise;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                clearedCount: res.clearedCount,
                activeCleared: res.activeCleared,
                staleCleared: res.staleCleared,
                resolvedCleared: res.resolvedCleared,
                droppedCleared: res.droppedCleared,
                cleanedWorktrees: res.cleanedWorktrees,
              },
              null,
              2,
            )
          : `Cleared ${res.clearedCount} proposal${res.clearedCount === 1 ? '' : 's'} (${res.activeCleared} active, ${res.staleCleared} stale, ${res.resolvedCleared} resolved${res.cleanedWorktrees > 0 ? `, removed ${res.cleanedWorktrees} worktree${res.cleanedWorktrees === 1 ? '' : 's'}` : ''}).`,
      );
    }
    return 0;
  }

  if (command === 'serve') {
    const config = loadConfig({ userConfigPath });
    const port = Number(flags.port || env.SPECULATIVE_DEV_PORT || config.port || 4778);
    const host = env.SPECULATIVE_DEV_HOST || '127.0.0.1';
    const { server } = createSpeculativeServer({ ...runnerOpts, port, buildPoll: true });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(port, host, () => {
        out(`[speculative-dev] Listening on http://${host}:${server.address().port}`);
        resolve();
      });
    });
    return 0;
  }

  errOut(`Unknown command "${command}".\n\n${usageText()}`);
  return 1;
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
  const argv = process.argv.slice(2);
  const { command } = parseArgs(argv);
  const code = await runCli(argv);
  if (command !== 'serve') {
    process.exit(code);
  }
}
