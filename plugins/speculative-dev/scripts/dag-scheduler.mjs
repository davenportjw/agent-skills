/**
 * Predictive AST-Aware DAG Scheduler & Fluid Handoff Engine (`dag-scheduler.mjs`)
 * ===============================================================================
 *
 * Phase 3 of the Unified Work & Swarm Control Plane:
 *   1. Combines explicit backlog prerequisites (`dependsOn`), implicit AST & file
 *      overlap edges (`queryAstFootprint`), and live active streams (`swarm-monitor`)
 *      to pack conflict-free parallel execution waves (`Wave 1: Runnable now`,
 *      `Wave 2+: Waits on ...`, `Blocked`, `Held`).
 *   2. Predicts executor routing (`local` vs `fleet`) per item using `fleet-executor`
 *      classification plus per-proposal `executorPreference` (`auto|local|fleet`).
 *   3. Provides collision-aware work-stealing queue selection for `drainBuildQueue`
 *      so colliding queued builds defer cleanly while independent queued slices run.
 *   4. Builds rich read-only context bundles for bidirectional Human <-> Background
 *      Worktree <-> Fleet handoffs and takeovers.
 */
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { queryAstBlastAndTests, queryAstFootprint } from './ast-graph-bridge.mjs';
import { classifyProposalForFleet, normalizeExecutorConfig } from './fleet-executor.mjs';
import { getBudgetSnapshot, getOrderedBuildQueue, normalizeIdeaSize } from './ledger.mjs';
import { normalizeRepoRelativeFile, resolveRepoCanonicalKey } from './swarm-monitor.mjs';

export const VALID_EXECUTOR_PREFERENCES = new Set(['auto', 'local', 'fleet']);

const MAX_SCHEDULE_CANDIDATES = 48;
const MAX_WAVES = 6;
const MAX_AST_FOOTPRINT_LOOKUPS = 24;
const ACTIVE_STREAM_STATUSES = new Set(['active', 'running', 'building', 'verifying']);

export function normalizeExecutorPreference(raw) {
  const clean = String(raw || 'auto').trim().toLowerCase();
  return VALID_EXECUTOR_PREFERENCES.has(clean) ? clean : 'auto';
}

function intersectArrays(a = [], b = []) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return [];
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

function formatShortFileList(files = [], max = 2) {
  if (!Array.isArray(files) || files.length === 0) return '';
  const shown = files.slice(0, max).map((f) => {
    const raw = String(f || '');
    const hadTrailingSlash = raw.endsWith('/');
    const clean = raw.replace(/\/+$/, '');
    const parts = clean.split('/').filter(Boolean);
    const tailLen = hadTrailingSlash || !path.extname(clean) ? 3 : 2;
    const base = parts.length > tailLen ? parts.slice(-tailLen).join('/') : parts.join('/');
    return hadTrailingSlash && base ? `${base}/` : base || raw;
  });
  return files.length > max ? `${shown.join(', ')} +${files.length - max}` : shown.join(', ');
}

function findDirectoryContainmentOverlaps(aFiles = [], bFiles = []) {
  if (!Array.isArray(aFiles) || !Array.isArray(bFiles) || aFiles.length === 0 || bFiles.length === 0) {
    return [];
  }
  const overlaps = [];
  const seen = new Set();
  for (const rawA of aFiles) {
    const cleanA = String(rawA || '').replace(/\/+$/, '');
    if (!cleanA) continue;
    for (const rawB of bFiles) {
      const cleanB = String(rawB || '').replace(/\/+$/, '');
      if (!cleanB || cleanA === cleanB) continue;
      // In repo paths, if `cleanB` begins with `cleanA/`, `cleanA` is strictly a parent directory
      // of `cleanB` (works even for dotted directory names like `apps/my.app`).
      if (cleanB.startsWith(`${cleanA}/`)) {
        if (!seen.has(cleanB)) {
          seen.add(cleanB);
          overlaps.push(cleanB);
        }
      } else if (cleanA.startsWith(`${cleanB}/`)) {
        if (!seen.has(cleanA)) {
          seen.add(cleanA);
          overlaps.push(cleanA);
        }
      }
    }
  }
  return overlaps;
}

function normalizeFilesForRepo(rawFiles = [], repoPath = '') {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(rawFiles) ? rawFiles : []) {
    const norm = normalizeRepoRelativeFile(raw, repoPath);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function resolveItemFiles(item = {}, repoPath = '') {
  const combined = [
    ...(Array.isArray(item.files) ? item.files : []),
    ...(Array.isArray(item.targetFiles) ? item.targetFiles : []),
    ...(Array.isArray(item.activeFiles) ? item.activeFiles : []),
  ];
  return normalizeFilesForRepo(combined, repoPath);
}

/**
 * Predicts whether a proposal or work node should execute locally or on an
 * `agy-fleet` remote worker, honoring per-item `executorPreference` overrides.
 */
export function resolveEffectiveExecutorRoute(item = {}, config = {}) {
  const executorCfg = normalizeExecutorConfig(config?.executor);
  const preference = normalizeExecutorPreference(item?.executorPreference);
  const repoPath = String(item?.repoPath || '').trim();
  const classification = classifyProposalForFleet(
    {
      repoPath,
      repoName: item?.repoName || (repoPath ? path.basename(repoPath) : ''),
      files: resolveItemFiles(item, repoPath),
      testHint: item?.testHint || '',
      targetedTestCommand: item?.targetedTestCommand || '',
    },
    repoPath,
    executorCfg,
  );

  if (preference === 'local') {
    return {
      target: 'local',
      mode: executorCfg.mode,
      preference: 'local',
      eligibleForFleet: Boolean(classification.eligible),
      reason: 'Pinned to local worktree',
      requiredTags: [],
      requiredOS: '',
    };
  }

  if (preference === 'fleet') {
    return {
      target: 'fleet',
      mode: executorCfg.mode,
      preference: 'fleet',
      eligibleForFleet: Boolean(classification.eligible),
      reason: classification.eligible
        ? `Pinned to fleet (${classification.reason})`
        : `Pinned to fleet (override: ${classification.reason})`,
      requiredTags: classification.requiredTags || [],
      requiredOS: classification.requiredOS || executorCfg.fleetOS || 'linux',
    };
  }

  // preference === 'auto'
  if (executorCfg.mode === 'fleet') {
    return {
      target: 'fleet',
      mode: executorCfg.mode,
      preference: 'auto',
      eligibleForFleet: Boolean(classification.eligible),
      reason: classification.eligible
        ? classification.reason
        : `Fleet mode active (${classification.reason})`,
      requiredTags: classification.requiredTags || [],
      requiredOS: classification.requiredOS || executorCfg.fleetOS || 'linux',
    };
  }
  if (executorCfg.mode === 'hybrid') {
    if (classification.eligible) {
      return {
        target: 'fleet',
        mode: executorCfg.mode,
        preference: 'auto',
        eligibleForFleet: true,
        reason: classification.reason,
        requiredTags: classification.requiredTags || [],
        requiredOS: classification.requiredOS || executorCfg.fleetOS || 'linux',
      };
    }
    return {
      target: 'local',
      mode: executorCfg.mode,
      preference: 'auto',
      eligibleForFleet: false,
      reason: classification.reason || 'Requires local tooling',
      requiredTags: [],
      requiredOS: '',
    };
  }

  return {
    target: 'local',
    mode: executorCfg.mode,
    preference: 'auto',
    eligibleForFleet: Boolean(classification.eligible),
    reason: classification.eligible
      ? 'Local mode (fleet-eligible if switched)'
      : 'Local worktree',
    requiredTags: classification.requiredTags || [],
    requiredOS: classification.requiredOS || '',
  };
}

/**
 * Pure AST/file conflict check between any two schedulable items or streams.
 * Direct file overlaps are `high` severity; AST caller/callee or shared route
 * contract overlaps are `medium` severity.
 */
export function detectPairwiseItemConflict(a, b) {
  if (!a || !b) return null;
  if (!a.repoKey || !b.repoKey || a.repoKey !== b.repoKey) return null;
  if (a.proposalId && b.proposalId && a.proposalId === b.proposalId) return null;

  const aFiles = Array.isArray(a.files) ? a.files : Array.isArray(a.activeFiles) ? a.activeFiles : [];
  const bFiles = Array.isArray(b.files) ? b.files : Array.isArray(b.activeFiles) ? b.activeFiles : [];
  const directFiles = intersectArrays(aFiles, bFiles);
  if (directFiles.length > 0) {
    return {
      kind: 'direct_file',
      severity: 'high',
      overlapFiles: directFiles.slice(0, 6),
      overlapRoutes: [],
      summary: `Direct file overlap on ${formatShortFileList(directFiles)}`,
    };
  }

  const dirOverlaps = findDirectoryContainmentOverlaps(aFiles, bFiles);
  if (dirOverlaps.length > 0) {
    return {
      kind: 'directory_overlap',
      severity: 'high',
      overlapFiles: dirOverlaps.slice(0, 6),
      overlapRoutes: [],
      summary: `Directory/file overlap on ${formatShortFileList(dirOverlaps)}`,
    };
  }

  const aUp = a.astFootprint?.upstreamCallerFiles || [];
  const aDown = a.astFootprint?.downstreamCalleeFiles || [];
  const bUp = b.astFootprint?.upstreamCallerFiles || [];
  const bDown = b.astFootprint?.downstreamCalleeFiles || [];
  const aNeighbors = Array.from(new Set([...aUp, ...aDown]));
  const bNeighbors = Array.from(new Set([...bUp, ...bDown]));

  const aTouchesB = intersectArrays(aFiles, bNeighbors);
  const bTouchesA = intersectArrays(bFiles, aNeighbors);
  const semanticFiles = Array.from(new Set([...aTouchesB, ...bTouchesA]));
  const sharedRoutes = intersectArrays(
    a.astFootprint?.affectedRoutes || [],
    b.astFootprint?.affectedRoutes || [],
  );

  if (semanticFiles.length > 0 || sharedRoutes.length > 0) {
    return {
      kind: semanticFiles.length > 0 ? 'ast_caller' : 'shared_route',
      severity: 'medium',
      overlapFiles: semanticFiles.slice(0, 6),
      overlapRoutes: sharedRoutes.slice(0, 4),
      summary:
        semanticFiles.length > 0
          ? `AST caller/callee overlap on ${formatShortFileList(semanticFiles)}`
          : `Shared route contract (${sharedRoutes.slice(0, 2).join(', ')})`,
    };
  }

  return null;
}

/**
 * Collects active live streams (human chats, `/swarm` workers, `agy-fleet` jobs,
 * and currently building proposals) whose files/AST footprints form exclusion zones.
 */
export function collectActiveExclusionStreams(state = {}, monitor = null, options = {}) {
  const astFootprintImpl =
    typeof options.astFootprintImpl === 'function' ? options.astFootprintImpl : queryAstFootprint;
  const exclusions = [];
  const seenProposalIds = new Set();
  const seenStreamIds = new Set();
  let footprintBudget = MAX_AST_FOOTPRINT_LOOKUPS;

  const ensureFootprint = (repoPath, files, existing) => {
    if (existing && existing.available) return existing;
    if (!repoPath || !Array.isArray(files) || files.length === 0 || footprintBudget <= 0) {
      return existing || null;
    }
    footprintBudget -= 1;
    try {
      return astFootprintImpl(repoPath, files) || null;
    } catch {
      return null;
    }
  };

  for (const s of Array.isArray(monitor?.streams) ? monitor.streams : []) {
    if (!s || !s.id) continue;
    const status = String(s.status || '').toLowerCase();
    const isActiveKind =
      s.kind === 'human_chat' ||
      s.kind === 'swarm_worker' ||
      s.kind === 'fleet_job' ||
      s.kind === 'spec_build';
    if (!isActiveKind || !ACTIVE_STREAM_STATUSES.has(status)) continue;
    const repoPath = String(s.repoPath || '').trim();
    const repoKey = s.repoKey || (repoPath ? resolveRepoCanonicalKey(repoPath) : '');
    if (!repoKey) continue;
    const files = resolveItemFiles(s, repoPath);
    if (files.length === 0 && !(s.astFootprint?.directFiles?.length > 0)) continue;
    const mergedFiles = files.length > 0 ? files : normalizeFilesForRepo(s.astFootprint.directFiles, repoPath);
    const astFootprint = ensureFootprint(repoPath || repoKey, mergedFiles, s.astFootprint);
    exclusions.push({
      id: s.id,
      kind: s.kind,
      initiator: s.initiator || (s.kind === 'human_chat' ? 'human' : 'ai'),
      phase: s.phase || 'active',
      status,
      title: s.title || s.id,
      repoKey,
      repoPath: repoPath || repoKey,
      repoName: s.repoName || path.basename(repoKey),
      proposalId: s.proposalId || '',
      conversationId: s.conversationId || '',
      files: mergedFiles,
      astFootprint,
    });
    seenStreamIds.add(s.id);
    if (s.proposalId) seenProposalIds.add(s.proposalId);
  }

  // Also include any `building` proposals from `state.proposals` even if `monitor` was omitted
  for (const p of Array.isArray(state?.proposals) ? state.proposals : []) {
    if (!p || p.status !== 'building') continue;
    if (seenProposalIds.has(p.id)) continue;
    const repoPath = String(p.build?.repoRoot || p.repoPath || '').trim();
    const repoKey = repoPath ? resolveRepoCanonicalKey(repoPath) : '';
    if (!repoKey) continue;
    const files = resolveItemFiles(p, repoPath);
    if (files.length === 0) continue;
    const streamId = `build:${p.id}`;
    if (seenStreamIds.has(streamId)) continue;
    const astFootprint = ensureFootprint(repoPath, files, p.astFootprint);
    exclusions.push({
      id: streamId,
      kind: 'spec_build',
      initiator: 'ai',
      phase: 'building',
      status: 'building',
      title: p.title || p.id,
      repoKey,
      repoPath,
      repoName: p.repoName || path.basename(repoKey),
      proposalId: p.id,
      conversationId: String(p.build?.conversationId || ''),
      files,
      astFootprint,
    });
    seenStreamIds.add(streamId);
    seenProposalIds.add(p.id);
  }

  return exclusions;
}

function isOriginHandoffStreamNonBlocking(candidate, stream) {
  if (!candidate || !stream) return false;
  if (stream.kind !== 'human_chat' || !stream.conversationId) return false;
  const originConvId = String(candidate.handoffFromConversationId || '').trim();
  if (!originConvId || originConvId !== stream.conversationId) return false;
  // Once the user hands off a chat to background, only treat that same chat as colliding
  // if it is actively executing a tool right now.
  return stream.phase !== 'tool_running';
}

function formatStreamKindLabel(kind = '') {
  switch (kind) {
    case 'human_chat':
      return 'Human chat';
    case 'swarm_worker':
      return 'Swarm worker';
    case 'fleet_job':
      return 'Fleet job';
    case 'spec_build':
      return 'Active build';
    default:
      return 'Live stream';
  }
}

function findLiveConflictsForCandidate(candidate, exclusions = []) {
  const conflicts = [];
  for (const stream of exclusions) {
    if (isOriginHandoffStreamNonBlocking(candidate, stream)) continue;
    const hit = detectPairwiseItemConflict(candidate, stream);
    if (!hit) continue;
    conflicts.push({
      streamId: stream.id,
      streamKind: stream.kind,
      streamTitle: stream.title,
      kind: hit.kind,
      severity: hit.severity,
      overlapFiles: hit.overlapFiles,
      overlapRoutes: hit.overlapRoutes,
      summary: `${formatStreamKindLabel(stream.kind)} "${stream.title}" (${hit.summary})`,
    });
  }
  conflicts.sort((a, b) => (a.severity === 'high' ? 0 : 1) - (b.severity === 'high' ? 0 : 1));
  return conflicts;
}

function computeCandidatePriorityScore(cand) {
  let score = 0;
  // Manual queued items always rank highest, preserving FIFO order
  if (cand.kind === 'proposal' && cand.status === 'queued') {
    score += cand.queuePriority === 'manual' ? 10_000 : 5_000;
    score -= Math.min(4_000, Number(cand.queuePosition || 0) * 10);
  } else if (cand.kind === 'proposal') {
    score += 1_000;
    if (cand.pinned) score += 120;
    if (cand.sourceKind === 'human_handoff') score += 90;
    if (typeof cand.pAdopt === 'number' && Number.isFinite(cand.pAdopt)) {
      score += Math.round(cand.pAdopt * 100);
    }
  } else {
    // Unlinked Work Node
    score += 600;
    if (cand.priority === 1) score += 120;
    else if (cand.priority === 2) score += 60;
  }

  // Unblocking downstream tasks gets high leverage priority
  score += Math.min(200, Number(cand.unblocksCount || 0) * 35);

  // Favor smaller, cleaner slices when other signals tie
  const sizeBonus = { XS: 24, S: 16, M: 8, L: 2, XL: 0 };
  score += sizeBonus[cand.ideaSize] ?? 8;

  if (cand.heldByCollision) score -= 250;
  if (cand.heldByActiveThread) score -= 500;
  return score;
}

/**
 * Computes a deterministic, conflict-free multi-wave execution plan across active
 * Inbox proposals, open Federated Work Nodes, and live active streams.
 */
export function buildDagSchedule({
  state = {},
  config = {},
  monitor = null,
  workGraph = null,
  now = new Date(),
  astFootprintImpl = queryAstFootprint,
  maxCandidates = MAX_SCHEDULE_CANDIDATES,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const budget = getBudgetSnapshot(state, config, { now: nowDate });
  const exclusions = collectActiveExclusionStreams(state, monitor, { astFootprintImpl });
  const orderedQueue = getOrderedBuildQueue(state.proposals || []);
  const queuePosById = new Map(orderedQueue.map((p, i) => [p.id, i + 1]));

  let footprintBudget = MAX_AST_FOOTPRINT_LOOKUPS;
  const ensureFootprint = (repoPath, files, existing) => {
    if (existing && existing.available) return existing;
    if (!repoPath || !Array.isArray(files) || files.length === 0 || footprintBudget <= 0) {
      return existing || null;
    }
    footprintBudget -= 1;
    try {
      return astFootprintImpl(repoPath, files) || null;
    } catch {
      return null;
    }
  };

  // Index work nodes by ID and backlog item ID so proposals linked to a work node inherit `dependsOn`
  const wgNodes = Array.isArray(workGraph?.nodes) ? workGraph.nodes : [];
  const wgNodeById = new Map();
  const wgNodeByProposalId = new Map();
  const closedWorkNodeIds = new Set(
    (Array.isArray(workGraph?.recentClosed) ? workGraph.recentClosed : [])
      .map((r) => r?.nodeId)
      .filter(Boolean),
  );
  const doneBacklogIds = new Set();
  for (const repoEntry of Object.values(state?.backlog?.repos || {})) {
    for (const item of Array.isArray(repoEntry?.items) ? repoEntry.items : []) {
      if (item && (item.status === 'done' || item.status === 'completed' || item.status === 'dismissed')) {
        doneBacklogIds.add(item.id);
      }
    }
  }
  const adoptedProposalIds = new Set(
    (Array.isArray(state?.proposals) ? state.proposals : [])
      .filter((p) => p && (p.status === 'adopted' || p.status === 'merged'))
      .map((p) => p.id),
  );

  for (const node of wgNodes) {
    if (!node || !node.id) continue;
    wgNodeById.set(node.id, node);
    if (node.linkedProposal?.id) {
      wgNodeByProposalId.set(node.linkedProposal.id, node);
    }
  }

  const rawCandidates = [];
  const linkedWorkNodeIds = new Set();

  // 1. Proposals (`queued` and `proposed`)
  const activeProposals = (Array.isArray(state?.proposals) ? state.proposals : []).filter(
    (p) => p && (p.status === 'queued' || p.status === 'proposed'),
  );
  for (const p of activeProposals) {
    const repoPath = String(p.repoPath || '').trim();
    const repoKey = repoPath ? resolveRepoCanonicalKey(repoPath) : '';
    if (!repoKey) continue;
    const files = resolveItemFiles(p, repoPath);
    const linkedWg =
      (p.federatedNodeId ? wgNodeById.get(p.federatedNodeId) : null) ||
      wgNodeByProposalId.get(p.id) ||
      null;
    if (linkedWg?.id) linkedWorkNodeIds.add(linkedWg.id);

    const monitorStream = (Array.isArray(monitor?.streams) ? monitor.streams : []).find(
      (s) => s && s.proposalId === p.id,
    );
    const astFootprint = ensureFootprint(
      repoPath,
      files,
      monitorStream?.astFootprint || linkedWg?.astFootprint || p.astFootprint,
    );
    const ideaSize = normalizeIdeaSize(p.ideaSize) || linkedWg?.ideaSize || 'S';
    const executorRoute = resolveEffectiveExecutorRoute(
      { ...p, files, repoPath, repoName: p.repoName || path.basename(repoKey) },
      config,
    );
    const rawDeps = Array.from(
      new Set([
        ...(Array.isArray(p.dependsOn) ? p.dependsOn : []),
        ...(Array.isArray(linkedWg?.dependsOn) ? linkedWg.dependsOn : []),
      ]),
    );
    const pAdopt = p.gate?.effectivePAdopt ?? p.decision?.pAdopt ?? null;

    rawCandidates.push({
      scheduleId: `prop:${p.id}`,
      kind: 'proposal',
      proposalId: p.id,
      workNodeId: linkedWg?.id || p.federatedNodeId || '',
      backlogItemId: p.backlogItemId || linkedWg?.backlogItemId || '',
      title: p.title || p.id,
      repoKey,
      repoPath,
      repoName: p.repoName || path.basename(repoKey),
      status: p.status,
      sourceKind: p.sourceKind || '',
      ideaSize,
      pinned: Boolean(p.pinned),
      pAdopt: typeof pAdopt === 'number' ? pAdopt : null,
      priority: linkedWg?.priority || (p.pinned ? 1 : 2),
      queuePosition: queuePosById.get(p.id) || 0,
      queuePriority: p.queue?.priority === 'auto' ? 'auto' : p.status === 'queued' ? 'manual' : '',
      forNextDay: Boolean(p.queue?.forNextDay),
      heldByActiveThread: Boolean(p.status === 'proposed' && p.gate?.heldByActiveThread),
      heldByCollision: Boolean(p.status === 'proposed' && p.gate?.heldByCollision),
      holdReason: String(p.gate?.reason || '').trim(),
      handoffFromConversationId: String(
        p.handoffContext?.fromConversationId ||
          (p.sourceKind === 'human_handoff' && Array.isArray(p.sourceSessionIds) ? p.sourceSessionIds[0] : ''),
      ),
      executorPreference: normalizeExecutorPreference(p.executorPreference),
      executorRoute,
      files,
      astFootprint,
      rawDependsOn: rawDeps,
      blockedByExternal: Array.isArray(linkedWg?.blockedBy) ? linkedWg.blockedBy : [],
      unblocksCount: Number(linkedWg?.unblocksCount || 0),
    });
  }

  // 2. Unlinked open/blocked Federated Work Nodes
  for (const node of wgNodes) {
    if (!node || !node.id) continue;
    if (node.status === 'in_inbox' || node.status === 'closed') continue;
    if (linkedWorkNodeIds.has(node.id) || node.linkedProposal?.id) continue;
    const repoPath = String(node.repoPath || '').trim();
    const repoKey = repoPath ? resolveRepoCanonicalKey(repoPath) : '';
    if (!repoKey) continue;
    const files = resolveItemFiles(node, repoPath);
    const astFootprint = ensureFootprint(repoPath, files, node.astFootprint);
    const executorRoute = resolveEffectiveExecutorRoute(
      { ...node, files, repoPath, repoName: node.repoName || path.basename(repoKey) },
      config,
    );
    rawCandidates.push({
      scheduleId: `wn:${node.id}`,
      kind: 'work_node',
      proposalId: '',
      workNodeId: node.id,
      backlogItemId: node.backlogItemId || '',
      title: node.title || node.id,
      repoKey,
      repoPath,
      repoName: node.repoName || path.basename(repoKey),
      status: node.status || 'open',
      sourceKind: Array.isArray(node.sourceKinds) && node.sourceKinds[0] ? node.sourceKinds[0] : 'backlog',
      ideaSize: normalizeIdeaSize(node.ideaSize) || 'S',
      pinned: false,
      pAdopt: null,
      priority: Number(node.priority || 2),
      queuePosition: 0,
      queuePriority: '',
      forNextDay: false,
      heldByActiveThread: false,
      heldByCollision: false,
      holdReason: '',
      handoffFromConversationId: '',
      executorPreference: 'auto',
      executorRoute,
      files,
      astFootprint,
      rawDependsOn: Array.isArray(node.dependsOn) ? node.dependsOn : [],
      blockedByExternal: Array.isArray(node.blockedBy) ? node.blockedBy : [],
      unblocksCount: Number(node.unblocksCount || 0),
    });
  }

  const candidates = rawCandidates.slice(0, maxCandidates);

  // Build alias map so `dependsOn` references (proposalId, workNodeId, backlogItemId, or scheduleId) resolve cleanly
  const aliasToScheduleId = new Map();
  const candById = new Map();
  for (const c of candidates) {
    candById.set(c.scheduleId, c);
    aliasToScheduleId.set(c.scheduleId, c.scheduleId);
    if (c.proposalId) aliasToScheduleId.set(c.proposalId, c.scheduleId);
    if (c.workNodeId) aliasToScheduleId.set(c.workNodeId, c.scheduleId);
    if (c.backlogItemId) aliasToScheduleId.set(c.backlogItemId, c.scheduleId);
  }

  // Resolve explicit prerequisite edges & compute downstream unblocks counts
  const resolvedDepsById = new Map();
  const unresolvedExternalDepsById = new Map();
  const downstreamCount = new Map();

  for (const c of candidates) {
    const inPoolDeps = [];
    const extDeps = [];
    const seen = new Set();
    for (const depRaw of c.rawDependsOn) {
      const dep = String(depRaw || '').trim();
      if (!dep || seen.has(dep)) continue;
      seen.add(dep);
      if (closedWorkNodeIds.has(dep) || doneBacklogIds.has(dep) || adoptedProposalIds.has(dep)) {
        continue;
      }
      const targetId = aliasToScheduleId.get(dep);
      if (targetId && targetId !== c.scheduleId) {
        inPoolDeps.push(targetId);
        downstreamCount.set(targetId, (downstreamCount.get(targetId) || 0) + 1);
      } else {
        // Check if this external dependency is currently building (counts as active dep!)
        const activeBuild = (state.proposals || []).find(
          (p) =>
            p &&
            (p.status === 'building' || p.status === 'ready_branch') &&
            (p.id === dep || p.federatedNodeId === dep || p.backlogItemId === dep),
        );
        if (activeBuild) {
          extDeps.push({
            id: dep,
            label: `Active build "${activeBuild.title}"`,
            activeBuildId: activeBuild.id,
          });
        } else {
          extDeps.push({ id: dep, label: `Prerequisite "${dep}"` });
        }
      }
    }
    resolvedDepsById.set(c.scheduleId, inPoolDeps);
    unresolvedExternalDepsById.set(c.scheduleId, extDeps);
  }

  // Detect cycles in the explicit dependency graph using DFS coloring
  const cycleIds = new Set();
  const visitState = new Map(); // 0=unvisited, 1=visiting, 2=done
  const dfsCycle = (id, stack = []) => {
    const st = visitState.get(id) || 0;
    if (st === 2) return;
    if (st === 1) {
      const idx = stack.indexOf(id);
      for (const cyc of idx >= 0 ? stack.slice(idx) : [id]) cycleIds.add(cyc);
      return;
    }
    visitState.set(id, 1);
    for (const depId of resolvedDepsById.get(id) || []) {
      dfsCycle(depId, [...stack, id]);
    }
    visitState.set(id, 2);
  };
  for (const c of candidates) dfsCycle(c.scheduleId);

  // Annotate live conflicts, updated unblocksCount, and priority score
  for (const c of candidates) {
    c.unblocksCount = Math.max(c.unblocksCount, downstreamCount.get(c.scheduleId) || 0);
    c.liveConflicts = findLiveConflictsForCandidate(c, exclusions);
    c.priorityScore = computeCandidatePriorityScore(c);
  }

  const blocked = [];
  const held = [];
  const schedulable = [];

  for (const c of candidates) {
    const extDeps = unresolvedExternalDepsById.get(c.scheduleId) || [];
    if (cycleIds.has(c.scheduleId)) {
      blocked.push(formatScheduledItem(c, { waveIndex: 0, waitReasons: ['Dependency cycle detected'] }));
      continue;
    }
    if (extDeps.length > 0) {
      blocked.push(
        formatScheduledItem(c, {
          waveIndex: 0,
          waitReasons: extDeps.map((d) => `Waiting on ${d.label}`),
        }),
      );
      continue;
    }
    if (c.status === 'blocked' && (resolvedDepsById.get(c.scheduleId) || []).length === 0) {
      blocked.push(
        formatScheduledItem(c, {
          waveIndex: 0,
          waitReasons:
            c.blockedByExternal.length > 0
              ? c.blockedByExternal.map((b) => `Blocked by ${b}`)
              : ['Blocked by prerequisite'],
        }),
      );
      continue;
    }
    if (c.heldByActiveThread) {
      held.push(
        formatScheduledItem(c, {
          waveIndex: 0,
          waitReasons: [c.holdReason || 'Held while linked conversation thread is active'],
        }),
      );
      continue;
    }
    schedulable.push(c);
  }

  // Sort schedulable pool by priority score descending (deterministic tie-break by scheduleId)
  schedulable.sort((a, b) => {
    if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
    return a.scheduleId.localeCompare(b.scheduleId);
  });

  // Pack conflict-free topological waves
  const maxWaveWidth = Math.max(1, Number(budget.maxConcurrentBuilds || 2));
  const placedWaveById = new Map();
  const remaining = [...schedulable];
  const waves = [];

  for (let waveIndex = 1; waveIndex <= MAX_WAVES && remaining.length > 0; waveIndex += 1) {
    const waveItems = [];
    const waveRaw = [];
    const nextRemaining = [];
    const deferredNotes = new Map(); // scheduleId -> string[]

    for (const c of remaining) {
      // 1. Check explicit prerequisites: all must be in an earlier wave (< waveIndex)
      const deps = resolvedDepsById.get(c.scheduleId) || [];
      const pendingDeps = deps.filter((depId) => {
        const depWave = placedWaveById.get(depId);
        return !(depWave && depWave < waveIndex);
      });
      if (pendingDeps.length > 0) {
        const reasons = pendingDeps.map((depId) => {
          const depCand = candById.get(depId);
          return depCand ? `Waits on prerequisite "${depCand.title}"` : `Waits on ${depId}`;
        });
        deferredNotes.set(c.scheduleId, reasons);
        nextRemaining.push(c);
        continue;
      }

      // 2. Live stream exclusion: items colliding with a live stream cannot run in Wave 1
      if (waveIndex === 1 && c.liveConflicts.length > 0) {
        deferredNotes.set(
          c.scheduleId,
          c.liveConflicts.slice(0, 2).map((lc) => `Waits on ${lc.summary}`),
        );
        nextRemaining.push(c);
        continue;
      }

      // 3. Explicit manual collision hold (`heldByCollision`) stays out of Wave 1
      if (waveIndex === 1 && c.heldByCollision) {
        deferredNotes.set(c.scheduleId, [c.holdReason || 'Held due to active collision']);
        nextRemaining.push(c);
        continue;
      }

      // 4. Pairwise AST/file conflict with any item already packed into THIS wave
      let conflictWithWaveItem = null;
      for (const existing of waveRaw) {
        const hit = detectPairwiseItemConflict(c, existing);
        if (hit) {
          conflictWithWaveItem = { existing, hit };
          break;
        }
      }
      if (conflictWithWaveItem) {
        deferredNotes.set(c.scheduleId, [
          `Serialized after Wave ${waveIndex} "${conflictWithWaveItem.existing.title}" (${conflictWithWaveItem.hit.summary})`,
        ]);
        nextRemaining.push(c);
        continue;
      }

      // 5. Respect parallel wave width (`maxConcurrentBuilds`)
      if (waveRaw.length >= maxWaveWidth) {
        deferredNotes.set(c.scheduleId, [
          `Waits for open build slot (max ${maxWaveWidth} concurrent)`,
        ]);
        nextRemaining.push(c);
        continue;
      }

      // Pack into this wave!
      waveRaw.push(c);
      placedWaveById.set(c.scheduleId, waveIndex);

      const waitReasons = [];
      if (waveIndex > 1) {
        if (c.liveConflicts.length > 0) {
          for (const lc of c.liveConflicts.slice(0, 2)) {
            waitReasons.push(`Waits on ${lc.summary}`);
          }
        }
        if (c.heldByCollision && c.holdReason) {
          waitReasons.push(c.holdReason);
        }
        for (const depId of deps) {
          const depCand = candById.get(depId);
          if (depCand) {
            waitReasons.push(
              `Runs after Wave ${placedWaveById.get(depId)} prerequisite "${depCand.title}"`,
            );
          }
        }
        if (Array.isArray(c._prevDeferredReasons) && c._prevDeferredReasons.length > 0) {
          for (const prevReason of c._prevDeferredReasons) {
            if (!waitReasons.includes(prevReason)) {
              waitReasons.push(prevReason);
            }
          }
        }
      }

      waveItems.push(formatScheduledItem(c, { waveIndex, waitReasons }));
    }

    // Carry forward deferral reasons to next wave
    for (const rem of nextRemaining) {
      const reasons = deferredNotes.get(rem.scheduleId);
      if (reasons && reasons.length > 0) {
        rem._prevDeferredReasons = reasons;
      }
    }

    // If Wave 1 had zero immediately runnable items (e.g., everything collides with a live stream),
    // still emit an empty Wave 1 descriptor only when there are subsequent waves so Wave 2 stays
    // clearly marked as waiting on live streams!
    if (waveItems.length > 0) {
      const slotsFree = Math.max(0, Number(budget.concurrentSlotsRemaining || 0));
      const isRunnableNow = waveIndex === 1 && !budget.tokenLimitReached && slotsFree > 0;
      const launchableCount =
        waveIndex === 1 && !budget.tokenLimitReached ? Math.min(waveItems.length, slotsFree) : 0;
      const wave1Label = budget.tokenLimitReached
        ? 'Wave 1 · Ready next (daily AGY limit reached)'
        : slotsFree <= 0
          ? 'Wave 1 · Next up when a build slot frees'
          : launchableCount < waveItems.length
            ? `Wave 1 · ${launchableCount} of ${waveItems.length} can start now`
            : 'Wave 1 · Safe to run now';
      waves.push({
        id: `wave-${waveIndex}`,
        index: waveIndex,
        label: waveIndex === 1 ? wave1Label : `Wave ${waveIndex} · Runs next`,
        runnableNow: isRunnableNow,
        launchableCount,
        items: waveItems,
      });
    } else if (waveIndex === 1 && nextRemaining.length > 0) {
      // Nothing runnable in Wave 1 right now; proceed to pack Wave 2+ so the user sees why items are waiting.
    } else {
      // No progress possible in later wave (e.g., transitive dependency on a blocked node)
      for (const stuck of nextRemaining) {
        blocked.push(
          formatScheduledItem(stuck, {
            waveIndex: 0,
            waitReasons: stuck._prevDeferredReasons || ['Blocked by unsatisfied prerequisite'],
          }),
        );
      }
      break;
    }

    remaining.length = 0;
    remaining.push(...nextRemaining);
  }

  // Any overflow beyond MAX_WAVES goes into held/backlog overflow cleanly
  for (const extra of remaining) {
    held.push(
      formatScheduledItem(extra, {
        waveIndex: 0,
        waitReasons: extra._prevDeferredReasons || [`Deferred beyond Wave ${MAX_WAVES}`],
      }),
    );
  }

  const allScheduledItems = waves.flatMap((w) => w.items);
  const wave1 = waves.find((w) => w.index === 1) || null;
  const wave1Count = wave1 ? wave1.items.length : 0;
  const wave1LaunchableCount = wave1 ? wave1.launchableCount : 0;
  const deferredByLiveStreamCount = allScheduledItems.filter(
    (it) => it.waveIndex > 1 && it.liveConflicts.length > 0,
  ).length;
  const fleetRoutedCount = allScheduledItems.filter((it) => it.executorRoute?.target === 'fleet').length;
  const localRoutedCount = allScheduledItems.length - fleetRoutedCount;

  const slotsFree = Math.max(0, Number(budget.concurrentSlotsRemaining || 0));
  const availabilityReason = budget.tokenLimitReached
    ? 'Daily AGY token limit reached — new waves resume tomorrow.'
    : slotsFree <= 0
      ? `All ${maxWaveWidth} build slot${maxWaveWidth === 1 ? '' : 's'} currently running (${Number(budget.runningBuilds || 0)}/${maxWaveWidth}) — Wave 1 can launch once a slot frees.`
      : '';

  return {
    updatedAt: nowDate.toISOString(),
    maxConcurrentBuilds: maxWaveWidth,
    runningBuilds: Number(budget.runningBuilds || 0),
    slotsAvailable: slotsFree,
    tokenLimitReached: Boolean(budget.tokenLimitReached),
    canLaunchWaveNow: wave1LaunchableCount > 0,
    availabilityReason,
    activeExclusionsCount: exclusions.length,
    waves,
    blocked,
    held,
    summary: {
      totalScheduled: allScheduledItems.length,
      waveCount: waves.length,
      wave1Count,
      wave1LaunchableCount,
      deferredByLiveStreamCount,
      blockedCount: blocked.length,
      heldCount: held.length,
      fleetRoutedCount,
      localRoutedCount,
    },
  };
}

function formatScheduledItem(c, { waveIndex = 0, waitReasons = [] } = {}) {
  return {
    scheduleId: c.scheduleId,
    kind: c.kind,
    proposalId: c.proposalId || '',
    workNodeId: c.workNodeId || '',
    title: c.title,
    repoName: c.repoName,
    repoPath: c.repoPath,
    status: c.status,
    sourceKind: c.sourceKind,
    ideaSize: c.ideaSize,
    priority: c.priority,
    priorityScore: c.priorityScore,
    unblocksCount: c.unblocksCount,
    queuePosition: c.queuePosition || 0,
    executorPreference: c.executorPreference,
    executorRoute: c.executorRoute,
    files: c.files.slice(0, 6),
    astSummary: c.astFootprint?.summary || '',
    liveConflicts: c.liveConflicts || [],
    waveIndex,
    waitReasons: Array.from(new Set((waitReasons || []).filter(Boolean))).slice(0, 3),
  };
}

/**
 * Collision-aware work-stealing selector for `drainBuildQueue`.
 * Scans `orderedQueue` in priority order and returns the first queued proposal
 * that does not collide (direct file or AST caller/callee) with any currently
 * running build or active live stream.
 */
export function selectNextWorkStealingQueueItem({
  orderedQueue = [],
  state = {},
  monitor = null,
  astFootprintImpl = queryAstFootprint,
  force = false,
} = {}) {
  const queue = Array.isArray(orderedQueue) ? orderedQueue : [];
  if (queue.length === 0) {
    return { selected: null, workStolen: false, deferred: [] };
  }
  if (force) {
    return { selected: queue[0], workStolen: false, deferred: [] };
  }

  const exclusions = collectActiveExclusionStreams(state, monitor, { astFootprintImpl });
  if (exclusions.length === 0) {
    return { selected: queue[0], workStolen: false, deferred: [] };
  }

  const deferred = [];
  let footprintBudget = MAX_AST_FOOTPRINT_LOOKUPS;

  for (let i = 0; i < queue.length; i += 1) {
    const p = queue[i];
    if (!p) continue;
    if (p.queue?.ignoreCollision === true) {
      return { selected: p, workStolen: i > 0, deferred };
    }
    const repoPath = String(p.repoPath || '').trim();
    const repoKey = repoPath ? resolveRepoCanonicalKey(repoPath) : '';
    const files = resolveItemFiles(p, repoPath);
    let astFootprint = p.astFootprint || null;
    if (!astFootprint?.available && repoPath && files.length > 0 && footprintBudget > 0) {
      footprintBudget -= 1;
      try {
        astFootprint = astFootprintImpl(repoPath, files) || null;
      } catch {
        astFootprint = null;
      }
    }
    const candidate = {
      proposalId: p.id,
      repoKey,
      files,
      astFootprint,
      handoffFromConversationId: String(
        p.handoffContext?.fromConversationId ||
          (p.sourceKind === 'human_handoff' && Array.isArray(p.sourceSessionIds) ? p.sourceSessionIds[0] : ''),
      ),
    };
    const conflicts = findLiveConflictsForCandidate(candidate, exclusions);
    if (conflicts.length === 0) {
      return { selected: p, workStolen: i > 0, deferred };
    }
    const top = conflicts[0];
    deferred.push({
      proposalId: p.id,
      reason: `Deferred: overlaps with ${top.summary}`,
      streamId: top.streamId,
      streamTitle: top.streamTitle,
      kind: top.kind,
      overlapFiles: top.overlapFiles,
    });
  }

  return { selected: null, workStolen: false, deferred };
}

function runGitReadOnly(cwd, args, timeout = 3000) {
  if (!cwd) return '';
  try {
    return String(
      execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout,
        maxBuffer: 256 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      }) || '',
    ).replace(/\r?\n$/, '');
  } catch {
    return '';
  }
}

/**
 * Captures a strictly read-only context bundle from a live human working tree
 * (current branch, uncommitted file list, concise diff stat, AST blast/targeted
 * tests, and matching Work Node) when handing a chat off to a background worktree.
 */
export function buildHandoffContextSnapshot({
  repoPath = '',
  branch = '',
  files = [],
  conversationId = '',
  notes = '',
  workGraph = null,
  astBlastImpl = queryAstBlastAndTests,
  now = new Date(),
} = {}) {
  const cleanRepo = String(repoPath || '').trim();
  const detectedBranch = (branch || runGitReadOnly(cleanRepo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const porcelain = runGitReadOnly(cleanRepo, ['status', '--porcelain']);
  const dirtyFiles = [];
  const seenDirty = new Set();
  for (const line of porcelain.split('\n')) {
    if (!line || line.length < 4) continue;
    let rel = line.slice(3).trim();
    const arrow = rel.indexOf(' -> ');
    if (arrow !== -1) rel = rel.slice(arrow + 4).trim();
    rel = rel.replace(/^"|"$/g, '');
    const norm = normalizeRepoRelativeFile(rel, cleanRepo);
    if (norm && !seenDirty.has(norm)) {
      seenDirty.add(norm);
      dirtyFiles.push(norm);
    }
  }
  const diffStatRaw = runGitReadOnly(cleanRepo, ['diff', '--stat', '--no-color']);
  const diffStat = diffStatRaw
    ? diffStatRaw.split('\n').slice(0, 8).join('\n').slice(0, 600)
    : '';

  const targetFiles = normalizeFilesForRepo(
    [...(Array.isArray(files) ? files : []), ...dirtyFiles],
    cleanRepo,
  ).slice(0, 12);

  let targetedTestCommand = '';
  let astSummary = '';
  if (cleanRepo && targetFiles.length > 0 && typeof astBlastImpl === 'function') {
    try {
      const blast = astBlastImpl(cleanRepo, targetFiles);
      if (blast) {
        targetedTestCommand = String(blast.targetedTestCommand || '').trim();
        astSummary = String(blast.blastRadius?.summary || blast.summary || '').trim();
      }
    } catch {
      // optional enrichment
    }
  }

  let linkedWorkNodeId = '';
  if (workGraph && Array.isArray(workGraph.nodes) && targetFiles.length > 0) {
    const repoKey = cleanRepo ? resolveRepoCanonicalKey(cleanRepo) : '';
    const fileSet = new Set(targetFiles);
    const match = workGraph.nodes.find((n) => {
      if (!n || n.status === 'closed') return false;
      const nKey = n.repoPath ? resolveRepoCanonicalKey(n.repoPath) : '';
      if (repoKey && nKey && nKey !== repoKey) return false;
      return Array.isArray(n.files) && n.files.some((f) => fileSet.has(f));
    });
    if (match) linkedWorkNodeId = match.id;
  }

  return {
    fromConversationId: String(conversationId || '').trim(),
    capturedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    branch: detectedBranch === 'HEAD' ? '' : detectedBranch,
    dirtyFiles: dirtyFiles.slice(0, 12),
    diffStat,
    targetFiles,
    targetedTestCommand,
    astSummary,
    linkedWorkNodeId,
    notes: String(notes || '').trim().slice(0, 800),
  };
}

/**
 * Builds a rich, read-only takeover brief when moving an AI background worktree
 * build back into a live interactive human Antigravity chat.
 */
export function buildTakeoverBrief({
  proposal = {},
  worktreePath = '',
  branch = '',
  baseCommit = '',
} = {}) {
  const wt = String(worktreePath || proposal?.build?.worktreePath || '').trim();
  const br = String(branch || proposal?.build?.branch || proposal?.branchContext || '').trim();
  const base = String(baseCommit || proposal?.build?.baseCommit || '').trim();

  const dirtyShort = wt ? runGitReadOnly(wt, ['status', '--short']) : '';
  const dirtyFiles = dirtyShort
    ? dirtyShort
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 12)
    : [];
  const committedDiffStat =
    wt && base ? runGitReadOnly(wt, ['diff', '--stat', '--no-color', `${base}..HEAD`]) : '';
  const recentCommits =
    wt && base ? runGitReadOnly(wt, ['log', '-n', '5', '--oneline', `${base}..HEAD`]) : '';

  const handoffCommand = wt
    ? `cd ${JSON.stringify(wt)} && git status`
    : br
      ? `git checkout ${JSON.stringify(br)}`
      : '';

  const lines = [
    `Taking over speculative build "${proposal.title || proposal.id}" directly in this conversation.`,
    wt ? `Worktree: ${wt}` : '',
    br ? `Branch: ${br}` : '',
    proposal.build?.executor === 'fleet' && proposal.build?.fleetWorker
      ? `Executor: agy-fleet worker "${proposal.build.fleetWorker}" (job ${proposal.build.fleetJobId || 'unknown'})`
      : '',
    proposal.build?.verifyReason ? `Latest check note: ${proposal.build.verifyReason}` : '',
    proposal.targetedTestCommand ? `Targeted tests: ${proposal.targetedTestCommand}` : '',
    proposal.astBlastRadius?.summary ? `AST blast radius: ${proposal.astBlastRadius.summary}` : '',
    proposal.federatedNodeId ? `Linked Work Node: ${proposal.federatedNodeId}` : '',
    recentCommits ? `Commits on branch:\n${recentCommits}` : '',
    committedDiffStat ? `Committed diff summary:\n${committedDiffStat.slice(0, 600)}` : '',
    dirtyFiles.length > 0 ? `Uncommitted changes in worktree:\n${dirtyFiles.join('\n')}` : '',
    'Inspect git status and diff in the worktree and continue from the current state.',
  ].filter(Boolean);

  const summaryParts = [];
  if (br) summaryParts.push(br);
  if (recentCommits) {
    const n = recentCommits.split('\n').filter(Boolean).length;
    summaryParts.push(`${n} commit${n === 1 ? '' : 's'}`);
  }
  if (dirtyFiles.length > 0) {
    summaryParts.push(`${dirtyFiles.length} uncommitted`);
  }

  return {
    prompt: lines.join('\n\n'),
    summary: summaryParts.join(' · ') || 'Ready for chat takeover',
    dirtyFiles,
    committedDiffStat: committedDiffStat.slice(0, 600),
    recentCommits,
    handoffCommand,
  };
}
