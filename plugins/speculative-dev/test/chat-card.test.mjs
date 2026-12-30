import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import {
  VALID_CHAT_VIEWS,
  buildMissionControlChatSummary,
  escapeHtml,
  normalizeChatView,
  renderChatCardHtml,
  renderMissionControlCardHtml,
  sanitizeOptionText,
  writeChatCard,
  writeMissionControlCard,
} from '../scripts/chat-card.mjs';
import { buildFederatedWorkGraph } from '../scripts/federated-backlog.mjs';
import { readState, saveUserConfig, writeState } from '../scripts/ledger.mjs';
import { buildResumeSpeculativePrompt } from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';

function makeTempDir(prefix = 'spec-chat-card-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return String(res.stdout || '').trim();
}

test('renderMissionControlCardHtml obeys Generative UI constraints, escapes XSS, and builds context-aware suggestedActions', () => {
  const xssTitle = '<img src=x onerror=alert(1)> & "quote"';
  const summary = buildMissionControlChatSummary({
    state: {
      mode: 'auto-budget',
      proposals: [
        { id: 'p_run', title: xssTitle, status: 'building', repoName: 'turflight', build: { steeringNotes: [{ text: '<script>evil()</script>' }] } },
        { id: 'p_q', title: 'Queued item', status: 'queued', repoName: 'turflight' },
        { id: 'p_in', title: 'Inbox idea', status: 'proposed', repoName: 'turflight' },
      ],
    },
    monitor: {
      streams: [
        { id: 'session:h1', kind: 'human_chat', driver: 'human', isLive: true, phase: 'thinking', title: 'finish sunbreakers gates', repoName: 'turflight' },
        { id: 'session:h2', kind: 'human_chat', driver: 'human', isLive: false, phase: 'recent', title: 'old idle chat', repoName: 'turflight' },
        { id: 'session:sub1', kind: 'swarm_worker', driver: 'ai', isLive: true, phase: 'thinking', title: 'Wave 125 · Baseball Polish', swarmName: 'Wave 125', repoName: 'turflight' },
        { id: 'build:p_run', kind: 'spec_build', driver: 'ai', isLive: true, phase: 'building', title: xssTitle, repoName: 'turflight', proposalId: 'p_run', canSteer: true, lastSteeringNote: '<script>evil()</script>' },
      ],
      collisions: [
        { id: 'c_def', isLive: false, severity: 'high', repoName: 'turflight' },
      ],
      summary: { activeRepos: [{ repoName: 'turflight', humanCount: 1, aiCount: 2 }] },
    },
    mergeTrain: {
      config: { autoHeal: true },
      items: [{ proposalId: 'p_ready', title: 'Ready win', repoName: 'turflight', status: 'clean' }],
    },
    scheduler: {
      canLaunchWave1: true,
      waves: [{ wave: 1, items: [{ title: 'Wave 1 slice', repoName: 'turflight' }] }],
    },
    workGraph: {
      nodes: [{ id: 'wn_1', title: 'Open backlog item', repoName: 'turflight', status: 'open' }],
    },
  });

  assert.equal(summary.counts.liveHuman, 1);
  assert.equal(summary.counts.recentHuman, 1);
  assert.equal(summary.counts.liveAi, 2);
  assert.equal(summary.counts.deferredOverlaps, 1);
  assert.equal(summary.counts.liveCollisions, 0);
  assert.equal(summary.mergeTrain.runnableCount, 1);
  assert.ok(summary.suggestedActions.some((a) => a.id === 'run_merge_train'));
  assert.ok(summary.suggestedActions.some((a) => a.id === 'launch_wave_1'));
  assert.ok(summary.suggestedActions.some((a) => a.id === 'add_guidance_note'));

  const html = renderMissionControlCardHtml(summary);
  // Strict Generative UI constraints
  assert.match(html, /https:\/\/www\.gstatic\.com\/antigravity\/web\/dev\/tailwindcss\.min\.js/);
  assert.match(html, /bg-transparent text-\[var\(--foreground\)\]/);
  assert.doesNotMatch(html, /\b(?:h-screen|min-h-screen|100vh)\b/);
  assert.doesNotMatch(html, /\boverflow-y-auto\b/);
  assert.doesNotMatch(html, /\b(?:bg-slate-|bg-gray-|text-white|bg-white|bg-black)\b/);
  assert.doesNotMatch(html, /<img src=x/i);
  assert.doesNotMatch(html, /<script>evil/i);
  assert.ok(html.includes(escapeHtml(xssTitle)));
  assert.ok(html.includes('You · Human'));
  assert.ok(html.includes('AI Agents'));
  assert.ok(html.includes('1 queued auto-deferred'));
});

test('CLI monitor, note, handoff, and chat-card commands work end-to-end with zero sidecar required', async () => {
  const tmpDir = makeTempDir();
  try {
    const repoDir = path.join(tmpDir, 'demo-repo');
    const wtDir = path.join(repoDir, '.worktrees', 'spec-active-build');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    git(repoDir, ['init', '-b', 'main']);
    git(repoDir, ['config', 'user.email', 'test@example.com']);
    git(repoDir, ['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init']);
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.speculative-brief.md'), '# Initial Brief\n', 'utf8');

    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');
    const nowIso = new Date().toISOString();
    const state = readState(statePath);
    state.sessions = [
      {
        conversationId: 'human-conv-1',
        workspaceRoot: repoDir,
        status: 'active',
        lastUserInput: 'check mobile mission control',
        lastActivityAt: nowIso,
      },
    ];
    state.proposals = [
      {
        id: 'prop-build-1',
        title: 'Active AI Build',
        repoPath: repoDir,
        repoName: 'demo-repo',
        status: 'building',
        files: ['src/app.mjs'],
        build: {
          repoRoot: repoDir,
          worktreePath: wtDir,
          branch: 'spec/active-build',
          baseBranch: 'main',
          startedAt: nowIso,
        },
        createdAt: nowIso,
        updatedAt: '2026-12-23T01:00:00.000Z',
      },
      {
        id: 'prop-queued-1',
        title: 'Queued Proposal',
        repoPath: repoDir,
        repoName: 'demo-repo',
        status: 'queued',
        files: ['src/app.mjs'],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ];
    writeState(state, statePath);
    saveUserConfig({}, configPath);

    // 1. CLI `monitor --json`
    const monOut = [];
    const monCode = await runCli(['monitor', '--json', '--state', statePath, '--config', configPath], {
      stdout: (s) => monOut.push(s),
      stderr: () => {},
      notify: false,
      fetchMonitor: false,
      includeDirtyGit: false,
    });
    assert.equal(monCode, 0);
    const monJson = JSON.parse(monOut.join('\n'));
    assert.equal(monJson.ok, true);
    assert.equal(monJson.humanLive.length, 1);
    assert.equal(monJson.aiLive.length, 1);
    assert.equal(monJson.deferredOverlapsCount, 1);

    // 2. CLI `note` rejects non-building (queued) with exit 1 & NOT_BUILDING
    const badNoteErr = [];
    const badNoteCode = await runCli(
      ['note', 'prop-queued-1', 'Should fail', '--json', '--state', statePath, '--config', configPath],
      { stdout: () => {}, stderr: (s) => badNoteErr.push(s), notify: false },
    );
    assert.equal(badNoteCode, 1);
    assert.equal(JSON.parse(badNoteErr.join('\n')).code, 'NOT_BUILDING');

    // 3. CLI `note` on active building worktree appends to brief, preserves updatedAt, and survives resume prompt
    const noteOut = [];
    const noteCode = await runCli(
      ['note', 'prop-build-1', 'Keep changes strictly in src/app.mjs', '--json', '--state', statePath, '--config', configPath],
      { stdout: (s) => noteOut.push(s), stderr: () => {}, notify: false },
    );
    assert.equal(noteCode, 0);
    const noteJson = JSON.parse(noteOut.join('\n'));
    assert.equal(noteJson.ok, true);
    assert.equal(noteJson.briefUpdated, true);
    assert.match(fs.readFileSync(path.join(wtDir, '.speculative-brief.md'), 'utf8'), /Keep changes strictly in src\/app\.mjs/);
    const afterNoteState = readState(statePath);
    const updatedBuild = afterNoteState.proposals.find((p) => p.id === 'prop-build-1');
    assert.equal(updatedBuild.updatedAt, '2026-12-23T01:00:00.000Z');
    const prompt = buildResumeSpeculativePrompt(updatedBuild, { worktreePath: wtDir, branch: 'spec/active-build', baseBranch: 'main' }, {}, {});
    assert.match(prompt, /Keep changes strictly in src\/app\.mjs/);

    // 4. CLI `handoff` creates human_handoff proposal & deduplicates idempotently
    const hoOut1 = [];
    const hoCode1 = await runCli(
      ['handoff', 'Finish mobile chat tests', '--repo', repoDir, '--files', 'src/app.mjs', '--json', '--state', statePath, '--config', configPath],
      { stdout: (s) => hoOut1.push(s), stderr: () => {}, notify: false },
    );
    assert.equal(hoCode1, 0);
    const hoJson1 = JSON.parse(hoOut1.join('\n'));
    assert.equal(hoJson1.ok, true);
    assert.equal(hoJson1.deduplicated, false);
    assert.equal(hoJson1.proposal.sourceKind, 'human_handoff');
    assert.deepEqual(hoJson1.proposal.files, ['src/app.mjs']);

    const hoOut2 = [];
    const hoCode2 = await runCli(
      ['handoff', 'Finish mobile chat tests', '--repo', repoDir, '--json', '--state', statePath, '--config', configPath],
      { stdout: (s) => hoOut2.push(s), stderr: () => {}, notify: false },
    );
    assert.equal(hoCode2, 0);
    assert.equal(JSON.parse(hoOut2.join('\n')).deduplicated, true);

    // 5. CLI `chat-card --out <file> --json` writes compact mobile HTML & returns suggestedActions
    const cardPath = path.join(tmpDir, 'mission-control.html');
    const cardOut = [];
    const cardCode = await runCli(
      ['chat-card', '--out', cardPath, '--json', '--state', statePath, '--config', configPath],
      { stdout: (s) => cardOut.push(s), stderr: () => {}, notify: false, fetchMonitor: false, includeDirtyGit: false, includeTodos: false },
    );
    assert.equal(cardCode, 0);
    const cardJson = JSON.parse(cardOut.join('\n'));
    assert.equal(cardJson.ok, true);
    assert.equal(cardJson.path, cardPath);
    assert.ok(fs.existsSync(cardPath));
    const cardHtml = fs.readFileSync(cardPath, 'utf8');
    assert.ok(cardHtml.includes('Active AI Build'));
    assert.ok(cardHtml.includes('Keep changes strictly in src/app.mjs'));
    assert.ok(Array.isArray(cardJson.suggestedActions) && cardJson.suggestedActions.length >= 2);

    // 6. CLI `monitor --live-only` & `--repo` filtering + `handoff` validation guards
    const liveOnlyOut = [];
    const liveOnlyCode = await runCli(
      ['monitor', '--live-only', '--repo', repoDir, '--json', '--state', statePath, '--config', configPath],
      { stdout: (s) => liveOnlyOut.push(s), stderr: () => {}, notify: false, fetchMonitor: false, includeDirtyGit: false },
    );
    assert.equal(liveOnlyCode, 0);
    const liveOnlyJson = JSON.parse(liveOnlyOut.join('\n'));
    assert.equal(liveOnlyJson.humanRecent.length, 0);
    assert.equal(liveOnlyJson.humanLive.length, 1);

    const nonGitDir = makeTempDir('spec-non-git-');
    try {
      const badRepoErr = [];
      const badRepoCode = await runCli(
        ['handoff', 'Invalid repo handoff', '--repo', nonGitDir, '--json', '--state', statePath, '--config', configPath],
        { stdout: () => {}, stderr: (s) => badRepoErr.push(s), notify: false },
      );
      assert.equal(badRepoCode, 1);
      assert.equal(JSON.parse(badRepoErr.join('\n')).code, 'INVALID_REPO');
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }

    const badExecErr = [];
    const badExecCode = await runCli(
      ['handoff', 'Invalid exec', '--repo', repoDir, '--executor', 'bogus', '--json', '--state', statePath, '--config', configPath],
      { stdout: () => {}, stderr: (s) => badExecErr.push(s), notify: false },
    );
    assert.equal(badExecCode, 1);
    assert.equal(JSON.parse(badExecErr.join('\n')).code, 'INVALID_EXECUTOR_PREFERENCE');

    // 7. Empty-state chat-card falls back gracefully with scan_now action
    const emptySummary = buildMissionControlChatSummary({ state: { proposals: [] }, monitor: { streams: [], collisions: [] } });
    assert.ok(emptySummary.suggestedActions.some((a) => a.id === 'scan_now'));
    const emptyHtml = renderMissionControlCardHtml(emptySummary);
    assert.ok(emptyHtml.includes('No active human chats.'));
    assert.ok(emptyHtml.includes('No AI agents running right now.'));

    // 8. Opus review fixes: singular grammar ("1 build needs review"), no train double-count, and --repo filters activeRepos
    const auditSummary = buildMissionControlChatSummary({
      repo: 'alpha',
      state: {
        proposals: [
          { id: 'p_att', title: 'Needs attention', status: 'building', repoName: 'alpha', build: { autoVerifyStatus: 'needs_attention' } },
        ],
      },
      monitor: {
        streams: [],
        collisions: [],
        summary: {
          activeRepos: [
            { repoName: 'alpha', humanCount: 1, aiCount: 1 },
            { repoName: 'beta', humanCount: 2, aiCount: 0 },
          ],
        },
      },
      mergeTrain: {
        config: { autoHeal: true },
        items: [
          { proposalId: 'p_clean', title: 'Clean', repoName: 'alpha', status: 'clean' },
          { proposalId: 'p_conf', title: 'Conflicted', repoName: 'alpha', status: 'conflicted' },
          { proposalId: 'p_aud', title: 'Needs audit', repoName: 'alpha', status: 'needs_audit' },
        ],
      },
    });
    assert.ok(auditSummary.needsYou.includes('1 build needs review'));
    assert.ok(auditSummary.needsYou.includes('1 ready to merge'));
    assert.ok(auditSummary.needsYou.includes('2 blocked in train'));
    assert.deepEqual(auditSummary.activeRepos.map((r) => r.repoName), ['alpha']);

    const noMatchSummary = buildMissionControlChatSummary({
      repo: 'zzz-none',
      monitor: { streams: [], collisions: [], summary: { activeRepos: [{ repoName: 'alpha', humanCount: 1, aiCount: 0 }] } },
    });
    assert.deepEqual(noMatchSummary.activeRepos, []);

    // 9. CLI `chat-card` supports all 6 views (flag & positional) and rejects unknown views with INVALID_VIEW
    for (const v of VALID_CHAT_VIEWS) {
      const vOut = [];
      const vCode = await runCli(
        ['chat-card', v, '--json', '--state', statePath, '--config', configPath],
        { stdout: (s) => vOut.push(s), stderr: () => {}, notify: false, fetchMonitor: false, includeDirtyGit: false, includeTodos: false },
      );
      assert.equal(vCode, 0, `chat-card ${v} should exit 0`);
      const vJson = JSON.parse(vOut.join('\n'));
      assert.equal(vJson.ok, true);
      assert.equal(vJson.view, v);
      assert.ok(Array.isArray(vJson.askQuestionFlow?.questions) && vJson.askQuestionFlow.questions.length >= 1);
      assert.match(vJson.html, /role="tablist"/);
      assert.match(vJson.html, new RegExp(`id="tab-${v}"[^>]*aria-selected="true"`));
      assert.match(vJson.html, new RegExp(`id="panel-${v}"[^>]*role="tabpanel"`));
    }

    const badViewErr = [];
    const badViewCode = await runCli(
      ['chat-card', '--view', 'does-not-exist', '--json', '--state', statePath, '--config', configPath],
      { stdout: () => {}, stderr: (s) => badViewErr.push(s), notify: false },
    );
    assert.equal(badViewCode, 1);
    assert.equal(JSON.parse(badViewErr.join('\n')).code, 'INVALID_VIEW');

    // Bare --view returns clear missing-value error (not "true")
    const bareViewErr = [];
    const bareViewCode = await runCli(
      ['chat-card', '--view', '--json', '--state', statePath, '--config', configPath],
      { stdout: () => {}, stderr: (s) => bareViewErr.push(s), notify: false },
    );
    assert.equal(bareViewCode, 1);
    const bareViewJson = JSON.parse(bareViewErr.join('\n'));
    assert.equal(bareViewJson.code, 'INVALID_VIEW');
    assert.match(bareViewJson.error, /Missing value for --view/);
    assert.doesNotMatch(bareViewJson.error, /"true"/);

    // Real federated-backlog workGraph -> backlog chat-card renders real source & file (never "Item")
    fs.writeFileSync(path.join(repoDir, 'ROADMAP.md'), '# Roadmap\n\n- [ ] Build telemetry dashboard for mobile cards\n', 'utf8');
    const liveWg = buildFederatedWorkGraph({
      state: { ...readState(statePath), projects: [{ repoPath: repoDir, repoName: 'demo-repo' }] },
      config: {},
      includeTodos: false,
    });
    const wgCard = writeChatCard({
      view: 'backlog',
      state: readState(statePath),
      config: {},
      workGraph: liveWg,
    });
    assert.ok(wgCard.summary.backlog.items.length >= 1);
    assert.equal(wgCard.summary.backlog.items[0].source, 'Checklist');
    assert.match(wgCard.summary.backlog.items[0].file, /ROADMAP\.md/);
    assert.ok(wgCard.html.includes('Checklist'));
    assert.ok(wgCard.html.includes('ROADMAP.md'));
    assert.doesNotMatch(wgCard.html, />Item</);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('all 6 key screen chat cards obey Generative UI & Modern Web Guidance rules and emit structured askQuestionFlow inputs', () => {
  assert.equal(normalizeChatView('mission'), 'overview');
  assert.equal(normalizeChatView('triage'), 'inbox');
  assert.equal(normalizeChatView('builds'), 'board');
  assert.equal(normalizeChatView('merge-train'), 'train');
  assert.equal(normalizeChatView('waves'), 'backlog');
  assert.equal(normalizeChatView('budget'), 'settings');
  assert.equal(normalizeChatView('invalid-xyz', { strict: true }), '');

  const xss = '<script>alert("xss")</script>';
  const fixture = {
    state: {
      mode: 'auto-budget',
      dailyUsage: {
        date: '2026-12-23',
        tokensSplitVersion: 2,
        tokensUsed: 180000,
        decisionTokensUsed: 42000,
        decisionCalls: 14,
      },
      projects: [{ repoName: 'turflight', repoPath: '/tmp/turflight' }],
      tasteMemory: { rules: [{ id: 'r1', text: 'Prefer small diffs' }] },
      proposals: [
        {
          id: 'p_in1',
          title: `Top Inbox Idea ${xss}`,
          repoName: 'turflight',
          status: 'proposed',
          ideaSize: 'S',
          decision: { confidence: 0.91 },
          impactSummary: 'Improves mobile HUD layout',
          files: ['src/hud.ts'],
        },
        {
          id: 'p_in2',
          title: 'Second Inbox Idea',
          repoName: 'turflight',
          status: 'proposed',
          ideaSize: 'XS"><script>alert(2)</script>',
          decision: { confidence: 0.84 },
        },
        {
          id: 'p_bld1',
          title: 'Active Build With Attention',
          repoName: 'turflight',
          status: 'building',
          build: {
            executor: 'fleet',
            branch: 'spec/active-1',
            autoVerifyStatus: 'needs_attention',
            autoVerifyReason: 'cross_review_required',
            steeringNotes: [{ text: `Check ${xss}`, createdAt: '2026-12-23T01:00:00Z' }],
          },
        },
        {
          id: 'p_rdy1',
          title: 'Ready Branch One',
          repoName: 'turflight',
          status: 'ready_branch',
          build: { branch: 'spec/ready-1', diffLines: 64, crossReviewStatus: 'approved' },
        },
        {
          id: 'p_q1',
          title: 'Deferred Queued Slice',
          repoName: 'turflight',
          status: 'queued',
          queue: { deferredReason: 'Shares src/hud.ts with active build' },
        },
      ],
    },
    config: {
      mode: 'auto-budget',
      autoship: { autoBuildMaxSize: 'S', autoMergeMaxSize: 'XS', requireCrossReview: true },
      executor: { mode: 'hybrid', fleetOS: 'linux' },
      budget: { dailyTokenEstimateCap: 400000, dailyDecisionTokenCap: 200000, maxConcurrentBuilds: 3 },
    },
    monitor: {
      streams: [
        { id: 'session:h1', kind: 'human_chat', driver: 'human', isLive: true, phase: 'thinking', title: 'Human task', repoName: 'turflight' },
        { id: 'build:p_bld1', kind: 'fleet_job', driver: 'ai', isLive: true, phase: 'needs_you', title: 'Active Build With Attention', repoName: 'turflight', proposalId: 'p_bld1', canSteer: true },
      ],
      collisions: [],
      summary: { activeRepos: [{ repoName: 'turflight', humanCount: 1, aiCount: 1 }] },
    },
    mergeTrain: {
      config: { autoHeal: true },
      items: [
        { proposalId: 'p_rdy1', title: 'Ready Branch One', repoName: 'turflight', branch: 'spec/ready-1', status: 'clean', commitsBehind: 0, diffLines: 64 },
        { proposalId: 'p_rdy2', title: `Drifted Branch ${xss}`, repoName: 'turflight', branch: 'spec/drifted', status: 'needs_heal', commitsBehind: 2, canHeal: true, reason: 'Base branch moved ahead' },
      ],
    },
    scheduler: {
      canLaunchWave1: true,
      waves: [
        { wave: 1, items: [{ id: 'p_in1', title: 'Top Inbox Idea', repoName: 'turflight' }] },
        { wave: 2, items: [{ id: 'p_q1', title: 'Deferred Queued Slice', repoName: 'turflight' }] },
      ],
    },
    workGraph: {
      nodes: [
        {
          id: 'wn_1',
          title: `Add unit tests for high-fan-in hub executeRemoteBuild ${xss}`,
          repoName: 'turflight',
          primarySource: 'ast',
          sourceKinds: ['ast'],
          sources: [{ kind: 'ast', file: 'src/runner.mjs', label: 'AST Hub' }],
          files: ['src/runner.mjs'],
          symbols: ['executeRemoteBuild'],
          astHub: { symbol: 'executeRemoteBuild', file: 'src/runner.mjs', fanIn: 9, riskScore: 22 },
          status: 'open',
        },
        {
          id: 'wn_2',
          title: 'Add unit tests for high-fan-in hub mergeTrainApply',
          repoName: 'turflight',
          primarySource: 'ast',
          sourceKinds: ['ast'],
          sources: [{ kind: 'ast', file: 'src/merge-train.mjs', label: 'AST Hub' }],
          files: ['src/merge-train.mjs'],
          symbols: ['mergeTrainApply'],
          astHub: { symbol: 'mergeTrainApply', file: 'src/merge-train.mjs', fanIn: 7, riskScore: 18 },
          status: 'open',
        },
        {
          id: 'wn_3',
          title: 'Update mobile layout checklist item',
          repoName: 'turflight',
          primarySource: 'doc',
          sourceKinds: ['doc'],
          sources: [{ kind: 'doc', file: 'ROADMAP.md' }],
          files: ['ROADMAP.md'],
          status: 'open',
        },
      ],
    },
  };

  for (const view of VALID_CHAT_VIEWS) {
    const res = writeChatCard({ view, ...fixture });
    assert.equal(res.ok, true);
    assert.equal(res.view, view);
    const html = res.html;
    // Universal Generative UI + XSS + interactive 6-tab guarantees across every screen
    assert.match(html, /https:\/\/www\.gstatic\.com\/antigravity\/web\/dev\/tailwindcss\.min\.js/);
    assert.match(html, /bg-transparent text-\[var\(--foreground\)\]/);
    assert.doesNotMatch(html, /\b(?:h-screen|min-h-screen|100vh)\b/);
    assert.doesNotMatch(html, /\boverflow-y-auto\b/);
    assert.doesNotMatch(html, /\b(?:bg-slate-|bg-gray-|text-white|bg-white|bg-black)\b/);
    assert.doesNotMatch(html, /:root\s*\{/);
    assert.doesNotMatch(html, /<script>alert/i);
    assert.match(html, /role="tablist"/);
    assert.match(html, new RegExp(`id="tab-${view}"[^>]*aria-selected="true"`));
    assert.match(html, /border-block-end:\s*2px solid var\(--primary,\s*currentColor\)/);
    // All 6 tabpanels are embedded so tapping any tab works client-side with zero round-trips
    for (const other of VALID_CHAT_VIEWS) {
      assert.match(html, new RegExp(`id="panel-${other}"`));
      if (other !== view) {
        assert.match(html, new RegExp(`id="panel-${other}"[^>]*hidden`));
      }
    }
    assert.ok(Array.isArray(res.askQuestionFlow.questions) && res.askQuestionFlow.questions.length >= 1);
    // Ensure no raw angle brackets leak into ask_question option strings
    for (const q of res.askQuestionFlow.questions) {
      for (const opt of q.options) {
        assert.doesNotMatch(opt, /[<>]/, `option must not contain raw angle brackets: ${opt}`);
      }
    }
  }

  // Multi-repo fixture renders interactive client-side #repo-filter select with exact per-repo counts
  const multiRepoRes = writeChatCard({
    view: 'overview',
    state: {
      proposals: [
        { id: 'p1', title: 'Alpha idea', repoName: 'alpha', status: 'proposed', ideaSize: 'S' },
        { id: 'p2', title: 'Beta idea', repoName: 'beta', status: 'proposed', ideaSize: 'XS' },
      ],
    },
    monitor: {
      streams: [
        { id: 'h1', kind: 'human_chat', driver: 'human', isLive: true, phase: 'thinking', title: 'Alpha chat', repoName: 'alpha' },
        { id: 'h2', kind: 'human_chat', driver: 'human', isLive: true, phase: 'thinking', title: 'Beta chat', repoName: 'beta' },
      ],
      collisions: [],
    },
  });
  assert.match(multiRepoRes.html, /<select id="repo-filter"/);
  assert.ok(multiRepoRes.html.includes('data-repo-item="alpha"'));
  assert.ok(multiRepoRes.html.includes('data-repo-item="beta"'));
  assert.equal(multiRepoRes.summary.repoCounts.alpha.liveHuman, 1);
  assert.equal(multiRepoRes.summary.repoCounts.alpha.inbox, 1);
  assert.equal(multiRepoRes.summary.repoCounts.alpha.trainText, '0 ready');

  // Screen-specific interactive input flow checks
  const inboxRes = writeChatCard({ view: 'inbox', ...fixture });
  assert.equal(inboxRes.askQuestionFlow.questions.length, 2);
  assert.equal(inboxRes.askQuestionFlow.questions[0].is_multi_select, true);
  assert.ok(inboxRes.askQuestionFlow.questions[0].options.some((o) => o.includes('None')));
  assert.ok(Object.values(inboxRes.askQuestionFlow.optionMappings.items).includes('p_in1'));
  assert.match(inboxRes.html, /<details\b/);
  assert.ok(inboxRes.html.includes('91%'));

  const boardRes = writeChatCard({ view: 'board', ...fixture });
  assert.equal(boardRes.askQuestionFlow.questions.length, 2);
  assert.ok(boardRes.askQuestionFlow.questions[0].options[0].startsWith('Verify '));
  assert.ok(boardRes.askQuestionFlow.questions[1].options[0].includes('No note'));
  assert.ok(boardRes.html.includes('Needs review'));
  assert.ok(boardRes.html.includes('Deferred'));

  // Empty Board offers useful navigation instead of dead-end
  const emptyBoard = writeChatCard({ view: 'board', state: { proposals: [] }, monitor: { streams: [], collisions: [] } });
  assert.ok(emptyBoard.askQuestionFlow.questions[0].options.length >= 3);

  const trainRes = writeChatCard({ view: 'train', ...fixture });
  assert.ok(trainRes.askQuestionFlow.questions[0].options[0].includes('Run merge train'));
  assert.ok(trainRes.html.includes('Needs rebase'));
  assert.match(trainRes.html, /<details\b/);

  const backlogRes = writeChatCard({ view: 'backlog', ...fixture });
  assert.equal(backlogRes.askQuestionFlow.questions.length, 2);
  // Backlog matches Inbox order: Q1 multi-select items, Q2 action
  assert.equal(backlogRes.askQuestionFlow.questions[0].is_multi_select, true);
  assert.ok(backlogRes.askQuestionFlow.questions[0].options.some((o) => o.includes('None')));
  // Distinguishable option labels surface symbols/files instead of identical prefixes
  assert.ok(backlogRes.askQuestionFlow.questions[0].options[0].includes('executeRemoteBuild'));
  assert.ok(backlogRes.askQuestionFlow.questions[0].options[1].includes('mergeTrainApply'));
  assert.ok(backlogRes.askQuestionFlow.questions[0].options[0].includes('[AST Hub · turflight]'));
  assert.ok(backlogRes.askQuestionFlow.questions[0].options[2].includes('[Checklist · turflight]'));
  assert.equal(backlogRes.askQuestionFlow.optionMappings.items[backlogRes.askQuestionFlow.questions[0].options[0]], 'wn_1');
  assert.ok(backlogRes.html.includes('Wave 1'));
  assert.ok(backlogRes.html.includes('AST Hub'));
  assert.ok(backlogRes.html.includes('src/runner.mjs'));
  assert.doesNotMatch(backlogRes.html, />Item</);

  // Wave 1 slots-full footer consistency (never says "Wave 1: clear" when slots are full)
  const fullSlotsBacklog = writeChatCard({
    view: 'backlog',
    state: {
      proposals: [
        { id: 'b1', status: 'building', title: 'B1', repoName: 'turflight' },
        { id: 'b2', status: 'building', title: 'B2', repoName: 'turflight' },
      ],
    },
    config: { budget: { maxConcurrentBuilds: 2 } },
    scheduler: { canLaunchWave1: false, availabilityReason: 'All 2 build slots currently running', waves: [] },
  });
  assert.ok(fullSlotsBacklog.html.includes('Wave 1:</strong> slots full'));
  assert.doesNotMatch(fullSlotsBacklog.html, /Wave 1:<\/strong> clear/);

  // Option text sanitizer strips tags like <agent-embed>
  assert.equal(sanitizeOptionText('Fix <agent-embed src="file:///etc/passwd"> bug'), 'Fix agent-embed src="file:///etc/passwd" bug');

  const settingsRes = writeChatCard({ view: 'settings', ...fixture });
  assert.equal(settingsRes.askQuestionFlow.questions.length, 4);
  assert.equal(settingsRes.askQuestionFlow.optionMappings.fields.length, 4);
  assert.match(settingsRes.html, /<progress\b[^>]*id="meter-agy"/);
  assert.match(settingsRes.html, /<progress\b[^>]*id="meter-dec"/);
  assert.match(settingsRes.html, /::-webkit-progress-value/);
  assert.match(settingsRes.html, /::-moz-progress-bar/);
  assert.ok(settingsRes.html.includes('180k / 400k'));
  assert.ok(settingsRes.html.includes('42k / 200k'));
});

test('inline script tab clicks, keyboard navigation, and client-side repo filter stay 100% consistent with counts, renumbering, and +N more', () => {
  const alphaInbox = Array.from({ length: 6 }, (_, i) => ({
    id: `a_in_${i + 1}`,
    title: `Alpha Idea ${i + 1}`,
    repoName: 'alpha',
    status: 'proposed',
    ideaSize: 'S',
    decision: { confidence: 0.95 - i * 0.01 },
  }));
  const gammaInbox = Array.from({ length: 13 }, (_, i) => ({
    id: `g_in_${i + 1}`,
    title: `Gamma Filler ${i + 1}`,
    repoName: 'gamma',
    status: 'proposed',
    ideaSize: 'S',
    decision: { confidence: 0.85 - i * 0.01 },
  }));
  const betaInbox = [
    {
      id: 'b_in_1',
      title: 'Beta Deeply Ranked Idea',
      repoName: 'beta',
      status: 'proposed',
      ideaSize: 'XS',
      decision: { confidence: 0.6 },
    },
  ];
  const protoInbox = [
    {
      id: 'p_proto_1',
      title: 'Proto Repo Idea',
      repoName: '__proto__',
      status: 'proposed',
      ideaSize: 'XS',
      decision: { confidence: 0.55 },
    },
  ];

  const card = writeChatCard({
    view: 'overview',
    state: {
      mode: 'auto-budget',
      proposals: [
        ...alphaInbox,
        ...gammaInbox,
        ...betaInbox,
        ...protoInbox,
        { id: 'a_st_1', title: 'Stale A1', repoName: 'alpha', status: 'stale' },
        { id: 'a_st_2', title: 'Stale A2', repoName: 'alpha', status: 'stale' },
        { id: 'b_st_1', title: 'Stale B1', repoName: 'beta', status: 'stale' },
        { id: 'b_q_1', title: 'Beta Queued Item', repoName: 'beta', status: 'queued' },
      ],
    },
    monitor: {
      streams: [],
      collisions: [
        { id: 'col_a', isLive: false, repoName: 'alpha' },
      ],
    },
    mergeTrain: {
      config: { autoHeal: true },
      items: [
        { proposalId: 'tr_a1', title: 'Alpha Ready Branch', repoName: 'alpha', status: 'clean' },
      ],
    },
    workGraph: {
      nodes: Array.from({ length: 6 }, (_, i) => ({
        id: `wn_a_${i + 1}`,
        title: `Alpha Backlog ${i + 1}`,
        repoName: 'alpha',
        primarySource: 'doc',
        sourceKinds: ['doc'],
        files: [`docs/a${i + 1}.md`],
        status: 'open',
      })),
    },
  });

  // Verify balanced per-repo slice included Beta's #20-ranked idea AND __proto__'s idea
  assert.ok(card.html.includes('Beta Deeply Ranked Idea'), 'deeply ranked repo item must be embedded');
  assert.ok(card.html.includes('Proto Repo Idea'), '__proto__ repo item must be embedded safely');
  // Ensure [hidden] beats Tailwind display utilities like `flex` (e.g. #overview-needs-you when empty)
  assert.match(card.html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  const emptyNeedsYouCard = writeChatCard({ view: 'overview', state: { proposals: [] }, monitor: { streams: [], collisions: [] } });
  assert.match(emptyNeedsYouCard.html, /id="overview-needs-you"[^>]*hidden/);

  // Lightweight deterministic DOM harness executing the actual extracted inline <script>
  const scriptMatches = [...card.html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  const jsonTag = scriptMatches.find((m) => /id="card-counts-data"/.test(m[1]));
  const inlineJsTag = scriptMatches.find((m) => !/src=/.test(m[1]) && !/application\/json/.test(m[1]));
  assert.ok(jsonTag && inlineJsTag, 'expected embedded JSON data and inline script');

  function parseAttrs(str) {
    const attrs = {};
    for (const m of str.matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
      attrs[m[1]] = m[2] !== undefined ? m[2] : '';
    }
    return attrs;
  }

  const elementsById = new Map();
  const makeEl = (tag, attrs = {}, text = '') => {
    const listeners = {};
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      hidden: Object.prototype.hasOwnProperty.call(attrs, 'hidden'),
      tabIndex: attrs.tabindex !== undefined ? Number(attrs.tabindex) : 0,
      textContent: text,
      value: '',
      focused: false,
      children: [],
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'tabindex') this.tabIndex = Number(v); },
      removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn); },
      dispatch(ev, payload = {}) {
        const event = { key: '', preventDefault() {}, ...payload };
        for (const fn of listeners[ev] || []) fn(event);
      },
      focus() { this.focused = true; },
      scrollIntoView() {},
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const ch of node.children) {
            if (matchesSel(ch, sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
    };
    if (attrs.id) elementsById.set(attrs.id, el);
    return el;
  };
  const matchesSel = (el, sel) => {
    for (const m of sel.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)) {
      const val = el.getAttribute(m[1]);
      if (val === null) return false;
      if (m[2] !== undefined && val !== m[2]) return false;
    }
    return true;
  };

  const root = makeEl('body');
  elementsById.set('card-counts-data', makeEl('script', { id: 'card-counts-data' }, jsonTag[2]));
  for (const id of [
    'card-view-title', 'repo-filter', 'count-you', 'count-ai', 'count-ready', 'count-queued',
    'count-inbox', 'count-backlog', 'count-human-live', 'count-ai-running', 'count-board-active',
    'count-board-rq', 'footer-train-text', 'footer-deferred-wrap', 'footer-deferred-text',
    'inbox-feedback-banner', 'overview-needs-you', 'overview-needs-you-text',
  ]) {
    const m = card.html.match(new RegExp(`<([a-z]+)\\b([^>]*\\bid="${id}"[^>]*)>([^<]*)`, 'i'));
    if (m) root.children.push(makeEl(m[1], parseAttrs(m[2]), m[3]));
  }
  for (const m of card.html.matchAll(/<button\b([^>]*role="tab"[^>]*)>/gi)) {
    root.children.push(makeEl('button', parseAttrs(m[1])));
  }
  for (const m of card.html.matchAll(/<div\b([^>]*role="tabpanel"[^>]*)>/gi)) {
    root.children.push(makeEl('div', parseAttrs(m[1])));
  }
  for (const m of card.html.matchAll(/<section\b([^>]*data-filter-section="([^"]+)"[^>]*)>([\s\S]*?)<\/section>/gi)) {
    const sec = makeEl('section', parseAttrs(m[1]));
    const inner = m[3];
    for (const rm of inner.matchAll(/<div\b([^>]*data-repo-item="([^"]*)"[^>]*)>([\s\S]*?)(?=<div\b[^>]*data-repo-item=|<p\b[^>]*data-filter-empty=|$)/gi)) {
      const row = makeEl('div', parseAttrs(rm[1]));
      const numM = rm[3].match(/<span\b([^>]*data-row-num="1"[^>]*)>([^<]*)<\/span>/i);
      if (numM) row.children.push(makeEl('span', parseAttrs(numM[1]), numM[2]));
      sec.children.push(row);
    }
    const emptyM = inner.match(/<p\b([^>]*data-filter-empty="1"[^>]*)>([^<]*)<\/p>/i);
    if (emptyM) sec.children.push(makeEl('p', parseAttrs(emptyM[1]), emptyM[2]));
    const moreM = inner.match(/<p\b([^>]*data-more-footer="1"[^>]*)>([^<]*)<\/p>/i);
    if (moreM) sec.children.push(makeEl('p', parseAttrs(moreM[1]), moreM[2]));
    root.children.push(sec);
  }

  const fakeDoc = {
    getElementById: (id) => elementsById.get(id) || null,
    querySelectorAll: (sel) => root.querySelectorAll(sel),
  };
  vm.runInNewContext(inlineJsTag[2], { document: fakeDoc });

  // 1. Click through tabs & verify aria-selected, panel visibility, tabindex, and header title
  const inboxTab = elementsById.get('tab-inbox');
  const overviewPanel = elementsById.get('panel-overview');
  const inboxPanel = elementsById.get('panel-inbox');
  inboxTab.dispatch('click');
  assert.equal(inboxTab.getAttribute('aria-selected'), 'true');
  assert.equal(overviewPanel.hidden, true);
  assert.equal(inboxPanel.hidden, false);
  assert.equal(inboxPanel.getAttribute('tabindex'), '0');
  assert.equal(elementsById.get('card-view-title').textContent, 'Inbox & Triage');

  // 2. Keyboard End -> Settings, ArrowRight wraps -> Mission Control
  inboxTab.dispatch('keydown', { key: 'End' });
  assert.equal(elementsById.get('tab-settings').getAttribute('aria-selected'), 'true');
  assert.equal(elementsById.get('card-view-title').textContent, 'Settings & Budget');
  elementsById.get('tab-settings').dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(elementsById.get('tab-overview').getAttribute('aria-selected'), 'true');

  // 3. Repo filter: beta (whose 1 Inbox idea was globally ranked #20!) -> shows row "1. ", hides empty, updates stale & train & deferred
  const repoSel = elementsById.get('repo-filter');
  const inboxSec = root.querySelectorAll('[data-filter-section="inbox"]')[0];
  const backlogSec = root.querySelectorAll('[data-filter-section="backlog"]')[0];
  repoSel.value = 'beta';
  repoSel.dispatch('change');
  assert.equal(elementsById.get('count-inbox').textContent, '1');
  assert.equal(elementsById.get('count-queued').textContent, '1');
  assert.equal(elementsById.get('inbox-feedback-banner').textContent, '1 stale awaiting review');
  assert.equal(elementsById.get('footer-train-text').textContent, '0 ready');
  assert.equal(elementsById.get('footer-deferred-wrap').hidden, true);
  const betaInboxVisible = inboxSec.querySelectorAll('[data-repo-item]').filter((r) => !r.hidden);
  assert.equal(betaInboxVisible.length, 1);
  assert.equal(betaInboxVisible[0].querySelector('[data-row-num]').textContent, '1. ');
  assert.equal(inboxSec.querySelector('[data-filter-empty]').hidden, true);
  assert.equal(backlogSec.querySelector('[data-filter-empty]').hidden, false);

  // 4. Repo filter: alpha (6 inbox + 6 backlog + 1 clean train + 1 deferred) -> shows 4 numbered 1..4 AND "+2 more"
  repoSel.value = 'alpha';
  repoSel.dispatch('change');
  assert.equal(elementsById.get('count-inbox').textContent, '6');
  assert.equal(elementsById.get('inbox-feedback-banner').textContent, '2 stale awaiting review');
  assert.equal(elementsById.get('footer-train-text').textContent, '1 clean');
  assert.equal(elementsById.get('footer-deferred-wrap').hidden, false);
  assert.equal(elementsById.get('footer-deferred-text').textContent, '1 queued auto-deferred');
  const alphaInboxVisible = inboxSec.querySelectorAll('[data-repo-item]').filter((r) => !r.hidden);
  assert.equal(alphaInboxVisible.length, 4);
  assert.deepEqual(alphaInboxVisible.map((r) => r.querySelector('[data-row-num]').textContent), ['1. ', '2. ', '3. ', '4. ']);
  assert.equal(inboxSec.querySelector('[data-more-footer]').hidden, false);
  assert.equal(inboxSec.querySelector('[data-more-footer]').textContent, '+2 more in Inbox');
  assert.equal(backlogSec.querySelector('[data-more-footer]').hidden, false);
  assert.equal(backlogSec.querySelector('[data-more-footer]').textContent, '+2 more open work nodes');

  // 5. Hostile __proto__ repo name resolves cleanly via hasOwnProperty
  repoSel.value = '__proto__';
  repoSel.dispatch('change');
  assert.equal(elementsById.get('count-inbox').textContent, '1');
  assert.equal(inboxSec.querySelectorAll('[data-repo-item]').filter((r) => !r.hidden).length, 1);

  // 6. Reset back to All repos restores full totals & +N more
  repoSel.value = '';
  repoSel.dispatch('change');
  assert.equal(elementsById.get('count-inbox').textContent, '21');
  assert.equal(inboxSec.querySelector('[data-more-footer]').textContent, '+17 more in Inbox');
});

test('chat card renders prominent cross-tab auth-expired banner, error dot, and rescore action when ADC expires', () => {
  const state = {
    mode: 'auto-budget',
    decisionsNeedsReauth: true,
    lastScanError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.',
    proposals: [
      {
        id: 'spec_unscored_a',
        title: 'First unscored idea',
        repoName: 'turflight',
        status: 'proposed',
        ideaSize: 'M',
        decisionStatus: 'auth_error',
        decisionError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt).',
      },
      {
        id: 'spec_unscored_b',
        title: 'Second unscored idea',
        repoName: 'turflight',
        status: 'proposed',
        ideaSize: 'S',
        decisionStatus: 'unscored',
      },
    ],
  };

  const summary = buildMissionControlChatSummary({ view: 'overview', state, config: {} });
  assert.equal(summary.authAlert.needsReauth, true);
  assert.equal(summary.authAlert.kind, 'expired_session');
  assert.equal(summary.authAlert.unscoredCount, 2);
  assert.ok(summary.needsYou[0].includes('Vertex AI auth expired (2 unscored)'));
  assert.equal(summary.suggestedActions[0].id, 'rescore_after_reauth');
  assert.equal(summary.suggestedActions[0].command, 'scan');

  const html = renderChatCardHtml(summary);
  assert.ok(html.includes('id="card-auth-alert"'));
  assert.ok(html.includes('Scoring paused · Vertex AI auth expired'));
  assert.ok(html.includes('2 unscored'));
  assert.ok(html.includes('gcloud auth application-default login'));
  assert.ok(html.includes('bg-[var(--error)]'));
  assert.ok(
    html.indexOf('id="card-auth-alert"') < html.indexOf('role="tablist"'),
    'Auth alert banner must appear above the tab bar so it stays visible across all 6 screens',
  );
});

test('chat card suppresses stale Vertex ADC auth-expired banners when config.decisions resolves to a non-Vertex source', () => {
  const staleVertexState = {
    mode: 'auto-budget',
    decisionsNeedsReauth: true,
    lastScanError:
      'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.',
    proposals: [
      {
        id: 'spec_non_vertex_a',
        title: 'Pending idea with stale ADC error',
        repoName: 'turflight',
        status: 'proposed',
        ideaSize: 'S',
        decisionStatus: 'auth_error',
        decisionError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt).',
      },
    ],
  };

  // 1. Keychain auth (useVertex: false + readKeychainImpl returns API key)
  const keychainSummary = buildMissionControlChatSummary({
    view: 'overview',
    state: staleVertexState,
    config: { decisions: { useVertex: false, vertexProject: '' } },
    env: {},
    readKeychainImpl: () => 'AIzaSyMockedKeychainKey',
  });
  assert.equal(keychainSummary.authAlert.needsReauth, false);
  assert.equal(keychainSummary.needsYou.some((x) => /Vertex AI auth|ADC/i.test(x)), false);
  assert.equal(keychainSummary.suggestedActions.some((a) => a.id === 'rescore_after_reauth'), false);
  const keychainHtml = renderChatCardHtml(keychainSummary);
  assert.equal(keychainHtml.includes('card-auth-alert'), false);

  // 2. Environment GEMINI_API_KEY auth (useVertex: false + env.GEMINI_API_KEY)
  const envSummary = buildMissionControlChatSummary({
    view: 'overview',
    state: staleVertexState,
    config: { decisions: { useVertex: false, vertexProject: '' } },
    env: { GEMINI_API_KEY: 'AIzaSyEnvApiKey' },
  });
  assert.equal(envSummary.authAlert.needsReauth, false);
  const envHtml = renderChatCardHtml(envSummary);
  assert.equal(envHtml.includes('card-auth-alert'), false);

  // 3. Unconfigured non-Vertex config (source: 'none') also suppresses Vertex ADC alert
  const unconfiguredSummary = buildMissionControlChatSummary({
    view: 'overview',
    state: staleVertexState,
    config: { decisions: { useVertex: false, vertexProject: '', useKeychain: false } },
    env: {},
  });
  assert.equal(unconfiguredSummary.authAlert.needsReauth, false);
  assert.equal(renderChatCardHtml(unconfiguredSummary).includes('card-auth-alert'), false);

  // 4. Active Vertex config still surfaces the Vertex ADC alert banner
  const vertexSummary = buildMissionControlChatSummary({
    view: 'overview',
    state: staleVertexState,
    config: { decisions: { useVertex: true, vertexProject: 'active-vertex-proj', vertexLocation: 'global' } },
    env: {},
  });
  assert.equal(vertexSummary.authAlert.needsReauth, true);
  assert.ok(renderChatCardHtml(vertexSummary).includes('id="card-auth-alert"'));
});
