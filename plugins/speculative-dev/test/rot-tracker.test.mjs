import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildViewPayload,
  computeProposalFreshness,
  emptyState,
  expireOldDiscardBlocks,
  expireStaleProposals,
  loadConfig,
  readState,
  recordProposalValidations,
  writeState,
} from '../scripts/ledger.mjs';
import {
  auditReadyBranchMergeRot,
  flushWorktreeForProposal,
  launchSpeculativeBuild,
  runProposalRotSweep,
  runValidityCheck,
  updateSpeculativeBudget,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempConfigPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-rot-cfg-'));
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-rot-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line 1\nline 2\nline 3\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

async function listenEphemeral(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test('computeProposalFreshness, recordProposalValidations, and view ranking reward confirmed validity without breaking hash stability', () => {
  const t0 = new Date('2026-12-16T00:00:00.000Z');
  const t20h = new Date('2026-12-16T20:00:00.000Z');
  const t20h5m = new Date('2026-12-16T20:05:00.000Z');
  const config = { harvester: { proposalTtlHours: 24, staleTtlHours: 12, discardBlockTtlHours: 72, rotSweepMinutes: 5 } };

  const agingUnverified = {
    id: 'spec_old_unverified',
    fingerprint: 'fp-old-unv',
    status: 'proposed',
    title: 'Old unverified',
    proposedAt: t0.toISOString(),
    createdAt: t0.toISOString(),
    updatedAt: t0.toISOString(),
    decision: { pAdopt: 0.85, lane: 'propose_only', reviewTax: 1.0 },
  };
  const freshNew = {
    id: 'spec_fresh_new',
    fingerprint: 'fp-fresh-new',
    status: 'proposed',
    title: 'Fresh proposal',
    proposedAt: t20h.toISOString(),
    createdAt: t20h.toISOString(),
    updatedAt: t20h.toISOString(),
    decision: { pAdopt: 0.82, lane: 'propose_only', reviewTax: 1.0 },
  };
  const pinnedOld = {
    id: 'spec_pinned_old',
    fingerprint: 'fp-pinned-old',
    status: 'proposed',
    title: 'Pinned proposal',
    proposedAt: t0.toISOString(),
    createdAt: t0.toISOString(),
    updatedAt: t0.toISOString(),
    pinned: true,
    decision: { pAdopt: 0.84, lane: 'propose_only', reviewTax: 1.0 },
  };

  const unvMeta = computeProposalFreshness(agingUnverified, config, t20h);
  assert.equal(unvMeta.freshnessState, 'rot_risk');
  assert.ok(unvMeta.freshness < 0.52);

  const pinMeta = computeProposalFreshness(pinnedOld, config, t20h);
  assert.equal(pinMeta.freshness, 1);
  assert.equal(pinMeta.freshnessState, 'pinned');

  // Fresh 0.82 edges out 20h-old unverified 0.85, while pinned 0.84 stays above both
  const st0 = { ...emptyState(t20h), proposals: [agingUnverified, freshNew, pinnedOld] };
  const view0 = buildViewPayload(st0, config, {}, { now: t20h });
  assert.deepEqual(
    view0.activeProposals.map((p) => p.id),
    ['spec_pinned_old', 'spec_fresh_new', 'spec_old_unverified'],
  );
  assert.equal(view0.rotTracker.unverifiedProposals, 3);
  assert.equal(view0.rotTracker.agingProposals, 1);

  // Confirming agingUnverified is still valid stamps lastValidatedAt WITHOUT mutating updatedAt
  const valRes = recordProposalValidations(st0, ['spec_old_unverified'], { now: t20h });
  assert.equal(valRes.validatedCount, 1);
  const validatedItem = valRes.state.proposals.find((p) => p.id === 'spec_old_unverified');
  assert.equal(validatedItem.lastValidatedAt, t20h.toISOString());
  assert.equal(validatedItem.validationCount, 1);
  assert.equal(validatedItem.updatedAt, t0.toISOString());

  const valMeta = computeProposalFreshness(validatedItem, config, t20h5m);
  assert.equal(valMeta.freshnessState, 'fresh');
  assert.ok(valMeta.freshness >= 0.75);

  // Now that agingUnverified (0.85) was confirmed valid 5m ago, its unverifiedHours is ~0.08h (freshness ~0.998),
  // so it regains #1 over pinned 0.84 and fresh 0.82, and its ttlExpiresAt extends 24h from lastValidatedAt!
  const view1 = buildViewPayload(valRes.state, config, {}, { now: t20h5m });
  assert.deepEqual(
    view1.activeProposals.map((p) => p.id),
    ['spec_old_unverified', 'spec_pinned_old', 'spec_fresh_new'],
  );
  assert.equal(view1.activeProposals[0].lastValidatedAt, t20h.toISOString());
  assert.equal(view1.activeProposals[0].ttlExpiresAt, new Date(t20h.getTime() + 24 * 3600_000).toISOString());
  assert.equal(view1.rotTracker.unverifiedProposals, 2);

  // Even 50h after creation (past 24h proposalTtlHours), an item confirmed valid 10m ago MUST NOT auto-expire!
  const t50h = new Date(t0.getTime() + 50 * 3600_000);
  const t49h50m = new Date(t50h.getTime() - 10 * 60_000);
  const validatedAt50h = recordProposalValidations(st0, ['spec_old_unverified'], { now: t49h50m }).state;
  const exp50h = expireStaleProposals(validatedAt50h, { ttlHours: 24, staleTtlHours: 12, now: t50h });
  assert.equal(
    exp50h.expiredIds.includes('spec_old_unverified'),
    false,
    'Proposal confirmed valid 10m ago must NOT be auto-expired on creation age',
  );
  assert.equal(
    exp50h.expiredIds.includes('spec_fresh_new'),
    true,
    'Unverified proposal past 24h TTL without re-validation still expires',
  );
  const view50h = buildViewPayload(exp50h.state, config, {}, { now: t50h });
  const survived = view50h.activeProposals.find((p) => p.id === 'spec_old_unverified');
  assert.ok(survived);
  assert.equal(survived.freshnessState, 'fresh');
  assert.ok(Date.parse(survived.ttlExpiresAt) > t50h.getTime(), 'ttlExpiresAt must be in the future after recent validation');

  // Future-dated lastValidatedAt (clock skew / corrupt file) is clamped to now so it cannot make a proposal immortal
  const futureProp = {
    ...agingUnverified,
    id: 'spec_future_val',
    fingerprint: 'fp-future-val',
    lastValidatedAt: new Date(t50h.getTime() + 365 * 24 * 3600_000).toISOString(),
  };
  const futureView = buildViewPayload({ ...emptyState(t50h), proposals: [futureProp] }, config, {}, { now: t50h });
  assert.equal(
    futureView.activeProposals[0].ttlExpiresAt,
    new Date(t50h.getTime() + 24 * 3600_000).toISOString(),
    'Future lastValidatedAt must clamp to now + proposalTtlHours',
  );
});

test('expireStaleProposals enforces shorter staleTtlHours and expireOldDiscardBlocks cleans ancient blocks non-destructively', () => {
  const t0 = new Date('2026-12-10T00:00:00.000Z');
  const t15h = new Date('2026-12-10T15:00:00.000Z');
  const t80h = new Date('2026-12-13T08:00:00.000Z');

  const st = {
    ...emptyState(t0),
    proposals: [
      { id: 'spec_prop_young', fingerprint: 'fp-1', status: 'proposed', title: 'Young proposed', proposedAt: t0.toISOString() },
      { id: 'spec_stale_old', fingerprint: 'fp-2', status: 'stale', title: 'Old stale', proposedAt: t0.toISOString(), staleAt: t0.toISOString() },
      { id: 'spec_stale_pin', fingerprint: 'fp-3', status: 'stale', title: 'Pinned stale', proposedAt: t0.toISOString(), staleAt: t0.toISOString(), pinned: true },
      { id: 'spec_discarded_val', fingerprint: 'fp-4', status: 'discarded', discardedBy: 'validity_scan', title: 'Validity discarded', proposedAt: t0.toISOString() },
    ],
    discardBlocks: [
      {
        id: 'vblk_old',
        createdAt: t0.toISOString(),
        trigger: 'cadence',
        summary: 'Old block',
        items: [{ itemId: 'spec_discarded_val', kind: 'proposal', title: 'Validity discarded', category: 'obsolete_direction', reason: 'Old' }],
      },
      {
        id: 'vblk_recent',
        createdAt: new Date(t80h.getTime() - 6 * 3600_000).toISOString(),
        trigger: 'cadence',
        summary: 'Recent block',
        items: [{ itemId: 'spec_other', kind: 'proposal', title: 'Recent discarded', category: 'obsolete_direction', reason: 'Recent' }],
      },
    ],
  };

  // At 15h with proposalTtlHours=48 and staleTtlHours=12: stale expires, proposed & pinned survive
  const exp1 = expireStaleProposals(st, { ttlHours: 48, staleTtlHours: 12, now: t15h });
  assert.deepEqual(exp1.expiredIds, ['spec_stale_old']);
  assert.equal(exp1.expiredProposedCount, 0);
  assert.equal(exp1.expiredStaleCount, 1);
  assert.match(exp1.state.proposals.find((p) => p.id === 'spec_stale_old').expiredReason, /12h grace TTL/);
  assert.equal(exp1.state.proposals.find((p) => p.id === 'spec_prop_young').status, 'proposed');
  assert.equal(exp1.state.proposals.find((p) => p.id === 'spec_stale_pin').status, 'stale');

  // At 80h with discardBlockTtlHours=72: vblk_old auto-dismisses without hurting stats.discarded, vblk_recent stays pending
  const blkRes = expireOldDiscardBlocks(exp1.state, { ttlHours: 72, now: t80h });
  assert.deepEqual(blkRes.expiredBlockIds, ['vblk_old']);
  assert.equal(blkRes.expiredBlockCount, 1);
  assert.equal(blkRes.expiredItemCount, 1);
  assert.equal(blkRes.state.stats.discarded, 0);
  const oldBlk = blkRes.state.discardBlocks.find((b) => b.id === 'vblk_old');
  assert.ok(oldBlk.dismissedAt);
  assert.ok(oldBlk.autoExpiredAt);
  const recentBlk = blkRes.state.discardBlocks.find((b) => b.id === 'vblk_recent');
  assert.equal(recentBlk.dismissedAt, null);

  // Restore history still exposes the auto-expired validity-discarded proposal
  const view = buildViewPayload(blkRes.state, loadConfig(), {}, { now: t80h });
  assert.equal(view.discardBlocks.length, 1);
  assert.equal(view.discardBlocks[0].id, 'vblk_recent');
  assert.ok(view.recentValidityDiscardedItems.some((it) => it.itemId === 'spec_discarded_val'));
});

test('runValidityCheck prioritizes unverified proposals first and stamps lastValidatedAt while keeping hash short-circuit intact', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    const t0 = new Date('2026-12-16T10:00:00.000Z');
    const tLater = new Date('2026-12-16T12:00:00.000Z');
    const proposals = [];
    // 35 recently validated proposals first in array
    for (let i = 0; i < 35; i += 1) {
      proposals.push({
        id: `spec_val_${String(i).padStart(2, '0')}`,
        fingerprint: `fp-val-${i}`,
        status: 'proposed',
        title: `Validated idea ${i}`,
        repoPath: repo,
        repoName: path.basename(repo),
        proposedAt: t0.toISOString(),
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
        lastValidatedAt: new Date(t0.getTime() + 60 * 60_000).toISOString(),
        validationCount: 1,
      });
    }
    // 10 unverified proposals at the tail of array
    for (let i = 0; i < 10; i += 1) {
      proposals.push({
        id: `spec_unv_${String(i).padStart(2, '0')}`,
        fingerprint: `fp-unv-${i}`,
        status: 'proposed',
        title: `Unverified idea ${i}`,
        repoPath: repo,
        repoName: path.basename(repo),
        proposedAt: t0.toISOString(),
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
      });
    }
    writeState({ ...emptyState(t0), proposals }, cfg.statePath);

    const chunkPrompts = [];
    const fakeAgy = async (req) => {
      const prompt = String(req?.prompt || '');
      chunkPrompts.push(prompt);
      return {
        conversation_id: `agy-val-${chunkPrompts.length}`,
        status: 'SUCCESS',
        model: 'gemini-4-hydrogen-low',
        structured_output: { invalidItems: [] },
        usage: { input_tokens: 200, cache_read_tokens: 0, output_tokens: 40 },
      };
    };

    const res1 = await runValidityCheck({
      ...cfg,
      now: tLater,
      force: true,
      agyExecImpl: fakeAgy,
      existsSyncImpl: () => true,
      env: { ...process.env, SPECULATIVE_DEV_AGY_BIN: '/fake/agy' },
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.status, 'ok');
    assert.equal(res1.validatedCount, 45);
    assert.equal(chunkPrompts.length, 2);
    // All 10 unverified proposals must appear in chunk 1 (prioritized ahead of already-validated items)
    for (let i = 0; i < 10; i += 1) {
      assert.ok(
        chunkPrompts[0].includes(`spec_unv_${String(i).padStart(2, '0')}`),
        `Expected spec_unv_${String(i).padStart(2, '0')} in first validity chunk`,
      );
    }
    const savedUnv = res1.state.proposals.find((p) => p.id === 'spec_unv_00');
    assert.equal(savedUnv.lastValidatedAt, tLater.toISOString());
    assert.equal(savedUnv.validationCount, 1);
    assert.equal(savedUnv.updatedAt, t0.toISOString());

    // Immediate non-forced validity check must short-circuit as 'unchanged' (0 LLM calls)
    let calledAgain = false;
    const res2 = await runValidityCheck({
      ...cfg,
      now: new Date(tLater.getTime() + 60_000),
      force: false,
      agyExecImpl: async () => {
        calledAgain = true;
        return { status: 0, stdout: '{}', stderr: '' };
      },
      existsSyncImpl: () => true,
      env: { ...process.env, SPECULATIVE_DEV_AGY_BIN: '/fake/agy' },
    });
    assert.equal(calledAgain, false);
    assert.equal(res2.status, 'unchanged');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('runProposalRotSweep keeps clean ready branches valid when targets move, flags real merge conflicts, archives deleted branches, and cleans stale/discard rot at zero token budget', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    const t0 = new Date('2026-12-15T10:00:00.000Z');
    const t20h = new Date('2026-12-16T06:00:00.000Z');
    const t90h = new Date('2026-12-19T04:00:00.000Z');

    // Create a feature branch, then delete it later to test deleted-branch archival
    execFileSync('git', ['branch', 'feat/temporary-branch'], { cwd: repo, stdio: 'ignore' });

    const st = {
      ...emptyState(t0),
      proposals: [
        {
          id: 'spec_clean_move',
          fingerprint: 'fp-clean-move',
          status: 'proposed',
          title: 'Clean feature on separate file',
          repoPath: repo,
          repoName: path.basename(repo),
          proposedAt: t0.toISOString(),
          pinned: true,
        },
        {
          id: 'spec_conflict_branch',
          fingerprint: 'fp-conflict-branch',
          status: 'proposed',
          title: 'Conflicting feature on shared file',
          repoPath: repo,
          repoName: path.basename(repo),
          proposedAt: t0.toISOString(),
          pinned: true,
        },
        {
          id: 'spec_gone_branch',
          fingerprint: 'fp-gone-branch',
          status: 'proposed',
          title: 'Follow-up on deleted branch',
          repoPath: repo,
          repoName: path.basename(repo),
          branchContext: 'feat/temporary-branch',
          proposedAt: t20h.toISOString(),
        },
        {
          id: 'spec_stale_expired',
          fingerprint: 'fp-stale-exp',
          status: 'stale',
          title: 'Stale past 12h grace',
          repoPath: repo,
          repoName: path.basename(repo),
          proposedAt: t0.toISOString(),
          staleAt: t0.toISOString(),
        },
      ],
      discardBlocks: [
        {
          id: 'vblk_ancient',
          createdAt: t0.toISOString(),
          trigger: 'cadence',
          summary: 'Ancient unanswered block',
          items: [{ itemId: 'spec_x', kind: 'proposal', title: 'Old discarded', category: 'obsolete_direction', reason: 'Old' }],
        },
      ],
    };
    writeState(st, cfg.statePath);
    updateSpeculativeBudget(
      { dailyTokenEstimateCap: 400000, proposalTtlHours: 48, staleTtlHours: 12, discardBlockTtlHours: 72, rotSweepMinutes: 5 },
      { ...cfg, now: t0 },
    );

    // Build & flush both ready branches
    const b1 = await launchSpeculativeBuild('spec_clean_move', { ...cfg, dispatchConversation: false, now: t0 });
    assert.equal(b1.ok, true);
    fs.writeFileSync(path.join(b1.worktreePath, 'clean-only.txt'), 'clean addition\n', 'utf8');
    const f1 = flushWorktreeForProposal('spec_clean_move', { ...cfg, testCommand: 'node -e "process.exit(0)"', now: t0 });
    assert.equal(f1.outcome, 'ready_branch');

    const b2 = await launchSpeculativeBuild('spec_conflict_branch', { ...cfg, dispatchConversation: false, now: t0 });
    assert.equal(b2.ok, true);
    fs.writeFileSync(path.join(b2.worktreePath, 'shared.txt'), 'branch-two line 1\nline 2\nline 3\n', 'utf8');
    const f2 = flushWorktreeForProposal('spec_conflict_branch', { ...cfg, testCommand: 'node -e "process.exit(0)"', now: t0 });
    assert.equal(f2.outcome, 'ready_branch');

    // Move main forward: edit other.txt (non-conflicting for both) + edit shared.txt line 1 (conflicts with b2, clean for b1)
    fs.writeFileSync(path.join(repo, 'other.txt'), 'hello moved on main\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'shared.txt'), 'main-moved line 1\nline 2\nline 3\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'advance main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['branch', '-D', 'feat/temporary-branch'], { cwd: repo, stdio: 'ignore' });

    // Exhaust daily token cap completely — rot sweep is zero-LLM and must STILL run!
    updateSpeculativeBudget({ dailyTokenEstimateCap: 0 }, { ...cfg, now: t20h });

    const sweep = await runProposalRotSweep({ ...cfg, now: t20h });
    assert.equal(sweep.ok, true);
    assert.equal(sweep.changed, true);
    assert.equal(sweep.archivedBranchCount, 1);
    assert.equal(sweep.expiredStaleCount, 1);
    assert.equal(sweep.readyCheckedCount, 2);
    assert.equal(sweep.conflictedReadyCount, 1);
    assert.equal(sweep.expiredDiscardBlocksCount, 0); // only 20h old vs 72h TTL

    const cleanBranch = sweep.state.proposals.find((p) => p.id === 'spec_clean_move');
    assert.equal(cleanBranch.status, 'ready_branch');
    assert.equal(cleanBranch.build.mergeRot.status, 'clean');
    assert.equal(cleanBranch.build.mergeRot.commitsBehind, 1);
    assert.equal(cleanBranch.build.mergeReadiness.clean, true);
    assert.equal(cleanBranch.build.mergeReadiness.mergeable, true);

    const conflictedBranch = sweep.state.proposals.find((p) => p.id === 'spec_conflict_branch');
    assert.equal(conflictedBranch.status, 'ready_branch');
    assert.equal(conflictedBranch.build.mergeRot.status, 'conflicted');
    assert.equal(conflictedBranch.build.mergeRot.commitsBehind, 1);
    assert.deepEqual(conflictedBranch.build.mergeRot.conflictFiles, ['shared.txt']);
    assert.equal(conflictedBranch.build.mergeReadiness.mergeable, false);
    assert.equal(conflictedBranch.build.mergeReadiness.clean, false);

    assert.equal(sweep.state.proposals.find((p) => p.id === 'spec_gone_branch').status, 'stale');
    assert.equal(sweep.state.proposals.find((p) => p.id === 'spec_stale_expired').status, 'expired');
    assert.equal(sweep.state.lastRotSweepAt, t20h.toISOString());
    assert.equal(sweep.view.rotTracker.conflictedReadyBranches, 1);

    // At 90h, ancient discard block expires cleanly too
    const sweep2 = await runProposalRotSweep({ ...cfg, now: t90h });
    assert.equal(sweep2.expiredDiscardBlocksCount, 1);
    assert.equal(sweep2.expiredDiscardItemsCount, 1);
    assert.equal(sweep2.view.discardBlocks.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('HTTP /api/rot-sweep, /api/budget TTL validation, CLI rot-sweep/budget flags, and served UI contract work end-to-end', async () => {
  const cfg = makeTempConfigPaths();
  const t0 = new Date('2026-12-10T00:00:00.000Z');
  writeState(
    {
      ...emptyState(t0),
      proposals: [
        { id: 'spec_old_stale', fingerprint: 'fp-old-stale', status: 'stale', title: 'Old stale', staleAt: t0.toISOString() },
      ],
      discardBlocks: [
        {
          id: 'vblk_old_http',
          createdAt: t0.toISOString(),
          trigger: 'cadence',
          summary: 'Old feedback block',
          items: [{ itemId: 'spec_z', kind: 'proposal', title: 'Old z', category: 'obsolete_direction', reason: 'Old' }],
        },
      ],
    },
    cfg.statePath,
  );

  const srv = createSpeculativeServer({
    statePath: cfg.statePath,
    userConfigPath: cfg.userConfigPath,
    ambient: false,
    buildPoll: false,
    readKeychainImpl: () => null,
    env: {},
  });
  const baseUrl = await listenEphemeral(srv.server);
  try {
    // 1. CSRF enforced on POST /api/rot-sweep
    const noCsrf = await fetch(`${baseUrl}/api/rot-sweep`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrf.status, 403);

    // 2. Budget validation rejects out-of-range staleTtlHours & rotSweepMinutes, accepts valid values
    const badBudget = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: JSON.stringify({ staleTtlHours: 999 }),
    });
    assert.equal(badBudget.status, 400);

    const goodBudget = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: JSON.stringify({
        proposalTtlHours: 36,
        staleTtlHours: 8,
        discardBlockTtlHours: 48,
        rotSweepMinutes: 10,
      }),
    });
    assert.equal(goodBudget.status, 200);
    const budgetJson = await goodBudget.json();
    assert.equal(budgetJson.budget.proposalTtlHours, 36);
    assert.equal(budgetJson.budget.staleTtlHours, 8);
    assert.equal(budgetJson.budget.discardBlockTtlHours, 48);
    assert.equal(budgetJson.budget.rotSweepMinutes, 10);

    // 3. POST /api/rot-sweep cleans expired stale proposal + ancient discard block with 0 API key
    const rotRes = await fetch(`${baseUrl}/api/rot-sweep`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: '{}',
    });
    assert.equal(rotRes.status, 200);
    const rotJson = await rotRes.json();
    assert.equal(rotJson.ok, true);
    assert.equal(rotJson.expiredStaleCount, 1);
    assert.equal(rotJson.expiredDiscardBlocksCount, 1);
    assert.match(rotJson.summary, /Expired 1 stale item/);
    assert.match(rotJson.summary, /Cleared 1 old feedback block/);
    assert.equal(rotJson.view.counts.stale, 0);
    assert.equal(rotJson.view.discardBlocks.length, 0);
    assert.ok(rotJson.view.rotTracker.lastSweepAt);

    // 4. Served UI HTML exposes the rot tracker inputs, button, validation styling, and merge conflict message
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    for (const needle of [
      'id="cap-proposal-ttl"',
      'id="cap-stale-ttl"',
      'id="cap-discard-ttl"',
      'id="cap-rot-interval"',
      'id="btn-rot-sweep"',
      'id="rot-tracker-meta"',
      ':user-invalid',
      '/api/rot-sweep',
      'Merge conflict with',
      'Clean stale items',
    ]) {
      assert.ok(html.includes(needle), `Expected UI HTML to contain ${needle}`);
    }

    // 5. CLI budget flags + rot-sweep + status work end-to-end
    const cliEnv = {
      SPECULATIVE_DEV_STATE_PATH: cfg.statePath,
      SPECULATIVE_DEV_CONFIG_PATH: cfg.userConfigPath,
      GEMINI_NO_KEYRING: '1',
    };
    const outLines = [];
    const code1 = await runCli(
      ['budget', '--ttl', '24', '--stale-ttl', '6', '--discard-ttl', '36', '--rot-interval', '15', '--no-drain', '--json'],
      { stdout: (s) => outLines.push(s), stderr: () => {}, notify: false, env: cliEnv, readKeychainImpl: () => null },
    );
    assert.equal(code1, 0);
    const cliBudget = JSON.parse(outLines.join('\n'));
    assert.equal(cliBudget.budget.proposalTtlHours, 24);
    assert.equal(cliBudget.budget.staleTtlHours, 6);
    assert.equal(cliBudget.budget.discardBlockTtlHours, 36);
    assert.equal(cliBudget.budget.rotSweepMinutes, 15);

    const sweepLines = [];
    const code2 = await runCli(['rot-sweep', '--json'], {
      stdout: (s) => sweepLines.push(s),
      stderr: () => {},
      notify: false,
      env: cliEnv,
      readKeychainImpl: () => null,
    });
    assert.equal(code2, 0);
    const cliSweep = JSON.parse(sweepLines.join('\n'));
    assert.equal(cliSweep.ok, true);
    assert.equal(cliSweep.summary, 'All clear — nothing to clean');

    const statusLines = [];
    const code3 = await runCli(['status'], {
      stdout: (s) => statusLines.push(s),
      stderr: () => {},
      notify: false,
      env: cliEnv,
      readKeychainImpl: () => null,
    });
    assert.equal(code3, 0);
    assert.match(statusLines.join('\n'), /Rot tracker: proposal TTL 24h, stale TTL 6h, feedback TTL 36h, sweep every 15m/);

    // 6. triggerRotSweep AND pollBuildsOnce both respect cadence cooldown and rotSweepMinutes=0 (manual only)
    assert.equal(srv.triggerRotSweep({ reason: 'cadence' }), false, 'Inside 15m cooldown window after recent sweep');
    updateSpeculativeBudget({ rotSweepMinutes: 0 }, cfg);
    assert.equal(srv.triggerRotSweep({ reason: 'cadence' }), false, 'Disabled when rotSweepMinutes=0');

    // Seed an old unverified proposal + ancient discard block while rotSweepMinutes=0 -> pollBuildsOnce MUST NOT auto-clean!
    const tNow = new Date('2026-12-17T12:00:00.000Z');
    const tOld = new Date(tNow.getTime() - 96 * 3600_000);
    writeState(
      {
        ...readState(cfg.statePath, tNow),
        lastRotSweepAt: null,
        proposals: [
          {
            id: 'spec_manual_only_keep',
            fingerprint: 'fp-manual-keep',
            status: 'proposed',
            title: 'Should survive automatic poll when rotSweepMinutes=0',
            proposedAt: tOld.toISOString(),
            createdAt: tOld.toISOString(),
          },
        ],
        discardBlocks: [
          {
            id: 'vblk_manual_keep',
            createdAt: tOld.toISOString(),
            trigger: 'cadence',
            summary: 'Should survive manual-only mode',
            items: [{ itemId: 'spec_m', kind: 'proposal', title: 'Manual keep', category: 'obsolete_direction', reason: 'Old' }],
          },
        ],
      },
      cfg.statePath,
    );
    const manualPoll = await srv.pollBuildsOnce({ now: tNow });
    assert.equal(manualPoll, null, 'pollBuildsOnce must not run automatic rot cleanup when rotSweepMinutes=0');
    const afterManualPoll = readState(cfg.statePath, tNow);
    assert.equal(afterManualPoll.proposals.find((p) => p.id === 'spec_manual_only_keep').status, 'proposed');
    assert.equal(afterManualPoll.discardBlocks.find((b) => b.id === 'vblk_manual_keep').dismissedAt, null);

    // CLI status prints "manual only" instead of "sweep every 0m"
    const manualStatusLines = [];
    await runCli(['status'], {
      stdout: (s) => manualStatusLines.push(s),
      stderr: () => {},
      notify: false,
      env: cliEnv,
      readKeychainImpl: () => null,
    });
    assert.match(manualStatusLines.join('\n'), /Rot tracker: .*manual only/);
    assert.doesNotMatch(manualStatusLines.join('\n'), /sweep every 0m/);

    // Re-enable cadence (5m): overlapping pollBuildsOnce + non-forced runProposalRotSweep must
    // execute EXACTLY ONCE under the state lock and preserve the full plain-English summary!
    updateSpeculativeBudget({ rotSweepMinutes: 5 }, cfg);
    const [cadencePoll, concurrentCadenceSweep] = await Promise.all([
      srv.pollBuildsOnce({ now: tNow }),
      runProposalRotSweep({ ...cfg, force: false, now: new Date(tNow.getTime() + 150) }),
    ]);
    const pollWon = Boolean(cadencePoll && cadencePoll.rotSweepRan);
    const sweepWon = !concurrentCadenceSweep.skipped;
    assert.equal(
      Number(pollWon) + Number(sweepWon),
      1,
      'Exactly one of the overlapping cadence sweeps must execute; the second must skip cleanly',
    );
    const winner = pollWon ? cadencePoll : concurrentCadenceSweep;
    assert.equal(winner.expiredCount, 1);
    assert.equal(winner.expiredDiscardBlocksCount, 1);
    const persistedAfterTick = readState(cfg.statePath, tNow);
    assert.ok(persistedAfterTick.lastRotSweepAt);
    assert.match(persistedAfterTick.lastRotSweepSummary, /Expired 1 proposal/);
    assert.match(persistedAfterTick.lastRotSweepSummary, /Cleared 1 old feedback block/);

    // Calling pollBuildsOnce again 1 minute later (inside 5m cadence) skips rot sweep!
    const tPlus1m = new Date(tNow.getTime() + 60_000);
    const insideCadence = await srv.pollBuildsOnce({ now: tPlus1m });
    assert.equal(insideCadence, null, 'pollBuildsOnce must respect rotSweepMinutes cooldown between sweeps');
  } finally {
    await srv.close();
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});
