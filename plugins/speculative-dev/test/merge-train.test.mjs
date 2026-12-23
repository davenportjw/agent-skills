import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildMergeTrainSnapshot,
  healReadyBranch,
  readWorktreeAuditStatus,
  runMergeTrain,
  runProposalCrossAudit,
} from '../scripts/merge-train.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { readState, saveUserConfig, writeState } from '../scripts/ledger.mjs';

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return String(res.stdout || '').trim();
}

function makeTempDir(prefix = 'spec-mt-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTestRepoWithWorktrees(tmpDir) {
  const repoDir = path.join(tmpDir, 'demo-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'alpha.mjs'), 'export const alpha = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'beta.mjs'), 'export const beta = 2;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'shared.mjs'), 'export const shared = "v1";\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'ROADMAP.md'),
    '# Roadmap\n\n- [ ] Add alpha feature helper\n- [ ] Add beta metrics export\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'demo-repo', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
    'utf8',
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'initial commit']);
  const baseCommit = git(repoDir, ['rev-parse', 'HEAD']);

  // Exclude .worktrees/ in git/info/exclude
  const excludePath = path.join(repoDir, '.git', 'info', 'exclude');
  fs.appendFileSync(excludePath, '\n.worktrees/\n.cross-reviews/\n', 'utf8');

  return { repoDir, baseCommit };
}

function addSpecWorktree(repoDir, slug, baseRef = 'main') {
  const branch = `spec/${slug}`;
  const worktreePath = path.join(repoDir, '.worktrees', `spec-${slug}`);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repoDir, ['worktree', 'add', '-b', branch, worktreePath, baseRef]);
  return { branch, worktreePath };
}

function makeReadyProposal({
  id,
  title,
  repoDir,
  worktreePath,
  branch,
  baseBranch = 'main',
  baseCommit,
  headCommit,
  files = [],
  diffLines = 20,
  ideaSize = 'S',
  riskLevel = 'low',
  confidence = 0.85,
  audit = null,
}) {
  const nowIso = new Date().toISOString();
  return {
    id,
    title,
    summary: `Implement ${title}`,
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    status: 'ready_branch',
    ideaSize,
    files,
    createdAt: nowIso,
    updatedAt: nowIso,
    decision: { pAdopt: confidence, confidence, reviewTax: 0.4, action: 'auto_build' },
    build: {
      repoRoot: repoDir,
      worktreePath,
      branch,
      baseBranch,
      baseCommit,
      headCommit,
      diffLines,
      structuralRisk: { level: riskLevel, effectiveMaxDiffLines: 300 },
      ...(audit ? { audit } : {}),
      mergeReadiness: {
        clean: true,
        workingTreeClean: true,
        commitsAhead: 1,
        headCommit,
        branch,
        baseBranch,
        baseTip: baseCommit,
        committedDiffLines: diffLines,
        mergeable: true,
        conflictFiles: [],
        reason: `Clean to merge into ${baseBranch}`,
      },
    },
  };
}

test('buildMergeTrainSnapshot orders clean lowest-blast-radius branches first, detects AST overlaps & audit gates', () => {
  const tmpDir = makeTempDir();
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);

    // Branch A: small independent change in src/alpha.mjs
    const wtA = addSpecWorktree(repoDir, 'alpha-win', 'main');
    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 10;\n', 'utf8');
    git(wtA.worktreePath, ['add', 'src/alpha.mjs']);
    git(wtA.worktreePath, ['commit', '-m', 'alpha change']);
    const headA = git(wtA.worktreePath, ['rev-parse', 'HEAD']);

    // Branch B: larger M-size change in src/beta.mjs
    const wtB = addSpecWorktree(repoDir, 'beta-slice', 'main');
    fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'beta.mjs'), 'export const beta = 20;\n', 'utf8');
    git(wtB.worktreePath, ['add', 'src/beta.mjs']);
    git(wtB.worktreePath, ['commit', '-m', 'beta change']);
    const headB = git(wtB.worktreePath, ['rev-parse', 'HEAD']);

    // Branch C: overlaps with Branch A on src/alpha.mjs via AST caller or direct file
    const wtC = addSpecWorktree(repoDir, 'alpha-caller', 'main');
    fs.writeFileSync(path.join(wtC.worktreePath, 'src', 'shared.mjs'), 'export const shared = "v2";\n', 'utf8');
    git(wtC.worktreePath, ['add', 'src/shared.mjs']);
    git(wtC.worktreePath, ['commit', '-m', 'shared change']);
    const headC = git(wtC.worktreePath, ['rev-parse', 'HEAD']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-b',
        title: 'Beta medium slice',
        repoDir,
        worktreePath: wtB.worktreePath,
        branch: wtB.branch,
        baseCommit,
        headCommit: headB,
        files: ['src/beta.mjs'],
        diffLines: 140,
        ideaSize: 'M',
        riskLevel: 'medium',
      }),
      makeReadyProposal({
        id: 'prop-c',
        title: 'Shared caller refactor',
        repoDir,
        worktreePath: wtC.worktreePath,
        branch: wtC.branch,
        baseCommit,
        headCommit: headC,
        files: ['src/shared.mjs'],
        diffLines: 60,
        ideaSize: 'S',
        riskLevel: 'low',
      }),
      makeReadyProposal({
        id: 'prop-a',
        title: 'Alpha small win',
        repoDir,
        worktreePath: wtA.worktreePath,
        branch: wtA.branch,
        baseCommit,
        headCommit: headA,
        files: ['src/alpha.mjs'],
        diffLines: 15,
        ideaSize: 'XS',
        riskLevel: 'low',
      }),
    ];

    // Mock AST footprint: prop-c has upstreamCallerFiles referencing src/alpha.mjs -> AST overlap with prop-a!
    const fakeAst = (_repo, files) => {
      if (files.includes('src/shared.mjs')) {
        return { available: true, upstreamCallerFiles: ['src/alpha.mjs'], downstreamCalleeFiles: [], affectedRoutes: [] };
      }
      return { available: true, upstreamCallerFiles: [], downstreamCalleeFiles: [], affectedRoutes: [] };
    };

    const snap = buildMergeTrainSnapshot({
      state,
      config: { mergeTrain: { autoHeal: true, requireAuditForSizes: ['M', 'L', 'XL'] } },
      astFootprintImpl: fakeAst,
    });

    assert.equal(snap.totalReady, 3);
    assert.equal(snap.cleanCount, 2);
    assert.equal(snap.needsAuditCount, 1);
    assert.equal(snap.overlapCount, 1);
    assert.equal(snap.pairwiseOverlaps[0].kind, 'ast_caller');

    // prop-a (diffLines 15) should come before prop-c (diffLines 60), and prop-b (needs_audit) comes last!
    assert.equal(snap.items[0].proposalId, 'prop-a');
    assert.equal(snap.items[0].status, 'clean');
    assert.equal(snap.items[0].order, 1);
    assert.equal(snap.items[1].proposalId, 'prop-c');
    assert.equal(snap.items[1].status, 'clean');
    assert.equal(snap.items[1].willRebaseAfterEarlierMerge, true);
    assert.deepEqual(snap.items[1].overlapsWithEarlierIds, ['prop-a']);
    assert.equal(snap.items[2].proposalId, 'prop-b');
    assert.equal(snap.items[2].status, 'needs_audit');
    assert.equal(snap.items[2].auditGateRequired, true);
    assert.equal(snap.items[2].auditGateStatus, 'required');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('healReadyBranch cleanly rebases drifted branch onto moved main and re-verifies Silent Flush tests', async () => {
  const tmpDir = makeTempDir();
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');

    const wtA = addSpecWorktree(repoDir, 'alpha-drift', 'main');
    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 42;\n', 'utf8');
    git(wtA.worktreePath, ['add', 'src/alpha.mjs']);
    git(wtA.worktreePath, ['commit', '-m', 'update alpha']);
    const headBefore = git(wtA.worktreePath, ['rev-parse', 'HEAD']);

    // Advance main with an unrelated commit so wtA is 1 commit behind!
    fs.writeFileSync(path.join(repoDir, 'src', 'beta.mjs'), 'export const beta = 99;\n', 'utf8');
    git(repoDir, ['add', 'src/beta.mjs']);
    git(repoDir, ['commit', '-m', 'human commit on main']);
    const newMainTip = git(repoDir, ['rev-parse', 'HEAD']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-drift',
        title: 'Alpha drift fix',
        repoDir,
        worktreePath: wtA.worktreePath,
        branch: wtA.branch,
        baseCommit,
        headCommit: headBefore,
        files: ['src/alpha.mjs'],
      }),
    ];
    writeState(state, statePath);
    saveUserConfig({}, configPath);

    // Verify snapshot sees 1 commit behind -> needs_heal
    const beforeSnap = buildMergeTrainSnapshot({ state, config: {} });
    assert.equal(beforeSnap.needsHealCount, 1);
    assert.equal(beforeSnap.items[0].status, 'needs_heal');
    assert.equal(beforeSnap.items[0].commitsBehind, 1);

    // Run self-healing rebase + Silent Flush re-verification
    const healRes = await healReadyBranch('prop-drift', {
      statePath,
      userConfigPath: configPath,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(healRes.ok, true, healRes.error);
    assert.equal(healRes.healed, true);
    assert.equal(healRes.rebased, true);
    assert.equal(healRes.baseCommit, newMainTip);
    assert.notEqual(healRes.headCommit, headBefore);
    assert.equal(healRes.proposal.status, 'ready_branch');
    assert.equal(healRes.proposal.build.mergeReadiness.headCommit, healRes.headCommit);
    assert.equal(healRes.proposal.build.healState.status, 'healed');

    // Snapshot should now be 100% clean and 0 commits behind!
    const afterSnap = buildMergeTrainSnapshot({ state: healRes.state, config: {} });
    assert.equal(afterSnap.cleanCount, 1);
    assert.equal(afterSnap.needsHealCount, 0);
    assert.equal(afterSnap.items[0].commitsBehind, 0);

    // Primary checkout must remain untouched and clean
    assert.equal(git(repoDir, ['status', '--porcelain']), '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('healReadyBranch aborts cleanly on rebase conflict without leaving worktree dirty or mid-rebase', async () => {
  const tmpDir = makeTempDir();
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');

    const wtConf = addSpecWorktree(repoDir, 'conflict-edit', 'main');
    fs.writeFileSync(path.join(wtConf.worktreePath, 'src', 'shared.mjs'), 'export const shared = "branch-version";\n', 'utf8');
    git(wtConf.worktreePath, ['add', 'src/shared.mjs']);
    git(wtConf.worktreePath, ['commit', '-m', 'branch shared edit']);
    const headConf = git(wtConf.worktreePath, ['rev-parse', 'HEAD']);

    // Conflicting edit on main to the exact same line
    fs.writeFileSync(path.join(repoDir, 'src', 'shared.mjs'), 'export const shared = "main-version";\n', 'utf8');
    git(repoDir, ['add', 'src/shared.mjs']);
    git(repoDir, ['commit', '-m', 'main conflicting edit']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-conf',
        title: 'Conflicting shared change',
        repoDir,
        worktreePath: wtConf.worktreePath,
        branch: wtConf.branch,
        baseCommit,
        headCommit: headConf,
        files: ['src/shared.mjs'],
      }),
    ];
    writeState(state, statePath);
    saveUserConfig({}, configPath);

    const healRes = await healReadyBranch('prop-conf', {
      statePath,
      userConfigPath: configPath,
      testCommand: 'node -e "process.exit(0)"',
    });

    assert.equal(healRes.ok, false);
    assert.equal(healRes.code, 'REBASE_CONFLICT');
    assert.equal(healRes.canTakeOver, true);
    assert.ok(healRes.conflictFiles.includes('src/shared.mjs'));
    assert.equal(healRes.proposal.build.healState.status, 'conflict');

    // Worktree MUST be completely clean and NOT left in rebase-merge state!
    assert.equal(git(wtConf.worktreePath, ['status', '--porcelain']), '');
    assert.equal(git(wtConf.worktreePath, ['rev-parse', 'HEAD']), headConf);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runMergeTrain sequentially merges Branch 1, auto-heals Branch 2 onto new main, merges Branch 2, and closes markdown checklist', async () => {
  const tmpDir = makeTempDir();
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');

    const wt1 = addSpecWorktree(repoDir, 'train-one', 'main');
    fs.writeFileSync(path.join(wt1.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 101;\n', 'utf8');
    git(wt1.worktreePath, ['add', 'src/alpha.mjs']);
    git(wt1.worktreePath, ['commit', '-m', 'Add alpha feature helper']);
    const head1 = git(wt1.worktreePath, ['rev-parse', 'HEAD']);

    const wt2 = addSpecWorktree(repoDir, 'train-two', 'main');
    fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'beta.mjs'), 'export const beta = 202;\n', 'utf8');
    git(wt2.worktreePath, ['add', 'src/beta.mjs']);
    git(wt2.worktreePath, ['commit', '-m', 'Add beta metrics export']);
    const head2 = git(wt2.worktreePath, ['rev-parse', 'HEAD']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-train-1',
        title: 'Add alpha feature helper',
        repoDir,
        worktreePath: wt1.worktreePath,
        branch: wt1.branch,
        baseCommit,
        headCommit: head1,
        files: ['src/alpha.mjs'],
        diffLines: 10,
      }),
      makeReadyProposal({
        id: 'prop-train-2',
        title: 'Add beta metrics export',
        repoDir,
        worktreePath: wt2.worktreePath,
        branch: wt2.branch,
        baseCommit,
        headCommit: head2,
        files: ['src/beta.mjs'],
        diffLines: 25,
      }),
    ];
    writeState(state, statePath);
    saveUserConfig(
      {
        backlog: {
          registeredRepos: [{ path: repoDir, name: path.basename(repoDir) }],
          autoCloseMarkdown: true,
        },
      },
      configPath,
    );

    // Dry-run first: zero mutations, accurate rebase preview
    const dryRes = await runMergeTrain({
      statePath,
      userConfigPath: configPath,
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.planned.length, 2);
    assert.equal(dryRes.planned[0].proposalId, 'prop-train-1');
    assert.equal(dryRes.planned[0].willHeal, false);
    assert.equal(dryRes.planned[1].proposalId, 'prop-train-2');
    assert.equal(dryRes.planned[1].willHeal, true);

    // Execute live merge train!
    const liveRes = await runMergeTrain({
      statePath,
      userConfigPath: configPath,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(liveRes.ok, true, JSON.stringify(liveRes.failed));
    assert.equal(liveRes.mergedCount, 2);
    assert.equal(liveRes.healedCount, 1);
    assert.equal(liveRes.failedCount, 0);
    assert.equal(liveRes.healed[0].proposalId, 'prop-train-2');
    assert.equal(liveRes.healed[0].rebased, true);

    // Both changes landed on main and both speculative worktrees cleaned up
    assert.match(fs.readFileSync(path.join(repoDir, 'src', 'alpha.mjs'), 'utf8'), /101/);
    assert.match(fs.readFileSync(path.join(repoDir, 'src', 'beta.mjs'), 'utf8'), /202/);
    assert.equal(fs.existsSync(wt1.worktreePath), false);
    assert.equal(fs.existsSync(wt2.worktreePath), false);

    // Phase 2 federated auto-closure checked off ROADMAP.md!
    const roadmap = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    assert.match(roadmap, /- \[x\] Add alpha feature helper/);
    assert.match(roadmap, /- \[x\] Add beta metrics export/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('passive .cross-reviews manifest reader + runProposalCrossAudit enforce freshness & parent lineage', async () => {
  const tmpDir = makeTempDir();
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');

    const wt = addSpecWorktree(repoDir, 'audit-branch', 'main');
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 7;\n', 'utf8');
    git(wt.worktreePath, ['add', 'src/alpha.mjs']);
    git(wt.worktreePath, ['commit', '-m', 'audit change']);
    const head1 = git(wt.worktreePath, ['rev-parse', 'HEAD']);

    // Write a simulated passive .cross-reviews manifest for head1
    const runDir = path.join(wt.worktreePath, '.cross-reviews', 'runs', '20261223T010000Z-r1-demo');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'manifest.json'),
      JSON.stringify(
        {
          review_id: '20261223T010000Z-r1-demo',
          created_at: '2026-12-23T01:00:00Z',
          git_head: head1,
          tier: 'lib',
          author_family: 'gemini',
          verifier_family: 'claude',
          verifier_model: 'claude-opus-5-5-high',
          verdict: 'APPROVED',
          evidence_count: 3,
          review_md: path.join(runDir, 'review.md'),
        },
        null,
        2,
      ),
      'utf8',
    );

    const passiveFresh = readWorktreeAuditStatus(wt.worktreePath, { expectedCommit: head1 });
    assert.equal(passiveFresh.available, true);
    assert.equal(passiveFresh.fresh, true);
    assert.equal(passiveFresh.verdict, 'APPROVED');
    assert.equal(passiveFresh.reviewId, '20261223T010000Z-r1-demo');

    // Add a new commit -> passive audit must immediately become STALE!
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 8;\n', 'utf8');
    git(wt.worktreePath, ['add', 'src/alpha.mjs']);
    git(wt.worktreePath, ['commit', '-m', 'follow-up tweak']);
    const head2 = git(wt.worktreePath, ['rev-parse', 'HEAD']);

    const passiveStale = readWorktreeAuditStatus(wt.worktreePath, { expectedCommit: head2 });
    assert.equal(passiveStale.stale, true);
    assert.equal(passiveStale.fresh, false);
    assert.equal(passiveStale.status, 'stale');

    // Now trigger on-demand runProposalCrossAudit with injected auditExecImpl
    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-audit',
        title: 'Audit gated branch',
        repoDir,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseCommit,
        headCommit: head2,
        files: ['src/alpha.mjs'],
        ideaSize: 'M',
      }),
    ];
    writeState(state, statePath);
    saveUserConfig({ mergeTrain: { requireAuditForSizes: ['M'] } }, configPath);

    let capturedParent = '';
    const auditRes = await runProposalCrossAudit('prop-audit', {
      statePath,
      userConfigPath: configPath,
      auditExecImpl: async (ctx) => {
        capturedParent = ctx.parentReviewId;
        return {
          ok: true,
          audit: {
            reviewId: '20261223T020000Z-r2-demo',
            verdict: 'APPROVED',
            verifierFamily: 'claude',
            verifierModel: 'claude-opus-5-5-high',
            auditedCommit: ctx.headCommit,
            evidenceCount: 5,
          },
        };
      },
    });
    assert.equal(auditRes.ok, true);
    assert.equal(auditRes.reused, false);
    assert.equal(capturedParent, '20261223T010000Z-r1-demo');
    assert.equal(auditRes.audit.fresh, true);
    assert.equal(auditRes.audit.verdict, 'APPROVED');

    // Calling again without --force reuses the fresh APPROVED audit without spawning again
    let calledAgain = false;
    const reusedRes = await runProposalCrossAudit('prop-audit', {
      statePath,
      userConfigPath: configPath,
      auditExecImpl: async () => {
        calledAgain = true;
        return { ok: true };
      },
    });
    assert.equal(reusedRes.ok, true);
    assert.equal(reusedRes.reused, true);
    assert.equal(calledAgain, false);

    // Snapshot now marks the M-size branch audit gate as PASSED & clean!
    const snap = buildMergeTrainSnapshot({
      state: auditRes.state,
      config: { mergeTrain: { requireAuditForSizes: ['M'] } },
    });
    assert.equal(snap.items[0].auditGateStatus, 'passed');
    assert.equal(snap.items[0].status, 'clean');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP server (/api/merge-train, /heal, /audit, ETag 304, CSRF 403), CLI & UI invariants', async () => {
  const tmpDir = makeTempDir();
  let serverObj = null;
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');

    const wt = addSpecWorktree(repoDir, 'http-train', 'main');
    fs.writeFileSync(path.join(wt.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 55;\n', 'utf8');
    git(wt.worktreePath, ['add', 'src/alpha.mjs']);
    git(wt.worktreePath, ['commit', '-m', 'http branch']);
    const headSha = git(wt.worktreePath, ['rev-parse', 'HEAD']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-http',
        title: 'HTTP merge train branch',
        repoDir,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
        baseCommit,
        headCommit: headSha,
        files: ['src/alpha.mjs'],
      }),
    ];
    writeState(state, statePath);
    saveUserConfig({}, configPath);

    serverObj = createSpeculativeServer({
      statePath,
      userConfigPath: configPath,
      ambient: false,
      reconcileOnStartup: false,
      auditExecImpl: async (ctx) => ({
        ok: true,
        audit: {
          reviewId: '20261223T030000Z-r1-http',
          verdict: 'APPROVED',
          verifierFamily: 'claude',
          verifierModel: 'claude-opus-5-5-high',
          auditedCommit: ctx.headCommit,
        },
      }),
    });

    await new Promise((resolve) => serverObj.server.listen(0, '127.0.0.1', resolve));
    const port = serverObj.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const csrf = serverObj.csrfToken;

    // 1. ETag 304 stability on GET /api/state (includes view.mergeTrain!)
    const r1 = await fetch(`${base}/api/state`);
    assert.equal(r1.status, 200);
    const etag1 = r1.headers.get('etag');
    assert.ok(etag1);
    const s1 = await r1.json();
    assert.equal(s1.mergeTrain.totalReady, 1);
    assert.equal(s1.mergeTrain.cleanCount, 1);

    const r2 = await fetch(`${base}/api/state`, { headers: { 'if-none-match': etag1 } });
    assert.equal(r2.status, 304);

    // 2. GET /api/merge-train
    const rMt = await fetch(`${base}/api/merge-train`);
    assert.equal(rMt.status, 200);
    const mtData = await rMt.json();
    assert.equal(mtData.ok, true);
    assert.equal(mtData.items[0].proposalId, 'prop-http');

    // 3. CSRF 403 enforcement on POST /api/merge-train/run
    const rNoCsrf = await fetch(`${base}/api/merge-train/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(rNoCsrf.status, 403);

    // 4. POST /api/proposals/:id/audit with CSRF
    const rAudit = await fetch(`${base}/api/proposals/prop-http/audit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({}),
    });
    assert.equal(rAudit.status, 200);
    const auditData = await rAudit.json();
    assert.equal(auditData.ok, true);
    assert.equal(auditData.audit.verdict, 'APPROVED');

    // 5. POST /api/merge-train/run (dryRun: true)
    const rDry = await fetch(`${base}/api/merge-train/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(rDry.status, 200);
    const dryData = await rDry.json();
    assert.equal(dryData.dryRun, true);
    assert.equal(dryData.planned.length, 1);

    // 6. CLI `merge-train show --json`
    const cliOut = [];
    const cliCode = await runCli(['merge-train', 'show', '--json', '--state', statePath, '--config', configPath], {
      stdout: (s) => cliOut.push(s),
      stderr: () => {},
      notify: false,
    });
    assert.equal(cliCode, 0);
    const cliParsed = JSON.parse(cliOut.join('\n'));
    assert.equal(cliParsed.totalReady, 1);
    assert.equal(cliParsed.items[0].audit.verdict, 'APPROVED');

    // 7. UI static invariants on ui/index.html
    const html = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), '../ui/index.html'), 'utf8');
    const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptMatches.length > 0);
    for (const m of scriptMatches) {
      assert.doesNotThrow(() => new Function(m[1]));
    }
    assert.equal(/\.innerHTML\s*=/.test(html), false);
    assert.equal(/<summary[^>]*>(?:(?!<\/summary>)[\s\S])*?<button\b/i.test(html), false);
    assert.ok(html.includes('id="merge-train-section"'));
    assert.ok(html.includes('function renderMergeTrainSection'));
    assert.ok(html.includes("postJson('/api/merge-train/run'"));
    assert.ok(html.includes('/api/proposals/${encodeURIComponent(proposalId)}/heal'));
    assert.ok(html.includes('/api/proposals/${encodeURIComponent(proposalId)}/audit'));
  } finally {
    if (serverObj) await serverObj.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: fresh REWORK_REQUESTED gates train even with policy off, lowest blast radius sorts first, and conflicted rows never show willRebaseAfterEarlierMerge', () => {
  const tmpDir = makeTempDir();
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);

    const wtBeta = addSpecWorktree(repoDir, 'beta-high', 'main');
    fs.writeFileSync(path.join(wtBeta.worktreePath, 'src', 'beta.mjs'), 'export const beta = 120;\n', 'utf8');
    git(wtBeta.worktreePath, ['add', 'src/beta.mjs']);
    git(wtBeta.worktreePath, ['commit', '-m', 'beta high risk']);
    const headBeta = git(wtBeta.worktreePath, ['rev-parse', 'HEAD']);

    const wtAlpha1 = addSpecWorktree(repoDir, 'alpha-1', 'main');
    fs.writeFileSync(path.join(wtAlpha1.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 10;\n', 'utf8');
    git(wtAlpha1.worktreePath, ['add', 'src/alpha.mjs']);
    git(wtAlpha1.worktreePath, ['commit', '-m', 'alpha 1']);
    const headAlpha1 = git(wtAlpha1.worktreePath, ['rev-parse', 'HEAD']);

    const wtAlpha2 = addSpecWorktree(repoDir, 'alpha-2', 'main');
    fs.writeFileSync(path.join(wtAlpha2.worktreePath, 'src', 'alpha.mjs'), 'export const alpha = 20;\n', 'utf8');
    git(wtAlpha2.worktreePath, ['add', 'src/alpha.mjs']);
    git(wtAlpha2.worktreePath, ['commit', '-m', 'alpha 2']);
    const headAlpha2 = git(wtAlpha2.worktreePath, ['rev-parse', 'HEAD']);

    const wtConf = addSpecWorktree(repoDir, 'shared-conf', 'main');
    fs.writeFileSync(path.join(wtConf.worktreePath, 'src', 'shared.mjs'), 'export const shared = "branch";\n', 'utf8');
    git(wtConf.worktreePath, ['add', 'src/shared.mjs']);
    git(wtConf.worktreePath, ['commit', '-m', 'shared branch']);
    const headConf = git(wtConf.worktreePath, ['rev-parse', 'HEAD']);

    // Advance main with conflicting shared.mjs edit
    fs.writeFileSync(path.join(repoDir, 'src', 'shared.mjs'), 'export const shared = "main";\n', 'utf8');
    git(repoDir, ['add', 'src/shared.mjs']);
    git(repoDir, ['commit', '-m', 'main shared edit']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-beta',
        title: 'High risk beta with rework',
        repoDir,
        worktreePath: wtBeta.worktreePath,
        branch: wtBeta.branch,
        baseCommit,
        headCommit: headBeta,
        files: ['src/beta.mjs'],
        diffLines: 120,
        ideaSize: 'M',
        riskLevel: 'high',
        audit: {
          reviewId: '20261223T010000Z-r1-rework',
          verdict: 'REWORK_REQUESTED',
          auditedCommit: headBeta,
          auditedAt: '2026-12-23T01:00:00Z',
          blockingCount: 2,
        },
      }),
      makeReadyProposal({
        id: 'prop-a1',
        title: 'Low risk small alpha',
        repoDir,
        worktreePath: wtAlpha1.worktreePath,
        branch: wtAlpha1.branch,
        baseCommit,
        headCommit: headAlpha1,
        files: ['src/alpha.mjs'],
        diffLines: 15,
        ideaSize: 'S',
        riskLevel: 'low',
      }),
      makeReadyProposal({
        id: 'prop-a2',
        title: 'Low risk overlapping alpha',
        repoDir,
        worktreePath: wtAlpha2.worktreePath,
        branch: wtAlpha2.branch,
        baseCommit,
        headCommit: headAlpha2,
        files: ['src/alpha.mjs'],
        diffLines: 25,
        ideaSize: 'S',
        riskLevel: 'low',
      }),
      makeReadyProposal({
        id: 'prop-conf',
        title: 'Conflicted shared branch',
        repoDir,
        worktreePath: wtConf.worktreePath,
        branch: wtConf.branch,
        baseCommit,
        headCommit: headConf,
        files: ['src/shared.mjs'],
        diffLines: 10,
        ideaSize: 'XS',
        riskLevel: 'low',
      }),
    ];

    // Default config: requireAuditForSizes is empty []
    const snap = buildMergeTrainSnapshot({ state, config: {} });
    assert.equal(snap.totalReady, 4);
    // Low-risk alpha branches sort first (#1, #2); fresh REWORK_REQUESTED beta is gated (#3); conflicted is #4
    assert.equal(snap.items[0].proposalId, 'prop-a1');
    assert.equal(snap.items[0].willRebaseAfterEarlierMerge, false);
    assert.equal(snap.items[1].proposalId, 'prop-a2');
    assert.equal(snap.items[1].willRebaseAfterEarlierMerge, true);
    assert.equal(snap.items[1].rebaseAfterOrder, 1);
    assert.equal(snap.items[2].proposalId, 'prop-beta');
    assert.equal(snap.items[2].status, 'needs_audit');
    assert.equal(snap.items[2].willRebaseAfterEarlierMerge, false);
    assert.equal(snap.items[3].proposalId, 'prop-conf');
    assert.equal(snap.items[3].status, 'conflicted');
    assert.equal(snap.items[3].willRebaseAfterEarlierMerge, false);
    // Only the 2 healthy alpha branches are runnable (NOT rework-blocked beta, NOT conflicted shared!)
    assert.equal(snap.runnableCount, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: healing a REWORK_REQUESTED branch must NOT launder the verdict; Run train & HTTP /adopt stay blocked until APPROVED', async () => {
  const tmpDir = makeTempDir();
  let serverObj = null;
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');

    const wtBeta = addSpecWorktree(repoDir, 'beta-rework', 'main');
    fs.writeFileSync(path.join(wtBeta.worktreePath, 'src', 'beta.mjs'), 'export const beta = 333;\n', 'utf8');
    git(wtBeta.worktreePath, ['add', 'src/beta.mjs']);
    git(wtBeta.worktreePath, ['commit', '-m', 'beta rework branch']);
    const headBefore = git(wtBeta.worktreePath, ['rev-parse', 'HEAD']);

    // Advance main with unrelated commit so wtBeta can be rebased cleanly
    fs.writeFileSync(path.join(repoDir, 'src', 'alpha.mjs'), 'export const alpha = 5;\n', 'utf8');
    git(repoDir, ['add', 'src/alpha.mjs']);
    git(repoDir, ['commit', '-m', 'advance main']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.proposals = [
      makeReadyProposal({
        id: 'prop-rework-launder',
        title: 'Beta with rework verdict',
        repoDir,
        worktreePath: wtBeta.worktreePath,
        branch: wtBeta.branch,
        baseCommit,
        headCommit: headBefore,
        files: ['src/beta.mjs'],
        ideaSize: 'S',
        audit: {
          reviewId: '20261223T010101Z-r1-rework',
          verdict: 'REWORK_REQUESTED',
          auditedCommit: headBefore,
          auditedAt: '2026-12-23T01:01:01Z',
          blockingCount: 1,
        },
      }),
    ];
    writeState(state, statePath);
    // Policy gates explicitly OFF (default)
    saveUserConfig({ mergeTrain: { requireAuditForSizes: [], requireAuditOnHighRisk: false } }, configPath);

    // 1. Heal (mechanical rebase onto new main) -> succeeds and changes HEAD SHA
    const healRes = await healReadyBranch('prop-rework-launder', {
      statePath,
      userConfigPath: configPath,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(healRes.ok, true, healRes.error);
    assert.equal(healRes.rebased, true);
    assert.notEqual(healRes.headCommit, headBefore);

    // 2. Snapshot MUST STILL block it as `needs_audit` (verdict is NOT laundered by rebase!)
    const snapAfterHeal = buildMergeTrainSnapshot({ state: healRes.state, config: {} });
    assert.equal(snapAfterHeal.items[0].status, 'needs_audit');
    assert.equal(snapAfterHeal.items[0].auditGateStatus, 'failed');
    assert.equal(snapAfterHeal.runnableCount, 0);

    // 3. Run merge train MUST NOT merge it
    const trainRes = await runMergeTrain({
      statePath,
      userConfigPath: configPath,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(trainRes.mergedCount, 0);
    assert.equal(trainRes.skippedCount, 1);
    assert.equal(trainRes.skipped[0].status, 'needs_audit');
    assert.equal(fs.existsSync(wtBeta.worktreePath), true);

    // 4. Server POST /api/proposals/:id/adopt MUST return 409 AUDIT_REQUIRED
    serverObj = createSpeculativeServer({
      statePath,
      userConfigPath: configPath,
      ambient: false,
      reconcileOnStartup: false,
      auditExecImpl: async (ctx) => ({
        ok: true,
        audit: {
          reviewId: '20261223T040000Z-r2-approved',
          verdict: 'APPROVED',
          verifierFamily: 'claude',
          verifierModel: 'claude-opus-5-5-high',
          auditedCommit: ctx.headCommit,
        },
      }),
    });
    await new Promise((resolve) => serverObj.server.listen(0, '127.0.0.1', resolve));
    const port = serverObj.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const csrf = serverObj.csrfToken;

    const adoptBlocked = await fetch(`${base}/api/proposals/prop-rework-launder/adopt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({}),
    });
    assert.equal(adoptBlocked.status, 409);
    const blockedJson = await adoptBlocked.json();
    assert.equal(blockedJson.code, 'AUDIT_REQUIRED');

    // 5. Once a fresh APPROVED audit lands on the new HEAD, it becomes clean and adopt succeeds!
    const reAudit = await fetch(`${base}/api/proposals/prop-rework-launder/audit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(reAudit.status, 200);
    const reAuditJson = await reAudit.json();
    assert.equal(reAuditJson.audit.verdict, 'APPROVED');
    assert.equal(reAuditJson.view.mergeTrain.items[0].status, 'clean');

    const adoptAllowed = await fetch(`${base}/api/proposals/prop-rework-launder/adopt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({}),
    });
    assert.equal(adoptAllowed.status, 200);
    const allowedJson = await adoptAllowed.json();
    assert.equal(allowedJson.merged, true);
  } finally {
    if (serverObj) await serverObj.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Regression: Stage-2 auto-merge during Heal & CLI merge without --force MUST both block unresolved REWORK_REQUESTED branches', async () => {
  const tmpDir = makeTempDir();
  try {
    const { repoDir, baseCommit } = createTestRepoWithWorktrees(tmpDir);
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');

    const wtBeta = addSpecWorktree(repoDir, 'beta-automerge-rework', 'main');
    fs.writeFileSync(path.join(wtBeta.worktreePath, 'src', 'beta.mjs'), 'export const beta = 444;\n', 'utf8');
    git(wtBeta.worktreePath, ['add', 'src/beta.mjs']);
    git(wtBeta.worktreePath, ['commit', '-m', 'beta rework automerge']);
    const headBefore = git(wtBeta.worktreePath, ['rev-parse', 'HEAD']);

    // Advance main with unrelated commit
    fs.writeFileSync(path.join(repoDir, 'src', 'alpha.mjs'), 'export const alpha = 9;\n', 'utf8');
    git(repoDir, ['add', 'src/alpha.mjs']);
    git(repoDir, ['commit', '-m', 'advance main for automerge test']);
    const mainTipBefore = git(repoDir, ['rev-parse', 'HEAD']);

    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.mode = 'auto-budget';
    state.proposals = [
      makeReadyProposal({
        id: 'prop-automerge-rework',
        title: 'Beta S-size with rework verdict',
        repoDir,
        worktreePath: wtBeta.worktreePath,
        branch: wtBeta.branch,
        baseCommit,
        headCommit: headBefore,
        files: ['src/beta.mjs'],
        diffLines: 10,
        ideaSize: 'S',
        riskLevel: 'low',
        confidence: 0.95,
        audit: {
          reviewId: '20261223T010101Z-r1-rework',
          verdict: 'REWORK_REQUESTED',
          auditedCommit: headBefore,
          auditedAt: '2026-12-23T01:01:01Z',
          blockingCount: 1,
        },
      }),
    ];
    writeState(state, statePath);
    // Enable Stage-2 auto-merge up to size S in auto-budget mode!
    saveUserConfig(
      {
        mode: 'auto-budget',
        autoship: {
          autoBuildMaxSize: 'S',
          autoMergeMaxSize: 'S',
          autoMergeMinConfidence: 0.8,
          autoMergeMaxReviewTax: 1.0,
          autoMergeMaxDiffLines: 100,
        },
      },
      configPath,
    );

    // 1. Heal & re-check MUST NOT trigger Stage-2 auto-merge!
    const healRes = await healReadyBranch('prop-automerge-rework', {
      statePath,
      userConfigPath: configPath,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(healRes.ok, true, healRes.error);
    assert.equal(healRes.rebased, true);
    assert.equal(healRes.proposal.status, 'ready_branch');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), mainTipBefore);

    // 2. CLI `merge` without --force MUST fail closed with AUDIT_REQUIRED!
    const cliOut = [];
    const cliErr = [];
    const cliCode = await runCli(
      ['merge', 'prop-automerge-rework', '--no-drain', '--json', '--state', statePath, '--config', configPath],
      {
        stdout: (s) => cliOut.push(s),
        stderr: (s) => cliErr.push(s),
        notify: false,
      },
    );
    assert.equal(cliCode, 1);
    const errPayload = JSON.parse(cliErr.join('\n'));
    assert.equal(errPayload.code, 'AUDIT_REQUIRED');
    assert.equal(git(repoDir, ['rev-parse', 'HEAD']), mainTipBefore);
    assert.equal(fs.existsSync(wtBeta.worktreePath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
