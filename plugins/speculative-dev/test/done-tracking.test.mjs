import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  emptyState,
  loadConfig,
  upsertProposals,
  resolveProposalOutcome,
  pruneOrphanedReadyBranchesInState,
  clearProposalsInState,
  buildViewPayload,
  pruneRetainedProposals,
} from '../scripts/ledger.mjs';
import { adoptProposal, launchSpeculativeBuild, flushWorktreeForProposal } from '../scripts/runner.mjs';

function makeCandidate(i, overrides = {}) {
  const id = overrides.id || `spec_cand_${String(i).padStart(3, '0')}`;
  return {
    id,
    fingerprint: overrides.fingerprint || `fp_${id}`,
    title: overrides.title || `Proposal ${i}`,
    repoName: overrides.repoName || 'turflight',
    repoPath: overrides.repoPath || '/tmp/turflight',
    status: overrides.status || 'proposed',
    ideaSize: overrides.ideaSize || 'M',
    decision: overrides.decision !== undefined ? overrides.decision : { pAdopt: 0.55 + (i % 30) * 0.01, reviewTax: 1.5, lane: 'propose_only' },
    decisionStatus: 'scored',
    gate: { action: 'propose', effectivePAdopt: overrides.pAdopt ?? 0.55 + (i % 30) * 0.01 },
    createdAt: overrides.createdAt || '2026-12-22T20:00:00.000Z',
    updatedAt: overrides.updatedAt || '2026-12-22T20:00:00.000Z',
    ...overrides,
  };
}

test('upsertProposals retains adopted proposals in dedicated bucket even when active + stale exceed 60', () => {
  const now = new Date('2026-12-23T02:15:00.000Z');
  let state = emptyState(now);

  // Seed 3 building + 20 queued + 20 proposed + 12 stale + 8 adopted (including null-pAdopt manual adopts) + 6 flushed_red
  const existing = [];
  for (let i = 0; i < 3; i++) existing.push(makeCandidate(i, { id: `spec_b_${i}`, status: 'building' }));
  for (let i = 0; i < 20; i++) {
    existing.push(
      makeCandidate(10 + i, {
        id: `spec_q_${i}`,
        status: 'queued',
        queue: { priority: 'manual', order: i + 1, queuedAt: '2026-12-22T22:00:00.000Z' },
      }),
    );
  }
  for (let i = 0; i < 20; i++) existing.push(makeCandidate(40 + i, { id: `spec_p_${i}`, status: 'proposed' }));
  for (let i = 0; i < 12; i++) existing.push(makeCandidate(70 + i, { id: `spec_s_${i}`, status: 'stale', staleAt: '2026-12-22T23:00:00.000Z' }));
  for (let i = 0; i < 8; i++) {
    existing.push(
      makeCandidate(100 + i, {
        id: `spec_adopted_${i}`,
        title: `Adopted Feature ${i}`,
        repoName: i % 2 === 0 ? 'davenporter-site' : 'agent-skills',
        status: 'adopted',
        decision: null,
        gate: null,
        resolvedAt: `2026-12-23T01:${String(10 + i * 5).padStart(2, '0')}:00.000Z`,
        build: { merged: true, mergedIntoBranch: 'main', mergeCommit: `abc000${i}1234` },
      }),
    );
  }
  for (let i = 0; i < 6; i++) {
    existing.push(
      makeCandidate(200 + i, {
        id: `spec_flushed_${i}`,
        status: 'flushed_red',
        pAdopt: 0.9,
        resolvedAt: `2026-12-23T02:0${i}:00.000Z`,
        build: { verifyReason: 'Tests timed out' },
      }),
    );
  }

  state = { ...state, proposals: existing };

  // Run an ambient upsert adding 10 new proposed candidates
  const incoming = [];
  for (let i = 0; i < 10; i++) {
    incoming.push(makeCandidate(300 + i, { id: `spec_new_${i}`, status: 'proposed', pAdopt: 0.72 }));
  }

  const next = upsertProposals(state, incoming, { now });
  const retainedAdopted = next.proposals.filter((p) => p.status === 'adopted');
  const retainedBuilding = next.proposals.filter((p) => p.status === 'building');
  const retainedQueued = next.proposals.filter((p) => p.status === 'queued');

  assert.equal(retainedAdopted.length, 8, 'All 8 adopted proposals must survive ambient scans');
  assert.equal(retainedAdopted[0].id, 'spec_adopted_7', 'Adopted proposals must sort newest resolvedAt first, not by pAdopt');
  assert.equal(retainedBuilding.length, 3, 'Never evict active building proposals');
  assert.equal(retainedQueued.length, 20, 'Never evict queued proposals');

  // Verify retention cap keeps newest 30 adopted when >30 exist
  const manyAdopted = [];
  for (let i = 0; i < 36; i++) {
    manyAdopted.push(
      makeCandidate(500 + i, {
        id: `spec_many_${i}`,
        status: 'adopted',
        decision: null,
        resolvedAt: new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 3600_000).toISOString(),
      }),
    );
  }
  const prunedMany = pruneRetainedProposals(manyAdopted);
  assert.equal(prunedMany.length, 30);
  assert.equal(prunedMany[0].id, 'spec_many_35');
  assert.equal(prunedMany[29].id, 'spec_many_6');
});

test('buildViewPayload recovers previously evicted adopted & flushed_red history without duplicating live items and respects proposalsClearedAt', () => {
  const now = new Date('2026-12-23T02:15:00.000Z');
  const config = loadConfig();
  let state = emptyState(now);

  // Live proposals only contain active + 1 recent flushed_red (adopted items were previously evicted)
  state = {
    ...state,
    stats: { ...state.stats, adopted: 3, flushedRed: 2 },
    proposals: [
      makeCandidate(1, { id: 'spec_active_1', status: 'building', repoName: 'turflight' }),
      makeCandidate(2, {
        id: 'spec_fail_live',
        status: 'flushed_red',
        repoName: 'turflight',
        title: 'Live Failed Build',
        resolvedAt: '2026-12-23T02:12:00.000Z',
        build: { verifyReason: 'Tests timed out', diffLines: 244 },
      }),
    ],
    history: [
      {
        id: 'spec_hist_adopted_old',
        title: 'Old Merged Feature',
        repoName: 'agent-skills',
        outcome: 'adopted',
        reason: 'Ready branch "spec/old-merged" was already merged into main and removed locally.',
        pAdopt: 0.77,
        lane: 'propose_only',
        reviewTax: 1.5,
        rating: null,
        at: '2026-12-18T23:28:23.613Z',
      },
      {
        id: 'spec_hist_adopted_recent',
        title: 'Inline Interactive Trace Blocks',
        repoName: 'davenporter-site',
        outcome: 'adopted',
        reason: 'Merged into main (3a593df)',
        pAdopt: null,
        lane: null,
        reviewTax: null,
        rating: null,
        at: '2026-12-23T01:56:15.884Z',
      },
      {
        id: 'spec_hist_fail_evicted',
        title: 'Evicted Failed Build',
        repoName: 'turflight',
        outcome: 'flushed_red',
        reason: 'Verification command failed (npm test: exit code 1); flushed worktree.',
        pAdopt: 0.65,
        lane: 'propose_only',
        reviewTax: 2.2,
        rating: null,
        at: '2026-12-23T01:24:15.484Z',
      },
      {
        // Duplicate of live proposal in state.proposals: must not duplicate
        id: 'spec_fail_live',
        title: 'Live Failed Build',
        repoName: 'turflight',
        outcome: 'flushed_red',
        reason: 'Tests timed out',
        at: '2026-12-23T02:12:00.000Z',
      },
      {
        // Non-proposal backlog entry: must be skipped
        id: 'bl_item_1',
        title: 'Backlog Item',
        repoName: 'turflight',
        outcome: 'discarded',
        validityItemKind: 'backlog',
        at: '2026-12-23T02:10:00.000Z',
      },
    ],
  };

  const view = buildViewPayload(state, config, { GEMINI_NO_KEYRING: '1' }, { now });
  assert.equal(view.counts.completed, 2, 'Evicted adopted entries in history must be recovered');
  assert.equal(view.completedProposals.length, 2);
  assert.equal(view.completedProposals[0].id, 'spec_hist_adopted_recent');
  assert.equal(view.completedProposals[0].build?.merged, true);
  assert.equal(view.completedProposals[0].build?.mergedIntoBranch, 'main');
  assert.equal(view.completedProposals[0].build?.mergeCommit, '3a593df');
  assert.equal(view.completedProposals[0].historyRecovered, true);
  assert.equal(view.completedProposals[0].proposedAt, null, 'History-recovered entries must not fabricate proposedAt from merge time');
  assert.equal(view.completedProposals[1].id, 'spec_hist_adopted_old');
  assert.equal(view.completedProposals[1].build?.merged, true);
  assert.equal(view.completedProposals[1].build?.branch, 'spec/old-merged');

  // Malformed timestamps normalize to null and are excluded by proposalsClearedAt
  const malformedView = buildViewPayload(
    {
      ...state,
      proposals: [],
      history: [
        { id: 'spec_bad_ts', title: 'Bad TS', repoName: 'a', outcome: 'adopted', at: 'not-a-date' },
      ],
    },
    config,
    { GEMINI_NO_KEYRING: '1' },
    { now },
  );
  assert.equal(malformedView.completedProposals.length, 1);
  assert.equal(malformedView.completedProposals[0].resolvedAt, null);

  const clearedMalformed = buildViewPayload(
    {
      ...state,
      proposals: [],
      proposalsClearedAt: '2026-12-23T02:20:00.000Z',
      history: [
        { id: 'spec_bad_ts', title: 'Bad TS', repoName: 'a', outcome: 'adopted', at: 'not-a-date' },
        { id: 'spec_no_ts', title: 'No TS', repoName: 'a', outcome: 'adopted' },
      ],
    },
    config,
    { GEMINI_NO_KEYRING: '1' },
    { now: new Date('2026-12-23T02:21:00.000Z') },
  );
  assert.equal(clearedMalformed.completedProposals.length, 0, 'Malformed/missing timestamps must not survive proposalsClearedAt');

  // buildViewPayload handles null entries in state.proposals without throwing
  const nullGuardedView = buildViewPayload(
    { ...state, proposals: [null, undefined, makeCandidate(1, { id: 'spec_null_ok', status: 'proposed' })], history: [] },
    config,
    { GEMINI_NO_KEYRING: '1' },
    { now },
  );
  assert.equal(nullGuardedView.activeProposals.length, 1);

  // counts.completed always stays <= counts.done and matches returned completedProposals length
  const manyAdoptedProps = [];
  for (let i = 0; i < 35; i++) {
    manyAdoptedProps.push(
      makeCandidate(600 + i, {
        id: `spec_cnt_${i}`,
        status: 'adopted',
        resolvedAt: new Date(Date.parse('2026-12-20T00:00:00.000Z') + i * 3600_000).toISOString(),
      }),
    );
  }
  const manyView = buildViewPayload({ ...state, proposals: manyAdoptedProps, history: [] }, config, { GEMINI_NO_KEYRING: '1' }, { now });
  assert.equal(manyView.completedProposals.length, 35);
  assert.equal(manyView.counts.completed, 35);
  assert.equal(manyView.counts.done, 35);

  assert.equal(view.failedProposals.length, 2, 'Live + evicted failed checks recovered without duplicate');
  assert.equal(view.failedProposals[0].id, 'spec_fail_live');
  assert.equal(view.failedProposals[1].id, 'spec_hist_fail_evicted');
  assert.equal(view.counts.flushedRed, 2);
  assert.equal(view.counts.done, 4);
  assert.equal(view.resolvedProposals.some((p) => p.id === 'bl_item_1'), false, 'Backlog validity history must not appear as proposal');

  // Clear all sets proposalsClearedAt -> older history must stay hidden
  const cleared = clearProposalsInState(state, { now: new Date('2026-12-23T02:20:00.000Z') });
  const clearedView = buildViewPayload(cleared.state, config, { GEMINI_NO_KEYRING: '1' }, { now: new Date('2026-12-23T02:21:00.000Z') });
  assert.equal(clearedView.completedProposals.length, 0);
  assert.equal(clearedView.failedProposals.length, 0);
  assert.equal(clearedView.counts.completed, 0);
  assert.equal(clearedView.counts.done, 0);
});

test('adoptProposal and pruneOrphanedReadyBranchesInState persist rich merge metadata in build and history', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-done-track-'));
  try {
    const repoDir = path.join(tmpDir, 'demo-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const statePath = path.join(tmpDir, 'state.json');
    const userConfigPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose' }));

    const now = new Date('2026-12-23T02:00:00.000Z');
    const seed = emptyState(now);
    seed.proposals = [
      makeCandidate(1, {
        id: 'spec_real_merge',
        title: 'Add export helper',
        repoName: 'demo-repo',
        repoPath: repoDir,
        ideaSize: 'S',
        status: 'proposed',
        files: ['app.js'],
      }),
    ];
    fs.writeFileSync(statePath, JSON.stringify(seed));

    const created = await launchSpeculativeBuild('spec_real_merge', {
      statePath,
      userConfigPath,
      autoDispatch: false,
      env: { GEMINI_NO_KEYRING: '1' },
      now,
    });
    assert.equal(created.ok, true);
    fs.writeFileSync(path.join(created.worktreePath, 'app.js'), 'export const v = 2;\nexport const ok = true;\n');

    const verified = flushWorktreeForProposal('spec_real_merge', {
      statePath,
      userConfigPath,
      testCommand: '',
      astRiskGate: false,
      env: { GEMINI_NO_KEYRING: '1' },
      now: new Date('2026-12-23T02:02:00.000Z'),
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.outcome, 'ready_branch');

    const adopted = adoptProposal('spec_real_merge', {
      statePath,
      userConfigPath,
      env: { GEMINI_NO_KEYRING: '1' },
      now: new Date('2026-12-23T02:05:00.000Z'),
    });
    assert.equal(adopted.ok, true);
    assert.equal(adopted.merged, true);
    assert.equal(adopted.proposal.build.merged, true);
    assert.equal(adopted.proposal.build.mergedIntoBranch, 'main');
    assert.ok(adopted.proposal.build.mergeCommit);

    const hist = adopted.state.history.find((h) => h.id === 'spec_real_merge');
    assert.ok(hist, 'Must record adopted history entry');
    assert.equal(hist.merged, true);
    assert.equal(hist.mergedIntoBranch, 'main');
    assert.equal(hist.mergeCommit, adopted.mergeCommit);
    assert.equal(hist.ideaSize, 'S');
    assert.match(hist.reason, /Merged into main/);

    // Orphaned ready branch reconciled as adopted must also set build.merged and history.merged
    let orphanState = emptyState(now);
    orphanState.proposals = [
      makeCandidate(2, {
        id: 'spec_orphan_done',
        title: 'Externally Merged Ready Branch',
        repoName: 'demo-repo',
        status: 'ready_branch',
        build: { branch: 'spec/orphan', baseBranch: 'main', headCommit: 'deadbeef1234' },
      }),
    ];
    const pruned = pruneOrphanedReadyBranchesInState(
      orphanState,
      [{ id: 'spec_orphan_done', outcome: 'adopted', reason: 'Already merged into main' }],
      { now },
    );
    const orphanProp = pruned.state.proposals.find((p) => p.id === 'spec_orphan_done');
    assert.equal(orphanProp.status, 'adopted');
    assert.equal(orphanProp.build.merged, true);
    assert.equal(orphanProp.build.alreadyMergedExternally, true);
    assert.equal(orphanProp.build.mergedIntoBranch, 'main');
    const orphanHist = pruned.state.history.find((h) => h.id === 'spec_orphan_done');
    assert.equal(orphanHist.merged, true);
    assert.equal(orphanHist.mergedIntoBranch, 'main');
    assert.equal(orphanHist.mergeCommit, undefined, 'Must not store branch headCommit as mergeCommit when no merge commit is recorded');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
