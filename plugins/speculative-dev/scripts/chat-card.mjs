/**
 * Multi-Screen Mobile & Chat UI Card Renderer (`chat-card.mjs`)
 * =============================================================
 *
 * Generates compact, mobile-responsive (`<= 420px`, 360px-safe) inline HTML
 * widgets for Antigravity `<agent-embed>` inside chat or `ask_question` cards,
 * across all 6 key Speculative Dev screens:
 *   - `overview` (Mission Control: You · Human vs AI Agents, Needs You, footer)
 *   - `inbox`    (Top proposed ideas + multi-select triage & refine input flow)
 *   - `board`    (Active/attention builds, ready & queued + steering input flow)
 *   - `train`    (AST-ordered merge train with rebase/audit/conflict actions)
 *   - `backlog`  (Execution waves + federated backlog multi-select & add flow)
 *   - `settings` (Mode, Stage-1/2 autoship, executor, native <progress> token meters)
 *
 * Strictly obeys Generative UI & Modern Web Guidance constraints:
 *   - Allowlisted gstatic Tailwind CSS only (zero external CDNs).
 *   - Flush transparent body (`bg-transparent text-[var(--foreground)] p-0 m-0`).
 *   - Semantic host theme tokens only (no `:root` overrides, no hardcoded light/dark colors).
 *   - Native `<progress>` meters (appearance: none, separate WebKit/Moz pseudo-elements),
 *     native `<details>` secondary disclosures, and WCAG 1.4.1 non-color active view underline.
 *   - No `h-screen` / `100vh`, no nested `overflow-y-auto`, min `12px` (`text-xs`), 100% HTML-escaped.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  isAdcReauthError,
  normalizeAutoshipConfig,
  normalizeIdeaSize,
  resolveDecisionsAuth,
} from './decisions-client.mjs';
import { normalizeExecutorConfig } from './fleet-executor.mjs';
import { getBudgetSnapshot } from './ledger.mjs';

export const VALID_CHAT_VIEWS = Object.freeze([
  'overview',
  'inbox',
  'board',
  'train',
  'backlog',
  'settings',
]);

const VIEW_ALIASES = Object.freeze({
  overview: 'overview',
  mission: 'overview',
  'mission-control': 'overview',
  live: 'overview',
  home: 'overview',
  monitor: 'overview',
  inbox: 'inbox',
  triage: 'inbox',
  proposals: 'inbox',
  ideas: 'inbox',
  board: 'board',
  builds: 'board',
  flow: 'board',
  'flow-board': 'board',
  queue: 'board',
  train: 'train',
  'merge-train': 'train',
  mergetrain: 'train',
  ready: 'train',
  merge: 'train',
  backlog: 'backlog',
  waves: 'backlog',
  'work-graph': 'backlog',
  workgraph: 'backlog',
  planner: 'backlog',
  settings: 'settings',
  budget: 'settings',
  autoship: 'settings',
  config: 'settings',
});

export function normalizeChatView(raw = '', { strict = false } = {}) {
  if (typeof raw !== 'string') return strict ? '' : 'overview';
  const key = raw.trim().toLowerCase();
  if (!key) return strict ? '' : 'overview';
  if (Object.prototype.hasOwnProperty.call(VIEW_ALIASES, key)) {
    return VIEW_ALIASES[key];
  }
  return strict ? '' : 'overview';
}

export function escapeHtml(raw = '') {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strips angle brackets (`<`, `>`) from untrusted text placed into `ask_question`
 * option labels or headers so model-generated titles can never inject `<agent-embed>`
 * or markup tags into the host question renderer.
 */
export function sanitizeOptionText(raw = '') {
  return String(raw ?? '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(raw = '', max = 52) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ');
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * Truncates long strings while preserving BOTH leading context and the
 * distinguishing suffix (useful for titles sharing boilerplate prefixes like
 * "Add unit tests for high-fan-in hub <symbol>").
 */
function truncateMiddle(raw = '', max = 44) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ');
  if (clean.length <= max) return clean;
  if (max < 10) return truncateText(clean, max);
  const tailLen = Math.max(12, Math.floor((max - 1) * 0.55));
  const headLen = Math.max(4, max - 1 - tailLen);
  return `${clean.slice(0, headLen).trimEnd()}…${clean.slice(clean.length - tailLen).trimStart()}`;
}

function formatDistinguishableOptionTitle(title = '', { symbol = '', file = '', max = 44 } = {}) {
  const clean = sanitizeOptionText(title);
  if (clean.length <= max) return clean;
  const cleanSym = sanitizeOptionText(symbol);
  const cleanFileBase = file ? sanitizeOptionText(path.basename(String(file))) : '';
  if (cleanSym && !clean.slice(0, max - 2).includes(cleanSym)) {
    const prefix = clean.toLowerCase().startsWith('add unit tests for')
      ? `Test ${cleanSym}`
      : `${truncateText(clean, Math.max(14, max - cleanSym.length - 3))} (${cleanSym})`;
    if (cleanFileBase && prefix.length + cleanFileBase.length + 3 <= max + 8) {
      return `${prefix} · ${cleanFileBase}`;
    }
    return truncateText(prefix, max);
  }
  return truncateMiddle(clean, max);
}

function shellSingleQuote(raw = '') {
  return `'${String(raw).replace(/'/g, "'\\''")}'`;
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Selects the top `defaultCap` global items PLUS up to `perRepoCap` items for
 * every repo in `allowedRepoKeys` (preserving global order and marking which
 * items are shown by default vs revealed when filtering by a specific repo).
 */
function collectPerRepoBalancedSlice(allItems = [], defaultCap = 4, perRepoCap = defaultCap, allowedRepoKeys = new Set()) {
  const result = [];
  const seen = new Set();
  const perRepoCount = new Map();

  for (let i = 0; i < allItems.length; i += 1) {
    const item = allItems[i];
    if (!item) continue;
    const isDefault = i < defaultCap;
    const rKey = normalizeRepoFilterKey(item.repoName);
    const curRepoCnt = rKey ? (perRepoCount.get(rKey) || 0) : 0;
    const neededForRepo = Boolean(rKey && allowedRepoKeys.has(rKey) && curRepoCnt < perRepoCap);
    if (!isDefault && !neededForRepo) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    if (rKey) perRepoCount.set(rKey, curRepoCnt + 1);
    result.push({ item, isDefault });
  }
  return result;
}

function formatTrainSummaryText({ totalReady = 0, cleanCount = 0, needsHealCount = 0, needsAuditCount = 0, conflictedCount = 0 } = {}) {
  if (totalReady <= 0) return '0 ready';
  return `${cleanCount} clean${needsHealCount ? ` · ${needsHealCount} rebase` : ''}${needsAuditCount ? ` · ${needsAuditCount} audit` : ''}${conflictedCount ? ` · ${conflictedCount} conflict` : ''}`;
}

function formatCompactCount(n) {
  const num = Math.max(0, Number(n || 0));
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (num >= 10_000) return `${Math.round(num / 1000)}k`;
  if (num >= 1_000) return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(num));
}

function formatPercent(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '';
  const pct = num <= 1 ? Math.round(num * 100) : Math.round(num);
  return `${Math.max(0, Math.min(100, pct))}%`;
}

function matchesRepoFilter(item, repoFilter = '') {
  const clean = String(repoFilter || '').trim().toLowerCase();
  if (!clean) return true;
  const filterBase = path.basename(clean).toLowerCase();
  const rn = String(item?.repoName || '').trim().toLowerCase();
  const rp = String(item?.repoPath || '').trim();
  const base = rp ? path.basename(rp).toLowerCase() : '';
  return (
    rn === clean ||
    (filterBase && rn === filterBase) ||
    base === clean ||
    (filterBase && base === filterBase) ||
    rp.toLowerCase() === clean
  );
}

function formatPhaseBadge(stream = {}) {
  const p = String(stream.phase || 'idle').toLowerCase();
  if (p === 'needs_you') return { label: 'Needs you', tone: 'warning' };
  if (p === 'interrupted') return { label: 'Paused', tone: 'warning' };
  if (p === 'tool_running') {
    return {
      label: stream.toolName ? `Running ${truncateText(stream.toolName, 14)}` : 'Running tool',
      tone: 'success',
    };
  }
  if (p === 'thinking') return { label: 'Thinking', tone: 'primary' };
  if (p === 'building') return { label: 'Building', tone: 'success' };
  if (p === 'verifying') return { label: 'Checking', tone: 'primary' };
  if (p === 'ready') return { label: 'Ready', tone: 'success' };
  return { label: 'Idle', tone: 'muted' };
}

function formatAiKindLabel(stream = {}) {
  if (stream.kind === 'swarm_worker') {
    return stream.swarmName ? `Subagent · ${truncateText(stream.swarmName, 14)}` : 'Subagent';
  }
  if (stream.kind === 'fleet_job') {
    return stream.workerName ? `Fleet · ${truncateText(stream.workerName, 12)}` : 'Fleet';
  }
  return 'AI Build';
}

function formatTrainStatusBadge(status = '') {
  const s = String(status || '').toLowerCase();
  if (s === 'clean') return { label: 'Clean', tone: 'success' };
  if (s === 'already_merged') return { label: 'Merged', tone: 'success' };
  if (s === 'needs_heal') return { label: 'Needs rebase', tone: 'warning' };
  if (s === 'checks_stale') return { label: 'Re-check', tone: 'warning' };
  if (s === 'needs_audit') return { label: 'Needs audit', tone: 'warning' };
  if (s === 'conflicted') return { label: 'Conflict', tone: 'error' };
  return { label: s || 'Pending', tone: 'muted' };
}

function formatWorkSourceLabel(rawSource = '') {
  const s = String(rawSource || '').trim().toLowerCase();
  if (!s) return 'Backlog';
  if (s === 'doc' || s.includes('checklist') || s.includes('markdown')) return 'Checklist';
  if (s === 'manifest') return 'Manifest';
  if (s === 'review' || s.includes('review')) return 'Review';
  if (s === 'ast' || s.includes('ast') || s.includes('hub')) return 'AST Hub';
  if (s === 'intent' || s.includes('drift') || s.includes('intent')) return 'Drift';
  if (s === 'backlog' || s.includes('backlog')) return 'Backlog';
  if (s === 'todo' || s.includes('todo')) return 'TODO';
  return truncateText(rawSource, 12);
}

function extractWorkNodeMeta(n = {}) {
  const rawSource =
    n.primarySource ||
    (Array.isArray(n.sourceKinds) && n.sourceKinds.length > 0 ? n.sourceKinds[0] : '') ||
    (Array.isArray(n.sources) && n.sources[0]?.kind ? n.sources[0].kind : '') ||
    n.source ||
    n.sourceKind ||
    '';
  const file = String(
    (Array.isArray(n.files) && n.files[0]) ||
      (Array.isArray(n.sources) && (n.sources[0]?.file || n.sources[0]?.sourceDoc)) ||
      n.astHub?.file ||
      n.filePath ||
      n.file ||
      '',
  ).trim();
  const symbol = String(
    (Array.isArray(n.symbols) && n.symbols[0]) || n.astHub?.symbol || '',
  ).trim();
  return {
    source: formatWorkSourceLabel(rawSource),
    rawSource: String(rawSource || '').trim(),
    file,
    symbol,
  };
}

function proposalScoreValue(p) {
  const conf = Number(p?.decision?.confidence ?? p?.decisionConfidence ?? p?.confidence);
  const rank = Number(p?.score ?? p?.rankScore ?? 0);
  if (Number.isFinite(conf)) return conf * 100 + rank * 0.01;
  return rank;
}

function buildRepoFlag(repoFilter = '') {
  const clean = String(repoFilter || '').trim();
  if (!clean) return '';
  return ` --repo ${shellSingleQuote(clean)}`;
}

function toneTextClass(tone) {
  if (tone === 'success') return 'text-[var(--success)]';
  if (tone === 'warning') return 'text-[var(--warning)]';
  if (tone === 'error') return 'text-[var(--error)]';
  if (tone === 'primary') return 'text-[var(--primary)]';
  return 'text-[var(--muted-foreground)]';
}

/**
 * Builds a compact, filtered Mission Control + multi-screen summary,
 * context-aware 1-tap `suggestedActions`, and a native `askQuestionFlow`
 * (including explicit `optionMappings` for deterministic CLI execution).
 */
export function buildMissionControlChatSummary({
  view = 'overview',
  state = {},
  config = {},
  monitor = null,
  mergeTrain = null,
  scheduler = null,
  workGraph = null,
  repo = '',
  env = process.env,
  authSource = '',
  readKeychainImpl,
  execFileSyncImpl,
  platform,
} = {}) {
  const activeView = normalizeChatView(view);
  const repoFilter = String(repo || '').trim();
  const repoFlag = buildRepoFlag(repoFilter);

  const proposals = (Array.isArray(state.proposals) ? state.proposals : []).filter(
    (p) => p && matchesRepoFilter(p, repoFilter),
  );
  const activeProposals = proposals.filter(
    (p) => !['adopted', 'discarded', 'flushed_red', 'stale'].includes(p.status),
  );
  const inboxProposals = activeProposals
    .filter((p) => p.status === 'proposed')
    .sort((a, b) => proposalScoreValue(b) - proposalScoreValue(a));
  const queuedProposals = activeProposals.filter((p) => p.status === 'queued');
  const buildingProposals = activeProposals.filter((p) => p.status === 'building');
  const readyProposals = activeProposals.filter((p) => p.status === 'ready_branch');
  const staleProposals = proposals.filter((p) => p.status === 'stale');
  const pendingFeedbackBlocks = (Array.isArray(state.discardFeedbackBlocks) ? state.discardFeedbackBlocks : []).filter(
    (b) => b && !b.dismissedAt && !b.completedAt && Array.isArray(b.items) && b.items.length > 0,
  );
  const attentionBuilds = buildingProposals.filter(
    (p) =>
      p.build?.autoVerifyStatus === 'needs_attention' ||
      p.build?.recoveryState === 'interrupted_on_restart' ||
      p.build?.recoveryState === 'worktree_missing',
  );

  const allStreams = (Array.isArray(monitor?.streams) ? monitor.streams : []).filter(
    (s) => s && s.status !== 'queued' && matchesRepoFilter(s, repoFilter),
  );
  const liveHuman = allStreams.filter(
    (s) => (s.driver === 'human' || s.kind === 'human_chat') && s.phase !== 'recent' && s.phase !== 'idle',
  );
  const recentHuman = allStreams.filter(
    (s) => (s.driver === 'human' || s.kind === 'human_chat') && (s.phase === 'recent' || s.phase === 'idle'),
  );
  const liveAi = allStreams.filter((s) => s.driver === 'ai' || s.kind !== 'human_chat');
  const waitingStreams = allStreams.filter((s) => s.phase === 'needs_you' || s.phase === 'interrupted');

  const allCollisions = (Array.isArray(monitor?.collisions) ? monitor.collisions : []).filter(
    (c) => c && matchesRepoFilter(c, repoFilter),
  );
  const liveCollisions = allCollisions.filter((c) => c.isLive === true);
  const deferredOverlaps = allCollisions.filter((c) => c.isLive === false).length;

  const trainItems = (Array.isArray(mergeTrain?.items) ? mergeTrain.items : []).filter((it) =>
    matchesRepoFilter(it, repoFilter),
  );
  const trainClean = trainItems.filter((i) => i.status === 'clean' || i.status === 'already_merged').length;
  const trainNeedsHeal = trainItems.filter((i) => i.status === 'needs_heal' || i.status === 'checks_stale').length;
  const trainNeedsAudit = trainItems.filter((i) => i.status === 'needs_audit').length;
  const trainConflicted = trainItems.filter((i) => i.status === 'conflicted').length;
  const autoHealEnabled = mergeTrain?.config?.autoHeal !== false;
  const trainRunnable = trainItems.filter(
    (i) =>
      i.status === 'clean' ||
      i.status === 'already_merged' ||
      (autoHealEnabled && (i.status === 'needs_heal' || i.status === 'checks_stale')),
  ).length;

  const allWaves = Array.isArray(scheduler?.waves) ? scheduler.waves : [];
  const wave1Obj = allWaves.find((w) => w && w.wave === 1) || null;
  const wave1Items = (Array.isArray(wave1Obj?.items) ? wave1Obj.items : []).filter((it) =>
    matchesRepoFilter(it, repoFilter),
  );
  const laterWaveItems = allWaves
    .filter((w) => w && w.wave > 1)
    .flatMap((w) => (Array.isArray(w.items) ? w.items : []))
    .filter((it) => matchesRepoFilter(it, repoFilter));
  const wave1CanLaunch = Boolean(scheduler?.canLaunchWave1 && wave1Items.length > 0);
  const wave1Reason = String(scheduler?.availabilityReason || '').trim();

  const openWorkNodes = (Array.isArray(workGraph?.nodes) ? workGraph.nodes : []).filter(
    (n) => n && n.status !== 'closed' && matchesRepoFilter(n, repoFilter),
  );

  const budget = getBudgetSnapshot(state, config);
  const autoship = normalizeAutoshipConfig(config.autoship);
  const executor = normalizeExecutorConfig(config.executor);
  const watchedProjects = Array.isArray(state.projects)
    ? state.projects
    : Array.isArray(config.projects)
      ? config.projects
      : [];
  const tasteRules = Array.isArray(state.tasteMemory?.rules) ? state.tasteMemory.rules : [];

  const hasDecisionsConfig = Boolean(
    config?.decisions && typeof config.decisions === 'object' && Object.keys(config.decisions).length > 0,
  );
  const resolvedAuthSource = authSource
    ? String(authSource)
    : hasDecisionsConfig
      ? resolveDecisionsAuth(config.decisions, env, {
          ...(typeof readKeychainImpl === 'function' ? { readKeychainImpl } : {}),
          ...(typeof execFileSyncImpl === 'function' ? { execFileSyncImpl } : {}),
          ...(typeof platform === 'string' ? { platform } : {}),
        }).source
      : '';
  const vertexAuthActive = !resolvedAuthSource || resolvedAuthSource === 'vertex-adc';
  const allProposalsUnfiltered = Array.isArray(state.proposals) ? state.proposals : [];
  const unscoredProposedAll = allProposalsUnfiltered.filter(
    (p) => p && p.status === 'proposed' && !p.decision,
  ).length;
  const adcAuthErrProp = allProposalsUnfiltered.find(
    (p) =>
      p &&
      p.status === 'proposed' &&
      !p.decision &&
      p.decisionStatus === 'auth_error' &&
      isAdcReauthError(p.decisionError),
  );
  const reauthErrText = vertexAuthActive
    ? isAdcReauthError(state.lastScanError)
      ? String(state.lastScanError)
      : state.decisionsNeedsReauth && state.lastScanError
        ? String(state.lastScanError)
        : String(adcAuthErrProp?.decisionError || '')
    : '';
  const needsReauth = vertexAuthActive && Boolean(state.decisionsNeedsReauth || reauthErrText);
  const authAlert = {
    needsReauth,
    kind: needsReauth ? (/not found/i.test(reauthErrText) ? 'missing_adc' : 'expired_session') : '',
    unscoredCount: unscoredProposedAll,
    command: 'gcloud auth application-default login',
  };

  const needsYouItems = [];
  if (authAlert.needsReauth) {
    const label = authAlert.kind === 'missing_adc' ? 'Google Cloud ADC missing' : 'Vertex AI auth expired';
    needsYouItems.push(
      authAlert.unscoredCount > 0 ? `${label} (${authAlert.unscoredCount} unscored)` : label,
    );
  }
  if (waitingStreams.length > 0) {
    needsYouItems.push(`${waitingStreams.length} waiting for input`);
  }
  if (liveCollisions.length > 0) {
    needsYouItems.push(`${liveCollisions.length} live file conflict${liveCollisions.length === 1 ? '' : 's'}`);
  }
  const trainReadyUnblocked = trainClean + trainNeedsHeal;
  if (trainReadyUnblocked > 0) {
    needsYouItems.push(`${trainReadyUnblocked} ready to merge`);
  }
  if (attentionBuilds.length > 0) {
    needsYouItems.push(
      attentionBuilds.length === 1
        ? '1 build needs review'
        : `${attentionBuilds.length} builds need review`,
    );
  }
  if (trainConflicted + trainNeedsAudit > 0) {
    needsYouItems.push(`${trainConflicted + trainNeedsAudit} blocked in train`);
  }

  // Aggregate exact per-repo counts & status text for instant client-side repo filtering
  const repoCountsMap = new Map();
  const ensureRepoBucket = (rawName) => {
    const label = String(rawName || '').replace(/[\r\n\u2028\u2029]/g, ' ').trim();
    if (!label) return null;
    const key = label.toLowerCase();
    if (!repoCountsMap.has(key)) {
      repoCountsMap.set(key, {
        key,
        label,
        liveHuman: 0,
        recentHuman: 0,
        liveAi: 0,
        waitingStreams: 0,
        liveCollisions: 0,
        deferredOverlaps: 0,
        building: 0,
        attention: 0,
        ready: 0,
        queued: 0,
        inbox: 0,
        stale: 0,
        pendingFeedback: 0,
        backlogOpen: 0,
        trainReady: 0,
        trainClean: 0,
        trainNeedsHeal: 0,
        trainNeedsAudit: 0,
        trainConflicted: 0,
      });
    }
    return repoCountsMap.get(key);
  };
  const bumpRepo = (rawName, field) => {
    const b = ensureRepoBucket(rawName);
    if (b) b[field] += 1;
  };
  for (const s of liveHuman) bumpRepo(s.repoName, 'liveHuman');
  for (const s of recentHuman) bumpRepo(s.repoName, 'recentHuman');
  for (const s of liveAi) bumpRepo(s.repoName, 'liveAi');
  for (const s of waitingStreams) bumpRepo(s.repoName, 'waitingStreams');
  for (const col of liveCollisions) bumpRepo(col.repoName, 'liveCollisions');
  for (const col of allCollisions.filter((x) => x.isLive === false)) bumpRepo(col.repoName, 'deferredOverlaps');
  for (const p of buildingProposals) bumpRepo(p.repoName, 'building');
  for (const p of attentionBuilds) bumpRepo(p.repoName, 'attention');
  for (const p of readyProposals) bumpRepo(p.repoName, 'ready');
  for (const p of queuedProposals) bumpRepo(p.repoName, 'queued');
  for (const p of inboxProposals) bumpRepo(p.repoName, 'inbox');
  for (const p of staleProposals) bumpRepo(p.repoName, 'stale');
  for (const blk of pendingFeedbackBlocks) {
    const seenRepos = new Set();
    for (const it of blk.items || []) {
      const rName = String(it?.repoName || '').trim();
      if (rName && !seenRepos.has(rName.toLowerCase())) {
        seenRepos.add(rName.toLowerCase());
        bumpRepo(rName, 'pendingFeedback');
      }
    }
  }
  for (const n of openWorkNodes) bumpRepo(n.repoName, 'backlogOpen');
  for (const t of trainItems) {
    const b = ensureRepoBucket(t.repoName);
    if (!b) continue;
    b.trainReady += 1;
    if (t.status === 'clean' || t.status === 'already_merged') b.trainClean += 1;
    else if (t.status === 'needs_heal' || t.status === 'checks_stale') b.trainNeedsHeal += 1;
    else if (t.status === 'needs_audit') b.trainNeedsAudit += 1;
    else if (t.status === 'conflicted') b.trainConflicted += 1;
  }

  const filterRepos = Array.from(repoCountsMap.values())
    .sort((a, b) => {
      const scoreA = a.liveHuman * 4 + a.liveAi * 4 + a.building * 3 + a.ready * 3 + a.inbox + a.backlogOpen;
      const scoreB = b.liveHuman * 4 + b.liveAi * 4 + b.building * 3 + b.ready * 3 + b.inbox + b.backlogOpen;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.label.localeCompare(b.label);
    })
    .slice(0, 12);
  const allowedRepoKeys = new Set(filterRepos.map((r) => r.key));
  const repoCountsEntries = [];
  for (const r of filterRepos) {
    const rNeedsYou = [];
    if (r.waitingStreams > 0) rNeedsYou.push(`${r.waitingStreams} waiting for input`);
    if (r.liveCollisions > 0) rNeedsYou.push(`${r.liveCollisions} live file conflict${r.liveCollisions === 1 ? '' : 's'}`);
    if (r.trainClean + r.trainNeedsHeal > 0) rNeedsYou.push(`${r.trainClean + r.trainNeedsHeal} ready to merge`);
    if (r.attention > 0) rNeedsYou.push(r.attention === 1 ? '1 build needs review' : `${r.attention} builds need review`);
    if (r.trainConflicted + r.trainNeedsAudit > 0) rNeedsYou.push(`${r.trainConflicted + r.trainNeedsAudit} blocked in train`);
    repoCountsEntries.push([
      r.key,
      {
        liveHuman: r.liveHuman,
        recentHuman: r.recentHuman,
        liveAi: r.liveAi,
        liveCollisions: r.liveCollisions,
        deferredOverlaps: r.deferredOverlaps,
        building: r.building,
        ready: r.ready,
        queued: r.queued,
        inbox: r.inbox,
        stale: r.stale,
        pendingFeedback: r.pendingFeedback,
        backlogOpen: r.backlogOpen,
        trainReady: r.trainReady,
        trainText: formatTrainSummaryText({
          totalReady: r.trainReady,
          cleanCount: r.trainClean,
          needsHealCount: r.trainNeedsHeal,
          needsAuditCount: r.trainNeedsAudit,
          conflictedCount: r.trainConflicted,
        }),
        needsYouText: rNeedsYou.join(' · '),
      },
    ]);
  }
  const repoCounts = Object.assign(Object.create(null), Object.fromEntries(repoCountsEntries));

  const mapInboxItem = (p, isDefault) => ({
    id: p.id,
    title: p.title || p.id,
    repoName: p.repoName || '',
    size: normalizeIdeaSize(p.ideaSize || p.size, 'S') || 'S',
    confidence: formatPercent(p.decision?.confidence ?? p.decisionConfidence ?? p.confidence),
    impactSummary: String(p.impactSummary || p.rationale || '').trim(),
    files: Array.isArray(p.files) ? p.files.slice(0, 4) : [],
    sourceKind: p.sourceKind || '',
    pinned: Boolean(p.pinned),
    isDefault,
  });
  const inboxItems = collectPerRepoBalancedSlice(inboxProposals, 4, 4, allowedRepoKeys).map(({ item, isDefault }) =>
    mapInboxItem(item, isDefault),
  );

  const boardActiveItems = collectPerRepoBalancedSlice(buildingProposals, 3, 3, allowedRepoKeys).map(({ item: p, isDefault }) => {
    const notes = Array.isArray(p.build?.steeringNotes) ? p.build.steeringNotes : [];
    const lastNote = notes.length > 0 ? String(notes[notes.length - 1]?.text || '') : '';
    const needsAttention =
      p.build?.autoVerifyStatus === 'needs_attention' ||
      p.build?.recoveryState === 'interrupted_on_restart' ||
      p.build?.recoveryState === 'worktree_missing';
    return {
      id: p.id,
      title: p.title || p.id,
      repoName: p.repoName || '',
      executor: p.build?.executor || p.executorPreference || 'local',
      branch: p.build?.branch || '',
      needsAttention,
      attentionReason: String(
        p.build?.autoVerifyReason ||
          p.build?.crossReviewReason ||
          p.build?.recoveryState ||
          '',
      ).trim(),
      lastSteeringNote: lastNote,
      isDefault,
    };
  });

  const boardReadyItems = collectPerRepoBalancedSlice(readyProposals, 2, 2, allowedRepoKeys).map(({ item: p, isDefault }) => ({
    id: p.id,
    title: p.title || p.id,
    repoName: p.repoName || '',
    branch: p.build?.branch || '',
    diffLines: Number(p.build?.diffLines || 0),
    crossReviewApproved: p.build?.crossReviewStatus === 'approved',
    isDefault,
  }));

  const boardQueuedItems = collectPerRepoBalancedSlice(queuedProposals, 2, 2, allowedRepoKeys).map(({ item: p, isDefault }) => ({
    id: p.id,
    title: p.title || p.id,
    repoName: p.repoName || '',
    deferredReason: String(p.queue?.deferredReason || p.queue?.reason || '').trim(),
    forTomorrow: Boolean(p.queue?.forTomorrow),
    isDefault,
  }));

  const trainDisplayItems = collectPerRepoBalancedSlice(trainItems, 4, 4, allowedRepoKeys).map(({ item: it, isDefault }) => ({
    proposalId: it.proposalId,
    title: it.title || it.proposalId,
    repoName: it.repoName || '',
    branch: it.branch || '',
    status: it.status || 'pending',
    commitsBehind: Number(it.commitsBehind || 0),
    diffLines: Number(it.diffLines || 0),
    canHeal: Boolean(it.canHeal),
    reason: String(it.reason || it.conflictSummary || '').trim(),
    isDefault,
  }));

  const backlogDisplayItems = collectPerRepoBalancedSlice(openWorkNodes, 4, 4, allowedRepoKeys).map(({ item: n, isDefault }) => {
    const meta = extractWorkNodeMeta(n);
    return {
      id: n.id,
      title: n.title || n.id,
      repoName: n.repoName || '',
      source: meta.source,
      rawSource: meta.rawSource,
      priority: Number(n.priority || 2),
      file: meta.file,
      symbol: meta.symbol,
      isDefault,
    };
  });

  const liveHumanBalanced = collectPerRepoBalancedSlice(liveHuman, 2, 2, allowedRepoKeys).map(({ item: s, isDefault }) => ({
    id: s.id,
    title: s.title,
    repoName: s.repoName || '',
    phase: s.phase,
    toolName: s.toolName || '',
    needsYouReason: s.needsYouReason || '',
    isDefault,
  }));

  const liveAiBalanced = collectPerRepoBalancedSlice(liveAi, 3, 3, allowedRepoKeys).map(({ item: s, isDefault }) => ({
    id: s.id,
    kind: s.kind,
    title: s.title,
    repoName: s.repoName || '',
    swarmName: s.swarmName || '',
    workerName: s.workerName || '',
    phase: s.phase,
    proposalId: s.proposalId || '',
    lastSteeringNote: s.lastSteeringNote || '',
    canSteer: Boolean(s.canSteer),
    isDefault,
  }));

  const settingsSummary = {
    mode: state.mode || config.mode || 'propose',
    autoBuildMaxSize: autoship.autoBuildMaxSize,
    autoMergeMaxSize: autoship.autoMergeMaxSize,
    autoMergeMinConfidence: autoship.autoMergeMinConfidence,
    autoMergeMaxDiffLines: autoship.autoMergeMaxDiffLines,
    requireCrossReview: autoship.requireCrossReview,
    executorMode: executor.mode,
    fleetOS: executor.fleetOS,
    fallbackToLocal: executor.fallbackToLocal,
    runningBuilds: budget.runningBuilds,
    maxConcurrentBuilds: budget.maxConcurrentBuilds,
    agyTokensUsed: budget.agyTokensUsed,
    agyTokensCap: budget.agyTokensCap,
    decisionTokensUsed: budget.decisionTokensUsed,
    decisionTokensCap: budget.decisionTokensCap,
    decisionCallsUsed: budget.decisionCallsUsed,
    decisionCallsCap: budget.decisionCallsCap,
    tokenLimitOverflow: budget.tokenLimitOverflow,
    watchedProjectsCount: watchedProjects.length,
    tasteRulesCount: tasteRules.length,
  };

  const { suggestedActions, askQuestionFlow } = buildViewActionsAndFlow({
    activeView,
    repoFlag,
    liveAi,
    attentionBuilds,
    inboxProposals,
    inboxItems,
    boardActiveItems,
    boardReadyItems,
    queuedProposals,
    trainItems,
    trainDisplayItems,
    trainRunnable,
    trainNeedsHeal,
    trainNeedsAudit,
    wave1Items,
    wave1CanLaunch,
    openWorkNodes,
    backlogDisplayItems,
    pendingFeedbackBlocks,
    staleProposals,
    settingsSummary,
    authAlert,
  });

  return {
    view: activeView,
    mode: settingsSummary.mode,
    repoFilter,
    authAlert,
    counts: {
      liveHuman: liveHuman.length,
      recentHuman: recentHuman.length,
      liveAi: liveAi.length,
      inbox: inboxProposals.length,
      queued: queuedProposals.length,
      building: buildingProposals.length,
      ready: readyProposals.length,
      attention: attentionBuilds.length,
      stale: staleProposals.length,
      pendingFeedback: pendingFeedbackBlocks.length,
      liveCollisions: liveCollisions.length,
      deferredOverlaps,
      backlogOpen: openWorkNodes.length,
    },
    needsYou: needsYouItems,
    liveHuman: liveHumanBalanced,
    liveAi: liveAiBalanced,
    inbox: {
      total: inboxProposals.length,
      items: inboxItems,
    },
    board: {
      active: boardActiveItems,
      ready: boardReadyItems,
      queued: boardQueuedItems,
    },
    mergeTrain: {
      totalReady: trainItems.length,
      cleanCount: trainClean,
      needsHealCount: trainNeedsHeal,
      needsAuditCount: trainNeedsAudit,
      conflictedCount: trainConflicted,
      runnableCount: trainRunnable,
      items: trainDisplayItems,
    },
    wave1: {
      count: wave1Items.length,
      laterWavesCount: laterWaveItems.length,
      canLaunchNow: wave1CanLaunch,
      availabilityReason: wave1Reason,
      slotsFull: settingsSummary.runningBuilds >= settingsSummary.maxConcurrentBuilds,
      items: wave1Items.slice(0, 3).map((it) => ({
        id: it.id || it.proposalId || '',
        title: it.title || '',
        repoName: it.repoName || '',
      })),
    },
    backlog: {
      totalOpen: openWorkNodes.length,
      items: backlogDisplayItems,
    },
    settings: settingsSummary,
    filterRepos: filterRepos.map((r) => r.label),
    repoCounts,
    activeRepos: Array.isArray(monitor?.summary?.activeRepos)
      ? monitor.summary.activeRepos.filter((r) => r && matchesRepoFilter(r, repoFilter)).slice(0, 5)
      : [],
    suggestedActions: suggestedActions.slice(0, 6),
    askQuestionFlow,
  };
}

function buildViewActionsAndFlow({
  activeView,
  repoFlag,
  liveAi,
  attentionBuilds,
  inboxProposals,
  inboxItems,
  boardActiveItems,
  boardReadyItems,
  queuedProposals,
  trainItems,
  trainDisplayItems,
  trainRunnable,
  trainNeedsHeal,
  trainNeedsAudit,
  wave1Items,
  wave1CanLaunch,
  openWorkNodes,
  backlogDisplayItems,
  pendingFeedbackBlocks,
  staleProposals,
  settingsSummary,
  authAlert = { needsReauth: false, kind: '', unscoredCount: 0, command: 'gcloud auth application-default login' },
}) {
  const suggestedActions = [];

  if (activeView === 'inbox') {
    if (inboxItems[0]) {
      const topTitle = sanitizeOptionText(truncateText(inboxItems[0].title, 28));
      suggestedActions.push({
        id: 'build_top_inbox',
        label: `Build "${topTitle}"`,
        command: `build ${inboxItems[0].id}`,
        description: 'Start an isolated worktree build for the top-ranked idea.',
      });
      suggestedActions.push({
        id: 'refine_top_inbox',
        label: `Refine "${sanitizeOptionText(truncateText(inboxItems[0].title, 24))}" with note`,
        command: `refine ${inboxItems[0].id} --instructions "<your instructions>"`,
        description: 'Rewrite the top proposal incorporating your guidance before building.',
        inputSpec: {
          kind: 'text',
          prompt: `How should "${sanitizeOptionText(truncateText(inboxItems[0].title, 36))}" be adjusted?`,
          commandTemplate: `refine ${inboxItems[0].id} --instructions "{{input}}"`,
        },
      });
    }
    if (inboxProposals.length > 1) {
      suggestedActions.push({
        id: 'batch_triage_inbox',
        label: `Multi-select ideas to build or discard (${inboxProposals.length})`,
        command: 'build <id> | queue add <id> | discard <id>',
        description: 'Select one or more top proposals via multi-select ask_question.',
        inputSpec: { kind: 'multi_select', target: 'inbox' },
      });
    }
    suggestedActions.push({
      id: 'scan_now',
      label: 'Scan sessions & branches now',
      command: 'scan',
      description: 'Harvest fresh ideas and score with gemini-decision-2.',
    });
    const staleOrDiscardCount = pendingFeedbackBlocks.length + staleProposals.length;
    const reviewDiscardedCmd = pendingFeedbackBlocks.length > 0 ? 'feedback list' : `status${repoFlag}`;
    if (staleOrDiscardCount > 0) {
      suggestedActions.push({
        id: 'review_discarded',
        label: `Review stale / discarded (${staleOrDiscardCount})`,
        command: reviewDiscardedCmd,
        description: 'Restore items or tell Taste Memory why they were skipped.',
      });
    }
    suggestedActions.push({
      id: 'open_overview',
      label: 'Back to Mission Control',
      command: `chat-card --view overview${repoFlag}`,
      description: 'Return to live You vs AI streams.',
    });

    const questions = [];
    const optionMappings = { items: {}, actions: {} };
    if (inboxItems.length > 0) {
      const itemOpts = inboxItems.slice(0, 4).map((p, idx) => {
        const meta = [
          sanitizeOptionText(p.size),
          sanitizeOptionText(p.confidence),
          sanitizeOptionText(p.repoName),
        ]
          .filter(Boolean)
          .join(' · ');
        const opt = `${idx + 1}. ${formatDistinguishableOptionTitle(p.title, { max: 38 })} [${meta}]`;
        optionMappings.items[opt] = p.id;
        return opt;
      });
      itemOpts.push('None — only run action below');
      questions.push({
        question: 'Select Inbox ideas to act on',
        is_multi_select: true,
        options: itemOpts,
      });

      const actionOpts = [
        'Build selected now',
        'Add selected to queue',
        'Rate up (+1)',
        'Discard selected',
      ];
      optionMappings.actions['Build selected now'] = { commandTemplate: 'build {{id}}', perItem: true };
      optionMappings.actions['Add selected to queue'] = { commandTemplate: 'queue add {{id}}', perItem: true };
      optionMappings.actions['Rate up (+1)'] = { commandTemplate: 'rate {{id}} up', perItem: true };
      optionMappings.actions['Discard selected'] = { commandTemplate: 'discard {{id}}', perItem: true };
      if (staleOrDiscardCount > 0) {
        const reviewLbl = `Review stale / discarded (${staleOrDiscardCount})`;
        actionOpts.push(reviewLbl);
        optionMappings.actions[reviewLbl] = { command: reviewDiscardedCmd };
      }
      actionOpts.push('Scan for fresh ideas');
      optionMappings.actions['Scan for fresh ideas'] = { command: 'scan' };
      actionOpts.push('Back to Mission Control');
      optionMappings.actions['Back to Mission Control'] = { command: `chat-card --view overview${repoFlag}` };

      questions.push({
        question: 'Action for selected ideas (pick Other to type custom refine instructions)',
        is_multi_select: false,
        options: actionOpts,
      });
    } else {
      const emptyOpts = [
        '(Recommended) Scan sessions & branches now',
        'Open Backlog & Waves',
        'Open Flow Board',
        'Back to Mission Control',
      ];
      optionMappings.actions['Scan sessions & branches now'] = { command: 'scan' };
      optionMappings.actions['Open Backlog & Waves'] = { command: `chat-card --view backlog${repoFlag}` };
      optionMappings.actions['Open Flow Board'] = { command: `chat-card --view board${repoFlag}` };
      optionMappings.actions['Back to Mission Control'] = { command: `chat-card --view overview${repoFlag}` };
      questions.push({
        question: 'Inbox is clear. What would you like to do?',
        is_multi_select: false,
        options: emptyOpts,
      });
    }
    return { suggestedActions, askQuestionFlow: { view: 'inbox', questions, optionMappings } };
  }

  if (activeView === 'board') {
    const firstAttention = boardActiveItems.find((b) => b.needsAttention);
    const firstActive = boardActiveItems[0];
    const firstReady = boardReadyItems[0];
    if (firstAttention) {
      const attTitle = sanitizeOptionText(truncateText(firstAttention.title, 28));
      suggestedActions.push({
        id: 'check_attention',
        label: `Verify "${attTitle}"`,
        command: `check ${firstAttention.id}`,
        description: 'Run Silent Flush tests & cross-model review gate.',
      });
      suggestedActions.push({
        id: 'review_attention',
        label: `Run cross-family review on "${sanitizeOptionText(truncateText(firstAttention.title, 22))}"`,
        command: `review ${firstAttention.id}`,
        description: 'Run opposite-family review on this worktree.',
      });
    }
    if (firstActive) {
      const actTitle = sanitizeOptionText(truncateText(firstActive.title, 24));
      suggestedActions.push({
        id: 'add_guidance_note',
        label: `Add note to "${actTitle}"`,
        command: `note ${firstActive.id} "<your guidance>"`,
        description: 'Attach guidance to the worktree brief for next resume/revision.',
        inputSpec: {
          kind: 'text',
          prompt: `Guidance note for "${sanitizeOptionText(truncateText(firstActive.title, 36))}"`,
          commandTemplate: `note ${firstActive.id} "{{input}}"`,
        },
      });
      suggestedActions.push({
        id: 'takeover_build',
        label: `Takeover brief for "${actTitle}"`,
        command: `takeover ${firstActive.id}`,
        description: 'Hand this AI worktree back into your human chat with diff/test context.',
      });
    }
    if (firstReady) {
      suggestedActions.push({
        id: 'open_train',
        label: `Open Merge Train (${boardReadyItems.length} ready)`,
        command: `chat-card --view train${repoFlag}`,
        description: 'Inspect merge readiness and run sequential merges.',
      });
    }
    if (queuedProposals.length > 0 && suggestedActions.length < 5) {
      suggestedActions.push({
        id: 'drain_queue',
        label: `Inspect / drain queue (${queuedProposals.length} waiting)`,
        command: 'queue list',
        description: 'Promote, reorder, or drain queued builds.',
      });
    }
    if (suggestedActions.length === 0) {
      // Avoid empty-board dead-end by offering Inbox, Backlog, and Scan
      suggestedActions.push({
        id: 'open_inbox',
        label: `Open Inbox (${inboxProposals.length} ideas)`,
        command: `chat-card --view inbox${repoFlag}`,
        description: 'Pick ideas to start building.',
      });
      suggestedActions.push({
        id: 'open_backlog',
        label: `Open Backlog & Waves (${openWorkNodes.length} open)`,
        command: `chat-card --view backlog${repoFlag}`,
        description: 'Launch Wave 1 or promote backlog items.',
      });
      suggestedActions.push({
        id: 'scan_now',
        label: 'Scan sessions & branches now',
        command: 'scan',
        description: 'Harvest fresh speculative candidates.',
      });
    }
    suggestedActions.push({
      id: 'open_overview',
      label: 'Back to Mission Control',
      command: `chat-card --view overview${repoFlag}`,
      description: 'Return to live You vs AI streams.',
    });

    const optionMappings = { actions: {}, noteTargetId: firstActive?.id || '' };
    const boardActionOptions = suggestedActions.slice(0, 5).map((a) => {
      optionMappings.actions[a.label] = { command: a.command, inputSpec: a.inputSpec || null };
      return a.label;
    });
    const questions = [
      {
        question: firstActive || firstReady || queuedProposals.length > 0 ? 'Flow Board action' : 'Flow Board is empty. Where next?',
        is_multi_select: false,
        options: boardActionOptions,
      },
    ];
    if (firstActive) {
      questions.push({
        question: `Also attach a guidance note to "${sanitizeOptionText(truncateText(firstActive.title, 32))}"? (Choose Other to type custom text)`,
        is_multi_select: false,
        options: [
          'No note — run action above only',
          'Focus on unit tests and edge cases first',
          'Keep the diff minimal and strictly scoped',
          'Pause after current step and summarize status',
        ],
      });
      optionMappings.noteCommandTemplate = `note ${firstActive.id} "{{input}}"`;
    }
    return { suggestedActions, askQuestionFlow: { view: 'board', questions, optionMappings } };
  }

  if (activeView === 'train') {
    if (trainRunnable > 0) {
      suggestedActions.push({
        id: 'run_merge_train',
        label: `Run merge train (${trainRunnable} ready)`,
        command: `merge-train run${repoFlag}`,
        description: 'Sequentially merge clean branches and auto-rebase drifted ones.',
      });
    }
    const firstHeal = trainDisplayItems.find((i) => i.canHeal);
    if (firstHeal) {
      suggestedActions.push({
        id: 'heal_branch',
        label: `Heal & re-check "${sanitizeOptionText(truncateText(firstHeal.title, 26))}"`,
        command: `merge-train heal ${firstHeal.proposalId}`,
        description: 'Rebase onto live base branch and re-run Silent Flush verification.',
      });
    }
    const firstAudit = trainDisplayItems.find((i) => i.status === 'needs_audit');
    if (firstAudit) {
      suggestedActions.push({
        id: 'audit_branch',
        label: `Run cross-family audit on "${sanitizeOptionText(truncateText(firstAudit.title, 22))}"`,
        command: `audit ${firstAudit.proposalId}`,
        description: 'Run opposite-family cross-review before merging.',
      });
    }
    const firstClean = trainDisplayItems.find((i) => i.status === 'clean');
    if (firstClean) {
      suggestedActions.push({
        id: 'merge_single',
        label: `Merge "${sanitizeOptionText(truncateText(firstClean.title, 28))}" only`,
        command: `merge ${firstClean.proposalId}`,
        description: 'Merge just this clean verified branch into target branch.',
      });
    }
    suggestedActions.push({
      id: 'open_board',
      label: 'Open Flow Board',
      command: `chat-card --view board${repoFlag}`,
      description: 'Inspect active and queued builds.',
    });
    if (trainItems.length === 0) {
      suggestedActions.push({
        id: 'open_inbox',
        label: `Open Inbox (${inboxProposals.length} ideas)`,
        command: `chat-card --view inbox${repoFlag}`,
        description: 'Pick ideas to build or queue.',
      });
      suggestedActions.push({
        id: 'open_backlog',
        label: `Open Backlog & Waves (${openWorkNodes.length} open)`,
        command: `chat-card --view backlog${repoFlag}`,
        description: 'Launch Wave 1 or promote backlog items.',
      });
    }
    suggestedActions.push({
      id: 'open_overview',
      label: 'Back to Mission Control',
      command: `chat-card --view overview${repoFlag}`,
      description: 'Return to live You vs AI streams.',
    });

    const optionMappings = { actions: {} };
    const trainOptions = suggestedActions.slice(0, 5).map((a, idx) => {
      optionMappings.actions[a.label] = { command: a.command };
      return idx === 0 && a.id === 'run_merge_train' ? `(Recommended) ${a.label}` : a.label;
    });
    return {
      suggestedActions,
      askQuestionFlow: {
        view: 'train',
        questions: [
          {
            question: trainItems.length > 0 ? 'Merge Train action' : 'Merge Train is empty. Where next?',
            is_multi_select: false,
            options: trainOptions,
          },
        ],
        optionMappings,
      },
    };
  }

  if (activeView === 'backlog') {
    if (wave1CanLaunch) {
      suggestedActions.push({
        id: 'launch_wave_1',
        label: `Launch Wave 1 (${wave1Items.length} conflict-free)`,
        command: `schedule launch-wave${repoFlag}`,
        description: 'Start conflict-free parallel builds up to available slots.',
      });
    }
    if (backlogDisplayItems.length > 0) {
      suggestedActions.push({
        id: 'promote_backlog',
        label: `Promote selected backlog items (${openWorkNodes.length} open)`,
        command: 'work-graph promote <id>',
        description: 'Promote selected Work Nodes into the Inbox (or build immediately).',
        inputSpec: { kind: 'multi_select', target: 'backlog' },
      });
    }
    suggestedActions.push({
      id: 'add_backlog_item',
      label: 'Add new backlog item',
      command: 'backlog add <repo> "<title>"',
      description: 'Capture a new task into the dependency-ordered backlog.',
      inputSpec: {
        kind: 'text',
        prompt: 'What backlog item should I add? (Include repo name if not the current workspace)',
        commandTemplate: 'backlog add <repo> "{{input}}"',
      },
    });
    suggestedActions.push({
      id: 'reconcile_backlog',
      label: 'Reconcile closed commits',
      command: `work-graph reconcile${repoFlag}`,
      description: 'Auto-close items already landed on main via zero-LLM commit reconciliation.',
    });
    suggestedActions.push({
      id: 'open_overview',
      label: 'Back to Mission Control',
      command: `chat-card --view overview${repoFlag}`,
      description: 'Return to live You vs AI streams.',
    });

    const questions = [];
    const optionMappings = { items: {}, actions: {} };
    if (backlogDisplayItems.length > 0) {
      // Match Inbox order: select items first, then pick the action
      const itemOpts = backlogDisplayItems.slice(0, 4).map((n, idx) => {
        const meta = [n.source, sanitizeOptionText(n.repoName)].filter(Boolean).join(' · ');
        const titlePart = formatDistinguishableOptionTitle(n.title, {
          symbol: n.symbol,
          file: n.file,
          max: 40,
        });
        const opt = `${idx + 1}. ${titlePart} [${meta}]`;
        optionMappings.items[opt] = n.id;
        return opt;
      });
      itemOpts.push('None — only run action below');
      questions.push({
        question: 'Select open backlog items to promote or build',
        is_multi_select: true,
        options: itemOpts,
      });
    }

    const actionOpts = [];
    if (wave1CanLaunch) {
      const lbl = `Launch Wave 1 (${wave1Items.length} conflict-free)`;
      actionOpts.push(`(Recommended) ${lbl}`);
      optionMappings.actions[lbl] = { command: `schedule launch-wave${repoFlag}` };
    }
    if (backlogDisplayItems.length > 0) {
      actionOpts.push('Promote selected items to Inbox');
      optionMappings.actions['Promote selected items to Inbox'] = {
        commandTemplate: 'work-graph promote {{id}}',
        perItem: true,
      };
      actionOpts.push('Promote & build selected items');
      optionMappings.actions['Promote & build selected items'] = {
        commandTemplate: 'work-graph promote {{id}} --build',
        perItem: true,
      };
    }
    actionOpts.push('Reconcile closed commits');
    optionMappings.actions['Reconcile closed commits'] = { command: `work-graph reconcile${repoFlag}` };
    actionOpts.push('Back to Mission Control');
    optionMappings.actions['Back to Mission Control'] = { command: `chat-card --view overview${repoFlag}` };

    questions.push({
      question: 'Backlog & Waves action (pick Other to type a new backlog item directly)',
      is_multi_select: false,
      options: actionOpts,
    });
    return { suggestedActions, askQuestionFlow: { view: 'backlog', questions, optionMappings } };
  }

  if (activeView === 'settings') {
    const nextMode = settingsSummary.mode === 'auto-budget' ? 'propose' : 'auto-budget';
    suggestedActions.push({
      id: 'toggle_mode',
      label: `Switch mode to ${nextMode}`,
      command: `mode ${nextMode}`,
      description:
        nextMode === 'auto-budget'
          ? 'Allow eligible ideas to auto-build within daily token limits.'
          : 'Pause automatic speculative builds and keep Inbox propose-only.',
    });
    suggestedActions.push({
      id: 'update_autoship',
      label: `Adjust autoship caps (build ${settingsSummary.autoBuildMaxSize} / merge ${settingsSummary.autoMergeMaxSize})`,
      command: 'autoship <off|XS|S|M> --merge <off|XS|S>',
      description: 'Configure Stage-1 auto-build and Stage-2 auto-merge ceilings.',
      inputSpec: { kind: 'form', target: 'settings' },
    });
    suggestedActions.push({
      id: 'update_executor',
      label: `Switch executor (current: ${settingsSummary.executorMode})`,
      command: 'executor <local|hybrid|fleet>',
      description: 'Choose local worktrees, hybrid offload, or remote agy-fleet workers.',
    });
    suggestedActions.push({
      id: 'update_budget',
      label: `Adjust daily limits (${formatCompactCount(settingsSummary.agyTokensCap)} AGY / ${settingsSummary.maxConcurrentBuilds} slots)`,
      command: 'budget --tokens <N> --concurrent <N> --overflow <drop|queue_next_day>',
      description: 'Update AGY/Decisions daily caps, overflow behavior, or parallel slots.',
      inputSpec: {
        kind: 'text',
        prompt: 'Specify new budget settings (e.g. "tokens 600k, concurrent 3, overflow queue_next_day")',
        commandTemplate: 'budget {{input}}',
      },
    });
    suggestedActions.push({
      id: 'open_overview',
      label: 'Back to Mission Control',
      command: `chat-card --view overview${repoFlag}`,
      description: 'Return to live You vs AI streams.',
    });

    const curMode = settingsSummary.mode;
    const curBuild = settingsSummary.autoBuildMaxSize;
    const curMerge = settingsSummary.autoMergeMaxSize;
    const curExec = settingsSummary.executorMode;
    const questions = [
      {
        question: `Operating mode (current: ${curMode}) — pick Other to type custom token/concurrency budget`,
        is_multi_select: false,
        options: [
          `Keep current (${curMode})`,
          ...(curMode !== 'propose' ? ['propose (review before building)'] : []),
          ...(curMode !== 'auto-budget' ? ['auto-budget (auto-build eligible ideas)'] : []),
        ],
      },
      {
        question: `Stage-1 auto-build ceiling (current: ${curBuild})`,
        is_multi_select: false,
        options: [
          `Keep current (${curBuild})`,
          ...['off', 'XS', 'S', 'M'].filter((v) => v !== curBuild),
        ],
      },
      {
        question: `Stage-2 auto-merge ceiling (current: ${curMerge})`,
        is_multi_select: false,
        options: [
          `Keep current (${curMerge})`,
          ...['off', 'XS', 'S'].filter((v) => v !== curMerge),
        ],
      },
      {
        question: `Build executor (current: ${curExec})`,
        is_multi_select: false,
        options: [
          `Keep current (${curExec})`,
          ...['local', 'hybrid', 'fleet'].filter((v) => v !== curExec),
        ],
      },
    ];
    const optionMappings = {
      fields: [
        { questionIndex: 0, commandTemplate: 'mode {{value}}' },
        { questionIndex: 1, commandTemplate: 'autoship {{value}}' },
        { questionIndex: 2, commandTemplate: 'autoship --merge {{value}}' },
        { questionIndex: 3, commandTemplate: 'executor {{value}}' },
      ],
    };
    return { suggestedActions, askQuestionFlow: { view: 'settings', questions, optionMappings } };
  }

  // Default: `overview` (Mission Control)
  if (authAlert?.needsReauth) {
    suggestedActions.push({
      id: 'rescore_after_reauth',
      label:
        authAlert.unscoredCount > 0
          ? `Re-check auth & score ${authAlert.unscoredCount} pending ideas`
          : 'Re-check auth & scan now',
      command: 'scan',
      description: 'After running `gcloud auth application-default login`, verify ADC and score pending proposals.',
    });
  }
  if (trainRunnable > 0) {
    suggestedActions.push({
      id: 'run_merge_train',
      label: `Run merge train (${trainRunnable} ready)`,
      command: `merge-train run${repoFlag}`,
      description: 'Sequentially merge clean branches and auto-rebase drifted ones.',
    });
  } else if (trainNeedsHeal > 0 && trainItems.find((i) => i.canHeal)) {
    const firstHeal = trainItems.find((i) => i.canHeal);
    suggestedActions.push({
      id: 'heal_branch',
      label: `Heal & re-check "${sanitizeOptionText(truncateText(firstHeal.title, 28))}"`,
      command: `merge-train heal ${firstHeal.proposalId}`,
      description: 'Rebase onto live base branch and re-run Silent Flush tests.',
    });
  } else if (trainNeedsAudit > 0 && trainItems.find((i) => i.status === 'needs_audit')) {
    const firstAudit = trainItems.find((i) => i.status === 'needs_audit');
    suggestedActions.push({
      id: 'audit_branch',
      label: `Run cross-family audit on "${sanitizeOptionText(truncateText(firstAudit.title, 24))}"`,
      command: `audit ${firstAudit.proposalId}`,
      description: 'Run opposite-family cross-review before merging.',
    });
  }

  if (wave1CanLaunch) {
    suggestedActions.push({
      id: 'launch_wave_1',
      label: `Launch Wave 1 (${wave1Items.length} conflict-free)`,
      command: `schedule launch-wave${repoFlag}`,
      description: 'Start conflict-free parallel builds up to available slots.',
    });
  }

  const firstRunningBuild = liveAi.find((s) => s.canSteer && s.proposalId);
  if (firstRunningBuild) {
    suggestedActions.push({
      id: 'add_guidance_note',
      label: `Add note to "${sanitizeOptionText(truncateText(firstRunningBuild.title, 28))}"`,
      command: `note ${firstRunningBuild.proposalId} "<your guidance>"`,
      description: 'Attach guidance to the worktree brief for next resume/revision.',
      inputSpec: {
        kind: 'text',
        prompt: `What guidance note should I save for "${sanitizeOptionText(truncateText(firstRunningBuild.title, 36))}"?`,
        commandTemplate: `note ${firstRunningBuild.proposalId} "{{input}}"`,
      },
    });
  }

  if (attentionBuilds.length > 0) {
    const reviewLabel =
      attentionBuilds.length === 1
        ? '1 build needs review'
        : `${attentionBuilds.length} builds need review`;
    suggestedActions.push({
      id: 'inspect_attention',
      label: `Open Flow Board (${reviewLabel})`,
      command: `chat-card --view board${repoFlag}`,
      description: 'Review attention/paused builds and choose Verify, Resume, or Discard.',
    });
  } else if (boardActiveItems.length > 0 || queuedProposals.length > 0) {
    suggestedActions.push({
      id: 'open_board',
      label: `Open Flow Board (${boardActiveItems.length} active · ${queuedProposals.length} queued)`,
      command: `chat-card --view board${repoFlag}`,
      description: 'Inspect active builds, add notes, or drain queue.',
    });
  }

  if (trainItems.length > 0 && trainRunnable === 0 && !suggestedActions.some((a) => a.id === 'heal_branch' || a.id === 'audit_branch')) {
    suggestedActions.push({
      id: 'open_train',
      label: `Open Merge Train (${trainItems.length} ready)`,
      command: `chat-card --view train${repoFlag}`,
      description: 'Inspect merge readiness and resolve train blockers.',
    });
  }

  if (inboxProposals.length > 0 && suggestedActions.length < 4) {
    suggestedActions.push({
      id: 'triage_inbox',
      label: `Open Inbox (${inboxProposals.length} ideas)`,
      command: `chat-card --view inbox${repoFlag}`,
      description: 'Multi-select top ideas to build, queue, refine, rate, or discard.',
    });
  }

  if (openWorkNodes.length > 0 && suggestedActions.length < 5) {
    suggestedActions.push({
      id: 'browse_backlog',
      label: `Open Backlog & Waves (${openWorkNodes.length} open)`,
      command: `chat-card --view backlog${repoFlag}`,
      description: 'Launch Wave 1, promote Work Nodes, or add a new backlog item.',
    });
  }

  if (suggestedActions.length < 5) {
    suggestedActions.push({
      id: 'open_settings',
      label: `Settings & Budget (${settingsSummary.mode})`,
      command: `chat-card --view settings${repoFlag}`,
      description: 'Configure mode, autoship ceilings, executor, and daily limits.',
    });
  }

  if (suggestedActions.length < 2) {
    suggestedActions.push({
      id: 'scan_now',
      label: 'Scan sessions & branches now',
      command: 'scan',
      description: 'Harvest fresh candidates and score with gemini-decision-2.',
    });
  }

  const optionMappings = { actions: {} };
  const overviewOptions = suggestedActions.slice(0, 5).map((a, idx) => {
    optionMappings.actions[a.label] = { command: a.command, inputSpec: a.inputSpec || null };
    return idx === 0 && (a.id === 'run_merge_train' || a.id === 'launch_wave_1')
      ? `(Recommended) ${a.label}`
      : a.label;
  });
  return {
    suggestedActions,
    askQuestionFlow: {
      view: 'overview',
      questions: [
        {
          question: 'Mission Control — pick an action or switch screens (choose Other to run any command)',
          is_multi_select: false,
          options: overviewOptions,
        },
      ],
      optionMappings,
    },
  };
}

function renderScreenTabBar(s) {
  const views = [
    { id: 'overview', label: 'Mission' },
    { id: 'inbox', label: 'Inbox' },
    { id: 'board', label: 'Board' },
    { id: 'train', label: 'Train' },
    { id: 'backlog', label: 'Backlog' },
    { id: 'settings', label: 'Settings' },
  ];
  const buttons = views
    .map((t) => {
      const isActive = s.view === t.id;
      return `<button type="button" role="tab" id="tab-${t.id}" data-tab="${t.id}" aria-selected="${isActive ? 'true' : 'false'}" tabindex="${isActive ? '0' : '-1'}" class="spec-tab shrink-0 px-1.5 py-1 bg-transparent border-0 text-xs cursor-pointer">${escapeHtml(t.label)}</button>`;
    })
    .join('');

  return `<div role="tablist" aria-label="Speculative views" class="flex items-center gap-1 overflow-x-auto whitespace-nowrap border-b border-[var(--card-border)] text-xs min-w-0">${buttons}</div>`;
}

function normalizeRepoFilterKey(raw = '') {
  return String(raw ?? '')
    .replace(/[\r\n\u2028\u2029]/g, ' ')
    .trim()
    .toLowerCase();
}

function repoAttr(repoName = '') {
  return escapeHtml(normalizeRepoFilterKey(repoName));
}

function renderOverviewBody(s) {
  const c = s.counts;
  const hasUrgent = c.liveCollisions > 0 || s.needsYou.length > 0;
  const humanDefaultCap = 2;
  const aiDefaultCap = 3;
  const defaultHumanShown = s.liveHuman.filter((x) => x.isDefault !== false).length;
  const defaultAiShown = s.liveAi.filter((x) => x.isDefault !== false).length;
  const humanMore = Math.max(0, c.liveHuman - defaultHumanShown);
  const aiMore = Math.max(0, c.liveAi - defaultAiShown);

  const renderHumanRows = () => {
    if (s.liveHuman.length === 0) {
      return `<p class="text-xs text-[var(--muted-foreground)]">${
        c.recentHuman > 0
          ? `No active chat right now (${c.recentHuman} recent).`
          : 'No active human chats.'
      }</p>`;
    }
    const items = s.liveHuman
      .map((st, idx) => {
        const badge = formatPhaseBadge(st);
        const repoPart = st.repoName
          ? `<span class="font-mono text-[var(--muted-foreground)]">${escapeHtml(truncateText(st.repoName, 18))}</span>`
          : '';
        const isOverflow = st.isDefault === false || (st.isDefault === undefined && idx >= humanDefaultCap);
        const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
        return `
          <div data-repo-item="${repoAttr(st.repoName)}"${hiddenAttr} class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-medium text-[var(--foreground)] truncate">${escapeHtml(truncateText(st.title, 44))}</span>
              <span class="shrink-0 font-medium ${toneTextClass(badge.tone)}">${escapeHtml(badge.label)}</span>
            </div>
            ${repoPart ? `<div class="text-xs mt-0.5 truncate">${repoPart}</div>` : ''}
          </div>`;
      })
      .join('');
    const footerParts = [];
    if (humanMore > 0) footerParts.push(`+${humanMore} live`);
    if (c.recentHuman > 0) footerParts.push(`${c.recentHuman} recent`);
    const footHidden = footerParts.length === 0 ? ' hidden' : '';
    const foot = `<p data-more-footer="1"${footHidden} class="text-xs text-[var(--muted-foreground)] pt-1">${escapeHtml(footerParts.join(' · '))}</p>`;
    return `${items}<p data-filter-empty="1" hidden class="text-xs text-[var(--muted-foreground)]">No active human chats in this repo.</p>${foot}`;
  };

  const renderAiRows = () => {
    if (s.liveAi.length === 0) {
      return `<p class="text-xs text-[var(--muted-foreground)]">${
        c.queued > 0
          ? `No AI agents running (${c.queued} waiting in queue).`
          : 'No AI agents running right now.'
      }</p>`;
    }
    const items = s.liveAi
      .map((st, idx) => {
        const badge = formatPhaseBadge(st);
        const kindLbl = formatAiKindLabel(st);
        const subMeta = [kindLbl, st.repoName ? truncateText(st.repoName, 18) : ''].filter(Boolean).join(' · ');
        const noteHtml = st.lastSteeringNote
          ? `<div class="text-xs text-[var(--warning)] truncate mt-0.5">Note: ${escapeHtml(truncateText(st.lastSteeringNote, 40))}</div>`
          : '';
        const isOverflow = st.isDefault === false || (st.isDefault === undefined && idx >= aiDefaultCap);
        const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
        return `
          <div data-repo-item="${repoAttr(st.repoName)}"${hiddenAttr} class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-medium text-[var(--foreground)] truncate">${escapeHtml(truncateText(st.title, 42))}</span>
              <span class="shrink-0 font-medium ${toneTextClass(badge.tone)}">${escapeHtml(badge.label)}</span>
            </div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5 truncate">${escapeHtml(subMeta)}</div>
            ${noteHtml}
          </div>`;
      })
      .join('');
    const footHidden = aiMore <= 0 ? ' hidden' : '';
    const foot = `<p data-more-footer="1"${footHidden} class="text-xs text-[var(--muted-foreground)] pt-1">${aiMore > 0 ? `+${aiMore} more AI agent${aiMore === 1 ? '' : 's'} running` : ''}</p>`;
    return `${items}<p data-filter-empty="1" hidden class="text-xs text-[var(--muted-foreground)]">No AI agents running in this repo.</p>${foot}`;
  };

  const needsYouBanner = `<div id="overview-needs-you"${hasUrgent ? '' : ' hidden'} class="px-2.5 py-1.5 rounded-md border border-[var(--card-border)] bg-[var(--card)] flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <span id="overview-needs-you-label" class="font-semibold ${c.liveCollisions > 0 ? 'text-[var(--error)]' : 'text-[var(--warning)]'}">Needs you</span>
        <span id="overview-needs-you-text" class="text-[var(--foreground)]">${escapeHtml(s.needsYou.join(' · '))}</span>
      </div>`;

  return `
    <div class="space-y-2.5 min-w-0">
      ${needsYouBanner}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
        <section data-filter-section="human" data-section-limit="${humanDefaultCap}" class="border-l-2 border-[var(--primary)] pl-2.5 min-w-0" aria-label="You human streams">
          <div class="flex items-center justify-between text-xs pb-1">
            <span class="font-semibold uppercase tracking-wide text-[var(--primary)]">You · Human</span>
            <span id="count-human-live" class="text-[var(--muted-foreground)] tabular-nums">${c.liveHuman} live</span>
          </div>
          ${renderHumanRows()}
        </section>

        <section data-filter-section="ai" data-section-limit="${aiDefaultCap}" class="border-l-2 border-[var(--success)] pl-2.5 min-w-0" aria-label="AI agent streams">
          <div class="flex items-center justify-between text-xs pb-1">
            <span class="font-semibold uppercase tracking-wide text-[var(--success)]">AI Agents</span>
            <span id="count-ai-running" class="text-[var(--muted-foreground)] tabular-nums">${c.liveAi} running</span>
          </div>
          ${renderAiRows()}
        </section>
      </div>
    </div>`;
}

function renderInboxBody(s) {
  const c = s.counts;
  const defaultCap = 4;
  const items = s.inbox.items;
  const defaultShown = items.filter((x) => x.isDefault !== false).length;
  const more = Math.max(0, s.inbox.total - defaultShown);

  const feedbackParts = [];
  if (c.pendingFeedback > 0) {
    feedbackParts.push(`${c.pendingFeedback} discard block${c.pendingFeedback === 1 ? '' : 's'} awaiting feedback`);
  }
  if (c.stale > 0) {
    feedbackParts.push(`${c.stale} stale awaiting review`);
  }
  const feedbackNotice = `<div id="inbox-feedback-banner"${feedbackParts.length === 0 ? ' hidden' : ''} class="px-2.5 py-1 rounded-md border border-[var(--card-border)] bg-[var(--card)] text-xs text-[var(--muted-foreground)]">${escapeHtml(feedbackParts.join(' · '))}</div>`;

  if (items.length === 0) {
    return `<div class="space-y-2 min-w-0">${feedbackNotice}<p class="text-xs text-[var(--muted-foreground)] py-2">Inbox is clear — run a scan or promote items from the Backlog.</p></div>`;
  }

  let defaultRank = 0;
  const rows = items
    .map((p, idx) => {
      const meta = [p.repoName ? truncateText(p.repoName, 16) : '', p.confidence || ''].filter(Boolean).join(' · ');
      const detailBits = [
        p.impactSummary ? truncateText(p.impactSummary, 140) : '',
        p.files.length > 0 ? `Files: ${p.files.join(', ')}` : '',
      ].filter(Boolean);
      const detailsHtml =
        detailBits.length > 0
          ? `<details class="mt-0.5 text-xs text-[var(--muted-foreground)]">
              <summary class="cursor-pointer select-none">Details</summary>
              <p class="pt-1 leading-snug">${escapeHtml(detailBits.join(' — '))}</p>
            </details>`
          : '';
      const isOverflow = p.isDefault === false || (p.isDefault === undefined && idx >= defaultCap);
      if (!isOverflow) defaultRank += 1;
      const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
      return `
        <div data-repo-item="${repoAttr(p.repoName)}"${hiddenAttr} class="py-1.5 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="font-medium text-[var(--foreground)] truncate"><span data-row-num="1">${isOverflow ? idx + 1 : defaultRank}. </span>${escapeHtml(truncateMiddle(p.title, 46))}</span>
            <span class="shrink-0 flex items-center gap-1.5">
              <span class="px-1.5 py-0.5 rounded border border-[var(--card-border)] bg-[var(--card)] font-mono text-[var(--foreground)]">${escapeHtml(p.size)}</span>
              ${p.confidence ? `<span class="tabular-nums text-[var(--primary)] font-medium">${escapeHtml(p.confidence)}</span>` : ''}
            </span>
          </div>
          ${meta ? `<div class="text-xs text-[var(--muted-foreground)] mt-0.5 truncate font-mono">${escapeHtml(meta)}${p.sourceKind === 'human_handoff' ? ' · Handoff' : ''}</div>` : ''}
          ${detailsHtml}
        </div>`;
    })
    .join('');

  const foot = `<p data-more-footer="1"${more <= 0 ? ' hidden' : ''} class="text-xs text-[var(--muted-foreground)] pt-1">${more > 0 ? `+${more} more in Inbox` : ''}</p>`;
  return `<div class="space-y-2 min-w-0">${feedbackNotice}<section data-filter-section="inbox" data-section-limit="${defaultCap}" aria-label="Top Inbox ideas" class="min-w-0">${rows}<p data-filter-empty="1" hidden class="text-xs text-[var(--muted-foreground)] py-2">No Inbox ideas for this repo.</p>${foot}</section></div>`;
}

function renderBoardBody(s) {
  const activeCap = 3;
  const readyCap = 2;
  const queuedCap = 2;
  const active = s.board.active;
  const ready = s.board.ready;
  const queued = s.board.queued;

  const activeRows =
    active.length === 0
      ? '<p class="text-xs text-[var(--muted-foreground)]">No builds running right now.</p>'
      : `${active
          .map((b, idx) => {
            const statusLabel = b.needsAttention ? 'Needs review' : 'Building';
            const statusTone = b.needsAttention ? 'warning' : 'success';
            const meta = [b.executor === 'fleet' ? 'Fleet' : 'Local', b.repoName].filter(Boolean).join(' · ');
            const extraBits = [
              b.attentionReason ? `Status: ${b.attentionReason}` : '',
              b.lastSteeringNote ? `Note: ${b.lastSteeringNote}` : '',
              b.branch ? `Branch: ${b.branch}` : '',
            ].filter(Boolean);
            const detailsHtml =
              extraBits.length > 0
                ? `<details class="mt-0.5 text-xs text-[var(--muted-foreground)]">
                    <summary class="cursor-pointer select-none">${b.lastSteeringNote ? 'Note & branch' : 'Details'}</summary>
                    <p class="pt-1 leading-snug">${escapeHtml(extraBits.join(' · '))}</p>
                  </details>`
                : '';
            const isOverflow = b.isDefault === false || (b.isDefault === undefined && idx >= activeCap);
            const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
            return `
              <div data-repo-item="${repoAttr(b.repoName)}"${hiddenAttr} class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
                <div class="flex items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-[var(--foreground)] truncate">${escapeHtml(truncateText(b.title, 40))}</span>
                  <span class="shrink-0 font-medium ${toneTextClass(statusTone)}">${statusLabel}</span>
                </div>
                <div class="text-xs text-[var(--muted-foreground)] truncate mt-0.5">${escapeHtml(meta)}</div>
                ${detailsHtml}
              </div>`;
          })
          .join('')}<p data-filter-empty="1" hidden class="text-xs text-[var(--muted-foreground)]">No active builds in this repo.</p><p data-more-footer="1"${Math.max(0, s.counts.building - active.filter((x) => x.isDefault !== false).length) <= 0 ? ' hidden' : ''} class="text-xs text-[var(--muted-foreground)] pt-1">${Math.max(0, s.counts.building - active.filter((x) => x.isDefault !== false).length) > 0 ? `+${Math.max(0, s.counts.building - active.filter((x) => x.isDefault !== false).length)} more running` : ''}</p>`;

  const rightRows = () => {
    const parts = [];
    ready.forEach((r, idx) => {
      const isOverflow = r.isDefault === false || (r.isDefault === undefined && idx >= readyCap);
      const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
      parts.push(`
        <div data-repo-item="${repoAttr(r.repoName)}" data-rq-kind="ready"${hiddenAttr} class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="font-medium text-[var(--foreground)] truncate">${escapeHtml(truncateText(r.title, 38))}</span>
            <span class="shrink-0 font-medium text-[var(--success)]">Ready</span>
          </div>
          <div class="text-xs text-[var(--muted-foreground)] truncate mt-0.5">${escapeHtml([r.repoName, r.diffLines ? `${r.diffLines} lines` : ''].filter(Boolean).join(' · '))}</div>
        </div>`);
    });
    queued.forEach((q, idx) => {
      const badge = q.forTomorrow ? 'Tomorrow' : q.deferredReason ? 'Deferred' : 'Queued';
      const tone = q.deferredReason ? 'warning' : 'muted';
      const isOverflow = q.isDefault === false || (q.isDefault === undefined && idx >= queuedCap);
      const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
      parts.push(`
        <div data-repo-item="${repoAttr(q.repoName)}" data-rq-kind="queued"${hiddenAttr} class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="font-medium text-[var(--foreground)] truncate">${escapeHtml(truncateText(q.title, 38))}</span>
            <span class="shrink-0 font-medium ${toneTextClass(tone)}">${badge}</span>
          </div>
          <div class="text-xs text-[var(--muted-foreground)] truncate mt-0.5">${escapeHtml([q.repoName, q.deferredReason ? truncateText(q.deferredReason, 32) : ''].filter(Boolean).join(' · '))}</div>
        </div>`);
    });
    if (parts.length === 0) {
      return '<p class="text-xs text-[var(--muted-foreground)]">No ready or queued branches.</p>';
    }
    const extraReady = Math.max(0, s.counts.ready - ready.filter((x) => x.isDefault !== false).length);
    const extraQueued = Math.max(0, s.counts.queued - queued.filter((x) => x.isDefault !== false).length);
    const moreBits = [];
    if (extraReady > 0) moreBits.push(`+${extraReady} ready`);
    if (extraQueued > 0) moreBits.push(`+${extraQueued} queued`);
    return `${parts.join('')}<p data-filter-empty="1" hidden class="text-xs text-[var(--muted-foreground)]">No ready or queued branches in this repo.</p><p data-more-footer="1"${moreBits.length === 0 ? ' hidden' : ''} class="text-xs text-[var(--muted-foreground)] pt-1">${escapeHtml(moreBits.join(' · '))}</p>`;
  };

  return `
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
      <section data-filter-section="board-active" data-section-limit="${activeCap}" class="border-l-2 border-[var(--success)] pl-2.5 min-w-0" aria-label="Active builds">
        <div class="flex items-center justify-between text-xs pb-1">
          <span class="font-semibold uppercase tracking-wide text-[var(--success)]">Active Builds</span>
          <span id="count-board-active" class="text-[var(--muted-foreground)] tabular-nums">${s.counts.building} running</span>
        </div>
        ${activeRows}
      </section>
      <section data-filter-section="board-rq" data-section-limit="${readyCap + queuedCap}" class="border-l-2 border-[var(--primary)] pl-2.5 min-w-0" aria-label="Ready and queued">
        <div class="flex items-center justify-between text-xs pb-1">
          <span class="font-semibold uppercase tracking-wide text-[var(--primary)]">Ready & Queued</span>
          <span id="count-board-rq" class="text-[var(--muted-foreground)] tabular-nums">${s.counts.ready} ready · ${s.counts.queued} queued</span>
        </div>
        ${rightRows()}
      </section>
    </div>`;
}

function renderTrainBody(s) {
  const defaultCap = 4;
  const items = s.mergeTrain.items;
  if (items.length === 0) {
    return '<p class="text-xs text-[var(--muted-foreground)] py-2">No ready branches waiting in the Merge Train.</p>';
  }
  let defaultRank = 0;
  const rows = items
    .map((it, idx) => {
      const badge = formatTrainStatusBadge(it.status);
      const subBits = [
        it.repoName,
        it.commitsBehind > 0 ? `${it.commitsBehind} behind` : 'up to date',
        it.diffLines > 0 ? `${it.diffLines} lines` : '',
      ].filter(Boolean);
      const detailHtml = it.reason
        ? `<details class="mt-0.5 text-xs text-[var(--muted-foreground)]">
            <summary class="cursor-pointer select-none">Why</summary>
            <p class="pt-1 leading-snug">${escapeHtml(truncateText(it.reason, 130))}</p>
          </details>`
        : '';
      const isOverflow = it.isDefault === false || (it.isDefault === undefined && idx >= defaultCap);
      if (!isOverflow) defaultRank += 1;
      const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
      return `
        <div data-repo-item="${repoAttr(it.repoName)}"${hiddenAttr} class="py-1.5 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="font-medium text-[var(--foreground)] truncate"><span data-row-num="1">${isOverflow ? idx + 1 : defaultRank}. </span>${escapeHtml(truncateMiddle(it.title, 44))}</span>
            <span class="shrink-0 font-medium ${toneTextClass(badge.tone)}">${escapeHtml(badge.label)}</span>
          </div>
          <div class="text-xs text-[var(--muted-foreground)] mt-0.5 truncate font-mono">${escapeHtml(subBits.join(' · '))}</div>
          ${detailHtml}
        </div>`;
    })
    .join('');
  const more = Math.max(0, s.mergeTrain.totalReady - items.filter((x) => x.isDefault !== false).length);
  const foot = `<p data-more-footer="1"${more <= 0 ? ' hidden' : ''} class="text-xs text-[var(--muted-foreground)] pt-1">${more > 0 ? `+${more} more in train` : ''}</p>`;
  return `<section data-filter-section="train" data-section-limit="${defaultCap}" aria-label="Merge train branches" class="min-w-0">${rows}<p data-filter-empty="1" hidden class="text-xs text-[var(--muted-foreground)] py-2">No merge train branches in this repo.</p>${foot}</section>`;
}

function renderBacklogBody(s) {
  const defaultCap = 4;
  const w1 = s.wave1;
  const waveLine = w1.count > 0
    ? `${w1.count} conflict-free slice${w1.count === 1 ? '' : 's'} ${w1.canLaunchNow ? 'ready to launch now' : 'waiting for a free slot'}`
    : w1.availabilityReason || 'No queued slices in Wave 1.';
  const waveBanner = `<div class="px-2.5 py-1.5 rounded-md border border-[var(--card-border)] bg-[var(--card)] text-xs min-w-0 space-y-0.5">
    <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span class="font-semibold shrink-0 ${w1.canLaunchNow ? 'text-[var(--success)]' : 'text-[var(--primary)]'}">Wave 1</span>
      <span class="text-[var(--foreground)] leading-snug">${escapeHtml(waveLine)}</span>
    </div>
    ${w1.laterWavesCount > 0 ? `<div class="text-[var(--muted-foreground)]">+${w1.laterWavesCount} item${w1.laterWavesCount === 1 ? '' : 's'} staged in Wave 2+</div>` : ''}
  </div>`;

  const nodes = s.backlog.items;
  if (nodes.length === 0) {
    return `<div class="space-y-2 min-w-0">${waveBanner}<p class="text-xs text-[var(--muted-foreground)] py-2">Federated backlog is clear across watched repos.</p></div>`;
  }

  let defaultRank = 0;
  const rows = nodes
    .map((n, idx) => {
      // Do not duplicate source label in subtitle; show repo + file path cleanly
      const sub = [n.repoName, n.file ? truncateMiddle(n.file, 34) : ''].filter(Boolean).join(' · ');
      const isOverflow = n.isDefault === false || (n.isDefault === undefined && idx >= defaultCap);
      if (!isOverflow) defaultRank += 1;
      const hiddenAttr = isOverflow ? ' data-overflow-row="1" hidden' : '';
      return `
        <div data-repo-item="${repoAttr(n.repoName)}"${hiddenAttr} class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
          <div class="flex items-center justify-between gap-2 text-xs">
            <span class="font-medium text-[var(--foreground)] truncate"><span data-row-num="1">${isOverflow ? idx + 1 : defaultRank}. </span>${escapeHtml(truncateMiddle(n.title, 46))}</span>
            <span class="shrink-0 px-1.5 py-0.5 rounded border border-[var(--card-border)] bg-[var(--card)] text-[var(--muted-foreground)]">${escapeHtml(n.source)}</span>
          </div>
          ${sub ? `<div class="text-xs text-[var(--muted-foreground)] mt-0.5 truncate font-mono">${escapeHtml(sub)}</div>` : ''}
        </div>`;
    })
    .join('');

  const more = Math.max(0, s.backlog.totalOpen - nodes.filter((x) => x.isDefault !== false).length);
  const foot = `<p data-more-footer="1"${more <= 0 ? ' hidden' : ''} class="text-xs text-[var(--muted-foreground)] pt-1">${more > 0 ? `+${more} more open work nodes` : ''}</p>`;
  return `<div class="space-y-2 min-w-0">${waveBanner}<section data-filter-section="backlog" data-section-limit="${defaultCap}" aria-label="Federated backlog items" class="min-w-0">${rows}<p data-filter-empty="1" hidden class="text-xs text-[var(--muted-foreground)] py-2">No open backlog items in this repo.</p>${foot}</section></div>`;
}

function renderTokenMeter(id, label, used, cap) {
  const numCap = Number(cap || 0);
  const safeCap = Math.max(1, numCap);
  const safeUsed = Math.max(0, Number(used || 0));
  const clamped = Math.min(safeUsed, safeCap);
  const ratio = numCap > 0 ? safeUsed / numCap : 0;
  const fillVar = ratio >= 0.95 ? 'var(--error)' : ratio >= 0.75 ? 'var(--warning)' : 'var(--primary)';
  return `
    <div class="space-y-1 min-w-0">
      <div class="flex items-center justify-between gap-2 text-xs">
        <label for="${escapeHtml(id)}" class="font-medium text-[var(--foreground)]">${escapeHtml(label)}</label>
        <span class="font-mono tabular-nums text-[var(--muted-foreground)]">${escapeHtml(formatCompactCount(safeUsed))} / ${escapeHtml(formatCompactCount(cap || 0))}</span>
      </div>
      <progress id="${escapeHtml(id)}" class="spec-meter w-full h-2 block" max="${safeCap}" value="${clamped}" style="--meter-fill: ${fillVar};"></progress>
    </div>`;
}

function renderSettingsBody(s) {
  const cfg = s.settings;
  const rows = [
    { k: 'Mode', v: cfg.mode, tone: cfg.mode === 'auto-budget' ? 'success' : 'primary' },
    { k: 'Auto-build max', v: cfg.autoBuildMaxSize, tone: cfg.autoBuildMaxSize === 'off' ? 'muted' : 'foreground' },
    { k: 'Auto-merge max', v: cfg.autoMergeMaxSize, tone: cfg.autoMergeMaxSize === 'off' ? 'muted' : 'warning' },
    { k: 'Executor', v: cfg.executorMode, tone: 'primary' },
    { k: 'Concurrency', v: `${cfg.runningBuilds} / ${cfg.maxConcurrentBuilds} slots`, tone: 'foreground' },
    { k: 'On cap hit', v: cfg.tokenLimitOverflow === 'queue_next_day' ? 'Queue tomorrow' : 'Drop auto-queue', tone: 'muted' },
  ];

  const kvGrid = rows
    .map(
      (r) => `
      <div class="flex items-center justify-between gap-2 py-1 border-b border-[var(--card-border)] text-xs min-w-0">
        <span class="text-[var(--muted-foreground)]">${escapeHtml(r.k)}</span>
        <span class="font-mono font-medium ${r.tone === 'foreground' ? 'text-[var(--foreground)]' : toneTextClass(r.tone)}">${escapeHtml(r.v)}</span>
      </div>`,
    )
    .join('');

  return `
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 min-w-0">${kvGrid}</div>
    <div class="space-y-2 pt-1 min-w-0">
      ${renderTokenMeter('meter-agy', 'AGY Daily Tokens (subscription)', cfg.agyTokensUsed, cfg.agyTokensCap)}
      ${renderTokenMeter('meter-dec', 'Decisions API Tokens (billed)', cfg.decisionTokensUsed, cfg.decisionTokensCap)}
    </div>
    <div class="text-xs text-[var(--muted-foreground)] flex flex-wrap items-center gap-x-3 gap-y-1">
      <span>Cross-review gate: <strong class="text-[var(--foreground)]">${cfg.requireCrossReview ? 'Required' : 'Optional'}</strong></span>
      <span>Watched repos: <strong class="text-[var(--foreground)]">${cfg.watchedProjectsCount}</strong></span>
      <span>Taste rules: <strong class="text-[var(--foreground)]">${cfg.tasteRulesCount}</strong></span>
    </div>`;
}

const VIEW_TITLES = Object.freeze({
  overview: 'Mission Control',
  inbox: 'Inbox & Triage',
  board: 'Flow Board',
  train: 'Merge Train',
  backlog: 'Backlog & Waves',
  settings: 'Settings & Budget',
});

/**
 * Renders a self-contained, mobile-responsive inline HTML widget (`<= 420px`)
 * with clickable client-side 6-screen tabs + instant repo filtering,
 * suitable for `<agent-embed src="file:///...">` inside chat or `ask_question`.
 */
export function renderChatCardHtml(summaryInput = {}) {
  const s = summaryInput && summaryInput.counts ? summaryInput : buildMissionControlChatSummary(summaryInput);
  const c = s.counts;
  const view = normalizeChatView(s.view);
  const dotColor =
    s.authAlert?.needsReauth || c.liveCollisions > 0
      ? 'bg-[var(--error)]'
      : s.needsYou.length > 0
        ? 'bg-[var(--warning)]'
        : 'bg-[var(--success)]';

  const authAlertBannerHtml = s.authAlert?.needsReauth
    ? `<div id="card-auth-alert" role="alert" class="px-2.5 py-2 rounded-md border border-[var(--error)] bg-[var(--card)] text-xs space-y-1 min-w-0">
      <div class="flex flex-wrap items-center justify-between gap-1.5">
        <span class="font-semibold text-[var(--error)]">${escapeHtml(
          s.authAlert.kind === 'missing_adc'
            ? 'Scoring paused · Google Cloud ADC missing'
            : 'Scoring paused · Vertex AI auth expired',
        )}</span>
        ${
          s.authAlert.unscoredCount > 0
            ? `<span class="font-mono tabular-nums text-[var(--foreground)]">${s.authAlert.unscoredCount} unscored</span>`
            : ''
        }
      </div>
      <div class="text-[var(--muted-foreground)] font-mono truncate">Run: <code class="text-[var(--foreground)]">${escapeHtml(s.authAlert.command || 'gcloud auth application-default login')}</code></div>
    </div>`
    : '';

  const trainText = formatTrainSummaryText(s.mergeTrain);
  const waveText = s.wave1.count > 0
    ? `${s.wave1.count} item${s.wave1.count === 1 ? '' : 's'}${s.wave1.canLaunchNow ? ' runnable' : ' queued'}`
    : s.wave1.slotsFull
      ? 'slots full'
      : 'clear';

  const panels = [
    { id: 'overview', html: renderOverviewBody(s) },
    { id: 'inbox', html: renderInboxBody(s) },
    { id: 'board', html: renderBoardBody(s) },
    { id: 'train', html: renderTrainBody(s) },
    { id: 'backlog', html: renderBacklogBody(s) },
    { id: 'settings', html: renderSettingsBody(s) },
  ];

  const panelsHtml = panels
    .map((p) => {
      const isInitial = p.id === view;
      const attrs = isInitial ? ' tabindex="0"' : ' hidden';
      return `<div id="panel-${p.id}" role="tabpanel" aria-labelledby="tab-${p.id}" data-panel="${p.id}"${attrs}>${p.html}</div>`;
    })
    .join('\n    ');

  const filterRepos = Array.isArray(s.filterRepos) ? s.filterRepos : [];
  const repoSelectHtml =
    !s.repoFilter && filterRepos.length >= 2
      ? `<select id="repo-filter" aria-label="Filter by repository" class="px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--card-border)] text-xs text-[var(--foreground)] font-mono max-w-[130px] truncate cursor-pointer">
          <option value="">All repos</option>
          ${filterRepos.map((r) => `<option value="${repoAttr(r)}">${escapeHtml(truncateText(r, 20))}</option>`).join('')}
        </select>`
      : s.repoFilter
        ? `<span class="px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--card-border)] font-mono text-[var(--foreground)]">${escapeHtml(s.repoFilter)}</span>`
        : '';

  const clientData = {
    titles: VIEW_TITLES,
    totals: {
      liveHuman: c.liveHuman,
      recentHuman: c.recentHuman,
      liveAi: c.liveAi,
      liveCollisions: c.liveCollisions,
      deferredOverlaps: c.deferredOverlaps,
      building: c.building,
      ready: c.ready,
      queued: c.queued,
      inbox: c.inbox,
      stale: c.stale,
      pendingFeedback: c.pendingFeedback,
      backlogOpen: c.backlogOpen,
      trainReady: s.mergeTrain.totalReady,
      trainText,
      needsYouText: s.needsYou.join(' · '),
    },
    repos: s.repoCounts || {},
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Speculative ${escapeHtml(VIEW_TITLES[view] || 'Mission Control')}</title>
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
  <style>
    [hidden] {
      display: none !important;
    }
    .spec-tab {
      position: relative;
      color: var(--muted-foreground);
      transition: color 0.15s;
    }
    .spec-tab:hover {
      color: var(--foreground);
    }
    .spec-tab[aria-selected="true"] {
      color: var(--foreground);
      font-weight: 600;
    }
    .spec-tab[aria-selected="true"]::after {
      content: "";
      position: absolute;
      inset: auto 0 0;
      border-block-end: 2px solid var(--primary, currentColor);
    }
    progress.spec-meter {
      appearance: none;
      border: 0 solid;
      border-radius: 1e5px;
      overflow: clip;
      background: var(--card-border);
    }
    progress.spec-meter::-webkit-progress-bar {
      background: transparent;
    }
    progress.spec-meter::-webkit-progress-value {
      background: var(--meter-fill, var(--primary));
      border-radius: 1e5px;
      transition: inline-size 0.3s;
    }
    progress.spec-meter::-moz-progress-bar {
      background: var(--meter-fill, var(--primary));
      border-radius: 1e5px;
      transition: inline-size 0.3s;
    }
  </style>
</head>
<body class="bg-transparent text-[var(--foreground)] antialiased p-0 m-0">
  <div class="py-1.5 space-y-2.5 min-w-0">
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <div class="flex items-center gap-2 min-w-0">
        <span class="inline-block w-2 h-2 rounded-full shrink-0 ${dotColor}" aria-hidden="true"></span>
        <span id="card-view-title" class="font-semibold text-[var(--foreground)]">${escapeHtml(VIEW_TITLES[view] || 'Mission Control')}</span>
        ${repoSelectHtml}
      </div>
      <div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[var(--muted-foreground)] tabular-nums">
        <span><strong id="count-you" class="text-[var(--primary)]">${c.liveHuman}</strong> You</span>
        <span><strong id="count-ai" class="text-[var(--success)]">${c.liveAi}</strong> AI</span>
        <span><strong id="count-ready" class="text-[var(--foreground)]">${c.ready}</strong> Ready</span>
        <span><span id="count-queued">${c.queued}</span> Queued</span>
        <span><span id="count-inbox">${c.inbox}</span> Inbox</span>
      </div>
    </div>

    ${authAlertBannerHtml}

    ${renderScreenTabBar(s)}

    ${panelsHtml}

    <div class="pt-2 border-t border-[var(--card-border)] flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-[var(--muted-foreground)]">
      <span><strong class="text-[var(--foreground)]">Merge train:</strong> <span id="footer-train-text">${escapeHtml(trainText)}</span></span>
      <span><strong class="text-[var(--foreground)]">Wave 1:</strong> ${escapeHtml(waveText)}</span>
      <span><strong class="text-[var(--foreground)]">Backlog:</strong> <span id="count-backlog">${c.backlogOpen}</span> open</span>
      <span id="footer-deferred-wrap"${c.deferredOverlaps > 0 ? '' : ' hidden'}><span id="footer-deferred-text">${c.deferredOverlaps > 0 ? `${c.deferredOverlaps} queued auto-deferred` : ''}</span></span>
      <span class="ml-auto font-mono">${escapeHtml(s.mode)}</span>
    </div>
  </div>
  <script type="application/json" id="card-counts-data">${safeJsonForScript(clientData)}</script>
  <script>
    (function () {
      var dataEl = document.getElementById('card-counts-data');
      var meta = { titles: {}, totals: {}, repos: {} };
      try { if (dataEl) meta = JSON.parse(dataEl.textContent || '{}'); } catch (_) {}

      var tabs = Array.prototype.slice.call(document.querySelectorAll('[role="tab"][data-tab]'));
      var panels = Array.prototype.slice.call(document.querySelectorAll('[role="tabpanel"][data-panel]'));
      var titleEl = document.getElementById('card-view-title');

      function activateTab(nextId, focusTab) {
        tabs.forEach(function (t) {
          var on = t.getAttribute('data-tab') === nextId;
          t.setAttribute('aria-selected', on ? 'true' : 'false');
          t.tabIndex = on ? 0 : -1;
          if (on) {
            if (focusTab && typeof t.focus === 'function') t.focus();
            if (typeof t.scrollIntoView === 'function') {
              try { t.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
            }
          }
        });
        panels.forEach(function (p) {
          var isOn = p.getAttribute('data-panel') === nextId;
          p.hidden = !isOn;
          if (isOn) p.setAttribute('tabindex', '0');
          else p.removeAttribute('tabindex');
        });
        if (titleEl && meta.titles && Object.prototype.hasOwnProperty.call(meta.titles, nextId)) {
          titleEl.textContent = meta.titles[nextId];
        }
      }

      tabs.forEach(function (t, idx) {
        t.addEventListener('click', function () {
          activateTab(t.getAttribute('data-tab'), false);
        });
        t.addEventListener('keydown', function (ev) {
          var nextIdx = -1;
          if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
          else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
          else if (ev.key === 'Home') nextIdx = 0;
          else if (ev.key === 'End') nextIdx = tabs.length - 1;
          if (nextIdx >= 0) {
            ev.preventDefault();
            activateTab(tabs[nextIdx].getAttribute('data-tab'), true);
          }
        });
      });

      var repoSelect = document.getElementById('repo-filter');
      function setText(id, val) {
        var el = document.getElementById(id);
        if (el) el.textContent = String(val);
      }

      function lookupRepoCounts(key) {
        if (!key || !meta.repos || !Object.prototype.hasOwnProperty.call(meta.repos, key)) {
          return meta.totals || {};
        }
        return meta.repos[key];
      }

      function updateSectionMoreFooter(sec, secName, shown, counts, shownReady, shownQueued) {
        var moreEl = sec.querySelector('[data-more-footer]');
        if (!moreEl) return;
        var text = '';
        if (secName === 'human') {
          var remH = Math.max(0, (counts.liveHuman || 0) - shown);
          var parts = [];
          if (remH > 0) parts.push('+' + remH + ' live');
          if ((counts.recentHuman || 0) > 0) parts.push(counts.recentHuman + ' recent');
          text = parts.join(' · ');
        } else if (secName === 'ai') {
          var remA = Math.max(0, (counts.liveAi || 0) - shown);
          if (remA > 0) text = '+' + remA + ' more AI agent' + (remA === 1 ? '' : 's') + ' running';
        } else if (secName === 'inbox') {
          var remI = Math.max(0, (counts.inbox || 0) - shown);
          if (remI > 0) text = '+' + remI + ' more in Inbox';
        } else if (secName === 'board-active') {
          var remB = Math.max(0, (counts.building || 0) - shown);
          if (remB > 0) text = '+' + remB + ' more running';
        } else if (secName === 'board-rq') {
          var remR = Math.max(0, (counts.ready || 0) - shownReady);
          var remQ = Math.max(0, (counts.queued || 0) - shownQueued);
          var rqParts = [];
          if (remR > 0) rqParts.push('+' + remR + ' ready');
          if (remQ > 0) rqParts.push('+' + remQ + ' queued');
          text = rqParts.join(' · ');
        } else if (secName === 'train') {
          var remT = Math.max(0, (counts.trainReady || 0) - shown);
          if (remT > 0) text = '+' + remT + ' more in train';
        } else if (secName === 'backlog') {
          var remW = Math.max(0, (counts.backlogOpen || 0) - shown);
          if (remW > 0) text = '+' + remW + ' more open work nodes';
        }
        moreEl.textContent = text;
        moreEl.hidden = !text;
      }

      function applyRepoFilter(repoKey) {
        var key = String(repoKey || '').replace(/[\\r\\n\\u2028\\u2029]/g, ' ').trim().toLowerCase();
        var counts = lookupRepoCounts(key);
        var sections = Array.prototype.slice.call(document.querySelectorAll('[data-filter-section]'));
        sections.forEach(function (sec) {
          var secName = sec.getAttribute('data-filter-section') || '';
          var limit = Math.max(1, parseInt(sec.getAttribute('data-section-limit') || '4', 10) || 4);
          var rows = Array.prototype.slice.call(sec.querySelectorAll('[data-repo-item]'));
          var shown = 0;
          var shownReady = 0;
          var shownQueued = 0;
          rows.forEach(function (row) {
            var visible = false;
            if (!key) {
              visible = row.getAttribute('data-overflow-row') !== '1';
            } else {
              var matches = (row.getAttribute('data-repo-item') || '') === key;
              if (matches) {
                if (secName === 'board-rq') {
                  var kind = row.getAttribute('data-rq-kind') || '';
                  if (kind === 'ready' && shownReady < 2) visible = true;
                  else if (kind === 'queued' && shownQueued < 2) visible = true;
                } else if (shown < limit) {
                  visible = true;
                }
              }
            }
            row.hidden = !visible;
            if (visible) {
              shown += 1;
              var rqKind = row.getAttribute('data-rq-kind') || '';
              if (rqKind === 'ready') shownReady += 1;
              else if (rqKind === 'queued') shownQueued += 1;
              var numEl = row.querySelector('[data-row-num]');
              if (numEl) numEl.textContent = shown + '. ';
            }
          });
          var emptyEl = sec.querySelector('[data-filter-empty]');
          if (emptyEl) emptyEl.hidden = !(key && shown === 0);
          updateSectionMoreFooter(sec, secName, shown, counts, shownReady, shownQueued);
        });

        setText('count-you', counts.liveHuman || 0);
        setText('count-ai', counts.liveAi || 0);
        setText('count-ready', counts.ready || 0);
        setText('count-queued', counts.queued || 0);
        setText('count-inbox', counts.inbox || 0);
        setText('count-backlog', counts.backlogOpen || 0);
        setText('count-human-live', (counts.liveHuman || 0) + ' live');
        setText('count-ai-running', (counts.liveAi || 0) + ' running');
        setText('count-board-active', (counts.building || 0) + ' running');
        setText('count-board-rq', (counts.ready || 0) + ' ready · ' + (counts.queued || 0) + ' queued');
        setText('footer-train-text', counts.trainText || '0 ready');

        var defWrap = document.getElementById('footer-deferred-wrap');
        var defText = document.getElementById('footer-deferred-text');
        if (defWrap && defText) {
          var defCnt = counts.deferredOverlaps || 0;
          defText.textContent = defCnt > 0 ? defCnt + ' queued auto-deferred' : '';
          defWrap.hidden = defCnt <= 0;
        }

        var fbBanner = document.getElementById('inbox-feedback-banner');
        if (fbBanner) {
          var fbParts = [];
          if ((counts.pendingFeedback || 0) > 0) {
            fbParts.push(counts.pendingFeedback + ' discard block' + (counts.pendingFeedback === 1 ? '' : 's') + ' awaiting feedback');
          }
          if ((counts.stale || 0) > 0) {
            fbParts.push(counts.stale + ' stale awaiting review');
          }
          fbBanner.textContent = fbParts.join(' · ');
          fbBanner.hidden = fbParts.length === 0;
        }

        var nyWrap = document.getElementById('overview-needs-you');
        var nyText = document.getElementById('overview-needs-you-text');
        if (nyWrap && nyText) {
          var txt = counts.needsYouText || '';
          nyText.textContent = txt;
          nyWrap.hidden = !txt;
        }
      }

      if (repoSelect) {
        repoSelect.addEventListener('change', function () {
          applyRepoFilter(repoSelect.value);
        });
      }
    })();
  </script>
</body>
</html>
`;
}

// Backwards-compatible alias
export const renderMissionControlCardHtml = renderChatCardHtml;

export function writeChatCard({ outputPath, view = 'overview', ...summaryArgs } = {}) {
  const summary = buildMissionControlChatSummary({ view, ...summaryArgs });
  const html = renderChatCardHtml(summary);
  let resolvedPath = '';
  if (outputPath && typeof outputPath === 'string' && outputPath.trim()) {
    resolvedPath = path.resolve(outputPath.trim());
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, html, 'utf8');
  }
  return {
    ok: true,
    view: summary.view,
    path: resolvedPath,
    summary,
    suggestedActions: summary.suggestedActions,
    askQuestionFlow: summary.askQuestionFlow,
    html,
  };
}

// Backwards-compatible alias
export const writeMissionControlCard = writeChatCard;
