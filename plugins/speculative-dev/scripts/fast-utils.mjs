/**
 * Zero-dependency fast path helpers shared by hook-handler.mjs, harvester.mjs, and ledger.mjs
 * so lightweight lifecycle hooks never eagerly load multi-thousand-line modules.
 */
import fs from 'node:fs';
import path from 'node:path';

export function isSafeConversationId(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 160) return false;
  if (s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0') || /\s/.test(s)) {
    return false;
  }
  return true;
}

export function preferCompactTranscriptPath(transcriptPath) {
  if (!transcriptPath) return '';
  if (path.basename(transcriptPath) === 'transcript_full.jsonl') {
    const compact = path.join(path.dirname(transcriptPath), 'transcript.jsonl');
    if (fs.existsSync(compact)) return compact;
  }
  return transcriptPath;
}

const gitRootCache = new Map();
export function findGitRootFast(targetPath) {
  if (!targetPath) return null;
  let cur = targetPath;
  try {
    if (fs.existsSync(cur) && fs.statSync(cur).isFile()) {
      cur = path.dirname(cur);
    }
  } catch {
    cur = path.dirname(cur);
  }
  const key = cur;
  if (gitRootCache.has(key)) return gitRootCache.get(key);
  let probe = cur;
  for (let i = 0; i < 8; i += 1) {
    if (!probe || probe === path.dirname(probe)) break;
    if (fs.existsSync(path.join(probe, '.git'))) {
      gitRootCache.set(key, probe);
      return probe;
    }
    probe = path.dirname(probe);
  }
  gitRootCache.set(key, null);
  return null;
}

const DEFAULT_GIT_BRANCHES = new Set(['main', 'master', 'head']);

/**
 * Fast zero-subprocess lookup of the current non-default git branch for a workspace or worktree.
 * Returns '' if not a git repo, detached HEAD, or on main/master.
 */
export function readNonDefaultGitBranchFast(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  try {
    const gitRoot = findGitRootFast(targetPath);
    if (!gitRoot) return '';
    const dotGit = path.join(gitRoot, '.git');
    if (!fs.existsSync(dotGit)) return '';
    let headPath = '';
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      headPath = path.join(dotGit, 'HEAD');
    } else if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (!m) return '';
      const gitDir = path.resolve(gitRoot, m[1].trim());
      headPath = path.join(gitDir, 'HEAD');
    }
    if (!headPath || !fs.existsSync(headPath)) return '';
    const headRaw = fs.readFileSync(headPath, 'utf8').trim();
    const refMatch = headRaw.match(/^ref:\s*refs\/heads\/(.+)$/);
    if (!refMatch) return '';
    const branch = refMatch[1].trim();
    if (!branch || DEFAULT_GIT_BRANCHES.has(branch.toLowerCase())) return '';
    return branch;
  } catch {
    return '';
  }
}
