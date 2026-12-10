/**
 * Speculative Dev Persistent Ledger, Config & Daily Budget Store
 * ==============================================================
 *
 * Disk is the shared source of truth between synchronous Antigravity hooks,
 * the Right Auxiliary Pane sidecar daemon, and the `/speculate` CLI.
 */
import crypto from 'node:crypto';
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

export const IMPACT_FOCUS_OPTIONS = [
  { id: 'edge_case_tests', label: 'Regression & edge-case tests' },
  { id: 'reliability_guards', label: 'Bug & reliability guards' },
  { id: 'perf_checks', label: 'Performance & frame-budget checks' },
  { id: 'ui_polish', label: 'UI, layout & accessibility polish' },
  { id: 'small_refactors', label: 'Small simplification & cleanup' },
];

export const AVOID_WORK_OPTIONS = [
  { id: 'docs_copy', label: 'Docs & copy tweaks' },
  { id: 'cosmetic_renames', label: 'Cosmetic formatting or renames' },
  { id: 'speculative_features', label: 'Unrequested new features' },
  { id: 'dirty_wip', label: 'Touching uncommitted WIP files' },
];

const IMPACT_FOCUS_IDS = new Set(IMPACT_FOCUS_OPTIONS.map((o) => o.id));
const AVOID_WORK_IDS = new Set(AVOID_WORK_OPTIONS.map((o) => o.id));

function normalizeRepoNameList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '')
      .trim()
      .replace(/^\/+|\/+$/g, '')
      .slice(0, 80);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

export function isRepoIgnored(proposalOrRepo, ignoreRepos = []) {
  if (!Array.isArray(ignoreRepos) || ignoreRepos.length === 0) return false;
  const ignoredSet = new Set(
    ignoreRepos.map((r) => String(r || '').trim().toLowerCase()).filter(Boolean),
  );
  if (ignoredSet.size === 0) return false;
  if (typeof proposalOrRepo === 'string') {
    const name = proposalOrRepo.trim().toLowerCase();
    return Boolean(name && ignoredSet.has(name));
  }
  if (!proposalOrRepo || typeof proposalOrRepo !== 'object') return false;
  const repoName = String(proposalOrRepo.repoName || '').trim().toLowerCase();
  if (repoName && ignoredSet.has(repoName)) return true;
  const repoPath = String(proposalOrRepo.repoPath || '').trim();
  if (repoPath) {
    const base = path.basename(repoPath).toLowerCase();
    if (base && ignoredSet.has(base)) return true;
  }
  return false;
}

export function validatePreferencesPatch(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'INVALID_PREFERENCES', error: 'Preferences payload must be a JSON object.' };
  }
  if (patch.impactFocus !== undefined) {
    if (!Array.isArray(patch.impactFocus) || !patch.impactFocus.every((v) => typeof v === 'string')) {
      return {
        ok: false,
        code: 'INVALID_PREFERENCES',
        error: 'impactFocus must be an array of preference ID strings.',
      };
    }
    const invalid = patch.impactFocus
      .map((s) => s.trim())
      .filter((id) => id && !IMPACT_FOCUS_IDS.has(id));
    if (invalid.length > 0) {
      return {
        ok: false,
        code: 'INVALID_PREFERENCES',
        error: `Unknown impactFocus value(s): ${invalid.join(', ')}. Valid options: ${Array.from(IMPACT_FOCUS_IDS).join(', ')}.`,
      };
    }
  }
  if (patch.avoidWork !== undefined) {
    if (!Array.isArray(patch.avoidWork) || !patch.avoidWork.every((v) => typeof v === 'string')) {
      return {
        ok: false,
        code: 'INVALID_PREFERENCES',
        error: 'avoidWork must be an array of preference ID strings.',
      };
    }
    const invalid = patch.avoidWork
      .map((s) => s.trim())
      .filter((id) => id && !AVOID_WORK_IDS.has(id));
    if (invalid.length > 0) {
      return {
        ok: false,
        code: 'INVALID_PREFERENCES',
        error: `Unknown avoidWork value(s): ${invalid.join(', ')}. Valid options: ${Array.from(AVOID_WORK_IDS).join(', ')}.`,
      };
    }
  }
  for (const key of ['focusRepos', 'ignoreRepos']) {
    if (patch[key] !== undefined) {
      if (!Array.isArray(patch[key]) || !patch[key].every((v) => typeof v === 'string')) {
        return {
          ok: false,
          code: 'INVALID_PREFERENCES',
          error: `${key} must be an array of repository name strings.`,
        };
      }
    }
  }
  if (patch.customGuidance !== undefined && typeof patch.customGuidance !== 'string') {
    return {
      ok: false,
      code: 'INVALID_PREFERENCES',
      error: 'customGuidance must be a string.',
    };
  }
  for (const key of ['configured', 'dismissedSetup']) {
    if (patch[key] !== undefined && typeof patch[key] !== 'boolean') {
      return {
        ok: false,
        code: 'INVALID_PREFERENCES',
        error: `${key} must be a boolean.`,
      };
    }
  }
  return { ok: true };
}

export function normalizePreferences(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const impactFocus = Array.isArray(src.impactFocus)
    ? Array.from(new Set(src.impactFocus.map((s) => String(s || '').trim()).filter((id) => IMPACT_FOCUS_IDS.has(id))))
    : [];
  const avoidWork = Array.isArray(src.avoidWork)
    ? Array.from(new Set(src.avoidWork.map((s) => String(s || '').trim()).filter((id) => AVOID_WORK_IDS.has(id))))
    : [];
  const focusRepos = normalizeRepoNameList(src.focusRepos);
  const ignoreRepos = normalizeRepoNameList(src.ignoreRepos);
  const customGuidance = typeof src.customGuidance === 'string' ? src.customGuidance.trim().slice(0, 200) : '';
  const configured = Boolean(src.configured);
  const dismissedSetup = Boolean(src.dismissedSetup);
  return {
    configured,
    dismissedSetup,
    impactFocus,
    avoidWork,
    focusRepos,
    ignoreRepos,
    customGuidance,
  };
}

export function normalizeTasteMemory(raw = {}, fallbackSignalCount = 0) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rules = Array.isArray(src.rules)
    ? src.rules
        .filter((r) => r && typeof r === 'object' && typeof r.text === 'string' && r.text.trim())
        .slice(0, 16)
        .map((r) => ({
          id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `mem_${crypto.createHash('sha1').update(r.text).digest('hex').slice(0, 8)}`,
          text: String(r.text).replace(/\s+/g, ' ').trim().slice(0, 180),
          repo: typeof r.repo === 'string' ? r.repo.trim().slice(0, 80) : '',
          kind: r.kind === 'avoid' ? 'avoid' : 'prefer',
          pinned: Boolean(r.pinned),
          source: r.source === 'manual' ? 'manual' : 'auto',
          createdAt: typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : new Date().toISOString(),
          updatedAt: typeof r.updatedAt === 'string' && r.updatedAt ? r.updatedAt : new Date().toISOString(),
        }))
    : [];
  const signalCounter = Math.max(
    0,
    Math.round(Number(src.signalCounter ?? fallbackSignalCount ?? 0)),
  );
  const lastDistilledSignalCount = Math.max(
    0,
    Math.round(Number(src.lastDistilledSignalCount ?? 0)),
  );
  return {
    rules,
    signalCounter,
    lastDistilledAt: typeof src.lastDistilledAt === 'string' && src.lastDistilledAt ? src.lastDistilledAt : null,
    lastDistillAttemptAt:
      typeof src.lastDistillAttemptAt === 'string' && src.lastDistillAttemptAt
        ? src.lastDistillAttemptAt
        : null,
    lastDistilledSignalCount,
    lastStatus: typeof src.lastStatus === 'string' && src.lastStatus ? src.lastStatus : 'idle',
    lastError: typeof src.lastError === 'string' ? src.lastError : '',
  };
}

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
    preferences: normalizePreferences({ ...(defaults.preferences || {}), ...(user.preferences || {}) }),
    memory: { ...(defaults.memory || {}), ...(user.memory || {}) },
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
    preferences: { ...(current.preferences || {}), ...(patch.preferences || {}) },
    memory: { ...(current.memory || {}), ...(patch.memory || {}) },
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
    tasteMemory: normalizeTasteMemory({}, 0),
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
  const ratings = Array.isArray(parsed.ratings) ? parsed.ratings.slice(-100) : [];
  const history = Array.isArray(parsed.history) ? parsed.history.slice(-100) : [];
  const fallbackSignals = ratings.length + history.length;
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
    ratings,
    tasteMemory: normalizeTasteMemory(parsed.tasteMemory, fallbackSignals),
    history,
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
  const prevMem = normalizeTasteMemory(state.tasteMemory, 0);
  const nextTasteMemory =
    normalizedRating && prevRating !== normalizedRating
      ? { ...prevMem, signalCounter: prevMem.signalCounter + 1 }
      : prevMem;
  return {
    state: {
      ...state,
      proposals: nextProposals,
      ratings: nextRatings,
      stats,
      tasteMemory: nextTasteMemory,
      ...(ratingChanged ? { lastIdeatorContextHash: '' } : {}),
    },
    proposal: updated,
    rating: normalizedRating,
    code: 'OK',
  };
}

/**
 * Adds a manual (pinned by default) developer rule to Taste Memory.
 */
export function addTasteMemoryRule(state, input = {}, options = {}) {
  if (!input || typeof input !== 'object' || typeof input.text !== 'string') {
    return { state, rule: null, code: 'INVALID_RULE', error: 'Rule text must be a string.' };
  }
  const text = input.text.replace(/\s+/g, ' ').trim().slice(0, 180);
  if (text.length < 6) {
    return { state, rule: null, code: 'INVALID_RULE', error: 'Rule text must be at least 6 characters.' };
  }
  if (input.kind !== undefined && input.kind !== 'prefer' && input.kind !== 'avoid') {
    return { state, rule: null, code: 'INVALID_RULE', error: 'Rule kind must be "prefer" or "avoid".' };
  }
  if (input.repo !== undefined && typeof input.repo !== 'string') {
    return { state, rule: null, code: 'INVALID_RULE', error: 'Rule repo must be a string.' };
  }
  const kind = input.kind === 'avoid' ? 'avoid' : 'prefer';
  const repo = typeof input.repo === 'string' ? input.repo.trim().slice(0, 80) : '';
  const pinned = input.pinned !== false;
  const maxRules = Math.max(2, Math.min(16, Number(options.maxRules ?? 8)));
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const mem = normalizeTasteMemory(state.tasteMemory, 0);
  const id = `mem_${crypto.createHash('sha1').update(`${kind}|${repo.toLowerCase()}|${text.toLowerCase()}`).digest('hex').slice(0, 8)}`;

  const existingIdx = mem.rules.findIndex((r) => r.id === id || r.text.toLowerCase() === text.toLowerCase());
  if (existingIdx === -1) {
    const pinnedExistingCount = mem.rules.filter((r) => r.pinned).length;
    if (pinnedExistingCount >= maxRules) {
      return {
        state,
        rule: null,
        code: 'SLOTS_FULL',
        error: `All ${maxRules} taste memory slots are pinned. Unpin or forget a rule before adding another.`,
      };
    }
  }
  const rule = {
    id,
    text,
    repo,
    kind,
    pinned,
    source: input.source === 'auto' ? 'auto' : 'manual',
    createdAt: existingIdx >= 0 ? mem.rules[existingIdx].createdAt : nowIso,
    updatedAt: nowIso,
  };
  let nextRules;
  if (existingIdx >= 0) {
    nextRules = [...mem.rules];
    nextRules[existingIdx] = rule;
  } else {
    nextRules = [rule, ...mem.rules];
    if (nextRules.length > maxRules) {
      // Never evict pinned rules; trim oldest unpinned rules only.
      const pinnedList = nextRules.filter((r) => r.pinned);
      const autoList = nextRules.filter((r) => !r.pinned);
      nextRules = [...pinnedList, ...autoList].slice(0, maxRules);
    }
  }
  return {
    state: {
      ...state,
      tasteMemory: { ...mem, rules: nextRules },
      lastIdeatorContextHash: '',
    },
    rule,
    code: 'OK',
  };
}

/**
 * Toggles or sets the pinned status of an existing Taste Memory rule.
 */
export function setTasteMemoryRulePinned(state, ruleId, pinned, options = {}) {
  const mem = normalizeTasteMemory(state.tasteMemory, 0);
  const idx = mem.rules.findIndex((r) => r.id === ruleId);
  if (idx === -1) return { state, rule: null, code: 'NOT_FOUND' };
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const prev = mem.rules[idx];
  const nextPinned = typeof pinned === 'boolean' ? pinned : !prev.pinned;
  const updated = { ...prev, pinned: nextPinned, updatedAt: nowIso };
  const nextRules = [...mem.rules];
  nextRules[idx] = updated;
  return {
    state: {
      ...state,
      tasteMemory: { ...mem, rules: nextRules },
      lastIdeatorContextHash: '',
    },
    rule: updated,
    code: 'OK',
  };
}

/**
 * Removes (forgets) a Taste Memory rule by ID.
 */
export function forgetTasteMemoryRule(state, ruleId) {
  const mem = normalizeTasteMemory(state.tasteMemory, 0);
  const idx = mem.rules.findIndex((r) => r.id === ruleId);
  if (idx === -1) return { state, removed: null, code: 'NOT_FOUND' };
  const removed = mem.rules[idx];
  const nextRules = mem.rules.filter((r) => r.id !== ruleId);
  return {
    state: {
      ...state,
      tasteMemory: { ...mem, rules: nextRules },
      lastIdeatorContextHash: '',
    },
    removed,
    code: 'OK',
  };
}

/**
 * Merges freshly auto-distilled Taste Memory rules with existing user-pinned rules.
 * Pinned rules are always preserved verbatim; auto rules fill remaining slots up to maxRules.
 */
export function applyDistilledTasteRules(state, rawAutoRules = [], options = {}) {
  const maxRules = Math.max(2, Math.min(16, Number(options.maxRules ?? 8)));
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const mem = normalizeTasteMemory(state.tasteMemory, 0);
  const pinnedRules = mem.rules.filter((r) => r.pinned);
  const seenTexts = new Set(pinnedRules.map((r) => r.text.toLowerCase()));
  const slotsLeft = Math.max(0, maxRules - pinnedRules.length);

  const autoRules = [];
  for (const raw of Array.isArray(rawAutoRules) ? rawAutoRules : []) {
    if (autoRules.length >= slotsLeft) break;
    const text = String(raw?.text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (text.length < 6) continue;
    const key = text.toLowerCase();
    if (seenTexts.has(key)) continue;
    seenTexts.add(key);
    const kind = raw.kind === 'avoid' ? 'avoid' : 'prefer';
    const repo = typeof raw.repo === 'string' ? raw.repo.trim().slice(0, 80) : '';
    const id = `mem_${crypto.createHash('sha1').update(`${kind}|${repo.toLowerCase()}|${key}`).digest('hex').slice(0, 8)}`;
    autoRules.push({
      id,
      text,
      repo,
      kind,
      pinned: false,
      source: 'auto',
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  const nextRules = [...pinnedRules, ...autoRules].slice(0, maxRules);
  const nextSignalMark = Number.isFinite(Number(options.signalCountSnapshot))
    ? Math.min(mem.signalCounter, Math.max(mem.lastDistilledSignalCount, Number(options.signalCountSnapshot)))
    : mem.signalCounter;
  return {
    state: {
      ...state,
      tasteMemory: {
        ...mem,
        rules: nextRules,
        lastDistilledAt: nowIso,
        lastDistillAttemptAt: nowIso,
        lastDistilledSignalCount: nextSignalMark,
        lastStatus: options.status || 'ok',
        lastError: options.error || '',
      },
      lastIdeatorContextHash: '',
    },
    rules: nextRules,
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

  const prevMem = normalizeTasteMemory(state.tasteMemory, 0);
  const isFeedbackOutcome = ['adopted', 'steered', 'discarded', 'flushed_red'].includes(outcome);
  const nextTasteMemory = isFeedbackOutcome
    ? { ...prevMem, signalCounter: prevMem.signalCounter + 1 }
    : prevMem;

  return {
    state: {
      ...state,
      proposals: nextProposals,
      ratings: nextRatings,
      tasteMemory: nextTasteMemory,
      stats,
      dailyUsage,
      history,
    },
    proposal: updated,
  };
}

export function buildFeedbackSummary(state, config = {}) {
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
  const preferences = normalizePreferences(config?.preferences || {});
  const mem = normalizeTasteMemory(state.tasteMemory, 0);
  const tasteRules = mem.rules.map((r) => ({
    id: r.id,
    text: r.text,
    repo: r.repo || '',
    kind: r.kind,
    pinned: Boolean(r.pinned),
  }));
  return {
    adopted: state.stats.adopted,
    discarded: state.stats.discarded + state.stats.flushedRed,
    thumbsUp: Number(state.stats.thumbsUp || 0),
    thumbsDown: Number(state.stats.thumbsDown || 0),
    recentDiscardReasons,
    recentUpvoted,
    recentDownvoted,
    anglePreferences,
    preferences,
    tasteRules,
    signalCounter: mem.signalCounter,
  };
}

export function buildViewPayload(state, config, env = process.env, options = {}) {
  const budget = getBudgetSnapshot(state, config, {
    inFlightTokensApprox: options.inFlightTokensApprox ?? options.ambient?.inFlightTokensApprox ?? 0,
  });
  const prior = computeEmpiricalPrior(state.stats, config.calibration);
  const auth = resolveDecisionsAuth(config.decisions || {}, env, options);
  const preferences = normalizePreferences(config.preferences || {});
  const activeProposals = state.proposals.filter((p) => {
    if (!['proposed', 'building', 'ready_branch'].includes(p.status)) return false;
    if (p.status === 'proposed' && isRepoIgnored(p, preferences.ignoreRepos)) return false;
    return true;
  });
  const allStaleProposals = state.proposals.filter(
    (p) => p.status === 'stale' && !isRepoIgnored(p, preferences.ignoreRepos),
  );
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
  const mem = normalizeTasteMemory(state.tasteMemory, 0);
  const autoDistillEvery = Math.max(1, Number(config.memory?.autoDistillEvery ?? 5));
  const maxRules = Math.max(2, Math.min(16, Number(config.memory?.maxRules ?? 8)));
  const signalsSinceDistill = Math.max(0, mem.signalCounter - mem.lastDistilledSignalCount);
  const pinnedCount = mem.rules.filter((r) => r.pinned).length;
  const repoNamesSet = new Set();
  for (const p of state.proposals) {
    if (p.repoName) repoNamesSet.add(p.repoName);
  }
  for (const r of preferences.focusRepos) repoNamesSet.add(r);
  for (const r of preferences.ignoreRepos) repoNamesSet.add(r);
  const knownRepos = Array.from(repoNamesSet).sort((a, b) => a.localeCompare(b));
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
    preferences,
    preferenceCatalog: {
      impactFocus: IMPACT_FOCUS_OPTIONS,
      avoidWork: AVOID_WORK_OPTIONS,
    },
    tasteMemory: {
      enabled: config.memory?.enabled !== false,
      rules: mem.rules,
      pinnedCount,
      maxRules,
      autoDistillEvery,
      signalCounter: mem.signalCounter,
      signalsSinceDistill,
      lastDistilledAt: mem.lastDistilledAt,
      lastDistillAttemptAt: mem.lastDistillAttemptAt,
      lastStatus: mem.lastStatus,
      lastError: mem.lastError,
    },
    knownRepos,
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
