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
 * calibrated scoring by `gemini-decision-2`.
 */
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeIdeaSize } from './decisions-client.mjs';
import {
  findGitRootFast,
  preferCompactTranscriptPath,
  readNonDefaultGitBranchFast,
} from './fast-utils.mjs';
import { normalizeSpecRelPath, normalizeTaskSpec } from './spec-store.mjs';

export { findGitRootFast, preferCompactTranscriptPath, readNonDefaultGitBranchFast };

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
    re: /\b(?:next(?:\s+step|\s+up)?|later|after this|eventually)\b(?:[,:]?\s+(?:we\s+(?:should|can|need\s+to)|let'?s|i\s+(?:want\s+to|should|need\s+to)|please|can\s+we|add|fix|build|create|write|update|refactor|clean\s+up|implement|handle|guard|prevent|check|verify|test|ship|wire|extract|simplify|migrate|replace|remove|support|run|move|split|sync|audit|debug|expose|persist|poll|watch))\b[^.!?\n]{4,400}/gi,
    category: 'deferred_intent',
  },
  {
    re: /\b(?:follow[- ]?up(?:\s+(?:on|with|by|to))?|we should also|let'?s also|todo|fixme)\b[^.!?\n]{8,400}/gi,
    category: 'deferred_intent',
  },
  {
    re: /\b(?:add tests? for|write tests? for|add a test|missing test|needs? a test)\b[^.!?\n]{4,400}/gi,
    category: 'test_coverage',
  },
  {
    re: /\b(?:refactor|clean up|extract|simplify|migrate|replace)\b[^.!?\n]{8,400}/gi,
    category: 'refactor',
  },
  {
    re: /\b(?:fix|handle|guard against|prevent|check for)\b[^.!?\n]{8,400}/gi,
    category: 'bugfix',
  },
];

const DEFERRED_CUE_RE =
  /\b(?:next|later|after this|eventually|follow[- ]?up|also|still|should|need(?:s)?\s+to|todo|fixme|don'?t forget|remember to|worth|separately|in a follow[- ]?up|for later)\b/i;

const ASSISTANT_OFFER_RE =
  /\b(?:want me to|would you like me to|shall I|should I|if you'?d like,?\s+I can|I can also|next,?\s+we can)\s+([^.!?\n]{16,400})/gi;

const NON_BUILDABLE_GIT_OPS_RE =
  /^(?:(?:git\s+)?push\b|commit\s+(?:and\s+push|this|these|the\s+changes)\b|open\s+a\s+pr\b|create\s+a\s+(?:pr|pull\s+request)\b|deploy\s+(?:to\s+prod|to\s+staging|this|it|now)\b|publish\s+to\s+prod\b|restart\s+the\s+sidecar\b|delete\s+the\s+worktree\b)/i;

const NON_BUILDABLE_UI_ACTION_RE =
  /^(?:open\s+(?:the\s+)?(?:speculative\s+inbox|sidecar(?:\s+(?:ui|pane))?|side\s*pane|inbox\s+(?:ui|pane)|settings(?:\s+pane)?)\s*[.!?]*$|(?:click|press|tap)\s+(?:scan\s+now|build(?:\s+branch)?|adopt|discard|restore|sync\s+docs|refresh|the\s+button)\s*[.!?]*$|run\s+\/[a-z0-9:_-]+(?:\s+if\s+you\b[\s\S]*)?$)/i;

const NON_BUILDABLE_PHRASE_RE =
  /(?:\bswitch\s+on\b[\s\S]{0,140}\bunder\s+settings\b|^your\s+saved\s+config\b[\s\S]{0,180}\b(?:switch\s+on|under\s+settings|click\s+\*{0,2}scan\s+now\*{0,2})\b)/i;

const MARKDOWN_UI_LINK_RE = /\[[^\]]+\]\((?:sidecar|conversation|https?):\/\/[^)]+\)/gi;
const HAS_MARKDOWN_UI_LINK_RE = /\[[^\]]+\]\((?:sidecar|conversation|https?):\/\/[^)]+\)/i;

const EPHEMERAL_FILE_RE =
  /(?:^|\/)(?:\.ast-graph|\.cross-reviews|\.git|\.system_generated|node_modules|\.DS_Store)(?:\/|$)|^dist-release\//i;

const WORKTREE_SEGMENT_RE = /(?:^|\/)\.worktrees\/[^/]+\//;

const THIN_BOILERPLATE_NOTES_RE =
  /^(?:harvested from session [a-f0-9]+(?:\s+touching\b)?|backlog key:\s+\S+|marker at \S+:\d+|grounded in \S+\s+\([^)]+\))\.?$/i;

export function isEphemeralRepoFile(filePath) {
  return EPHEMERAL_FILE_RE.test(String(filePath || '').trim());
}

export function normalizeRepoFilePath(rawFile, repoPath = '') {
  let s = String(rawFile || '').trim();
  if (!s) return '';
  // Map linked worktree paths (<repo>/.worktrees/<slug>/rest or .worktrees/<slug>/rest) back to repo-relative paths
  if (WORKTREE_SEGMENT_RE.test(s)) {
    s = s.replace(/\/\.worktrees\/[^/]+\//, '/').replace(/^\.worktrees\/[^/]+\//, '');
  }
  const rawRepo = repoPath ? repoPath.replace(/\/+$/, '') : '';
  const normRepo = rawRepo ? rawRepo.replace(/\/\.worktrees\/[^/]+$/, '') : '';
  if (normRepo) {
    if (s.startsWith(normRepo + path.sep)) {
      s = path.relative(normRepo, s);
    } else {
      const realRepo = safeRealpath(normRepo).replace(/\/+$/, '');
      if (realRepo && s.startsWith(realRepo + path.sep)) {
        s = path.relative(realRepo, s);
      }
    }
  }
  if (!s || s.startsWith('/Users/') || s.startsWith('/home/') || s.startsWith('/private/') || s.startsWith('/tmp/')) {
    return '';
  }
  if (EPHEMERAL_FILE_RE.test(s)) return '';
  return s;
}

export function hasSubstantiveTechnicalNotes(notes) {
  const s = String(notes || '').replace(/\s+/g, ' ').trim();
  if (s.length < 12) return false;
  if (THIN_BOILERPLATE_NOTES_RE.test(s)) return false;
  if (/^harvested from session [a-f0-9]+ touching /i.test(s) && !/what'?s new:/i.test(s)) return false;
  return true;
}

export function isNonBuildableUiShortcut(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  if (isNonBuildableRawItem(trimmed)) return true;
  if (NON_BUILDABLE_UI_ACTION_RE.test(trimmed)) return true;
  if (NON_BUILDABLE_PHRASE_RE.test(trimmed)) return true;
  return false;
}

export function isNonBuildableGitAction(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  if (NON_BUILDABLE_GIT_OPS_RE.test(trimmed)) return true;
  if (NON_BUILDABLE_UI_ACTION_RE.test(trimmed)) return true;
  if (NON_BUILDABLE_PHRASE_RE.test(trimmed)) return true;
  return false;
}

export function isNonBuildableRawItem(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) return true;
  if (/^(?:sidecar|conversation|https?):\/\//i.test(raw)) return true;
  // Reject standalone markdown UI/deep links (e.g. "- [Open Speculative Inbox](sidecar://...)")
  // BEFORE cleanSnippet strips the scheme and leaves only the display label.
  if (HAS_MARKDOWN_UI_LINK_RE.test(raw)) {
    const withoutLinks = raw
      .replace(MARKDOWN_UI_LINK_RE, ' ')
      .replace(/[`*_~•\-–—:;,()[\]\s]+/g, ' ')
      .trim();
    if (withoutLinks.length < 14) return true;
  }
  if (NON_BUILDABLE_PHRASE_RE.test(raw)) return true;
  return false;
}

const NON_ACTION_START_RE =
  /^(?:\d+\s+(?:days?|hours?|mins?|minutes?|seconds?|weeks?|months?|years?|%|px|ms)\b|(?:or|and|but|if|then|than|of|in|on|at|for|with|is|are|was|were|that|this|it|its|as|so|because|while|when|where|from|about|into|rounds?\s+of|there(?:'s|\s+is|\s+are)?|note:|tip:)\b|(?:https?|sidecar|conversation):\/\/|[,;:)\]])/i;

const SLASH_ONLY_RE = /^\/[a-z0-9:_-]+(?:\s+[a-z0-9:_-]{1,20})?$/i;

const SELF_SESSION_RE =
  /^\s*(?:#\s*ROLE BANNER|\[speculative-dev:internal-llm\]|You are the \*\*INDEPENDENT OPPOSITE-FAMILY CONTEXT-ZERO VERIFIER\*\*|Speculative task:[\s\S]{0,400}Worktree path:)/i;

export function isSelfSessionText(text) {
  return SELF_SESSION_RE.test(String(text || ''));
}

const FILE_REF_RE = /(?:^|[\s(`'"])([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8})/g;

export const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,80}$/;

const TRIVIAL_SESSION_LABEL_RE =
  /^(?:\d+|y|yes|n|no|ok|okay|sure|thanks|thx|go|continue|proceed|done|lgtm|looks good|ship it)\.?$/i;

const SESSION_LABEL_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-[0-9A-Za-z_-]{16,}\b/g,
  /\bgh[pousr]_[0-9A-Za-z]{16,}\b/g,
  /\b(?:xox[baprs]-[0-9A-Za-z-]{10,}|Bearer\s+[0-9A-Za-z._-]{16,})\b/g,
  /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*)\s*[:=]\s*(['"]?)[^\s'"]{8,}\2/gi,
];

export function isFullConversationId(rawId) {
  const id = String(rawId || '').trim();
  return id.length >= 12 && SAFE_CONVERSATION_ID_RE.test(id);
}

export function sanitizeSessionLabel(rawText, maxLen = 1000) {
  if (!rawText) return '';
  let text = stripWrapperTags(rawText)
    .replace(/\[([^\]]+)\]\((?:sidecar|conversation|https?|file):\/\/[^)]+\)/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length < 6) return '';
  if (SLASH_ONLY_RE.test(text) || TRIVIAL_SESSION_LABEL_RE.test(text)) return '';
  for (const re of SESSION_LABEL_SECRET_PATTERNS) {
    text = text.replace(re, '[REDACTED]');
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (!(maxLen > 0) || text.length <= maxLen) return text;
  const cut = text.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const trimmed = lastSpace > Math.floor(maxLen * 0.55) ? cut.slice(0, lastSpace) : cut;
  return `${trimmed.trimEnd()}…`;
}

export function pickBetterSessionLabel(existingLabel, incomingLabel) {
  const a = String(existingLabel || '').trim();
  const b = String(incomingLabel || '').trim();
  if (!a) return b;
  if (!b) return a;
  const aTrunc = /(?:\.{3}|…)\s*$/.test(a);
  const bTrunc = /(?:\.{3}|…)\s*$/.test(b);
  if (aTrunc && !bTrunc) return b;
  if (!aTrunc && bTrunc) return a;
  return b.length > a.length ? b : a;
}

export function deriveTranscriptLabel(userTurns = []) {
  if (!Array.isArray(userTurns) || userTurns.length === 0) return '';
  for (const turn of userTurns) {
    const label = sanitizeSessionLabel(turn?.text || '');
    if (label) return label;
  }
  return '';
}

export function normalizeLinkedSessionEntry(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const id = raw.trim();
    if (!SAFE_CONVERSATION_ID_RE.test(id)) return null;
    return {
      id,
      shortId: id.slice(0, 8),
      hasFullId: isFullConversationId(id),
    };
  }
  if (typeof raw !== 'object') return null;
  const rawId = String(raw.id || raw.conversationId || raw.shortId || '').trim();
  if (!SAFE_CONVERSATION_ID_RE.test(rawId)) return null;
  const shortId = String(raw.shortId || rawId).trim().slice(0, 8);
  const label = sanitizeSessionLabel(raw.label || raw.summary || '');
  const observedAtRaw = String(raw.observedAt || raw.latestAt || '').trim();
  const observedAt =
    observedAtRaw && Number.isFinite(Date.parse(observedAtRaw)) ? observedAtRaw : '';
  const repoName = typeof raw.repoName === 'string' ? raw.repoName.trim().slice(0, 80) : '';
  return {
    id: rawId,
    shortId,
    hasFullId: isFullConversationId(rawId),
    ...(label ? { label } : {}),
    ...(observedAt ? { observedAt } : {}),
    ...(repoName ? { repoName } : {}),
  };
}

export function mergeLinkedSessions(...lists) {
  const entries = [];
  const mergeInto = (target, incoming) => {
    const preferIncomingId = !target.hasFullId && incoming.hasFullId;
    const id = preferIncomingId ? incoming.id : target.id;
    const shortId = preferIncomingId ? incoming.shortId : target.shortId;
    const hasFullId = target.hasFullId || incoming.hasFullId;
    const label = pickBetterSessionLabel(target.label, incoming.label);
    const repoName = target.repoName || incoming.repoName || '';
    let observedAt = target.observedAt || '';
    if (incoming.observedAt) {
      if (!observedAt || Date.parse(incoming.observedAt) > Date.parse(observedAt)) {
        observedAt = incoming.observedAt;
      }
    }
    return {
      id,
      shortId,
      hasFullId,
      ...(label ? { label } : {}),
      ...(observedAt ? { observedAt } : {}),
      ...(repoName ? { repoName } : {}),
    };
  };

  for (const list of lists) {
    const arr = Array.isArray(list) ? list : list ? [list] : [];
    for (const raw of arr) {
      const entry = normalizeLinkedSessionEntry(raw);
      if (!entry) continue;
      let matchIdx = entries.findIndex((e) => e.id === entry.id);
      if (matchIdx < 0) {
        if (!entry.hasFullId) {
          const prefixMatches = entries
            .map((e, idx) => ({ e, idx }))
            .filter(({ e }) => e.shortId === entry.shortId || e.id.startsWith(entry.id));
          if (prefixMatches.length === 1) {
            matchIdx = prefixMatches[0].idx;
          }
        } else {
          const shortMatchIdx = entries.findIndex(
            (e) => !e.hasFullId && (entry.shortId === e.shortId || entry.id.startsWith(e.id)),
          );
          if (shortMatchIdx >= 0) {
            matchIdx = shortMatchIdx;
          }
        }
      }
      if (matchIdx >= 0) {
        entries[matchIdx] = mergeInto(entries[matchIdx], entry);
      } else {
        entries.push(entry);
      }
    }
  }
  return entries.slice(0, 6);
}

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
  let startedAt = '';
  let latestAt = '';
  let stepSeq = 0;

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
    stepSeq += 1;
    if (step.created_at) {
      if (!startedAt || step.created_at < startedAt) startedAt = step.created_at;
      if (step.created_at > latestAt) latestAt = step.created_at;
    }
    if (typeof step.input_tokens === 'number') inputTokens += step.input_tokens;
    if (typeof step.output_tokens === 'number') outputTokens += step.output_tokens;

    if (step.type === 'USER_INPUT' || step.source === 'USER_EXPLICIT') {
      const cleaned = stripWrapperTags(step.content);
      if (cleaned) {
        userTurns.push({ text: cleaned, at: step.created_at || '', seq: stepSeq });
        collectPaths(cleaned, referencedFiles);
      }
    } else if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.content === 'string' && step.content.trim()) {
        assistantTurns.push({ text: step.content.trim(), at: step.created_at || '', seq: stepSeq });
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
              if (!EPHEMERAL_FILE_RE.test(cleaned)) referencedFiles.add(cleaned);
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
    sessionLabel: deriveTranscriptLabel(userTurns),
    userTurns,
    assistantTurns,
    referencedFiles: Array.from(referencedFiles).slice(0, 25),
    workspaceHints,
    repoHintCounts: Object.fromEntries(repoHintCounts),
    tokens: { input: inputTokens, output: outputTokens },
    startedAt,
    latestAt,
  };
}

const TRANSCRIPT_LABEL_CACHE = new Map();
const TRANSCRIPT_LABEL_CACHE_MAX = 256;

export function lookupTranscriptSessionLabel(conversationId, options = {}) {
  if (
    typeof conversationId !== 'string' ||
    !isFullConversationId(conversationId) ||
    !SAFE_CONVERSATION_ID_RE.test(conversationId)
  ) {
    return '';
  }
  const brainDirs = resolveBrainDirs(options);
  const useCache = options.useCache !== false;
  const cacheKey = `${brainDirs.join('\0')}|${conversationId}`;
  if (useCache && TRANSCRIPT_LABEL_CACHE.has(cacheKey)) {
    return TRANSCRIPT_LABEL_CACHE.get(cacheKey);
  }
  let label = '';
  for (const dir of brainDirs) {
    const transcriptPath = path.join(dir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(transcriptPath)) continue;
    try {
      const parsed = parseTranscriptFile(transcriptPath);
      label = parsed?.sessionLabel || '';
    } catch {
      label = '';
    }
    break;
  }
  if (useCache) {
    if (TRANSCRIPT_LABEL_CACHE.size >= TRANSCRIPT_LABEL_CACHE_MAX) {
      const oldestKey = TRANSCRIPT_LABEL_CACHE.keys().next().value;
      if (oldestKey !== undefined) TRANSCRIPT_LABEL_CACHE.delete(oldestKey);
    }
    TRANSCRIPT_LABEL_CACHE.set(cacheKey, label);
  }
  return label;
}

/**
 * Reads uncached token usage (`input_tokens + output_tokens`) for a single conversation's
 * transcript (including speculative builder sessions — does NOT skip `SELF_SESSION_RE`).
 * `cache_read_tokens` is returned as diagnostic metadata only and EXCLUDED from `totalTokens`
 * so prompt caching does not blow the user's daily token cap.
 */
export function readConversationTokenUsage(conversationId, options = {}) {
  const id = String(conversationId || '').trim();
  if (
    !id ||
    id.length > 160 ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('..') ||
    id.includes('\0') ||
    /\s/.test(id)
  ) {
    return null;
  }

  if (typeof options.readConversationTokens === 'function') {
    let custom;
    try {
      custom = options.readConversationTokens(id, options);
    } catch {
      return null;
    }
    if (!custom || typeof custom !== 'object') return null;
    const inputTokens = Math.max(0, Math.round(Number(custom.inputTokens ?? custom.input ?? 0) || 0));
    const outputTokens = Math.max(0, Math.round(Number(custom.outputTokens ?? custom.output ?? 0) || 0));
    const cacheReadTokens = Math.max(
      0,
      Math.round(Number(custom.cacheReadTokens ?? custom.cacheRead ?? 0) || 0),
    );
    const hasExplicitTotal =
      custom.totalTokens !== undefined &&
      custom.totalTokens !== null &&
      Number.isFinite(Number(custom.totalTokens));
    const totalTokens = hasExplicitTotal
      ? Math.max(0, Math.round(Number(custom.totalTokens)))
      : Math.round(inputTokens + outputTokens);
    return {
      conversationId: id,
      transcriptPath: typeof custom.transcriptPath === 'string' ? custom.transcriptPath : '',
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens,
      steps: Math.max(0, Math.round(Number(custom.steps ?? 0) || 0)),
    };
  }

  const brainDirs = resolveBrainDirs(options);
  let foundPath = '';
  for (const brainDir of brainDirs) {
    const logsDir = path.join(brainDir, id, '.system_generated', 'logs');
    const primary = path.join(logsDir, 'transcript.jsonl');
    if (fs.existsSync(primary)) {
      foundPath = primary;
      break;
    }
    const fallback = path.join(logsDir, 'transcript_full.jsonl');
    if (fs.existsSync(fallback)) {
      foundPath = fallback;
      break;
    }
  }
  if (!foundPath) return null;

  let raw;
  try {
    raw = fs.readFileSync(foundPath, 'utf8');
  } catch {
    return null;
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let steps = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line || !line.trim()) continue;
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      // Skip partial or malformed JSONL lines while a builder session is actively writing
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    steps += 1;
    if (typeof step.input_tokens === 'number' && Number.isFinite(step.input_tokens) && step.input_tokens > 0) {
      inputTokens += step.input_tokens;
    }
    if (typeof step.output_tokens === 'number' && Number.isFinite(step.output_tokens) && step.output_tokens > 0) {
      outputTokens += step.output_tokens;
    }
    if (
      typeof step.cache_read_tokens === 'number' &&
      Number.isFinite(step.cache_read_tokens) &&
      step.cache_read_tokens > 0
    ) {
      cacheReadTokens += step.cache_read_tokens;
    }
  }

  return {
    conversationId: id,
    transcriptPath: foundPath,
    inputTokens: Math.round(inputTokens),
    outputTokens: Math.round(outputTokens),
    cacheReadTokens: Math.round(cacheReadTokens),
    totalTokens: Math.round(inputTokens + outputTokens),
    steps,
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
    if (m[1] && !m[1].startsWith('http') && !EPHEMERAL_FILE_RE.test(m[1])) set.add(m[1]);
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
          const title = cleanTitle(text);
          if (isNonBuildableGitAction(title)) continue;
          let enclosing = '';
          for (let j = i - 1; j >= Math.max(0, i - 12); j -= 1) {
            const fnMatch = lines[j].match(
              /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|def|fn|func)\s+([a-zA-Z0-9_]+)/,
            );
            if (fnMatch) {
              enclosing = fnMatch[1];
              break;
            }
          }
          todoCandidates.push({
            title,
            category: m[1] === 'FIXME' ? 'bugfix' : 'todo_marker',
            sourceKind: 'repo_todo',
            repoPath,
            repoName,
            files: [rel],
            impactSummary: `Resolves an open ${m[1]} marker left inside recently changed ${repoName} code while the surrounding context is still fresh. Addressing it in a small isolated branch keeps known edge cases from turning into hidden bugs later.`,
            technicalNotes: `What's new: resolve open ${m[1]} at ${rel}:${i + 1}${enclosing ? ` (in ${enclosing})` : ''}: ${cleanSnippet(text).slice(0, 180)}.${testHint ? ` Verify with ${testHint}.` : ''}`,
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

export function detectTestCommands(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) return [];
  const commands = [];
  if (fs.existsSync(path.join(repoPath, 'pyproject.toml')) || fs.existsSync(path.join(repoPath, 'pytest.ini'))) {
    commands.push('uv run pytest -q');
  }
  if (fs.existsSync(path.join(repoPath, 'package.json'))) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'));
      if (pkg?.scripts?.test && !String(pkg.scripts.test).includes('no test specified')) {
        commands.push('npm test');
      }
    } catch {
      // ignore
    }
  }
  if (fs.existsSync(path.join(repoPath, 'go.mod'))) commands.push('go test ./...');
  if (fs.existsSync(path.join(repoPath, 'Cargo.toml'))) commands.push('cargo test');
  return commands;
}

export function detectTestCommand(repoPath) {
  return detectTestCommands(repoPath)[0] || '';
}

function runGitLines(cwd, args) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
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
  if (isNonBuildableGitAction(trimmed)) return false;
  if (/^\s*[{[\]]/.test(trimmed)) return false;
  return true;
}

function extractInlineRelFiles(rawText, repoPath) {
  const found = new Set();
  collectPaths(String(rawText || ''), found);
  return relativeFiles(Array.from(found), repoPath);
}

function buildHarvestedTechnicalNotes({
  title,
  rawDetail,
  sourceKind,
  shortId,
  inlineFiles,
  sessionFiles,
  testHint,
  branchName,
}) {
  const cleanedDetail = cleanSnippet(rawDetail || '').slice(0, 320);
  const hasExtraDetail =
    cleanedDetail && normalizeKey(cleanedDetail) !== normalizeKey(title) && cleanedDetail.length > title.length;
  const originDesc =
    sourceKind === 'assistant_next_step'
      ? `unexecuted next step from session ${shortId}`
      : sourceKind === 'assistant_offer'
        ? `unbuilt closing offer from session ${shortId}`
        : `deferred follow-up from session ${shortId}`;
  const whatsNewCore = hasExtraDetail ? cleanedDetail : title;
  const parts = [
    `What's new: ${whatsNewCore} (${originDesc}${branchName ? ` on ${branchName}` : ''}).`,
  ];
  if (inlineFiles.length > 0) {
    parts.push(`Target files: ${inlineFiles.slice(0, 4).join(', ')}.`);
  } else if (sessionFiles.length > 0) {
    parts.push(`Related session files: ${sessionFiles.slice(0, 3).join(', ')}.`);
  }
  if (testHint) {
    parts.push(`Verify with ${testHint}.`);
  }
  return parts.join(' ').slice(0, 560);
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

  const pushCandidate = (rawTitle, category, sourceKind, evidence, rawDetail = '', turnMeta = {}) => {
    if (isNonBuildableRawItem(rawTitle) || (rawDetail && isNonBuildableRawItem(rawDetail))) return false;
    const title = cleanTitle(rawTitle);
    if (!isActionableTitle(title)) return false;
    const key = normalizeKey(title);
    if (!key || seenKeys.has(key)) return false;
    seenKeys.add(key);
    const shortId = parsed.conversationId.slice(0, 8);
    const inlineFiles = extractInlineRelFiles(rawDetail || rawTitle, repoPath);
    const sessionFiles = relativeFiles(parsed.referencedFiles, repoPath);
    const mergedFiles = Array.from(new Set([...inlineFiles, ...sessionFiles])).slice(0, 8);
    const impactSummary =
      sourceKind === 'assistant_offer' || sourceKind === 'assistant_next_step'
        ? `Follows through on an open next step left at the end of your recent ${repoName} session so the work does not slip through the cracks. Building and testing it in an isolated branch lets you review a ready diff without manually re-establishing context.`
        : `Turns a deferred follow-up you mentioned during your ${repoName} session into a scoped, testable branch. Capturing it now prevents small reliability or cleanup work from piling up across future sessions.`;
    const sessionMeta = {
      id: parsed.conversationId,
      shortId,
      ...(parsed.sessionLabel ? { label: parsed.sessionLabel } : {}),
      ...(parsed.latestAt ? { observedAt: parsed.latestAt } : {}),
      ...(repoName ? { repoName } : {}),
    };
    results.push(
      makeCandidate({
        title,
        category,
        sourceKind,
        conversationId: parsed.conversationId,
        linkedSessionIds: [shortId],
        linkedSessions: [sessionMeta],
        repoPath,
        repoName,
        files: mergedFiles,
        impactSummary,
        technicalNotes: buildHarvestedTechnicalNotes({
          title,
          rawDetail: rawDetail || rawTitle,
          sourceKind,
          shortId,
          inlineFiles,
          sessionFiles,
          testHint: repoContext.testHint || '',
          branchName: repoContext.currentBranch || repoContext.defaultBranch || '',
        }),
        evidence,
        testHint: repoContext.testHint || '',
        recentCommits: repoContext.recentCommits || [],
        ...turnMeta,
      }),
    );
    return true;
  };

  // Check the final assistant response (and preceding one only if the final reply was brief)
  // for explicit follow-up lists or closing offers left unexecuted at the end of a session.
  const totalUserTurns = parsed.userTurns.length;
  const lastUserSeq = Number(parsed.userTurns[totalUserTurns - 1]?.seq || 0);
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
    const turnSeq = Number(turn.seq || 0);
    // Only mark an assistant next-step/offer superseded when a newer USER_INPUT
    // actually occurred AFTER that assistant reply (multiple PLANNER_RESPONSE steps
    // within a single user turn are part of the same turn, not a continuation).
    const assistantSuperseded = turnSeq > 0 && lastUserSeq > turnSeq;
    const assistantTurnMeta = {
      sourceTranscriptUserTurns: totalUserTurns,
      ...(assistantSuperseded ? { sourceTurnSuperseded: true } : {}),
    };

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
        if (isNonBuildableRawItem(b)) continue;
        const added = pushCandidate(
          b,
          'next_step',
          'assistant_next_step',
          `Open next step from session ${parsed.conversationId.slice(0, 8)}: "${cleanSnippet(b)}"`,
          b,
          assistantTurnMeta,
        );
        if (added) addedFromList += 1;
      }
    }

    if (results.length < 3) {
      const tail = text.slice(-700);
      ASSISTANT_OFFER_RE.lastIndex = 0;
      let offerMatch;
      while ((offerMatch = ASSISTANT_OFFER_RE.exec(tail)) !== null) {
        if (isNonBuildableRawItem(offerMatch[1])) continue;
        const offer = cleanSnippet(offerMatch[1]).replace(/\s+(?:right now|now|next)\??$/i, '').replace(/\?+$/, '');
        if (offer.length < 16 || isNonBuildableGitAction(offer)) continue;
        pushCandidate(
          offer,
          'next_step',
          'assistant_offer',
          `Assistant closing offer (${parsed.conversationId.slice(0, 8)}): "${cleanSnippet(offerMatch[0])}"`,
          offerMatch[1],
          assistantTurnMeta,
        );
        if (results.length >= 3) break;
      }
    }
  }

  // Inspect user turns (newest first) for explicit deferred work / follow-up requests
  const minUserIdx = Math.max(0, totalUserTurns - 6);
  for (let idx = totalUserTurns - 1; idx >= minUserIdx; idx -= 1) {
    if (results.length >= 4) break;
    const turn = parsed.userTurns[idx];
    const text = String(turn.text || '').trim();
    if (!text || text.length < 18 || SLASH_ONLY_RE.test(text)) continue;
    const userTurnMeta = {
      sourceTurnNumber: idx + 1,
      sourceTranscriptUserTurns: totalUserTurns,
      ...(idx < totalUserTurns - 1 ? { sourceTurnSuperseded: true } : {}),
    };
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
            cleanedSeg,
            userTurnMeta,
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

export function normalizeBranchContext(branch) {
  return String(branch || '').trim().replace(/^refs\/heads\//, '');
}

/**
 * Lists all live local git branches (`refs/heads/*`) for a repository.
 * Returns `null` when missing, not a git repo, or unborn so callers fail safe.
 */
export function listLiveGitBranches(repoPath) {
  if (!repoPath || !fs.existsSync(repoPath)) return null;
  const res = spawnSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (res.error || res.status !== 0) return null;
  const branches = new Set(String(res.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  return branches.size > 0 ? branches : null;
}

/**
 * Cross-checks `proposed` items with `branchContext` against live git branches
 * and returns stale-archive entries for deleted/merged branches.
 */
export function collectMissingBranchStaleEntries(proposals = [], options = {}) {
  if (!Array.isArray(proposals) || proposals.length === 0) return [];
  const provided = options.liveBranchesByRepo;
  const cache = provided instanceof Map ? provided : new Map();
  const getBranches = (repoPath) => {
    const key = path.resolve(repoPath);
    if (cache.has(key)) return cache.get(key);
    const raw = provided && !(provided instanceof Map) ? provided[repoPath] ?? provided[key] : undefined;
    const set =
      raw instanceof Set ? raw
        : Array.isArray(raw) ? new Set(raw.map(normalizeBranchContext).filter(Boolean))
          : raw === null ? null : listLiveGitBranches(repoPath);
    cache.set(key, set);
    return set;
  };
  const staleEntries = [];
  for (const p of proposals) {
    if (!p || p.status !== 'proposed' || !p.branchContext || !p.repoPath) continue;
    const branchName = normalizeBranchContext(p.branchContext);
    const live = branchName ? getBranches(p.repoPath) : null;
    if (live && !live.has(branchName)) {
      staleEntries.push({
        proposalId: p.id,
        branchContext: branchName,
        repoPath: p.repoPath,
        reason: `Target branch "${branchName}" was merged or deleted since this proposal was created.`,
        clearBranch: true,
        forceBranchGone: true,
      });
    }
  }
  return staleEntries;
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
  const liveBranchesByRepo =
    options.liveBranchesByRepo instanceof Map ? options.liveBranchesByRepo : new Map();
  const getLiveBranches = (rp) => {
    if (!rp) return null;
    const resolved = path.resolve(rp);
    if (!liveBranchesByRepo.has(resolved)) {
      liveBranchesByRepo.set(resolved, listLiveGitBranches(rp));
    }
    return liveBranchesByRepo.get(resolved);
  };

  const candidates = [];
  const seenByFingerprint = new Map();
  const addUnique = (c) => {
    if (
      !c ||
      excludeFingerprints.has(c.fingerprint) ||
      (excludeFingerprints.size > 0 &&
        computeLegacyTruncatedFingerprints(c.repoPath, c.title).some((fp) =>
          excludeFingerprints.has(fp),
        ))
    ) {
      return;
    }
    const existing = seenByFingerprint.get(c.fingerprint);
    if (existing) {
      const mergedSessions = mergeLinkedSessions(
        existing.linkedSessions || [],
        existing.linkedSessionIds || [],
        existing.conversationId ? [existing.conversationId] : [],
        c.linkedSessions || [],
        c.linkedSessionIds || [],
        c.conversationId ? [c.conversationId] : [],
      );
      if (mergedSessions.length > 0) {
        existing.linkedSessions = mergedSessions;
        existing.linkedSessionIds = Array.from(new Set(mergedSessions.map((s) => s.shortId))).slice(0, 6);
        const primary = mergedSessions.find((s) => s.hasFullId) || mergedSessions[0];
        if (primary) existing.conversationId = primary.id;
      }
      return;
    }
    if (c.branchContext && c.repoPath) {
      const live = getLiveBranches(c.repoPath);
      if (live && !live.has(normalizeBranchContext(c.branchContext))) {
        delete c.branchContext;
      }
    }
    seenByFingerprint.set(c.fingerprint, c);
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

  if (Array.isArray(options.proposals) && options.proposals.length > 0) {
    const staleBranchEntries = collectMissingBranchStaleEntries(options.proposals, {
      liveBranchesByRepo,
    });
    if (Array.isArray(options.staleBranchEntriesOut)) {
      options.staleBranchEntriesOut.push(...staleBranchEntries);
    }
    if (typeof options.onStaleBranchProposals === 'function' && staleBranchEntries.length > 0) {
      options.onStaleBranchProposals(staleBranchEntries);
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
      label: parsed.sessionLabel || '',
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

export function computeLegacyTruncatedFingerprints(repoPath, title) {
  const str = String(title || '');
  if (str.length <= 84) return [];
  const prefix = repoPath || '';
  const hashTitle = (legacyTitle) =>
    crypto
      .createHash('sha1')
      .update(`${prefix}|${normalizeKey(legacyTitle)}`)
      .digest('hex')
      .slice(0, 14);
  const charLegacy = `${str.slice(0, 81).trimEnd()}...`;
  const slice = str.slice(0, 81);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > 84 * 0.6 ? slice.slice(0, lastSpace) : slice;
  const wordLegacy = `${cut.replace(/[,;:\s]+$/, '')}...`;
  return Array.from(new Set([hashTitle(charLegacy), hashTitle(wordLegacy)]));
}

export function isLegacyTruncatedFingerprintMatch(existing, candidateTitle) {
  const existingTitle = String(existing?.title || '');
  if (/(?:\.{3}|…)\s*$/.test(existingTitle)) return true;
  const normExisting = normalizeKey(existingTitle);
  return Boolean(normExisting && normExisting === normalizeKey(candidateTitle));
}

export function makeCandidate(input) {
  const slug = slugify(input.title);
  const fingerprint = crypto
    .createHash('sha1')
    .update(`${input.repoPath || ''}|${normalizeKey(input.title)}`)
    .digest('hex')
    .slice(0, 14);
  const ideaSize = normalizeIdeaSize(input.ideaSize);
  const challengeNote =
    typeof input.challengeNote === 'string'
      ? input.challengeNote.replace(/\s+/g, ' ').trim().slice(0, 260)
      : '';
  const mergedSessions = mergeLinkedSessions(
    input.linkedSessions || [],
    input.linkedSessionIds || [],
    input.conversationId ? [input.conversationId] : [],
  );
  const resolvedConversationId =
    mergedSessions.length > 0
      ? (mergedSessions.find((s) => s.hasFullId) || mergedSessions[0]).id
      : input.conversationId || '';
  const resolvedLinkedSessionIds =
    mergedSessions.length > 0
      ? Array.from(new Set(mergedSessions.map((s) => s.shortId))).slice(0, 6)
      : [];
  return {
    id: `spec_${fingerprint.slice(0, 8)}`,
    slug,
    fingerprint,
    title: input.title,
    category: input.category || 'follow_up',
    sourceKind: input.sourceKind || 'conversation',
    conversationId: resolvedConversationId,
    ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
    repoPath: input.repoPath || '',
    repoName: input.repoName || (input.repoPath ? path.basename(input.repoPath) : ''),
    files: Array.isArray(input.files)
      ? Array.from(
          new Set(
            input.files
              .map((f) => normalizeRepoFilePath(f, input.repoPath || ''))
              .filter(Boolean),
          ),
        ).slice(0, 8)
      : [],
    evidence: input.evidence || '',
    testHint: input.testHint || '',
    recentCommits: Array.isArray(input.recentCommits) ? input.recentCommits.slice(0, 5) : [],
    ...(input.angle ? { angle: input.angle } : {}),
    ...(ideaSize ? { ideaSize } : {}),
    ...(challengeNote ? { challengeNote } : {}),
    ...(input.impactSummary ? { impactSummary: input.impactSummary } : {}),
    ...(input.technicalNotes ? { technicalNotes: input.technicalNotes } : {}),
    ...(input.rationale ? { rationale: input.rationale } : {}),
    ...(input.implementationSketch ? { implementationSketch: input.implementationSketch } : {}),
    ...(normalizeTaskSpec(input.taskSpec) ? { taskSpec: normalizeTaskSpec(input.taskSpec) } : {}),
    ...(normalizeSpecRelPath(input.specPath || input.taskSpec?.specPath)
      ? { specPath: normalizeSpecRelPath(input.specPath || input.taskSpec?.specPath) }
      : {}),
    ...(resolvedLinkedSessionIds.length > 0 ? { linkedSessionIds: resolvedLinkedSessionIds } : {}),
    ...(Array.isArray(input.linkedConversationIds) && input.linkedConversationIds.length > 0
      ? { linkedConversationIds: input.linkedConversationIds.slice(0, 6) }
      : mergedSessions.some((s) => s.hasFullId)
        ? { linkedConversationIds: mergedSessions.filter((s) => s.hasFullId).map((s) => s.id).slice(0, 6) }
        : {}),
    ...(mergedSessions.length > 0 ? { linkedSessions: mergedSessions } : {}),
    ...(Number.isFinite(Number(input.sourceThreadTurnSeq)) && Number(input.sourceThreadTurnSeq) > 0
      ? { sourceThreadTurnSeq: Math.round(Number(input.sourceThreadTurnSeq)) }
      : {}),
    ...(input.sourceThreadEvaluatedAt ? { sourceThreadEvaluatedAt: input.sourceThreadEvaluatedAt } : {}),
    ...(Number.isFinite(Number(input.sourceThreadMtimeMs)) && Number(input.sourceThreadMtimeMs) > 0
      ? { sourceThreadMtimeMs: Number(input.sourceThreadMtimeMs) }
      : {}),
    ...(input.sourceThreadCursors && typeof input.sourceThreadCursors === 'object'
      ? { sourceThreadCursors: input.sourceThreadCursors }
      : {}),
    ...(Number.isFinite(Number(input.sourceTurnNumber)) && Number(input.sourceTurnNumber) > 0
      ? { sourceTurnNumber: Math.round(Number(input.sourceTurnNumber)) }
      : {}),
    ...(Number.isFinite(Number(input.sourceTranscriptUserTurns)) && Number(input.sourceTranscriptUserTurns) > 0
      ? { sourceTranscriptUserTurns: Math.round(Number(input.sourceTranscriptUserTurns)) }
      : {}),
    ...(input.sourceTurnSuperseded === true ? { sourceTurnSuperseded: true } : {}),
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
    ...(input.astBlastRadius && typeof input.astBlastRadius === 'object'
      ? { astBlastRadius: input.astBlastRadius }
      : {}),
    ...(input.targetedTestCommand ? { targetedTestCommand: input.targetedTestCommand } : {}),
    ...(Array.isArray(input.astSymbols) && input.astSymbols.length > 0
      ? { astSymbols: input.astSymbols.slice(0, 6) }
      : {}),
    ...(input.projectLawsDigest ? { projectLawsDigest: input.projectLawsDigest } : {}),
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
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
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
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        }).trim();
      } catch {
        currentBranch = '';
      }
      let hasPlanningDocs = false;
      for (const rel of [
        '.speculative/backlog.json',
        'docs/STATUS.md',
        'ROADMAP.md',
        'HANDOFF.md',
        'docs/ROADMAP.md',
        'docs/SWARM_PLAN.md',
        'TODO.md',
        'TASKS.md',
        'BACKLOG.md',
        'docs/BACKLOG.md',
        'docs/planning',
        'docs/cards',
        'docs/design',
        'docs/gameplay_design.md',
      ]) {
        if (fs.existsSync(path.join(primary, rel))) {
          hasPlanningDocs = true;
          break;
        }
      }
      const hasAstGraph = fs.existsSync(path.join(primary, '.ast-graph', 'ast.db'));
      discovered.push({
        repoPath: primary,
        repoName,
        currentBranch,
        lastCommitAt: lastCommitTs > 0 ? new Date(lastCommitTs).toISOString() : null,
        lastCommitMs: lastCommitTs,
        hasPlanningDocs,
        hasAstGraph,
        registered: registeredSet.has(primary),
        ignored: ignoreSet.has(repoName.toLowerCase()),
      });
    }
  }

  return discovered
    .sort((a, b) => b.lastCommitMs - a.lastCommitMs || a.repoName.localeCompare(b.repoName))
    .slice(0, maxRepos);
}

const PRIORITY_ROADMAP_FILES = new Set([
  'docs/FEATURES.md',
  'FEATURES.md',
  'docs/STATUS.md',
  'STATUS.md',
  'ROADMAP.md',
  'docs/ROADMAP.md',
  'HANDOFF.md',
  'docs/HANDOFF.md',
  'BACKLOG.md',
  'docs/BACKLOG.md',
  'TASKS.md',
  'TODO.md',
  'PLAN.md',
  'NEXT.md',
  'docs/SWARM_PLAN.md',
  'docs/PLAN.md',
  'docs/TODO.md',
]);

const PROJECT_LAW_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'DESIGN.md',
  'RATERS.md',
  'docs/RATERS.md',
  'docs/UI_DESIGN_SYSTEM.md',
];

const PROJECT_LAW_SET = new Set(PROJECT_LAW_FILES.map((f) => f.toLowerCase()));

const DOC_SIGNAL_KEYWORD_RE =
  /(?:roadmap|plan|gap|parity|handoff|status|spike|track|critique|audit|checklist|backlog|todo|task|spec|design|rfc|validation|cleanup|brief|next|entitlement|gameplay|swarm|cards?|features?)/i;

const DOC_CONTENT_SIGNAL_RE =
  /(?:^\s*[-*]\s*\[\s\]\s+|(?:^|\n)#{1,4}\s+[^\n]*(?:next|queued|remaining|unscheduled|gap|blocked|todo|follow[- ]?up|roadmap|parity|open issues?))/im;

const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.worktrees',
  '.cross-reviews',
  '.ast-graph',
  '.intent-graph',
  '.pytest_cache',
  'node_modules',
  'dist',
  'dist-release',
  'build',
  'target',
  'coverage',
  'archive',
  'history',
  'drafts',
  'vendor',
  'content',
]);

function makeSafeRepoContainmentCheck(primary) {
  let repoRealPath = primary;
  try {
    repoRealPath = fs.realpathSync(primary);
  } catch {
    repoRealPath = primary;
  }
  return (absPath) => {
    try {
      fs.lstatSync(absPath);
      const real = fs.realpathSync(absPath);
      return real.startsWith(repoRealPath + path.sep);
    } catch {
      return false;
    }
  };
}

function extractOpenChecklistsFromText(text, relPath, maxPerFile = 6) {
  const out = [];
  const lines = String(text || '').split('\n');
  let inFence = false;
  let currentSection = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      currentSection = cleanSnippet(headingMatch[2]).slice(0, 90);
      continue;
    }
    const m = line.match(/^\s*[-*]\s*\[\s\]\s+(.+)$/);
    if (!m) continue;
    const itemText = cleanSnippet(m[1]).slice(0, 180);
    if (itemText.length < 5) continue;
    out.push({
      relPath,
      line: i + 1,
      text: itemText,
      ...(currentSection ? { section: currentSection } : {}),
    });
    if (out.length >= maxPerFile) break;
  }
  return out;
}

/**
 * Extracts an open-work-first excerpt from a large markdown planning/backlog doc
 * so completed `[x]` sections at the top of long files (e.g. 39 KB `docs/BACKLOG.md`)
 * never crowd out open `- [ ]` items in the middle of the file.
 */
export function extractOpenBacklogExcerpt(raw, limit = 4000) {
  const text = String(raw || '').replace(/\r\n/g, '\n').trim();
  if (!text || text.length <= limit) return text;

  const lines = text.split('\n');
  let inFence = false;
  let hasOpenCheckbox = false;
  let hasClosedCheckbox = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^\s*[-*]\s*\[\s\]\s+/.test(line)) hasOpenCheckbox = true;
    else if (/^\s*[-*]\s*\[[xX]\]\s+/.test(line)) hasClosedCheckbox = true;
    if (hasOpenCheckbox && hasClosedCheckbox) break;
  }

  if (!hasOpenCheckbox) {
    const headLen = Math.floor(limit * 0.72);
    const tailLen = Math.max(200, limit - headLen - 28);
    return `${text.slice(0, headLen).trimEnd()}\n\n... [middle omitted] ...\n\n${text.slice(-tailLen).trimStart()}`;
  }

  // Keep a concise header/intro before the first checkbox or heading section
  const introBudget = Math.min(480, Math.floor(limit * 0.16));
  const introLines = [];
  let introChars = 0;
  for (const line of lines) {
    if (/^\s*[-*]\s*\[[ xX]\]\s+/.test(line)) break;
    if (introChars + line.length + 1 > introBudget && introLines.length > 0) break;
    introLines.push(line);
    introChars += line.length + 1;
  }

  // Walk the document collecting all open `- [ ]` items grouped under their parent headings,
  // skipping completed `- [x]` items so every open track stays visible.
  const openParts = [];
  const headingStack = new Map(); // level -> heading line
  let emittedHeadingSig = '';
  let activeOpenIndent = -1;
  let subLinesForOpen = 0;
  inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      headingStack.set(level, line.trim());
      for (const k of Array.from(headingStack.keys())) {
        if (k > level) headingStack.delete(k);
      }
      activeOpenIndent = -1;
      subLinesForOpen = 0;
      continue;
    }
    const openMatch = line.match(/^(\s*)[-*]\s*\[\s\]\s+(.+)$/);
    if (openMatch) {
      const headings = Array.from(headingStack.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, h]) => h);
      const sig = headings.join('\n');
      if (sig && sig !== emittedHeadingSig) {
        openParts.push('', ...headings);
        emittedHeadingSig = sig;
      }
      openParts.push(line.trimEnd().slice(0, 320));
      activeOpenIndent = openMatch[1].length;
      subLinesForOpen = 0;
      continue;
    }
    if (/^\s*[-*]\s*\[[xX]\]\s+/.test(line)) {
      activeOpenIndent = -1;
      subLinesForOpen = 0;
      continue;
    }
    if (activeOpenIndent >= 0 && subLinesForOpen < 2) {
      const indentMatch = line.match(/^(\s+)(\S.*)$/);
      if (indentMatch && indentMatch[1].length > activeOpenIndent) {
        openParts.push(line.trimEnd().slice(0, 240));
        subLinesForOpen += 1;
      } else if (line.trim()) {
        activeOpenIndent = -1;
        subLinesForOpen = 0;
      }
    }
  }

  const introBlock = introLines.join('\n').trim();
  const openBlock = openParts.join('\n').trim();
  if (!openBlock) {
    const headLen = Math.floor(limit * 0.72);
    const tailLen = Math.max(200, limit - headLen - 28);
    return `${text.slice(0, headLen).trimEnd()}\n\n... [middle omitted] ...\n\n${text.slice(-tailLen).trimStart()}`;
  }
  const combined = introBlock
    ? `${introBlock}\n\n[Open backlog items extracted; completed [x] items omitted]\n${openBlock}`
    : `[Open backlog items extracted; completed [x] items omitted]\n${openBlock}`;
  if (combined.length <= limit) return combined;
  return `${combined.slice(0, Math.max(200, limit - 24)).trimEnd()}\n... [open items capped]`;
}

/**
 * Smartly discovers high-signal roadmap, status, handoff, gap-analysis, spike,
 * design, and open-checklist docs across root + `docs/**` (up to depth 3) +
 * `artifacts/**` (reports), plus optional `.speculative/backlog.json`, within a
 * strict byte budget and symlink containment guard.
 */
export function collectRepoRoadmapDocs(repoPath, options = {}) {
  const primary = repoPath ? resolvePrimaryRepoRoot(findGitRootFast(repoPath) || repoPath) : '';
  const repoName = primary ? path.basename(primary) : '';
  const maxFiles = Math.max(1, Math.min(12, Number(options.maxFiles ?? 10)));
  const maxTotalChars = Math.max(2000, Math.min(36000, Number(options.maxTotalChars ?? 16000)));
  const maxCharsPerFile = Math.max(1000, Math.min(10000, Number(options.maxCharsPerFile ?? 4000)));
  const maxOpenChecklists = Math.max(8, Math.min(80, Number(options.maxOpenChecklists ?? 40)));
  const smartDocs = options.smartDocs !== false;

  if (!primary || !fs.existsSync(primary)) {
    return {
      repoPath: primary,
      repoName,
      files: [],
      checklistFiles: [],
      manifestItems: [],
      openChecklists: [],
      docHash: '',
      totalChars: 0,
    };
  }

  const isInsideRepoSafe = makeSafeRepoContainmentCheck(primary);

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

  // 2. Discover candidate markdown docs safely across root + docs/** (depth <= 3) + artifacts/** (depth <= 2)
  const discovered = [];
  const seenRel = new Set();
  const nowMs = Date.now();
  const fourteenDaysMs = 14 * 24 * 3600 * 1000;

  const considerFile = (relPath, absPath) => {
    const normRel = relPath.replace(/\\/g, '/');
    if (seenRel.has(normRel)) return;
    if (PROJECT_LAW_SET.has(normRel.toLowerCase())) return;
    if (!isInsideRepoSafe(absPath)) return;
    let st;
    try {
      st = fs.statSync(absPath);
      if (!st.isFile() || st.size === 0 || st.size > 512 * 1024) return;
    } catch {
      return;
    }
    const baseName = path.basename(normRel);
    const isPriorityExact = PRIORITY_ROADMAP_FILES.has(normRel);
    const isLegacyPlanningDir = /^docs\/(?:planning|cards)\/[^/]+\.md$/i.test(normRel);
    const matchesKeyword = DOC_SIGNAL_KEYWORD_RE.test(normRel);
    const isReadme = baseName.toLowerCase() === 'readme.md';
    if (!smartDocs && !isPriorityExact && !isLegacyPlanningDir) {
      return;
    }
    let raw = '';
    try {
      raw = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n').trim();
    } catch {
      return;
    }
    if (!raw) return;
    const isBacklogOrRoadmap = isPriorityExact || /(?:backlog|roadmap|features?)/i.test(normRel);
    const checklists = extractOpenChecklistsFromText(raw, normRel, isBacklogOrRoadmap ? 24 : 8);
    const hasContentSignal = DOC_CONTENT_SIGNAL_RE.test(raw);
    if (!isPriorityExact && !isLegacyPlanningDir && !matchesKeyword && checklists.length === 0 && !hasContentSignal) {
      return;
    }
    let score = 0;
    if (isPriorityExact) score += 100;
    if (normRel.toLowerCase().includes('backlog')) score += 55;
    if (normRel.toLowerCase().includes('features')) score += 45;
    if (normRel.toLowerCase().includes('status') || normRel.toLowerCase().includes('roadmap')) score += 45;
    if (normRel.toLowerCase().includes('handoff') || normRel.toLowerCase().includes('gap') || normRel.toLowerCase().includes('parity')) score += 40;
    if (matchesKeyword) score += 25;
    if (checklists.length > 0) score += 20 + Math.min(20, checklists.length * 3);
    if (hasContentSignal) score += 12;
    if (isReadme) score -= 35;
    if (nowMs - st.mtimeMs <= fourteenDaysMs) score += 15;
    seenRel.add(normRel);
    discovered.push({
      relPath: normRel,
      mtimeMs: st.mtimeMs,
      score,
      raw,
      checklists,
    });
  };

  // Root-level markdown files
  try {
    for (const entry of fs.readdirSync(primary, { withFileTypes: true })) {
      if (!entry.name.toLowerCase().endsWith('.md')) continue;
      considerFile(entry.name, path.join(primary, entry.name));
    }
  } catch {
    // ignore
  }

  // Recursive bounded walk of `docs/` (depth <= 3) and `artifacts/` (depth <= 2)
  const walkDocs = (relDir, maxDepth, depth = 0) => {
    if (depth > maxDepth) return;
    const absDir = path.join(primary, relDir);
    if (!fs.existsSync(absDir) || !isInsideRepoSafe(absDir)) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const childRel = `${relDir}/${entry.name}`;
      const childAbs = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
        walkDocs(childRel, maxDepth, depth + 1);
      } else if (entry.name.toLowerCase().endsWith('.md')) {
        considerFile(childRel, childAbs);
      }
    }
  };
  walkDocs('docs', 3);
  if (smartDocs) walkDocs('artifacts', 2);

  discovered.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));

  const files = [];
  const checklistFiles = discovered
    .filter((entry) => Array.isArray(entry.checklists) && entry.checklists.length > 0)
    .slice(0, 40)
    .map((entry) => entry.relPath);
  const openChecklists = [];
  const hashParts = manifestHashPart ? [manifestHashPart] : [];
  let totalChars = 0;

  for (const entry of discovered) {
    for (const chk of entry.checklists) {
      if (openChecklists.length < maxOpenChecklists) openChecklists.push(chk);
    }
  }

  for (const entry of discovered.slice(0, maxFiles)) {
    if (totalChars >= maxTotalChars) break;
    const budgetLeft = maxTotalChars - totalChars;
    const isPrimaryBacklog =
      entry.relPath.toLowerCase().includes('backlog') || entry.relPath.toLowerCase().includes('features');
    const perFileCap = isPrimaryBacklog
      ? Math.min(Math.max(maxCharsPerFile, 6000), maxTotalChars)
      : maxCharsPerFile;
    const limit = Math.min(perFileCap, budgetLeft);
    const excerpt =
      entry.raw.length > limit
        ? extractOpenBacklogExcerpt(entry.raw, limit)
        : entry.raw;
    totalChars += excerpt.length;
    const contentDigest = crypto.createHash('sha1').update(entry.raw).digest('hex').slice(0, 12);
    hashParts.push(`${entry.relPath}:${contentDigest}`);
    files.push({
      relPath: entry.relPath,
      mtimeMs: entry.mtimeMs,
      score: entry.score,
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
    checklistFiles,
    manifestItems,
    openChecklists,
    docHash,
    totalChars,
  };
}

/**
 * Extracts a compact Project Laws & Rater Constraints digest from `AGENTS.md`,
 * `DESIGN.md`, `RATERS.md`, and `docs/UI_DESIGN_SYSTEM.md` (symlink-safe, strictly bounded).
 */
export function collectRepoProjectLaws(repoPath, options = {}) {
  const primary = repoPath ? resolvePrimaryRepoRoot(findGitRootFast(repoPath) || repoPath) : '';
  if (!primary || !fs.existsSync(primary)) {
    return { files: [], digest: '', lawsHash: '' };
  }
  const maxTotalChars = Math.max(600, Math.min(6000, Number(options.maxTotalChars ?? 2600)));
  const isInsideRepoSafe = makeSafeRepoContainmentCheck(primary);
  const files = [];
  const chunks = [];
  const hashParts = [];
  let usedChars = 0;

  for (const rel of PROJECT_LAW_FILES) {
    if (usedChars >= maxTotalChars) break;
    const abs = path.join(primary, rel);
    if (!fs.existsSync(abs) || !isInsideRepoSafe(abs)) continue;
    let raw = '';
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) continue;
      raw = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').trim();
    } catch {
      continue;
    }
    if (!raw) continue;
    // Extract headings + bullet/numbered rule lines for maximum rule density
    const ruleLines = [];
    let inFence = false;
    for (const line of raw.split('\n')) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^#{1,3}\s+/.test(trimmed) || /^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
        ruleLines.push(trimmed.slice(0, 220));
      }
      if (ruleLines.length >= 28) break;
    }
    const perFileBudget = Math.min(1100, maxTotalChars - usedChars);
    const compact = (ruleLines.length > 0 ? ruleLines.join('\n') : raw).slice(0, perFileBudget).trim();
    if (!compact) continue;
    files.push(rel);
    chunks.push(`[${rel}]\n${compact}`);
    usedChars += compact.length;
    hashParts.push(`${rel}:${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 12)}`);
  }

  const digest = chunks.join('\n\n').slice(0, maxTotalChars);
  const lawsHash =
    hashParts.length > 0
      ? crypto.createHash('sha1').update(hashParts.join('\n')).digest('hex').slice(0, 16)
      : '';
  return { files, digest, lawsHash };
}

const NON_ACTIONABLE_REVIEW_NOTE_RE =
  /(?:\bsafari\b.*(?:not verified|not tested|not checked)|(?:not checked|not verified|not tested)[^.]*\bsafari\b|\ball worked\b.*\bno xss\b|\balready worked this way before\b|^i did(?:n't| not) run\b)/i;

function parseReviewMarkdownSection(md, sectionHeading) {
  const re = new RegExp(`^##\\s+${sectionHeading}\\s*$`, 'im');
  const match = md.match(re);
  if (!match || match.index === undefined) return [];
  const rest = md.slice(match.index + match[0].length);
  const nextHeading = rest.search(/^##\s+/m);
  const block = nextHeading >= 0 ? rest.slice(0, nextHeading) : rest;
  const items = [];
  for (const line of block.split('\n')) {
    const m = line.match(/^\s*[-*]\s+(.+)$/);
    if (!m) continue;
    const text = cleanSnippet(m[1]).slice(0, 220);
    if (!text || text.length < 10) continue;
    if (/^none\.?$/i.test(text) || /^n\/a\.?$/i.test(text)) continue;
    if (NON_ACTIONABLE_REVIEW_NOTE_RE.test(text)) continue;
    items.push(text);
    if (items.length >= 6) break;
  }
  return items;
}

/**
 * Harvests unresolved `Non-Blocking Notes` and `Unverified Gaps` from recent
 * `.cross-reviews/runs/<review_id>/review.md` artifacts inside a repository.
 */
export function collectRepoReviewDebt(repoPath, options = {}) {
  const primary = repoPath ? resolvePrimaryRepoRoot(findGitRootFast(repoPath) || repoPath) : '';
  if (!primary || !fs.existsSync(primary)) {
    return { items: [], reviewDebtHash: '' };
  }
  const runsDir = path.join(primary, '.cross-reviews', 'runs');
  const isInsideRepoSafe = makeSafeRepoContainmentCheck(primary);
  if (!fs.existsSync(runsDir) || !isInsideRepoSafe(runsDir)) {
    return { items: [], reviewDebtHash: '' };
  }

  const maxRuns = Math.max(1, Math.min(6, Number(options.maxRuns ?? 3)));
  const maxItems = Math.max(1, Math.min(16, Number(options.maxItems ?? 10)));
  const maxAgeMs = Math.max(1, Number(options.maxAgeDays ?? 30)) * 24 * 3600 * 1000;
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();

  let runEntries = [];
  try {
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const reviewFile = path.join(runsDir, entry.name, 'review.md');
      if (!fs.existsSync(reviewFile) || !isInsideRepoSafe(reviewFile)) continue;
      try {
        const st = fs.statSync(reviewFile);
        if (!st.isFile() || st.size === 0 || nowMs - st.mtimeMs > maxAgeMs) continue;
        runEntries.push({ reviewId: entry.name, reviewFile, mtimeMs: st.mtimeMs });
      } catch {
        // ignore
      }
    }
  } catch {
    return { items: [], reviewDebtHash: '' };
  }

  runEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const items = [];
  const seenTexts = new Set();
  const hashParts = [];

  for (const run of runEntries.slice(0, maxRuns)) {
    let md = '';
    try {
      md = fs.readFileSync(run.reviewFile, 'utf8');
    } catch {
      continue;
    }
    hashParts.push(`${run.reviewId}:${Math.round(run.mtimeMs)}`);
    for (const [secName, secKey] of [
      ['Non-Blocking Notes', 'non_blocking'],
      ['Unverified Gaps', 'unverified_gap'],
    ]) {
      for (const text of parseReviewMarkdownSection(md, secName)) {
        const norm = text.toLowerCase();
        if (seenTexts.has(norm)) continue;
        seenTexts.add(norm);
        items.push({
          reviewId: run.reviewId,
          section: secKey,
          text,
          at: new Date(run.mtimeMs).toISOString(),
        });
        if (items.length >= maxItems) break;
      }
      if (items.length >= maxItems) break;
    }
    if (items.length >= maxItems) break;
  }

  const reviewDebtHash =
    items.length > 0
      ? crypto
          .createHash('sha1')
          .update(items.map((i) => `${i.reviewId}:${i.section}:${i.text}`).join('\n'))
          .digest('hex')
          .slice(0, 16)
      : '';
  return { items, reviewDebtHash };
}

/**
 * Builds a compact read-only cross-repo milestone digest across watched and active
 * sibling repos so ambient scans can spot natural cross-repo follow-ups (for example,
 * connecting a shipped milestone in `turflight` or `agent-skills` to `davenporter-site`'s
 * content plan or `turflight-installer`).
 */
export function buildCrossRepoContext(repoPaths = [], options = {}) {
  const uniquePaths = [];
  const seen = new Set();
  for (const raw of Array.isArray(repoPaths) ? repoPaths : []) {
    if (!raw || typeof raw !== 'string') continue;
    const primary = resolvePrimaryRepoRoot(findGitRootFast(raw) || raw);
    if (!primary || seen.has(primary) || !fs.existsSync(path.join(primary, '.git'))) continue;
    seen.add(primary);
    uniquePaths.push(primary);
    if (uniquePaths.length >= 8) break;
  }
  if (uniquePaths.length < 2) {
    return { repos: [], crossRepoHash: '' };
  }

  const backlogRepos = options.backlogRepos || {};
  const repos = [];
  const hashParts = [];

  for (const rp of uniquePaths) {
    const repoName = path.basename(rp);
    let recentShipped = [];
    try {
      const rawLog = execFileSync(
        'git',
        ['-C', rp, 'log', '--no-merges', '--since=14 days ago', '-n', '6', '--format=%h %s'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 },
      ).trim();
      if (rawLog) {
        recentShipped = rawLog
          .split('\n')
          .map((l) => l.trim().slice(0, 120))
          .filter(Boolean);
      }
    } catch {
      recentShipped = [];
    }

    let purpose = '';
    const readmePath = path.join(rp, 'README.md');
    const isInside = makeSafeRepoContainmentCheck(rp);
    if (fs.existsSync(readmePath) && isInside(readmePath)) {
      try {
        const lines = fs
          .readFileSync(readmePath, 'utf8')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('![') && !l.startsWith('[!'));
        purpose = cleanSnippet(lines.slice(0, 2).join(' - ')).slice(0, 160);
      } catch {
        purpose = '';
      }
    }

    const doneBacklog = Array.isArray(backlogRepos[rp]?.items)
      ? backlogRepos[rp].items
          .filter((i) => i.status === 'done')
          .slice(0, 4)
          .map((i) => i.title)
      : [];

    const hasContentPlan =
      fs.existsSync(path.join(rp, 'docs', 'planning', 'content_plan.md')) ||
      fs.existsSync(path.join(rp, 'content', 'essays'));

    if (recentShipped.length > 0 || doneBacklog.length > 0 || hasContentPlan) {
      repos.push({
        repoPath: rp,
        repoName,
        purpose,
        recentShipped,
        doneBacklog,
        hasContentPlan,
      });
      hashParts.push(`${repoName}:${recentShipped[0] || ''}:${doneBacklog.join(',')}`);
    }
  }

  const crossRepoHash =
    repos.length >= 2
      ? crypto.createHash('sha1').update(hashParts.sort().join('\n')).digest('hex').slice(0, 16)
      : '';
  return { repos: repos.length >= 2 ? repos : [], crossRepoHash };
}

function relativeFiles(files, repoPath) {
  if (!Array.isArray(files)) return [];
  return Array.from(
    new Set(
      files
        .map((f) => normalizeRepoFilePath(f, repoPath))
        .filter(Boolean),
    ),
  ).slice(0, 8);
}

function cleanSnippet(s) {
  let out = String(s || '')
    .replace(/\*\*([\s\S]+?)\*\*/g, '$1')
    .replace(/__([\s\S]+?)__/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^["'*\-\s]+|["'\s]+$/g, '')
    .trim();
  // Strip dangling unclosed backtick or parenthetical at the end of a truncated clause
  const ticks = (out.match(/`/g) || []).length;
  if (ticks % 2 === 1) {
    out = out.startsWith('`') ? out.slice(1).trim() : out.replace(/`[^`]*$/, '').trim();
  }
  const openParens = (out.match(/\(/g) || []).length;
  const closeParens = (out.match(/\)/g) || []).length;
  if (openParens > closeParens) {
    out = out.replace(/\s*\([^()]*$/, '').trim();
  }
  return out;
}

export function cleanTitle(s, options = {}) {
  const maxLen = options.maxLen === undefined ? 400 : Number(options.maxLen);
  const clean = cleanSnippet(s)
    .replace(/`([^`]+)`/g, '$1')
    .replace(
      /^(?:(?:next(?:\s+step|\s+up)?|later|follow[- ]?up(?:\s+(?:on|with|by|to))?|after this|eventually|todo|fixme)[:,]?\s+)+/i,
      '',
    )
    .replace(/^(?:we should(?:\s+also)?|we can(?:\s+also)?|we need to|let'?s(?:\s+also)?|i (?:should|want to|need to)|please|can we)\s+/i, '')
    .replace(/[?:;,\s]+$/, '');
  let trimmed = clean;
  if (maxLen > 0 && clean.length > maxLen) {
    const cut = clean.slice(0, maxLen - 1);
    const lastSpace = cut.lastIndexOf(' ');
    const head = lastSpace > Math.floor(maxLen * 0.55) ? cut.slice(0, lastSpace) : cut;
    trimmed = `${head.replace(/[,;:\s]+$/, '')}…`;
  }
  return trimmed ? trimmed[0].toUpperCase() + trimmed.slice(1) : 'Speculative follow-up';
}

export function recoverTruncatedTitle(title, evidence) {
  if (typeof title !== 'string') return title;
  const variantMatch = title.match(/(\s+\[Variant [^\]]+\])\s*$/);
  const suffix = variantMatch ? variantMatch[1] : '';
  const baseTitle = suffix ? title.slice(0, variantMatch.index) : title;
  if (!/(?:\.{3}|…)\s*$/.test(baseTitle)) return title;
  const prefix = baseTitle.replace(/(?:\.{3}|…)\s*$/, '').trimEnd();
  if (prefix.length < 12) return title;
  if (typeof evidence !== 'string') return title;
  const match = evidence.match(/^[^"]*:\s*"([\s\S]+)"\s*$/);
  if (!match) return title;
  let extracted = match[1];
  if (evidence.startsWith('Assistant closing offer')) {
    extracted = extracted
      .replace(/^(?:want me to|would you like me to|shall i|should i|if you'?d like,?\s+i can|i can also|next,?\s+we can)\s+/i, '')
      .replace(/\s+(?:right now|now|next)\??$/i, '')
      .replace(/\?+$/, '');
  }
  const result = cleanTitle(extracted);
  if (result.length > baseTitle.length && result.toLowerCase().startsWith(prefix.toLowerCase())) {
    return `${result}${suffix}`;
  }
  return title;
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
