import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { harvestCandidates, listLiveGitBranches, makeCandidate } from '../scripts/harvester.mjs';
import { createSpeculativeReplaySimulator } from '../scripts/replay-simulator.mjs';
import {
  archiveDeletedBranchProposals,
  buildFeedbackSummary,
  buildSessionLookupIndex,
  buildTournamentMatrices,
  buildViewPayload,
  clearProposalsInState,
  clearStaleProposalAuthError,
  dropAutoQueuedBuildsForTokenLimit,
  emptyState,
  evaluateBacklogGraph,
  expireStaleProposals,
  holdAutoQueuedBuildsForThread,
  loadConfig,
  markProposalsStale,
  readState,
  recordSessionObservation,
  resolveProposalProvenance,
  restoreDiscardBlockItemInState,
  restoreStaleProposal,
  saveUserConfig,
  upsertProposals,
  writeState,
} from '../scripts/ledger.mjs';
import {
  addBacklogItem,
  addMemoryRule,
  adoptProposal,
  createSpeculativeWorktree,
  discardProposal,
  dismissAllStaleProposals,
  drainBuildQueue,
  enqueueSpeculativeBuild,
  flushWorktreeForProposal,
  forgetMemoryRule,
  launchSpeculativeBuild,
  launchSpeculativeTournament,
  pinMemoryRule,
  pinProposal,
  pollActiveBuildsAndDrain,
  promoteQueuedBuild,
  pruneOrphanedReadyBranches,
  rateProposal,
  refreshTasteMemory,
  registerBacklogRepo,
  removeBacklogItem,
  restoreProposal,
  runBacklogIdeationSweep,
  runSpeculativeScan,
  setSpeculativeMode,
  syncRepoBacklog,
  unqueueSpeculativeBuild,
  unregisterBacklogRepo,
  updateBacklogItem,
  updateSpeculativeBudget,
  updateSpeculativePreferences,
  verifyAndGateWorktree,
} from '../scripts/runner.mjs';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-runner-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const add = (a, b) => a + b;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeTempConfigPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-runner-cfg-'));
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

function startDecisionsStub(pAdopt = 0.91, lane = 'auto_build', reviewTax = 0.5) {
  return new Promise((resolve) => {
    let calls = 0;
    const server = http.createServer((_req, res) => {
      calls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'gemini-decision-2',
          answers: {
            worth_speculating: { type: 'noul', noul: pAdopt, confidence: pAdopt },
            execution_lane: {
              type: 'choice',
              choice: lane,
              confidence: 0.85,
              probabilities: { auto_build: 0.85, propose_only: 0.12, skip: 0.03 },
            },
            review_tax: { type: 'score', score: reviewTax, confidence: 0.7 },
          },
          usage: { total_input_tokens: 300, total_output_tokens: 0 },
        }),
      );
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/v1beta/decisions`,
        getCalls: () => calls,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('createSpeculativeWorktree isolates branch, updates .git/info/exclude without touching .gitignore', () => {
  const repo = makeTempGitRepo();
  try {
    const wt1 = createSpeculativeWorktree(repo, 'add-retry-tests');
    const wt2 = createSpeculativeWorktree(repo, 'add-retry-tests');

    assert.ok(fs.existsSync(wt1.worktreePath));
    assert.ok(fs.existsSync(wt2.worktreePath));
    assert.equal(wt1.branch, 'spec/add-retry-tests');
    assert.equal(wt2.branch, 'spec/add-retry-tests-2');
    assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);

    const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /^\.worktrees\/$/m);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Silent Flush deletes worktree on failing tests and holds passing oversized diffs as needs_attention', () => {
  const repo = makeTempGitRepo();
  try {
    // Case 0: empty diff (0 lines changed) is refused without promoting to ready_branch
    const wtEmpty = createSpeculativeWorktree(repo, 'empty-diff-case');
    const emptyRes = verifyAndGateWorktree(wtEmpty.worktreePath, {
      maxDiffLines: 300,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtEmpty.branch,
      baseCommit: wtEmpty.baseCommit,
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.outcome, 'empty_diff');
    assert.equal(emptyRes.diffLines, 0);
    assert.equal(fs.existsSync(wtEmpty.worktreePath), true);

    // Case 1: failing test command flushes worktree & branch
    const wtFail = createSpeculativeWorktree(repo, 'failing-test-case');
    fs.writeFileSync(path.join(wtFail.worktreePath, 'small.mjs'), 'export const x = 1;\n');
    const failRes = verifyAndGateWorktree(wtFail.worktreePath, {
      maxDiffLines: 300,
      testCommand: 'node -e "process.exit(1)"',
      repoRoot: repo,
      branch: wtFail.branch,
      baseCommit: wtFail.baseCommit,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.outcome, 'flushed_red');
    assert.equal(fs.existsSync(wtFail.worktreePath), false);
    const branchesAfterFail = execFileSync('git', ['branch', '--list', wtFail.branch], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    assert.equal(branchesAfterFail, '');

    // Case 2: oversized diff with passing tests is held as needs_attention (preserves worktree)
    const wtBig = createSpeculativeWorktree(repo, 'oversized-diff-case');
    const bigContent = Array.from({ length: 45 }, (_, i) => `export const v${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(wtBig.worktreePath, 'huge.mjs'), bigContent);
    const bigRes = verifyAndGateWorktree(wtBig.worktreePath, {
      maxDiffLines: 20,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtBig.branch,
      baseCommit: wtBig.baseCommit,
    });
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.outcome, 'needs_attention');
    assert.equal(bigRes.holdKind, 'diff_cap');
    assert.equal(bigRes.flushed, false);
    assert.equal(bigRes.testExitCode, 0);
    assert.ok(bigRes.diffLines > 20);
    assert.equal(fs.existsSync(wtBig.worktreePath), true);

    // Case 2a: accepting the oversized diff with ignoreDiffCap: true promotes cleanly to ready_branch
    const bigAcceptRes = verifyAndGateWorktree(wtBig.worktreePath, {
      maxDiffLines: 20,
      ignoreDiffCap: true,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtBig.branch,
      baseCommit: wtBig.baseCommit,
    });
    assert.equal(bigAcceptRes.ok, true, bigAcceptRes.reason);
    assert.equal(bigAcceptRes.outcome, 'ready_branch');
    assert.ok(bigAcceptRes.maxDiffLines >= bigAcceptRes.diffLines);

    // Case 2b: oversized diff with failing tests STILL flushes red
    const wtBigFail = createSpeculativeWorktree(repo, 'oversized-fail-case');
    fs.writeFileSync(path.join(wtBigFail.worktreePath, 'huge-fail.mjs'), bigContent);
    const bigFailRes = verifyAndGateWorktree(wtBigFail.worktreePath, {
      maxDiffLines: 20,
      testCommand: 'node -e "process.exit(1)"',
      repoRoot: repo,
      branch: wtBigFail.branch,
      baseCommit: wtBigFail.baseCommit,
    });
    assert.equal(bigFailRes.ok, false);
    assert.equal(bigFailRes.outcome, 'flushed_red');
    assert.equal(fs.existsSync(wtBigFail.worktreePath), false);

    // Case 2c: malformed NaN maxDiffLines falls back safely to S size-tier cap (300) and holds oversized diff
    const wtNan = createSpeculativeWorktree(repo, 'nan-diff-cap-case');
    const hugeContent = Array.from({ length: 320 }, (_, i) => `export const n${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(wtNan.worktreePath, 'huge2.mjs'), hugeContent);
    const nanRes = verifyAndGateWorktree(wtNan.worktreePath, {
      maxDiffLines: 'abc',
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtNan.branch,
      baseCommit: wtNan.baseCommit,
    });
    assert.equal(nanRes.ok, false);
    assert.equal(nanRes.outcome, 'needs_attention');
    assert.equal(nanRes.holdKind, 'diff_cap');
    assert.equal(nanRes.maxDiffLines, 300);
    assert.equal(fs.existsSync(wtNan.worktreePath), true);

    // Case 3: green small diff passes and keeps worktree
    const wtOk = createSpeculativeWorktree(repo, 'green-small-case');
    fs.writeFileSync(path.join(wtOk.worktreePath, 'ok.mjs'), 'export const ok = true;\n');
    const okRes = verifyAndGateWorktree(wtOk.worktreePath, {
      maxDiffLines: 300,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtOk.branch,
      baseCommit: wtOk.baseCommit,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.outcome, 'ready_branch');
    assert.equal(okRes.diffLines, 1);
    assert.equal(fs.existsSync(wtOk.worktreePath), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runSpeculativeScan enforces propose vs auto-budget mode, daily caps, fail-closed unconfigured, and adopt/discard calibration', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  const stub = await startDecisionsStub(0.92, 'auto_build', 0.4);

  try {
    saveUserConfig(
      {
        decisions: { baseUrl: stub.url },
        budget: { dailyDecisionCalls: 2, dailyTokenEstimateCap: 50000, tokenLimitOverflow: 'drop' },
      },
      cfg.userConfigPath,
    );

    const c1 = makeCandidate({
      title: 'Add unit tests for add helper',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'User turn: add unit tests for add helper',
      testHint: 'node -e "process.exit(0)"',
    });
    const c2 = makeCandidate({
      title: 'Guard against NaN inputs in add helper',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'User turn: guard against NaN inputs',
      testHint: 'node -e "process.exit(0)"',
    });

    // 1. Unconfigured API key fails closed even in auto-budget mode
    setSpeculativeMode('auto-budget', cfg);
    const unconf = await runSpeculativeScan({
      ...cfg,
      candidates: [c1],
      env: { GEMINI_NO_KEYRING: '1' },
    });
    assert.equal(unconf.state.lastScanStatus, 'unconfigured');
    assert.equal(unconf.autoBuiltCount, 0);
    assert.equal(unconf.state.proposals[0].decision, null);

    // 2. Propose-only mode scores candidates but does NOT auto-build
    setSpeculativeMode('propose', cfg);
    const propScan = await runSpeculativeScan({
      ...cfg,
      candidates: [c1, c2],
      env: { GEMINI_API_KEY: 'test-key' },
    });
    assert.equal(propScan.scoredCount, 2);
    assert.equal(propScan.autoBuiltCount, 0);
    assert.equal(propScan.state.dailyUsage.decisionCalls, 2);
    assert.equal(propScan.state.dailyUsage.speculativeBuilds, 0);

    // 3. Switch to auto-budget: set tight daily token limit so build #1 launches and hits the cap,
    //    blocking build #2 under default `drop` overflow policy.
    setSpeculativeMode('auto-budget', cfg);
    const usedSoFar = readState(cfg.statePath).dailyUsage.tokensUsed;
    // Allow scoring + 1 build prompt (~300 tokens), then cap is exhausted after build #1 launches
    saveUserConfig(
      { budget: { dailyDecisionCalls: 10, dailyTokenEstimateCap: usedSoFar + 200, tokenLimitOverflow: 'drop' } },
      cfg.userConfigPath,
    );
    const autoScan = await runSpeculativeScan({
      ...cfg,
      candidates: [c1, c2],
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      dispatchConversation: false,
    });
    assert.equal(autoScan.autoBuiltCount, 1);
    const builtProp = autoScan.state.proposals.find((p) => p.status === 'building');
    assert.ok(builtProp);
    assert.equal(builtProp.build.dispatchStatus, 'worktree_ready');
    assert.ok(fs.existsSync(path.join(builtProp.build.worktreePath, '.speculative-brief.md')));

    // Attempting a second non-forced build hits BUDGET_EXHAUSTED (daily token limit reached)
    const otherProp = autoScan.state.proposals.find((p) => p.status === 'proposed');
    assert.ok(otherProp);
    const blocked = await launchSpeculativeBuild(otherProp.id, { ...cfg, force: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'BUDGET_EXHAUSTED');

    // Write a real 1-line edit inside the isolated worktree before verifying
    fs.writeFileSync(path.join(builtProp.build.worktreePath, 'add.test.mjs'), 'console.log("ok");\n');

    // Adopting before verification fails with NOT_READY
    const preAdopt = adoptProposal(builtProp.id, cfg);
    assert.equal(preAdopt.ok, false);
    assert.equal(preAdopt.code, 'NOT_READY');

    // Verify built worktree passes Silent Flush -> ready_branch, then Adopt updates stats once
    const ver = flushWorktreeForProposal(builtProp.id, { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(ver.ok, true);
    assert.equal(ver.outcome, 'ready_branch');

    const adopted = adoptProposal(builtProp.id, cfg);
    assert.equal(adopted.ok, true);
    assert.equal(adopted.branch, builtProp.build.branch);
    assert.match(adopted.nextCommand, /git status/);
    assert.equal(readState(cfg.statePath).stats.adopted, 1);

    // Duplicate adopt or discard after resolution fails with ALREADY_RESOLVED and does not inflate stats
    const dupAdopt = adoptProposal(builtProp.id, cfg);
    assert.equal(dupAdopt.ok, false);
    assert.equal(dupAdopt.code, 'ALREADY_RESOLVED');
    const dupDiscard = discardProposal(builtProp.id, cfg);
    assert.equal(dupDiscard.ok, false);
    assert.equal(dupDiscard.code, 'ALREADY_RESOLVED');
    assert.equal(readState(cfg.statePath).stats.adopted, 1);
    assert.equal(readState(cfg.statePath).stats.discarded, 0);

    // Force-build second proposal and then Discard -> cleans up worktree and logs reason
    const forced = await launchSpeculativeBuild(otherProp.id, {
      ...cfg,
      force: true,
      dispatchConversation: false,
    });
    assert.equal(forced.ok, true);
    assert.ok(fs.existsSync(forced.worktreePath));

    const discarded = discardProposal(otherProp.id, { ...cfg, reason: 'Out of scope this sprint' });
    assert.equal(discarded.ok, true);
    assert.equal(discarded.cleanedWorktree, true);
    assert.equal(fs.existsSync(forced.worktreePath), false);

    const feedback = buildFeedbackSummary(readState(cfg.statePath));
    assert.equal(feedback.adopted, 1);
    assert.equal(feedback.discarded, 1);
    assert.equal(feedback.recentDiscardReasons[0].reason, 'Out of scope this sprint');
  } finally {
    await stub.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('launchSpeculativeBuild dispatches real Antigravity CreateConversation when env vars exist', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  let capturedReq = null;
  const agyServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    capturedReq = { url: req.url, headers: req.headers, body: JSON.parse(raw) };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversationId: 'conv-spec-123' }));
  });
  await new Promise((r) => agyServer.listen(0, '127.0.0.1', r));

  try {
    const c1 = makeCandidate({ title: 'Add smoke check', repoPath: repo, repoName: 'demo' });
    await runSpeculativeScan({ ...cfg, candidates: [c1], env: { GEMINI_NO_KEYRING: '1' } });
    const propId = readState(cfg.statePath).proposals[0].id;

    const res = await launchSpeculativeBuild(propId, {
      ...cfg,
      force: true,
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${agyServer.address().port}`,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-xyz',
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.dispatchStatus, 'dispatched');
    assert.equal(res.conversationId, 'conv-spec-123');
    assert.equal(capturedReq.url, '/product.v1.ConversationService/CreateConversation');
    assert.equal(capturedReq.headers['connect-protocol-version'], '1');
    assert.equal(capturedReq.headers['x-antigravity-csrf-token'], 'csrf-xyz');
    assert.equal(capturedReq.body.model, 'flash');
    assert.deepEqual(capturedReq.body.tags, ['speculative-dev']);
    assert.equal(Array.isArray(capturedReq.body.prompt), true);
    assert.equal(typeof capturedReq.body.prompt[0].text, 'string');
    assert.equal('workspacePaths' in capturedReq.body, false);
  } finally {
    await new Promise((r) => agyServer.close(r));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('runSpeculativeScan remembers dropped fingerprints, reuses existing scores in ambient mode, and prunes expired drops', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  let calls = 0;
  let scoreToReturn = 0.12;
  let laneToReturn = 'skip';
  const mockFetch = async () => {
    calls += 1;
    const payload = {
      model: 'gemini-decision-2',
      answers: {
        worth_speculating: { type: 'noul', noul: scoreToReturn, confidence: scoreToReturn },
        execution_lane: {
          type: 'choice',
          choice: laneToReturn,
          confidence: 0.8,
          probabilities: { auto_build: 0.05, propose_only: 0.15, skip: 0.8 },
        },
        review_tax: { type: 'score', score: 2.4, confidence: 0.7 },
      },
      usage: { total_input_tokens: 50, total_output_tokens: 0 },
    };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  };

  try {
    const lowCand = makeCandidate({
      title: 'Low confidence speculative tweak for demo repo',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'User turn: maybe tweak later',
    });
    const highCand = makeCandidate({
      title: 'Add unit tests for dropped fingerprint caching',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'User turn: next add unit tests for dropped fingerprint caching',
    });

    // 1. First scan drops lowCand and persists its fingerprint
    const t0 = new Date('2026-12-10T10:00:00Z');
    const first = await runSpeculativeScan({
      ...cfg,
      candidates: [lowCand],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: mockFetch,
      now: t0,
    });
    assert.equal(first.scoredCount, 1);
    assert.equal(calls, 1);
    assert.equal(first.state.stats.dropped, 1);
    assert.ok(first.state.droppedFingerprints[lowCand.fingerprint]);

    // 2. Second scan skips lowCand (0 wasted API calls) and scores only highCand
    scoreToReturn = 0.88;
    laneToReturn = 'propose_only';
    const second = await runSpeculativeScan({
      ...cfg,
      candidates: [lowCand, highCand],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: mockFetch,
      now: new Date('2026-12-10T10:10:00Z'),
    });
    assert.equal(second.scoredCount, 1);
    assert.equal(calls, 2);
    assert.equal(second.state.proposals.length, 1);
    assert.equal(second.state.proposals[0].fingerprint, highCand.fingerprint);

    // 3. Ambient scan with reuseExistingScores makes 0 API calls when only known candidates exist
    const third = await runSpeculativeScan({
      ...cfg,
      candidates: [lowCand, highCand],
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: mockFetch,
      now: new Date('2026-12-10T10:20:00Z'),
    });
    assert.equal(third.scoredCount, 0);
    assert.equal(third.reusedScoreCount, 1);
    assert.equal(calls, 2);

    // 4. Dropped fingerprints older than 72h are pruned on readState
    const afterExpiry = readState(cfg.statePath, new Date('2026-12-15T10:00:00Z'));
    assert.equal(Object.keys(afterExpiry.droppedFingerprints).length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('runSpeculativeScan preserves concurrent discard, history, and mode changes made while scoring is in flight', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    const c1 = makeCandidate({
      title: 'Add metrics endpoint for queue depth',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'User turn: next add metrics endpoint',
    });
    const c2 = makeCandidate({
      title: 'Add timeout guard on worker shutdown',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'User turn: next add timeout guard',
    });

    const makeResp = (score = 0.85) => {
      const payload = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: score, confidence: score },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.1, propose_only: 0.85, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.8, confidence: 0.7 },
        },
        usage: { total_input_tokens: 75, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
    };

    // Seed c1 first so it exists as proposed
    await runSpeculativeScan({
      ...cfg,
      candidates: [c1],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: async () => makeResp(0.82),
    });
    const seeded = readState(cfg.statePath).proposals.find((p) => p.fingerprint === c1.fingerprint);
    assert.ok(seeded);
    assert.equal(seeded.status, 'proposed');

    // Start a slow scan scoring [c1, c2]; mid-flight, discard c1 and flip mode to auto-budget
    let releaseFetch;
    let fetchStarted;
    const startedPromise = new Promise((r) => { fetchStarted = r; });
    const slowFetch = async () => {
      fetchStarted();
      await new Promise((r) => { releaseFetch = r; });
      return makeResp(0.86);
    };

    const scanPromise = runSpeculativeScan({
      ...cfg,
      candidates: [c1, c2],
      env: { GEMINI_API_KEY: 'test-key' },
      autoBuild: false,
      fetchImpl: async () => {
        if (!releaseFetch) return slowFetch();
        return makeResp(0.86);
      },
    });

    await startedPromise;
    const disc = discardProposal(seeded.id, { ...cfg, reason: 'Already merged' });
    assert.equal(disc.ok, true);
    setSpeculativeMode('auto-budget', cfg);
    releaseFetch();

    const finalRes = await scanPromise;
    assert.equal(finalRes.ok, true);
    const persisted = readState(cfg.statePath);
    const p1 = persisted.proposals.find((p) => p.fingerprint === c1.fingerprint);
    const p2 = persisted.proposals.find((p) => p.fingerprint === c2.fingerprint);
    assert.equal(p1.status, 'discarded', 'Concurrent discard must not be clobbered by in-flight scan');
    assert.equal(persisted.stats.discarded, 1);
    assert.equal(persisted.history.length, 1);
    assert.equal(persisted.mode, 'auto-budget', 'Concurrent mode switch must not be clobbered');
    assert.equal(p2.status, 'proposed');
    assert.equal(persisted.dailyUsage.decisionCalls, 3);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('runSpeculativeScan integrates creative ideator with gemini-decision-2, contextHash caching, and worktree brief enrichment', async () => {
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ideate-brain-'));
  const cfg = makeTempConfigPaths();
  try {
    const repoName = path.basename(repo);
    const tx1 = path.join(brainDir, 'sess-1111', '.system_generated', 'logs', 'transcript.jsonl');
    const tx2 = path.join(brainDir, 'sess-2222', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(tx1), { recursive: true });
    fs.mkdirSync(path.dirname(tx2), { recursive: true });
    fs.writeFileSync(
      tx1,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Investigate add.mjs edge cases',
        created_at: new Date().toISOString(),
      }) + '\n',
    );
    fs.writeFileSync(
      tx2,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Check add.mjs overflow handling across callers',
        created_at: new Date().toISOString(),
      }) + '\n',
    );

    let ideatorCalls = 0;
    let decisionCalls = 0;
    const agyExecImpl = async () => {
      ideatorCalls += 1;
      return {
        conversation_id: 'agy-scan-1',
        status: 'SUCCESS',
        model: 'gemini-4-hydrogen-medium',
        structured_output: {
          ideas: [
            {
              title: 'Add fuzz tests for add helper overflow boundaries',
              repoName,
              angle: 'cross_session_pattern',
              impactSummary: 'Both sess-1111 and sess-2222 probed edge-case arithmetic in add.mjs.',
              technicalNotes: 'Add property-style test cases for NaN, Infinity, and MAX_SAFE_INTEGER.',
              files: ['add.mjs'],
              linkedSessionIds: ['sess-111', 'sess-222'],
              branchContext: 'main',
            },
          ],
          staleReviews: [],
        },
        usage: { input_tokens: 320, cache_read_tokens: 0, output_tokens: 90 },
      };
    };
    const decisionsFetchImpl = async () => {
      decisionCalls += 1;
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.89, confidence: 0.89 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.3, propose_only: 0.65, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.8, confidence: 0.75 },
        },
        usage: { total_input_tokens: 110, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    // 1. First scan runs ideator + scores synthesized idea through gemini-decision-2
    const first = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetchImpl,
      agyExecImpl,
    });
    assert.equal(first.ok, true);
    assert.equal(ideatorCalls, 1);
    assert.equal(first.ideatorCount, 1);
    assert.equal(decisionCalls, 1);
    assert.equal(first.state.dailyUsage.ideatorCalls, 1);
    assert.equal(first.state.dailyUsage.tokensUsed, 320 + 90);
    assert.equal(first.state.dailyUsage.ideatorTokensUsed, 320 + 90);
    assert.equal(first.state.dailyUsage.decisionTokensUsed, 110);
    assert.equal(first.state.stats.lifetimeAgyTokensUsed, 320 + 90);
    assert.equal(first.state.stats.lifetimeDecisionTokensUsed, 110);
    assert.equal(first.state.stats.lifetimeTokensUsed, 320 + 90 + 110);
    assert.ok(first.state.lastIdeatorContextHash);

    const prop = first.state.proposals[0];
    assert.equal(prop.angle, 'cross_session_pattern');
    assert.match(prop.rationale, /probed edge-case arithmetic/i);
    assert.match(prop.implementationSketch, /MAX_SAFE_INTEGER/);
    assert.deepEqual(prop.linkedSessionIds, ['sess-111', 'sess-222']);

    // 2. Second scan with unchanged contextHash skips redundant ideator call
    const second = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetchImpl,
      agyExecImpl,
    });
    assert.equal(second.ok, true);
    assert.equal(ideatorCalls, 1, 'Unchanged contextHash should skip redundant ideator API call');

    // 3. Worktree brief includes rationale & implementationSketch when launched
    const build = await launchSpeculativeBuild(prop.id, {
      ...cfg,
      force: true,
      dispatchConversation: false,
    });
    assert.equal(build.ok, true);
    const brief = fs.readFileSync(path.join(build.worktreePath, '.speculative-brief.md'), 'utf8');
    assert.match(brief, /Impact & value:/);
    assert.match(brief, /Technical notes:/);
    assert.match(brief, /Related sessions: sess-111, sess-222/);
    assert.ok(build.state.dailyUsage.buildTokensUsed > 0, 'Build launch should record approximate prompt tokens');
    assert.equal(
      build.state.dailyUsage.ideatorTokensUsed,
      320 + 90,
      'Ideator tokens should be tracked separately',
    );
    assert.equal(
      build.state.dailyUsage.decisionTokensUsed,
      110,
      'Decision tokens should be tracked separately',
    );

    // 4. Speculative worktree bases on proposal.branchContext when that branch exists (even while primary is on main)
    execFileSync('git', ['checkout', '-b', 'feat/queue-hardening'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'queue.mjs'), 'export const queue = true;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Add queue module'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'ignore' });
    assert.equal(fs.existsSync(path.join(repo, 'queue.mjs')), false);

    const branchCand = makeCandidate({
      title: 'Add unit tests for queue hardening branch',
      repoPath: repo,
      repoName,
      branchContext: 'feat/queue-hardening',
    });
    const branchScan = await runSpeculativeScan({
      ...cfg,
      candidates: [branchCand],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetchImpl,
    });
    const branchProp = branchScan.state.proposals.find((p) => p.fingerprint === branchCand.fingerprint);
    const branchBuild = await launchSpeculativeBuild(branchProp.id, {
      ...cfg,
      force: true,
      dispatchConversation: false,
    });
    assert.equal(branchBuild.ok, true);
    assert.equal(branchBuild.proposal.build.baseBranch, 'feat/queue-hardening');
    assert.equal(
      fs.existsSync(path.join(branchBuild.worktreePath, 'queue.mjs')),
      true,
      'Speculative worktree must include unmerged files from its validated branchContext',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Fan-out & reduce flags stale ideas via ideator, deleted branch sweep, and re-score drop; supports restore grace and batch dismiss', async () => {
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-reduce-brain-'));
  const cfg = makeTempConfigPaths();
  try {
    const repoName = path.basename(repo);
    // Create a feature branch that we will later delete to verify deterministic branch-gone staling
    execFileSync('git', ['checkout', '-b', 'feat/old-experiment'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'exp.mjs'), 'export const exp = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Add experiment'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'ignore' });

    const tx = path.join(brainDir, 'sess-red1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(tx), { recursive: true });
    fs.writeFileSync(
      tx,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Audit retry behavior in add.mjs',
        created_at: new Date().toISOString(),
      }) + '\n',
    );

    const decisionsFetchImpl = async () => {
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.85, confidence: 0.85 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.78,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.7, confidence: 0.8 },
        },
        usage: { total_input_tokens: 95, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    // 1. Seed two initial active proposals (one on main, one on feat/old-experiment)
    const candA = makeCandidate({
      title: 'Add basic add.mjs smoke check',
      repoPath: repo,
      repoName,
      branchContext: 'main',
      impactSummary: 'Catches accidental breaks in add.mjs before merge with one quick smoke check.',
      technicalNotes: 'Add a simple assert.equal check for add(1, 2) in test.mjs.',
    });
    const candB = makeCandidate({
      title: 'Add unit tests for old experiment branch',
      repoPath: repo,
      repoName,
      branchContext: 'feat/old-experiment',
      impactSummary: 'Protects the old experiment feature branch against regressions before merging.',
      technicalNotes: 'Add unit tests covering exp.mjs exports.',
    });
    const seedScan = await runSpeculativeScan({
      ...cfg,
      candidates: [candA, candB],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetchImpl,
    });
    assert.equal(seedScan.view.activeProposals.length, 2);
    const propA = seedScan.state.proposals.find((p) => p.fingerprint === candA.fingerprint);
    const propB = seedScan.state.proposals.find((p) => p.fingerprint === candB.fingerprint);

    // 2. Delete feat/old-experiment and run a fan-out & reduce scan that flags propA as superseded
    execFileSync('git', ['branch', '-D', 'feat/old-experiment'], { cwd: repo, stdio: 'ignore' });
    const progressLog = [];
    const reduceScan = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      forceIdeate: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetchImpl,
      onProgress: (evt) => progressLog.push(evt),
      agyExecImpl: async () => ({
        conversation_id: 'agy-reduce-1',
        status: 'SUCCESS',
        structured_output: {
          ideas: [
            {
              title: 'Add comprehensive add.mjs edge-case test suite',
              repoName,
              angle: 'creative_leverage',
              impactSummary:
                'Replaces the narrow smoke check with coverage for overflow, NaN, and negative numbers so arithmetic regressions surface immediately during local runs.',
              technicalNotes:
                'Extend test.mjs with boundary cases covering NaN, Infinity, negative operands, and MAX_SAFE_INTEGER.',
              files: ['add.mjs'],
              branchContext: 'main',
            },
          ],
          staleReviews: [
            {
              proposalId: propA.id,
              reason: 'Superseded by the broader edge-case test suite proposal.',
              supersededByTitle: 'Add comprehensive add.mjs edge-case test suite',
            },
          ],
        },
        usage: { input_tokens: 400, cache_read_tokens: 0, output_tokens: 140 },
      }),
    });

    assert.equal(reduceScan.ok, true);
    assert.equal(reduceScan.staleMarkedCount, 2, 'Both ideator-flagged propA and branch-gone propB should be marked stale');
    assert.equal(reduceScan.view.counts.stale, 2);
    assert.equal(reduceScan.view.staleProposals.length, 2);
    assert.equal(reduceScan.view.activeProposals.length, 1);
    assert.match(reduceScan.view.activeProposals[0].impactSummary, /Replaces the narrow smoke check/);
    assert.ok(progressLog.some((e) => e.phase === 'ideating' && e.approxTokens > 0));
    assert.ok(progressLog.some((e) => e.phase === 'scoring' && e.approxTokens > 0));
    assert.ok(reduceScan.view.budget.ideatorTokensUsed >= 540);
    assert.ok(reduceScan.view.budget.decisionTokensUsed >= 285);
    assert.ok(reduceScan.view.budget.lifetimeTokensUsed >= 825);

    const staleA = reduceScan.view.staleProposals.find((p) => p.id === propA.id);
    const staleB = reduceScan.view.staleProposals.find((p) => p.id === propB.id);
    assert.ok(staleA);
    assert.match(staleA.staleReason, /Superseded/);
    assert.equal(staleA.supersededByTitle, 'Add comprehensive add.mjs edge-case test suite');
    assert.ok(staleB);
    assert.match(staleB.staleReason, /merged or deleted/i);
    assert.equal(staleB.branchContext, undefined);

    // 3. Restore propA -> returns to activeProposals and is protected by 24h restore grace on next reduce pass
    const restored = restoreProposal(propA.id, cfg);
    assert.equal(restored.ok, true);
    assert.equal(restored.proposal.status, 'proposed');
    assert.ok(restored.proposal.restoredAt);
    assert.equal(restored.view.counts.stale, 1);

    const afterGraceScan = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      forceIdeate: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetchImpl,
      agyExecImpl: async () => ({
        conversation_id: 'agy-reduce-2',
        status: 'SUCCESS',
        structured_output: {
          ideas: [],
          staleReviews: [
            { proposalId: propA.id, reason: 'Try staling again right after restore.' },
          ],
        },
        usage: { input_tokens: 200, cache_read_tokens: 0, output_tokens: 40 },
      }),
    });
    assert.equal(
      afterGraceScan.view.activeProposals.some((p) => p.id === propA.id),
      true,
      'Recently restored proposal must be protected from immediate re-staling',
    );

    // 4. Re-scoring a recently restored proposal below drop threshold respects 24h restore grace (no bounce)
    const dropDecisions = async () => {
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.12, confidence: 0.9 },
          execution_lane: {
            type: 'choice',
            choice: 'skip',
            confidence: 0.9,
            probabilities: { auto_build: 0.02, propose_only: 0.08, skip: 0.9 },
          },
          review_tax: { type: 'score', score: 2.8, confidence: 0.85 },
        },
        usage: { total_input_tokens: 80, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    const dropInsideGrace = await runSpeculativeScan({
      ...cfg,
      candidates: [candA],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: dropDecisions,
    });
    assert.equal(dropInsideGrace.staleMarkedCount, 0, 'Restored proposal inside 24h grace must not bounce to stale on drop re-score');
    assert.equal(dropInsideGrace.view.activeProposals.some((p) => p.id === propA.id), true);

    // 4b. After the 24h grace window expires, a drop re-score moves it to stale
    // Keep staleTtlHours=48 here so propB stays in stale past +25h for the batch-dismiss check below.
    saveUserConfig({ harvester: { staleTtlHours: 48 } }, cfg.userConfigPath);
    const after25h = new Date(Date.now() + 25 * 3600 * 1000);
    const dropAfterGrace = await runSpeculativeScan({
      ...cfg,
      candidates: [candA],
      now: after25h,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: dropDecisions,
    });
    assert.equal(dropAfterGrace.staleMarkedCount, 1);
    assert.equal(dropAfterGrace.view.staleProposals.some((p) => p.id === propA.id), true);

    // 5. Batch dismiss all stale proposals
    const dismissed = dismissAllStaleProposals(cfg);
    assert.equal(dismissed.ok, true);
    assert.equal(dismissed.dismissedCount, 2);
    assert.equal(dismissed.view.counts.stale, 0);
    assert.equal(dismissed.view.staleProposals.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Restore grace sticks when both LLM reducer and deleted-branch sweep flag the same proposal, and counts.stale never undercounts >20', () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    // 1. Duplicate stale flags (LLM reducer first, deterministic branch sweep second) merge clearBranch/forceBranchGone
    const t0 = new Date('2026-12-10T20:00:00Z');
    let st = {
      ...emptyState(t0),
      proposals: [
        {
          id: 'spec_dup01',
          fingerprint: 'fp-dup01',
          status: 'proposed',
          title: 'Work on deleted branch',
          repoPath: repo,
          branchContext: 'feat/gone',
        },
      ],
    };
    const reducerFlag = { proposalId: 'spec_dup01', reason: 'Branch feat/gone no longer present (LLM reducer).' };
    const sweepFlag = {
      proposalId: 'spec_dup01',
      reason: 'Target branch "feat/gone" was merged or deleted.',
      clearBranch: true,
      forceBranchGone: true,
    };
    st = markProposalsStale(st, [reducerFlag, sweepFlag], { now: t0 }).state;
    assert.equal(st.proposals[0].status, 'stale');
    assert.equal(st.proposals[0].branchContext, undefined, 'Merged stale flags must clear dead branchContext');

    // Restore sticks through a subsequent scan inside the 24h window (even if sweepFlag is passed again)
    st = restoreStaleProposal(st, 'spec_dup01', { now: new Date('2026-12-10T20:01:00Z') }).state;
    assert.equal(st.proposals[0].status, 'proposed');
    st = markProposalsStale(st, [reducerFlag, sweepFlag], { now: new Date('2026-12-10T20:01:30Z') }).state;
    assert.equal(st.proposals[0].status, 'proposed', 'Restored proposal must stay active inside 24h grace');

    // 2. Belt-and-suspenders: restoreProposal clears a pre-existing dead branchContext left on disk
    const legacyState = emptyState(t0);
    legacyState.proposals.push({
      id: 'spec_legacy01',
      fingerprint: 'fp-legacy01',
      status: 'stale',
      title: 'Legacy stale proposal with dead branch',
      repoPath: repo,
      branchContext: 'feat/already-deleted',
      staleReason: 'Old stale note',
    });
    writeState(legacyState, cfg.statePath);
    const restored = restoreProposal('spec_legacy01', cfg);
    assert.equal(restored.ok, true);
    assert.equal(restored.proposal.status, 'proposed');
    assert.equal(restored.proposal.branchContext, undefined, 'restoreProposal must clear deleted branchContext');

    // 3. counts.stale reports full total even when >20 stale proposals exist
    const bigState = emptyState(t0);
    for (let i = 0; i < 24; i += 1) {
      bigState.proposals.push({
        id: `spec_s_${i}`,
        fingerprint: `fp_s_${i}`,
        status: 'stale',
        title: `Stale ${i}`,
      });
    }
    const view = buildViewPayload(bigState, loadConfig(cfg), { GEMINI_NO_KEYRING: '1' });
    assert.equal(view.staleProposals.length, 20);
    assert.equal(view.counts.stale, 24);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Thumbs up/down ratings toggle cleanly, settle without double-counting, refresh ideator context, and guard auto-build', async () => {
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-rate-brain-'));
  const cfg = makeTempConfigPaths();
  try {
    const repoName = path.basename(repo);
    const tx = path.join(brainDir, 'sess-rate1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(tx), { recursive: true });
    fs.writeFileSync(
      tx,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Check add.mjs boundary tests',
        created_at: new Date().toISOString(),
      }) + '\n',
    );

    const capturedDecisionPrompts = [];
    const capturedIdeatorPrompts = [];
    let ideatorCalls = 0;

    const decisionsFetch = async (_url, init) => {
      capturedDecisionPrompts.push(JSON.parse(init.body));
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.92, confidence: 0.92 },
          execution_lane: {
            type: 'choice',
            choice: 'auto_build',
            confidence: 0.9,
            probabilities: { auto_build: 0.85, propose_only: 0.12, skip: 0.03 },
          },
          review_tax: { type: 'score', score: 0.4, confidence: 0.85 },
        },
        usage: { total_input_tokens: 90, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    const ideatorAgyExec = async (req) => {
      ideatorCalls += 1;
      capturedIdeatorPrompts.push(req);
      return {
        conversation_id: `agy-rate-${ideatorCalls}`,
        status: 'SUCCESS',
        structured_output: {
          ideas: [
            {
              title: `Add boundary test pass ${ideatorCalls}`,
              repoName,
              angle: 'branch_momentum',
              impactSummary:
                'Protects core arithmetic helpers from silent overflow bugs before they ship to users, ensuring every boundary case is verified automatically.',
              technicalNotes: 'Add node:test boundary cases for add.mjs.',
              files: ['add.mjs'],
              branchContext: 'main',
            },
          ],
          staleReviews: [],
        },
        usage: { input_tokens: 300, cache_read_tokens: 0, output_tokens: 100 },
      };
    };

    // 1. Seed initial scan
    const first = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: ideatorAgyExec,
    });
    assert.equal(ideatorCalls, 1);
    const prop = first.view.activeProposals[0];

    // 2. Rate up -> switch to down -> clear -> rate down again (no double-counting)
    const rUp = rateProposal(prop.id, 'up', { ...cfg, note: 'Great test scope' });
    assert.equal(rUp.ok, true);
    assert.equal(rUp.proposal.rating, 'up');
    assert.equal(rUp.state.stats.thumbsUp, 1);
    assert.equal(rUp.state.stats.thumbsDown, 0);
    assert.equal(rUp.state.stats.unsettledThumbsUp, 1);
    assert.ok(rUp.view.calibration.posteriorMean > 0.5);

    const rSwitch = rateProposal(prop.id, 'down', { ...cfg, note: 'Actually too narrow' });
    assert.equal(rSwitch.state.stats.thumbsUp, 0);
    assert.equal(rSwitch.state.stats.thumbsDown, 1);
    assert.equal(rSwitch.state.stats.unsettledThumbsUp, 0);
    assert.equal(rSwitch.state.stats.unsettledThumbsDown, 1);
    assert.ok(rSwitch.view.calibration.posteriorMean < 0.5);

    const rClear = rateProposal(prop.id, null, cfg);
    assert.equal(rClear.proposal.rating, undefined);
    assert.equal(rClear.state.stats.thumbsUp, 0);
    assert.equal(rClear.state.stats.thumbsDown, 0);
    assert.equal(rClear.state.ratings.length, 0);

    const rDown = rateProposal(prop.id, 'down', { ...cfg, note: 'Skip this one' });
    assert.equal(rDown.state.stats.thumbsDown, 1);

    // 3. Second scan (even without forceIdeate) re-runs ideator because rating changed taste context,
    //    passes Developer Taste & Ratings to BOTH ideator and Decisions API, and skips auto-building downvoted prop!
    setSpeculativeMode('auto-budget', cfg);
    const second = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      autoBuild: true,
      dispatchConversation: false,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: ideatorAgyExec,
    });
    assert.equal(ideatorCalls, 2, 'New rating should invalidate ideator contextHash and trigger taste-aware synthesis');
    assert.match(capturedIdeatorPrompts[1].prompt, /Developer Taste & Ratings/);
    assert.match(capturedIdeatorPrompts[1].prompt, /Skip this one/);
    assert.ok(
      capturedDecisionPrompts.some((p) => p.input.some((b) => /thumbs_down=1/.test(b.text))),
      'Decisions API request should include rating feedback block',
    );
    const refreshedDown = second.state.proposals.find((p) => p.id === prop.id);
    assert.equal(refreshedDown.status, 'proposed', 'Downvoted proposal must NOT be auto-built in auto-budget mode');

    // 4. Discarding the downvoted proposal settles its rating so Beta-Binomial never double-counts it
    const disc = discardProposal(prop.id, { ...cfg, reason: 'Confirmed not useful' });
    assert.equal(disc.ok, true);
    assert.equal(disc.state.stats.thumbsDown, 1, 'Historical thumbsDown count remains 1');
    assert.equal(disc.state.stats.unsettledThumbsDown, 0, 'Unsettled thumbsDown clears once terminally resolved');
    assert.equal(disc.state.ratings.find((r) => r.id === prop.id)?.settled, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Exhausting dailyDecisionCalls never clobbers already-scored proposals or re-charges them after raising cap', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    saveUserConfig({ budget: { dailyDecisionCalls: 1 } }, cfg.userConfigPath);
    let apiCalls = 0;
    const decisionsFetch = async () => {
      apiCalls += 1;
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.82, confidence: 0.82 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.78,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.8, confidence: 0.8 },
        },
        usage: { total_input_tokens: 90, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    const cand1 = makeCandidate({
      title: 'Add timeout tests for add helper',
      repoPath: repo,
      repoName: path.basename(repo),
    });
    const cand2 = makeCandidate({
      title: 'Add overflow guard for add helper',
      repoPath: repo,
      repoName: path.basename(repo),
    });

    // 1. Scan 1 uses the 1/1 daily call on cand1; cand2 is held unscored due to cap
    const s1 = await runSpeculativeScan({
      ...cfg,
      candidates: [cand1, cand2],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
    });
    assert.equal(apiCalls, 1);
    const p1After1 = s1.state.proposals.find((p) => p.fingerprint === cand1.fingerprint);
    const p2After1 = s1.state.proposals.find((p) => p.fingerprint === cand2.fingerprint);
    assert.equal(p1After1.decisionStatus, 'scored');
    assert.equal(p2After1.decisionStatus, 'budget_exhausted');
    assert.equal(p2After1.decision, null);

    // 2. Scan 2 while still at 1/1 cap (even with reuseExistingScores=false) MUST preserve cand1 as scored!
    const s2 = await runSpeculativeScan({
      ...cfg,
      candidates: [cand1],
      reuseExistingScores: false,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
    });
    assert.equal(apiCalls, 1);
    const p1After2 = s2.state.proposals.find((p) => p.fingerprint === cand1.fingerprint);
    assert.equal(p1After2.decisionStatus, 'scored', 'Cap exhaustion must never clobber an already-scored proposal');
    assert.ok(p1After2.decision);

    // 3. Raise cap to 10 and run scan with reuseExistingScores=true -> spends ONLY 1 call on cand2 (never re-charging cand1)
    saveUserConfig({ budget: { dailyDecisionCalls: 10 } }, cfg.userConfigPath);
    const s3 = await runSpeculativeScan({
      ...cfg,
      candidates: [cand1, cand2],
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
    });
    assert.equal(apiCalls, 2, 'Raising cap should score only unscored cand2 without re-paying for scored cand1');
    const p2After3 = s3.state.proposals.find((p) => p.fingerprint === cand2.fingerprint);
    assert.equal(p2After3.decisionStatus, 'scored');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Setup preferences (ignoreRepos/focus), manual Pin/Forget rules, and auto-distilling Taste Memory work end-to-end', async () => {
  const repoA = makeTempGitRepo();
  const repoIgnored = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-taste-brain-'));
  const cfg = makeTempConfigPaths();
  try {
    const repoAName = path.basename(repoA);
    const repoIgnName = path.basename(repoIgnored);
    fs.writeFileSync(path.join(repoIgnored, 'notes.js'), '// TODO: ignored repo should never be harvested\n');
    execFileSync('git', ['add', '.'], { cwd: repoIgnored, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Add ignored todo'], { cwd: repoIgnored, stdio: 'ignore' });

    const tx = path.join(brainDir, 'sess-taste1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(tx), { recursive: true });
    fs.writeFileSync(
      tx,
      JSON.stringify({
        type: 'USER_INPUT',
        content: `Inspect ${path.join(repoA, 'add.mjs')} for boundary bugs.`,
        created_at: new Date().toISOString(),
      }) + '\n',
    );

    // 1. Save setup preferences with ignoreRepos = [repoIgnName]
    const prefRes = updateSpeculativePreferences(
      {
        impactFocus: ['edge_case_tests', 'reliability_guards'],
        avoidWork: ['docs_copy'],
        focusRepos: [repoAName],
        ignoreRepos: [repoIgnName],
        customGuidance: 'Prefer fast deterministic unit tests.',
      },
      cfg,
    );
    assert.equal(prefRes.ok, true);
    assert.equal(prefRes.preferences.configured, true);
    assert.deepEqual(prefRes.preferences.ignoreRepos, [repoIgnName]);

    // 2. Ignored repo yields zero harvested candidates
    const ignScan = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repoIgnored,
      brainDir,
      ideator: false,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: async () => {
        throw new Error('Ignored repo should not trigger Decisions scoring');
      },
    });
    assert.equal(ignScan.harvestedCount, 0, 'Ignored repo TODOs must be excluded from harvesting');

    // 3. Add a manual pinned rule + test pin toggle + forget
    const added = addMemoryRule(
      { text: 'Always keep diffs under 150 lines when possible.', kind: 'prefer', repo: repoAName, pinned: true },
      cfg,
    );
    assert.equal(added.ok, true);
    assert.equal(added.rule.pinned, true);

    const addedTemp = addMemoryRule(
      { text: 'Temporary rule to forget.', kind: 'avoid', pinned: false },
      cfg,
    );
    assert.equal(addedTemp.ok, true);
    const pinnedToggle = pinMemoryRule(addedTemp.rule.id, true, cfg);
    assert.equal(pinnedToggle.rule.pinned, true);
    const forgotten = forgetMemoryRule(addedTemp.rule.id, cfg);
    assert.equal(forgotten.ok, true);
    assert.equal(forgotten.view.tasteMemory.rules.length, 1);

    // 4. Lower autoDistillEvery to 2, accumulate 2 rating signals, and verify runSpeculativeScan
    //    auto-distills Taste Memory, preserves the pinned rule, charges tokens, and injects the new rules!
    saveUserConfig({ memory: { autoDistillEvery: 2, maxRules: 8 } }, cfg.userConfigPath);
    const st = readState(cfg.statePath);
    st.proposals.push(
      { id: 'spec_sig1', fingerprint: 'fp-sig1', title: 'Add boundary test 1', repoName: repoAName, status: 'proposed', decisionStatus: 'scored', decision: { pAdopt: 0.8, lane: 'propose_only', reviewTax: 0.8 } },
      { id: 'spec_sig2', fingerprint: 'fp-sig2', title: 'Edit README typo', repoName: repoAName, status: 'proposed', decisionStatus: 'scored', decision: { pAdopt: 0.6, lane: 'propose_only', reviewTax: 0.8 } },
    );
    writeState(st, cfg.statePath);
    rateProposal('spec_sig1', 'up', cfg);
    rateProposal('spec_sig2', 'down', cfg);

    let distillCalls = 0;
    let ideatePrompts = [];
    let decisionPrompts = [];
    const multiIdeatorAgyExec = async (req) => {
      if (req.schema?.properties?.rules) {
        distillCalls += 1;
        return {
          conversation_id: `agy-distill-${distillCalls}`,
          status: 'SUCCESS',
          structured_output: {
            rules: [
              { kind: 'prefer', repo: repoAName, text: 'Favor boundary tests on arithmetic helpers.' },
              { kind: 'avoid', repo: '', text: 'Skip minor README typo proposals.' },
            ],
          },
          usage: { input_tokens: 280, cache_read_tokens: 0, output_tokens: 60 },
        };
      }
      ideatePrompts.push(req.prompt);
      return {
        conversation_id: 'agy-ideate-taste',
        status: 'SUCCESS',
        structured_output: {
          ideas: [
            {
              title: 'Add overflow test for add helper',
              repoName: repoAName,
              angle: 'branch_momentum',
              impactSummary:
                'Prevents silent arithmetic bugs on large numbers by guarding edge cases before merge, keeping core helpers dependable.',
              technicalNotes: 'Add unit tests in test.mjs for add.mjs.',
              files: ['add.mjs'],
              branchContext: 'main',
            },
          ],
          staleReviews: [],
        },
        usage: { input_tokens: 400, cache_read_tokens: 0, output_tokens: 120 },
      };
    };
    const decisionsFetch = async (_url, init) => {
      decisionPrompts.push(JSON.parse(init.body));
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.85, confidence: 0.85 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.7, confidence: 0.8 },
        },
        usage: { total_input_tokens: 100, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    const scan = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repoA,
      brainDir,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: multiIdeatorAgyExec,
    });
    assert.equal(distillCalls, 1, 'Auto-distillation should trigger once signalsSinceDistill >= autoDistillEvery');
    assert.equal(scan.view.tasteMemory.rules.length, 3, 'Pinned rule + 2 distilled auto rules should all be present');
    assert.ok(
      scan.view.tasteMemory.rules.some((r) => r.id === added.rule.id && r.pinned === true),
      'Pinned rule must survive auto-distillation verbatim',
    );
    assert.equal(scan.view.tasteMemory.signalsSinceDistill, 0);
    assert.equal(scan.view.budget.ideatorTokensUsed, 280 + 60 + 400 + 120);
    assert.match(ideatePrompts[0], /Favor boundary tests on arithmetic helpers/, 'Same scan ideator prompt must use freshly distilled rules');
    assert.ok(
      decisionPrompts.some((p) => p.input.some((b) => /Favor boundary tests on arithmetic helpers/.test(b.text))),
      'Same scan Decisions prompt must use freshly distilled rules',
    );

    // 5. On-demand refreshTasteMemory also preserves pinned rules and charges token usage (works with ZERO Gemini API key)
    const manualRefresh = await refreshTasteMemory({
      ...cfg,
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: multiIdeatorAgyExec,
    });
    assert.equal(manualRefresh.ok, true);
    assert.equal(distillCalls, 2);
    assert.ok(manualRefresh.rules.some((r) => r.id === added.rule.id && r.pinned === true));

    // 6. Pre-existing proposed proposal for an ignored repo is hidden from inbox view AND blocked from auto-build
    const stIgn = readState(cfg.statePath);
    stIgn.mode = 'auto-budget';
    stIgn.proposals.push({
      id: 'spec_preexisting_ign',
      fingerprint: 'fp-preexisting-ign',
      title: 'Auto-build candidate in ignored repo',
      repoName: repoIgnName,
      repoPath: repoIgnored,
      branchContext: 'main',
      status: 'proposed',
      decisionStatus: 'scored',
      decision: { pAdopt: 0.95, lane: 'auto_build', reviewTax: 0.2 },
      gate: { action: 'auto_build', reason: 'High confidence' },
    });
    writeState(stIgn, cfg.statePath);
    const autoScanIgn = await runSpeculativeScan({
      ...cfg,
      candidates: [],
      mode: 'auto-budget',
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      dispatchConversation: false,
    });
    assert.equal(
      autoScanIgn.autoBuiltCount,
      0,
      'Auto-budget scan must never launch a worktree for a repo listed in ignoreRepos',
    );
    assert.equal(
      autoScanIgn.view.activeProposals.some((p) => p.id === 'spec_preexisting_ign'),
      false,
      'Active inbox view must hide proposed items belonging to ignored repos',
    );

    // 7. Auto-distill API error records lastDistillAttemptAt and backs off for 60m instead of retrying every scan
    const stBackoff = readState(cfg.statePath);
    stBackoff.tasteMemory.signalCounter = stBackoff.tasteMemory.lastDistilledSignalCount + 3;
    stBackoff.tasteMemory.lastStatus = 'ok';
    stBackoff.tasteMemory.lastDistillAttemptAt = null;
    writeState(stBackoff, cfg.statePath);
    let failDistillCalls = 0;
    const failingDistillAgyExec = async (req) => {
      if (req.schema?.properties?.rules) {
        failDistillCalls += 1;
        return { exitCode: 1, stdout: '', stderr: 'boom' };
      }
      return multiIdeatorAgyExec(req);
    };
    const t0 = new Date('2026-12-10T12:00:00Z');
    await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repoA,
      brainDir,
      now: t0,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: failingDistillAgyExec,
    });
    assert.equal(failDistillCalls, 1);
    const t15 = new Date('2026-12-10T12:15:00Z');
    await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repoA,
      brainDir,
      now: t15,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: failingDistillAgyExec,
    });
    assert.equal(failDistillCalls, 1, 'Auto-distill error should back off for 60m instead of burning ideation calls every 15m');

    // 8. Filling all maxRules (8) slots with pinned rules returns SLOTS_FULL without evicting any pinned rule
    for (let i = 1; i <= 7; i += 1) {
      const r = addMemoryRule({ text: `Pinned invariant rule number ${i} stays locked.`, kind: 'prefer', pinned: true }, cfg);
      assert.equal(r.ok, true, `Pinned rule #${i} should fit`);
    }
    const beforeFull = readState(cfg.statePath).tasteMemory.rules;
    assert.equal(beforeFull.length, 8);
    assert.equal(beforeFull.filter((r) => r.pinned).length, 8);
    const ninth = addMemoryRule({ text: 'Ninth pinned rule must not evict existing pinned rules.', kind: 'prefer', pinned: true }, cfg);
    assert.equal(ninth.ok, false);
    assert.equal(ninth.code, 'SLOTS_FULL');
    const afterFull = readState(cfg.statePath).tasteMemory.rules;
    assert.deepEqual(
      afterFull.map((r) => r.id),
      beforeFull.map((r) => r.id),
      'Existing pinned rules must remain intact when slots are full',
    );
    let shouldNotCallDistill = 0;
    const fullDistill = await refreshTasteMemory({
      ...cfg,
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async () => {
        shouldNotCallDistill += 1;
        throw new Error('Should not call ideator when all memory slots are pinned');
      },
    });
    assert.equal(fullDistill.ok, false);
    assert.equal(fullDistill.code, 'SLOTS_FULL');
    assert.equal(shouldNotCallDistill, 0);
  } finally {
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoIgnored, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Watched project dependency graph, cycle detection, doc-sync preservation, and quiet-repo idle backfill work end-to-end', async () => {
  // 1. Pure dependency graph evaluation: unblocked vs blocked, unblocksCount, cascade unblock, and cycles
  const g1 = evaluateBacklogGraph([
    { id: 'blk_a', key: 'step-a', title: 'Step A foundation', dependsOn: [], status: 'todo', priority: 1 },
    { id: 'blk_b', key: 'step-b', title: 'Step B feature', dependsOn: ['step-a'], status: 'todo', priority: 1 },
    { id: 'blk_c', key: 'step-c', title: 'Step C polish', dependsOn: ['step-b'], status: 'todo', priority: 2 },
    { id: 'blk_x', key: 'cyc-x', title: 'Cycle X', dependsOn: ['cyc-y'], status: 'todo', priority: 2 },
    { id: 'blk_y', key: 'cyc-y', title: 'Cycle Y', dependsOn: ['cyc-x'], status: 'todo', priority: 2 },
    { id: 'blk_m', key: 'missing-dep', title: 'Missing dep item', dependsOn: ['does-not-exist'], status: 'todo', priority: 1 },
  ]);
  assert.equal(g1.readyItems.length, 1);
  assert.equal(g1.readyItems[0].key, 'step-a');
  assert.equal(g1.readyItems[0].unblocksCount, 1);
  assert.equal(g1.blockedItems.length, 5);
  assert.equal(g1.items.find((i) => i.key === 'cyc-x').cycleDetected, true);
  assert.equal(g1.items.find((i) => i.key === 'cyc-y').cycleDetected, true);
  const missingItem = g1.items.find((i) => i.key === 'missing-dep');
  assert.equal(missingItem.effectiveStatus, 'blocked', 'Missing prerequisite key must block instead of showing ready');
  assert.equal(missingItem.blockedBy[0].status, 'unresolved');

  // Marking Step A done unblocks Step B (while Step C remains blocked on Step B)
  const g2 = evaluateBacklogGraph([
    { id: 'blk_a', key: 'step-a', title: 'Step A foundation', dependsOn: [], status: 'done', priority: 1 },
    { id: 'blk_b', key: 'step-b', title: 'Step B feature', dependsOn: ['step-a'], status: 'todo', priority: 1 },
    { id: 'blk_c', key: 'step-c', title: 'Step C polish', dependsOn: ['step-b'], status: 'todo', priority: 2 },
  ]);
  assert.deepEqual(
    g2.readyItems.map((i) => i.key),
    ['step-b'],
  );
  assert.deepEqual(
    g2.blockedItems.map((i) => i.key),
    ['step-c'],
  );

  // 2. End-to-end quiet watched repo idle backfill with zero recent transcripts!
  const quietRepo = makeTempGitRepo();
  const emptyBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-empty-brain-'));
  const cfg = makeTempConfigPaths();
  try {
    fs.mkdirSync(path.join(quietRepo, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(quietRepo, 'docs', 'STATUS.md'),
      '# Roadmap\n- Phase 1: Ship target bay (ready now)\n- Phase 2: Ship Nerf co-op (depends on Phase 1)\n',
    );
    execFileSync('git', ['add', '.'], { cwd: quietRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Add STATUS roadmap'], { cwd: quietRepo, stdio: 'ignore' });

    // Adding an item before registering the repo must fail with NOT_FOUND (no ghost entries)
    const unwatchedAdd = addBacklogItem(quietRepo, { title: 'Ghost item before watch' }, cfg);
    assert.equal(unwatchedAdd.ok, false);
    assert.equal(unwatchedAdd.code, 'NOT_FOUND');

    const reg = registerBacklogRepo(quietRepo, cfg);
    assert.equal(reg.ok, true);
    assert.equal(reg.view.backlog.watchedCount, 1);

    // Add a manual pinned item to verify doc sync preserves it verbatim
    const manual = addBacklogItem(
      quietRepo,
      { title: 'Audit custom controller calibration', priority: 3, pinned: true },
      cfg,
    );
    assert.equal(manual.ok, true);

    let extractCalls = 0;
    const backlogAgyExec = async (req) => {
      if (req.schema?.properties?.items) {
        extractCalls += 1;
        return {
          conversation_id: `agy-backlog-${extractCalls}`,
          status: 'SUCCESS',
          structured_output: {
            items: [
              {
                key: 'phase1-target-bay',
                title: 'Ship Phase 1 Target Bay',
                summary: 'Promotes the target bay prototype to kiosk-ready and unblocks Phase 2.',
                technicalNotes: 'Run rater checks against docs/STATUS.md targets.',
                sourceDoc: 'docs/STATUS.md',
                files: ['docs/STATUS.md'],
                dependsOn: [],
                priority: 1,
                status: 'todo',
              },
              {
                key: 'phase2-nerf-coop',
                title: 'Ship Phase 2 Nerf Co-Op',
                summary: 'Adds asymmetric Nerf multiplayer modes after Phase 1 lands.',
                technicalNotes: 'Implement multi-track vision after target bay.',
                sourceDoc: 'docs/STATUS.md',
                files: ['docs/STATUS.md'],
                dependsOn: ['phase1-target-bay'],
                priority: 2,
                status: 'todo',
              },
            ],
          },
          usage: { input_tokens: 320, cache_read_tokens: 0, output_tokens: 90 },
        };
      }
      return {
        conversation_id: 'agy-empty-ideas',
        status: 'SUCCESS',
        structured_output: { ideas: [], staleReviews: [] },
        usage: { input_tokens: 50, output_tokens: 10 },
      };
    };

    const scoredPrompts = [];
    const decisionsFetch = async (_url, init) => {
      scoredPrompts.push(JSON.parse(init.body));
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.86, confidence: 0.85 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.7, confidence: 0.8 },
        },
        usage: { total_input_tokens: 110, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    // First scan: quiet repo has ZERO recent chats, yet idle backfill syncs docs & surfaces ONLY unblocked items!
    const scan1 = await runSpeculativeScan({
      ...cfg,
      brainDir: emptyBrain,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: backlogAgyExec,
    });
    assert.equal(extractCalls, 1, 'First scan should extract dependency register from docs/STATUS.md');
    assert.ok(scan1.backlogCount >= 1);
    assert.ok(
      scan1.view.activeProposals.some((p) => p.backlogKey === 'phase1-target-bay' && p.unblocksCount === 1),
      'Unblocked Phase 1 item should be proposed with unblocksCount=1',
    );
    assert.equal(
      scan1.view.activeProposals.some((p) => p.backlogKey === 'phase2-nerf-coop'),
      false,
      'Blocked Phase 2 item must NOT be proposed while Phase 1 is incomplete',
    );
    assert.ok(
      scoredPrompts.some((p) => p.input[0].text.includes('Dependency impact: Unblocks 1 downstream project item')),
      'Decisions API prompt should receive unblocksCount impact metadata',
    );
    // Manual pinned item survived doc sync verbatim
    const regView = scan1.view.backlog.registeredRepos[0];
    assert.ok(regView.items.some((i) => i.id === manual.item.id && i.pinned === true));

    // Second scan with unchanged docs/HEAD uses sourceHash cache (extractCalls stays 1!)
    await runSpeculativeScan({
      ...cfg,
      brainDir: emptyBrain,
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: backlogAgyExec,
    });
    assert.equal(extractCalls, 1, 'Unchanged docs and HEAD must hit sourceHash cache');

    // Failed manual sync must preserve existing synced items instead of wiping them
    const failSync = await syncRepoBacklog(quietRepo, {
      ...cfg,
      force: true,
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'transient error',
      }),
    });
    assert.equal(failSync.ok, false);
    assert.equal(
      failSync.view.backlog.registeredRepos[0].items.length,
      3,
      'Failed doc sync must preserve all previously synced and manual items',
    );

    // Mark Phase 1 done -> old Phase 1 proposal becomes stale, Phase 2 becomes unblocked and proposed on next scan!
    const doneRes = updateBacklogItem(quietRepo, 'phase1-target-bay', { status: 'done' }, cfg);
    assert.equal(doneRes.ok, true);
    assert.equal(
      doneRes.view.staleProposals.some((p) => p.backlogKey === 'phase1-target-bay'),
      true,
      'Marking a backlog item done should move its active proposed card to stale review',
    );
    const p2AfterDone = doneRes.view.backlog.registeredRepos[0].items.find((i) => i.key === 'phase2-nerf-coop');
    assert.equal(p2AfterDone.effectiveStatus, 'ready', 'Completing Phase 1 must immediately unblock Phase 2');

    // Force doc re-sync preserves user-marked `done` status on Phase 1 (and needs zero Gemini API key)!
    const resync = await syncRepoBacklog(quietRepo, {
      ...cfg,
      force: true,
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: backlogAgyExec,
    });
    assert.equal(resync.ok, true);
    assert.equal(
      resync.items.find((i) => i.key === 'phase1-target-bay').status,
      'done',
      'Re-syncing docs must preserve user-marked done status',
    );

    const scan3 = await runSpeculativeScan({
      ...cfg,
      brainDir: emptyBrain,
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: decisionsFetch,
      agyExecImpl: backlogAgyExec,
    });
    assert.ok(
      scan3.view.activeProposals.some((p) => p.backlogKey === 'phase2-nerf-coop'),
      'Newly unblocked Phase 2 item should now be proposed automatically on scan',
    );

    // Ignoring the watched repo in preferences immediately suppresses its backlog proposals and idle backfill
    const ignRes = updateSpeculativePreferences({ ignoreRepos: [path.basename(quietRepo)] }, cfg);
    assert.equal(ignRes.ok, true);
    assert.equal(ignRes.view.backlog.registeredRepos[0].ignored, true);
    assert.equal(ignRes.view.activeProposals.some((p) => p.backlogKey === 'phase2-nerf-coop'), false);

    // Cleanup: remove item & unregister repo
    const rmItem = removeBacklogItem(quietRepo, manual.item.id, cfg);
    assert.equal(rmItem.ok, true);
    const unreg = unregisterBacklogRepo(quietRepo, cfg);
    assert.equal(unreg.ok, true);
    assert.equal(unreg.view.backlog.watchedCount, 0);

    // 3. Partial manifest fallback marks lastStatus='partial' with warning instead of silently caching 'ok'
    fs.mkdirSync(path.join(quietRepo, '.speculative'), { recursive: true });
    fs.writeFileSync(
      path.join(quietRepo, '.speculative', 'backlog.json'),
      JSON.stringify({ items: [{ key: 'm1', title: 'Manifest item 1', dependsOn: [], priority: 1 }] }),
    );
    registerBacklogRepo(quietRepo, cfg);
    const partialRes = await syncRepoBacklog(quietRepo, {
      ...cfg,
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'overloaded',
      }),
    });
    assert.equal(partialRes.ok, true);
    assert.equal(partialRes.partial, true);
    assert.equal(partialRes.view.backlog.registeredRepos[0].lastStatus, 'partial');
    assert.ok(partialRes.view.backlog.registeredRepos[0].lastError.length > 0);
    assert.equal(partialRes.view.backlog.registeredRepos[0].ambientSummary.docsCount >= 1, true);
  } finally {
    fs.rmSync(quietRepo, { recursive: true, force: true });
    fs.rmSync(emptyBrain, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Silent Flush catches an untracked failing test inside a brand-new directory with no root test suite', async () => {
  // Monorepo-style repo with NO root package.json (detectTestCommand returns ''), only a subpackage
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-untracked-dir-'));
  const cfg = makeTempConfigPaths();
  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
    fs.mkdirSync(path.join(repo, 'plugins', 'sub', 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'plugins', 'sub', 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'plugins', 'sub', 'package.json'),
      JSON.stringify({ name: 'sub', scripts: { test: 'node --test test/*.test.mjs' } }),
    );
    fs.writeFileSync(path.join(repo, 'plugins', 'sub', 'scripts', 'core.mjs'), 'export const val = 1;\n');
    fs.writeFileSync(
      path.join(repo, 'plugins', 'sub', 'test', 'existing.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('passes', () => { assert.equal(1, 1); });\n",
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init subpackage'], { cwd: repo, stdio: 'ignore' });

    const proposal = makeCandidate({
      title: 'Add regression tests for core in subpackage',
      repoPath: repo,
      repoName: path.basename(repo),
      files: ['plugins/sub/scripts/core.mjs'],
      targetedTestCommand: 'node --test plugins/sub/test/existing.test.mjs',
      evidence: 'Add tests for core',
    });
    const state = readState(cfg.statePath);
    const nextState = upsertProposals(state, [{ ...proposal, status: 'proposed' }]);
    writeState(nextState, cfg.statePath);
    const propId = nextState.proposals[0].id;

    const built = await launchSpeculativeBuild(propId, {
      ...cfg,
      force: true,
      dispatchConversation: false,
    });
    assert.equal(built.ok, true);

    // Builder adds an UNTRACKED failing test inside a brand-new directory `plugins/sub/test2/`
    // (without `git status --porcelain -uall`, git collapses this to `?? plugins/sub/test2/`!)
    fs.mkdirSync(path.join(built.worktreePath, 'plugins', 'sub', 'test2'), { recursive: true });
    fs.writeFileSync(
      path.join(built.worktreePath, 'plugins', 'sub', 'test2', 'new.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails', () => { assert.equal(1, 2); });\n",
    );

    const held = flushWorktreeForProposal(propId, cfg);
    assert.equal(held.ok, false, 'Untracked failing test in new directory must fail verification');
    assert.equal(held.outcome, 'needs_attention');
    assert.equal(held.proposal?.build?.holdKind, 'test_failed');
    assert.equal(held.verification.flushed, false);
    assert.equal(fs.existsSync(built.worktreePath), true, 'Worktree must be preserved as alert by default');

    const flushed = flushWorktreeForProposal(propId, { ...cfg, preserveOnFailure: false });
    assert.equal(flushed.ok, false, 'Explicit preserveOnFailure: false must flush red');
    assert.equal(flushed.outcome, 'flushed_red');
    assert.equal(flushed.verification.flushed, true);
    assert.equal(fs.existsSync(built.worktreePath), false, 'Worktree must be deleted when preserveOnFailure is false');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Silent Flush batches >6 new test files and fails closed on unexecutable test paths when no root suite exists', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-batch-failclosed-'));
  const cfg = makeTempConfigPaths();
  try {
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
    fs.mkdirSync(path.join(repo, 'plugins', 'sub', 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'plugins', 'sub', 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'plugins', 'sub', 'package.json'),
      JSON.stringify({ name: 'sub', scripts: { test: 'node --test test/*.test.mjs' } }),
    );
    fs.writeFileSync(path.join(repo, 'plugins', 'sub', 'scripts', 'core.mjs'), 'export const val = 1;\n');
    fs.writeFileSync(
      path.join(repo, 'plugins', 'sub', 'test', 'existing.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.equal(1, 1); });\n",
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init subpackage'], { cwd: repo, stdio: 'ignore' });

    const makeBuiltProposal = async (title) => {
      const p = makeCandidate({
        title,
        repoPath: repo,
        repoName: path.basename(repo),
        files: ['plugins/sub/scripts/core.mjs'],
        targetedTestCommand: 'node --test plugins/sub/test/existing.test.mjs',
        evidence: title,
      });
      const st = upsertProposals(readState(cfg.statePath), [{ ...p, status: 'proposed' }]);
      writeState(st, cfg.statePath);
      const propId = st.proposals.find((x) => x.title === title).id;
      const built = await launchSpeculativeBuild(propId, {
        ...cfg,
        force: true,
        dispatchConversation: false,
      });
      assert.equal(built.ok, true);
      return { propId, built };
    };

    // Case 1 (R4 Case G): 6 passing + 1 broken new test file (=7 total > MAX_TARGETED_FILES) -> MUST flush red
    const { propId: idG, built: builtG } = await makeBuiltProposal('Add 7 subpackage tests with 1 broken');
    fs.mkdirSync(path.join(builtG.worktreePath, 'plugins', 'sub', 't2'), { recursive: true });
    for (let i = 1; i <= 6; i += 1) {
      fs.writeFileSync(
        path.join(builtG.worktreePath, 'plugins', 'sub', 't2', `pass_${i}.test.mjs`),
        `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('p${i}', () => { assert.equal(1, 1); });\n`,
      );
    }
    fs.writeFileSync(
      path.join(builtG.worktreePath, 'plugins', 'sub', 't2', 'broken_7.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken', () => { assert.equal(1, 2); });\n",
    );
    const resG = flushWorktreeForProposal(idG, cfg);
    assert.equal(resG.ok, false, '7th broken test file must be executed via batching and alert as test_failed');
    assert.equal(resG.outcome, 'needs_attention');
    assert.equal(resG.proposal?.build?.holdKind, 'test_failed');
    assert.equal(fs.existsSync(builtG.worktreePath), true);

    // Case 2 (control): 7 passing new test files -> MUST pass ready_branch
    const { propId: idPass, built: builtPass } = await makeBuiltProposal('Add 7 passing subpackage tests');
    fs.mkdirSync(path.join(builtPass.worktreePath, 'plugins', 'sub', 't3'), { recursive: true });
    for (let i = 1; i <= 7; i += 1) {
      fs.writeFileSync(
        path.join(builtPass.worktreePath, 'plugins', 'sub', 't3', `ok_${i}.test.mjs`),
        `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok${i}', () => { assert.equal(1, 1); });\n`,
      );
    }
    const resPass = flushWorktreeForProposal(idPass, cfg);
    assert.equal(resPass.ok, true, 'All 7 passing batched test files should reach ready_branch');
    assert.equal(resPass.outcome, 'ready_branch');

    // Case 3 (R4 Case D5): broken test inside a directory with spaces -> MUST fail closed as needs_attention alert (never false-green, worktree preserved)
    const { propId: idSpace, built: builtSpace } = await makeBuiltProposal('Add test in spaced directory');
    fs.mkdirSync(path.join(builtSpace.worktreePath, 'plugins', 'sub', 'my tests'), { recursive: true });
    fs.writeFileSync(
      path.join(builtSpace.worktreePath, 'plugins', 'sub', 'my tests', 'broken.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('broken', () => { assert.equal(1, 2); });\n",
    );
    const resSpace = flushWorktreeForProposal(idSpace, cfg);
    assert.equal(resSpace.ok, false, 'Unexecutable test path with spaces must fail closed without promoting');
    assert.equal(resSpace.outcome, 'needs_attention');
    assert.equal(resSpace.proposal?.build?.holdKind, 'uncovered_tests');
    assert.match(resSpace.verification.reason, /could not be automatically executed/i);
    assert.equal(fs.existsSync(builtSpace.worktreePath), true, 'Worktree must be preserved on uncovered tests alert');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Build queue enforces maxConcurrentBuilds (2) with unified daily token limit, supports promote/unqueue, and protects queued proposals across rescans', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  const emptyBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-queue-brain-'));
  try {
    const st = readState(cfg.statePath);
    for (let i = 1; i <= 4; i += 1) {
      st.proposals.push({
        id: `spec_q000000${i}`,
        fingerprint: `fp-q-${i}`,
        slug: `queue-item-${i}`,
        title: `Queue item ${i}`,
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
        decision: {
          pAdopt: 0.9,
          lane: 'auto_build',
          laneProbabilities: { auto_build: 0.88, propose_only: 0.1, skip: 0.02 },
          reviewTax: 0.4,
        },
        gate: { action: 'auto_build', effectivePAdopt: 0.88, expectedValue: 0.8, reason: 'Ready' },
      });
    }
    writeState(st, cfg.statePath);

    const baseOpts = { ...cfg, env: {}, dispatchConversation: false };
    // Defaults: maxConcurrentBuilds=2, buildsCap=null (retired), dailyTokenEstimateCap=400000
    const initView = buildViewPayload(readState(cfg.statePath), loadConfig(cfg), {});
    assert.equal(initView.budget.maxConcurrentBuilds, 2);
    assert.equal(initView.budget.buildsCap, null);
    assert.equal(initView.budget.buildsRemaining, null);
    assert.equal(initView.budget.tokensCap, 400000);
    assert.equal(initView.budget.tokenLimitOverflow, 'drop');
    assert.equal(initView.budget.concurrentSlotsRemaining, 2);

    // 1st and 2nd builds launch immediately
    const b1 = await launchSpeculativeBuild('spec_q0000001', { ...baseOpts, enqueueIfBusy: true });
    assert.equal(b1.ok, true);
    assert.equal(b1.queued, false);
    assert.equal(b1.view.budget.runningBuilds, 1);

    const b2 = await launchSpeculativeBuild('spec_q0000002', { ...baseOpts, enqueueIfBusy: true });
    assert.equal(b2.ok, true);
    assert.equal(b2.queued, false);
    assert.equal(b2.view.budget.runningBuilds, 2);
    assert.equal(b2.view.budget.concurrentSlotsRemaining, 0);
    assert.equal(b2.view.budget.buildsUsed, 2);
    assert.equal(b2.view.budget.buildsRemaining, null);

    // 3rd build with enqueueIfBusy:false fails with CONCURRENCY_LIMIT
    const b3Fail = await launchSpeculativeBuild('spec_q0000003', { ...baseOpts, enqueueIfBusy: false });
    assert.equal(b3Fail.ok, false);
    assert.equal(b3Fail.code, 'CONCURRENCY_LIMIT');

    // 3rd and 4th builds with enqueueIfBusy:true queue in FIFO order (#1, #2)
    const b3 = await launchSpeculativeBuild('spec_q0000003', { ...baseOpts, enqueueIfBusy: true });
    assert.equal(b3.ok, true);
    assert.equal(b3.queued, true);
    assert.equal(b3.queuePosition, 1);
    assert.equal(b3.proposal.queue.priority, 'manual');

    const b4 = await launchSpeculativeBuild('spec_q0000004', { ...baseOpts, enqueueIfBusy: true });
    assert.equal(b4.ok, true);
    assert.equal(b4.queued, true);
    assert.equal(b4.queuePosition, 2);
    assert.equal(b4.view.counts.queued, 2);
    assert.deepEqual(
      b4.view.buildQueue.items.map((x) => x.id),
      ['spec_q0000003', 'spec_q0000004'],
    );

    // Promote #2 (spec_q0000004) to front (#1)
    const prom = promoteQueuedBuild('spec_q0000004', baseOpts);
    assert.equal(prom.ok, true);
    assert.equal(prom.queuePosition, 1);
    assert.deepEqual(
      prom.view.buildQueue.items.map((x) => x.id),
      ['spec_q0000004', 'spec_q0000003'],
    );

    // Queued proposals survive markProposalsStale (while proposed items in the same call ARE marked stale)
    const stateWithExtra = readState(cfg.statePath);
    stateWithExtra.proposals.push({
      id: 'spec_q0000009',
      fingerprint: 'fp-q-9',
      slug: 'proposed-stale-target',
      title: 'Proposed item that should go stale',
      repoPath: repo,
      repoName: path.basename(repo),
      status: 'proposed',
    });
    const staleTry = markProposalsStale(stateWithExtra, [
      { proposalId: 'spec_q0000004', reason: 'Should not mark queued stale' },
      { proposalId: 'spec_q0000009', reason: 'Superseded proposed item' },
    ]);
    assert.deepEqual(staleTry.markedIds, ['spec_q0000009']);
    assert.equal(
      staleTry.state.proposals.find((p) => p.id === 'spec_q0000004').status,
      'queued',
    );
    assert.equal(
      staleTry.state.proposals.find((p) => p.id === 'spec_q0000009').status,
      'stale',
    );

    // Unqueue returns item cleanly to proposed
    const unq = unqueueSpeculativeBuild('spec_q0000003', baseOpts);
    assert.equal(unq.ok, true);
    assert.equal(unq.proposal.status, 'proposed');
    assert.equal(unq.proposal.queue, undefined);
    assert.equal(unq.view.counts.queued, 1);
    assert.deepEqual(
      unq.view.buildQueue.items.map((x) => x.id),
      ['spec_q0000004'],
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(emptyBrain, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Auto-budget overflow queues behind manual approvals and drains manual items first', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-overflow-brain-'));
  const decisionsStub = await startDecisionsStub(0.92, 'auto_build', 0.4);
  try {
    // Write 1 TODO in repo so runSpeculativeScan harvests a qualifying auto-build candidate
    fs.writeFileSync(
      path.join(repo, 'index.mjs'),
      'export const add = (a, b) => a + b;\n// TODO: add overflow bounds check unit test\n',
    );
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add todo'], { cwd: repo, stdio: 'ignore' });

    setSpeculativeMode('auto-budget', cfg);
    const st = readState(cfg.statePath);
    for (let i = 1; i <= 3; i += 1) {
      st.proposals.push({
        id: `spec_m000000${i}`,
        fingerprint: `fp-m-${i}`,
        slug: `manual-item-${i}`,
        title: `Manual item ${i}`,
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
        decision: {
          pAdopt: 0.9,
          lane: 'auto_build',
          laneProbabilities: { auto_build: 0.88, propose_only: 0.1, skip: 0.02 },
          reviewTax: 0.4,
        },
        gate: { action: 'auto_build', effectivePAdopt: 0.88, expectedValue: 0.8, reason: 'Ready' },
      });
    }
    writeState(st, cfg.statePath);

    const env = {
      GEMINI_API_KEY: 'test-key',
      SPECULATIVE_DEV_DECISIONS_URL: decisionsStub.url,
    };
    // Fill both concurrent slots + enqueue 1 manual item (#1)
    assert.equal(
      (await launchSpeculativeBuild('spec_m0000001', { ...cfg, env, dispatchConversation: false })).ok,
      true,
    );
    assert.equal(
      (await launchSpeculativeBuild('spec_m0000002', { ...cfg, env, dispatchConversation: false })).ok,
      true,
    );
    const manualQueued = await launchSpeculativeBuild('spec_m0000003', {
      ...cfg,
      env,
      enqueueIfBusy: true,
      dispatchConversation: false,
    });
    assert.equal(manualQueued.queued, true);
    assert.equal(manualQueued.queuePosition, 1);

    // Run auto-budget scan while both concurrent slots are full (daily budget still has 6 remaining)
    const scanRes = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      env,
      ideator: { enabled: false },
      dispatchConversation: false,
    });
    const queueItems = scanRes.view.buildQueue.items;
    assert.ok(queueItems.length >= 2, `Expected manual + auto-queued overflow, got ${queueItems.length}`);
    assert.equal(queueItems[0].id, 'spec_m0000003');
    assert.equal(queueItems[0].priority, 'manual');
    const autoItem = queueItems.find((q) => q.priority === 'auto');
    assert.ok(autoItem, 'Expected auto-budget overflow candidate queued behind manual');
    assert.ok(autoItem.position > queueItems[0].position);

    // Free 1 slot by discarding spec_m0000001, then drain -> manual item launches BEFORE auto item
    assert.equal(discardProposal('spec_m0000001', { ...cfg, env }).ok, true);
    const drain1 = await drainBuildQueue({ ...cfg, env, dispatchConversation: false });
    assert.equal(drain1.launchedCount, 1);
    assert.equal(drain1.launched[0].proposal.id, 'spec_m0000003');
    assert.equal(drain1.view.buildQueue.items[0].id, autoItem.id);

    // Free another slot -> auto item now launches
    assert.equal(discardProposal('spec_m0000002', { ...cfg, env }).ok, true);
    const drain2 = await drainBuildQueue({ ...cfg, env, dispatchConversation: false });
    assert.equal(drain2.launchedCount, 1);
    assert.equal(drain2.launched[0].proposal.id, autoItem.id);
    assert.equal(drain2.view.counts.queued, 0);
  } finally {
    await decisionsStub.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('pollActiveBuildsAndDrain auto-verifies idle dispatched builders, drains next queued build, and avoids empty_diff spin-loop', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  let convStates = {};
  let getConvCalls = 0;

  // Stub Antigravity Language Server for CreateConversation & GetConversation
  let nextConvSeq = 1;
  const lsServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        const id = `conv-builder-${nextConvSeq++}`;
        convStates[id] = { runState: 'RUN_STATE_RUNNING', updateTime: '2026-06-01T00:00:05.000Z' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { id } }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        getConvCalls += 1;
        const st = convStates[body.conversationId] || { runState: 'RUN_STATE_RUNNING', updateTime: '' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { conversationId: body.conversationId, state: st } }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${lsServer.address().port}`;

  try {
    const env = {
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    };
    const st = readState(cfg.statePath);
    for (let i = 1; i <= 3; i += 1) {
      st.proposals.push({
        id: `spec_p000000${i}`,
        fingerprint: `fp-p-${i}`,
        slug: `poll-item-${i}`,
        title: `Poll item ${i}`,
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      });
    }
    writeState(st, cfg.statePath);

    // Launch 2 dispatched builds + enqueue 3rd
    const b1 = await launchSpeculativeBuild('spec_p0000001', { ...cfg, env, enqueueIfBusy: true });
    const b2 = await launchSpeculativeBuild('spec_p0000002', { ...cfg, env, enqueueIfBusy: true });
    const b3 = await launchSpeculativeBuild('spec_p0000003', { ...cfg, env, enqueueIfBusy: true });
    assert.equal(b1.dispatchStatus, 'dispatched');
    assert.equal(b2.dispatchStatus, 'dispatched');
    assert.equal(b3.queued, true);

    // Poll while both builders are RUN_STATE_RUNNING -> nothing verified, nothing drained
    const pollRunning = await pollActiveBuildsAndDrain({ ...cfg, env, minAgeMs: 0 });
    assert.equal(pollRunning.verified.length, 0);
    assert.equal(pollRunning.drained.length, 0);

    // Builder 2 goes idle with NO edits -> autoVerifyStatus='empty_diff', does not verify or release slot
    convStates[b2.conversationId] = {
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-06-01T00:01:00.000Z',
    };
    const pollEmpty1 = await pollActiveBuildsAndDrain({ ...cfg, env, minAgeMs: 0 });
    assert.equal(pollEmpty1.verified.length, 0);
    assert.equal(pollEmpty1.changed, true);
    const p2AfterEmpty = pollEmpty1.state.proposals.find((p) => p.id === 'spec_p0000002');
    assert.equal(p2AfterEmpty.status, 'building');
    assert.equal(p2AfterEmpty.build.autoVerifyStatus, 'empty_diff');

    // Polling again with IDENTICAL updateTime must not re-run verification / spin-loop
    const pollEmpty2 = await pollActiveBuildsAndDrain({ ...cfg, env, minAgeMs: 0 });
    assert.equal(pollEmpty2.changed, false);
    assert.equal(pollEmpty2.verified.length, 0);

    // Builder 1 writes a clean green change and transitions to RUN_STATE_IDLE
    fs.writeFileSync(path.join(b1.worktreePath, 'feature.mjs'), 'export const ok = true;\n');
    convStates[b1.conversationId] = {
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-06-01T00:02:00.000Z',
    };
    const pollDone = await pollActiveBuildsAndDrain({ ...cfg, env, minAgeMs: 0 });
    assert.equal(pollDone.verified.length, 1);
    assert.equal(pollDone.verified[0].id, 'spec_p0000001');
    assert.equal(pollDone.verified[0].outcome, 'ready_branch');
    assert.equal(pollDone.drained.length, 1);
    assert.equal(pollDone.drained[0].proposal.id, 'spec_p0000003');
    assert.equal(
      pollDone.state.proposals.find((p) => p.id === 'spec_p0000001').status,
      'ready_branch',
    );
    assert.equal(
      pollDone.state.proposals.find((p) => p.id === 'spec_p0000003').status,
      'building',
    );
    assert.equal(pollDone.view.counts.queued, 0);
    assert.ok(getConvCalls >= 4);
  } finally {
    await new Promise((r) => lsServer.close(r));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('proposedAt stays immutable across rescans while spawning sessions merge and legacy shortIds enrich from state.sessions', () => {
  const t1 = new Date('2026-12-10T14:00:00.000Z');
  const t2 = new Date('2026-12-11T09:30:00.000Z');
  let state = emptyState(t1);
  const config = loadConfig({ userConfigPath: path.join(os.tmpdir(), 'nonexistent-spec-prov-cfg.json') });

  const fullA = 'e7f8d6e1-aaaa-4bbb-8ccc-111111111111';
  const fullB = '563990a9-bbbb-4ccc-8ddd-222222222222';
  const ambig1 = 'ambig123-1111-4111-8111-111111111111';
  const ambig2 = 'ambig123-2222-4222-8222-222222222222';

  state = recordSessionObservation(state, {
    conversationId: fullA,
    workspaceRoot: '/tmp/agent-skills',
    lastUserInput: 'Add timestamps and session provenance to speculative proposals',
    observedAt: '2026-12-10T13:55:00.000Z',
  });
  state = recordSessionObservation(state, {
    conversationId: fullA,
    workspaceRoot: '/tmp/agent-skills',
    lastUserInput: '3',
    observedAt: '2026-12-10T13:50:00.000Z',
  });
  state = recordSessionObservation(state, {
    conversationId: fullB,
    workspaceRoot: '/tmp/agent-skills',
    lastUserInput: 'Wire multi-session provenance chips in the sidecar UI',
    observedAt: '2026-12-11T09:20:00.000Z',
  });
  state = recordSessionObservation(state, {
    conversationId: ambig1,
    workspaceRoot: '/tmp/agent-skills',
    lastUserInput: 'First ambiguous prefix session',
    observedAt: '2026-12-11T08:00:00.000Z',
  });
  state = recordSessionObservation(state, {
    conversationId: ambig2,
    workspaceRoot: '/tmp/agent-skills',
    lastUserInput: 'Second ambiguous prefix session',
    observedAt: '2026-12-11T08:05:00.000Z',
  });
  const obsA = state.sessions.find((s) => s.conversationId === fullA);
  assert.equal(obsA.label, 'Add timestamps and session provenance to speculative proposals');
  assert.equal(obsA.observedAt, '2026-12-10T13:55:00.000Z');

  const candSessionA = makeCandidate({
    title: 'Add session provenance timeline to proposal cards',
    sourceKind: 'assistant_next_step',
    conversationId: fullA,
    repoPath: '/tmp/agent-skills',
    repoName: 'agent-skills',
    technicalNotes: "What's new: render proposedAt and session chips on cards in ui/index.html.",
  });
  const candCodeTodo = makeCandidate({
    title: 'Resolve retry backoff TODO in queue dispatcher',
    sourceKind: 'repo_todo',
    repoPath: '/tmp/agent-skills',
    repoName: 'agent-skills',
    technicalNotes: "What's new: add exponential backoff jitter at scripts/runner.mjs:42.",
  });
  state = upsertProposals(
    state,
    [
      { ...candSessionA, decision: { pAdopt: 0.72, reviewTax: 0.6, lane: 'propose_only' }, decisionStatus: 'scored', gate: { action: 'propose', effectivePAdopt: 0.72 } },
      { ...candCodeTodo, decision: { pAdopt: 0.65, reviewTax: 0.5, lane: 'propose_only' }, decisionStatus: 'scored', gate: { action: 'propose', effectivePAdopt: 0.65 } },
    ],
    { now: t1 },
  );

  state.proposals.push(
    {
      id: 'spec_legacy01',
      fingerprint: 'legacy01abcdef',
      title: 'Legacy proposal with only shortId and createdAt',
      status: 'proposed',
      sourceKind: 'creative_synthesis',
      angle: 'creative_leverage',
      conversationId: 'e7f8d6e1',
      linkedSessionIds: ['e7f8d6e1'],
      repoPath: '/tmp/agent-skills',
      repoName: 'agent-skills',
      createdAt: '2026-12-09T11:00:00.000Z',
      updatedAt: '2026-12-09T11:00:00.000Z',
    },
    {
      id: 'spec_ambig001',
      fingerprint: 'ambig001abcdef',
      title: 'Legacy proposal with ambiguous 8-char prefix',
      status: 'proposed',
      sourceKind: 'creative_synthesis',
      conversationId: 'ambig123',
      linkedSessionIds: ['ambig123'],
      repoPath: '/tmp/agent-skills',
      repoName: 'agent-skills',
      createdAt: '2026-12-09T12:00:00.000Z',
      updatedAt: '2026-12-09T12:00:00.000Z',
    },
  );

  const candSessionB = makeCandidate({
    title: 'Add session provenance timeline to proposal cards',
    sourceKind: 'cross_session_synthesis',
    angle: 'cross_session_pattern',
    conversationId: fullB,
    linkedSessionIds: ['563990a9'],
    repoPath: '/tmp/agent-skills',
    repoName: 'agent-skills',
    technicalNotes: "What's new: render proposedAt and multi-session chips on cards in ui/index.html.",
  });
  state = upsertProposals(
    state,
    [
      { ...candSessionB, decision: { pAdopt: 0.78, reviewTax: 0.6, lane: 'propose_only' }, decisionStatus: 'scored', gate: { action: 'propose', effectivePAdopt: 0.78 } },
    ],
    { now: t2 },
  );

  const view = buildViewPayload(state, config, {});
  const mergedCard = view.activeProposals.find((p) => p.fingerprint === candSessionA.fingerprint);
  assert.equal(mergedCard.proposedAt, t1.toISOString(), 'proposedAt must remain original creation timestamp');
  assert.equal(mergedCard.updatedAt, t2.toISOString(), 'updatedAt should advance on rescan');
  assert.equal(mergedCard.provenance.kind, 'multi_session');
  assert.equal(mergedCard.provenance.sessions.length, 2);
  assert.deepEqual(
    mergedCard.provenance.sessions.map((s) => s.id),
    [fullA, fullB],
  );
  assert.equal(mergedCard.provenance.sessions[0].label, 'Add timestamps and session provenance to speculative proposals');
  assert.equal(mergedCard.provenance.sessions[1].label, 'Wire multi-session provenance chips in the sidecar UI');

  const todoCard = view.activeProposals.find((p) => p.fingerprint === candCodeTodo.fingerprint);
  assert.equal(todoCard.proposedAt, t1.toISOString());
  assert.equal(todoCard.provenance.kind, 'code');
  assert.equal(todoCard.provenance.sessions.length, 0);
  assert.match(todoCard.provenance.label, /Code only · TODO\/FIXME/);

  const legacyCard = view.activeProposals.find((p) => p.id === 'spec_legacy01');
  assert.equal(legacyCard.proposedAt, '2026-12-09T11:00:00.000Z');
  assert.equal(legacyCard.provenance.kind, 'session');
  assert.equal(legacyCard.provenance.sessions[0].id, fullA);
  assert.equal(legacyCard.provenance.sessions[0].hasFullId, true);
  assert.equal(legacyCard.provenance.sessions[0].label, 'Add timestamps and session provenance to speculative proposals');

  const ambigCard = view.activeProposals.find((p) => p.id === 'spec_ambig001');
  assert.equal(ambigCard.provenance.kind, 'session');
  assert.equal(ambigCard.provenance.sessions[0].id, 'ambig123', 'Ambiguous 8-char prefix must not falsely bind to either session');
  assert.equal(ambigCard.provenance.sessions[0].hasFullId, false);

  const branchProv = resolveProposalProvenance({
    sourceKind: 'creative_synthesis',
    angle: 'creative_leverage',
    branchContext: 'feat/resend-subscribe',
  });
  assert.equal(branchProv.kind, 'code');
  assert.equal(branchProv.label, 'Code only · Branch feat/resend-subscribe');

  // Future proposedAt clamps to now; malformed proposedAt falls back to createdAt; colliding prefixes disambiguate
  const futureCand = makeCandidate({
    title: 'Clamp future proposedAt timestamp cleanly',
    sourceKind: 'repo_todo',
    repoPath: '/tmp/agent-skills',
    repoName: 'agent-skills',
  });
  const clampedState = upsertProposals(
    emptyState(t1),
    [{ ...futureCand, proposedAt: '2099-01-01T00:00:00.000Z', gate: { action: 'propose' } }],
    { now: t1 },
  );
  assert.equal(clampedState.proposals[0].proposedAt, t1.toISOString());

  clampedState.proposals.push({
    id: 'spec_bad_ts',
    fingerprint: 'bad_ts_fp_0001',
    title: 'Proposal with malformed proposedAt falls back to createdAt',
    status: 'proposed',
    sourceKind: 'repo_todo',
    repoPath: '/tmp/agent-skills',
    repoName: 'agent-skills',
    proposedAt: 'not-a-date',
    createdAt: '2026-12-08T10:00:00.000Z',
    updatedAt: '2026-12-08T10:00:00.000Z',
  });
  const clampedView = buildViewPayload(clampedState, config, {});
  const badTsCard = clampedView.activeProposals.find((p) => p.id === 'spec_bad_ts');
  assert.equal(badTsCard.proposedAt, '2026-12-08T10:00:00.000Z');

  const collidingProv = resolveProposalProvenance({
    linkedSessions: [{ id: 'session-alpha-0001' }, { id: 'session-beta-0002' }],
  });
  assert.equal(collidingProv.kind, 'multi_session');
  assert.equal(collidingProv.sessions.length, 2);
  assert.notEqual(collidingProv.sessions[0].displayId, collidingProv.sessions[1].displayId);
  assert.match(collidingProv.label, /session-alpha-0001.*session-beta-0002/);
});

test('Stale-proposal auto-archive guard cross-checks live git branches during harvest and retains active/protected proposals', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    const repoName = path.basename(repo);
    for (const b of ['feat/live-keep', 'feat/deleted-soon']) {
      execFileSync('git', ['checkout', '-b', b], { cwd: repo, stdio: 'ignore' });
      execFileSync('git', ['commit', '--allow-empty', '-m', `commit on ${b}`], { cwd: repo, stdio: 'ignore' });
    }
    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['branch', '-D', 'feat/deleted-soon'], { cwd: repo, stdio: 'ignore' });

    const live = listLiveGitBranches(repo);
    assert.equal(live.has('main'), true);
    assert.equal(live.has('feat/live-keep'), true);
    assert.equal(live.has('feat/deleted-soon'), false);
    assert.equal(listLiveGitBranches(path.join(cfg.dir, 'missing-repo')), null);

    // 1. harvestCandidates cross-checks proposals against live branches without clobbering active/queued items
    const t0 = new Date('2026-12-11T12:00:00Z');
    const proposals = [
      { id: 'spec_live', fingerprint: 'fp-live', status: 'proposed', title: 'Live branch', repoPath: repo, branchContext: 'refs/heads/feat/live-keep' },
      { id: 'spec_dead', fingerprint: 'fp-dead', status: 'proposed', title: 'Deleted branch', repoPath: repo, branchContext: 'feat/deleted-soon' },
      { id: 'spec_queued', fingerprint: 'fp-q', status: 'queued', title: 'Queued dead', repoPath: repo, branchContext: 'feat/deleted-soon' },
      { id: 'spec_adopted', fingerprint: 'fp-ad', status: 'adopted', title: 'Adopted dead', repoPath: repo, branchContext: 'feat/deleted-soon' },
      { id: 'spec_unreadable', fingerprint: 'fp-miss', status: 'proposed', title: 'Missing repo', repoPath: path.join(cfg.dir, 'missing-repo'), branchContext: 'feat/gone' },
    ];
    const staleOut = [];
    harvestCandidates({ workspaceRoot: repo, transcripts: [], maxCandidates: 4, proposals, staleBranchEntriesOut: staleOut });
    assert.deepEqual(staleOut.map((e) => e.proposalId), ['spec_dead']);

    // 2. archiveDeletedBranchProposals marks only missing-branch `proposed` items stale and retains active/protected items
    const guarded = archiveDeletedBranchProposals({ ...emptyState(t0), proposals }, new Map([[path.resolve(repo), live], [path.resolve(cfg.dir, 'missing-repo'), null]]), { now: t0 });
    assert.deepEqual(guarded.branchArchivedIds, ['spec_dead']);
    const byId = Object.fromEntries(guarded.state.proposals.map((p) => [p.id, p]));
    assert.equal(byId.spec_live.status, 'proposed');
    assert.equal(byId.spec_live.branchContext, 'refs/heads/feat/live-keep');
    assert.equal(byId.spec_dead.status, 'stale');
    assert.equal(byId.spec_dead.branchContext, undefined);
    assert.match(byId.spec_dead.staleReason, /feat\/deleted-soon/);
    assert.equal(byId.spec_queued.status, 'queued');
    assert.equal(byId.spec_adopted.status, 'adopted');
    assert.equal(byId.spec_unreadable.status, 'proposed');

    // 3. runSpeculativeScan enforces deleted-branch guard even when candidates=[] and retains active-branch items
    writeState({ ...emptyState(t0), proposals: [proposals[0], proposals[1]] }, cfg.statePath);
    const scan = await runSpeculativeScan({ ...cfg, candidates: [], env: { GEMINI_NO_KEYRING: '1' } });
    assert.equal(scan.ok, true);
    assert.equal(scan.staleMarkedCount, 1);
    assert.deepEqual(scan.view.activeProposals.map((p) => p.id), ['spec_live']);
    assert.deepEqual(scan.view.staleProposals.map((p) => p.id), ['spec_dead']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Proposal TTL expiration preserves pinned items and multi-variant tournament builds parallel worktrees with comparison matrix', async () => {
  const repo = makeTempGitRepo(), cfg = makeTempConfigPaths();
  try {
    const t0 = new Date('2026-12-10T10:00:00Z'), t25h = new Date('2026-12-11T11:00:00Z');
    const st = { ...emptyState(t0), proposals: [
      { id: 'spec_old', fingerprint: 'fp-old', status: 'proposed', title: 'Old unpinned', repoPath: repo, proposedAt: t0.toISOString() },
      { id: 'spec_pin', fingerprint: 'fp-pin', status: 'proposed', title: 'Old pinned', repoPath: repo, proposedAt: t0.toISOString(), pinned: true },
      { id: 'spec_epic', fingerprint: 'fp-epic', status: 'proposed', title: 'Epic tournament', repoPath: repo, proposedAt: t25h.toISOString(), ideaSize: 'XL' },
    ] };
    writeState(st, cfg.statePath);
    assert.equal(pinProposal('spec_old', true, cfg).pinned, true);
    assert.equal(pinProposal('spec_old', 'false', cfg).code, 'INVALID_PINNED');
    assert.equal(pinProposal('spec_old', false, cfg).pinned, false);
    const exp = expireStaleProposals(readState(cfg.statePath, t25h), { ttlHours: 24, now: t25h });
    assert.deepEqual(exp.expiredIds, ['spec_old']);
    assert.equal(exp.state.stats.expired, 1);
    assert.equal(exp.state.proposals.find((p) => p.id === 'spec_pin').status, 'proposed');
    writeState(exp.state, cfg.statePath);
    assert.equal(pinProposal('spec_old', true, cfg).code, 'ALREADY_RESOLVED');
    assert.equal((await launchSpeculativeTournament('spec_epic', { ...cfg, count: 'abc', dispatchConversation: false })).code, 'INVALID_COUNT');

    const tourn = await launchSpeculativeTournament('spec_epic', { ...cfg, count: 3, dispatchConversation: false, now: t25h });
    assert.equal(tourn.ok, true);
    assert.equal((await launchSpeculativeTournament('spec_epic_v3', { ...cfg, dispatchConversation: false })).code, 'NOT_ELIGIBLE');
    assert.equal(tourn.launchedCount, 2); // maxConcurrentBuilds=2 launches A & B in parallel, C queues
    const byId = Object.fromEntries(tourn.state.proposals.map((p) => [p.id, p]));
    assert.equal(byId.spec_epic.status, 'building');
    assert.equal(byId.spec_epic_v2.status, 'building');
    assert.equal(byId.spec_epic_v3.status, 'queued');
    fs.writeFileSync(path.join(byId.spec_epic.build.worktreePath, 'a.txt'), 'a\n', 'utf8');
    fs.writeFileSync(path.join(byId.spec_epic_v2.build.worktreePath, 'b.txt'), 'b1\nb2\nb3\n', 'utf8');
    assert.equal(flushWorktreeForProposal('spec_epic', { ...cfg, testCommand: 'node -e "process.exit(0)"', now: new Date(t25h.getTime() + 5000) }).outcome, 'ready_branch');
    const fl2 = flushWorktreeForProposal('spec_epic_v2', { ...cfg, testCommand: 'node -e "process.exit(0)"', now: new Date(t25h.getTime() + 8000) });
    assert.equal(fl2.outcome, 'ready_branch');
    assert.equal(fl2.view.tournaments.length, 1);
    assert.equal(fl2.view.tournaments[0].winnerId, 'spec_epic'); // smaller diffLines (1 < 3)
    assert.equal(fl2.view.tournaments[0].variants[0].latencyMs, 5000);
    assert.equal(fl2.view.tournaments[0].variants[1].testPassRate, 1);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Test-runner and verification subprocess guards block ambient Antigravity ConversationService leaks while preserving explicit mocks', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  let spyCalls = 0;
  const spyServer = http.createServer((_req, res) => {
    spyCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversationId: `conv-leak-${spyCalls}` }));
  });
  await new Promise((r) => spyServer.listen(0, '127.0.0.1', r));
  const spyAddr = `127.0.0.1:${spyServer.address().port}`;
  const prevLs = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  process.env.ANTIGRAVITY_LS_ADDRESS = spyAddr;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'ambient-live-csrf';
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'ambient-live-conv';

  try {
    const now = new Date('2026-12-14T12:00:00Z');
    writeState(
      {
        ...emptyState(now),
        proposals: [
          {
            id: 'spec_guard_tourn',
            fingerprint: 'fp-guard-tourn',
            status: 'proposed',
            title: 'Ambient leak tournament guard',
            repoPath: repo,
            proposedAt: now.toISOString(),
          },
          {
            id: 'spec_guard_clone',
            fingerprint: 'fp-guard-clone',
            status: 'proposed',
            title: 'Cloned env leak guard',
            repoPath: repo,
            proposedAt: now.toISOString(),
          },
          {
            id: 'spec_guard_explicit',
            fingerprint: 'fp-guard-explicit',
            status: 'proposed',
            title: 'Explicit opt-in dispatch',
            repoPath: repo,
            proposedAt: now.toISOString(),
          },
        ],
      },
      cfg.statePath,
    );

    // 1. Default ambient process.env under node --test must NOT dispatch live conversations
    const tourn = await launchSpeculativeTournament('spec_guard_tourn', { ...cfg, count: 2, now });
    assert.equal(tourn.ok, true);
    assert.equal(tourn.launchedCount, 2);
    assert.equal(spyCalls, 0);
    for (const launched of tourn.launched) {
      assert.equal(launched.dispatchStatus, 'worktree_ready');
    }

    // 2. Shallow-cloned ambient process.env with identical ANTIGRAVITY_LS_ADDRESS is also blocked
    const cloned = await launchSpeculativeBuild('spec_guard_clone', {
      ...cfg,
      force: true,
      env: { ...process.env, EXTRA_FLAG: '1' },
      now,
    });
    assert.equal(cloned.ok, true);
    assert.equal(cloned.dispatchStatus, 'worktree_ready');
    assert.equal(spyCalls, 0);

    // 3. Explicit dispatchConversation: true still allows testing live dispatch path
    const explicit = await launchSpeculativeBuild('spec_guard_explicit', {
      ...cfg,
      force: true,
      dispatchConversation: true,
      now,
    });
    assert.equal(explicit.ok, true);
    assert.equal(explicit.dispatchStatus, 'dispatched');
    assert.equal(spyCalls, 1);

    // 4. verifyAndGateWorktree strips ANTIGRAVITY_LS_ADDRESS / CSRF / CONVERSATION_ID from test subprocesses
    const wtPath = explicit.worktreePath;
    fs.writeFileSync(path.join(wtPath, 'guard-check.mjs'), 'export const ok = true;\n', 'utf8');
    const verifyRes = verifyAndGateWorktree(wtPath, {
      repoRoot: repo,
      branch: explicit.branch,
      baseCommit: explicit.baseCommit,
      maxDiffLines: 250,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: spyAddr,
        ANTIGRAVITY_CSRF_TOKEN: 'ambient-live-csrf',
        ANTIGRAVITY_CONVERSATION_ID: 'ambient-live-conv',
      },
      testCommand:
        'node -e "if (process.env.ANTIGRAVITY_LS_ADDRESS || process.env.ANTIGRAVITY_CSRF_TOKEN || process.env.ANTIGRAVITY_CONVERSATION_ID) process.exit(1)"',
    });
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.outcome, 'ready_branch');
  } finally {
    if (prevLs === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLs;
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    if (prevConv === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevConv;
    await new Promise((r) => spyServer.close(r));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('pruneOrphanedReadyBranches expires deleted ready branches safely, settles ratings, and sessionsTracked filters self/stale sessions without monotonic inflation', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-sessions-brain-'));
  try {
    const t0 = new Date('2026-12-15T18:00:00.000Z');

    // Create a merged branch commit, merge it into main, and delete the branch (simulating manual merge + cleanup)
    execFileSync('git', ['checkout', '-b', 'spec/already-merged-branch'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'merged.mjs'), 'export const merged = true;\n');
    execFileSync('git', ['add', 'merged.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add merged feature'], { cwd: repo, stdio: 'ignore' });
    const mergedSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', '-m', 'merge spec branch', 'spec/already-merged-branch'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['branch', '-d', 'spec/already-merged-branch'], { cwd: repo, stdio: 'ignore' });

    // Create a still-live ready branch
    execFileSync('git', ['branch', 'spec/still-live-branch'], { cwd: repo, stdio: 'ignore' });

    const st = emptyState(t0);
    st.proposals = [
      {
        id: 'spec_orphan_unmerged',
        fingerprint: 'fp_orphan_unmerged',
        title: 'Deleted unmerged ready branch',
        repoName: 'test-repo',
        repoPath: repo,
        status: 'ready_branch',
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
        build: {
          repoRoot: repo,
          branch: 'spec/deleted-unmerged-branch',
          worktreePath: path.join(repo, '.worktrees', 'spec-deleted-unmerged-branch'),
        },
      },
      {
        id: 'spec_orphan_merged',
        fingerprint: 'fp_orphan_merged',
        title: 'Manually merged & removed ready branch',
        repoName: 'test-repo',
        repoPath: repo,
        status: 'ready_branch',
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
        build: {
          repoRoot: repo,
          branch: 'spec/already-merged-branch',
          worktreePath: path.join(repo, '.worktrees', 'spec-already-merged-branch'),
          mergeReadiness: { headCommit: mergedSha },
        },
      },
      {
        id: 'spec_live_branch',
        fingerprint: 'fp_live_branch',
        title: 'Live ready branch that still exists',
        repoName: 'test-repo',
        repoPath: repo,
        status: 'ready_branch',
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
        build: {
          repoRoot: repo,
          branch: 'spec/still-live-branch',
          worktreePath: path.join(repo, '.worktrees', 'spec-still-live-branch'),
        },
      },
      {
        id: 'spec_unmounted_repo',
        fingerprint: 'fp_unmounted_repo',
        title: 'Ready branch in unmounted repo must fail safe',
        repoName: 'unmounted',
        repoPath: '/nonexistent/speculative-unmounted-repo',
        status: 'ready_branch',
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
        build: {
          repoRoot: '/nonexistent/speculative-unmounted-repo',
          branch: 'spec/missing-drive-branch',
          worktreePath: '/nonexistent/speculative-unmounted-repo/.worktrees/spec-missing-drive-branch',
        },
      },
      {
        id: 'spec_no_branch_meta',
        fingerprint: 'fp_no_branch_meta',
        title: 'Synthetic ready branch without build.branch stays intact',
        repoName: 'test-repo',
        repoPath: repo,
        status: 'ready_branch',
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
      },
      {
        id: 'spec_terminal_old',
        fingerprint: 'fp_terminal_old',
        title: 'Already expired proposal with old linked session',
        repoName: 'test-repo',
        repoPath: repo,
        status: 'expired',
        linkedSessionIds: ['oldterm1', 'oldterm2', 'oldterm3'],
      },
    ];
    st.ratings = [
      { id: 'spec_orphan_unmerged', title: 'Deleted unmerged ready branch', rating: 'up', settled: false },
    ];
    st.stats.thumbsUp = 1;
    st.stats.unsettledThumbsUp = 1;
    st.lastScanSessionsCount = 57;
    st.sessions = [
      {
        conversationId: 'sess-self-leak-1111',
        lastUserInput: 'Speculative task: Epic tournament [Variant A]\n\nWorktree path: /tmp/repo/.worktrees/spec-a',
        label: 'Speculative task: Epic tournament [Variant A] Worktree…',
        status: 'idle',
        lastActivityAt: t0.toISOString(),
        observedAt: t0.toISOString(),
      },
      {
        conversationId: 'sess-stale-old-2222',
        lastUserInput: 'Very old session from 10 days ago',
        label: 'Very old session',
        status: 'idle',
        lastActivityAt: new Date(t0.getTime() - 240 * 3600_000).toISOString(),
        observedAt: new Date(t0.getTime() - 240 * 3600_000).toISOString(),
      },
      {
        conversationId: 'sess-fresh-3333',
        lastUserInput: 'Current active session',
        label: 'Current active session',
        status: 'active',
        lastActivityAt: t0.toISOString(),
        observedAt: t0.toISOString(),
      },
    ];
    writeState(st, cfg.statePath);

    // 1. readState strips persisted SELF_SESSION_RE entries automatically; recordSessionObservation rejects new ones
    const loaded = readState(cfg.statePath, t0);
    assert.equal(loaded.sessions.some((s) => s.conversationId === 'sess-self-leak-1111'), false);
    const afterSelfObs = recordSessionObservation(
      loaded,
      {
        conversationId: 'sess-self-new-4444',
        lastUserInput: 'Speculative task: Another build\n\nWorktree path: /tmp/repo/.worktrees/spec-b',
        status: 'active',
      },
      t0,
    );
    assert.equal(afterSelfObs.sessions.some((s) => s.conversationId === 'sess-self-new-4444'), false);

    // 1b. EVEN BEFORE a new scan or clear, buildViewPayload must not let stale lastScanSessionsCount (57) inflate sessionsTracked
    const viewBeforeScan = buildViewPayload(loaded, loadConfig(cfg), {}, { now: t0 });
    assert.equal(
      viewBeforeScan.sessionsTracked,
      1,
      'buildViewPayload must ignore inflated stale lastScanSessionsCount when live recent sessions exist',
    );

    // 2. pruneOrphanedReadyBranches credits manually merged branch as adopted, expires unmerged deleted branch, & settles ratings
    const pruned = pruneOrphanedReadyBranches(loaded, { now: t0 });
    assert.equal(pruned.prunedCount, 2);
    assert.equal(pruned.adoptedCount, 1);
    assert.equal(pruned.expiredCount, 1);
    assert.deepEqual(pruned.adoptedIds, ['spec_orphan_merged']);
    assert.deepEqual(pruned.expiredIds, ['spec_orphan_unmerged']);
    const pUnmerged = pruned.state.proposals.find((p) => p.id === 'spec_orphan_unmerged');
    const pMerged = pruned.state.proposals.find((p) => p.id === 'spec_orphan_merged');
    assert.equal(pUnmerged.status, 'expired');
    assert.match(pUnmerged.expiredReason, /no longer exist/i);
    assert.equal(pMerged.status, 'adopted');
    assert.match(pMerged.resolutionReason, /already merged/i);
    assert.ok(
      pruned.state.history.some((h) => h.id === 'spec_orphan_merged' && h.outcome === 'adopted'),
      'Manually merged ready branch must record an adopted history entry for calibration',
    );
    assert.equal(pruned.state.proposals.find((p) => p.id === 'spec_live_branch').status, 'ready_branch');
    assert.equal(pruned.state.proposals.find((p) => p.id === 'spec_unmounted_repo').status, 'ready_branch');
    assert.equal(pruned.state.proposals.find((p) => p.id === 'spec_no_branch_meta').status, 'ready_branch');
    assert.equal(pruned.state.stats.adopted, 1, 'Merged ready branch must earn adoption calibration credit');
    assert.equal(pruned.state.stats.discarded, 0, 'Orphan pruning must not skew calibration discarded count');
    assert.equal(pruned.state.stats.expired, 1);
    assert.equal(pruned.state.stats.unsettledThumbsUp, 0, 'Orphan pruning must settle unsettled ratings');

    // 3. clearProposalsInState resets lastScanSessionsCount, and buildViewPayload ignores stale (>72h) sessions & terminal proposals
    const cleared = clearProposalsInState(pruned.state, { now: t0 });
    assert.equal(cleared.state.lastScanSessionsCount, 0);
    const viewCleared = buildViewPayload(cleared.state, loadConfig(cfg), {}, { now: t0 });
    assert.equal(viewCleared.sessionsTracked, 1, 'Only the 1 fresh non-self session should count in sessionsTracked');

    // 4. Real scan updates lastScanSessionsCount to actual scanned count (not monotonic high-water mark 57)
    const txPath = path.join(brainDir, 'sess-real-scan-5555', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txPath), { recursive: true });
    fs.writeFileSync(
      txPath,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Next we should add schema tests.',
        created_at: t0.toISOString(),
      }) + '\n',
    );
    const scanRes = await runSpeculativeScan({
      ...cfg,
      brainDir,
      ideator: false,
      backlog: false,
      now: t0,
      env: { GEMINI_API_KEY: 'scan-count-key' },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          model: 'gemini-decision-2',
          answers: {
            worth_speculating: { type: 'noul', noul: 0.7, confidence: 0.7 },
            execution_lane: { type: 'choice', choice: 'propose_only', confidence: 0.7, probabilities: { auto_build: 0.2, propose_only: 0.7, skip: 0.1 } },
            review_tax: { type: 'score', score: 1.0, confidence: 0.7 },
          },
          usage: { total_input_tokens: 50, total_output_tokens: 0 },
        }),
      }),
    });
    assert.ok(
      scanRes.state.lastScanSessionsCount <= 2,
      `lastScanSessionsCount must drop from stale high-water mark 57, got ${scanRes.state.lastScanSessionsCount}`,
    );
    assert.ok(
      scanRes.view.sessionsTracked <= 2,
      `sessionsTracked must reflect actual recent sessions (<=2), got ${scanRes.view.sessionsTracked}`,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Deterministic speculative replay simulator verifies multi-turn transcript deltas, cooldowns, hook-budget exhaustion, token attribution, and orphaned-branch pruning', async () => {
  const sim = createSpeculativeReplaySimulator({
    userConfig: {
      mode: 'auto-budget',
      budget: { dailyDecisionCalls: 2, dailyTokenEstimateCap: 1500, maxConcurrentBuilds: 2 },
      harvester: { autoScanWhileActive: true, autoScanOnStop: true, scanCooldownMinutes: 15, threadQuietMinutes: 5 },
    },
  });
  try {
    const convA = 'conv-replay-alpha-1111';
    const txA = sim.appendTranscriptDelta(convA, [
      { type: 'USER_INPUT', content: 'Add retry guards. Later we should also add timeout configuration tests.', input_tokens: 120, output_tokens: 30, cache_read_tokens: 5000 },
      { type: 'PLANNER_RESPONSE', content: 'Added retry guards.' },
    ]);
    assert.equal(txA.usage.totalTokens, 150);

    // 1. PreInvocation marks active (turnSeq 1) and spawns scan; Stop 10s later is debounced by global inflight lock
    const h1 = await sim.fireHook('pre-invocation', { conversationId: convA, transcriptPath: txA.transcriptPath, lastUserInput: 'Add retry guards' });
    assert.equal(h1.spawnedScan, true);
    sim.advanceMs(10_000);
    const h2 = await sim.fireHook('stop', { conversationId: convA, transcriptPath: txA.transcriptPath, fullyIdle: true });
    assert.equal(h2.spawnedScan, false, 'Inflight debounce must block Stop scan 10s after PreInvocation');
    assert.equal(sim.snapshot().state.sessions.find((s) => s.conversationId === convA)?.turnSeq, 1);

    // 2. Run scan while thread is within 5m quiet window -> scored, held (not built yet), exact decision tokens
    const scan1 = await sim.runScan();
    assert.equal(scan1.scoredCount, 1);
    assert.equal(scan1.autoBuiltCount, 0);
    assert.equal(scan1.state.dailyUsage.decisionCalls, 1);
    assert.equal(scan1.state.dailyUsage.decisionTokensUsed, 100);
    const propA = scan1.state.proposals.find((p) => p.title.toLowerCase().includes('timeout configuration'));
    assert.ok(propA && propA.gate?.heldByActiveThread);

    // 3. Advance past 5m quiet window -> pollBuilds promotes & dispatches builder; Turn 2 hook inside 15m cooldown skips spawn & bumps turnSeq
    sim.advanceMinutes(6);
    const poll1 = await sim.pollBuilds();
    assert.equal(poll1.promoted.length, 1);
    const builderId = poll1.promoted[0].conversationId;
    assert.equal(builderId, 'sim-builder-1');
    const promptEst = poll1.state.proposals.find((p) => p.id === propA.id).build.promptTokensEstimate;
    assert.equal(poll1.state.dailyUsage.buildTokensUsed, promptEst);
    assert.equal(poll1.state.dailyUsage.tokensUsed, promptEst);
    assert.equal(poll1.state.dailyUsage.decisionTokensUsed, 100);

    sim.advanceMinutes(1);
    sim.appendTranscriptDelta(convA, [{ type: 'USER_INPUT', content: 'Now check edge cases.', input_tokens: 80, output_tokens: 20, cache_read_tokens: 9000 }]);
    const h3 = await sim.fireHook('pre-invocation', { conversationId: convA, transcriptPath: txA.transcriptPath, lastUserInput: 'Now check edge cases.' });
    assert.equal(h3.spawnedScan, false, 'Global 15m scan cooldown must suppress Turn 2 active hook spawn');
    assert.equal(sim.snapshot().state.sessions.find((s) => s.conversationId === convA)?.turnSeq, 2);

    // 4. Builder transcript delta excludes cache_read_tokens & syncs monotonically across ticks
    sim.appendTranscriptDelta(builderId, [
      { type: 'PLANNER_RESPONSE', content: 'Step 1', input_tokens: promptEst + 250, output_tokens: 150, cache_read_tokens: 12000 },
    ], { includeWorkspace: false });
    const poll2 = await sim.pollBuilds();
    assert.equal(poll2.state.dailyUsage.buildTokensUsed, promptEst + 400);
    assert.equal(poll2.state.dailyUsage.tokensUsed, promptEst + 400);
    const poll3 = await sim.pollBuilds();
    assert.equal(poll3.state.dailyUsage.tokensUsed, poll2.state.dailyUsage.tokensUsed, 'Re-poll with no delta adds 0 tokens');

    // 5. Exhaust AGY token budget, advance past cooldown -> AGY limit reached while Decisions budget remains independent;
    //    exhausting Decisions token budget blocks Stop hook spawn, yet pollBuilds still prunes orphaned ready_branch
    sim.appendTranscriptDelta(builderId, [
      { type: 'PLANNER_RESPONSE', content: 'Step 2', input_tokens: 1200, output_tokens: 400, cache_read_tokens: 20000 },
    ], { includeWorkspace: false });
    await sim.pollBuilds();
    sim.advanceMinutes(16);
    const preStopSnap = sim.snapshot();
    assert.equal(preStopSnap.budget.tokenLimitReached, true);
    assert.equal(preStopSnap.budget.agyTokenLimitReached, true);
    assert.equal(preStopSnap.budget.decisionTokenLimitReached, false);
    const stExhaustDec = sim.snapshot().state;
    stExhaustDec.dailyUsage.decisionTokensUsed = preStopSnap.budget.decisionTokensCap;
    fs.writeFileSync(sim.statePath, JSON.stringify(stExhaustDec));
    const hExhausted = await sim.fireHook('stop', { conversationId: convA, transcriptPath: txA.transcriptPath, fullyIdle: true });
    assert.equal(hExhausted.spawnedScan, false, 'Exhausted Decisions API token budget must block hook spawn even after cooldown');

    const withOrphan = sim.snapshot().state;
    withOrphan.proposals.push({
      id: 'spec_sim_orphan',
      fingerprint: 'fp_sim_orphan',
      title: 'Deleted ready branch during exhaustion',
      repoPath: sim.repoRoot,
      status: 'ready_branch',
      build: { repoRoot: sim.repoRoot, branch: 'spec/deleted-sim-branch', worktreePath: path.join(sim.repoRoot, '.worktrees', 'spec-deleted-sim-branch') },
    });
    fs.writeFileSync(sim.statePath, JSON.stringify(withOrphan));
    const pollOrphan = await sim.pollBuilds();
    assert.equal(pollOrphan.prunedReadyCount, 1);
    assert.equal(pollOrphan.state.proposals.find((p) => p.id === 'spec_sim_orphan')?.status, 'expired');
    const lifetimeBeforeRollover = pollOrphan.state.stats.lifetimeTokensUsed;
    assert.ok(lifetimeBeforeRollover > 1500);

    // 6. Local day rollover resets daily hook/token budget while preserving lifetimeTokensUsed and re-enables Stop spawn
    sim.advanceMinutes(24 * 60);
    const hRollover = await sim.fireHook('stop', { conversationId: convA, transcriptPath: txA.transcriptPath, fullyIdle: true });
    assert.equal(hRollover.spawnedScan, true, 'Next-day rollover must restore daily hook budget');
    const postRollover = sim.snapshot();
    assert.equal(postRollover.budget.tokensUsed, 0);
    assert.equal(postRollover.budget.decisionCallsUsed, 0);
    assert.equal(postRollover.state.stats.lifetimeTokensUsed, lifetimeBeforeRollover);

    // 7. Exhausting dailyDecisionCalls independently of token cap also blocks hook spawns past cooldown
    saveUserConfig({ budget: { dailyDecisionCalls: 1, dailyTokenEstimateCap: 1500, maxConcurrentBuilds: 2 } }, sim.userConfigPath);
    const txB = sim.appendTranscriptDelta('conv-replay-beta-2222', [
      { type: 'USER_INPUT', content: 'Later we should also add circuit breaker metrics.' },
    ]);
    const scanDay2 = await sim.runScan();
    assert.equal(scanDay2.scoredCount, 1);
    sim.advanceMinutes(16);
    const hDecExhausted = await sim.fireHook('stop', { conversationId: 'conv-replay-beta-2222', transcriptPath: txB.transcriptPath, fullyIdle: true });
    assert.equal(hDecExhausted.spawnedScan, false, 'Exhausted dailyDecisionCalls must block Stop hook spawn even with tokens remaining');
  } finally {
    sim.cleanup();
  }
});

test('Vertex ADC auth_error (invalid_rapt) never charges dailyDecisionCalls, short-circuits batch, preserves scored proposals, and backfills on recovery', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    saveUserConfig(
      {
        decisions: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'global' },
        budget: { dailyDecisionCalls: 5 },
      },
      cfg.userConfigPath,
    );

    let adcCalls = 0;
    let apiCalls = 0;
    let adcHealthy = true;

    const resolveAdcTokenImpl = async () => {
      adcCalls += 1;
      if (!adcHealthy) {
        return {
          ok: false,
          accessToken: '',
          source: 'none',
          needsReauth: true,
          error: 'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.',
        };
      }
      return { ok: true, accessToken: 'ya29.ValidTestToken', source: 'adc-authorized-user' };
    };

    const decisionsFetch = async () => {
      apiCalls += 1;
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.84, confidence: 0.84 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.7, confidence: 0.8 },
        },
        usage: { total_input_tokens: 110, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    const cand1 = makeCandidate({ title: 'First already scored task', repoPath: repo, repoName: path.basename(repo) });
    const cand2 = makeCandidate({ title: 'Second task during rapt outage', repoPath: repo, repoName: path.basename(repo) });
    const cand3 = makeCandidate({ title: 'Third task during rapt outage', repoPath: repo, repoName: path.basename(repo) });
    const cand4 = makeCandidate({ title: 'Fourth task during rapt outage', repoPath: repo, repoName: path.basename(repo) });

    // 1. Score cand1 while ADC is healthy (consumes 1 call)
    const s1 = await runSpeculativeScan({
      ...cfg,
      candidates: [cand1],
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: decisionsFetch,
    });
    assert.equal(apiCalls, 1);
    assert.equal(s1.state.dailyUsage.decisionCalls, 1);

    // 2. ADC expires with invalid_rapt; scan with 3 new unscored candidates + 1 scored candidate
    adcHealthy = false;
    adcCalls = 0;
    const s2 = await runSpeculativeScan({
      ...cfg,
      candidates: [cand2, cand3, cand4, cand1],
      reuseExistingScores: false,
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: decisionsFetch,
    });
    assert.equal(adcCalls, 1, 'Scoring loop must short-circuit on first auth_error instead of retrying ADC for every candidate');
    assert.equal(apiCalls, 1, 'Decisions API must not be called when ADC fails');
    assert.equal(s2.state.dailyUsage.decisionCalls, 1, 'auth_error must NEVER increment dailyDecisionCalls');
    assert.equal(s2.state.stats.decisionCallsTotal, 1);
    assert.equal(s2.state.lastScanStatus, 'partial');
    assert.match(s2.state.lastScanError, /gcloud auth application-default login/);

    // Existing scored proposal preserved; new candidates held as auth_error
    const p1AfterOutage = s2.state.proposals.find((p) => p.fingerprint === cand1.fingerprint);
    const p2AfterOutage = s2.state.proposals.find((p) => p.fingerprint === cand2.fingerprint);
    const p3AfterOutage = s2.state.proposals.find((p) => p.fingerprint === cand3.fingerprint);
    assert.equal(p1AfterOutage.decisionStatus, 'scored');
    assert.ok(p1AfterOutage.decision);
    assert.equal(p2AfterOutage.decisionStatus, 'auth_error');
    assert.equal(p3AfterOutage.decisionStatus, 'auth_error');

    // 3. ADC recovers -> next scan scores all 3 held proposals cleanly within the remaining 4 calls
    adcHealthy = true;
    const s3 = await runSpeculativeScan({
      ...cfg,
      candidates: [cand2, cand3, cand4],
      reuseExistingScores: true,
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: decisionsFetch,
    });
    assert.equal(apiCalls, 4);
    assert.equal(s3.state.dailyUsage.decisionCalls, 4);
    assert.equal(s3.state.lastScanStatus, 'ok');
    assert.equal(s3.state.lastScanError, '');
    assert.equal(s3.state.proposals.find((p) => p.fingerprint === cand2.fingerprint)?.decisionStatus, 'scored');
    assert.equal(s3.state.proposals.find((p) => p.fingerprint === cand4.fingerprint)?.decisionStatus, 'scored');

    // 4. Even when legitimately at the daily call cap (tokens > 0), an expired Vertex ADC session
    //    is still detected via cheap local ADC check instead of being masked by the call-cap error.
    saveUserConfig(
      {
        decisions: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'global' },
        budget: { dailyDecisionCalls: 4 },
      },
      cfg.userConfigPath,
    );
    adcHealthy = false;
    adcCalls = 0;
    const cand5 = makeCandidate({ title: 'Fifth task at cap during rapt', repoPath: repo, repoName: path.basename(repo) });
    const s4 = await runSpeculativeScan({
      ...cfg,
      candidates: [cand5],
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: decisionsFetch,
    });
    assert.equal(adcCalls, 1, 'At-cap scan on vertex-adc must perform one cheap local ADC check');
    assert.equal(apiCalls, 4, 'At-cap ADC pre-check must make zero Decisions API calls');
    assert.equal(s4.state.decisionsNeedsReauth, true);
    assert.equal(s4.view.decisionsNeedsReauth, true);
    assert.match(s4.state.lastScanError, /gcloud auth application-default login/);

    // 5. Legacy pre-fix state reconciliation: 200 decisionCalls with 0 decisionTokensUsed + auth_error
    //    auto-reconciles to 0 calls, clears bogus call-cap message, resets budget_exhausted, and sets decisionsNeedsReauth.
    const legacyState = readState(cfg.statePath);
    delete legacyState.dailyUsage.authErrorCallsReconciled;
    legacyState.dailyUsage.decisionCalls = 200;
    legacyState.dailyUsage.decisionTokensUsed = 0;
    legacyState.stats.decisionCallsTotal = 200;
    legacyState.decisionsNeedsReauth = false;
    legacyState.lastScanError = 'Daily Gemini Decisions API call cap reached (200/200); Raise Decision calls';
    legacyState.proposals.push(
      {
        id: 'spec_legacy_auth',
        fingerprint: 'fp_legacy_auth',
        title: 'Legacy auth error proposal',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt)',
      },
      {
        id: 'spec_legacy_cap',
        fingerprint: 'fp_legacy_cap',
        title: 'Legacy bogus cap proposal',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        decision: null,
        decisionStatus: 'budget_exhausted',
        decisionError: 'Daily Gemini Decisions API call cap reached (200/200); new candidate held.',
      },
    );
    fs.writeFileSync(cfg.statePath, JSON.stringify(legacyState));
    const reconciled = readState(cfg.statePath);
    assert.equal(reconciled.dailyUsage.decisionCalls, 0);
    assert.equal(reconciled.dailyUsage.authErrorCallsReconciled, true);
    assert.equal(reconciled.stats.decisionCallsTotal, 0);
    assert.match(reconciled.lastScanError, /invalid_rapt/);
    assert.equal(reconciled.proposals.find((p) => p.id === 'spec_legacy_cap')?.decisionStatus, 'unscored');
    const recView = buildViewPayload(reconciled, loadConfig({ userConfigPath: cfg.userConfigPath }), {});
    assert.equal(recView.decisionsNeedsReauth, true);
    assert.equal(recView.decisionsReauthKind, 'expired_session');

    // 6. One-time reconciliation MUST NEVER refund subsequent api_error (500) calls across rescans,
    //    even while leftover auth_error proposals still exist and decisionTokensUsed === 0.
    adcHealthy = true;
    let errFetchCalls = 0;
    const error500Fetch = async () => {
      errFetchCalls += 1;
      return {
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ error: { message: 'Internal error' } }),
      };
    };
    const errCandA = makeCandidate({ title: 'API 500 cand A', repoPath: repo, repoName: path.basename(repo) });
    const errCandB = makeCandidate({ title: 'API 500 cand B', repoPath: repo, repoName: path.basename(repo) });
    const errCandC = makeCandidate({ title: 'API 500 cand C', repoPath: repo, repoName: path.basename(repo) });
    const errCandD = makeCandidate({ title: 'API 500 cand D', repoPath: repo, repoName: path.basename(repo) });
    const errCandE = makeCandidate({ title: 'API 500 cand E', repoPath: repo, repoName: path.basename(repo) });

    // Round 1: reconciles legacy 200 -> 0 once, then charges 2 real HTTP 500 api_error calls -> persists 2 + reconciled flag
    const rErr1 = await runSpeculativeScan({
      ...cfg,
      candidates: [errCandA, errCandB],
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: error500Fetch,
    });
    assert.equal(errFetchCalls, 2);
    assert.equal(rErr1.state.dailyUsage.decisionCalls, 2);
    assert.equal(rErr1.state.dailyUsage.authErrorCallsReconciled, true);

    // Re-reading state must preserve those 2 charged calls (never refund again)
    assert.equal(readState(cfg.statePath).dailyUsage.decisionCalls, 2);

    // Round 2: charges 2 more -> reaches cap (4/4), third candidate blocked fail-closed!
    const rErr2 = await runSpeculativeScan({
      ...cfg,
      candidates: [errCandC, errCandD, errCandE],
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: error500Fetch,
    });
    assert.equal(errFetchCalls, 4, 'Daily decisionCalls cap must still fail closed after one-time reconciliation');
    assert.equal(rErr2.state.dailyUsage.decisionCalls, 4);
    assert.equal(rErr2.state.proposals.find((p) => p.fingerprint === errCandE.fingerprint)?.decisionStatus, 'budget_exhausted');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('buildViewPayload recovers truncated titles for active and stale proposals without mutating id or fingerprint', () => {
  const cfg = makeTempConfigPaths();
  try {
    const config = loadConfig(cfg);
    const state = emptyState();
    const now = new Date('2026-12-18T12:00:00Z');
    const activeProposal = {
      id: 'spec_active_01',
      fingerprint: 'fp_active_01',
      status: 'proposed',
      sourceKind: 'conversation',
      title: 'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region...',
      evidence:
        'Deferred user request (1234abcd): "Next we should store `PENDING_COMMIT_TIMESTAMP` on every mutation audit row across multi-region clusters"',
      proposedAt: now.toISOString(),
    };
    const staleProposal = {
      id: 'spec_stale_01',
      fingerprint: 'fp_stale_01',
      status: 'stale',
      sourceKind: 'assistant_offer',
      title: 'Migrate the PENDING_COMMIT_TIMESTAMP backfill helper to reuse the shared batch...',
      evidence:
        'Assistant closing offer (1234abcd): "Would you like me to migrate the `PENDING_COMMIT_TIMESTAMP` backfill helper to reuse the shared batch writer right now?"',
      proposedAt: now.toISOString(),
      staleAt: now.toISOString(),
    };
    state.proposals.push(activeProposal, staleProposal);

    const view = buildViewPayload(state, config, {}, { now });
    const viewActive = view.activeProposals.find((p) => p.id === 'spec_active_01');
    const viewStale = view.staleProposals.find((p) => p.id === 'spec_stale_01');

    assert.ok(viewActive);
    assert.equal(
      viewActive.title,
      'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters',
    );
    assert.equal(viewActive.id, 'spec_active_01');
    assert.equal(viewActive.fingerprint, 'fp_active_01');

    assert.ok(viewStale);
    assert.equal(
      viewStale.title,
      'Migrate the PENDING_COMMIT_TIMESTAMP backfill helper to reuse the shared batch writer',
    );
    assert.equal(viewStale.id, 'spec_stale_01');
    assert.equal(viewStale.fingerprint, 'fp_stale_01');

    // Original persisted proposal objects are not mutated in place
    assert.ok(activeProposal.title.endsWith('...'));
    assert.ok(staleProposal.title.endsWith('...'));
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('upsertProposals merges a full-title candidate into an existing legacy truncated proposal without duplicating', () => {
  const repoPath = '/tmp/demo-repo';
  const fullTitle =
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters safely';
  const legacyTitle = `${fullTitle.slice(0, 81).trimEnd()}...`;
  const legacyCand = makeCandidate({ repoPath, title: legacyTitle });
  const fullCand = makeCandidate({ repoPath, title: fullTitle, evidence: `User: "${fullTitle}"` });
  assert.notEqual(legacyCand.fingerprint, fullCand.fingerprint);

  const now = new Date('2026-12-19T06:00:00Z');
  const initialState = {
    ...emptyState(),
    proposals: [
      {
        ...legacyCand,
        id: 'spec_legacy_id',
        status: 'proposed',
        proposedAt: '2026-12-18T10:00:00Z',
        createdAt: '2026-12-18T10:00:00Z',
        updatedAt: '2026-12-18T10:00:00Z',
      },
    ],
    droppedFingerprints: {
      [legacyCand.fingerprint]: { at: '2026-12-18T11:00:00Z', title: legacyTitle, reason: 'old' },
    },
  };

  const next = upsertProposals(
    initialState,
    [{ ...fullCand, gate: { action: 'propose', effectivePAdopt: 0.75 } }],
    { now },
  );
  assert.equal(next.proposals.length, 1, 'Should merge instead of duplicating');
  assert.equal(next.proposals[0].id, 'spec_legacy_id', 'Should preserve existing id');
  assert.equal(next.proposals[0].fingerprint, legacyCand.fingerprint, 'Should preserve existing fingerprint');
  assert.equal(next.proposals[0].title, fullTitle, 'Should update title to full untruncated title');
  assert.equal(next.droppedFingerprints[legacyCand.fingerprint], undefined, 'Should clear legacy dropped key');
});

test('buildTournamentMatrices recovers a truncated tournament title from evidence', () => {
  const fullTitle =
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters';
  const legacyTitle = 'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region...';
  const evidence = `Deferred user request (1234abcd): "Next we should store \`PENDING_COMMIT_TIMESTAMP\` on every mutation audit row across multi-region clusters"`;
  const matrices = buildTournamentMatrices([
    {
      id: 'spec_t1',
      status: 'ready_branch',
      title: `${legacyTitle} [Variant A]`,
      evidence,
      tournament: { id: 'tour_1', title: legacyTitle, variantLabel: 'Variant A', approach: 'Direct' },
      build: { branch: 'spec/t1', diffLines: 12, testExitCode: 0, latencyMs: 1000 },
    },
  ]);
  assert.equal(matrices.length, 1);
  assert.equal(matrices[0].title, fullTitle);
});

test('upsertProposals does not duplicate a repaired legacy proposal on second scan', () => {
  const repoPath = '/tmp/demo-repo';
  const fullTitle =
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters safely';
  const legacyTitle = `${fullTitle.slice(0, 81).trimEnd()}...`;
  const legacyCand = makeCandidate({ repoPath, title: legacyTitle });
  const fullCand = makeCandidate({ repoPath, title: fullTitle, evidence: `User: "${fullTitle}"` });
  assert.notEqual(legacyCand.fingerprint, fullCand.fingerprint);

  const initialState = {
    ...emptyState(),
    proposals: [
      {
        ...legacyCand,
        id: 'spec_legacy_two_scan',
        status: 'proposed',
        proposedAt: '2026-12-18T10:00:00Z',
        createdAt: '2026-12-18T10:00:00Z',
        updatedAt: '2026-12-18T10:00:00Z',
      },
    ],
  };

  const afterScan1 = upsertProposals(
    initialState,
    [{ ...fullCand, gate: { action: 'propose', effectivePAdopt: 0.78 } }],
    { now: new Date('2026-12-19T06:00:00Z') },
  );
  assert.equal(afterScan1.proposals.length, 1);
  assert.equal(afterScan1.proposals[0].id, 'spec_legacy_two_scan');
  assert.equal(afterScan1.proposals[0].fingerprint, legacyCand.fingerprint);
  assert.equal(afterScan1.proposals[0].title, fullTitle);

  const afterScan2 = upsertProposals(
    afterScan1,
    [{ ...fullCand, gate: { action: 'propose', effectivePAdopt: 0.8 } }],
    { now: new Date('2026-12-19T06:15:00Z') },
  );
  assert.equal(afterScan2.proposals.length, 1, 'Second scan must not duplicate the repaired proposal');
  assert.equal(afterScan2.proposals[0].id, 'spec_legacy_two_scan');
  assert.equal(afterScan2.proposals[0].fingerprint, legacyCand.fingerprint);
  assert.equal(afterScan2.proposals[0].title, fullTitle);
});

test('upsertProposals never resurrects a discarded repaired legacy proposal on rescan', () => {
  const repoPath = '/tmp/demo-repo';
  const fullTitle =
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters safely';
  const legacyTitle = `${fullTitle.slice(0, 81).trimEnd()}...`;
  const legacyCand = makeCandidate({ repoPath, title: legacyTitle });
  const fullCand = makeCandidate({ repoPath, title: fullTitle, evidence: `User: "${fullTitle}"` });

  const initialState = {
    ...emptyState(),
    proposals: [
      {
        ...legacyCand,
        id: 'spec_legacy_discard',
        status: 'proposed',
        proposedAt: '2026-12-18T10:00:00Z',
        createdAt: '2026-12-18T10:00:00Z',
        updatedAt: '2026-12-18T10:00:00Z',
      },
    ],
  };

  const afterScan1 = upsertProposals(
    initialState,
    [{ ...fullCand, gate: { action: 'propose', effectivePAdopt: 0.78 } }],
    { now: new Date('2026-12-19T06:00:00Z') },
  );
  const discardedState = {
    ...afterScan1,
    proposals: afterScan1.proposals.map((p) => ({
      ...p,
      status: 'discarded',
      discardedAt: '2026-12-19T06:05:00Z',
    })),
  };

  const afterRescan = upsertProposals(
    discardedState,
    [{ ...fullCand, gate: { action: 'propose', effectivePAdopt: 0.85 } }],
    { now: new Date('2026-12-19T06:20:00Z') },
  );
  assert.equal(afterRescan.proposals.length, 1);
  assert.equal(afterRescan.proposals[0].status, 'discarded');
  assert.equal(afterRescan.proposals[0].id, 'spec_legacy_discard');
});

test('resolveProposalProvenance prefers untruncated label from sessionIndex over truncated linkedSessions label', () => {
  const convId = 'aaaa1111-2222-3333-4444-555566667777';
  const fullLabel = 'Refactor speculative scan deduplication for legacy truncated proposal titles';
  const sessionIndex = buildSessionLookupIndex([
    {
      conversationId: convId,
      label: fullLabel,
      observedAt: '2026-12-19T05:00:00Z',
    },
  ]);
  const provenance = resolveProposalProvenance(
    {
      linkedSessions: [{ id: convId, label: 'Refactor speculative scan deduplication…' }],
    },
    sessionIndex,
  );
  assert.equal(provenance.sessions.length, 1);
  assert.equal(provenance.sessions[0].label, fullLabel);
});

test('buildViewPayload ignores historical auth_error on queued, building, ready_branch, and already-decided proposals', () => {
  const cfg = makeTempConfigPaths();
  try {
    saveUserConfig(
      { decisions: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'global' } },
      cfg.userConfigPath,
    );
    const config = loadConfig(cfg);
    const raptErr = 'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
    const state = {
      ...emptyState(),
      decisionsNeedsReauth: false,
      lastScanStatus: 'ok',
      lastScanError: '',
      proposals: [
        {
          id: 'spec_q_auth',
          fingerprint: 'fp_q_auth',
          title: 'Queued proposal with stale auth_error',
          repoPath: '/tmp/demo',
          repoName: 'demo',
          status: 'queued',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: raptErr,
        },
        {
          id: 'spec_b_auth',
          fingerprint: 'fp_b_auth',
          title: 'Building proposal with stale auth_error',
          repoPath: '/tmp/demo',
          repoName: 'demo',
          status: 'building',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: raptErr,
        },
        {
          id: 'spec_r_auth',
          fingerprint: 'fp_r_auth',
          title: 'Ready branch proposal with stale auth_error',
          repoPath: '/tmp/demo',
          repoName: 'demo',
          status: 'ready_branch',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: raptErr,
        },
        {
          id: 'spec_p_decided',
          fingerprint: 'fp_p_decided',
          title: 'Proposed proposal that already has a decision',
          repoPath: '/tmp/demo',
          repoName: 'demo',
          status: 'proposed',
          decision: { pAdopt: 0.85, lane: 'propose_only', reviewTax: 0.4 },
          decisionStatus: 'auth_error',
          decisionError: raptErr,
        },
      ],
    };

    const view = buildViewPayload(state, config, {});
    assert.equal(view.decisionsNeedsReauth, false);
    assert.equal(view.decisionsReauthError, undefined);

    // An unscored `proposed` proposal with auth_error MUST still surface decisionsNeedsReauth
    state.proposals.push({
      id: 'spec_p_unscored_auth',
      fingerprint: 'fp_p_unscored_auth',
      title: 'Unscored proposed item hit invalid_rapt',
      repoPath: '/tmp/demo',
      repoName: 'demo',
      status: 'proposed',
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
    });
    const viewWithProposedAuthErr = buildViewPayload(state, config, {});
    assert.equal(viewWithProposedAuthErr.decisionsNeedsReauth, true);
    assert.equal(viewWithProposedAuthErr.decisionsReauthKind, 'expired_session');
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('upsertProposals clears stale decisionError when gate.action === "drop" transitions scored proposals', () => {
  const repoPath = '/tmp/demo-repo';
  const now = new Date('2026-12-20T12:00:00Z');
  const candGrace = makeCandidate({ repoPath, title: 'Restored proposal within grace period' });
  const candStale = makeCandidate({ repoPath, title: 'Normal proposal transitioning to stale' });
  const raptErr = 'ADC OAuth refresh failed: reauth related error (invalid_rapt).';

  const initialState = {
    ...emptyState(),
    proposals: [
      {
        ...candGrace,
        id: 'spec_drop_grace',
        status: 'proposed',
        restoredAt: new Date(now.getTime() - 3600_000).toISOString(),
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
      },
      {
        ...candStale,
        id: 'spec_drop_stale',
        status: 'proposed',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
      },
    ],
  };

  const next = upsertProposals(
    initialState,
    [
      {
        ...candGrace,
        decision: { pAdopt: 0.25, lane: 'skip', reviewTax: 1.2 },
        decisionStatus: 'scored',
        gate: { action: 'drop', reason: 'Below threshold' },
      },
      {
        ...candStale,
        decision: { pAdopt: 0.2, lane: 'skip', reviewTax: 1.3 },
        decisionStatus: 'scored',
        gate: { action: 'drop', reason: 'Below threshold' },
      },
    ],
    { now },
  );

  const pGrace = next.proposals.find((p) => p.id === 'spec_drop_grace');
  const pStale = next.proposals.find((p) => p.id === 'spec_drop_stale');
  assert.equal(pGrace.status, 'proposed');
  assert.equal(pGrace.decisionStatus, 'scored');
  assert.equal(pGrace.decisionError, '');
  assert.equal(pStale.status, 'stale');
  assert.equal(pStale.decisionStatus, 'scored');
  assert.equal(pStale.decisionError, '');
});

test('runSpeculativeScan auto-clears decisionsNeedsReauth and stale auth_error proposals on ADC recovery when scoredCount > 0 and scoredCount === 0', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    saveUserConfig(
      {
        decisions: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'global' },
        budget: { dailyDecisionCalls: 20 },
      },
      cfg.userConfigPath,
    );

    const raptErr = 'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
    let adcCalls = 0;
    let apiCalls = 0;

    const resolveAdcTokenImpl = async () => {
      adcCalls += 1;
      return { ok: true, accessToken: 'ya29.RecoveredToken', source: 'adc-authorized-user' };
    };
    const decisionsFetch = async () => {
      apiCalls += 1;
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.85, confidence: 0.85 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.7, confidence: 0.8 },
        },
        usage: { total_input_tokens: 100, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };

    // Part A: scoredCount > 0 leaves an older unharvested proposed auth_error item + queued auth_error item behind
    const seededA = readState(cfg.statePath);
    seededA.decisionsNeedsReauth = true;
    seededA.lastScanStatus = 'error';
    seededA.lastScanError = raptErr;
    seededA.proposals.push(
      {
        id: 'spec_unharvested_old',
        fingerprint: 'fp_unharvested_old',
        title: 'Older unharvested proposed item',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
      },
      {
        id: 'spec_queued_old',
        fingerprint: 'fp_queued_old',
        title: 'Queued item with stale auth_error',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'queued',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
      },
      {
        id: 'spec_decided_stale_err',
        fingerprint: 'fp_decided_stale_err',
        title: 'Already scored item carrying stale rapt error',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        decision: { pAdopt: 0.8, lane: 'propose_only', reviewTax: 0.5 },
        decisionStatus: 'scored',
        decisionError: raptErr,
      },
    );
    writeState(seededA, cfg.statePath);

    const freshCand = makeCandidate({ title: 'Fresh candidate scored after recovery', repoPath: repo, repoName: path.basename(repo) });
    const resA = await runSpeculativeScan({
      ...cfg,
      candidates: [freshCand],
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: decisionsFetch,
    });
    assert.equal(resA.scoredCount, 1);
    assert.equal(resA.state.decisionsNeedsReauth, false);
    assert.equal(resA.view.decisionsNeedsReauth, false);
    assert.equal(resA.state.lastScanError, '');
    assert.equal(resA.state.proposals.find((p) => p.id === 'spec_unharvested_old')?.decisionStatus, 'unscored');
    assert.equal(resA.state.proposals.find((p) => p.id === 'spec_unharvested_old')?.decisionError, '');
    assert.equal(resA.state.proposals.find((p) => p.id === 'spec_queued_old')?.decisionStatus, 'unscored');
    assert.equal(resA.state.proposals.find((p) => p.id === 'spec_queued_old')?.decisionError, '');
    assert.equal(resA.state.proposals.find((p) => p.id === 'spec_decided_stale_err')?.decisionError, '');

    // Part B1: scoredCount === 0 with empty candidates runs one cheap local ADC check (zero Decisions API calls)
    const seededB1 = readState(cfg.statePath);
    seededB1.decisionsNeedsReauth = true;
    seededB1.lastScanStatus = 'error';
    seededB1.lastScanError = raptErr;
    seededB1.proposals = seededB1.proposals.map((p) =>
      p.id === 'spec_unharvested_old' || p.id === 'spec_queued_old'
        ? { ...p, decisionStatus: 'auth_error', decisionError: raptErr }
        : p,
    );
    writeState(seededB1, cfg.statePath);

    adcCalls = 0;
    const apiBeforeB1 = apiCalls;
    const resB1 = await runSpeculativeScan({
      ...cfg,
      candidates: [],
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: decisionsFetch,
    });
    assert.equal(resB1.scoredCount, 0);
    assert.equal(adcCalls, 1);
    assert.equal(apiCalls, apiBeforeB1, 'Zero-candidate ADC recovery check must make zero Decisions API calls');
    assert.equal(resB1.state.decisionsNeedsReauth, false);
    assert.equal(resB1.view.decisionsNeedsReauth, false);
    assert.equal(resB1.state.lastScanStatus, 'ok');
    assert.equal(resB1.state.lastScanError, '');
    assert.equal(resB1.state.proposals.find((p) => p.id === 'spec_unharvested_old')?.decisionStatus, 'unscored');
    assert.equal(resB1.state.proposals.find((p) => p.id === 'spec_queued_old')?.decisionStatus, 'unscored');

    // Part B2: scoredCount === 0 with reused score candidate also clears decisionsNeedsReauth and stale auth_error
    const seededB2 = readState(cfg.statePath);
    seededB2.decisionsNeedsReauth = true;
    seededB2.lastScanError = raptErr;
    seededB2.proposals = seededB2.proposals.map((p) =>
      p.id === 'spec_queued_old'
        ? { ...p, decisionStatus: 'auth_error', decisionError: raptErr }
        : p,
    );
    writeState(seededB2, cfg.statePath);

    adcCalls = 0;
    const apiBeforeB2 = apiCalls;
    const resB2 = await runSpeculativeScan({
      ...cfg,
      candidates: [freshCand],
      reuseExistingScores: true,
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: decisionsFetch,
    });
    assert.equal(resB2.scoredCount, 0);
    assert.equal(resB2.reusedScoreCount, 1);
    assert.equal(adcCalls, 1);
    assert.equal(apiCalls, apiBeforeB2, 'Reused-only scan ADC recovery check must make zero Decisions API calls');
    assert.equal(resB2.state.decisionsNeedsReauth, false);
    assert.equal(resB2.view.decisionsNeedsReauth, false);
    assert.equal(resB2.state.proposals.find((p) => p.id === 'spec_queued_old')?.decisionStatus, 'unscored');

    // Part C: HTTP 403 auth_error from the current scan must NOT be wiped by local ADC recovery check
    const seededC = readState(cfg.statePath);
    seededC.decisionsNeedsReauth = true;
    writeState(seededC, cfg.statePath);
    const forbiddenCand = makeCandidate({ title: 'Forbidden 403 candidate', repoPath: repo, repoName: path.basename(repo) });
    const resC = await runSpeculativeScan({
      ...cfg,
      candidates: [forbiddenCand],
      env: {},
      resolveAdcTokenImpl,
      fetchImpl: async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: { message: 'Permission denied on Vertex project' } }),
      }),
    });
    const forbiddenProp = resC.state.proposals.find((p) => p.fingerprint === forbiddenCand.fingerprint);
    assert.equal(forbiddenProp?.decisionStatus, 'auth_error');
    assert.match(forbiddenProp?.decisionError || '', /403|Permission denied/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('transitioning historical auth_error proposals back to proposed clears decisionError and never resurrects decisionsNeedsReauth', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    saveUserConfig(
      { decisions: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'global' } },
      cfg.userConfigPath,
    );
    const config = loadConfig(cfg);
    const now = new Date('2026-12-20T15:00:00Z');
    const raptErr =
      'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
    const convId = 'conv-reauth-hold-11112222';
    const baseProposal = (id, overrides = {}) => ({
      id,
      fingerprint: `fp_${id}`,
      title: `Proposal ${id}`,
      repoPath: repo,
      repoName: path.basename(repo),
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: '2026-12-19T10:00:00Z',
      updatedAt: '2026-12-19T10:00:00Z',
      ...overrides,
    });

    // Pure helper sanity check (already-decided proposal keeps decision, clears ADC decisionError)
    const decidedCleaned = clearStaleProposalAuthError({
      id: 'spec_decided',
      decision: { pAdopt: 0.88, lane: 'propose_only', reviewTax: 0.4 },
      decisionStatus: 'scored',
      decisionError: raptErr,
    });
    assert.deepEqual(decidedCleaned.decision, { pAdopt: 0.88, lane: 'propose_only', reviewTax: 0.4 });
    assert.equal(decidedCleaned.decisionError, '');

    // 1. holdAutoQueuedBuildsForThread
    const heldInput = {
      ...emptyState(),
      decisionsNeedsReauth: false,
      proposals: [
        baseProposal('spec_hold_thread', {
          status: 'queued',
          conversationId: convId,
          queue: { priority: 'auto', order: 1, queuedAt: '2026-12-20T14:00:00Z' },
        }),
      ],
    };
    const heldRes = holdAutoQueuedBuildsForThread(heldInput, convId, 'Thread continued', now);
    assert.deepEqual(heldRes.heldIds, ['spec_hold_thread']);
    assert.equal(heldRes.state.proposals[0].status, 'proposed');
    assert.equal(heldRes.state.proposals[0].decisionStatus, 'unscored');
    assert.equal(heldRes.state.proposals[0].decisionError, '');
    assert.equal(buildViewPayload(heldRes.state, config, {}).decisionsNeedsReauth, false);

    // 2. dropAutoQueuedBuildsForTokenLimit
    const droppedInput = {
      ...emptyState(),
      decisionsNeedsReauth: false,
      proposals: [
        baseProposal('spec_drop_limit', {
          status: 'queued',
          queue: { priority: 'auto', order: 1, queuedAt: '2026-12-20T14:00:00Z' },
        }),
      ],
    };
    const droppedRes = dropAutoQueuedBuildsForTokenLimit(droppedInput, 'Daily token cap reached', now);
    assert.equal(droppedRes.droppedCount, 1);
    assert.equal(droppedRes.state.proposals[0].status, 'proposed');
    assert.equal(droppedRes.state.proposals[0].decisionStatus, 'unscored');
    assert.equal(droppedRes.state.proposals[0].decisionError, '');
    assert.equal(buildViewPayload(droppedRes.state, config, {}).decisionsNeedsReauth, false);

    // 3. restoreStaleProposal
    const staleInput = {
      ...emptyState(),
      decisionsNeedsReauth: false,
      proposals: [
        baseProposal('spec_restore_stale', {
          status: 'stale',
          staleReason: 'Below threshold',
          staleAt: '2026-12-19T12:00:00Z',
        }),
      ],
    };
    const staleRes = restoreStaleProposal(staleInput, 'spec_restore_stale', { now });
    assert.equal(staleRes.code, 'OK');
    assert.equal(staleRes.proposal.status, 'proposed');
    assert.equal(staleRes.proposal.decisionStatus, 'unscored');
    assert.equal(staleRes.proposal.decisionError, '');
    assert.equal(buildViewPayload(staleRes.state, config, {}).decisionsNeedsReauth, false);

    // 4. restoreDiscardBlockItemInState
    const discardInput = {
      ...emptyState(),
      decisionsNeedsReauth: false,
      proposals: [
        baseProposal('spec_restore_discard', {
          status: 'discarded',
          discardedBy: 'validity_scan',
          discardBlockId: 'blk_auth_1',
          resolvedAt: '2026-12-19T14:00:00Z',
        }),
      ],
      discardBlocks: [
        {
          id: 'blk_auth_1',
          createdAt: '2026-12-19T14:00:00Z',
          items: [
            {
              itemId: 'spec_restore_discard',
              kind: 'proposal',
              title: 'Proposal spec_restore_discard',
              repoPath: repo,
              repoName: path.basename(repo),
              category: 'obsolete_direction',
              reason: 'Validity scan discard',
              countedAsNegativeDiscard: false,
            },
          ],
        },
      ],
    };
    const discardRes = restoreDiscardBlockItemInState(
      discardInput,
      'blk_auth_1',
      'spec_restore_discard',
      { now },
    );
    assert.equal(discardRes.code, 'OK');
    assert.equal(discardRes.restoredProposal.status, 'proposed');
    assert.equal(discardRes.restoredProposal.decisionStatus, 'unscored');
    assert.equal(discardRes.restoredProposal.decisionError, '');
    assert.equal(buildViewPayload(discardRes.state, config, {}).decisionsNeedsReauth, false);

    // 5. unqueueSpeculativeBuild
    const unqueueState = readState(cfg.statePath, now);
    unqueueState.decisionsNeedsReauth = false;
    unqueueState.proposals = [
      baseProposal('spec_unqueue_auth', {
        status: 'queued',
        queue: { priority: 'manual', order: 1, queuedAt: '2026-12-20T14:00:00Z' },
      }),
    ];
    writeState(unqueueState, cfg.statePath);
    const unqueueRes = unqueueSpeculativeBuild('spec_unqueue_auth', { ...cfg, env: {}, now });
    assert.equal(unqueueRes.ok, true);
    assert.equal(unqueueRes.proposal.status, 'proposed');
    assert.equal(unqueueRes.proposal.decisionStatus, 'unscored');
    assert.equal(unqueueRes.proposal.decisionError, '');
    assert.equal(unqueueRes.view.decisionsNeedsReauth, false);

    // 6. drainBuildQueue active-thread hold
    const drainState = readState(cfg.statePath, now);
    drainState.decisionsNeedsReauth = false;
    drainState.sessions = [
      {
        conversationId: convId,
        status: 'active',
        workspaceRoot: repo,
        observedAt: now.toISOString(),
        lastActivityAt: now.toISOString(),
        turnSeq: 2,
      },
    ];
    drainState.proposals = [
      baseProposal('spec_drain_hold_auth', {
        status: 'queued',
        conversationId: convId,
        queue: { priority: 'auto', order: 1, queuedAt: '2026-12-20T14:00:00Z' },
      }),
    ];
    writeState(drainState, cfg.statePath);
    const drainRes = await drainBuildQueue({ ...cfg, env: {}, now, scanBrain: false });
    assert.equal(drainRes.ok, true);
    const drainedProp = drainRes.state.proposals.find((p) => p.id === 'spec_drain_hold_auth');
    assert.equal(drainedProp?.status, 'proposed');
    assert.equal(drainedProp?.decisionStatus, 'unscored');
    assert.equal(drainedProp?.decisionError, '');
    assert.equal(drainRes.view.decisionsNeedsReauth, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('switching away from Vertex ADC to an API key clears stale ADC lastScanError and decisionsNeedsReauth in buildViewPayload and runSpeculativeScan', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    saveUserConfig({ decisions: { useVertex: false } }, cfg.userConfigPath);
    const config = loadConfig(cfg);
    const env = { GEMINI_API_KEY: 'AIzaTestKeyForNonVertexAuth' };
    const raptErr =
      'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';

    const state = {
      ...emptyState(),
      decisionsNeedsReauth: true,
      lastScanStatus: 'error',
      lastScanError: raptErr,
      proposals: [
        {
          id: 'spec_adc_stale_p',
          fingerprint: 'fp_adc_stale_p',
          title: 'Stale ADC proposal',
          repoPath: repo,
          repoName: path.basename(repo),
          status: 'stale',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: raptErr,
        },
        {
          id: 'spec_adc_proposed_p',
          fingerprint: 'fp_adc_proposed_p',
          title: 'Proposed ADC proposal',
          repoPath: repo,
          repoName: path.basename(repo),
          status: 'proposed',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: raptErr,
        },
      ],
    };

    const view = buildViewPayload(state, config, env);
    assert.equal(view.decisionsConfigured, true);
    assert.equal(view.decisionsAuthSource, 'env');
    assert.equal(view.decisionsNeedsReauth, false);
    assert.equal(view.lastScanError, '');
    assert.equal(view.lastScanStatus, 'ok');

    // Non-ADC scan errors must remain visible when not using Vertex ADC
    const nonAdcView = buildViewPayload(
      { ...state, lastScanError: 'HTTP 429 rate limit exceeded', lastScanStatus: 'error' },
      config,
      env,
    );
    assert.equal(nonAdcView.lastScanError, 'HTTP 429 rate limit exceeded');
    assert.equal(nonAdcView.lastScanStatus, 'error');

    // runSpeculativeScan with 0 candidates persists the non-Vertex cleanup across proposed + stale
    writeState(state, cfg.statePath);
    const scanRes = await runSpeculativeScan({
      ...cfg,
      candidates: [],
      env,
    });
    assert.equal(scanRes.state.decisionsNeedsReauth, false);
    assert.equal(scanRes.state.lastScanError, '');
    assert.equal(scanRes.state.lastScanStatus, 'ok');
    assert.equal(
      scanRes.state.proposals.find((p) => p.id === 'spec_adc_stale_p')?.decisionStatus,
      'unscored',
    );
    assert.equal(
      scanRes.state.proposals.find((p) => p.id === 'spec_adc_stale_p')?.decisionError,
      '',
    );
    assert.equal(
      scanRes.state.proposals.find((p) => p.id === 'spec_adc_proposed_p')?.decisionStatus,
      'unscored',
    );
    assert.equal(scanRes.view.decisionsNeedsReauth, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('runBacklogIdeationSweep sets decisionsNeedsReauth on ADC failure and clears stale ADC state + stale proposals on subsequent scored sweep', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    saveUserConfig(
      {
        decisions: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'global' },
        budget: { dailyDecisionCalls: 20 },
        backlog: {
          enabled: true,
          ideationEnabled: true,
          ideationReposPerSweep: 1,
          ideationMaxIdeasPerRepo: 2,
          registeredRepos: [{ path: repo, name: path.basename(repo) }],
        },
        ideator: { enabled: false },
      },
      cfg.userConfigPath,
    );

    const raptErr =
      'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';

    // Seed two unblocked tracked backlog items plus an existing stale proposal carrying auth_error
    const initial = readState(cfg.statePath);
    initial.lastScanStatus = 'error';
    initial.lastScanError = raptErr;
    initial.backlog = {
      repos: {
        [repo]: {
          repoPath: repo,
          repoName: path.basename(repo),
          items: [
            {
              id: 'bl_item_1',
              key: 'BL-1',
              title: 'Add retry jitter guard to backlog sync worker',
              summary: 'Avoid thundering herd retries on transient failures',
              status: 'todo',
              dependsOn: [],
              files: ['index.mjs'],
            },
            {
              id: 'bl_item_2',
              key: 'BL-2',
              title: 'Emit structured latency metrics on queue drain completion',
              summary: 'Record drain timing counters for monitoring',
              status: 'todo',
              dependsOn: [],
              files: ['index.mjs'],
            },
          ],
        },
      },
    };
    initial.proposals = [
      {
        id: 'spec_stale_adc_backlog',
        fingerprint: 'fp_stale_adc_backlog',
        title: 'Stale proposal from earlier ADC outage',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'stale',
        staleAt: '2026-12-19T10:00:00Z',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
      },
    ];
    writeState(initial, cfg.statePath);

    // Step 1: Sweep fails with ADC invalid_rapt -> sets decisionsNeedsReauth: true
    const failRes = await runBacklogIdeationSweep({
      ...cfg,
      force: true,
      ideator: false,
      maxIdeasPerRepo: 1,
      env: {},
      now: new Date('2026-12-20T16:00:00Z'),
      resolveAdcTokenImpl: async () => ({
        ok: false,
        needsReauth: true,
        error: raptErr,
      }),
    });
    assert.equal(failRes.scoredCount, 0);
    assert.equal(failRes.state.decisionsNeedsReauth, true);
    assert.equal(failRes.view.decisionsNeedsReauth, true);

    // Step 2: Subsequent sweep succeeds (scoredCount > 0 && !detectedNeedsReauth) ->
    // clears decisionsNeedsReauth, stale ADC lastScanError, and stale/proposed auth_error proposals
    const okBody = {
      model: 'gemini-decision-2',
      answers: {
        worth_speculating: { type: 'noul', noul: 0.86, confidence: 0.86 },
        execution_lane: {
          type: 'choice',
          choice: 'propose_only',
          confidence: 0.8,
          probabilities: { auto_build: 0.15, propose_only: 0.8, skip: 0.05 },
        },
        review_tax: { type: 'score', score: 0.6, confidence: 0.8 },
      },
      usage: { total_input_tokens: 110, total_output_tokens: 0 },
    };
    const okRes = await runBacklogIdeationSweep({
      ...cfg,
      force: true,
      ideator: false,
      maxIdeasPerRepo: 2,
      env: {},
      now: new Date('2026-12-20T16:15:00Z'),
      resolveAdcTokenImpl: async () => ({
        ok: true,
        accessToken: 'ya29.RecoveredBacklogToken',
        source: 'adc-authorized-user',
      }),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(okBody),
        json: async () => okBody,
      }),
    });
    assert.ok(okRes.scoredCount >= 1, 'Expected at least 1 newly scored backlog proposal');
    assert.equal(okRes.state.decisionsNeedsReauth, false);
    assert.equal(okRes.state.lastScanError, '');
    assert.equal(okRes.state.lastScanStatus, 'ok');
    assert.equal(okRes.view.decisionsNeedsReauth, false);
    assert.equal(okRes.view.lastScanError, '');

    const cleanedStale = okRes.state.proposals.find((p) => p.id === 'spec_stale_adc_backlog');
    assert.equal(cleanedStale?.decisionStatus, 'unscored');
    assert.equal(cleanedStale?.decisionError, '');

    // Every remaining non-terminal proposal from Step 1 that had auth_error is also cleaned
    const leftoverAuthErrors = okRes.state.proposals.filter((p) => p.decisionStatus === 'auth_error');
    assert.equal(leftoverAuthErrors.length, 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});
