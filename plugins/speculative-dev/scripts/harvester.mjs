/**
 * Conversation & Repository Horizon Harvester
 * ===========================================
 *
 * Extracts concrete, grounded branch candidates from:
 *   1. Recent Antigravity session transcripts (`transcript.jsonl`)
 *      - Deferred user remarks ("next we should...", "later...", "follow up...", "todo...")
 *      - Assistant next-step suggestions left unexecuted at the end of a session
 *   2. Active git repository signals (recent commits, dirty WIP, TODO/FIXME markers in recently touched files)
 *
 * Filters out subagent noise and produces deduplicated candidate objects ready for
 * calibrated scoring by `gemini-decision-1`.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
export const DEFAULT_CLI_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

export function resolveBrainDirs(options = {}) {
  if (Array.isArray(options.brainDirs) && options.brainDirs.length > 0) {
    return Array.from(new Set(options.brainDirs.map((d) => String(d || '').trim()).filter(Boolean)));
  }
  if (typeof options.brainDir === 'string' && options.brainDir.trim()) {
    return [options.brainDir.trim()];
  }
  const envDirs = String(options.env?.SPECULATIVE_DEV_BRAIN_DIRS || process.env.SPECULATIVE_DEV_BRAIN_DIRS || '').trim();
  if (envDirs) {
    return Array.from(new Set(envDirs.split(path.delimiter).map((d) => d.trim()).filter(Boolean)));
  }
  return [DEFAULT_BRAIN_DIR, DEFAULT_CLI_BRAIN_DIR];
}

const DEFERRED_PATTERNS = [
  {
    re: /\b(?:next(?:\s+step|\s+up)?|later|after this|eventually)\b(?:[,:]?\s+(?:we\s+(?:should|can|need\s+to)|let'?s|i\s+(?:want\s+to|should|need\s+to)|please|can\s+we|add|fix|build|create|write|update|refactor|clean\s+up|implement|handle|guard|prevent|check|verify|test|ship|wire|extract|simplify|migrate|replace|remove|support|run|move|split|sync|audit|debug|expose|persist|poll|watch))\b[^.!?\n]{4,150}/gi,
    category: 'deferred_intent',
  },
  {
    re: /\b(?:follow[- ]?up(?:\s+(?:on|with|by|to))?|we should also|let'?s also|todo|fixme)\b[^.!?\n]{8,160}/gi,
    category: 'deferred_intent',
  },
  {
    re: /\b(?:add tests? for|write tests? for|add a test|missing test|needs? a test)\b[^.!?\n]{4,140}/gi,
    category: 'test_coverage',
  },
  {
    re: /\b(?:refactor|clean up|extract|simplify|migrate|replace)\b[^.!?\n]{8,140}/gi,
    category: 'refactor',
  },
  {
    re: /\b(?:fix|handle|guard against|prevent|check for)\b[^.!?\n]{8,140}/gi,
    category: 'bugfix',
  },
];

const DEFERRED_CUE_RE =
  /\b(?:next|later|after this|eventually|follow[- ]?up|also|still|should|need(?:s)?\s+to|todo|fixme|don'?t forget|remember to|worth|separately|in a follow[- ]?up|for later)\b/i;

const ASSISTANT_OFFER_RE =
  /\b(?:want me to|would you like me to|shall I|should I|if you'?d like,?\s+I can|I can also|next,?\s+we can)\s+([^.!?\n]{16,180})/gi;

const NON_BUILDABLE_ACTION_RE =
  /^(?:(?:git\s+)?push\b|commit\s+(?:and\s+push|this|these|the\s+changes)\b|open\s+a\s+pr\b|create\s+a\s+(?:pr|pull\s+request)\b|deploy\b|publish\s+to\s+prod\b|restart\s+the\s+sidecar\b|delete\s+the\s+worktree\b)/i;

export function isNonBuildableGitAction(text) {
  return NON_BUILDABLE_ACTION_RE.test(String(text || '').trim());
}

const NON_ACTION_START_RE =
  /^(?:\d+\s+(?:days?|hours?|mins?|minutes?|seconds?|weeks?|months?|years?|%|px|ms)\b|(?:or|and|but|if|then|than|of|in|on|at|for|with|is|are|was|were|that|this|it|its|as|so|because|while|when|where|from|about|into|rounds?\s+of|there(?:'s|\s+is|\s+are)?)\b|https?:\/\/|[,;:)\]])/i;

const SLASH_ONLY_RE = /^\/[a-z0-9:_-]+(?:\s+[a-z0-9:_-]{1,20})?$/i;

const SELF_SESSION_RE =
  /^\s*(?:#\s*ROLE BANNER|You are the \*\*INDEPENDENT OPPOSITE-FAMILY CONTEXT-ZERO VERIFIER\*\*|Speculative task:[\s\S]{0,400}Worktree path:)/i;

const FILE_REF_RE = /(?:^|[\s(`'"])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8})/g;

export function stripWrapperTags(rawText) {
  if (!rawText) return '';
  let text = String(rawText);
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch) text = reqMatch[1];
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '');
  return text.trim();
}

/**
 * Parses a single Antigravity `transcript.jsonl` file into user turns,
 * assistant turns, touched files, token totals, and workspace hints.
 */
export function parseTranscriptFile(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const userTurns = [];
  const assistantTurns = [];
  const referencedFiles = new Set();
  const repoHintCounts = new Map();
  let inputTokens = 0;
  let outputTokens = 0;
  let latestAt = '';

  const bumpRepoHint = (dirPath) => {
    const primary = resolvePrimaryRepoRoot(dirPath);
    if (!primary) return;
    repoHintCounts.set(primary, (repoHintCounts.get(primary) || 0) + 1);
  };

  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (step.created_at && step.created_at > latestAt) latestAt = step.created_at;
    if (typeof step.input_tokens === 'number') inputTokens += step.input_tokens;
    if (typeof step.output_tokens === 'number') outputTokens += step.output_tokens;

    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      const cleaned = stripWrapperTags(step.content);
      if (cleaned) {
        userTurns.push({ text: cleaned, at: step.created_at || '' });
        collectPaths(cleaned, referencedFiles);
      }
    } else if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.content === 'string' && step.content.trim()) {
        assistantTurns.push({ text: step.content.trim(), at: step.created_at || '' });
      }
      if (Array.isArray(step.tool_calls)) {
        for (const tc of step.tool_calls) {
          const argStr = typeof tc?.args === 'string' ? tc.args : JSON.stringify(tc?.args || {});
          const absMatch = argStr.match(
            /\/Users\/[^"'\s\\]+|\/home\/[^"'\s\\]+|\/(?:private\/)?var\/folders\/[^"'\s\\]+|\/tmp\/[^"'\s\\]+/g,
          );
          if (absMatch) {
            for (const p of absMatch) {
              const cleaned = p.replace(/\\"/g, '').replace(/[",}]+$/, '');
              if (cleaned.includes('/.gemini/')) continue;
              referencedFiles.add(cleaned);
              const gitRoot = findGitRootFast(cleaned);
              if (gitRoot) bumpRepoHint(gitRoot);
            }
          }
        }
      }
    } else if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      const wsMatch = step.content.match(/--workspace\s+([^\s\n;]+)/g);
      if (wsMatch) {
        for (const m of wsMatch) {
          const dir = m.replace(/^--workspace\s+/, '').trim();
          if (dir && fs.existsSync(dir)) {
            const gitRoot = findGitRootFast(dir) || dir;
            bumpRepoHint(gitRoot);
          }
        }
      }
    }
  }

  if (userTurns.length === 0) return null; // skip subagent/headless transcripts with no explicit user turns
  if (SELF_SESSION_RE.test(userTurns[0].text || '')) return null; // skip self-referential verifier & speculative build sessions
  const workspaceHints = Array.from(repoHintCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([repo]) => repo);
  return {
    transcriptPath,
    conversationId: inferConversationId(transcriptPath),
    userTurns,
    assistantTurns,
    referencedFiles: Array.from(referencedFiles).slice(0, 25),
    workspaceHints,
    repoHintCounts: Object.fromEntries(repoHintCounts),
    tokens: { input: inputTokens, output: outputTokens },
    latestAt,
  };
}

function inferConversationId(transcriptPath) {
  const parts = path.resolve(transcriptPath).split(path.sep);
  const sysIdx = parts.lastIndexOf('.system_generated');
  if (sysIdx >= 1 && parts[sysIdx - 1]) return parts[sysIdx - 1];
  const brainIdx = parts.lastIndexOf('brain');
  if (brainIdx >= 0 && parts[brainIdx + 1]) return parts[brainIdx + 1];
  return crypto.createHash('sha1').update(transcriptPath).digest('hex').slice(0, 12);
}

function collectPaths(text, set) {
  FILE_REF_RE.lastIndex = 0;
  let m;
  while ((m = FILE_REF_RE.exec(text)) !== null) {
    if (m[1] && !m[1].startsWith('http')) set.add(m[1]);
  }
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function resolvePrimaryRepoRoot(repoPath) {
  if (!repoPath) return '';
  const resolved = path.resolve(repoPath);
  const dotGit = path.join(resolved, '.git');
  try {
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (m && m[1]) {
        const gitDir = path.resolve(resolved, m[1].trim());
        const wtMarker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
        const idx = gitDir.indexOf(wtMarker);
        if (idx > 0) {
          const primary = gitDir.slice(0, idx);
          if (fs.existsSync(path.join(primary, '.git'))) {
            return safeRealpath(primary);
          }
        }
      }
    }
  } catch {
    // fall through to path pattern check
  }
  const wtMatch = resolved.match(/^(.+)[/\\]\.worktrees[/\\][^/\\]+$/);
  if (wtMatch && fs.existsSync(path.join(wtMatch[1], '.git'))) {
    return safeRealpath(wtMatch[1]);
  }
  return safeRealpath(resolved);
}

export function resolveTranscriptRepo(parsed, trackedWorkspaceRoot = '', fallbackWorkspace = '') {
  const trackedPrimary = trackedWorkspaceRoot
    ? resolvePrimaryRepoRoot(findGitRootFast(trackedWorkspaceRoot) || trackedWorkspaceRoot)
    : '';
  const hints = Array.isArray(parsed?.workspaceHints) ? parsed.workspaceHints : [];
  const counts = parsed?.repoHintCounts || {};
  const dominant = hints[0] ? resolvePrimaryRepoRoot(hints[0]) : '';
  if (dominant) {
    if (!trackedPrimary) return dominant;
    if (dominant === trackedPrimary) return trackedPrimary;
    const domCount = Number(counts[dominant] || 0);
    const trackedCount = Number(counts[trackedPrimary] || 0);
    if (domCount >= 3 && domCount >= trackedCount * 2) {
      return dominant;
    }
  }
  return trackedPrimary || dominant || (fallbackWorkspace ? resolvePrimaryRepoRoot(fallbackWorkspace) : '');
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
  for (let i = 0; i < 8; i++) {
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

export function preferCompactTranscriptPath(transcriptPath) {
  if (!transcriptPath) return '';
  if (path.basename(transcriptPath) === 'transcript_full.jsonl') {
    const compact = path.join(path.dirname(transcriptPath), 'transcript.jsonl');
    if (fs.existsSync(compact)) return compact;
  }
  return transcriptPath;
}

export function hasUserTurnFast(transcriptPath) {
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) return false;
    const maxBytes = Math.min(stat.size, 512 * 1024);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
      const head = buf.toString('utf8', 0, bytesRead);
      if (/"USER_INPUT"|"USER_EXPLICIT"/.test(head)) return true;
      if (stat.size <= maxBytes) return false;
      // Check tail for very long transcripts whose initial user turn appeared after system context
      const tailOffset = Math.max(0, stat.size - maxBytes);
      const tailRead = fs.readSync(fd, buf, 0, maxBytes, tailOffset);
      const tail = buf.toString('utf8', 0, tailRead);
      return /"USER_INPUT"|"USER_EXPLICIT"/.test(tail);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Lightweight mtime-only scan of recent brain transcript files for ambient change detection.
 */
export function scanBrainActivity(options = {}) {
  const brainDirs = resolveBrainDirs(options);
  const lookbackHours = Number(options.lookbackHours ?? 72);
  const cutoffMs = (options.nowMs ?? Date.now()) - lookbackHours * 3600 * 1000;
  const byConversation = new Map();

  for (const sess of options.trackedSessions || []) {
    if (!sess?.transcriptPath) continue;
    const preferred = preferCompactTranscriptPath(sess.transcriptPath);
    const resolvedPath = fs.existsSync(preferred) ? preferred : sess.transcriptPath;
    if (!fs.existsSync(resolvedPath)) continue;
    try {
      const stat = fs.statSync(resolvedPath);
      if (stat.mtimeMs < cutoffMs) continue;
      const convId = sess.conversationId || inferConversationId(resolvedPath);
      const prev = byConversation.get(convId);
      if (!prev || stat.mtimeMs > prev.mtimeMs) {
        byConversation.set(convId, {
          conversationId: convId,
          transcriptPath: resolvedPath,
          workspaceRoot: sess.workspaceRoot || prev?.workspaceRoot || '',
          mtimeMs: Math.max(stat.mtimeMs, prev?.mtimeMs || 0),
        });
      }
    } catch {
      // ignore
    }
  }

  for (const brainDir of brainDirs) {
    if (!fs.existsSync(brainDir)) continue;
    let dirs = [];
    try {
      dirs = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      dirs = [];
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const logsDir = path.join(brainDir, d.name, '.system_generated', 'logs');
      const compactPath = path.join(logsDir, 'transcript.jsonl');
      const fullPath = path.join(logsDir, 'transcript_full.jsonl');
      const candidate = fs.existsSync(compactPath)
        ? compactPath
        : fs.existsSync(fullPath)
          ? fullPath
          : '';
      if (!candidate) continue;
      try {
        const stat = fs.statSync(candidate);
        if (stat.mtimeMs < cutoffMs) continue;
        const convId = d.name;
        const prev = byConversation.get(convId);
        if (!prev) {
          byConversation.set(convId, {
            conversationId: convId,
            transcriptPath: candidate,
            workspaceRoot: '',
            mtimeMs: stat.mtimeMs,
          });
        } else {
          // Prefer compact transcript.jsonl and keep tracked workspaceRoot + latest mtime
          const preferNew =
            path.basename(candidate) === 'transcript.jsonl' &&
            path.basename(prev.transcriptPath) !== 'transcript.jsonl';
          byConversation.set(convId, {
            conversationId: convId,
            transcriptPath: preferNew ? candidate : prev.transcriptPath,
            workspaceRoot: prev.workspaceRoot || '',
            mtimeMs: Math.max(prev.mtimeMs, stat.mtimeMs),
          });
        }
      } catch {
        // ignore
      }
    }
  }

  return Array.from(byConversation.values()).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Discovers recent Antigravity `transcript.jsonl` files from ~/.gemini/antigravity/brain
 * plus any explicitly tracked sessions from `Stop` hooks. Deduplicates by conversationId
 * and skips subagent transcripts before applying the `maxSessions` cap.
 */
export function discoverRecentTranscripts(options = {}) {
  const maxSessions = Number(options.maxSessions ?? 12);
  const sorted = scanBrainActivity(options);
  if (options.includeSubagents === true) {
    return sorted.slice(0, maxSessions);
  }
  const probeLimit = Math.max(maxSessions * 8, 96);
  const userTranscripts = [];
  for (const item of sorted.slice(0, probeLimit)) {
    if (!hasUserTurnFast(item.transcriptPath)) continue;
    userTranscripts.push(item);
    if (userTranscripts.length >= maxSessions) break;
  }
  return userTranscripts;
}

const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$/i;

function parseWorktreeList(repoPath) {
  const lines = runGitLines(repoPath, ['worktree', 'list', '--porcelain']);
  const worktrees = [];
  let cur = null;
  const resolvedRoot = safeRealpath(repoPath);
  for (const line of lines) {
    if (line.startsWith('worktree ')) {
      if (cur) worktrees.push(cur);
      const wtPath = line.slice('worktree '.length).trim();
      const canonicalWt = safeRealpath(wtPath);
      cur = {
        name: path.basename(canonicalWt),
        path: canonicalWt,
        branch: '',
        isPrimary: canonicalWt === resolvedRoot,
        isSpeculative: canonicalWt.includes(`${path.sep}.worktrees${path.sep}spec-`),
      };
    } else if (cur && line.startsWith('branch refs/heads/')) {
      cur.branch = line.slice('branch refs/heads/'.length).trim();
    } else if (cur && line === 'detached') {
      cur.branch = '(detached)';
    }
  }
  if (cur) worktrees.push(cur);
  return worktrees.slice(0, 8);
}

function parsePorcelainFiles(lines) {
  return lines
    .map((line) =>
      line
        .replace(/^[MARCUD?!]{1,2}\s+/, '')
        .trim()
        .split(' -> ')
        .pop()
        .replace(/^"|"$/g, ''),
    )
    .filter((f) => f && !f.startsWith('.worktrees/') && !f.startsWith('node_modules/'));
}

function computeUntestedFiles(files, docExtRe) {
  const hasAnyTestChange = files.some((f) => TEST_FILE_RE.test(f));
  return files
    .filter((f) => !docExtRe.test(f) && !TEST_FILE_RE.test(f))
    .filter((f) => {
      if (!hasAnyTestChange) return true;
      const stem = path.basename(f, path.extname(f)).toLowerCase();
      return !files.some(
        (tf) => TEST_FILE_RE.test(tf) && tf.toLowerCase().includes(stem),
      );
    })
    .slice(0, 8);
}

/**
 * Inspects a git repo for branch topology, active worktrees, per-branch diffs, untested recent files,
 * recent commits, test runner hint, and TODO/FIXME markers in recently changed files.
 */
export function inspectRepoContext(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return {
      repoPath,
      repoName: '',
      currentBranch: '',
      defaultBranch: '',
      headSha: '',
      activeBranches: [],
      worktrees: [],
      branchDiffs: [],
      dirtyFiles: [],
      changedFiles: [],
      untestedChangedFiles: [],
      branchAheadCommits: [],
      branchDiffStat: '',
      recentCommitStats: '',
      recentCommits: [],
      testHint: '',
      todoCandidates: [],
    };
  }
  const repoName = path.basename(repoPath);
  const currentBranch = runGitLines(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])[0] || '';
  const headSha = runGitLines(repoPath, ['rev-parse', '--short', 'HEAD'])[0] || '';
  const activeBranches = runGitLines(repoPath, [
    'for-each-ref',
    '--sort=-committerdate',
    '--count=10',
    '--format=%(refname:short)\t%(committerdate:relative)\t%(subject)',
    'refs/heads',
  ]).map((line) => {
    const [name = '', updated = '', ...subj] = line.split('\t');
    return { name, updated, subject: subj.join('\t').slice(0, 90) };
  });
  const branchNames = new Set(activeBranches.map((b) => b.name));
  const defaultBranch = branchNames.has('main')
    ? 'main'
    : branchNames.has('master')
      ? 'master'
      : currentBranch;
  const rawWorktrees = parseWorktreeList(repoPath);
  const worktrees = rawWorktrees.map(({ path: _wtPath, ...rest }) => rest);
  const recentCommits = runGitLines(repoPath, ['log', '-n', '8', '--pretty=format:%h %s']);
  const diffFiles = runGitLines(repoPath, ['diff', '--name-only', 'HEAD~5..HEAD']);
  const logFiles =
    diffFiles.length > 0
      ? diffFiles
      : runGitLines(repoPath, ['log', '-n', '5', '--name-only', '--pretty=format:']);
  const dirtyFiles = parsePorcelainFiles(runGitLines(repoPath, ['status', '--porcelain']));
  const changedFiles = Array.from(new Set([...dirtyFiles, ...logFiles]))
    .filter((f) => !f.startsWith('.worktrees/') && !f.startsWith('node_modules/'))
    .slice(0, 20);

  const DOC_EXT_RE = /\.(?:md|mdx|txt|rst|json|jsonl|lock|svg|png|jpg|jpeg|webp)$/i;

  const onFeatureBranch =
    Boolean(currentBranch) &&
    Boolean(defaultBranch) &&
    currentBranch !== defaultBranch &&
    currentBranch !== 'HEAD';
  const branchAheadCommits = onFeatureBranch
    ? runGitLines(repoPath, ['log', '--oneline', '-n', '8', `${defaultBranch}..HEAD`])
    : [];
  const rawBranchStat = onFeatureBranch
    ? runGitLines(repoPath, ['diff', '--stat', `${defaultBranch}...HEAD`])
    : runGitLines(repoPath, ['diff', '--stat']);
  const branchDiffStat = rawBranchStat.slice(0, 14).join('\n');
  const recentCommitStats = runGitLines(repoPath, ['log', '-n', '5', '--stat', '--oneline'])
    .slice(0, 24)
    .join('\n');

  // Inspect active non-default branches & non-primary worktrees so the ideator sees real unmerged
  // work even when the primary checkout stays on `main`.
  const worktreeByBranch = new Map();
  for (const wt of rawWorktrees) {
    if (!wt.isPrimary && wt.branch && wt.branch !== '(detached)') {
      worktreeByBranch.set(wt.branch, wt);
    }
  }
  const branchCandidates = [];
  const seenBranch = new Set();
  const pushBranch = (name) => {
    if (!name || name === defaultBranch || name === 'HEAD' || name === '(detached)') return;
    if (seenBranch.has(name) || !branchNames.has(name)) return;
    seenBranch.add(name);
    branchCandidates.push(name);
  };
  for (const wt of rawWorktrees) {
    if (!wt.isPrimary && !wt.isSpeculative) pushBranch(wt.branch);
  }
  for (const b of activeBranches) {
    if (!b.name.startsWith('spec/')) pushBranch(b.name);
  }
  const branchDiffs = [];
  if (defaultBranch) {
    for (const bName of branchCandidates.slice(0, 4)) {
      const aheadCommits = runGitLines(repoPath, [
        'log',
        '--oneline',
        '-n',
        '6',
        `${defaultBranch}..refs/heads/${bName}`,
      ]);
      const diffStatLines = runGitLines(repoPath, [
        'diff',
        '--stat',
        `${defaultBranch}...refs/heads/${bName}`,
      ]);
      const branchChanged = runGitLines(repoPath, [
        'diff',
        '--name-only',
        `${defaultBranch}...refs/heads/${bName}`,
      ]).filter((f) => !f.startsWith('.worktrees/') && !f.startsWith('node_modules/'));
      const wt = worktreeByBranch.get(bName);
      const wtDirty =
        wt && wt.path && fs.existsSync(wt.path)
          ? parsePorcelainFiles(runGitLines(wt.path, ['status', '--porcelain'])).slice(0, 10)
          : [];
      if (aheadCommits.length === 0 && diffStatLines.length === 0 && wtDirty.length === 0) {
        continue;
      }
      const allBranchFiles = Array.from(new Set([...wtDirty, ...branchChanged])).slice(0, 20);
      branchDiffs.push({
        branch: bName,
        worktreeName: wt?.name || '',
        aheadCommits,
        diffStat: diffStatLines.slice(0, 10).join('\n'),
        changedFiles: allBranchFiles,
        untestedFiles: computeUntestedFiles(allBranchFiles, DOC_EXT_RE),
        dirtyFiles: wtDirty,
      });
    }
  }

  const untestedChangedFiles = computeUntestedFiles(changedFiles, DOC_EXT_RE);

  const testHint = detectTestCommand(repoPath);
  const todoCandidates = [];

  for (const rel of changedFiles) {
    if (DOC_EXT_RE.test(rel)) continue;
    const abs = path.join(repoPath, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 150_000) continue;
      const content = fs.readFileSync(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/(?:\/\/|#|\/\*|--)\s*\b(TODO|FIXME)\b[:\s-]*(.{8,140})/);
        if (m) {
          const text = m[2].replace(/\*\/\s*$/, '').trim();
          todoCandidates.push({
            title: cleanTitle(text),
            category: m[1] === 'FIXME' ? 'bugfix' : 'todo_marker',
            sourceKind: 'repo_todo',
            repoPath,
            repoName,
            files: [rel],
            impactSummary: `Resolves an open ${m[1]} marker left inside recently changed ${repoName} code while the surrounding context is still fresh. Addressing it in a small isolated branch keeps known edge cases from turning into hidden bugs later.`,
            technicalNotes: `Marker at ${rel}:${i + 1}${testHint ? `; verify with ${testHint}` : ''}.`,
            evidence: `${rel}:${i + 1}: ${lines[i].trim()}`,
            testHint,
            recentCommits,
          });
          if (todoCandidates.length >= 3) break;
        }
      }
    } catch {
      // ignore unreadable files
    }
    if (todoCandidates.length >= 3) break;
  }

  return {
    repoPath,
    repoName,
    currentBranch,
    defaultBranch,
    headSha,
    activeBranches,
    worktrees,
    branchDiffs,
    dirtyFiles: dirtyFiles.slice(0, 15),
    changedFiles,
    untestedChangedFiles,
    branchAheadCommits,
    branchDiffStat,
    recentCommitStats,
    recentCommits,
    testHint,
    todoCandidates,
  };
}

export function detectTestCommand(repoPath) {
  if (fs.existsSync(path.join(repoPath, 'pyproject.toml')) || fs.existsSync(path.join(repoPath, 'pytest.ini'))) {
    return 'uv run pytest -q';
  }
  if (fs.existsSync(path.join(repoPath, 'package.json'))) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'));
      if (pkg?.scripts?.test && !String(pkg.scripts.test).includes('no test specified')) {
        return 'npm test';
      }
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(path.join(repoPath, 'go.mod'))) return 'go test ./...';
  if (fs.existsSync(path.join(repoPath, 'Cargo.toml'))) return 'cargo test';
  return '';
}

function runGitLines(cwd, args) {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function isActionableTitle(title) {
  const trimmed = String(title || '').trim();
  if (trimmed.length < 18) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 3) return false;
  if (NON_ACTION_START_RE.test(trimmed)) return false;
  if (/^\s*[{[\]]/.test(trimmed)) return false;
  return true;
}

/**
 * Extracts grounded branch candidates from a parsed transcript + repo context.
 */
export function extractCandidatesFromTranscript(parsed, repoContext = {}) {
  if (!parsed) return [];
  const results = [];
  const seenKeys = new Set();
  const repoPath = repoContext.repoPath || parsed.workspaceHints[0] || '';
  const repoName = repoContext.repoName || (repoPath ? path.basename(repoPath) : 'workspace');

  const pushCandidate = (rawTitle, category, sourceKind, evidence) => {
    const title = cleanTitle(rawTitle);
    if (!isActionableTitle(title)) return false;
    const key = normalizeKey(title);
    if (!key || seenKeys.has(key)) return false;
    seenKeys.add(key);
    const shortId = parsed.conversationId.slice(0, 8);
    const relFiles = relativeFiles(parsed.referencedFiles, repoPath);
    const impactSummary =
      sourceKind === 'assistant_offer' || sourceKind === 'assistant_next_step'
        ? `Follows through on an open next step left at the end of your recent ${repoName} session so the work does not slip through the cracks. Building and testing it in an isolated branch lets you review a ready diff without manually re-establishing context.`
        : `Turns a deferred follow-up you mentioned during your ${repoName} session into a scoped, testable branch. Capturing it now prevents small reliability or cleanup work from piling up across future sessions.`;
    results.push(
      makeCandidate({
        title,
        category,
        sourceKind,
        conversationId: parsed.conversationId,
        repoPath,
        repoName,
        files: relFiles,
        impactSummary,
        technicalNotes: `Harvested from session ${shortId}${relFiles.length ? ` touching ${relFiles.slice(0, 4).join(', ')}` : ''}${repoContext.testHint ? `; verify with ${repoContext.testHint}` : ''}.`,
        evidence,
        testHint: repoContext.testHint || '',
        recentCommits: repoContext.recentCommits || [],
      }),
    );
    return true;
  };

  // Check the final assistant response (and preceding one only if the final reply was brief)
  // for explicit follow-up lists or closing offers left unexecuted at the end of a session.
  const lastAssistant = parsed.assistantTurns[parsed.assistantTurns.length - 1];
  const prevAssistant = parsed.assistantTurns[parsed.assistantTurns.length - 2];
  const recentAssistant = [];
  if (lastAssistant) recentAssistant.push(lastAssistant);
  if (prevAssistant && (!lastAssistant || String(lastAssistant.text || '').trim().length < 180)) {
    recentAssistant.push(prevAssistant);
  }
  for (const turn of recentAssistant) {
    if (results.length >= 3) break;
    const text = String(turn.text || '');

    const nextSection = text.match(
      /(?:^|\n)\s*(?:#{1,4}\s*|\*\*)?(?:next steps?|follow[- ]?ups?|remaining(?:\s+work|\s+items)?|(?:optional|recommended|suggested)\s+next(?:\s+steps?)?|what'?s\s+next)[^\n]*\n\s*\n?((?:(?:[-*•]|\d+[.)])\s+.+\n?){1,6})/i,
    );
    if (nextSection) {
      const bullets = nextSection[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
        .filter((l) => l.length >= 16);
      let addedFromList = 0;
      for (const b of bullets) {
        if (results.length >= 3 || addedFromList >= 2) break;
        const added = pushCandidate(
          b,
          'next_step',
          'assistant_next_step',
          `Open next step from session ${parsed.conversationId.slice(0, 8)}: "${cleanSnippet(b)}"`,
        );
        if (added) addedFromList += 1;
      }
    }

    if (results.length < 3) {
      const tail = text.slice(-700);
      ASSISTANT_OFFER_RE.lastIndex = 0;
      let offerMatch;
      while ((offerMatch = ASSISTANT_OFFER_RE.exec(tail)) !== null) {
        const offer = cleanSnippet(offerMatch[1]).replace(/\s+(?:right now|now|next)\??$/i, '').replace(/\?+$/, '');
        if (offer.length < 16 || isNonBuildableGitAction(offer)) continue;
        pushCandidate(
          offer,
          'next_step',
          'assistant_offer',
          `Assistant closing offer (${parsed.conversationId.slice(0, 8)}): "${cleanSnippet(offerMatch[0])}"`,
        );
        if (results.length >= 3) break;
      }
    }
  }

  // Inspect user turns (newest first) for explicit deferred work / follow-up requests
  for (const turn of [...parsed.userTurns].reverse().slice(0, 6)) {
    if (results.length >= 4) break;
    const text = String(turn.text || '').trim();
    if (!text || text.length < 18 || SLASH_ONLY_RE.test(text)) continue;
    const segments = text.split(/(?:\r?\n|(?<=[.!?])\s+)/);
    for (const seg of segments) {
      const cleanedSeg = seg.trim();
      if (cleanedSeg.length < 18 || SLASH_ONLY_RE.test(cleanedSeg)) continue;
      for (const { re, category } of DEFERRED_PATTERNS) {
        // Bare imperatives ("fix X", "clean up Y") in past turns were usually already executed;
        // require a deferred/secondary cue in the same sentence for refactor/bugfix patterns.
        if ((category === 'refactor' || category === 'bugfix') && !DEFERRED_CUE_RE.test(cleanedSeg)) {
          continue;
        }
        re.lastIndex = 0;
        let match;
        while ((match = re.exec(cleanedSeg)) !== null) {
          const snippet = cleanSnippet(match[0]);
          if (snippet.length < 18) continue;
          pushCandidate(
            snippet,
            category,
            'conversation',
            `User turn (${parsed.conversationId.slice(0, 8)}): "${snippet}"`,
          );
          if (results.length >= 4) break;
        }
        if (results.length >= 4) break;
      }
      if (results.length >= 4) break;
    }
  }

  return results;
}

/**
 * End-to-end harvest across tracked/recent sessions and active workspace repo.
 */
export function harvestCandidates(options = {}) {
  const maxCandidates = Number(options.maxCandidates ?? 6);
  const workspaceRoot = options.workspaceRoot
    ? resolvePrimaryRepoRoot(findGitRootFast(options.workspaceRoot) || options.workspaceRoot)
    : '';
  const excludeFingerprints = new Set(
    options.excludeFingerprints instanceof Set
      ? options.excludeFingerprints
      : Array.isArray(options.excludeFingerprints)
        ? options.excludeFingerprints
        : [],
  );
  const ignoreRepoSet = new Set(
    (Array.isArray(options.ignoreRepos) ? options.ignoreRepos : [])
      .map((r) => String(r || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const isIgnoredRepo = (rp, rn) => {
    if (ignoreRepoSet.size === 0) return false;
    const name = String(rn || (rp ? path.basename(rp) : '')).trim().toLowerCase();
    return Boolean(name && ignoreRepoSet.has(name));
  };
  const repoCache = new Map();
  const getRepo = (rp) => {
    if (!rp) return {};
    if (!repoCache.has(rp)) repoCache.set(rp, inspectRepoContext(rp));
    return repoCache.get(rp);
  };

  const candidates = [];
  const seenFingerprints = new Set();
  const addUnique = (c) => {
    if (!c || seenFingerprints.has(c.fingerprint) || excludeFingerprints.has(c.fingerprint)) return;
    seenFingerprints.add(c.fingerprint);
    candidates.push(c);
  };

  const transcripts = options.transcripts || discoverRecentTranscripts(options);
  for (const item of transcripts) {
    const parsed = parseTranscriptFile(item.transcriptPath);
    if (!parsed) continue;
    const targetRepo = resolveTranscriptRepo(parsed, item.workspaceRoot, workspaceRoot);
    if (workspaceRoot && targetRepo && safeRealpath(targetRepo) !== safeRealpath(workspaceRoot)) {
      continue;
    }
    if (isIgnoredRepo(targetRepo, '')) continue;
    const repoCtx = getRepo(targetRepo);
    if (isIgnoredRepo(repoCtx.repoPath, repoCtx.repoName)) continue;
    for (const c of extractCandidatesFromTranscript(parsed, repoCtx)) {
      addUnique(c);
      if (candidates.length >= maxCandidates) break;
    }
    if (candidates.length >= maxCandidates) break;
  }

  const todoRepoRoot =
    workspaceRoot ||
    (options.preferredWorkspaceRoot
      ? resolvePrimaryRepoRoot(findGitRootFast(options.preferredWorkspaceRoot) || options.preferredWorkspaceRoot)
      : '');
  if (todoRepoRoot && candidates.length < maxCandidates && !isIgnoredRepo(todoRepoRoot, '')) {
    const repoCtx = getRepo(todoRepoRoot);
    if (!isIgnoredRepo(repoCtx.repoPath, repoCtx.repoName)) {
      for (const todo of repoCtx.todoCandidates || []) {
        addUnique(makeCandidate(todo));
        if (candidates.length >= maxCandidates) break;
      }
    }
  }

  return candidates.slice(0, maxCandidates);
}

function trimText(s, maxLen = 220) {
  const cleaned = String(s || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3).trimEnd()}...`;
}

/**
 * Builds a structured cross-session + git branch topology snapshot across recent
 * IDE & CLI conversations and active repositories for creative speculative ideation.
 */
export function buildCrossSessionSnapshot(options = {}) {
  const maxSessions = Number(options.maxSessionsContext ?? options.maxSessions ?? 8);
  const workspaceRoot = options.workspaceRoot
    ? resolvePrimaryRepoRoot(findGitRootFast(options.workspaceRoot) || options.workspaceRoot)
    : '';
  const preferredRoot = options.preferredWorkspaceRoot
    ? resolvePrimaryRepoRoot(findGitRootFast(options.preferredWorkspaceRoot) || options.preferredWorkspaceRoot)
    : '';
  const transcripts = options.transcripts || discoverRecentTranscripts({
    ...options,
    maxSessions,
  });

  const ignoreRepoSet = new Set(
    (Array.isArray(options.ignoreRepos) ? options.ignoreRepos : [])
      .map((r) => String(r || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const focusRepoSet = new Set(
    (Array.isArray(options.focusRepos) ? options.focusRepos : [])
      .map((r) => String(r || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const isIgnoredRepo = (rp, rn) => {
    if (ignoreRepoSet.size === 0) return false;
    const name = String(rn || (rp ? path.basename(rp) : '')).trim().toLowerCase();
    return Boolean(name && ignoreRepoSet.has(name));
  };

  const repoMap = new Map();
  const ensureRepo = (rp) => {
    if (!rp || !fs.existsSync(rp)) return null;
    const primary = resolvePrimaryRepoRoot(findGitRootFast(rp) || rp);
    if (!primary || !fs.existsSync(path.join(primary, '.git'))) return null;
    if (isIgnoredRepo(primary, path.basename(primary))) return null;
    if (!repoMap.has(primary) && repoMap.size < 8) {
      repoMap.set(primary, inspectRepoContext(primary));
    }
    return repoMap.get(primary) || null;
  };

  if (workspaceRoot) ensureRepo(workspaceRoot);
  if (preferredRoot) ensureRepo(preferredRoot);

  const sessions = [];
  const fileSessions = new Map(); // repoPath|relFile -> Set(convId)
  const repoSessions = new Map(); // repoPath -> Set(convId)
  const hashParts = [];

  for (const item of transcripts.slice(0, maxSessions)) {
    const parsed = parseTranscriptFile(item.transcriptPath);
    if (!parsed) continue;
    const targetRepo = resolveTranscriptRepo(parsed, item.workspaceRoot, workspaceRoot);
    if (workspaceRoot && targetRepo && path.resolve(targetRepo) !== path.resolve(workspaceRoot)) {
      continue;
    }
    if (isIgnoredRepo(targetRepo, '')) continue;
    const repoCtx = ensureRepo(targetRepo);
    const repoPath = repoCtx?.repoPath || targetRepo || '';
    const repoName = repoCtx?.repoName || (repoPath ? path.basename(repoPath) : 'workspace');
    if (isIgnoredRepo(repoPath, repoName)) continue;
    const relFiles = relativeFiles(parsed.referencedFiles, repoPath);
    const userGoals = parsed.userTurns
      .filter((t) => !SLASH_ONLY_RE.test(String(t.text || '').trim()))
      .slice(-3)
      .map((t) => trimText(t.text, 200))
      .filter(Boolean);
    const lastAssistant = parsed.assistantTurns[parsed.assistantTurns.length - 1];
    const assistantSummary = lastAssistant ? trimText(lastAssistant.text, 280) : '';

    const shortId = parsed.conversationId.slice(0, 8);
    sessions.push({
      conversationId: parsed.conversationId,
      shortId,
      repoPath,
      repoName,
      latestAt: parsed.latestAt || (item.mtimeMs ? new Date(item.mtimeMs).toISOString() : ''),
      mtimeMs: item.mtimeMs || 0,
      turnCount: parsed.userTurns.length,
      userGoals,
      assistantSummary,
      files: relFiles,
    });
    hashParts.push(`s:${parsed.conversationId}:${Math.round(item.mtimeMs || 0)}`);

    if (repoPath) {
      if (!repoSessions.has(repoPath)) repoSessions.set(repoPath, new Set());
      repoSessions.get(repoPath).add(shortId);
      for (const f of relFiles) {
        const key = `${repoPath}|${f}`;
        if (!fileSessions.has(key)) fileSessions.set(key, new Set());
        fileSessions.get(key).add(shortId);
      }
    }
  }

  const repos = Array.from(repoMap.values())
    .sort((a, b) => {
      const aFocus = focusRepoSet.has(String(a.repoName || '').toLowerCase()) ? 1 : 0;
      const bFocus = focusRepoSet.has(String(b.repoName || '').toLowerCase()) ? 1 : 0;
      return bFocus - aFocus;
    })
    .slice(0, 5);
  for (const r of repos) {
    const branchSig = (r.branchDiffs || [])
      .map((bd) => `${bd.branch}:${bd.aheadCommits?.[0] || ''}:${bd.dirtyFiles?.length || 0}`)
      .join(',');
    hashParts.push(
      `r:${r.repoName}:${r.currentBranch}:${r.headSha}:${r.dirtyFiles.length}:${r.activeBranches.map((b) => b.name).join(',')}:${r.worktrees.map((w) => w.branch).join(',')}:${branchSig}`,
    );
  }

  const crossSessionThemes = [];
  for (const [rp, sessSet] of repoSessions.entries()) {
    if (sessSet.size < 2) continue;
    const sharedFiles = [];
    for (const [fk, fSet] of fileSessions.entries()) {
      if (fk.startsWith(`${rp}|`) && fSet.size >= 2) {
        sharedFiles.push(fk.slice(rp.length + 1));
      }
    }
    const repoCtx = repoMap.get(rp);
    crossSessionThemes.push({
      repoPath: rp,
      repoName: repoCtx?.repoName || path.basename(rp),
      sessionIds: Array.from(sessSet),
      sessionCount: sessSet.size,
      sharedFiles: sharedFiles.slice(0, 8),
    });
  }

  const contextHash = crypto
    .createHash('sha1')
    .update(hashParts.sort().join('\n'))
    .digest('hex')
    .slice(0, 16);

  return {
    sessions,
    repos,
    crossSessionThemes,
    contextHash,
  };
}

export function makeCandidate(input) {
  const slug = slugify(input.title);
  const fingerprint = crypto
    .createHash('sha1')
    .update(`${input.repoPath || ''}|${normalizeKey(input.title)}`)
    .digest('hex')
    .slice(0, 14);
  return {
    id: `spec_${fingerprint.slice(0, 8)}`,
    slug,
    fingerprint,
    title: input.title,
    category: input.category || 'follow_up',
    sourceKind: input.sourceKind || 'conversation',
    conversationId: input.conversationId || '',
    repoPath: input.repoPath || '',
    repoName: input.repoName || (input.repoPath ? path.basename(input.repoPath) : ''),
    files: Array.isArray(input.files) ? input.files.slice(0, 8) : [],
    evidence: input.evidence || '',
    testHint: input.testHint || '',
    recentCommits: Array.isArray(input.recentCommits) ? input.recentCommits.slice(0, 5) : [],
    ...(input.angle ? { angle: input.angle } : {}),
    ...(input.impactSummary ? { impactSummary: input.impactSummary } : {}),
    ...(input.technicalNotes ? { technicalNotes: input.technicalNotes } : {}),
    ...(input.rationale ? { rationale: input.rationale } : {}),
    ...(input.implementationSketch ? { implementationSketch: input.implementationSketch } : {}),
    ...(Array.isArray(input.linkedSessionIds) && input.linkedSessionIds.length > 0
      ? { linkedSessionIds: input.linkedSessionIds.slice(0, 6) }
      : {}),
    ...(input.branchContext ? { branchContext: input.branchContext } : {}),
    ...(Array.isArray(input.activeBranches) && input.activeBranches.length > 0
      ? { activeBranches: input.activeBranches.slice(0, 6) }
      : {}),
    ...(input.backlogItemId ? { backlogItemId: input.backlogItemId } : {}),
    ...(input.backlogKey ? { backlogKey: input.backlogKey } : {}),
    ...(input.sourceDoc ? { sourceDoc: input.sourceDoc } : {}),
    ...(Number.isFinite(Number(input.unblocksCount)) && Number(input.unblocksCount) > 0
      ? { unblocksCount: Math.round(Number(input.unblocksCount)) }
      : {}),
  };
}

export function expandTildePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

/**
 * Discovers local git repositories directly under the configured scanRoots
 * (default `~/Github`) so users can quick-add projects to the watched register.
 * Never recurses deeply; returns repos sorted by most recent commit timestamp.
 */
export function discoverLocalRepos(scanRoots = ['~/Github'], options = {}) {
  const roots = Array.isArray(scanRoots) && scanRoots.length > 0 ? scanRoots : ['~/Github'];
  const maxRepos = Math.max(1, Math.min(50, Number(options.maxRepos ?? 24)));
  const registeredSet = new Set(
    (Array.isArray(options.registeredRepos) ? options.registeredRepos : [])
      .map((r) => (typeof r === 'string' ? r : r?.path || ''))
      .filter(Boolean)
      .map((p) => {
        const abs = path.resolve(expandTildePath(p));
        try {
          return resolvePrimaryRepoRoot(fs.realpathSync(abs));
        } catch {
          return resolvePrimaryRepoRoot(abs);
        }
      }),
  );
  const ignoreSet = new Set(
    (Array.isArray(options.ignoreRepos) ? options.ignoreRepos : [])
      .map((r) => String(r || '').trim().toLowerCase())
      .filter(Boolean),
  );

  const seen = new Set();
  const discovered = [];

  for (const rawRoot of roots) {
    const absRoot = path.resolve(expandTildePath(rawRoot));
    if (!absRoot || !fs.existsSync(absRoot)) continue;
    let entries;
    try {
      entries = fs.readdirSync(absRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const candidate = path.join(absRoot, entry.name);
      if (!fs.existsSync(path.join(candidate, '.git'))) continue;
      const primary = resolvePrimaryRepoRoot(candidate);
      if (!primary || seen.has(primary)) continue;
      seen.add(primary);
      const repoName = path.basename(primary);
      let lastCommitTs = 0;
      let currentBranch = '';
      try {
        const tsRaw = execFileSync('git', ['-C', primary, 'log', '-1', '--format=%ct'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        }).trim();
        const parsedTs = Number.parseInt(tsRaw, 10);
        if (Number.isFinite(parsedTs)) lastCommitTs = parsedTs * 1000;
      } catch {
        // empty repo without commits
      }
      try {
        currentBranch = execFileSync('git', ['-C', primary, 'rev-parse', '--abbrev-ref', 'HEAD'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        }).trim();
      } catch {
        currentBranch = '';
      }
      let hasPlanningDocs = false;
      for (const rel of [
        '.speculative/backlog.json',
        'docs/STATUS.md',
        'ROADMAP.md',
        'docs/ROADMAP.md',
        'docs/SWARM_PLAN.md',
        'TODO.md',
        'TASKS.md',
        'BACKLOG.md',
        'docs/planning',
        'docs/cards',
      ]) {
        if (fs.existsSync(path.join(primary, rel))) {
          hasPlanningDocs = true;
          break;
        }
      }
      discovered.push({
        repoPath: primary,
        repoName,
        currentBranch,
        lastCommitAt: lastCommitTs > 0 ? new Date(lastCommitTs).toISOString() : null,
        lastCommitMs: lastCommitTs,
        hasPlanningDocs,
        registered: registeredSet.has(primary),
        ignored: ignoreSet.has(repoName.toLowerCase()),
      });
    }
  }

  return discovered
    .sort((a, b) => b.lastCommitMs - a.lastCommitMs || a.repoName.localeCompare(b.repoName))
    .slice(0, maxRepos);
}

const PRIORITY_ROADMAP_FILES = [
  'docs/STATUS.md',
  'STATUS.md',
  'ROADMAP.md',
  'docs/ROADMAP.md',
  'BACKLOG.md',
  'docs/BACKLOG.md',
  'TASKS.md',
  'TODO.md',
  'PLAN.md',
  'NEXT.md',
  'docs/SWARM_PLAN.md',
  'docs/PLAN.md',
  'docs/TODO.md',
];

const SECONDARY_ROADMAP_DIRS = ['docs/planning', 'docs/cards', 'docs/swarms'];

/**
 * Collects high-signal roadmap, status, and planning docs (plus optional
 * `.speculative/backlog.json` manifest) from a repository within a strict
 * byte budget so LLM dependency extraction stays grounded and low-cost.
 */
export function collectRepoRoadmapDocs(repoPath, options = {}) {
  const primary = repoPath ? resolvePrimaryRepoRoot(findGitRootFast(repoPath) || repoPath) : '';
  const repoName = primary ? path.basename(primary) : '';
  const maxFiles = Math.max(1, Math.min(12, Number(options.maxFiles ?? 8)));
  const maxTotalChars = Math.max(2000, Math.min(28000, Number(options.maxTotalChars ?? 14000)));
  const maxCharsPerFile = Math.max(1000, Math.min(8000, Number(options.maxCharsPerFile ?? 4200)));

  if (!primary || !fs.existsSync(primary)) {
    return { repoPath: primary, repoName, files: [], manifestItems: [], docHash: '', totalChars: 0 };
  }

  let repoRealPath = primary;
  try {
    repoRealPath = fs.realpathSync(primary);
  } catch {
    repoRealPath = primary;
  }
  const isInsideRepoSafe = (absPath) => {
    try {
      const lst = fs.lstatSync(absPath);
      if (lst.isSymbolicLink()) {
        const real = fs.realpathSync(absPath);
        return real.startsWith(repoRealPath + path.sep);
      }
      const real = fs.realpathSync(absPath);
      return real.startsWith(repoRealPath + path.sep);
    } catch {
      return false;
    }
  };

  // 1. Optional explicit repo-local backlog manifest `.speculative/backlog.json`
  const manifestItems = [];
  let manifestHashPart = '';
  const manifestPath = path.join(primary, '.speculative', 'backlog.json');
  if (fs.existsSync(manifestPath) && isInsideRepoSafe(manifestPath)) {
    try {
      const rawText = fs.readFileSync(manifestPath, 'utf8');
      manifestHashPart = `manifest:${crypto.createHash('sha1').update(rawText).digest('hex').slice(0, 12)}`;
      const parsed = JSON.parse(rawText);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
      for (const item of list.slice(0, 24)) {
        if (!item || typeof item !== 'object' || typeof item.title !== 'string' || !item.title.trim()) continue;
        manifestItems.push({
          key: typeof item.key === 'string' ? item.key.trim() : '',
          title: item.title.trim().slice(0, 140),
          summary: typeof item.summary === 'string' ? item.summary.trim().slice(0, 360) : '',
          technicalNotes: typeof item.technicalNotes === 'string' ? item.technicalNotes.trim().slice(0, 420) : '',
          sourceDoc: '.speculative/backlog.json',
          files: Array.isArray(item.files) ? item.files.filter((f) => typeof f === 'string').slice(0, 6) : [],
          dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn.filter((d) => typeof d === 'string').slice(0, 8) : [],
          priority: [1, 2, 3].includes(Number(item.priority)) ? Number(item.priority) : 2,
          status: ['todo', 'in_progress', 'done', 'dismissed'].includes(item.status) ? item.status : 'todo',
        });
      }
    } catch {
      // Ignore malformed manifest; do not crash scan
    }
  }

  // 2. Collect prioritized planning/roadmap markdown files (blocking symlinks outside repo root)
  const candidateFiles = [];
  const seenRel = new Set();

  for (const rel of PRIORITY_ROADMAP_FILES) {
    const abs = path.join(primary, rel);
    if (!fs.existsSync(abs) || !isInsideRepoSafe(abs)) continue;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size === 0) continue;
      seenRel.add(rel);
      candidateFiles.push({ relPath: rel, absPath: abs, mtimeMs: st.mtimeMs, tier: 1 });
    } catch {
      // ignore
    }
  }

  const secondary = [];
  for (const relDir of SECONDARY_ROADMAP_DIRS) {
    const absDir = path.join(primary, relDir);
    if (!fs.existsSync(absDir) || !isInsideRepoSafe(absDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.name.toLowerCase().endsWith('.md')) continue;
      const rel = `${relDir}/${entry.name}`;
      if (seenRel.has(rel)) continue;
      const abs = path.join(absDir, entry.name);
      if (!isInsideRepoSafe(abs)) continue;
      try {
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size === 0) continue;
        seenRel.add(rel);
        const isReadme = entry.name.toLowerCase() === 'readme.md';
        secondary.push({ relPath: rel, absPath: abs, mtimeMs: st.mtimeMs, tier: isReadme ? 3 : 2 });
      } catch {
        // ignore
      }
    }
  }
  secondary.sort((a, b) => a.tier - b.tier || b.mtimeMs - a.mtimeMs);

  const ordered = [...candidateFiles, ...secondary].slice(0, maxFiles);
  const files = [];
  const hashParts = manifestHashPart ? [manifestHashPart] : [];
  let totalChars = 0;

  for (const entry of ordered) {
    if (totalChars >= maxTotalChars) break;
    let raw = '';
    try {
      raw = fs.readFileSync(entry.absPath, 'utf8');
    } catch {
      continue;
    }
    const trimmed = raw.replace(/\r\n/g, '\n').trim();
    if (!trimmed) continue;
    const budgetLeft = maxTotalChars - totalChars;
    const limit = Math.min(maxCharsPerFile, budgetLeft);
    let excerpt = trimmed;
    if (excerpt.length > limit) {
      // Keep top 75% (status tables / active sections) + bottom 25% (queued/next items)
      const headLen = Math.floor(limit * 0.72);
      const tailLen = Math.max(200, limit - headLen - 28);
      excerpt = `${trimmed.slice(0, headLen).trimEnd()}\n\n... [middle omitted] ...\n\n${trimmed.slice(-tailLen).trimStart()}`;
    }
    totalChars += excerpt.length;
    const contentDigest = crypto.createHash('sha1').update(trimmed).digest('hex').slice(0, 12);
    hashParts.push(`${entry.relPath}:${contentDigest}`);
    files.push({
      relPath: entry.relPath,
      mtimeMs: entry.mtimeMs,
      excerpt,
    });
  }

  const docHash =
    hashParts.length > 0
      ? crypto.createHash('sha1').update(hashParts.sort().join('\n')).digest('hex').slice(0, 16)
      : '';

  return {
    repoPath: primary,
    repoName,
    files,
    manifestItems,
    docHash,
    totalChars,
  };
}

function relativeFiles(files, repoPath) {
  if (!Array.isArray(files)) return [];
  return files
    .map((f) => {
      if (repoPath && f.startsWith(repoPath + path.sep)) return path.relative(repoPath, f);
      return f;
    })
    .filter((f) => !f.startsWith('/Users/') && !f.startsWith('/home/'))
    .slice(0, 8);
}

function cleanSnippet(s) {
  let out = String(s || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[`"'*\-\s]+|[`"'\s]+$/g, '')
    .trim();
  // Strip dangling unclosed backtick or parenthetical at the end of a truncated clause
  const ticks = (out.match(/`/g) || []).length;
  if (ticks % 2 === 1) {
    out = out.replace(/`[^`]*$/, '').trim();
  }
  const openParens = (out.match(/\(/g) || []).length;
  const closeParens = (out.match(/\)/g) || []).length;
  if (openParens > closeParens) {
    out = out.replace(/\s*\([^()]*$/, '').trim();
  }
  return out;
}

function cleanTitle(s) {
  const clean = cleanSnippet(s)
    .replace(/`([^`]+)`/g, '$1')
    .replace(
      /^(?:(?:next(?:\s+step|\s+up)?|later|follow[- ]?up(?:\s+(?:on|with|by|to))?|after this|eventually|todo|fixme)[:,]?\s+)+/i,
      '',
    )
    .replace(/^(?:we should(?:\s+also)?|we can(?:\s+also)?|we need to|let'?s(?:\s+also)?|i (?:should|want to|need to)|please|can we)\s+/i, '')
    .replace(/[?:;,\s]+$/, '');
  const trimmed = clean.length > 84 ? clean.slice(0, 81).trimEnd() + '...' : clean;
  return trimmed ? trimmed[0].toUpperCase() + trimmed.slice(1) : 'Speculative follow-up';
}

function normalizeKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function slugify(s) {
  return (
    String(s || 'branch')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'branch'
  );
}
