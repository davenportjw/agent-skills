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

const NON_ACTION_START_RE =
  /^(?:\d+\s+(?:days?|hours?|mins?|minutes?|seconds?|weeks?|months?|years?|%|px|ms)\b|(?:or|and|but|if|then|than|of|in|on|at|for|with|is|are|was|were|that|this|it|its|as|so|because|while|when|where|from|about|into|rounds?\s+of|there(?:'s|\s+is|\s+are)?)\b|https?:\/\/|[,;:)\]])/i;

const SLASH_ONLY_RE = /^\/[a-z0-9:_-]+(?:\s+[a-z0-9:_-]{1,20})?$/i;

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
  const workspaceHints = new Set();
  let inputTokens = 0;
  let outputTokens = 0;
  let latestAt = '';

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
          const absMatch = argStr.match(/\/Users\/[^"'\s\\]+|\/home\/[^"'\s\\]+/g);
          if (absMatch) {
            for (const p of absMatch) {
              const cleaned = p.replace(/\\"/g, '').replace(/[",}]+$/, '');
              if (cleaned.includes('/.gemini/')) continue;
              referencedFiles.add(cleaned);
              const gitRoot = findGitRootFast(cleaned);
              if (gitRoot) workspaceHints.add(gitRoot);
            }
          }
        }
      }
    } else if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string') {
      const wsMatch = step.content.match(/--workspace\s+([^\s\n;]+)/g);
      if (wsMatch) {
        for (const m of wsMatch) {
          const dir = m.replace(/^--workspace\s+/, '').trim();
          if (dir && fs.existsSync(dir)) workspaceHints.add(dir);
        }
      }
    }
  }

  if (userTurns.length === 0) return null; // skip subagent/headless transcripts with no explicit user turns
  return {
    transcriptPath,
    conversationId: inferConversationId(transcriptPath),
    userTurns,
    assistantTurns,
    referencedFiles: Array.from(referencedFiles).slice(0, 25),
    workspaceHints: Array.from(workspaceHints),
    tokens: { input: inputTokens, output: outputTokens },
    latestAt,
  };
}

function inferConversationId(transcriptPath) {
  const parts = path.resolve(transcriptPath).split(path.sep);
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
  const brainDir = options.brainDir || DEFAULT_BRAIN_DIR;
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

  if (fs.existsSync(brainDir)) {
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

/**
 * Inspects a git repo for recent commits, test runner hint, and TODO/FIXME markers in recently changed files.
 */
export function inspectRepoContext(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { repoPath, repoName: '', recentCommits: [], testHint: '', todoCandidates: [] };
  }
  const repoName = path.basename(repoPath);
  const recentCommits = runGitLines(repoPath, ['log', '-n', '8', '--pretty=format:%h %s']);
  const diffFiles = runGitLines(repoPath, ['diff', '--name-only', 'HEAD~5..HEAD']);
  const logFiles =
    diffFiles.length > 0
      ? diffFiles
      : runGitLines(repoPath, ['log', '-n', '5', '--name-only', '--pretty=format:']);
  const dirtyFiles = runGitLines(repoPath, ['status', '--porcelain'])
    .map((line) =>
      line
        .replace(/^[MARCUD?!]{1,2}\s+/, '')
        .trim()
        .split(' -> ')
        .pop()
        .replace(/^"|"$/g, ''),
    )
    .filter(Boolean);
  const changedFiles = Array.from(new Set([...dirtyFiles, ...logFiles]))
    .filter((f) => !f.startsWith('.worktrees/') && !f.startsWith('node_modules/'))
    .slice(0, 20);
  const testHint = detectTestCommand(repoPath);
  const todoCandidates = [];

  const DOC_EXT_RE = /\.(?:md|mdx|txt|rst|json|jsonl|lock|svg|png|jpg|jpeg|webp)$/i;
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

  return { repoPath, repoName, recentCommits, testHint, todoCandidates };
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
    results.push(
      makeCandidate({
        title,
        category,
        sourceKind,
        conversationId: parsed.conversationId,
        repoPath,
        repoName,
        files: relativeFiles(parsed.referencedFiles, repoPath),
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
        if (offer.length < 16) continue;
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
  const workspaceRoot = options.workspaceRoot ? findGitRootFast(options.workspaceRoot) || options.workspaceRoot : '';
  const excludeFingerprints = new Set(
    options.excludeFingerprints instanceof Set
      ? options.excludeFingerprints
      : Array.isArray(options.excludeFingerprints)
        ? options.excludeFingerprints
        : [],
  );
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
    const targetRepo = item.workspaceRoot || parsed.workspaceHints[0] || workspaceRoot;
    if (workspaceRoot && targetRepo && path.resolve(targetRepo) !== path.resolve(workspaceRoot)) {
      continue;
    }
    const repoCtx = getRepo(targetRepo);
    for (const c of extractCandidatesFromTranscript(parsed, repoCtx)) {
      addUnique(c);
      if (candidates.length >= maxCandidates) break;
    }
    if (candidates.length >= maxCandidates) break;
  }

  const todoRepoRoot =
    workspaceRoot ||
    (options.preferredWorkspaceRoot
      ? findGitRootFast(options.preferredWorkspaceRoot) || options.preferredWorkspaceRoot
      : '');
  if (todoRepoRoot && candidates.length < maxCandidates) {
    const repoCtx = getRepo(todoRepoRoot);
    for (const todo of repoCtx.todoCandidates || []) {
      addUnique(makeCandidate(todo));
      if (candidates.length >= maxCandidates) break;
    }
  }

  return candidates.slice(0, maxCandidates);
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
