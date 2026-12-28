import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile as execFileCb, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const VALID_EXECUTOR_MODES = new Set(['local', 'hybrid', 'fleet']);
export const VALID_PACK_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export const DEFAULT_LOCAL_ONLY_EXTENSIONS = [
  '.gd',
  '.gdshader',
  '.gdshaderinc',
  '.godot',
  '.tscn',
  '.tres',
  '.xcodeproj',
  '.xcworkspace',
  '.swift',
  '.metal',
  '.storyboard',
];

export const DEFAULT_LOCAL_ONLY_SEGMENTS = [
  'godot',
  'xcodeproj',
  'xcworkspace',
];

export const DEFAULT_EXECUTOR_CONFIG = {
  mode: 'local',
  fleetBin: '~/.gemini/config/plugins/agy-fleet/bin/agy-fleet',
  fleetPack: '',
  fleetTags: [],
  fleetOS: 'linux',
  syncMode: 'auto',
  timeoutSeconds: 1800,
  dangerouslySkipPermissions: true,
  localOnlyRepoPatterns: [],
  localOnlyPathExtensions: DEFAULT_LOCAL_ONLY_EXTENSIONS,
  localOnlyPathSegments: DEFAULT_LOCAL_ONLY_SEGMENTS,
  fallbackToLocal: true,
  retainRemoteUntilResolved: true,
  remoteCleanupTtlHours: 12,
  model: '',
};

export function expandHomePath(rawPath, homeDir = os.homedir()) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/')) return path.join(homeDir, s.slice(2));
  return s;
}

export function normalizeStringList(raw) {
  if (!Array.isArray(raw)) {
    if (typeof raw === 'string' && raw.trim()) {
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const t = String(item || '').trim();
    const key = t.toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export function normalizeExecutorConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawMode = String(src.mode || DEFAULT_EXECUTOR_CONFIG.mode).trim().toLowerCase();
  const mode = VALID_EXECUTOR_MODES.has(rawMode) ? rawMode : 'local';
  const rawSync = String(src.syncMode || DEFAULT_EXECUTOR_CONFIG.syncMode).trim().toLowerCase();
  const syncMode = ['auto', 'origin', 'bundle'].includes(rawSync) ? rawSync : 'auto';
  const timeoutRaw = Number(src.timeoutSeconds ?? DEFAULT_EXECUTOR_CONFIG.timeoutSeconds);
  const timeoutSeconds = Number.isFinite(timeoutRaw)
    ? Math.max(60, Math.min(7200, Math.round(timeoutRaw)))
    : DEFAULT_EXECUTOR_CONFIG.timeoutSeconds;
  const exts =
    src.localOnlyPathExtensions !== undefined
      ? normalizeStringList(src.localOnlyPathExtensions).map((e) =>
          e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`,
        )
      : [...DEFAULT_LOCAL_ONLY_EXTENSIONS];
  const segs =
    src.localOnlyPathSegments !== undefined
      ? normalizeStringList(src.localOnlyPathSegments).map((s) => s.toLowerCase())
      : [...DEFAULT_LOCAL_ONLY_SEGMENTS];

  const ttlRaw = Number(src.remoteCleanupTtlHours ?? DEFAULT_EXECUTOR_CONFIG.remoteCleanupTtlHours);
  const remoteCleanupTtlHours = Number.isFinite(ttlRaw)
    ? Math.max(1, Math.min(168, Math.round(ttlRaw)))
    : DEFAULT_EXECUTOR_CONFIG.remoteCleanupTtlHours;

  return {
    mode,
    fleetBin: String(src.fleetBin || DEFAULT_EXECUTOR_CONFIG.fleetBin).trim(),
    fleetPack: String(src.fleetPack || '').trim().toLowerCase(),
    fleetTags: normalizeStringList(src.fleetTags),
    fleetOS: String(src.fleetOS ?? DEFAULT_EXECUTOR_CONFIG.fleetOS).trim().toLowerCase(),
    syncMode,
    timeoutSeconds,
    dangerouslySkipPermissions: src.dangerouslySkipPermissions !== false,
    localOnlyRepoPatterns: normalizeStringList(src.localOnlyRepoPatterns),
    localOnlyPathExtensions: exts,
    localOnlyPathSegments: segs,
    fallbackToLocal: src.fallbackToLocal !== false,
    retainRemoteUntilResolved: src.retainRemoteUntilResolved !== false,
    remoteCleanupTtlHours,
    model: String(src.model || '').trim(),
  };
}

export function resolveFleetBinary(executorConfig = {}, options = {}) {
  const env = options.env || process.env;
  const existsSync = options.existsSyncImpl || fs.existsSync;
  const cfg = normalizeExecutorConfig(executorConfig);
  const candidates = [
    String(env.SPECULATIVE_DEV_FLEET_BIN || '').trim(),
    cfg.fleetBin,
    DEFAULT_EXECUTOR_CONFIG.fleetBin,
  ]
    .map((p) => expandHomePath(p, options.homeDir || os.homedir()))
    .filter(Boolean);

  for (const cand of candidates) {
    if (existsSync(cand)) {
      return { ok: true, binPath: cand };
    }
  }
  return {
    ok: false,
    binPath: candidates[0] || '',
    error: `agy-fleet binary not found (checked ${candidates.join(', ')})`,
  };
}

const LOCAL_ONLY_CMD_RE = /\b(godot|xcodebuild|xcrun|swift\s+test|open\s+-a|metal|simctl)\b/i;

/**
 * Classifies whether a speculative proposal is eligible for remote Linux/Tailscale
 * fleet execution and infers required toolchains (node, python, go, rust).
 */
export function classifyProposalForFleet(proposal = {}, repoRoot = '', executorConfig = {}) {
  const cfg = normalizeExecutorConfig(executorConfig);
  const targetRepo = String(repoRoot || proposal.repoPath || '').trim();
  const repoBase = targetRepo ? path.basename(targetRepo).toLowerCase() : String(proposal.repoName || '').toLowerCase();

  for (const pat of cfg.localOnlyRepoPatterns) {
    const pLower = pat.toLowerCase();
    if (
      (repoBase && repoBase.includes(pLower)) ||
      (targetRepo && targetRepo.toLowerCase().includes(pLower))
    ) {
      return {
        eligible: false,
        reason: `Repo matches localOnlyRepoPatterns ("${pat}").`,
        requiredTags: [],
        requiredOS: '',
      };
    }
  }

  const files = Array.isArray(proposal.files) ? proposal.files.map((f) => String(f || '').trim()).filter(Boolean) : [];
  const localExtSet = new Set(cfg.localOnlyPathExtensions);
  const localSegList = cfg.localOnlyPathSegments || [];
  for (const f of files) {
    const normPath = f.replace(/\\/g, '/');
    const ext = path.extname(normPath).toLowerCase();
    if (ext && localExtSet.has(ext)) {
      return {
        eligible: false,
        reason: `Target file "${f}" requires local graphics/macOS tooling (${ext}).`,
        requiredTags: [],
        requiredOS: '',
      };
    }
    const isDirOnly = normPath.endsWith('/');
    const allSegments = normPath.toLowerCase().split('/').filter(Boolean);
    const dirSegments = isDirOnly ? allSegments : allSegments.slice(0, -1);
    for (const seg of dirSegments) {
      const tokens = seg.split(/[-_.]/).filter(Boolean);
      const matchedSeg = localSegList.find((ls) => seg === ls || tokens.includes(ls));
      if (matchedSeg) {
        return {
          eligible: false,
          reason: `Target path "${f}" requires local graphics/macOS tooling (directory segment "${seg}" matched "${matchedSeg}").`,
          requiredTags: [],
          requiredOS: '',
        };
      }
    }
  }

  const testHintText = [proposal.testHint, proposal.targetedTestCommand].filter(Boolean).join(' ');
  if (testHintText && LOCAL_ONLY_CMD_RE.test(testHintText)) {
    return {
      eligible: false,
      reason: `Verification command requires local macOS/Godot tooling (${testHintText.slice(0, 60)}).`,
      requiredTags: [],
      requiredOS: '',
    };
  }

  const inferredToolchains = new Set();
  for (const f of files) {
    const normPath = f.replace(/\\/g, '/');
    const ext = path.extname(normPath).toLowerCase();
    const lowerBase = path.basename(normPath).toLowerCase();
    const segments = normPath.toLowerCase().split('/').filter(Boolean);
    if (['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx'].includes(ext) || lowerBase === 'package.json' || lowerBase === 'tsconfig.json') {
      inferredToolchains.add('node');
    } else if (ext === '.py' || lowerBase === 'pyproject.toml' || lowerBase === 'requirements.txt') {
      inferredToolchains.add('python');
    } else if (ext === '.go' || lowerBase === 'go.mod' || lowerBase === 'go.sum') {
      inferredToolchains.add('go');
    } else if (ext === '.rs' || lowerBase === 'cargo.toml' || lowerBase === 'cargo.lock' || segments.includes('crates')) {
      inferredToolchains.add('rust');
    }
  }

  if (/\b(npm|npx|node|vitest|jest|pnpm|yarn|tsx)\b/i.test(testHintText)) inferredToolchains.add('node');
  if (/\b(pytest|python3?|uv\s+run)\b/i.test(testHintText)) inferredToolchains.add('python');
  if (/\bgo\s+(test|build)\b/i.test(testHintText)) inferredToolchains.add('go');
  if (/\bcargo\s+(test|build|check)\b/i.test(testHintText)) inferredToolchains.add('rust');

  const packTag = cfg.fleetPack ? [`pack:${cfg.fleetPack}`] : [];
  const requiredTags = normalizeStringList([...cfg.fleetTags, ...packTag, ...Array.from(inferredToolchains)]);
  return {
    eligible: true,
    reason:
      inferredToolchains.size > 0
        ? `Fleet-eligible (${Array.from(inferredToolchains).join(', ')})`
        : 'Fleet-eligible',
    requiredTags,
    requiredOS: cfg.fleetOS,
  };
}

function isFleetExecAllowedInEnv(options = {}) {
  if (typeof options.fleetExecImpl === 'function') return true;
  if (options.allowLiveFleet === true) return true;
  const env = options.env || process.env;
  if (String(env.SPECULATIVE_DEV_DISABLE_FLEET || '').trim() === '1') return false;
  const inTestRunner = Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.VITEST ||
      process.env.JEST_WORKER_ID ||
      env.NODE_TEST_CONTEXT,
  );
  return !inTestRunner;
}

async function runFleetCli(binPath, args, options = {}) {
  const execImpl = options.fleetExecImpl;
  const timeoutMs = Number(options.timeoutMs || 15_000);
  const env = options.env || process.env;
  if (typeof execImpl === 'function') {
    return execImpl(binPath, args, { timeout: timeoutMs, env, cwd: options.cwd });
  }
  const { stdout, stderr } = await execFileAsync(binPath, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env,
    cwd: options.cwd,
  });
  return { stdout: String(stdout || ''), stderr: String(stderr || '') };
}

export async function probeFleetWorkers(executorConfig = {}, options = {}) {
  if (!isFleetExecAllowedInEnv(options)) {
    return { ok: false, workers: [], error: 'Fleet execution disabled in test environment.' };
  }
  const bin = resolveFleetBinary(executorConfig, options);
  if (!bin.ok) {
    return { ok: false, workers: [], error: bin.error };
  }
  try {
    const { stdout } = await runFleetCli(bin.binPath, ['workers', '--json'], {
      ...options,
      timeoutMs: Number(options.probeTimeoutMs || 8000),
    });
    const parsed = JSON.parse(String(stdout || '[]').trim() || '[]');
    return { ok: true, workers: Array.isArray(parsed) ? parsed : [], error: '' };
  } catch (err) {
    return {
      ok: false,
      workers: [],
      error: err?.stderr?.trim() || err?.message || 'Failed to probe agy-fleet workers.',
    };
  }
}

export async function probeFleetJobs(executorConfig = {}, options = {}) {
  if (!isFleetExecAllowedInEnv(options)) {
    return { ok: false, jobs: [], error: 'Fleet execution disabled in test environment.' };
  }
  const bin = resolveFleetBinary(executorConfig, options);
  if (!bin.ok) {
    return { ok: false, jobs: [], error: bin.error };
  }
  try {
    const { stdout } = await runFleetCli(bin.binPath, ['jobs', '--json'], {
      ...options,
      timeoutMs: Number(options.probeTimeoutMs || 6000),
    });
    const parsed = JSON.parse(String(stdout || '[]').trim() || '[]');
    return { ok: true, jobs: Array.isArray(parsed) ? parsed : [], error: '' };
  } catch (err) {
    return {
      ok: false,
      jobs: [],
      error: err?.stderr?.trim() || err?.message || 'Failed to probe agy-fleet jobs.',
    };
  }
}

export function selectFleetWorkerForProposal(workers = [], classification = {}, repoKeyHint = '') {
  const reqOS = String(classification.requiredOS || '').trim().toLowerCase();
  const reqTags = normalizeStringList(classification.requiredTags).map((t) => t.toLowerCase());

  let best = null;
  let bestScore = -1_000_000;
  let eligibleCount = 0;

  for (const w of Array.isArray(workers) ? workers : []) {
    if (!w || !w.trusted || !w.reachable || !w.health || !w.health.agy_available) continue;
    const h = w.health;
    if (reqOS && String(h.os || '').toLowerCase() !== reqOS) continue;

    const have = new Set(
      [
        h.os,
        h.arch,
        ...(Array.isArray(h.tags) ? h.tags : []),
        ...(Array.isArray(h.toolchains) ? h.toolchains : []),
        ...(Array.isArray(w.peer_tags) ? w.peer_tags : []),
        h.pack?.name ? `pack:${h.pack.name}` : '',
        h.gpu || h.metal ? 'gpu' : '',
        h.metal ? 'metal' : '',
      ]
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean),
    );
    if (have.has('cargo')) have.add('rust');
    if (have.has('rust')) have.add('cargo');
    if (reqTags.some((t) => !have.has(t))) continue;

    eligibleCount += 1;
    const maxJobs = Number(h.max_concurrent_jobs || 0);
    const activeJobs = Number(h.active_jobs || 0);
    const freeSlots = maxJobs - activeJobs;
    if (freeSlots <= 0) continue;

    let score = freeSlots * 100 + Number(h.cpus || 0);
    if (repoKeyHint && Array.isArray(h.cached_repos) && h.cached_repos.includes(repoKeyHint)) {
      score += 50;
    }
    if (h.gpu || h.metal) {
      // Preserve GPU/Metal hosts for GPU-tagged work unless explicitly requested.
      score += reqTags.includes('gpu') || reqTags.includes('metal') ? 50 : -5000;
    }
    if (score > bestScore) {
      bestScore = score;
      best = w;
    }
  }

  if (!best) {
    if (eligibleCount === 0) {
      const constraintDesc = [reqOS ? `os=${reqOS}` : '', reqTags.length ? `tags=${reqTags.join(',')}` : '']
        .filter(Boolean)
        .join(' ');
      return {
        worker: null,
        reason: `No healthy trusted agy-fleet worker matches constraints (${constraintDesc || 'default'}).`,
      };
    }
    return {
      worker: null,
      reason: `All ${eligibleCount} matching agy-fleet worker(s) are currently at full concurrency.`,
    };
  }
  const bestMax = Number(best.health.max_concurrent_jobs || 0);
  const bestActive = Number(best.health.active_jobs || 0);
  const bestFree = Math.max(0, bestMax - bestActive);
  return {
    worker: best,
    reason: `Selected fleet worker "${best.name}" (${best.health.os}/${best.health.arch}, ${bestFree}/${bestMax} free slots).`,
  };
}

/**
 * Dispatches a speculative build asynchronously onto a matching agy-fleet Tailscale worker.
 */
export async function dispatchFleetBuild(proposal, prompt, worktreeInfo, config = {}, options = {}) {
  const executorConfig = normalizeExecutorConfig(config.executor);
  if (executorConfig.mode === 'local') {
    return {
      attempted: false,
      dispatched: false,
      fallbackToLocal: true,
      executor: 'local',
      routingReason: 'Executor mode is local.',
    };
  }
  if (!isFleetExecAllowedInEnv(options)) {
    return {
      attempted: false,
      dispatched: false,
      fallbackToLocal: executorConfig.fallbackToLocal,
      executor: 'local',
      routingReason: 'Fleet execution disabled in test environment.',
    };
  }

  const classification = classifyProposalForFleet(
    proposal,
    worktreeInfo?.repoRoot || proposal.repoPath,
    executorConfig,
  );
  if (executorConfig.mode === 'hybrid' && !classification.eligible) {
    return {
      attempted: false,
      dispatched: false,
      fallbackToLocal: true,
      executor: 'local',
      routingReason: classification.reason,
    };
  }

  const bin = resolveFleetBinary(executorConfig, options);
  if (!bin.ok) {
    return {
      attempted: true,
      dispatched: false,
      fallbackToLocal: executorConfig.fallbackToLocal,
      executor: 'fleet',
      routingReason: bin.error,
      error: bin.error,
    };
  }

  const probe = await probeFleetWorkers(executorConfig, options);
  if (!probe.ok) {
    return {
      attempted: true,
      dispatched: false,
      fallbackToLocal: executorConfig.fallbackToLocal,
      executor: 'fleet',
      routingReason: probe.error,
      error: probe.error,
    };
  }

  const repoKeyHint = resolveRepoKeyHint(worktreeInfo?.repoRoot || proposal.repoPath);
  const selection = selectFleetWorkerForProposal(probe.workers, classification, repoKeyHint);
  if (!selection.worker) {
    return {
      attempted: true,
      dispatched: false,
      fallbackToLocal: executorConfig.fallbackToLocal,
      executor: 'fleet',
      routingReason: selection.reason,
      error: selection.reason,
    };
  }

  const tmpDir = os.tmpdir();
  const promptFile = path.join(tmpDir, `spec-fleet-prompt-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(promptFile, String(prompt || ''), 'utf8');

  const args = [
    'dispatch',
    '--worker',
    selection.worker.name,
    '--repo',
    worktreeInfo.worktreePath,
    '--prompt-file',
    promptFile,
    '--sync',
    executorConfig.syncMode,
    '--timeout',
    `${executorConfig.timeoutSeconds}s`,
    '--json',
  ];
  if (options.includeDirty === true) {
    args.push('--include-dirty');
  }
  if (executorConfig.dangerouslySkipPermissions) {
    args.push('--dangerously-skip-permissions');
  }
  if (executorConfig.model) {
    args.push('--model', executorConfig.model);
  }

  try {
    const { stdout } = await runFleetCli(bin.binPath, args, {
      ...options,
      timeoutMs: Number(options.dispatchTimeoutMs || 60_000),
    });
    const parsed = JSON.parse(String(stdout || '{}').trim() || '{}');
    const job = parsed.job || {};
    if (!job.job_id) {
      throw new Error('agy-fleet dispatch returned no job_id');
    }
    return {
      attempted: true,
      dispatched: true,
      fallbackToLocal: false,
      status: 'dispatched',
      executor: 'fleet',
      fleetJobId: String(job.job_id),
      fleetWorker: String(parsed.worker || selection.worker.name),
      fleetSyncMode: String(parsed.sync_mode || executorConfig.syncMode),
      fleetBranch: String(job.branch || `fleet/${job.job_id}`),
      fleetRoutingReason: `${classification.reason}; ${selection.reason}`,
      conversationId: String(job.conversation_id || ''),
      turnCount: Math.max(1, Number(job.turn_count || 1)),
      fleetRemoteRetained: true,
      error: '',
    };
  } catch (err) {
    const msg = err?.stderr?.trim() || err?.message || 'agy-fleet dispatch failed.';
    return {
      attempted: true,
      dispatched: false,
      fallbackToLocal: executorConfig.fallbackToLocal,
      executor: 'fleet',
      routingReason: `Fleet dispatch to "${selection.worker.name}" failed: ${msg}`,
      error: msg,
    };
  } finally {
    try {
      fs.unlinkSync(promptFile);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function normalizeFleetSteps(rawSteps, maxSteps = 20) {
  if (!Array.isArray(rawSteps)) return [];
  const cap = Math.max(1, Math.min(50, Number(maxSteps || 20)));
  return rawSteps
    .filter((s) => s && typeof s === 'object')
    .slice(-cap)
    .map((s) => ({
      timestamp: String(s.timestamp || s.Timestamp || '').trim(),
      event: String(s.event || s.Event || '').trim(),
      ...(Number.isFinite(Number(s.step_index ?? s.stepIndex))
        ? { stepIndex: Number(s.step_index ?? s.stepIndex) }
        : {}),
      stepType: String(s.step_type || s.stepType || '').trim(),
      state: String(s.state || s.State || '').trim(),
      toolName: String(s.tool_name || s.toolName || '').trim(),
      summary: String(s.summary || s.Summary || '').trim().slice(0, 280),
    }));
}

function parseFleetRawEventLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== 'object') return null;
    const step = obj.step_update && typeof obj.step_update === 'object' ? obj.step_update : null;
    return {
      timestamp: String(obj.timestamp || obj.time || '').trim(),
      event: String(obj.event || obj.type || 'event').trim(),
      status: String(obj.status || '').trim(),
      stepType: String(step?.step_type || obj.step_type || '').trim(),
      state: String(step?.state || obj.state || '').trim(),
      toolName: String(step?.tool_name || obj.tool_name || '').trim(),
      summary: String(
        step?.summary || obj.summary || obj.message || obj.error || obj.response || '',
      )
        .trim()
        .slice(0, 280),
    };
  } catch {
    return {
      timestamp: '',
      event: 'raw',
      status: '',
      stepType: '',
      state: '',
      toolName: '',
      summary: trimmed.slice(0, 280),
    };
  }
}

/**
 * Sends a multi-turn follow-up prompt directly to an existing retained agy-fleet job
 * (`agy-fleet continue <job-id>`) so the worker resumes in its warm conversation and worktree.
 */
export async function continueFleetBuild(build = {}, prompt = '', executorConfig = {}, options = {}) {
  const jobId = String(build.fleetJobId || '').trim();
  const worker = String(build.fleetWorker || '').trim();
  const cleanPrompt = String(prompt || '').trim();
  if (!jobId) {
    return {
      ok: false,
      attempted: false,
      continued: false,
      dispatched: false,
      fallbackToDispatch: true,
      error: 'Missing fleetJobId',
    };
  }
  if (!cleanPrompt) {
    return {
      ok: false,
      attempted: false,
      continued: false,
      dispatched: false,
      fallbackToDispatch: false,
      error: 'Follow-up prompt is required.',
    };
  }
  if (!isFleetExecAllowedInEnv(options)) {
    return {
      ok: false,
      attempted: false,
      continued: false,
      dispatched: false,
      fallbackToDispatch: false,
      error: 'Fleet execution disabled in test environment.',
    };
  }
  const cfg = normalizeExecutorConfig(executorConfig);
  const bin = resolveFleetBinary(cfg, options);
  if (!bin.ok) {
    return {
      ok: false,
      attempted: true,
      continued: false,
      dispatched: false,
      fallbackToDispatch: false,
      error: bin.error,
    };
  }

  const args = [
    'continue',
    jobId,
    '--prompt',
    cleanPrompt,
    '--timeout',
    `${cfg.timeoutSeconds}s`,
    '--json',
  ];
  if (worker) {
    args.push('--worker', worker);
  }
  if (cfg.dangerouslySkipPermissions) {
    args.push('--dangerously-skip-permissions');
  }
  if (cfg.model) {
    args.push('--model', cfg.model);
  }

  try {
    const { stdout } = await runFleetCli(bin.binPath, args, {
      ...options,
      timeoutMs: Number(options.continueTimeoutMs || 30_000),
    });
    const rec = JSON.parse(String(stdout || '{}').trim() || '{}');
    const resolvedJobId = String(rec.job_id || jobId).trim();
    const resolvedWorker = String(rec.worker_name || worker).trim();
    const prevTurns = Math.max(1, Number(build.fleetTurnCount || 1));
    const turnCount = Math.max(prevTurns + 1, Number(rec.turn_count || prevTurns + 1));
    return {
      ok: true,
      attempted: true,
      continued: true,
      dispatched: true,
      fallbackToDispatch: false,
      status: 'dispatched',
      executor: 'fleet',
      fleetJobId: resolvedJobId,
      fleetWorker: resolvedWorker,
      fleetBranch: String(rec.branch || build.fleetBranch || `fleet/${resolvedJobId}`),
      conversationId: String(rec.conversation_id || build.conversationId || ''),
      turnCount,
      remoteStatus: String(rec.status || 'running'),
      fleetRemoteRetained: true,
      error: '',
    };
  } catch (err) {
    const msg = err?.stderr?.trim() || err?.message || 'agy-fleet continue failed.';
    const alreadyRunning = /\b(already running|job is running|still running|409)\b/i.test(msg);
    return {
      ok: false,
      attempted: true,
      continued: false,
      dispatched: false,
      alreadyRunning,
      fallbackToDispatch: !alreadyRunning,
      error: msg,
    };
  }
}

export async function pollFleetBuildStatus(build = {}, executorConfig = {}, options = {}) {
  const jobId = String(build.fleetJobId || '').trim();
  const worker = String(build.fleetWorker || '').trim();
  if (!jobId) {
    return { ok: false, status: 'invalid_id', isTerminal: false, notFound: false, error: 'Missing fleetJobId' };
  }
  if (!isFleetExecAllowedInEnv(options)) {
    return {
      ok: false,
      status: 'disabled',
      isTerminal: false,
      notFound: false,
      error: 'Fleet disabled in test environment.',
    };
  }
  const bin = resolveFleetBinary(executorConfig, options);
  if (!bin.ok) {
    return { ok: false, status: 'unavailable', isTerminal: false, notFound: false, error: bin.error };
  }
  const args = ['status', jobId, '--json'];
  if (worker) args.push('--worker', worker);

  try {
    const { stdout } = await runFleetCli(bin.binPath, args, {
      ...options,
      timeoutMs: Number(options.pollTimeoutMs || 10_000),
    });
    const rec = JSON.parse(String(stdout || '{}').trim() || '{}');
    const status = String(rec.status || '').trim();
    const isTerminal = status === 'done' || status === 'failed' || status === 'cancelled';
    const usage = rec.usage && typeof rec.usage === 'object' ? rec.usage : {};
    return {
      ok: true,
      status,
      isTerminal,
      notFound: false,
      workerName: String(rec.worker_name || worker || ''),
      turnCount: Math.max(0, Number(rec.turn_count || 0)),
      commitsAhead: Number(rec.commits_ahead || 0),
      headSha: String(rec.head_sha || ''),
      conversationId: String(rec.conversation_id || ''),
      durationSeconds: Number(rec.duration_seconds || 0),
      diffStat: String(rec.diff_stat || '').slice(0, 4000),
      response: String(rec.response || '').slice(0, 4000),
      stderrTail: String(rec.stderr_tail || '').slice(-2000),
      updatedAt: String(rec.updated_at || ''),
      finishedAt: String(rec.finished_at || ''),
      recentSteps: normalizeFleetSteps(rec.recent_steps, 20),
      error: String(rec.error || ''),
      usage: {
        inputTokens: Number(usage.input_tokens || 0),
        outputTokens: Number(usage.output_tokens || 0),
        thinkingTokens: Number(usage.thinking_tokens || 0),
        cacheReadTokens: Number(usage.cache_read_tokens || 0),
        totalTokens: Number(usage.total_tokens || 0),
      },
    };
  } catch (err) {
    const msg = err?.stderr?.trim() || err?.message || 'Failed to query fleet job status.';
    const notFound = /\b(not found|404)\b/i.test(msg);
    return {
      ok: false,
      status: notFound ? 'not_found' : 'poll_error',
      isTerminal: false,
      notFound,
      error: msg,
    };
  }
}

/**
 * Retrieves live or completed remote fleet telemetry, recent tool steps, diff stat,
 * and (for terminal jobs when requested) replayed NDJSON event lines without ever
 * blocking on an active SSE stream.
 */
export async function fetchFleetBuildLogs(build = {}, executorConfig = {}, options = {}) {
  const jobId = String(build.fleetJobId || '').trim();
  const worker = String(build.fleetWorker || '').trim();
  if (!jobId) {
    return { ok: false, available: false, cleanedUp: false, error: 'Proposal has no fleetJobId.' };
  }
  const cachedSteps = normalizeFleetSteps(build.fleetRecentSteps, 20);
  const cachedDiffStat = String(build.fleetDiffStat || '');
  const cachedTurns = Math.max(0, Number(build.fleetTurnCount || 0));

  const statusRes = await pollFleetBuildStatus(build, executorConfig, options);
  if (!statusRes.ok) {
    if (statusRes.notFound || build.fleetRemoteCleanedAt) {
      return {
        ok: true,
        available: false,
        cleanedUp: true,
        jobId,
        worker,
        status: 'cleaned_up',
        isTerminal: true,
        turnCount: cachedTurns,
        commitsAhead: 0,
        headSha: String(build.fleetHeadSha || ''),
        durationSeconds: 0,
        usage: null,
        diffStat: cachedDiffStat,
        response: '',
        stderrTail: '',
        error: '',
        recentSteps: cachedSteps,
        rawEvents: [],
        updatedAt: String(build.fleetLastUpdatedAt || build.fleetCollectedAt || ''),
        message: 'Remote fleet job was cleaned up or expired on the worker; follow-ups will re-sync from this local worktree.',
      };
    }
    return {
      ok: false,
      available: false,
      cleanedUp: false,
      jobId,
      worker,
      status: statusRes.status || 'poll_error',
      isTerminal: false,
      turnCount: cachedTurns,
      recentSteps: cachedSteps,
      diffStat: cachedDiffStat,
      rawEvents: [],
      error: statusRes.error || 'Could not reach remote fleet worker.',
    };
  }

  let rawEvents = [];
  const wantRaw =
    statusRes.isTerminal &&
    (options.includeRawEvents === true || statusRes.recentSteps.length === 0);
  if (wantRaw && isFleetExecAllowedInEnv(options)) {
    const bin = resolveFleetBinary(executorConfig, options);
    if (bin.ok) {
      const logArgs = ['logs', jobId];
      if (statusRes.workerName || worker) {
        logArgs.push('--worker', statusRes.workerName || worker);
      }
      try {
        const { stdout } = await runFleetCli(bin.binPath, logArgs, {
          ...options,
          timeoutMs: Number(options.logsTimeoutMs || 4000),
        });
        const maxEvents = Math.max(1, Math.min(100, Number(options.maxEvents || 50)));
        rawEvents = String(stdout || '')
          .split(/\r?\n/)
          .filter((l) => l.trim())
          .slice(-maxEvents)
          .map(parseFleetRawEventLine)
          .filter(Boolean);
      } catch {
        // Non-fatal: live status + recentSteps still returned cleanly.
      }
    }
  }

  return {
    ok: true,
    available: true,
    cleanedUp: false,
    jobId,
    worker: statusRes.workerName || worker,
    status: statusRes.status,
    isTerminal: statusRes.isTerminal,
    turnCount: statusRes.turnCount || cachedTurns,
    commitsAhead: statusRes.commitsAhead,
    headSha: statusRes.headSha || String(build.fleetHeadSha || ''),
    durationSeconds: statusRes.durationSeconds,
    usage: statusRes.usage,
    diffStat: statusRes.diffStat || cachedDiffStat,
    response: statusRes.response,
    stderrTail: statusRes.stderrTail,
    error: statusRes.error,
    recentSteps: statusRes.recentSteps.length > 0 ? statusRes.recentSteps : cachedSteps,
    rawEvents,
    updatedAt: statusRes.updatedAt || String(build.fleetLastUpdatedAt || ''),
    finishedAt: statusRes.finishedAt || '',
    message: '',
  };
}

/**
 * Downloads the finished fleet job's delta git bundle and imports its commits cleanly
 * onto the local speculative worktree branch (`build.branch` in `build.worktreePath`).
 * By default (`retainRemoteUntilResolved: true`), keeps the remote job/worktree alive
 * for warm `agy-fleet continue` follow-ups until terminal resolution or TTL sweep; pass
 * `options.cleanupRemote: true` to delete the remote worktree immediately.
 */
export async function collectFleetBuildIntoWorktree(build = {}, executorConfig = {}, options = {}) {
  const jobId = String(build.fleetJobId || '').trim();
  const worker = String(build.fleetWorker || '').trim();
  const repoRoot = String(build.repoRoot || '').trim();
  const worktreePath = String(build.worktreePath || '').trim();
  if (!jobId || !repoRoot || !worktreePath) {
    return { ok: false, error: 'Missing fleetJobId, repoRoot, or worktreePath for fleet collect.' };
  }
  const cfg = normalizeExecutorConfig(executorConfig);
  const bin = resolveFleetBinary(cfg, options);
  if (!bin.ok) {
    return { ok: false, error: bin.error };
  }

  const safeJob = jobId.replace(/[^a-zA-Z0-9._-]/g, '-');
  const tempBranch = `fleet/spec-import-${safeJob}`;
  const collectArgs = [
    'collect',
    jobId,
    '--repo',
    repoRoot,
    '--branch',
    tempBranch,
    '--force',
    '--json',
  ];
  if (worker) collectArgs.push('--worker', worker);

  try {
    const { stdout } = await runFleetCli(bin.binPath, collectArgs, {
      ...options,
      timeoutMs: Number(options.collectTimeoutMs || 60_000),
    });
    const summary = JSON.parse(String(stdout || '{}').trim() || '{}');
    const hasCommits = Boolean(summary.has_commits);
    const runGit =
      options.gitSpawnImpl ||
      ((cwd, gArgs) =>
        spawnSync('git', gArgs, {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        }));
    let headSha = String(summary.head_sha || '').trim();

    if (hasCommits) {
      const resetRes = runGit(worktreePath, ['reset', '--hard', `refs/heads/${tempBranch}`]);
      if (resetRes.status !== 0) {
        return {
          ok: false,
          error: `git reset --hard ${tempBranch} failed: ${String(resetRes.stderr || '').trim()}`,
        };
      }
      if (!headSha) {
        const rev = runGit(worktreePath, ['rev-parse', 'HEAD']);
        if (rev.status === 0) headSha = String(rev.stdout || '').trim();
      }
      runGit(repoRoot, ['branch', '-D', tempBranch]);
    } else if (!headSha) {
      const rev = runGit(worktreePath, ['rev-parse', 'HEAD']);
      if (rev.status === 0) headSha = String(rev.stdout || '').trim();
    }

    const shouldCleanupRemote =
      typeof options.cleanupRemote === 'boolean'
        ? options.cleanupRemote
        : !cfg.retainRemoteUntilResolved;
    let cleanedRemote = false;
    if (shouldCleanupRemote) {
      try {
        const cleanArgs = ['cleanup', jobId];
        if (worker) cleanArgs.push('--worker', worker);
        await runFleetCli(bin.binPath, cleanArgs, { ...options, timeoutMs: 10_000 });
        cleanedRemote = true;
      } catch {
        cleanedRemote = false;
      }
    }

    return {
      ok: true,
      hasCommits,
      headSha,
      commitLog: String(summary.commit_log || ''),
      cleanedRemote,
      remoteRetained: !cleanedRemote,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.stderr?.trim() || err?.message || 'Failed to collect fleet build.',
    };
  }
}

function sanitizeRepoSegment(raw = '') {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned.length > 63 ? cleaned.slice(0, 63) : cleaned;
}

export function resolveRepoKeyHint(repoRoot = '') {
  const dir = String(repoRoot || '').trim();
  if (!dir) return '';
  try {
    const res = spawnSync('git', ['remote', 'get-url', 'origin'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 2000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    if (res.status === 0 && res.stdout) {
      let s = String(res.stdout).trim().replace(/\.git$/i, '').replace(/\/+$/, '');
      if (s.startsWith('git@') && s.includes(':')) {
        s = s.slice(s.indexOf(':') + 1);
      } else if (s.includes('://')) {
        const rest = s.slice(s.indexOf('://') + 3);
        const slash = rest.indexOf('/');
        if (slash > 0) s = rest.slice(slash + 1);
      }
      const parts = s.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
      if (parts.length >= 2) {
        const owner = sanitizeRepoSegment(parts[parts.length - 2]);
        const repo = sanitizeRepoSegment(parts[parts.length - 1]);
        if (owner && repo) {
          return `${owner}/${repo}`;
        }
      }
    }
  } catch {
    // non-fatal best-effort repo key hint
  }
  const base = sanitizeRepoSegment(path.basename(dir)) || 'repo';
  return `local/${base}`;
}

export async function cleanupFleetBuild(build = {}, executorConfig = {}, options = {}) {
  const jobId = String(build.fleetJobId || '').trim();
  const worker = String(build.fleetWorker || '').trim();
  if (!jobId || !isFleetExecAllowedInEnv(options)) return { ok: false };
  const bin = resolveFleetBinary(executorConfig, options);
  if (!bin.ok) return { ok: false };

  const workerArgs = worker ? ['--worker', worker] : [];
  try {
    await runFleetCli(bin.binPath, ['cancel', jobId, ...workerArgs], { ...options, timeoutMs: 6000 });
  } catch {
    // ignore if already terminal
  }
  try {
    await runFleetCli(bin.binPath, ['cleanup', jobId, ...workerArgs], { ...options, timeoutMs: 8000 });
    return { ok: true, alreadyGone: false };
  } catch (err) {
    const msg = err?.stderr?.trim() || err?.message || '';
    if (/\b(not found|404)\b/i.test(msg)) {
      return { ok: true, alreadyGone: true };
    }
    return { ok: false, error: msg };
  }
}
