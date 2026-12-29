import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

export const VALID_CROSS_REVIEW_TIERS = Object.freeze([
  'auto',
  'quick',
  'ui',
  'api',
  'cli',
  'lib',
  'recheck',
]);

const VALID_TIER_SET = new Set(VALID_CROSS_REVIEW_TIERS);

export const CROSS_REVIEW_HOLD_KINDS = Object.freeze([
  'cross_review_required',
  'cross_review_rework',
  'cross_review_blocked',
  'cross_review_stale',
  'cross_review_proof_missing',
  'cross_review_same_family',
  'cross_review_invalid',
]);

const CROSS_REVIEW_HOLD_KIND_SET = new Set(CROSS_REVIEW_HOLD_KINDS);

export function isCrossReviewHoldKind(kind) {
  return typeof kind === 'string' && CROSS_REVIEW_HOLD_KIND_SET.has(kind.trim());
}

export const DEFAULT_CROSS_REVIEW_SCRIPT =
  '~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs';

export const DEFAULT_CROSS_REVIEW_CONFIG = Object.freeze({
  required: true,
  autoRun: true,
  scriptPath: DEFAULT_CROSS_REVIEW_SCRIPT,
  tier: 'auto',
  maxAutoReworkRounds: 1,
  timeoutSeconds: 600,
  requireProductProof: true,
});

const DEFAULT_GLOBAL_LEDGER_PATH = path.join(os.homedir(), '.gemini', 'cross-reviews', 'ledger.jsonl');

const SAFE_GIT_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]{0,127}$/;
const SAFE_REVIEW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

// Generated/lockfile patterns mirrored from cross-review.mjs so pre-commit diff matching
// compares the exact same non-generated file set.
const GENERATED_DIR_RE =
  /(?:^|\/)(?:node_modules|dist|dist-release|build|out|\.next|\.nuxt|\.svelte-kit|\.vite|\.turbo|\.cache|\.parcel-cache|\.webpack|\.output|coverage|target|__pycache__|\.pytest_cache|\.mypy_cache|\.venv|venv|\.godot|\.ast-graph|\.cross-reviews|\.git|\.worktrees)(?:\/|$)/i;
const GENERATED_SUFFIX_RE =
  /(?:\.min\.(?:js|mjs|cjs|css)|\.bundle\.(?:js|css)|\.map|\.d\.ts\.map|\.tsbuildinfo|\.snap|\.pyc|\.pyo|\.wasm|\.o|\.a|\.so|\.dylib|\.dll|\.exe|\.class|\.jar|\.import|\.uid|\.translation|\.scn\.cache)$/i;
const LOCKFILE_RE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum|Podfile\.lock|Package\.resolved|flake\.lock|gradle\.lockfile)$/i;

function isGeneratedPath(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  if (norm === '.speculative-brief.md' || norm.endsWith('/.speculative-brief.md')) return true;
  return GENERATED_DIR_RE.test(norm) || GENERATED_SUFFIX_RE.test(norm) || LOCKFILE_RE.test(norm);
}

export function expandHomePath(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(homeDir, s.slice(2));
  return s;
}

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

function computeWorktreeReviewsKey(toplevelPath) {
  const canon = canonicalPath(toplevelPath);
  const rawBase = path.basename(canon) || 'worktree';
  const slug =
    rawBase
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'worktree';
  const sha8 = crypto.createHash('sha256').update(canon, 'utf8').digest('hex').slice(0, 8);
  return `${slug}-${sha8}`;
}

export function resolveWorktreeReviewsDirs(worktreePath) {
  if (!worktreePath) return [];
  const localDir = path.join(worktreePath, '.cross-reviews');
  if (!fs.existsSync(worktreePath)) return [localDir];
  const topRes = runGitCapture(worktreePath, ['rev-parse', '--show-toplevel'], 5_000);
  if (!topRes.ok || !topRes.stdout.trim()) return [localDir];
  const toplevel = path.resolve(topRes.stdout.trim());
  const gitDirRes = runGitCapture(toplevel, ['rev-parse', '--git-dir'], 5_000);
  const commonDirRes = runGitCapture(toplevel, ['rev-parse', '--git-common-dir'], 5_000);
  if (!gitDirRes.ok || !commonDirRes.ok || !gitDirRes.stdout.trim() || !commonDirRes.stdout.trim()) {
    return [localDir];
  }
  const resolvedGitDir = path.resolve(toplevel, gitDirRes.stdout.trim());
  const resolvedCommonDir = path.resolve(toplevel, commonDirRes.stdout.trim());
  const realToplevel = canonicalPath(toplevel);
  const realGitDir = canonicalPath(resolvedGitDir);
  const realCommonDir = canonicalPath(resolvedCommonDir);
  const commonInsideToplevel =
    realCommonDir === realToplevel || realCommonDir.startsWith(`${realToplevel}${path.sep}`);
  const isLinkedWorktree = Boolean(
    !commonInsideToplevel &&
      realGitDir !== realCommonDir &&
      fs.existsSync(path.join(resolvedGitDir, 'commondir')),
  );
  if (!isLinkedWorktree) return [localDir];

  const wtKey = computeWorktreeReviewsKey(realToplevel);
  const durableWtDir = path.join(resolvedCommonDir, 'cross-reviews', 'worktrees', wtKey);
  const durableSharedDir = path.join(resolvedCommonDir, 'cross-reviews');
  const dirs = [];
  const seen = new Set();
  for (const cand of [durableWtDir, localDir, durableSharedDir]) {
    if (!fs.existsSync(cand)) continue;
    const canon = canonicalPath(cand);
    if (!canon || seen.has(canon)) continue;
    seen.add(canon);
    dirs.push(cand);
  }
  return dirs;
}

export function normalizeCrossReviewConfig(raw = {}, defaults = DEFAULT_CROSS_REVIEW_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = defaults && typeof defaults === 'object' ? defaults : DEFAULT_CROSS_REVIEW_CONFIG;

  const required =
    src.required !== undefined ? Boolean(src.required) : base.required !== false;
  const autoRun =
    src.autoRun !== undefined ? Boolean(src.autoRun) : base.autoRun !== false;
  const requireProductProof =
    src.requireProductProof !== undefined
      ? Boolean(src.requireProductProof)
      : base.requireProductProof !== false;

  const rawTier = String(src.tier ?? base.tier ?? 'auto').trim().toLowerCase();
  const tier = VALID_TIER_SET.has(rawTier) ? rawTier : 'auto';

  const rawRework = Number(src.maxAutoReworkRounds ?? base.maxAutoReworkRounds ?? 1);
  const maxAutoReworkRounds = Number.isFinite(rawRework)
    ? Math.max(0, Math.min(3, Math.round(rawRework)))
    : 1;

  const rawTimeout = Number(src.timeoutSeconds ?? base.timeoutSeconds ?? 600);
  const timeoutSeconds = Number.isFinite(rawTimeout)
    ? Math.max(60, Math.min(1800, Math.round(rawTimeout)))
    : 600;

  const scriptPath =
    typeof src.scriptPath === 'string' && src.scriptPath.trim()
      ? src.scriptPath.trim()
      : typeof base.scriptPath === 'string' && base.scriptPath.trim()
        ? base.scriptPath.trim()
        : DEFAULT_CROSS_REVIEW_SCRIPT;

  return {
    required,
    autoRun,
    scriptPath,
    tier,
    maxAutoReworkRounds,
    timeoutSeconds,
    requireProductProof,
  };
}

export function normalizeCrossReviewFamily(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (
    s === 'claude' ||
    s === 'anthropic' ||
    s === 'opus' ||
    s.startsWith('claude-') ||
    s.startsWith('opus-') ||
    s.startsWith('sonnet-') ||
    s.startsWith('haiku-')
  ) {
    return 'claude';
  }
  if (
    s === 'gemini' ||
    s === 'google' ||
    s === 'flash' ||
    s === 'flash_lite' ||
    s === 'flash-lite' ||
    s === 'pro' ||
    s.startsWith('gemini-') ||
    s.startsWith('hydrogen-') ||
    s.startsWith('neon-') ||
    s.startsWith('carbon-') ||
    s.startsWith('argon-')
  ) {
    return 'gemini';
  }
  return '';
}

export function oppositeCrossReviewFamily(family = '') {
  const norm = normalizeCrossReviewFamily(family);
  if (norm === 'gemini') return 'claude';
  if (norm === 'claude') return 'gemini';
  return '';
}

export function isFrontierVerifierModel(modelSlug = '', expectedFamily = '') {
  const s = String(modelSlug || '').trim().toLowerCase();
  if (!s) return false;
  // Never accept lightweight / non-frontier models as cross-family verifiers.
  if (/(?:^|[-_])(flash|lite|sonnet|haiku)(?:$|[-_])/i.test(s)) return false;
  const fam = normalizeCrossReviewFamily(s);
  if (!fam) return false;
  if (expectedFamily && fam !== normalizeCrossReviewFamily(expectedFamily)) return false;
  return true;
}

export function inferBuildAuthorModel(proposal = {}, build = null, config = {}) {
  const b = build || proposal?.build || {};
  const candidates = [
    b.authorModel,
    proposal?.authorModel,
    b.executor === 'fleet' ? config?.executor?.model : '',
    config?.budget?.builderModel,
  ];
  for (const cand of candidates) {
    const clean = String(cand || '').trim();
    if (clean) return clean;
  }
  return 'flash';
}

export function inferBuildAuthorFamily(proposal = {}, build = null, config = {}) {
  const b = build || proposal?.build || {};
  const direct = normalizeCrossReviewFamily(b.authorFamily || proposal?.authorFamily || '');
  if (direct) return direct;
  const fromModel = normalizeCrossReviewFamily(inferBuildAuthorModel(proposal, b, config));
  return fromModel || 'gemini';
}

export function isRunningInTestHarness() {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.VITEST ||
      process.env.JEST_WORKER_ID,
  );
}

/**
 * Determines whether the cross-model review gate should be enforced for this call.
 * Production (outside a JS unit test harness) ALWAYS obeys `config.crossReview.required`
 * (which defaults to `true`, fail-closed). Inside unit test harnesses, enforcement is
 * active whenever explicitly requested, when a mock/live runner is provided, when
 * userConfig explicitly sets `crossReview`, or when the worktree/proposal already carries
 * cross-review artifacts.
 */
export function shouldEnforceCrossReviewGate(config = {}, options = {}, context = {}) {
  if (options.requireCrossReview === false) return false;
  const env = options.env || process.env;
  if (String(env.SPECULATIVE_DEV_CROSS_REVIEW_ENFORCE || '').trim() === '1') return true;
  if (
    options.requireCrossReview === true ||
    typeof options.crossReviewImpl === 'function' ||
    options.allowLiveCrossReview === true
  ) {
    return true;
  }
  const crCfg = normalizeCrossReviewConfig(config?.crossReview);
  if (!crCfg.required) return false;
  if (!isRunningInTestHarness()) return true;
  if (config?.crossReviewExplicit === true) return true;
  const worktreePath = String(context.worktreePath || '').trim();
  if (worktreePath && resolveWorktreeReviewsDirs(worktreePath).some((d) => fs.existsSync(d))) return true;
  if (context.proposal?.build?.crossReview && typeof context.proposal.build.crossReview === 'object') {
    return true;
  }
  return false;
}

export function resolveCrossReviewScript(config = {}, options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSyncImpl || fs.existsSync;
  const homeDir = options.homeDir || os.homedir();
  const crCfg = normalizeCrossReviewConfig(config?.crossReview || config);

  const repoSiblingCandidate = path.resolve(
    PLUGIN_ROOT,
    '..',
    '..',
    '.skills',
    'adversarial-subagent-challenger',
    'scripts',
    'cross-review.mjs',
  );

  const candidates = [
    String(options.scriptPath || '').trim(),
    String(env.SPECULATIVE_DEV_CROSS_REVIEW_SCRIPT || '').trim(),
    crCfg.scriptPath,
    DEFAULT_CROSS_REVIEW_SCRIPT,
    repoSiblingCandidate,
  ]
    .map((p) => expandHomePath(p, homeDir))
    .filter(Boolean);

  const seen = new Set();
  for (const cand of candidates) {
    const abs = path.resolve(cand);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (existsSync(abs)) {
      return { ok: true, scriptPath: abs };
    }
  }
  return {
    ok: false,
    scriptPath: candidates[0] ? path.resolve(candidates[0]) : '',
    error: `cross-review.mjs not found (checked ${Array.from(seen).join(', ')})`,
  };
}

function readJsonlSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch {
        // skip corrupt line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function runGitCapture(cwd, args, timeoutMs = 15_000) {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 15 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

/**
 * Normalizes a unified diff patch into a deterministic per-file canonical string so a
 * pre-commit `diff.patch` written by `cross-review.mjs` can be cryptographically compared
 * against the committed `git diff <baseCommit>..HEAD` without false mismatches on `index`
 * blob hashes or mode headers. Returns `{ ok: false }` if any file was omitted from the patch.
 */
export function normalizeUnifiedDiffForComparison(patchText = '') {
  const text = String(patchText || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return { ok: true, files: [], canonical: '' };
  if (/^# \[omitted from diff\.patch:/m.test(text)) {
    return { ok: false, reason: 'omitted_untracked_payload', files: [], canonical: '' };
  }

  const sections = text.split(/(?=^diff --git )/m).filter((s) => s.trim());
  const byFile = new Map();

  for (const sec of sections) {
    const lines = sec.split('\n');
    const header = lines[0] || '';
    const m = header.match(/^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/);
    const relPath = m ? m[2] : header;
    if (m && isGeneratedPath(relPath)) continue;

    const kept = [header];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      // Ignore git metadata headers that differ between synthetic untracked diffs and committed diffs
      if (
        line.startsWith('index ') ||
        line.startsWith('new file mode ') ||
        line.startsWith('deleted file mode ') ||
        line.startsWith('old mode ') ||
        line.startsWith('new mode ') ||
        line.startsWith('similarity index ') ||
        line.startsWith('dissimilarity index ')
      ) {
        continue;
      }
      if (
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('@@ ') ||
        line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith(' ') ||
        line.startsWith('\\') ||
        line.startsWith('Binary files ') ||
        line.startsWith('rename from ') ||
        line.startsWith('rename to ')
      ) {
        kept.push(line);
      }
    }
    byFile.set(relPath, kept.join('\n').trimEnd());
  }

  const sortedFiles = Array.from(byFile.keys()).sort();
  const canonical = sortedFiles.map((f) => byFile.get(f)).join('\n---\n');
  return { ok: true, files: sortedFiles, canonical };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function getBranchNonGeneratedDiff(worktreePath, baseCommit, headCommit) {
  if (!worktreePath || !baseCommit || !headCommit) return { ok: false, files: [], patch: '' };
  if (!SAFE_GIT_REF_RE.test(baseCommit) || !SAFE_GIT_REF_RE.test(headCommit)) {
    return { ok: false, files: [], patch: '' };
  }
  const namesRes = runGitCapture(worktreePath, [
    '-c',
    'core.quotePath=false',
    'diff',
    '--name-only',
    '-z',
    `${baseCommit}..${headCommit}`,
  ]);
  if (!namesRes.ok) return { ok: false, files: [], patch: '' };
  const allFiles = namesRes.stdout.split('\0').filter(Boolean);
  const nonGen = allFiles.filter((f) => !isGeneratedPath(f));
  if (nonGen.length === 0) return { ok: true, files: [], patch: '' };
  const patchRes = runGitCapture(worktreePath, [
    '-c',
    'core.quotePath=false',
    'diff',
    '--no-color',
    '--unified=3',
    `${baseCommit}..${headCommit}`,
    '--',
    ...nonGen,
  ]);
  if (!patchRes.ok) return { ok: false, files: nonGen, patch: '' };
  return { ok: true, files: nonGen, patch: patchRes.stdout };
}

const SECRET_SCRUB_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b/g,
  /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
];

function scrubReviewExcerpt(text = '') {
  let out = String(text || '');
  for (const re of SECRET_SCRUB_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

export function extractBlockingFindingsSummary(reviewMdPathOrText = '', maxLen = 1600) {
  let raw = '';
  const input = String(reviewMdPathOrText || '');
  if (!input.trim()) return '';
  if (!input.includes('\n') && fs.existsSync(input)) {
    try {
      raw = fs.readFileSync(input, 'utf8');
    } catch {
      return '';
    }
  } else {
    raw = input;
  }
  if (!raw.trim()) return '';
  const m = raw.match(/##\s+Blocking Findings\b([\s\S]*?)(?=\n##\s+|$)/i);
  if (!m) return '';
  const body = String(m[1] || '').trim();
  if (!body) return '';
  const stripped = body
    .replace(/###\s+[^\n]+/g, '')
    .replace(/[-*]\s*None\.?/gi, '')
    .replace(/\bNone\.?/gi, '')
    .trim();
  if (!stripped) return '';
  return scrubReviewExcerpt(body).slice(0, maxLen).trim();
}

function sanitizeBriefText(text, maxLen = 1200) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxLen);
}

/**
 * Builds a strict Context-Zero prompt for `cross-review.mjs` containing ONLY the original
 * user/speculative task intent — never author completion narratives or summaries of why
 * the builder thinks its code works.
 */
export function buildContextZeroSpeculativePrompt(proposal = {}) {
  const lines = [];
  const title = sanitizeBriefText(proposal.title || 'Speculative task', 200);
  lines.push(`Speculative task: ${title}`);
  if (proposal.userInstructions) {
    lines.push(`User instructions:\n${sanitizeBriefText(proposal.userInstructions, 1200)}`);
  }
  if (proposal.impactSummary || proposal.rationale) {
    lines.push(`Goal & user value:\n${sanitizeBriefText(proposal.impactSummary || proposal.rationale, 800)}`);
  }
  if (proposal.challengeNote) {
    lines.push(`Problem statement:\n${sanitizeBriefText(proposal.challengeNote, 500)}`);
  }
  if (proposal.technicalNotes || proposal.implementationSketch) {
    lines.push(`Intended scope:\n${sanitizeBriefText(proposal.technicalNotes || proposal.implementationSketch, 1200)}`);
  }
  if (Array.isArray(proposal.files) && proposal.files.length > 0) {
    lines.push(`Expected target files: ${proposal.files.slice(0, 12).join(', ')}`);
  }
  return lines.join('\n\n');
}

export function buildCrossReviewBuilderInstruction(proposal = {}, worktreeInfo = {}, config = {}) {
  const crCfg = normalizeCrossReviewConfig(config?.crossReview);
  if (!crCfg.required) return '';
  const authorFamily = inferBuildAuthorFamily(proposal, proposal?.build, config);
  const targetFamily = oppositeCrossReviewFamily(authorFamily) || 'claude';
  const targetLabel = targetFamily === 'claude' ? 'Claude Opus' : 'Gemini 4';
  const scriptDisplay = crCfg.scriptPath || DEFAULT_CROSS_REVIEW_SCRIPT;
  const baseCommit = String(worktreeInfo?.baseCommit || '').trim();
  const diffBaseFlag = baseCommit && SAFE_GIT_REF_RE.test(baseCommit) ? ` --diff-base ${baseCommit}` : '';
  const wtPath = String(worktreeInfo?.worktreePath || '').trim();
  const branch = String(worktreeInfo?.branch || 'spec branch').trim();
  const safePrompt = String(proposal?.title || 'Speculative task')
    .replace(/["`$\r\n]+/g, ' ')
    .trim()
    .slice(0, 140);
  return [
    `Cross-model review (MANDATORY — ${authorFamily} -> ${targetLabel}): before finishing, after tests pass and you commit your scoped changes onto \`${branch}\`, run an independent opposite-family review:`,
    `\`node ${scriptDisplay} run --repo ${wtPath} --author-family ${authorFamily}${diffBaseFlag} --tier ${crCfg.tier} --prompt "${safePrompt}"\``,
    `Always pass \`--diff-base ${baseCommit || '<baseCommit>'}\` when reviewing committed branch changes so the verifier inspects the full branch diff (not an empty working-tree diff). Resolve all blocking findings and actionable non-blocking notes, re-run tests, re-commit, and chain re-checks with \`--parent <review_id>\` until \`VERDICT: APPROVED\` with live product proof. If running on a remote fleet worker without \`cross-review.mjs\`, commit cleanly and Speculative Dev will run the cross-model review locally after collecting your branch. Branches without an APPROVED opposite-family review for the final commit are held and cannot be marked ready or merged.`,
  ].join('\n');
}

export function buildCrossReviewReworkInstructions(crossReview = {}, worktreeInfo = {}, config = {}) {
  const cr = crossReview || {};
  const crCfg = normalizeCrossReviewConfig(config?.crossReview);
  const authorFamily = normalizeCrossReviewFamily(cr.authorFamily) || 'gemini';
  const verifierLabel = cr.verifierModel || cr.verifierFamily || 'opposite-family reviewer';
  const baseCommit = String(worktreeInfo?.baseCommit || '').trim();
  const diffBaseFlag = baseCommit && SAFE_GIT_REF_RE.test(baseCommit) ? ` --diff-base ${baseCommit}` : '';
  const parentFlag = cr.reviewId && SAFE_REVIEW_ID_RE.test(cr.reviewId) ? ` --parent ${cr.reviewId}` : '';
  const wtPath = String(worktreeInfo?.worktreePath || '').trim();
  const scriptDisplay = crCfg.scriptPath || DEFAULT_CROSS_REVIEW_SCRIPT;
  const parts = [
    `Cross-model review (${cr.reviewId || 'latest'}, verifier: ${verifierLabel}) returned ${cr.verdict || 'REWORK_REQUESTED'}.`,
    cr.reviewMd ? `Full review report: ${cr.reviewMd}` : '',
    cr.blockingFindings ? `Blocking findings to fix:\n${cr.blockingFindings}` : 'Inspect the review report and resolve every blocking finding and actionable non-blocking note.',
    `Fix all findings cleanly in \`${wtPath}\`, re-run targeted tests, commit onto \`${worktreeInfo?.branch || 'this branch'}\`, and re-run cross-model review with:\n\`node ${scriptDisplay} run --repo ${wtPath} --author-family ${authorFamily}${diffBaseFlag}${parentFlag} --tier ${crCfg.tier} --prompt "<task title>"\``,
  ];
  return parts.filter(Boolean).join('\n\n');
}

function shaMatchesPrefix(fullSha = '', recordedSha = '') {
  const full = String(fullSha || '').trim().toLowerCase();
  const rec = String(recordedSha || '').trim().toLowerCase();
  if (!full || !rec) return false;
  if (!HEX_SHA_RE.test(rec)) return false;
  return full.startsWith(rec) || rec.startsWith(full);
}

function hydrateReviewRecord(row, worktreePath, reviewsDirs = []) {
  if (!row || typeof row !== 'object') return null;
  let merged = { ...row };
  const manifestCandidates = [];
  if (row.run_dir) {
    manifestCandidates.push(path.join(row.run_dir, 'manifest.json'));
  }
  if (worktreePath && row.review_id && SAFE_REVIEW_ID_RE.test(String(row.review_id))) {
    const dirs = reviewsDirs.length > 0 ? reviewsDirs : [path.join(worktreePath, '.cross-reviews')];
    for (const dir of dirs) {
      manifestCandidates.push(path.join(dir, 'runs', String(row.review_id), 'manifest.json'));
    }
  }
  for (const mp of manifestCandidates) {
    const manifest = readJsonSafe(mp);
    if (manifest && typeof manifest === 'object') {
      merged = { ...merged, ...manifest };
      break;
    }
  }
  return merged;
}

const EXPLICIT_APPROVED_VERDICT_RE = /^\s*(?:\*\*|#*\s*)?VERDICT:\s*APPROVED\b/im;

function verifyApprovedBundleIntegrity(
  worktreePath,
  latest,
  globalRowsById,
  requireGlobalLedger,
  reviewsDirs = [],
) {
  const reviewId = String(latest?.review_id || '').trim();
  if (!reviewId || !SAFE_REVIEW_ID_RE.test(reviewId)) {
    return { ok: false, reason: 'invalid or missing review_id' };
  }
  const allowedDirs = reviewsDirs.length > 0 ? reviewsDirs : [path.join(worktreePath, '.cross-reviews')];
  let expectedRunDir = '';
  for (const revDir of allowedDirs) {
    const candRunDir = path.join(revDir, 'runs', reviewId);
    const canonRuns = canonicalPath(path.join(revDir, 'runs'));
    const canonRunDir = canonicalPath(candRunDir);
    if (fs.existsSync(candRunDir) && canonRunDir.startsWith(canonRuns + path.sep)) {
      expectedRunDir = candRunDir;
      break;
    }
  }
  if (!expectedRunDir) {
    return { ok: false, reason: `missing run directory (.cross-reviews/runs/${reviewId})` };
  }

  const manifestPath = path.join(expectedRunDir, 'manifest.json');
  const manifest = readJsonSafe(manifestPath);
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, reason: 'missing or unreadable manifest.json' };
  }
  const canonWt = canonicalPath(worktreePath);
  if (manifest.repo_root && canonicalPath(manifest.repo_root) !== canonWt) {
    return { ok: false, reason: 'manifest.json repo_root does not match worktree' };
  }
  if (
    String(manifest.review_id || '').trim() !== reviewId ||
    String(manifest.verdict || '').trim().toUpperCase() !== 'APPROVED' ||
    String(manifest.verifier_model || '').trim() !== String(latest.verifier_model || '').trim() ||
    normalizeCrossReviewFamily(manifest.verifier_family || manifest.verifier_model || '') !==
      normalizeCrossReviewFamily(latest.verifier_family || latest.verifier_model || '') ||
    String(manifest.git_head || '').trim().toLowerCase() !==
      String(latest.git_head || '').trim().toLowerCase()
  ) {
    return { ok: false, reason: 'manifest.json fields do not match index.jsonl entry' };
  }
  if (manifest.repo_mutated_by_verifier === true || manifest.dry_run === true) {
    return { ok: false, reason: 'manifest.json indicates dry_run or verifier repo mutation' };
  }

  const reviewMdPath = path.join(expectedRunDir, 'review.md');
  if (!fs.existsSync(reviewMdPath)) {
    return { ok: false, reason: 'missing review.md report' };
  }
  let reviewMdText = '';
  try {
    reviewMdText = fs.readFileSync(reviewMdPath, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable review.md report' };
  }
  if (!EXPLICIT_APPROVED_VERDICT_RE.test(reviewMdText)) {
    return { ok: false, reason: 'review.md does not contain an explicit VERDICT: APPROVED header' };
  }

  const rawJsonPath = path.join(expectedRunDir, 'raw.json');
  const rawObj = readJsonSafe(rawJsonPath);
  if (!rawObj || typeof rawObj !== 'object') {
    return { ok: false, reason: 'missing or unreadable raw.json verifier envelope' };
  }
  const envResponse = typeof rawObj.envelope?.response === 'string' ? rawObj.envelope.response : '';
  if (rawObj.exit_code !== 0 || !envResponse || !EXPLICIT_APPROVED_VERDICT_RE.test(envResponse)) {
    return { ok: false, reason: 'raw.json envelope does not confirm exit_code=0 with VERDICT: APPROVED' };
  }

  if (requireGlobalLedger) {
    const gRow = globalRowsById.get(reviewId);
    if (!gRow) {
      return { ok: false, reason: 'uncorroborated in global cross-review ledger' };
    }
    const canonWt = canonicalPath(worktreePath);
    if (
      !gRow.repo_root ||
      canonicalPath(gRow.repo_root) !== canonWt ||
      String(gRow.verdict || '').trim().toUpperCase() !== 'APPROVED' ||
      String(gRow.verifier_model || '').trim() !== String(manifest.verifier_model || '').trim() ||
      String(gRow.git_head || '').trim().toLowerCase() !==
        String(manifest.git_head || '').trim().toLowerCase()
    ) {
      return { ok: false, reason: 'global cross-review ledger entry does not match worktree bundle' };
    }
  }

  return { ok: true, manifest, reviewMdPath, runDir: expectedRunDir };
}

/**
 * Inspects `<worktreePath>/.cross-reviews/index.jsonl` (plus global ledger corroboration)
 * and verifies whether a valid, tamper-checked, fresh, opposite-family `APPROVED` review
 * covers `headCommit`.
 */
export function inspectWorktreeCrossReview(worktreePath, options = {}) {
  const wt = String(worktreePath || '').trim();
  const requireProductProof = options.requireProductProof !== false;
  const requireGlobalLedger = options.requireGlobalLedger !== false;
  const expectedAuthorFamily = normalizeCrossReviewFamily(options.authorFamily || '');
  const headCommit = String(options.headCommit || '').trim();
  const baseCommit = String(options.baseCommit || '').trim();
  const launchedMs = options.launchedAt ? Date.parse(options.launchedAt) : NaN;
  const minCreatedMs = Number.isFinite(launchedMs) ? launchedMs - 5_000 : NaN;

  const emptyMissing = (reason = 'No cross-model review found for this branch.') => ({
    ok: false,
    status: 'missing',
    holdKind: 'cross_review_required',
    reason,
    reviewId: '',
    rootReviewId: '',
    parentReviewId: '',
    round: 0,
    tier: '',
    authorFamily: expectedAuthorFamily || '',
    authorModel: '',
    verifierFamily: '',
    verifierModel: '',
    verifierConversationId: '',
    verdict: '',
    productUsed: false,
    productProofWarning: false,
    evidenceCount: 0,
    repoMutated: false,
    sameFamilyViolation: false,
    gitHead: '',
    headCommit,
    reviewedAt: '',
    durationSeconds: null,
    usage: null,
    reviewMd: '',
    runDir: '',
    blockingFindings: '',
    matchedVia: '',
    totalReviews: 0,
  });

  if (!wt) return emptyMissing('Missing worktree path for cross-model review inspection.');

  const canonWt = canonicalPath(wt);
  const reviewsDirs = resolveWorktreeReviewsDirs(wt);
  const byId = new Map();
  for (const revDir of reviewsDirs) {
    const repoIndexPath = path.join(revDir, 'index.jsonl');
    const localRows = readJsonlSafe(repoIndexPath);
    for (const r of localRows) {
      if (!r?.review_id) continue;
      if (r.repo_root && canonicalPath(r.repo_root) !== canonWt) continue;
      const rid = String(r.review_id);
      if (!byId.has(rid)) {
        byId.set(rid, { row: r, fromLocal: true });
      }
    }
  }

  // Read out-of-worktree global ledger both as fallback and as corroboration against worktree forgery.
  const globalLedgerPath =
    options.globalLedgerPath !== undefined ? options.globalLedgerPath : DEFAULT_GLOBAL_LEDGER_PATH;
  const globalRowsById = new Map();
  if (globalLedgerPath && fs.existsSync(globalLedgerPath)) {
    for (const r of readJsonlSafe(globalLedgerPath)) {
      if (!r?.review_id) continue;
      if (r.repo_root && canonicalPath(r.repo_root) === canonWt) {
        const rid = String(r.review_id);
        globalRowsById.set(rid, r);
        if (!byId.has(rid)) {
          byId.set(rid, { row: r, fromLocal: false });
        }
      }
    }
  }

  const isPreOpusCritic = (entry) =>
    Boolean(
      entry &&
        (entry.same_family === true ||
          entry.pre_opus_critic === true ||
          String(entry.tier || '').trim().toLowerCase() === 'critic'),
    );

  const allHydrated = [];
  for (const { row, fromLocal } of byId.values()) {
    if (isPreOpusCritic(row)) continue;
    const rec = hydrateReviewRecord(row, wt, reviewsDirs);
    if (!rec || rec.dry_run === true || isPreOpusCritic(rec)) continue;
    if (rec.repo_root && canonicalPath(rec.repo_root) !== canonWt) continue;
    const createdMs = rec.created_at ? Date.parse(rec.created_at) : NaN;
    if (Number.isFinite(minCreatedMs) && Number.isFinite(createdMs) && createdMs < minCreatedMs) {
      continue;
    }
    allHydrated.push({ rec, createdMs: Number.isFinite(createdMs) ? createdMs : 0, fromLocal });
  }

  if (allHydrated.length === 0) {
    return emptyMissing(
      'Cross-model review required: no opposite-family review found for this build.',
    );
  }

  allHydrated.sort((a, b) => {
    if (a.createdMs !== b.createdMs) return a.createdMs - b.createdMs;
    return (Number(a.rec.round) || 0) - (Number(b.rec.round) || 0);
  });

  const latestEntry = allHydrated[allHydrated.length - 1];
  const latest = latestEntry.rec;

  const authorFamily = normalizeCrossReviewFamily(latest.author_family || latest.author_model || '');
  const verifierFamily = normalizeCrossReviewFamily(latest.verifier_family || latest.verifier_model || '');
  const verifierModel = String(latest.verifier_model || '').trim();
  const verdict = String(latest.verdict || 'UNKNOWN').trim().toUpperCase();
  const reviewMd = String(latest.review_md || '').trim();
  const runDir = String(latest.run_dir || '').trim();
  const blockingFindings =
    verdict === 'REWORK_REQUESTED' && reviewMd ? extractBlockingFindingsSummary(reviewMd) : '';

  const baseResult = {
    ok: false,
    status: 'missing',
    holdKind: 'cross_review_required',
    reason: '',
    reviewId: String(latest.review_id || ''),
    rootReviewId: String(latest.root_review_id || latest.review_id || ''),
    parentReviewId: String(latest.parent_review_id || ''),
    round: Number(latest.round) || 1,
    tier: String(latest.tier || ''),
    authorFamily: authorFamily || expectedAuthorFamily || '',
    authorModel: String(latest.author_model || ''),
    verifierFamily,
    verifierModel,
    verifierConversationId: String(latest.verifier_conversation_id || ''),
    verdict,
    productUsed: Boolean(latest.product_used),
    productProofWarning: Boolean(latest.product_proof_warning),
    evidenceCount: Number(latest.evidence_count || 0),
    repoMutated: Boolean(latest.repo_mutated_by_verifier),
    sameFamilyViolation: false,
    gitHead: String(latest.git_head || ''),
    headCommit,
    reviewedAt: String(latest.created_at || ''),
    durationSeconds: Number.isFinite(Number(latest.duration_seconds))
      ? Number(latest.duration_seconds)
      : null,
    usage: latest.usage || null,
    reviewMd,
    runDir,
    blockingFindings,
    matchedVia: '',
    totalReviews: allHydrated.length,
  };

  // 1. Strict opposite-family and frontier-verifier validation
  const expectedOpposite = expectedAuthorFamily ? oppositeCrossReviewFamily(expectedAuthorFamily) : '';
  const sameFamily =
    !authorFamily ||
    !verifierFamily ||
    authorFamily === verifierFamily ||
    (expectedOpposite && verifierFamily !== expectedOpposite) ||
    !isFrontierVerifierModel(verifierModel, verifierFamily);
  if (sameFamily) {
    return {
      ...baseResult,
      ok: false,
      status: 'same_family_violation',
      holdKind: 'cross_review_same_family',
      sameFamilyViolation: true,
      reason: `Cross-model review invalid: requires opposite-family frontier verifier (${expectedAuthorFamily || authorFamily || 'author'} -> ${expectedOpposite || oppositeCrossReviewFamily(authorFamily) || 'opposite'}), got "${verifierModel || verifierFamily || 'none'}".`,
    };
  }

  // 2. Repo mutation check
  if (latest.repo_mutated_by_verifier === true) {
    return {
      ...baseResult,
      ok: false,
      status: 'blocked',
      holdKind: 'cross_review_blocked',
      reason: `Cross-model review (${baseResult.reviewId}) flagged VERIFIER_MUTATED_REPO; re-run verification on a clean worktree.`,
    };
  }

  // 3. Verdict check
  if (verdict === 'REWORK_REQUESTED') {
    return {
      ...baseResult,
      ok: false,
      status: 'rework_requested',
      holdKind: 'cross_review_rework',
      reason: `Cross-model review (${verifierModel}, r${baseResult.round}) requested rework (${baseResult.reviewId}).`,
    };
  }
  if (verdict !== 'APPROVED') {
    return {
      ...baseResult,
      ok: false,
      status: 'blocked',
      holdKind: 'cross_review_blocked',
      reason: `Cross-model review (${verifierModel}, r${baseResult.round}) returned ${verdict} (${baseResult.reviewId}); worktree held until an APPROVED review completes.`,
    };
  }

  // 4. Product-proof check
  if (requireProductProof && latest.product_proof_warning === true) {
    return {
      ...baseResult,
      ok: false,
      status: 'proof_missing',
      holdKind: 'cross_review_proof_missing',
      reason: `Cross-model review (${baseResult.reviewId}) returned APPROVED with PRODUCT_PROOF_MISSING on tier="${baseResult.tier}"; re-run with live product verification.`,
    };
  }

  // 4b. Anti-forgery bundle integrity & global-ledger corroboration check
  const bundleCheck = verifyApprovedBundleIntegrity(
    wt,
    latest,
    globalRowsById,
    requireGlobalLedger,
    reviewsDirs,
  );
  if (!bundleCheck.ok) {
    return {
      ...baseResult,
      ok: false,
      status: 'invalid_bundle',
      holdKind: 'cross_review_invalid',
      reason: `Cross-model review bundle invalid (${baseResult.reviewId || 'unknown'}): ${bundleCheck.reason}. Re-run cross-model review via cross-review.mjs.`,
    };
  }

  // 5. Commit & diff freshness check
  if (headCommit) {
    const recordedHead = String(latest.git_head || '').trim();
    if (shaMatchesPrefix(headCommit, recordedHead)) {
      // Guard against a post-commit review accidentally run with `--diff-base HEAD` on a clean tree!
      const dm = latest.diff_metrics;
      if (
        dm &&
        typeof dm === 'object' &&
        Number(dm.files || 0) === 0 &&
        Number(dm.lines || 0) === 0 &&
        !latest.diff_patch &&
        baseCommit &&
        baseCommit !== headCommit
      ) {
        const branchDiff = getBranchNonGeneratedDiff(wt, baseCommit, headCommit);
        if (branchDiff.ok && branchDiff.files.length > 0) {
          return {
            ...baseResult,
            ok: false,
            status: 'stale',
            holdKind: 'cross_review_stale',
            reason: `Cross-model review (${baseResult.reviewId}) saw an empty diff (0 files) while branch has ${branchDiff.files.length} changed file(s); re-run with --diff-base ${baseCommit.slice(0, 7)}.`,
          };
        }
      }
      return {
        ...baseResult,
        ok: true,
        status: 'approved',
        holdKind: '',
        matchedVia: 'head_commit',
        reason: `Cross-model review APPROVED (${authorFamily} -> ${verifierModel}, r${baseResult.round}, ${baseResult.reviewId}).`,
      };
    }

    // Check exact pre-commit review match: review ran at baseCommit on uncommitted edits,
    // then the builder committed those exact edits without altering a single line.
    if (baseCommit && shaMatchesPrefix(baseCommit, recordedHead)) {
      const diffPatchPath =
        (typeof latest.diff_patch === 'string' && latest.diff_patch) ||
        (runDir ? path.join(runDir, 'diff.patch') : '');
      if (diffPatchPath && fs.existsSync(diffPatchPath)) {
        try {
          const reviewedPatch = fs.readFileSync(diffPatchPath, 'utf8');
          const normReviewed = normalizeUnifiedDiffForComparison(reviewedPatch);
          const branchDiff = getBranchNonGeneratedDiff(wt, baseCommit, headCommit);
          if (normReviewed.ok && branchDiff.ok && branchDiff.files.length > 0) {
            const normBranch = normalizeUnifiedDiffForComparison(branchDiff.patch);
            if (
              normBranch.ok &&
              normBranch.canonical &&
              sha256Hex(normReviewed.canonical) === sha256Hex(normBranch.canonical)
            ) {
              return {
                ...baseResult,
                ok: true,
                status: 'approved',
                holdKind: '',
                matchedVia: 'pre_commit_exact_diff',
                reason: `Cross-model review APPROVED (${authorFamily} -> ${verifierModel}, r${baseResult.round}, ${baseResult.reviewId}; committed diff matches reviewed patch).`,
              };
            }
          }
        } catch {
          // fall through to stale
        }
      }
    }

    return {
      ...baseResult,
      ok: false,
      status: 'stale',
      holdKind: 'cross_review_stale',
      reason: `Cross-model review (${baseResult.reviewId}) covered ${recordedHead || 'unknown SHA'}, not current branch tip ${headCommit.slice(0, 7)}; re-run cross-model review.`,
    };
  }

  return {
    ...baseResult,
    ok: true,
    status: 'approved',
    holdKind: '',
    matchedVia: 'latest_approved',
    reason: `Cross-model review APPROVED (${authorFamily} -> ${verifierModel}, r${baseResult.round}, ${baseResult.reviewId}).`,
  };
}

function signalProcessGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch {
    // already exited
  }
}

function spawnCrossReviewProcess(scriptPath, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, [scriptPath, ...args], {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ status: 1, stdout: '', stderr: String(err?.message || err), timedOut: false, error: err });
      return;
    }

    const pid = child.pid;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 256_000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 128_000) stderr += chunk.toString('utf8');
    });

    const killGroup = () => {
      if (!pid) return;
      signalProcessGroup(pid, 'SIGTERM');
      const force = setTimeout(() => signalProcessGroup(pid, 'SIGKILL'), 400);
      force.unref?.();
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killGroup();
          }, timeoutMs)
        : null;
    timer?.unref?.();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (pid) signalProcessGroup(pid, 'SIGTERM');
      resolve(result);
    };

    child.on('error', (err) => {
      finish({ status: 1, stdout, stderr: stderr || String(err?.message || err), timedOut, error: err });
    });
    child.on('close', (code) => {
      finish({ status: timedOut ? 124 : code ?? 1, stdout, stderr, timedOut, error: null });
    });
  });
}

function extractUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const input = Number(
    usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens ?? usage.promptTokens ?? 0,
  );
  const output = Number(
    usage.output_tokens ?? usage.outputTokens ?? usage.completion_tokens ?? usage.completionTokens ?? 0,
  );
  const total = (Number.isFinite(input) ? Math.max(0, input) : 0) +
    (Number.isFinite(output) ? Math.max(0, output) : 0);
  if (total > 0) return Math.round(total);
  const fallbackTotal = Number(usage.total_tokens ?? usage.totalTokens ?? 0);
  return Number.isFinite(fallbackTotal) && fallbackTotal > 0 ? Math.round(fallbackTotal) : 0;
}

/**
 * Executes `cross-review.mjs run` against a speculative worktree using strict Context-Zero
 * intake and `--diff-base <baseCommit>`, then re-inspects the persisted manifest.
 */
export async function runWorktreeCrossReviewAsync(worktreePath, proposal = {}, build = {}, config = {}, options = {}) {
  const crCfg = normalizeCrossReviewConfig(config?.crossReview);
  const authorFamily =
    normalizeCrossReviewFamily(options.authorFamily || '') ||
    inferBuildAuthorFamily(proposal, build, config);
  const authorModel = String(options.authorModel || inferBuildAuthorModel(proposal, build, config) || '').trim();
  const baseCommit = String(options.baseCommit || build?.baseCommit || '').trim();
  const headCommit = String(options.headCommit || build?.mergeReadiness?.headCommit || '').trim();
  const tierRaw = String(options.tier || crCfg.tier || 'auto').trim().toLowerCase();
  const tier = VALID_TIER_SET.has(tierRaw) ? tierRaw : 'auto';
  const timeoutSeconds = Math.max(
    60,
    Math.min(1800, Math.round(Number(options.timeoutSeconds ?? crCfg.timeoutSeconds ?? 600))),
  );
  const parentReviewId =
    options.parentReviewId && SAFE_REVIEW_ID_RE.test(String(options.parentReviewId).trim())
      ? String(options.parentReviewId).trim()
      : '';
  const testCmd = String(options.testCmd || '').trim();
  const promptText = buildContextZeroSpeculativePrompt(proposal);

  if (typeof options.crossReviewImpl === 'function') {
    try {
      const custom = await options.crossReviewImpl({
        worktreePath,
        proposal,
        build,
        authorFamily,
        authorModel,
        baseCommit,
        headCommit,
        tier,
        parentReviewId,
        testCmd,
        prompt: promptText,
        timeoutSeconds,
      });
      // If the custom impl wrote real .cross-reviews/ artifacts and didn't return an explicit review object,
      // inspect the worktree directly so tests can exercise both artifact-based and object-based mocks.
      if (custom && typeof custom === 'object' && custom.review && typeof custom.review === 'object') {
        const rev = custom.review;
        return {
          ok: Boolean(rev.ok),
          executed: true,
          exitCode: Number(custom.exitCode ?? (rev.ok ? 0 : 1)),
          timedOut: Boolean(custom.timedOut),
          tokensUsed: Math.max(0, Math.round(Number(custom.tokensUsed ?? extractUsageTokens(rev.usage) ?? 0))),
          review: {
            ...rev,
            source: rev.source || 'runner',
          },
          error: custom.error || (rev.ok ? '' : rev.reason || ''),
        };
      }
      const inspected = inspectWorktreeCrossReview(worktreePath, {
        headCommit,
        baseCommit,
        authorFamily,
        launchedAt: build?.launchedAt,
        requireProductProof: crCfg.requireProductProof,
        globalLedgerPath: options.globalLedgerPath,
      });
      return {
        ok: inspected.ok,
        executed: true,
        exitCode: Number(custom?.exitCode ?? (inspected.ok ? 0 : 1)),
        timedOut: Boolean(custom?.timedOut),
        tokensUsed: Math.max(
          0,
          Math.round(Number(custom?.tokensUsed ?? extractUsageTokens(inspected.usage) ?? 0)),
        ),
        review: { ...inspected, source: 'runner' },
        error: custom?.error || (inspected.ok ? '' : inspected.reason),
      };
    } catch (err) {
      const msg = err?.message || String(err);
      return {
        ok: false,
        executed: true,
        exitCode: 1,
        timedOut: false,
        tokensUsed: 0,
        review: {
          ok: false,
          status: 'blocked',
          holdKind: 'cross_review_blocked',
          reason: `Cross-model review failed: ${msg}`,
          authorFamily,
          authorModel,
          verifierFamily: oppositeCrossReviewFamily(authorFamily),
          verifierModel: '',
          verdict: 'VERIFICATION_BLOCKED',
          headCommit,
          reviewedAt: new Date().toISOString(),
          source: 'runner',
        },
        error: msg,
      };
    }
  }

  const resolved = resolveCrossReviewScript(config, options);
  if (!resolved.ok) {
    return {
      ok: false,
      executed: false,
      exitCode: 1,
      timedOut: false,
      tokensUsed: 0,
      review: {
        ok: false,
        status: 'blocked',
        holdKind: 'cross_review_blocked',
        reason: `Cross-model review unavailable: ${resolved.error}`,
        authorFamily,
        authorModel,
        verifierFamily: oppositeCrossReviewFamily(authorFamily),
        verifierModel: '',
        verdict: 'VERIFICATION_BLOCKED',
        headCommit,
        reviewedAt: new Date().toISOString(),
        source: 'runner',
      },
      error: resolved.error,
    };
  }

  const tmpPromptPath = path.join(
    os.tmpdir(),
    `spec-cross-review-prompt-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.md`,
  );
  fs.writeFileSync(tmpPromptPath, promptText + '\n', 'utf8');

  const args = [
    'run',
    '--repo',
    worktreePath,
    '--author-family',
    authorFamily,
    '--tier',
    tier,
    '--prompt-file',
    tmpPromptPath,
    '--timeout',
    `${timeoutSeconds}s`,
  ];
  if (authorModel) args.push('--author-model', authorModel);
  if (build?.conversationId) args.push('--author-conversation', String(build.conversationId));
  if (baseCommit && SAFE_GIT_REF_RE.test(baseCommit)) {
    args.push('--diff-base', baseCommit);
  }
  if (parentReviewId) args.push('--parent', parentReviewId);
  if (testCmd) args.push('--test-cmd', testCmd);
  if (options.globalLedgerPath) args.push('--global-ledger', options.globalLedgerPath);

  const childEnv = {
    ...(options.env || process.env),
    SPECULATIVE_DEV_DISABLE: '1',
    AGY_HEADLESS: '1',
    THINKING_ARCADE_HEADLESS: '1',
    THINKING_ARCADE_DISABLE: '1',
    AST_GRAPH_DISABLE_HOOKS: '1',
  };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.ANTIGRAVITY_LS_ADDRESS;
  delete childEnv.ANTIGRAVITY_CSRF_TOKEN;
  delete childEnv.ANTIGRAVITY_CONVERSATION_ID;

  const canonWt = canonicalPath(worktreePath);
  const priorReviewIds = new Set(
    resolveWorktreeReviewsDirs(worktreePath)
      .flatMap((revDir) => readJsonlSafe(path.join(revDir, 'index.jsonl')))
      .filter((r) => !r?.repo_root || canonicalPath(r.repo_root) === canonWt)
      .map((r) => String(r?.review_id || ''))
      .filter(Boolean),
  );

  let proc;
  try {
    proc = await spawnCrossReviewProcess(resolved.scriptPath, args, {
      cwd: worktreePath,
      env: childEnv,
      timeoutMs: (timeoutSeconds + 45) * 1000,
    });
  } finally {
    try {
      fs.rmSync(tmpPromptPath, { force: true });
    } catch {
      // ignore
    }
  }

  const inspected = inspectWorktreeCrossReview(worktreePath, {
    headCommit,
    baseCommit,
    authorFamily,
    launchedAt: build?.launchedAt,
    requireProductProof: crCfg.requireProductProof,
    globalLedgerPath: options.globalLedgerPath,
  });

  if (inspected.reviewId && !priorReviewIds.has(inspected.reviewId)) {
    return {
      ok: inspected.ok,
      executed: true,
      exitCode: proc.status ?? 1,
      timedOut: Boolean(proc.timedOut),
      tokensUsed: extractUsageTokens(inspected.usage),
      review: { ...inspected, source: 'runner' },
      error: inspected.ok ? '' : inspected.reason,
    };
  }

  const errDetail = proc.timedOut
    ? `Timed out after ${timeoutSeconds}s`
    : String(proc.stderr || proc.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 260) ||
      `exit code ${proc.status ?? 1}`;
  return {
    ok: false,
    executed: true,
    exitCode: proc.status ?? 1,
    timedOut: Boolean(proc.timedOut),
    tokensUsed: 0,
    review: {
      ok: false,
      status: 'blocked',
      holdKind: 'cross_review_blocked',
      reason: `Cross-model review failed (${errDetail}); worktree preserved for retry.`,
      authorFamily,
      authorModel,
      verifierFamily: oppositeCrossReviewFamily(authorFamily),
      verifierModel: '',
      verdict: 'VERIFICATION_BLOCKED',
      headCommit,
      reviewedAt: new Date().toISOString(),
      source: 'runner',
    },
    error: errDetail,
  };
}
