#!/usr/bin/env node
/**
 * Speculative Dev — Structured Task Specs & Repo Feature Catalog (`spec-store.mjs`)
 * =================================================================================
 *
 * Canonical repo-visible documentation convention for human contributors and AI agents:
 *   - `docs/FEATURES.md`        — Browsable catalog of Shipped Features (synced from
 *                                 `ast-graph` `.intent-graph/overlay.json` + shipped specs),
 *                                 In-Progress & Planned Features (managed by `speculative-dev`),
 *                                 and pointer to `docs/BACKLOG.md` for bugs/polish/other work.
 *   - `docs/features/<slug>.md` — Detailed spec per feature/initiative capturing:
 *                                 Why, What It Does, Non-Goals & Guardrails,
 *                                 Detailed Phased Checklist, Technical Notes, and Verification.
 *   - `docs/BACKLOG.md`         — Unified open checklist for features (linking to
 *                                 `docs/features/<slug>.md` with indented sub-bullets)
 *                                 plus bugs, polish, infra, and other work.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findGitRootFast } from './fast-utils.mjs';

export const FEATURES_INDEX_REL_PATH = 'docs/FEATURES.md';
export const FEATURES_DIR_REL_PATH = 'docs/features';
export const DEFAULT_BACKLOG_REL_PATH = 'docs/BACKLOG.md';

export const SHIPPED_FEATURES_START = '<!-- ast-graph:shipped-features:start -->';
export const SHIPPED_FEATURES_END = '<!-- ast-graph:shipped-features:end -->';
export const PLANNED_FEATURES_START = '<!-- speculative-dev:planned-features:start -->';
export const PLANNED_FEATURES_END = '<!-- speculative-dev:planned-features:end -->';

export const VALID_TASK_KINDS = new Set([
  'feature',
  'architecture',
  'reliability',
  'bugfix',
  'polish',
  'task',
]);

const KIND_LABELS = {
  feature: 'Feature',
  architecture: 'Architecture',
  reliability: 'Reliability',
  bugfix: 'Bugfix',
  polish: 'Polish',
  task: 'Task',
};

const STATUS_LABELS = {
  planned: 'Planned',
  proposed: 'Planned',
  queued: 'Planned',
  todo: 'Planned',
  in_progress: 'In Progress',
  building: 'In Progress',
  ready_branch: 'In Progress',
  shipped: 'Shipped',
  adopted: 'Shipped',
  done: 'Shipped',
};

const SECRET_PATTERNS = [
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

function scrubSpecText(text) {
  let out = String(text || '');
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.source.startsWith('((?:api')) {
      out = out.replace(re, '$1[REDACTED]');
    } else {
      out = out.replace(re, '[REDACTED]');
    }
  }
  return out;
}

function cleanInline(raw, maxLen = 280) {
  const cleaned = scrubSpecText(String(raw || ''))
    .replace(/\r?\n/g, ' ')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  return `${(lastSpace > maxLen * 0.65 ? slice.slice(0, lastSpace) : slice).trimEnd()}...`;
}

function cleanParagraph(raw, maxLen = 900) {
  const cleaned = scrubSpecText(String(raw || ''))
    .replace(/\r\n/g, '\n')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxLen) return cleaned;
  const slice = cleaned.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  return `${(lastSpace > maxLen * 0.7 ? slice.slice(0, lastSpace) : slice).trimEnd()}...`;
}

export function escapeMarkdownHtml(text) {
  // Escape raw HTML angle brackets outside backtick inline code spans so AI-authored
  // titles/notes cannot inject raw HTML tags into rendered Markdown documents.
  const src = String(text || '');
  if (!src.includes('<') && !src.includes('>')) return src;
  return src
    .split(/(`[^`\n]*`)/g)
    .map((part, idx) => (idx % 2 === 1 ? part : part.replace(/</g, '&lt;').replace(/>/g, '&gt;')))
    .join('');
}

export function slugifyFeatureName(raw) {
  const slug = String(raw || '')
    .replace(/<[^>]*>/g, ' ')
    .toLowerCase()
    .replace(/[`'"()[\]{}]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return slug || 'feature-spec';
}

export function inferTaskKind(input = {}) {
  const explicit = String(input?.kind || input?.taskSpec?.kind || '').trim().toLowerCase();
  if (VALID_TASK_KINDS.has(explicit)) return explicit;
  const angle = String(input?.angle || '').trim().toLowerCase();
  const category = String(input?.category || '').trim().toLowerCase();
  const title = String(input?.title || '').toLowerCase();

  if (angle === 'bold_feature' || angle === 'creative_leverage' || angle === 'cross_repo_synergy') {
    return 'feature';
  }
  if (angle === 'adversarial_challenge' || angle === 'cross_session_pattern') {
    return 'architecture';
  }
  if (angle === 'structural_health' || angle === 'review_debt' || angle === 'reliability_guard') {
    return 'reliability';
  }
  if (category === 'bug' || /\b(fix|bug|crash|broken|regression|race|leak)\b/.test(title)) {
    return 'bugfix';
  }
  if (/\b(polish|cleanup|style|copy|layout|spacing|ux)\b/.test(title)) {
    return 'polish';
  }
  if (/\b(refactor|migrate|schema|contract|architecture|protocol)\b/.test(title)) {
    return 'architecture';
  }
  if (category === 'roadmap' || angle === 'roadmap_unblocked' || angle === 'backlog_milestone') {
    return 'feature';
  }
  return 'feature';
}

function normalizeStringList(rawList, { maxItems = 6, maxLen = 240 } = {}) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    const text = cleanInline(
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? entry.text || entry.title || entry.summary || ''
          : '',
      maxLen,
    ).replace(/^[-*•]\s*/, '');
    if (!text || text.length < 4) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeChecklist(rawList, { maxItems = 12 } = {}) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    if (!entry) continue;
    let phase = '';
    let title = '';
    let detail = '';
    let done = false;
    if (typeof entry === 'string') {
      const m = entry.trim().match(/^\[([ xX])\]\s*(.+)$/);
      const body = m ? m[2] : entry.trim();
      done = Boolean(m && m[1].toLowerCase() === 'x');
      const colonIdx = body.indexOf(':');
      if (colonIdx > 3 && colonIdx < 80) {
        title = cleanInline(body.slice(0, colonIdx).replace(/^\*\*|\*\*$/g, ''), 120);
        detail = cleanInline(body.slice(colonIdx + 1), 280);
      } else {
        title = cleanInline(body, 140);
      }
    } else if (typeof entry === 'object') {
      phase = cleanInline(entry.phase || '', 80);
      title = cleanInline(entry.title || entry.step || entry.name || '', 140);
      detail = cleanInline(entry.detail || entry.description || entry.scope || '', 300);
      done = Boolean(entry.done === true || entry.completed === true || entry.status === 'done');
      if (!title && detail) {
        title = detail.slice(0, 110);
        detail = '';
      }
    }
    if (!title || title.length < 3) continue;
    const key = `${phase.toLowerCase()}|${title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...(phase ? { phase } : {}),
      title,
      ...(detail ? { detail } : {}),
      done,
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeSpecRelPath(raw) {
  if (typeof raw !== 'string') return '';
  let cleaned = raw.trim().replace(/\\/g, '/');
  if (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned) || cleaned.includes('\0')) {
    return '';
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) return '';
  const norm = parts.join('/');
  if (!/\.md$/i.test(norm)) return '';
  if (!/^docs\//i.test(norm)) return '';
  return norm;
}

export function resolveFeatureSpecRelPath(itemOrSlug) {
  if (typeof itemOrSlug === 'string') {
    const existing = normalizeSpecRelPath(itemOrSlug);
    if (existing) return existing;
    return `${FEATURES_DIR_REL_PATH}/${slugifyFeatureName(itemOrSlug)}.md`;
  }
  const explicit =
    normalizeSpecRelPath(itemOrSlug?.specPath) ||
    normalizeSpecRelPath(itemOrSlug?.taskSpec?.specPath);
  if (explicit) return explicit;
  const base = itemOrSlug?.slug || itemOrSlug?.key || itemOrSlug?.title || 'feature-spec';
  return `${FEATURES_DIR_REL_PATH}/${slugifyFeatureName(base)}.md`;
}

/**
 * Normalizes a structured `taskSpec` object from LLM output, stored state, or user input.
 * When `options.synthesize === true`, fills missing sections cleanly from fallback fields
 * (`impactSummary`, `technicalNotes`, `files`, `testHint`) so exported specs are never sparse.
 */
export function normalizeTaskSpec(raw, fallbackContext = {}, options = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallbackContext && typeof fallbackContext === 'object' ? fallbackContext : {};
  const synthesize = Boolean(options.synthesize);

  let why = cleanParagraph(src.why || '', 700);
  if (!why && synthesize) {
    why = cleanParagraph(fb.impactSummary || fb.rationale || fb.summary || '', 700);
  }

  let whatItDoes = normalizeStringList(src.whatItDoes || src.capabilities || [], {
    maxItems: 8,
    maxLen: 260,
  });
  if (whatItDoes.length === 0 && synthesize) {
    const rawNotes = cleanParagraph(fb.technicalNotes || fb.implementationSketch || '', 600);
    if (rawNotes) {
      const stripped = rawNotes.replace(/^what'?s new:\s*/i, '').trim();
      const sentences = stripped
        .split(/(?<=[.!?])\s+/)
        .map((s) => cleanInline(s, 220))
        .filter((s) => s.length >= 12)
        .slice(0, 3);
      whatItDoes = sentences.length > 0 ? sentences : [cleanInline(fb.title || stripped, 220)];
    } else if (fb.title) {
      whatItDoes = [cleanInline(`Delivers ${fb.title}`, 220)];
    }
  }

  let checklist = normalizeChecklist(src.checklist || src.phases || src.steps || [], { maxItems: 12 });
  if (checklist.length === 0 && synthesize) {
    const files = Array.isArray(fb.files) ? fb.files.filter(Boolean).slice(0, 4) : [];
    const synthesized = [];
    if (files.length > 0) {
      synthesized.push({
        phase: 'Phase 1: Core Implementation',
        title: `Implement scoped changes in ${files.slice(0, 3).join(', ')}`,
        detail: cleanInline(
          String(fb.technicalNotes || fb.implementationSketch || fb.title || '').replace(/^what'?s new:\s*/i, ''),
          240,
        ),
        done: false,
      });
    } else if (fb.title) {
      synthesized.push({
        phase: 'Phase 1: Core Implementation',
        title: cleanInline(`Implement ${fb.title}`, 140),
        detail: cleanInline(fb.technicalNotes || fb.impactSummary || '', 240),
        done: false,
      });
    }
    synthesized.push({
      phase: 'Phase 2: Verification & Docs',
      title: 'Add or update targeted tests and update repo docs',
      detail: fb.targetedTestCommand || fb.testHint
        ? `Run ${cleanInline(fb.targetedTestCommand || fb.testHint, 160)} and verify clean merge readiness.`
        : 'Run targeted automated tests and verify behavior end-to-end.',
      done: false,
    });
    checklist = synthesized;
  }

  const nonGoals = normalizeStringList(src.nonGoals || src.guardrails || [], {
    maxItems: 5,
    maxLen: 220,
  });

  let verification = normalizeStringList(src.verification || src.acceptanceCriteria || [], {
    maxItems: 6,
    maxLen: 240,
  });
  if (verification.length === 0 && synthesize) {
    const cmd = cleanInline(fb.targetedTestCommand || fb.testHint || '', 200);
    if (cmd) {
      verification.push(`Automated tests pass: \`${cmd}\``);
    } else {
      verification.push('Targeted unit/integration tests pass for all touched files.');
    }
    verification.push('Opposite-family cross-model review clears live product verification and technical audit.');
  }

  const specPath = normalizeSpecRelPath(src.specPath || fb.specPath || '');
  const savedAt =
    typeof src.savedAt === 'string' && src.savedAt.trim()
      ? src.savedAt.trim()
      : typeof fb.specSavedAt === 'string' && fb.specSavedAt.trim()
        ? fb.specSavedAt.trim()
        : '';

  if (!why && whatItDoes.length === 0 && checklist.length === 0 && nonGoals.length === 0 && verification.length === 0) {
    return null;
  }

  return {
    kind: inferTaskKind({ ...fb, kind: src.kind }),
    why,
    whatItDoes,
    checklist,
    ...(nonGoals.length > 0 ? { nonGoals } : {}),
    ...(verification.length > 0 ? { verification } : {}),
    ...(specPath ? { specPath } : {}),
    ...(savedAt ? { savedAt } : {}),
  };
}

export function hasRichTaskSpec(item) {
  const ts = item?.taskSpec;
  if (!ts || typeof ts !== 'object') return false;
  return Boolean(
    typeof ts.why === 'string' &&
      ts.why.trim().length >= 16 &&
      Array.isArray(ts.whatItDoes) &&
      ts.whatItDoes.length > 0 &&
      Array.isArray(ts.checklist) &&
      ts.checklist.length > 0,
  );
}

export function mergeTaskSpecs(existingSpec, incomingSpec) {
  const prev = normalizeTaskSpec(existingSpec) || null;
  const next = normalizeTaskSpec(incomingSpec) || null;
  if (!prev) return next;
  if (!next) return prev;

  // Preserve done states from existing checklist items matching by normalized title
  const doneByTitle = new Map();
  for (const step of prev.checklist || []) {
    if (step?.done && step?.title) {
      doneByTitle.set(step.title.toLowerCase(), true);
    }
  }
  const mergedChecklist = (next.checklist.length > 0 ? next.checklist : prev.checklist).map((step) => ({
    ...step,
    done: Boolean(step.done || doneByTitle.get(String(step.title || '').toLowerCase())),
  }));

  return {
    kind: next.kind || prev.kind || 'feature',
    why: next.why || prev.why || '',
    whatItDoes: next.whatItDoes.length > 0 ? next.whatItDoes : prev.whatItDoes,
    checklist: mergedChecklist,
    ...(next.nonGoals?.length
      ? { nonGoals: next.nonGoals }
      : prev.nonGoals?.length
        ? { nonGoals: prev.nonGoals }
        : {}),
    ...(next.verification?.length
      ? { verification: next.verification }
      : prev.verification?.length
        ? { verification: prev.verification }
        : {}),
    ...(next.specPath || prev.specPath ? { specPath: next.specPath || prev.specPath } : {}),
    ...(next.savedAt || prev.savedAt ? { savedAt: next.savedAt || prev.savedAt } : {}),
  };
}

function resolveStatusLabel(rawStatus) {
  const key = String(rawStatus || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return STATUS_LABELS[key] || 'Planned';
}

/**
 * Renders a Turflight-grade Markdown specification for `docs/features/<slug>.md`.
 */
export function renderFeatureSpecMarkdown(item = {}, options = {}) {
  const title = cleanInline(item.title || 'Untitled Task Spec', 140);
  const spec = normalizeTaskSpec(item.taskSpec || item, item, { synthesize: true });
  const statusLabel = resolveStatusLabel(options.status || item.status || 'planned');
  const kindLabel = KIND_LABELS[spec.kind] || 'Feature';
  const size = String(item.ideaSize || '').trim().toUpperCase();
  const nowDate = ((options.now instanceof Date && Number.isFinite(options.now.getTime()))
    ? options.now
    : new Date()
  )
    .toISOString()
    .slice(0, 10);
  const files = Array.isArray(item.files) ? item.files.filter(Boolean).slice(0, 12) : [];
  const symbols = Array.isArray(item.astSymbols) ? item.astSymbols.slice(0, 8) : [];
  const techNotes = cleanParagraph(item.technicalNotes || item.implementationSketch || '', 1400);
  const challengeNote = cleanInline(item.challengeNote || '', 260);
  const mergeCommit = typeof options.mergeCommit === 'string' && options.mergeCommit.trim()
    ? options.mergeCommit.trim().slice(0, 12)
    : typeof item.build?.mergeCommit === 'string' && item.build.mergeCommit.trim()
      ? item.build.mergeCommit.trim().slice(0, 12)
      : '';

  const lines = [
    `# ${escapeMarkdownHtml(title)}`,
    '',
    `**Status:** ${statusLabel}  `,
    `**Kind:** ${kindLabel}${size ? ` | **Size:** \`${size}\`` : ''}  `,
    `**Tracked In:** [docs/FEATURES.md](../FEATURES.md) | [docs/BACKLOG.md](../BACKLOG.md)  `,
    `**Last Updated:** ${nowDate}${item.id ? ` | **Proposal ID:** \`${item.id}\`` : ''}${mergeCommit ? ` | **Shipped Commit:** \`${mergeCommit}\`` : ''}`,
  ];
  if (item.branchContext) {
    lines.push(`**Branch Context:** \`${cleanInline(item.branchContext, 80)}\``);
  }
  lines.push('', '---', '');

  lines.push('## 1. Why', '');
  lines.push(escapeMarkdownHtml(spec.why || cleanParagraph(item.impactSummary || item.rationale || `Addresses ${title}.`, 700)));
  if (challengeNote) {
    lines.push('', `> **Design Challenge:** ${escapeMarkdownHtml(challengeNote)}`);
  }
  lines.push('');

  lines.push('## 2. What It Does', '');
  for (const bullet of spec.whatItDoes) {
    lines.push(`- ${escapeMarkdownHtml(bullet)}`);
  }
  lines.push('');

  let sectionNum = 3;
  if (Array.isArray(spec.nonGoals) && spec.nonGoals.length > 0) {
    lines.push(`## ${sectionNum}. Non-Goals & Guardrails`, '');
    for (const ng of spec.nonGoals) {
      lines.push(`- ${escapeMarkdownHtml(ng)}`);
    }
    lines.push('');
    sectionNum += 1;
  }

  lines.push(`## ${sectionNum}. Detailed Checklist`, '');
  const allDone = statusLabel === 'Shipped' && options.checkOffOnShip !== false;
  const hasPhases = spec.checklist.some((s) => Boolean(s.phase));
  if (hasPhases) {
    const phaseOrder = [];
    const byPhase = new Map();
    for (const step of spec.checklist) {
      const pName = step.phase || 'Implementation';
      if (!byPhase.has(pName)) {
        byPhase.set(pName, []);
        phaseOrder.push(pName);
      }
      byPhase.get(pName).push(step);
    }
    for (const pName of phaseOrder) {
      lines.push(`### ${escapeMarkdownHtml(pName)}`);
      for (const step of byPhase.get(pName)) {
        const mark = allDone || step.done ? 'x' : ' ';
        const detailPart = step.detail ? `: ${escapeMarkdownHtml(step.detail)}` : '';
        lines.push(`- [${mark}] **${escapeMarkdownHtml(step.title)}**${detailPart}`);
      }
      lines.push('');
    }
  } else {
    for (const step of spec.checklist) {
      const mark = allDone || step.done ? 'x' : ' ';
      const detailPart = step.detail ? `: ${escapeMarkdownHtml(step.detail)}` : '';
      lines.push(`- [${mark}] **${escapeMarkdownHtml(step.title)}**${detailPart}`);
    }
    lines.push('');
  }
  sectionNum += 1;

  lines.push(`## ${sectionNum}. Technical Notes & Target Scope`, '');
  if (techNotes) {
    lines.push(escapeMarkdownHtml(techNotes), '');
  }
  if (files.length > 0) {
    lines.push(`- **Target Files:** ${files.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (symbols.length > 0) {
    const symText = symbols
      .map((s) => `\`${s.name}\` (${s.filePath}${s.startLine ? `#L${s.startLine}` : ''})`)
      .join(', ');
    lines.push(`- **Key AST Symbols:** ${symText}`);
  }
  if (item.astBlastRadius?.summary) {
    lines.push(`- **AST Blast Radius:** ${escapeMarkdownHtml(cleanInline(item.astBlastRadius.summary, 240))}`);
  }
  if (files.length === 0 && !techNotes) {
    lines.push('- Target modules to be confirmed during implementation.');
  }
  lines.push('');
  sectionNum += 1;

  lines.push(`## ${sectionNum}. Verification & Acceptance Criteria`, '');
  for (const v of spec.verification || []) {
    const mark = allDone ? 'x' : ' ';
    lines.push(`- [${mark}] ${escapeMarkdownHtml(v)}`);
  }
  lines.push('');

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Formats a proposal's structured `taskSpec` for builder prompts and `.speculative-brief.md`.
 */
export function formatTaskSpecForPrompt(item = {}) {
  const spec = normalizeTaskSpec(item.taskSpec || item, item, { synthesize: false });
  if (!spec) return '';
  const blocks = [];
  if (spec.why) {
    blocks.push(`Why:\n${spec.why}`);
  }
  if (spec.whatItDoes.length > 0) {
    blocks.push(`What it does:\n${spec.whatItDoes.map((b) => `- ${b}`).join('\n')}`);
  }
  if (spec.nonGoals?.length) {
    blocks.push(`Non-goals & guardrails:\n${spec.nonGoals.map((g) => `- ${g}`).join('\n')}`);
  }
  if (spec.checklist.length > 0) {
    const checkLines = spec.checklist.map((step) => {
      const mark = step.done ? 'x' : ' ';
      const prefix = step.phase ? `[${step.phase}] ` : '';
      return `- [${mark}] ${prefix}${step.title}${step.detail ? `: ${step.detail}` : ''}`;
    });
    blocks.push(`Detailed checklist:\n${checkLines.join('\n')}`);
  }
  if (spec.verification?.length) {
    blocks.push(`Verification criteria:\n${spec.verification.map((v) => `- ${v}`).join('\n')}`);
  }
  return blocks.join('\n\n');
}

/**
 * Parses a `docs/features/<slug>.md` document back into structured metadata + `taskSpec`.
 */
export function parseFeatureSpecMarkdown(rawText, relPath = '') {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  let title = '';
  let status = 'Planned';
  let kind = 'feature';
  let ideaSize = '';
  let proposalId = '';

  for (const line of lines.slice(0, 20)) {
    if (!title) {
      const h1 = line.match(/^#\s+(.+)$/);
      if (h1) title = h1[1].trim();
    }
    const stMatch = line.match(/\*\*Status:\*\*\s*([A-Za-z ]+)/i);
    if (stMatch) status = stMatch[1].trim();
    const kindMatch = line.match(/\*\*Kind:\*\*\s*([A-Za-z]+)/i);
    if (kindMatch) {
      const k = kindMatch[1].trim().toLowerCase();
      if (VALID_TASK_KINDS.has(k)) kind = k;
    }
    const sizeMatch = line.match(/\*\*Size:\*\*\s*`?(XS|S|M|L|XL)`?/i);
    if (sizeMatch) ideaSize = sizeMatch[1].toUpperCase();
    const propMatch = line.match(/\*\*Proposal ID:\*\*\s*`?([a-zA-Z0-9_-]+)`?/i);
    if (propMatch) proposalId = propMatch[1].trim();
  }

  const sections = {};
  let currentKey = '';
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (currentKey) sections[currentKey].push(line);
      continue;
    }
    if (!inFence) {
      const h2 = line.match(/^##\s+(?:\d+\.\s*)?(.+)$/);
      if (h2) {
        const heading = h2[1].trim().toLowerCase();
        if (heading.includes('non-goal') || heading.includes('non goal') || heading.includes('guardrail') || heading.includes('law')) {
          currentKey = 'nonGoals';
        } else if (heading.includes('why') || heading.includes('summary') || heading.includes('goal')) {
          currentKey = 'why';
        } else if (heading.includes('what it does') || heading.includes('capabilities')) {
          currentKey = 'whatItDoes';
        } else if (heading.includes('checklist') || heading.includes('roadmap') || heading.includes('phase') || heading.includes('plan')) {
          currentKey = 'checklist';
        } else if (heading.includes('technical') || heading.includes('architecture') || heading.includes('scope')) {
          currentKey = 'technical';
        } else if (heading.includes('verification') || heading.includes('acceptance')) {
          currentKey = 'verification';
        } else {
          currentKey = '';
        }
        if (currentKey && !sections[currentKey]) sections[currentKey] = [];
        continue;
      }
    }
    if (currentKey) sections[currentKey].push(line);
  }

  const whyLines = (sections.why || [])
    .filter((l) => !l.trim().startsWith('> **Design Challenge:**'))
    .join('\n')
    .trim();
  const whatItDoes = (sections.whatItDoes || [])
    .map((l) => l.match(/^\s*[-*]\s+(.+)$/)?.[1] || '')
    .filter(Boolean);
  const nonGoals = (sections.nonGoals || [])
    .map((l) => l.match(/^\s*[-*]\s+(.+)$/)?.[1] || '')
    .filter(Boolean);

  const checklist = [];
  let activePhase = '';
  for (const line of sections.checklist || []) {
    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      activePhase = h3[1].trim();
      continue;
    }
    const cb = line.match(/^\s*[-*]\s*\[([ xX])\]\s+(.+)$/);
    if (!cb) continue;
    const done = cb[1].toLowerCase() === 'x';
    const body = cb[2].trim();
    const boldMatch = body.match(/^\*\*(.+?)\*\*\s*(?::\s*(.*))?$/);
    if (boldMatch) {
      checklist.push({
        ...(activePhase ? { phase: activePhase } : {}),
        title: boldMatch[1].trim(),
        ...(boldMatch[2]?.trim() ? { detail: boldMatch[2].trim() } : {}),
        done,
      });
    } else {
      checklist.push({
        ...(activePhase ? { phase: activePhase } : {}),
        title: body,
        done,
      });
    }
  }

  const verification = (sections.verification || [])
    .map((l) => l.match(/^\s*[-*]\s*(?:\[[ xX]\]\s*)?(.+)$/)?.[1] || '')
    .filter(Boolean);

  const files = [];
  for (const line of sections.technical || []) {
    if (/\*\*Target Files:\*\*/i.test(line)) {
      const matches = line.matchAll(/`([^`]+)`/g);
      for (const m of matches) {
        if (m[1] && !files.includes(m[1])) files.push(m[1]);
      }
    }
  }

  const doneSteps = checklist.filter((s) => s.done).length;
  const specPath = normalizeSpecRelPath(relPath);
  const taskSpec = normalizeTaskSpec({
    kind,
    why: whyLines,
    whatItDoes,
    checklist,
    nonGoals,
    verification,
    ...(specPath ? { specPath } : {}),
  });

  return {
    title: title || path.basename(relPath || 'feature-spec', '.md'),
    slug: path.basename(relPath || 'feature-spec', '.md'),
    specPath,
    status: resolveStatusLabel(status),
    kind,
    ideaSize,
    proposalId,
    files,
    doneSteps,
    totalSteps: checklist.length,
    taskSpec,
  };
}

// ---------------------------------------------------------------------------
// Safe Repo Path Resolution, Containment & Atomic Writes
// ---------------------------------------------------------------------------

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function resolvePrimaryRepoFromPath(repoPath) {
  const gitRoot = findGitRootFast(repoPath);
  if (!gitRoot) return '';
  try {
    const common = execFileSync('git', ['-C', gitRoot, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }).trim();
    if (common) {
      const absCommon = path.resolve(gitRoot, common);
      if (path.basename(absCommon) === '.git') {
        return path.dirname(absCommon);
      }
    }
  } catch {
    // fallback to gitRoot
  }
  return gitRoot;
}

function hasSymlinkInRelativePath(baseDir, relPath) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  let cur = baseDir;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    if (!fs.existsSync(cur)) {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) return true;
      } catch {
        // non-existent segment safe to create below baseDir
      }
      break;
    }
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function inspectGitFileState(rootDir, relPath) {
  let dirty = false;
  let tracked = false;
  try {
    execFileSync('git', ['-C', rootDir, 'ls-files', '--error-unmatch', '--', relPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    tracked = true;
  } catch {
    tracked = false;
  }
  try {
    const st = execFileSync('git', ['-C', rootDir, 'status', '--porcelain', '--', relPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    }).trim();
    dirty = Boolean(st);
  } catch {
    dirty = false;
  }
  return { tracked, dirty };
}

function writeFileAtomicSafe(absPath, content) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.spec-doc-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function resolveSafeRepoTarget(repoPath, rawRelPath, options = {}) {
  const baseInput = options.targetDir || repoPath;
  if (typeof baseInput !== 'string' || !baseInput.trim() || baseInput.includes('\0')) {
    return { ok: false, code: 'INVALID_REPO', error: 'Repository path is required.' };
  }
  const absInput = path.resolve(baseInput.trim());
  if (!fs.existsSync(absInput)) {
    return { ok: false, code: 'INVALID_REPO', error: 'Repository path does not exist.' };
  }
  const rootDir = options.targetDir
    ? findGitRootFast(absInput) || absInput
    : resolvePrimaryRepoFromPath(absInput) || findGitRootFast(absInput);
  if (!rootDir || !fs.existsSync(rootDir)) {
    return { ok: false, code: 'INVALID_REPO', error: 'Target path is not inside a valid git repository.' };
  }
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim() || rawRelPath.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', error: 'Target relative path is invalid.' };
  }
  let cleaned = rawRelPath.trim().replace(/\\/g, '/');
  if (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  if (cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)) {
    return { ok: false, code: 'INVALID_PATH', error: 'Target path must be repo-relative.' };
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    return { ok: false, code: 'INVALID_PATH', error: 'Path traversal segments are forbidden.' };
  }
  const relPath = parts.join('/');
  if (!/\.md$/i.test(relPath)) {
    return { ok: false, code: 'INVALID_PATH', error: 'Spec and catalog paths must be Markdown (.md) files.' };
  }
  if (/^\.(?:git|worktrees|ast-graph|cross-reviews|intent-graph|speculative)\//i.test(relPath)) {
    return { ok: false, code: 'INVALID_PATH', error: `Refusing to write to protected path "${relPath}".` };
  }
  if (hasSymlinkInRelativePath(rootDir, relPath)) {
    return { ok: false, code: 'UNSAFE_FILE', error: `Refusing to follow symlink at "${relPath}".` };
  }
  const absPath = path.resolve(rootDir, relPath);
  const relCheck = path.relative(rootDir, absPath);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return { ok: false, code: 'PATH_OUTSIDE_REPO', error: 'Target path escapes repository root.' };
  }
  let exists = false;
  if (fs.existsSync(absPath)) {
    exists = true;
    try {
      const realRoot = fs.realpathSync(rootDir);
      const realFile = fs.realpathSync(absPath);
      const realRel = path.relative(realRoot, realFile);
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return { ok: false, code: 'PATH_OUTSIDE_REPO', error: 'Resolved path escapes repository root.' };
      }
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) {
        return { ok: false, code: 'UNSAFE_FILE', error: 'Target file must be a regular file <= 512KB.' };
      }
    } catch {
      return { ok: false, code: 'STAT_FAILED', error: 'Failed to verify target file.' };
    }
  }
  const gitState = inspectGitFileState(rootDir, relPath);
  return { ok: true, rootDir, absPath, relPath, exists, ...gitState };
}

/**
 * Fast read-only scan of a repo's `docs/FEATURES.md`, `docs/features/*.md`, and `docs/BACKLOG.md`.
 */
export function inspectRepoFeatureDocs(repoPath) {
  if (typeof repoPath !== 'string' || !repoPath.trim() || repoPath.includes('\0')) {
    return null;
  }
  const abs = path.resolve(repoPath.trim());
  const rootDir = resolvePrimaryRepoFromPath(abs) || findGitRootFast(abs);
  if (!rootDir || !fs.existsSync(rootDir)) return null;

  const featuresIndexAbs = path.join(rootDir, FEATURES_INDEX_REL_PATH);
  const hasFeaturesIndex =
    fs.existsSync(featuresIndexAbs) && !hasSymlinkInRelativePath(rootDir, FEATURES_INDEX_REL_PATH);

  let backlogPath = '';
  for (const rel of [DEFAULT_BACKLOG_REL_PATH, 'BACKLOG.md']) {
    const absBl = path.join(rootDir, rel);
    if (fs.existsSync(absBl) && !hasSymlinkInRelativePath(rootDir, rel)) {
      backlogPath = rel;
      break;
    }
  }

  const featureSpecs = [];
  const specsDirAbs = path.join(rootDir, FEATURES_DIR_REL_PATH);
  if (fs.existsSync(specsDirAbs) && !hasSymlinkInRelativePath(rootDir, FEATURES_DIR_REL_PATH)) {
    try {
      const entries = fs.readdirSync(specsDirAbs, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
        const rel = `${FEATURES_DIR_REL_PATH}/${entry.name}`;
        if (hasSymlinkInRelativePath(rootDir, rel)) continue;
        const fileAbs = path.join(specsDirAbs, entry.name);
        try {
          const st = fs.lstatSync(fileAbs);
          if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
          const raw = fs.readFileSync(fileAbs, 'utf8');
          const parsed = parseFeatureSpecMarkdown(raw, rel);
          featureSpecs.push(parsed);
        } catch {
          // ignore unreadable spec
        }
      }
    } catch {
      // ignore
    }
  }
  featureSpecs.sort((a, b) => a.title.localeCompare(b.title));

  return {
    repoRoot: rootDir,
    repoName: path.basename(rootDir),
    hasFeaturesIndex,
    featuresIndexPath: hasFeaturesIndex ? FEATURES_INDEX_REL_PATH : '',
    hasBacklog: Boolean(backlogPath),
    backlogPath,
    featureSpecs,
  };
}

function joinClauses(items = [], maxItems = 2, maxLen = 240) {
  const joined = (Array.isArray(items) ? items : [])
    .slice(0, maxItems)
    .map((s) => String(s || '').replace(/[.!?]+\s*$/, '').trim())
    .filter(Boolean)
    .join('; ');
  return cleanInline(joined, maxLen);
}

function extractShippedSectionSlugs(featuresContent = '') {
  const text = String(featuresContent || '').replace(/\r\n/g, '\n');
  const startIdx = text.indexOf(SHIPPED_FEATURES_START);
  const endIdx = text.indexOf(SHIPPED_FEATURES_END);
  if (startIdx < 0 || endIdx <= startIdx) return new Set();
  const body = text.slice(startIdx, endIdx);
  const slugs = new Set();
  for (const m of body.matchAll(/features\/([a-z0-9._-]+)\.md/gi)) {
    if (m[1]) slugs.add(m[1].toLowerCase());
  }
  return slugs;
}

function renderManagedPlannedSection(specs = [], alreadyListedShippedSlugs = new Set()) {
  const planned = specs.filter((s) => s.status !== 'Shipped');
  const shippedSpecs = specs.filter(
    (s) => s.status === 'Shipped' && !alreadyListedShippedSlugs.has(String(s.slug || '').toLowerCase()),
  );
  const lines = [PLANNED_FEATURES_START];

  if (planned.length === 0) {
    lines.push('_No planned feature specs recorded in `docs/features/` yet. Save an AI task spec or add one via Speculative Dev._');
  } else {
    for (const s of planned) {
      const relFromDocs = s.specPath.replace(/^docs\//i, '');
      const progress = s.totalSteps > 0 ? ` · ${s.doneSteps}/${s.totalSteps} steps` : '';
      const sizeTag = s.ideaSize ? ` · \`${s.ideaSize}\`` : '';
      const whySnippet = escapeMarkdownHtml(cleanInline(s.taskSpec?.why || '', 220));
      const whatSnippet = escapeMarkdownHtml(joinClauses(s.taskSpec?.whatItDoes || [], 2, 240));
      lines.push(`- **[${escapeMarkdownHtml(s.title)}](${relFromDocs})** _(${s.status}${sizeTag}${progress})_`);
      if (whySnippet) lines.push(`  - **Why:** ${whySnippet}`);
      if (whatSnippet) lines.push(`  - **What it does:** ${whatSnippet}`);
    }
  }

  if (shippedSpecs.length > 0) {
    lines.push('', '### Completed Feature Specs', '');
    for (const s of shippedSpecs) {
      const relFromDocs = s.specPath.replace(/^docs\//i, '');
      const whySnippet = escapeMarkdownHtml(cleanInline(s.taskSpec?.why || '', 200));
      lines.push(`- **[${escapeMarkdownHtml(s.title)}](${relFromDocs})** _(Shipped)_${whySnippet ? `, ${whySnippet}` : ''}`);
    }
  }

  lines.push(PLANNED_FEATURES_END);
  return lines.join('\n');
}

export function buildDefaultFeaturesIndexMarkdown(repoName, managedPlannedBlock = '', managedShippedBlock = '') {
  const shipped =
    managedShippedBlock ||
    [
      SHIPPED_FEATURES_START,
      '_Run `ast-graph sync-features --workspace <repo>` after capturing product behaviors in `.intent-graph/overlay.json` to populate shipped feature behaviors automatically._',
      SHIPPED_FEATURES_END,
    ].join('\n');
  const planned =
    managedPlannedBlock ||
    [
      PLANNED_FEATURES_START,
      '_No planned feature specs recorded in `docs/features/` yet._',
      PLANNED_FEATURES_END,
    ].join('\n');

  return [
    `# ${repoName} Features & Capabilities`,
    '',
    '> Human-browsable catalog of shipped features, planned initiatives, and detailed specs (each capturing **Why**, **What It Does**, and a **Detailed Checklist**). For all open tasks including bugs, polish, and tech debt, see [docs/BACKLOG.md](BACKLOG.md).',
    '',
    '## Shipped Features',
    '',
    shipped,
    '',
    '## In-Progress & Planned Features',
    '',
    planned,
    '',
    '## Other Work (Bugs, Polish & Roadmap)',
    '',
    '- Open bugs, polish, infrastructure, and non-feature backlog items are tracked in [docs/BACKLOG.md](BACKLOG.md).',
    '- Individual feature & task specs live in [`docs/features/`](features/).',
    '',
  ].join('\n');
}

function replaceOrAppendManagedBlock(existingContent, startMarker, endMarker, newBlock, headingFallback) {
  const text = String(existingContent || '').replace(/\r\n/g, '\n');
  const startIdx = text.indexOf(startMarker);
  const endIdx = text.indexOf(endMarker);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = text.slice(0, startIdx);
    const after = text.slice(endIdx + endMarker.length);
    return `${before}${newBlock}${after}`;
  }
  const trimmed = text.trimEnd();
  return `${trimmed}\n\n## ${headingFallback}\n\n${newBlock}\n`;
}

function buildBacklogChecklistBlock(item, specRelPath, backlogRelPath) {
  const title = escapeMarkdownHtml(cleanInline(item.title || 'Untitled Task', 120));
  const spec = normalizeTaskSpec(item.taskSpec || item, item, { synthesize: true });
  const linkTarget = backlogRelPath.startsWith('docs/')
    ? specRelPath.replace(/^docs\//i, '')
    : specRelPath;
  const isShipped = resolveStatusLabel(item.status) === 'Shipped';
  const checkbox = isShipped ? 'x' : ' ';
  const whyPart = escapeMarkdownHtml(cleanInline(spec.why || item.impactSummary || '', 180));
  const headLine = `- [${checkbox}] **${title} ([${specRelPath}](${linkTarget})):** ${whyPart || 'Detailed feature specification and phased checklist.'}`;
  const subLines = [];

  if (spec.whatItDoes.length > 0) {
    subLines.push(`  - **What it does:** ${escapeMarkdownHtml(joinClauses(spec.whatItDoes, 2, 220))}`);
  }

  // Render sub-steps as indented plain bullets (not nested `- [ ]` checkboxes) so
  // `collectMarkdownChecklistsForRepo` keeps one top-level backlog node per feature
  // while individual checkboxes remain tracked inside `docs/features/<slug>.md`.
  const hasPhases = spec.checklist.some((s) => Boolean(s.phase));
  if (hasPhases) {
    const seenPhases = [];
    const byPhase = new Map();
    for (const s of spec.checklist) {
      const p = s.phase || 'Implementation';
      if (!byPhase.has(p)) {
        byPhase.set(p, []);
        seenPhases.push(p);
      }
      byPhase.get(p).push(s.title);
    }
    for (const p of seenPhases.slice(0, 5)) {
      subLines.push(
        `  - **${escapeMarkdownHtml(p)}:** ${escapeMarkdownHtml(cleanInline(byPhase.get(p).join('; '), 220))}`,
      );
    }
  } else {
    for (const step of spec.checklist.slice(0, 4)) {
      const stepDetail = step.detail ? `: ${escapeMarkdownHtml(cleanInline(step.detail, 180))}` : '';
      subLines.push(`  - **${escapeMarkdownHtml(step.title)}**${stepDetail}`);
    }
  }
  return [headLine, ...subLines];
}

function upsertBacklogEntryInMarkdown(existingText, entryLines, title, specRelPath, repoName) {
  const eol = existingText.includes('\r\n') ? '\r\n' : '\n';
  if (!existingText.trim()) {
    return [
      `# ${repoName} Backlog`,
      '',
      '> Unified open work list across features (linked to `docs/features/<slug>.md`), bugs, polish, and roadmap items. See [docs/FEATURES.md](FEATURES.md) for the feature catalog.',
      '',
      '## Planned Features & Tasks',
      '',
      ...entryLines,
      '',
    ].join('\n');
  }

  const lines = existingText.split(/\r?\n/);
  const normTitle = title.toLowerCase();
  const specBasename = path.basename(specRelPath).toLowerCase();
  let inFence = false;
  let matchIdx = -1;
  let plannedHeadingIdx = -1;
  let lastChecklistIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hMatch = line.match(/^\s*#{1,3}\s+(.+)$/);
    if (hMatch && plannedHeadingIdx < 0 && /(?:planned|open|backlog|up next|roadmap|features)/i.test(hMatch[1])) {
      plannedHeadingIdx = i;
    }
    const cbMatch = line.match(/^\s*[-*]\s*\[([ xX])\]\s+(.+)$/);
    if (cbMatch) {
      lastChecklistIdx = i;
      const bodyRaw = cbMatch[2].trim();
      const bodyLower = bodyRaw.toLowerCase();
      const boldTitleMatch = bodyRaw.match(/^\*\*([^*]+?)(?:\s*\(\[[^\]]+\]\([^)]+\)\))?:?\*\*/);
      const extractedTitle = (boldTitleMatch ? boldTitleMatch[1] : bodyRaw.split(':')[0] || '')
        .replace(/\(\[[^\]]+\]\([^)]+\)\)/g, '')
        .trim()
        .toLowerCase();
      if (
        bodyLower.includes(`/${specBasename})`) ||
        bodyLower.includes(`(${specBasename})`) ||
        bodyLower.includes(specRelPath.toLowerCase()) ||
        (normTitle.length >= 6 && extractedTitle === normTitle)
      ) {
        matchIdx = i;
        break;
      }
    }
  }

  if (matchIdx >= 0) {
    // Replace the matched checklist line and its immediate indented sub-bullets
    let endIdx = matchIdx + 1;
    while (endIdx < lines.length && /^\s{2,}[-*]\s+/.test(lines[endIdx])) {
      endIdx += 1;
    }
    lines.splice(matchIdx, endIdx - matchIdx, ...entryLines);
  } else if (plannedHeadingIdx >= 0) {
    let sectionEnd = lines.length;
    let fence = false;
    for (let i = plannedHeadingIdx + 1; i < lines.length; i += 1) {
      if (/^\s*```/.test(lines[i])) {
        fence = !fence;
        continue;
      }
      if (!fence && /^\s*#{1,3}\s+/.test(lines[i])) {
        sectionEnd = i;
        break;
      }
    }
    let insertIdx = sectionEnd;
    while (insertIdx > plannedHeadingIdx + 1 && lines[insertIdx - 1].trim() === '') {
      insertIdx -= 1;
    }
    lines.splice(insertIdx, 0, ...entryLines);
  } else if (lastChecklistIdx >= 0) {
    let insertIdx = lastChecklistIdx + 1;
    while (insertIdx < lines.length && /^\s{2,}[-*]\s+/.test(lines[insertIdx])) {
      insertIdx += 1;
    }
    lines.splice(insertIdx, 0, ...entryLines);
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    lines.push('', '## Planned Features & Tasks', '', ...entryLines);
  }

  let out = lines.join(eol);
  if (!out.endsWith(eol)) out += eol;
  return out;
}

/**
 * Persists a structured task spec to `<repo>/docs/features/<slug>.md`, updates
 * `<repo>/docs/FEATURES.md`, and indexes it with sub-bullets in `<repo>/docs/BACKLOG.md`.
 */
export function saveTaskSpecToRepo(repoPath, item = {}, options = {}) {
  const specRelPath = resolveFeatureSpecRelPath(options.specPath || item);
  const specTarget = resolveSafeRepoTarget(repoPath, specRelPath, {
    targetDir: options.targetDir,
  });
  if (!specTarget.ok) return specTarget;

  const allowDirty = Boolean(options.allowDirty || options.targetDir);
  const skippedDirtyFiles = [];
  const now = options.now instanceof Date && Number.isFinite(options.now.getTime()) ? options.now : new Date();
  const nowIso = now.toISOString();
  const normalizedSpec = {
    ...normalizeTaskSpec(item.taskSpec || item, item, { synthesize: true }),
    specPath: specTarget.relPath,
    savedAt: nowIso,
  };
  const enrichedItem = {
    ...item,
    specPath: specTarget.relPath,
    specSavedAt: nowIso,
    taskSpec: normalizedSpec,
  };
  const markdown = renderFeatureSpecMarkdown(enrichedItem, {
    status: options.status || item.status,
    mergeCommit: options.mergeCommit,
    now,
    checkOffOnShip: options.checkOffOnShip,
  });

  let specWritten = false;
  const specCreated = !specTarget.exists;
  const writtenFiles = [];
  const fileHashes = {};
  const previousContents = {};
  if (specTarget.exists && specTarget.dirty && !allowDirty) {
    skippedDirtyFiles.push(specTarget.relPath);
  } else {
    const prevSpecRaw = specTarget.exists ? fs.readFileSync(specTarget.absPath, 'utf8') : null;
    if (prevSpecRaw === null || sha256Text(markdown) !== sha256Text(prevSpecRaw)) {
      previousContents[specTarget.relPath] = prevSpecRaw;
      writeFileAtomicSafe(specTarget.absPath, markdown);
      specWritten = true;
      writtenFiles.push(specTarget.relPath);
      fileHashes[specTarget.relPath] = sha256Text(markdown);
    }
  }

  // Scan all specs in this target root so docs/FEATURES.md stays 100% consistent
  const allSpecs = [];
  const specsDirAbs = path.join(specTarget.rootDir, FEATURES_DIR_REL_PATH);
  if (fs.existsSync(specsDirAbs) && !hasSymlinkInRelativePath(specTarget.rootDir, FEATURES_DIR_REL_PATH)) {
    try {
      for (const entry of fs.readdirSync(specsDirAbs, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
        const rel = `${FEATURES_DIR_REL_PATH}/${entry.name}`;
        if (hasSymlinkInRelativePath(specTarget.rootDir, rel)) continue;
        const raw = fs.readFileSync(path.join(specsDirAbs, entry.name), 'utf8');
        allSpecs.push(parseFeatureSpecMarkdown(raw, rel));
      }
    } catch {
      // ignore
    }
  }
  allSpecs.sort((a, b) => a.title.localeCompare(b.title));

  let featuresPath = '';
  let featuresUpdated = false;
  if (options.writeFeaturesIndex !== false) {
    const featTarget = resolveSafeRepoTarget(repoPath, FEATURES_INDEX_REL_PATH, {
      targetDir: options.targetDir,
    });
    if (featTarget.ok) {
      featuresPath = featTarget.relPath;
      if (featTarget.exists && featTarget.dirty && !allowDirty) {
        skippedDirtyFiles.push(featTarget.relPath);
      } else {
        const existingFeatures = featTarget.exists ? fs.readFileSync(featTarget.absPath, 'utf8') : '';
        const alreadyShippedSlugs = extractShippedSectionSlugs(existingFeatures);
        const plannedBlock = renderManagedPlannedSection(allSpecs, alreadyShippedSlugs);
        const nextFeatures = featTarget.exists
          ? replaceOrAppendManagedBlock(
              existingFeatures,
              PLANNED_FEATURES_START,
              PLANNED_FEATURES_END,
              plannedBlock,
              'In-Progress & Planned Features',
            )
          : buildDefaultFeaturesIndexMarkdown(path.basename(specTarget.rootDir), plannedBlock);
        const prevHash = featTarget.exists ? sha256Text(existingFeatures) : '';
        if (sha256Text(nextFeatures) !== prevHash) {
          previousContents[featTarget.relPath] = featTarget.exists ? existingFeatures : null;
          writeFileAtomicSafe(featTarget.absPath, nextFeatures);
          featuresUpdated = true;
          writtenFiles.push(featTarget.relPath);
          fileHashes[featTarget.relPath] = sha256Text(nextFeatures);
        }
      }
    }
  }

  let backlogPath = '';
  let backlogUpdated = false;
  if (options.writeBacklog !== false) {
    const preferredBacklogRel =
      typeof options.backlogPath === 'string' && options.backlogPath.trim()
        ? options.backlogPath.trim()
        : fs.existsSync(path.join(specTarget.rootDir, DEFAULT_BACKLOG_REL_PATH))
          ? DEFAULT_BACKLOG_REL_PATH
          : fs.existsSync(path.join(specTarget.rootDir, 'BACKLOG.md'))
            ? 'BACKLOG.md'
            : DEFAULT_BACKLOG_REL_PATH;
    const blTarget = resolveSafeRepoTarget(repoPath, preferredBacklogRel, {
      targetDir: options.targetDir,
    });
    if (blTarget.ok) {
      backlogPath = blTarget.relPath;
      if (blTarget.exists && blTarget.dirty && !allowDirty) {
        skippedDirtyFiles.push(blTarget.relPath);
      } else {
        const existingBl = blTarget.exists ? fs.readFileSync(blTarget.absPath, 'utf8') : '';
        const entryLines = buildBacklogChecklistBlock(enrichedItem, specTarget.relPath, blTarget.relPath);
        const nextBl = upsertBacklogEntryInMarkdown(
          existingBl,
          entryLines,
          enrichedItem.title || 'Untitled Task',
          specTarget.relPath,
          path.basename(specTarget.rootDir),
        );
        if (sha256Text(nextBl) !== sha256Text(existingBl)) {
          previousContents[blTarget.relPath] = blTarget.exists ? existingBl : null;
          writeFileAtomicSafe(blTarget.absPath, nextBl);
          backlogUpdated = true;
          writtenFiles.push(blTarget.relPath);
          fileHashes[blTarget.relPath] = sha256Text(nextBl);
        }
      }
    }
  }

  return {
    ok: true,
    rootDir: specTarget.rootDir,
    specPath: specTarget.relPath,
    specWritten,
    specCreated: specWritten && specCreated,
    specUpdated: specWritten && !specCreated,
    featuresPath,
    featuresUpdated,
    backlogPath,
    backlogUpdated,
    writtenFiles,
    fileHashes,
    previousContents,
    skippedDirtyFiles,
    taskSpec: normalizedSpec,
    markdown,
  };
}

/**
 * Updates an existing repo feature spec + `docs/FEATURES.md` + `docs/BACKLOG.md`
 * to Shipped status after a speculative branch merges cleanly.
 */
export function markRepoSpecShipped(repoPath, item = {}, options = {}) {
  const specRelPath = resolveFeatureSpecRelPath(item);
  const specTarget = resolveSafeRepoTarget(repoPath, specRelPath, {
    targetDir: options.targetDir,
  });
  if (!specTarget.ok || !specTarget.exists) {
    return {
      ok: false,
      code: 'SPEC_NOT_FOUND',
      specPath: specTarget.ok ? specTarget.relPath : specRelPath,
    };
  }
  const existingParsed = parseFeatureSpecMarkdown(fs.readFileSync(specTarget.absPath, 'utf8'), specTarget.relPath);
  const mergedSpec = mergeTaskSpecs(existingParsed.taskSpec, item.taskSpec);
  return saveTaskSpecToRepo(
    repoPath,
    {
      ...item,
      title: item.title || existingParsed.title,
      specPath: specTarget.relPath,
      status: 'shipped',
      taskSpec: mergedSpec,
    },
    {
      ...options,
      status: 'shipped',
      checkOffOnShip: true,
    },
  );
}
