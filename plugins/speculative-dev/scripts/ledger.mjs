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
    lastScanSessionsCount: 0,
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
      ideatorTokensUsed: 0,
      decisionTokensUsed: 0,
      buildTokensUsed: 0,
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
      staleMarked: 0,
      thumbsUp: 0,
      thumbsDown: 0,
      unsettledThumbsUp: 0,
      unsettledThumbsDown: 0,
      decisionCallsTotal: 0,
      ideatorCallsTotal: 0,
      lifetimeTokensUsed: 0,
    },
    ratings: [],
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
    lastScanSessionsCount: Math.max(0, Number(parsed.lastScanSessionsCount || 0)),
    proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
    droppedFingerprints: pruneDroppedFingerprints(parsed.droppedFingerprints, now.getTime()),
    dailyUsage: usage,
    stats: { ...base.stats, ...(parsed.stats || {}) },
    ratings: Array.isArray(parsed.ratings) ? parsed.ratings.slice(-100) : [],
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

export function getBudgetSnapshot(state, config, liveOverride = {}) {
  const cap = config.budget || {};
  const usage = state.dailyUsage || {};
  const decisionCap = Number(cap.dailyDecisionCalls ?? 200);
  const ideatorCap = Number(cap.dailyIdeatorCalls ?? 24);
  const buildCap = Number(cap.dailySpeculativeBuilds ?? 2);
  const tokenCap = Number(cap.dailyTokenEstimateCap ?? 400000);
  const scanCooldownMinutes = Math.max(0, Number(config.harvester?.scanCooldownMinutes ?? 15));
  const tokensUsed = Number(usage.tokensUsed || 0);
  const ideatorTokensUsed = Number(usage.ideatorTokensUsed || 0);
  const decisionTokensUsed = Number(usage.decisionTokensUsed || 0);
  const buildTokensUsed = Number(usage.buildTokensUsed || 0);
  const inFlightTokensApprox = Math.max(0, Math.round(Number(liveOverride.inFlightTokensApprox || 0)));
  const tokensApproxTotal = tokensUsed + inFlightTokensApprox;
  const lifetimeTokensUsed = Math.max(
    tokensUsed,
    Number(state.stats?.lifetimeTokensUsed || 0),
  ) + inFlightTokensApprox;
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
    tokensUsed,
    ideatorTokensUsed,
    decisionTokensUsed,
    buildTokensUsed,
    inFlightTokensApprox,
    tokensApproxTotal,
    lifetimeTokensUsed,
    tokensCap: tokenCap,
    tokensRemaining: Math.max(0, tokenCap - tokensUsed),
    tokensAdopted: Number(usage.tokensAdopted || 0),
    tokensWasted: Number(usage.tokensWasted || 0),
    maxDiffLines: Number(cap.maxDiffLines ?? 250),
    scanCooldownMinutes,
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
const RESTORE_GRACE_MS = 24 * 3600 * 1000;

function isWithinRestoreGrace(proposal, nowMs) {
  if (!proposal || !proposal.restoredAt) return false;
  const restoredMs = Date.parse(proposal.restoredAt);
  return Number.isFinite(restoredMs) && nowMs - restoredMs < RESTORE_GRACE_MS;
}

export function upsertProposals(state, scoredCandidates, options = {}) {
  const byFingerprint = new Map(state.proposals.map((p) => [p.fingerprint, p]));
  const nextStats = { ...state.stats };
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const droppedFingerprints = { ...(state.droppedFingerprints || {}) };

  for (const item of scoredCandidates) {
    const existing = byFingerprint.get(item.fingerprint);
    if (existing && TERMINAL_PROPOSAL_STATUSES.has(existing.status)) {
      continue;
    }
    if (item.gate?.action === 'drop') {
      if (existing && existing.status === 'proposed') {
        if (isWithinRestoreGrace(existing, nowMs)) {
          byFingerprint.set(item.fingerprint, {
            ...existing,
            decision: item.decision || existing.decision,
            decisionStatus: item.decisionStatus || existing.decisionStatus,
            gate: item.gate || existing.gate,
            updatedAt: nowIso,
          });
          continue;
        }
        nextStats.staleMarked = Number(nextStats.staleMarked || 0) + 1;
        byFingerprint.set(item.fingerprint, {
          ...existing,
          status: 'stale',
          staleReason: item.gate?.reason || 'Confidence fell below threshold on re-evaluation.',
          staleAt: nowIso,
          decision: item.decision || existing.decision,
          decisionStatus: item.decisionStatus || existing.decisionStatus,
          gate: item.gate || existing.gate,
          updatedAt: nowIso,
        });
        continue;
      }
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
    let merged;
    if (existing) {
      const preserveScored =
        !item.decision && existing.decision && existing.decisionStatus === 'scored';
      merged = {
        ...existing,
        title: item.title,
        evidence: item.evidence,
        ...(item.angle ? { angle: item.angle } : {}),
        ...(item.impactSummary ? { impactSummary: item.impactSummary } : {}),
        ...(item.technicalNotes ? { technicalNotes: item.technicalNotes } : {}),
        ...(item.rationale ? { rationale: item.rationale } : {}),
        ...(item.implementationSketch ? { implementationSketch: item.implementationSketch } : {}),
        ...(Array.isArray(item.linkedSessionIds) && item.linkedSessionIds.length > 0
          ? { linkedSessionIds: item.linkedSessionIds }
          : {}),
        ...(item.branchContext ? { branchContext: item.branchContext } : {}),
        decision: preserveScored ? existing.decision : item.decision || existing.decision,
        decisionStatus: preserveScored
          ? existing.decisionStatus
          : item.decisionStatus || existing.decisionStatus,
        decisionError: preserveScored ? '' : item.decisionError || '',
        gate: preserveScored ? existing.gate : item.gate || existing.gate,
        updatedAt: nowIso,
      };
      if (item.angle && !item.branchContext) {
        delete merged.branchContext;
      }
    } else {
      merged = {
        ...item,
        status: item.status || 'proposed',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }
    byFingerprint.set(item.fingerprint, merged);
  }

  const proposals = Array.from(byFingerprint.values()).sort((a, b) => {
    const rank = (p) => {
      if (p.status === 'ready_branch') return 5;
      if (p.status === 'building') return 4;
      if (p.status === 'proposed') return 3;
      if (p.status === 'stale') return 2;
      return 1;
    };
    const rDiff = rank(b) - rank(a);
    if (rDiff !== 0) return rDiff;
    const ratingNudge = (p) => (p.rating === 'up' ? 0.08 : p.rating === 'down' ? -0.15 : 0);
    const pA = (a.gate?.effectivePAdopt ?? a.decision?.pAdopt ?? 0) + ratingNudge(a);
    const pB = (b.gate?.effectivePAdopt ?? b.decision?.pAdopt ?? 0) + ratingNudge(b);
    return pB - pA;
  });

  return {
    ...state,
    proposals: proposals.slice(0, 60),
    stats: nextStats,
    droppedFingerprints: pruneDroppedFingerprints(droppedFingerprints, now.getTime()),
  };
}

/**
 * Transitions existing `proposed` proposals to `stale` for human review during
 * fan-out/reduce rescans. Never touches building, ready_branch, or terminal items.
 * Duplicate entries for the same proposalId are merged so deterministic flags
 * (`clearBranch`, `forceBranchGone`) are never dropped behind an LLM reducer note.
 */
export function markProposalsStale(state, staleEntries = [], options = {}) {
  if (!Array.isArray(staleEntries) || staleEntries.length === 0) {
    return { state, markedIds: [] };
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const byId = new Map();
  for (const entry of staleEntries) {
    if (!entry || !entry.proposalId) continue;
    const prev = byId.get(entry.proposalId);
    if (!prev) {
      byId.set(entry.proposalId, { ...entry });
    } else {
      byId.set(entry.proposalId, {
        ...prev,
        reason: prev.reason || entry.reason,
        supersededByTitle: prev.supersededByTitle || entry.supersededByTitle,
        clearBranch: Boolean(prev.clearBranch || entry.clearBranch),
        forceBranchGone: Boolean(prev.forceBranchGone || entry.forceBranchGone),
      });
    }
  }
  if (byId.size === 0) return { state, markedIds: [] };

  const markedIds = [];
  const nextStats = { ...state.stats };
  const nextProposals = state.proposals.map((p) => {
    const entry = byId.get(p.id);
    if (!entry || p.status !== 'proposed') return p;
    const effectiveForceBranchGone = Boolean(entry.forceBranchGone && p.branchContext);
    if (!effectiveForceBranchGone && isWithinRestoreGrace(p, nowMs)) {
      return p;
    }
    markedIds.push(p.id);
    nextStats.staleMarked = Number(nextStats.staleMarked || 0) + 1;
    const updated = {
      ...p,
      status: 'stale',
      staleReason: String(entry.reason || 'Superseded or no longer relevant.').slice(0, 260),
      staleAt: nowIso,
      updatedAt: nowIso,
      ...(entry.supersededByTitle ? { supersededByTitle: String(entry.supersededByTitle).slice(0, 100) } : {}),
    };
    if (entry.clearBranch) {
      delete updated.branchContext;
    }
    return updated;
  });

  if (markedIds.length === 0) return { state, markedIds };
  return {
    state: { ...state, proposals: nextProposals, stats: nextStats },
    markedIds,
  };
}

/**
 * Restores a `stale` proposal back to `proposed` with a 24h restore grace period.
 */
export function restoreStaleProposal(state, proposalId, options = {}) {
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) return { state, proposal: null, code: 'NOT_FOUND' };
  const prev = state.proposals[idx];
  if (TERMINAL_PROPOSAL_STATUSES.has(prev.status)) {
    return { state, proposal: null, code: 'ALREADY_RESOLVED', previousStatus: prev.status };
  }
  if (prev.status !== 'stale') {
    return { state, proposal: null, code: 'NOT_STALE', previousStatus: prev.status };
  }
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const updated = {
    ...prev,
    status: 'proposed',
    restoredAt: nowIso,
    updatedAt: nowIso,
  };
  delete updated.staleReason;
  delete updated.staleAt;
  delete updated.supersededByTitle;
  const nextProposals = [...state.proposals];
  nextProposals[idx] = updated;
  return {
    state: { ...state, proposals: nextProposals },
    proposal: updated,
    code: 'OK',
  };
}

/**
 * Records or clears a developer thumbs-up / thumbs-down rating on a proposal.
 * Feeds both the LLM ideator prompt, the Gemini Decisions API feedback block,
 * and gentle unsettled Beta-Binomial calibration without double-counting terminal outcomes.
 */
export function rateProposalInState(state, proposalId, rating, options = {}) {
  const normalizedRating = rating === 'up' || rating === 'down' ? rating : rating === null ? null : undefined;
  if (normalizedRating === undefined) {
    return { state, proposal: null, code: 'INVALID_RATING' };
  }
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) return { state, proposal: null, code: 'NOT_FOUND' };
  const prev = state.proposals[idx];
  if (TERMINAL_PROPOSAL_STATUSES.has(prev.status)) {
    return { state, proposal: null, code: 'ALREADY_RESOLVED', previousStatus: prev.status };
  }

  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const prevRating = prev.rating === 'up' || prev.rating === 'down' ? prev.rating : null;
  const note = typeof options.note === 'string' ? options.note.trim().slice(0, 160) : '';

  const updated = { ...prev, updatedAt: nowIso };
  if (normalizedRating) {
    updated.rating = normalizedRating;
    updated.ratedAt = nowIso;
    if (note) updated.ratingNote = note;
    else delete updated.ratingNote;
  } else {
    delete updated.rating;
    delete updated.ratedAt;
    delete updated.ratingNote;
  }

  const nextProposals = [...state.proposals];
  nextProposals[idx] = updated;

  const existingRatings = Array.isArray(state.ratings) ? state.ratings : [];
  const filteredRatings = existingRatings.filter((r) => r.id !== prev.id);
  const nextRatings = normalizedRating
    ? [
        ...filteredRatings,
        {
          id: prev.id,
          title: prev.title,
          repoName: prev.repoName || '',
          angle: prev.angle || prev.sourceKind || '',
          impactSummary: String(prev.impactSummary || prev.rationale || '').slice(0, 140),
          rating: normalizedRating,
          note,
          pAdopt: prev.decision?.pAdopt ?? null,
          lane: prev.decision?.lane ?? null,
          at: nowIso,
          settled: false,
        },
      ].slice(-100)
    : filteredRatings;

  const stats = { ...state.stats };
  if (prevRating === 'up') stats.thumbsUp = Math.max(0, Number(stats.thumbsUp || 0) - 1);
  if (prevRating === 'down') stats.thumbsDown = Math.max(0, Number(stats.thumbsDown || 0) - 1);
  if (normalizedRating === 'up') stats.thumbsUp = Number(stats.thumbsUp || 0) + 1;
  if (normalizedRating === 'down') stats.thumbsDown = Number(stats.thumbsDown || 0) + 1;
  stats.unsettledThumbsUp = nextRatings.filter((r) => !r.settled && r.rating === 'up').length;
  stats.unsettledThumbsDown = nextRatings.filter((r) => !r.settled && r.rating === 'down').length;

  const ratingChanged = prevRating !== normalizedRating || note !== (prev.ratingNote || '');
  return {
    state: {
      ...state,
      proposals: nextProposals,
      ratings: nextRatings,
      stats,
      ...(ratingChanged ? { lastIdeatorContextHash: '' } : {}),
    },
    proposal: updated,
    rating: normalizedRating,
    code: 'OK',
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

  const nextRatings = (Array.isArray(state.ratings) ? state.ratings : []).map((r) =>
    r.id === prev.id ? { ...r, settled: true } : r,
  );
  stats.unsettledThumbsUp = nextRatings.filter((r) => !r.settled && r.rating === 'up').length;
  stats.unsettledThumbsDown = nextRatings.filter((r) => !r.settled && r.rating === 'down').length;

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
      rating: prev.rating || null,
      at: new Date().toISOString(),
    },
  ].slice(-100);

  return {
    state: { ...state, proposals: nextProposals, ratings: nextRatings, stats, dailyUsage, history },
    proposal: updated,
  };
}

export function buildFeedbackSummary(state) {
  const recentDiscardReasons = state.history
    .filter((h) => h.outcome === 'discarded' || h.outcome === 'flushed_red')
    .slice(-6)
    .reverse()
    .map((h) => ({ title: h.title, reason: h.reason }));
  const ratings = Array.isArray(state.ratings) ? state.ratings : [];
  const recentUpvoted = ratings
    .filter((r) => r.rating === 'up')
    .slice(-8)
    .reverse()
    .map((r) => ({
      title: r.title,
      repoName: r.repoName || '',
      angle: r.angle || '',
      note: r.note || '',
    }));
  const recentDownvoted = ratings
    .filter((r) => r.rating === 'down')
    .slice(-8)
    .reverse()
    .map((r) => ({
      title: r.title,
      repoName: r.repoName || '',
      angle: r.angle || '',
      note: r.note || '',
    }));
  const anglePreferences = {};
  for (const r of ratings) {
    const key = r.angle || 'other';
    if (!anglePreferences[key]) anglePreferences[key] = { up: 0, down: 0 };
    if (r.rating === 'up') anglePreferences[key].up += 1;
    else if (r.rating === 'down') anglePreferences[key].down += 1;
  }
  return {
    adopted: state.stats.adopted,
    discarded: state.stats.discarded + state.stats.flushedRed,
    thumbsUp: Number(state.stats.thumbsUp || 0),
    thumbsDown: Number(state.stats.thumbsDown || 0),
    recentDiscardReasons,
    recentUpvoted,
    recentDownvoted,
    anglePreferences,
  };
}

export function buildViewPayload(state, config, env = process.env, options = {}) {
  const budget = getBudgetSnapshot(state, config, {
    inFlightTokensApprox: options.inFlightTokensApprox ?? options.ambient?.inFlightTokensApprox ?? 0,
  });
  const prior = computeEmpiricalPrior(state.stats, config.calibration);
  const auth = resolveDecisionsAuth(config.decisions || {}, env, options);
  const activeProposals = state.proposals.filter((p) =>
    ['proposed', 'building', 'ready_branch'].includes(p.status),
  );
  const allStaleProposals = state.proposals.filter((p) => p.status === 'stale');
  const staleProposals = allStaleProposals.slice(0, 20);
  const resolvedProposals = state.proposals
    .filter((p) => TERMINAL_PROPOSAL_STATUSES.has(p.status))
    .slice(0, 15);
  const linkedSessionIds = new Set();
  for (const p of state.proposals) {
    if (p.sourceSessionId) linkedSessionIds.add(p.sourceSessionId);
    if (Array.isArray(p.linkedSessionIds)) {
      for (const sid of p.linkedSessionIds) {
        if (sid) linkedSessionIds.add(sid);
      }
    }
  }
  const sessionsTracked = Math.max(
    state.sessions.length,
    Number(state.lastScanSessionsCount || 0),
    linkedSessionIds.size,
  );
  const policy = {
    minProposeConfidence: Number(config.decisions?.minProposeConfidence ?? 0.45),
    minAutoConfidence: Number(config.decisions?.minAutoConfidence ?? 0.78),
    maxAutoReviewTax: Number(config.decisions?.maxAutoReviewTax ?? 1.25),
    minHitRateForAuto: Number(config.calibration?.minHitRateForAuto ?? 0.35),
    maxSessionsContext: Number(config.ideator?.maxSessionsContext ?? 8),
    maxDiffLines: Number(config.budget?.maxDiffLines ?? 250),
    scanCooldownMinutes: Math.max(0, Number(config.harvester?.scanCooldownMinutes ?? 15)),
    ambientPollIntervalSec: Math.max(
      1,
      Math.round(Number(options.ambient?.pollIntervalMs ?? config.harvester?.ambientPollIntervalMs ?? 20_000) / 1000),
    ),
  };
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
    policy,
    calibration: prior,
    stats: state.stats,
    counts: {
      readyBranches: activeProposals.filter((p) => p.status === 'ready_branch').length,
      building: activeProposals.filter((p) => p.status === 'building').length,
      proposed: activeProposals.filter((p) => p.status === 'proposed').length,
      stale: allStaleProposals.length,
    },
    activeProposals,
    staleProposals,
    resolvedProposals,
    sessionsTracked,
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
