import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildMissionControlChatSummary,
  escapeHtml,
  renderMissionControlCardHtml,
  writeMissionControlCard,
} from '../scripts/chat-card.mjs';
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
