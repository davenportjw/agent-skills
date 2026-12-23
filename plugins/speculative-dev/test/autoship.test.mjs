import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  IDEA_SIZE_CATALOG,
  evaluateAutoMergeEligibility,
  evaluateBranchPrediction,
  inferIdeaSize,
  normalizeAutoshipConfig,
  normalizeIdeaSize,
  sizeExceedsCeiling,
} from '../scripts/decisions-client.mjs';
import { emptyState, writeState } from '../scripts/ledger.mjs';
import {
  flushWorktreeForProposal,
  launchSpeculativeBuild,
  setSpeculativeMode,
  updateSpeculativeAutoship,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempDir(prefix = 'spec-autoship-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(baseDir) {
  const repoDir = path.join(baseDir, 'demo-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'demo-repo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
  );
  fs.writeFileSync(path.join(repoDir, 'math.mjs'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(
    path.join(repoDir, 'math.test.mjs'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './math.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
  );
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
  return repoDir;
}

test('XS size tier, normalization, ceiling checks, and Stage 1 auto-build size gating', () => {
  assert.deepEqual(
    IDEA_SIZE_CATALOG.map((s) => s.id),
    ['XS', 'S', 'M', 'L', 'XL'],
  );
  assert.equal(normalizeIdeaSize('xs'), 'XS');
  assert.equal(normalizeIdeaSize('tiny'), 'XS');
  assert.equal(normalizeIdeaSize('extra-small'), 'XS');
  assert.equal(normalizeIdeaSize('small'), 'S');

  assert.equal(inferIdeaSize({ files: ['a.mjs'], decision: { reviewTax: 0.4 } }), 'XS');
  assert.equal(inferIdeaSize({ files: ['a.mjs', 'b.mjs'], decision: { reviewTax: 0.4 } }), 'S');
  assert.equal(inferIdeaSize({ files: ['a.mjs'], decision: { reviewTax: 0.8 } }), 'S');

  assert.equal(sizeExceedsCeiling('XS', 'off'), true);
  assert.equal(sizeExceedsCeiling('XS', 'XS'), false);
  assert.equal(sizeExceedsCeiling('S', 'XS'), true);
  assert.equal(sizeExceedsCeiling('S', 'S'), false);
  assert.equal(sizeExceedsCeiling('M', 'S'), true);
  assert.equal(sizeExceedsCeiling('M', 'M'), false);
  assert.equal(sizeExceedsCeiling('L', 'M'), true);

  const goodDecision = { pAdopt: 0.92, lane: 'auto_build', reviewTax: 0.5 };
  const budgetRemaining = { tokens: 100000 };

  // Starting conservatively at XS: XS builds, S and M are held
  const xsAllow = evaluateBranchPrediction(goodDecision, {
    mode: 'auto-budget',
    ideaSize: 'XS',
    autoshipConfig: { autoBuildMaxSize: 'XS' },
    budgetRemaining,
  });
  assert.equal(xsAllow.action, 'auto_build');

  const sBlockedByXs = evaluateBranchPrediction(goodDecision, {
    mode: 'auto-budget',
    ideaSize: 'S',
    autoshipConfig: { autoBuildMaxSize: 'XS' },
    budgetRemaining,
  });
  assert.equal(sBlockedByXs.action, 'propose');
  assert.match(sBlockedByXs.reason, /exceeds auto-build ceiling \(XS\)/);

  // Dialing up to S: S builds, M still held
  const sAllow = evaluateBranchPrediction(goodDecision, {
    mode: 'auto-budget',
    ideaSize: 'S',
    autoshipConfig: { autoBuildMaxSize: 'S' },
    budgetRemaining,
  });
  assert.equal(sAllow.action, 'auto_build');

  const mBlockedByS = evaluateBranchPrediction(goodDecision, {
    mode: 'auto-budget',
    ideaSize: 'M',
    autoshipConfig: { autoBuildMaxSize: 'S' },
    budgetRemaining,
  });
  assert.equal(mBlockedByS.action, 'propose');
  assert.match(mBlockedByS.reason, /exceeds auto-build ceiling \(S\)/);

  // Dialing up to M: M builds, L/XL remain permanently propose-only
  const mAllow = evaluateBranchPrediction(goodDecision, {
    mode: 'auto-budget',
    ideaSize: 'M',
    autoshipConfig: { autoBuildMaxSize: 'M' },
    budgetRemaining,
  });
  assert.equal(mAllow.action, 'auto_build');

  const lBlockedByM = evaluateBranchPrediction(goodDecision, {
    mode: 'auto-budget',
    ideaSize: 'L',
    autoshipConfig: { autoBuildMaxSize: 'M' },
    budgetRemaining,
  });
  assert.equal(lBlockedByM.action, 'propose');
  assert.match(lBlockedByM.reason, /Size L idea held for human review/);

  // Normalized config clamps autoMergeMaxSize <= autoBuildMaxSize
  assert.deepEqual(
    normalizeAutoshipConfig({ autoBuildMaxSize: 'XS', autoMergeMaxSize: 'S' }),
    {
      autoBuildMaxSize: 'XS',
      autoMergeMaxSize: 'XS',
      autoMergeMinConfidence: 0.85,
      autoMergeMaxReviewTax: 0.85,
      autoMergeMaxDiffLines: 100,
      requireCleanPrimaryTree: true,
      requireTestsPassed: true,
      requireCrossReview: true,
    },
  );
  assert.equal(
    normalizeAutoshipConfig({ autoBuildMaxSize: 'off', autoMergeMaxSize: 'XS' }).autoMergeMaxSize,
    'off',
  );
});

test('Stage 2 evaluateAutoMergeEligibility enforces every safety invariant fail-closed', () => {
  const baseProp = {
    id: 'spec_xs1',
    ideaSize: 'XS',
    decision: { pAdopt: 0.94, lane: 'auto_build', reviewTax: 0.4 },
    gate: { effectivePAdopt: 0.91 },
  };
  const baseVer = {
    ok: true,
    diffLines: 18,
    testsRan: 1,
    testExitCode: 0,
    mergeReadiness: { clean: true, mergeable: true, baseBranch: 'main' },
    crossReview: {
      ok: true,
      verdict: 'APPROVED',
      authorFamily: 'gemini',
      verifierFamily: 'claude',
      verifierModel: 'claude-opus-5-5-medium',
      productProofWarning: false,
      sameFamilyViolation: false,
      repoMutated: false,
    },
  };
  const baseCtx = {
    mode: 'auto-budget',
    autoshipConfig: {
      autoBuildMaxSize: 'S',
      autoMergeMaxSize: 'XS',
      autoMergeMinConfidence: 0.85,
      autoMergeMaxReviewTax: 0.85,
      autoMergeMaxDiffLines: 100,
      requireCleanPrimaryTree: true,
      requireTestsPassed: true,
      requireCrossReview: true,
    },
  };

  assert.equal(evaluateAutoMergeEligibility(baseProp, baseVer, baseCtx).eligible, true);
  assert.equal(
    evaluateAutoMergeEligibility(baseProp, { ...baseVer, crossReview: null }, baseCtx).eligible,
    false,
  );
  assert.equal(evaluateAutoMergeEligibility(baseProp, baseVer, { ...baseCtx, mode: 'propose' }).eligible, false);
  assert.equal(
    evaluateAutoMergeEligibility(baseProp, baseVer, {
      ...baseCtx,
      autoshipConfig: { ...baseCtx.autoshipConfig, autoMergeMaxSize: 'off' },
    }).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility({ ...baseProp, ideaSize: 'S' }, baseVer, baseCtx).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility({ ...baseProp, rating: 'down' }, baseVer, baseCtx).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility({ ...baseProp, tournament: { id: 't1' } }, baseVer, baseCtx).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility({ ...baseProp, gate: { effectivePAdopt: 0.8 } }, baseVer, baseCtx).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility(
      { ...baseProp, decision: { ...baseProp.decision, reviewTax: 1.1 } },
      baseVer,
      baseCtx,
    ).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility(baseProp, { ...baseVer, diffLines: 140 }, baseCtx).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility(baseProp, { ...baseVer, testsRan: 0 }, baseCtx).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility(
      baseProp,
      { ...baseVer, structuralRisk: { level: 'high' } },
      baseCtx,
    ).eligible,
    false,
  );
  assert.equal(
    evaluateAutoMergeEligibility(
      baseProp,
      { ...baseVer, mergeReadiness: { clean: false, mergeable: false, reason: 'conflict' } },
      baseCtx,
    ).eligible,
    false,
  );
});

test('End-to-end auto-merge lands clean XS branch on main and holds dirty tree or oversized branches', async () => {
  const tmp = makeTempDir('spec-automerge-e2e-');
  const repoDir = initTempGitRepo(tmp);
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  const opts = { statePath, userConfigPath };

  // Enable Auto-build up to S, Auto-merge up to XS
  const shipRes = updateSpeculativeAutoship(
    {
      autoBuildMaxSize: 'S',
      autoMergeMaxSize: 'XS',
      autoMergeMinConfidence: 0.85,
      autoMergeMaxReviewTax: 0.85,
      autoMergeMaxDiffLines: 100,
      requireCleanPrimaryTree: true,
      requireTestsPassed: true,
    },
    opts,
  );
  assert.equal(shipRes.mode, 'auto-budget');
  assert.equal(shipRes.autoship.autoBuildMaxSize, 'S');
  assert.equal(shipRes.autoship.autoMergeMaxSize, 'XS');

  // Seed 3 proposals: XS clean (will auto-merge), XS with dirty tree (will hold), S (exceeds XS auto-merge ceiling -> will hold)
  const st = emptyState();
  st.mode = 'auto-budget';
  st.proposals = [
    {
      id: 'spec_xs_merge',
      fingerprint: 'fp-xs-merge',
      title: 'Add subtract helper',
      repoPath: repoDir,
      repoName: 'demo-repo',
      status: 'proposed',
      ideaSize: 'XS',
      files: ['math.mjs'],
      testHint: 'npm test',
      decisionStatus: 'scored',
      decision: { pAdopt: 0.94, lane: 'auto_build', reviewTax: 0.35 },
      gate: { action: 'auto_build', effectivePAdopt: 0.92, expectedValue: 0.85 },
    },
    {
      id: 'spec_xs_dirty',
      fingerprint: 'fp-xs-dirty',
      title: 'Add multiply helper',
      repoPath: repoDir,
      repoName: 'demo-repo',
      status: 'proposed',
      ideaSize: 'XS',
      files: ['math.mjs'],
      testHint: 'npm test',
      decisionStatus: 'scored',
      decision: { pAdopt: 0.95, lane: 'auto_build', reviewTax: 0.3 },
      gate: { action: 'auto_build', effectivePAdopt: 0.93, expectedValue: 0.87 },
    },
    {
      id: 'spec_s_hold',
      fingerprint: 'fp-s-hold',
      title: 'Add divide helper',
      repoPath: repoDir,
      repoName: 'demo-repo',
      status: 'proposed',
      ideaSize: 'S',
      files: ['math.mjs', 'math.test.mjs'],
      testHint: 'npm test',
      decisionStatus: 'scored',
      decision: { pAdopt: 0.95, lane: 'auto_build', reviewTax: 0.4 },
      gate: { action: 'auto_build', effectivePAdopt: 0.93, expectedValue: 0.87 },
    },
  ];
  writeState(st, statePath);

  // 1. Clean XS branch -> auto-merges into main once an APPROVED opposite-family cross-review exists
  const launch1 = await launchSpeculativeBuild('spec_xs_merge', {
    ...opts,
    force: true,
    dispatchConversation: false,
  });
  assert.equal(launch1.ok, true);
  fs.appendFileSync(
    path.join(launch1.worktreePath, 'math.mjs'),
    'export function sub(a, b) { return a - b; }\n',
  );
  execFileSync('git', ['-C', launch1.worktreePath, 'add', 'math.mjs'], { stdio: 'pipe' });
  execFileSync('git', ['-C', launch1.worktreePath, 'commit', '-m', 'add sub'], { stdio: 'pipe' });
  const head1Short = execFileSync('git', ['-C', launch1.worktreePath, 'rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const crRunDir = path.join(launch1.worktreePath, '.cross-reviews', 'runs', '20261223T020000Z-r1-autoship-11111111');
  fs.mkdirSync(crRunDir, { recursive: true });
  const crManifest = {
    review_id: '20261223T020000Z-r1-autoship-11111111',
    root_review_id: '20261223T020000Z-r1-autoship-11111111',
    round: 1,
    created_at: new Date(Date.now() + 1000).toISOString(),
    repo: path.basename(launch1.worktreePath),
    repo_root: launch1.worktreePath,
    git_head: head1Short,
    tier: 'quick',
    diff_metrics: { files: 1, lines: 1, changed_files: ['math.mjs'] },
    author_family: 'gemini',
    verifier_family: 'claude',
    verifier_model: 'claude-opus-5-5-medium',
    verdict: 'APPROVED',
    product_used: true,
    product_proof_warning: false,
    run_dir: crRunDir,
    review_md: path.join(crRunDir, 'review.md'),
  };
  fs.writeFileSync(path.join(crRunDir, 'manifest.json'), JSON.stringify(crManifest, null, 2) + '\n');
  fs.writeFileSync(path.join(crRunDir, 'review.md'), 'VERDICT: APPROVED\n\n## Live Product Verification\n- Ran npm test (exit=0)\n');
  fs.writeFileSync(
    path.join(crRunDir, 'raw.json'),
    JSON.stringify({ exit_code: 0, envelope: { conversation_id: 'conv-auto-1', response: 'VERDICT: APPROVED\n' } }) + '\n',
  );
  fs.writeFileSync(path.join(launch1.worktreePath, '.cross-reviews', 'index.jsonl'), JSON.stringify(crManifest) + '\n');
  const testGlobalLedger = path.join(tmp, 'global-ledger.jsonl');
  fs.appendFileSync(testGlobalLedger, JSON.stringify(crManifest) + '\n');

  const ver1 = flushWorktreeForProposal('spec_xs_merge', {
    ...opts,
    testCommand: 'npm test',
    globalLedgerPath: testGlobalLedger,
  });
  assert.equal(ver1.ok, true);
  assert.equal(ver1.outcome, 'auto_merged');
  assert.equal(ver1.autoMerged, true);
  assert.equal(ver1.targetBranch, 'main');
  assert.ok(ver1.mergeCommit);
  assert.equal(fs.existsSync(launch1.worktreePath), false);
  assert.match(fs.readFileSync(path.join(repoDir, 'math.mjs'), 'utf8'), /export function sub/);
  assert.equal(ver1.state.stats.adopted, 1);
  assert.equal(ver1.state.stats.autoMerged, 1);
  assert.equal(ver1.proposal.status, 'adopted');
  assert.equal(ver1.proposal.build.autoMerged, true);

  // 2. Dirty primary checkout -> holds as ready_branch instead of auto-merging
  const launch2 = await launchSpeculativeBuild('spec_xs_dirty', {
    ...opts,
    force: true,
    dispatchConversation: false,
  });
  assert.equal(launch2.ok, true);
  fs.appendFileSync(
    path.join(launch2.worktreePath, 'math.mjs'),
    'export function mul(a, b) { return a * b; }\n',
  );
  execFileSync('git', ['-C', launch2.worktreePath, 'add', 'math.mjs'], { stdio: 'pipe' });
  execFileSync('git', ['-C', launch2.worktreePath, 'commit', '-m', 'add mul'], { stdio: 'pipe' });
  const head2Short = execFileSync('git', ['-C', launch2.worktreePath, 'rev-parse', '--short', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const crRunDir2 = path.join(launch2.worktreePath, '.cross-reviews', 'runs', '20261223T020001Z-r1-autoship-22222222');
  fs.mkdirSync(crRunDir2, { recursive: true });
  const crManifest2 = {
    review_id: '20261223T020001Z-r1-autoship-22222222',
    root_review_id: '20261223T020001Z-r1-autoship-22222222',
    round: 1,
    created_at: new Date(Date.now() + 2000).toISOString(),
    repo: path.basename(launch2.worktreePath),
    repo_root: launch2.worktreePath,
    git_head: head2Short,
    tier: 'quick',
    diff_metrics: { files: 1, lines: 1, changed_files: ['math.mjs'] },
    author_family: 'gemini',
    verifier_family: 'claude',
    verifier_model: 'claude-opus-5-5-medium',
    verdict: 'APPROVED',
    product_used: true,
    product_proof_warning: false,
    run_dir: crRunDir2,
    review_md: path.join(crRunDir2, 'review.md'),
  };
  fs.writeFileSync(path.join(crRunDir2, 'manifest.json'), JSON.stringify(crManifest2, null, 2) + '\n');
  fs.writeFileSync(path.join(crRunDir2, 'review.md'), 'VERDICT: APPROVED\n\n## Live Product Verification\n- Ran npm test (exit=0)\n');
  fs.writeFileSync(
    path.join(crRunDir2, 'raw.json'),
    JSON.stringify({ exit_code: 0, envelope: { conversation_id: 'conv-auto-2', response: 'VERDICT: APPROVED\n' } }) + '\n',
  );
  fs.writeFileSync(path.join(launch2.worktreePath, '.cross-reviews', 'index.jsonl'), JSON.stringify(crManifest2) + '\n');
  fs.appendFileSync(testGlobalLedger, JSON.stringify(crManifest2) + '\n');
  fs.writeFileSync(path.join(repoDir, 'uncommitted-wip.txt'), 'local wip\n');
  const ver2 = flushWorktreeForProposal('spec_xs_dirty', {
    ...opts,
    testCommand: 'npm test',
    globalLedgerPath: testGlobalLedger,
  });
  assert.equal(ver2.ok, true);
  assert.equal(ver2.outcome, 'ready_branch');
  assert.equal(ver2.autoMerged, false);
  assert.match(ver2.autoMergeReason, /uncommitted change/i);
  assert.equal(ver2.proposal.build.autoMergeStatus, 'held');
  fs.rmSync(path.join(repoDir, 'uncommitted-wip.txt'));

  // 3. Size S exceeds XS auto-merge ceiling -> holds as ready_branch
  const launch3 = await launchSpeculativeBuild('spec_s_hold', {
    ...opts,
    force: true,
    dispatchConversation: false,
  });
  assert.equal(launch3.ok, true);
  fs.appendFileSync(
    path.join(launch3.worktreePath, 'math.mjs'),
    'export function div(a, b) { return a / b; }\n',
  );
  const ver3 = flushWorktreeForProposal('spec_s_hold', { ...opts, testCommand: 'npm test' });
  assert.equal(ver3.ok, true);
  assert.equal(ver3.outcome, 'ready_branch');
  assert.equal(ver3.autoMerged, false);
  assert.match(ver3.autoMergeReason, /exceeds auto-merge ceiling \(XS\)/);
});

test('POST /api/autoship, CLI autoship command, and UI HTML expose two-stage sliders and gate controls', async () => {
  const tmp = makeTempDir('spec-autoship-http-');
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');

  // Seed one XS and one S scored proposal so we verify live gate re-evaluation
  const st = emptyState();
  st.proposals = [
    {
      id: 'spec_xs',
      fingerprint: 'fp-xs',
      title: 'Tiny guard',
      repoName: 'demo',
      status: 'proposed',
      ideaSize: 'XS',
      decisionStatus: 'scored',
      decision: { pAdopt: 0.9, lane: 'auto_build', reviewTax: 0.4 },
      gate: { action: 'propose', effectivePAdopt: 0.9, expectedValue: 0.8 },
    },
    {
      id: 'spec_s',
      fingerprint: 'fp-s',
      title: 'Small refactor',
      repoName: 'demo',
      status: 'proposed',
      ideaSize: 'S',
      decisionStatus: 'scored',
      decision: { pAdopt: 0.9, lane: 'auto_build', reviewTax: 0.8 },
      gate: { action: 'propose', effectivePAdopt: 0.9, expectedValue: 0.7 },
    },
  ];
  writeState(st, statePath);

  // CLI autoship command sets XS auto-build + XS auto-merge
  const cliOut = [];
  const rc = await runCli(
    ['autoship', 'XS', '--merge', 'XS', '--min-confidence', '0.8', '--max-tax', '1.1', '--json', '--state', statePath, '--config', userConfigPath],
    { stdout: (s) => cliOut.push(s), stderr: (s) => cliOut.push(s), notify: false },
  );
  assert.equal(rc, 0);
  const parsedCli = JSON.parse(cliOut.join('\n'));
  assert.equal(parsedCli.mode, 'auto-budget');
  assert.equal(parsedCli.autoship.autoBuildMaxSize, 'XS');
  assert.equal(parsedCli.autoship.autoMergeMaxSize, 'XS');
  assert.equal(parsedCli.decisions.minAutoConfidence, 0.8);
  assert.equal(parsedCli.decisions.maxAutoReviewTax, 1.1);

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath,
    port: 0,
    env: { GEMINI_NO_KEYRING: '1' },
    ambientEnabled: false,
    pollIntervalMs: 0,
    autoVerifyEnabled: false,
  });
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const addr = srv.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    const csrfMatch = html.match(/<meta name="speculative-csrf" content="([^"]+)">/);
    assert.ok(csrfMatch, 'CSRF token present');
    const csrf = csrfMatch[1];

    // UI markers for both Inbox sliders, XS filter button, Settings gate controls, and valid CSS vars
    assert.match(html, /id="inbox-autobuild-slider"/);
    assert.match(html, /id="inbox-automerge-slider"/);
    assert.match(html, /id="settings-autobuild-slider"/);
    assert.match(html, /id="settings-automerge-slider"/);
    assert.match(html, /id="autoship-form"/);
    assert.match(html, /id="autoship-save-status"/);
    assert.match(html, /data-size-filter="XS"/);
    assert.equal(html.includes('--ui-surface'), false, 'must not reference undefined --ui-surface CSS var');
    assert.match(html, /--slider-track-color:\s*color-mix\([^;]+var\(--ui-card\)/);

    // Raise Auto-merge to S via HTTP -> automatically raises Auto-build to S too
    const postRes = await fetch(`${baseUrl}/api/autoship`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': csrf,
        Origin: baseUrl,
      },
      body: JSON.stringify({
        autoMergeMaxSize: 'S',
        autoMergeMaxDiffLines: 120,
      }),
    });
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.mode, 'auto-budget');
    assert.equal(postJson.autoship.autoBuildMaxSize, 'S');
    assert.equal(postJson.autoship.autoMergeMaxSize, 'S');
    assert.equal(postJson.autoship.autoMergeMaxDiffLines, 120);
    const sProp = postJson.view.activeProposals.find((p) => p.id === 'spec_s');
    assert.equal(sProp.gate.action, 'auto_build');

    // Slide Auto-build to off -> mode switches to propose and auto-merge switches off
    const offRes = await fetch(`${baseUrl}/api/autoship`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': csrf,
        Origin: baseUrl,
      },
      body: JSON.stringify({ autoBuildMaxSize: 'off' }),
    });
    assert.equal(offRes.status, 200);
    const offJson = await offRes.json();
    assert.equal(offJson.mode, 'propose');
    assert.equal(offJson.autoship.autoBuildMaxSize, 'off');
    assert.equal(offJson.autoship.autoMergeMaxSize, 'off');

    // Toggling mode back to auto-budget restores S auto-build
    const backOn = setSpeculativeMode('auto-budget', { statePath, userConfigPath });
    assert.equal(backOn.mode, 'auto-budget');
    assert.equal(backOn.autoship.autoBuildMaxSize, 'S');

    // Saving only gate thresholds in propose mode preserves mode and stored ceilings
    const modeOff = setSpeculativeMode('propose', { statePath, userConfigPath });
    assert.equal(modeOff.mode, 'propose');
    const threshOnlyRes = await fetch(`${baseUrl}/api/autoship`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': csrf,
        Origin: baseUrl,
      },
      body: JSON.stringify({ autoMergeMaxDiffLines: 80 }),
    });
    assert.equal(threshOnlyRes.status, 200);
    const threshOnlyJson = await threshOnlyRes.json();
    assert.equal(threshOnlyJson.mode, 'propose');
    assert.equal(threshOnlyJson.autoship.autoBuildMaxSize, 'S');
    assert.equal(threshOnlyJson.autoship.autoMergeMaxDiffLines, 80);

    // Invalid size and contradictory simultaneous ceilings rejected with 400
    const badRes = await fetch(`${baseUrl}/api/autoship`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': csrf,
        Origin: baseUrl,
      },
      body: JSON.stringify({ autoMergeMaxSize: 'XL' }),
    });
    assert.equal(badRes.status, 400);

    const contraOffRes = await fetch(`${baseUrl}/api/autoship`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': csrf,
        Origin: baseUrl,
      },
      body: JSON.stringify({ autoBuildMaxSize: 'off', autoMergeMaxSize: 'XS' }),
    });
    assert.equal(contraOffRes.status, 400);

    const contraSizeRes = await fetch(`${baseUrl}/api/autoship`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': csrf,
        Origin: baseUrl,
      },
      body: JSON.stringify({ autoBuildMaxSize: 'XS', autoMergeMaxSize: 'S' }),
    });
    assert.equal(contraSizeRes.status, 400);
  } finally {
    srv.close();
  }
});
