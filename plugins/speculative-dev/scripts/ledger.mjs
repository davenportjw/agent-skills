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
import { isSafeTargetedTestCommand } from './ast-graph-bridge.mjs';
import {
  DEFAULT_CROSS_REVIEW_CONFIG,
  normalizeCrossReviewConfig,
} from './cross-review-gate.mjs';
import { isSafeConversationId } from './fast-utils.mjs';
import { normalizeExecutorConfig } from './fleet-executor.mjs';
import { mergeTaskSpecs, normalizeSpecRelPath, normalizeTaskSpec } from './spec-store.mjs';
import {
  AUTO_BUILD_SIZE_LEVELS,
  AUTO_MERGE_SIZE_LEVELS,
  DEFAULT_AUTOSHIP_CONFIG,
  DEFAULT_DECISIONS_MODEL,
  IDEA_SIZE_CATALOG,
  IDEA_SIZE_RANK,
  SIZE_TIER_MAX_DIFF_LINES,
  VALID_IDEA_SIZES,
  computeEmpiricalPrior,
  inferIdeaSize,
  isAdcReauthError,
  normalizeAutoBuildMaxSize,
  normalizeAutoMergeMaxSize,
  normalizeAutoshipConfig,
  normalizeIdeaSize,
  resolveDecisionsAuth,
  resolveMaxDiffLinesForSize,
} from './decisions-client.mjs';

import {
  computeLegacyTruncatedFingerprints,
  hasSubstantiveTechnicalNotes,
  isEphemeralRepoFile,
  isLegacyTruncatedFingerprintMatch,
  isNonBuildableUiShortcut,
  isSelfSessionText,
  lookupTranscriptSessionLabel,
  mergeLinkedSessions,
  normalizeLinkedSessionEntry,
  normalizeRepoFilePath,
  pickBetterSessionLabel,
  recoverTruncatedTitle,
  sanitizeSessionLabel,
} from './harvester.mjs';

export {
  AUTO_BUILD_SIZE_LEVELS,
  AUTO_MERGE_SIZE_LEVELS,
  DEFAULT_AUTOSHIP_CONFIG,
  DEFAULT_CROSS_REVIEW_CONFIG,
  IDEA_SIZE_CATALOG,
  IDEA_SIZE_RANK,
  SIZE_TIER_MAX_DIFF_LINES,
  VALID_IDEA_SIZES,
  inferIdeaSize,
  normalizeAutoBuildMaxSize,
  normalizeAutoMergeMaxSize,
  normalizeAutoshipConfig,
  normalizeCrossReviewConfig,
  resolveMaxDiffLinesForSize,
  normalizeIdeaSize,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const DEFAULTS_PATH = path.join(PLUGIN_ROOT, 'defaults.json');
export const DEFAULT_CONFIG_DIR = path.join(os.homedir(), '.config', 'agent-skills');
export const DEFAULT_STATE_PATH = path.join(DEFAULT_CONFIG_DIR, 'speculative-dev-state.json');
export const DEFAULT_USER_CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'speculative-dev.json');

export const IMPACT_FOCUS_OPTIONS = [
  { id: 'new_features', label: 'Net-new features & capabilities' },
  { id: 'bold_bets', label: 'Bold bets & adversarial challenges' },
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

export const DISCARD_FEEDBACK_REASONS = [
  { id: 'built_myself', label: 'Built it myself', polarity: 'positive', description: 'Idea was valid; I implemented it myself.' },
  { id: 'different_approach', label: 'Different approach', polarity: 'steer', description: 'Solved the problem a different way or pivoted direction.' },
  { id: 'low_priority', label: 'Not needed / low priority', polarity: 'negative', description: 'Not worth doing or too low-impact.' },
  { id: 'wrong_scope', label: 'Wrong scope or timing', polarity: 'negative', description: 'Scope was off or timing did not match current work.' },
  { id: 'distrusted', label: 'Unclear or risky', polarity: 'negative', description: 'Proposal lacked clarity or felt risky to hand off.' },
  { id: 'other', label: 'Other', polarity: 'neutral', description: 'Custom reason in note.' },
];

export const VALID_INVALIDITY_CATEGORIES = new Set([
  'already_implemented',
  'superseded',
  'branch_gone',
  'obsolete_direction',
  'duplicate',
  'non_buildable',
]);

const DISCARD_FEEDBACK_BY_ID = new Map(DISCARD_FEEDBACK_REASONS.map((r) => [r.id, r]));

const LEDGER_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b/g,
  /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
  /((?:api[_-]?key|secret|token|password|passwd|auth[_-]?token)\s*[:=]\s*["']?)([^\s"'`,;]{12,})/gi,
];

function scrubLedgerText(text) {
  let out = String(text || '');
  for (const re of LEDGER_SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.source.startsWith('((?:api')) {
      out = out.replace(re, '$1[REDACTED]');
    } else {
      out = out.replace(re, '[REDACTED]');
    }
  }
  return out;
}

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

export function normalizeBacklogConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const scanRootsRaw = Array.isArray(src.scanRoots) ? src.scanRoots : ['~/Github'];
  const scanRoots = [];
  const seenRoots = new Set();
  for (const r of scanRootsRaw) {
    if (typeof r !== 'string') continue;
    const clean = r.trim().slice(0, 200);
    if (!clean || seenRoots.has(clean)) continue;
    seenRoots.add(clean);
    scanRoots.push(clean);
    if (scanRoots.length >= 8) break;
  }
  if (scanRoots.length === 0) scanRoots.push('~/Github');

  const registeredRepos = [];
  const seenRepos = new Set();
  for (const entry of Array.isArray(src.registeredRepos) ? src.registeredRepos : []) {
    const rawPath = typeof entry === 'string' ? entry : typeof entry?.path === 'string' ? entry.path : '';
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const expanded =
      trimmed === '~'
        ? os.homedir()
        : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
          ? path.join(os.homedir(), trimmed.slice(2))
          : trimmed;
    const absPath = path.resolve(expanded);
    if (seenRepos.has(absPath)) continue;
    seenRepos.add(absPath);
    const name =
      typeof entry === 'object' && typeof entry?.name === 'string' && entry.name.trim()
        ? entry.name.trim().slice(0, 80)
        : path.basename(absPath);
    registeredRepos.push({
      path: absPath,
      name,
      addedAt:
        typeof entry === 'object' && typeof entry?.addedAt === 'string' && entry.addedAt
          ? entry.addedAt
          : null,
    });
    if (registeredRepos.length >= 20) break;
  }

  const ideationIntervalRaw = Number(src.ideationIntervalMinutes ?? 240);
  const ideationIntervalMinutes = Number.isFinite(ideationIntervalRaw)
    ? Math.max(0, Math.min(1440, Math.round(ideationIntervalRaw)))
    : 240;
  const ideationReposRaw = Number(src.ideationReposPerSweep ?? 2);
  const ideationReposPerSweep = Number.isFinite(ideationReposRaw)
    ? Math.max(1, Math.min(6, Math.round(ideationReposRaw)))
    : 2;
  const ideationMaxRaw = Number(src.ideationMaxIdeasPerRepo ?? 2);
  const ideationMaxIdeasPerRepo = Number.isFinite(ideationMaxRaw)
    ? Math.max(1, Math.min(4, Math.round(ideationMaxRaw)))
    : 2;

  return {
    enabled: src.enabled !== false,
    scanRoots,
    registeredRepos,
    idleBackfillThreshold: Math.max(0, Math.min(12, Math.round(Number(src.idleBackfillThreshold ?? 3)))),
    maxUnblockedPerRepo: Math.max(1, Math.min(5, Math.round(Number(src.maxUnblockedPerRepo ?? 2)))),
    maxItemsPerRepo: Math.max(4, Math.min(32, Math.round(Number(src.maxItemsPerRepo ?? 18)))),
    docRefreshCooldownMinutes: Math.max(
      0,
      Math.min(1440, Math.round(Number(src.docRefreshCooldownMinutes ?? 60))),
    ),
    autoCloseMarkdown: src.autoCloseMarkdown !== false,
    ideationEnabled: src.ideationEnabled !== false,
    ideationIntervalMinutes,
    ideationReposPerSweep,
    ideationMaxIdeasPerRepo,
  };
}

function slugifyBacklogKey(raw) {
  return (
    String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'item'
  );
}

const VALID_BACKLOG_STATUSES = new Set(['todo', 'in_progress', 'done', 'dismissed']);
const VALID_BACKLOG_SOURCES = new Set(['manual', 'doc', 'ast', 'review']);

export function normalizeBacklogItem(raw = {}, repoPath = '', fallbackIso = new Date().toISOString()) {
  if (!raw || typeof raw !== 'object') return null;
  const title = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
  if (!title) return null;
  const key = slugifyBacklogKey(raw.key || title);
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim().slice(0, 32)
      : `blk_${crypto.createHash('sha1').update(`${repoPath}|${key}`).digest('hex').slice(0, 8)}`;
  const deps = [];
  const seenDeps = new Set([id.toLowerCase(), key.toLowerCase()]);
  for (const d of Array.isArray(raw.dependsOn) ? raw.dependsOn : []) {
    if (typeof d !== 'string') continue;
    const clean = d.trim().slice(0, 64);
    if (!clean) continue;
    const norm = clean.toLowerCase();
    if (seenDeps.has(norm)) continue;
    seenDeps.add(norm);
    deps.push(clean);
    if (deps.length >= 8) break;
  }
  const priorityNum = Number(raw.priority);
  const priority = priorityNum === 1 || priorityNum === 3 ? priorityNum : 2;
  const status = VALID_BACKLOG_STATUSES.has(raw.status) ? raw.status : 'todo';
  const ideaSize = normalizeIdeaSize(raw.ideaSize || raw.size);
  const taskSpec = normalizeTaskSpec(raw.taskSpec);
  const specPath = normalizeSpecRelPath(raw.specPath || taskSpec?.specPath || '');
  return {
    id,
    key,
    title,
    summary: typeof raw.summary === 'string' ? raw.summary.replace(/\s+/g, ' ').trim().slice(0, 360) : '',
    technicalNotes:
      typeof raw.technicalNotes === 'string' ? raw.technicalNotes.replace(/\s+/g, ' ').trim().slice(0, 600) : '',
    sourceDoc: typeof raw.sourceDoc === 'string' ? raw.sourceDoc.trim().slice(0, 120) : '',
    files: Array.isArray(raw.files)
      ? raw.files.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim().slice(0, 160)).slice(0, 6)
      : [],
    dependsOn: deps,
    priority,
    ...(ideaSize ? { ideaSize } : {}),
    ...(taskSpec ? { taskSpec } : {}),
    ...(specPath ? { specPath } : {}),
    status,
    pinned: Boolean(raw.pinned),
    source: VALID_BACKLOG_SOURCES.has(raw.source) ? raw.source : 'doc',
    ...(typeof raw.dismissedBy === 'string' && raw.dismissedBy.trim()
      ? { dismissedBy: raw.dismissedBy.trim().slice(0, 40) }
      : {}),
    ...(typeof raw.discardBlockId === 'string' && raw.discardBlockId.trim()
      ? { discardBlockId: raw.discardBlockId.trim().slice(0, 40) }
      : {}),
    ...(typeof raw.previousStatus === 'string' && VALID_BACKLOG_STATUSES.has(raw.previousStatus)
      ? { previousStatus: raw.previousStatus }
      : {}),
    ...(typeof raw.dismissReason === 'string' && raw.dismissReason.trim()
      ? { dismissReason: raw.dismissReason.replace(/\s+/g, ' ').trim().slice(0, 260) }
      : {}),
    ...(typeof raw.restoredAt === 'string' && raw.restoredAt.trim()
      ? { restoredAt: raw.restoredAt.trim() }
      : {}),
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : fallbackIso,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : fallbackIso,
  };
}

export function normalizeBacklogState(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const reposIn = src.repos && typeof src.repos === 'object' && !Array.isArray(src.repos) ? src.repos : {};
  const repos = {};
  const nowIso = new Date().toISOString();
  for (const [rawKey, entry] of Object.entries(reposIn).slice(0, 30)) {
    if (!entry || typeof entry !== 'object') continue;
    const repoPath = path.resolve(String(entry.repoPath || rawKey || '').trim());
    if (!repoPath) continue;
    const repoName =
      typeof entry.repoName === 'string' && entry.repoName.trim()
        ? entry.repoName.trim().slice(0, 80)
        : path.basename(repoPath);
    const items = [];
    const seenIds = new Set();
    for (const rawItem of Array.isArray(entry.items) ? entry.items.slice(0, 40) : []) {
      const item = normalizeBacklogItem(rawItem, repoPath, nowIso);
      if (!item || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      items.push(item);
    }
    repos[repoPath] = {
      repoPath,
      repoName,
      lastSyncedAt: typeof entry.lastSyncedAt === 'string' && entry.lastSyncedAt ? entry.lastSyncedAt : null,
      lastAttemptAt: typeof entry.lastAttemptAt === 'string' && entry.lastAttemptAt ? entry.lastAttemptAt : null,
      sourceHash: typeof entry.sourceHash === 'string' ? entry.sourceHash : '',
      lastStatus: typeof entry.lastStatus === 'string' && entry.lastStatus ? entry.lastStatus : 'idle',
      lastError: typeof entry.lastError === 'string' ? entry.lastError : '',
      ambientSummary:
        entry.ambientSummary && typeof entry.ambientSummary === 'object' && !Array.isArray(entry.ambientSummary)
          ? entry.ambientSummary
          : null,
      items,
    };
  }
  return { repos };
}

export function normalizeFederatedClosureState(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawClosed =
    src.closedNodes && typeof src.closedNodes === 'object' && !Array.isArray(src.closedNodes)
      ? src.closedNodes
      : {};
  const entries = [];
  for (const [key, val] of Object.entries(rawClosed)) {
    if (!val || typeof val !== 'object') continue;
    const nodeId =
      typeof val.nodeId === 'string' && val.nodeId.trim()
        ? val.nodeId.trim().slice(0, 64)
        : String(key || '').slice(0, 64);
    const repoPath =
      typeof val.repoPath === 'string' && val.repoPath.trim() ? path.resolve(val.repoPath.trim()) : '';
    if (!nodeId || !repoPath) continue;
    entries.push([
      nodeId,
      {
        nodeId,
        repoPath,
        repoName:
          typeof val.repoName === 'string' && val.repoName.trim()
            ? val.repoName.trim().slice(0, 80)
            : path.basename(repoPath),
        title: typeof val.title === 'string' ? val.title.trim().slice(0, 160) : '',
        closedAt: typeof val.closedAt === 'string' && val.closedAt ? val.closedAt : new Date().toISOString(),
        closedBy: typeof val.closedBy === 'string' && val.closedBy ? val.closedBy.slice(0, 40) : 'reconcile',
        commitSha: typeof val.commitSha === 'string' ? val.commitSha.trim().slice(0, 64) : '',
        commitSubject: typeof val.commitSubject === 'string' ? val.commitSubject.trim().slice(0, 180) : '',
        proposalId: typeof val.proposalId === 'string' ? val.proposalId.trim().slice(0, 64) : '',
        reason: typeof val.reason === 'string' ? val.reason.trim().slice(0, 260) : '',
        sourceRefs: Array.isArray(val.sourceRefs)
          ? val.sourceRefs.filter((r) => typeof r === 'string' && r.trim()).slice(0, 12)
          : [],
        sourceKinds: Array.isArray(val.sourceKinds)
          ? val.sourceKinds.filter((r) => typeof r === 'string' && r.trim()).slice(0, 8)
          : [],
        markdownCheckedOff: Array.isArray(val.markdownCheckedOff)
          ? val.markdownCheckedOff
              .filter((x) => x && typeof x === 'object' && typeof x.relPath === 'string')
              .slice(0, 8)
              .map((x) => ({
                relPath: String(x.relPath).slice(0, 160),
                line: Math.max(0, Math.round(Number(x.line || 0))),
                text: typeof x.text === 'string' ? x.text.slice(0, 180) : '',
              }))
          : [],
        manifestUpdated: Array.isArray(val.manifestUpdated)
          ? val.manifestUpdated
              .filter((x) => x && typeof x === 'object' && typeof x.relPath === 'string')
              .slice(0, 8)
              .map((x) => ({
                relPath: String(x.relPath).slice(0, 160),
                key: typeof x.key === 'string' ? x.key.slice(0, 80) : '',
                title: typeof x.title === 'string' ? x.title.slice(0, 160) : '',
                status: typeof x.status === 'string' ? x.status.slice(0, 24) : 'done',
              }))
          : [],
      },
    ]);
  }
  entries.sort((a, b) => String(b[1].closedAt || '').localeCompare(String(a[1].closedAt || '')));
  const closedNodes = {};
  for (const [k, v] of entries.slice(0, 200)) {
    closedNodes[k] = v;
  }

  const rawReopened =
    src.reopenedNodes && typeof src.reopenedNodes === 'object' && !Array.isArray(src.reopenedNodes)
      ? src.reopenedNodes
      : {};
  const reopenedNodes = {};
  for (const [k, v] of Object.entries(rawReopened).slice(0, 80)) {
    if (!v || typeof v !== 'object') continue;
    reopenedNodes[String(k || '').slice(0, 64)] = {
      reopenedAt: typeof v.reopenedAt === 'string' && v.reopenedAt ? v.reopenedAt : new Date().toISOString(),
      reason: typeof v.reason === 'string' ? v.reason.trim().slice(0, 200) : '',
      ignoreCommitShas: Array.isArray(v.ignoreCommitShas)
        ? v.ignoreCommitShas
            .filter((s) => typeof s === 'string' && /^[a-f0-9]{7,64}$/i.test(s.trim()))
            .map((s) => s.trim())
            .slice(0, 12)
        : [],
    };
  }

  const rawSelfHashes =
    src.selfWrittenFileHashes && typeof src.selfWrittenFileHashes === 'object' && !Array.isArray(src.selfWrittenFileHashes)
      ? src.selfWrittenFileHashes
      : {};
  const selfWrittenFileHashes = {};
  for (const [k, v] of Object.entries(rawSelfHashes).slice(0, 120)) {
    if (typeof k === 'string' && k.trim() && typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v.trim())) {
      selfWrittenFileHashes[k.trim().slice(0, 420)] = v.trim();
    }
  }

  const rawLastCommits =
    src.lastCommitByRepo && typeof src.lastCommitByRepo === 'object' && !Array.isArray(src.lastCommitByRepo)
      ? src.lastCommitByRepo
      : {};
  const lastCommitByRepo = {};
  for (const [rp, sha] of Object.entries(rawLastCommits).slice(0, 40)) {
    if (typeof rp === 'string' && rp.trim() && typeof sha === 'string' && /^[a-f0-9]{7,64}$/i.test(sha.trim())) {
      lastCommitByRepo[path.resolve(rp.trim())] = sha.trim();
    }
  }

  return {
    closedNodes,
    reopenedNodes,
    selfWrittenFileHashes,
    lastCommitByRepo,
    lastReconcileAt:
      typeof src.lastReconcileAt === 'string' && src.lastReconcileAt.trim() ? src.lastReconcileAt.trim() : null,
    lastReconcileSummary:
      typeof src.lastReconcileSummary === 'string' ? src.lastReconcileSummary.trim().slice(0, 260) : '',
  };
}

/**
 * Evaluates a repository's backlog dependency graph deterministically:
 * resolves `dependsOn` links (by ID or key), detects cycles defensively,
 * calculates `unblocksCount` (how many downstream non-done items wait on each item),
 * and classifies active items as `ready` (unblocked) vs `blocked` vs `in_progress` vs `done`.
 */
export function evaluateBacklogGraph(items = []) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map();
  const byKey = new Map();
  for (const item of list) {
    if (!item || !item.id) continue;
    byId.set(item.id, item);
    if (item.key) byKey.set(String(item.key).toLowerCase(), item);
  }
  const resolveDep = (ref) => {
    if (!ref) return null;
    if (byId.has(ref)) return byId.get(ref);
    const lower = String(ref).toLowerCase();
    return byKey.get(lower) || null;
  };

  // Build adjacency for cycle detection across active (todo / in_progress) items
  const activeEdges = new Map();
  const dependentsCount = new Map();
  for (const item of list) {
    const resolvedDeps = [];
    for (const ref of item.dependsOn || []) {
      const target = resolveDep(ref);
      if (!target || target.id === item.id) continue;
      resolvedDeps.push(target);
      if (item.status !== 'done' && item.status !== 'dismissed') {
        dependentsCount.set(target.id, (dependentsCount.get(target.id) || 0) + 1);
      }
    }
    if (item.status === 'todo' || item.status === 'in_progress') {
      activeEdges.set(
        item.id,
        resolvedDeps.filter((d) => d.status === 'todo' || d.status === 'in_progress').map((d) => d.id),
      );
    }
  }

  // Detect nodes participating in or depending on a cycle
  const cycleIds = new Set();
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  const inCycleMemo = new Map();
  const dfsCycle = (id, stack) => {
    if (inCycleMemo.has(id)) return inCycleMemo.get(id);
    color.set(id, 1);
    stack.push(id);
    let hitsCycle = false;
    for (const nextId of activeEdges.get(id) || []) {
      const c = color.get(nextId) || 0;
      if (c === 1) {
        hitsCycle = true;
        const idx = stack.indexOf(nextId);
        for (let i = Math.max(0, idx); i < stack.length; i += 1) {
          cycleIds.add(stack[i]);
        }
      } else if (c === 0) {
        if (dfsCycle(nextId, stack)) hitsCycle = true;
      } else if (inCycleMemo.get(nextId)) {
        hitsCycle = true;
      }
    }
    stack.pop();
    color.set(id, 2);
    if (hitsCycle) cycleIds.add(id);
    inCycleMemo.set(id, hitsCycle);
    return hitsCycle;
  };
  for (const id of activeEdges.keys()) {
    if (!color.get(id)) dfsCycle(id, []);
  }

  const evaluated = list.map((item) => {
    const blockingDeps = [];
    const seenBlock = new Set();
    for (const ref of item.dependsOn || []) {
      const target = resolveDep(ref);
      if (!target) {
        const missingKey = `missing:${String(ref).toLowerCase()}`;
        if (!seenBlock.has(missingKey)) {
          seenBlock.add(missingKey);
          blockingDeps.push({
            id: '',
            key: String(ref),
            title: `Missing prerequisite: ${ref}`,
            status: 'unresolved',
          });
        }
        continue;
      }
      if (target.id === item.id || seenBlock.has(target.id)) continue;
      if (target.status === 'todo' || target.status === 'in_progress') {
        seenBlock.add(target.id);
        blockingDeps.push({ id: target.id, key: target.key, title: target.title, status: target.status });
      }
    }
    const cycleDetected = cycleIds.has(item.id);
    let effectiveStatus;
    let unblocked = false;
    if (item.status === 'done') {
      effectiveStatus = 'done';
    } else if (item.status === 'dismissed') {
      effectiveStatus = 'dismissed';
    } else if (item.status === 'in_progress') {
      effectiveStatus = 'in_progress';
    } else if (blockingDeps.length === 0 && !cycleDetected) {
      effectiveStatus = 'ready';
      unblocked = true;
    } else {
      effectiveStatus = 'blocked';
    }
    return {
      ...item,
      effectiveStatus,
      unblocked,
      blockedBy: blockingDeps,
      cycleDetected,
      unblocksCount: dependentsCount.get(item.id) || 0,
    };
  });

  const statusOrder = { ready: 0, in_progress: 1, blocked: 2, done: 3, dismissed: 4 };
  evaluated.sort((a, b) => {
    const sDiff = (statusOrder[a.effectiveStatus] ?? 9) - (statusOrder[b.effectiveStatus] ?? 9);
    if (sDiff !== 0) return sDiff;
    const pDiff = (a.priority ?? 2) - (b.priority ?? 2);
    if (pDiff !== 0) return pDiff;
    const uDiff = (b.unblocksCount || 0) - (a.unblocksCount || 0);
    if (uDiff !== 0) return uDiff;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });

  const readyItems = evaluated.filter((i) => i.effectiveStatus === 'ready');
  const blockedItems = evaluated.filter((i) => i.effectiveStatus === 'blocked');
  const inProgressItems = evaluated.filter((i) => i.effectiveStatus === 'in_progress');
  const doneItems = evaluated.filter((i) => i.effectiveStatus === 'done');
  const dismissedItems = evaluated.filter((i) => i.effectiveStatus === 'dismissed');

  return {
    items: evaluated,
    readyItems,
    blockedItems,
    inProgressItems,
    doneItems,
    counts: {
      total: evaluated.filter((i) => i.effectiveStatus !== 'dismissed').length,
      ready: readyItems.length,
      blocked: blockedItems.length,
      inProgress: inProgressItems.length,
      done: doneItems.length,
      dismissed: dismissedItems.length,
    },
  };
}

export function normalizeTokenLimitOverflow(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'queue_next_day' ? 'queue_next_day' : 'drop';
}

export function todayKey(now = new Date()) {
  const d = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function nextDayKey(now = new Date()) {
  const d =
    now instanceof Date && Number.isFinite(now.getTime())
      ? new Date(now.getTime())
      : new Date();
  d.setDate(d.getDate() + 1);
  return todayKey(d);
}

const INFLIGHT_LOCK_STALE_MS = 5_000;
const INFLIGHT_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepInflightSyncMs(ms) {
  try {
    Atomics.wait(INFLIGHT_WAIT_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback spin
    }
  }
}

function readSpawnInflightMap(statePath) {
  if (!statePath) return {};
  const raw = readJsonSafe(`${statePath}.spawn-inflight.json`);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function withInflightFileLock(statePath, fn) {
  const lockPath = `${statePath}.spawn-inflight.lock`;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  let acquired = false;
  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, String(process.pid), 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > INFLIGHT_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      sleepInflightSyncMs(5);
    }
  }
  if (!acquired) {
    return undefined;
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore already-removed lock
    }
  }
}

export function tryClaimSpawnInflight(statePath, key, nowMs, debounceMs = 0) {
  const ttl = Number(debounceMs);
  if (!statePath || !key || !Number.isFinite(ttl) || ttl <= 0) return true;
  try {
    const res = withInflightFileLock(statePath, () => {
      const map = readSpawnInflightMap(statePath);
      const ts = Number(map[key]);
      if (Number.isFinite(ts) && nowMs - ts > -ttl && nowMs - ts < ttl) {
        return false;
      }
      const next = {};
      const pruneBefore = nowMs - Math.max(ttl * 2, 600_000);
      for (const [k, v] of Object.entries(map)) {
        if (Number.isFinite(Number(v)) && Number(v) >= pruneBefore) {
          next[k] = Number(v);
        }
      }
      next[key] = nowMs;
      const stampPath = `${statePath}.spawn-inflight.json`;
      const tmpPath = `${stampPath}.${process.pid}.${nowMs}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(next), 'utf8');
      fs.renameSync(tmpPath, stampPath);
      return true;
    });
    return res === undefined ? false : res;
  } catch {
    return true;
  }
}

export function releaseSpawnInflight(statePath, key, claimedAtMs, debounceMs = 0) {
  const ttl = Number(debounceMs);
  if (!statePath || !key || !Number.isFinite(ttl) || ttl <= 0) return;
  try {
    withInflightFileLock(statePath, () => {
      const map = readSpawnInflightMap(statePath);
      if (Number(map[key]) !== claimedAtMs) return;
      delete map[key];
      const stampPath = `${statePath}.spawn-inflight.json`;
      const tmpPath = `${stampPath}.${process.pid}.rel.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(map), 'utf8');
      fs.renameSync(tmpPath, stampPath);
    });
  } catch {
    // best-effort release on spawn error or scan completion
  }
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

export function writeJsonAtomic(filePath, data, { compact = false } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const serialized = compact ? JSON.stringify(data) : `${JSON.stringify(data, null, 2)}\n`;
  fs.writeFileSync(tmp, serialized, 'utf8');
  fs.renameSync(tmp, filePath);
  return data;
}

export const DEFAULT_MERGE_TRAIN_CONFIG = {
  autoHeal: true,
  requireAuditForSizes: [],
  requireAuditOnHighRisk: false,
  auditTimeout: '300s',
  auditAuthorFamily: 'gemini',
  maxMergesPerRun: 8,
};

export function normalizeMergeTrainConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawSizes = Array.isArray(src.requireAuditForSizes)
    ? src.requireAuditForSizes
    : typeof src.requireAuditForSizes === 'string' && src.requireAuditForSizes.trim()
      ? src.requireAuditForSizes.split(',')
      : DEFAULT_MERGE_TRAIN_CONFIG.requireAuditForSizes;
  const requireAuditForSizes = [];
  const seenSizes = new Set();
  for (const s of rawSizes) {
    const norm = normalizeIdeaSize(s);
    if (norm && !seenSizes.has(norm)) {
      seenSizes.add(norm);
      requireAuditForSizes.push(norm);
    }
  }
  const rawAuthor = String(src.auditAuthorFamily || DEFAULT_MERGE_TRAIN_CONFIG.auditAuthorFamily)
    .trim()
    .toLowerCase();
  const auditAuthorFamily = rawAuthor === 'claude' ? 'claude' : 'gemini';
  const rawTimeout = String(src.auditTimeout || DEFAULT_MERGE_TRAIN_CONFIG.auditTimeout).trim();
  const auditTimeout = /^\d+[smh]?$/i.test(rawTimeout)
    ? rawTimeout
    : DEFAULT_MERGE_TRAIN_CONFIG.auditTimeout;
  const maxRaw = Number(src.maxMergesPerRun ?? DEFAULT_MERGE_TRAIN_CONFIG.maxMergesPerRun);
  const maxMergesPerRun = Number.isFinite(maxRaw)
    ? Math.max(1, Math.min(20, Math.round(maxRaw)))
    : DEFAULT_MERGE_TRAIN_CONFIG.maxMergesPerRun;
  return {
    autoHeal: src.autoHeal !== false,
    requireAuditForSizes,
    requireAuditOnHighRisk: src.requireAuditOnHighRisk === true,
    auditTimeout,
    auditAuthorFamily,
    maxMergesPerRun,
  };
}

export function loadConfig(options = {}) {
  const defaults = readJsonSafe(options.defaultsPath || DEFAULTS_PATH) || {};
  const userPath = options.userConfigPath || DEFAULT_USER_CONFIG_PATH;
  const user = readJsonSafe(userPath) || {};
  return {
    mode: user.mode === 'auto-budget' ? 'auto-budget' : defaults.mode || 'propose',
    port: Number(process.env.SPECULATIVE_DEV_PORT || user.port || defaults.port || 4778),
    decisions: { ...(defaults.decisions || {}), ...(user.decisions || {}) },
    autoship: normalizeAutoshipConfig(
      { ...(defaults.autoship || {}), ...(user.autoship || {}) },
      defaults.autoship || DEFAULT_AUTOSHIP_CONFIG,
    ),
    ideator: { ...(defaults.ideator || {}), ...(user.ideator || {}) },
    budget: { ...(defaults.budget || {}), ...(user.budget || {}) },
    calibration: { ...(defaults.calibration || {}), ...(user.calibration || {}) },
    harvester: { ...(defaults.harvester || {}), ...(user.harvester || {}) },
    preferences: normalizePreferences({ ...(defaults.preferences || {}), ...(user.preferences || {}) }),
    memory: { ...(defaults.memory || {}), ...(user.memory || {}) },
    backlog: normalizeBacklogConfig({ ...(defaults.backlog || {}), ...(user.backlog || {}) }),
    ambientContext: { ...(defaults.ambientContext || {}), ...(user.ambientContext || {}) },
    executor: normalizeExecutorConfig({ ...(defaults.executor || {}), ...(user.executor || {}) }),
    mergeTrain: normalizeMergeTrainConfig({ ...(defaults.mergeTrain || {}), ...(user.mergeTrain || {}) }),
    crossReview: normalizeCrossReviewConfig(
      { ...(defaults.crossReview || {}), ...(user.crossReview || {}) },
      defaults.crossReview || DEFAULT_CROSS_REVIEW_CONFIG,
    ),
    crossReviewExplicit: Boolean(
      user &&
        typeof user.crossReview === 'object' &&
        user.crossReview !== null &&
        Object.keys(user.crossReview).length > 0,
    ),
  };
}

export function saveUserConfig(patch, userConfigPath = DEFAULT_USER_CONFIG_PATH) {
  const current = readJsonSafe(userConfigPath) || {};
  const next = {
    ...current,
    ...patch,
    decisions: { ...(current.decisions || {}), ...(patch.decisions || {}) },
    autoship: { ...(current.autoship || {}), ...(patch.autoship || {}) },
    ideator: { ...(current.ideator || {}), ...(patch.ideator || {}) },
    budget: { ...(current.budget || {}), ...(patch.budget || {}) },
    calibration: { ...(current.calibration || {}), ...(patch.calibration || {}) },
    harvester: { ...(current.harvester || {}), ...(patch.harvester || {}) },
    preferences: { ...(current.preferences || {}), ...(patch.preferences || {}) },
    memory: { ...(current.memory || {}), ...(patch.memory || {}) },
    backlog: { ...(current.backlog || {}), ...(patch.backlog || {}) },
    ambientContext: { ...(current.ambientContext || {}), ...(patch.ambientContext || {}) },
    executor: { ...(current.executor || {}), ...(patch.executor || {}) },
    mergeTrain: { ...(current.mergeTrain || {}), ...(patch.mergeTrain || {}) },
    ...(current.crossReview || patch.crossReview
      ? { crossReview: { ...(current.crossReview || {}), ...(patch.crossReview || {}) } }
      : {}),
  };
  writeJsonAtomic(userConfigPath, next);
  return next;
}

const DROPPED_TTL_MS = 72 * 3600 * 1000;
const MAX_DROPPED_FINGERPRINTS = 200;
const MAX_WORKSPACE_SCANS = 50;
const MAX_DISCARD_BLOCKS = 20;

export function normalizeDiscardBlockItem(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const itemId = typeof raw.itemId === 'string' ? raw.itemId.trim().slice(0, 64) : '';
  if (!itemId) return null;
  const kind = raw.kind === 'backlog' ? 'backlog' : 'proposal';
  const category = VALID_INVALIDITY_CATEGORIES.has(raw.category) ? raw.category : 'obsolete_direction';
  const feedbackReasonId =
    typeof raw.feedbackReasonId === 'string' && DISCARD_FEEDBACK_BY_ID.has(raw.feedbackReasonId)
      ? raw.feedbackReasonId
      : null;
  return {
    itemId,
    kind,
    title: typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim().slice(0, 140) : itemId,
    repoName: typeof raw.repoName === 'string' ? raw.repoName.trim().slice(0, 80) : '',
    repoPath: typeof raw.repoPath === 'string' ? raw.repoPath.trim() : '',
    category,
    reason: typeof raw.reason === 'string' ? raw.reason.replace(/\s+/g, ' ').trim().slice(0, 260) : '',
    evidence: typeof raw.evidence === 'string' ? raw.evidence.replace(/\s+/g, ' ').trim().slice(0, 220) : '',
    supersededBy: typeof raw.supersededBy === 'string' ? raw.supersededBy.replace(/\s+/g, ' ').trim().slice(0, 120) : '',
    branchContext: typeof raw.branchContext === 'string' ? raw.branchContext.trim().slice(0, 120) : '',
    previousStatus:
      typeof raw.previousStatus === 'string' && raw.previousStatus.trim()
        ? raw.previousStatus.trim()
        : kind === 'backlog'
          ? 'todo'
          : 'proposed',
    feedbackReasonId,
    feedbackNote:
      typeof raw.feedbackNote === 'string'
        ? scrubLedgerText(raw.feedbackNote).replace(/\s+/g, ' ').trim().slice(0, 200)
        : '',
    feedbackAt: typeof raw.feedbackAt === 'string' && raw.feedbackAt.trim() ? raw.feedbackAt.trim() : null,
    restoredAt: typeof raw.restoredAt === 'string' && raw.restoredAt.trim() ? raw.restoredAt.trim() : null,
    countedAsNegativeDiscard: Boolean(raw.countedAsNegativeDiscard),
  };
}

export function normalizeDiscardBlocks(raw = []) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const blk of raw) {
    if (!blk || typeof blk !== 'object') continue;
    const id = typeof blk.id === 'string' && blk.id.trim() ? blk.id.trim().slice(0, 40) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const items = [];
    const seenItems = new Set();
    for (const rawItem of Array.isArray(blk.items) ? blk.items : []) {
      const normalized = normalizeDiscardBlockItem(rawItem);
      if (!normalized) continue;
      const itemKey = `${normalized.kind}:${normalized.itemId}`;
      if (seenItems.has(itemKey)) continue;
      seenItems.add(itemKey);
      items.push(normalized);
      if (items.length >= 60) break;
    }
    if (items.length === 0) continue;
    out.push({
      id,
      createdAt:
        typeof blk.createdAt === 'string' && blk.createdAt.trim()
          ? blk.createdAt.trim()
          : new Date().toISOString(),
      trigger:
        typeof blk.trigger === 'string' && blk.trigger.trim()
          ? blk.trigger.trim().slice(0, 40)
          : 'cadence',
      checkedProposals: Math.max(0, Math.round(Number(blk.checkedProposals || 0))),
      checkedBacklogItems: Math.max(0, Math.round(Number(blk.checkedBacklogItems || 0))),
      summary: typeof blk.summary === 'string' ? blk.summary.replace(/\s+/g, ' ').trim().slice(0, 260) : '',
      feedbackSubmittedAt:
        typeof blk.feedbackSubmittedAt === 'string' && blk.feedbackSubmittedAt.trim()
          ? blk.feedbackSubmittedAt.trim()
          : null,
      dismissedAt:
        typeof blk.dismissedAt === 'string' && blk.dismissedAt.trim()
          ? blk.dismissedAt.trim()
          : null,
      ...(typeof blk.autoExpiredAt === 'string' && blk.autoExpiredAt.trim()
        ? { autoExpiredAt: blk.autoExpiredAt.trim() }
        : {}),
      items,
    });
    if (out.length >= MAX_DISCARD_BLOCKS) break;
  }
  return out;
}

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

export function normalizeDaemonState(raw = {}) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const isoOrNull = (val) => (typeof val === 'string' && val.trim() ? val.trim() : null);
  return {
    lastBootId: typeof obj.lastBootId === 'string' ? obj.lastBootId.trim().slice(0, 80) : '',
    lastStartedAt: isoOrNull(obj.lastStartedAt),
    lastReconcileAt: isoOrNull(obj.lastReconcileAt),
    lastReconcileSummary:
      typeof obj.lastReconcileSummary === 'string' ? obj.lastReconcileSummary.trim().slice(0, 300) : '',
    recoveredCount: Math.max(0, Math.round(Number(obj.recoveredCount || 0))),
    interruptedCount: Math.max(0, Math.round(Number(obj.interruptedCount || 0))),
  };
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
    lastScanSummary: '',
    lastIdeatorAt: null,
    lastIdeatorContextHash: '',
    lastIdeatorStatus: 'idle',
    lastIdeatorError: '',
    lastValidityCheckAt: null,
    lastValidityCheckHash: '',
    lastValidityCheckStatus: 'idle',
    lastValidityCheckError: '',
    lastValiditySummary: '',
    lastBacklogIdeationAt: null,
    lastBacklogIdeationStatus: 'idle',
    lastBacklogIdeationError: '',
    lastBacklogIdeationSummary: '',
    backlogIdeationCursorByRepo: {},
    lastRotSweepAt: null,
    lastRotSweepSummary: '',
    lastScanSessionsCount: 0,
    decisionsNeedsReauth: false,
    proposalsClearedAt: null,
    onboardingNotifiedAt: null,
    daemon: normalizeDaemonState({}),
    sessions: [],
    proposals: [],
    discardBlocks: [],
    droppedFingerprints: {},
    dailyUsage: {
      date: todayKey(now),
      tokensSplitVersion: 2,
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
      autoMerged: 0,
      steered: 0,
      discarded: 0,
      flushedRed: 0,
      expired: 0,
      dropped: 0,
      staleMarked: 0,
      validityDiscarded: 0,
      validityFeedbackSubmitted: 0,
      thumbsUp: 0,
      thumbsDown: 0,
      unsettledThumbsUp: 0,
      unsettledThumbsDown: 0,
      decisionCallsTotal: 0,
      ideatorCallsTotal: 0,
      lifetimeTokensUsed: 0,
      lifetimeAgyTokensUsed: 0,
      lifetimeDecisionTokensUsed: 0,
    },
    ratings: [],
    tasteMemory: normalizeTasteMemory({}, 0),
    backlog: normalizeBacklogState({}),
    federatedClosure: normalizeFederatedClosureState({}),
    history: [],
  };
}

export function readState(statePath = DEFAULT_STATE_PATH, now = new Date()) {
  const base = emptyState(now);
  const parsed = readJsonSafe(statePath);
  if (!parsed || typeof parsed !== 'object') return base;
  const date = todayKey(now);
  const rolledOver = !(parsed.dailyUsage && parsed.dailyUsage.date === date);
  const usage = !rolledOver
    ? { ...base.dailyUsage, ...parsed.dailyUsage }
    : base.dailyUsage;
  if (!rolledOver && parsed.dailyUsage?.tokensSplitVersion !== 2) {
    const ideatorTok = Math.max(0, Number(usage.ideatorTokensUsed || 0));
    const buildTok = Math.max(0, Number(usage.buildTokensUsed || 0));
    const decisionTok = Math.max(0, Number(usage.decisionTokensUsed || 0));
    const rawTok = Math.max(0, Number(usage.tokensUsed || 0));
    usage.tokensUsed = Math.max(ideatorTok + buildTok, Math.max(0, rawTok - decisionTok));
    usage.tokensSplitVersion = 2;
  }
  const mergedStats = { ...base.stats, ...(parsed.stats || {}) };
  if (
    parsed.stats?.lifetimeAgyTokensUsed === undefined &&
    parsed.stats?.lifetimeDecisionTokensUsed === undefined
  ) {
    const rawLife = Math.max(0, Number(parsed.stats?.lifetimeTokensUsed || 0));
    const decisionToday = rolledOver ? 0 : Math.max(0, Number(usage.decisionTokensUsed || 0));
    const agyToday = rolledOver ? 0 : Math.max(0, Number(usage.tokensUsed || 0));
    mergedStats.lifetimeDecisionTokensUsed = decisionToday;
    mergedStats.lifetimeAgyTokensUsed = Math.max(agyToday, Math.max(0, rawLife - decisionToday));
  }
  const rawProposals = Array.isArray(parsed.proposals) ? parsed.proposals : [];
  const adcReauthProposal = rawProposals.find(
    (p) => p && p.decisionStatus === 'auth_error' && isAdcReauthError(p.decisionError || ''),
  );
  const hasAdcReauthEvidence = Boolean(adcReauthProposal) || isAdcReauthError(parsed.lastScanError || '');
  const hasBogusCapEvidence =
    /Daily Gemini Decisions API call cap reached/i.test(String(parsed.lastScanError || '')) ||
    rawProposals.some(
      (p) =>
        p &&
        p.status === 'proposed' &&
        p.decisionStatus === 'budget_exhausted' &&
        !p.decision &&
        /Daily Gemini Decisions API call cap reached/i.test(String(p.decisionError || '')),
    ) ||
    isAdcReauthError(parsed.lastScanError || '');
  const rawDecisionCalls = Math.max(0, Number(usage.decisionCalls || 0));
  const rawDecisionTokens = Math.max(0, Number(usage.decisionTokensUsed || 0));
  let reconciledBogusDecisionCalls = 0;
  if (
    !rolledOver &&
    usage.authErrorCallsReconciled !== true &&
    rawDecisionCalls > 0 &&
    rawDecisionTokens === 0 &&
    hasAdcReauthEvidence &&
    hasBogusCapEvidence
  ) {
    // One-time migration for pre-fix runs where Vertex ADC auth_error retries burned dailyDecisionCalls with 0 tokens billed.
    reconciledBogusDecisionCalls = rawDecisionCalls;
    usage.decisionCalls = 0;
    usage.authErrorCallsReconciled = true;
    mergedStats.decisionCallsTotal = Math.max(
      0,
      Number(mergedStats.decisionCallsTotal || 0) - reconciledBogusDecisionCalls,
    );
  }
  const baseProposals = rolledOver
    ? rawProposals.map((p) =>
        p && p.status === 'queued' && p.queue?.forNextDay
          ? { ...p, queue: { ...p.queue, forNextDay: false } }
          : p,
      )
    : rawProposals;
  const proposals =
    reconciledBogusDecisionCalls > 0
      ? baseProposals.map((p) =>
          p &&
          p.status === 'proposed' &&
          p.decisionStatus === 'budget_exhausted' &&
          !p.decision &&
          /Daily Gemini Decisions API call cap reached/i.test(String(p.decisionError || ''))
            ? { ...p, decisionStatus: 'unscored', decisionError: '' }
            : p,
        )
      : baseProposals;
  let lastScanError = typeof parsed.lastScanError === 'string' ? parsed.lastScanError : '';
  if (
    reconciledBogusDecisionCalls > 0 &&
    /Daily Gemini Decisions API call cap reached/i.test(lastScanError)
  ) {
    lastScanError = adcReauthProposal?.decisionError || '';
  }
  const ratings = Array.isArray(parsed.ratings) ? parsed.ratings.slice(-100) : [];
  const history = Array.isArray(parsed.history) ? parsed.history.slice(-100) : [];
  const fallbackSignals = ratings.length + history.length;
  return {
    ...base,
    ...parsed,
    lastScanError,
    lastScanSummary:
      typeof parsed.lastScanSummary === 'string' ? parsed.lastScanSummary.trim().slice(0, 260) : '',
    decisionsNeedsReauth: Boolean(parsed.decisionsNeedsReauth),
    mode: parsed.mode === 'auto-budget' ? 'auto-budget' : 'propose',
    lastScanByWorkspace: pruneLastScanByWorkspace(parsed.lastScanByWorkspace),
    onboardingNotifiedAt:
      typeof parsed.onboardingNotifiedAt === 'string' && parsed.onboardingNotifiedAt.trim()
        ? parsed.onboardingNotifiedAt
        : null,
    sessions: Array.isArray(parsed.sessions)
      ? parsed.sessions
          .filter(
            (s) =>
              s &&
              !isSelfSessionText(s.lastUserInput || '') &&
              !isSelfSessionText(s.label || ''),
          )
          .slice(-50)
      : [],
    lastScanSessionsCount: Math.max(0, Number(parsed.lastScanSessionsCount || 0)),
    proposalsClearedAt:
      typeof parsed.proposalsClearedAt === 'string' && parsed.proposalsClearedAt.trim()
        ? parsed.proposalsClearedAt
        : null,
    proposals,
    lastValidityCheckAt:
      typeof parsed.lastValidityCheckAt === 'string' && parsed.lastValidityCheckAt.trim()
        ? parsed.lastValidityCheckAt.trim()
        : null,
    lastValidityCheckHash: typeof parsed.lastValidityCheckHash === 'string' ? parsed.lastValidityCheckHash : '',
    lastValidityCheckStatus:
      typeof parsed.lastValidityCheckStatus === 'string' && parsed.lastValidityCheckStatus.trim()
        ? parsed.lastValidityCheckStatus.trim()
        : 'idle',
    lastValidityCheckError: typeof parsed.lastValidityCheckError === 'string' ? parsed.lastValidityCheckError : '',
    lastValiditySummary:
      typeof parsed.lastValiditySummary === 'string' ? parsed.lastValiditySummary.trim().slice(0, 260) : '',
    lastBacklogIdeationAt:
      typeof parsed.lastBacklogIdeationAt === 'string' && parsed.lastBacklogIdeationAt.trim()
        ? parsed.lastBacklogIdeationAt.trim()
        : null,
    lastBacklogIdeationStatus:
      typeof parsed.lastBacklogIdeationStatus === 'string' && parsed.lastBacklogIdeationStatus.trim()
        ? parsed.lastBacklogIdeationStatus.trim()
        : 'idle',
    lastBacklogIdeationError:
      typeof parsed.lastBacklogIdeationError === 'string' ? parsed.lastBacklogIdeationError : '',
    lastBacklogIdeationSummary:
      typeof parsed.lastBacklogIdeationSummary === 'string'
        ? parsed.lastBacklogIdeationSummary.trim().slice(0, 260)
        : '',
    backlogIdeationCursorByRepo: pruneLastScanByWorkspace(parsed.backlogIdeationCursorByRepo),
    lastRotSweepAt:
      typeof parsed.lastRotSweepAt === 'string' && parsed.lastRotSweepAt.trim()
        ? parsed.lastRotSweepAt.trim()
        : null,
    lastRotSweepSummary:
      typeof parsed.lastRotSweepSummary === 'string'
        ? parsed.lastRotSweepSummary.trim().slice(0, 260)
        : '',
    discardBlocks: normalizeDiscardBlocks(parsed.discardBlocks),
    droppedFingerprints: pruneDroppedFingerprints(parsed.droppedFingerprints, now.getTime()),
    dailyUsage: usage,
    stats: mergedStats,
    ratings,
    tasteMemory: normalizeTasteMemory(parsed.tasteMemory, fallbackSignals),
    backlog: normalizeBacklogState(parsed.backlog),
    federatedClosure: normalizeFederatedClosureState(parsed.federatedClosure),
    daemon: normalizeDaemonState(parsed.daemon),
    history,
  };
}

const STATE_FILE_LOCK_STALE_MS = 30_000;

export function withStateFileLock(statePath = DEFAULT_STATE_PATH, fn) {
  if (!statePath || typeof fn !== 'function') return fn?.();
  const lockPath = `${statePath}.mutation.lock`;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
  } catch {
    return fn();
  }
  const ownerToken = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
  let acquired = false;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, ownerToken, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err && err.code !== 'EEXIST') return fn();
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > STATE_FILE_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      sleepInflightSyncMs(5);
    }
  }
  if (!acquired) return fn();
  try {
    return fn();
  } finally {
    try {
      if (fs.readFileSync(lockPath, 'utf8') === ownerToken) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore already-removed or replaced lock
    }
  }
}

export function writeState(state, statePath = DEFAULT_STATE_PATH) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  try {
    writeJsonAtomic(statePath, next, { compact: true });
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
  const maxConcurrentRaw = Number(cap.maxConcurrentBuilds ?? 2);
  const maxConcurrentBuilds = Number.isFinite(maxConcurrentRaw)
    ? Math.max(1, Math.min(16, Math.round(maxConcurrentRaw)))
    : 2;
  const proposals = (Array.isArray(state?.proposals) ? state.proposals : []).filter(
    (p) => p && typeof p === 'object',
  );
  const runningBuilds = proposals.filter((p) => p.status === 'building').length;
  const queuedBuilds = proposals.filter((p) => p.status === 'queued').length;
  const concurrentSlotsRemaining = Math.max(0, maxConcurrentBuilds - runningBuilds);
  const tokenCapRaw = Number(cap.dailyTokenEstimateCap ?? 400000);
  const tokenCap = Number.isFinite(tokenCapRaw) ? Math.max(0, Math.round(tokenCapRaw)) : 400000;
  const decisionTokenCapRaw = Number(cap.dailyDecisionTokenCap ?? 200000);
  const decisionTokensCap = Number.isFinite(decisionTokenCapRaw)
    ? Math.max(0, Math.round(decisionTokenCapRaw))
    : 200000;
  const tokenLimitOverflow = normalizeTokenLimitOverflow(cap.tokenLimitOverflow);
  const scanCooldownMinutes = Math.max(0, Number(config.harvester?.scanCooldownMinutes ?? 15));
  const threadQuietMinutes = Math.max(0, Number(config.harvester?.threadQuietMinutes ?? 5));
  const validityCheckRaw = Number(config.harvester?.validityCheckMinutes ?? 10);
  const validityCheckMinutes = Number.isFinite(validityCheckRaw)
    ? Math.max(0, Math.min(180, Math.round(validityCheckRaw)))
    : 10;
  const validityCheckEnabled = config.harvester?.validityCheckEnabled !== false;
  const backlogCfgForBudget = normalizeBacklogConfig(config.backlog || {});
  const backlogIdeationEnabled = backlogCfgForBudget.enabled && backlogCfgForBudget.ideationEnabled;
  const backlogIdeationMinutes = backlogCfgForBudget.ideationIntervalMinutes;
  const backlogIdeationReposPerSweep = backlogCfgForBudget.ideationReposPerSweep;
  const backlogIdeationMaxIdeasPerRepo = backlogCfgForBudget.ideationMaxIdeasPerRepo;
  const proposalTtlRaw = Number(config.harvester?.proposalTtlHours ?? 48);
  const proposalTtlHours = Number.isFinite(proposalTtlRaw)
    ? Math.max(0, Math.min(720, Math.round(proposalTtlRaw)))
    : 48;
  const staleTtlRaw = Number(config.harvester?.staleTtlHours ?? 24);
  const staleTtlHours = Number.isFinite(staleTtlRaw)
    ? Math.max(0, Math.min(168, Math.round(staleTtlRaw)))
    : 24;
  const discardBlockTtlRaw = Number(config.harvester?.discardBlockTtlHours ?? 72);
  const discardBlockTtlHours = Number.isFinite(discardBlockTtlRaw)
    ? Math.max(0, Math.min(720, Math.round(discardBlockTtlRaw)))
    : 72;
  const rotSweepRaw = Number(config.harvester?.rotSweepMinutes ?? 5);
  const rotSweepMinutes = Number.isFinite(rotSweepRaw)
    ? Math.max(0, Math.min(180, Math.round(rotSweepRaw)))
    : 5;
  const ideatorTokensUsed = Math.max(0, Number(usage.ideatorTokensUsed || 0));
  const decisionTokensUsed = Math.max(0, Number(usage.decisionTokensUsed || 0));
  const buildTokensUsed = Math.max(0, Number(usage.buildTokensUsed || 0));
  const rawTokensUsed = Math.max(0, Number(usage.tokensUsed || 0));
  const agyTokensUsed =
    usage.tokensSplitVersion === 2
      ? rawTokensUsed
      : Math.max(ideatorTokensUsed + buildTokensUsed, Math.max(0, rawTokensUsed - decisionTokensUsed));
  const agyInFlightTokensApprox = Math.max(
    0,
    Math.round(Number(liveOverride.agyInFlightTokensApprox ?? liveOverride.inFlightTokensApprox ?? 0)),
  );
  const decisionInFlightTokensApprox = Math.max(
    0,
    Math.round(Number(liveOverride.decisionInFlightTokensApprox ?? 0)),
  );
  const tokensUsed = agyTokensUsed;
  const inFlightTokensApprox = agyInFlightTokensApprox;
  const agyTokensApproxTotal = agyTokensUsed + agyInFlightTokensApprox;
  const tokensApproxTotal = agyTokensApproxTotal;
  const decisionTokensApproxTotal = decisionTokensUsed + decisionInFlightTokensApprox;
  const baseLifetimeAgy =
    state.stats?.lifetimeAgyTokensUsed !== undefined
      ? Math.max(0, Number(state.stats.lifetimeAgyTokensUsed || 0))
      : Math.max(agyTokensUsed, Math.max(0, Number(state.stats?.lifetimeTokensUsed || 0) - decisionTokensUsed));
  const baseLifetimeDecision =
    state.stats?.lifetimeDecisionTokensUsed !== undefined
      ? Math.max(0, Number(state.stats.lifetimeDecisionTokensUsed || 0))
      : decisionTokensUsed;
  const lifetimeAgyTokensUsed = Math.max(agyTokensUsed, baseLifetimeAgy) + agyInFlightTokensApprox;
  const lifetimeDecisionTokensUsed =
    Math.max(decisionTokensUsed, baseLifetimeDecision) + decisionInFlightTokensApprox;
  const lifetimeTokensUsed =
    Math.max(
      agyTokensUsed + decisionTokensUsed,
      Number(state.stats?.lifetimeTokensUsed || 0),
      baseLifetimeAgy + baseLifetimeDecision,
    ) +
    agyInFlightTokensApprox +
    decisionInFlightTokensApprox;
  const agyTokensRemaining = Math.max(0, tokenCap - agyTokensUsed);
  const agyTokenLimitReached = agyTokensRemaining <= 0;
  const tokensRemaining = agyTokensRemaining;
  const tokenLimitReached = agyTokenLimitReached;
  const decisionCallsRemaining = Math.max(0, decisionCap - Number(usage.decisionCalls || 0));
  const decisionTokensRemaining = Math.max(0, decisionTokensCap - decisionTokensUsed);
  const decisionTokenLimitReached = decisionTokensRemaining <= 0;
  const decisionBudgetExhausted = decisionCallsRemaining <= 0 || decisionTokenLimitReached;
  return {
    date: usage.date || todayKey(liveOverride.now || new Date()),
    decisionCallsUsed: Number(usage.decisionCalls || 0),
    decisionCallsCap: decisionCap,
    decisionCallsRemaining,
    ideatorCallsUsed: Number(usage.ideatorCalls || 0),
    ideatorCallsCap: ideatorCap,
    ideatorCallsRemaining: Math.max(0, ideatorCap - Number(usage.ideatorCalls || 0)),
    buildsUsed: Number(usage.speculativeBuilds || 0),
    buildsCap: null,
    buildsRemaining: null,
    maxConcurrentBuilds,
    runningBuilds,
    queuedBuilds,
    concurrentSlotsRemaining,
    tokensUsed,
    agyTokensUsed,
    ideatorTokensUsed,
    decisionTokensUsed,
    buildTokensUsed,
    inFlightTokensApprox,
    agyInFlightTokensApprox,
    decisionInFlightTokensApprox,
    tokensApproxTotal,
    agyTokensApproxTotal,
    decisionTokensApproxTotal,
    lifetimeTokensUsed,
    lifetimeAgyTokensUsed,
    lifetimeDecisionTokensUsed,
    tokensCap: tokenCap,
    agyTokensCap: tokenCap,
    tokensRemaining,
    agyTokensRemaining,
    tokenLimitOverflow,
    tokenLimitReached,
    agyTokenLimitReached,
    decisionTokensCap,
    decisionTokensRemaining,
    decisionTokenLimitReached,
    decisionBudgetExhausted,
    tokensAdopted: Number(usage.tokensAdopted || 0),
    tokensWasted: Number(usage.tokensWasted || 0),
    sizeTierMaxDiffLines: { ...SIZE_TIER_MAX_DIFF_LINES },
    scanCooldownMinutes,
    threadQuietMinutes,
    validityCheckMinutes,
    validityCheckEnabled,
    backlogIdeationEnabled,
    backlogIdeationMinutes,
    backlogIdeationReposPerSweep,
    backlogIdeationMaxIdeasPerRepo,
    proposalTtlHours,
    staleTtlHours,
    discardBlockTtlHours,
    rotSweepMinutes,
    builderModel: cap.builderModel || 'flash',
    executorMode: normalizeExecutorConfig(config.executor).mode,
  };
}

export { isSafeConversationId };

export function sessionIdsMatch(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return false;
  if (sa === sb) return true;
  if (sa.length >= 8 && sb.length >= 8) {
    return sa.startsWith(sb) || sb.startsWith(sa);
  }
  return false;
}

export function proposalLinksToConversation(proposal, conversationId) {
  if (!proposal || !conversationId) return false;
  if (sessionIdsMatch(proposal.conversationId, conversationId)) return true;
  if (sessionIdsMatch(proposal.sourceSessionId, conversationId)) return true;
  if (Array.isArray(proposal.linkedConversationIds)) {
    for (const cid of proposal.linkedConversationIds) {
      if (sessionIdsMatch(cid, conversationId)) return true;
    }
  }
  if (Array.isArray(proposal.linkedSessionIds)) {
    for (const sid of proposal.linkedSessionIds) {
      if (sessionIdsMatch(sid, conversationId)) return true;
    }
  }
  if (Array.isArray(proposal.linkedSessions)) {
    for (const s of proposal.linkedSessions) {
      if (sessionIdsMatch(s?.id || s?.shortId, conversationId)) return true;
    }
  }
  return false;
}

export function recordSessionObservation(state, session, now = new Date()) {
  if (!session || !isSafeConversationId(session.conversationId)) {
    return state;
  }
  if (
    isSelfSessionText(session.lastUserInput || '') ||
    isSelfSessionText(session.label || '')
  ) {
    return state;
  }
  const convId = String(session.conversationId).trim();
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = Number.isFinite(nowDate.getTime()) ? nowDate.toISOString() : new Date().toISOString();
  const prevList = Array.isArray(state.sessions) ? state.sessions : [];
  const prev = prevList.find((s) => s && s.conversationId === convId);
  const existing = prevList.filter((s) => s && s.conversationId !== convId);

  const observedAtRaw = String(session.observedAt || '').trim();
  const incomingObservedAt =
    observedAtRaw && Number.isFinite(Date.parse(observedAtRaw)) ? observedAtRaw : nowIso;
  const prevObservedAt =
    typeof prev?.observedAt === 'string' && Number.isFinite(Date.parse(prev.observedAt))
      ? prev.observedAt
      : '';
  const observedAt =
    prevObservedAt && Date.parse(prevObservedAt) > Date.parse(incomingObservedAt)
      ? prevObservedAt
      : incomingObservedAt;

  const explicitLabel = sanitizeSessionLabel(session.label || '');
  const prevLabel = sanitizeSessionLabel(prev?.label || '');
  const inputLabel = sanitizeSessionLabel(session.lastUserInput || '');
  const label = pickBetterSessionLabel(pickBetterSessionLabel(prevLabel, inputLabel), explicitLabel);

  const rawWorkspace =
    typeof session.workspaceRoot === 'string' && !session.workspaceRoot.includes('\0')
      ? session.workspaceRoot.trim()
      : '';

  if (session.metadataOnly === true && prev) {
    existing.push({
      ...prev,
      workspaceRoot: rawWorkspace || prev.workspaceRoot || '',
      ...(label ? { label } : {}),
      observedAt,
    });
    return { ...state, sessions: existing.slice(-50) };
  }

  const status =
    session.status === 'active' || session.status === 'idle'
      ? session.status
      : prev?.status === 'active' && session.metadataOnly === true
        ? 'active'
        : 'idle';
  const prevStatus = prev?.status === 'active' ? 'active' : 'idle';
  const prevUserInput = String(prev?.lastUserInput || '').trim();
  const nextUserInputRaw =
    session.lastUserInput !== undefined
      ? String(session.lastUserInput || '').slice(0, 240)
      : String(prev?.lastUserInput || '').slice(0, 240);
  const nextUserInputTrimmed = nextUserInputRaw.trim();

  const prevTurnSeq =
    Number.isInteger(prev?.turnSeq) && prev.turnSeq >= 1 ? prev.turnSeq : prev ? 1 : 0;
  let turnSeq = prevTurnSeq;
  if (!prev) {
    turnSeq = 1;
  } else {
    const idleToActive = prevStatus !== 'active' && status === 'active';
    const inputChanged =
      Boolean(nextUserInputTrimmed) &&
      nextUserInputTrimmed !== prevUserInput &&
      (Boolean(prevUserInput) || status === 'active');
    if (idleToActive || inputChanged) {
      turnSeq = prevTurnSeq + 1;
    }
  }

  const transcriptPath = session.transcriptPath || prev?.transcriptPath || '';
  let transcriptMtimeMs = Number(prev?.transcriptMtimeMs || 0);
  if (Number.isFinite(Number(session.transcriptMtimeMs)) && Number(session.transcriptMtimeMs) > 0) {
    transcriptMtimeMs = Math.max(transcriptMtimeMs, Number(session.transcriptMtimeMs));
  } else if (transcriptPath) {
    try {
      const st = fs.statSync(transcriptPath);
      if (st.isFile() && Number.isFinite(st.mtimeMs)) {
        transcriptMtimeMs = Math.max(transcriptMtimeMs, st.mtimeMs);
      }
    } catch {
      // ignore missing/unreadable transcript
    }
  }

  const branch =
    typeof session.branch === 'string'
      ? session.branch.trim()
      : String(prev?.branch || '').trim();

  existing.push({
    conversationId: convId,
    workspaceRoot: rawWorkspace || prev?.workspaceRoot || '',
    transcriptPath,
    lastUserInput: nextUserInputRaw,
    ...(label ? { label } : {}),
    status,
    startedAt: prev?.startedAt || session.startedAt || observedAt,
    lastActivityAt: nowIso,
    stoppedAt: status === 'active' ? null : nowIso,
    observedAt,
    turnSeq,
    transcriptMtimeMs,
    branch,
  });
  return { ...state, sessions: existing.slice(-50) };
}

export function isAdcAuthErrorText(err) {
  return isAdcReauthError(err || '') || /ADC OAuth|Vertex AI ADC/i.test(String(err || ''));
}

/**
 * Pure helper that clears stale decision auth errors from a proposal.
 * - Unscored `auth_error` proposals reset to `decisionStatus: 'unscored', decisionError: ''`
 *   (restricted to ADC errors when `onlyAdc: true`).
 * - Already-decided proposals clear any leftover ADC `decisionError`.
 */
export function clearStaleProposalAuthError(proposal, { onlyAdc = false } = {}) {
  if (!proposal || typeof proposal !== 'object') return proposal;
  if (
    !proposal.decision &&
    proposal.decisionStatus === 'auth_error' &&
    (!onlyAdc || isAdcAuthErrorText(proposal.decisionError))
  ) {
    return { ...proposal, decisionStatus: 'unscored', decisionError: '' };
  }
  if (proposal.decision && isAdcAuthErrorText(proposal.decisionError)) {
    return { ...proposal, decisionError: '' };
  }
  return proposal;
}

/**
 * Immediately moves any `status === 'queued' && queue?.priority === 'auto'` proposals
 * linked to `conversationId` back to `proposed` with `heldByActiveThread` + `threadContinued`.
 * Never touches `queue.priority === 'manual'` items.
 */
export function holdAutoQueuedBuildsForThread(state, conversationId, reason = '', now = new Date()) {
  if (!state || !Array.isArray(state.proposals) || !conversationId) {
    return { state, heldIds: [] };
  }
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const shortId = String(conversationId).trim().slice(0, 8);
  const holdReason =
    reason || `Held: thread ${shortId} continued after this idea was generated; requires manual approval.`;
  const heldIds = [];
  let changed = false;
  const nextProposals = state.proposals.map((p) => {
    if (
      !p ||
      p.status !== 'queued' ||
      p.queue?.priority !== 'auto' ||
      !proposalLinksToConversation(p, conversationId)
    ) {
      return p;
    }
    changed = true;
    heldIds.push(p.id);
    const updated = {
      ...p,
      status: 'proposed',
      updatedAt: nowIso,
      gate: {
        ...(p.gate || {}),
        action: 'propose',
        autoEligible: true,
        heldByActiveThread: true,
        threadContinued: true,
        heldThreadIds: [String(conversationId).trim()],
        heldMatchType: 'session',
        reason: holdReason,
      },
    };
    delete updated.queue;
    return clearStaleProposalAuthError(updated);
  });
  if (!changed) return { state, heldIds };
  return { state: { ...state, proposals: nextProposals }, heldIds };
}

export function buildSessionLookupIndex(sessions = []) {
  const byId = new Map();
  const byShortId = new Map();
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || typeof s !== 'object' || !s.conversationId) continue;
    const id = String(s.conversationId).trim();
    if (!id) continue;
    const shortId = id.slice(0, 8);
    const label = pickBetterSessionLabel(sanitizeSessionLabel(s.label || ''), sanitizeSessionLabel(s.lastUserInput || ''));
    const observedAt =
      typeof s.observedAt === 'string' && Number.isFinite(Date.parse(s.observedAt))
        ? s.observedAt
        : '';
    const repoName = s.workspaceRoot ? path.basename(String(s.workspaceRoot)) : '';
    const entry = {
      id,
      shortId,
      ...(label ? { label } : {}),
      ...(observedAt ? { observedAt } : {}),
      ...(repoName ? { repoName } : {}),
    };
    byId.set(id, entry);
    if (!byShortId.has(shortId)) {
      byShortId.set(shortId, entry);
    } else {
      const existingShort = byShortId.get(shortId);
      if (existingShort && existingShort.id !== id) {
        byShortId.set(shortId, null); // ambiguous 8-char prefix across distinct full IDs
      } else if (!existingShort) {
        // already marked ambiguous
      } else {
        byShortId.set(shortId, entry);
      }
    }
  }
  return { byId, byShortId };
}

export function resolveProposalCodeSource(proposal = {}) {
  const sourceKind = String(proposal?.sourceKind || '').trim();
  const angle = String(proposal?.angle || '').trim();
  if (sourceKind === 'human_handoff') return 'Handed off from chat';
  if (sourceKind === 'federated_backlog') return 'Federated backlog';
  if (sourceKind === 'repo_todo') return 'TODO/FIXME in code';
  if (sourceKind === 'backlog_gap' || angle === 'backlog_gap') {
    return proposal?.sourceDoc ? `Backlog gap (${proposal.sourceDoc})` : 'Backlog gap analysis';
  }
  if (sourceKind === 'backlog' || angle === 'roadmap_unblocked' || angle === 'backlog_promotion') {
    return proposal?.sourceDoc ? `Roadmap (${proposal.sourceDoc})` : 'Project backlog';
  }
  if (angle === 'structural_health') return 'AST structural analysis';
  if (angle === 'review_debt') return 'Cross-review debt';
  if (angle === 'cross_repo_synergy') return 'Cross-repo analysis';
  if (proposal?.branchContext) return `Branch ${proposal.branchContext}`;
  return 'Repository code';
}

function parseValidIsoTimestamp(raw, maxMs = Infinity) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms > maxMs) return '';
  return trimmed;
}

export function resolveProposalProvenance(proposal = {}, sessionIndex = null) {
  const idx = sessionIndex || { byId: new Map(), byShortId: new Map() };
  const rawSessions = mergeLinkedSessions(
    proposal?.linkedSessions || [],
    proposal?.linkedConversationIds || [],
    proposal?.linkedSessionIds || [],
    proposal?.conversationId ? [proposal.conversationId] : [],
    proposal?.sourceSessionId ? [proposal.sourceSessionId] : [],
  );
  const enriched = [];
  for (const entry of rawSessions) {
    const known = idx.byId.get(entry.id) || idx.byShortId.get(entry.shortId);
    if (known) {
      enriched.push({
        id: entry.hasFullId ? entry.id : known.id,
        shortId: entry.hasFullId ? entry.shortId : known.shortId,
        label: pickBetterSessionLabel(entry.label, known.label),
        observedAt: entry.observedAt || known.observedAt || '',
        repoName: entry.repoName || known.repoName || '',
      });
    } else {
      enriched.push(entry);
    }
  }
  const mergedList = mergeLinkedSessions(enriched);
  const shortCounts = new Map();
  for (const s of mergedList) {
    shortCounts.set(s.shortId, (shortCounts.get(s.shortId) || 0) + 1);
  }
  const sessions = mergedList.map((s) => {
    const collides = (shortCounts.get(s.shortId) || 0) > 1 && s.id.length > 8;
    const displayId = collides
      ? s.id.length <= 18
        ? s.id
        : `${s.id.slice(0, 8)}…${s.id.slice(-4)}`
      : s.shortId;
    return {
      id: s.id,
      shortId: s.shortId,
      ...(collides ? { displayId } : {}),
      hasFullId: Boolean(s.hasFullId),
      label: s.label || '',
      observedAt: s.observedAt || null,
      ...(s.repoName ? { repoName: s.repoName } : {}),
    };
  });
  const codeSource = resolveProposalCodeSource(proposal);
  if (sessions.length === 0) {
    const compactCode =
      codeSource === 'Repository code' ? 'Code only' : `Code only · ${codeSource}`;
    return {
      kind: 'code',
      label: compactCode,
      codeSource,
      sessions: [],
    };
  }
  if (sessions.length === 1) {
    return {
      kind: 'session',
      label: `Session ${sessions[0].displayId || sessions[0].shortId}`,
      codeSource,
      sessions,
    };
  }
  return {
    kind: 'multi_session',
    label: `${sessions.length} sessions (${sessions.map((s) => s.displayId || s.shortId).join(', ')})`,
    codeSource,
    sessions,
  };
}

const TERMINAL_PROPOSAL_STATUSES = new Set(['adopted', 'steered', 'discarded', 'flushed_red', 'expired']);
const RESTORE_GRACE_MS = 24 * 3600 * 1000;

function isWithinRestoreGrace(proposal, nowMs) {
  if (!proposal || !proposal.restoredAt) return false;
  const restoredMs = Date.parse(proposal.restoredAt);
  return Number.isFinite(restoredMs) && nowMs - restoredMs < RESTORE_GRACE_MS;
}

/**
 * Deterministic comparator for `queued` proposals:
 * 1. Manual approvals (`priority !== 'auto'`) always precede `auto-budget` overflow.
 * 2. Manual items run FIFO by ascending `queue.order` (or `queue.queuedAt`).
 * 3. Auto-queued items run highest confidence first, tie-breaking FIFO.
 */
export function compareQueuedProposals(a, b) {
  const aIsManual = (a?.queue?.priority || 'manual') !== 'auto';
  const bIsManual = (b?.queue?.priority || 'manual') !== 'auto';
  if (aIsManual !== bIsManual) return aIsManual ? -1 : 1;

  const orderOf = (p) => {
    const n = Number(p?.queue?.order);
    if (Number.isFinite(n)) return n;
    const ts = Date.parse(p?.queue?.queuedAt || p?.updatedAt || p?.createdAt || '');
    return Number.isFinite(ts) ? ts : 0;
  };

  if (aIsManual) {
    const oDiff = orderOf(a) - orderOf(b);
    if (oDiff !== 0) return oDiff;
    return String(a?.id || '').localeCompare(String(b?.id || ''));
  }

  const nudge = (p) => (p?.rating === 'up' ? 0.08 : p?.rating === 'down' ? -0.15 : 0);
  const pA = Number(a?.gate?.effectivePAdopt ?? a?.decision?.pAdopt ?? 0) + nudge(a);
  const pB = Number(b?.gate?.effectivePAdopt ?? b?.decision?.pAdopt ?? 0) + nudge(b);
  if (pB !== pA) return pB - pA;
  const oDiff = orderOf(a) - orderOf(b);
  if (oDiff !== 0) return oDiff;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

export function getOrderedBuildQueue(proposals = []) {
  return (Array.isArray(proposals) ? proposals : [])
    .filter((p) => p && p.status === 'queued')
    .sort(compareQueuedProposals);
}

/**
 * Unqueues `auto`-priority queued builds back to `proposed` (NEVER discarding them and
 * NEVER touching `manual`-priority queued items) when the daily token limit is reached
 * under `tokenLimitOverflow === 'drop'`.
 */
export function dropAutoQueuedBuildsForTokenLimit(state, reason = '', now = new Date()) {
  const proposals = Array.isArray(state?.proposals) ? state.proposals : [];
  const nowIso = (now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()).toISOString();
  const dropReason = (
    typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : 'Daily token limit reached; auto-queued build dropped back to inbox.'
  ).slice(0, 220);
  const droppedIds = [];
  let changed = false;
  const nextProposals = proposals.map((p) => {
    if (!p || p.status !== 'queued' || p.queue?.priority !== 'auto') return p;
    changed = true;
    droppedIds.push(p.id);
    const updated = {
      ...p,
      status: 'proposed',
      updatedAt: nowIso,
      gate: {
        ...(p.gate || {}),
        action: 'propose',
        autoEligible: Boolean(p.gate?.autoEligible ?? true),
        deferredByTokenLimit: true,
        droppedByTokenLimit: true,
        reason: dropReason,
      },
    };
    delete updated.queue;
    return clearStaleProposalAuthError(updated);
  });
  return {
    state: changed ? { ...state, proposals: nextProposals } : state,
    droppedIds,
    droppedCount: droppedIds.length,
  };
}

export function upsertProposals(state, scoredCandidates, options = {}) {
  const byFingerprint = new Map(state.proposals.map((p) => [p.fingerprint, p]));
  const nextStats = { ...state.stats };
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const droppedFingerprints = { ...(state.droppedFingerprints || {}) };

  for (const item of scoredCandidates) {
    const legacyFingerprints = computeLegacyTruncatedFingerprints(item.repoPath, item.title);
    let existing = byFingerprint.get(item.fingerprint);
    let targetFp = item.fingerprint;
    if (!existing && legacyFingerprints.length > 0) {
      for (const legacyFp of legacyFingerprints) {
        const legacyExisting = byFingerprint.get(legacyFp);
        if (legacyExisting && isLegacyTruncatedFingerprintMatch(legacyExisting, item.title)) {
          existing = legacyExisting;
          targetFp = legacyExisting.fingerprint;
          break;
        }
      }
    }
    if (existing && TERMINAL_PROPOSAL_STATUSES.has(existing.status)) {
      continue;
    }
    if (item.gate?.action === 'drop') {
      if (existing && existing.status === 'proposed') {
        if (isWithinRestoreGrace(existing, nowMs)) {
          byFingerprint.set(targetFp, {
            ...existing,
            decision: item.decision || existing.decision,
            decisionStatus: item.decisionStatus || existing.decisionStatus,
            decisionError:
              item.decisionStatus === 'scored' || item.decision
                ? ''
                : item.decisionError ?? existing.decisionError ?? '',
            gate: item.gate || existing.gate,
            updatedAt: nowIso,
          });
          continue;
        }
        nextStats.staleMarked = Number(nextStats.staleMarked || 0) + 1;
        byFingerprint.set(targetFp, {
          ...existing,
          status: 'stale',
          staleReason: item.gate?.reason || 'Confidence fell below threshold on re-evaluation.',
          staleAt: nowIso,
          decision: item.decision || existing.decision,
          decisionStatus: item.decisionStatus || existing.decisionStatus,
          decisionError:
            item.decisionStatus === 'scored' || item.decision
              ? ''
              : item.decisionError ?? existing.decisionError ?? '',
          gate: item.gate || existing.gate,
          updatedAt: nowIso,
        });
        continue;
      }
      const alreadyDropped =
        Boolean(droppedFingerprints[item.fingerprint]) ||
        legacyFingerprints.some((fp) => Boolean(droppedFingerprints[fp]));
      if (!existing && !alreadyDropped) {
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
    for (const legacyFp of legacyFingerprints) {
      delete droppedFingerprints[legacyFp];
    }
    let merged;
    if (existing) {
      const preserveScored =
        !item.decision && existing.decision && existing.decisionStatus === 'scored';
      // Preserve earliest thread cursors so re-harvesting an older turn's idea never
      // erases proof that the source thread kept going after the idea was created.
      const mergedTurnSeq =
        Number.isFinite(Number(existing.sourceThreadTurnSeq)) && Number(existing.sourceThreadTurnSeq) > 0
          ? Math.round(Number(existing.sourceThreadTurnSeq))
          : Number.isFinite(Number(item.sourceThreadTurnSeq)) && Number(item.sourceThreadTurnSeq) > 0
            ? Math.round(Number(item.sourceThreadTurnSeq))
            : 0;
      const mergedEvaluatedAt = existing.sourceThreadEvaluatedAt || item.sourceThreadEvaluatedAt || '';
      const mergedMtimeMs =
        Number.isFinite(Number(existing.sourceThreadMtimeMs)) && Number(existing.sourceThreadMtimeMs) > 0
          ? Number(existing.sourceThreadMtimeMs)
          : Number.isFinite(Number(item.sourceThreadMtimeMs)) && Number(item.sourceThreadMtimeMs) > 0
            ? Number(item.sourceThreadMtimeMs)
            : 0;
      let mergedCursors = null;
      if (
        (existing.sourceThreadCursors && typeof existing.sourceThreadCursors === 'object') ||
        (item.sourceThreadCursors && typeof item.sourceThreadCursors === 'object')
      ) {
        mergedCursors = {
          ...(item.sourceThreadCursors && typeof item.sourceThreadCursors === 'object'
            ? item.sourceThreadCursors
            : {}),
          ...(existing.sourceThreadCursors && typeof existing.sourceThreadCursors === 'object'
            ? existing.sourceThreadCursors
            : {}),
        };
      }
      let nextGate = preserveScored ? existing.gate : item.gate || existing.gate;
      if (existing.gate?.threadContinued === true && nextGate?.action !== 'drop') {
        nextGate = {
          ...(nextGate || {}),
          action: 'propose',
          autoEligible: Boolean(nextGate?.autoEligible ?? existing.gate?.autoEligible ?? true),
          heldByActiveThread: true,
          threadContinued: true,
          heldThreadIds:
            Array.isArray(nextGate?.heldThreadIds) && nextGate.heldThreadIds.length > 0
              ? nextGate.heldThreadIds
              : Array.isArray(existing.gate?.heldThreadIds)
                ? existing.gate.heldThreadIds
                : [],
          heldMatchType: nextGate?.heldMatchType || existing.gate?.heldMatchType || 'session',
          reason:
            nextGate?.threadContinued && nextGate?.reason
              ? nextGate.reason
              : existing.gate?.reason ||
                'Held: source conversation thread continued after this idea was generated; requires manual approval.',
        };
      }
      const mergedSessions = mergeLinkedSessions(
        existing.linkedSessions || [],
        existing.linkedConversationIds || [],
        existing.linkedSessionIds || [],
        existing.conversationId ? [existing.conversationId] : [],
        existing.sourceSessionId ? [existing.sourceSessionId] : [],
        item.linkedSessions || [],
        item.linkedConversationIds || [],
        item.linkedSessionIds || [],
        item.conversationId ? [item.conversationId] : [],
        item.sourceSessionId ? [item.sourceSessionId] : [],
      );
      const mergedLinkedSessionIds = Array.from(new Set(mergedSessions.map((s) => s.shortId))).slice(0, 6);
      const mergedLinkedConversationIds = Array.from(
        new Set(mergedSessions.filter((s) => s.hasFullId).map((s) => s.id)),
      ).slice(0, 6);
      const primarySession = mergedSessions.find((s) => s.hasFullId) || mergedSessions[0] || null;
      const mergedTaskSpec = mergeTaskSpecs(existing.taskSpec, item.taskSpec);
      const mergedSpecPath =
        normalizeSpecRelPath(item.specPath || mergedTaskSpec?.specPath || existing.specPath || '');
      const mergedSpecSavedAt = item.specSavedAt || existing.specSavedAt || mergedTaskSpec?.savedAt || '';
      merged = {
        ...existing,
        id: existing.id,
        fingerprint: existing.fingerprint,
        title: item.title,
        evidence: item.evidence,
        ...(item.angle ? { angle: item.angle } : {}),
        ...(normalizeIdeaSize(item.ideaSize) ? { ideaSize: normalizeIdeaSize(item.ideaSize) } : {}),
        ...(item.challengeNote ? { challengeNote: item.challengeNote } : {}),
        ...(item.impactSummary ? { impactSummary: item.impactSummary } : {}),
        ...(item.technicalNotes ? { technicalNotes: item.technicalNotes } : {}),
        ...(item.rationale ? { rationale: item.rationale } : {}),
        ...(item.implementationSketch ? { implementationSketch: item.implementationSketch } : {}),
        ...(mergedTaskSpec ? { taskSpec: mergedTaskSpec } : {}),
        ...(mergedSpecPath ? { specPath: mergedSpecPath } : {}),
        ...(mergedSpecSavedAt ? { specSavedAt: mergedSpecSavedAt } : {}),
        ...(primarySession ? { conversationId: primarySession.id } : item.conversationId ? { conversationId: item.conversationId } : {}),
        ...(item.sourceSessionId ? { sourceSessionId: item.sourceSessionId } : {}),
        ...(mergedLinkedSessionIds.length > 0 ? { linkedSessionIds: mergedLinkedSessionIds } : {}),
        ...(mergedLinkedConversationIds.length > 0
          ? { linkedConversationIds: mergedLinkedConversationIds }
          : Array.isArray(item.linkedConversationIds) && item.linkedConversationIds.length > 0
            ? { linkedConversationIds: item.linkedConversationIds }
            : {}),
        ...(mergedSessions.length > 0 ? { linkedSessions: mergedSessions } : {}),
        ...(mergedTurnSeq > 0 ? { sourceThreadTurnSeq: mergedTurnSeq } : {}),
        ...(mergedEvaluatedAt ? { sourceThreadEvaluatedAt: mergedEvaluatedAt } : {}),
        ...(mergedMtimeMs > 0 ? { sourceThreadMtimeMs: mergedMtimeMs } : {}),
        ...(mergedCursors ? { sourceThreadCursors: mergedCursors } : {}),
        ...(Number.isFinite(Number(existing.sourceTurnNumber)) && Number(existing.sourceTurnNumber) > 0
          ? { sourceTurnNumber: Math.round(Number(existing.sourceTurnNumber)) }
          : Number.isFinite(Number(item.sourceTurnNumber)) && Number(item.sourceTurnNumber) > 0
            ? { sourceTurnNumber: Math.round(Number(item.sourceTurnNumber)) }
            : {}),
        ...(Number.isFinite(Number(item.sourceTranscriptUserTurns)) && Number(item.sourceTranscriptUserTurns) > 0
          ? { sourceTranscriptUserTurns: Math.round(Number(item.sourceTranscriptUserTurns)) }
          : Number.isFinite(Number(existing.sourceTranscriptUserTurns)) && Number(existing.sourceTranscriptUserTurns) > 0
            ? { sourceTranscriptUserTurns: Math.round(Number(existing.sourceTranscriptUserTurns)) }
            : {}),
        ...(existing.sourceTurnSuperseded === true || item.sourceTurnSuperseded === true
          ? { sourceTurnSuperseded: true }
          : {}),
        ...(item.branchContext ? { branchContext: item.branchContext } : {}),
        ...(item.backlogItemId ? { backlogItemId: item.backlogItemId } : {}),
        ...(item.backlogKey ? { backlogKey: item.backlogKey } : {}),
        ...(item.sourceDoc ? { sourceDoc: item.sourceDoc } : {}),
        ...(Number.isFinite(Number(item.unblocksCount)) && Number(item.unblocksCount) > 0
          ? { unblocksCount: Math.round(Number(item.unblocksCount)) }
          : {}),
        ...(item.astBlastRadius && typeof item.astBlastRadius === 'object'
          ? { astBlastRadius: item.astBlastRadius }
          : {}),
        ...(item.targetedTestCommand && isSafeTargetedTestCommand(item.targetedTestCommand)
          ? { targetedTestCommand: item.targetedTestCommand }
          : {}),
        ...(Array.isArray(item.astSymbols) && item.astSymbols.length > 0
          ? { astSymbols: item.astSymbols }
          : {}),
        decision: preserveScored ? existing.decision : item.decision || existing.decision,
        decisionStatus: preserveScored
          ? existing.decisionStatus
          : item.decisionStatus || existing.decisionStatus,
        decisionError: preserveScored ? '' : item.decisionError || '',
        gate: nextGate,
        proposedAt:
          parseValidIsoTimestamp(existing.proposedAt, nowMs) ||
          parseValidIsoTimestamp(existing.createdAt, nowMs) ||
          nowIso,
        createdAt:
          parseValidIsoTimestamp(existing.createdAt, nowMs) ||
          parseValidIsoTimestamp(existing.proposedAt, nowMs) ||
          nowIso,
        updatedAt: nowIso,
      };
      if (item.angle && !item.branchContext) {
        delete merged.branchContext;
      }
      if (merged.targetedTestCommand && !isSafeTargetedTestCommand(merged.targetedTestCommand)) {
        delete merged.targetedTestCommand;
      }
    } else {
      const initialSessions = mergeLinkedSessions(
        item.linkedSessions || [],
        item.linkedSessionIds || [],
        item.conversationId ? [item.conversationId] : [],
        item.sourceSessionId ? [item.sourceSessionId] : [],
      );
      const initialLinkedSessionIds = Array.from(new Set(initialSessions.map((s) => s.shortId))).slice(0, 6);
      const primarySession = initialSessions.find((s) => s.hasFullId) || initialSessions[0] || null;
      const proposedAt = parseValidIsoTimestamp(item.proposedAt, nowMs) || nowIso;
      merged = {
        ...item,
        ...(primarySession ? { conversationId: primarySession.id } : {}),
        ...(initialLinkedSessionIds.length > 0 ? { linkedSessionIds: initialLinkedSessionIds } : {}),
        ...(initialSessions.length > 0 ? { linkedSessions: initialSessions } : {}),
        status: item.status || 'proposed',
        proposedAt,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (merged.targetedTestCommand && !isSafeTargetedTestCommand(merged.targetedTestCommand)) {
        delete merged.targetedTestCommand;
      }
    }
    byFingerprint.set(targetFp, merged);
  }

  const proposals = pruneRetainedProposals(Array.from(byFingerprint.values()));

  return {
    ...state,
    proposals,
    stats: nextStats,
    droppedFingerprints: pruneDroppedFingerprints(droppedFingerprints, now.getTime()),
  };
}

export const PROPOSAL_RETENTION_LIMITS = {
  proposed: 40,
  stale: 20,
  adopted: 30,
  resolvedOther: 25,
  expired: 10,
};

function proposalRecencyMs(p) {
  if (!p || typeof p !== 'object') return 0;
  const iso =
    p.resolvedAt ||
    p.build?.mergedAt ||
    p.build?.autoMergedAt ||
    p.build?.flushedAt ||
    p.expiredAt ||
    p.staleAt ||
    p.updatedAt ||
    p.createdAt ||
    '';
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Retains proposals using dedicated per-status buckets so active/stale backlogs
 * never evict completed (`adopted`) or recently finished work from `state.proposals`.
 */
export function pruneRetainedProposals(rawProposals = [], limits = PROPOSAL_RETENTION_LIMITS) {
  const ready = [];
  const building = [];
  const queued = [];
  const proposed = [];
  const stale = [];
  const adopted = [];
  const resolvedOther = [];
  const expired = [];

  for (const p of Array.isArray(rawProposals) ? rawProposals : []) {
    if (!p || typeof p !== 'object') continue;
    if (p.status === 'ready_branch') ready.push(p);
    else if (p.status === 'building') building.push(p);
    else if (p.status === 'queued') queued.push(p);
    else if (p.status === 'proposed') proposed.push(p);
    else if (p.status === 'stale') stale.push(p);
    else if (p.status === 'adopted') adopted.push(p);
    else if (p.status === 'expired') expired.push(p);
    else if (TERMINAL_PROPOSAL_STATUSES.has(p.status)) resolvedOther.push(p);
    else proposed.push(p);
  }

  const scoreOf = (p) => {
    const ratingNudge = p.rating === 'up' ? 0.08 : p.rating === 'down' ? -0.15 : 0;
    return (p.gate?.effectivePAdopt ?? p.decision?.pAdopt ?? 0) + ratingNudge;
  };
  const byScoreDesc = (a, b) => scoreOf(b) - scoreOf(a) || proposalRecencyMs(b) - proposalRecencyMs(a);
  const byRecencyDesc = (a, b) => proposalRecencyMs(b) - proposalRecencyMs(a) || scoreOf(b) - scoreOf(a);

  ready.sort(byScoreDesc);
  building.sort(byScoreDesc);
  queued.sort(compareQueuedProposals);

  const pinnedProposed = proposed.filter((p) => p.pinned).sort(byScoreDesc);
  const unpinnedProposed = proposed.filter((p) => !p.pinned).sort(byScoreDesc);
  const proposedCap = Math.max(0, Number(limits?.proposed ?? PROPOSAL_RETENTION_LIMITS.proposed));
  const retainedProposed = [
    ...pinnedProposed,
    ...unpinnedProposed.slice(0, Math.max(0, proposedCap - pinnedProposed.length)),
  ].sort(byScoreDesc);

  const staleCap = Math.max(0, Number(limits?.stale ?? PROPOSAL_RETENTION_LIMITS.stale));
  const adoptedCap = Math.max(0, Number(limits?.adopted ?? PROPOSAL_RETENTION_LIMITS.adopted));
  const resolvedOtherCap = Math.max(0, Number(limits?.resolvedOther ?? PROPOSAL_RETENTION_LIMITS.resolvedOther));
  const expiredCap = Math.max(0, Number(limits?.expired ?? PROPOSAL_RETENTION_LIMITS.expired));

  stale.sort(byRecencyDesc);
  adopted.sort(byRecencyDesc);
  resolvedOther.sort(byRecencyDesc);
  expired.sort(byRecencyDesc);

  return [
    ...ready,
    ...building,
    ...queued,
    ...retainedProposed,
    ...stale.slice(0, staleCap),
    ...adopted.slice(0, adoptedCap),
    ...resolvedOther.slice(0, resolvedOtherCap),
    ...expired.slice(0, expiredCap),
  ];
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
 * Auto-archive guard for proposals tied to deleted or merged branches.
 * Cross-checks `proposed` items with `branchContext` against live git branches
 * (Map/object of repoPath -> Set|Array, or `(repoPath, branch, proposal) => boolean|null`)
 * and marks missing-branch items stale via `markProposalsStale`.
 */
export function archiveDeletedBranchProposals(state, branchCheckOrMap, options = {}) {
  const proposals = Array.isArray(state?.proposals) ? state.proposals : [];
  const extraEntries = Array.isArray(options.extraEntries) ? options.extraEntries : [];
  const branchEntries = [];
  const norm = (b) => String(b || '').trim().replace(/^refs\/heads\//, '');
  if (branchCheckOrMap && proposals.length > 0) {
    const isFn = typeof branchCheckOrMap === 'function';
    const isMap = branchCheckOrMap instanceof Map;
    for (const p of proposals) {
      if (!p || p.status !== 'proposed' || !p.branchContext || !p.repoPath) continue;
      const branchName = norm(p.branchContext);
      if (!branchName) continue;
      const raw = isFn ? null
        : isMap ? branchCheckOrMap.get(p.repoPath) ?? branchCheckOrMap.get(path.resolve(p.repoPath))
          : branchCheckOrMap[p.repoPath] ?? branchCheckOrMap[path.resolve(p.repoPath)];
      const exists = isFn ? branchCheckOrMap(p.repoPath, branchName, p)
        : raw instanceof Set ? raw.has(branchName)
          : Array.isArray(raw) ? raw.some((b) => norm(b) === branchName) : null;
      if (exists === false) {
        branchEntries.push({
          proposalId: p.id,
          reason: `Target branch "${branchName}" was merged or deleted since this proposal was created.`,
          clearBranch: true,
          forceBranchGone: true,
        });
      }
    }
  }
  const combined = [...extraEntries, ...branchEntries];
  if (combined.length === 0) return { state, archivedIds: [], branchArchivedIds: [] };
  const res = markProposalsStale(state, combined, { now: options.now });
  const branchIds = new Set(branchEntries.map((e) => e.proposalId));
  return {
    state: res.state,
    archivedIds: res.markedIds,
    branchArchivedIds: res.markedIds.filter((id) => branchIds.has(id)),
  };
}

/**
 * Clears all proposals from the inbox ledger (plus dropped-fingerprint and scan-cooldown caches)
 * for fast testing and clean rescans without inflating discard calibration stats or wiping
 * user preferences, taste memory, or watched project backlogs.
 */
export function clearProposalsInState(state, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const proposals = (Array.isArray(state?.proposals) ? state.proposals : []).filter(
    (p) => p && typeof p === 'object',
  );
  let activeCleared = 0;
  let staleCleared = 0;
  let resolvedCleared = 0;
  for (const p of proposals) {
    if (p.status === 'stale') staleCleared += 1;
    else if (TERMINAL_PROPOSAL_STATUSES.has(p.status)) resolvedCleared += 1;
    else activeCleared += 1;
  }
  const droppedCleared = Object.keys(state.droppedFingerprints || {}).length;
  const clearedIds = new Set(proposals.map((p) => p.id));
  const nextRatings = (Array.isArray(state.ratings) ? state.ratings : []).map((r) =>
    clearedIds.has(r.id) ? { ...r, settled: true } : r,
  );
  const stats = {
    ...state.stats,
    unsettledThumbsUp: nextRatings.filter((r) => !r.settled && r.rating === 'up').length,
    unsettledThumbsDown: nextRatings.filter((r) => !r.settled && r.rating === 'down').length,
  };
  return {
    state: {
      ...state,
      proposals: [],
      discardBlocks: [],
      droppedFingerprints: {},
      lastIdeatorContextHash: '',
      lastValidityCheckAt: null,
      lastValidityCheckHash: '',
      lastScanByWorkspace: {},
      lastScanSessionsCount: 0,
      proposalsClearedAt: nowIso,
      ratings: nextRatings,
      stats,
    },
    clearedCount: proposals.length,
    activeCleared,
    staleCleared,
    resolvedCleared,
    droppedCleared,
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
  const cleaned = clearStaleProposalAuthError(updated);
  const nextProposals = [...state.proposals];
  nextProposals[idx] = cleaned;
  return {
    state: { ...state, proposals: nextProposals },
    proposal: cleaned,
    code: 'OK',
  };
}

/**
 * Resolves the expiry anchor timestamp (ms) for a proposal.
 * - For `stale` items: anchored on `staleAt` (fallback `restoredAt`/`proposedAt`/`createdAt`/`updatedAt`).
 * - For `proposed` items: anchored on the latest of `lastValidatedAt`, `restoredAt`, and `proposedAt`/`createdAt`
 *   so ideas recently confirmed still valid are never auto-deleted purely on creation clock age.
 */
export function resolveProposalExpiryAnchorMs(proposal, nowMs = Date.now()) {
  if (!proposal || typeof proposal !== 'object') return NaN;
  const clamp = (ms) => (Number.isFinite(nowMs) ? Math.min(ms, nowMs) : ms);
  if (proposal.status === 'stale') {
    const staleIso =
      parseValidIsoTimestamp(proposal.staleAt) ||
      parseValidIsoTimestamp(proposal.restoredAt) ||
      parseValidIsoTimestamp(proposal.proposedAt) ||
      parseValidIsoTimestamp(proposal.createdAt) ||
      parseValidIsoTimestamp(proposal.updatedAt);
    return staleIso ? clamp(Date.parse(staleIso)) : NaN;
  }
  const baseIso =
    parseValidIsoTimestamp(proposal.proposedAt) ||
    parseValidIsoTimestamp(proposal.createdAt) ||
    parseValidIsoTimestamp(proposal.updatedAt);
  const candidates = [
    parseValidIsoTimestamp(proposal.lastValidatedAt),
    parseValidIsoTimestamp(proposal.restoredAt),
    baseIso,
  ]
    .filter(Boolean)
    .map((iso) => Date.parse(iso))
    .filter((ms) => Number.isFinite(ms))
    .map(clamp);
  if (candidates.length === 0) return NaN;
  return Math.max(...candidates);
}

/**
 * Computes validity-centric freshness metadata for a proposal (zero-LLM, deterministic).
 * Never penalizes code/target file moves — tracks recency of validity confirmation (`lastValidatedAt`)
 * against `proposalTtlHours` so verified-valid ideas stay fresh.
 */
export function computeProposalFreshness(proposal, config = {}, now = new Date()) {
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  const lastValidatedAt = parseValidIsoTimestamp(proposal?.lastValidatedAt) || null;
  const validationCount = Math.max(0, Math.round(Number(proposal?.validationCount || 0)));
  const ageAnchorIso =
    parseValidIsoTimestamp(proposal?.restoredAt) ||
    parseValidIsoTimestamp(proposal?.proposedAt) ||
    parseValidIsoTimestamp(proposal?.createdAt) ||
    parseValidIsoTimestamp(proposal?.updatedAt) ||
    null;
  const ageAnchorMs = ageAnchorIso ? Date.parse(ageAnchorIso) : NaN;
  const ageHours = Number.isFinite(ageAnchorMs)
    ? Number(Math.max(0, (nowMs - ageAnchorMs) / 3600_000).toFixed(2))
    : 0;
  const validAnchorMs = resolveProposalExpiryAnchorMs(proposal, nowMs);
  const unverifiedHours = Number.isFinite(validAnchorMs)
    ? Number(Math.max(0, (nowMs - validAnchorMs) / 3600_000).toFixed(2))
    : ageHours;

  if (proposal?.pinned) {
    return {
      freshness: 1,
      freshnessState: 'pinned',
      ageHours,
      unverifiedHours,
      lastValidatedAt,
      validationCount,
    };
  }
  const ttlRaw = Number(config?.harvester?.proposalTtlHours ?? 48);
  const ttlHours = Number.isFinite(ttlRaw) ? Math.max(0, ttlRaw) : 48;
  if (ttlHours <= 0 || proposal?.status !== 'proposed') {
    return {
      freshness: 1,
      freshnessState: 'fresh',
      ageHours,
      unverifiedHours,
      lastValidatedAt,
      validationCount,
    };
  }
  const ratio = Math.max(0, Math.min(1, unverifiedHours / ttlHours));
  const freshness = Number(Math.max(0.35, Math.min(1, 1 - 0.65 * ratio)).toFixed(3));
  const freshnessState =
    freshness >= 0.75 ? 'fresh' : freshness >= 0.52 ? 'aging' : 'rot_risk';
  return {
    freshness,
    freshnessState,
    ageHours,
    unverifiedHours,
    lastValidatedAt,
    validationCount,
  };
}

/**
 * Auto-expires unpinned `proposed` items older than `ttlHours` (default 48h)
 * and unpinned `stale` items older than `staleTtlHours` (defaults to `ttlHours` when omitted).
 */
export function expireStaleProposals(state, options = {}) {
  const proposedTtlHours = Number(options.ttlHours ?? 48);
  const staleTtlHours =
    options.staleTtlHours !== undefined ? Number(options.staleTtlHours) : proposedTtlHours;
  const hasProposedTtl = Number.isFinite(proposedTtlHours) && proposedTtlHours > 0;
  const hasStaleTtl = Number.isFinite(staleTtlHours) && staleTtlHours > 0;
  if (!hasProposedTtl && !hasStaleTtl) {
    return {
      state,
      expiredIds: [],
      expiredCount: 0,
      expiredProposedCount: 0,
      expiredStaleCount: 0,
    };
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const proposedTtlMs = hasProposedTtl ? proposedTtlHours * 3600_000 : Infinity;
  const staleTtlMs = hasStaleTtl ? staleTtlHours * 3600_000 : Infinity;
  const expiredIds = [];
  let expiredProposedCount = 0;
  let expiredStaleCount = 0;
  const nextProposals = (Array.isArray(state?.proposals) ? state.proposals : []).map((p) => {
    if (!p || (p.status !== 'proposed' && p.status !== 'stale') || p.pinned) return p;
    const isStale = p.status === 'stale';
    const limitMs = isStale ? staleTtlMs : proposedTtlMs;
    if (!Number.isFinite(limitMs)) return p;
    const anchorMs = resolveProposalExpiryAnchorMs(p, nowMs);
    if (!Number.isFinite(anchorMs) || nowMs - anchorMs <= limitMs) return p;
    expiredIds.push(p.id);
    if (isStale) expiredStaleCount += 1;
    else expiredProposedCount += 1;
    return {
      ...p,
      status: 'expired',
      expiredAt: nowIso,
      expiredReason: isStale
        ? `Auto-expired stale proposal after ${staleTtlHours}h grace TTL`
        : `Auto-expired after ${proposedTtlHours}h TTL`,
      updatedAt: nowIso,
    };
  });
  if (expiredIds.length === 0) {
    return {
      state,
      expiredIds: [],
      expiredCount: 0,
      expiredProposedCount: 0,
      expiredStaleCount: 0,
    };
  }
  const expiredSet = new Set(expiredIds);
  const nextRatings = (Array.isArray(state?.ratings) ? state.ratings : []).map((r) =>
    r && expiredSet.has(r.id) ? { ...r, settled: true } : r,
  );
  return {
    state: {
      ...state,
      proposals: nextProposals,
      ratings: nextRatings,
      stats: {
        ...state.stats,
        expired: Number(state.stats?.expired || 0) + expiredIds.length,
        unsettledThumbsUp: nextRatings.filter((r) => !r.settled && r.rating === 'up').length,
        unsettledThumbsDown: nextRatings.filter((r) => !r.settled && r.rating === 'down').length,
      },
    },
    expiredIds,
    expiredCount: expiredIds.length,
    expiredProposedCount,
    expiredStaleCount,
  };
}

/**
 * Auto-dismisses unanswered `discardBlocks` older than `ttlHours` (default 72h)
 * without counting them as negative discards or deleting restore history.
 */
export function expireOldDiscardBlocks(state, options = {}) {
  const ttlHours = Number(options.ttlHours ?? 72);
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) {
    return { state, expiredBlockIds: [], expiredBlockCount: 0, expiredItemCount: 0 };
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const ttlMs = ttlHours * 3600_000;
  const blocks = normalizeDiscardBlocks(state?.discardBlocks);
  const expiredBlockIds = [];
  let expiredItemCount = 0;
  const nextBlocks = blocks.map((blk) => {
    if (blk.dismissedAt) return blk;
    const pendingItems = (blk.items || []).filter((it) => !it.feedbackAt && !it.restoredAt);
    if (pendingItems.length === 0) return blk;
    const createdMs = Date.parse(blk.createdAt || '');
    if (!Number.isFinite(createdMs) || nowMs - createdMs <= ttlMs) return blk;
    expiredBlockIds.push(blk.id);
    expiredItemCount += pendingItems.length;
    return {
      ...blk,
      dismissedAt: nowIso,
      autoExpiredAt: nowIso,
    };
  });
  if (expiredBlockIds.length === 0) {
    return { state, expiredBlockIds: [], expiredBlockCount: 0, expiredItemCount: 0 };
  }
  return {
    state: {
      ...state,
      discardBlocks: nextBlocks,
    },
    expiredBlockIds,
    expiredBlockCount: expiredBlockIds.length,
    expiredItemCount,
  };
}

/**
 * Records that active `proposed` items survived a validity check and remain valid.
 * Intentionally does NOT touch `updatedAt` so `lastValidityCheckHash` stays stable.
 */
export function recordProposalValidations(state, validatedProposalIds = [], options = {}) {
  const idSet = new Set(
    Array.from(validatedProposalIds || [])
      .map((id) => String(id || '').trim())
      .filter(Boolean),
  );
  if (idSet.size === 0) {
    return { state, validatedIds: [], validatedCount: 0 };
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const validatedIds = [];
  const nextProposals = (Array.isArray(state?.proposals) ? state.proposals : []).map((p) => {
    if (!p || p.status !== 'proposed' || !idSet.has(p.id)) return p;
    validatedIds.push(p.id);
    return {
      ...p,
      lastValidatedAt: nowIso,
      validationCount: Math.max(0, Math.round(Number(p.validationCount || 0))) + 1,
    };
  });
  if (validatedIds.length === 0) {
    return { state, validatedIds: [], validatedCount: 0 };
  }
  return {
    state: {
      ...state,
      proposals: nextProposals,
    },
    validatedIds,
    validatedCount: validatedIds.length,
  };
}

/**
 * Updates live git merge-rot metadata on `ready_branch` proposals.
 * Clean branches with `commitsBehind > 0` remain valid and ready; only real merge
 * conflicts or already-merged branches are flagged.
 */
export function updateReadyBranchMergeRotInState(state, rotEntries = [], options = {}) {
  if (!Array.isArray(rotEntries) || rotEntries.length === 0) {
    return { state, updatedIds: [], updatedCount: 0, changed: false };
  }
  const byId = new Map();
  for (const entry of rotEntries) {
    if (!entry || !entry.id) continue;
    byId.set(String(entry.id).trim(), entry);
  }
  if (byId.size === 0) {
    return { state, updatedIds: [], updatedCount: 0, changed: false };
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const updatedIds = [];
  let changed = false;
  const nextProposals = (Array.isArray(state?.proposals) ? state.proposals : []).map((p) => {
    if (!p || p.status !== 'ready_branch' || !byId.has(p.id)) return p;
    const info = byId.get(p.id);
    const nextStatus = ['clean', 'conflicted', 'already_merged', 'unknown'].includes(info.status)
      ? info.status
      : 'unknown';
    const nextBehind = Number.isFinite(Number(info.commitsBehind))
      ? Math.max(0, Math.round(Number(info.commitsBehind)))
      : 0;
    const nextConflicts = Array.isArray(info.conflictFiles)
      ? Array.from(new Set(info.conflictFiles.map((f) => String(f || '').trim()).filter(Boolean))).slice(0, 10)
      : [];
    const nextBaseBranch = String(info.baseBranch || p.build?.baseBranch || '').trim();
    const nextBaseTip = String(info.baseTip || '').trim();
    const prevRot = p.build?.mergeRot || null;
    const prevConflictsKey = Array.isArray(prevRot?.conflictFiles) ? prevRot.conflictFiles.join('\n') : '';
    const nextConflictsKey = nextConflicts.join('\n');
    const isDifferent =
      !prevRot ||
      prevRot.status !== nextStatus ||
      Number(prevRot.commitsBehind || 0) !== nextBehind ||
      prevConflictsKey !== nextConflictsKey ||
      String(prevRot.baseTip || '') !== nextBaseTip;
    const nextMergeRot = {
      status: nextStatus,
      commitsBehind: nextBehind,
      conflictFiles: nextConflicts,
      baseBranch: nextBaseBranch,
      baseTip: nextBaseTip,
      checkedAt: nowIso,
    };
    const prevMr = p.build?.mergeReadiness && typeof p.build.mergeReadiness === 'object'
      ? p.build.mergeReadiness
      : null;
    const nextMr = prevMr
      ? {
          ...prevMr,
          ...(nextBaseBranch ? { baseBranch: nextBaseBranch } : {}),
          ...(nextBaseTip ? { baseTip: nextBaseTip } : {}),
          mergeable:
            nextStatus === 'conflicted'
              ? false
              : nextStatus === 'clean' || nextStatus === 'already_merged'
                ? true
                : prevMr.mergeable,
          clean:
            nextStatus === 'conflicted'
              ? false
              : nextStatus === 'clean'
                ? Boolean(prevMr.workingTreeClean !== false && !prevMr.hasConflictMarkers)
                : prevMr.clean,
          conflictFiles: nextStatus === 'conflicted' ? nextConflicts : [],
        }
      : prevMr;
    if (isDifferent) {
      changed = true;
      updatedIds.push(p.id);
    }
    return {
      ...p,
      ...(isDifferent ? { updatedAt: nowIso } : {}),
      build: {
        ...(p.build || {}),
        mergeRot: nextMergeRot,
        ...(nextMr ? { mergeReadiness: nextMr } : {}),
      },
    };
  });
  return {
    state: {
      ...state,
      proposals: nextProposals,
    },
    updatedIds,
    updatedCount: updatedIds.length,
    changed,
  };
}

/**
 * Transitions orphaned `ready_branch` proposals (whose git branch AND worktree directory
 * are both gone from an accessible repo) to terminal `expired` status without skewing
 * Beta-Binomial `adopted` / `discarded` hit-rate calibration.
 */
export function pruneOrphanedReadyBranchesInState(state, orphanedEntries = [], options = {}) {
  if (!Array.isArray(orphanedEntries) || orphanedEntries.length === 0) {
    return {
      state,
      prunedIds: [],
      prunedCount: 0,
      adoptedIds: [],
      adoptedCount: 0,
      expiredIds: [],
      expiredCount: 0,
    };
  }
  const byId = new Map();
  for (const entry of orphanedEntries) {
    const id = typeof entry === 'string' ? entry.trim() : String(entry?.id || entry?.proposalId || '').trim();
    if (!id) continue;
    const outcome = typeof entry === 'object' && entry?.outcome === 'adopted' ? 'adopted' : 'expired';
    const reason =
      typeof entry === 'object' && typeof entry?.reason === 'string' && entry.reason.trim()
        ? entry.reason.trim().slice(0, 260)
        : outcome === 'adopted'
          ? 'Ready branch was already merged and removed locally.'
          : 'Ready branch and worktree no longer exist in repository.';
    byId.set(id, { outcome, reason });
  }
  if (byId.size === 0) {
    return {
      state,
      prunedIds: [],
      prunedCount: 0,
      adoptedIds: [],
      adoptedCount: 0,
      expiredIds: [],
      expiredCount: 0,
    };
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  let curState = state;
  const adoptedIds = [];
  const expiredIds = [];

  for (const [id, info] of byId.entries()) {
    const prop = (Array.isArray(curState?.proposals) ? curState.proposals : []).find(
      (p) => p && p.id === id && p.status === 'ready_branch',
    );
    if (!prop) continue;
    if (info.outcome === 'adopted') {
      const mergedIntoBranch = String(
        prop.build?.mergeReadiness?.baseBranch || prop.build?.baseBranch || '',
      )
        .trim()
        .replace(/^refs\/heads\//, '');
      const resolved = resolveProposalOutcome(curState, id, 'adopted', {
        reason: info.reason,
        now,
        merged: true,
        alreadyMergedExternally: true,
        mergedIntoBranch,
        mergeCommit: String(info.mergeCommit || prop.build?.mergeReadiness?.mergeCommit || '').trim(),
      });
      if (resolved.proposal) {
        const nextProps = resolved.state.proposals.map((p) =>
          p.id === id
            ? {
                ...p,
                build: {
                  ...(p.build || {}),
                  merged: true,
                  alreadyMergedExternally: true,
                  mergedAt: nowIso,
                  ...(mergedIntoBranch ? { mergedIntoBranch } : {}),
                  verifyReason: info.reason,
                  lastVerifyOutcome: 'adopted',
                  lastVerifyAt: nowIso,
                },
              }
            : p,
        );
        curState = { ...resolved.state, proposals: nextProps };
        adoptedIds.push(id);
      }
    } else {
      expiredIds.push(id);
    }
  }

  if (expiredIds.length > 0) {
    const expiredSet = new Set(expiredIds);
    const nextProposals = (Array.isArray(curState?.proposals) ? curState.proposals : []).map((p) => {
      if (!p || p.status !== 'ready_branch' || !expiredSet.has(p.id)) return p;
      return {
        ...p,
        status: 'expired',
        expiredAt: nowIso,
        expiredReason: byId.get(p.id).reason,
        updatedAt: nowIso,
      };
    });
    const nextRatings = (Array.isArray(curState?.ratings) ? curState.ratings : []).map((r) =>
      r && expiredSet.has(r.id) ? { ...r, settled: true } : r,
    );
    curState = {
      ...curState,
      proposals: nextProposals,
      ratings: nextRatings,
      stats: {
        ...curState.stats,
        expired: Number(curState.stats?.expired || 0) + expiredIds.length,
        unsettledThumbsUp: nextRatings.filter((r) => !r.settled && r.rating === 'up').length,
        unsettledThumbsDown: nextRatings.filter((r) => !r.settled && r.rating === 'down').length,
      },
    };
  }

  const prunedIds = [...adoptedIds, ...expiredIds];
  return {
    state: curState,
    prunedIds,
    prunedCount: prunedIds.length,
    adoptedIds,
    adoptedCount: adoptedIds.length,
    expiredIds,
    expiredCount: expiredIds.length,
  };
}

/** Toggles or sets `pinned` on a proposal so TTL decay will not evict it. */
export function setProposalPinned(state, proposalId, pinned, options = {}) {
  const proposals = Array.isArray(state?.proposals) ? state.proposals : [];
  const idx = proposals.findIndex((p) => p && p.id === proposalId);
  if (idx === -1) return { state, proposal: null, code: 'NOT_FOUND' };
  const prev = proposals[idx];
  if (TERMINAL_PROPOSAL_STATUSES.has(prev.status)) return { state, proposal: null, code: 'ALREADY_RESOLVED', previousStatus: prev.status };
  const updated = { ...prev, pinned: typeof pinned === 'boolean' ? pinned : !prev.pinned, updatedAt: (options.now instanceof Date ? options.now : new Date()).toISOString() };
  const nextProposals = [...proposals];
  nextProposals[idx] = updated;
  return { state: { ...state, proposals: nextProposals }, proposal: updated, code: 'OK' };
}

/** Groups tournament variant proposals into side-by-side comparison matrices. */
export function buildTournamentMatrices(proposals = []) {
  const groups = new Map();
  for (const p of Array.isArray(proposals) ? proposals : []) {
    const tid = p?.tournament?.id;
    if (!tid || p.status === 'discarded' || p.status === 'expired') continue;
    if (!groups.has(tid)) {
      groups.set(tid, {
        id: tid,
        title: recoverTruncatedTitle(p.tournament.title || p.title, p.evidence),
        variants: [],
      });
    }
    const lMs = Date.parse(p.build?.launchedAt || ''), dMs = Date.parse(p.build?.verifiedAt || p.build?.flushedAt || '');
    const latencyMs = Number.isFinite(Number(p.build?.latencyMs)) ? Number(p.build.latencyMs) : Number.isFinite(lMs) && Number.isFinite(dMs) ? Math.max(0, dMs - lMs) : null;
    groups.get(tid).variants.push({
      id: p.id, variantLabel: p.tournament.variantLabel || p.title, approach: p.tournament.approach || '', status: p.status, branch: p.build?.branch || '',
      diffLines: Number.isFinite(Number(p.build?.diffLines)) ? Number(p.build.diffLines) : null, testExitCode: p.build?.testExitCode ?? null,
      testPassRate: p.status === 'ready_branch' || p.status === 'adopted' ? 1 : p.status === 'flushed_red' ? 0 : null, latencyMs, tokensUsed: Number(p.build?.tokensUsed || 0),
    });
  }
  return Array.from(groups.values()).map((g) => ({
    ...g,
    winnerId: g.variants.filter((v) => v.status === 'ready_branch' || v.status === 'adopted').sort((a, b) => (a.diffLines ?? Infinity) - (b.diffLines ?? Infinity) || (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity))[0]?.id || null,
  }));
}

/**
 * Auto-discards invalid `proposed` Inbox proposals and watched-repo `todo`/`in_progress`
 * backlog items in ONE grouped discard block so the user can review why they were invalidated
 * and submit structured feedback (or undo via Restore).
 *
 * Never touches `building`, `queued`, `ready_branch`, or terminal proposals.
 * Does NOT immediately increment `stats.discarded` so `built_myself` feedback won't penalize
 * Beta-Binomial hit rate; increments `stats.validityDiscarded` instead.
 */
export function applyValidityDiscardBlock(state, invalidEntries = [], options = {}) {
  if (!Array.isArray(invalidEntries) || invalidEntries.length === 0) {
    return { state, block: null, discardedCount: 0 };
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const blockId =
    typeof options.blockId === 'string' && options.blockId.trim()
      ? options.blockId.trim().slice(0, 40)
      : `vblk_${crypto.randomBytes(4).toString('hex')}`;

  const deduped = new Map();
  for (const raw of invalidEntries) {
    if (!raw || typeof raw !== 'object') continue;
    const itemId = String(raw.itemId || raw.proposalId || '').trim();
    if (!itemId) continue;
    const kind = raw.kind === 'backlog' ? 'backlog' : 'proposal';
    const key = `${kind}:${itemId}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, {
        itemId,
        kind,
        category: VALID_INVALIDITY_CATEGORIES.has(raw.category) ? raw.category : 'obsolete_direction',
        reason: String(raw.reason || 'No longer valid after recent development.').replace(/\s+/g, ' ').trim().slice(0, 260),
        evidence: String(raw.evidence || '').replace(/\s+/g, ' ').trim().slice(0, 220),
        supersededBy: String(raw.supersededBy || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        repoPath: typeof raw.repoPath === 'string' ? raw.repoPath.trim() : '',
        clearBranch: Boolean(raw.clearBranch),
        forceBranchGone: Boolean(raw.forceBranchGone),
      });
    } else {
      deduped.set(key, {
        ...prev,
        category: prev.forceBranchGone ? prev.category : raw.forceBranchGone ? (VALID_INVALIDITY_CATEGORIES.has(raw.category) ? raw.category : 'branch_gone') : prev.category,
        reason: prev.forceBranchGone ? prev.reason : raw.forceBranchGone ? String(raw.reason || prev.reason).slice(0, 260) : (prev.reason || String(raw.reason || '').slice(0, 260)),
        evidence: prev.evidence || String(raw.evidence || '').slice(0, 220),
        supersededBy: prev.supersededBy || String(raw.supersededBy || '').slice(0, 120),
        repoPath: prev.repoPath || (typeof raw.repoPath === 'string' ? raw.repoPath.trim() : ''),
        clearBranch: Boolean(prev.clearBranch || raw.clearBranch),
        forceBranchGone: Boolean(prev.forceBranchGone || raw.forceBranchGone),
      });
    }
  }
  if (deduped.size === 0) {
    return { state, block: null, discardedCount: 0 };
  }

  const blockItems = [];
  const transitionedProposalIds = new Set();
  const nextStats = { ...state.stats };

  const nextProposals = (Array.isArray(state.proposals) ? state.proposals : []).map((p) => {
    if (!p || p.status !== 'proposed' || !p.id) return p;
    const entry = deduped.get(`proposal:${p.id}`);
    if (!entry) return p;
    const effectiveForceBranchGone = Boolean(entry.forceBranchGone && p.branchContext);
    if (!effectiveForceBranchGone && isWithinRestoreGrace(p, nowMs)) {
      return p;
    }
    transitionedProposalIds.add(p.id);
    nextStats.validityDiscarded = Number(nextStats.validityDiscarded || 0) + 1;
    const updated = {
      ...p,
      status: 'discarded',
      discardedBy: 'validity_scan',
      discardBlockId: blockId,
      previousStatus: 'proposed',
      resolutionReason: entry.reason,
      resolvedAt: nowIso,
      updatedAt: nowIso,
    };
    delete updated.queue;
    if (entry.clearBranch) {
      delete updated.branchContext;
    }
    blockItems.push({
      itemId: p.id,
      kind: 'proposal',
      title: String(p.title || p.id).slice(0, 140),
      repoName: String(p.repoName || '').slice(0, 80),
      repoPath: String(p.repoPath || ''),
      category: entry.category,
      reason: entry.reason,
      evidence: entry.evidence,
      supersededBy: entry.supersededBy,
      branchContext: entry.clearBranch ? '' : String(p.branchContext || ''),
      previousStatus: 'proposed',
      feedbackReasonId: null,
      feedbackNote: '',
      feedbackAt: null,
      restoredAt: null,
      countedAsNegativeDiscard: false,
    });
    return updated;
  });

  const baseBacklog = normalizeBacklogState(state.backlog);
  const nextBacklogRepos = { ...baseBacklog.repos };
  let backlogMutated = false;

  for (const entry of deduped.values()) {
    if (entry.kind !== 'backlog') continue;
    let targetRepoKey = '';
    if (entry.repoPath) {
      const resolved = path.resolve(entry.repoPath);
      if (nextBacklogRepos[resolved]) targetRepoKey = resolved;
      else if (nextBacklogRepos[entry.repoPath]) targetRepoKey = entry.repoPath;
    }
    if (!targetRepoKey) {
      for (const [k, repoEntry] of Object.entries(nextBacklogRepos)) {
        if ((repoEntry.items || []).some((it) => it && it.id === entry.itemId)) {
          targetRepoKey = k;
          break;
        }
      }
    }
    if (!targetRepoKey || !nextBacklogRepos[targetRepoKey]) continue;
    const repoEntry = nextBacklogRepos[targetRepoKey];
    const idx = repoEntry.items.findIndex((it) => it && it.id === entry.itemId);
    if (idx === -1) continue;
    const item = repoEntry.items[idx];
    if (item.status !== 'todo' && item.status !== 'in_progress') continue;
    if (isWithinRestoreGrace(item, nowMs)) continue;

    const updatedItem = {
      ...item,
      status: 'dismissed',
      dismissedBy: 'validity_scan',
      discardBlockId: blockId,
      previousStatus: item.status,
      dismissReason: entry.reason,
      updatedAt: nowIso,
    };
    const nextItems = [...repoEntry.items];
    nextItems[idx] = updatedItem;
    nextBacklogRepos[targetRepoKey] = { ...repoEntry, items: nextItems };
    backlogMutated = true;
    nextStats.validityDiscarded = Number(nextStats.validityDiscarded || 0) + 1;
    blockItems.push({
      itemId: item.id,
      kind: 'backlog',
      title: String(item.title || item.id).slice(0, 140),
      repoName: String(repoEntry.repoName || path.basename(targetRepoKey)).slice(0, 80),
      repoPath: targetRepoKey,
      category: entry.category,
      reason: entry.reason,
      evidence: entry.evidence,
      supersededBy: entry.supersededBy,
      branchContext: '',
      previousStatus: item.status,
      feedbackReasonId: null,
      feedbackNote: '',
      feedbackAt: null,
      restoredAt: null,
      countedAsNegativeDiscard: false,
    });
  }

  if (blockItems.length === 0) {
    return { state, block: null, discardedCount: 0 };
  }

  const nextRatings = (Array.isArray(state.ratings) ? state.ratings : []).map((r) =>
    transitionedProposalIds.has(r.id) ? { ...r, settled: true } : r,
  );
  nextStats.unsettledThumbsUp = nextRatings.filter((r) => !r.settled && r.rating === 'up').length;
  nextStats.unsettledThumbsDown = nextRatings.filter((r) => !r.settled && r.rating === 'down').length;

  const proposalCount = blockItems.filter((it) => it.kind === 'proposal').length;
  const backlogCount = blockItems.filter((it) => it.kind === 'backlog').length;
  const summaryParts = [];
  if (proposalCount > 0) {
    summaryParts.push(`${proposalCount} inbox ${proposalCount === 1 ? 'proposal' : 'proposals'}`);
  }
  if (backlogCount > 0) {
    summaryParts.push(`${backlogCount} backlog ${backlogCount === 1 ? 'item' : 'items'}`);
  }
  const summary =
    typeof options.summary === 'string' && options.summary.trim()
      ? options.summary.replace(/\s+/g, ' ').trim().slice(0, 260)
      : `Auto-discarded ${summaryParts.join(' and ')} no longer valid after recent development.`;

  const block = {
    id: blockId,
    createdAt: nowIso,
    trigger:
      typeof options.trigger === 'string' && options.trigger.trim()
        ? options.trigger.trim().slice(0, 40)
        : 'cadence',
    checkedProposals: Math.max(0, Math.round(Number(options.checkedProposals || 0))),
    checkedBacklogItems: Math.max(0, Math.round(Number(options.checkedBacklogItems || 0))),
    summary,
    feedbackSubmittedAt: null,
    dismissedAt: null,
    items: blockItems,
  };

  const existingBlocks = normalizeDiscardBlocks(state.discardBlocks);
  const nextBlocks = [block, ...existingBlocks].slice(0, MAX_DISCARD_BLOCKS);

  return {
    state: {
      ...state,
      proposals: nextProposals,
      backlog: backlogMutated ? { repos: nextBacklogRepos } : state.backlog,
      ratings: nextRatings,
      stats: nextStats,
      discardBlocks: nextBlocks,
    },
    block,
    discardedCount: blockItems.length,
  };
}

/**
 * Records structured developer feedback ("why wasn't this implemented?") on one, several,
 * or all pending items inside an auto-discarded validity block.
 */
export function recordDiscardBlockFeedbackInState(state, blockId, payload = {}, options = {}) {
  const blocks = normalizeDiscardBlocks(state.discardBlocks);
  const blkIdx = blocks.findIndex((b) => b.id === blockId);
  if (blkIdx === -1) {
    return { state, block: null, updatedItems: [], code: 'NOT_FOUND', error: `Discard block "${blockId}" not found.` };
  }
  const block = blocks[blkIdx];
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();

  const isInvalidNote = (rawNote) =>
    rawNote !== undefined && rawNote !== null && typeof rawNote !== 'string';

  let requests = [];
  if (payload && payload.applyToAll === true) {
    const reasonId = String(payload.reasonId || '').trim();
    if (!DISCARD_FEEDBACK_BY_ID.has(reasonId)) {
      return {
        state,
        block: null,
        updatedItems: [],
        code: 'INVALID_REASON',
        error: `Unknown feedback reason "${reasonId}". Valid options: ${DISCARD_FEEDBACK_REASONS.map((r) => r.id).join(', ')}.`,
      };
    }
    if (isInvalidNote(payload.note)) {
      return {
        state,
        block: null,
        updatedItems: [],
        code: 'INVALID_NOTE',
        error: 'Feedback note must be a string.',
      };
    }
    const note = typeof payload.note === 'string' ? payload.note : '';
    requests = block.items
      .filter((it) => !it.restoredAt && !it.feedbackAt)
      .map((it) => ({ itemId: it.itemId, reasonId, note }));
    if (requests.length === 0) {
      return {
        state,
        block,
        updatedItems: [],
        code: 'NO_PENDING_ITEMS',
        error: 'No unanswered items left in this discard block.',
      };
    }
  } else if (Array.isArray(payload?.items) && payload.items.length > 0) {
    for (const it of payload.items) {
      if (!it || typeof it !== 'object') {
        return {
          state,
          block: null,
          updatedItems: [],
          code: 'INVALID_FEEDBACK',
          error: 'Each feedback entry in items[] must be an object.',
        };
      }
      if (isInvalidNote(it.note)) {
        return {
          state,
          block: null,
          updatedItems: [],
          code: 'INVALID_NOTE',
          error: 'Feedback note must be a string.',
        };
      }
    }
    requests = payload.items.map((it) => ({
      itemId: String(it?.itemId || '').trim(),
      reasonId: String(it?.reasonId || '').trim(),
      note: typeof it?.note === 'string' ? it.note : '',
    }));
  } else if (payload && typeof payload.itemId === 'string' && payload.itemId.trim()) {
    if (isInvalidNote(payload.note)) {
      return {
        state,
        block: null,
        updatedItems: [],
        code: 'INVALID_NOTE',
        error: 'Feedback note must be a string.',
      };
    }
    requests = [
      {
        itemId: payload.itemId.trim(),
        reasonId: String(payload.reasonId || '').trim(),
        note: typeof payload.note === 'string' ? payload.note : '',
      },
    ];
  } else {
    return {
      state,
      block: null,
      updatedItems: [],
      code: 'INVALID_FEEDBACK',
      error: 'Feedback payload must provide itemId + reasonId, items[], or applyToAll: true.',
    };
  }

  for (const req of requests) {
    if (!req.itemId) {
      return { state, block: null, updatedItems: [], code: 'INVALID_FEEDBACK', error: 'Feedback itemId is required.' };
    }
    if (!DISCARD_FEEDBACK_BY_ID.has(req.reasonId)) {
      return {
        state,
        block: null,
        updatedItems: [],
        code: 'INVALID_REASON',
        error: `Unknown feedback reason "${req.reasonId}". Valid options: ${DISCARD_FEEDBACK_REASONS.map((r) => r.id).join(', ')}.`,
      };
    }
    const found = block.items.find((it) => it.itemId === req.itemId);
    if (!found) {
      return {
        state,
        block: null,
        updatedItems: [],
        code: 'ITEM_NOT_FOUND',
        error: `Item "${req.itemId}" not found in discard block "${blockId}".`,
      };
    }
    if (found.restoredAt) {
      return {
        state,
        block: null,
        updatedItems: [],
        code: 'ITEM_RESTORED',
        error: `Item "${req.itemId}" was already restored.`,
      };
    }
  }

  const nextItems = block.items.map((it) => ({ ...it }));
  const nextStats = { ...state.stats };
  const nextHistory = Array.isArray(state.history) ? [...state.history] : [];
  const prevMem = normalizeTasteMemory(state.tasteMemory, 0);
  let signalDelta = 0;
  const updatedItems = [];

  for (const req of requests) {
    const idx = nextItems.findIndex((it) => it.itemId === req.itemId);
    if (idx === -1) continue;
    const item = nextItems[idx];
    const reasonMeta = DISCARD_FEEDBACK_BY_ID.get(req.reasonId);
    const note = scrubLedgerText(req.note).replace(/\s+/g, ' ').trim().slice(0, 200);
    const wasAnswered = Boolean(item.feedbackAt);
    const prevReasonId = item.feedbackReasonId;
    const isNegativeOrSteer = reasonMeta.polarity === 'negative' || reasonMeta.polarity === 'steer';

    if (!wasAnswered) {
      nextStats.validityFeedbackSubmitted = Number(nextStats.validityFeedbackSubmitted || 0) + 1;
    }

    let countedAsNegativeDiscard = Boolean(item.countedAsNegativeDiscard);
    if (item.kind === 'proposal') {
      if (isNegativeOrSteer && !countedAsNegativeDiscard) {
        nextStats.discarded = Number(nextStats.discarded || 0) + 1;
        countedAsNegativeDiscard = true;
      } else if (!isNegativeOrSteer && countedAsNegativeDiscard) {
        nextStats.discarded = Math.max(0, Number(nextStats.discarded || 0) - 1);
        countedAsNegativeDiscard = false;
      }
    }

    const historyOutcome = isNegativeOrSteer
      ? 'discarded'
      : req.reasonId === 'built_myself'
        ? 'self_implemented'
        : 'validity_discarded';
    const historyReason = `[${reasonMeta.label}] ${note || item.reason || ''}`.trim().slice(0, 260);
    const proposalRef =
      item.kind === 'proposal'
        ? (state.proposals || []).find((p) => p && p.id === item.itemId) || null
        : null;
    const historyEntry = {
      id: item.itemId,
      kind: item.kind,
      validityItemKind: item.kind,
      discardBlockId: block.id,
      title: item.title,
      repoName: item.repoName || '',
      outcome: historyOutcome,
      feedbackReasonId: req.reasonId,
      reason: historyReason,
      pAdopt: proposalRef?.decision?.pAdopt ?? null,
      lane: proposalRef?.decision?.lane ?? null,
      reviewTax: proposalRef?.decision?.reviewTax ?? null,
      rating: proposalRef?.rating || null,
      at: nowIso,
    };
    const existingHistIdx = nextHistory.findIndex(
      (h) => h && h.discardBlockId === block.id && h.id === item.itemId,
    );
    if (existingHistIdx !== -1) {
      nextHistory[existingHistIdx] = historyEntry;
    } else {
      nextHistory.push(historyEntry);
    }

    if (!wasAnswered || prevReasonId !== req.reasonId) {
      signalDelta += 1;
    }

    const updatedItem = {
      ...item,
      feedbackReasonId: req.reasonId,
      feedbackNote: note,
      feedbackAt: nowIso,
      countedAsNegativeDiscard,
    };
    nextItems[idx] = updatedItem;
    updatedItems.push(updatedItem);
  }

  const allDone = nextItems.every((it) => Boolean(it.restoredAt) || Boolean(it.feedbackAt));
  const nextBlock = {
    ...block,
    items: nextItems,
    feedbackSubmittedAt: allDone ? nowIso : block.feedbackSubmittedAt,
  };
  const nextBlocks = [...blocks];
  nextBlocks[blkIdx] = nextBlock;

  const nextTasteMemory =
    signalDelta > 0 ? { ...prevMem, signalCounter: prevMem.signalCounter + signalDelta } : prevMem;

  return {
    state: {
      ...state,
      discardBlocks: nextBlocks,
      stats: nextStats,
      history: nextHistory.slice(-100),
      tasteMemory: nextTasteMemory,
      lastIdeatorContextHash: '',
    },
    block: nextBlock,
    updatedItems,
    code: 'OK',
  };
}

/**
 * Restores an auto-discarded proposal or backlog item from a validity discard block,
 * granting a 24h restore grace period and cleanly reversing any negative discard stat.
 */
export function restoreDiscardBlockItemInState(state, blockId, itemId, options = {}) {
  const blocks = normalizeDiscardBlocks(state.discardBlocks);
  const blkIdx = blocks.findIndex((b) => b.id === blockId);
  if (blkIdx === -1) {
    return { state, block: null, item: null, code: 'NOT_FOUND', error: `Discard block "${blockId}" not found.` };
  }
  const block = blocks[blkIdx];
  const itemIdx = block.items.findIndex((it) => it.itemId === itemId);
  if (itemIdx === -1) {
    return {
      state,
      block,
      item: null,
      code: 'ITEM_NOT_FOUND',
      error: `Item "${itemId}" not found in discard block "${blockId}".`,
    };
  }
  const item = block.items[itemIdx];
  if (item.restoredAt) {
    return {
      state,
      block,
      item,
      code: 'ALREADY_RESTORED',
      error: `Item "${itemId}" was already restored.`,
    };
  }

  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const nextStats = { ...state.stats };
  let nextProposals = state.proposals;
  let nextBacklog = state.backlog;
  let restoredProposal = null;
  let restoredBacklogItem = null;

  if (item.kind === 'proposal') {
    const pIdx = (state.proposals || []).findIndex((p) => p && p.id === item.itemId);
    if (pIdx === -1) {
      return {
        state,
        block,
        item,
        code: 'PROPOSAL_NOT_FOUND',
        error: `Proposal "${item.itemId}" no longer exists in ledger.`,
      };
    }
    const prev = state.proposals[pIdx];
    if (prev.status !== 'discarded' || prev.discardedBy !== 'validity_scan') {
      return {
        state,
        block,
        item,
        code: 'NOT_RESTORABLE',
        previousStatus: prev.status,
        error: `Proposal "${item.itemId}" cannot be restored (status: ${prev.status}).`,
      };
    }
    const updated = {
      ...prev,
      status: 'proposed',
      restoredAt: nowIso,
      updatedAt: nowIso,
    };
    delete updated.discardedBy;
    delete updated.discardBlockId;
    delete updated.resolutionReason;
    delete updated.resolvedAt;
    delete updated.previousStatus;
    const cleaned = clearStaleProposalAuthError(updated);
    nextProposals = [...state.proposals];
    nextProposals[pIdx] = cleaned;
    restoredProposal = cleaned;
    if (item.countedAsNegativeDiscard) {
      nextStats.discarded = Math.max(0, Number(nextStats.discarded || 0) - 1);
    }
  } else {
    const baseBacklog = normalizeBacklogState(state.backlog);
    const nextRepos = { ...baseBacklog.repos };
    let targetRepoKey = '';
    if (item.repoPath) {
      const resolved = path.resolve(item.repoPath);
      if (nextRepos[resolved]) targetRepoKey = resolved;
      else if (nextRepos[item.repoPath]) targetRepoKey = item.repoPath;
    }
    if (!targetRepoKey) {
      for (const [k, repoEntry] of Object.entries(nextRepos)) {
        if ((repoEntry.items || []).some((it) => it && it.id === item.itemId)) {
          targetRepoKey = k;
          break;
        }
      }
    }
    if (!targetRepoKey || !nextRepos[targetRepoKey]) {
      return {
        state,
        block,
        item,
        code: 'BACKLOG_NOT_FOUND',
        error: `Backlog repository for item "${item.itemId}" not found.`,
      };
    }
    const repoEntry = nextRepos[targetRepoKey];
    const bIdx = repoEntry.items.findIndex((it) => it && it.id === item.itemId);
    if (bIdx === -1) {
      return {
        state,
        block,
        item,
        code: 'BACKLOG_NOT_FOUND',
        error: `Backlog item "${item.itemId}" not found.`,
      };
    }
    const prevItem = repoEntry.items[bIdx];
    const restoredStatus =
      item.previousStatus === 'in_progress' || prevItem.previousStatus === 'in_progress'
        ? 'in_progress'
        : 'todo';
    const updatedItem = {
      ...prevItem,
      status: restoredStatus,
      restoredAt: nowIso,
      updatedAt: nowIso,
    };
    delete updatedItem.dismissedBy;
    delete updatedItem.discardBlockId;
    delete updatedItem.dismissReason;
    delete updatedItem.previousStatus;
    const nextRepoItems = [...repoEntry.items];
    nextRepoItems[bIdx] = updatedItem;
    nextRepos[targetRepoKey] = { ...repoEntry, items: nextRepoItems };
    nextBacklog = { repos: nextRepos };
    restoredBacklogItem = updatedItem;
  }

  const hadFeedback = Boolean(item.feedbackAt);
  if (hadFeedback) {
    nextStats.validityFeedbackSubmitted = Math.max(
      0,
      Number(nextStats.validityFeedbackSubmitted || 0) - 1,
    );
  }
  const prevHistory = Array.isArray(state.history) ? state.history : [];
  const nextHistory = prevHistory.filter(
    (h) => !(h && h.id === item.itemId && h.discardBlockId === block.id),
  );
  const historyChanged = nextHistory.length !== prevHistory.length;

  const nextItems = block.items.map((it, idx) =>
    idx === itemIdx
      ? {
          ...it,
          restoredAt: nowIso,
          feedbackReasonId: null,
          feedbackNote: '',
          feedbackAt: null,
          countedAsNegativeDiscard: false,
        }
      : { ...it },
  );
  const allDone = nextItems.every((it) => Boolean(it.restoredAt) || Boolean(it.feedbackAt));
  const nextBlock = {
    ...block,
    items: nextItems,
    feedbackSubmittedAt: allDone ? block.feedbackSubmittedAt || nowIso : block.feedbackSubmittedAt,
  };
  const nextBlocks = [...blocks];
  nextBlocks[blkIdx] = nextBlock;

  return {
    state: {
      ...state,
      proposals: nextProposals,
      backlog: nextBacklog,
      stats: nextStats,
      history: nextHistory,
      discardBlocks: nextBlocks,
      ...(hadFeedback || historyChanged ? { lastIdeatorContextHash: '' } : {}),
    },
    block: nextBlock,
    item: nextItems[itemIdx],
    restoredProposal,
    restoredBacklogItem,
    code: 'OK',
  };
}

/**
 * Dismisses a validity discard block from the active Inbox view without deleting ledger history.
 */
export function dismissDiscardBlockInState(state, blockId, options = {}) {
  const blocks = normalizeDiscardBlocks(state.discardBlocks);
  const blkIdx = blocks.findIndex((b) => b.id === blockId);
  if (blkIdx === -1) {
    return { state, block: null, code: 'NOT_FOUND', error: `Discard block "${blockId}" not found.` };
  }
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const nextBlock = {
    ...blocks[blkIdx],
    dismissedAt: blocks[blkIdx].dismissedAt || nowIso,
  };
  const nextBlocks = [...blocks];
  nextBlocks[blkIdx] = nextBlock;
  return {
    state: {
      ...state,
      discardBlocks: nextBlocks,
    },
    block: nextBlock,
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
          ideaSize: normalizeIdeaSize(prev.ideaSize) || inferIdeaSize(prev),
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

function getRepoBacklogEntry(state, repoPath, repoName = '') {
  const norm = normalizeBacklogState(state.backlog);
  const abs = path.resolve(String(repoPath || '').trim());
  const existing = norm.repos[abs];
  if (existing) return { backlog: norm, repoPath: abs, entry: existing };
  const fresh = {
    repoPath: abs,
    repoName: repoName || path.basename(abs),
    lastSyncedAt: null,
    lastAttemptAt: null,
    sourceHash: '',
    lastStatus: 'idle',
    lastError: '',
    items: [],
  };
  return { backlog: norm, repoPath: abs, entry: fresh };
}

/**
 * Adds a manual (pinned by default) item to a repository's dependency register.
 */
export function addBacklogItemInState(state, repoPath, repoName, input = {}, options = {}) {
  if (!input || typeof input !== 'object' || typeof input.title !== 'string') {
    return { state, item: null, code: 'INVALID_ITEM', error: 'Backlog item title must be a string.' };
  }
  const title = input.title.replace(/\s+/g, ' ').trim().slice(0, 140);
  if (title.length < 4) {
    return { state, item: null, code: 'INVALID_ITEM', error: 'Backlog item title must be at least 4 characters.' };
  }
  if (input.summary !== undefined && typeof input.summary !== 'string') {
    return { state, item: null, code: 'INVALID_ITEM', error: 'summary must be a string.' };
  }
  if (input.technicalNotes !== undefined && typeof input.technicalNotes !== 'string') {
    return { state, item: null, code: 'INVALID_ITEM', error: 'technicalNotes must be a string.' };
  }
  if (
    input.dependsOn !== undefined &&
    (!Array.isArray(input.dependsOn) || !input.dependsOn.every((d) => typeof d === 'string'))
  ) {
    return { state, item: null, code: 'INVALID_ITEM', error: 'dependsOn must be an array of item keys or IDs.' };
  }
  if (input.priority !== undefined && ![1, 2, 3].includes(Number(input.priority))) {
    return { state, item: null, code: 'INVALID_ITEM', error: 'priority must be 1, 2, or 3.' };
  }
  if (input.status !== undefined && !VALID_BACKLOG_STATUSES.has(input.status)) {
    return { state, item: null, code: 'INVALID_ITEM', error: 'status must be todo, in_progress, done, or dismissed.' };
  }

  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const maxItems = Math.max(4, Math.min(32, Number(options.maxItemsPerRepo ?? 18)));
  const { backlog, repoPath: abs, entry } = getRepoBacklogEntry(state, repoPath, repoName);

  const item = normalizeBacklogItem(
    {
      ...input,
      title,
      pinned: input.pinned !== false,
      source: input.source === 'doc' ? 'doc' : 'manual',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    abs,
    nowIso,
  );
  const existingIdx = entry.items.findIndex(
    (i) => i.id === item.id || i.key === item.key || i.title.toLowerCase() === item.title.toLowerCase(),
  );
  if (existingIdx === -1) {
    const pinnedCount = entry.items.filter((i) => i.pinned).length;
    if (pinnedCount >= maxItems) {
      return {
        state,
        item: null,
        code: 'SLOTS_FULL',
        error: `All ${maxItems} backlog slots for ${entry.repoName} are pinned. Remove or unpin an item first.`,
      };
    }
  }
  let nextItems;
  if (existingIdx >= 0) {
    nextItems = [...entry.items];
    nextItems[existingIdx] = {
      ...nextItems[existingIdx],
      ...item,
      id: nextItems[existingIdx].id,
      createdAt: nextItems[existingIdx].createdAt,
      updatedAt: nowIso,
    };
  } else {
    nextItems = [item, ...entry.items];
    if (nextItems.length > maxItems) {
      const pinnedList = nextItems.filter((i) => i.pinned);
      const unpinnedList = nextItems.filter((i) => !i.pinned);
      nextItems = [...pinnedList, ...unpinnedList].slice(0, maxItems);
    }
  }

  const nextEntry = { ...entry, items: nextItems };
  return {
    state: {
      ...state,
      backlog: { repos: { ...backlog.repos, [abs]: nextEntry } },
      lastIdeatorContextHash: '',
    },
    item: existingIdx >= 0 ? nextItems[existingIdx] : item,
    updated: existingIdx >= 0,
    code: 'OK',
  };
}

/**
 * Updates an existing backlog item (status, priority, dependencies, title, summary, or pinned).
 */
export function updateBacklogItemInState(state, repoPath, itemId, patch = {}, options = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { state, item: null, code: 'INVALID_ITEM', error: 'Update payload must be a JSON object.' };
  }
  const { backlog, repoPath: abs, entry } = getRepoBacklogEntry(state, repoPath);
  const idx = entry.items.findIndex((i) => i.id === itemId || i.key === itemId);
  if (idx === -1) return { state, item: null, code: 'NOT_FOUND', error: `Backlog item "${itemId}" not found.` };

  const prev = entry.items[idx];
  if (patch.status !== undefined && !VALID_BACKLOG_STATUSES.has(patch.status)) {
    return { state, item: null, code: 'INVALID_ITEM', error: 'status must be todo, in_progress, done, or dismissed.' };
  }
  if (patch.priority !== undefined && ![1, 2, 3].includes(Number(patch.priority))) {
    return { state, item: null, code: 'INVALID_ITEM', error: 'priority must be 1, 2, or 3.' };
  }
  if (patch.title !== undefined) {
    if (typeof patch.title !== 'string' || patch.title.trim().length < 4) {
      return { state, item: null, code: 'INVALID_ITEM', error: 'title must be a string of at least 4 characters.' };
    }
  }
  if (patch.summary !== undefined && typeof patch.summary !== 'string') {
    return { state, item: null, code: 'INVALID_ITEM', error: 'summary must be a string.' };
  }
  if (patch.technicalNotes !== undefined && typeof patch.technicalNotes !== 'string') {
    return { state, item: null, code: 'INVALID_ITEM', error: 'technicalNotes must be a string.' };
  }
  if (patch.pinned !== undefined && typeof patch.pinned !== 'boolean') {
    return { state, item: null, code: 'INVALID_ITEM', error: 'pinned must be a boolean.' };
  }
  if (patch.dependsOn !== undefined) {
    if (!Array.isArray(patch.dependsOn) || !patch.dependsOn.every((d) => typeof d === 'string')) {
      return { state, item: null, code: 'INVALID_ITEM', error: 'dependsOn must be an array of item keys or IDs.' };
    }
    const selfRefs = new Set([prev.id.toLowerCase(), prev.key.toLowerCase()]);
    if (patch.dependsOn.some((d) => selfRefs.has(d.trim().toLowerCase()))) {
      return { state, item: null, code: 'INVALID_ITEM', error: 'A backlog item cannot depend on itself.' };
    }
  }

  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const userEditedContent =
    patch.title !== undefined ||
    patch.summary !== undefined ||
    patch.technicalNotes !== undefined ||
    patch.dependsOn !== undefined;
  const updated = normalizeBacklogItem(
    {
      ...prev,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.technicalNotes !== undefined ? { technicalNotes: patch.technicalNotes } : {}),
      ...(patch.dependsOn !== undefined ? { dependsOn: patch.dependsOn } : {}),
      ...(patch.priority !== undefined ? { priority: Number(patch.priority) } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      pinned: patch.pinned !== undefined ? patch.pinned : userEditedContent ? true : prev.pinned,
      id: prev.id,
      key: prev.key,
      createdAt: prev.createdAt,
      updatedAt: nowIso,
    },
    abs,
    nowIso,
  );
  const nextItems = [...entry.items];
  nextItems[idx] = updated;
  return {
    state: {
      ...state,
      backlog: { repos: { ...backlog.repos, [abs]: { ...entry, items: nextItems } } },
      lastIdeatorContextHash: '',
    },
    item: updated,
    code: 'OK',
  };
}

/**
 * Removes a backlog item and strips references to it from sibling items' dependsOn arrays.
 */
export function removeBacklogItemInState(state, repoPath, itemId) {
  const { backlog, repoPath: abs, entry } = getRepoBacklogEntry(state, repoPath);
  const target = entry.items.find((i) => i.id === itemId || i.key === itemId);
  if (!target) return { state, removed: null, code: 'NOT_FOUND', error: `Backlog item "${itemId}" not found.` };
  const removedRefs = new Set([target.id.toLowerCase(), target.key.toLowerCase()]);
  const nextItems = entry.items
    .filter((i) => i.id !== target.id)
    .map((i) => ({
      ...i,
      dependsOn: (i.dependsOn || []).filter((d) => !removedRefs.has(String(d).toLowerCase())),
    }));
  return {
    state: {
      ...state,
      backlog: { repos: { ...backlog.repos, [abs]: { ...entry, items: nextItems } } },
      lastIdeatorContextHash: '',
    },
    removed: target,
    code: 'OK',
  };
}

/**
 * Merges doc-extracted backlog items into a repo's dependency register.
 * Always preserves user-pinned / manual items verbatim AND keeps any user-set
 * `done`, `dismissed`, or `in_progress` statuses on previously synced doc items.
 */
export function applySyncedBacklogItems(state, repoPath, repoName, rawItems = [], options = {}) {
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const maxItems = Math.max(4, Math.min(32, Number(options.maxItemsPerRepo ?? 18)));
  const { backlog, repoPath: abs, entry } = getRepoBacklogEntry(state, repoPath, repoName);

  const pinnedItems = entry.items.filter((i) => i.pinned || i.source === 'manual');
  const prevByKey = new Map();
  const prevByTitle = new Map();
  for (const prev of entry.items) {
    if (prev.key) prevByKey.set(prev.key.toLowerCase(), prev);
    prevByTitle.set(prev.title.toLowerCase(), prev);
  }

  const seenKeys = new Set(pinnedItems.map((i) => i.key.toLowerCase()));
  const seenTitles = new Set(pinnedItems.map((i) => i.title.toLowerCase()));
  const slotsLeft = Math.max(0, maxItems - pinnedItems.length);
  const syncedDocItems = [];

  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    if (syncedDocItems.length >= slotsLeft) break;
    const itemSource =
      raw && (raw.source === 'ast' || raw.source === 'review') ? raw.source : 'doc';
    const candidate = normalizeBacklogItem({ ...raw, source: itemSource, pinned: false }, abs, nowIso);
    if (!candidate) continue;
    const kLower = candidate.key.toLowerCase();
    const tLower = candidate.title.toLowerCase();
    if (seenKeys.has(kLower) || seenTitles.has(tLower)) continue;
    seenKeys.add(kLower);
    seenTitles.add(tLower);

    const prev = prevByKey.get(kLower) || prevByTitle.get(tLower);
    const preservedStatus =
      prev && (prev.status === 'done' || prev.status === 'dismissed' || prev.status === 'in_progress')
        ? prev.status
        : candidate.status;
    syncedDocItems.push({
      ...candidate,
      id: prev?.id || candidate.id,
      status: preservedStatus,
      createdAt: prev?.createdAt || nowIso,
      updatedAt: nowIso,
    });
  }

  // Also retain any user-marked done/dismissed doc items not in the fresh extraction so downstream deps stay satisfied
  const retainedDone = [];
  for (const prev of entry.items) {
    if (prev.pinned || prev.source === 'manual') continue;
    if (prev.status !== 'done' && prev.status !== 'dismissed') continue;
    const kLower = prev.key.toLowerCase();
    if (seenKeys.has(kLower) || seenTitles.has(prev.title.toLowerCase())) continue;
    if (pinnedItems.length + syncedDocItems.length + retainedDone.length >= maxItems) break;
    seenKeys.add(kLower);
    retainedDone.push(prev);
  }

  const nextEntry = {
    ...entry,
    repoName: repoName || entry.repoName,
    lastSyncedAt: options.status === 'ok' || !options.status ? nowIso : entry.lastSyncedAt,
    lastAttemptAt: nowIso,
    sourceHash: typeof options.sourceHash === 'string' ? options.sourceHash : entry.sourceHash,
    lastStatus: options.status || 'ok',
    lastError: options.error || '',
    ambientSummary:
      options.ambientSummary && typeof options.ambientSummary === 'object'
        ? options.ambientSummary
        : entry.ambientSummary || null,
    items: [...pinnedItems, ...syncedDocItems, ...retainedDone].slice(0, maxItems),
  };

  return {
    state: {
      ...state,
      backlog: { repos: { ...backlog.repos, [abs]: nextEntry } },
    },
    entry: nextEntry,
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
  const atIso =
    detail.now instanceof Date && Number.isFinite(detail.now.getTime())
      ? detail.now.toISOString()
      : new Date().toISOString();
  const nextProposals = [...state.proposals];
  const updated = {
    ...prev,
    status: outcome,
    resolutionReason: detail.reason || '',
    resolvedAt: atIso,
    updatedAt: atIso,
  };
  delete updated.queue;
  nextProposals[idx] = updated;

  const stats = { ...state.stats };
  const dailyUsage = { ...state.dailyUsage };
  if (outcome === 'adopted') {
    stats.adopted += 1;
    if (detail.autoMerged) {
      stats.autoMerged = Number(stats.autoMerged || 0) + 1;
    }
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

  const historyReason = String(detail.reason || prev.build?.verifyReason || '').trim();
  const historyMergedInto = String(
    detail.mergedIntoBranch ||
      prev.build?.mergedIntoBranch ||
      prev.build?.autoMergedInto ||
      prev.build?.mergeReadiness?.mergedIntoBranch ||
      prev.build?.mergeReadiness?.baseBranch ||
      '',
  )
    .trim()
    .replace(/^refs\/heads\//, '');
  const historyMergeCommit = String(
    detail.mergeCommit ||
      prev.build?.mergeCommit ||
      prev.build?.autoMergedCommit ||
      prev.build?.mergeReadiness?.mergeCommit ||
      '',
  ).trim();
  const historyAutoMerged = Boolean(detail.autoMerged || prev.build?.autoMerged);
  const historyAlreadyMergedExternally = Boolean(
    detail.alreadyMergedExternally || prev.build?.alreadyMergedExternally,
  );
  const historyMerged = Boolean(
    detail.merged ||
      historyAutoMerged ||
      historyAlreadyMergedExternally ||
      prev.build?.merged ||
      prev.build?.mergeReadiness?.merged ||
      prev.build?.mergeReadiness?.alreadyMerged,
  );
  const rawDiffLines = detail.diffLines ?? prev.build?.diffLines;
  const historyDiffLines =
    typeof rawDiffLines === 'number' && Number.isFinite(rawDiffLines) ? rawDiffLines : null;
  const historyIdeaSize = normalizeIdeaSize(prev.ideaSize) || inferIdeaSize(prev) || '';

  const history = [
    ...state.history,
    {
      id: prev.id,
      title: prev.title,
      repoName: prev.repoName || '',
      ...(prev.repoPath || prev.build?.repoRoot ? { repoPath: prev.repoPath || prev.build?.repoRoot } : {}),
      ...(historyIdeaSize ? { ideaSize: historyIdeaSize } : {}),
      outcome,
      reason: historyReason,
      pAdopt: prev.decision?.pAdopt ?? null,
      lane: prev.decision?.lane ?? null,
      reviewTax: prev.decision?.reviewTax ?? null,
      rating: prev.rating || null,
      ...(prev.build?.branch ? { branch: prev.build.branch } : {}),
      ...(prev.build?.baseBranch ? { baseBranch: prev.build.baseBranch } : {}),
      ...(historyMerged ? { merged: true } : {}),
      ...(historyAutoMerged ? { autoMerged: true } : {}),
      ...(historyAlreadyMergedExternally ? { alreadyMergedExternally: true } : {}),
      ...(historyMergedInto ? { mergedIntoBranch: historyMergedInto } : {}),
      ...(historyMergeCommit ? { mergeCommit: historyMergeCommit } : {}),
      ...(historyDiffLines !== null ? { diffLines: historyDiffLines } : {}),
      ...(Number.isFinite(tokenEstimate) && tokenEstimate > 0 ? { tokensUsed: Math.round(tokenEstimate) } : {}),
      at: atIso,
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
  const normalizedBlocksForFeedback = normalizeDiscardBlocks(state.discardBlocks);
  const restoredBlockItemKeys = new Set();
  for (const blk of normalizedBlocksForFeedback) {
    for (const item of blk.items) {
      if (item.restoredAt) {
        restoredBlockItemKeys.add(`${blk.id}:${item.itemId}`);
      }
    }
  }
  const recentDiscardReasons = (Array.isArray(state.history) ? state.history : [])
    .filter((h) => {
      if (!h || (h.outcome !== 'discarded' && h.outcome !== 'flushed_red')) return false;
      if (h.discardBlockId && restoredBlockItemKeys.has(`${h.discardBlockId}:${h.id}`)) return false;
      return true;
    })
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
      ideaSize: normalizeIdeaSize(r.ideaSize) || '',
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
      ideaSize: normalizeIdeaSize(r.ideaSize) || '',
      note: r.note || '',
    }));
  const anglePreferences = {};
  const sizePreferences = {};
  for (const r of ratings) {
    const key = r.angle || 'other';
    if (!anglePreferences[key]) anglePreferences[key] = { up: 0, down: 0 };
    if (r.rating === 'up') anglePreferences[key].up += 1;
    else if (r.rating === 'down') anglePreferences[key].down += 1;
    const sizeKey = normalizeIdeaSize(r.ideaSize);
    if (sizeKey) {
      if (!sizePreferences[sizeKey]) sizePreferences[sizeKey] = { up: 0, down: 0 };
      if (r.rating === 'up') sizePreferences[sizeKey].up += 1;
      else if (r.rating === 'down') sizePreferences[sizeKey].down += 1;
    }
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
  const validityFeedback = [];
  for (const blk of normalizedBlocksForFeedback) {
    for (const item of blk.items) {
      if (!item.feedbackAt || !item.feedbackReasonId || item.restoredAt) continue;
      const reasonMeta = DISCARD_FEEDBACK_BY_ID.get(item.feedbackReasonId);
      if (!reasonMeta) continue;
      validityFeedback.push({
        blockId: blk.id,
        itemId: item.itemId,
        title: item.title,
        repoName: item.repoName || '',
        kind: item.kind,
        invalidityCategory: item.category,
        invalidityReason: item.reason,
        feedbackReasonId: item.feedbackReasonId,
        feedbackLabel: reasonMeta.label,
        polarity: reasonMeta.polarity,
        note: item.feedbackNote || '',
        feedbackAt: item.feedbackAt,
      });
    }
  }
  validityFeedback.sort((a, b) => Date.parse(b.feedbackAt || '') - Date.parse(a.feedbackAt || ''));
  const recentValidityFeedback = validityFeedback.slice(0, 12);
  const seenDiscardTitles = new Set(recentDiscardReasons.map((d) => `${d.title}|${d.reason}`));
  const mergedDiscardReasons = [...recentDiscardReasons];
  for (const vf of recentValidityFeedback) {
    if (vf.polarity !== 'negative' && vf.polarity !== 'steer') continue;
    const reasonText = `[${vf.feedbackLabel}] ${vf.note || vf.invalidityReason || ''}`.trim();
    const key = `${vf.title}|${reasonText}`;
    if (seenDiscardTitles.has(key)) continue;
    seenDiscardTitles.add(key);
    mergedDiscardReasons.push({ title: vf.title, reason: reasonText });
    if (mergedDiscardReasons.length >= 8) break;
  }
  return {
    adopted: state.stats.adopted,
    discarded: state.stats.discarded + state.stats.flushedRed,
    thumbsUp: Number(state.stats.thumbsUp || 0),
    thumbsDown: Number(state.stats.thumbsDown || 0),
    recentDiscardReasons: mergedDiscardReasons,
    validityFeedback: recentValidityFeedback,
    recentUpvoted,
    recentDownvoted,
    anglePreferences,
    sizePreferences,
    preferences,
    tasteRules,
    signalCounter: mem.signalCounter,
  };
}

export function buildViewPayload(state, config, env = process.env, options = {}) {
  const nowForView = options.now instanceof Date ? options.now : new Date();
  const budget = getBudgetSnapshot(state, config, {
    inFlightTokensApprox:
      options.agyInFlightTokensApprox ??
      options.inFlightTokensApprox ??
      options.ambient?.inFlightAgyTokensApprox ??
      options.ambient?.inFlightTokensApprox ??
      0,
    agyInFlightTokensApprox:
      options.agyInFlightTokensApprox ??
      options.inFlightTokensApprox ??
      options.ambient?.inFlightAgyTokensApprox ??
      options.ambient?.inFlightTokensApprox ??
      0,
    decisionInFlightTokensApprox:
      options.decisionInFlightTokensApprox ??
      options.ambient?.inFlightDecisionTokensApprox ??
      0,
    now: nowForView,
  });
  const prior = computeEmpiricalPrior(state.stats, config.calibration);
  const auth = resolveDecisionsAuth(config.decisions || {}, env, options);
  const preferences = normalizePreferences(config.preferences || {});
  const sessionIndex = buildSessionLookupIndex(state.sessions || []);
  const HARVESTED_UI_SOURCES = new Set(['assistant_next_step', 'assistant_offer', 'conversation']);
  const sanitizeLegacyNoteFiles = (note) => {
    const m = note.match(/^(Harvested from session [a-f0-9]+ touching )([\s\S]*?)((?:;\s*verify with [\s\S]*)?\.?)$/i);
    if (!m) return note;
    const kept = m[2]
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s && !isEphemeralRepoFile(s));
    if (kept.length === 0) {
      return `${m[1].replace(/\s+touching\s*$/i, '')}${m[3] || '.'}`;
    }
    return `${m[1]}${kept.join(', ')}${m[3]}`;
  };
  const sanitizeProposalForView = (p) => {
    if (!p || typeof p !== 'object') return p;
    const rawNotes = String(p.technicalNotes || p.implementationSketch || '').trim();
    const technicalNotesQuality = !rawNotes
      ? 'missing'
      : hasSubstantiveTechnicalNotes(rawNotes)
        ? 'substantive'
        : 'legacy';
    const resolvedTitle = recoverTruncatedTitle(p.title, p.evidence);
    const isHarvestedSource = !p.sourceKind || HARVESTED_UI_SOURCES.has(p.sourceKind);
    const nonBuildable = Boolean(isHarvestedSource && isNonBuildableUiShortcut(resolvedTitle));
    const cleanedFiles = Array.isArray(p.files)
      ? Array.from(new Set(p.files.map((f) => normalizeRepoFilePath(f, p.repoPath || '')).filter(Boolean))).slice(0, 8)
      : p.files;
    const cleanedTechNotes =
      technicalNotesQuality === 'legacy' && p.technicalNotes
        ? sanitizeLegacyNoteFiles(p.technicalNotes)
        : p.technicalNotes;
    const proposedAt =
      parseValidIsoTimestamp(p.proposedAt) ||
      parseValidIsoTimestamp(p.createdAt) ||
      null;
    const ttlHours =
      p.status === 'stale'
        ? Math.max(0, Number(config.harvester?.staleTtlHours ?? 24))
        : Math.max(0, Number(config.harvester?.proposalTtlHours ?? 48));
    const anchorMs = resolveProposalExpiryAnchorMs({ ...p, proposedAt }, nowForView.getTime());
    const ttlExpiresAt =
      (p.status === 'proposed' || p.status === 'stale') && !p.pinned && ttlHours > 0 && Number.isFinite(anchorMs)
        ? new Date(anchorMs + ttlHours * 3600_000).toISOString()
        : null;
    const freshnessMeta =
      p.status === 'proposed'
        ? computeProposalFreshness({ ...p, proposedAt }, config, nowForView)
        : null;
    const provenance = resolveProposalProvenance(p, sessionIndex);
    if (options.healSessionLabels !== false && Array.isArray(provenance.sessions)) {
      for (const s of provenance.sessions) {
        if (s.hasFullId && (!s.label || /(?:\.{3}|…)\s*$/.test(s.label))) {
          const healed = lookupTranscriptSessionLabel(s.id, { env, brainDirs: options.brainDirs });
          if (healed) {
            s.label = pickBetterSessionLabel(s.label, healed);
          }
        }
      }
    }
    const enrichedSessionIds =
      provenance.sessions.length > 0
        ? Array.from(new Set(provenance.sessions.map((s) => s.shortId))).slice(0, 6)
        : undefined;
    const primaryResolvedSession =
      provenance.sessions.find((s) => s.hasFullId) || provenance.sessions[0] || null;
    const next = {
      ...p,
      ...(resolvedTitle && resolvedTitle !== p.title ? { title: resolvedTitle } : {}),
      ...(p.status === 'queued' && p.queue?.forNextDay && !budget.tokenLimitReached
        ? { queue: { ...p.queue, forNextDay: false } }
        : {}),
      pinned: Boolean(p.pinned),
      ...(ttlExpiresAt ? { ttlExpiresAt } : {}),
      ...(freshnessMeta
        ? {
            freshness: freshnessMeta.freshness,
            freshnessState: freshnessMeta.freshnessState,
            ageHours: freshnessMeta.ageHours,
            unverifiedHours: freshnessMeta.unverifiedHours,
            ...(freshnessMeta.lastValidatedAt ? { lastValidatedAt: freshnessMeta.lastValidatedAt } : {}),
            ...(freshnessMeta.validationCount > 0 ? { validationCount: freshnessMeta.validationCount } : {}),
          }
        : {}),
      proposedAt,
      provenance,
      linkedSessions: provenance.sessions,
      ...(primaryResolvedSession ? { conversationId: primaryResolvedSession.id } : {}),
      ...(enrichedSessionIds ? { linkedSessionIds: enrichedSessionIds } : {}),
      ...(Array.isArray(p.files) ? { files: cleanedFiles } : {}),
      ...(cleanedTechNotes !== p.technicalNotes ? { technicalNotes: cleanedTechNotes } : {}),
      technicalNotesQuality,
      ...(nonBuildable
        ? {
            nonBuildable: true,
            nonBuildableReason:
              'Non-buildable UI link or manual action (not a code task); discard to clear.',
          }
        : {}),
    };
    if (next.targetedTestCommand && !isSafeTargetedTestCommand(next.targetedTestCommand)) {
      next.targetedTestCommand = '';
    }
    return next;
  };
  const safeStateProposals = (Array.isArray(state?.proposals) ? state.proposals : []).filter(
    (p) => p && typeof p === 'object',
  );
  const rawActiveProposals = safeStateProposals.filter((p) => {
    if (!['proposed', 'queued', 'building', 'ready_branch'].includes(p.status)) return false;
    if (p.status === 'proposed' && isRepoIgnored(p, preferences.ignoreRepos)) return false;
    return true;
  });
  const orderedQueue = getOrderedBuildQueue(rawActiveProposals);
  const queuePosById = new Map(orderedQueue.map((p, i) => [p.id, i + 1]));
  const activeRank = (p) => {
    if (p.status === 'ready_branch') return 4;
    if (p.status === 'building') return 3;
    if (p.status === 'queued') return 2;
    return 1;
  };
  const activeProposals = [...rawActiveProposals]
    .sort((a, b) => {
      const rDiff = activeRank(b) - activeRank(a);
      if (rDiff !== 0) return rDiff;
      if (a.status === 'queued' && b.status === 'queued') {
        return (queuePosById.get(a.id) || 0) - (queuePosById.get(b.id) || 0);
      }
      if (a.status === 'proposed' && b.status === 'proposed') {
        const rankOf = (p) => {
          const base =
            (p.gate?.effectivePAdopt ?? p.decision?.pAdopt ?? 0) +
            (p.rating === 'up' ? 0.08 : p.rating === 'down' ? -0.15 : 0);
          const f = computeProposalFreshness(p, config, nowForView).freshness;
          return base * (0.85 + 0.15 * f);
        };
        const sDiff = rankOf(b) - rankOf(a);
        if (Math.abs(sDiff) > 1e-6) return sDiff;
      }
      return 0;
    })
    .map((p) =>
      sanitizeProposalForView(
        p.status === 'queued' ? { ...p, queuePosition: queuePosById.get(p.id) || 1 } : p,
      ),
    );
  const manualQueuedCount = orderedQueue.filter((p) => (p.queue?.priority || 'manual') !== 'auto').length;
  const autoQueuedCount = orderedQueue.length - manualQueuedCount;
  const queueWaitingReason =
    orderedQueue.length === 0
      ? ''
      : budget.tokenLimitReached
        ? budget.runningBuilds > 0
          ? `Daily AGY token limit reached; finishing ${budget.runningBuilds} in-flight build${budget.runningBuilds === 1 ? '' : 's'} — queued work waits until tomorrow (${nextDayKey(nowForView)})`
          : `Daily AGY token limit reached; queued work starts automatically tomorrow (${nextDayKey(nowForView)})`
        : budget.concurrentSlotsRemaining <= 0
          ? `Waiting for a free build slot (${budget.runningBuilds}/${budget.maxConcurrentBuilds} running)`
          : 'Ready to launch next queued build';
  const allStaleProposals = safeStateProposals
    .filter((p) => p.status === 'stale' && !isRepoIgnored(p, preferences.ignoreRepos))
    .map(sanitizeProposalForView);
  const staleProposals = allStaleProposals.slice(0, 20);
  const resolvedTimestamp = (p) => {
    const ms = Date.parse(
      p?.resolvedAt ||
        p?.build?.mergedAt ||
        p?.build?.autoMergedAt ||
        p?.build?.flushedAt ||
        p?.expiredAt ||
        p?.updatedAt ||
        p?.createdAt ||
        '',
    );
    return Number.isFinite(ms) ? ms : 0;
  };
  const proposalIdsInState = new Set(
    safeStateProposals.filter((p) => p.id).map((p) => p.id),
  );
  const clearedAtMs = state.proposalsClearedAt ? Date.parse(state.proposalsClearedAt) : NaN;
  const restoredDiscardItemKeys = new Set();
  for (const blk of normalizeDiscardBlocks(state.discardBlocks)) {
    for (const item of blk.items) {
      if (item && item.restoredAt) {
        restoredDiscardItemKeys.add(`${blk.id}:${item.itemId}`);
      }
    }
  }
  const recoveredHistoryProposals = [];
  const seenRecoveredIds = new Set();
  const rawHistoryList = Array.isArray(state.history) ? state.history : [];
  for (let i = rawHistoryList.length - 1; i >= 0; i -= 1) {
    const h = rawHistoryList[i];
    if (!h || !h.id || !TERMINAL_PROPOSAL_STATUSES.has(h.outcome)) continue;
    if (h.validityItemKind === 'backlog') continue;
    if (proposalIdsInState.has(h.id) || seenRecoveredIds.has(h.id)) continue;
    if (h.discardBlockId && restoredDiscardItemKeys.has(`${h.discardBlockId}:${h.id}`)) continue;
    const validAtIso = parseValidIsoTimestamp(h.at) || null;
    const hMs = validAtIso ? Date.parse(validAtIso) : NaN;
    if (Number.isFinite(clearedAtMs) && (!Number.isFinite(hMs) || hMs <= clearedAtMs)) continue;
    seenRecoveredIds.add(h.id);
    const reasonText = String(h.reason || '').trim();
    const inferredMerged = Boolean(
      h.merged ||
        h.autoMerged ||
        h.alreadyMergedExternally ||
        (h.outcome === 'adopted' && /\bmerged\b/i.test(reasonText)),
    );
    const rawTargetBranch =
      String(h.mergedIntoBranch || h.baseBranch || '').trim() ||
      (reasonText.match(/\bmerged\s+into\s+([A-Za-z0-9._/-]+)/i)?.[1] || '');
    const inferredTargetBranch =
      rawTargetBranch && /^[A-Za-z0-9._/-]+$/.test(rawTargetBranch) ? rawTargetBranch : '';
    const inferredCommit =
      String(h.mergeCommit || '').trim() ||
      (reasonText.match(/\(([0-9a-f]{7,40})\)/i)?.[1] || '');
    const inferredBranch =
      String(h.branch || '').trim() ||
      (reasonText.match(/"(spec\/[^"]+)"/)?.[1] || '');
    const hasDecisionMeta =
      (h.pAdopt !== null && h.pAdopt !== undefined) ||
      (h.reviewTax !== null && h.reviewTax !== undefined) ||
      Boolean(h.lane);
    const recoveredIdeaSize = normalizeIdeaSize(h.ideaSize) || '';
    const buildMeta = {
      ...(inferredBranch ? { branch: inferredBranch } : {}),
      ...(h.baseBranch ? { baseBranch: h.baseBranch } : {}),
      ...(inferredMerged ? { merged: true } : {}),
      ...(h.autoMerged ? { autoMerged: true, autoMergedAt: validAtIso } : {}),
      ...(h.alreadyMergedExternally ? { alreadyMergedExternally: true } : {}),
      ...(inferredTargetBranch ? { mergedIntoBranch: inferredTargetBranch } : {}),
      ...(inferredCommit ? { mergeCommit: inferredCommit } : {}),
      ...(h.outcome === 'adopted' && validAtIso ? { mergedAt: validAtIso } : {}),
      ...(h.outcome === 'flushed_red' && validAtIso ? { flushedAt: validAtIso } : {}),
      ...(reasonText ? { verifyReason: reasonText } : {}),
      ...(typeof h.diffLines === 'number' && Number.isFinite(h.diffLines) ? { diffLines: h.diffLines } : {}),
      ...(Number(h.tokensUsed || 0) > 0 ? { tokensUsed: Number(h.tokensUsed) } : {}),
    };
    recoveredHistoryProposals.push({
      id: h.id,
      title: h.title || h.id,
      repoName: h.repoName || '',
      ...(h.repoPath ? { repoPath: h.repoPath } : {}),
      ...(recoveredIdeaSize ? { ideaSize: recoveredIdeaSize } : {}),
      status: h.outcome,
      resolutionReason: reasonText,
      resolvedAt: validAtIso,
      updatedAt: validAtIso,
      rating: h.rating || null,
      historyRecovered: true,
      ...(hasDecisionMeta
        ? {
            decision: {
              ...(h.pAdopt !== null && h.pAdopt !== undefined ? { pAdopt: h.pAdopt } : {}),
              ...(h.reviewTax !== null && h.reviewTax !== undefined ? { reviewTax: h.reviewTax } : {}),
              ...(h.lane ? { lane: h.lane } : {}),
            },
          }
        : {}),
      ...(Object.keys(buildMeta).length > 0 ? { build: buildMeta } : {}),
    });
  }
  const allTerminalProposals = [
    ...safeStateProposals.filter((p) => TERMINAL_PROPOSAL_STATUSES.has(p.status)),
    ...recoveredHistoryProposals,
  ];
  const allCompletedProposals = allTerminalProposals
    .filter((p) => p && p.status === 'adopted')
    .sort((a, b) => resolvedTimestamp(b) - resolvedTimestamp(a));
  const completedProposals = allCompletedProposals.slice(0, 50).map(sanitizeProposalForView);
  const allFlushedRedProposals = allTerminalProposals
    .filter((p) => p && p.status === 'flushed_red')
    .sort((a, b) => resolvedTimestamp(b) - resolvedTimestamp(a));
  const failedProposals = allFlushedRedProposals.slice(0, 50).map(sanitizeProposalForView);
  const substantiveResolved = allTerminalProposals
    .filter((p) => p && p.status !== 'expired')
    .sort((a, b) => resolvedTimestamp(b) - resolvedTimestamp(a));
  const expiredResolved = allTerminalProposals
    .filter((p) => p && p.status === 'expired')
    .sort((a, b) => resolvedTimestamp(b) - resolvedTimestamp(a));
  const resolvedProposals = [
    ...substantiveResolved.slice(0, 25),
    ...expiredResolved.slice(0, Math.max(0, 25 - substantiveResolved.length)),
  ]
    .sort((a, b) => resolvedTimestamp(b) - resolvedTimestamp(a))
    .slice(0, 25)
    .map(sanitizeProposalForView);
  const linkedSessionIds = new Set();
  for (const p of safeStateProposals) {
    if (TERMINAL_PROPOSAL_STATUSES.has(p.status)) continue;
    if (p.sourceSessionId) linkedSessionIds.add(String(p.sourceSessionId).slice(0, 8));
    if (p.conversationId) linkedSessionIds.add(String(p.conversationId).slice(0, 8));
    if (Array.isArray(p.linkedSessionIds)) {
      for (const sid of p.linkedSessionIds) {
        if (sid) linkedSessionIds.add(String(sid).slice(0, 8));
      }
    }
    if (Array.isArray(p.linkedSessions)) {
      for (const s of p.linkedSessions) {
        if (s?.shortId) linkedSessionIds.add(s.shortId);
      }
    }
  }
  const nowMsForView = nowForView.getTime();
  const sessionLookbackHours = Math.max(1, Number(config.harvester?.lookbackHours ?? 72));
  const sessionLookbackMs = sessionLookbackHours * 3600_000;
  const recentSessionsCount = (Array.isArray(state.sessions) ? state.sessions : []).filter((s) => {
    if (!s || isSelfSessionText(s.lastUserInput || '') || isSelfSessionText(s.label || '')) return false;
    const ts = Date.parse(s.lastActivityAt || s.observedAt || s.startedAt || '');
    if (!Number.isFinite(ts)) return true;
    return nowMsForView - ts <= sessionLookbackMs;
  }).length;
  const liveTrackedSessions = Math.max(recentSessionsCount, linkedSessionIds.size);
  const lastScanMsForView = state.lastScanAt ? Date.parse(state.lastScanAt) : NaN;
  const scanCountFresh =
    !Number.isFinite(lastScanMsForView) || nowMsForView - lastScanMsForView <= sessionLookbackMs;
  const fallbackScanSessions =
    liveTrackedSessions === 0 && scanCountFresh
      ? Math.max(0, Number(state.lastScanSessionsCount || 0))
      : 0;
  const sessionsTracked = Math.max(liveTrackedSessions, fallbackScanSessions);
  const activeThreadStaleMinutes = Math.max(
    1,
    Number(config.harvester?.activeThreadStaleMinutes ?? 10),
  );
  const activeThreadStaleMs = activeThreadStaleMinutes * 60_000;
  const activeThreadsCount = (Array.isArray(state.sessions) ? state.sessions : []).filter((s) => {
    if (!s || s.status !== 'active' || !isSafeConversationId(s.conversationId)) return false;
    const ts = Date.parse(s.lastActivityAt || s.observedAt || '');
    return Number.isFinite(ts) && nowMsForView - ts <= activeThreadStaleMs && nowMsForView - ts >= -60_000;
  }).length;
  const autoship = normalizeAutoshipConfig(config.autoship || {});
  const effectiveAutoBuildMaxSize =
    state.mode === 'auto-budget' ? autoship.autoBuildMaxSize : 'off';
  const effectiveAutoMergeMaxSize =
    state.mode === 'auto-budget' && autoship.autoBuildMaxSize !== 'off'
      ? autoship.autoMergeMaxSize
      : 'off';
  const policy = {
    minProposeConfidence: Number(config.decisions?.minProposeConfidence ?? 0.45),
    minAutoConfidence: Number(config.decisions?.minAutoConfidence ?? 0.78),
    maxAutoReviewTax: Number(config.decisions?.maxAutoReviewTax ?? 1.25),
    minHitRateForAuto: Number(config.calibration?.minHitRateForAuto ?? 0.35),
    autoBuildMaxSize: autoship.autoBuildMaxSize,
    autoMergeMaxSize: autoship.autoMergeMaxSize,
    effectiveAutoBuildMaxSize,
    effectiveAutoMergeMaxSize,
    autoMergeMinConfidence: autoship.autoMergeMinConfidence,
    autoMergeMaxReviewTax: autoship.autoMergeMaxReviewTax,
    autoMergeMaxDiffLines: autoship.autoMergeMaxDiffLines,
    requireCleanPrimaryTree: autoship.requireCleanPrimaryTree,
    requireTestsPassed: autoship.requireTestsPassed,
    requireCrossReview: autoship.requireCrossReview,
    crossReviewRequired: normalizeCrossReviewConfig(config.crossReview).required,
    maxSessionsContext: Number(config.ideator?.maxSessionsContext ?? 8),
    sizeTierMaxDiffLines: { ...SIZE_TIER_MAX_DIFF_LINES },
    maxConcurrentBuilds: budget.maxConcurrentBuilds,
    dailyTokenEstimateCap: budget.tokensCap,
    dailyDecisionTokenCap: budget.decisionTokensCap,
    tokenLimitOverflow: budget.tokenLimitOverflow,
    scanCooldownMinutes: Math.max(0, Number(config.harvester?.scanCooldownMinutes ?? 15)),
    threadQuietMinutes: Math.max(0, Number(config.harvester?.threadQuietMinutes ?? 5)),
    validityCheckEnabled: budget.validityCheckEnabled,
    validityCheckMinutes: budget.validityCheckMinutes,
    backlogIdeationEnabled: budget.backlogIdeationEnabled,
    backlogIdeationMinutes: budget.backlogIdeationMinutes,
    backlogIdeationReposPerSweep: budget.backlogIdeationReposPerSweep,
    backlogIdeationMaxIdeasPerRepo: budget.backlogIdeationMaxIdeasPerRepo,
    proposalTtlHours: budget.proposalTtlHours,
    staleTtlHours: budget.staleTtlHours,
    discardBlockTtlHours: budget.discardBlockTtlHours,
    rotSweepMinutes: budget.rotSweepMinutes,
    activeThreadStaleMinutes,
    autoScanWhileActive: config.harvester?.autoScanWhileActive !== false,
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
  const backlogCfg = normalizeBacklogConfig(config.backlog || {});
  const backlogState = normalizeBacklogState(state.backlog);
  const registeredBacklogRepos = backlogCfg.registeredRepos.map((reg) => {
    const stored = backlogState.repos[reg.path] || {
      repoPath: reg.path,
      repoName: reg.name,
      lastSyncedAt: null,
      lastAttemptAt: null,
      sourceHash: '',
      lastStatus: 'idle',
      lastError: '',
      items: [],
    };
    const evaluated = evaluateBacklogGraph(stored.items);
    return {
      repoPath: reg.path,
      repoName: reg.name || stored.repoName,
      addedAt: reg.addedAt,
      ignored: isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, preferences.ignoreRepos),
      lastSyncedAt: stored.lastSyncedAt,
      lastAttemptAt: stored.lastAttemptAt,
      sourceHash: stored.sourceHash,
      lastStatus: stored.lastStatus,
      lastError: stored.lastError,
      ambientSummary: stored.ambientSummary || null,
      counts: evaluated.counts,
      items: evaluated.items,
    };
  });
  let backlogReadyTotal = 0;
  let backlogBlockedTotal = 0;
  for (const r of registeredBacklogRepos) {
    if (!r.ignored) {
      backlogReadyTotal += r.counts.ready;
      backlogBlockedTotal += r.counts.blocked;
    }
  }
  const repoNamesSet = new Set();
  for (const p of safeStateProposals) {
    if (p.repoName) repoNamesSet.add(p.repoName);
  }
  for (const r of preferences.focusRepos) repoNamesSet.add(r);
  for (const r of preferences.ignoreRepos) repoNamesSet.add(r);
  for (const r of registeredBacklogRepos) {
    if (r.repoName) repoNamesSet.add(r.repoName);
  }
  const knownRepos = Array.from(repoNamesSet).sort((a, b) => a.localeCompare(b));
  const normalizedBlocks = normalizeDiscardBlocks(state.discardBlocks).map((blk) => {
    const items = blk.items.map((it) => {
      const reasonMeta = it.feedbackReasonId ? DISCARD_FEEDBACK_BY_ID.get(it.feedbackReasonId) : null;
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
    return {
      ...blk,
      items,
      totalCount: items.length,
      pendingCount,
      answeredCount,
      restoredCount,
      isComplete: pendingCount === 0,
    };
  });
  const discardBlocks = normalizedBlocks.filter((blk) => !blk.dismissedAt && blk.pendingCount > 0);
  const recentCompletedDiscardBlocks = normalizedBlocks
    .filter((blk) => !blk.dismissedAt && blk.pendingCount === 0)
    .slice(0, 5);
  const proposalById = new Map(
    (Array.isArray(state.proposals) ? state.proposals : [])
      .filter((p) => p && p.id)
      .map((p) => [p.id, p]),
  );
  const isBacklogItemRestorable = (item) => {
    const checkRepo = (repoEntry) =>
      Boolean(
        repoEntry &&
          Array.isArray(repoEntry.items) &&
          repoEntry.items.some(
            (b) => b && b.id === item.itemId && b.status === 'dismissed' && b.dismissedBy === 'validity_scan',
          ),
      );
    if (item.repoPath) {
      const resolved = path.resolve(item.repoPath);
      if (checkRepo(backlogState.repos[resolved]) || checkRepo(backlogState.repos[item.repoPath])) {
        return true;
      }
    }
    return Object.values(backlogState.repos).some(checkRepo);
  };
  const recentValidityDiscardedItems = [];
  const seenValidityDiscardedKeys = new Set();
  for (const blk of normalizedBlocks) {
    if (!blk.dismissedAt && blk.pendingCount > 0) continue;
    for (const it of blk.items) {
      if (it.restoredAt) continue;
      const dedupeKey = `${it.kind}:${it.itemId}`;
      if (seenValidityDiscardedKeys.has(dedupeKey)) continue;
      if (it.kind === 'proposal') {
        const prop = proposalById.get(it.itemId);
        if (!prop || prop.status !== 'discarded' || prop.discardedBy !== 'validity_scan') continue;
      } else if (!isBacklogItemRestorable(it)) {
        continue;
      }
      seenValidityDiscardedKeys.add(dedupeKey);
      recentValidityDiscardedItems.push({
        blockId: blk.id,
        itemId: it.itemId,
        kind: it.kind,
        title: it.title,
        repoName: it.repoName || '',
        category: it.category || 'obsolete_direction',
        reason: it.reason || '',
        discardedAt: blk.createdAt || null,
      });
      if (recentValidityDiscardedItems.length >= 10) break;
    }
    if (recentValidityDiscardedItems.length >= 10) break;
  }
  const pendingFeedbackBlocks = discardBlocks.length;
  const pendingFeedbackItems = discardBlocks.reduce((sum, blk) => sum + blk.pendingCount, 0);
  const tournaments = buildTournamentMatrices(safeStateProposals);
  const adcAuthErrorProposal = activeProposals.find(
    (p) =>
      p.status === 'proposed' &&
      !p.decision &&
      p.decisionStatus === 'auth_error' &&
      isAdcReauthError(p.decisionError),
  );
  const decisionsReauthError =
    auth.source === 'vertex-adc'
      ? isAdcReauthError(state.lastScanError)
        ? state.lastScanError
        : state.decisionsNeedsReauth && state.lastScanError
          ? state.lastScanError
          : adcAuthErrorProposal?.decisionError || ''
      : '';
  const decisionsNeedsReauth =
    auth.source === 'vertex-adc' && (Boolean(state.decisionsNeedsReauth) || Boolean(decisionsReauthError));
  const decisionsReauthKind = decisionsNeedsReauth
    ? /not found/i.test(decisionsReauthError)
      ? 'missing_adc'
      : 'expired_session'
    : '';
  const suppressStaleAdcScanError =
    auth.source !== 'vertex-adc' && isAdcAuthErrorText(state.lastScanError);
  const viewLastScanError = suppressStaleAdcScanError ? '' : state.lastScanError;
  const viewLastScanStatus =
    suppressStaleAdcScanError && state.lastScanStatus === 'error' ? 'ok' : state.lastScanStatus;
  const unscoredProposalsCount = activeProposals.filter(
    (p) => p.status === 'proposed' && !p.decision,
  ).length;
  const buildingActiveProposals = activeProposals.filter((p) => p.status === 'building');
  const needsAttentionCount = buildingActiveProposals.filter(
    (p) =>
      p.build?.autoVerifyStatus === 'needs_attention' ||
      p.build?.recoveryState === 'interrupted_on_restart' ||
      p.build?.recoveryState === 'worktree_missing',
  ).length;
  const interruptedCount = buildingActiveProposals.filter(
    (p) => p.build?.recoveryState === 'interrupted_on_restart',
  ).length;
  const flushedRedCount = allFlushedRedProposals.length;
  const doneVisibleFailedCount = Math.min(failedProposals.length, 50);
  const doneCount = completedProposals.length + doneVisibleFailedCount;
  return {
    mode: state.mode,
    updatedAt: state.updatedAt,
    lastScanAt: state.lastScanAt,
    lastScanStatus: viewLastScanStatus,
    lastScanError: viewLastScanError,
    lastScanSummary: state.lastScanSummary || '',
    lastValiditySummary: state.lastValiditySummary || '',
    lastBacklogIdeationSummary: state.lastBacklogIdeationSummary || '',
    daemon: normalizeDaemonState(state.daemon),
    decisionsModel: auth.model || config.decisions?.model || DEFAULT_DECISIONS_MODEL,
    decisionsConfigured: Boolean(auth.configured),
    decisionsAuthSource: auth.source,
    decisionsKeychainService: auth.keychainService,
    decisionsNeedsReauth,
    unscoredProposalsCount,
    ...(decisionsReauthKind ? { decisionsReauthKind } : {}),
    ...(decisionsReauthError ? { decisionsReauthError } : {}),
    ...(auth.vertexProject
      ? { decisionsVertexProject: auth.vertexProject, decisionsVertexLocation: auth.vertexLocation }
      : {}),
    ...(auth.error ? { decisionsAuthError: auth.error } : {}),
    ...(auth.warnings?.length ? { decisionsAuthWarnings: auth.warnings } : {}),
    budget,
    policy,
    autoship: {
      ...autoship,
      effectiveAutoBuildMaxSize,
      effectiveAutoMergeMaxSize,
      autoBuildLevels: AUTO_BUILD_SIZE_LEVELS,
      autoMergeLevels: AUTO_MERGE_SIZE_LEVELS,
    },
    preferences,
    preferenceCatalog: {
      impactFocus: IMPACT_FOCUS_OPTIONS,
      avoidWork: AVOID_WORK_OPTIONS,
    },
    discardFeedbackReasons: DISCARD_FEEDBACK_REASONS,
    ideaSizeCatalog: IDEA_SIZE_CATALOG,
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
    backlog: {
      enabled: backlogCfg.enabled,
      scanRoots: backlogCfg.scanRoots,
      idleBackfillThreshold: backlogCfg.idleBackfillThreshold,
      maxUnblockedPerRepo: backlogCfg.maxUnblockedPerRepo,
      maxItemsPerRepo: backlogCfg.maxItemsPerRepo,
      ideationEnabled: backlogCfg.ideationEnabled,
      ideationIntervalMinutes: backlogCfg.ideationIntervalMinutes,
      ideationReposPerSweep: backlogCfg.ideationReposPerSweep,
      ideationMaxIdeasPerRepo: backlogCfg.ideationMaxIdeasPerRepo,
      watchedCount: registeredBacklogRepos.length,
      readyTotal: backlogReadyTotal,
      blockedTotal: backlogBlockedTotal,
      registeredRepos: registeredBacklogRepos,
    },
    ambientContext: {
      smartDocs: config.ambientContext?.smartDocs !== false,
      projectLaws: config.ambientContext?.projectLaws !== false,
      reviewDebt: config.ambientContext?.reviewDebt !== false,
      astGraph: config.ambientContext?.astGraph !== false,
      crossRepo: config.ambientContext?.crossRepo !== false,
    },
    executor: normalizeExecutorConfig(config.executor),
    crossReview: normalizeCrossReviewConfig(config.crossReview),
    knownRepos,
    calibration: prior,
    stats: state.stats,
    counts: {
      readyBranches: activeProposals.filter((p) => p.status === 'ready_branch').length,
      building: buildingActiveProposals.length,
      needsAttention: needsAttentionCount,
      interrupted: interruptedCount,
      flushedRed: flushedRedCount,
      queued: orderedQueue.length,
      proposed: activeProposals.filter((p) => p.status === 'proposed').length,
      stale: allStaleProposals.length,
      completed: completedProposals.length,
      completedTotal: allCompletedProposals.length,
      done: doneCount,
      pendingFeedbackBlocks,
      pendingFeedbackItems,
      tournaments: tournaments.length,
    },
    tournaments,
    buildQueue: {
      maxConcurrent: budget.maxConcurrentBuilds,
      running: budget.runningBuilds,
      slotsRemaining: budget.concurrentSlotsRemaining,
      queued: orderedQueue.length,
      manualQueued: manualQueuedCount,
      autoQueued: autoQueuedCount,
      tokensRemaining: budget.tokensRemaining,
      tokenLimitReached: budget.tokenLimitReached,
      tokenLimitOverflow: budget.tokenLimitOverflow,
      waitingReason: queueWaitingReason,
      items: orderedQueue.map((p, i) => ({
        id: p.id,
        title: p.title,
        repoName: p.repoName || '',
        priority: p.queue?.priority === 'auto' ? 'auto' : 'manual',
        position: i + 1,
        queuedAt: p.queue?.queuedAt || p.updatedAt || null,
        reason: p.queue?.reason || '',
        lastError: p.queue?.lastError || '',
        forNextDay: Boolean(p.queue?.forNextDay && budget.tokenLimitReached),
      })),
    },
    activeProposals,
    staleProposals,
    completedProposals,
    failedProposals,
    resolvedProposals,
    discardBlocks,
    recentCompletedDiscardBlocks,
    recentValidityDiscardedItems,
    validityCheck: {
      enabled: budget.validityCheckEnabled && budget.validityCheckMinutes > 0,
      configEnabled: budget.validityCheckEnabled,
      intervalMinutes: budget.validityCheckMinutes,
      checking: Boolean(options.ambient?.validityChecking),
      lastCheckAt: state.lastValidityCheckAt || null,
      lastStatus: state.lastValidityCheckStatus || 'idle',
      lastError: state.lastValidityCheckError || '',
      nextCheckAt: options.ambient?.nextValidityCheckAt || null,
      pendingBlocks: pendingFeedbackBlocks,
      pendingItems: pendingFeedbackItems,
    },
    backlogIdeation: (() => {
      const activeWatched = registeredBacklogRepos.filter((r) => !r.ignored);
      const cursors = state.backlogIdeationCursorByRepo || {};
      const focusLower = new Set((preferences.focusRepos || []).map((r) => r.toLowerCase()));
      const nextOrdered = [...activeWatched].sort((a, b) => {
        const aMs = cursors[a.repoPath] ? Date.parse(cursors[a.repoPath]) : 0;
        const bMs = cursors[b.repoPath] ? Date.parse(cursors[b.repoPath]) : 0;
        const aVal = Number.isFinite(aMs) && aMs > 0 ? aMs : 0;
        const bVal = Number.isFinite(bMs) && bMs > 0 ? bMs : 0;
        if (aVal !== bVal) return aVal - bVal;
        const aFocus = focusLower.has(String(a.repoName || '').toLowerCase()) ? 1 : 0;
        const bFocus = focusLower.has(String(b.repoName || '').toLowerCase()) ? 1 : 0;
        if (aFocus !== bFocus) return bFocus - aFocus;
        return String(a.repoName || '').localeCompare(String(b.repoName || ''));
      });
      return {
        enabled:
          budget.backlogIdeationEnabled &&
          budget.backlogIdeationMinutes > 0 &&
          activeWatched.length > 0,
        configEnabled: budget.backlogIdeationEnabled,
        intervalMinutes: budget.backlogIdeationMinutes,
        reposPerSweep: budget.backlogIdeationReposPerSweep,
        maxIdeasPerRepo: budget.backlogIdeationMaxIdeasPerRepo,
        running: Boolean(options.ambient?.backlogIdeating),
        lastRunAt: state.lastBacklogIdeationAt || null,
        lastStatus: state.lastBacklogIdeationStatus || 'idle',
        lastError: state.lastBacklogIdeationError || '',
        lastSummary: state.lastBacklogIdeationSummary || options.ambient?.lastBacklogIdeationSummary || '',
        nextRunAt: options.ambient?.nextBacklogIdeationAt || null,
        nextRepoName: nextOrdered[0]?.repoName || '',
        watchedRepoCount: activeWatched.length,
        repoLastSweepAt: cursors,
      };
    })(),
    rotTracker: {
      enabled: budget.rotSweepMinutes > 0,
      intervalMinutes: budget.rotSweepMinutes,
      proposalTtlHours: budget.proposalTtlHours,
      staleTtlHours: budget.staleTtlHours,
      discardBlockTtlHours: budget.discardBlockTtlHours,
      lastSweepAt: state.lastRotSweepAt || null,
      lastSummary: state.lastRotSweepSummary || '',
      nextSweepAt: options.ambient?.nextRotSweepAt || null,
      unverifiedProposals: activeProposals.filter((p) => p.status === 'proposed' && !p.lastValidatedAt).length,
      agingProposals: activeProposals.filter(
        (p) => p.status === 'proposed' && (p.freshnessState === 'aging' || p.freshnessState === 'rot_risk'),
      ).length,
      conflictedReadyBranches: activeProposals.filter(
        (p) => p.status === 'ready_branch' && p.build?.mergeRot?.status === 'conflicted',
      ).length,
    },
    sessionsTracked,
    activeThreadsCount,
    droppedRemembered: Object.keys(state.droppedFingerprints || {}).length,
    ideator: {
      enabled: config.ideator?.enabled !== false,
      runtime: config.ideator?.runtime || 'agy',
      model: config.ideator?.model || 'gemini-4-hydrogen',
      lastAt: state.lastIdeatorAt || null,
      lastStatus: state.lastIdeatorStatus || 'idle',
      lastError: state.lastIdeatorError || '',
    },
    ...(options.ambient ? { ambient: options.ambient } : {}),
  };
}
