import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MERGE_TRAIN_CONFIG,
  DEFAULT_STATE_PATH,
  DEFAULT_USER_CONFIG_PATH,
  DEFAULTS_PATH,
  buildViewPayload,
  inferIdeaSize,
  loadConfig,
  normalizeIdeaSize,
  normalizeMergeTrainConfig,
  readState,
  withStateFileLock,
  writeState,
} from './ledger.mjs';
import {
  adoptProposal,
  flushWorktreeForProposalAsync,
  withStateMutationLock,
} from './runner.mjs';
import { detectPairwiseItemConflict } from './dag-scheduler.mjs';
import { queryAstFootprint } from './ast-graph-bridge.mjs';

const execFileAsync = promisify(execFileCb);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_AST_LOOKUPS = 16;
const TERMINAL_STATUSES = new Set(['adopted', 'discarded', 'flushed_red']);
const RISK_RANK = { low: 0, medium: 1, high: 2 };
const STATUS_PRIORITY = {
  already_merged: 0,
  clean: 1,
  needs_heal: 2,
  checks_stale: 3,
  needs_audit: 4,
  dirty_worktree: 5,
  conflicted: 6,
  missing_worktree: 7,
};

function expandHomePath(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/')) return path.join(homeDir, s.slice(2));
  return s;
}

function normalizeRepoKey(repoPath, repoName = '') {
  const cleanPath = String(repoPath || '').trim();
  if (cleanPath) {
    try {
      return fs.realpathSync(cleanPath);
    } catch {
      return path.resolve(cleanPath);
    }
  }
  return String(repoName || '').trim().toLowerCase();
}

function normalizeRelPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function isSpecWorktreePath(worktreePath) {
  if (!worktreePath || typeof worktreePath !== 'string') return false;
  const resolved = path.resolve(worktreePath);
  const parentName = path.basename(path.dirname(resolved));
  const baseName = path.basename(resolved);
  return parentName === '.worktrees' && baseName.startsWith('spec-');
}

function runGitSync(cwd, args, options = {}) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { ok: false, status: -1, stdout: '', stderr: `Directory not found: ${cwd || '(empty)'}` };
  }
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: options.timeoutMs || 15000,
    maxBuffer: 4 * 1024 * 1024,
    env: options.env || process.env,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: typeof res.status === 'number' ? res.status : -1,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || (res.error ? res.error.message : '')),
  };
}

function branchExistsSync(repoRoot, branchName) {
  if (!repoRoot || !branchName) return false;
  const clean = String(branchName).trim().replace(/^refs\/heads\//, '');
  if (!clean) return false;
  const res = runGitSync(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${clean}`]);
  return res.ok;
}

function detectInProgressGitOp(worktreePath) {
  const gitDirRes = runGitSync(worktreePath, ['rev-parse', '--git-dir']);
  if (!gitDirRes.ok) return '';
  const rawDir = gitDirRes.stdout.trim();
  if (!rawDir) return '';
  const gitDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(worktreePath, rawDir);
  if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
    return 'rebase';
  }
  if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) return 'merge';
  if (fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
  return '';
}

function parseMergeTreeConflictFiles(output) {
  const files = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const m1 = line.match(/CONFLICT \([^)]+\): .*? in (.+)$/);
    if (m1 && m1[1]) {
      files.add(normalizeRelPath(m1[1].trim()));
      continue;
    }
    const m2 = line.match(/^Auto-merging (.+)$/);
    if (m2 && m2[1] && /CONFLICT/.test(output)) {
      // Only add if specifically listed as conflict below; skip bare auto-merging lines
      continue;
    }
    const m3 = line.match(/^\d{6}\s+[0-9a-f]{40}\s+[123]\t(.+)$/);
    if (m3 && m3[1]) {
      files.add(normalizeRelPath(m3[1].trim()));
    }
  }
  return Array.from(files).filter(Boolean).slice(0, 12);
}

function checkMergeTreeDryRun(repoRoot, baseRef, headRef) {
  if (!repoRoot || !baseRef || !headRef) {
    return { mergeable: null, conflictFiles: [] };
  }
  const res = runGitSync(repoRoot, ['merge-tree', '--write-tree', '--no-messages', baseRef, headRef], {
    timeoutMs: 12000,
  });
  if (res.ok) {
    return { mergeable: true, conflictFiles: [] };
  }
  const combined = `${res.stdout}\n${res.stderr}`;
  if (/unknown option|usage: git merge-tree/i.test(combined)) {
    return { mergeable: null, conflictFiles: [] };
  }
  return {
    mergeable: false,
    conflictFiles: parseMergeTreeConflictFiles(combined),
  };
}

function listCommittedChangedFiles(worktreePath, baseRef, headRef = 'HEAD') {
  if (!worktreePath || !baseRef) return [];
  const res = runGitSync(worktreePath, ['diff', '--no-renames', '--name-only', '-z', `${baseRef}..${headRef}`]);
  if (!res.ok || !res.stdout) return [];
  return Array.from(
    new Set(
      res.stdout
        .split('\0')
        .map((p) => normalizeRelPath(p))
        .filter((p) => p && p !== '.speculative-brief.md'),
    ),
  );
}

function commitMatches(a, b) {
  const cleanA = String(a || '').trim().toLowerCase();
  const cleanB = String(b || '').trim().toLowerCase();
  if (!cleanA || !cleanB) return false;
  if (cleanA === cleanB) return true;
  if (cleanA.length >= 7 && cleanB.startsWith(cleanA)) return true;
  if (cleanB.length >= 7 && cleanA.startsWith(cleanB)) return true;
  return false;
}

function countBlockingFindingsInReviewMarkdown(reviewMdPath) {
  if (!reviewMdPath || !fs.existsSync(reviewMdPath)) return 0;
  try {
    const text = fs.readFileSync(reviewMdPath, 'utf8');
    const secMatch = text.match(/##\s*Blocking Findings\b[\s\S]*?(?=\n##\s|$)/i);
    if (!secMatch) return 0;
    const body = secMatch[0].replace(/^##[^\n]*\n?/, '').trim();
    if (!body || /^none\b/i.test(body) || /^-\s*none\b/i.test(body)) return 0;
    const bullets = body
      .split(/\r?\n/)
      .filter((line) => /^\s*(?:[-*+]|\d+\.)\s+\S/.test(line) && !/^\s*[-*+]\s*none\b/i.test(line));
    return bullets.length || 1;
  } catch {
    return 0;
  }
}

function formatVerifierLabel(family, model) {
  const f = String(family || '').trim();
  const m = String(model || '').trim();
  if (f && m) return `${f} (${m})`;
  return m || f || '';
}

function normalizeAuditRecord(raw, expectedCommit = '', source = 'worktree_manifest') {
  if (!raw || typeof raw !== 'object') return null;
  const verdict = String(raw.verdict || '').trim().toUpperCase();
  const reviewId = String(raw.reviewId || raw.review_id || '').trim();
  const auditedCommit = String(raw.auditedCommit || raw.git_head || '').trim();
  const auditedAt = String(raw.auditedAt || raw.created_at || '').trim();
  const verifierFamily = String(raw.verifierFamily || raw.verifier_family || '').trim();
  const verifierModel = String(raw.verifierModel || raw.verifier_model || '').trim();
  const verifier = String(raw.verifier || formatVerifierLabel(verifierFamily, verifierModel)).trim();
  const reportPath = String(raw.reportPath || raw.review_md || '').trim();
  const tier = String(raw.tier || '').trim();
  const evidenceCount = Number.isFinite(Number(raw.evidenceCount ?? raw.evidence_count))
    ? Number(raw.evidenceCount ?? raw.evidence_count)
    : 0;
  let blockingCount = Number.isFinite(Number(raw.blockingCount)) ? Number(raw.blockingCount) : 0;
  if (verdict === 'REWORK_REQUESTED' && blockingCount <= 0 && reportPath) {
    blockingCount = countBlockingFindingsInReviewMarkdown(reportPath);
  }
  const hasExpected = Boolean(String(expectedCommit || '').trim());
  const fresh = hasExpected ? commitMatches(auditedCommit, expectedCommit) : Boolean(auditedCommit);
  const stale = Boolean(verdict && hasExpected && auditedCommit && !fresh);

  let status = 'none';
  if (stale) status = 'stale';
  else if (verdict === 'APPROVED') status = 'approved';
  else if (verdict === 'REWORK_REQUESTED') status = 'rework_requested';
  else if (verdict === 'VERIFICATION_BLOCKED') status = 'blocked';
  else if (raw.status === 'running') status = 'running';

  return {
    available: Boolean(verdict || reviewId || status === 'running'),
    status,
    verdict,
    reviewId,
    verifier,
    verifierFamily,
    verifierModel,
    tier,
    fresh,
    stale,
    auditedCommit,
    expectedCommit: String(expectedCommit || '').trim(),
    auditedAt,
    blockingCount,
    evidenceCount,
    reportPath,
    source,
  };
}

/**
 * Strictly read-only passive reader for `.cross-reviews/runs/<review_id>/manifest.json`
 * inside a speculative worktree (plus persisted `proposal.build.audit`).
 * Never spawns an LLM or mutates disk.
 */
export function readWorktreeAuditStatus(worktreePath, options = {}) {
  const expectedCommit = String(options.expectedCommit || '').trim();
  const proposalAudit = options.proposalAudit && typeof options.proposalAudit === 'object' ? options.proposalAudit : null;

  const candidates = [];
  if (worktreePath && fs.existsSync(worktreePath)) {
    const runsDir = path.join(worktreePath, '.cross-reviews', 'runs');
    if (fs.existsSync(runsDir)) {
      try {
        const entries = fs
          .readdirSync(runsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort()
          .reverse()
          .slice(0, 20);
        for (const dirName of entries) {
          const manifestPath = path.join(runsDir, dirName, 'manifest.json');
          if (!fs.existsSync(manifestPath)) continue;
          try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            if (!manifest || manifest.dry_run === true) continue;
            const norm = normalizeAuditRecord(manifest, expectedCommit, 'worktree_manifest');
            if (norm && norm.available) candidates.push(norm);
          } catch {
            // ignore unreadable manifest
          }
        }
      } catch {
        // ignore unreadable runs dir
      }
    }
  }

  if (proposalAudit) {
    const normPersisted = normalizeAuditRecord(proposalAudit, expectedCommit, 'proposal_build');
    if (normPersisted && normPersisted.available) {
      candidates.push(normPersisted);
    }
  }

  if (candidates.length === 0) {
    return {
      available: false,
      status: 'none',
      verdict: '',
      reviewId: '',
      verifier: '',
      verifierFamily: '',
      verifierModel: '',
      tier: '',
      fresh: false,
      stale: false,
      auditedCommit: '',
      expectedCommit,
      auditedAt: '',
      blockingCount: 0,
      evidenceCount: 0,
      reportPath: '',
      source: 'none',
    };
  }

  // Prefer fresh candidates matching expectedCommit first, then newest auditedAt.
  candidates.sort((a, b) => {
    if (a.fresh !== b.fresh) return a.fresh ? -1 : 1;
    const tA = Date.parse(a.auditedAt || '') || 0;
    const tB = Date.parse(b.auditedAt || '') || 0;
    if (tA !== tB) return tB - tA;
    if (a.source !== b.source) return a.source === 'worktree_manifest' ? -1 : 1;
    return String(b.reviewId).localeCompare(String(a.reviewId));
  });

  return candidates[0];
}

export function inferAuditTier(proposal = {}, changedFiles = []) {
  const files = Array.from(
    new Set([
      ...(Array.isArray(changedFiles) ? changedFiles : []),
      ...(Array.isArray(proposal.files) ? proposal.files : []),
    ]),
  ).map((f) => String(f || '').toLowerCase());
  if (
    files.some(
      (f) =>
        /\.(html|css|scss|tsx|jsx|vue|svelte)$/.test(f) ||
        f.includes('/ui/') ||
        f.startsWith('ui/'),
    )
  ) {
    return 'ui';
  }
  if (
    files.some(
      (f) =>
        /(?:^|\/)(?:server|routes|api|handler|endpoint)[^/]*\.(?:m?js|ts|py|go|rs)$/i.test(f) ||
        f.includes('/api/') ||
        f.includes('/routes/'),
    )
  ) {
    return 'api';
  }
  if (
    files.some(
      (f) =>
        /(?:^|\/)(?:cli|bin)[^/]*\.(?:m?js|ts|py|go|rs|sh)$/i.test(f) ||
        f.includes('/cli/') ||
        f.includes('/bin/'),
    )
  ) {
    return 'cli';
  }
  return 'lib';
}

export function isAuditExecAllowedInEnv(env = process.env, options = {}) {
  if (typeof options.auditExecImpl === 'function') return true;
  if (options.allowLiveAudit === true) return true;
  if (String(env.SPECULATIVE_DEV_DISABLE_AUDIT || '').trim() === '1') return false;
  if (env.NODE_TEST_CONTEXT && String(env.SPECULATIVE_DEV_ALLOW_LIVE_AUDIT_IN_TEST || '').trim() !== '1') {
    return false;
  }
  return true;
}

export function resolveCrossReviewScript(options = {}) {
  const env = options.env || process.env;
  const existsSync = typeof options.existsSyncImpl === 'function' ? options.existsSyncImpl : fs.existsSync;
  const candidates = [
    options.crossReviewScript,
    env.SPECULATIVE_DEV_CROSS_REVIEW_SCRIPT,
    expandHomePath('~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs'),
    path.resolve(__dirname, '../../../.skills/adversarial-subagent-challenger/scripts/cross-review.mjs'),
  ]
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return '';
}

function evaluateAuditGate(proposal, audit, mtCfg) {
  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const riskLevel = String(proposal.build?.structuralRisk?.level || 'low').toLowerCase();
  const sizeRequired = Array.isArray(mtCfg.requireAuditForSizes) && mtCfg.requireAuditForSizes.includes(ideaSize);
  const riskRequired = Boolean(mtCfg.requireAuditOnHighRisk && riskLevel === 'high');
  const required = sizeRequired || riskRequired;

  let gateStatus = 'not_required';
  let gateReason = '';
  // An unresolved REWORK_REQUESTED verdict MUST continue blocking even after a mechanical rebase
  // changes the commit SHA (making the previous audit "stale"), until a newer APPROVED audit lands.
  const hasUnresolvedRework = Boolean(audit.available && audit.verdict === 'REWORK_REQUESTED');
  if (hasUnresolvedRework) {
    gateStatus = 'failed';
    gateReason = audit.stale
      ? `Cross-family audit (${audit.reviewId || 'previous'}) requested rework before newer commits — re-audit and pass APPROVED before merging.`
      : `Cross-family audit requested rework${audit.blockingCount ? ` (${audit.blockingCount} blocking)` : ''} — address findings and re-audit before merging.`;
  } else if (required) {
    if (audit.available && audit.fresh && audit.verdict === 'APPROVED') {
      gateStatus = 'passed';
    } else if (audit.available && audit.stale) {
      gateStatus = 'stale';
      gateReason = `Audit (${audit.reviewId || 'previous'}) is stale after newer commits — re-audit before merging.`;
    } else if (audit.available && audit.fresh && audit.verdict === 'VERIFICATION_BLOCKED') {
      gateStatus = 'failed';
      gateReason = 'Cross-family audit was blocked — re-run audit before merging.';
    } else {
      gateStatus = 'required';
      gateReason = sizeRequired
        ? `Cross-family audit required for ${ideaSize} branches before merging.`
        : 'Cross-family audit required for high-AST-risk branches before merging.';
    }
  }

  return {
    required: required || hasUnresolvedRework,
    policyRequired: required,
    freshReworkBlocked: hasUnresolvedRework,
    gateStatus,
    gateReason,
    ideaSize,
    riskLevel,
  };
}

/**
 * Read-only inspection of a single ready/needs-attention branch for merge-train planning.
 */
export function inspectReadyBranchTrainState(proposal, options = {}) {
  const mtCfg = normalizeMergeTrainConfig(options.mergeTrainConfig || options.config?.mergeTrain || {});
  const readAuditImpl =
    typeof options.readAuditImpl === 'function' ? options.readAuditImpl : readWorktreeAuditStatus;

  const build = proposal.build || {};
  const repoRoot = String(build.repoRoot || proposal.repoPath || '').trim();
  const repoName = String(proposal.repoName || (repoRoot ? path.basename(repoRoot) : '')).trim();
  const repoKey = normalizeRepoKey(repoRoot, repoName);
  const worktreePath = String(build.worktreePath || '').trim();
  const branch = String(build.branch || '').trim();
  const baseBranch = String(build.mergeReadiness?.baseBranch || build.baseBranch || '')
    .trim()
    .replace(/^refs\/heads\//, '');
  const recordedBaseCommit = String(build.baseCommit || '').trim();
  const checkedCommit = String(build.mergeReadiness?.headCommit || '').trim();
  const worktreeExists = Boolean(worktreePath && fs.existsSync(worktreePath));

  let headCommit = String(build.headCommit || checkedCommit || '').trim();
  let baseTip = '';
  let targetRef = '';
  let commitsBehind = 0;
  let commitsAhead = Number(build.mergeReadiness?.commitsAhead || 0);
  let alreadyMerged = Boolean(build.mergeReadiness?.alreadyMerged);
  let workingTreeClean = true;
  let inProgressGitOp = '';
  let mergeable = build.mergeReadiness?.mergeable ?? null;
  let conflictFiles = Array.isArray(build.mergeReadiness?.conflictFiles)
    ? [...build.mergeReadiness.conflictFiles]
    : [];
  let changedFiles = Array.isArray(proposal.files)
    ? proposal.files.map((f) => normalizeRelPath(f)).filter(Boolean)
    : [];

  if (repoRoot && fs.existsSync(repoRoot)) {
    if (baseBranch && branchExistsSync(repoRoot, baseBranch)) {
      targetRef = `refs/heads/${baseBranch}`;
      const tipRes = runGitSync(repoRoot, ['rev-parse', targetRef]);
      if (tipRes.ok) baseTip = tipRes.stdout.trim();
    } else if (recordedBaseCommit) {
      targetRef = recordedBaseCommit;
      baseTip = recordedBaseCommit;
    }
  }

  if (worktreeExists) {
    const headRes = runGitSync(worktreePath, ['rev-parse', 'HEAD']);
    if (headRes.ok && headRes.stdout.trim()) {
      headCommit = headRes.stdout.trim();
    }
    inProgressGitOp = detectInProgressGitOp(worktreePath);
    const statusRes = runGitSync(worktreePath, ['status', '--porcelain']);
    if (statusRes.ok) {
      const cleaned = statusRes.stdout.replace(/\r?\n$/, '');
      workingTreeClean = cleaned.length === 0;
    }
    const diffBase = recordedBaseCommit || baseTip;
    if (diffBase) {
      const wtFiles = listCommittedChangedFiles(worktreePath, diffBase, 'HEAD');
      if (wtFiles.length > 0) {
        changedFiles = Array.from(new Set([...wtFiles, ...changedFiles]));
      }
    }
  }

  const candidateRef =
    headCommit ||
    (branch && repoRoot && branchExistsSync(repoRoot, branch) ? `refs/heads/${branch}` : '');

  if (repoRoot && fs.existsSync(repoRoot) && candidateRef && targetRef) {
    const ancRes = runGitSync(repoRoot, ['merge-base', '--is-ancestor', candidateRef, targetRef]);
    alreadyMerged = ancRes.ok;

    const behindRes = runGitSync(repoRoot, ['rev-list', '--count', `${candidateRef}..${targetRef}`]);
    if (behindRes.ok) {
      commitsBehind = Math.max(0, Number(behindRes.stdout.trim()) || 0);
    }
    const aheadRes = runGitSync(repoRoot, ['rev-list', '--count', `${targetRef}..${candidateRef}`]);
    if (aheadRes.ok) {
      commitsAhead = Math.max(0, Number(aheadRes.stdout.trim()) || 0);
    }

    if (!alreadyMerged) {
      const mt = checkMergeTreeDryRun(repoRoot, targetRef, candidateRef);
      mergeable = mt.mergeable;
      conflictFiles = mt.conflictFiles;
    } else {
      mergeable = true;
      conflictFiles = [];
    }
  }

  const checksStale = Boolean(
    !alreadyMerged &&
      checkedCommit &&
      headCommit &&
      !commitMatches(checkedCommit, headCommit),
  );

  const audit = readAuditImpl(worktreePath, {
    expectedCommit: headCommit,
    proposalAudit: build.audit || null,
  });
  const gate = evaluateAuditGate(proposal, audit, mtCfg);

  let status = 'clean';
  let statusReason = `Clean to merge into ${baseBranch || 'base'}`;

  if (alreadyMerged) {
    status = 'already_merged';
    statusReason = `Already merged into ${baseBranch || 'base'} — ready to finalize & clean up`;
  } else if (!worktreeExists) {
    status = 'missing_worktree';
    statusReason = 'Speculative worktree is missing on disk';
  } else if (inProgressGitOp || !workingTreeClean) {
    status = 'dirty_worktree';
    statusReason = inProgressGitOp
      ? `Worktree has an in-progress git ${inProgressGitOp}`
      : 'Worktree has uncommitted changes';
  } else if (mergeable === false) {
    status = 'conflicted';
    const sample = conflictFiles.slice(0, 3).join(', ');
    statusReason = `Conflicts with ${baseBranch || 'base'}${sample ? ` (${sample})` : ''} — rebase or take over in chat`;
  } else if (checksStale) {
    status = 'checks_stale';
    statusReason = `Branch tip changed since checks passed (${checkedCommit.slice(0, 7)} → ${headCommit.slice(0, 7)}) — heal & re-check`;
  } else if (gate.required && gate.gateStatus !== 'passed') {
    status = 'needs_audit';
    statusReason = gate.gateReason;
  } else if (commitsBehind > 0) {
    status = 'needs_heal';
    statusReason = `${commitsBehind} commit${commitsBehind === 1 ? '' : 's'} behind ${baseBranch || 'base'} — rebase & re-verify before merging`;
  }

  const diffLines = Number(build.mergeReadiness?.committedDiffLines ?? build.diffLines ?? 0) || 0;
  const confidence = Number(proposal.decision?.confidence ?? 0) || 0;

  return {
    proposalId: proposal.id,
    title: proposal.title || proposal.id,
    repoName,
    repoPath: repoRoot,
    repoKey,
    branch,
    baseBranch: baseBranch || 'main',
    baseTip,
    baseCommit: recordedBaseCommit,
    headCommit,
    checkedCommit,
    worktreePath,
    worktreeExists,
    ideaSize: gate.ideaSize,
    riskLevel: gate.riskLevel,
    diffLines,
    confidence,
    createdAt: proposal.createdAt || '',
    files: changedFiles,
    commitsBehind,
    commitsAhead,
    alreadyMerged,
    workingTreeClean,
    inProgressGitOp,
    mergeable,
    conflictFiles,
    checksStale,
    audit,
    auditGateRequired: gate.required,
    auditGateStatus: gate.gateStatus,
    auditGateReason: gate.gateReason,
    healState: build.healState || null,
    status,
    statusReason,
    needsHeal: status === 'needs_heal' || status === 'checks_stale',
    canHeal:
      worktreeExists &&
      workingTreeClean &&
      !inProgressGitOp &&
      !alreadyMerged &&
      (status === 'needs_heal' ||
        status === 'checks_stale' ||
        status === 'conflicted' ||
        (status === 'needs_audit' && commitsBehind > 0)),
    canMergeNow: status === 'clean' || status === 'already_merged',
    astFootprint: null,
    overlapCount: 0,
    overlappingIds: [],
    willRebaseAfterEarlierMerge: false,
    rebaseAfterOrder: null,
    overlapsWithEarlierIds: [],
    order: 0,
  };
}

/**
 * Builds the live AST-ordered Merge Train snapshot across all `ready_branch` proposals.
 */
export function buildMergeTrainSnapshot({
  state = {},
  config = {},
  repo = '',
  now = new Date(),
  astFootprintImpl = queryAstFootprint,
  readAuditImpl = readWorktreeAuditStatus,
} = {}) {
  const mtCfg = normalizeMergeTrainConfig(config.mergeTrain || {});
  const repoFilter = String(repo || '').trim().toLowerCase();
  const proposals = Array.isArray(state.proposals) ? state.proposals : [];

  const matchesRepo = (p) => {
    if (!repoFilter) return true;
    const rn = String(p.repoName || '').trim().toLowerCase();
    const rp = String(p.build?.repoRoot || p.repoPath || '').trim().toLowerCase();
    return rn === repoFilter || rp === repoFilter || path.basename(rp) === repoFilter;
  };

  const readyProposals = proposals.filter((p) => p && p.status === 'ready_branch' && matchesRepo(p));
  const attentionProposals = proposals.filter(
    (p) =>
      p &&
      p.status === 'building' &&
      p.build?.autoVerifyStatus === 'needs_attention' &&
      (p.build?.holdKind === 'stale_checks' ||
        p.build?.holdKind === 'merge_conflict' ||
        p.build?.healState?.status === 'conflict') &&
      matchesRepo(p),
  );

  let astBudget = MAX_AST_LOOKUPS;
  const items = readyProposals.map((p) => {
    const item = inspectReadyBranchTrainState(p, { mergeTrainConfig: mtCfg, readAuditImpl });
    if (astBudget > 0 && item.repoPath && item.files.length > 0 && typeof astFootprintImpl === 'function') {
      astBudget -= 1;
      try {
        item.astFootprint = astFootprintImpl(item.repoPath, item.files) || null;
      } catch {
        item.astFootprint = null;
      }
    }
    return item;
  });

  // Compute pairwise overlaps across ready branches targeting the same (repoKey, baseBranch)
  const pairwiseOverlaps = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (a.repoKey !== b.repoKey || a.baseBranch !== b.baseBranch) continue;
      const conflict = detectPairwiseItemConflict(a, b);
      if (!conflict) continue;
      a.overlapCount += 1;
      b.overlapCount += 1;
      a.overlappingIds.push(b.proposalId);
      b.overlappingIds.push(a.proposalId);
      pairwiseOverlaps.push({
        repoName: a.repoName,
        baseBranch: a.baseBranch,
        itemAId: a.proposalId,
        itemBId: b.proposalId,
        itemATitle: a.title,
        itemBTitle: b.title,
        kind: conflict.kind,
        severity: conflict.severity,
        overlapFiles: conflict.overlapFiles,
        overlapRoutes: conflict.overlapRoutes,
        summary: conflict.summary,
      });
    }
  }

  // Deterministic optimal merge order:
  // 1) Status priority (already_merged -> clean -> needs_heal -> checks_stale -> needs_audit -> dirty/conflicted)
  // 2) Lower AST structural risk (low < medium < high)
  // 3) Smaller diff lines (lowest blast radius lands first, minimizing rebase churn)
  // 4) Fewer pairwise overlaps (independent branches land first at equal blast radius)
  // 5) Higher confidence, then older createdAt
  items.sort((a, b) => {
    const pA = STATUS_PRIORITY[a.status] ?? 9;
    const pB = STATUS_PRIORITY[b.status] ?? 9;
    if (pA !== pB) return pA - pB;
    const rA = RISK_RANK[a.riskLevel] ?? 1;
    const rB = RISK_RANK[b.riskLevel] ?? 1;
    if (rA !== rB) return rA - rB;
    if (a.diffLines !== b.diffLines) return a.diffLines - b.diffLines;
    if (a.overlapCount !== b.overlapCount) return a.overlapCount - b.overlapCount;
    if (a.confidence !== b.confidence) return b.confidence - a.confidence;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });

  const isItemRunnable = (it) =>
    it.status === 'already_merged' ||
    it.status === 'clean' ||
    (mtCfg.autoHeal && (it.status === 'needs_heal' || it.status === 'checks_stale'));

  // Assign 1-based train order and preview rebase chain effects per (repoKey, baseBranch)
  // Only mark `willRebaseAfterEarlierMerge` on runnable items (never on conflicted/blocked rows).
  const earlierRunnableByTarget = new Map();
  for (let idx = 0; idx < items.length; idx += 1) {
    const it = items[idx];
    it.order = idx + 1;
    const targetKey = `${it.repoKey}::${it.baseBranch}`;
    const earlier = earlierRunnableByTarget.get(targetKey) || [];
    const runnable = isItemRunnable(it);
    if (runnable && earlier.length > 0 && it.status !== 'already_merged') {
      it.willRebaseAfterEarlierMerge = true;
      it.rebaseAfterOrder = earlier[earlier.length - 1].order;
      it.overlapsWithEarlierIds = earlier
        .filter((e) => it.overlappingIds.includes(e.proposalId))
        .map((e) => e.proposalId);
    }
    if (runnable && it.status !== 'already_merged') {
      earlier.push(it);
      earlierRunnableByTarget.set(targetKey, earlier);
    }
  }

  const attentionItems = attentionProposals.map((p) => {
    const item = inspectReadyBranchTrainState(p, { mergeTrainConfig: mtCfg, readAuditImpl });
    return {
      proposalId: item.proposalId,
      title: item.title,
      repoName: item.repoName,
      branch: item.branch,
      baseBranch: item.baseBranch,
      status: item.status,
      statusReason: item.statusReason,
      commitsBehind: item.commitsBehind,
      conflictFiles: item.conflictFiles,
      canHeal: item.canHeal,
      healState: item.healState,
    };
  });

  const cleanCount = items.filter((i) => i.status === 'clean').length;
  const alreadyMergedCount = items.filter((i) => i.status === 'already_merged').length;
  const needsHealCount = items.filter((i) => i.status === 'needs_heal').length;
  const staleChecksCount = items.filter((i) => i.status === 'checks_stale').length;
  const needsAuditCount = items.filter((i) => i.status === 'needs_audit').length;
  const conflictedCount = items.filter((i) => i.status === 'conflicted').length;
  const runnableCount = items.filter(isItemRunnable).length;
  const canRunTrainNow = runnableCount > 0;

  let availabilityReason = '';
  if (items.length === 0) {
    availabilityReason = 'No verified branches are ready to merge yet.';
  } else if (!canRunTrainNow) {
    const parts = [];
    if (needsAuditCount > 0) {
      parts.push(
        `${needsAuditCount} branch${needsAuditCount === 1 ? ' requires' : 'es require'} a cross-family audit`,
      );
    }
    if (conflictedCount > 0) {
      parts.push(
        `${conflictedCount} branch${conflictedCount === 1 ? ' conflicts with its base branch' : 'es conflict with their base branch'}`,
      );
    }
    if (!mtCfg.autoHeal && needsHealCount + staleChecksCount > 0) {
      const n = needsHealCount + staleChecksCount;
      parts.push(
        `${n} branch${n === 1 ? ' needs' : 'es need'} rebase/re-check while auto-heal is disabled`,
      );
    }
    availabilityReason =
      parts.length > 0
        ? `Merge train paused: ${parts.join('; ')}.`
        : 'No branches are currently eligible to merge automatically.';
  }

  return {
    updatedAt: (now instanceof Date ? now : new Date()).toISOString(),
    config: mtCfg,
    totalReady: items.length,
    cleanCount,
    alreadyMergedCount,
    needsHealCount,
    staleChecksCount,
    needsAuditCount,
    conflictedCount,
    runnableCount,
    canRunTrainNow,
    availabilityReason,
    overlapCount: pairwiseOverlaps.length,
    pairwiseOverlaps,
    items,
    attentionItems,
  };
}

function resolvePaths(options = {}) {
  return {
    statePath: options.statePath || DEFAULT_STATE_PATH,
    userConfigPath: options.userConfigPath || DEFAULT_USER_CONFIG_PATH,
    defaultsPath: options.defaultsPath || DEFAULTS_PATH,
  };
}

/**
 * Self-healing rebase & Silent Flush re-verification for a speculative worktree branch.
 * - Rebases cleanly onto the live `baseBranch` tip inside the isolated worktree (never touches primary checkout).
 * - On rebase conflict, immediately runs `git rebase --abort`, records exact `conflictFiles`, and returns
 *   `code: 'REBASE_CONFLICT'` with `canTakeOver: true`.
 * - On clean rebase, updates `baseCommit`/`headCommit` and runs `flushWorktreeForProposalAsync` to re-verify tests
 *   and refresh `checkedCommit` / `mergeReadiness`.
 */
export async function healReadyBranch(proposalId, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const env = options.env || process.env;

  const config = loadConfig({ userConfigPath, defaultsPath });
  const state = readState(statePath);
  const proposal = (state.proposals || []).find((p) => p && p.id === proposalId);

  if (!proposal) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  const eligible =
    proposal.status === 'ready_branch' ||
    (proposal.status === 'building' && proposal.build?.autoVerifyStatus === 'needs_attention');
  if (!eligible && options.force !== true) {
    return {
      ok: false,
      code: 'NOT_HEALABLE_STATUS',
      error: `Proposal "${proposalId}" is "${proposal.status}" and cannot be healed right now.`,
    };
  }

  const build = proposal.build || {};
  const worktreePath = String(build.worktreePath || '').trim();
  const repoRoot = String(build.repoRoot || proposal.repoPath || '').trim();
  const baseBranch = String(build.mergeReadiness?.baseBranch || build.baseBranch || '')
    .trim()
    .replace(/^refs\/heads\//, '');

  if (!worktreePath || !isSpecWorktreePath(worktreePath) || !fs.existsSync(worktreePath)) {
    return {
      ok: false,
      code: 'NO_WORKTREE',
      error: `Proposal "${proposalId}" does not have an isolated speculative worktree on disk.`,
    };
  }
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    return {
      ok: false,
      code: 'NO_REPO',
      error: `Repository path not found for proposal "${proposalId}".`,
    };
  }

  const inProgressOp = detectInProgressGitOp(worktreePath);
  if (inProgressOp) {
    return {
      ok: false,
      code: 'GIT_OP_IN_PROGRESS',
      error: `Worktree has an in-progress git ${inProgressOp}; resolve or abort it before healing.`,
    };
  }
  const statusRes = runGitSync(worktreePath, ['status', '--porcelain']);
  if (!statusRes.ok || statusRes.stdout.replace(/\r?\n$/, '').length > 0) {
    return {
      ok: false,
      code: 'DIRTY_WORKTREE',
      error: 'Worktree has uncommitted changes; commit or discard them before healing.',
    };
  }

  const targetRef =
    baseBranch && branchExistsSync(repoRoot, baseBranch)
      ? `refs/heads/${baseBranch}`
      : 'HEAD';
  const baseTipRes = runGitSync(repoRoot, ['rev-parse', targetRef]);
  if (!baseTipRes.ok || !baseTipRes.stdout.trim()) {
    return {
      ok: false,
      code: 'BASE_REF_NOT_FOUND',
      error: `Could not resolve target base branch "${baseBranch || 'HEAD'}".`,
    };
  }
  const baseTip = baseTipRes.stdout.trim();
  const headBeforeRes = runGitSync(worktreePath, ['rev-parse', 'HEAD']);
  const previousHead = headBeforeRes.ok ? headBeforeRes.stdout.trim() : String(build.headCommit || '');
  const previousBaseCommit = String(build.baseCommit || '').trim();

  // Already merged into base?
  if (previousHead && runGitSync(repoRoot, ['merge-base', '--is-ancestor', previousHead, baseTip]).ok) {
    return {
      ok: true,
      healed: false,
      rebased: false,
      alreadyMerged: true,
      headCommit: previousHead,
      baseCommit: baseTip,
      proposal,
      state,
      view: buildViewPayload(state, config, env),
    };
  }

  const behindRes = runGitSync(worktreePath, ['rev-list', '--count', `HEAD..${baseTip}`]);
  const commitsBehind = behindRes.ok ? Math.max(0, Number(behindRes.stdout.trim()) || 0) : 0;
  const checkedCommit = String(build.mergeReadiness?.headCommit || '').trim();
  const checksStale = Boolean(checkedCommit && previousHead && !commitMatches(checkedCommit, previousHead));

  if (
    commitsBehind === 0 &&
    !checksStale &&
    proposal.status === 'ready_branch' &&
    build.mergeReadiness?.clean === true &&
    options.force !== true
  ) {
    return {
      ok: true,
      healed: false,
      rebased: false,
      alreadyUpToDate: true,
      headCommit: previousHead,
      baseCommit: baseTip,
      proposal,
      state,
      view: buildViewPayload(state, config, env),
    };
  }

  let didRebase = false;
  let newHead = previousHead;
  if (commitsBehind > 0) {
    const rebaseEnv = {
      ...env,
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true',
      GIT_TERMINAL_PROMPT: '0',
    };
    const rebaseRes = runGitSync(worktreePath, ['rebase', baseTip], {
      env: rebaseEnv,
      timeoutMs: options.rebaseTimeoutMs || 60000,
    });
    if (!rebaseRes.ok) {
      const unmergedRes = runGitSync(worktreePath, ['diff', '--name-only', '--diff-filter=U']);
      const conflictFiles = unmergedRes.ok
        ? unmergedRes.stdout
            .split(/\r?\n/)
            .map((f) => normalizeRelPath(f))
            .filter(Boolean)
            .slice(0, 12)
        : [];
      // Fail closed: always abort so the worktree is never left in a half-rebased state
      runGitSync(worktreePath, ['rebase', '--abort'], { env: rebaseEnv, timeoutMs: 15000 });
      const sample = conflictFiles.slice(0, 4).join(', ');
      const reason = `Rebase onto ${baseBranch || baseTip.slice(0, 7)} hit conflicts${sample ? ` in ${sample}` : ''}; worktree cleanly restored.`;

      const savedConflict = await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const fresh = readState(statePath);
          const nextProposals = (fresh.proposals || []).map((p) =>
            p.id === proposalId
              ? {
                  ...p,
                  updatedAt: nowIso,
                  build: {
                    ...(p.build || {}),
                    mergeRot: {
                      ...(p.build?.mergeRot || {}),
                      status: 'conflicted',
                      baseBranch: baseBranch || p.build?.baseBranch || 'main',
                      commitsBehind,
                      conflictFiles,
                      checkedAt: nowIso,
                    },
                    healState: {
                      status: 'conflict',
                      attemptedAt: nowIso,
                      baseCommit: baseTip,
                      conflictFiles,
                      reason,
                    },
                  },
                }
              : p,
          );
          return writeState({ ...fresh, proposals: nextProposals }, statePath);
        }),
      );
      const updatedProp = savedConflict.proposals.find((p) => p.id === proposalId) || proposal;
      return {
        ok: false,
        code: 'REBASE_CONFLICT',
        rebased: false,
        canTakeOver: true,
        conflictFiles,
        error: reason,
        proposal: updatedProp,
        state: savedConflict,
        view: buildViewPayload(savedConflict, config, env),
      };
    }

    didRebase = true;
    const headAfterRes = runGitSync(worktreePath, ['rev-parse', 'HEAD']);
    if (headAfterRes.ok && headAfterRes.stdout.trim()) {
      newHead = headAfterRes.stdout.trim();
    }

    await withStateMutationLock(statePath, () =>
      withStateFileLock(statePath, () => {
        const fresh = readState(statePath);
        const nextProposals = (fresh.proposals || []).map((p) =>
          p.id === proposalId
            ? {
                ...p,
                updatedAt: nowIso,
                build: {
                  ...(p.build || {}),
                  baseCommit: baseTip,
                  headCommit: newHead,
                  healState: {
                    status: 'rebased',
                    attemptedAt: nowIso,
                    previousBaseCommit,
                    baseCommit: baseTip,
                    previousHeadCommit: previousHead,
                    headCommit: newHead,
                  },
                },
              }
            : p,
        );
        return writeState({ ...fresh, proposals: nextProposals }, statePath);
      }),
    );
  }

  // Re-run Silent Flush verification so tests & checkedCommit are fresh on top of the new base
  const verifyRes = await flushWorktreeForProposalAsync(proposalId, {
    ...options,
    statePath,
    userConfigPath,
    defaultsPath,
    guardActiveBuilder: false,
    autoCommit: false,
    now,
    env,
  });

  const finishedIso = new Date().toISOString();
  if (!verifyRes.ok || verifyRes.outcome !== 'ready_branch') {
    const failReason =
      verifyRes.verification?.reason ||
      verifyRes.error ||
      'Re-verification failed after rebasing onto updated base branch.';
    let finalState = verifyRes.state || readState(statePath);
    finalState = await withStateMutationLock(statePath, () =>
      withStateFileLock(statePath, () => {
        const fresh = readState(statePath);
        const nextProposals = (fresh.proposals || []).map((p) =>
          p.id === proposalId
            ? {
                ...p,
                build: {
                  ...(p.build || {}),
                  healState: {
                    status: 'verify_failed',
                    attemptedAt: nowIso,
                    finishedAt: finishedIso,
                    baseCommit: baseTip,
                    headCommit: newHead,
                    rebased: didRebase,
                    reason: failReason,
                  },
                },
              }
            : p,
        );
        return writeState({ ...fresh, proposals: nextProposals }, statePath);
      }),
    );
    const updatedProp = finalState.proposals.find((p) => p.id === proposalId) || verifyRes.proposal || proposal;
    return {
      ok: false,
      code: 'VERIFY_FAILED',
      rebased: didRebase,
      outcome: verifyRes.outcome || 'needs_attention',
      error: failReason,
      verification: verifyRes.verification || null,
      proposal: updatedProp,
      state: finalState,
      view: buildViewPayload(finalState, config, env),
    };
  }

  const verifiedHead = String(verifyRes.proposal?.build?.mergeReadiness?.headCommit || newHead || '');
  const savedHealed = await withStateMutationLock(statePath, () =>
    withStateFileLock(statePath, () => {
      const fresh = readState(statePath);
      const nextProposals = (fresh.proposals || []).map((p) =>
        p.id === proposalId
          ? {
              ...p,
              build: {
                ...(p.build || {}),
                baseCommit: baseTip,
                headCommit: verifiedHead || newHead,
                mergeRot: {
                  ...(p.build?.mergeRot || {}),
                  status: 'clean',
                  baseBranch: baseBranch || p.build?.baseBranch || 'main',
                  commitsBehind: 0,
                  conflictFiles: [],
                  checkedAt: finishedIso,
                },
                healState: {
                  status: 'healed',
                  attemptedAt: nowIso,
                  healedAt: finishedIso,
                  previousBaseCommit,
                  baseCommit: baseTip,
                  previousHeadCommit: previousHead,
                  headCommit: verifiedHead || newHead,
                  rebased: didRebase,
                  commitsRebasedOver: commitsBehind,
                },
              },
            }
          : p,
      );
      return writeState({ ...fresh, proposals: nextProposals }, statePath);
    }),
  );
  const finalProposal = savedHealed.proposals.find((p) => p.id === proposalId) || verifyRes.proposal || proposal;
  return {
    ok: true,
    healed: true,
    rebased: didRebase,
    commitsRebasedOver: commitsBehind,
    previousHead,
    headCommit: verifiedHead || newHead,
    baseCommit: baseTip,
    proposal: finalProposal,
    verification: verifyRes.verification || null,
    state: savedHealed,
    view: buildViewPayload(savedHealed, config, env),
  };
}

/**
 * Triggers an on-demand cross-family review (`cross-review.mjs`) for a speculative worktree
 * and records the structured verdict on `proposal.build.audit`.
 */
export async function runProposalCrossAudit(proposalId, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const env = options.env || process.env;
  const config = loadConfig({ userConfigPath, defaultsPath });
  const mtCfg = normalizeMergeTrainConfig(config.mergeTrain || {});
  const state = readState(statePath);
  const proposal = (state.proposals || []).find((p) => p && p.id === proposalId);

  if (!proposal) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }

  const build = proposal.build || {};
  const worktreePath = String(build.worktreePath || '').trim();
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      ok: false,
      code: 'NO_WORKTREE',
      error: `Proposal "${proposalId}" has no worktree on disk to audit.`,
    };
  }

  const headRes = runGitSync(worktreePath, ['rev-parse', 'HEAD']);
  const headCommit = headRes.ok && headRes.stdout.trim()
    ? headRes.stdout.trim()
    : String(build.mergeReadiness?.headCommit || build.headCommit || '');
  const baseCommit = String(build.baseCommit || build.baseBranch || 'HEAD~1').trim();

  const existingAudit = readWorktreeAuditStatus(worktreePath, {
    expectedCommit: headCommit,
    proposalAudit: build.audit || null,
  });
  if (
    options.force !== true &&
    existingAudit.available &&
    existingAudit.fresh &&
    existingAudit.verdict === 'APPROVED'
  ) {
    return {
      ok: true,
      reused: true,
      audit: existingAudit,
      proposal,
      state,
      view: buildViewPayload(state, config, env),
    };
  }

  if (!isAuditExecAllowedInEnv(env, options)) {
    return {
      ok: false,
      code: 'AUDIT_DISABLED_IN_ENV',
      error:
        'Live cross-family audit execution is disabled in this environment (set allowLiveAudit or supply auditExecImpl in tests).',
    };
  }

  const changedFiles = listCommittedChangedFiles(worktreePath, baseCommit, 'HEAD');
  const requestedTier = String(options.tier || '').trim().toLowerCase();
  const validTiers = new Set(['ui', 'api', 'cli', 'lib', 'recheck', 'auto']);
  const effectiveTier = validTiers.has(requestedTier) ? requestedTier : inferAuditTier(proposal, changedFiles);
  const authorFamily =
    String(options.authorFamily || mtCfg.auditAuthorFamily || 'gemini').trim().toLowerCase() === 'claude'
      ? 'claude'
      : 'gemini';
  const timeout = String(options.timeout || mtCfg.auditTimeout || '300s').trim();
  const promptText = `Verify speculative branch "${proposal.title || proposalId}" (${proposal.summary || proposal.rationale || 'speculative implementation'}).`;
  const parentReviewId =
    existingAudit.reviewId && (!existingAudit.fresh || existingAudit.verdict !== 'APPROVED')
      ? existingAudit.reviewId
      : '';

  const cliArgs = [
    'run',
    '--repo',
    worktreePath,
    '--author-family',
    authorFamily,
    '--tier',
    effectiveTier,
    '--diff-base',
    baseCommit,
    '--timeout',
    timeout,
    '--prompt',
    promptText,
    ...(parentReviewId ? ['--parent', parentReviewId] : []),
  ];

  let execResult = null;
  if (typeof options.auditExecImpl === 'function') {
    execResult = await options.auditExecImpl({
      proposalId,
      proposal,
      worktreePath,
      headCommit,
      baseCommit,
      tier: effectiveTier,
      authorFamily,
      timeout,
      parentReviewId,
      args: cliArgs,
    });
  } else {
    const scriptPath = resolveCrossReviewScript(options);
    if (!scriptPath) {
      return {
        ok: false,
        code: 'CROSS_REVIEW_NOT_FOUND',
        error:
          'Could not locate cross-review.mjs. Install the adversarial-subagent-challenger skill or set SPECULATIVE_DEV_CROSS_REVIEW_SCRIPT.',
      };
    }
    const childEnv = {
      ...env,
      SPECULATIVE_DEV_DISABLE: '1',
      THINKING_ARCADE_DISABLE: '1',
      AST_GRAPH_DISABLE_HOOKS: '1',
      AGY_HEADLESS: '1',
    };
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...cliArgs], {
        cwd: worktreePath,
        env: childEnv,
        timeout: 420_000,
        maxBuffer: 10 * 1024 * 1024,
      });
      execResult = { ok: true, exitCode: 0, stdout, stderr };
    } catch (err) {
      execResult = {
        ok: false,
        exitCode: typeof err?.code === 'number' ? err.code : 1,
        stdout: String(err?.stdout || ''),
        stderr: String(err?.stderr || err?.message || ''),
      };
    }
  }

  let audit = null;
  if (execResult && typeof execResult.audit === 'object' && execResult.audit) {
    audit = normalizeAuditRecord(
      {
        ...execResult.audit,
        auditedCommit: execResult.audit.auditedCommit || execResult.audit.git_head || headCommit,
        auditedAt: execResult.audit.auditedAt || now.toISOString(),
        tier: execResult.audit.tier || effectiveTier,
      },
      headCommit,
      'proposal_build',
    );
  } else {
    audit = readWorktreeAuditStatus(worktreePath, { expectedCommit: headCommit });
    if (!audit.available && execResult) {
      const rawOut = `${execResult.stdout || ''}\n${execResult.stderr || ''}`;
      const vMatch = rawOut.match(/Verdict:\s*(APPROVED|REWORK_REQUESTED|VERIFICATION_BLOCKED)/i);
      const idMatch = rawOut.match(/Review ID:\s*([^\s(]+)/i);
      const verdict = vMatch ? vMatch[1].toUpperCase() : execResult.ok ? 'APPROVED' : 'VERIFICATION_BLOCKED';
      audit = normalizeAuditRecord(
        {
          verdict,
          reviewId: idMatch ? idMatch[1].trim() : `audit-${Date.now()}`,
          tier: effectiveTier,
          auditedCommit: headCommit,
          auditedAt: now.toISOString(),
        },
        headCommit,
        'proposal_build',
      );
    }
  }

  const saved = await withStateMutationLock(statePath, () =>
    withStateFileLock(statePath, () => {
      const fresh = readState(statePath);
      const nextProposals = (fresh.proposals || []).map((p) =>
        p.id === proposalId
          ? {
              ...p,
              updatedAt: now.toISOString(),
              build: {
                ...(p.build || {}),
                audit,
              },
            }
          : p,
      );
      return writeState({ ...fresh, proposals: nextProposals }, statePath);
    }),
  );
  const updatedProp = saved.proposals.find((p) => p.id === proposalId) || proposal;
  return {
    ok: audit.verdict !== 'VERIFICATION_BLOCKED',
    reused: false,
    audit,
    proposal: updatedProp,
    state: saved,
    view: buildViewPayload(saved, config, env),
  };
}

/**
 * Executes the AST-ordered Self-Healing Merge Train sequentially:
 * - Merges clean / already-merged items first (via `adoptProposal`, triggering Phase 2 post-merge closure).
 * - Automatically rebases & re-verifies (`healReadyBranch`) subsequent items whose target base branch
 *   moved ahead (including because an earlier train item just merged!).
 * - Stops cleanly on conflict or failed verification for that repo without corrupting the primary checkout
 *   or leaving any worktree mid-rebase.
 */
export async function runMergeTrain(options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const env = options.env || process.env;
  const config = loadConfig({ userConfigPath, defaultsPath });
  const mtCfg = normalizeMergeTrainConfig(config.mergeTrain || {});
  const autoHeal = options.autoHeal !== undefined ? Boolean(options.autoHeal) : mtCfg.autoHeal;
  const maxMerges = Math.max(
    1,
    Math.min(20, Math.round(Number(options.maxMerges || mtCfg.maxMergesPerRun || 8))),
  );
  const dryRun = Boolean(options.dryRun);

  const initialState = readState(statePath);
  const initialTrain = buildMergeTrainSnapshot({
    state: initialState,
    config: { ...config, mergeTrain: { ...mtCfg, autoHeal } },
    repo: options.repo || '',
    now,
    astFootprintImpl: options.astFootprintImpl,
    readAuditImpl: options.readAuditImpl,
  });

  if (dryRun) {
    const planned = [];
    const skipped = [];
    for (const item of initialTrain.items) {
      const runnable =
        item.status === 'already_merged' ||
        item.status === 'clean' ||
        (autoHeal && (item.status === 'needs_heal' || item.status === 'checks_stale'));
      if (runnable && planned.length < maxMerges) {
        planned.push({
          order: item.order,
          proposalId: item.proposalId,
          title: item.title,
          repoName: item.repoName,
          branch: item.branch,
          baseBranch: item.baseBranch,
          status: item.status,
          willHeal:
            item.status === 'needs_heal' ||
            item.status === 'checks_stale' ||
            item.willRebaseAfterEarlierMerge,
        });
      } else {
        skipped.push({
          proposalId: item.proposalId,
          title: item.title,
          repoName: item.repoName,
          status: item.status,
          reason:
            planned.length >= maxMerges && runnable
              ? `Exceeded maxMerges (${maxMerges}) for this run.`
              : item.statusReason,
        });
      }
    }
    return {
      ok: true,
      dryRun: true,
      planned,
      mergedCount: 0,
      healedCount: 0,
      skippedCount: skipped.length,
      failedCount: 0,
      merged: [],
      healed: [],
      skipped,
      failed: [],
      reason: planned.length === 0 ? initialTrain.availabilityReason || 'No mergeable branches in train.' : '',
      mergeTrain: initialTrain,
      state: initialState,
      view: buildViewPayload(initialState, config, env),
    };
  }

  const merged = [];
  const healed = [];
  const skipped = [];
  const failed = [];
  const haltedTargets = new Set();

  for (const plannedItem of initialTrain.items) {
    if (merged.length >= maxMerges) {
      skipped.push({
        proposalId: plannedItem.proposalId,
        title: plannedItem.title,
        repoName: plannedItem.repoName,
        status: plannedItem.status,
        reason: `Reached maxMerges (${maxMerges}) limit for this train run.`,
      });
      continue;
    }

    const targetKey = `${plannedItem.repoKey}::${plannedItem.baseBranch}`;
    if (haltedTargets.has(targetKey)) {
      skipped.push({
        proposalId: plannedItem.proposalId,
        title: plannedItem.title,
        repoName: plannedItem.repoName,
        status: 'halted_by_earlier_failure',
        reason: `Paused after an earlier branch targeting ${plannedItem.repoName}/${plannedItem.baseBranch} failed to heal or merge.`,
      });
      continue;
    }

    // Re-inspect live state before acting (earlier merges in this loop advance baseBranch!)
    const curState = readState(statePath);
    const curProposal = (curState.proposals || []).find((p) => p && p.id === plannedItem.proposalId);
    if (!curProposal || curProposal.status !== 'ready_branch') {
      skipped.push({
        proposalId: plannedItem.proposalId,
        title: plannedItem.title,
        repoName: plannedItem.repoName,
        status: curProposal?.status || 'missing',
        reason: 'Proposal is no longer in ready_branch state.',
      });
      continue;
    }

    let liveItem = inspectReadyBranchTrainState(curProposal, {
      mergeTrainConfig: mtCfg,
      readAuditImpl: options.readAuditImpl,
    });

    if (
      liveItem.status === 'needs_audit' ||
      liveItem.status === 'conflicted' ||
      liveItem.status === 'dirty_worktree' ||
      liveItem.status === 'missing_worktree'
    ) {
      if (liveItem.status === 'conflicted') {
        const nowIso = new Date().toISOString();
        await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const fresh = readState(statePath);
            const nextProposals = (fresh.proposals || []).map((p) =>
              p.id === liveItem.proposalId
                ? {
                    ...p,
                    updatedAt: nowIso,
                    build: {
                      ...(p.build || {}),
                      mergeRot: {
                        ...(p.build?.mergeRot || {}),
                        status: 'conflicted',
                        baseBranch: liveItem.baseBranch,
                        commitsBehind: liveItem.commitsBehind,
                        conflictFiles: liveItem.conflictFiles,
                        checkedAt: nowIso,
                      },
                    },
                  }
                : p,
            );
            return writeState({ ...fresh, proposals: nextProposals }, statePath);
          }),
        );
      }
      skipped.push({
        proposalId: liveItem.proposalId,
        title: liveItem.title,
        repoName: liveItem.repoName,
        status: liveItem.status,
        conflictFiles: liveItem.conflictFiles || [],
        reason: liveItem.statusReason,
      });
      continue;
    }

    if (liveItem.status === 'needs_heal' || liveItem.status === 'checks_stale') {
      if (!autoHeal) {
        skipped.push({
          proposalId: liveItem.proposalId,
          title: liveItem.title,
          repoName: liveItem.repoName,
          status: liveItem.status,
          reason: `${liveItem.statusReason} (auto-heal disabled).`,
        });
        continue;
      }

      const healRes = await healReadyBranch(liveItem.proposalId, {
        ...options,
        statePath,
        userConfigPath,
        defaultsPath,
        now,
        env,
      });
      if (!healRes.ok) {
        failed.push({
          proposalId: liveItem.proposalId,
          title: liveItem.title,
          repoName: liveItem.repoName,
          stage: 'heal',
          code: healRes.code || 'HEAL_FAILED',
          error: healRes.error || 'Self-healing rebase/verification failed.',
          conflictFiles: healRes.conflictFiles || [],
          canTakeOver: Boolean(healRes.canTakeOver),
        });
        haltedTargets.add(targetKey);
        continue;
      }
      if (healRes.healed || healRes.rebased) {
        healed.push({
          proposalId: liveItem.proposalId,
          title: liveItem.title,
          repoName: liveItem.repoName,
          rebased: Boolean(healRes.rebased),
          headCommit: healRes.headCommit || '',
          baseCommit: healRes.baseCommit || '',
        });
      }

      // Re-inspect after heal: if audit gate is enabled, rebasing changes HEAD and requires fresh audit!
      const postHealState = readState(statePath);
      const postHealProp = (postHealState.proposals || []).find((p) => p && p.id === liveItem.proposalId);
      if (postHealProp) {
        liveItem = inspectReadyBranchTrainState(postHealProp, {
          mergeTrainConfig: mtCfg,
          readAuditImpl: options.readAuditImpl,
        });
        if (liveItem.status === 'needs_audit') {
          skipped.push({
            proposalId: liveItem.proposalId,
            title: liveItem.title,
            repoName: liveItem.repoName,
            status: 'needs_audit',
            reason: 'Rebased & verified cleanly onto updated base; fresh cross-family audit required before merging.',
          });
          continue;
        }
      }
    }

    const adoptRes = await withStateMutationLock(statePath, () =>
      withStateFileLock(statePath, () =>
        adoptProposal(liveItem.proposalId, {
          ...options,
          statePath,
          userConfigPath,
          defaultsPath,
          merge: true,
          reason: options.reason || 'Merged via Self-Healing Merge Train',
          now,
          env,
        }),
      ),
    );

    if (!adoptRes.ok) {
      failed.push({
        proposalId: liveItem.proposalId,
        title: liveItem.title,
        repoName: liveItem.repoName,
        stage: 'merge',
        code: adoptRes.code || 'MERGE_FAILED',
        error: adoptRes.error || 'Failed to merge branch.',
      });
      haltedTargets.add(targetKey);
      continue;
    }

    merged.push({
      proposalId: liveItem.proposalId,
      title: liveItem.title,
      repoName: liveItem.repoName,
      branch: adoptRes.branch || liveItem.branch,
      mergedIntoBranch: adoptRes.mergedIntoBranch || liveItem.baseBranch,
      mergeCommit: adoptRes.mergeCommit || '',
      alreadyMerged: Boolean(adoptRes.alreadyMerged),
      federatedClosure: adoptRes.federatedClosure || null,
    });
  }

  const finalState = readState(statePath);
  const finalTrain = buildMergeTrainSnapshot({
    state: finalState,
    config,
    repo: options.repo || '',
    now: new Date(),
    astFootprintImpl: options.astFootprintImpl,
    readAuditImpl: options.readAuditImpl,
  });

  return {
    ok: failed.length === 0 || merged.length > 0,
    dryRun: false,
    mergedCount: merged.length,
    healedCount: healed.length,
    skippedCount: skipped.length,
    failedCount: failed.length,
    merged,
    healed,
    skipped,
    failed,
    reason:
      merged.length === 0 && failed.length === 0
        ? initialTrain.availabilityReason || 'No branches merged.'
        : '',
    mergeTrain: finalTrain,
    state: finalState,
    view: buildViewPayload(finalState, config, env),
  };
}

export { DEFAULT_MERGE_TRAIN_CONFIG, normalizeMergeTrainConfig };
