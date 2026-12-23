/**
 * Mobile & Chat Mission Control Card Renderer (`chat-card.mjs`)
 * =============================================================
 *
 * Generates compact, mobile-responsive (`<= 420px`, 360px-safe) inline HTML
 * widgets for Antigravity `<agent-embed>` inside chat or `ask_question` cards,
 * plus context-aware 1-tap `suggestedActions` for phone/chat triage.
 *
 * Strictly obeys Generative UI constraints:
 *   - Allowlisted gstatic Tailwind CSS only (zero external CDNs).
 *   - Flush transparent body (`bg-transparent text-[var(--foreground)] p-0 m-0`).
 *   - Semantic theme variables only (`--foreground`, `--muted-foreground`,
 *     `--card`, `--card-border`, `--primary`, `--success`, `--warning`, `--error`).
 *   - No `h-screen` / `100vh`, no nested `overflow-y-auto` scroll boxes,
 *     minimum `12px` (`text-xs`) text, 100% HTML-escaped content.
 */
import fs from 'node:fs';
import path from 'node:path';

export function escapeHtml(raw = '') {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(raw = '', max = 52) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ');
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1))}…`;
}

function matchesRepoFilter(item, repoFilter = '') {
  const clean = String(repoFilter || '').trim().toLowerCase();
  if (!clean) return true;
  const filterBase = path.basename(clean).toLowerCase();
  const rn = String(item?.repoName || '').trim().toLowerCase();
  const rp = String(item?.repoPath || '').trim();
  const base = rp ? path.basename(rp).toLowerCase() : '';
  return (
    rn === clean ||
    (filterBase && rn === filterBase) ||
    base === clean ||
    (filterBase && base === filterBase) ||
    rp.toLowerCase() === clean
  );
}

function formatPhaseBadge(stream = {}) {
  const p = String(stream.phase || 'idle').toLowerCase();
  if (p === 'needs_you') return { label: 'Needs you', tone: 'warning' };
  if (p === 'interrupted') return { label: 'Paused', tone: 'warning' };
  if (p === 'tool_running') return { label: stream.toolName ? `Running ${truncateText(stream.toolName, 14)}` : 'Running tool', tone: 'success' };
  if (p === 'thinking') return { label: 'Thinking', tone: 'primary' };
  if (p === 'building') return { label: 'Building', tone: 'success' };
  if (p === 'verifying') return { label: 'Checking', tone: 'primary' };
  if (p === 'ready') return { label: 'Ready', tone: 'success' };
  return { label: 'Idle', tone: 'muted' };
}

function formatAiKindLabel(stream = {}) {
  if (stream.kind === 'swarm_worker') return stream.swarmName ? `Subagent · ${truncateText(stream.swarmName, 14)}` : 'Subagent';
  if (stream.kind === 'fleet_job') return stream.workerName ? `Fleet · ${truncateText(stream.workerName, 12)}` : 'Fleet';
  return 'AI Build';
}

/**
 * Builds a compact, filtered Mission Control summary and context-aware
 * 1-tap `suggestedActions` for chat & mobile `ask_question` flows.
 */
export function buildMissionControlChatSummary({
  state = {},
  config = {},
  monitor = null,
  mergeTrain = null,
  scheduler = null,
  workGraph = null,
  repo = '',
} = {}) {
  const repoFilter = String(repo || '').trim();
  const proposals = (Array.isArray(state.proposals) ? state.proposals : []).filter(
    (p) => p && matchesRepoFilter(p, repoFilter),
  );
  const activeProposals = proposals.filter(
    (p) => !['adopted', 'discarded', 'flushed_red', 'stale'].includes(p.status),
  );
  const inboxProposals = activeProposals.filter((p) => p.status === 'proposed');
  const queuedProposals = activeProposals.filter((p) => p.status === 'queued');
  const buildingProposals = activeProposals.filter((p) => p.status === 'building');
  const readyProposals = activeProposals.filter((p) => p.status === 'ready_branch');
  const attentionBuilds = buildingProposals.filter(
    (p) =>
      p.build?.autoVerifyStatus === 'needs_attention' ||
      p.build?.recoveryState === 'interrupted_on_restart' ||
      p.build?.recoveryState === 'worktree_missing',
  );

  const allStreams = (Array.isArray(monitor?.streams) ? monitor.streams : []).filter(
    (s) => s && s.status !== 'queued' && matchesRepoFilter(s, repoFilter),
  );
  const liveHuman = allStreams.filter(
    (s) => (s.driver === 'human' || s.kind === 'human_chat') && s.phase !== 'recent' && s.phase !== 'idle',
  );
  const recentHuman = allStreams.filter(
    (s) => (s.driver === 'human' || s.kind === 'human_chat') && (s.phase === 'recent' || s.phase === 'idle'),
  );
  const liveAi = allStreams.filter((s) => s.driver === 'ai' || s.kind !== 'human_chat');
  const waitingStreams = allStreams.filter((s) => s.phase === 'needs_you' || s.phase === 'interrupted');

  const allCollisions = (Array.isArray(monitor?.collisions) ? monitor.collisions : []).filter(
    (c) => c && matchesRepoFilter(c, repoFilter),
  );
  const liveCollisions = allCollisions.filter((c) => c.isLive === true);
  const deferredOverlaps = allCollisions.filter((c) => c.isLive === false).length;

  const trainItems = (Array.isArray(mergeTrain?.items) ? mergeTrain.items : []).filter((it) =>
    matchesRepoFilter(it, repoFilter),
  );
  const trainClean = trainItems.filter((i) => i.status === 'clean' || i.status === 'already_merged').length;
  const trainNeedsHeal = trainItems.filter((i) => i.status === 'needs_heal' || i.status === 'checks_stale').length;
  const trainNeedsAudit = trainItems.filter((i) => i.status === 'needs_audit').length;
  const trainConflicted = trainItems.filter((i) => i.status === 'conflicted').length;
  const autoHealEnabled = mergeTrain?.config?.autoHeal !== false;
  const trainRunnable = trainItems.filter(
    (i) =>
      i.status === 'clean' ||
      i.status === 'already_merged' ||
      (autoHealEnabled && (i.status === 'needs_heal' || i.status === 'checks_stale')),
  ).length;

  const wave1Obj = (Array.isArray(scheduler?.waves) ? scheduler.waves : []).find((w) => w && w.wave === 1) || null;
  const wave1Items = (Array.isArray(wave1Obj?.items) ? wave1Obj.items : []).filter((it) =>
    matchesRepoFilter(it, repoFilter),
  );
  const wave1CanLaunch = Boolean(scheduler?.canLaunchWave1 && wave1Items.length > 0);
  const wave1Reason = String(scheduler?.availabilityReason || '').trim();

  const openWorkNodes = (Array.isArray(workGraph?.nodes) ? workGraph.nodes : []).filter(
    (n) => n && n.status !== 'closed' && matchesRepoFilter(n, repoFilter),
  );

  const needsYouItems = [];
  if (waitingStreams.length > 0) {
    needsYouItems.push(`${waitingStreams.length} waiting for input`);
  }
  if (liveCollisions.length > 0) {
    needsYouItems.push(`${liveCollisions.length} live file conflict${liveCollisions.length === 1 ? '' : 's'}`);
  }
  const trainReadyUnblocked = trainClean + trainNeedsHeal;
  if (trainReadyUnblocked > 0) {
    needsYouItems.push(`${trainReadyUnblocked} ready to merge`);
  }
  if (attentionBuilds.length > 0) {
    needsYouItems.push(
      attentionBuilds.length === 1
        ? '1 build needs review'
        : `${attentionBuilds.length} builds need review`,
    );
  }
  if (trainConflicted + trainNeedsAudit > 0) {
    needsYouItems.push(`${trainConflicted + trainNeedsAudit} blocked in train`);
  }

  // Context-aware 1-tap `ask_question` actions (max 5)
  const suggestedActions = [];
  if (trainRunnable > 0) {
    suggestedActions.push({
      id: 'run_merge_train',
      label: `Run merge train (${trainRunnable} ready)`,
      command: repoFilter ? `merge-train run --repo ${repoFilter}` : 'merge-train run',
      description: 'Sequentially merge clean branches and auto-rebase drifted ones.',
    });
  } else if (trainNeedsHeal > 0 && trainItems.find((i) => i.canHeal)) {
    const firstHeal = trainItems.find((i) => i.canHeal);
    suggestedActions.push({
      id: 'heal_branch',
      label: `Heal & re-check "${truncateText(firstHeal.title, 28)}"`,
      command: `merge-train heal ${firstHeal.proposalId}`,
      description: 'Rebase onto live base branch and re-run Silent Flush tests.',
    });
  } else if (trainNeedsAudit > 0 && trainItems.find((i) => i.status === 'needs_audit')) {
    const firstAudit = trainItems.find((i) => i.status === 'needs_audit');
    suggestedActions.push({
      id: 'audit_branch',
      label: `Run cross-family audit on "${truncateText(firstAudit.title, 24)}"`,
      command: `audit ${firstAudit.proposalId}`,
      description: 'Run opposite-family cross-review before merging.',
    });
  }

  if (wave1CanLaunch) {
    suggestedActions.push({
      id: 'launch_wave_1',
      label: `Launch Wave 1 (${wave1Items.length} conflict-free)`,
      command: repoFilter ? `schedule launch-wave --repo ${repoFilter}` : 'schedule launch-wave',
      description: 'Start conflict-free parallel builds up to available slots.',
    });
  }

  const firstRunningBuild = liveAi.find((s) => s.canSteer && s.proposalId);
  if (firstRunningBuild) {
    suggestedActions.push({
      id: 'add_guidance_note',
      label: `Add note to "${truncateText(firstRunningBuild.title, 28)}"`,
      command: `note ${firstRunningBuild.proposalId} "<your guidance>"`,
      description: 'Attach guidance to the worktree brief for next resume/revision.',
    });
  }

  if (attentionBuilds.length > 0) {
    suggestedActions.push({
      id: 'inspect_attention',
      label: `Inspect ${attentionBuilds.length} build${attentionBuilds.length === 1 ? '' : 's'} needing review`,
      command: 'status',
      description: 'Review attention/paused builds and choose Check, Resume, or Discard.',
    });
  }

  if (inboxProposals.length > 0 && suggestedActions.length < 4) {
    suggestedActions.push({
      id: 'triage_inbox',
      label: `Triage top Inbox ideas (${inboxProposals.length})`,
      command: repoFilter ? `status --repo ${repoFilter}` : 'status',
      description: 'Build, queue, rate, or discard top-ranked speculative ideas.',
    });
  }

  if (openWorkNodes.length > 0 && suggestedActions.length < 5) {
    suggestedActions.push({
      id: 'browse_backlog',
      label: `Browse Federated Backlog (${openWorkNodes.length} open)`,
      command: repoFilter ? `work-graph list --repo ${repoFilter}` : 'work-graph list',
      description: 'Promote, build, or reconcile open checklist/review/AST items.',
    });
  }

  if (suggestedActions.length < 2) {
    suggestedActions.push({
      id: 'scan_now',
      label: 'Scan sessions & branches now',
      command: 'scan',
      description: 'Harvest fresh candidates and score with gemini-decision-2.',
    });
  }

  return {
    mode: state.mode || config.mode || 'propose',
    repoFilter,
    counts: {
      liveHuman: liveHuman.length,
      recentHuman: recentHuman.length,
      liveAi: liveAi.length,
      inbox: inboxProposals.length,
      queued: queuedProposals.length,
      building: buildingProposals.length,
      ready: readyProposals.length,
      attention: attentionBuilds.length,
      liveCollisions: liveCollisions.length,
      deferredOverlaps,
      backlogOpen: openWorkNodes.length,
    },
    needsYou: needsYouItems,
    liveHuman: liveHuman.slice(0, 4).map((s) => ({
      id: s.id,
      title: s.title,
      repoName: s.repoName || '',
      phase: s.phase,
      toolName: s.toolName || '',
      needsYouReason: s.needsYouReason || '',
    })),
    liveAi: liveAi.slice(0, 6).map((s) => ({
      id: s.id,
      kind: s.kind,
      title: s.title,
      repoName: s.repoName || '',
      swarmName: s.swarmName || '',
      workerName: s.workerName || '',
      phase: s.phase,
      proposalId: s.proposalId || '',
      lastSteeringNote: s.lastSteeringNote || '',
      canSteer: Boolean(s.canSteer),
    })),
    mergeTrain: {
      totalReady: trainItems.length,
      cleanCount: trainClean,
      needsHealCount: trainNeedsHeal,
      needsAuditCount: trainNeedsAudit,
      conflictedCount: trainConflicted,
      runnableCount: trainRunnable,
    },
    wave1: {
      count: wave1Items.length,
      canLaunchNow: wave1CanLaunch,
      availabilityReason: wave1Reason,
    },
    activeRepos: Array.isArray(monitor?.summary?.activeRepos)
      ? monitor.summary.activeRepos.filter((r) => r && matchesRepoFilter(r, repoFilter)).slice(0, 5)
      : [],
    suggestedActions: suggestedActions.slice(0, 5),
  };
}

function toneTextClass(tone) {
  if (tone === 'success') return 'text-[var(--success)]';
  if (tone === 'warning') return 'text-[var(--warning)]';
  if (tone === 'error') return 'text-[var(--error)]';
  if (tone === 'primary') return 'text-[var(--primary)]';
  return 'text-[var(--muted-foreground)]';
}

/**
 * Renders a self-contained, mobile-responsive inline HTML widget (`<= 420px`)
 * suitable for `<agent-embed src="file:///...">` inside chat or `ask_question`.
 */
export function renderMissionControlCardHtml(summaryInput = {}) {
  const s = summaryInput && summaryInput.counts ? summaryInput : buildMissionControlChatSummary(summaryInput);
  const c = s.counts;
  const hasUrgent = c.liveCollisions > 0 || s.needsYou.length > 0;
  const dotColor =
    c.liveCollisions > 0
      ? 'bg-[var(--error)]'
      : s.needsYou.length > 0
        ? 'bg-[var(--warning)]'
        : 'bg-[var(--success)]';

  const humanShown = s.liveHuman.slice(0, 2);
  const humanMore = Math.max(0, c.liveHuman - humanShown.length);
  const aiShown = s.liveAi.slice(0, 3);
  const aiMore = Math.max(0, c.liveAi - aiShown.length);

  const renderHumanRows = () => {
    if (humanShown.length === 0) {
      return `<p class="text-xs text-[var(--muted-foreground)]">${
        c.recentHuman > 0
          ? `No active chat right now (${c.recentHuman} recent).`
          : 'No active human chats.'
      }</p>`;
    }
    const items = humanShown
      .map((st) => {
        const badge = formatPhaseBadge(st);
        const repoPart = st.repoName
          ? `<span class="font-mono text-[var(--muted-foreground)]">${escapeHtml(truncateText(st.repoName, 18))}</span>`
          : '';
        return `
          <div class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-medium text-[var(--foreground)] truncate">${escapeHtml(truncateText(st.title, 44))}</span>
              <span class="shrink-0 font-medium ${toneTextClass(badge.tone)}">${escapeHtml(badge.label)}</span>
            </div>
            ${repoPart ? `<div class="text-xs mt-0.5 truncate">${repoPart}</div>` : ''}
          </div>`;
      })
      .join('');
    const footerParts = [];
    if (humanMore > 0) footerParts.push(`+${humanMore} live`);
    if (c.recentHuman > 0) footerParts.push(`${c.recentHuman} recent`);
    const foot = footerParts.length
      ? `<p class="text-xs text-[var(--muted-foreground)] pt-1">${escapeHtml(footerParts.join(' · '))}</p>`
      : '';
    return `${items}${foot}`;
  };

  const renderAiRows = () => {
    if (aiShown.length === 0) {
      return `<p class="text-xs text-[var(--muted-foreground)]">${
        c.queued > 0
          ? `No AI agents running (${c.queued} waiting in queue).`
          : 'No AI agents running right now.'
      }</p>`;
    }
    const items = aiShown
      .map((st) => {
        const badge = formatPhaseBadge(st);
        const kindLbl = formatAiKindLabel(st);
        const subMeta = [kindLbl, st.repoName ? truncateText(st.repoName, 18) : ''].filter(Boolean).join(' · ');
        const noteHtml = st.lastSteeringNote
          ? `<div class="text-xs text-[var(--warning)] truncate mt-0.5">Note: ${escapeHtml(truncateText(st.lastSteeringNote, 40))}</div>`
          : '';
        return `
          <div class="py-1 border-b border-[var(--card-border)] last:border-b-0 min-w-0">
            <div class="flex items-center justify-between gap-2 text-xs">
              <span class="font-medium text-[var(--foreground)] truncate">${escapeHtml(truncateText(st.title, 42))}</span>
              <span class="shrink-0 font-medium ${toneTextClass(badge.tone)}">${escapeHtml(badge.label)}</span>
            </div>
            <div class="text-xs text-[var(--muted-foreground)] mt-0.5 truncate">${escapeHtml(subMeta)}</div>
            ${noteHtml}
          </div>`;
      })
      .join('');
    const foot = aiMore > 0
      ? `<p class="text-xs text-[var(--muted-foreground)] pt-1">+${aiMore} more AI agent${aiMore === 1 ? '' : 's'} running</p>`
      : '';
    return `${items}${foot}`;
  };

  const needsYouBanner = hasUrgent
    ? `<div class="px-2.5 py-1.5 rounded-md border border-[var(--card-border)] bg-[var(--card)] flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <span class="font-semibold ${c.liveCollisions > 0 ? 'text-[var(--error)]' : 'text-[var(--warning)]'}">Needs you</span>
        <span class="text-[var(--foreground)]">${escapeHtml(s.needsYou.join(' · '))}</span>
      </div>`
    : '';

  const trainText = s.mergeTrain.totalReady > 0
    ? `${s.mergeTrain.cleanCount} clean${s.mergeTrain.needsHealCount ? ` · ${s.mergeTrain.needsHealCount} rebase` : ''}${s.mergeTrain.needsAuditCount ? ` · ${s.mergeTrain.needsAuditCount} audit` : ''}${s.mergeTrain.conflictedCount ? ` · ${s.mergeTrain.conflictedCount} conflict` : ''}`
    : '0 ready';
  const waveText = s.wave1.count > 0
    ? `${s.wave1.count} item${s.wave1.count === 1 ? '' : 's'}${s.wave1.canLaunchNow ? ' runnable' : ' queued'}`
    : 'clear';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Speculative Mission Control</title>
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
</head>
<body class="bg-transparent text-[var(--foreground)] antialiased p-0 m-0">
  <div class="py-1.5 space-y-2.5 min-w-0">
    <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--card-border)] text-xs">
      <div class="flex items-center gap-2 min-w-0">
        <span class="inline-block w-2 h-2 rounded-full shrink-0 ${dotColor}" aria-hidden="true"></span>
        <span class="font-semibold text-[var(--foreground)]">Mission Control</span>
        ${s.repoFilter ? `<span class="px-1.5 py-0.5 rounded bg-[var(--card)] border border-[var(--card-border)] font-mono text-[var(--foreground)]">${escapeHtml(s.repoFilter)}</span>` : ''}
      </div>
      <div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[var(--muted-foreground)] tabular-nums">
        <span><strong class="text-[var(--primary)]">${c.liveHuman}</strong> You</span>
        <span><strong class="text-[var(--success)]">${c.liveAi}</strong> AI</span>
        <span><strong class="text-[var(--foreground)]">${c.ready}</strong> Ready</span>
        <span>${c.queued} Queued</span>
        <span>${c.inbox} Inbox</span>
      </div>
    </div>

    ${needsYouBanner}

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
      <section class="border-l-2 border-[var(--primary)] pl-2.5 min-w-0" aria-label="You human streams">
        <div class="flex items-center justify-between text-xs pb-1">
          <span class="font-semibold uppercase tracking-wide text-[var(--primary)]">You · Human</span>
          <span class="text-[var(--muted-foreground)] tabular-nums">${c.liveHuman} live</span>
        </div>
        ${renderHumanRows()}
      </section>

      <section class="border-l-2 border-[var(--success)] pl-2.5 min-w-0" aria-label="AI agent streams">
        <div class="flex items-center justify-between text-xs pb-1">
          <span class="font-semibold uppercase tracking-wide text-[var(--success)]">AI Agents</span>
          <span class="text-[var(--muted-foreground)] tabular-nums">${c.liveAi} running</span>
        </div>
        ${renderAiRows()}
      </section>
    </div>

    <div class="pt-2 border-t border-[var(--card-border)] flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-[var(--muted-foreground)]">
      <span><strong class="text-[var(--foreground)]">Merge train:</strong> ${escapeHtml(trainText)}</span>
      <span><strong class="text-[var(--foreground)]">Wave 1:</strong> ${escapeHtml(waveText)}</span>
      <span><strong class="text-[var(--foreground)]">Backlog:</strong> ${c.backlogOpen} open</span>
      ${c.deferredOverlaps > 0 ? `<span>${c.deferredOverlaps} queued auto-deferred</span>` : ''}
      <span class="ml-auto font-mono">${escapeHtml(s.mode)}</span>
    </div>
  </div>
</body>
</html>
`;
}

export function writeMissionControlCard({ outputPath, ...summaryArgs } = {}) {
  const summary = buildMissionControlChatSummary(summaryArgs);
  const html = renderMissionControlCardHtml(summary);
  let resolvedPath = '';
  if (outputPath && typeof outputPath === 'string' && outputPath.trim()) {
    resolvedPath = path.resolve(outputPath.trim());
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, html, 'utf8');
  }
  return {
    ok: true,
    path: resolvedPath,
    summary,
    suggestedActions: summary.suggestedActions,
    html,
  };
}
