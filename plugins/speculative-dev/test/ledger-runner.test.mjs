import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeCandidate } from '../scripts/harvester.mjs';
import { buildFeedbackSummary, readState, saveUserConfig } from '../scripts/ledger.mjs';
import {
  adoptProposal,
  createSpeculativeWorktree,
  discardProposal,
  flushWorktreeForProposal,
  launchSpeculativeBuild,
  runSpeculativeScan,
  setSpeculativeMode,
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
          model: 'gemini-decision-1',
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

test('Silent Flush deletes worktree & branch on failing tests and on oversized diff > maxDiffLines', () => {
  const repo = makeTempGitRepo();
  try {
    // Case 0: empty diff (0 lines changed) is refused without promoting to ready_branch
    const wtEmpty = createSpeculativeWorktree(repo, 'empty-diff-case');
    const emptyRes = verifyAndGateWorktree(wtEmpty.worktreePath, {
      maxDiffLines: 250,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtEmpty.branch,
      baseCommit: wtEmpty.baseCommit,
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.outcome, 'empty_diff');
    assert.equal(emptyRes.diffLines, 0);
    assert.equal(fs.existsSync(wtEmpty.worktreePath), true);

    // Case 1: failing test command
    const wtFail = createSpeculativeWorktree(repo, 'failing-test-case');
    fs.writeFileSync(path.join(wtFail.worktreePath, 'small.mjs'), 'export const x = 1;\n');
    const failRes = verifyAndGateWorktree(wtFail.worktreePath, {
      maxDiffLines: 250,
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

    // Case 2: oversized diff exceeding maxDiffLines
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
    assert.equal(bigRes.outcome, 'flushed_red');
    assert.ok(bigRes.diffLines > 20);
    assert.equal(fs.existsSync(wtBig.worktreePath), false);

    // Case 2b: malformed NaN maxDiffLines falls back safely to 250 and still flushes oversized diff
    const wtNan = createSpeculativeWorktree(repo, 'nan-diff-cap-case');
    const hugeContent = Array.from({ length: 270 }, (_, i) => `export const n${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(wtNan.worktreePath, 'huge2.mjs'), hugeContent);
    const nanRes = verifyAndGateWorktree(wtNan.worktreePath, {
      maxDiffLines: 'abc',
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtNan.branch,
      baseCommit: wtNan.baseCommit,
    });
    assert.equal(nanRes.ok, false);
    assert.equal(nanRes.outcome, 'flushed_red');
    assert.equal(nanRes.maxDiffLines, 250);
    assert.equal(fs.existsSync(wtNan.worktreePath), false);

    // Case 3: green small diff passes and keeps worktree
    const wtOk = createSpeculativeWorktree(repo, 'green-small-case');
    fs.writeFileSync(path.join(wtOk.worktreePath, 'ok.mjs'), 'export const ok = true;\n');
    const okRes = verifyAndGateWorktree(wtOk.worktreePath, {
      maxDiffLines: 250,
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
        budget: { dailySpeculativeBuilds: 1, dailyDecisionCalls: 2, dailyTokenEstimateCap: 50000 },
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

    // 3. Switch to auto-budget: builds only up to dailySpeculativeBuilds cap (1)
    setSpeculativeMode('auto-budget', cfg);
    // Bump decision call cap so scan can re-evaluate
    saveUserConfig({ budget: { dailyDecisionCalls: 10, dailySpeculativeBuilds: 1 } }, cfg.userConfigPath);
    const autoScan = await runSpeculativeScan({
      ...cfg,
      candidates: [c1, c2],
      env: { GEMINI_API_KEY: 'test-key' },
      dispatchConversation: false,
    });
    assert.equal(autoScan.autoBuiltCount, 1);
    const builtProp = autoScan.state.proposals.find((p) => p.status === 'building');
    assert.ok(builtProp);
    assert.equal(builtProp.build.dispatchStatus, 'worktree_ready');
    assert.ok(fs.existsSync(path.join(builtProp.build.worktreePath, '.speculative-brief.md')));

    // Attempting a second non-forced build hits BUDGET_EXHAUSTED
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
