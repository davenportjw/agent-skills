/**
 * Speculative Dev Persistent Ledger, Config & Daily Budget Store
 * ==============================================================
 *
 * Disk is the shared source of truth between synchronous Antigravity hooks,
 * the Right Auxiliary Pane sidecar daemon, and the `/speculate` CLI.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeEmpiricalPrior, resolveDecisionsAuth } from './decisions-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const DEFAULTS_PATH = path.join(PLUGIN_ROOT, 'defaults.json');
export const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.config', 'agent-skills');
export const DEFAULT_STATE_PATH = path.join(DEFAULT_CONFIG_DIR, 'speculative-dev-state.json');
export const DEFAULT_USER_CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'speculative-dev.json');

export function todayKey(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
  return data;
}

export function loadConfig(options = {}) {
  const defaults = readJsonSafe(options.defaultsPath || DEFAULTS_PATH) || {};
  const userPath = options.userConfigPath || DEFAULT_USER_CONFIG_PATH;
  const user = readJsonSafe(userPath) || {};
  return {
    mode: user.mode === 'auto-budget' ? 'auto-budget' : defaults.mode || 'propose',
    port: Number(process.env.SPECULATIVE_DEV_PORT || user.port || defaults.port || 4778),
    decisions: { ...(defaults.decisions || {}), ...(user.decisions || {}) },
    ideator: { ...(defaults.ideator || {}), ...(user.ideator || {}) },
    budget: { ...(defaults.budget || {}), ...(user.budget || {}) },
    calibration: { ...(defaults.calibration || {}), ...(user.calibration || {}) },
    harvester: { ...(defaults.harvester || {}), ...(user.harvester || {}) },
  };
}

export function saveUserConfig(patch, userConfigPath = DEFAULT_USER_CONFIG_PATH) {
  const current = readJsonSafe(userConfigPath) || {};
  const next = {
    ...current,
    ...patch,
    decisions: { ...(current.decisions || {}), ...(patch.decisions || {}) },
    ideator: { ...(current.ideator || {}), ...(patch.ideator || {}) },
    budget: { ...(current.budget || {}), ...(patch.budget || {}) },
    calibration: { ...(current.calibration || {}), ...(patch.calibration || {}) },
    harvester: { ...(current.harvester || {}), ...(patch.harvester || {}) },
  };
  writeJsonAtomic(userConfigPath, next);
  return next;
}

const DROPPED_TTL_MS = 72 * 3600 * 1000;
const MAX_DROPPED_FINGERPRINTS = 200;
const MAX_WORKSPACE_SCANS = 50;

export function pruneDroppedFingerprints(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [fp, meta] of Object.entries(raw)) {
    if (!fp || !meta || typeof meta !== 'object') continue;
    const ts = Date.parse(meta.at || '');
    if (!Number.isFinite(ts)) continue;
    if (nowMs - ts > DROPPED_TTL_MS) continue;
    entries.push([fp, { at: meta.at, title: String(meta.title || '').slice(0, 120), reason: String(meta.reason || '').slice(0, 160) }, ts]);
  }
  entries.sort((a, b) => b[2] - a[2]);
  const out = {};
  for (const [fp, meta] of entries.slice(0, MAX_DROPPED_FINGERPRINTS)) {
    out[fp] = meta;
  }
  return out;
}

function pruneLastScanByWorkspace(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [ws, iso] of Object.entries(raw)) {
    if (!ws || typeof iso !== 'string') continue;
    const ts = Date.parse(iso);
    if (!Number.isFinite(ts)) continue;
    entries.push([ws, iso, ts]);
  }
  entries.sort((a, b) => b[2] - a[2]);
  const out = {};
  for (const [ws, iso] of entries.slice(0, MAX_WORKSPACE_SCANS)) {
    out[ws] = iso;
  }
  return out;
}

export function emptyState(now = new Date()) {
  return {
    version: 1,
    mode: 'propose',
    updatedAt: now.toISOString(),
    lastScanAt: null,
    lastScanByWorkspace: {},
    lastScanStatus: 'idle',
    lastScanError: '',
    lastIdeatorAt: null,
    lastIdeatorContextHash: '',
    lastIdeatorStatus: 'idle',
    lastIdeatorError: '',
    onboardingNotifiedAt: null,
    sessions: [],
    proposals: [],
    droppedFingerprints: {},
    dailyUsage: {
      date: todayKey(now),
      decisionCalls: 0,
      ideatorCalls: 0,
      speculativeBuilds: 0,
      tokensUsed: 0,
      tokensAdopted: 0,
      tokensWasted: 0,
    },
    stats: {
      adopted: 0,
      steered: 0,
      discarded: 0,
      flushedRed: 0,
      expired: 0,
      dropped: 0,
      decisionCallsTotal: 0,
      ideatorCallsTotal: 0,
    },
    history: [],
  };
}

export function readState(statePath = DEFAULT_STATE_PATH, now = new Date()) {
  const base = emptyState(now);
  const parsed = readJsonSafe(statePath);
  if (!parsed || typeof parsed !== 'object') return base;
  const date = todayKey(now);
  const usage = parsed.dailyUsage && parsed.dailyUsage.date === date
    ? { ...base.dailyUsage, ...parsed.dailyUsage }
    : base.dailyUsage;
  return {
    ...base,
    ...parsed,
    mode: parsed.mode === 'auto-budget' ? 'auto-budget' : 'propose',
    lastScanByWorkspace: pruneLastScanByWorkspace(parsed.lastScanByWorkspace),
    onboardingNotifiedAt:
      typeof parsed.onboardingNotifiedAt === 'string' && parsed.onboardingNotifiedAt.trim()
        ? parsed.onboardingNotifiedAt
        : null,
    sessions: Array.isArray(parsed.sessions) ? parsed.sessions.slice(-50) : [],
    proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
    droppedFingerprints: pruneDroppedFingerprints(parsed.droppedFingerprints, now.getTime()),
    dailyUsage: usage,
    stats: { ...base.stats, ...(parsed.stats || {}) },
    history: Array.isArray(parsed.history) ? parsed.history.slice(-100) : [],
  };
}

export function writeState(state, statePath = DEFAULT_STATE_PATH) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  try {
    writeJsonAtomic(statePath, next);
  } catch {
    // Non-fatal in read-only sandboxes
  }
  return next;
}

export function getBudgetSnapshot(state, config) {
  const cap = config.budget || {};
  const usage = state.dailyUsage || {};
  const decisionCap = Number(cap.dailyDecisionCalls ?? 40);
  const ideatorCap = Number(cap.dailyIdeatorCalls ?? 12);
  const buildCap = Number(cap.dailySpeculativeBuilds ?? 2);
  const tokenCap = Number(cap.dailyTokenEstimateCap ?? 150000);
  return {
    date: usage.date || todayKey(),
    decisionCallsUsed: Number(usage.decisionCalls || 0),
    decisionCallsCap: decisionCap,
    decisionCallsRemaining: Math.max(0, decisionCap - Number(usage.decisionCalls || 0)),
    ideatorCallsUsed: Number(usage.ideatorCalls || 0),
    ideatorCallsCap: ideatorCap,
    ideatorCallsRemaining: Math.max(0, ideatorCap - Number(usage.ideatorCalls || 0)),
    buildsUsed: Number(usage.speculativeBuilds || 0),
    buildsCap: buildCap,
    buildsRemaining: Math.max(0, buildCap - Number(usage.speculativeBuilds || 0)),
    tokensUsed: Number(usage.tokensUsed || 0),
    tokensCap: tokenCap,
    tokensRemaining: Math.max(0, tokenCap - Number(usage.tokensUsed || 0)),
    tokensAdopted: Number(usage.tokensAdopted || 0),
    tokensWasted: Number(usage.tokensWasted || 0),
    maxDiffLines: Number(cap.maxDiffLines ?? 250),
    builderModel: cap.builderModel || 'flash',
  };
}

export function recordSessionObservation(state, session) {
  const existing = state.sessions.filter((s) => s.conversationId !== session.conversationId);
  existing.push({
    conversationId: session.conversationId,
    workspaceRoot: session.workspaceRoot || '',
    transcriptPath: session.transcriptPath || '',
    lastUserInput: String(session.lastUserInput || '').slice(0, 240),
    observedAt: new Date().toISOString(),
  });
  return { ...state, sessions: existing.slice(-50) };
}

const TERMINAL_PROPOSAL_STATUSES = new Set(['adopted', 'steered', 'discarded', 'flushed_red', 'expired']);

export function upsertProposals(state, scoredCandidates, options = {}) {
  const byFingerprint = new Map(state.proposals.map((p) => [p.fingerprint, p]));
  const nextStats = { ...state.stats };
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const droppedFingerprints = { ...(state.droppedFingerprints || {}) };

  for (const item of scoredCandidates) {
    const existing = byFingerprint.get(item.fingerprint);
    if (existing && TERMINAL_PROPOSAL_STATUSES.has(existing.status)) {
      continue;
    }
    if (item.gate?.action === 'drop') {
      if (!existing && !droppedFingerprints[item.fingerprint]) {
        nextStats.dropped += 1;
      }
      if (!existing) {
        droppedFingerprints[item.fingerprint] = {
          at: nowIso,
          title: item.title || '',
          reason: item.gate?.reason || 'Below threshold',
        };
      }
      continue;
    }
    delete droppedFingerprints[item.fingerprint];
    const merged = existing
      ? {
          ...existing,
          title: item.title,
          evidence: item.evidence,
          ...(item.angle ? { angle: item.angle } : {}),
          ...(item.rationale ? { rationale: item.rationale } : {}),
          ...(item.implementationSketch ? { implementationSketch: item.implementationSketch } : {}),
          ...(Array.isArray(item.linkedSessionIds) && item.linkedSessionIds.length > 0
            ? { linkedSessionIds: item.linkedSessionIds }
            : {}),
          ...(item.branchContext ? { branchContext: item.branchContext } : {}),
          decision: item.decision || existing.decision,
          decisionStatus: item.decisionStatus || existing.decisionStatus,
          decisionError: item.decisionError || '',
          gate: item.gate || existing.gate,
          updatedAt: nowIso,
        }
      : {
          ...item,
          status: item.status || 'proposed',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
    byFingerprint.set(item.fingerprint, merged);
  }

  const proposals = Array.from(byFingerprint.values()).sort((a, b) => {
    const rank = (p) => {
      if (p.status === 'ready_branch') return 4;
      if (p.status === 'building') return 3;
      if (p.status === 'proposed') return 2;
      return 1;
    };
    const rDiff = rank(b) - rank(a);
    if (rDiff !== 0) return rDiff;
    const pA = a.gate?.effectivePAdopt ?? a.decision?.pAdopt ?? 0;
    const pB = b.gate?.effectivePAdopt ?? b.decision?.pAdopt ?? 0;
    return pB - pA;
  });

  return {
    ...state,
    proposals: proposals.slice(0, 60),
    stats: nextStats,
    droppedFingerprints: pruneDroppedFingerprints(droppedFingerprints, now.getTime()),
  };
}

export function resolveProposalOutcome(state, proposalId, outcome, detail = {}) {
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) return { state, proposal: null, alreadyResolved: false };
  const prev = state.proposals[idx];
  if (TERMINAL_PROPOSAL_STATUSES.has(prev.status)) {
    return { state, proposal: null, alreadyResolved: true, previousStatus: prev.status };
  }
  const tokenEstimate = Number(detail.tokensUsed ?? prev.build?.tokensUsed ?? prev.decision?.usage?.inputTokens ?? 0);
  const nextProposals = [...state.proposals];
  const updated = {
    ...prev,
    status: outcome,
    resolutionReason: detail.reason || '',
    resolvedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  nextProposals[idx] = updated;

  const stats = { ...state.stats };
  const dailyUsage = { ...state.dailyUsage };
  if (outcome === 'adopted') {
    stats.adopted += 1;
    dailyUsage.tokensAdopted += tokenEstimate;
  } else if (outcome === 'steered') {
    stats.steered += 1;
    dailyUsage.tokensAdopted += Math.round(tokenEstimate * 0.5);
  } else if (outcome === 'discarded') {
    stats.discarded += 1;
    dailyUsage.tokensWasted += tokenEstimate;
  } else if (outcome === 'flushed_red') {
    stats.flushedRed += 1;
    dailyUsage.tokensWasted += tokenEstimate;
  } else if (outcome === 'expired') {
    stats.expired += 1;
    dailyUsage.tokensWasted += tokenEstimate;
  }

  const history = [
    ...state.history,
    {
      id: prev.id,
      title: prev.title,
      repoName: prev.repoName,
      outcome,
      reason: detail.reason || '',
      pAdopt: prev.decision?.pAdopt ?? null,
      lane: prev.decision?.lane ?? null,
      reviewTax: prev.decision?.reviewTax ?? null,
      at: new Date().toISOString(),
    },
  ].slice(-100);

  return {
    state: { ...state, proposals: nextProposals, stats, dailyUsage, history },
    proposal: updated,
  };
}

export function buildFeedbackSummary(state) {
  const recentDiscardReasons = state.history
    .filter((h) => h.outcome === 'discarded' || h.outcome === 'flushed_red')
    .slice(-6)
    .reverse()
    .map((h) => ({ title: h.title, reason: h.reason }));
  return {
    adopted: state.stats.adopted,
    discarded: state.stats.discarded + state.stats.flushedRed,
    recentDiscardReasons,
  };
}

export function buildViewPayload(state, config, env = process.env, options = {}) {
  const budget = getBudgetSnapshot(state, config);
  const prior = computeEmpiricalPrior(state.stats, config.calibration);
  const auth = resolveDecisionsAuth(config.decisions || {}, env, options);
  const activeProposals = state.proposals.filter((p) =>
    ['proposed', 'building', 'ready_branch'].includes(p.status),
  );
  const resolvedProposals = state.proposals
    .filter((p) => !['proposed', 'building', 'ready_branch'].includes(p.status))
    .slice(0, 15);
  return {
    mode: state.mode,
    updatedAt: state.updatedAt,
    lastScanAt: state.lastScanAt,
    lastScanStatus: state.lastScanStatus,
    lastScanError: state.lastScanError,
    decisionsModel: auth.model || config.decisions?.model || 'gemini-decision-1',
    decisionsConfigured: Boolean(auth.apiKey),
    decisionsAuthSource: auth.source,
    decisionsKeychainService: auth.keychainService,
    budget,
    calibration: prior,
    stats: state.stats,
    counts: {
      readyBranches: activeProposals.filter((p) => p.status === 'ready_branch').length,
      building: activeProposals.filter((p) => p.status === 'building').length,
      proposed: activeProposals.filter((p) => p.status === 'proposed').length,
    },
    activeProposals,
    resolvedProposals,
    sessionsTracked: state.sessions.length,
    droppedRemembered: Object.keys(state.droppedFingerprints || {}).length,
    ideator: {
      enabled: config.ideator?.enabled !== false,
      lastAt: state.lastIdeatorAt || null,
      lastStatus: state.lastIdeatorStatus || 'idle',
      lastError: state.lastIdeatorError || '',
    },
    ...(options.ambient ? { ambient: options.ambient } : {}),
  };
}
