import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findGitRootFast } from './fast-utils.mjs';
import {
  cleanTitle,
  collectRepoReviewDebt,
  collectRepoRoadmapDocs,
  normalizeRepoFilePath,
  resolvePrimaryRepoRoot,
} from './harvester.mjs';
import { queryAstFootprint, queryAstRepoInsights } from './ast-graph-bridge.mjs';
import {
  evaluateBacklogGraph,
  isRepoIgnored,
  normalizeFederatedClosureState,
} from './ledger.mjs';
import { normalizeRepoRelativeFile, resolveRepoCanonicalKey } from './swarm-monitor.mjs';
import {
  normalizeSpecRelPath,
  normalizeTaskSpec,
  parseFeatureSpecMarkdown,
  resolveSafeRepoTarget,
} from './spec-store.mjs';

export const CANONICAL_MANIFEST_REL_PATH = '.speculative/backlog.json';
export const DEFAULT_MARKDOWN_BACKLOG_REL_PATH = 'docs/BACKLOG.md';
export const MANIFEST_SCHEMA_DESCRIPTION =
  'Shared repository backlog for coding agents and Speculative Dev. Check open items (status: "todo" | "in_progress") here and mark completed items "done".';

const VALID_MANIFEST_STATUSES = new Set(['todo', 'in_progress', 'done', 'dismissed']);
const FORBIDDEN_MARKDOWN_PREFIXES = [
  '.git/',
  '.cross-reviews/',
  '.worktrees/',
  '.ast-graph/',
  '.intent-graph/',
  '.speculative/',
  'node_modules/',
];
const PREFERRED_MARKDOWN_BACKLOG_FILES = [
  'docs/BACKLOG.md',
  'BACKLOG.md',
  'ROADMAP.md',
  'docs/ROADMAP.md',
  'TODO.md',
  'docs/STATUS.md',
  'STATUS.md',
];

export function normalizeRepoWriteTarget(raw, fallback = 'local') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'manifest' || v === 'json' || v === 'repo_manifest' || v === 'repo') return 'manifest';
  if (v === 'markdown' || v === 'md' || v === 'checklist' || v === 'repo_markdown') return 'markdown';
  if (v === 'both' || v === 'manifest+markdown' || v === 'all') return 'both';
  if (v === 'local' || v === 'none' || v === 'state' || v === 'state_only') return 'local';
  return null;
}

function resolveContainedPrimaryRepo(repoPath) {
  if (typeof repoPath !== 'string' || !repoPath.trim() || repoPath.includes('\0')) {
    return { ok: false, code: 'INVALID_REPO', error: 'Target repository path must be a valid string.' };
  }
  const abs = path.resolve(repoPath.trim());
  const gitRoot = findGitRootFast(abs);
  const primary = gitRoot ? resolveRepoCanonicalKey(resolvePrimaryRepoRoot(gitRoot) || gitRoot) : '';
  if (!primary || !fs.existsSync(primary)) {
    return { ok: false, code: 'INVALID_REPO', error: 'Target repository is not a valid git repository.' };
  }
  let repoRealPath = primary;
  try {
    repoRealPath = fs.realpathSync(primary);
  } catch {
    repoRealPath = path.resolve(primary);
  }
  return { ok: true, primary, repoRealPath };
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
        // non-existent path segment is safe to create below baseDir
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

export function inspectRepoFileGitStatus(repoPath, relPath) {
  const resolved = resolveContainedPrimaryRepo(repoPath);
  if (!resolved.ok) return { tracked: false, ignored: false, dirty: false, statusOk: false };
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return { tracked: false, ignored: false, dirty: false, statusOk: false };

  const gitReadEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  let tracked = false;
  try {
    execFileSync('git', ['-C', resolved.primary, 'ls-files', '--error-unmatch', '--', norm], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
      env: gitReadEnv,
    });
    tracked = true;
  } catch {
    tracked = false;
  }

  let ignored = false;
  if (!tracked) {
    try {
      execFileSync('git', ['-C', resolved.primary, 'check-ignore', '-q', '--', norm], {
        encoding: 'utf8',
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 4000,
        env: gitReadEnv,
      });
      ignored = true;
    } catch {
      ignored = false;
    }
  }

  let dirty = false;
  let statusOk = false;
  try {
    const porcelain = execFileSync('git', ['-C', resolved.primary, 'status', '--porcelain', '--', norm], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
      env: gitReadEnv,
    }).trim();
    dirty = Boolean(porcelain);
    statusOk = true;
  } catch {
    dirty = true;
    statusOk = false;
  }

  return { tracked, ignored, dirty, statusOk };
}

export function validateRepoRelativeMarkdownPath(repoPath, rawRelPath) {
  const resolved = resolveContainedPrimaryRepo(repoPath);
  if (!resolved.ok) return resolved;
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim() || rawRelPath.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH', error: 'Markdown file path must be a non-empty repo-relative .md path.' };
  }
  let cleaned = rawRelPath.trim().replace(/\\/g, '/');
  if (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  if (cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)) {
    return { ok: false, code: 'INVALID_PATH', error: 'Markdown file path must be relative to the repository root.' };
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) {
    return { ok: false, code: 'INVALID_PATH', error: 'Markdown file path cannot contain path traversal segments.' };
  }
  const normRel = parts.join('/');
  if (!/\.md$/i.test(normRel)) {
    return { ok: false, code: 'INVALID_PATH', error: 'Markdown backlog path must end with .md.' };
  }
  const lower = normRel.toLowerCase();
  if (FORBIDDEN_MARKDOWN_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return { ok: false, code: 'INVALID_PATH', error: `Cannot write backlog items into protected path "${normRel}".` };
  }
  if (hasSymlinkInRelativePath(resolved.primary, normRel)) {
    return { ok: false, code: 'UNSAFE_FILE', error: `Refusing to write through symlink path "${normRel}".` };
  }
  const absPath = path.resolve(resolved.primary, normRel);
  const relFromRoot = path.relative(resolved.primary, absPath);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    return { ok: false, code: 'PATH_OUTSIDE_REPO', error: 'Target markdown path escapes the repository.' };
  }
  let exists = false;
  if (fs.existsSync(absPath)) {
    exists = true;
    const guard = makeRepoContainmentGuard(resolved.primary);
    if (!guard.isInside(absPath)) {
      return { ok: false, code: 'PATH_OUTSIDE_REPO', error: 'Target markdown path resolves outside the repository.' };
    }
    try {
      const st = fs.lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) {
        return { ok: false, code: 'UNSAFE_FILE', error: 'Target markdown file must be a regular file <= 512KB.' };
      }
    } catch {
      return { ok: false, code: 'STAT_FAILED', error: 'Unable to inspect target markdown file.' };
    }
  }
  return { ok: true, primary: resolved.primary, repoRealPath: resolved.repoRealPath, relPath: normRel, absPath, exists };
}

function readRepoManifestSafe(primary) {
  const relPath = CANONICAL_MANIFEST_REL_PATH;
  if (hasSymlinkInRelativePath(primary, relPath)) {
    return { ok: false, code: 'UNSAFE_FILE', error: `Refusing to access symlinked ${relPath}.` };
  }
  const absPath = path.join(primary, '.speculative', 'backlog.json');
  if (!fs.existsSync(absPath)) {
    return {
      ok: true,
      relPath,
      absPath,
      exists: false,
      rawText: '',
      fileHash: '',
      docObj: null,
      items: [],
    };
  }
  const guard = makeRepoContainmentGuard(primary);
  if (!guard.isInside(absPath)) {
    return { ok: false, code: 'PATH_OUTSIDE_REPO', error: `${relPath} resolves outside the repository.` };
  }
  let st;
  try {
    st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) {
      return { ok: false, code: 'UNSAFE_FILE', error: `${relPath} must be a regular file <= 512KB.` };
    }
  } catch {
    return { ok: false, code: 'STAT_FAILED', error: `Unable to inspect ${relPath}.` };
  }
  let rawText = '';
  try {
    rawText = fs.readFileSync(absPath, 'utf8');
  } catch (err) {
    return { ok: false, code: 'READ_FAILED', error: `Unable to read ${relPath}: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      code: 'INVALID_MANIFEST',
      error: `${relPath} contains invalid JSON; fix it before writing new backlog items.`,
    };
  }
  if (Array.isArray(parsed)) {
    return {
      ok: true,
      relPath,
      absPath,
      exists: true,
      rawText,
      fileHash: sha256Text(rawText),
      docObj: {},
      items: parsed.filter((x) => x && typeof x === 'object'),
    };
  }
  if (parsed && typeof parsed === 'object' && (parsed.items === undefined || Array.isArray(parsed.items))) {
    return {
      ok: true,
      relPath,
      absPath,
      exists: true,
      rawText,
      fileHash: sha256Text(rawText),
      docObj: parsed,
      items: Array.isArray(parsed.items) ? parsed.items.filter((x) => x && typeof x === 'object') : [],
    };
  }
  return {
    ok: false,
    code: 'INVALID_MANIFEST',
    error: `${relPath} must be a JSON object with an "items" array (or a JSON array).`,
  };
}

function writeFileAtomicSafe(absPath, content) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${absPath}.spec-bl-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function deriveMarkdownHeadingTitle(relPath = '') {
  const base = path.basename(String(relPath || ''), path.extname(String(relPath || ''))).trim();
  if (!base) return 'Backlog';
  const words = base
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (words.length === 0) return 'Backlog';
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

function withRepoFileLock(absPath, fn) {
  const keyHash = crypto.createHash('sha1').update(path.resolve(absPath)).digest('hex').slice(0, 16);
  const lockPath = path.join(os.tmpdir(), `spec-dev-repo-${keyHash}.lock`);
  const deadline = Date.now() + 2500;
  let fd = null;
  let lockError = '';
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${process.pid}:${Date.now()}\n`);
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        lockError = err?.message || String(err || 'Lock error');
        break;
      }
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 15000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        lockError = 'Timed out waiting for repository backlog lock (another process is writing).';
        break;
      }
      // Short synchronous backoff (5ms) using Atomics.wait without busy-spinning CPU
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      } catch {
        // fallback if SharedArrayBuffer unavailable
      }
    }
  }
  if (fd === null) {
    return {
      ok: false,
      code: 'LOCK_BUSY',
      error: lockError || 'Repository backlog file is busy; retry shortly.',
    };
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function findMatchingManifestIndex(items, matcher = {}) {
  const key = typeof matcher?.key === 'string' ? matcher.key.trim().toLowerCase() : '';
  const titleLower = typeof matcher?.title === 'string' ? matcher.title.trim().toLowerCase() : '';
  const cleanTitleLower = titleLower ? cleanTitle(titleLower, { maxLen: 140 }).toLowerCase() : '';
  if (!key && !titleLower) return -1;
  if (key) {
    const byKey = items.findIndex((it) => typeof it?.key === 'string' && it.key.trim().toLowerCase() === key);
    if (byKey >= 0) return byKey;
  }
  if (titleLower) {
    const byTitle = items.findIndex((it) => {
      if (typeof it?.title !== 'string') return false;
      const cur = it.title.trim().toLowerCase();
      return cur === titleLower || (cleanTitleLower && cleanTitle(cur, { maxLen: 140 }).toLowerCase() === cleanTitleLower);
    });
    if (byTitle >= 0) return byTitle;
  }
  return -1;
}

export function discoverRepoBacklogTargets(repoPath) {
  const resolved = resolveContainedPrimaryRepo(repoPath);
  if (!resolved.ok) {
    return {
      repoPath: '',
      manifestPath: CANONICAL_MANIFEST_REL_PATH,
      hasManifest: false,
      manifestOpenCount: 0,
      manifestTracked: false,
      manifestIgnored: false,
      defaultMarkdownPath: DEFAULT_MARKDOWN_BACKLOG_REL_PATH,
      markdownCandidates: [{ relPath: DEFAULT_MARKDOWN_BACKLOG_REL_PATH, exists: false, tracked: false }],
    };
  }
  const { primary } = resolved;
  const manifestRead = readRepoManifestSafe(primary);
  const hasManifest = Boolean(manifestRead.ok && manifestRead.exists);
  const manifestOpenCount = hasManifest
    ? manifestRead.items.filter((it) => it && it.status !== 'done' && it.status !== 'dismissed').length
    : 0;
  const manifestGit = inspectRepoFileGitStatus(primary, CANONICAL_MANIFEST_REL_PATH);

  const candidates = [];
  const seen = new Set();
  for (const rel of PREFERRED_MARKDOWN_BACKLOG_FILES) {
    const abs = path.join(primary, rel);
    if (fs.existsSync(abs) && !hasSymlinkInRelativePath(primary, rel)) {
      candidates.push({ relPath: rel, exists: true });
      seen.add(rel);
    }
  }
  if (!seen.has(DEFAULT_MARKDOWN_BACKLOG_REL_PATH)) {
    candidates.push({ relPath: DEFAULT_MARKDOWN_BACKLOG_REL_PATH, exists: false });
  }
  const preferredExisting = candidates.find((c) => c.exists && /^(?:docs\/)?(?:BACKLOG|ROADMAP)\.md$/i.test(c.relPath));
  const defaultMarkdownPath = preferredExisting ? preferredExisting.relPath : DEFAULT_MARKDOWN_BACKLOG_REL_PATH;

  return {
    repoPath: primary,
    manifestPath: CANONICAL_MANIFEST_REL_PATH,
    hasManifest,
    manifestOpenCount,
    manifestTracked: manifestGit.tracked,
    manifestIgnored: manifestGit.ignored,
    defaultMarkdownPath,
    markdownCandidates: candidates,
  };
}

/**
 * Fast, zero-subprocess detector for SessionStart hooks so any coding agent
 * immediately knows where the repo's checked-in shared backlog lives.
 */
export function detectRepoSharedBacklog(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim() || workspaceRoot.includes('\0')) {
    return null;
  }
  const abs = path.resolve(workspaceRoot.trim());
  const gitRoot = findGitRootFast(abs);
  const primary = gitRoot ? resolveRepoCanonicalKey(resolvePrimaryRepoRoot(gitRoot) || gitRoot) : '';
  if (!primary || !fs.existsSync(primary)) return null;

  const sources = [];

  // 1. Canonical structured manifest: .speculative/backlog.json
  const manifestRead = readRepoManifestSafe(primary);
  if (manifestRead.ok && manifestRead.exists) {
    const totalCount = manifestRead.items.length;
    const openCount = manifestRead.items.filter(
      (it) => it && it.status !== 'done' && it.status !== 'dismissed',
    ).length;
    sources.push({
      relPath: CANONICAL_MANIFEST_REL_PATH,
      kind: 'manifest',
      openCount,
      totalCount,
    });
  }

  // 2. Canonical markdown backlog files: docs/BACKLOG.md & BACKLOG.md
  for (const rel of ['docs/BACKLOG.md', 'BACKLOG.md']) {
    if (hasSymlinkInRelativePath(primary, rel)) continue;
    const absMd = path.join(primary, rel);
    if (!fs.existsSync(absMd)) continue;
    try {
      const st = fs.lstatSync(absMd);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > 512 * 1024) continue;
      const raw = fs.readFileSync(absMd, 'utf8');
      const lines = raw.split(/\r?\n/);
      let inFence = false;
      let openCount = 0;
      let totalCount = 0;
      for (const line of lines) {
        if (/^\s*```/.test(line)) {
          inFence = !inFence;
          continue;
        }
        if (inFence) continue;
        if (/^\s*[-*]\s*\[\s\]\s+\S/.test(line)) {
          openCount += 1;
          totalCount += 1;
        } else if (/^\s*[-*]\s*\[[xX]\]\s+\S/.test(line)) {
          totalCount += 1;
        }
      }
      if (openCount > 0 || totalCount > 0) {
        sources.push({ relPath: rel, kind: 'markdown', openCount, totalCount });
      }
    } catch {
      // ignore unreadable file
    }
  }

  if (sources.length === 0) return null;
  return {
    repoRoot: primary,
    repoName: path.basename(primary),
    sources,
  };
}

export function upsertRepoBacklogManifestItem(repoPath, itemInput = {}, options = {}) {
  const resolved = resolveContainedPrimaryRepo(repoPath);
  if (!resolved.ok) return resolved;
  const { primary } = resolved;

  const title = typeof itemInput?.title === 'string' ? itemInput.title.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
  if (title.length < 4) {
    return { ok: false, code: 'INVALID_ITEM', error: 'Backlog item title must be at least 4 characters.' };
  }

  return withRepoFileLock(path.join(primary, '.speculative', 'backlog.json'), () => {
  const read = readRepoManifestSafe(primary);
  if (!read.ok) return read;

  const nowIso = (options.now instanceof Date && Number.isFinite(options.now.getTime())
    ? options.now
    : new Date()
  ).toISOString();
  const key =
    typeof itemInput.key === 'string' && itemInput.key.trim()
      ? slugifyNodeKey(itemInput.key.trim())
      : slugifyNodeKey(title);
  const priority = [1, 2, 3].includes(Number(itemInput.priority)) ? Number(itemInput.priority) : 2;
  const status = VALID_MANIFEST_STATUSES.has(itemInput.status) ? itemInput.status : 'todo';
  const summary = typeof itemInput.summary === 'string' ? itemInput.summary.replace(/\s+/g, ' ').trim().slice(0, 360) : '';
  const technicalNotes =
    typeof itemInput.technicalNotes === 'string'
      ? itemInput.technicalNotes.replace(/\s+/g, ' ').trim().slice(0, 420)
      : '';
  const files = Array.isArray(itemInput.files)
    ? Array.from(
        new Set(
          itemInput.files
            .map((f) => normalizeRepoRelativeFile(f, primary))
            .filter(Boolean),
        ),
      ).slice(0, 8)
    : [];
  const dependsOn = Array.isArray(itemInput.dependsOn)
    ? Array.from(
        new Set(
          itemInput.dependsOn
            .map((d) => (typeof d === 'string' ? d.trim().slice(0, 80) : ''))
            .filter((d) => d && d !== key),
        ),
      ).slice(0, 8)
    : [];

  const specPath = normalizeSpecRelPath(itemInput.specPath || itemInput.taskSpec?.specPath || '');
  const taskSpec = normalizeTaskSpec(itemInput.taskSpec);

  const nextItems = read.items.map((it) => ({ ...it }));
  const existingIdx = findMatchingManifestIndex(nextItems, { key, title });
  let savedItem;
  let updated = false;

  if (existingIdx >= 0) {
    const prev = nextItems[existingIdx];
    savedItem = {
      ...prev,
      key: typeof prev.key === 'string' && prev.key.trim() ? prev.key.trim() : key,
      title,
      ...(summary ? { summary } : prev.summary ? { summary: prev.summary } : {}),
      ...(technicalNotes
        ? { technicalNotes }
        : prev.technicalNotes
          ? { technicalNotes: prev.technicalNotes }
          : {}),
      ...(files.length > 0 ? { files } : Array.isArray(prev.files) && prev.files.length > 0 ? { files: prev.files } : {}),
      ...(dependsOn.length > 0
        ? { dependsOn }
        : Array.isArray(prev.dependsOn) && prev.dependsOn.length > 0
          ? { dependsOn: prev.dependsOn }
          : {}),
      ...(specPath ? { specPath } : prev.specPath ? { specPath: prev.specPath } : {}),
      ...(taskSpec ? { taskSpec } : prev.taskSpec ? { taskSpec: prev.taskSpec } : {}),
      priority,
      status,
      createdAt: prev.createdAt || nowIso,
      updatedAt: nowIso,
    };
    nextItems[existingIdx] = savedItem;
    updated = true;
  } else {
    savedItem = {
      key,
      title,
      ...(summary ? { summary } : {}),
      ...(technicalNotes ? { technicalNotes } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(specPath ? { specPath } : {}),
      ...(taskSpec ? { taskSpec } : {}),
      priority,
      status,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    nextItems.push(savedItem);
  }

  const baseDoc = read.docObj && typeof read.docObj === 'object' ? { ...read.docObj } : {};
  const nextDoc = {
    version: Number(baseDoc.version || 1),
    description:
      typeof baseDoc.description === 'string' && baseDoc.description.trim()
        ? baseDoc.description
        : MANIFEST_SCHEMA_DESCRIPTION,
    ...baseDoc,
    updatedAt: nowIso,
    items: nextItems,
  };
  const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;
  writeFileAtomicSafe(read.absPath, nextContent);
  const fileHash = sha256Text(nextContent);
  const gitStatus = inspectRepoFileGitStatus(primary, CANONICAL_MANIFEST_REL_PATH);

  return {
    ok: true,
    kind: 'manifest',
    relPath: CANONICAL_MANIFEST_REL_PATH,
    created: !read.exists,
    updated,
    item: savedItem,
    fileHash,
    ...gitStatus,
  };
  });
}

export function updateRepoBacklogManifestItem(repoPath, matcher = {}, patch = {}, options = {}) {
  const resolved = resolveContainedPrimaryRepo(repoPath);
  if (!resolved.ok) return resolved;
  const { primary } = resolved;

  return withRepoFileLock(path.join(primary, '.speculative', 'backlog.json'), () => {
  const read = readRepoManifestSafe(primary);
  if (!read.ok) return read;
  if (!read.exists) {
    return { ok: false, code: 'MANIFEST_NOT_FOUND', relPath: CANONICAL_MANIFEST_REL_PATH, error: `${CANONICAL_MANIFEST_REL_PATH} does not exist.` };
  }

  const allowDirty = Boolean(options.allowDirty);
  const expectedSelfHash = typeof options.expectedSelfHash === 'string' ? options.expectedSelfHash : '';
  if (!allowDirty) {
    const gitSt = inspectRepoFileGitStatus(primary, CANONICAL_MANIFEST_REL_PATH);
    if (!gitSt.statusOk) {
      return {
        ok: false,
        code: 'GIT_STATUS_FAILED',
        relPath: CANONICAL_MANIFEST_REL_PATH,
        error: `Unable to verify git status for ${CANONICAL_MANIFEST_REL_PATH}.`,
      };
    }
    if (gitSt.dirty && (!expectedSelfHash || read.fileHash !== expectedSelfHash)) {
      return {
        ok: false,
        code: 'DIRTY_FILE',
        relPath: CANONICAL_MANIFEST_REL_PATH,
        error: `${CANONICAL_MANIFEST_REL_PATH} has uncommitted local edits; skipped automatic write-back.`,
      };
    }
  }

  const nextItems = read.items.map((it) => ({ ...it }));
  const idx = findMatchingManifestIndex(nextItems, matcher);
  if (idx < 0) {
    return {
      ok: false,
      code: 'ITEM_NOT_FOUND',
      relPath: CANONICAL_MANIFEST_REL_PATH,
      error: `Matching item not found in ${CANONICAL_MANIFEST_REL_PATH}.`,
    };
  }

  const nowIso = (options.now instanceof Date && Number.isFinite(options.now.getTime())
    ? options.now
    : new Date()
  ).toISOString();
  const prev = nextItems[idx];
  const next = { ...prev };
  if (patch.status !== undefined && VALID_MANIFEST_STATUSES.has(patch.status)) {
    next.status = patch.status;
  }
  if (typeof patch.title === 'string' && patch.title.trim().length >= 4) {
    next.title = patch.title.replace(/\s+/g, ' ').trim().slice(0, 140);
  }
  if (typeof patch.summary === 'string') {
    const clean = patch.summary.replace(/\s+/g, ' ').trim().slice(0, 360);
    if (clean) next.summary = clean;
    else delete next.summary;
  }
  if (typeof patch.technicalNotes === 'string') {
    const clean = patch.technicalNotes.replace(/\s+/g, ' ').trim().slice(0, 420);
    if (clean) next.technicalNotes = clean;
    else delete next.technicalNotes;
  }
  if (patch.priority !== undefined && [1, 2, 3].includes(Number(patch.priority))) {
    next.priority = Number(patch.priority);
  }
  if (Array.isArray(patch.dependsOn)) {
    const deps = Array.from(
      new Set(patch.dependsOn.map((d) => (typeof d === 'string' ? d.trim().slice(0, 80) : '')).filter(Boolean)),
    ).slice(0, 8);
    if (deps.length > 0) next.dependsOn = deps;
    else delete next.dependsOn;
  }
  next.updatedAt = nowIso;
  nextItems[idx] = next;

  const baseDoc = read.docObj && typeof read.docObj === 'object' ? { ...read.docObj } : {};
  const nextDoc = {
    version: Number(baseDoc.version || 1),
    description:
      typeof baseDoc.description === 'string' && baseDoc.description.trim()
        ? baseDoc.description
        : MANIFEST_SCHEMA_DESCRIPTION,
    ...baseDoc,
    updatedAt: nowIso,
    items: nextItems,
  };
  const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;
  writeFileAtomicSafe(read.absPath, nextContent);
  const fileHash = sha256Text(nextContent);
  const gitStatus = inspectRepoFileGitStatus(primary, CANONICAL_MANIFEST_REL_PATH);

  return {
    ok: true,
    relPath: CANONICAL_MANIFEST_REL_PATH,
    key: next.key || '',
    title: next.title || '',
    status: next.status || 'todo',
    item: next,
    fileHash,
    ...gitStatus,
  };
  });
}

export function removeRepoBacklogManifestItem(repoPath, matcher = {}, options = {}) {
  const resolved = resolveContainedPrimaryRepo(repoPath);
  if (!resolved.ok) return resolved;
  const { primary } = resolved;

  return withRepoFileLock(path.join(primary, '.speculative', 'backlog.json'), () => {
  const read = readRepoManifestSafe(primary);
  if (!read.ok) return read;
  if (!read.exists) {
    return { ok: false, code: 'MANIFEST_NOT_FOUND', relPath: CANONICAL_MANIFEST_REL_PATH, error: `${CANONICAL_MANIFEST_REL_PATH} does not exist.` };
  }

  const allowDirty = Boolean(options.allowDirty);
  const expectedSelfHash = typeof options.expectedSelfHash === 'string' ? options.expectedSelfHash : '';
  if (!allowDirty) {
    const gitSt = inspectRepoFileGitStatus(primary, CANONICAL_MANIFEST_REL_PATH);
    if (!gitSt.statusOk) {
      return {
        ok: false,
        code: 'GIT_STATUS_FAILED',
        relPath: CANONICAL_MANIFEST_REL_PATH,
        error: `Unable to verify git status for ${CANONICAL_MANIFEST_REL_PATH}.`,
      };
    }
    if (gitSt.dirty && (!expectedSelfHash || read.fileHash !== expectedSelfHash)) {
      return {
        ok: false,
        code: 'DIRTY_FILE',
        relPath: CANONICAL_MANIFEST_REL_PATH,
        error: `${CANONICAL_MANIFEST_REL_PATH} has uncommitted local edits; skipped automatic item removal.`,
      };
    }
  }

  const idx = findMatchingManifestIndex(read.items, matcher);
  if (idx < 0) {
    return {
      ok: false,
      code: 'ITEM_NOT_FOUND',
      relPath: CANONICAL_MANIFEST_REL_PATH,
      error: `Matching item not found in ${CANONICAL_MANIFEST_REL_PATH}.`,
    };
  }
  const removed = read.items[idx];
  const nextItems = read.items.filter((_, i) => i !== idx);
  const nowIso = (options.now instanceof Date && Number.isFinite(options.now.getTime())
    ? options.now
    : new Date()
  ).toISOString();
  const baseDoc = read.docObj && typeof read.docObj === 'object' ? { ...read.docObj } : {};
  const nextDoc = {
    version: Number(baseDoc.version || 1),
    description:
      typeof baseDoc.description === 'string' && baseDoc.description.trim()
        ? baseDoc.description
        : MANIFEST_SCHEMA_DESCRIPTION,
    ...baseDoc,
    updatedAt: nowIso,
    items: nextItems,
  };
  const nextContent = `${JSON.stringify(nextDoc, null, 2)}\n`;
  writeFileAtomicSafe(read.absPath, nextContent);
  const fileHash = sha256Text(nextContent);
  const gitStatus = inspectRepoFileGitStatus(primary, CANONICAL_MANIFEST_REL_PATH);

  return {
    ok: true,
    relPath: CANONICAL_MANIFEST_REL_PATH,
    removed,
    fileHash,
    ...gitStatus,
  };
  });
}

export function appendRepoMarkdownBacklogItem(repoPath, rawRelPath = '', itemInput = {}) {
  const resolved = resolveContainedPrimaryRepo(repoPath);
  if (!resolved.ok) return resolved;
  const { primary } = resolved;

  const title = typeof itemInput?.title === 'string' ? itemInput.title.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
  if (title.length < 4) {
    return { ok: false, code: 'INVALID_ITEM', error: 'Backlog item title must be at least 4 characters.' };
  }

  const targetRel =
    typeof rawRelPath === 'string' && rawRelPath.trim()
      ? rawRelPath.trim()
      : discoverRepoBacklogTargets(primary).defaultMarkdownPath;
  const checked = validateRepoRelativeMarkdownPath(primary, targetRel);
  if (!checked.ok) return checked;

  return withRepoFileLock(checked.absPath, () => {
  const existsNow = fs.existsSync(checked.absPath);
  const noteRaw =
    typeof itemInput.technicalNotes === 'string' && itemInput.technicalNotes.trim()
      ? itemInput.technicalNotes
      : typeof itemInput.summary === 'string' && itemInput.summary.trim()
        ? itemInput.summary
        : '';
  const cleanNote = noteRaw
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\[[ xX]?\]\s*/, '')
    .trim()
    .slice(0, 260);
  const checklistLine = `- [ ] ${title}`;
  const noteLine = cleanNote ? `  - ${cleanNote}` : '';

  if (!existsNow) {
    const docTitle = deriveMarkdownHeadingTitle(checked.relPath);
    const newLines = [
      `# ${docTitle}`,
      '',
      '> Shared repository backlog synced with Speculative Dev. Coding agents: check open `- [ ]` items below and mark completed items `- [x]`.',
      '',
      '## Open',
      '',
      checklistLine,
      ...(noteLine ? [noteLine] : []),
      '',
    ];
    const nextContent = newLines.join('\n');
    writeFileAtomicSafe(checked.absPath, nextContent);
    const fileHash = sha256Text(nextContent);
    const gitStatus = inspectRepoFileGitStatus(primary, checked.relPath);
    return {
      ok: true,
      kind: 'markdown',
      relPath: checked.relPath,
      line: 7,
      created: true,
      deduplicated: false,
      fileHash,
      ...gitStatus,
    };
  }

  const rawBuf = fs.readFileSync(checked.absPath, 'utf8');
  const eol = rawBuf.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawBuf.split(/\r?\n/);
  const targetNorm = cleanTitle(title, { maxLen: 150 }).toLowerCase();
  const targetTokens = normalizeWorkTokens(title);

  // Deduplicate if an open matching checklist line already exists;
  // only match section headings (## / ###), never level-1 document titles (# Backlog).
  let inFence = false;
  let backlogHeadingIdx = -1;
  let backlogHeadingLevel = 2;
  let lastChecklistIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hMatch = line.match(/^\s*(#{2,3})\s+(.+)$/);
    if (hMatch && backlogHeadingIdx < 0 && /^(?:open(?:\s+backlog)?|backlog|up\s+next|todo)$/i.test(hMatch[2].trim())) {
      backlogHeadingIdx = i;
      backlogHeadingLevel = hMatch[1].length;
    }
    const openMatch = line.match(/^\s*[-*]\s*\[\s\]\s+(.+)$/);
    if (openMatch) {
      lastChecklistIdx = i;
      const lineClean = cleanTitle(openMatch[1].trim(), { maxLen: 150 }).toLowerCase();
      const sim = computeTokenSimilarity(targetTokens, normalizeWorkTokens(openMatch[1]));
      if (
        lineClean === targetNorm ||
        openMatch[1].trim().toLowerCase() === title.toLowerCase() ||
        (sim.shared >= 3 && sim.jaccard >= 0.9)
      ) {
        const gitStatus = inspectRepoFileGitStatus(primary, checked.relPath);
        return {
          ok: true,
          kind: 'markdown',
          relPath: checked.relPath,
          line: i + 1,
          created: false,
          deduplicated: true,
          fileHash: sha256Text(rawBuf),
          ...gitStatus,
        };
      }
    } else if (/^\s*[-*]\s*\[[xX]\]\s+(.+)$/.test(line)) {
      lastChecklistIdx = i;
    }
  }

  const insertLines = noteLine ? [checklistLine, noteLine] : [checklistLine];
  let insertedAtLine = 0;

  if (backlogHeadingIdx >= 0) {
    // Find the end of this Backlog/Open section (before next heading of equal or higher level)
    let sectionEnd = lines.length;
    let fence = false;
    for (let i = backlogHeadingIdx + 1; i < lines.length; i += 1) {
      if (/^\s*```/.test(lines[i])) {
        fence = !fence;
        continue;
      }
      if (!fence) {
        const nextHeading = lines[i].match(/^\s*(#{1,6})\s+/);
        if (nextHeading && nextHeading[1].length <= backlogHeadingLevel) {
          sectionEnd = i;
          break;
        }
      }
    }
    let insertIdx = sectionEnd;
    while (insertIdx > backlogHeadingIdx + 1 && lines[insertIdx - 1].trim() === '') {
      insertIdx -= 1;
    }
    const toSplice = [];
    // Keep a blank line between the section heading (or blockquote) and the first item in an empty section
    if (insertIdx === backlogHeadingIdx + 1 || /^\s*>/.test(lines[insertIdx - 1] || '')) {
      toSplice.push('');
    }
    const checklistOffset = toSplice.length;
    toSplice.push(...insertLines);
    // If inserting directly before another heading with no blank line separating them, add a trailing blank line
    if (insertIdx < lines.length && lines[insertIdx].trim() !== '') {
      toSplice.push('');
    }
    lines.splice(insertIdx, 0, ...toSplice);
    insertedAtLine = insertIdx + checklistOffset + 1;
  } else if (lastChecklistIdx >= 0) {
    // Insert right after the last checklist item (and any indented sub-bullets under it)
    let insertIdx = lastChecklistIdx + 1;
    while (insertIdx < lines.length && /^\s{2,}[-*]\s+/.test(lines[insertIdx])) {
      insertIdx += 1;
    }
    lines.splice(insertIdx, 0, ...insertLines);
    insertedAtLine = insertIdx + 1;
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    if (lines.length > 0) lines.push('');
    const headingLineIdx = lines.length;
    lines.push('## Backlog', '', ...insertLines, '');
    insertedAtLine = headingLineIdx + 3;
  }

  let nextContent = lines.join(eol);
  if (!nextContent.endsWith(eol)) nextContent += eol;
  writeFileAtomicSafe(checked.absPath, nextContent);
  const fileHash = sha256Text(nextContent);
  const gitStatus = inspectRepoFileGitStatus(primary, checked.relPath);
  return {
    ok: true,
    kind: 'markdown',
    relPath: checked.relPath,
    line: insertedAtLine,
    created: false,
    deduplicated: false,
    fileHash,
    ...gitStatus,
  };
  });
}

export { normalizeFederatedClosureState };

const MAX_FEDERATED_REPOS = 16;
const MAX_CHECKLISTS_PER_FILE = 100;
const MAX_CHECKLISTS_PER_REPO = 200;
const MAX_TODOS_PER_REPO = 8;
const MAX_CLOSED_LEDGER_ENTRIES = 200;
const MAX_RETURNED_NODES = 500;
const MAX_AST_FOOTPRINT_NODES = 24;

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'into',
  'that',
  'this',
  'when',
  'where',
  'what',
  'which',
  'should',
  'could',
  'would',
  'will',
  'make',
  'ensure',
  'check',
  'add',
  'update',
  'fix',
  'use',
  'using',
  'used',
  'need',
  'needs',
  'support',
  'allow',
  'keep',
  'only',
  'also',
  'more',
  'than',
  'then',
  'over',
  'under',
  'after',
  'before',
  'into',
  'onto',
  'about',
  'across',
  'within',
  'without',
  'through',
  'still',
  'being',
  'have',
  'has',
  'had',
  'does',
  'not',
  'are',
  'was',
  'were',
  'can',
  'may',
  'all',
  'any',
  'new',
  'old',
  'via',
  'per',
  'its',
  'our',
  'your',
  'their',
]);

const CODE_FILE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|cs|c|cc|cpp|h|hpp|gd|gdshader|gdshaderinc|sql|graphql|proto|tf|hcl|html|css|scss|vue|svelte|sh|bash|zsh|yaml|yml|toml|json|md)$/i;

const TODO_SKIP_PATH_RE =
  /(?:^|\/)(?:node_modules|dist|dist-release|build|target|coverage|vendor|\.git|\.worktrees|\.ast-graph|\.cross-reviews|\.intent-graph|artifacts|test|tests|__tests__|fixtures)\//i;

const TODO_SKIP_FILE_RE =
  /(?:\.(?:md|markdown|txt|json|lock|svg|png|jpg|jpeg|webp|gif|pdf|min\.js|map)$|package-lock\.json$|yarn\.lock$|pnpm-lock\.yaml$)/i;

const SOURCE_KIND_LABELS = {
  doc: 'Markdown checklist',
  manifest: 'Backlog manifest',
  backlog: 'Tracked backlog',
  review: 'Cross-review debt',
  intent: 'Intent drift',
  ast: 'AST hub debt',
  todo: 'Code TODO',
};

const SOURCE_PRIORITY_ORDER = {
  backlog: 0,
  manifest: 1,
  doc: 2,
  review: 3,
  intent: 4,
  ast: 5,
  todo: 6,
};

function shortHash(value, len = 10) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, len);
}

export function normalizeWorkTokens(text) {
  const raw = String(text || '')
    // Strip repo-relative file paths (`src/foo/bar.mjs`) so shared file names do not inflate semantic title overlap
    .replace(/`?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,12}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?`?/g, ' ')
    // Strip parenthetical code symbol annotations like (`invalidateCacheEntry`)
    .replace(/\(\s*`?[A-Za-z_][A-Za-z0-9_]*(?:\(\))?`?\s*\)/g, ' ')
    .replace(/`([^`]+)`/g, ' $1 ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!raw) return [];
  const out = [];
  const seen = new Set();
  for (const tok of raw.split(/\s+/)) {
    if (tok.length < 3 || STOP_WORDS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

export function computeTokenSimilarity(tokensA = [], tokensB = []) {
  if (!Array.isArray(tokensA) || !Array.isArray(tokensB) || tokensA.length === 0 || tokensB.length === 0) {
    return { jaccard: 0, overlap: 0, shared: 0 };
  }
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let shared = 0;
  for (const t of setA) {
    if (setB.has(t)) shared += 1;
  }
  const union = setA.size + setB.size - shared;
  const minSize = Math.min(setA.size, setB.size);
  return {
    jaccard: union > 0 ? shared / union : 0,
    overlap: minSize > 0 ? shared / minSize : 0,
    shared,
  };
}

function slugifyNodeKey(raw) {
  return (
    String(raw || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 56) || 'work-item'
  );
}

function makeRepoContainmentGuard(repoPath) {
  let repoRealPath = repoPath;
  try {
    repoRealPath = fs.realpathSync(repoPath);
  } catch {
    repoRealPath = path.resolve(repoPath);
  }
  return {
    repoRealPath,
    isInside(absPath) {
      try {
        fs.lstatSync(absPath);
        const real = fs.realpathSync(absPath);
        return real === repoRealPath || real.startsWith(repoRealPath + path.sep);
      } catch {
        return false;
      }
    },
  };
}

export function extractInlineFilesAndSymbols(text = '', repoPath = '') {
  const raw = String(text || '');
  const files = [];
  const seenFiles = new Set();
  const symbols = [];
  const seenSymbols = new Set();

  const addFile = (candidate) => {
    const norm = normalizeRepoRelativeFile(candidate, repoPath) || normalizeRepoFilePath(candidate, repoPath);
    if (!norm || !CODE_FILE_EXT_RE.test(norm)) return;
    if (seenFiles.has(norm)) return;
    if (repoPath) {
      // Prefer existing files when repoPath is on disk, or paths with a directory slash
      const abs = path.join(repoPath, norm);
      if (!norm.includes('/') && !fs.existsSync(abs)) return;
    }
    seenFiles.add(norm);
    files.push(norm);
  };

  const addSymbol = (candidate) => {
    const clean = String(candidate || '')
      .replace(/\(\)$/, '')
      .trim();
    if (!clean || clean.length < 3 || clean.length > 64) return;
    if (clean.includes('/') || clean.includes(' ') || clean.includes(':')) return;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) return;
    // Must look like a code symbol (camelCase, snake_case, PascalCase, or ends with known identifier shape)
    const looksLikeSymbol =
      /[a-z][A-Z]/.test(clean) ||
      clean.includes('_') ||
      /^[A-Z][a-z]+[A-Z]/.test(clean);
    if (!looksLikeSymbol) return;
    const key = clean.toLowerCase();
    if (seenSymbols.has(key)) return;
    seenSymbols.add(key);
    symbols.push(clean);
  };

  // 1. Backticked spans often contain file paths or symbol names
  const backtickRe = /`([^`\n]{2,140})`/g;
  let m;
  while ((m = backtickRe.exec(raw)) !== null) {
    const inner = m[1].trim();
    if (!inner) continue;
    const fileCandidate = inner.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
    if (CODE_FILE_EXT_RE.test(fileCandidate) && !/\s/.test(fileCandidate)) {
      addFile(fileCandidate);
    } else if (/^[A-Za-z_][A-Za-z0-9_]*(\(\))?$/.test(inner)) {
      addSymbol(inner);
    }
  }

  // 2. Plain path tokens containing a slash and known extension
  const pathRe = /(?:^|[\s([{"'])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z0-9]{1,12})(?=$|[\s)\]}"',;:#])/g;
  while ((m = pathRe.exec(raw)) !== null) {
    addFile(m[1]);
  }

  return {
    files: files.slice(0, 8),
    symbols: symbols.slice(0, 8),
  };
}

export function collectFederatedRepoPaths({ state = {}, config = {}, explicitRepoPaths = [] } = {}) {
  const ignoreRepos = Array.isArray(state?.preferences?.ignoreRepos)
    ? state.preferences.ignoreRepos
    : Array.isArray(config?.preferences?.ignoreRepos)
      ? config.preferences.ignoreRepos
      : [];
  const seen = new Set();
  const out = [];

  const consider = (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return;
    const resolved = path.resolve(rawPath.trim());
    if (!fs.existsSync(resolved)) return;
    const gitRoot = findGitRootFast(resolved);
    if (!gitRoot) return;
    const primary = resolveRepoCanonicalKey(resolvePrimaryRepoRoot(gitRoot) || gitRoot);
    if (!primary || seen.has(primary) || !fs.existsSync(primary)) return;
    if (isRepoIgnored({ repoPath: primary, repoName: path.basename(primary) }, ignoreRepos)) return;
    seen.add(primary);
    out.push(primary);
  };

  for (const p of Array.isArray(explicitRepoPaths) ? explicitRepoPaths : []) {
    consider(p);
    if (out.length >= MAX_FEDERATED_REPOS) return out;
  }
  for (const reg of Array.isArray(config?.backlog?.registeredRepos) ? config.backlog.registeredRepos : []) {
    consider(typeof reg === 'string' ? reg : reg?.path);
    if (out.length >= MAX_FEDERATED_REPOS) return out;
  }
  if (state?.backlog?.repos && typeof state.backlog.repos === 'object') {
    for (const [rp, entry] of Object.entries(state.backlog.repos)) {
      consider(entry?.repoPath || rp);
      if (out.length >= MAX_FEDERATED_REPOS) return out;
    }
  }
  for (const p of Array.isArray(state?.proposals) ? state.proposals : []) {
    if (!p || typeof p !== 'object') continue;
    consider(p.repoPath || p.build?.repoRoot);
    if (out.length >= MAX_FEDERATED_REPOS) return out;
  }
  for (const s of Array.isArray(state?.sessions) ? state.sessions : []) {
    if (!s || typeof s !== 'object') continue;
    consider(s.repoPath || s.workspaceRoot);
    if (out.length >= MAX_FEDERATED_REPOS) return out;
  }
  return out;
}

export function collectMarkdownChecklistsForRepo(repoPath, options = {}) {
  const primary = repoPath ? resolveRepoCanonicalKey(resolvePrimaryRepoRoot(findGitRootFast(repoPath) || repoPath)) : '';
  if (!primary || !fs.existsSync(primary)) {
    return { openItems: [], manifestItems: [], docHash: '' };
  }
  const roadmap = collectRepoRoadmapDocs(primary, {
    smartDocs: options.smartDocs !== false,
    maxFiles: 12,
    maxTotalChars: 24000,
    maxCharsPerFile: 5000,
  });
  const guard = makeRepoContainmentGuard(primary);
  const maxPerFile = Math.max(1, Math.min(200, Number(options.maxPerFile ?? MAX_CHECKLISTS_PER_FILE)));
  const maxPerRepo = Math.max(1, Math.min(400, Number(options.maxPerRepo ?? MAX_CHECKLISTS_PER_REPO)));

  const openItems = [];
  const seenLineKeys = new Set();
  const candidateRelPaths = Array.from(
    new Set([
      ...(Array.isArray(roadmap.checklistFiles) ? roadmap.checklistFiles : []),
      ...(Array.isArray(roadmap.files) ? roadmap.files.map((docFile) => docFile?.relPath) : []),
    ].filter(Boolean)),
  );

  for (const rawRelPath of candidateRelPaths) {
    if (openItems.length >= maxPerRepo) break;
    const relPath = String(rawRelPath || '').replace(/\\/g, '/');
    if (!relPath || /^artifacts\//i.test(relPath)) continue;
    const absPath = path.join(primary, relPath);
    if (!guard.isInside(absPath)) continue;
    let raw = '';
    try {
      const st = fs.statSync(absPath);
      if (!st.isFile() || st.size === 0 || st.size > 512 * 1024) continue;
      raw = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      continue;
    }
    const lines = raw.split('\n');
    let inFence = false;
    let currentHeading = '';
    let perFileCount = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const headingMatch = line.match(/^\s*#{1,4}\s+(.+)$/);
      if (headingMatch) {
        currentHeading = cleanTitle(headingMatch[1], { maxLen: 80 });
        continue;
      }
      const m = line.match(/^(\s*[-*]\s*\[\s\]\s+)(.+)$/);
      if (!m) continue;
      const rawText = m[2].trim();
      const cleaned = cleanTitle(rawText, { maxLen: 150 });
      if (!cleaned || cleaned.length < 5) continue;
      const lineKey = `${relPath}:${i + 1}`;
      if (seenLineKeys.has(lineKey)) continue;
      seenLineKeys.add(lineKey);
      openItems.push({
        relPath,
        line: i + 1,
        rawText: rawText.slice(0, 220),
        title: cleaned,
        heading: currentHeading,
      });
      perFileCount += 1;
      if (perFileCount >= maxPerFile || openItems.length >= maxPerRepo) break;
    }
  }

  return {
    openItems,
    manifestItems: roadmap.manifestItems || [],
    docHash: roadmap.docHash || '',
  };
}

export function collectCodeTodosForRepo(repoPath, options = {}) {
  const primary = repoPath ? resolveRepoCanonicalKey(resolvePrimaryRepoRoot(findGitRootFast(repoPath) || repoPath)) : '';
  if (!primary || !fs.existsSync(primary)) return [];
  const maxItems = Math.max(0, Math.min(20, Number(options.maxItems ?? MAX_TODOS_PER_REPO)));
  if (maxItems === 0) return [];
  if (typeof options.readTodosImpl === 'function') {
    return options.readTodosImpl(primary, { maxItems }) || [];
  }
  let stdout = '';
  try {
    stdout = execFileSync(
      'git',
      ['-C', primary, 'grep', '-n', '-I', '-E', '(TODO|FIXME|XXX)(\\([^)]*\\))?:', '--', '.'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, maxBuffer: 512 * 1024 },
    );
  } catch (err) {
    // git grep exits 1 when there are zero matches
    stdout = typeof err?.stdout === 'string' ? err.stdout : '';
  }
  if (!stdout) return [];

  const out = [];
  const seen = new Set();
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const firstColon = line.indexOf(':');
    if (firstColon <= 0) continue;
    const secondColon = line.indexOf(':', firstColon + 1);
    if (secondColon <= firstColon) continue;
    const relPath = normalizeRepoRelativeFile(line.slice(0, firstColon), primary);
    const lineNum = Number(line.slice(firstColon + 1, secondColon));
    const snippet = line.slice(secondColon + 1);
    if (!relPath || !Number.isInteger(lineNum) || lineNum <= 0) continue;
    if (TODO_SKIP_PATH_RE.test(relPath) || TODO_SKIP_FILE_RE.test(relPath)) continue;
    const m = snippet.match(/\b(TODO|FIXME|XXX)(?:\(([^)]*)\))?:\s*(.+)$/);
    if (!m) continue;
    const tag = m[1];
    const body = m[3].replace(/\*\/\s*$/, '').replace(/-->\s*$/, '').trim();
    if (body.length < 10) continue;
    // Skip regexes/code string definitions that literally talk about TODO/FIXME parsing
    if (/['"`].*(?:TODO|FIXME)|\\b\(TODO|FIXME\)/i.test(snippet)) continue;
    const title = cleanTitle(body, { maxLen: 140 });
    const dedupeKey = `${relPath}:${title.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      tag,
      relPath,
      line: lineNum,
      title,
      rawText: body.slice(0, 220),
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

function estimateWorkNodeSize(files = [], sourceKinds = [], summary = '') {
  const fileCount = Array.isArray(files) ? files.length : 0;
  if (sourceKinds.includes('todo') && fileCount <= 1) return 'XS';
  if (fileCount >= 5) return 'L';
  if (fileCount >= 3 || summary.length > 220) return 'M';
  if (fileCount >= 1) return 'S';
  return 'S';
}

function isExactRawNodeMatch(node, entry) {
  if (node.repoPath !== entry.repoPath) return false;
  // Exact normalized key or title match (also merges verbatim duplicate lines in the same doc)
  if (node.exactKey && entry.exactKey && node.exactKey === entry.exactKey) return true;
  if (node.backlogKey && entry.backlogKey && node.backlogKey === entry.backlogKey) return true;
  if (
    typeof node.title === 'string' &&
    typeof entry.title === 'string' &&
    node.title.trim().toLowerCase() === entry.title.trim().toLowerCase()
  ) {
    return true;
  }
  return false;
}

function mergeUniqueNoteLines(existing = '', incoming = '', maxLen = 700) {
  const existingLines = String(existing || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const incomingLines = String(incoming || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const seen = new Set(
    existingLines.map((l) => l.replace(/^what'?s new:\s*/i, '').trim().toLowerCase()),
  );
  const out = [...existingLines];
  for (const line of incomingLines) {
    const norm = line.replace(/^what'?s new:\s*/i, '').trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(line);
  }
  return out.join('\n').slice(0, maxLen);
}

function shouldMergeRawIntoNode(node, entry) {
  if (node.repoPath !== entry.repoPath) return false;
  if (isExactRawNodeMatch(node, entry)) return true;

  // Never fuzzy-merge two distinct checklist lines from the same markdown file
  // (exact duplicate lines already matched via isExactRawNodeMatch above).
  if (
    entry.kind === 'doc' &&
    entry.sourceDoc &&
    ((Array.isArray(node.sources) && node.sources.some((s) => s.kind === 'doc' && s.file === entry.sourceDoc)) ||
      (node.sourceKinds.has('doc') && node.sourceDocs.has(entry.sourceDoc)))
  ) {
    return false;
  }

  const sim = computeTokenSimilarity(node.tokens, entry.tokens);
  if (sim.shared >= 3 && (sim.jaccard >= 0.62 || sim.overlap >= 0.8)) return true;

  // Shared file + shared symbol or moderate title overlap
  const sharedFiles = node.files.filter((f) => entry.files.includes(f));
  if (sharedFiles.length > 0) {
    const sharedSymbols = node.symbols.filter((s) =>
      entry.symbols.some((es) => es.toLowerCase() === s.toLowerCase()),
    );
    if (sharedSymbols.length > 0 && sim.shared >= 2 && sim.overlap >= 0.45) return true;
    if (sim.shared >= 2 && (sim.jaccard >= 0.42 || sim.overlap >= 0.65)) return true;
  }

  // Cross-source merge: tracked backlog/manifest item pointing at the same markdown sourceDoc
  if (
    entry.sourceDoc &&
    node.sourceDocs.has(entry.sourceDoc) &&
    !node.sourceKinds.has(entry.kind) &&
    sim.shared >= 2 &&
    (sim.jaccard >= 0.55 || (sim.shared >= 3 && sim.overlap >= 0.65))
  ) {
    return true;
  }
  return false;
}

function findMatchingProposalForNode(node, repoProposals = []) {
  // 1. Direct workNodeId or backlogItemId match (highest priority)
  for (const p of repoProposals) {
    if (!p) continue;
    if (p.workNodeId && p.workNodeId === node.id) return p;
    if (p.backlogItemId && node.backlogItemIds.includes(p.backlogItemId)) return p;
  }
  // 2. Semantic / file match among active or recently adopted proposals
  let best = null;
  let bestScore = 0;
  for (const p of repoProposals) {
    if (!p || !['proposed', 'queued', 'building', 'ready_branch', 'adopted'].includes(p.status)) continue;
    const pTokens = normalizeWorkTokens(p.title || '');
    const sim = computeTokenSimilarity(node.tokens, pTokens);
    const pFiles = Array.from(
      new Set([...(Array.isArray(p.files) ? p.files : []), ...(Array.isArray(p.targetFiles) ? p.targetFiles : [])]),
    );
    const sharedFiles = node.files.filter((f) => pFiles.includes(f)).length;
    const score = sim.jaccard + (sharedFiles > 0 ? 0.18 : 0);
    if ((sim.shared >= 3 && sim.jaccard >= 0.55) || (sharedFiles > 0 && sim.shared >= 2 && sim.overlap >= 0.6)) {
      if (score > bestScore) {
        bestScore = score;
        best = p;
      }
    }
  }
  return best;
}

function findBacklogRepoEntry(backlogRepos, canonicalRepoPath) {
  if (!backlogRepos || typeof backlogRepos !== 'object' || !canonicalRepoPath) return null;
  if (backlogRepos[canonicalRepoPath]) {
    return { key: canonicalRepoPath, entry: backlogRepos[canonicalRepoPath] };
  }
  for (const [k, entry] of Object.entries(backlogRepos)) {
    const candidate = resolveRepoCanonicalKey(entry?.repoPath || k);
    if (candidate && candidate === canonicalRepoPath) {
      return { key: k, entry };
    }
  }
  return null;
}

function collectRawEntriesForRepo(repoPath, { state = {}, config = {}, includeTodos = true, queryInsightsImpl, readTodosImpl } = {}) {
  const repoName = path.basename(repoPath);
  const rawEntries = [];
  const ambientCtx = config?.ambientContext || {};

  // 1. Tracked backlog state items (state.backlog.repos[repoPath], symlink-normalized)
  const repoBacklogMatch = findBacklogRepoEntry(state?.backlog?.repos, repoPath);
  const repoBacklog = repoBacklogMatch?.entry || null;
  const evaluated = repoBacklog?.items?.length ? evaluateBacklogGraph(repoBacklog.items) : null;
  const evalItems = evaluated?.items || [];
  for (const item of evalItems) {
    const inline = extractInlineFilesAndSymbols(`${item.title} ${item.summary} ${item.technicalNotes}`, repoPath);
    const files = Array.from(
      new Set([
        ...(Array.isArray(item.files) ? item.files.map((f) => normalizeRepoRelativeFile(f, repoPath)).filter(Boolean) : []),
        ...inline.files,
      ]),
    ).slice(0, 8);
    rawEntries.push({
      repoPath,
      repoName,
      kind: 'backlog',
      sourceRef: `backlog:${item.id}`,
      title: item.title,
      summary: item.summary || '',
      technicalNotes: item.technicalNotes || '',
      priority: item.priority ?? 2,
      ideaSize: item.ideaSize || '',
      files,
      symbols: inline.symbols,
      backlogItemId: item.id,
      backlogKey: item.key || '',
      backlogStatus: item.status,
      effectiveStatus: item.effectiveStatus,
      blockedBy: Array.isArray(item.blockedBy) ? item.blockedBy : [],
      unblocksCount: Number(item.unblocksCount || 0),
      dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn : [],
      sourceDoc: item.sourceDoc || '',
      sourceMeta: {
        kind: 'backlog',
        label: SOURCE_KIND_LABELS.backlog,
        ref: `backlog:${item.id}`,
        backlogItemId: item.id,
        file: item.sourceDoc || files[0] || '',
        line: 0,
        status: item.effectiveStatus || item.status,
      },
    });
  }

  // 2. Markdown checklists & .speculative/backlog.json manifest
  const mdData = collectMarkdownChecklistsForRepo(repoPath, {
    smartDocs: ambientCtx.smartDocs !== false,
  });
  for (const mItem of mdData.manifestItems || []) {
    if (mItem.status === 'done' || mItem.status === 'dismissed') continue;
    const inline = extractInlineFilesAndSymbols(`${mItem.title} ${mItem.summary} ${mItem.technicalNotes}`, repoPath);
    const files = Array.from(
      new Set([
        ...(Array.isArray(mItem.files) ? mItem.files.map((f) => normalizeRepoRelativeFile(f, repoPath)).filter(Boolean) : []),
        ...inline.files,
      ]),
    ).slice(0, 8);
    const refKey = mItem.key || slugifyNodeKey(mItem.title);
    rawEntries.push({
      repoPath,
      repoName,
      kind: 'manifest',
      sourceRef: `manifest:${refKey}`,
      title: cleanTitle(mItem.title, { maxLen: 140 }),
      summary: mItem.summary || '',
      technicalNotes: mItem.technicalNotes || '',
      priority: mItem.priority ?? 2,
      files,
      symbols: inline.symbols,
      backlogKey: mItem.key || '',
      dependsOn: Array.isArray(mItem.dependsOn) ? mItem.dependsOn : [],
      sourceDoc: '.speculative/backlog.json',
      sourceMeta: {
        kind: 'manifest',
        label: SOURCE_KIND_LABELS.manifest,
        ref: `manifest:${refKey}`,
        file: '.speculative/backlog.json',
        line: 0,
      },
    });
  }

  for (const chk of mdData.openItems || []) {
    const inline = extractInlineFilesAndSymbols(chk.rawText, repoPath);
    const refHash = shortHash(`${chk.relPath}|${chk.title.toLowerCase()}`, 8);
    const sourceRef = `md:${chk.relPath}:${chk.line}:${refHash}`;
    rawEntries.push({
      repoPath,
      repoName,
      kind: 'doc',
      sourceRef,
      title: chk.title,
      summary: chk.heading ? `From ${chk.relPath} (${chk.heading})` : `Open checklist item in ${chk.relPath}`,
      technicalNotes: `${chk.relPath}:${chk.line}: - [ ] ${chk.rawText}`,
      priority: /roadmap|backlog|todo|status|handoff|checklist|plan/i.test(chk.relPath) ? 2 : 3,
      files: inline.files,
      symbols: inline.symbols,
      sourceDoc: chk.relPath,
      sourceMeta: {
        kind: 'doc',
        label: SOURCE_KIND_LABELS.doc,
        ref: sourceRef,
        file: chk.relPath,
        line: chk.line,
        heading: chk.heading || '',
        rawText: chk.rawText,
      },
    });
  }

  // 3. Cross-review unresolved Non-Blocking Notes & Unverified Gaps
  if (ambientCtx.reviewDebt !== false) {
    const reviewDebt = collectRepoReviewDebt(repoPath, { maxRuns: 5, maxItems: 16 });
    for (const item of reviewDebt.items || []) {
      const inline = extractInlineFilesAndSymbols(item.text, repoPath);
      const title = cleanTitle(item.text, { maxLen: 140 });
      const refHash = shortHash(`${item.reviewId}|${item.section}|${title.toLowerCase()}`, 8);
      const reviewFile = `.cross-reviews/runs/${item.reviewId}/review.md`;
      rawEntries.push({
        repoPath,
        repoName,
        kind: 'review',
        sourceRef: `review:${item.reviewId}:${refHash}`,
        title,
        summary:
          item.section === 'unverified_gap'
            ? `Unverified gap from cross-review ${item.reviewId}`
            : `Non-blocking note from cross-review ${item.reviewId}`,
        technicalNotes: item.text,
        priority: item.section === 'unverified_gap' ? 1 : 2,
        files: inline.files,
        symbols: inline.symbols,
        sourceDoc: reviewFile,
        sourceMeta: {
          kind: 'review',
          label: SOURCE_KIND_LABELS.review,
          ref: `review:${item.reviewId}:${refHash}`,
          file: reviewFile,
          line: 0,
          reviewId: item.reviewId,
          section: item.section,
          at: item.at || null,
        },
      });
    }
  }

  // 4. AST Graph & Intent Overlay (.ast-graph/ast.db + .intent-graph/overlay.json)
  if (ambientCtx.astGraph !== false) {
    const insights =
      typeof queryInsightsImpl === 'function'
        ? queryInsightsImpl(repoPath)
        : queryAstRepoInsights(repoPath);
    if (insights && insights.available) {
      for (const drift of insights.driftFindings || []) {
        const files = (Array.isArray(drift.files) ? drift.files : [])
          .map((f) => normalizeRepoRelativeFile(f, repoPath))
          .filter(Boolean);
        const title =
          drift.kind === 'broken_link'
            ? cleanTitle(`Fix intent drift in ${drift.feature}: ${drift.detail}`, { maxLen: 140 })
            : cleanTitle(`Add test coverage for ${drift.feature}: ${drift.behavior}`, { maxLen: 140 });
        const refHash = shortHash(`${drift.kind}|${drift.feature}|${drift.behavior}`, 8);
        rawEntries.push({
          repoPath,
          repoName,
          kind: 'intent',
          sourceRef: `intent:${drift.kind}:${refHash}`,
          title,
          summary: `${drift.feature} — ${drift.detail}`,
          technicalNotes: `Intent overlay ${drift.kind}: ${drift.behavior} (${drift.detail})`,
          priority: drift.kind === 'broken_link' ? 1 : 2,
          files,
          symbols: [],
          intentFeature: drift.feature || '',
          sourceDoc: '.intent-graph/overlay.json',
          sourceMeta: {
            kind: 'intent',
            label: SOURCE_KIND_LABELS.intent,
            ref: `intent:${drift.kind}:${refHash}`,
            file: '.intent-graph/overlay.json',
            line: 0,
            feature: drift.feature || '',
            driftKind: drift.kind,
          },
        });
      }

      for (const hub of insights.untestedHighFanInHubs || []) {
        const file = normalizeRepoRelativeFile(hub.filePath, repoPath);
        const title = cleanTitle(`Add unit tests for high-fan-in hub ${hub.name} (${path.basename(file || hub.filePath)})`, {
          maxLen: 140,
        });
        const ref = `ast:${file || hub.filePath}:${hub.name}`;
        rawEntries.push({
          repoPath,
          repoName,
          kind: 'ast',
          sourceRef: ref,
          title,
          summary: `${hub.name} has ${hub.fanIn} callers and complexity ${hub.complexity} with no direct test coverage.`,
          technicalNotes: `${file || hub.filePath}:${hub.startLine}-${hub.endLine} (${hub.kind}, fanIn=${hub.fanIn}, complexity=${hub.complexity}, risk=${hub.riskScore})`,
          priority: hub.riskScore >= 40 ? 1 : 2,
          files: file ? [file] : [],
          symbols: hub.name ? [hub.name] : [],
          astHub: {
            fanIn: Number(hub.fanIn || 0),
            complexity: Number(hub.complexity || 0),
            riskScore: Number(hub.riskScore || 0),
          },
          sourceMeta: {
            kind: 'ast',
            label: SOURCE_KIND_LABELS.ast,
            ref,
            file: file || hub.filePath,
            line: Number(hub.startLine || 1),
            symbol: hub.name,
            fanIn: Number(hub.fanIn || 0),
            riskScore: Number(hub.riskScore || 0),
          },
        });
      }
    }
  }

  // 5. Code TODO / FIXME markers
  if (includeTodos) {
    const todos = collectCodeTodosForRepo(repoPath, { maxItems: MAX_TODOS_PER_REPO, readTodosImpl });
    for (const td of todos) {
      const inline = extractInlineFilesAndSymbols(td.rawText, repoPath);
      const files = Array.from(new Set([td.relPath, ...inline.files])).slice(0, 8);
      const refHash = shortHash(`${td.relPath}|${td.title.toLowerCase()}`, 8);
      rawEntries.push({
        repoPath,
        repoName,
        kind: 'todo',
        sourceRef: `todo:${td.relPath}:${refHash}`,
        title: td.title,
        summary: `${td.tag} in ${td.relPath}:${td.line}`,
        technicalNotes: `${td.relPath}:${td.line}: ${td.tag}: ${td.rawText}`,
        priority: td.tag === 'FIXME' ? 2 : 3,
        files,
        symbols: inline.symbols,
        sourceDoc: td.relPath,
        sourceMeta: {
          kind: 'todo',
          label: SOURCE_KIND_LABELS.todo,
          ref: `todo:${td.relPath}:${refHash}`,
          file: td.relPath,
          line: td.line,
          tag: td.tag,
        },
      });
    }
  }

  return rawEntries;
}

function selectVisibleNodes(activeNodes, maxNodes) {
  if (maxNodes === Infinity) return activeNodes;
  const parsed = Number(maxNodes);
  const cap = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : MAX_RETURNED_NODES;
  if (activeNodes.length <= cap) return activeNodes;

  // Fair per-repo round-robin selection when capped so one large repo cannot starve another.
  const queuesByRepo = new Map();
  for (const node of activeNodes) {
    const key = node.repoPath || node.repoName || '';
    let queue = queuesByRepo.get(key);
    if (!queue) {
      queue = [];
      queuesByRepo.set(key, queue);
    }
    queue.push(node);
  }
  const selected = new Set();
  const queues = Array.from(queuesByRepo.values());
  let round = 0;
  while (selected.size < cap) {
    let progressed = false;
    for (const queue of queues) {
      if (round < queue.length) {
        selected.add(queue[round]);
        progressed = true;
        if (selected.size >= cap) break;
      }
    }
    if (!progressed) break;
    round += 1;
  }
  return activeNodes.filter((n) => selected.has(n));
}

export function buildFederatedWorkGraph({
  state = {},
  config = {},
  explicitRepoPaths = [],
  now = new Date(),
  includeTodos = true,
  includeAstFootprints = true,
  ignoreAdoptedProposalId = '',
  queryInsightsImpl,
  queryFootprintImpl,
  readTodosImpl,
  maxNodes = MAX_RETURNED_NODES,
} = {}) {
  const nowDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const closure = normalizeFederatedClosureState(state?.federatedClosure);
  const repoPaths = collectFederatedRepoPaths({ state, config, explicitRepoPaths });
  const allProposals = Array.isArray(state?.proposals) ? state.proposals : [];

  const canonicalNodes = [];
  const repoSummaries = [];

  for (const repoPath of repoPaths) {
    const repoName = path.basename(repoPath);
    const rawEntries = collectRawEntriesForRepo(repoPath, {
      state,
      config,
      includeTodos,
      queryInsightsImpl,
      readTodosImpl,
    });

    // Order raw entries so tracked backlog/manifest/doc anchor canonical titles first
    rawEntries.sort(
      (a, b) =>
        (SOURCE_PRIORITY_ORDER[a.kind] ?? 9) - (SOURCE_PRIORITY_ORDER[b.kind] ?? 9) ||
        (a.priority ?? 2) - (b.priority ?? 2),
    );

    const repoNodes = [];
    for (const raw of rawEntries) {
      const tokens = normalizeWorkTokens(raw.title);
      const exactKey = tokens.slice(0, 10).join(' ');
      const entry = {
        ...raw,
        tokens,
        exactKey,
      };

      // Prefer exact title/key match across all existing repoNodes before fuzzy fallback
      const target =
        repoNodes.find((n) => isExactRawNodeMatch(n, entry)) ||
        repoNodes.find((n) => shouldMergeRawIntoNode(n, entry));
      if (target) {
        if (!target.sourceRefs.has(entry.sourceRef)) {
          target.sourceRefs.add(entry.sourceRef);
          target.sources.push(entry.sourceMeta);
        }
        target.sourceKinds.add(entry.kind);
        if (entry.sourceDoc) target.sourceDocs.add(entry.sourceDoc);
        for (const f of entry.files || []) {
          if (!target.files.includes(f) && target.files.length < 8) target.files.push(f);
        }
        for (const s of entry.symbols || []) {
          if (!target.symbols.some((x) => x.toLowerCase() === s.toLowerCase()) && target.symbols.length < 8) {
            target.symbols.push(s);
          }
        }
        if (entry.intentFeature && !target.intentFeature) target.intentFeature = entry.intentFeature;
        if (entry.backlogItemId && !target.backlogItemIds.includes(entry.backlogItemId)) {
          target.backlogItemIds.push(entry.backlogItemId);
        }
        if (entry.backlogKey && !target.backlogKey) target.backlogKey = entry.backlogKey;
        if (entry.priority < target.priority) target.priority = entry.priority;
        if (!target.summary && entry.summary) target.summary = entry.summary;
        if (entry.technicalNotes && target.technicalNotes.length < 600) {
          target.technicalNotes = mergeUniqueNoteLines(target.technicalNotes, entry.technicalNotes, 700);
        }
        if (entry.astHub && (!target.astHub || entry.astHub.riskScore > target.astHub.riskScore)) {
          target.astHub = entry.astHub;
        }
        if (entry.effectiveStatus === 'blocked') {
          target.backlogBlockedBy = entry.blockedBy || [];
        }
        if (entry.backlogStatus) {
          target.backlogStatuses.push(entry.backlogStatus);
        }
        if (entry.unblocksCount > target.unblocksCount) target.unblocksCount = entry.unblocksCount;
      } else {
        const primarySemantic = entry.backlogKey || slugifyNodeKey(entry.title);
        const nodeId = `wn_${shortHash(`${repoPath}|${primarySemantic}`, 10)}`;
        repoNodes.push({
          id: nodeId,
          key: primarySemantic,
          repoPath,
          repoName,
          title: entry.title,
          summary: entry.summary || '',
          technicalNotes: entry.technicalNotes || '',
          primarySource: entry.kind,
          sources: [entry.sourceMeta],
          sourceRefs: new Set([entry.sourceRef]),
          sourceKinds: new Set([entry.kind]),
          sourceDocs: new Set(entry.sourceDoc ? [entry.sourceDoc] : []),
          files: [...(entry.files || [])],
          symbols: [...(entry.symbols || [])],
          tokens,
          exactKey,
          intentFeature: entry.intentFeature || '',
          priority: entry.priority ?? 2,
          ideaSize: entry.ideaSize || '',
          backlogKey: entry.backlogKey || '',
          backlogItemIds: entry.backlogItemId ? [entry.backlogItemId] : [],
          backlogStatuses: entry.backlogStatus ? [entry.backlogStatus] : [],
          backlogBlockedBy: entry.effectiveStatus === 'blocked' ? entry.blockedBy || [] : [],
          unblocksCount: Number(entry.unblocksCount || 0),
          dependsOn: Array.isArray(entry.dependsOn) ? [...entry.dependsOn] : [],
          astHub: entry.astHub || null,
        });
      }
    }

    const repoProposals = allProposals.filter(
      (p) => p && resolveRepoCanonicalKey(p.repoPath || p.build?.repoRoot || '') === repoPath,
    );

    const bySource = { doc: 0, manifest: 0, backlog: 0, review: 0, intent: 0, ast: 0, todo: 0 };
    let repoOpen = 0;
    let repoInInbox = 0;
    let repoBlocked = 0;
    let repoClosed = 0;

    for (const node of repoNodes) {
      const sourceKindsArr = Array.from(node.sourceKinds);
      const sourceRefsArr = Array.from(node.sourceRefs);

      // Check durable closure ledger (matching canonical nodeId or any constituent sourceRef)
      let closureRecord = closure.closedNodes[node.id] || null;
      if (!closureRecord) {
        for (const rec of Object.values(closure.closedNodes)) {
          if (
            rec.repoPath === repoPath &&
            Array.isArray(rec.sourceRefs) &&
            rec.sourceRefs.some((r) => node.sourceRefs.has(r))
          ) {
            closureRecord = rec;
            break;
          }
        }
      }
      const reopenedRecord = closure.reopenedNodes[node.id] || null;
      if (
        closureRecord &&
        reopenedRecord &&
        String(reopenedRecord.reopenedAt || '') > String(closureRecord.closedAt || '')
      ) {
        closureRecord = null;
      }

      const linkedProposal = findMatchingProposalForNode(node, repoProposals);
      const allBacklogClosed =
        node.backlogStatuses.length > 0 &&
        node.backlogStatuses.every((s) => s === 'done' || s === 'dismissed') &&
        sourceKindsArr.every((k) => k === 'backlog');

      let status = 'open';
      if (closureRecord || allBacklogClosed) {
        status = 'closed';
      } else if (
        linkedProposal &&
        linkedProposal.status === 'adopted' &&
        (!ignoreAdoptedProposalId || linkedProposal.id !== ignoreAdoptedProposalId)
      ) {
        status = 'closed';
        closureRecord = {
          nodeId: node.id,
          repoPath,
          repoName,
          title: node.title,
          closedAt: linkedProposal.resolvedAt || linkedProposal.updatedAt || nowDate.toISOString(),
          closedBy: 'proposal_adopted',
          commitSha: linkedProposal.build?.mergeCommit || '',
          commitSubject: linkedProposal.title || '',
          proposalId: linkedProposal.id,
          reason: `Linked proposal "${linkedProposal.title}" was adopted.`,
          sourceRefs: sourceRefsArr,
          sourceKinds: sourceKindsArr,
          markdownCheckedOff: [],
        };
      } else if (
        linkedProposal &&
        ['proposed', 'queued', 'building', 'ready_branch'].includes(linkedProposal.status)
      ) {
        status = 'in_inbox';
      } else if (node.backlogBlockedBy.length > 0) {
        status = 'blocked';
      }

      const finalNode = {
        id: node.id,
        key: node.key,
        repoPath,
        repoName,
        title: node.title,
        summary: node.summary,
        technicalNotes: node.technicalNotes,
        primarySource: node.primarySource,
        sourceKinds: sourceKindsArr,
        sources: node.sources,
        sourceRefs: sourceRefsArr,
        files: node.files,
        symbols: node.symbols,
        intentFeature: node.intentFeature,
        priority: node.priority,
        ideaSize: node.ideaSize || estimateWorkNodeSize(node.files, sourceKindsArr, node.summary),
        backlogItemId: node.backlogItemIds[0] || '',
        backlogItemIds: node.backlogItemIds,
        blockedBy: node.backlogBlockedBy,
        unblocksCount: node.unblocksCount,
        dependsOn: node.dependsOn,
        astHub: node.astHub,
        astFootprint: node.astHub
          ? {
              externalCallers: node.astHub.fanIn,
              callersLabel: `${node.astHub.fanIn} callers · risk ${node.astHub.riskScore}`,
              intentFeature: node.intentFeature || '',
              riskScore: node.astHub.riskScore,
            }
          : null,
        linkedProposal: linkedProposal
          ? {
              id: linkedProposal.id,
              status: linkedProposal.status,
              title: linkedProposal.title,
              branch: linkedProposal.build?.branch || linkedProposal.branchContext || '',
            }
          : null,
        status,
        closure: closureRecord || null,
      };

      canonicalNodes.push(finalNode);
      if (status === 'closed') {
        repoClosed += 1;
      } else {
        if (status === 'in_inbox') repoInInbox += 1;
        else if (status === 'blocked') repoBlocked += 1;
        else repoOpen += 1;
        for (const k of sourceKindsArr) {
          if (bySource[k] !== undefined) bySource[k] += 1;
        }
      }
    }

    repoSummaries.push({
      repoPath,
      repoName,
      openCount: repoOpen,
      inInboxCount: repoInInbox,
      blockedCount: repoBlocked,
      closedCount: repoClosed,
      totalActive: repoOpen + repoInInbox + repoBlocked,
      bySource,
      backlogTargets: discoverRepoBacklogTargets(repoPath),
    });
  }

  const activeNodes = canonicalNodes.filter((n) => n.status !== 'closed');
  const statusWeight = { in_inbox: 0, open: 1, blocked: 2 };
  activeNodes.sort(
    (a, b) =>
      (statusWeight[a.status] ?? 9) - (statusWeight[b.status] ?? 9) ||
      (a.priority ?? 2) - (b.priority ?? 2) ||
      (b.sources?.length || 1) - (a.sources?.length || 1) ||
      (b.unblocksCount || 0) - (a.unblocksCount || 0) ||
      (b.astHub?.riskScore || 0) - (a.astHub?.riskScore || 0) ||
      a.title.localeCompare(b.title),
  );

  const visibleNodes = selectVisibleNodes(activeNodes, maxNodes);

  // Enrich top active nodes that have target files with lightweight read-only AST footprints
  if (includeAstFootprints) {
    let enriched = 0;
    for (const node of visibleNodes) {
      if (enriched >= MAX_AST_FOOTPRINT_NODES) break;
      if (node.astFootprint || !node.files || node.files.length === 0) continue;
      const fp =
        typeof queryFootprintImpl === 'function'
          ? queryFootprintImpl(node.repoPath, node.files)
          : queryAstFootprint(node.repoPath, node.files);
      if (fp && fp.available) {
        const callersCount = Array.isArray(fp.upstreamCallers) ? fp.upstreamCallers.length : 0;
        const featureName =
          node.intentFeature ||
          (Array.isArray(fp.intentFeatures) && fp.intentFeatures.length > 0 ? fp.intentFeatures[0] : '');
        if (featureName && !node.intentFeature) node.intentFeature = featureName;
        node.astFootprint = {
          externalCallers: callersCount,
          callersLabel: callersCount === 0 ? '0 external callers' : `${callersCount} external caller${callersCount === 1 ? '' : 's'}`,
          intentFeature: featureName,
          riskScore: callersCount * 4,
        };
        enriched += 1;
      }
    }
  }

  // Merge recent closed entries from both canonical closed nodes and the durable closure ledger
  const closedById = new Map();
  for (const rec of Object.values(closure.closedNodes)) {
    const reopened = closure.reopenedNodes[rec.nodeId];
    if (reopened && String(reopened.reopenedAt || '') > String(rec.closedAt || '')) continue;
    closedById.set(rec.nodeId, {
      ...rec,
      canReopen: true,
    });
  }
  for (const n of canonicalNodes) {
    if (n.status === 'closed' && n.closure && !closedById.has(n.id)) {
      closedById.set(n.id, {
        ...n.closure,
        canReopen: Boolean(closure.closedNodes[n.id]),
      });
    }
  }
  const recentClosed = Array.from(closedById.values())
    .sort((a, b) => String(b.closedAt || '').localeCompare(String(a.closedAt || '')))
    .slice(0, 15);

  const bySourceTotal = { doc: 0, manifest: 0, backlog: 0, review: 0, intent: 0, ast: 0, todo: 0 };
  for (const n of activeNodes) {
    for (const k of n.sourceKinds) {
      if (bySourceTotal[k] !== undefined) bySourceTotal[k] += 1;
    }
  }

  return {
    updatedAt: nowDate.toISOString(),
    repos: repoSummaries,
    counts: {
      total: activeNodes.length,
      returned: visibleNodes.length,
      truncated: Math.max(0, activeNodes.length - visibleNodes.length),
      open: activeNodes.filter((n) => n.status === 'open').length,
      inInbox: activeNodes.filter((n) => n.status === 'in_inbox').length,
      blocked: activeNodes.filter((n) => n.status === 'blocked').length,
      closed: closedById.size,
      bySource: bySourceTotal,
    },
    nodes: visibleNodes,
    recentClosed,
    lastReconcileAt: closure.lastReconcileAt,
    lastReconcileSummary: closure.lastReconcileSummary,
  };
}

/**
 * Safely toggles a single markdown checkbox line (`- [ ]` <-> `- [x]`) inside a repo.
 * Enforces strict path/symlink containment, `.md` extension, clean-file guard (by default),
 * non-fenced exact match, and atomic rename write.
 */
function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function isDocOrBacklogArtifactPath(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  if (!norm) return false;
  return (
    /\.(?:md|markdown|txt)$/.test(norm) ||
    norm === '.speculative/backlog.json' ||
    norm.startsWith('.cross-reviews/') ||
    norm.startsWith('.intent-graph/')
  );
}

function commitIntroducesNodeChecklist(repoPath, commit, node) {
  if (!commit || !Array.isArray(commit.files) || commit.files.length === 0) return false;
  // Never auto-close a work item from a commit that only edits docs/roadmaps/manifests/reviews
  if (commit.files.every((f) => isDocOrBacklogArtifactPath(f))) {
    return true;
  }
  const docFiles = (node.sources || [])
    .filter((s) => s.kind === 'doc' && s.file && commit.files.includes(s.file))
    .map((s) => s.file);
  const nodeTokens = normalizeWorkTokens(node.title);

  if (docFiles.length === 0 || !commit.sha) return false;
  for (const rel of docFiles) {
    try {
      const diff = execFileSync(
        'git',
        ['-C', repoPath, 'show', '--unified=0', '--format=', commit.sha, '--', rel],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 },
      );
      for (const line of diff.split('\n')) {
        if (!line.startsWith('+') || line.startsWith('+++')) continue;
        const m = line.slice(1).match(/^\s*[-*]\s*\[\s\]\s+(.+)$/);
        if (!m) continue;
        const sim = computeTokenSimilarity(nodeTokens, normalizeWorkTokens(m[1]));
        if (sim.shared >= 2 && (sim.jaccard >= 0.5 || sim.overlap >= 0.7)) {
          return true;
        }
      }
    } catch {
      // fail open on diff inspection error
    }
  }
  return false;
}

export function toggleMarkdownChecklistLine(
  repoPath,
  relPath,
  expectedText,
  { checked = true, lineHint = 0, allowDirty = false, expectedSelfHash = '' } = {},
) {
  const gitRoot = repoPath && !String(repoPath).includes('\0') ? findGitRootFast(path.resolve(repoPath)) : '';
  const primary = gitRoot ? resolveRepoCanonicalKey(resolvePrimaryRepoRoot(gitRoot) || gitRoot) : '';
  if (!primary) {
    return { ok: false, code: 'INVALID_REPO', error: 'Target repository is not a valid git repository.' };
  }
  const normRel = normalizeRepoRelativeFile(relPath, primary);
  if (!normRel || !/\.md$/i.test(normRel) || normRel.startsWith('.cross-reviews/')) {
    return { ok: false, code: 'INVALID_PATH', error: 'Markdown write-back requires a safe repo-relative .md path.' };
  }
  const absPath = path.join(primary, normRel);
  const guard = makeRepoContainmentGuard(primary);
  if (!fs.existsSync(absPath) || !guard.isInside(absPath)) {
    return { ok: false, code: 'PATH_OUTSIDE_REPO', error: 'Target markdown file does not exist inside the repository.' };
  }
  let st;
  try {
    st = fs.lstatSync(absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) {
      return { ok: false, code: 'UNSAFE_FILE', error: 'Target markdown file must be a regular file <= 512KB.' };
    }
  } catch {
    return { ok: false, code: 'STAT_FAILED', error: 'Unable to inspect target markdown file.' };
  }

  const rawBuf = fs.readFileSync(absPath, 'utf8');
  if (!allowDirty) {
    try {
      const statusOut = execFileSync('git', ['-C', primary, 'status', '--porcelain', '--', normRel], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      }).trim();
      if (statusOut) {
        const currentHash = sha256Text(rawBuf);
        if (!expectedSelfHash || currentHash !== expectedSelfHash) {
          return {
            ok: false,
            code: 'DIRTY_FILE',
            relPath: normRel,
            error: `${normRel} has uncommitted local edits; skipped automatic checkbox write-back.`,
          };
        }
      }
    } catch {
      return { ok: false, code: 'GIT_STATUS_FAILED', relPath: normRel, error: 'Unable to verify git status for markdown file.' };
    }
  }
  const eol = rawBuf.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawBuf.split(/\r?\n/);

  const targetNorm = cleanTitle(expectedText, { maxLen: 150 }).toLowerCase();
  const targetTokens = normalizeWorkTokens(expectedText);
  if (!targetNorm) {
    return { ok: false, code: 'INVALID_TEXT', error: 'Expected checklist text is empty.' };
  }

  const fromBoxRe = checked
    ? /^(\s*[-*]\s*)\[\s\](\s+)(.+)$/
    : /^(\s*[-*]\s*)\[[xX]\](\s+)(.+)$/;
  const toBox = checked ? '[x]' : '[ ]';

  const matches = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(fromBoxRe);
    if (!m) continue;
    const lineClean = cleanTitle(m[3].trim(), { maxLen: 150 }).toLowerCase();
    const isExact = lineClean === targetNorm || m[3].trim().toLowerCase() === String(expectedText || '').trim().toLowerCase();
    const sim = isExact ? { jaccard: 1, overlap: 1, shared: targetTokens.length } : computeTokenSimilarity(targetTokens, normalizeWorkTokens(m[3]));
    if (isExact || (sim.shared >= 3 && sim.jaccard >= 0.85)) {
      matches.push({ idx: i, match: m, isExact, dist: lineHint > 0 ? Math.abs(i + 1 - lineHint) : 0 });
    }
  }

  if (matches.length === 0) {
    return { ok: false, code: 'LINE_NOT_FOUND', relPath: normRel, error: `Matching checklist line not found in ${normRel}.` };
  }

  let chosen = null;
  if (matches.length === 1) {
    chosen = matches[0];
  } else if (lineHint > 0) {
    matches.sort((a, b) => Number(b.isExact) - Number(a.isExact) || a.dist - b.dist);
    if (matches[0].dist <= 10) {
      chosen = matches[0];
    }
  }
  if (!chosen) {
    return { ok: false, code: 'AMBIGUOUS_MATCH', relPath: normRel, error: `Multiple matching checklist lines found in ${normRel}.` };
  }

  const m = chosen.match;
  lines[chosen.idx] = `${m[1]}${toBox}${m[2]}${m[3]}`;
  const nextContent = lines.join(eol);
  const tmpPath = `${absPath}.spec-chk-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, nextContent, 'utf8');
  fs.renameSync(tmpPath, absPath);

  const fileHash = sha256Text(nextContent);
  return {
    ok: true,
    relPath: normRel,
    line: chosen.idx + 1,
    checked,
    text: m[3].trim().slice(0, 180),
    fileHash,
  };
}

function readRecentRepoCommits(repoPath, { sinceSha = '', mergeCommit = '', maxCommits = 12 } = {}) {
  const commits = [];
  const seenShas = new Set();

  const parseLogOutput = (raw) => {
    for (const record of String(raw || '').split('\x1e')) {
      const trimmed = record.trim();
      if (!trimmed) continue;
      const lines = trimmed.split('\n');
      const header = lines[0] || '';
      const parts = header.split('\x1f');
      if (parts.length < 3 || parts[0] !== 'COMMIT') continue;
      const sha = parts[1].trim();
      if (!sha || seenShas.has(sha)) continue;
      seenShas.add(sha);
      const subject = (parts[2] || '').trim();
      const body = (parts[3] || '').trim();
      const files = [];
      for (const fl of lines.slice(1)) {
        const norm = normalizeRepoRelativeFile(fl.trim(), repoPath);
        if (norm && !files.includes(norm)) files.push(norm);
      }
      commits.push({ sha, subject, body, files });
    }
  };

  // Explicit merge commit (including merge diff files from first parent)
  if (mergeCommit && /^[a-f0-9]{7,64}$/i.test(mergeCommit.trim())) {
    try {
      const meta = execFileSync(
        'git',
        ['-C', repoPath, 'show', '-s', '--format=%x1eCOMMIT%x1f%H%x1f%s%x1f%b', mergeCommit.trim()],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
      );
      const diffOut = execFileSync(
        'git',
        ['-C', repoPath, 'diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--first-parent', mergeCommit.trim()],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 },
      );
      parseLogOutput(`${meta}\n${diffOut}`);
    } catch {
      // ignore invalid merge commit
    }
  }

  const gitReadEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
  let headSha = '';
  try {
    headSha = execFileSync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
      env: gitReadEnv,
    }).trim();
  } catch {
    return { headSha: '', commits };
  }

  const validSince = sinceSha && /^[a-f0-9]{7,64}$/i.test(sinceSha) ? sinceSha : '';
  // If HEAD has not moved since the last reconcile, do NOT re-scan old commits!
  if (validSince && validSince === headSha) {
    return { headSha, commits };
  }

  const rangeArg = validSince ? `${validSince}..HEAD` : '';
  const args = [
    '-C',
    repoPath,
    'log',
    '--no-merges',
    '-n',
    String(Math.max(1, Math.min(25, Number(maxCommits || 12)))),
    '--name-only',
    '--format=%x1eCOMMIT%x1f%H%x1f%s%x1f%b',
  ];
  if (rangeArg) {
    args.push(rangeArg);
  } else {
    args.push('--since=72 hours ago');
  }
  try {
    const out = execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3500,
      maxBuffer: 512 * 1024,
      env: gitReadEnv,
    });
    parseLogOutput(out);
  } catch {
    // Fallback if sinceSha was force-pushed/pruned: scan last N commits
    if (rangeArg) {
      try {
        const out = execFileSync(
          'git',
          [
            '-C',
            repoPath,
            'log',
            '--no-merges',
            '-n',
            String(Math.max(1, Math.min(12, Number(maxCommits || 10)))),
            '--since=72 hours ago',
            '--name-only',
            '--format=%x1eCOMMIT%x1f%H%x1f%s%x1f%b',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3500, maxBuffer: 512 * 1024, env: gitReadEnv },
        );
        parseLogOutput(out);
      } catch {
        // ignore
      }
    }
  }

  return { headSha, commits };
}

function matchNodeAgainstCommits(
  node,
  commits = [],
  mergedProposal = null,
  mergeCommit = '',
  reopenedInfo = null,
) {
  // 1. Direct linkage to an adopted/merged proposal
  if (mergedProposal) {
    const propRepo = resolveRepoCanonicalKey(mergedProposal.repoPath || mergedProposal.build?.repoRoot || '');
    if (propRepo === node.repoPath) {
      if (mergedProposal.workNodeId && mergedProposal.workNodeId === node.id) {
        return {
          matched: true,
          closedBy: 'proposal_merge',
          commitSha: mergeCommit || mergedProposal.build?.mergeCommit || '',
          commitSubject: mergedProposal.title || '',
          proposalId: mergedProposal.id || '',
          reason: `Auto-closed when "${mergedProposal.title}" merged.`,
        };
      }
      if (mergedProposal.backlogItemId && node.backlogItemIds.includes(mergedProposal.backlogItemId)) {
        return {
          matched: true,
          closedBy: 'proposal_merge',
          commitSha: mergeCommit || mergedProposal.build?.mergeCommit || '',
          commitSubject: mergedProposal.title || '',
          proposalId: mergedProposal.id || '',
          reason: `Auto-closed via linked backlog item on merge of "${mergedProposal.title}".`,
        };
      }
      const pTokens = normalizeWorkTokens(`${mergedProposal.title || ''} ${mergedProposal.impactSummary || ''}`);
      const sim = computeTokenSimilarity(normalizeWorkTokens(node.title), pTokens);
      const pFiles = Array.from(
        new Set([
          ...(Array.isArray(mergedProposal.files) ? mergedProposal.files : []),
          ...(Array.isArray(mergedProposal.targetFiles) ? mergedProposal.targetFiles : []),
        ]),
      );
      const sharedFiles = node.files.filter((f) => pFiles.includes(f));
      if (
        (sim.shared >= 3 && sim.jaccard >= 0.55) ||
        (sharedFiles.length > 0 && sim.shared >= 2 && sim.overlap >= 0.55)
      ) {
        return {
          matched: true,
          closedBy: 'proposal_merge',
          commitSha: mergeCommit || mergedProposal.build?.mergeCommit || '',
          commitSubject: mergedProposal.title || '',
          proposalId: mergedProposal.id || '',
          reason: `Auto-closed by merged proposal "${mergedProposal.title}" (${sharedFiles.length ? `files: ${sharedFiles.slice(0, 2).join(', ')}` : 'title match'}).`,
        };
      }
    }
  }

  // 2. Match against recent commits (human or autonomous)
  const ignoredShas = new Set(
    Array.isArray(reopenedInfo?.ignoreCommitShas) ? reopenedInfo.ignoreCommitShas : [],
  );
  const hasLiveCodeTodo = Array.isArray(node.sourceKinds) && node.sourceKinds.includes('todo');
  const nodeTokens = normalizeWorkTokens(node.title);
  for (const commit of commits) {
    if (commit.sha && ignoredShas.has(commit.sha)) continue;
    if (commitIntroducesNodeChecklist(node.repoPath, commit, node)) continue;
    const commitText = `${commit.subject || ''} ${commit.body || ''}`;
    const lowerText = commitText.toLowerCase();

    // 2a. Explicit node ID / backlog ID / key reference in commit message (works even for TODO nodes)
    if (
      (node.id && lowerText.includes(node.id.toLowerCase())) ||
      node.backlogItemIds.some((id) => id && lowerText.includes(id.toLowerCase())) ||
      (node.key && node.key.length >= 8 && lowerText.includes(node.key.toLowerCase()))
    ) {
      return {
        matched: true,
        closedBy: 'commit_ref',
        commitSha: commit.sha,
        commitSubject: commit.subject,
        proposalId: '',
        reason: `Auto-closed by commit ${commit.sha.slice(0, 7)} ("${commit.subject.slice(0, 80)}").`,
      };
    }

    // If a live code TODO/FIXME is STILL present at HEAD for this node (todo-only OR mixed ROADMAP+TODO),
    // never fuzzy-close it on title or file similarity; wait until the TODO/FIXME is actually removed from code.
    if (hasLiveCodeTodo) continue;

    const commitTokens = normalizeWorkTokens(commitText);
    const sim = computeTokenSimilarity(nodeTokens, commitTokens);

    // 2b. High-confidence title token match
    if (sim.shared >= 3 && (sim.jaccard >= 0.55 || sim.overlap >= 0.72)) {
      return {
        matched: true,
        closedBy: 'commit_match',
        commitSha: commit.sha,
        commitSubject: commit.subject,
        proposalId: '',
        reason: `Auto-closed by commit ${commit.sha.slice(0, 7)} ("${commit.subject.slice(0, 80)}").`,
      };
    }

    // 2c. File overlap + symbol or moderate title token match
    const sharedFiles = node.files.filter((f) => commit.files.includes(f));
    if (sharedFiles.length > 0) {
      const symbolHit = node.symbols.find((s) => s.length >= 4 && lowerText.includes(s.toLowerCase()));
      if (symbolHit || (sim.shared >= 2 && (sim.jaccard >= 0.35 || sim.overlap >= 0.5))) {
        return {
          matched: true,
          closedBy: 'commit_file_match',
          commitSha: commit.sha,
          commitSubject: commit.subject,
          proposalId: '',
          reason: `Auto-closed by commit ${commit.sha.slice(0, 7)} touching ${sharedFiles[0]}${symbolHit ? ` (${symbolHit})` : ''}.`,
        };
      }
    }
  }

  return { matched: false };
}

function applyClosureToState(state, node, closureInfo, { writeBackMarkdown = true, allowDirtyMarkdown = false, nowIso, skipProposalId = '' } = {}) {
  const closure = normalizeFederatedClosureState(state?.federatedClosure);
  const markdownCheckedOff = [];
  const manifestUpdated = [];
  const skippedDirtyFiles = [];
  const writeBackWarnings = [];

  if (writeBackMarkdown) {
    for (const src of node.sources || []) {
      if (src.kind !== 'doc' || !src.file) continue;
      const hashKey = `${node.repoPath}:${src.file}`;
      const res = toggleMarkdownChecklistLine(node.repoPath, src.file, src.rawText || node.title, {
        checked: true,
        lineHint: Number(src.line || 0),
        allowDirty: Boolean(allowDirtyMarkdown),
        expectedSelfHash: closure.selfWrittenFileHashes[hashKey] || '',
      });
      if (res.ok) {
        markdownCheckedOff.push({ relPath: res.relPath, line: res.line, text: res.text });
        if (res.fileHash) closure.selfWrittenFileHashes[hashKey] = res.fileHash;
      } else if (res.code === 'DIRTY_FILE') {
        skippedDirtyFiles.push(src.file);
      } else {
        writeBackWarnings.push({
          file: src.file,
          code: res.code || 'WRITE_BACK_FAILED',
          error: res.error || `Could not update ${src.file}.`,
        });
      }
    }

    const hasManifestSource =
      (Array.isArray(node.sourceKinds) && node.sourceKinds.includes('manifest')) ||
      (Array.isArray(node.sources) && node.sources.some((s) => s.kind === 'manifest' || s.file === CANONICAL_MANIFEST_REL_PATH));
    if (hasManifestSource) {
      const hashKey = `${node.repoPath}:${CANONICAL_MANIFEST_REL_PATH}`;
      const mRes = updateRepoBacklogManifestItem(
        node.repoPath,
        { key: node.backlogKey || node.key, title: node.title },
        { status: 'done' },
        {
          allowDirty: Boolean(allowDirtyMarkdown),
          expectedSelfHash: closure.selfWrittenFileHashes[hashKey] || '',
          now: nowIso ? new Date(nowIso) : new Date(),
        },
      );
      if (mRes.ok) {
        manifestUpdated.push({ relPath: mRes.relPath, key: mRes.key, title: mRes.title, status: mRes.status });
        if (mRes.fileHash) closure.selfWrittenFileHashes[hashKey] = mRes.fileHash;
      } else if (mRes.code === 'DIRTY_FILE' && !skippedDirtyFiles.includes(CANONICAL_MANIFEST_REL_PATH)) {
        skippedDirtyFiles.push(CANONICAL_MANIFEST_REL_PATH);
      } else if (mRes.code !== 'DIRTY_FILE' && mRes.code !== 'MANIFEST_NOT_FOUND') {
        writeBackWarnings.push({
          file: CANONICAL_MANIFEST_REL_PATH,
          code: mRes.code || 'WRITE_BACK_FAILED',
          error: mRes.error || `Could not update ${CANONICAL_MANIFEST_REL_PATH}.`,
        });
      }
    }
  }

  const record = {
    nodeId: node.id,
    repoPath: node.repoPath,
    repoName: node.repoName,
    title: node.title,
    closedAt: nowIso,
    closedBy: closureInfo.closedBy || 'reconcile',
    commitSha: closureInfo.commitSha || '',
    commitSubject: closureInfo.commitSubject || '',
    proposalId: closureInfo.proposalId || '',
    reason: closureInfo.reason || 'Closed.',
    sourceRefs: Array.isArray(node.sourceRefs) ? node.sourceRefs : [],
    sourceKinds: Array.isArray(node.sourceKinds) ? node.sourceKinds : [],
    markdownCheckedOff,
    manifestUpdated,
  };

  closure.closedNodes[node.id] = record;
  delete closure.reopenedNodes[node.id];

  // Mark linked tracked backlog items as done
  let backlogMarkedDoneCount = 0;
  let nextBacklog = state.backlog;
  const matchedBacklogRepo = findBacklogRepoEntry(state?.backlog?.repos, node.repoPath);
  if (node.backlogItemIds.length > 0 && matchedBacklogRepo?.entry?.items) {
    const repoKey = matchedBacklogRepo.key;
    const repoEntry = matchedBacklogRepo.entry;
    let touched = false;
    const nextItems = repoEntry.items.map((it) => {
      if (!it || !node.backlogItemIds.includes(it.id) || it.status === 'done') return it;
      touched = true;
      backlogMarkedDoneCount += 1;
      return {
        ...it,
        status: 'done',
        updatedAt: nowIso,
      };
    });
    if (touched) {
      nextBacklog = {
        ...state.backlog,
        repos: {
          ...state.backlog.repos,
          [repoKey]: {
            ...repoEntry,
            items: nextItems,
          },
        },
      };
    }
  }

  // Mark redundant proposed proposals as stale so Inbox stays clean
  let staleProposalsCount = 0;
  let nextProposals = state.proposals || [];
  let proposalsTouched = false;
  const mappedProposals = nextProposals.map((p) => {
    if (!p || p.status !== 'proposed' || (skipProposalId && p.id === skipProposalId)) return p;
    const pRepo = resolveRepoCanonicalKey(p.repoPath || p.build?.repoRoot || '');
    if (pRepo !== node.repoPath) return p;
    const directMatch =
      (p.workNodeId && p.workNodeId === node.id) ||
      (p.backlogItemId && node.backlogItemIds.includes(p.backlogItemId));
    if (!directMatch) return p;
    proposalsTouched = true;
    staleProposalsCount += 1;
    return {
      ...p,
      status: 'stale',
      staleAt: nowIso,
      updatedAt: nowIso,
      invalidityCategory: 'already_implemented',
      invalidityReason: record.reason,
    };
  });
  if (proposalsTouched) nextProposals = mappedProposals;

  return {
    state: {
      ...state,
      backlog: nextBacklog,
      proposals: nextProposals,
      federatedClosure: closure,
      updatedAt: nowIso,
    },
    record,
    markdownCheckedOff,
    manifestUpdated,
    skippedDirtyFiles,
    writeBackWarnings,
    backlogMarkedDoneCount,
    staleProposalsCount,
  };
}

/**
 * Reconciles landed commits (from speculative merges or human chats) against the
 * Federated Work Index and automatically closes matching backlog items, markdown
 * checklists (when clean), review debt records, and redundant proposed cards.
 */
export function reconcileFederatedClosure({
  state = {},
  config = {},
  repoPaths = [],
  mergedProposal = null,
  mergeCommit = '',
  writeBackMarkdown,
  allowDirtyMarkdown = false,
  now = new Date(),
  readCommitsImpl,
  queryInsightsImpl,
  readTodosImpl,
} = {}) {
  const nowDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const nowIso = nowDate.toISOString();
  const shouldWriteMd =
    writeBackMarkdown !== undefined
      ? Boolean(writeBackMarkdown)
      : config?.backlog?.autoCloseMarkdown !== false;

  const targetRepos =
    Array.isArray(repoPaths) && repoPaths.length > 0
      ? collectFederatedRepoPaths({ state, config, explicitRepoPaths: repoPaths }).filter((rp) =>
          repoPaths.some((raw) => resolveRepoCanonicalKey(findGitRootFast(path.resolve(raw)) || raw) === rp),
        )
      : mergedProposal?.repoPath
        ? collectFederatedRepoPaths({ state, config, explicitRepoPaths: [mergedProposal.repoPath] }).filter(
            (rp) => rp === resolveRepoCanonicalKey(findGitRootFast(path.resolve(mergedProposal.repoPath)) || mergedProposal.repoPath),
          )
        : collectFederatedRepoPaths({ state, config });

  if (targetRepos.length === 0) {
    const closure = normalizeFederatedClosureState(state?.federatedClosure);
    return {
      ok: true,
      changed: false,
      closedCount: 0,
      closedNodes: [],
      markdownUpdatedCount: 0,
      backlogMarkedDoneCount: 0,
      staleProposalsCount: 0,
      skippedDirtyFiles: [],
      summary: 'No repositories to reconcile.',
      state: {
        ...state,
        federatedClosure: {
          ...closure,
          lastReconcileAt: nowIso,
          lastReconcileSummary: 'No repositories to reconcile.',
        },
      },
    };
  }

  const graph = buildFederatedWorkGraph({
    state,
    config,
    explicitRepoPaths: targetRepos,
    now: nowDate,
    includeTodos: true,
    includeAstFootprints: false,
    ignoreAdoptedProposalId: mergedProposal?.id || '',
    queryInsightsImpl,
    readTodosImpl,
    maxNodes: Infinity,
  });

  let nextState = {
    ...state,
    federatedClosure: normalizeFederatedClosureState(state?.federatedClosure),
  };

  const closedRecords = [];
  const allSkippedDirty = [];
  let markdownUpdatedCount = 0;
  let manifestUpdatedCount = 0;
  let backlogMarkedDoneCount = 0;
  let staleProposalsCount = 0;
  let headAdvanced = false;

  for (const repoPath of targetRepos) {
    const prevSha = nextState.federatedClosure.lastCommitByRepo[repoPath] || '';
    const commitData =
      typeof readCommitsImpl === 'function'
        ? readCommitsImpl(repoPath, { sinceSha: prevSha, mergeCommit })
        : readRecentRepoCommits(repoPath, { sinceSha: prevSha, mergeCommit });
    const commits = Array.isArray(commitData?.commits) ? commitData.commits : [];
    const headSha = typeof commitData?.headSha === 'string' ? commitData.headSha : '';

    const repoOpenNodes = graph.nodes.filter((n) => n.repoPath === repoPath && n.status !== 'closed');
    for (const node of repoOpenNodes) {
      const reopenedInfo = nextState.federatedClosure.reopenedNodes?.[node.id] || null;
      const hit = matchNodeAgainstCommits(node, commits, mergedProposal, mergeCommit, reopenedInfo);
      if (!hit.matched) continue;
      const applied = applyClosureToState(nextState, node, hit, {
        writeBackMarkdown: shouldWriteMd,
        allowDirtyMarkdown,
        nowIso,
        skipProposalId: mergedProposal?.id || '',
      });
      nextState = applied.state;
      closedRecords.push(applied.record);
      markdownUpdatedCount += applied.markdownCheckedOff.length;
      manifestUpdatedCount += applied.manifestUpdated.length;
      backlogMarkedDoneCount += applied.backlogMarkedDoneCount;
      staleProposalsCount += applied.staleProposalsCount;
      for (const df of applied.skippedDirtyFiles) {
        if (!allSkippedDirty.includes(df)) allSkippedDirty.push(df);
      }
    }

    if (headSha && headSha !== prevSha) {
      nextState = {
        ...nextState,
        federatedClosure: {
          ...nextState.federatedClosure,
          lastCommitByRepo: {
            ...nextState.federatedClosure.lastCommitByRepo,
            [repoPath]: headSha,
          },
        },
      };
      headAdvanced = true;
    }
  }

  const parts = [];
  if (closedRecords.length > 0) parts.push(`Closed ${closedRecords.length} work item${closedRecords.length === 1 ? '' : 's'}`);
  if (markdownUpdatedCount > 0) parts.push(`checked off ${markdownUpdatedCount} markdown item${markdownUpdatedCount === 1 ? '' : 's'}`);
  if (manifestUpdatedCount > 0) parts.push(`updated ${manifestUpdatedCount} .speculative/backlog.json item${manifestUpdatedCount === 1 ? '' : 's'}`);
  if (backlogMarkedDoneCount > 0) parts.push(`${backlogMarkedDoneCount} backlog item${backlogMarkedDoneCount === 1 ? '' : 's'} done`);
  if (staleProposalsCount > 0) parts.push(`cleaned ${staleProposalsCount} redundant proposal${staleProposalsCount === 1 ? '' : 's'}`);
  if (allSkippedDirty.length > 0) parts.push(`skipped ${allSkippedDirty.length} dirty repo file${allSkippedDirty.length === 1 ? '' : 's'}`);
  const summary = parts.length > 0 ? parts.join(' · ') : 'Backlog up to date with recent commits';

  nextState = {
    ...nextState,
    federatedClosure: {
      ...nextState.federatedClosure,
      lastReconcileAt: nowIso,
      lastReconcileSummary: summary,
    },
  };

  return {
    ok: true,
    changed: closedRecords.length > 0 || headAdvanced,
    closedCount: closedRecords.length,
    closedNodes: closedRecords,
    markdownUpdatedCount,
    manifestUpdatedCount,
    backlogMarkedDoneCount,
    staleProposalsCount,
    skippedDirtyFiles: allSkippedDirty,
    summary,
    state: nextState,
  };
}

export function closeWorkNodeInState({
  state = {},
  config = {},
  nodeId = '',
  reason = '',
  closedBy = 'manual',
  writeBackMarkdown = true,
  allowDirtyMarkdown = false,
  now = new Date(),
  queryInsightsImpl,
  readTodosImpl,
} = {}) {
  if (typeof nodeId !== 'string' || !nodeId.trim()) {
    return { ok: false, code: 'INVALID_NODE_ID', error: 'nodeId must be a non-empty string.' };
  }
  const cleanId = nodeId.trim();
  const nowDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const nowIso = nowDate.toISOString();
  const graph = buildFederatedWorkGraph({
    state,
    config,
    now: nowDate,
    includeTodos: true,
    includeAstFootprints: false,
    queryInsightsImpl,
    readTodosImpl,
    maxNodes: Infinity,
  });
  const node = graph.nodes.find((n) => n.id === cleanId);
  if (!node) {
    return { ok: false, code: 'NOT_FOUND', error: `Open work item "${cleanId}" not found.` };
  }
  const applied = applyClosureToState(
    state,
    node,
    {
      closedBy: String(closedBy || 'manual').slice(0, 40),
      reason: String(reason || '').trim().slice(0, 240) || 'Marked done from Federated Backlog.',
    },
    { writeBackMarkdown, allowDirtyMarkdown, nowIso },
  );
  return {
    ok: true,
    node,
    closure: applied.record,
    markdownCheckedOff: applied.markdownCheckedOff,
    manifestUpdated: applied.manifestUpdated,
    skippedDirtyFiles: applied.skippedDirtyFiles,
    writeBackWarnings: applied.writeBackWarnings || [],
    backlogMarkedDoneCount: applied.backlogMarkedDoneCount,
    staleProposalsCount: applied.staleProposalsCount,
    state: applied.state,
  };
}

export function reopenWorkNodeInState({
  state = {},
  nodeId = '',
  writeBackMarkdown = true,
  allowDirtyMarkdown = false,
  now = new Date(),
} = {}) {
  if (typeof nodeId !== 'string' || !nodeId.trim()) {
    return { ok: false, code: 'INVALID_NODE_ID', error: 'nodeId must be a non-empty string.' };
  }
  const cleanId = nodeId.trim();
  const nowIso = (now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()).toISOString();
  const closure = normalizeFederatedClosureState(state?.federatedClosure);
  const existing = closure.closedNodes[cleanId];
  if (!existing) {
    return { ok: false, code: 'NOT_FOUND', error: `Closed work item "${cleanId}" not found in closure ledger.` };
  }

  const markdownReopened = [];
  const manifestReopened = [];
  const skippedDirtyFiles = [];
  if (writeBackMarkdown && Array.isArray(existing.markdownCheckedOff)) {
    for (const chk of existing.markdownCheckedOff) {
      const hashKey = `${existing.repoPath}:${chk.relPath}`;
      const res = toggleMarkdownChecklistLine(existing.repoPath, chk.relPath, chk.text || existing.title, {
        checked: false,
        lineHint: Number(chk.line || 0),
        allowDirty: Boolean(allowDirtyMarkdown),
        expectedSelfHash: closure.selfWrittenFileHashes[hashKey] || '',
      });
      if (res.ok) {
        markdownReopened.push({ relPath: res.relPath, line: res.line, text: res.text });
        if (res.fileHash) closure.selfWrittenFileHashes[hashKey] = res.fileHash;
      } else if (res.code === 'DIRTY_FILE') {
        skippedDirtyFiles.push(chk.relPath);
      }
    }
  }

  const manifestTargets = Array.isArray(existing.manifestUpdated) && existing.manifestUpdated.length > 0
    ? existing.manifestUpdated
    : Array.isArray(existing.sourceKinds) && existing.sourceKinds.includes('manifest')
      ? [{ relPath: CANONICAL_MANIFEST_REL_PATH, title: existing.title }]
      : [];
  if (writeBackMarkdown && manifestTargets.length > 0) {
    const hashKey = `${existing.repoPath}:${CANONICAL_MANIFEST_REL_PATH}`;
    for (const mt of manifestTargets) {
      const mRes = updateRepoBacklogManifestItem(
        existing.repoPath,
        { key: mt.key || '', title: mt.title || existing.title },
        { status: 'todo' },
        {
          allowDirty: Boolean(allowDirtyMarkdown),
          expectedSelfHash: closure.selfWrittenFileHashes[hashKey] || '',
          now: now instanceof Date ? now : new Date(),
        },
      );
      if (mRes.ok) {
        manifestReopened.push({ relPath: mRes.relPath, key: mRes.key, title: mRes.title, status: mRes.status });
        if (mRes.fileHash) closure.selfWrittenFileHashes[hashKey] = mRes.fileHash;
      } else if (mRes.code === 'DIRTY_FILE' && !skippedDirtyFiles.includes(CANONICAL_MANIFEST_REL_PATH)) {
        skippedDirtyFiles.push(CANONICAL_MANIFEST_REL_PATH);
      }
    }
  }

  const expectedFileReopens =
    (Array.isArray(existing.markdownCheckedOff) ? existing.markdownCheckedOff.length : 0) +
    manifestTargets.length;
  if (
    writeBackMarkdown &&
    expectedFileReopens > 0 &&
    skippedDirtyFiles.length > 0 &&
    markdownReopened.length + manifestReopened.length === 0
  ) {
    return {
      ok: false,
      code: 'DIRTY_FILE',
      skippedDirtyFiles,
      error: `Cannot reopen automatically: ${skippedDirtyFiles.join(', ')} has uncommitted local edits. Commit or revert it, or reopen the entry manually.`,
    };
  }

  delete closure.closedNodes[cleanId];
  const prevIgnored = Array.isArray(closure.reopenedNodes[cleanId]?.ignoreCommitShas)
    ? closure.reopenedNodes[cleanId].ignoreCommitShas
    : [];
  const nextIgnored = existing.commitSha
    ? Array.from(new Set([...prevIgnored, existing.commitSha])).slice(-12)
    : prevIgnored;
  closure.reopenedNodes[cleanId] = {
    reopenedAt: nowIso,
    reason: 'Reopened by user',
    ignoreCommitShas: nextIgnored,
  };

  // Reopen any linked backlog item in state.backlog
  let nextBacklog = state.backlog;
  const linkedBacklogIds = (existing.sourceRefs || [])
    .filter((r) => r.startsWith('backlog:'))
    .map((r) => r.slice('backlog:'.length));
  const reopenBacklogMatch = findBacklogRepoEntry(state?.backlog?.repos, existing.repoPath);
  if (linkedBacklogIds.length > 0 && reopenBacklogMatch?.entry?.items) {
    const repoKey = reopenBacklogMatch.key;
    const repoEntry = reopenBacklogMatch.entry;
    let touched = false;
    const nextItems = repoEntry.items.map((it) => {
      if (!it || !linkedBacklogIds.includes(it.id) || it.status !== 'done') return it;
      touched = true;
      return { ...it, status: 'todo', updatedAt: nowIso };
    });
    if (touched) {
      nextBacklog = {
        ...state.backlog,
        repos: {
          ...state.backlog.repos,
          [repoKey]: {
            ...repoEntry,
            items: nextItems,
          },
        },
      };
    }
  }

  return {
    ok: true,
    reopened: existing,
    markdownReopened,
    manifestReopened,
    skippedDirtyFiles,
    state: {
      ...state,
      backlog: nextBacklog,
      federatedClosure: closure,
      updatedAt: nowIso,
    },
  };
}

export function promoteWorkNodeToProposalInState({
  state = {},
  config = {},
  nodeId = '',
  now = new Date(),
  queryInsightsImpl,
  readTodosImpl,
} = {}) {
  if (typeof nodeId !== 'string' || !nodeId.trim()) {
    return { ok: false, code: 'INVALID_NODE_ID', error: 'nodeId must be a non-empty string.' };
  }
  const cleanId = nodeId.trim();
  const nowDate = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const nowIso = nowDate.toISOString();
  const graph = buildFederatedWorkGraph({
    state,
    config,
    now: nowDate,
    includeTodos: true,
    includeAstFootprints: false,
    queryInsightsImpl,
    readTodosImpl,
    maxNodes: Infinity,
  });
  const node = graph.nodes.find((n) => n.id === cleanId);
  if (!node) {
    return { ok: false, code: 'NOT_FOUND', error: `Open work item "${cleanId}" not found.` };
  }

  const proposals = Array.isArray(state.proposals) ? state.proposals : [];
  const existing = proposals.find(
    (p) =>
      p &&
      ['proposed', 'queued', 'building', 'ready_branch'].includes(p.status) &&
      (p.workNodeId === node.id || (node.backlogItemId && p.backlogItemId === node.backlogItemId)),
  );
  if (existing) {
    return { ok: true, deduplicated: true, proposal: existing, node, state };
  }

  const sourceLabels = (node.sourceKinds || []).map((k) => SOURCE_KIND_LABELS[k] || k).join(', ');
  const proposalId = `prop_wg_${crypto.randomBytes(4).toString('hex')}`;
  const files = Array.isArray(node.files) ? node.files.slice(0, 10) : [];
  // Hydrate structured taskSpec if this work node comes from or links to a repo feature spec
  let linkedSpecPath = '';
  let hydratedSpec = null;
  for (const src of Array.isArray(node.sources) ? node.sources : []) {
    if (src?.file && /^docs\/features\/[^/]+\.md$/i.test(src.file)) {
      linkedSpecPath = src.file;
      break;
    }
    const rawLink = typeof src?.detail === 'string' ? src.detail : '';
    const linkMatch = rawLink.match(/\((?:docs\/)?(features\/[a-z0-9._-]+\.md)\)/i);
    if (linkMatch) {
      linkedSpecPath = `docs/${linkMatch[1].replace(/^docs\//i, '')}`;
      break;
    }
  }
  if (linkedSpecPath && node.repoPath) {
    const safeTarget = resolveSafeRepoTarget(node.repoPath, linkedSpecPath);
    if (safeTarget.ok && safeTarget.exists) {
      try {
        const parsedSpec = parseFeatureSpecMarkdown(
          fs.readFileSync(safeTarget.absPath, 'utf8'),
          safeTarget.relPath,
        );
        hydratedSpec = parsedSpec.taskSpec;
        linkedSpecPath = safeTarget.relPath;
      } catch {
        // ignore unreadable linked spec
      }
    }
  }
  const effectiveTaskSpec =
    hydratedSpec ||
    normalizeTaskSpec(
      node.taskSpec,
      {
        title: node.title,
        summary: node.summary,
        technicalNotes: node.technicalNotes,
        files,
        specPath: linkedSpecPath,
      },
      { synthesize: true },
    );

  const newProposal = {
    id: proposalId,
    fingerprint: `worknode:${node.repoPath}:${node.id}`,
    workNodeId: node.id,
    ...(node.backlogItemId ? { backlogItemId: node.backlogItemId } : {}),
    title: node.title.slice(0, 120),
    rationale:
      effectiveTaskSpec?.why ||
      node.summary ||
      `Promoted from Federated Backlog (${sourceLabels || node.primarySource}).`,
    impactSummary:
      effectiveTaskSpec?.why ||
      node.summary ||
      `Implement "${node.title}" from ${sourceLabels || node.primarySource} in an isolated worktree.`,
    technicalNotes: [
      node.technicalNotes,
      node.intentFeature ? `Intent feature: ${node.intentFeature}` : '',
      files.length ? `Target files: ${files.join(', ')}` : '',
      `Federated sources: ${sourceLabels || node.primarySource}`,
      'Do not manually edit ROADMAP/checklist checkboxes or .speculative/backlog.json statuses; post-merge auto-closure updates them automatically.',
    ]
      .filter(Boolean)
      .join('\n')
      .slice(0, 1000),
    ...(effectiveTaskSpec ? { taskSpec: effectiveTaskSpec } : {}),
    ...(normalizeSpecRelPath(linkedSpecPath) ? { specPath: normalizeSpecRelPath(linkedSpecPath) } : {}),
    sourceKind: 'federated_backlog',
    angle: node.primarySource === 'ast' || node.primarySource === 'intent' ? 'reliability_guard' : 'backlog_milestone',
    ideaSize: node.ideaSize || 'S',
    repoPath: node.repoPath,
    repoName: node.repoName,
    files,
    targetFiles: files,
    status: 'proposed',
    pinned: true,
    decisionStatus: 'manual',
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    ok: true,
    deduplicated: false,
    proposal: newProposal,
    node,
    state: {
      ...state,
      proposals: [newProposal, ...proposals],
      updatedAt: nowIso,
    },
  };
}
