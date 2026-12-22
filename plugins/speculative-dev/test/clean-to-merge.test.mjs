import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readState, writeState } from '../scripts/ledger.mjs';
import {
  adoptProposal,
  buildSpeculativePrompt,
  createSpeculativeWorktree,
  flushWorktreeForProposal,
  inspectBuilderTranscriptActivity,
  inspectWorktreeMergeReadiness,
  launchSpeculativeBuild,
  pollActiveBuildsAndDrain,
  resolveSafeTestCommand,
  verifyAndGateWorktree,
  verifyAndGateWorktreeAsync,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-clean-merge-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const add = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(dir, 'sprite.png.import'), 'remap/importer="texture"\nvalid=true\n');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'clean-merge-test', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeTempConfigPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-clean-merge-cfg-'));
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('1. .speculative-brief.md is excluded in .git/info/exclude, never committed; force-committed brief, .ast-graph/, or conflict markers flush red', () => {
  const repo = makeTempGitRepo();
  try {
    const wt = createSpeculativeWorktree(repo, 'brief-exclude-check');
    const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /^\.worktrees\/$/m);
    assert.match(exclude, /^\.speculative-brief\.md$/m);
    assert.equal(fs.existsSync(path.join(repo, '.gitignore')), false);

    // Untracked brief + clean feature file -> auto-commit ignores .speculative-brief.md
    fs.writeFileSync(path.join(wt.worktreePath, '.speculative-brief.md'), '# Brief\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'helper.js'), 'export const sub = (a, b) => a - b;\n');
    const res = verifyAndGateWorktree(wt.worktreePath, {
      maxDiffLines: 100,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wt.branch,
      baseBranch: wt.baseBranch,
      baseCommit: wt.baseCommit,
      commitTitle: 'Add sub helper',
    });
    assert.equal(res.ok, true);
    assert.equal(res.outcome, 'ready_branch');
    assert.equal(runGit(wt.worktreePath, ['ls-files', '--', '.speculative-brief.md']), '');
    assert.equal(runGit(wt.worktreePath, ['status', '--porcelain', '-uall']), '');

    // Force-committing .speculative-brief.md must flush red
    const wtBrief = createSpeculativeWorktree(repo, 'force-brief-commit');
    fs.writeFileSync(path.join(wtBrief.worktreePath, '.speculative-brief.md'), '# Leaked\n');
    fs.writeFileSync(path.join(wtBrief.worktreePath, 'a.js'), 'export const a = 1;\n');
    runGit(wtBrief.worktreePath, ['add', '-f', '.speculative-brief.md', 'a.js']);
    runGit(wtBrief.worktreePath, ['commit', '-m', 'oops committed brief']);
    const briefRes = verifyAndGateWorktree(wtBrief.worktreePath, {
      maxDiffLines: 100,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtBrief.branch,
      baseBranch: wtBrief.baseBranch,
      baseCommit: wtBrief.baseCommit,
    });
    assert.equal(briefRes.ok, false);
    assert.equal(briefRes.outcome, 'flushed_red');
    assert.match(briefRes.reason, /\.speculative-brief\.md/);
    assert.equal(fs.existsSync(wtBrief.worktreePath), false);

    // Force-committing ephemeral .ast-graph/ file must flush red
    const wtAst = createSpeculativeWorktree(repo, 'force-ast-commit');
    fs.mkdirSync(path.join(wtAst.worktreePath, '.ast-graph'), { recursive: true });
    fs.writeFileSync(path.join(wtAst.worktreePath, '.ast-graph', 'manifest.json'), '{"v":1}\n');
    runGit(wtAst.worktreePath, ['add', '-f', '.ast-graph/manifest.json']);
    runGit(wtAst.worktreePath, ['commit', '-m', 'oops committed ast-graph']);
    const astRes = verifyAndGateWorktree(wtAst.worktreePath, {
      maxDiffLines: 100,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtAst.branch,
      baseBranch: wtAst.baseBranch,
      baseCommit: wtAst.baseCommit,
    });
    assert.equal(astRes.ok, false);
    assert.equal(astRes.outcome, 'flushed_red');
    assert.match(astRes.reason, /\.ast-graph/);
    assert.equal(fs.existsSync(wtAst.worktreePath), false);

    // Conflict markers added in committed diff must flush red
    const wtConflictMarker = createSpeculativeWorktree(repo, 'conflict-marker-commit');
    fs.writeFileSync(
      path.join(wtConflictMarker.worktreePath, 'broken.js'),
      '<<<<<<< HEAD\nexport const x = 1;\n=======\nexport const x = 2;\n>>>>>>> main\n',
    );
    const markerRes = verifyAndGateWorktree(wtConflictMarker.worktreePath, {
      maxDiffLines: 100,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtConflictMarker.branch,
      baseBranch: wtConflictMarker.baseBranch,
      baseCommit: wtConflictMarker.baseCommit,
    });
    assert.equal(markerRes.ok, false);
    assert.equal(markerRes.outcome, 'flushed_red');
    assert.match(markerRes.reason, /conflict markers/i);
    assert.equal(fs.existsSync(wtConflictMarker.worktreePath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('2. Clean uncommitted changes auto-commit onto spec/* and real git merge succeeds; autoCommit: false flushes dirty worktree', async () => {
  const repo = makeTempGitRepo();
  try {
    // Default autoCommit (sync verifier): commits cleanly and real git merge into main succeeds
    const wt = createSpeculativeWorktree(repo, 'auto-commit-clean');
    fs.writeFileSync(path.join(wt.worktreePath, '.speculative-brief.md'), '# Brief\n');
    fs.writeFileSync(path.join(wt.worktreePath, 'multiply.js'), 'export const mul = (a, b) => a * b;\n');
    const okRes = verifyAndGateWorktree(wt.worktreePath, {
      maxDiffLines: 50,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wt.branch,
      baseBranch: wt.baseBranch,
      baseCommit: wt.baseCommit,
      commitTitle: 'Add mul helper',
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.outcome, 'ready_branch');
    assert.equal(okRes.diffLines, 1);
    assert.equal(okRes.mergeReadiness.clean, true);
    assert.equal(okRes.mergeReadiness.workingTreeClean, true);
    assert.equal(okRes.mergeReadiness.commitsAhead, 1);
    assert.equal(okRes.mergeReadiness.autoCommitted, true);
    assert.equal(okRes.mergeReadiness.mergeable, true);
    assert.equal(runGit(wt.worktreePath, ['status', '--porcelain', '-uall']), '');

    // Real git merge into main succeeds cleanly and applies multiply.js without .speculative-brief.md
    runGit(repo, ['merge', '--no-ff', '-m', 'merge spec branch', wt.branch]);
    assert.equal(fs.existsSync(path.join(repo, 'multiply.js')), true);
    assert.equal(fs.existsSync(path.join(repo, '.speculative-brief.md')), false);

    // Async verifier parity check
    const wtAsync = createSpeculativeWorktree(repo, 'auto-commit-async');
    fs.writeFileSync(path.join(wtAsync.worktreePath, 'divide.js'), 'export const div = (a, b) => a / b;\n');
    const asyncRes = await verifyAndGateWorktreeAsync(wtAsync.worktreePath, {
      maxDiffLines: 50,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtAsync.branch,
      baseBranch: wtAsync.baseBranch,
      baseCommit: wtAsync.baseCommit,
      commitTitle: 'Add div helper',
    });
    assert.equal(asyncRes.ok, true);
    assert.equal(asyncRes.mergeReadiness.clean, true);
    assert.equal(asyncRes.mergeReadiness.commitsAhead, 1);
    assert.equal(asyncRes.mergeReadiness.autoCommitted, true);

    // autoCommit: false rejects dirty uncommitted worktree and flushes red
    const wtNoAuto = createSpeculativeWorktree(repo, 'no-auto-commit');
    fs.writeFileSync(path.join(wtNoAuto.worktreePath, 'dirty.js'), 'export const d = 1;\n');
    const noAutoRes = verifyAndGateWorktree(wtNoAuto.worktreePath, {
      maxDiffLines: 50,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtNoAuto.branch,
      baseBranch: wtNoAuto.baseBranch,
      baseCommit: wtNoAuto.baseCommit,
      autoCommit: false,
    });
    assert.equal(noAutoRes.ok, false);
    assert.equal(noAutoRes.outcome, 'flushed_red');
    assert.match(noAutoRes.reason, /uncommitted/i);
    assert.equal(fs.existsSync(wtNoAuto.worktreePath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('3. Verification tests mutating clean tracked files (.import sidecars) + creating temp untracked files are restored post-test', async () => {
  const repo = makeTempGitRepo();
  try {
    const wt = createSpeculativeWorktree(repo, 'test-side-effect-cleanup');
    fs.writeFileSync(path.join(wt.worktreePath, 'feature.js'), 'export const f = 42;\n');

    // Test command mutates tracked sprite.png.import with 40 lines (> maxDiffLines=10!) and writes a temp untracked file
    const mutatingCmd =
      'node -e "const fs=require(\'fs\'); fs.appendFileSync(\'sprite.png.import\', Array.from({length:40},(_,i)=>\'line=\'+i).join(\'\\n\')+\'\\n\'); fs.writeFileSync(\'test-cache.tmp\', \'junk\\n\');"';

    const res = await verifyAndGateWorktreeAsync(wt.worktreePath, {
      maxDiffLines: 10,
      testCommand: mutatingCmd,
      repoRoot: repo,
      branch: wt.branch,
      baseBranch: wt.baseBranch,
      baseCommit: wt.baseCommit,
      commitTitle: 'Clean feature despite test side-effects',
    });

    assert.equal(res.ok, true, `Expected test side-effects to be restored, got: ${res.reason}`);
    assert.equal(res.outcome, 'ready_branch');
    assert.equal(res.diffLines, 1);
    assert.equal(res.mergeReadiness.clean, true);
    assert.equal(fs.existsSync(path.join(wt.worktreePath, 'test-cache.tmp')), false);
    assert.equal(
      fs.readFileSync(path.join(wt.worktreePath, 'sprite.png.import'), 'utf8'),
      'remap/importer="texture"\nvalid=true\n',
    );
    const committedFiles = runGit(wt.worktreePath, ['diff', '--name-only', `${wt.baseCommit}..HEAD`]);
    assert.equal(committedFiles, 'feature.js');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('4. Real merge conflict when baseBranch advances on the same line is caught by git merge-tree and flushes red', () => {
  const repo = makeTempGitRepo();
  try {
    const wt = createSpeculativeWorktree(repo, 'conflicting-spec');
    // Spec worktree modifies line 1 of index.js
    fs.writeFileSync(path.join(wt.worktreePath, 'index.js'), 'export const add = (a, b) => Number(a) + Number(b);\n');

    // Main branch also advances on line 1 of index.js differently
    fs.writeFileSync(path.join(repo, 'index.js'), 'export const add = (x, y) => x + y + 0;\n');
    runGit(repo, ['add', 'index.js']);
    runGit(repo, ['commit', '-m', 'main changed add signature']);

    const res = verifyAndGateWorktree(wt.worktreePath, {
      maxDiffLines: 50,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wt.branch,
      baseBranch: 'main',
      baseCommit: wt.baseCommit,
    });

    assert.equal(res.ok, false);
    assert.equal(res.outcome, 'flushed_red');
    assert.match(res.reason, /conflicts when merging into main/i);
    assert.equal(res.mergeReadiness.mergeable, false);
    assert.ok(res.mergeReadiness.conflictFiles.includes('index.js'));
    assert.equal(fs.existsSync(wt.worktreePath), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('5. adoptProposal live merge-readiness gate blocks dirty/conflicting ready_branch (409 on HTTP) and returns mergeCommand across runner/server/CLI/UI', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  const srv = createSpeculativeServer({
    statePath: cfg.statePath,
    userConfigPath: cfg.userConfigPath,
    port: 0,
    buildPoll: false,
    ambient: { enabled: false },
    validity: { enabled: false },
    dispatchConversation: false,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  const htmlRes = await fetch(`${baseUrl}/`);
  const htmlText = await htmlRes.text();
  const csrfMatch = htmlText.match(/name="speculative-csrf" content="([^"]+)"/);
  const csrfToken = csrfMatch ? csrfMatch[1] : '';
  const authHeaders = {
    'Content-Type': 'application/json',
    'x-speculative-csrf': csrfToken,
  };

  try {
    // Check UI HTML contract contains clean-to-merge summary + merge command + adopt merge hint
    assert.match(htmlText, /Clean to merge into /);
    assert.match(htmlText, /Merge command:/);
    assert.match(htmlText, /res\.mergeCommand/);

    const st = readState(cfg.statePath);
    st.proposals.push({
      id: 'spec_adopt001',
      fingerprint: 'fp-adopt-1',
      slug: 'adopt-clean-check',
      title: 'Add safe multiply helper',
      repoPath: repo,
      repoName: path.basename(repo),
      status: 'proposed',
      testHint: 'node -e "process.exit(0)"',
    });
    writeState(st, cfg.statePath);

    const built = await launchSpeculativeBuild('spec_adopt001', {
      ...cfg,
      force: true,
      dispatchConversation: false,
    });
    assert.equal(built.ok, true);
    fs.writeFileSync(path.join(built.worktreePath, 'index.js'), 'export const add = (a, b) => (a ?? 0) + (b ?? 0);\n');

    // Verify via CLI -> ready_branch with mergeReadiness
    const verifyOut = [];
    const verifyCode = await runCli(
      ['verify', 'spec_adopt001', '--test-cmd', 'node -e "process.exit(0)"', '--state', cfg.statePath, '--config', cfg.userConfigPath, '--no-drain'],
      { stdout: (s) => verifyOut.push(s), stderr: (s) => verifyOut.push(s), notify: false },
    );
    assert.equal(verifyCode, 0);
    assert.match(verifyOut.join('\n'), /clean to merge into main/i);
    assert.match(verifyOut.join('\n'), /Commit:/);

    // CLI status shows clean-to-merge metadata + merge cmd
    const statusOut = [];
    const statusCode = await runCli(
      ['status', '--state', cfg.statePath, '--config', cfg.userConfigPath],
      { stdout: (s) => statusOut.push(s), stderr: (s) => statusOut.push(s), notify: false },
    );
    assert.equal(statusCode, 0);
    assert.match(statusOut.join('\n'), /Merge: clean into main/);
    assert.match(statusOut.join('\n'), /Merge cmd:.*git merge --no-ff/);

    // Now dirty the ready_branch worktree -> adoptProposal MUST block with NOT_CLEAN_TO_MERGE
    fs.writeFileSync(path.join(built.worktreePath, 'stray.tmp'), 'oops\n');
    const dirtyAdopt = adoptProposal('spec_adopt001', cfg);
    assert.equal(dirtyAdopt.ok, false);
    assert.equal(dirtyAdopt.code, 'NOT_CLEAN_TO_MERGE');
    assert.equal(dirtyAdopt.mergeReadiness.workingTreeClean, false);

    // HTTP POST /adopt also returns 409 Conflict with NOT_CLEAN_TO_MERGE
    const httpDirty = await fetch(`${baseUrl}/api/proposals/spec_adopt001/adopt`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(httpDirty.status, 409);
    const httpDirtyJson = await httpDirty.json();
    assert.equal(httpDirtyJson.code, 'NOT_CLEAN_TO_MERGE');

    // Clean the stray file, then introduce a real drift conflict on main -> adopt MUST block
    fs.rmSync(path.join(built.worktreePath, 'stray.tmp'));
    fs.writeFileSync(path.join(repo, 'index.js'), 'export const add = (p, q) => p + q + 99;\n');
    runGit(repo, ['add', 'index.js']);
    runGit(repo, ['commit', '-m', 'conflicting drift on main']);

    const conflictAdopt = adoptProposal('spec_adopt001', cfg);
    assert.equal(conflictAdopt.ok, false);
    assert.equal(conflictAdopt.code, 'NOT_CLEAN_TO_MERGE');
    assert.equal(conflictAdopt.mergeReadiness.mergeable, false);

    // Reset main back to pre-drift commit -> live readiness is clean again and HTTP /adopt performs real merge + cleanup
    runGit(repo, ['reset', '--hard', 'HEAD~1']);
    const liveReadiness = inspectWorktreeMergeReadiness(built.worktreePath, {
      repoRoot: repo,
      branch: built.branch,
      baseBranch: 'main',
      baseCommit: built.proposal.build.baseCommit,
    });
    assert.equal(liveReadiness.clean, true);

    const httpClean = await fetch(`${baseUrl}/api/proposals/spec_adopt001/adopt`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(httpClean.status, 200);
    const httpCleanJson = await httpClean.json();
    assert.equal(httpCleanJson.ok, true);
    assert.equal(httpCleanJson.merged, true);
    assert.equal(httpCleanJson.alreadyMerged, false);
    assert.equal(httpCleanJson.mergedIntoBranch, 'main');
    assert.match(httpCleanJson.mergeCommit, /^[0-9a-f]{40}$/i);
    assert.equal(httpCleanJson.cleanedWorktree, true);
    assert.equal(httpCleanJson.mergeCommand, '');
    assert.equal(httpCleanJson.mergeReadiness.clean, true);
    assert.equal(fs.existsSync(built.worktreePath), false, 'Worktree should be removed after merge');
    assert.equal(runGit(repo, ['branch', '--list', built.branch]), '', 'Merged spec/* branch should be deleted');
    assert.match(fs.readFileSync(path.join(repo, 'index.js'), 'utf8'), /\(a \?\? 0\) \+ \(b \?\? 0\)/);
    assert.equal(httpCleanJson.view.activeProposals.some((p) => p.id === 'spec_adopt001'), false);
    assert.equal(httpCleanJson.view.completedProposals.some((p) => p.id === 'spec_adopt001' && p.build?.merged === true), true);
  } finally {
    await new Promise((r) => srv.server.close(r));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('6. pollActiveBuildsAndDrain protects active background tasks, index.lock, idleSettleMs & uncommittedSettleMs, then verifies cleanly once finished', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-clean-merge-brain-'));
  const convId = 'builder-bg-task-64dac865';
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  const tasksDir = path.join(brainDir, convId, '.system_generated', 'tasks');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  const t0 = new Date('2026-12-12T10:00:00.000Z');
  let convState = { runState: 'RUN_STATE_IDLE', updateTime: new Date(t0.getTime() + 10_000).toISOString() };

  const lsServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { id: convId } }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { conversationId: convId, state: convState } }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsEnv = {
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsServer.address().port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-bg',
  };

  try {
    const st = readState(cfg.statePath, t0);
    st.proposals.push({
      id: 'spec_bg000001',
      fingerprint: 'fp-bg-1',
      slug: 'bg-task-protection',
      title: 'Add scoped parser guard',
      repoPath: repo,
      repoName: path.basename(repo),
      status: 'proposed',
      testHint: 'node -e "process.exit(0)"',
    });
    writeState(st, cfg.statePath);

    const launched = await launchSpeculativeBuild('spec_bg000001', {
      ...cfg,
      env: lsEnv,
      now: t0,
      force: true,
    });
    assert.equal(launched.ok, true);
    assert.equal(launched.dispatchStatus, 'dispatched');

    // Simulate oversized dirty diff while builder waits on background vitest task-122
    const bigTemp = Array.from({ length: 300 }, (_, i) => `temp=${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(launched.worktreePath, 'sprite.png.import'), bigTemp);
    fs.writeFileSync(path.join(launched.worktreePath, 'guard.js'), 'export const guard = (v) => v ?? 0;\n');
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        timestamp: new Date(t0.getTime() + 10_000).toISOString(),
        content: 'Tool is running as a background task with task id: task-122',
      }) + '\n',
    );

    // Even at t0 + 30s with RUN_STATE_IDLE and oversized diff, active background task MUST prevent Silent Flush!
    const t30 = new Date(t0.getTime() + 30_000);
    const pollBg = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      env: lsEnv,
      now: t30,
      minAgeMs: 15_000,
    });
    assert.equal(pollBg.verified.length, 0);
    assert.equal(fs.existsSync(launched.worktreePath), true, 'Worktree must NOT be deleted while background task runs');
    const afterBg = pollBg.state.proposals.find((p) => p.id === 'spec_bg000001');
    assert.equal(afterBg.status, 'building');
    assert.equal(afterBg.build.builderRunState, 'RUN_STATE_IDLE');
    assert.equal(afterBg.build.autoVerifyDeferredReason, 'background_task_running');

    // Background task finishes and builder cleans up temp .import mutation
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        timestamp: new Date(t0.getTime() + 40_000).toISOString(),
        content: '[Message] timestamp=2026-12-12T10:00:40.000Z sender=task-122 Task id "task-122" finished with exit code 0',
      }) + '\n',
    );
    runGit(launched.worktreePath, ['checkout', '--', 'sprite.png.import']);
    convState = { runState: 'RUN_STATE_IDLE', updateTime: new Date(t0.getTime() + 45_000).toISOString() };

    // Test index.lock protection directly via inspectBuilderTranscriptActivity
    const gitDirRaw = runGit(launched.worktreePath, ['rev-parse', '--git-dir']);
    const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(launched.worktreePath, gitDirRaw);
    const lockPath = path.join(gitDir, 'index.lock');
    fs.writeFileSync(lockPath, '');
    const lockAct = inspectBuilderTranscriptActivity(convId, launched.worktreePath, {
      brainDir,
      now: new Date(t0.getTime() + 50_000),
      idleSettleMs: 0,
    });
    assert.equal(lockAct.busy, true);
    assert.equal(lockAct.reason, 'git_index_locked');
    fs.rmSync(lockPath);

    // At t0 + 60s (15s after updateTime < 45s idleSettleMs): deferred by idle_settle_grace
    const pollIdleGrace = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      env: lsEnv,
      now: new Date(t0.getTime() + 60_000),
      minAgeMs: 15_000,
    });
    assert.equal(pollIdleGrace.verified.length, 0);
    assert.equal(
      pollIdleGrace.state.proposals.find((p) => p.id === 'spec_bg000001').build.autoVerifyDeferredReason,
      'idle_settle_grace',
    );

    // At t0 + 105s (60s after updateTime >= 45s idleSettleMs, but < 120s uncommittedSettleMs with 0 commits): deferred by uncommitted_settle_grace
    const pollUncommitted = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      env: lsEnv,
      now: new Date(t0.getTime() + 105_000),
      minAgeMs: 15_000,
    });
    assert.equal(pollUncommitted.verified.length, 0);
    assert.equal(
      pollUncommitted.state.proposals.find((p) => p.id === 'spec_bg000001').build.autoVerifyDeferredReason,
      'uncommitted_settle_grace',
    );

    // At t0 + 180s (> 120s after updateTime): auto-verifies cleanly, auto-commits guard.js, and promotes to ready_branch
    const pollReady = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      env: lsEnv,
      now: new Date(t0.getTime() + 180_000),
      minAgeMs: 15_000,
    });
    assert.equal(pollReady.verified.length, 1);
    assert.equal(pollReady.verified[0].outcome, 'ready_branch');
    const finalProp = pollReady.state.proposals.find((p) => p.id === 'spec_bg000001');
    assert.equal(finalProp.status, 'ready_branch');
    assert.equal(finalProp.build.mergeReadiness.clean, true);
    assert.equal(finalProp.build.mergeReadiness.commitsAhead, 1);
    assert.equal(runGit(launched.worktreePath, ['status', '--porcelain', '-uall']), '');
  } finally {
    await new Promise((r) => lsServer.close(r));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('7. resolveSafeTestCommand synthesizes targeted test command from targetFiles when omitted, and buildSpeculativePrompt includes clean-to-merge hygiene rules', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-targeted-synth-'));
  try {
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'targeted-synth', scripts: { test: 'node --test' } }),
    );
    fs.writeFileSync(path.join(repo, 'tests', 'parser.test.mjs'), "import test from 'node:test';\n");

    // When targetedTestCommand is omitted, synthesize targeted command for existing target test file
    assert.equal(
      resolveSafeTestCommand(repo, 'npm test', '', ['src/parser.mjs', 'tests/parser.test.mjs']),
      'node --test tests/parser.test.mjs',
    );

    // When targetFiles includes a non-existent new test file, fall back safely to full repo suite
    assert.equal(
      resolveSafeTestCommand(repo, 'npm test', '', ['tests/parser.test.mjs', 'tests/missing.test.mjs']),
      'npm test',
    );

    const prompt = buildSpeculativePrompt(
      {
        title: 'Guard parser edge case',
        repoPath: repo,
        files: ['src/parser.mjs', 'tests/parser.test.mjs'],
        testHint: 'npm test',
      },
      {
        worktreePath: path.join(repo, '.worktrees', 'spec-guard-parser'),
        branch: 'spec/guard-parser',
        baseBranch: 'main',
      },
      { budget: { maxDiffLines: 120 }, ambientContext: { projectLaws: false } },
    );

    assert.match(prompt, /Verification command: node --test tests\/parser\.test\.mjs/);
    assert.match(prompt, /prefer targeted test commands/i);
    assert.match(prompt, /git checkout -- <file>/);
    assert.match(prompt, /Never commit `\.speculative-brief\.md`/);
    assert.match(prompt, /commit your scoped changes onto `spec\/guard-parser`/);
    assert.match(prompt, /git status --short/);
    assert.match(prompt, /merges cleanly into `main`/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('8. Real <convId>/task-N background task IDs track concurrent/sequential tasks independently and match tasks/task-N.log', () => {
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-real-taskid-brain-'));
  const convId = '64dac865-aaaa-4bbb-8ccc-111111111111';
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  const tasksDir = path.join(brainDir, convId, '.system_generated', 'tasks');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  try {
    const wt = createSpeculativeWorktree(repo, 'real-task-id-guard');
    const t0 = new Date('2026-12-12T20:00:00.000Z');
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: new Date(t0.getTime() + 1000).toISOString(),
          content: `Tool is running as a background task with task id: ${convId}/task-105`,
        }),
        JSON.stringify({
          timestamp: new Date(t0.getTime() + 2000).toISOString(),
          content: `[Message] timestamp=2026-12-12T20:00:02.000Z sender=${convId}/task-105 Task id "${convId}/task-105" finished`,
        }),
        JSON.stringify({
          timestamp: new Date(t0.getTime() + 3000).toISOString(),
          content: `Tool is running as a background task with task id: ${convId}/task-187`,
        }),
      ].join('\n') + '\n',
    );
    const taskLogPath = path.join(tasksDir, 'task-187.log');
    fs.writeFileSync(taskLogPath, 'running vitest...\n');
    const recentLogDate = new Date(t0.getTime() + 18 * 60_000);
    fs.utimesSync(taskLogPath, recentLogDate, recentLogDate);

    // Even 20 minutes after start, matching tasks/task-187.log mtime keeps task-187 active!
    const active = inspectBuilderTranscriptActivity(convId, wt.worktreePath, {
      brainDir,
      now: new Date(t0.getTime() + 20 * 60_000),
      idleSettleMs: 0,
    });
    assert.equal(active.busy, true);
    assert.equal(active.reason, 'background_task_running');
    assert.deepEqual(active.activeTaskIds, [`${convId}/task-187`]);

    // Once task-187 completes, guard reports idle
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        timestamp: new Date(t0.getTime() + 21 * 60_000).toISOString(),
        content: `[Message] timestamp=2026-12-12T20:21:00.000Z sender=${convId}/task-187 Task id "${convId}/task-187" finished`,
      }) + '\n',
    );
    const done = inspectBuilderTranscriptActivity(convId, wt.worktreePath, {
      brainDir,
      now: new Date(t0.getTime() + 22 * 60_000),
      idleSettleMs: 0,
    });
    assert.equal(done.busy, false);
    assert.deepEqual(done.activeTaskIds, []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('9. Replaying original incident (Flow B & Flow C): restores builder-dirtied .import before diff cap and refuses to auto-commit .env secrets while preserving worktree', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    // Flow B: 1-line fix + 300 lines of builder-dirtied .import sidecar noise BEFORE verify
    const st = readState(cfg.statePath);
    st.proposals.push(
      {
        id: 'spec_flowb001',
        fingerprint: 'fp-flowb-1',
        slug: 'flow-b-import-noise',
        title: 'Guard null input in add',
        repoPath: repo,
        repoName: path.basename(repo),
        files: ['index.js'],
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
      {
        id: 'spec_flowc001',
        fingerprint: 'fp-flowc-1',
        slug: 'flow-c-secret-guard',
        title: 'Format add helper',
        repoPath: repo,
        repoName: path.basename(repo),
        files: ['index.js'],
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
    );
    writeState(st, cfg.statePath);

    const buildB = await launchSpeculativeBuild('spec_flowb001', {
      ...cfg,
      force: true,
      dispatchConversation: false,
    });
    fs.writeFileSync(path.join(buildB.worktreePath, 'index.js'), 'export const add = (a, b) => (a || 0) + (b || 0);\n');
    const hugeImportNoise = Array.from({ length: 300 }, (_, i) => `param_${i}=${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(buildB.worktreePath, 'sprite.png.import'), hugeImportNoise);

    const verB = flushWorktreeForProposal('spec_flowb001', {
      ...cfg,
      maxDiffLines: 250,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(verB.ok, true, `Expected .import noise to be restored before diff cap, got: ${verB.verification?.reason}`);
    assert.equal(verB.outcome, 'ready_branch');
    assert.equal(verB.verification.diffLines, 2);
    assert.equal(fs.existsSync(buildB.worktreePath), true);
    assert.equal(
      runGit(buildB.worktreePath, ['diff', '--name-only', `${buildB.proposal.build.baseCommit}..HEAD`]),
      'index.js',
    );

    // Flow C: 1-line fix + 3-line .import change + untracked .env secret -> fail closed WITHOUT committing or deleting!
    const buildC = await launchSpeculativeBuild('spec_flowc001', {
      ...cfg,
      force: true,
      dispatchConversation: false,
    });
    fs.writeFileSync(path.join(buildC.worktreePath, 'index.js'), 'export const add = (a, b) => Number(a) + Number(b);\n');
    fs.appendFileSync(path.join(buildC.worktreePath, 'sprite.png.import'), 'dirty=1\ndirty=2\ndirty=3\n');
    fs.writeFileSync(path.join(buildC.worktreePath, '.env'), 'API_TOKEN=sk-live-probe1234567890\n');

    const verC = flushWorktreeForProposal('spec_flowc001', {
      ...cfg,
      maxDiffLines: 250,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(verC.ok, false);
    assert.equal(verC.outcome, 'needs_attention');
    assert.equal(verC.verification.flushed, false);
    assert.match(verC.verification.reason, /\.env/);
    assert.equal(fs.existsSync(buildC.worktreePath), true, 'Worktree must be preserved when sensitive untracked file blocks auto-commit');
    assert.equal(runGit(buildC.worktreePath, ['rev-list', '--count', `${buildC.proposal.build.baseCommit}..HEAD`]), '0');
    assert.equal(runGit(buildC.worktreePath, ['ls-files', '--', '.env']), '');
    // .import sidecar was still restored
    assert.equal(
      fs.readFileSync(path.join(buildC.worktreePath, 'sprite.png.import'), 'utf8'),
      'remap/importer="texture"\nvalid=true\n',
    );

    // Removing .env allows clean verify to commit ONLY index.js
    fs.rmSync(path.join(buildC.worktreePath, '.env'));
    const verC2 = flushWorktreeForProposal('spec_flowc001', {
      ...cfg,
      maxDiffLines: 250,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(verC2.ok, true);
    assert.equal(verC2.outcome, 'ready_branch');
    assert.equal(
      runGit(buildC.worktreePath, ['diff', '--name-only', `${buildC.proposal.build.baseCommit}..HEAD`]),
      'index.js',
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('10. Flow D/E & docstring polish: dirty primary warns on adopt, already-merged deleted worktree adopts cleanly, and Python RST ======= heading is not flagged as conflict marker', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    // Python file with RST underline ======= passes conflict marker check cleanly
    const wtPy = createSpeculativeWorktree(repo, 'python-rst-docstring');
    fs.writeFileSync(
      path.join(wtPy.worktreePath, 'helper.py'),
      '"""\nSummary\n=======\nReturns 1.\n"""\ndef one():\n    return 1\n',
    );
    const pyRes = verifyAndGateWorktree(wtPy.worktreePath, {
      maxDiffLines: 50,
      testCommand: 'node -e "process.exit(0)"',
      repoRoot: repo,
      branch: wtPy.branch,
      baseBranch: 'main',
      baseCommit: wtPy.baseCommit,
    });
    assert.equal(pyRes.ok, true, `Python RST ======= should not be flagged as conflict marker: ${pyRes.reason}`);

    // Flow D: dirty primary checkout overlapping branch file emits mergeWarning on adopt
    const st = readState(cfg.statePath);
    st.proposals.push(
      {
        id: 'spec_flowd001',
        fingerprint: 'fp-flowd-1',
        slug: 'flow-d-dirty-primary',
        title: 'Update index helper',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
      {
        id: 'spec_flowe001',
        fingerprint: 'fp-flowe-1',
        slug: 'flow-e-already-merged',
        title: 'Add standalone util',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
    );
    writeState(st, cfg.statePath);

    const buildD = await launchSpeculativeBuild('spec_flowd001', { ...cfg, force: true, dispatchConversation: false });
    fs.writeFileSync(path.join(buildD.worktreePath, 'index.js'), 'export const add = (a, b) => a + b + 1;\n');
    const verD = flushWorktreeForProposal('spec_flowd001', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(verD.ok, true);

    // Dirty index.js in primary checkout -> default auto-merge MUST fail closed (MERGE_BLOCKED) without touching primary or marking complete
    fs.writeFileSync(path.join(repo, 'index.js'), 'export const add = (a, b) => a + b + 2;\n');
    const adoptDBlocked = adoptProposal('spec_flowd001', cfg);
    assert.equal(adoptDBlocked.ok, false);
    assert.equal(adoptDBlocked.code, 'MERGE_BLOCKED');
    assert.match(adoptDBlocked.error || '', /uncommitted changes.*index\.js/);
    assert.match(adoptDBlocked.mergeCommand || '', /git merge --no-ff/);
    assert.equal(
      readState(cfg.statePath).proposals.find((p) => p.id === 'spec_flowd001')?.status,
      'ready_branch',
    );
    // Clean primary checkout -> default adopt merges cleanly into main and removes worktree
    runGit(repo, ['checkout', '--', 'index.js']);
    const adoptD = adoptProposal('spec_flowd001', cfg);
    assert.equal(adoptD.ok, true);
    assert.equal(adoptD.merged, true);
    assert.equal(adoptD.cleanedWorktree, true);
    assert.match(fs.readFileSync(path.join(repo, 'index.js'), 'utf8'), /a \+ b \+ 1/);
    assert.equal(fs.existsSync(buildD.worktreePath), false);

    // Flow E: user merges spec branch into main and removes worktree -> adopt recognizes alreadyMerged cleanly
    const buildE = await launchSpeculativeBuild('spec_flowe001', { ...cfg, force: true, dispatchConversation: false });
    fs.writeFileSync(path.join(buildE.worktreePath, 'util.js'), 'export const util = () => true;\n');
    const verE = flushWorktreeForProposal('spec_flowe001', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(verE.ok, true);
    runGit(repo, ['merge', '--no-ff', '-m', 'merge flow E', buildE.branch]);
    runGit(repo, ['worktree', 'remove', '--force', buildE.worktreePath]);
    runGit(repo, ['branch', '-d', buildE.branch]);

    const adoptE = adoptProposal('spec_flowe001', cfg);
    assert.equal(adoptE.ok, true, `Already-merged deleted worktree should adopt cleanly, got: ${adoptE.error}`);
    assert.equal(adoptE.alreadyMerged, true);
    assert.equal(adoptE.mergeCommand, '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('11. Already-tracked repo dotfiles (.npmrc, .env.development) can be edited cleanly, while inline secrets in tracked files return needs_attention and preserve worktree', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    // Commit tracked .npmrc, .env.development, and config.js into base repo
    fs.writeFileSync(path.join(repo, '.npmrc'), 'audit=false\n');
    fs.writeFileSync(path.join(repo, '.env.development'), 'VITE_API_URL=http://localhost:3000\n');
    fs.writeFileSync(path.join(repo, 'config.js'), 'export const apiUrl = "http://localhost:3000";\n');
    runGit(repo, ['add', '.npmrc', '.env.development', 'config.js']);
    runGit(repo, ['commit', '-m', 'add tracked repo config files']);

    const st = readState(cfg.statePath);
    st.proposals.push(
      {
        id: 'spec_dot0001',
        fingerprint: 'fp-dot-1',
        slug: 'edit-tracked-npmrc',
        title: 'Pin exact npm versions in .npmrc',
        repoPath: repo,
        repoName: path.basename(repo),
        files: ['.npmrc', '.env.development', 'index.js'],
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
      {
        id: 'spec_dot0002',
        fingerprint: 'fp-dot-2',
        slug: 'builder-committed-npmrc',
        title: 'Commit tracked .npmrc edit directly',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
      {
        id: 'spec_sec0003',
        fingerprint: 'fp-sec-3',
        slug: 'tracked-config-secret',
        title: 'Update config helper',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
    );
    writeState(st, cfg.statePath);

    // 1. Uncommitted edits to tracked .npmrc & .env.development (no secrets) auto-commit cleanly!
    const b1 = await launchSpeculativeBuild('spec_dot0001', { ...cfg, force: true, dispatchConversation: false });
    fs.appendFileSync(path.join(b1.worktreePath, '.npmrc'), 'save-exact=true\n');
    fs.appendFileSync(path.join(b1.worktreePath, '.env.development'), 'VITE_FEATURE_X=true\n');
    fs.writeFileSync(path.join(b1.worktreePath, 'index.js'), 'export const add = (a, b) => a + b;\nexport const ver = 2;\n');
    const v1 = flushWorktreeForProposal('spec_dot0001', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(v1.ok, true, `Editing tracked .npmrc/.env.development should succeed, got: ${v1.verification?.reason}`);
    assert.equal(v1.outcome, 'ready_branch');
    assert.equal(fs.existsSync(b1.worktreePath), true);

    // 2. Builder-committed edit to tracked .npmrc also passes readiness cleanly!
    const b2 = await launchSpeculativeBuild('spec_dot0002', { ...cfg, force: true, dispatchConversation: false });
    fs.appendFileSync(path.join(b2.worktreePath, '.npmrc'), 'fund=false\n');
    runGit(b2.worktreePath, ['add', '.npmrc']);
    runGit(b2.worktreePath, ['commit', '-m', 'disable npm fund']);
    const v2 = flushWorktreeForProposal('spec_dot0002', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(v2.ok, true, `Committed edit to tracked .npmrc should pass, got: ${v2.verification?.reason}`);
    assert.equal(v2.outcome, 'ready_branch');

    // 3. Inline secret added to tracked config.js (Flow C3) returns needs_attention and preserves worktree!
    const b3 = await launchSpeculativeBuild('spec_sec0003', { ...cfg, force: true, dispatchConversation: false });
    fs.appendFileSync(path.join(b3.worktreePath, 'config.js'), 'export const token = "sk-live-secret1234567890";\n');
    const v3 = flushWorktreeForProposal('spec_sec0003', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(v3.ok, false);
    assert.equal(v3.outcome, 'needs_attention');
    assert.equal(v3.verification.flushed, false);
    assert.equal(fs.existsSync(b3.worktreePath), true, 'Worktree must be preserved on inline secret in tracked file');
    assert.equal(runGit(b3.worktreePath, ['rev-list', '--count', `${b3.proposal.build.baseCommit}..HEAD`]), '0');

    // CLI status shows needs attention hint & verify command
    const statusOut = [];
    const statusCode = await runCli(
      ['status', '--state', cfg.statePath, '--config', cfg.userConfigPath],
      { stdout: (s) => statusOut.push(s), stderr: (s) => statusOut.push(s), notify: false },
    );
    assert.equal(statusCode, 0);
    assert.match(statusOut.join('\n'), /building · needs attention/);
    assert.match(statusOut.join('\n'), /Needs review:.*speculative-cli\.mjs verify spec_sec0003/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('12. Real credentials added to tracked .npmrc / .env.* (G1/G2, uncommitted or committed) and renames to .env.production return needs_attention while preserving worktree', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    fs.writeFileSync(path.join(repo, '.npmrc'), 'audit=false\n');
    fs.writeFileSync(path.join(repo, '.env.development'), 'VITE_API_URL=http://localhost:3000\n');
    fs.writeFileSync(path.join(repo, 'config.json'), '{"feature":true}\n');
    runGit(repo, ['add', '.npmrc', '.env.development', 'config.json']);
    runGit(repo, ['commit', '-m', 'add tracked npmrc env and config']);

    const st = readState(cfg.statePath);
    for (const [id, slug] of [
      ['spec_g1u0001', 'g1-npmrc-token-uncommitted'],
      ['spec_g1c0002', 'g1-npmrc-token-committed'],
      ['spec_g2u0003', 'g2-envdev-secrets-uncommitted'],
      ['spec_g2c0004', 'g2-envdev-secrets-committed'],
      ['spec_ren0005', 'rename-to-env-production'],
    ]) {
      st.proposals.push({
        id,
        fingerprint: `fp-${id}`,
        slug,
        title: slug,
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      });
    }
    writeState(st, cfg.statePath);

    // G1 uncommitted: //registry.npmjs.org/:_authToken=npm_... in tracked .npmrc -> needs_attention, not committed, worktree kept
    const g1u = await launchSpeculativeBuild('spec_g1u0001', { ...cfg, force: true, dispatchConversation: false });
    fs.appendFileSync(
      path.join(g1u.worktreePath, '.npmrc'),
      '//registry.npmjs.org/:_authToken=npm_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8\n',
    );
    const vG1u = flushWorktreeForProposal('spec_g1u0001', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(vG1u.ok, false);
    assert.equal(vG1u.outcome, 'needs_attention');
    assert.equal(vG1u.verification.flushed, false);
    assert.equal(fs.existsSync(g1u.worktreePath), true);
    assert.equal(runGit(g1u.worktreePath, ['rev-list', '--count', `${g1u.proposal.build.baseCommit}..HEAD`]), '0');

    // G1 committed by builder: also caught as needs_attention and worktree preserved
    const g1c = await launchSpeculativeBuild('spec_g1c0002', { ...cfg, force: true, dispatchConversation: false });
    fs.appendFileSync(
      path.join(g1c.worktreePath, '.npmrc'),
      '//registry.npmjs.org/:_authToken=npm_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8\n',
    );
    runGit(g1c.worktreePath, ['add', '.npmrc']);
    runGit(g1c.worktreePath, ['commit', '-m', 'oops npmrc auth token']);
    const vG1c = flushWorktreeForProposal('spec_g1c0002', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(vG1c.ok, false);
    assert.equal(vG1c.outcome, 'needs_attention');
    assert.equal(vG1c.verification.flushed, false);
    assert.equal(fs.existsSync(g1c.worktreePath), true);
    assert.match(vG1c.verification.reason, /added inline secrets in: \.npmrc/);

    // G2 uncommitted: STRIPE_SECRET_KEY=sk_live_..., DATABASE_URL=postgres://admin:pass@..., VITE_API_KEY=...
    const g2u = await launchSpeculativeBuild('spec_g2u0003', { ...cfg, force: true, dispatchConversation: false });
    fs.appendFileSync(
      path.join(g2u.worktreePath, '.env.development'),
      ['STRIPE_SECRET_KEY=', 'sk', '_live_', '51HxAbCdEfGhIjKlMnOpQrStUvWxYz\n'].join('') + 'DATABASE_URL=postgres://admin:Sup3rS3cret@db.prod.internal:5432/app\nVITE_API_KEY=abcdef1234567890\n',
    );
    const vG2u = flushWorktreeForProposal('spec_g2u0003', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(vG2u.ok, false);
    assert.equal(vG2u.outcome, 'needs_attention');
    assert.equal(vG2u.verification.flushed, false);
    assert.equal(fs.existsSync(g2u.worktreePath), true);
    assert.equal(runGit(g2u.worktreePath, ['rev-list', '--count', `${g2u.proposal.build.baseCommit}..HEAD`]), '0');

    // G2 committed by builder: also caught as needs_attention and worktree preserved
    const g2c = await launchSpeculativeBuild('spec_g2c0004', { ...cfg, force: true, dispatchConversation: false });
    fs.appendFileSync(
      path.join(g2c.worktreePath, '.env.development'),
      'DATABASE_URL=postgres://admin:Sup3rS3cret@db.prod.internal:5432/app\nVITE_API_KEY=abcdef1234567890\n',
    );
    runGit(g2c.worktreePath, ['add', '.env.development']);
    runGit(g2c.worktreePath, ['commit', '-m', 'oops env credentials']);
    const vG2c = flushWorktreeForProposal('spec_g2c0004', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(vG2c.ok, false);
    assert.equal(vG2c.outcome, 'needs_attention');
    assert.equal(vG2c.verification.flushed, false);
    assert.equal(fs.existsSync(g2c.worktreePath), true);

    // Rename attack: git mv config.json .env.production committed -> caught by --no-renames as newly added sensitive file
    const ren = await launchSpeculativeBuild('spec_ren0005', { ...cfg, force: true, dispatchConversation: false });
    runGit(ren.worktreePath, ['mv', 'config.json', '.env.production']);
    runGit(ren.worktreePath, ['commit', '-m', 'rename to env production']);
    const vRen = flushWorktreeForProposal('spec_ren0005', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(vRen.ok, false);
    assert.equal(vRen.outcome, 'needs_attention');
    assert.equal(vRen.verification.flushed, false);
    assert.equal(fs.existsSync(ren.worktreePath), true);
    assert.match(vRen.verification.reason, /newly added sensitive file\(s\): \.env\.production/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('13. adoptProposal auto-merge blocks staged index changes, supports off-branch plumbing merge without disturbing primary checkout, marks backlog done, and CLI merge/check aliases work', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempConfigPaths();
  try {
    const st = readState(cfg.statePath);
    st.backlog = {
      repos: {
        [path.resolve(repo)]: {
          repoPath: path.resolve(repo),
          repoName: path.basename(repo),
          items: [{ id: 'bl_merge_1', title: 'Add off-branch util', status: 'todo', priority: 1 }],
        },
      },
    };
    st.proposals.push(
      {
        id: 'spec_staged01',
        fingerprint: 'fp-staged-1',
        slug: 'staged-block-check',
        title: 'Add staged guard helper',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
      {
        id: 'spec_offbr001',
        fingerprint: 'fp-offbr-1',
        slug: 'off-branch-plumbing-merge',
        title: 'Add off-branch util',
        repoPath: repo,
        repoName: path.basename(repo),
        backlogItemId: 'bl_merge_1',
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
      {
        id: 'spec_nomerge1',
        fingerprint: 'fp-nomerge-1',
        slug: 'cli-no-merge-optout',
        title: 'Add opt-out helper',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
    );
    writeState(st, cfg.statePath);

    // 1. Staged index changes in primary checkout MUST block merge cleanly
    const b1 = await launchSpeculativeBuild('spec_staged01', { ...cfg, force: true, dispatchConversation: false });
    fs.writeFileSync(path.join(b1.worktreePath, 'staged-helper.js'), 'export const s = 1;\n');
    const v1 = flushWorktreeForProposal('spec_staged01', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(v1.ok, true);

    fs.writeFileSync(path.join(repo, 'unrelated-staged.txt'), 'staged wip\n');
    runGit(repo, ['add', 'unrelated-staged.txt']);
    const blockedStaged = adoptProposal('spec_staged01', cfg);
    assert.equal(blockedStaged.ok, false);
    assert.equal(blockedStaged.code, 'MERGE_BLOCKED');
    assert.match(blockedStaged.error || '', /staged changes/i);
    assert.equal(fs.existsSync(b1.worktreePath), true);

    // Unstage and remove untracked file -> now CLI `merge` alias performs real merge & cleanup
    runGit(repo, ['reset', '-q', 'HEAD', '--', 'unrelated-staged.txt']);
    fs.rmSync(path.join(repo, 'unrelated-staged.txt'));
    const mergeOut = [];
    const mergeCode = await runCli(
      ['merge', 'spec_staged01', '--state', cfg.statePath, '--config', cfg.userConfigPath, '--no-drain'],
      { stdout: (s) => mergeOut.push(s), stderr: (s) => mergeOut.push(s), notify: false },
    );
    assert.equal(mergeCode, 0, mergeOut.join('\n'));
    assert.match(mergeOut.join('\n'), /Merged & completed spec_staged01/i);
    assert.equal(fs.existsSync(path.join(repo, 'staged-helper.js')), true);
    assert.equal(fs.existsSync(b1.worktreePath), false);

    // 2. Primary checkout switches to another branch (feat/other) -> off-branch plumbing merge updates main
    //    WITHOUT switching primary checkout, cleans up worktree, and marks linked backlog item `done`!
    const b2 = await launchSpeculativeBuild('spec_offbr001', { ...cfg, force: true, dispatchConversation: false });
    fs.writeFileSync(path.join(b2.worktreePath, 'offbranch.js'), 'export const off = true;\n');
    const checkOut = [];
    const checkCode = await runCli(
      ['check', 'spec_offbr001', '--test-cmd', 'node -e "process.exit(0)"', '--state', cfg.statePath, '--config', cfg.userConfigPath, '--no-drain'],
      { stdout: (s) => checkOut.push(s), stderr: (s) => checkOut.push(s), notify: false },
    );
    assert.equal(checkCode, 0, checkOut.join('\n'));

    runGit(repo, ['checkout', '-b', 'feat/other']);
    fs.writeFileSync(path.join(repo, 'wip-other.txt'), 'do not touch\n');

    const offRes = adoptProposal('spec_offbr001', cfg);
    assert.equal(offRes.ok, true, offRes.error);
    assert.equal(offRes.merged, true);
    assert.equal(offRes.mergeMethod, 'plumbing_merge');
    assert.equal(offRes.mergedIntoBranch, 'main');
    assert.match(offRes.mergeCommit, /^[0-9a-f]{40}$/i);
    assert.equal(offRes.cleanedWorktree, true);
    assert.equal(fs.existsSync(b2.worktreePath), false);
    assert.equal(runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/other', 'Primary branch must remain untouched');
    assert.equal(fs.readFileSync(path.join(repo, 'wip-other.txt'), 'utf8'), 'do not touch\n');
    // Verify main ref actually contains offbranch.js
    assert.match(runGit(repo, ['show', 'refs/heads/main:offbranch.js']), /export const off = true/);
    // Verify linked backlog item was marked `done`
    const savedState = readState(cfg.statePath);
    const blItem = savedState.backlog?.repos?.[path.resolve(repo)]?.items?.find((i) => i.id === 'bl_merge_1');
    assert.equal(blItem?.status, 'done');

    // 3. CLI `--no-merge` opts out of auto-merge and returns manual merge command
    runGit(repo, ['checkout', 'main']);
    fs.rmSync(path.join(repo, 'wip-other.txt'));
    const b3 = await launchSpeculativeBuild('spec_nomerge1', { ...cfg, force: true, dispatchConversation: false });
    fs.writeFileSync(path.join(b3.worktreePath, 'nomerge.js'), 'export const nm = 1;\n');
    const v3 = flushWorktreeForProposal('spec_nomerge1', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(v3.ok, true);

    const noMergeOut = [];
    const noMergeCode = await runCli(
      ['adopt', 'spec_nomerge1', '--no-merge', '--json', '--state', cfg.statePath, '--config', cfg.userConfigPath, '--no-drain'],
      { stdout: (s) => noMergeOut.push(s), stderr: (s) => noMergeOut.push(s), notify: false },
    );
    assert.equal(noMergeCode, 0, noMergeOut.join('\n'));
    const noMergeJson = JSON.parse(noMergeOut.join('\n'));
    assert.equal(noMergeJson.ok, true);
    assert.equal(noMergeJson.merged, false);
    assert.match(noMergeJson.mergeCommand, /git merge --no-ff/);
    assert.equal(fs.existsSync(b3.worktreePath), true);

    // 4. Post-check unverified commit (CHECKS_STALE): adding a commit after checks pass MUST refuse merge,
    //    leave main untouched, and demote the proposal back to building so the user can Run checks again!
    const st4 = readState(cfg.statePath);
    st4.proposals.push(
      {
        id: 'spec_stalechk',
        fingerprint: 'fp-stalechk-1',
        slug: 'post-check-unverified-commit',
        title: 'Guard post-check commit',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
      {
        id: 'spec_nobase01',
        fingerprint: 'fp-nobase-1',
        slug: 'missing-base-branch',
        title: 'Refuse unknown target branch',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        testHint: 'node -e "process.exit(0)"',
      },
    );
    writeState(st4, cfg.statePath);

    const b4 = await launchSpeculativeBuild('spec_stalechk', { ...cfg, force: true, dispatchConversation: false });
    fs.writeFileSync(path.join(b4.worktreePath, 'checked.js'), 'export const ok = true;\n');
    const v4 = flushWorktreeForProposal('spec_stalechk', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(v4.ok, true);
    const mainHeadBeforeStale = runGit(repo, ['rev-parse', 'refs/heads/main']);

    // Simulate builder adding an unverified oversized commit AFTER checks passed
    const bigLines = Array.from({ length: 320 }, (_, i) => `export const x${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(b4.worktreePath, 'unverified-huge.js'), bigLines);
    runGit(b4.worktreePath, ['add', 'unverified-huge.js']);
    runGit(b4.worktreePath, ['commit', '-m', 'post-check unverified commit']);

    const staleMerge = adoptProposal('spec_stalechk', cfg);
    assert.equal(staleMerge.ok, false);
    assert.equal(staleMerge.code, 'CHECKS_STALE');
    assert.match(staleMerge.error || '', /changed since checks passed.*Run checks again/i);
    assert.equal(runGit(repo, ['rev-parse', 'refs/heads/main']), mainHeadBeforeStale, 'main MUST stay untouched');
    assert.equal(fs.existsSync(path.join(repo, 'unverified-huge.js')), false);
    const demotedProp = readState(cfg.statePath).proposals.find((p) => p.id === 'spec_stalechk');
    assert.equal(demotedProp?.status, 'building', 'Stale ready_branch must demote back to building for Run checks');
    assert.equal(demotedProp?.build?.autoVerifyStatus, 'needs_attention');

    // 5. Empty/unknown target baseBranch fails closed with MERGE_BLOCKED instead of guessing primary HEAD
    const b5 = await launchSpeculativeBuild('spec_nobase01', { ...cfg, force: true, dispatchConversation: false });
    fs.writeFileSync(path.join(b5.worktreePath, 'nobase.js'), 'export const nb = 1;\n');
    const v5 = flushWorktreeForProposal('spec_nobase01', { ...cfg, testCommand: 'node -e "process.exit(0)"' });
    assert.equal(v5.ok, true);
    const stNoBase = readState(cfg.statePath);
    const p5 = stNoBase.proposals.find((p) => p.id === 'spec_nobase01');
    p5.build.baseBranch = '';
    if (p5.build.mergeReadiness) p5.build.mergeReadiness.baseBranch = '';
    writeState(stNoBase, cfg.statePath);

    const noBaseRes = adoptProposal('spec_nobase01', cfg);
    assert.equal(noBaseRes.ok, false);
    assert.equal(noBaseRes.code, 'MERGE_BLOCKED');
    assert.match(noBaseRes.error || '', /target branch is unknown/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});
