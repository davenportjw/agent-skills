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
    budget: { ...(current.budget || {}), ...(patch.budget || {}) },
    calibration: { ...(current.calibration || {}), ...(patch.calibration || {}) },
    harvester: { ...(current.harvester || {}), ...(patch.harvester || {}) },
  };
  writeJsonAtomic(userConfigPath, next);
  return next;
}

export function emptyState(now = new Date()) {
  return {
    version: 1,
    mode: 'propose',
    updatedAt: now.toISOString(),
    lastScanAt: null,
    lastScanStatus: 'idle',
    lastScanError: '',
    onboardingNotifiedAt: null,
    sessions: [],
    proposals: [],
    dailyUsage: {
      date: todayKey(now),
      decisionCalls: 0,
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
    onboardingNotifiedAt:
      typeof parsed.onboardingNotifiedAt === 'string' && parsed.onboardingNotifiedAt.trim()
        ? parsed.onboardingNotifiedAt
        : null,
    sessions: Array.isArray(parsed.sessions) ? parsed.sessions.slice(-50) : [],
    proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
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
  const buildCap = Number(cap.dailySpeculativeBuilds ?? 2);
  const tokenCap = Number(cap.dailyTokenEstimateCap ?? 150000);
  return {
    date: usage.date || todayKey(),
    decisionCallsUsed: Number(usage.decisionCalls || 0),
    decisionCallsCap: decisionCap,
    decisionCallsRemaining: Math.max(0, decisionCap - Number(usage.decisionCalls || 0)),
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

export function upsertProposals(state, scoredCandidates) {
  const byFingerprint = new Map(state.proposals.map((p) => [p.fingerprint, p]));
  const terminalStatuses = new Set(['adopted', 'discarded', 'flushed_red', 'expired']);
  const nextStats = { ...state.stats };

  for (const item of scoredCandidates) {
    const existing = byFingerprint.get(item.fingerprint);
    if (existing && terminalStatuses.has(existing.status)) {
      continue;
    }
    if (item.gate?.action === 'drop') {
      if (!existing) nextStats.dropped += 1;
      continue;
    }
    const merged = existing
      ? {
          ...existing,
          title: item.title,
          evidence: item.evidence,
          decision: item.decision || existing.decision,
          decisionStatus: item.decisionStatus || existing.decisionStatus,
          decisionError: item.decisionError || '',
          gate: item.gate || existing.gate,
          updatedAt: new Date().toISOString(),
        }
      : {
          ...item,
          status: item.status || 'proposed',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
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
  };
}

const TERMINAL_PROPOSAL_STATUSES = new Set(['adopted', 'steered', 'discarded', 'flushed_red', 'expired']);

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
  };
}
