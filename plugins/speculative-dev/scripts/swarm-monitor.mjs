/**
 * Unified Live Swarm Monitor & AST Collision Radar (`swarm-monitor.mjs`)
 * ======================================================================
 *
 * Phase 1 of the Unified Work & Swarm Control Plane:
 *   1. Normalizes all live streams across human and AI initiators:
 *      - Live human chats (`PreInvocation` / `PreToolUse` / `PostToolUse` / `Stop` + ConversationService)
 *      - Local `/swarm` workers & subagents (carrying `parentConversationId` or swarm metadata)
 *      - Speculative Dev isolated worktree builds (`building`, `queued`, `ready_branch`)
 *      - Remote `agy-fleet` Tailscale worker jobs (both human-dispatched and speculative)
 *   2. Computes a fast, read-only AST footprint per active stream (`queryAstFootprint` in <20ms)
 *      combining live touched files, upstream callers, downstream callees, routes, and
 *      `.intent-graph/overlay.json` features.
 *   3. Runs real-time AST Collision Radar (`detectStreamCollisions`) to spot direct file edits,
 *      semantic caller/callee overlaps, and shared intent feature overlaps before git conflicts arise.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  isIgnoredArtifactPath,
  isSafeRepoRelPath,
  queryAstFootprint,
} from './ast-graph-bridge.mjs';
import {
  findGitRootFast,
  isSafeConversationId,
} from './fast-utils.mjs';
import { isSelfSessionText } from './harvester.mjs';

const DEFAULT_ACTIVE_WINDOW_MS = 20 * 60_000;
const DEFAULT_LIVE_THINKING_WINDOW_MS = 3 * 60_000;
const DEFAULT_PULSE_TTL_MS = 45 * 60_000;
const DEFAULT_MAX_PULSES = 80;
const MAX_TOUCHED_FILES_PER_STREAM = 24;

const WRITE_OR_FILE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'edit',
  'write',
  'notebookedit',
  'apply_patch',
]);

const ABNORMAL_STOP_REASONS = new Set([
  'USER_CANCELED',
  'ERROR',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'TERMINAL_STEP_TYPE',
  'TERMINAL_CUSTOM_HOOK',
]);

function normalizePathSlashes(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '');
}

function resolveLinkedWorktreeParentRoot(dirPath = '') {
  const clean = String(dirPath || '').trim();
  if (!clean || clean.includes('\0')) return '';
  const wtMatch = clean.match(/^(.+?)[/\\]\.worktrees[/\\][^/\\]+$/);
  if (wtMatch && wtMatch[1]) return wtMatch[1];
  try {
    const dotGitPath = path.join(clean, '.git');
    if (fs.existsSync(dotGitPath) && fs.statSync(dotGitPath).isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8').trim();
      const gdMatch = content.match(/^gitdir:\s*(.+)$/i);
      if (gdMatch && gdMatch[1]) {
        const rawGitDir = gdMatch[1].trim();
        const absGitDir = path.isAbsolute(rawGitDir)
          ? rawGitDir
          : path.resolve(clean, rawGitDir);
        const commonMatch = absGitDir.match(/^(.+?)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/);
        if (commonMatch && commonMatch[1]) return commonMatch[1];
      }
    }
  } catch {
    // non-fatal
  }
  return '';
}

/**
 * Detects Antigravity native subagent / swarm worker worktrees from workspace path naming
 * (e.g. `.../subagent-Wave-125-Baseball-Stadium-Polish-self-47f63454`) so subagents are never
 * misclassified as `human_chat` or shown as raw `Chat <hex>` rows.
 */
export function detectSubagentWorkspaceMeta(workspaceRoot = '') {
  const clean = String(workspaceRoot || '').trim();
  if (!clean) {
    return { isSubagentWorkspace: false, taskTitle: '', workerName: '', waveGroup: '', parentRepoRoot: '' };
  }
  const base = path.basename(clean);
  const subMatch = base.match(/^(?:subagent|swarm-worker|worker)-(.+)$/i);
  if (!subMatch || !subMatch[1]) {
    return { isSubagentWorkspace: false, taskTitle: '', workerName: '', waveGroup: '', parentRepoRoot: '' };
  }
  // Require a verified linked git worktree (`/.worktrees/<slug>` or `.git` file pointing to
  // `/.git/worktrees/...`) so ordinary repos named `worker-api` or `subagent-tools` are NEVER
  // misclassified as AI subagents.
  const parentRepoRoot = resolveLinkedWorktreeParentRoot(clean);
  if (!parentRepoRoot) {
    return { isSubagentWorkspace: false, taskTitle: '', workerName: '', waveGroup: '', parentRepoRoot: '' };
  }
  let slug = subMatch[1];
  let roleSuffix = '';
  const tailRoleMatch = slug.match(/-(self|flash|pro|builder|scout|research|verifier|monitor|worker)-[0-9a-f]{6,}$/i);
  if (tailRoleMatch) {
    roleSuffix = tailRoleMatch[1].toLowerCase();
    slug = slug.slice(0, slug.length - tailRoleMatch[0].length);
  } else {
    slug = slug.replace(/-[0-9a-f]{6,}$/i, '');
  }

  let waveGroup = '';
  let taskTitle = slug.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  const waveMatch = taskTitle.match(/^(Wave\s+\d+)\s+(.+)$/i);
  if (waveMatch) {
    waveGroup = waveMatch[1];
    taskTitle = `${waveMatch[1]} · ${waveMatch[2]}`;
  }
  if (!taskTitle) taskTitle = base.slice(0, 60);
  return {
    isSubagentWorkspace: true,
    taskTitle: taskTitle.slice(0, 120),
    workerName: roleSuffix && roleSuffix !== 'self' ? roleSuffix : 'subagent',
    waveGroup,
    parentRepoRoot,
  };
}

export function resolveRepoCanonicalKey(rawPath = '') {
  const clean = String(rawPath || '').trim();
  if (!clean || clean.includes('\0')) return '';
  try {
    const abs = path.resolve(clean);
    const gitRoot = findGitRootFast(abs) || abs;
    // Linked worktrees (both `<repo>/.worktrees/<slug>` and external subagent worktrees) map
    // back to the parent repo key so collisions and repo labels match the real repository.
    const parentRoot = resolveLinkedWorktreeParentRoot(gitRoot);
    const canonicalRoot = parentRoot || gitRoot;
    try {
      return fs.realpathSync(canonicalRoot);
    } catch {
      return canonicalRoot;
    }
  } catch {
    return '';
  }
}

export function normalizeRepoRelativeFile(rawFile, workspaceRoot = '') {
  const trimmed = String(rawFile || '').trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  let rel = trimmed;
  if (path.isAbsolute(trimmed)) {
    const baseRoot = workspaceRoot ? path.resolve(workspaceRoot) : '';
    if (!baseRoot) return '';
    let resolvedFile = path.resolve(trimmed);
    let resolvedRoot = baseRoot;
    try {
      resolvedRoot = fs.realpathSync(baseRoot);
    } catch {
      // keep logical path
    }
    try {
      resolvedFile = fs.realpathSync(resolvedFile);
    } catch {
      // file may not exist yet (write_file creating a new file)
    }
    const candidate = path.relative(resolvedRoot, resolvedFile);
    if (!candidate || candidate.startsWith('..') || path.isAbsolute(candidate)) {
      // Also check against canonical parent repo when editing inside a worktree
      const wtMatch = resolvedRoot.match(/^(.+?)[/\\]\.worktrees[/\\][^/\\]+$/);
      if (wtMatch && wtMatch[1]) {
        const parentRel = path.relative(wtMatch[1], resolvedFile);
        if (!parentRel || parentRel.startsWith('..') || path.isAbsolute(parentRel)) {
          return '';
        }
        rel = parentRel;
      } else {
        return '';
      }
    } else {
      rel = candidate;
    }
  }
  const clean = normalizePathSlashes(rel);
  if (!clean || isIgnoredArtifactPath(clean) || !isSafeRepoRelPath(clean)) return '';
  return clean;
}

/**
 * Extracts sanitized repo-relative file paths from Antigravity/Claude/Codex
 * `PreToolUse` / `PostToolUse` hook payloads.
 */
export function extractTouchedFilesFromToolPayload(payload = {}, workspaceRoot = '') {
  if (!payload || typeof payload !== 'object') return [];
  const toolName = String(
    payload.toolName || payload.tool_name || payload.tool || '',
  )
    .trim()
    .toLowerCase();

  // Only attribute files from write/edit/patch tools (not read-only lookups) so AST footprints
  // represent actual mutations instead of files merely glanced at.
  const isWriteTool =
    !toolName ||
    WRITE_OR_FILE_TOOL_NAMES.has(toolName) ||
    /(?:edit|write|patch|create_file|delete_file|modify)/i.test(toolName);
  if (!isWriteTool) return [];

  const inputs = [];
  const toolInput =
    payload.toolInput && typeof payload.toolInput === 'object'
      ? payload.toolInput
      : payload.tool_input && typeof payload.tool_input === 'object'
        ? payload.tool_input
        : payload.arguments && typeof payload.arguments === 'object'
          ? payload.arguments
          : null;

  const collectFromObj = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    for (const key of ['Path', 'path', 'filePath', 'file_path', 'TargetFile', 'targetFile', 'file']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) {
        inputs.push(obj[key]);
      }
    }
    for (const arrKey of ['files', 'paths', 'targetFiles', 'touchedFiles']) {
      if (Array.isArray(obj[arrKey])) {
        for (const item of obj[arrKey]) {
          if (typeof item === 'string' && item.trim()) inputs.push(item);
        }
      }
    }
  };

  collectFromObj(payload);
  collectFromObj(toolInput);

  const out = [];
  const seen = new Set();
  for (const candidate of inputs) {
    const rel = normalizeRepoRelativeFile(candidate, workspaceRoot);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
    if (out.length >= MAX_TOUCHED_FILES_PER_STREAM) break;
  }
  return out;
}

export function derivePhaseFromHookEvent(payload = {}) {
  const ev = String(payload.event || payload.hookEventName || payload.hook_event_name || '')
    .trim()
    .toLowerCase();
  if (ev === 'permission-request' || ev === 'permissionrequest' || ev === 'notification') {
    return { phase: 'needs_you', needsYouReason: 'Waiting for approval' };
  }
  if (ev === 'pre-tool-use' || ev === 'pretooluse') {
    const tool = String(payload.toolName || payload.tool_name || '').trim();
    return {
      phase: 'tool_running',
      toolName: tool,
      needsYouReason: '',
    };
  }
  if (ev === 'post-tool-use' || ev === 'posttooluse') {
    return { phase: 'thinking', toolName: '', needsYouReason: '' };
  }
  if (
    ev === 'pre-invocation' ||
    ev === 'preinvocation' ||
    ev === 'user-prompt-submit' ||
    ev === 'userpromptsubmit' ||
    ev === 'turn-started'
  ) {
    return { phase: 'thinking', toolName: '', needsYouReason: '' };
  }
  if (ev === 'stop' || ev === 'subagent-stop' || ev === 'subagentstop' || ev === 'turn-completed') {
    const fullyIdle = payload.fullyIdle === false ? false : true;
    const term = String(payload.terminationReason || '').trim();
    if (!fullyIdle && !ABNORMAL_STOP_REASONS.has(term)) {
      return { phase: 'thinking', toolName: '', needsYouReason: '' };
    }
    if (ABNORMAL_STOP_REASONS.has(term) && term !== 'USER_CANCELED') {
      return { phase: 'needs_you', toolName: '', needsYouReason: `Stopped (${term.toLowerCase().replace(/_/g, ' ')})` };
    }
    return {
      phase: payload.isSubagent ? 'idle' : 'needs_you',
      toolName: '',
      needsYouReason: payload.isSubagent ? '' : 'Turn complete · ready for reply',
    };
  }
  if (payload.active === true) {
    return { phase: 'thinking', toolName: '', needsYouReason: '' };
  }
  return { phase: 'idle', toolName: '', needsYouReason: '' };
}

/**
 * In-memory live pulse registry for fast hook heartbeats (`PreInvocation`, `PreToolUse`,
 * `PostToolUse`, `PermissionRequest`, `Stop`). Keeps touched files and active tool names
 * without writing to `state.json` on every tool call.
 */
export function createMonitorRegistry(options = {}) {
  const maxStreams = Math.max(16, Number(options.maxStreams || DEFAULT_MAX_PULSES));
  const pulseTtlMs = Math.max(60_000, Number(options.pulseTtlMs || DEFAULT_PULSE_TTL_MS));
  const pulses = new Map(); // conversationId -> pulseRecord
  let seq = 0;

  function prune(nowMs = Date.now()) {
    for (const [id, rec] of pulses.entries()) {
      const lastMs = Date.parse(rec.updatedAt || '');
      if (!Number.isFinite(lastMs) || nowMs - lastMs > pulseTtlMs) {
        pulses.delete(id);
      }
    }
    if (pulses.size > maxStreams) {
      const sorted = Array.from(pulses.entries()).sort(
        (a, b) => Date.parse(a[1].updatedAt || 0) - Date.parse(b[1].updatedAt || 0),
      );
      while (pulses.size > maxStreams && sorted.length > 0) {
        const [oldId] = sorted.shift();
        pulses.delete(oldId);
      }
    }
  }

  function recordPulse(raw = {}, now = new Date()) {
    if (!raw || typeof raw !== 'object') return null;
    const convId = String(raw.conversationId || raw.sessionId || '').trim();
    if (!isSafeConversationId(convId)) return null;

    const nowDate = now instanceof Date ? now : new Date(now);
    const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const prev = pulses.get(convId);

    const workspaceRoot =
      typeof raw.workspaceRoot === 'string' && !raw.workspaceRoot.includes('\0') && raw.workspaceRoot.trim()
        ? raw.workspaceRoot.trim()
        : prev?.workspaceRoot || '';
    const parentConversationId =
      typeof raw.parentConversationId === 'string' && isSafeConversationId(raw.parentConversationId.trim())
        ? raw.parentConversationId.trim()
        : prev?.parentConversationId || '';
    const isSubagent =
      raw.isSubagent === true ||
      Boolean(parentConversationId) ||
      Boolean(prev?.isSubagent);
    const derived = derivePhaseFromHookEvent({ ...raw, isSubagent });
    const touchedFromPayload = extractTouchedFilesFromToolPayload(raw, workspaceRoot);
    const explicitTouched = Array.isArray(raw.touchedFiles)
      ? raw.touchedFiles.map((f) => normalizeRepoRelativeFile(f, workspaceRoot)).filter(Boolean)
      : [];

    const mergedFiles = [];
    const seenFiles = new Set();
    for (const f of [...touchedFromPayload, ...explicitTouched, ...(prev?.touchedFiles || [])]) {
      if (!f || seenFiles.has(f)) continue;
      seenFiles.add(f);
      mergedFiles.push(f);
      if (mergedFiles.length >= MAX_TOUCHED_FILES_PER_STREAM) break;
    }

    const rawLabel =
      typeof raw.label === 'string' && raw.label.trim()
        ? raw.label.trim().slice(0, 120)
        : typeof raw.lastUserInput === 'string' && raw.lastUserInput.trim()
          ? raw.lastUserInput.trim().replace(/\s+/g, ' ').slice(0, 120)
          : prev?.label || '';

    const branch =
      typeof raw.branch === 'string' && raw.branch.trim()
        ? raw.branch.trim()
        : prev?.branch || '';
    const workerName =
      typeof raw.workerName === 'string' && raw.workerName.trim()
        ? raw.workerName.trim().slice(0, 48)
        : prev?.workerName || '';
    const swarmName =
      typeof raw.swarmName === 'string' && raw.swarmName.trim()
        ? raw.swarmName.trim().slice(0, 64)
        : prev?.swarmName || '';

    const rec = {
      conversationId: convId,
      parentConversationId,
      isSubagent,
      workspaceRoot,
      branch,
      label: rawLabel,
      workerName,
      swarmName,
      phase: derived.phase,
      toolName: derived.toolName || (derived.phase === 'tool_running' ? prev?.toolName || '' : ''),
      needsYouReason: derived.needsYouReason || '',
      touchedFiles: mergedFiles,
      startedAt: prev?.startedAt || nowIso,
      updatedAt: nowIso,
      lastEvent: String(raw.event || '').trim().toLowerCase(),
    };

    pulses.set(convId, rec);
    seq += 1;
    prune(nowMs);
    return rec;
  }

  function getPulses(nowMs = Date.now()) {
    prune(nowMs);
    return Array.from(pulses.values());
  }

  function getSeq() {
    return seq;
  }

  function clear() {
    pulses.clear();
    seq += 1;
  }

  return { recordPulse, getPulses, getSeq, clear };
}

/**
 * Fast, TTL-cached `git status --porcelain` dirty file reader for active human workspaces
 * or worktrees. Returns sanitized repo-relative paths only.
 */
export function readWorktreeDirtyFilesFast(dirPath, cache = new Map(), nowMs = Date.now(), ttlMs = 4000) {
  const dir = String(dirPath || '').trim();
  if (!dir || dir.includes('\0')) return [];
  const hit = cache.get(dir);
  if (hit && nowMs - hit.atMs < ttlMs) return hit.files;

  let files = [];
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const res = spawnSync('git', ['status', '--porcelain', '-uall'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 1500,
        maxBuffer: 512 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      });
      if (res.status === 0 && res.stdout) {
        const seen = new Set();
        for (const rawLine of String(res.stdout).split('\n')) {
          if (!rawLine || rawLine.length < 4) continue;
          let candidate = rawLine.slice(3).trim();
          const arrowIdx = candidate.indexOf(' -> ');
          if (arrowIdx >= 0) candidate = candidate.slice(arrowIdx + 4).trim();
          if (candidate.startsWith('"') && candidate.endsWith('"')) {
            candidate = candidate.slice(1, -1);
          }
          const clean = normalizePathSlashes(candidate);
          if (!clean || seen.has(clean) || isIgnoredArtifactPath(clean) || !isSafeRepoRelPath(clean)) {
            continue;
          }
          seen.add(clean);
          files.push(clean);
          if (files.length >= MAX_TOUCHED_FILES_PER_STREAM) break;
        }
      }
    }
  } catch {
    files = [];
  }
  cache.set(dir, { atMs: nowMs, files });
  return files;
}

/**
 * Reads committed + dirty changed files for an isolated build worktree relative to its base branch.
 */
export function readBranchChangedFilesFast(worktreePath, baseBranch = '', cache = new Map(), nowMs = Date.now(), ttlMs = 6000) {
  const dir = String(worktreePath || '').trim();
  if (!dir || dir.includes('\0')) return [];
  const key = `${dir}|${baseBranch}`;
  const hit = cache.get(key);
  if (hit && nowMs - hit.atMs < ttlMs) return hit.files;

  const seen = new Set();
  const files = [];
  const addFile = (raw) => {
    const clean = normalizePathSlashes(raw);
    if (!clean || seen.has(clean) || isIgnoredArtifactPath(clean) || !isSafeRepoRelPath(clean)) return;
    seen.add(clean);
    files.push(clean);
  };

  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const ref = String(baseBranch || '').trim() || 'HEAD~1';
      if (/^[a-zA-Z0-9._/@~^-]+$/.test(ref)) {
        const diffRes = spawnSync('git', ['diff', '--name-only', `${ref}...HEAD`], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 1500,
          maxBuffer: 512 * 1024,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        });
        if (diffRes.status === 0 && diffRes.stdout) {
          for (const line of String(diffRes.stdout).split('\n')) {
            if (line.trim()) addFile(line.trim());
            if (files.length >= MAX_TOUCHED_FILES_PER_STREAM) break;
          }
        }
      }
    }
  } catch {
    // non-fatal
  }

  for (const dirty of readWorktreeDirtyFilesFast(dir, cache, nowMs, ttlMs)) {
    addFile(dirty);
    if (files.length >= MAX_TOUCHED_FILES_PER_STREAM) break;
  }

  cache.set(key, { atMs: nowMs, files });
  return files;
}

function isCollisionEligibleStream(stream) {
  if (!stream || typeof stream !== 'object') return false;
  if (!stream.repoKey) return false;
  if (stream.phase === 'idle' || stream.phase === 'recent') return false;
  const hasFiles = Array.isArray(stream.activeFiles) && stream.activeFiles.length > 0;
  const hasFeatures = Array.isArray(stream.astFootprint?.intentFeatures) && stream.astFootprint.intentFeatures.length > 0;
  return hasFiles || hasFeatures;
}

function intersectArrays(a = [], b = []) {
  if (!a.length || !b.length) return [];
  const setB = new Set(b);
  const out = [];
  const seen = new Set();
  for (const item of a) {
    if (setB.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function formatShortFileList(files = [], limit = 2) {
  if (!files.length) return '';
  const slice = files.slice(0, limit);
  const baseCounts = new Map();
  for (const f of slice) {
    const b = path.basename(f);
    baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
  }
  const shown = slice.map((f) => {
    const b = path.basename(f);
    if ((baseCounts.get(b) || 0) <= 1) return b;
    const parts = String(f).split('/').filter(Boolean);
    return parts.length >= 2 ? `${parts[parts.length - 2]}/${b}` : f;
  });
  const extra = files.length > limit ? ` +${files.length - limit}` : '';
  return `${shown.join(', ')}${extra}`;
}

function buildCollisionRecommendation(a, b, severity) {
  const pair = [a, b];
  const human = pair.find((s) => s.initiator === 'human');
  const auto = pair.find((s) => s.initiator === 'speculative' || s.initiator === 'fleet');
  const queuedStream = pair.find((s) => s.status === 'queued');
  if (human && auto) {
    if (auto.status === 'queued') {
      return `Hold queued build "${auto.title}" until your chat finishes.`;
    }
    if (severity === 'high') {
      return `Active chat and "${auto.title}" touch the same file — pause or merge one first.`;
    }
    return `Check "${auto.title}" after your chat settles to avoid contract drift.`;
  }
  if (queuedStream) {
    if (severity === 'high') {
      return `Queued build "${queuedStream.title}" targets a file another stream is editing — auto-deferred by scheduler (or click Hold build to move back to Inbox).`;
    }
    if (severity === 'medium') {
      return `Queued build "${queuedStream.title}" shares an AST caller/callee boundary with an active stream — auto-deferred by scheduler.`;
    }
    return `Queued build "${queuedStream.title}" shares a feature area with an active stream — auto-deferred by scheduler.`;
  }
  if (severity === 'high') {
    return 'Two active streams edit the same file — serialize or land one branch first.';
  }
  if (severity === 'medium') {
    return 'Shared AST caller/callee boundary — run targeted tests after either branch lands.';
  }
  return 'Same product feature area — review together before merging.';
}

/**
 * Pure AST Collision Radar: detects direct file overlaps, semantic AST caller/callee overlaps,
 * and shared `.intent-graph/overlay.json` feature overlaps across active streams in the same repo.
 */
export function detectStreamCollisions(streams = []) {
  const list = Array.isArray(streams) ? streams : [];
  const collisions = [];
  const byStreamId = new Map();

  const pushRef = (streamId, entry) => {
    if (!byStreamId.has(streamId)) byStreamId.set(streamId, []);
    byStreamId.get(streamId).push(entry);
  };

  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (!isCollisionEligibleStream(a)) continue;
    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j];
      if (!isCollisionEligibleStream(b)) continue;
      if (a.repoKey !== b.repoKey) continue;
      // Never collide a stream with its own linked conversation or proposal
      if (a.conversationId && b.conversationId && a.conversationId === b.conversationId) continue;
      if (a.proposalId && b.proposalId && a.proposalId === b.proposalId) continue;
      // Two idle/queued proposals with no active live stream between them are lower-priority;
      // still flag direct overlap between queued + building/human/swarm, skip queued vs queued.
      if (a.status === 'queued' && b.status === 'queued') continue;

      const aFiles = Array.isArray(a.activeFiles) ? a.activeFiles : [];
      const bFiles = Array.isArray(b.activeFiles) ? b.activeFiles : [];
      const directFiles = intersectArrays(aFiles, bFiles);

      const aUp = a.astFootprint?.upstreamCallerFiles || [];
      const aDown = a.astFootprint?.downstreamCalleeFiles || [];
      const bUp = b.astFootprint?.upstreamCallerFiles || [];
      const bDown = b.astFootprint?.downstreamCalleeFiles || [];
      const aSemanticNeighbors = Array.from(new Set([...aUp, ...aDown]));
      const bSemanticNeighbors = Array.from(new Set([...bUp, ...bDown]));

      const aTouchesBNeighbors = intersectArrays(aFiles, bSemanticNeighbors);
      const bTouchesANeighbors = intersectArrays(bFiles, aSemanticNeighbors);
      const sharedRoutes = intersectArrays(
        a.astFootprint?.affectedRoutes || [],
        b.astFootprint?.affectedRoutes || [],
      );
      const semanticFiles = Array.from(new Set([...aTouchesBNeighbors, ...bTouchesANeighbors]));

      const sharedFeatures = intersectArrays(
        a.astFootprint?.intentFeatures || [],
        b.astFootprint?.intentFeatures || [],
      );

      let kind = '';
      let severity = '';
      let summary = '';
      let overlapFiles = [];
      let overlapRoutes = [];
      let overlapFeatures = [];

      if (directFiles.length > 0) {
        kind = 'direct_file';
        severity = 'high';
        overlapFiles = directFiles.slice(0, 6);
        const eitherQueued = a.status === 'queued' || b.status === 'queued';
        summary = eitherQueued
          ? `Overlapping target ${formatShortFileList(overlapFiles)}`
          : `Both editing ${formatShortFileList(overlapFiles)}`;
      } else if (semanticFiles.length > 0 || sharedRoutes.length > 0) {
        kind = 'ast_caller';
        severity = 'medium';
        overlapFiles = semanticFiles.slice(0, 6);
        overlapRoutes = sharedRoutes.slice(0, 4);
        if (overlapFiles.length > 0) {
          summary = `AST caller/callee overlap on ${formatShortFileList(overlapFiles)}`;
        } else {
          summary = `Shared route contract (${overlapRoutes.slice(0, 2).join(', ')})`;
        }
      } else if (sharedFeatures.length > 0) {
        kind = 'intent_feature';
        severity = 'low';
        overlapFeatures = sharedFeatures.slice(0, 4);
        summary = `Shared feature area: ${overlapFeatures.slice(0, 2).join(', ')}`;
      } else {
        continue;
      }

      const holdableProposalId =
        a.proposalId && (a.status === 'queued' || a.status === 'building') && b.initiator === 'human'
          ? a.proposalId
          : b.proposalId && (b.status === 'queued' || b.status === 'building') && a.initiator === 'human'
            ? b.proposalId
            : a.proposalId && a.status === 'queued'
              ? a.proposalId
              : b.proposalId && b.status === 'queued'
                ? b.proposalId
                : '';

      const isLiveCollision = a.status !== 'queued' && b.status !== 'queued';
      const collision = {
        id: `col_${[a.id, b.id].sort().join('__').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 72)}`,
        kind,
        severity,
        isLive: isLiveCollision,
        repoName: a.repoName || b.repoName || path.basename(a.repoKey),
        repoPath: a.repoKey,
        streamIds: [a.id, b.id],
        streamTitles: [a.title, b.title],
        streamKinds: [a.kind, b.kind],
        driverPair: [
          a.driver || (a.initiator === 'human' ? 'human' : 'ai'),
          b.driver || (b.initiator === 'human' ? 'human' : 'ai'),
        ],
        proposalIds: [a.proposalId, b.proposalId].filter(Boolean),
        holdableProposalId,
        overlapFiles,
        overlapRoutes,
        overlapFeatures,
        summary,
        recommendation: buildCollisionRecommendation(a, b, severity),
      };
      collisions.push(collision);
      pushRef(a.id, {
        id: collision.id,
        severity,
        kind,
        isLive: isLiveCollision,
        otherStreamId: b.id,
        otherTitle: b.title,
        otherKind: b.kind,
        summary,
        overlapFiles,
      });
      pushRef(b.id, {
        id: collision.id,
        severity,
        kind,
        isLive: isLiveCollision,
        otherStreamId: a.id,
        otherTitle: a.title,
        otherKind: a.kind,
        summary,
        overlapFiles,
      });
    }
  }

  const sevRank = { high: 0, medium: 1, low: 2 };
  collisions.sort((x, y) => {
    if (Boolean(x.isLive) !== Boolean(y.isLive)) return x.isLive ? -1 : 1;
    return (sevRank[x.severity] ?? 9) - (sevRank[y.severity] ?? 9);
  });

  return { collisions, byStreamId };
}

function resolveFleetJobRepoKey(job = {}, registeredRepos = []) {
  const repoKeyRaw = String(job.repo_key || job.repoKey || '').trim().toLowerCase();
  const baseName = repoKeyRaw.includes('/') ? repoKeyRaw.split('/').pop() : repoKeyRaw;
  for (const r of registeredRepos) {
    if (!r || !r.path) continue;
    const rName = String(r.name || path.basename(r.path)).trim().toLowerCase();
    if (rName && (rName === baseName || rName === repoKeyRaw)) {
      return {
        repoKey: resolveRepoCanonicalKey(r.path),
        repoPath: r.path,
        repoName: r.name || path.basename(r.path),
      };
    }
  }
  return {
    repoKey: repoKeyRaw ? `fleet-repo:${repoKeyRaw}` : '',
    repoPath: '',
    repoName: baseName || repoKeyRaw || 'remote',
  };
}

function phaseSortWeight(phase = '') {
  switch (phase) {
    case 'needs_you':
      return 0;
    case 'interrupted':
      return 1;
    case 'tool_running':
      return 2;
    case 'thinking':
      return 3;
    case 'building':
      return 4;
    case 'verifying':
      return 5;
    case 'ready':
      return 6;
    case 'queued':
      return 7;
    case 'recent':
      return 8;
    default:
      return 9;
  }
}

/**
 * Builds the unified `monitor` snapshot across all human chats, `/swarm` workers,
 * `speculative-dev` builds, and `agy-fleet` remote jobs, enriched with read-only
 * AST footprints and real-time collision detection.
 */
export function buildMonitorSnapshot({
  state = {},
  config = {},
  pulses = [],
  lsConversations = [],
  fleetJobs = [],
  verifyingProposalIds = [],
  now = new Date(),
  gitCache = new Map(),
  queryFootprintImpl = queryAstFootprint,
  readDirtyFilesImpl = readWorktreeDirtyFilesFast,
  readBranchFilesImpl = readBranchChangedFilesFast,
  includeDirtyGit = true,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();
  const activeWindowMs = Math.max(
    60_000,
    Number(config?.monitor?.activeWindowMinutes ?? 20) * 60_000 || DEFAULT_ACTIVE_WINDOW_MS,
  );
  const verifyingSet = new Set(Array.isArray(verifyingProposalIds) ? verifyingProposalIds : []);
  const registeredRepos = Array.isArray(config?.backlog?.registeredRepos)
    ? config.backlog.registeredRepos
    : [];

  const pulseByConv = new Map();
  for (const p of Array.isArray(pulses) ? pulses : []) {
    if (p && p.conversationId) pulseByConv.set(p.conversationId, p);
  }

  const lsByConv = new Map();
  for (const c of Array.isArray(lsConversations) ? lsConversations : []) {
    if (c && c.id) lsByConv.set(c.id, c);
  }

  // Track builder conversations & fleet job IDs owned by speculative proposals so we merge
  // live telemetry onto the proposal stream instead of double-counting it.
  const proposalByBuilderConv = new Map();
  const proposalByFleetJob = new Map();
  const activeProposals = (Array.isArray(state.proposals) ? state.proposals : []).filter(
    (p) => p && ['building', 'ready_branch', 'queued'].includes(p.status),
  );
  for (const p of activeProposals) {
    const bConv = String(p.build?.conversationId || '').trim();
    if (bConv) proposalByBuilderConv.set(bConv, p);
    const fJob = String(p.build?.fleetJobId || '').trim();
    if (fJob) proposalByFleetJob.set(fJob, p);
  }

  const streams = [];

  // 1. Speculative builds (`building`, `ready_branch`, `queued`)
  for (const p of activeProposals) {
    const bConv = String(p.build?.conversationId || '').trim();
    const isFleet = p.build?.executor === 'fleet' || Boolean(p.build?.fleetJobId);
    const isRemoteFleetConv = Boolean(
      bConv &&
        p.build?.executor === 'fleet' &&
        p.build?.conversationLocal !== true &&
        p.handoffState?.conversationId !== bConv &&
        !lsByConv.has(bConv),
    );
    const localConvId = isRemoteFleetConv ? '' : bConv;
    const linkedPulse = localConvId ? pulseByConv.get(localConvId) : null;
    const repoPath = String(p.repoPath || '').trim();
    const repoKey = resolveRepoCanonicalKey(repoPath);
    const repoName = p.repoName || (repoKey ? path.basename(repoKey) : '');
    const worktreePath = String(p.build?.worktreePath || '').trim();
    const baseBranch = String(p.build?.baseBranch || p.branchContext || '').trim();

    let phase = 'building';
    let needsYouReason = '';
    if (p.status === 'ready_branch') {
      phase = 'ready';
      if (p.build?.mergeRot?.status === 'conflicted') {
        phase = 'needs_you';
        needsYouReason = 'Merge conflict with base branch';
      }
    } else if (p.status === 'queued') {
      phase = 'queued';
    } else if (verifyingSet.has(p.id)) {
      phase = 'verifying';
    } else if (p.build?.recoveryState === 'interrupted_on_restart' || p.build?.recoveryState === 'worktree_missing') {
      phase = 'interrupted';
      needsYouReason =
        p.build.recoveryState === 'worktree_missing'
          ? 'Worktree missing after restart'
          : 'Paused after restart · ready to resume';
    } else if (p.build?.autoVerifyDeferredReason === 'git_index_locked') {
      phase = 'needs_you';
      needsYouReason = 'Worktree git index is locked · click Inspect to clear lock';
    } else if (p.build?.autoVerifyStatus === 'needs_attention') {
      phase = 'needs_you';
      needsYouReason = p.build?.verifyReason || 'Needs review before merging';
    } else if (linkedPulse?.phase === 'tool_running') {
      phase = 'tool_running';
    }

    const fileSet = new Set();
    // Canonical proposal schema stores file paths in `proposal.files`; also support `targetFiles`
    for (const rawList of [p.files, p.targetFiles]) {
      for (const f of Array.isArray(rawList) ? rawList : []) {
        const clean = normalizeRepoRelativeFile(f, repoPath);
        if (clean) fileSet.add(clean);
      }
    }
    if (linkedPulse?.touchedFiles) {
      for (const f of linkedPulse.touchedFiles) fileSet.add(f);
    }
    if (includeDirtyGit && worktreePath && (p.status === 'building' || p.status === 'ready_branch')) {
      for (const f of readBranchFilesImpl(worktreePath, baseBranch, gitCache, nowMs, 6000)) {
        fileSet.add(f);
      }
    }

    const isLiveStream = p.status !== 'queued';
    streams.push({
      id: `build:${p.id}`,
      kind: isFleet ? 'fleet_job' : 'spec_build',
      driver: 'ai',
      initiator: isFleet ? 'fleet' : 'speculative',
      isLive: isLiveStream,
      status: p.status,
      phase,
      toolName: linkedPulse?.toolName || '',
      needsYouReason,
      title: String(p.title || p.id).slice(0, 120),
      repoPath,
      repoKey,
      repoName,
      branch: String(p.build?.branch || p.branchContext || '').trim(),
      worktreePath,
      conversationId: bConv,
      chatUrl: localConvId ? `conversation://${localConvId}` : '',
      isRemoteConversation: isRemoteFleetConv,
      proposalId: p.id,
      fleetJobId: String(p.build?.fleetJobId || '').trim(),
      workerName: String(p.build?.fleetWorker || '').trim(),
      steeringCount: Array.isArray(p.build?.steeringNotes) ? p.build.steeringNotes.length : 0,
      lastSteeringNote: Array.isArray(p.build?.steeringNotes) && p.build.steeringNotes.length > 0
        ? String(p.build.steeringNotes[p.build.steeringNotes.length - 1]?.text || '').slice(0, 140)
        : '',
      activeFiles: Array.from(fileSet).slice(0, MAX_TOUCHED_FILES_PER_STREAM),
      updatedAt:
        linkedPulse?.updatedAt ||
        p.updatedAt ||
        p.build?.launchedAt ||
        p.build?.startedAt ||
        p.createdAt ||
        '',
      startedAt: p.build?.startedAt || p.build?.launchedAt || p.createdAt || p.updatedAt || '',
      canTakeOver: Boolean(worktreePath && !localConvId),
      canSteer: p.status === 'building',
      canHandOff: false,
    });
  }

  // 2. Live Human Chats & `/swarm` Workers (state.sessions + live pulses + LS conversations)
  const seenConvs = new Set();
  const sessionByConv = new Map();
  for (const s of Array.isArray(state.sessions) ? state.sessions : []) {
    if (s && isSafeConversationId(s.conversationId)) {
      sessionByConv.set(s.conversationId, s);
    }
  }

  const allConvIds = new Set([
    ...sessionByConv.keys(),
    ...pulseByConv.keys(),
    ...lsByConv.keys(),
  ]);
  const liveThinkingWindowMs = Math.max(
    30_000,
    Number(config?.monitor?.liveThinkingWindowMinutes ?? 3) * 60_000 || DEFAULT_LIVE_THINKING_WINDOW_MS,
  );

  // Track the single most-recently-active human chat per repo so checkout-wide dirty files
  // are never falsely duplicated onto every historical chat in that repo.
  const humanCandidates = [];
  for (const convId of allConvIds) {
    if (proposalByBuilderConv.has(convId)) continue; // already merged onto its spec_build stream
    if (seenConvs.has(convId)) continue;
    seenConvs.add(convId);

    const sess = sessionByConv.get(convId) || null;
    const pulse = pulseByConv.get(convId) || null;
    const ls = lsByConv.get(convId) || null;

    const lsRunning = ls?.state?.runState === 'RUN_STATE_RUNNING';
    const lsUpdatedMs = ls?.state?.updateTime ? Date.parse(ls.state.updateTime) : 0;
    const sessUpdatedMs = sess
      ? Date.parse(sess.lastActivityAt || sess.observedAt || '')
      : 0;
    const pulseUpdatedMs = pulse ? Date.parse(pulse.updatedAt || '') : 0;
    const latestMs = Math.max(
      Number.isFinite(lsUpdatedMs) ? lsUpdatedMs : 0,
      Number.isFinite(sessUpdatedMs) ? sessUpdatedMs : 0,
      Number.isFinite(pulseUpdatedMs) ? pulseUpdatedMs : 0,
    );

    const ageMs = latestMs > 0 ? Math.max(0, nowMs - latestMs) : Infinity;
    const isRecent = ageMs <= activeWindowMs;
    const isFreshPulse = pulseUpdatedMs > 0 && nowMs - pulseUpdatedMs <= liveThinkingWindowMs;
    const isFreshSessionActive =
      sess?.status === 'active' && sessUpdatedMs > 0 && nowMs - sessUpdatedMs <= liveThinkingWindowMs;

    // Never display stale hours-old sessions as "live" even if their disk status stayed `active`
    // after a crash or closed tab without a Stop hook.
    if (!lsRunning && !isFreshPulse && !isRecent) continue;

    const workspaceRoot = pulse?.workspaceRoot || sess?.workspaceRoot || '';
    const subagentMeta = detectSubagentWorkspaceMeta(workspaceRoot);
    const parentConversationId =
      pulse?.parentConversationId ||
      String(ls?.metadata?.parentConversationId || '').trim();
    const isSwarmOrSubagent =
      Boolean(pulse?.isSubagent) ||
      Boolean(parentConversationId) ||
      Boolean(pulse?.swarmName) ||
      subagentMeta.isSubagentWorkspace ||
      (Array.isArray(ls?.metadata?.tags) && ls.metadata.tags.includes('swarm'));

    // Skip synthetic unlabeled fallback IDs (`session_<ts>`) that carry no real prompt or pulse
    const hasHumanTitle = Boolean(
      (ls?.annotations?.title || '').trim() ||
        (ls?.state?.summary || '').trim() ||
        (pulse?.label || '').trim() ||
        (sess?.label || '').trim() ||
        (sess?.lastUserInput || '').trim(),
    );
    if (!isSwarmOrSubagent && convId.startsWith('session_') && !hasHumanTitle && !pulse) {
      continue;
    }

    let phase = 'recent';
    let needsYouReason = '';
    if (pulse && isFreshPulse && pulseUpdatedMs >= sessUpdatedMs - 500) {
      phase = pulse.phase;
      needsYouReason = pulse.needsYouReason || '';
      if (lsRunning && (phase === 'idle' || phase === 'needs_you')) {
        phase = 'thinking';
        needsYouReason = '';
      }
    } else if (lsRunning || isFreshSessionActive) {
      phase = 'thinking';
    } else if (!isSwarmOrSubagent && sess?.status === 'idle' && ageMs <= liveThinkingWindowMs) {
      phase = 'needs_you';
      needsYouReason = 'Turn complete · ready for reply';
    } else if (!isSwarmOrSubagent && isRecent) {
      phase = 'recent';
    } else {
      phase = 'idle';
    }

    // Drop stale idle subagents so the strip stays crisp
    if (isSwarmOrSubagent && (phase === 'idle' || phase === 'recent')) continue;

    const repoKey = resolveRepoCanonicalKey(subagentMeta.parentRepoRoot || workspaceRoot);
    const repoName = repoKey
      ? path.basename(repoKey)
      : subagentMeta.parentRepoRoot
        ? path.basename(subagentMeta.parentRepoRoot)
        : workspaceRoot
          ? path.basename(workspaceRoot)
          : '';
    const branch = pulse?.branch || sess?.branch || '';

    const titleSources = [
      ls?.annotations?.title,
      ls?.state?.summary,
      pulse?.label,
      sess?.label,
      sess?.lastUserInput,
    ]
      .map((s) => String(s || '').trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    // Skip internal automated review/verifier sessions across ANY title/summary/prompt field
    const isInternalReviewSession = titleSources.some(
      (txt) =>
        isSelfSessionText(txt) ||
        /^#\s*ROLE BANNER\b/i.test(txt) ||
        /^You are the\s+\*{0,2}INDEPENDENT\b[\s\S]{0,60}\bVERIFIER\*{0,2}/i.test(txt),
    );
    if (!isSwarmOrSubagent && isInternalReviewSession) {
      continue;
    }

    const rawTitle = titleSources[0] || '';
    const title = (
      rawTitle ||
      (subagentMeta.isSubagentWorkspace ? subagentMeta.taskTitle : '') ||
      (isSwarmOrSubagent ? `Worker ${convId.slice(0, 8)}` : `Chat ${convId.slice(0, 8)}`)
    ).slice(0, 120);

    humanCandidates.push({
      convId,
      parentConversationId,
      isSwarmOrSubagent,
      subagentMeta,
      phase,
      needsYouReason,
      workspaceRoot,
      repoKey,
      repoName,
      branch,
      title,
      pulse,
      sess,
      lsCreateTime: String(ls?.metadata?.createTime || '').trim(),
      latestMs,
      ageMs,
    });
  }

  // Pick at most ONE active human chat per repoKey to inherit fallback git-dirty files when no
  // explicit PreToolUse touchedFiles exist (preventing false collisions across sibling chats).
  const dirtyOwnerByRepo = new Map();
  for (const cand of humanCandidates) {
    if (cand.isSwarmOrSubagent || !cand.repoKey || !cand.workspaceRoot) continue;
    if (cand.phase !== 'thinking' && cand.phase !== 'tool_running') continue;
    if (cand.pulse?.touchedFiles?.length > 0) continue;
    const prevOwner = dirtyOwnerByRepo.get(cand.repoKey);
    if (!prevOwner || cand.latestMs > prevOwner.latestMs) {
      dirtyOwnerByRepo.set(cand.repoKey, cand);
    }
  }

  for (const cand of humanCandidates) {
    const fileSet = new Set(cand.pulse?.touchedFiles || []);
    const ownsDirtyFallback =
      !cand.isSwarmOrSubagent &&
      cand.repoKey &&
      dirtyOwnerByRepo.get(cand.repoKey)?.convId === cand.convId;
    if (includeDirtyGit && cand.workspaceRoot && ownsDirtyFallback) {
      for (const f of readDirtyFilesImpl(cand.workspaceRoot, gitCache, nowMs, 4000)) {
        fileSet.add(f);
      }
    }

    const streamStatus = cand.phase === 'idle' || cand.phase === 'recent' ? 'idle' : 'active';
    const isLiveStream = streamStatus === 'active';
    const workerName = cand.pulse?.workerName || cand.subagentMeta?.workerName || '';
    const swarmGroup =
      cand.pulse?.swarmName ||
      cand.subagentMeta?.waveGroup ||
      (cand.parentConversationId ? `parent:${cand.parentConversationId}` : '');
    streams.push({
      id: `session:${cand.convId}`,
      kind: cand.isSwarmOrSubagent ? 'swarm_worker' : 'human_chat',
      driver: cand.isSwarmOrSubagent ? 'ai' : 'human',
      initiator: cand.isSwarmOrSubagent ? 'swarm' : 'human',
      isLive: isLiveStream,
      status: streamStatus,
      phase: cand.phase,
      toolName: cand.pulse?.toolName || '',
      needsYouReason: cand.needsYouReason,
      title: cand.title,
      repoPath: cand.subagentMeta?.parentRepoRoot || cand.workspaceRoot,
      repoKey: cand.repoKey,
      repoName: cand.repoName,
      branch: cand.branch,
      worktreePath: cand.workspaceRoot,
      conversationId: cand.convId,
      parentConversationId: cand.parentConversationId,
      swarmName: cand.pulse?.swarmName || cand.subagentMeta?.waveGroup || '',
      swarmGroup,
      workerName,
      chatUrl: `conversation://${cand.convId}`,
      proposalId: '',
      activeFiles: Array.from(fileSet).slice(0, MAX_TOUCHED_FILES_PER_STREAM),
      updatedAt: cand.latestMs > 0 ? new Date(cand.latestMs).toISOString() : '',
      startedAt:
        cand.sess?.startedAt ||
        cand.pulse?.startedAt ||
        cand.lsCreateTime ||
        cand.sess?.observedAt ||
        (cand.latestMs > 0 ? new Date(cand.latestMs).toISOString() : ''),
      canTakeOver: false,
      canSteer: false,
      canHandOff: !cand.isSwarmOrSubagent && Boolean(cand.repoKey),
    });
  }

  // 3. External / human-dispatched `agy-fleet` remote jobs
  for (const job of Array.isArray(fleetJobs) ? fleetJobs : []) {
    if (!job || typeof job !== 'object') continue;
    const jobId = String(job.job_id || job.jobId || '').trim();
    if (!jobId || proposalByFleetJob.has(jobId)) continue;
    const st = String(job.status || '').trim().toLowerCase();
    if (st === 'done' || st === 'completed' || st === 'canceled' || st === 'cancelled') {
      const updatedMs = Date.parse(job.updated_at || job.updatedAt || '');
      if (!Number.isFinite(updatedMs) || nowMs - updatedMs > 10 * 60_000) continue;
    }
    const repoMeta = resolveFleetJobRepoKey(job, registeredRepos);
    const phase =
      st === 'running' || st === 'queued' || st === 'pending'
        ? 'building'
        : st === 'failed' || st === 'error'
          ? 'needs_you'
          : st === 'done' || st === 'completed'
            ? 'ready'
            : 'idle';
    const rawPrompt = String(job.prompt || job.title || `Fleet job ${jobId.slice(0, 8)}`)
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 120);
    const activeFiles = Array.isArray(job.changed_files || job.changedFiles)
      ? (job.changed_files || job.changedFiles)
          .map((f) => normalizePathSlashes(f))
          .filter((f) => f && !isIgnoredArtifactPath(f) && isSafeRepoRelPath(f))
          .slice(0, MAX_TOUCHED_FILES_PER_STREAM)
      : [];

    streams.push({
      id: `fleet:${jobId}`,
      kind: 'fleet_job',
      driver: 'ai',
      initiator: 'fleet',
      isLive: phase !== 'idle',
      status: st || 'running',
      phase,
      toolName: '',
      needsYouReason: phase === 'needs_you' ? String(job.error || 'Remote fleet job failed') : '',
      title: rawPrompt,
      repoPath: repoMeta.repoPath,
      repoKey: repoMeta.repoKey,
      repoName: repoMeta.repoName,
      branch: String(job.branch || `fleet/${jobId}`).trim(),
      worktreePath: '',
      conversationId: '',
      chatUrl: '',
      proposalId: '',
      fleetJobId: jobId,
      workerName: String(job.worker_name || job.workerName || '').trim(),
      activeFiles,
      updatedAt: job.updated_at || job.updatedAt || job.created_at || job.createdAt || '',
      startedAt: job.created_at || job.createdAt || job.updated_at || job.updatedAt || '',
      canTakeOver: false,
      canSteer: false,
      canHandOff: false,
    });
  }

  // 4. Enrich every stream with read-only AST Footprint (<20ms mtime-cached)
  const astIndexedRepoSet = new Set();
  for (const stream of streams) {
    if (
      config?.ambientContext?.astGraph !== false &&
      stream.repoKey &&
      !stream.repoKey.startsWith('fleet-repo:') &&
      stream.activeFiles.length > 0
    ) {
      const fp = queryFootprintImpl(stream.repoKey, stream.activeFiles);
      if (fp && fp.available) {
        astIndexedRepoSet.add(stream.repoKey);
        stream.astFootprint = {
          available: true,
          directFiles: fp.directFiles,
          directSymbols: (fp.directSymbols || []).slice(0, 10),
          upstreamCallerFiles: fp.upstreamCallerFiles || [],
          downstreamCalleeFiles: fp.downstreamCalleeFiles || [],
          affectedRoutes: fp.affectedRoutes || [],
          intentFeatures: fp.intentFeatures || [],
          callers: Number(fp.callers || 0),
          riskLevel: fp.riskLevel || 'low',
          summary: fp.summary || `${stream.activeFiles.length} files`,
        };
      } else {
        stream.astFootprint = null;
      }
    } else {
      stream.astFootprint = null;
    }
  }

  // 5. Run Real-Time AST Collision Radar
  const { collisions, byStreamId } = detectStreamCollisions(streams);
  for (const stream of streams) {
    stream.collisions = byStreamId.get(stream.id) || [];
  }

  // Sort: genuinely live streams (`isLive: true`) ALWAYS come ahead of queued & recent idle rows.
  // Use stable tie-breakers (`startedAt`, then `id`) instead of volatile `updatedAt` so sibling
  // subagent/chat cards never swap places under the user's cursor on live hook pulses!
  streams.sort((a, b) => {
    const aLive = a.isLive ? 0 : 1;
    const bLive = b.isLive ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    const aHasLiveHigh = a.collisions.some((c) => c.severity === 'high' && c.isLive === true) ? 0 : 1;
    const bHasLiveHigh = b.collisions.some((c) => c.severity === 'high' && c.isLive === true) ? 0 : 1;
    if (aHasLiveHigh !== bHasLiveHigh) return aHasLiveHigh - bHasLiveHigh;
    const pw = phaseSortWeight(a.phase) - phaseSortWeight(b.phase);
    if (pw !== 0) return pw;
    const startDiff = (Date.parse(a.startedAt || '') || 0) - (Date.parse(b.startedAt || '') || 0);
    if (startDiff !== 0) return startDiff;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });

  // Filter non-colliding queued proposals out of `streams` (keeping backwards-compatible collision links),
  // and also expose crisp live-only counts + active repo breakdown for the Mission Control UI.
  const visibleStreams = streams.filter(
    (s) => s.status !== 'queued' || (Array.isArray(s.collisions) && s.collisions.length > 0),
  );
  const queuedCount = streams.filter((s) => s.status === 'queued').length;
  const liveStreams = visibleStreams.slice(0, 40);

  const activeRepoMap = new Map();
  for (const s of liveStreams) {
    if (!s.isLive || !s.repoName) continue;
    const key = s.repoName.toLowerCase();
    if (!activeRepoMap.has(key)) {
      activeRepoMap.set(key, { repoName: s.repoName, repoPath: s.repoPath || '', humanCount: 0, aiCount: 0 });
    }
    const entry = activeRepoMap.get(key);
    if (s.driver === 'human') entry.humanCount += 1;
    else entry.aiCount += 1;
  }
  const activeRepos = Array.from(activeRepoMap.values()).sort(
    (a, b) => (b.humanCount * 2 + b.aiCount) - (a.humanCount * 2 + a.aiCount) || a.repoName.localeCompare(b.repoName),
  );

  const liveCollisions = collisions.filter((c) => c.isLive === true);
  const queuedCollisions = collisions.filter((c) => c.isLive !== true);

  const summary = {
    totalLive: liveStreams.length,
    humanChats: liveStreams.filter((s) => s.kind === 'human_chat').length,
    liveHumanCount: liveStreams.filter((s) => s.kind === 'human_chat' && s.isLive).length,
    recentHumanCount: liveStreams.filter((s) => s.kind === 'human_chat' && !s.isLive).length,
    swarmWorkers: liveStreams.filter((s) => s.kind === 'swarm_worker').length,
    specBuilds: liveStreams.filter((s) => s.kind === 'spec_build' && s.status !== 'queued').length,
    queuedBuilds: queuedCount,
    fleetJobs: liveStreams.filter((s) => s.kind === 'fleet_job').length,
    liveAiCount: liveStreams.filter((s) => s.driver === 'ai' && s.isLive).length,
    needsYou: liveStreams.filter((s) => s.phase === 'needs_you' || s.phase === 'interrupted').length,
    activeCount: liveStreams.filter((s) =>
      ['thinking', 'tool_running', 'building', 'verifying'].includes(s.phase),
    ).length,
    collisionCount: collisions.length,
    highCollisions: collisions.filter((c) => c.severity === 'high').length,
    liveCollisionCount: liveCollisions.length,
    liveHighCollisions: liveCollisions.filter((c) => c.severity === 'high').length,
    queuedCollisionCount: queuedCollisions.length,
    astIndexedRepos: astIndexedRepoSet.size,
    activeRepos,
  };

  return {
    updatedAt: nowDate.toISOString(),
    summary,
    streams: liveStreams,
    collisions: collisions.slice(0, 20),
  };
}
