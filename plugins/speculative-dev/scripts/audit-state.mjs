import fs from 'node:fs';
import path from 'node:path';
import { resolveWorktreeReviewsDirs } from './cross-review-gate.mjs';
import {
  inferIdeaSize,
  normalizeIdeaSize,
  normalizeMergeTrainConfig,
} from './ledger.mjs';

function canonicalPath(targetPath) {
  if (!targetPath) return '';
  const resolved = path.resolve(String(targetPath));
  try {
    return fs.realpathSync(resolved);
  } catch {
    const trailing = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      trailing.unshift(path.basename(cur));
      cur = parent;
      try {
        const realBase = fs.realpathSync(cur);
        return path.join(realBase, ...trailing);
      } catch {
        // continue walking up to nearest existing ancestor
      }
    }
  }
}

export function commitMatches(a, b) {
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

export function isPreOpusCriticRecord(raw) {
  if (!raw || typeof raw !== 'object') return false;
  return (
    raw.same_family === true ||
    raw.pre_opus_critic === true ||
    String(raw.tier || '').trim().toLowerCase() === 'critic'
  );
}

export function normalizeAuditRecord(raw, expectedCommit = '', source = 'worktree_manifest') {
  if (!raw || typeof raw !== 'object' || isPreOpusCriticRecord(raw)) return null;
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
  if (verdict === 'REWORK_REQUESTED') status = 'rework_requested';
  else if (stale) status = 'stale';
  else if (verdict === 'APPROVED') status = 'approved';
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
  const proposalAudit =
    options.proposalAudit && typeof options.proposalAudit === 'object' ? options.proposalAudit : null;

  const candidates = [];
  if (worktreePath && fs.existsSync(worktreePath)) {
    const canonWt = canonicalPath(worktreePath);
    const reviewsDirs = resolveWorktreeReviewsDirs(worktreePath);
    const seenReviewIds = new Set();
    for (const revDir of reviewsDirs) {
      const runsDir = path.join(revDir, 'runs');
      if (!fs.existsSync(runsDir)) continue;
      try {
        const entries = fs
          .readdirSync(runsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
          .map((d) => d.name)
          .sort()
          .reverse();
        const dirMatches = [];
        for (const dirName of entries) {
          const manifestPath = path.join(runsDir, dirName, 'manifest.json');
          if (!fs.existsSync(manifestPath)) continue;
          try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            if (!manifest || manifest.dry_run === true || isPreOpusCriticRecord(manifest)) continue;
            if (manifest.repo_root && canonicalPath(manifest.repo_root) !== canonWt) continue;
            const reviewId = String(manifest.reviewId || manifest.review_id || dirName).trim();
            if (reviewId && seenReviewIds.has(reviewId)) continue;
            const adjReviewMd = path.join(runsDir, dirName, 'review.md');
            const effectiveManifest =
              !manifest.review_md && !manifest.reportPath && fs.existsSync(adjReviewMd)
                ? { ...manifest, review_md: adjReviewMd }
                : manifest;
            const norm = normalizeAuditRecord(effectiveManifest, expectedCommit, 'worktree_manifest');
            if (norm && norm.available) {
              if (reviewId) seenReviewIds.add(reviewId);
              dirMatches.push(norm);
              if (dirMatches.length >= 20) break;
            }
          } catch {
            // ignore unreadable manifest
          }
        }
        candidates.push(...dirMatches);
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

  // Prefer fresh candidates matching expectedCommit first, then newest valid auditedAt.
  // Fail closed when timestamps tie OR either candidate lacks a valid timestamp:
  // prefer REWORK_REQUESTED over APPROVED so a missing timestamp can never mask rework.
  candidates.sort((a, b) => {
    if (a.fresh !== b.fresh) return a.fresh ? -1 : 1;
    const tA = Date.parse(a.auditedAt || '') || 0;
    const tB = Date.parse(b.auditedAt || '') || 0;
    if (tA > 0 && tB > 0 && tA !== tB) return tB - tA;
    const aRework = a.verdict === 'REWORK_REQUESTED';
    const bRework = b.verdict === 'REWORK_REQUESTED';
    if (aRework !== bRework) return aRework ? -1 : 1;
    if (tA !== tB) return tB - tA;
    if (a.source !== b.source) return a.source === 'worktree_manifest' ? -1 : 1;
    return String(b.reviewId).localeCompare(String(a.reviewId));
  });

  return candidates[0];
}

export function evaluateAuditGate(proposal = {}, audit = {}, rawMergeTrainConfig = {}) {
  const mtCfg = normalizeMergeTrainConfig(rawMergeTrainConfig || {});
  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const riskLevel = String(proposal.build?.structuralRisk?.level || 'low').toLowerCase();
  const sizeRequired =
    Array.isArray(mtCfg.requireAuditForSizes) && mtCfg.requireAuditForSizes.includes(ideaSize);
  const riskRequired = Boolean(mtCfg.requireAuditOnHighRisk && riskLevel === 'high');
  const required = sizeRequired || riskRequired;

  let gateStatus = 'not_required';
  let gateReason = '';
  // An unresolved REWORK_REQUESTED verdict MUST continue blocking even after a mechanical rebase
  // changes the commit SHA (making the previous audit "stale"), until a newer APPROVED audit lands.
  const hasUnresolvedRework = Boolean(audit?.available && audit.verdict === 'REWORK_REQUESTED');
  if (hasUnresolvedRework) {
    gateStatus = 'failed';
    gateReason = audit.stale
      ? `Cross-family audit (${audit.reviewId || 'previous'}) requested rework before newer commits — re-audit and pass APPROVED before merging.`
      : `Cross-family audit requested rework${audit.blockingCount ? ` (${audit.blockingCount} blocking)` : ''} — address findings and re-audit before merging.`;
  } else if (required) {
    if (audit?.available && audit.fresh && audit.verdict === 'APPROVED') {
      gateStatus = 'passed';
    } else if (audit?.available && audit.stale) {
      gateStatus = 'stale';
      gateReason = `Audit (${audit.reviewId || 'previous'}) is stale after newer commits — re-audit before merging.`;
    } else if (audit?.available && audit.fresh && audit.verdict === 'VERIFICATION_BLOCKED') {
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
