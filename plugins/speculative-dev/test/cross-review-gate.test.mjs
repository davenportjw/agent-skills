import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CROSS_REVIEW_CONFIG,
  buildContextZeroSpeculativePrompt,
  buildCrossReviewBuilderInstruction,
  extractBlockingFindingsSummary,
  inferBuildAuthorFamily,
  inspectWorktreeCrossReview,
  isFrontierVerifierModel,
  normalizeCrossReviewConfig,
  normalizeCrossReviewFamily,
  normalizeUnifiedDiffForComparison,
  resolveWorktreeReviewsDirs,
} from '../scripts/cross-review-gate.mjs';
import { evaluateAutoMergeEligibility } from '../scripts/decisions-client.mjs';
import { emptyState, writeState } from '../scripts/ledger.mjs';
import {
  adoptProposal,
  buildResumeSpeculativePrompt,
  buildSpeculativePrompt,
  flushWorktreeForProposal,
  flushWorktreeForProposalAsync,
  launchSpeculativeBuild,
  pollActiveBuildsAndDrain,
  runCrossReviewForProposal,
  updateSpeculativeAutoship,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempDir(prefix = 'spec-cr-gate-') {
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

function writeCrossReviewBundle(worktreePath, overrides = {}) {
  const reviewId = overrides.review_id || `20261223T020000Z-r${overrides.round || 1}-deadbee-12345678`;
  const runDir = path.join(worktreePath, '.cross-reviews', 'runs', reviewId);
  const evidenceDir = path.join(runDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const reviewMdPath = path.join(runDir, 'review.md');
  const reviewMdText =
    overrides.reviewMdText ||
    `VERDICT: ${overrides.verdict || 'APPROVED'}\n\n## Live Product Verification\n- Ran node --test (exit=0)\n\n## Blocking Findings\n### Product & UX\n- None.\n### Technical & Security\n- None.\n`;
  if (overrides.skipReviewMd !== true) {
    fs.writeFileSync(reviewMdPath, reviewMdText, 'utf8');
  }
  if (overrides.skipRawJson !== true) {
    const rawJsonPath = path.join(runDir, 'raw.json');
    fs.writeFileSync(
      rawJsonPath,
      JSON.stringify(
        {
          exit_code: overrides.rawExitCode ?? 0,
          signal: null,
          timed_out: false,
          envelope: {
            conversation_id: overrides.verifier_conversation_id || 'conv-opus-1',
            response: reviewMdText,
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
  }

  let diffPatchPath = null;
  if (typeof overrides.diffPatchText === 'string') {
    diffPatchPath = path.join(runDir, 'diff.patch');
    fs.writeFileSync(diffPatchPath, overrides.diffPatchText, 'utf8');
  }

  const head =
    overrides.git_head !== undefined
      ? overrides.git_head
      : execFileSync('git', ['-C', worktreePath, 'rev-parse', '--short', 'HEAD'], {
          encoding: 'utf8',
        }).trim();

  const manifest = {
    review_id: reviewId,
    root_review_id: overrides.root_review_id || reviewId,
    parent_review_id: overrides.parent_review_id || null,
    round: overrides.round || 1,
    created_at: overrides.created_at || new Date().toISOString(),
    repo: path.basename(worktreePath),
    repo_root: worktreePath,
    git_head: head,
    tier: overrides.tier || 'lib',
    diff_metrics:
      overrides.diff_metrics !== undefined
        ? overrides.diff_metrics
        : { files: 1, lines: 12, changed_files: ['math.mjs'] },
    author_family: overrides.author_family !== undefined ? overrides.author_family : 'gemini',
    author_model: overrides.author_model || 'flash',
    verifier_family: overrides.verifier_family !== undefined ? overrides.verifier_family : 'claude',
    verifier_model: overrides.verifier_model !== undefined ? overrides.verifier_model : 'claude-opus-5-5-medium',
    verifier_conversation_id: overrides.verifier_conversation_id || 'conv-opus-1',
    verdict: overrides.verdict || 'APPROVED',
    product_used: overrides.product_used !== undefined ? overrides.product_used : true,
    product_proof_warning: Boolean(overrides.product_proof_warning),
    evidence_count: overrides.evidence_count !== undefined ? overrides.evidence_count : 1,
    repo_mutated_by_verifier: Boolean(overrides.repo_mutated_by_verifier),
    duration_seconds: overrides.duration_seconds ?? 12.5,
    usage: overrides.usage || { input_tokens: 1200, output_tokens: 450 },
    run_dir: runDir,
    review_md: reviewMdPath,
    diff_patch: diffPatchPath,
  };
  if (overrides.skipManifest !== true) {
    fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
  fs.appendFileSync(
    path.join(worktreePath, '.cross-reviews', 'index.jsonl'),
    JSON.stringify(manifest) + '\n',
    'utf8',
  );
  if (overrides.globalLedgerPath && overrides.skipGlobalLedger !== true) {
    fs.mkdirSync(path.dirname(overrides.globalLedgerPath), { recursive: true });
    fs.appendFileSync(overrides.globalLedgerPath, JSON.stringify(manifest) + '\n', 'utf8');
  }
  return { reviewId, runDir, reviewMdPath, manifest };
}

function seedProposalInState(statePath, repoDir, overrides = {}) {
  const state = emptyState();
  const proposal = {
    id: overrides.id || 'spec_cr_1',
    title: overrides.title || 'Add subtract helper to math module',
    slug: overrides.slug || 'add-subtract-helper',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    status: overrides.status || 'proposed',
    ideaSize: overrides.ideaSize || 'XS',
    files: overrides.files || ['math.mjs', 'math.test.mjs'],
    testHint: 'node --test math.test.mjs',
    impactSummary: 'Adds subtract() helper with unit coverage.',
    technicalNotes: 'Export subtract(a, b) in math.mjs and add a unit test in math.test.mjs.',
    decision: overrides.decision || { pAdopt: 0.94, lane: 'auto_build', reviewTax: 0.35 },
    gate: overrides.gate || { effectivePAdopt: 0.92, action: 'auto_build' },
    ...overrides,
  };
  state.mode = 'auto-budget';
  state.proposals = [proposal];
  writeState(state, statePath);
  return proposal;
}

test('cross-review-gate primitives normalize config, infer families, scrub findings, and build Context-Zero prompts', () => {
  assert.equal(DEFAULT_CROSS_REVIEW_CONFIG.required, true);
  assert.equal(DEFAULT_CROSS_REVIEW_CONFIG.autoRun, true);
  assert.equal(DEFAULT_CROSS_REVIEW_CONFIG.requireProductProof, true);

  const norm = normalizeCrossReviewConfig({ tier: 'bogus', maxAutoReworkRounds: 99, timeoutSeconds: 10 });
  assert.equal(norm.tier, 'auto');
  assert.equal(norm.maxAutoReworkRounds, 3);
  assert.equal(norm.timeoutSeconds, 60);
  assert.equal(norm.required, true);

  assert.equal(normalizeCrossReviewFamily('flash'), 'gemini');
  assert.equal(normalizeCrossReviewFamily('gemini-4-neon-high'), 'gemini');
  assert.equal(normalizeCrossReviewFamily('claude-opus-5-5-medium'), 'claude');
  assert.equal(inferBuildAuthorFamily({}, null, { budget: { builderModel: 'flash' } }), 'gemini');
  assert.equal(inferBuildAuthorFamily({}, { authorModel: 'claude-opus-5-5-high' }, {}), 'claude');

  assert.equal(isFrontierVerifierModel('claude-opus-5-5-medium', 'claude'), true);
  assert.equal(isFrontierVerifierModel('gemini-4-neon-high', 'gemini'), true);
  assert.equal(isFrontierVerifierModel('flash', 'gemini'), false);
  assert.equal(isFrontierVerifierModel('claude-sonnet-4', 'claude'), false);
  assert.equal(isFrontierVerifierModel('claude-opus-5-5-medium', 'gemini'), false);

  const ctxPrompt = buildContextZeroSpeculativePrompt({
    title: 'Add retry backoff',
    impactSummary: 'Prevents burst retry storms.',
    technicalNotes: 'Add capped exponential backoff in client.mjs.',
  });
  assert.match(ctxPrompt, /Add retry backoff/);
  assert.match(ctxPrompt, /Prevents burst retry storms/);

  const findings = extractBlockingFindingsSummary(
    'VERDICT: REWORK_REQUESTED\n\n## Blocking Findings\n### Technical & Security\n- Leaked token Bearer secret_token_1234567890abcdef1234 in client.mjs#L10\n\n## Non-Blocking Notes\n- Polish\n',
  );
  assert.match(findings, /Leaked token \[REDACTED\]/);
  assert.equal(
    extractBlockingFindingsSummary('## Blocking Findings\n### Product & UX\n- None.\n### Technical & Security\n- None.\n'),
    '',
  );

  const builderInstr = buildCrossReviewBuilderInstruction(
    { title: 'Add subtract helper' },
    { worktreePath: '/tmp/wt', branch: 'spec/add-subtract', baseCommit: 'abcdef1234567' },
    {},
  );
  assert.match(builderInstr, /--diff-base abcdef1234567/);
  assert.match(builderInstr, /--author-family gemini/);
  assert.match(builderInstr, /cross-review\.mjs run/);
});

test('inspectWorktreeCrossReview enforces exact commit/diff freshness, opposite-family, product proof, and clean verifier invariants', () => {
  const tmp = makeTempDir('spec-cr-inspect-');
  const repoDir = initTempGitRepo(tmp);
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  const emptyLedger = path.join(tmp, 'global-ledger.jsonl');
  seedProposalInState(statePath, repoDir);

  return launchSpeculativeBuild('spec_cr_1', {
    statePath,
    userConfigPath,
    dispatchConversation: false,
  }).then((launch) => {
    assert.equal(launch.ok, true);
    const wt = launch.worktreePath;
    const baseCommit = launch.baseCommit;
    const launchedAt = launch.proposal.build.launchedAt;

    // Prompts & brief include mandatory cross-model review instructions with --diff-base
    const prompt = buildSpeculativePrompt(launch.proposal, launch, { crossReview: DEFAULT_CROSS_REVIEW_CONFIG });
    assert.match(prompt, new RegExp(`--diff-base ${baseCommit}`));
    assert.match(prompt, /Cross-model review \(MANDATORY/);
    const resumePrompt = buildResumeSpeculativePrompt(launch.proposal, launch, { crossReview: DEFAULT_CROSS_REVIEW_CONFIG }, {});
    assert.match(resumePrompt, new RegExp(`--diff-base ${baseCommit}`));
    assert.match(fs.readFileSync(launch.briefPath, 'utf8'), /## Mandatory Cross-Model Review/);

    // Edit math.mjs and capture pre-commit diff BEFORE committing
    fs.appendFileSync(path.join(wt, 'math.mjs'), 'export function sub(a, b) { return a - b; }\n');
    fs.writeFileSync(path.join(wt, 'helper.mjs'), 'export const VERSION = 1;\n');
    const preCommitTrackedDiff = execFileSync('git', ['-C', wt, 'diff', '--no-color', 'HEAD'], { encoding: 'utf8' });
    const preCommitPatch =
      preCommitTrackedDiff +
      'diff --git a/helper.mjs b/helper.mjs\nnew file mode 100644\n--- /dev/null\n+++ b/helper.mjs\n@@ -0,0 +1 @@\n+export const VERSION = 1;\n';

    // Commit changes
    execFileSync('git', ['-C', wt, 'add', 'math.mjs', 'helper.mjs'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wt, 'commit', '-m', 'add sub and helper'], { stdio: 'pipe' });
    const head1 = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // 1. Missing review -> fail closed
    const rMissing = inspectWorktreeCrossReview(wt, {
      headCommit: head1,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rMissing.ok, false);
    assert.equal(rMissing.holdKind, 'cross_review_required');

    // 2. Pre-commit APPROVED review whose diff.patch exactly matches baseCommit..head1 -> PASSES!
    writeCrossReviewBundle(wt, {
      review_id: '20261223T020100Z-r1-precomm-11111111',
      git_head: baseCommit.slice(0, 7),
      diffPatchText: preCommitPatch,
      globalLedgerPath: emptyLedger,
      created_at: new Date(Date.now() + 1000).toISOString(),
    });
    const rPreCommitOk = inspectWorktreeCrossReview(wt, {
      headCommit: head1,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rPreCommitOk.ok, true, rPreCommitOk.reason);
    assert.equal(rPreCommitOk.matchedVia, 'pre_commit_exact_diff');

    // 3. Even 1 extra line committed after pre-commit review -> STALE (fail closed)
    fs.appendFileSync(path.join(wt, 'math.mjs'), 'export function mul(a, b) { return a * b; }\n');
    execFileSync('git', ['-C', wt, 'add', 'math.mjs'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wt, 'commit', '-m', 'unreviewed tweak'], { stdio: 'pipe' });
    const head2 = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const rPreCommitStale = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rPreCommitStale.ok, false);
    assert.equal(rPreCommitStale.holdKind, 'cross_review_stale');

    // 4. Post-commit review with empty diff_metrics (ran without --diff-base) -> STALE (fail closed)
    writeCrossReviewBundle(wt, {
      review_id: '20261223T020200Z-r1-emptydf-22222222',
      git_head: head2.slice(0, 7),
      diff_metrics: { files: 0, lines: 0, changed_files: [] },
      globalLedgerPath: emptyLedger,
      created_at: new Date(Date.now() + 2000).toISOString(),
    });
    const rEmptyDiff = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rEmptyDiff.ok, false);
    assert.equal(rEmptyDiff.holdKind, 'cross_review_stale');
    assert.match(rEmptyDiff.reason, /empty diff/i);

    // 5. Same-family violation (gemini -> gemini-4-neon-high) -> FAIL CLOSED
    writeCrossReviewBundle(wt, {
      review_id: '20261223T020300Z-r1-samefam-33333333',
      git_head: head2.slice(0, 7),
      verifier_family: 'gemini',
      verifier_model: 'gemini-4-neon-high',
      created_at: new Date(Date.now() + 3000).toISOString(),
    });
    const rSameFam = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rSameFam.ok, false);
    assert.equal(rSameFam.holdKind, 'cross_review_same_family');

    // 6. PRODUCT_PROOF_MISSING -> FAIL CLOSED
    writeCrossReviewBundle(wt, {
      review_id: '20261223T020400Z-r1-noproof-44444444',
      git_head: head2.slice(0, 7),
      product_used: false,
      product_proof_warning: true,
      created_at: new Date(Date.now() + 4000).toISOString(),
    });
    const rNoProof = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rNoProof.ok, false);
    assert.equal(rNoProof.holdKind, 'cross_review_proof_missing');

    // 7. REWORK_REQUESTED -> FAIL CLOSED with blocking findings excerpt
    writeCrossReviewBundle(wt, {
      review_id: '20261223T020500Z-r1-rework0-55555555',
      git_head: head2.slice(0, 7),
      verdict: 'REWORK_REQUESTED',
      reviewMdText:
        'VERDICT: REWORK_REQUESTED\n\n## Live Product Verification\n- Ran node --test\n\n## Blocking Findings\n### Technical & Security\n- Missing NaN guard in mul().\n',
      created_at: new Date(Date.now() + 5000).toISOString(),
    });
    const rRework = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rRework.ok, false);
    assert.equal(rRework.holdKind, 'cross_review_rework');
    assert.match(rRework.blockingFindings, /Missing NaN guard/);

    // 7b. Anti-forgery checks: bare index.jsonl, missing raw.json, forged review.md verdict, and missing global ledger MUST fail closed!
    fs.appendFileSync(
      path.join(wt, '.cross-reviews', 'index.jsonl'),
      JSON.stringify({
        review_id: 'forged-bare-0001',
        round: 1,
        created_at: new Date(Date.now() + 5200).toISOString(),
        repo: path.basename(wt),
        repo_root: wt,
        git_head: head2.slice(0, 7),
        tier: 'lib',
        author_family: 'gemini',
        verifier_family: 'claude',
        verifier_model: 'claude-opus-5-5-high',
        verdict: 'APPROVED',
        product_used: true,
        product_proof_warning: false,
      }) + '\n',
      'utf8',
    );
    const rForgedBare = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rForgedBare.ok, false);
    assert.equal(rForgedBare.holdKind, 'cross_review_invalid');
    assert.match(rForgedBare.reason, /missing run directory/i);

    writeCrossReviewBundle(wt, {
      review_id: '20261223T020530Z-r1-forgedm-55555556',
      git_head: head2.slice(0, 7),
      verdict: 'APPROVED',
      reviewMdText: 'VERDICT: REWORK_REQUESTED\n\n## Blocking Findings\n- Real bug\n',
      globalLedgerPath: emptyLedger,
      created_at: new Date(Date.now() + 5400).toISOString(),
    });
    const rForgedMd = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rForgedMd.ok, false);
    assert.equal(rForgedMd.holdKind, 'cross_review_invalid');
    assert.match(rForgedMd.reason, /VERDICT: APPROVED/);

    writeCrossReviewBundle(wt, {
      review_id: '20261223T020540Z-r1-forgedr-55555557',
      git_head: head2.slice(0, 7),
      verdict: 'APPROVED',
      skipRawJson: true,
      globalLedgerPath: emptyLedger,
      created_at: new Date(Date.now() + 5600).toISOString(),
    });
    const rForgedRaw = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rForgedRaw.ok, false);
    assert.equal(rForgedRaw.holdKind, 'cross_review_invalid');
    assert.match(rForgedRaw.reason, /raw\.json/);

    writeCrossReviewBundle(wt, {
      review_id: '20261223T020550Z-r1-forgedg-55555558',
      git_head: head2.slice(0, 7),
      verdict: 'APPROVED',
      skipGlobalLedger: true,
      globalLedgerPath: emptyLedger,
      created_at: new Date(Date.now() + 5800).toISOString(),
    });
    const rForgedGlobal = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rForgedGlobal.ok, false);
    assert.equal(rForgedGlobal.holdKind, 'cross_review_invalid');
    assert.match(rForgedGlobal.reason, /global cross-review ledger/i);

    // 8. Clean post-commit APPROVED for head2 -> PASSES!
    writeCrossReviewBundle(wt, {
      review_id: '20261223T020600Z-r2-approve-66666666',
      round: 2,
      parent_review_id: '20261223T020500Z-r1-rework0-55555555',
      git_head: head2.slice(0, 7),
      verdict: 'APPROVED',
      globalLedgerPath: emptyLedger,
      created_at: new Date(Date.now() + 6000).toISOString(),
    });
    const rPass = inspectWorktreeCrossReview(wt, {
      headCommit: head2,
      baseCommit,
      authorFamily: 'gemini',
      launchedAt,
      globalLedgerPath: emptyLedger,
    });
    assert.equal(rPass.ok, true, rPass.reason);
    assert.equal(rPass.matchedVia, 'head_commit');
    assert.equal(rPass.round, 2);

    // 9. Omitted payload in pre-commit diff.patch -> normalizeUnifiedDiffForComparison fails closed
    const omitted = normalizeUnifiedDiffForComparison(
      'diff --git a/big.bin b/big.bin\n--- /dev/null\n+++ b/big.bin\n# [omitted from diff.patch: > 256 KB]\n',
    );
    assert.equal(omitted.ok, false);
  });
});

test('flushWorktreeForProposal, flushWorktreeForProposalAsync auto-run, bounded rework dispatch, auto-merge, and adoptProposal gates', async () => {
  const tmp = makeTempDir('spec-cr-e2e-');
  const repoDir = initTempGitRepo(tmp);
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  const emptyLedger = path.join(tmp, 'global-ledger.jsonl');
  seedProposalInState(statePath, repoDir);

  const launch = await launchSpeculativeBuild('spec_cr_1', {
    statePath,
    userConfigPath,
    dispatchConversation: false,
  });
  assert.equal(launch.ok, true);
  fs.appendFileSync(path.join(launch.worktreePath, 'math.mjs'), 'export function sub(a, b) { return a - b; }\n');

  // 1. Sync flushWorktreeForProposal with requireCrossReview=true holds branch (never marks ready_branch, never flushes!)
  const syncHeld = flushWorktreeForProposal('spec_cr_1', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
  });
  assert.equal(syncHeld.ok, false);
  assert.equal(syncHeld.outcome, 'needs_attention');
  assert.equal(syncHeld.proposal.build.holdKind, 'cross_review_required');
  assert.equal(fs.existsSync(launch.worktreePath), true);

  // 2. Async flushWorktreeForProposalAsync auto-runs crossReviewImpl; REWORK_REQUESTED triggers 1 bounded auto-rework round
  const dispatchedReworks = [];
  const mockFetch = async (_url, init) => {
    dispatchedReworks.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ conversation: { id: 'conv-rework-1' } });
      },
    };
  };
  const crCalls = [];
  const reworkRes = await flushWorktreeForProposalAsync('spec_cr_1', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:59999',
      ANTIGRAVITY_CSRF_TOKEN: 'tok-test',
    },
    fetchImpl: mockFetch,
    crossReviewImpl: async (ctx) => {
      crCalls.push(ctx);
      writeCrossReviewBundle(ctx.worktreePath, {
        review_id: '20261223T021000Z-r1-rework-aaaaaaaa',
        verdict: 'REWORK_REQUESTED',
        reviewMdText:
          'VERDICT: REWORK_REQUESTED\n\n## Live Product Verification\n- Ran tests\n\n## Blocking Findings\n### Technical & Security\n- Add test for sub().\n',
        usage: { input_tokens: 1500, output_tokens: 500 },
      });
      return { exitCode: 0 };
    },
  });
  assert.equal(reworkRes.outcome, 'rework_dispatched');
  assert.equal(reworkRes.reworkRound, 1);
  assert.equal(crCalls.length, 1);
  assert.equal(crCalls[0].authorFamily, 'gemini');
  assert.equal(crCalls[0].baseCommit, launch.baseCommit);
  assert.equal(dispatchedReworks.length, 1);
  assert.match(dispatchedReworks[0].prompt[0].text, /Add test for sub\(\)/);
  assert.equal(reworkRes.proposal.build.crossReviewTokensUsed, 2000);

  // 3. Second REWORK_REQUESTED exceeds maxAutoReworkRounds (1) -> stops auto-reworking, preserves worktree as needs_attention
  const heldAfterMaxRework = await flushWorktreeForProposalAsync('spec_cr_1', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:59999',
      ANTIGRAVITY_CSRF_TOKEN: 'tok-test',
    },
    fetchImpl: mockFetch,
    crossReviewImpl: async (ctx) => {
      assert.equal(ctx.parentReviewId, '20261223T021000Z-r1-rework-aaaaaaaa');
      writeCrossReviewBundle(ctx.worktreePath, {
        review_id: '20261223T021100Z-r2-rework-bbbbbbbb',
        round: 2,
        parent_review_id: ctx.parentReviewId,
        verdict: 'REWORK_REQUESTED',
        created_at: new Date(Date.now() + 2000).toISOString(),
      });
      return { exitCode: 0 };
    },
  });
  assert.equal(heldAfterMaxRework.outcome, 'needs_attention');
  assert.equal(heldAfterMaxRework.proposal.build.holdKind, 'cross_review_rework');
  assert.equal(dispatchedReworks.length, 1, 'must not auto-dispatch past maxAutoReworkRounds');
  assert.equal(fs.existsSync(launch.worktreePath), true);

  // 4. Enable Stage-2 auto-merge and approve via cross-review -> auto-merges cleanly into main!
  updateSpeculativeAutoship({ autoBuildMaxSize: 'XS', autoMergeMaxSize: 'XS' }, { statePath, userConfigPath });
  const approvedAutoMerge = await flushWorktreeForProposalAsync('spec_cr_1', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
    crossReviewImpl: async (ctx) => {
      writeCrossReviewBundle(ctx.worktreePath, {
        review_id: '20261223T021200Z-r3-approv-cccccccc',
        round: 3,
        parent_review_id: ctx.parentReviewId,
        verdict: 'APPROVED',
        globalLedgerPath: emptyLedger,
        created_at: new Date(Date.now() + 4000).toISOString(),
      });
      return { exitCode: 0 };
    },
  });
  assert.equal(approvedAutoMerge.ok, true);
  assert.equal(approvedAutoMerge.outcome, 'auto_merged');
  assert.equal(approvedAutoMerge.proposal.build.crossReview.verdict, 'APPROVED');
  assert.equal(approvedAutoMerge.proposal.build.crossReview.reviewId, '20261223T021200Z-r3-approv-cccccccc');
});

test('evaluateAutoMergeEligibility rejects missing, REWORK_REQUESTED, proof-missing, and same-family cross-reviews', () => {
  const prop = {
    id: 'spec_am_1',
    ideaSize: 'XS',
    decision: { pAdopt: 0.94, lane: 'auto_build', reviewTax: 0.3 },
    gate: { effectivePAdopt: 0.92 },
  };
  const baseVer = {
    ok: true,
    diffLines: 15,
    testsRan: 1,
    testExitCode: 0,
    mergeReadiness: { clean: true, mergeable: true, baseBranch: 'main' },
  };
  const ctx = { mode: 'auto-budget', autoshipConfig: { autoBuildMaxSize: 'S', autoMergeMaxSize: 'XS' } };

  const missing = evaluateAutoMergeEligibility(prop, baseVer, ctx);
  assert.equal(missing.eligible, false);
  assert.match(missing.reason, /cross-model review/i);

  const rework = evaluateAutoMergeEligibility(
    prop,
    { ...baseVer, crossReview: { ok: false, verdict: 'REWORK_REQUESTED', reason: 'Fix bugs' } },
    ctx,
  );
  assert.equal(rework.eligible, false);

  const proofMissing = evaluateAutoMergeEligibility(
    prop,
    { ...baseVer, crossReview: { ok: true, verdict: 'APPROVED', productProofWarning: true } },
    ctx,
  );
  assert.equal(proofMissing.eligible, false);

  const sameFamily = evaluateAutoMergeEligibility(
    prop,
    { ...baseVer, crossReview: { ok: true, verdict: 'APPROVED', sameFamilyViolation: true } },
    ctx,
  );
  assert.equal(sameFamily.eligible, false);

  const approved = evaluateAutoMergeEligibility(
    prop,
    { ...baseVer, crossReview: { ok: true, verdict: 'APPROVED', productProofWarning: false, sameFamilyViolation: false } },
    ctx,
  );
  assert.equal(approved.eligible, true);
});

test('adoptProposal, HTTP /api/proposals/:id/review & /adopt, CLI review, and UI markup enforce mandatory cross-model review', async () => {
  const tmp = makeTempDir('spec-cr-http-');
  const repoDir = initTempGitRepo(tmp);
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  const emptyLedger = path.join(tmp, 'global-ledger.jsonl');
  seedProposalInState(statePath, repoDir);

  const launch = await launchSpeculativeBuild('spec_cr_1', {
    statePath,
    userConfigPath,
    dispatchConversation: false,
  });
  fs.appendFileSync(path.join(launch.worktreePath, 'math.mjs'), 'export function sub(a, b) { return a - b; }\n');

  // Simulate a legacy pre-upgrade ready_branch with NO cross-review
  const preLegacy = flushWorktreeForProposal('spec_cr_1', {
    statePath,
    userConfigPath,
    requireCrossReview: false,
    testCommand: 'node --test math.test.mjs',
  });
  assert.equal(preLegacy.outcome, 'ready_branch');

  // Direct adoptProposal with cross-review enforced MUST block and demote to needs_attention
  const blockedAdopt = adoptProposal('spec_cr_1', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
  });
  assert.equal(blockedAdopt.ok, false);
  assert.equal(blockedAdopt.code, 'CROSS_REVIEW_REQUIRED');
  assert.equal(blockedAdopt.proposal.status, 'building');
  assert.equal(blockedAdopt.proposal.build.holdKind, 'cross_review_required');

  // HTTP server: POST /api/proposals/:id/review rejects invalid tier, then approves and allows /adopt!
  let reviewRuns = 0;
  const { server, csrfToken } = createSpeculativeServer({
    statePath,
    userConfigPath,
    ambient: false,
    buildPoll: false,
    reconcileOnStartup: false,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    crossReviewImpl: async (ctx) => {
      reviewRuns += 1;
      writeCrossReviewBundle(ctx.worktreePath, {
        review_id: `20261223T022000Z-r${reviewRuns}-httpok0-dddddddd`,
        round: reviewRuns,
        verdict: 'APPROVED',
        globalLedgerPath: emptyLedger,
        created_at: new Date(Date.now() + reviewRuns * 1000).toISOString(),
      });
      return { exitCode: 0 };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    'Content-Type': 'application/json',
    'x-speculative-csrf': csrfToken,
    Origin: baseUrl,
  };

  try {
    // UI HTML contract check
    const htmlRes = await fetch(baseUrl);
    const html = await htmlRes.text();
    assert.match(html, /id="gate-merge-cross-review"/);
    assert.match(html, /data-action': 'run-cross-review'/);
    assert.match(html, /data-action': 'fix-cross-review'/);
    assert.match(html, /Running cross-model review/);
    assert.match(html, /data-cross-review-summary/);

    // Invalid tier -> 400
    const badTierRes = await fetch(`${baseUrl}/api/proposals/spec_cr_1/review`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tier: 'bogus' }),
    });
    assert.equal(badTierRes.status, 400);

    // Valid POST /review -> runs cross-review + promotes to ready_branch
    const revRes = await fetch(`${baseUrl}/api/proposals/spec_cr_1/review`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tier: 'quick' }),
    });
    assert.equal(revRes.status, 200);
    const revJson = await revRes.json();
    assert.equal(revJson.ok, true);
    assert.equal(revJson.outcome, 'ready_branch');
    assert.equal(revJson.crossReview.verdict, 'APPROVED');

    // Now POST /adopt succeeds and merges into main!
    const adoptRes = await fetch(`${baseUrl}/api/proposals/spec_cr_1/adopt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(adoptRes.status, 200);
    const adoptJson = await adoptRes.json();
    assert.equal(adoptJson.ok, true);
    assert.equal(adoptJson.merged, true);
    assert.equal(adoptJson.proposal.build.crossReview.verdict, 'APPROVED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // CLI `review` + `status` check on a fresh proposal
  seedProposalInState(statePath, repoDir, { id: 'spec_cr_cli', slug: 'cli-cr-test' });
  const launchCli = await launchSpeculativeBuild('spec_cr_cli', {
    statePath,
    userConfigPath,
    dispatchConversation: false,
  });
  fs.appendFileSync(path.join(launchCli.worktreePath, 'math.mjs'), 'export function div(a, b) { return a / b; }\n');

  let cliOut = '';
  const rc = await runCli(
    ['review', 'spec_cr_cli', '--json', '--state', statePath, '--config', userConfigPath],
    {
      notify: false,
      requireCrossReview: true,
      globalLedgerPath: emptyLedger,
      stdout: (s) => {
        cliOut += s;
      },
      crossReviewImpl: async (ctx) => {
        writeCrossReviewBundle(ctx.worktreePath, {
          review_id: '20261223T023000Z-r1-cliok00-eeeeeeee',
          verdict: 'APPROVED',
          globalLedgerPath: emptyLedger,
        });
        return { exitCode: 0 };
      },
    },
  );
  assert.equal(rc, 0, cliOut);
  const parsedCli = JSON.parse(cliOut);
  assert.equal(parsedCli.ok, true);
  assert.equal(parsedCli.crossReview.verdict, 'APPROVED');

  let statusOut = '';
  const statusRc = await runCli(['status', '--state', statePath, '--config', userConfigPath], {
    notify: false,
    stdout: (s) => {
      statusOut += s;
    },
  });
  assert.equal(statusRc, 0);
  assert.match(statusOut, /Cross-review: APPROVED \(gemini -> claude-opus-5-5-medium/);
});

test('pollActiveBuildsAndDrain preserves collected remote fleet worktree when cross-review holds for rework', async () => {
  const tmp = makeTempDir('spec-cr-fleet-');
  const repoDir = initTempGitRepo(tmp);
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  const emptyLedger = path.join(tmp, 'global-ledger.jsonl');
  seedProposalInState(statePath, repoDir, { id: 'spec_cr_fleet', slug: 'fleet-cr-hold' });

  const launch = await launchSpeculativeBuild('spec_cr_fleet', {
    statePath,
    userConfigPath,
    dispatchConversation: false,
  });
  const wt = launch.worktreePath;
  // Simulate remote fleet branch already fetched/collected with a commit
  fs.appendFileSync(path.join(wt, 'math.mjs'), 'export function neg(a) { return -a; }\n');
  execFileSync('git', ['-C', wt, 'add', 'math.mjs'], { stdio: 'pipe' });
  execFileSync('git', ['-C', wt, 'commit', '-m', 'fleet change'], { stdio: 'pipe' });
  const fleetTip = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repoDir, 'branch', '-f', 'fleet/spec-import-job-cr-1', fleetTip], { stdio: 'pipe' });
  // Reset worktree back to baseCommit so collectFleetBuildIntoWorktree imports fleet/spec-import-job-cr-1 cleanly
  execFileSync('git', ['-C', wt, 'reset', '--hard', launch.baseCommit], { stdio: 'pipe' });

  // Mark proposal as an in-flight fleet build
  const curState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  curState.proposals[0].build = {
    ...curState.proposals[0].build,
    executor: 'fleet',
    fleetJobId: 'job-cr-1',
    fleetWorker: 'linux-worker-1',
    fleetBranch: 'fleet/job-cr-1',
  };
  writeState(curState, statePath);

  const pollRes = await pollActiveBuildsAndDrain({
    statePath,
    userConfigPath,
    minAgeMs: 0,
    drain: false,
    promoteDeferred: false,
    requireCrossReview: true,
    autoRework: false,
    globalLedgerPath: emptyLedger,
    existsSyncImpl: () => true,
    fleetExecImpl: async (_bin, args) => {
      if (args[0] === 'status') {
        return {
          stdout: JSON.stringify({ job_id: 'job-cr-1', status: 'done', head_sha: fleetTip }),
          stderr: '',
        };
      }
      if (args[0] === 'collect') {
        return { stdout: JSON.stringify({ has_commits: true, head_sha: fleetTip }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
    crossReviewImpl: async (ctx) => {
      writeCrossReviewBundle(ctx.worktreePath, {
        review_id: '20261223T024000Z-r1-fleetbk-ffffffff',
        verdict: 'REWORK_REQUESTED',
        reviewMdText:
          'VERDICT: REWORK_REQUESTED\n\n## Live Product Verification\n- Ran tests\n\n## Blocking Findings\n### Technical & Security\n- Handle -0 edge case in neg().\n',
      });
      return { exitCode: 0 };
    },
  });

  assert.equal(pollRes.ok, true);
  const updated = pollRes.state.proposals.find((p) => p.id === 'spec_cr_fleet');
  assert.equal(updated.status, 'building', 'fleet worktree held for cross-review must NOT be flushed red');
  assert.equal(updated.build.holdKind, 'cross_review_rework');
  assert.equal(fs.existsSync(wt), true, 'collected fleet worktree must be preserved for rework');
});

test('runCrossReviewForProposal preserves Verify anyway cap override across cross_review holds on unchanged commit, and fails closed on new edits', async () => {
  const tmp = makeTempDir('spec-cr-cap-override-');
  const repoDir = initTempGitRepo(tmp);
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  const emptyLedger = path.join(tmp, 'global-ledger.jsonl');
  seedProposalInState(statePath, repoDir, {
    id: 'spec_cr_cap',
    slug: 'cap-override-cr',
    ideaSize: 'XS',
    files: ['NOTES.md'],
  });

  const launch = await launchSpeculativeBuild('spec_cr_cap', {
    statePath,
    userConfigPath,
    dispatchConversation: false,
  });
  const wt = launch.worktreePath;
  // Exceed XS diff cap (150 lines) with 180 lines in NOTES.md
  const bigNotes = Array.from({ length: 180 }, (_, i) => `Spec note line ${i}`).join('\n') + '\n';
  fs.writeFileSync(path.join(wt, 'NOTES.md'), bigNotes);

  // 1. Standard verify holds as diff_cap (does not run cross-review yet)
  const heldDiffCap = await flushWorktreeForProposalAsync('spec_cr_cap', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
  });
  assert.equal(heldDiffCap.ok, false);
  assert.equal(heldDiffCap.outcome, 'needs_attention');
  assert.equal(heldDiffCap.proposal.build.holdKind, 'diff_cap');
  assert.equal(heldDiffCap.proposal.build.acceptedCapOverride, null);

  // 2. User clicks Verify anyway (ignoreDiffCap: true), but cross-review transiently blocks
  const heldCrBlocked = await flushWorktreeForProposalAsync('spec_cr_cap', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    ignoreDiffCap: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
    crossReviewImpl: async () => {
      throw new Error('verifier temporarily unavailable');
    },
  });
  assert.equal(heldCrBlocked.ok, false);
  assert.equal(heldCrBlocked.outcome, 'needs_attention');
  assert.equal(heldCrBlocked.proposal.build.holdKind, 'cross_review_blocked');
  const expectedHead = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.deepEqual(heldCrBlocked.proposal.build.acceptedCapOverride, {
    commit: expectedHead,
    ignoreAstRiskCap: false,
    ignoreDiffCap: true,
  });

  // 3. Safety check: if uncommitted edits land in the worktree, Run review must fail closed back to diff_cap
  fs.appendFileSync(path.join(wt, 'NOTES.md'), 'Extra unreviewed line\n');
  let crCalledOnDirty = false;
  const dirtyRetry = await runCrossReviewForProposal('spec_cr_cap', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
    crossReviewImpl: async () => {
      crCalledOnDirty = true;
      return { exitCode: 0 };
    },
  });
  assert.equal(crCalledOnDirty, false, 'dirty worktree must not bypass diff cap on Run review');
  assert.equal(dirtyRetry.outcome, 'needs_attention');
  assert.equal(dirtyRetry.proposal.build.holdKind, 'diff_cap');
  assert.equal(dirtyRetry.proposal.build.acceptedCapOverride, null);

  // Revert dirty edit and re-establish cross_review_blocked via Verify anyway
  execFileSync('git', ['-C', wt, 'checkout', '--', 'NOTES.md'], { stdio: 'pipe' });
  const heldCrAgain = await flushWorktreeForProposalAsync('spec_cr_cap', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    ignoreDiffCap: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
    crossReviewImpl: async () => {
      throw new Error('transient error');
    },
  });
  assert.equal(heldCrAgain.proposal.build.holdKind, 'cross_review_blocked');
  assert.equal(heldCrAgain.proposal.build.acceptedCapOverride?.commit, expectedHead);

  // 4. User clicks Run review on the exact unchanged commit -> must reuse acceptedCapOverride and reach ready_branch!
  let crCalls = 0;
  const approvedRetry = await runCrossReviewForProposal('spec_cr_cap', {
    statePath,
    userConfigPath,
    requireCrossReview: true,
    globalLedgerPath: emptyLedger,
    testCommand: 'node --test math.test.mjs',
    crossReviewImpl: async (ctx) => {
      crCalls += 1;
      writeCrossReviewBundle(ctx.worktreePath, {
        review_id: '20261223T025000Z-r1-capok00-11223344',
        verdict: 'APPROVED',
        globalLedgerPath: emptyLedger,
      });
      return { exitCode: 0 };
    },
  });
  assert.equal(crCalls, 1, 'Run review must reach cross-review without bouncing back to diff_cap');
  assert.equal(approvedRetry.ok, true, approvedRetry.verification?.reason || approvedRetry.error);
  assert.equal(approvedRetry.outcome, 'ready_branch');
  assert.equal(approvedRetry.proposal.build.crossReview.verdict, 'APPROVED');
  assert.ok(approvedRetry.proposal.build.acceptedMaxDiffLines >= 180);
});

test('Regression: Pre-Opus same-family critic and blind --same-family runs are ignored by cross-review gate and audit-state', async () => {
  const { readWorktreeAuditStatus, evaluateAuditGate } = await import('../scripts/audit-state.mjs');
  const tmpDir = makeTempDir();
  const wt = path.join(tmpDir, 'wt-preopus');
  const ledger = path.join(tmpDir, 'global-ledger.jsonl');
  fs.mkdirSync(wt, { recursive: true });
  execFileSync('git', ['init', '-q', wt]);
  fs.writeFileSync(path.join(wt, 'a.mjs'), 'export const a = 1;\n');
  execFileSync('git', ['-C', wt, 'add', '.']);
  execFileSync('git', ['-C', wt, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  const head = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const writeManifest = (row) => {
    const runDir = path.join(wt, '.cross-reviews', 'runs', row.review_id);
    fs.mkdirSync(runDir, { recursive: true });
    const full = {
      repo_root: wt,
      git_head: head,
      run_dir: runDir,
      review_md: path.join(runDir, 'review.md'),
      ...row,
    };
    fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify(full, null, 2));
    fs.writeFileSync(full.review_md, `VERDICT: ${full.verdict}\n\n## Live Product Verification\n- checked\n`);
    fs.appendFileSync(path.join(wt, '.cross-reviews', 'index.jsonl'), JSON.stringify(full) + '\n');
    fs.appendFileSync(ledger, JSON.stringify(full) + '\n');
  };

  // 1. Worktree with ONLY a same-family Pre-Opus critic run -> missing (cross_review_required), NOT approved and NOT same_family_violation
  writeManifest({
    review_id: '20261225T100000Z-r1-critic-11111111',
    created_at: '2026-12-25T10:00:00Z',
    tier: 'critic',
    same_family: true,
    pre_opus_critic: true,
    author_family: 'gemini',
    verifier_family: 'gemini',
    verifier_model: 'gemini-4-neon-high',
    verdict: 'READY_FOR_OPUS',
    product_used: true,
  });
  const onlyCritic = inspectWorktreeCrossReview(wt, {
    expectedAuthorFamily: 'gemini',
    headCommit: head,
    globalLedgerPath: ledger,
  });
  assert.equal(onlyCritic.ok, false);
  assert.equal(onlyCritic.status, 'missing');
  assert.equal(onlyCritic.holdKind, 'cross_review_required');
  assert.equal(readWorktreeAuditStatus(wt, { expectedCommit: head }).available, false);

  // 2. Opposite-family REWORK_REQUESTED followed by a newer Pre-Opus critic READY_FOR_OPUS MUST NOT clear the rework block!
  writeManifest({
    review_id: '20261225T100500Z-r1-opus-22222222',
    created_at: '2026-12-25T10:05:00Z',
    tier: 'cli',
    author_family: 'gemini',
    verifier_family: 'claude',
    verifier_model: 'claude-opus-5-5-high',
    verdict: 'REWORK_REQUESTED',
    product_used: true,
  });
  writeManifest({
    review_id: '20261225T101000Z-r2-critic-33333333',
    created_at: '2026-12-25T10:10:00Z',
    tier: 'critic',
    same_family: true,
    pre_opus_critic: true,
    author_family: 'gemini',
    verifier_family: 'gemini',
    verifier_model: 'gemini-4-neon-high',
    verdict: 'READY_FOR_OPUS',
    product_used: true,
  });
  const auditAfterRework = readWorktreeAuditStatus(wt, { expectedCommit: head });
  assert.equal(auditAfterRework.status, 'rework_requested');
  assert.equal(auditAfterRework.verdict, 'REWORK_REQUESTED');
  const gateAfterRework = evaluateAuditGate({ ideaSize: 'S' }, auditAfterRework, {});
  assert.equal(gateAfterRework.gateStatus, 'failed');

  // 3. Opposite-family APPROVED followed by a newer blind --same-family run MUST NOT mask APPROVED or raise same_family_violation!
  writeCrossReviewBundle(wt, {
    review_id: '20261225T101500Z-r2-opus-44444444',
    created_at: '2026-12-25T10:15:00Z',
    git_head: head,
    tier: 'recheck',
    author_family: 'gemini',
    verifier_family: 'claude',
    verifier_model: 'claude-opus-5-5-medium',
    verdict: 'APPROVED',
    globalLedgerPath: ledger,
  });
  writeManifest({
    review_id: '20261225T102000Z-r1-blind-55555555',
    created_at: '2026-12-25T10:20:00Z',
    tier: 'blind',
    same_family: true,
    pre_opus_critic: true,
    author_family: 'gemini',
    verifier_family: 'gemini',
    verifier_model: 'gemini-4-neon-high',
    verdict: 'READY_FOR_OPUS',
    product_used: true,
  });
  const crAfterApproved = inspectWorktreeCrossReview(wt, {
    expectedAuthorFamily: 'gemini',
    headCommit: head,
    globalLedgerPath: ledger,
  });
  assert.equal(crAfterApproved.ok, true, crAfterApproved.reason);
  assert.equal(crAfterApproved.verdict, 'APPROVED');
  const auditAfterApproved = readWorktreeAuditStatus(wt, { expectedCommit: head });
  assert.equal(auditAfterApproved.status, 'approved');
  assert.equal(auditAfterApproved.verdict, 'APPROVED');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Probe 2A & 2C regression: inspectWorktreeCrossReview and readWorktreeAuditStatus isolate concurrent worktrees even under shared symlink or read-only info/exclude durable storage', async () => {
  const { readWorktreeAuditStatus } = await import('../scripts/audit-state.mjs');
  const { resolveDurableReviewsRoot } = await import(
    '../../../.skills/adversarial-subagent-challenger/scripts/cross-review.mjs'
  );
  const tmpDir = makeTempDir('spec-cr-multiwt-');
  let roExcludePath = '';
  try {
    const repoDir = initTempGitRepo(tmpDir);
    const sharedLedger = path.join(tmpDir, 'shared-global-ledger.jsonl');
    const wtA = path.join(tmpDir, 'wt-A');
    const wtB = path.join(tmpDir, 'wt-B');
    const wtRo = path.join(tmpDir, 'wt-readonly');
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '-b', 'spec/wt-a', wtA], { stdio: 'pipe' });
    execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '-b', 'spec/wt-b', wtB], { stdio: 'pipe' });

    fs.appendFileSync(path.join(wtA, 'math.mjs'), 'export function doubleA(x) { return x * 2; }\n');
    execFileSync('git', ['-C', wtA, 'add', 'math.mjs'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtA, 'commit', '-qm', 'feat A'], { stdio: 'pipe' });
    const headA = execFileSync('git', ['-C', wtA, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    fs.appendFileSync(path.join(wtB, 'math.mjs'), 'export function tripleB(x) { return x * 3; }\n');
    execFileSync('git', ['-C', wtB, 'add', 'math.mjs'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtB, 'commit', '-qm', 'feat B'], { stdio: 'pipe' });
    const headB = execFileSync('git', ['-C', wtB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // 1. Simulate legacy shared `<gitCommonDir>/cross-reviews` symlinked into BOTH wtA and wtB (Probe 2A)
    const legacySharedPool = path.join(repoDir, '.git', 'cross-reviews');
    fs.mkdirSync(path.join(legacySharedPool, 'runs'), { recursive: true });
    fs.symlinkSync(legacySharedPool, path.join(wtA, '.cross-reviews'), 'dir');
    fs.symlinkSync(legacySharedPool, path.join(wtB, '.cross-reviews'), 'dir');

    // wtA gets APPROVED first
    writeCrossReviewBundle(wtA, {
      review_id: '20261229T100000Z-r1-wtaok00-11111111',
      git_head: headA,
      verdict: 'APPROVED',
      created_at: '2026-12-29T10:00:00Z',
      globalLedgerPath: sharedLedger,
    });
    const beforeB = inspectWorktreeCrossReview(wtA, {
      headCommit: headA,
      authorFamily: 'gemini',
      globalLedgerPath: sharedLedger,
    });
    assert.equal(beforeB.ok, true, beforeB.reason);
    assert.equal(beforeB.status, 'approved');

    // wtB subsequently writes a newer REWORK_REQUESTED into the SAME shared index.jsonl & runs/
    writeCrossReviewBundle(wtB, {
      review_id: '20261229T100500Z-r1-wtbrwk0-22222222',
      git_head: headB,
      verdict: 'REWORK_REQUESTED',
      reviewMdText:
        'VERDICT: REWORK_REQUESTED\n\n## Live Product Verification\n- tested\n\n## Blocking Findings\n- Bug in tripleB.\n',
      created_at: '2026-12-29T10:05:00Z',
      globalLedgerPath: sharedLedger,
    });

    // wtA MUST remain APPROVED (zero cross-worktree contamination!), while wtB is REWORK_REQUESTED
    const afterBRework = inspectWorktreeCrossReview(wtA, {
      headCommit: headA,
      authorFamily: 'gemini',
      globalLedgerPath: sharedLedger,
    });
    assert.equal(afterBRework.ok, true, afterBRework.reason);
    assert.equal(afterBRework.status, 'approved');
    assert.equal(afterBRework.reviewId, '20261229T100000Z-r1-wtaok00-11111111');
    assert.equal(readWorktreeAuditStatus(wtA, { expectedCommit: headA }).status, 'approved');

    const inspectB = inspectWorktreeCrossReview(wtB, {
      headCommit: headB,
      authorFamily: 'gemini',
      globalLedgerPath: sharedLedger,
    });
    assert.equal(inspectB.ok, false);
    assert.equal(inspectB.status, 'rework_requested');
    assert.equal(inspectB.reviewId, '20261229T100500Z-r1-wtbrwk0-22222222');

    // Even if someone appends a forged shared index row omitting repo_root, manifest.repo_root mismatch blocks contamination
    fs.appendFileSync(
      path.join(legacySharedPool, 'index.jsonl'),
      JSON.stringify({
        review_id: '20261229T100500Z-r1-wtbrwk0-22222222',
        created_at: '2026-12-29T10:06:00Z',
        git_head: headB,
        tier: 'lib',
        author_family: 'gemini',
        verifier_family: 'claude',
        verifier_model: 'claude-opus-5-5-medium',
        verdict: 'REWORK_REQUESTED',
      }) + '\n',
      'utf8',
    );
    const afterForgedNoRepoRoot = inspectWorktreeCrossReview(wtA, {
      headCommit: headA,
      authorFamily: 'gemini',
      globalLedgerPath: sharedLedger,
    });
    assert.equal(afterForgedNoRepoRoot.ok, true);
    assert.equal(afterForgedNoRepoRoot.reviewId, '20261229T100000Z-r1-wtaok00-11111111');

    // 2. Read-only `.git/info/exclude` linked worktree (no `<wtRo>/.cross-reviews` symlink on disk) still passes inspectWorktreeCrossReview
    const repoRo = initTempGitRepo(path.join(tmpDir, 'ro-parent'));
    execFileSync('git', ['-C', repoRo, 'worktree', 'add', '-q', '-b', 'spec/wt-ro', wtRo], { stdio: 'pipe' });
    fs.appendFileSync(path.join(wtRo, 'math.mjs'), 'export function quad(x) { return x * 4; }\n');
    execFileSync('git', ['-C', wtRo, 'add', 'math.mjs'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtRo, 'commit', '-qm', 'feat ro'], { stdio: 'pipe' });
    const headRo = execFileSync('git', ['-C', wtRo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    roExcludePath = path.join(repoRo, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(roExcludePath), { recursive: true });
    fs.writeFileSync(roExcludePath, '# read-only exclude\n', 'utf8');
    fs.chmodSync(roExcludePath, 0o444);

    const roStorage = resolveDurableReviewsRoot(wtRo, { createSymlink: true });
    assert.equal(fs.existsSync(path.join(wtRo, '.cross-reviews')), false);
    const roReviewId = '20261229T101000Z-r1-wtrook0-33333333';
    const roRunDir = path.join(roStorage.reviewsRoot, 'runs', roReviewId);
    fs.mkdirSync(path.join(roRunDir, 'evidence'), { recursive: true });
    const roReviewMd =
      'VERDICT: APPROVED\n\n## Live Product Verification\n- Ran node --test (exit=0)\n\n## Blocking Findings\n- None.\n';
    fs.writeFileSync(path.join(roRunDir, 'review.md'), roReviewMd, 'utf8');
    fs.writeFileSync(
      path.join(roRunDir, 'raw.json'),
      JSON.stringify({ exit_code: 0, envelope: { conversation_id: 'c-ro', response: roReviewMd } }),
      'utf8',
    );
    const roManifest = {
      review_id: roReviewId,
      root_review_id: roReviewId,
      round: 1,
      created_at: '2026-12-29T10:10:00Z',
      repo: path.basename(wtRo),
      repo_root: wtRo,
      git_head: headRo,
      tier: 'lib',
      diff_metrics: { files: 1, lines: 2, changed_files: ['math.mjs'] },
      author_family: 'gemini',
      verifier_family: 'claude',
      verifier_model: 'claude-opus-5-5-medium',
      verdict: 'APPROVED',
      product_used: true,
      product_proof_warning: false,
      evidence_count: 1,
      run_dir: roRunDir,
      review_md: path.join(roRunDir, 'review.md'),
    };
    fs.writeFileSync(path.join(roRunDir, 'manifest.json'), JSON.stringify(roManifest, null, 2), 'utf8');
    fs.appendFileSync(path.join(roStorage.reviewsRoot, 'index.jsonl'), JSON.stringify(roManifest) + '\n', 'utf8');
    fs.appendFileSync(sharedLedger, JSON.stringify(roManifest) + '\n', 'utf8');

    const inspectRo = inspectWorktreeCrossReview(wtRo, {
      headCommit: headRo,
      authorFamily: 'gemini',
      globalLedgerPath: sharedLedger,
    });
    assert.equal(inspectRo.ok, true, inspectRo.reason);
    assert.equal(inspectRo.status, 'approved');
    assert.equal(execFileSync('git', ['-C', wtRo, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
  } finally {
    if (roExcludePath) {
      try {
        fs.chmodSync(roExcludePath, 0o644);
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PROBE_A_LEGACY_DIR & PROBE_B_RO_AUDIT_STATE: legacy local .cross-reviews dir coexists with durable storage and readWorktreeAuditStatus enforces durable REWORK_REQUESTED & >20 shared-pool isolation', async () => {
  const { readWorktreeAuditStatus, evaluateAuditGate } = await import('../scripts/audit-state.mjs');
  const { resolveDurableReviewsRoot } = await import(
    '../../../.skills/adversarial-subagent-challenger/scripts/cross-review.mjs'
  );
  const tmpDir = makeTempDir('spec-cr-probes-ab-');
  let roExcludePath = '';
  try {
    const sharedLedger = path.join(tmpDir, 'probes-ab-ledger.jsonl');

    // --- PROBE_A_LEGACY_DIR ---
    // Linked worktree already has a real (non-symlink) `<wt>/.cross-reviews/` directory with an older run,
    // and `cross-review.mjs` writes a newer APPROVED run to `<gitCommonDir>/cross-reviews/worktrees/<wtKey>/`.
    const repoA = initTempGitRepo(path.join(tmpDir, 'repo-a'));
    const wtLegacy = path.join(tmpDir, 'wt-legacy-dir');
    execFileSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'spec/wt-legacy', wtLegacy], {
      stdio: 'pipe',
    });
    fs.appendFileSync(path.join(wtLegacy, 'math.mjs'), 'export function legacyFn(x) { return x + 10; }\n');
    execFileSync('git', ['-C', wtLegacy, 'add', 'math.mjs'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtLegacy, 'commit', '-qm', 'feat legacy'], { stdio: 'pipe' });
    const headLegacy = execFileSync('git', ['-C', wtLegacy, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // Seed pre-existing real `<wtLegacy>/.cross-reviews/` directory with an older REWORK_REQUESTED run
    const localLegacyDir = path.join(wtLegacy, '.cross-reviews');
    const oldRevId = '20261229T110000Z-r1-oldloc0-11111111';
    const oldRunDir = path.join(localLegacyDir, 'runs', oldRevId);
    fs.mkdirSync(path.join(oldRunDir, 'evidence'), { recursive: true });
    const oldMd =
      'VERDICT: REWORK_REQUESTED\n\n## Live Product Verification\n- tested\n\n## Blocking Findings\n- Old bug.\n';
    fs.writeFileSync(path.join(oldRunDir, 'review.md'), oldMd, 'utf8');
    const oldManifest = {
      review_id: oldRevId,
      root_review_id: oldRevId,
      round: 1,
      created_at: '2026-12-29T11:00:00Z',
      repo: path.basename(wtLegacy),
      repo_root: wtLegacy,
      git_head: headLegacy,
      tier: 'lib',
      author_family: 'gemini',
      verifier_family: 'claude',
      verifier_model: 'claude-opus-5-5-medium',
      verdict: 'REWORK_REQUESTED',
      product_used: true,
      evidence_count: 1,
      run_dir: oldRunDir,
      review_md: path.join(oldRunDir, 'review.md'),
    };
    fs.writeFileSync(path.join(oldRunDir, 'manifest.json'), JSON.stringify(oldManifest, null, 2), 'utf8');
    fs.appendFileSync(path.join(localLegacyDir, 'index.jsonl'), JSON.stringify(oldManifest) + '\n', 'utf8');
    fs.appendFileSync(sharedLedger, JSON.stringify(oldManifest) + '\n', 'utf8');

    // Now resolve durable root (as cross-review.mjs does) and write newer APPROVED run into durableWtDir
    const legacyStorage = resolveDurableReviewsRoot(wtLegacy, { createSymlink: true });
    assert.equal(legacyStorage.hasLegacyLocalDir, true);
    assert.equal(fs.lstatSync(localLegacyDir).isSymbolicLink(), false);

    const newRevId = '20261229T111000Z-r2-newdur0-22222222';
    const newRunDir = path.join(legacyStorage.reviewsRoot, 'runs', newRevId);
    fs.mkdirSync(path.join(newRunDir, 'evidence'), { recursive: true });
    const newMd =
      'VERDICT: APPROVED\n\n## Live Product Verification\n- Ran node --test (exit=0)\n\n## Blocking Findings\n- None.\n';
    fs.writeFileSync(path.join(newRunDir, 'review.md'), newMd, 'utf8');
    fs.writeFileSync(
      path.join(newRunDir, 'raw.json'),
      JSON.stringify({ exit_code: 0, envelope: { conversation_id: 'c-dur', response: newMd } }),
      'utf8',
    );
    const newManifest = {
      review_id: newRevId,
      root_review_id: oldRevId,
      parent_review_id: oldRevId,
      round: 2,
      created_at: '2026-12-29T11:10:00Z',
      repo: path.basename(wtLegacy),
      repo_root: wtLegacy,
      git_head: headLegacy,
      tier: 'recheck',
      diff_metrics: { files: 1, lines: 2, changed_files: ['math.mjs'] },
      author_family: 'gemini',
      verifier_family: 'claude',
      verifier_model: 'claude-opus-5-5-medium',
      verdict: 'APPROVED',
      product_used: true,
      product_proof_warning: false,
      evidence_count: 1,
      run_dir: newRunDir,
      review_md: path.join(newRunDir, 'review.md'),
    };
    fs.writeFileSync(path.join(newRunDir, 'manifest.json'), JSON.stringify(newManifest, null, 2), 'utf8');
    fs.appendFileSync(path.join(legacyStorage.reviewsRoot, 'index.jsonl'), JSON.stringify(newManifest) + '\n', 'utf8');
    fs.appendFileSync(sharedLedger, JSON.stringify(newManifest) + '\n', 'utf8');

    const resolvedDirs = resolveWorktreeReviewsDirs(wtLegacy);
    assert.equal(resolvedDirs.length, 3);
    assert.equal(fs.realpathSync(resolvedDirs[0]), fs.realpathSync(legacyStorage.reviewsRoot));
    assert.equal(fs.realpathSync(resolvedDirs[1]), fs.realpathSync(localLegacyDir));

    const inspectLegacy = inspectWorktreeCrossReview(wtLegacy, {
      headCommit: headLegacy,
      authorFamily: 'gemini',
      globalLedgerPath: sharedLedger,
    });
    assert.equal(inspectLegacy.ok, true, inspectLegacy.reason);
    assert.equal(inspectLegacy.status, 'approved');
    assert.equal(inspectLegacy.reviewId, newRevId);

    const auditLegacy = readWorktreeAuditStatus(wtLegacy, { expectedCommit: headLegacy });
    assert.equal(auditLegacy.available, true);
    assert.equal(auditLegacy.status, 'approved');
    assert.equal(auditLegacy.verdict, 'APPROVED');
    assert.equal(auditLegacy.reviewId, newRevId);

    // --- PROBE_B_RO_AUDIT_STATE ---
    // Read-only `.git/info/exclude` linked worktree (no `<wt>/.cross-reviews` symlink on disk)
    // with a durable `REWORK_REQUESTED` run MUST block `readWorktreeAuditStatus` and `evaluateAuditGate`.
    const repoB = initTempGitRepo(path.join(tmpDir, 'repo-b'));
    const wtRo = path.join(tmpDir, 'wt-ro-audit');
    const wtNoise = path.join(tmpDir, 'wt-noise');
    execFileSync('git', ['-C', repoB, 'worktree', 'add', '-q', '-b', 'spec/wt-ro-audit', wtRo], {
      stdio: 'pipe',
    });
    execFileSync('git', ['-C', repoB, 'worktree', 'add', '-q', '-b', 'spec/wt-noise', wtNoise], {
      stdio: 'pipe',
    });
    fs.appendFileSync(path.join(wtRo, 'math.mjs'), 'export function roFn(x) { return x - 1; }\n');
    execFileSync('git', ['-C', wtRo, 'add', 'math.mjs'], { stdio: 'pipe' });
    execFileSync('git', ['-C', wtRo, 'commit', '-qm', 'feat ro audit'], { stdio: 'pipe' });
    const headRo = execFileSync('git', ['-C', wtRo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    roExcludePath = path.join(repoB, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(roExcludePath), { recursive: true });
    fs.writeFileSync(roExcludePath, '# read-only exclude\n', 'utf8');
    fs.chmodSync(roExcludePath, 0o444);

    const roStorage = resolveDurableReviewsRoot(wtRo, { createSymlink: true });
    assert.equal(fs.existsSync(path.join(wtRo, '.cross-reviews')), false);

    const roRevId = '20261229T120000Z-r1-rorwk00-33333333';
    const roRunDir = path.join(roStorage.reviewsRoot, 'runs', roRevId);
    fs.mkdirSync(path.join(roRunDir, 'evidence'), { recursive: true });
    const roMd =
      'VERDICT: REWORK_REQUESTED\n\n## Live Product Verification\n- tested\n\n## Blocking Findings\n- Missing null check in roFn.\n- Missing overflow guard.\n';
    fs.writeFileSync(path.join(roRunDir, 'review.md'), roMd, 'utf8');
    const roManifest = {
      review_id: roRevId,
      root_review_id: roRevId,
      round: 1,
      created_at: '2026-12-29T12:00:00Z',
      repo: path.basename(wtRo),
      repo_root: wtRo,
      git_head: headRo,
      tier: 'lib',
      author_family: 'gemini',
      verifier_family: 'claude',
      verifier_model: 'claude-opus-5-5-high',
      verdict: 'REWORK_REQUESTED',
      product_used: true,
      evidence_count: 1,
      run_dir: roRunDir,
      review_md: path.join(roRunDir, 'review.md'),
    };
    fs.writeFileSync(path.join(roRunDir, 'manifest.json'), JSON.stringify(roManifest, null, 2), 'utf8');

    const roAudit = readWorktreeAuditStatus(wtRo, { expectedCommit: headRo });
    assert.equal(roAudit.available, true);
    assert.equal(roAudit.status, 'rework_requested');
    assert.equal(roAudit.verdict, 'REWORK_REQUESTED');
    assert.equal(roAudit.reviewId, roRevId);
    assert.equal(roAudit.blockingCount, 2);

    const roGate = evaluateAuditGate({ ideaSize: 'S' }, roAudit, {});
    assert.equal(roGate.gateStatus, 'failed');
    assert.equal(roGate.freshReworkBlocked, true);
    assert.match(roGate.gateReason, /requested rework \(2 blocking\)/);

    // Also verify >20 newer runs from another worktree in a legacy shared `<gitCommonDir>/cross-reviews/runs/`
    // never push this worktree's older run past `.slice(0, 20)`.
    const sharedPoolRuns = path.join(repoB, '.git', 'cross-reviews', 'runs');
    const wtTarget = wtNoise;
    const headTarget = execFileSync('git', ['-C', wtTarget, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const targetRevId = '20261229T080000Z-r1-target0-00000001';
    const targetRunDir = path.join(sharedPoolRuns, targetRevId);
    fs.mkdirSync(targetRunDir, { recursive: true });
    const targetMdPath = path.join(targetRunDir, 'review.md');
    fs.writeFileSync(
      targetMdPath,
      'VERDICT: REWORK_REQUESTED\n\n## Blocking Findings\n- Legacy shared pool blocker.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(targetRunDir, 'manifest.json'),
      JSON.stringify({
        review_id: targetRevId,
        created_at: '2026-12-29T08:00:00Z',
        repo_root: wtTarget,
        git_head: headTarget,
        tier: 'lib',
        verifier_family: 'claude',
        verifier_model: 'claude-opus-5-5-medium',
        verdict: 'REWORK_REQUESTED',
        review_md: targetMdPath,
      }),
      'utf8',
    );
    for (let i = 1; i <= 25; i++) {
      const pad = String(i).padStart(2, '0');
      const otherId = `20261229T09${pad}00Z-r1-other${pad}-999999${pad}`;
      const otherDir = path.join(sharedPoolRuns, otherId);
      fs.mkdirSync(otherDir, { recursive: true });
      fs.writeFileSync(
        path.join(otherDir, 'manifest.json'),
        JSON.stringify({
          review_id: otherId,
          created_at: `2026-12-29T09:${pad}:00Z`,
          repo_root: wtRo,
          git_head: headRo,
          tier: 'lib',
          verifier_family: 'claude',
          verifier_model: 'claude-opus-5-5-medium',
          verdict: 'APPROVED',
        }),
        'utf8',
      );
    }

    const crowdedPoolAudit = readWorktreeAuditStatus(wtTarget, { expectedCommit: headTarget });
    assert.equal(crowdedPoolAudit.available, true);
    assert.equal(crowdedPoolAudit.reviewId, targetRevId);
    assert.equal(crowdedPoolAudit.verdict, 'REWORK_REQUESTED');
    assert.equal(evaluateAuditGate({ ideaSize: 'S' }, crowdedPoolAudit, {}).gateStatus, 'failed');
  } finally {
    if (roExcludePath) {
      try {
        fs.chmodSync(roExcludePath, 0o644);
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
