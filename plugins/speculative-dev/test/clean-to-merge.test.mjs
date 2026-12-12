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

    // Reset main back to pre-drift commit -> live readiness is clean again and HTTP /adopt returns 200 + mergeCommand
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
    assert.match(httpCleanJson.mergeCommand, /git merge --no-ff/);
    assert.equal(httpCleanJson.mergeReadiness.clean, true);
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
    assert.equal(afterBg.build.builderRunState, 'RUN_STATE_WAITING_TASK');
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
