import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildViewPayload, emptyState, loadConfig, readState, writeState } from '../scripts/ledger.mjs';
import {
  buildSpeculativePrompt,
  createSpeculativeWorktree,
  detectAlreadyMergedSpecBranch,
  flushWorktreeForProposalAsync,
  inspectBuilderTranscriptActivity,
  launchSpeculativeBuild,
  pollActiveBuildsAndDrain,
  reconcileBuildsOnStartup,
  resumeSpeculativeBuild,
} from '../scripts/runner.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  }).trim();
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedRepo() {
  const repoDir = makeTempDir('spec-restart-repo-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'restart-recovery-fixture', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
  );
  fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export function value() { return 1; }\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);
  return repoDir;
}

function writeTranscript(brainDir, convId, lines, mtimeDate = null) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, 'transcript.jsonl');
  fs.writeFileSync(filePath, lines.map((obj) => JSON.stringify(obj)).join('\n') + '\n');
  if (mtimeDate instanceof Date) {
    fs.utimesSync(filePath, mtimeDate, mtimeDate);
  }
  return filePath;
}

function makeLsEnv() {
  return {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41998',
    ANTIGRAVITY_CSRF_TOKEN: 'test-restart-ls-token',
  };
}

function seedBuildingProposal(state, repoDir, slug, overrides = {}) {
  const wt = createSpeculativeWorktree(repoDir, slug);
  const nowIso = (overrides.now instanceof Date ? overrides.now : new Date()).toISOString();
  const proposal = {
    id: overrides.id || `spec_${slug.replace(/[^a-z0-9]/gi, '').slice(0, 10)}`,
    slug,
    fingerprint: `fp-${slug}`,
    title: overrides.title || `Fixture ${slug}`,
    category: 'reliability',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    files: overrides.files || ['src/index.js'],
    testHint: 'npm test',
    status: overrides.status || 'building',
    createdAt: nowIso,
    updatedAt: nowIso,
    build: {
      repoRoot: repoDir,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseBranch: wt.baseBranch || 'main',
      baseCommit: wt.baseCommit,
      dispatchStatus: 'dispatched',
      conversationId: overrides.conversationId || `conv-${slug}`,
      launchedAt: nowIso,
      executor: overrides.executor || 'local',
      tokensUsed: overrides.tokensUsed ?? 1200,
      sessionTokensUsed: overrides.sessionTokensUsed ?? 1200,
      ...(overrides.build || {}),
    },
  };
  state.proposals.push(proposal);
  return { wt, proposal };
}

test('Requirement 1: buildSpeculativePrompt and .speculative-brief.md include explicit no-auto-merge worktree isolation rule', async () => {
  const tmpDir = makeTempDir('spec-prompt-rule-');
  const repoDir = seedRepo();
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  try {
    const proposal = {
      id: 'spec_nomerge1',
      slug: 'no-merge-rule',
      fingerprint: 'fp-no-merge-rule',
      title: 'Add safe retry helper',
      category: 'reliability',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/index.js'],
      testHint: 'npm test',
      status: 'proposed',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const state = emptyState();
    state.proposals.push(proposal);
    writeState(state, statePath);

    const config = loadConfig({ userConfigPath });
    const promptPreview = buildSpeculativePrompt(
      proposal,
      {
        worktreePath: path.join(repoDir, '.worktrees', 'spec-no-merge-rule'),
        branch: 'spec/no-merge-rule',
        baseBranch: 'main',
        baseCommit: git(repoDir, ['rev-parse', 'HEAD']),
      },
      config,
    );
    assert.match(promptPreview, /Do NOT merge this branch into `main` \(or `main`\)/);
    assert.match(promptPreview, /do NOT switch branches, and do NOT delete or recreate the worktree/);
    assert.match(promptPreview, /overrides any general git worktree auto-merge rule/);

    const launched = await launchSpeculativeBuild('spec_nomerge1', {
      statePath,
      userConfigPath,
      dispatchConversation: false,
    });
    assert.equal(launched.ok, true);
    const briefContent = fs.readFileSync(launched.briefPath, 'utf8');
    assert.match(briefContent, /Do NOT merge this branch into `main`/);
    assert.match(briefContent, /overrides any general git worktree auto-merge rule/);
    assert.match(briefContent, new RegExp(launched.branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Requirement 2: externally merged branches reconcile as adopted (tokensAdopted) via branch ancestor, merge log grep, and headCommit; genuinely missing unmerged branches still flush red', async () => {
  const tmpDir = makeTempDir('spec-ext-merge-');
  const repoDir = seedRepo();
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  try {
    // Case A: Branch ref still exists, merged into main, worktree deleted
    const stateA = emptyState();
    const { wt: wtA } = seedBuildingProposal(stateA, repoDir, 'ext-ancestor', {
      id: 'spec_ext_a',
      tokensUsed: 1500,
    });
    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'index.js'), 'export function value() { return 2; }\n');
    git(wtA.worktreePath, ['add', 'src/index.js']);
    git(wtA.worktreePath, ['commit', '-m', 'feat: bump value to 2']);
    git(repoDir, ['merge', '--no-ff', wtA.branch, '-m', `Merge ${wtA.branch}`]);
    git(repoDir, ['worktree', 'remove', '--force', wtA.worktreePath]);
    writeState(stateA, statePath);

    const detA = detectAlreadyMergedSpecBranch(repoDir, wtA.branch, 'main', wtA.baseCommit, 'Fixture ext-ancestor');
    assert.equal(detA.merged, true);
    assert.equal(detA.method, 'branch_ancestor');

    const resA = await flushWorktreeForProposalAsync('spec_ext_a', { statePath, userConfigPath });
    assert.equal(resA.ok, true);
    assert.equal(resA.outcome, 'adopted');
    assert.equal(resA.proposal.status, 'adopted');
    assert.equal(resA.proposal.build.alreadyMergedExternally, true);
    assert.ok(resA.proposal.build.mergedAt);
    assert.equal(resA.proposal.build.verifyReason, 'Branch commits already merged into main; reconciled as adopted.');
    assert.equal(resA.proposal.build.recoveryState, '');
    assert.equal(resA.proposal.build.holdKind, '');
    assert.equal(resA.state.dailyUsage.tokensAdopted, 1500);
    assert.equal(resA.state.dailyUsage.tokensWasted, 0);
    assert.equal(resA.state.stats.adopted, 1);
    assert.equal(resA.state.stats.flushedRed, 0);

    // Case B: Branch ref AND worktree both deleted after --no-ff merge commit ("Merge spec/...")
    const stateB = emptyState();
    const { wt: wtB } = seedBuildingProposal(stateB, repoDir, 'ext-loggrep', {
      id: 'spec_ext_b',
      tokensUsed: 900,
    });
    fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'index.js'), 'export function value() { return 3; }\n');
    git(wtB.worktreePath, ['add', 'src/index.js']);
    git(wtB.worktreePath, ['commit', '-m', 'feat: bump value to 3']);
    git(repoDir, ['merge', '--no-ff', wtB.branch, '-m', `Merge ${wtB.branch} into main`]);
    git(repoDir, ['worktree', 'remove', '--force', wtB.worktreePath]);
    git(repoDir, ['branch', '-d', wtB.branch]);
    writeState(stateB, statePath);

    const detB = detectAlreadyMergedSpecBranch(repoDir, wtB.branch, 'main', wtB.baseCommit, 'Fixture ext-loggrep');
    assert.equal(detB.merged, true);
    assert.equal(detB.method, 'merge_log_grep');

    const resB = await flushWorktreeForProposalAsync('spec_ext_b', { statePath, userConfigPath });
    assert.equal(resB.ok, true);
    assert.equal(resB.outcome, 'adopted');
    assert.equal(resB.state.dailyUsage.tokensAdopted, 900);
    assert.equal(resB.state.dailyUsage.tokensWasted, 0);

    // Case C: Fast-forward merged (no merge commit mentioning branch), branch + worktree deleted, headCommit recorded
    const stateC = emptyState();
    const { wt: wtC, proposal: propC } = seedBuildingProposal(stateC, repoDir, 'ext-headsha', {
      id: 'spec_ext_c',
      tokensUsed: 750,
    });
    fs.writeFileSync(path.join(wtC.worktreePath, 'src', 'index.js'), 'export function value() { return 4; }\n');
    git(wtC.worktreePath, ['add', 'src/index.js']);
    git(wtC.worktreePath, ['commit', '-m', 'feat: fast-forward value to 4']);
    const headShaC = git(wtC.worktreePath, ['rev-parse', 'HEAD']);
    propC.build.headCommit = headShaC;
    git(repoDir, ['merge', '--ff-only', wtC.branch]);
    git(repoDir, ['worktree', 'remove', '--force', wtC.worktreePath]);
    git(repoDir, ['branch', '-d', wtC.branch]);
    writeState(stateC, statePath);

    const detC = detectAlreadyMergedSpecBranch(
      repoDir,
      wtC.branch,
      'main',
      wtC.baseCommit,
      'Fixture ext-headsha',
      { headCommit: headShaC },
    );
    assert.equal(detC.merged, true);
    assert.equal(detC.method, 'head_commit_ancestor');

    const resC = await flushWorktreeForProposalAsync('spec_ext_c', { statePath, userConfigPath });
    assert.equal(resC.ok, true);
    assert.equal(resC.outcome, 'adopted');
    assert.equal(resC.state.dailyUsage.tokensAdopted, 750);
    assert.equal(resC.state.dailyUsage.tokensWasted, 0);

    // Case D: Missing worktree with NO merged commits -> stays flushed_red and credits tokensWasted
    const stateD = emptyState();
    const { wt: wtD } = seedBuildingProposal(stateD, repoDir, 'genuinely-missing', {
      id: 'spec_ext_d',
      tokensUsed: 600,
    });
    git(repoDir, ['worktree', 'remove', '--force', wtD.worktreePath]);
    writeState(stateD, statePath);

    const detD = detectAlreadyMergedSpecBranch(repoDir, wtD.branch, 'main', wtD.baseCommit, 'Fixture genuinely-missing');
    assert.equal(detD.merged, false);

    const resD = await flushWorktreeForProposalAsync('spec_ext_d', { statePath, userConfigPath });
    assert.equal(resD.ok, false);
    assert.equal(resD.outcome, 'flushed_red');
    assert.equal(resD.proposal.status, 'flushed_red');
    assert.equal(resD.state.dailyUsage.tokensWasted, 600);
    assert.equal(resD.state.dailyUsage.tokensAdopted, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Requirement 3: inspectBuilderTranscriptActivity detects RUNNING steps and recently modified transcripts and prevents premature flush', async () => {
  const tmpDir = makeTempDir('spec-transcript-running-');
  const repoDir = seedRepo();
  const brainDir = path.join(tmpDir, 'brain');
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  try {
    const now = new Date('2026-12-22T22:00:00.000Z');
    const recentIso = new Date(now.getTime() - 20_000).toISOString();
    const oldDate = new Date(now.getTime() - 20 * 60_000);
    const oldIso = oldDate.toISOString();

    // 1. Recent RUNNING step in transcript tail (detached cross-review / test subprocess)
    writeTranscript(
      brainDir,
      'conv-step-running',
      [
        { step_index: 1, type: 'USER', status: 'DONE', created_at: oldIso, content: 'Implement fix' },
        { step_index: 2, type: 'RUN_COMMAND', status: 'RUNNING', created_at: recentIso, content: 'node cross-review.mjs' },
      ],
      oldDate,
    );
    const actRunning = inspectBuilderTranscriptActivity('conv-step-running', '', {
      brainDir,
      now,
      idleSettleMs: 0,
    });
    assert.equal(actRunning.busy, true);
    assert.equal(actRunning.reason, 'transcript_step_running');
    assert.deepEqual(actRunning.activeTaskIds, []);

    // 2. Stale RUNNING step beyond activeTaskMaxAgeMs -> not busy
    writeTranscript(
      brainDir,
      'conv-step-stale',
      [{ step_index: 2, type: 'RUN_COMMAND', status: 'RUNNING', created_at: oldIso }],
      oldDate,
    );
    const actStale = inspectBuilderTranscriptActivity('conv-step-stale', '', {
      brainDir,
      now,
      idleSettleMs: 0,
      activeTaskMaxAgeMs: 15 * 60_000,
    });
    assert.equal(actStale.busy, false);

    // 3. Recently modified transcript within idleSettleMs (even if last step is DONE) -> busy
    const freshMtime = new Date(now.getTime() - 5_000);
    writeTranscript(
      brainDir,
      'conv-recent-mtime',
      [{ step_index: 3, type: 'ASSISTANT', status: 'DONE', created_at: freshMtime.toISOString(), content: 'Done' }],
      freshMtime,
    );
    const actRecentMtime = inspectBuilderTranscriptActivity('conv-recent-mtime', '', {
      brainDir,
      now,
      idleSettleMs: 45_000,
    });
    assert.equal(actRecentMtime.busy, true);
    assert.equal(actRecentMtime.reason, 'transcript_step_running');

    // Once mtime is older than idleSettleMs -> not busy
    const actSettled = inspectBuilderTranscriptActivity('conv-recent-mtime', '', {
      brainDir,
      now: new Date(freshMtime.getTime() + 60_000),
      idleSettleMs: 45_000,
    });
    assert.equal(actSettled.busy, false);

    // 4. pollActiveBuildsAndDrain defers auto-flush when transcript_step_running is active
    const state = emptyState(now);
    const { wt } = seedBuildingProposal(state, repoDir, 'guard-step-running', {
      id: 'spec_steprun1',
      conversationId: 'conv-step-running',
      now: new Date(now.getTime() - 120_000),
    });
    writeState(state, statePath);

    const pollRes = await pollActiveBuildsAndDrain({
      statePath,
      userConfigPath,
      brainDir,
      now,
      minAgeMs: 0,
      idleSettleMs: 0,
      drain: false,
      promoteDeferred: false,
      env: makeLsEnv(),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            conversation: { state: { runState: 'RUN_STATE_IDLE', updateTime: oldIso } },
          });
        },
      }),
    });
    assert.equal(pollRes.verified.length, 0);
    assert.equal(fs.existsSync(wt.worktreePath), true);
    const afterProp = pollRes.state.proposals.find((p) => p.id === 'spec_steprun1');
    assert.equal(afterProp.status, 'building');
    assert.equal(afterProp.build.autoVerifyDeferredReason, 'transcript_step_running');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Requirement 4: reconcileBuildsOnStartup preserves restart-interrupted builds, reconciles merged/missing/fleet/awaiting_ls, and pollActiveBuildsAndDrain never auto-flushes interrupted builds', async () => {
  const tmpDir = makeTempDir('spec-startup-reconcile-');
  const repoDir = seedRepo();
  const brainDir = path.join(tmpDir, 'brain');
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  try {
    const now = new Date('2026-12-22T22:10:00.000Z');
    const oldDate = new Date(now.getTime() - 10 * 60_000);
    const state = emptyState(now);
    state.daemon.lastBootId = 'boot-old-111';

    // 1. Local idle build interrupted by restart (has uncommitted work) -> must be preserved as interrupted_on_restart
    const { wt: wtInterrupted } = seedBuildingProposal(state, repoDir, 'restart-interrupted', {
      id: 'spec_int1',
      conversationId: 'conv-int-1',
      now: oldDate,
    });
    fs.writeFileSync(path.join(wtInterrupted.worktreePath, 'src', 'index.js'), 'export function value() { return 42; }\n');

    // 2. Local build whose branch was externally merged and worktree removed -> must reconcile as adopted
    const { wt: wtMerged } = seedBuildingProposal(state, repoDir, 'startup-merged', {
      id: 'spec_merged1',
      conversationId: 'conv-merged-1',
      tokensUsed: 1100,
      now: oldDate,
    });
    fs.writeFileSync(path.join(wtMerged.worktreePath, 'src', 'index.js'), 'export function value() { return 10; }\n');
    git(wtMerged.worktreePath, ['add', 'src/index.js']);
    git(wtMerged.worktreePath, ['commit', '-m', 'feat: external merge before restart']);
    git(repoDir, ['merge', '--no-ff', wtMerged.branch, '-m', `Merge ${wtMerged.branch}`]);
    git(repoDir, ['worktree', 'remove', '--force', wtMerged.worktreePath]);

    // 3. Local build whose worktree is missing and NOT merged -> marked worktree_missing (needs_attention), NOT flushed_red
    const { wt: wtMissing } = seedBuildingProposal(state, repoDir, 'startup-missing', {
      id: 'spec_missing1',
      conversationId: 'conv-missing-1',
      now: oldDate,
    });
    git(repoDir, ['worktree', 'remove', '--force', wtMissing.worktreePath]);

    // 4. Remote fleet build -> left untouched on startup
    seedBuildingProposal(state, repoDir, 'startup-fleet', {
      id: 'spec_fleet1',
      executor: 'fleet',
      conversationId: '',
      build: { fleetJobId: 'job-restart-1', fleetWorker: 'worker-linux', builderRunState: 'FLEET_RUNNING' },
      now: oldDate,
    });

    // 5. Local build where Antigravity LS is not ready yet at boot -> awaiting_ls
    const { wt: wtAwait } = seedBuildingProposal(state, repoDir, 'startup-await-ls', {
      id: 'spec_await1',
      conversationId: 'conv-await-1',
      now: oldDate,
    });
    fs.writeFileSync(path.join(wtAwait.worktreePath, 'src', 'index.js'), 'export function value() { return 77; }\n');

    writeState(state, statePath);

    let awaitLsReady = false;
    const fakeFetch = async (_url, init) => {
      const payload = JSON.parse(init?.body || '{}');
      if (payload.conversationId === 'conv-await-1' && !awaitLsReady) {
        return { ok: false, status: 503, async text() { return ''; } };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            conversation: { state: { runState: 'RUN_STATE_IDLE', updateTime: oldDate.toISOString() } },
          });
        },
      };
    };

    const rec = await reconcileBuildsOnStartup({
      statePath,
      userConfigPath,
      brainDir,
      serverBootId: 'boot-new-222',
      now,
      env: makeLsEnv(),
      fetchImpl: fakeFetch,
    });

    assert.equal(rec.ok, true);
    assert.equal(rec.isRestart, true);
    assert.equal(rec.recoveredCount, 1);
    assert.equal(rec.interruptedCount, 1);
    assert.equal(rec.awaitingLsCount, 1);
    assert.equal(rec.missingCount, 1);

    const pInt = rec.state.proposals.find((p) => p.id === 'spec_int1');
    assert.equal(pInt.status, 'building');
    assert.equal(pInt.build.recoveryState, 'interrupted_on_restart');
    assert.equal(pInt.build.autoVerifyStatus, 'needs_attention');
    assert.equal(pInt.build.holdKind, 'restart_interrupted');
    assert.ok(pInt.build.interruptedAt);
    assert.match(pInt.build.verifyReason, /Builder paused when Antigravity restarted/i);
    assert.equal(fs.existsSync(wtInterrupted.worktreePath), true, 'interrupted worktree must be preserved');

    const pMerged = rec.state.proposals.find((p) => p.id === 'spec_merged1');
    assert.equal(pMerged.status, 'adopted');
    assert.equal(pMerged.build.alreadyMergedExternally, true);
    assert.equal(rec.state.dailyUsage.tokensAdopted, 1100);
    assert.equal(rec.state.dailyUsage.tokensWasted, 0);

    const pMissing = rec.state.proposals.find((p) => p.id === 'spec_missing1');
    assert.equal(pMissing.status, 'building');
    assert.equal(pMissing.build.recoveryState, 'worktree_missing');
    assert.equal(pMissing.build.autoVerifyStatus, 'needs_attention');
    assert.equal(pMissing.build.holdKind, 'restart_interrupted');

    const pFleet = rec.state.proposals.find((p) => p.id === 'spec_fleet1');
    assert.equal(pFleet.status, 'building');
    assert.equal(pFleet.build.recoveryState || '', '');

    const pAwait = rec.state.proposals.find((p) => p.id === 'spec_await1');
    assert.equal(pAwait.status, 'building');
    assert.equal(pAwait.build.recoveryState, 'awaiting_ls');

    assert.equal(rec.state.daemon.lastBootId, 'boot-new-222');
    assert.equal(rec.state.daemon.recoveredCount, 1);
    assert.equal(rec.state.daemon.interruptedCount, 1);
    assert.ok(rec.state.daemon.lastReconcileAt);
    assert.match(rec.state.daemon.lastReconcileSummary, /recovered=1/);
    assert.match(rec.state.daemon.lastReconcileSummary, /interrupted=1/);

    // Now LS comes up and pollActiveBuildsAndDrain runs:
    // - spec_int1 and spec_missing1 MUST NOT be auto-flushed
    // - spec_await1 transitions cleanly from awaiting_ls -> interrupted_on_restart (worktree preserved!)
    awaitLsReady = true;
    const pollAfter = await pollActiveBuildsAndDrain({
      statePath,
      userConfigPath,
      brainDir,
      now,
      minAgeMs: 0,
      idleSettleMs: 0,
      drain: false,
      promoteDeferred: false,
      env: makeLsEnv(),
      fetchImpl: fakeFetch,
    });
    assert.equal(pollAfter.verified.length, 0);
    assert.equal(fs.existsSync(wtInterrupted.worktreePath), true);
    assert.equal(fs.existsSync(wtAwait.worktreePath), true);

    const pIntAfter = pollAfter.state.proposals.find((p) => p.id === 'spec_int1');
    assert.equal(pIntAfter.status, 'building');
    assert.equal(pIntAfter.build.recoveryState, 'interrupted_on_restart');

    const pAwaitAfter = pollAfter.state.proposals.find((p) => p.id === 'spec_await1');
    assert.equal(pAwaitAfter.status, 'building');
    assert.equal(pAwaitAfter.build.recoveryState, 'interrupted_on_restart');
    assert.equal(pAwaitAfter.build.autoVerifyStatus, 'needs_attention');
    assert.equal(pAwaitAfter.build.holdKind, 'restart_interrupted');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Requirement 5 & 6: POST /api/proposals/:id/resume happy path, 409 BUILDER_ACTIVE, 409 NO_WORKTREE, startup reconcile ordering, and buildViewPayload observability', async () => {
  const tmpDir = makeTempDir('spec-resume-http-');
  const repoDir = seedRepo();
  const brainDir = path.join(tmpDir, 'brain');
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  const now = new Date();
  const oldDate = new Date(now.getTime() - 5 * 60_000);
  const state = emptyState(now);
  state.daemon.lastBootId = 'boot-prev-001';
  state.lastScanSummary = 'harvested=3 creative=1 scored=2 active=4';
  state.lastValiditySummary = 'checked=2p+1b discarded=0 status=ok';

  // Interrupted build with partial uncommitted change + 1 commit ahead
  const { wt: wtResume } = seedBuildingProposal(state, repoDir, 'resume-me', {
    id: 'spec_resume1',
    conversationId: 'conv-old-resume',
    now: oldDate,
    build: {
      diffLines: 12,
      mergeReadiness: { clean: true },
      mergeRot: { status: 'clean' },
    },
  });
  fs.writeFileSync(path.join(wtResume.worktreePath, 'src', 'index.js'), 'export function value() { return 5; }\n');
  git(wtResume.worktreePath, ['add', 'src/index.js']);
  git(wtResume.worktreePath, ['commit', '-m', 'wip: partial step 1']);
  fs.writeFileSync(path.join(wtResume.worktreePath, 'src', 'wip.js'), 'export const wip = true;\n');

  // Missing-worktree build (not merged)
  const { wt: wtGone } = seedBuildingProposal(state, repoDir, 'resume-missing', {
    id: 'spec_missing_res',
    conversationId: 'conv-gone',
    now: oldDate,
  });
  git(repoDir, ['worktree', 'remove', '--force', wtGone.worktreePath]);

  // Also add a flushed_red proposal to verify counts.flushedRed
  state.proposals.push({
    id: 'spec_flushed_hist',
    slug: 'flushed-hist',
    fingerprint: 'fp-flushed-hist',
    title: 'Previously flushed',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    status: 'flushed_red',
    createdAt: oldDate.toISOString(),
    updatedAt: oldDate.toISOString(),
  });
  writeState(state, statePath);

  let convRunState = 'RUN_STATE_IDLE';
  let capturedCreateBody = null;
  const fakeFetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes('ConversationService/GetConversation')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            conversation: { state: { runState: convRunState, updateTime: oldDate.toISOString() } },
          });
        },
      };
    }
    if (urlStr.includes('ConversationService/CreateConversation')) {
      capturedCreateBody = JSON.parse(init?.body || '{}');
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ conversation: { id: 'conv-resumed-999' } });
        },
      };
    }
    throw new Error(`Unexpected fetch URL: ${urlStr}`);
  };

  const srv = createSpeculativeServer({
    port: 0,
    statePath,
    userConfigPath,
    brainDir,
    serverBootId: 'boot-curr-002',
    ambientEnabled: false,
    buildPollIntervalMs: 0,
    fetchImpl: fakeFetch,
    env: makeLsEnv(),
  });

  try {
    await srv.startupReconcilePromise;
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
    const html = await (await fetch(`${baseUrl}/`)).text();
    const csrfMatch = html.match(/name="speculative-csrf"\s+content="([^"]+)"/);
    assert.ok(csrfMatch);
    const headers = {
      'Content-Type': 'application/json',
      'x-speculative-csrf': csrfMatch[1],
    };

    // 1. GET /api/state exposes daemon, persisted summaries, counts.needsAttention/interrupted/flushedRed, and build fields
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const view = await stateRes.json();
    assert.equal(view.daemon.lastBootId, 'boot-curr-002');
    assert.equal(view.daemon.interruptedCount, 1);
    assert.equal(view.counts.needsAttention, 2); // spec_resume1 (interrupted_on_restart) + spec_missing_res (worktree_missing)
    assert.equal(view.counts.interrupted, 1);
    assert.equal(view.counts.flushedRed, 1);
    assert.equal(view.ambient.lastScanSummary, 'harvested=3 creative=1 scored=2 active=4');
    assert.equal(view.ambient.lastValiditySummary, 'checked=2p+1b discarded=0 status=ok');
    const activeResume = view.activeProposals.find((p) => p.id === 'spec_resume1');
    assert.equal(activeResume.build.recoveryState, 'interrupted_on_restart');
    assert.equal(activeResume.build.holdKind, 'restart_interrupted');
    assert.ok(activeResume.build.interruptedAt);
    assert.equal(activeResume.build.worktreePath, wtResume.worktreePath);
    assert.equal(activeResume.build.branch, wtResume.branch);
    assert.equal(activeResume.build.baseBranch, 'main');
    assert.equal(activeResume.build.diffLines, 12);
    assert.deepEqual(activeResume.build.mergeReadiness, { clean: true });
    assert.deepEqual(activeResume.build.mergeRot, { status: 'clean' });

    // 2. CSRF guard rejects missing token
    const noCsrf = await fetch(`${baseUrl}/api/proposals/spec_resume1/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrf.status, 403);

    // 3. Unknown proposal -> 404
    const notFound = await fetch(`${baseUrl}/api/proposals/spec_unknown/resume`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(notFound.status, 404);

    // 4. Missing worktree -> 409 NO_WORKTREE
    const noWt = await fetch(`${baseUrl}/api/proposals/spec_missing_res/resume`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(noWt.status, 409);
    const noWtBody = await noWt.json();
    assert.equal(noWtBody.code, 'NO_WORKTREE');

    // 5. Active builder running -> 409 BUILDER_ACTIVE
    convRunState = 'RUN_STATE_RUNNING';
    const activeBlock = await fetch(`${baseUrl}/api/proposals/spec_resume1/resume`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(activeBlock.status, 409);
    const activeBlockBody = await activeBlock.json();
    assert.equal(activeBlockBody.code, 'BUILDER_ACTIVE');

    // 6. Idle interrupted builder -> 200 resumed, continuation prompt dispatched, recoveryState cleared
    convRunState = 'RUN_STATE_IDLE';
    const resumedRes = await fetch(`${baseUrl}/api/proposals/spec_resume1/resume`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(resumedRes.status, 200);
    const resumedBody = await resumedRes.json();
    assert.equal(resumedBody.ok, true);
    assert.equal(resumedBody.resumed, true);
    assert.equal(resumedBody.dispatched, true);
    assert.equal(resumedBody.conversationId, 'conv-resumed-999');
    assert.equal(resumedBody.proposal.build.recoveryState, '');
    assert.equal(resumedBody.proposal.build.interruptedAt, null);
    assert.equal(resumedBody.proposal.build.holdKind, '');
    assert.equal(resumedBody.proposal.build.autoVerifyStatus, '');
    assert.equal(resumedBody.proposal.build.verifyReason, '');
    assert.equal(resumedBody.proposal.build.builderRunState, 'RUN_STATE_RUNNING');
    assert.equal(resumedBody.proposal.build.resumeCount, 1);
    assert.ok(resumedBody.proposal.build.resumedAt);
    assert.equal(resumedBody.view.counts.interrupted, 0);

    // Continuation prompt includes existing git status, commits ahead, and no-auto-merge rule
    const sentPrompt = capturedCreateBody?.prompt?.[0]?.text || '';
    assert.match(sentPrompt, /wip\.js/);
    assert.match(sentPrompt, /wip: partial step 1/);
    assert.match(sentPrompt, /Do NOT merge this branch into `main`/);
    assert.match(sentPrompt, /overrides any general git worktree auto-merge rule/);

    // Brief file on disk was also refreshed with continuation context
    const briefText = fs.readFileSync(path.join(wtResume.worktreePath, '.speculative-brief.md'), 'utf8');
    assert.match(briefText, /Resume speculative task:/);
    assert.match(briefText, /wip: partial step 1/);

    // 7. Direct buildViewPayload check with fleet & observability fields
    const directState = readState(statePath);
    const directCfg = loadConfig({ userConfigPath });
    const directView = buildViewPayload(directState, directCfg);
    assert.equal(directView.daemon.lastBootId, 'boot-curr-002');
    assert.equal(typeof directView.counts.needsAttention, 'number');
    assert.equal(typeof directView.counts.interrupted, 'number');
    assert.equal(typeof directView.counts.flushedRed, 'number');

    // 8. Resuming a non-building proposal (already flushed_red) returns structured error
    const alreadyRes = await resumeSpeculativeBuild('spec_flushed_hist', { statePath, userConfigPath });
    assert.equal(alreadyRes.ok, false);
    assert.equal(alreadyRes.code, 'ALREADY_RESOLVED');
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Requirement 5b: concurrent resume returns 409 RESUME_IN_PROGRESS and failed LS dispatch preserves interrupted state (503 DISPATCH_FAILED)', async () => {
  const repoDir = seedRepo();
  const tmpDir = makeTempDir('spec-resume-race-');
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');

  const initialState = emptyState();
  initialState.daemon = { lastBootId: 'boot-race-1' };
  const { wt } = seedBuildingProposal(initialState, repoDir, 'resume-race-wt', {
    id: 'spec_race_1',
    title: 'Race-tested interrupted build',
    conversationId: 'conv-race-prev',
    build: {
      recoveryState: 'interrupted_on_restart',
      holdKind: 'restart_interrupted',
      autoVerifyStatus: 'needs_attention',
      verifyReason: 'Builder paused when Antigravity restarted.',
      builderRunState: 'RUN_STATE_IDLE',
    },
  });
  fs.writeFileSync(path.join(wt.worktreePath, 'partial.js'), 'export const partial = 1;\n', 'utf8');
  writeState(initialState, statePath);
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose' }), 'utf8');

  let releaseCreate = null;
  let createCalls = 0;
  let failDispatch = false;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('GetConversation')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }),
      };
    }
    if (u.includes('CreateConversation')) {
      createCalls += 1;
      if (failDispatch) {
        throw new Error('ECONNREFUSED');
      }
      await new Promise((resolve) => {
        releaseCreate = resolve;
      });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversationId: 'conv-race-new' }),
      };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath,
    ambient: false,
    reconcileOnStartup: false,
    serverBootId: 'boot-race-1',
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49998',
      ANTIGRAVITY_CSRF_TOKEN: 'race-csrf',
      SPECULATIVE_DEV_DISABLE_DISPATCH: '',
    },
    fetchImpl,
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    'Content-Type': 'application/json',
    Origin: baseUrl,
    'X-Speculative-CSRF': srv.csrfToken,
  };

  try {
    // 1. Dead LS dispatch fails closed with 503 DISPATCH_FAILED and preserves interrupted_on_restart
    failDispatch = true;
    const deadRes = await fetch(`${baseUrl}/api/proposals/spec_race_1/resume`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(deadRes.status, 503);
    const deadBody = await deadRes.json();
    assert.equal(deadBody.ok, false);
    assert.equal(deadBody.code, 'DISPATCH_FAILED');
    assert.equal(deadBody.proposal.build.recoveryState, 'interrupted_on_restart');
    assert.equal(deadBody.proposal.build.holdKind, 'restart_interrupted');
    assert.equal(Number(deadBody.proposal.build.resumeCount || 0), 0);

    // 2. Concurrent resume requests: second request gets 409 RESUME_IN_PROGRESS, only 1 dispatch occurs
    failDispatch = false;
    createCalls = 0;
    const req1Promise = fetch(`${baseUrl}/api/proposals/spec_race_1/resume`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    // Wait until req1 enters CreateConversation
    for (let i = 0; i < 40 && !releaseCreate; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseCreate, 'Expected first resume request to reach CreateConversation');

    const req2Res = await fetch(`${baseUrl}/api/proposals/spec_race_1/resume`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(req2Res.status, 409);
    const req2Body = await req2Res.json();
    assert.equal(req2Body.code, 'RESUME_IN_PROGRESS');

    releaseCreate();
    const req1Res = await req1Promise;
    assert.equal(req1Res.status, 200);
    const req1Body = await req1Res.json();
    assert.equal(req1Body.ok, true);
    assert.equal(req1Body.dispatched, true);
    assert.equal(req1Body.proposal.build.resumeCount, 1);
    assert.equal(createCalls, 1);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
