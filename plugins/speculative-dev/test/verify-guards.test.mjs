import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { emptyState, writeState } from '../scripts/ledger.mjs';
import {
  DEFAULT_STALE_GIT_INDEX_LOCK_MS,
  checkBuilderActiveForVerifySync,
  clearStaleWorktreeGitIndexLock,
  createSpeculativeWorktree,
  flushWorktreeForProposalAsync,
  inspectWorktreeGitIndexLock,
  pollActiveBuildsAndDrain,
  reconcileBuildsOnStartup,
  runCrossReviewForProposal,
  verifyAndGateWorktree,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

const { DatabaseSync } = await import('node:sqlite').catch(() => ({ DatabaseSync: null }));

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

function seedSimpleRepo(withAstDb = false) {
  const repoDir = makeTempDir('spec-verify-guard-repo-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'verify-guard-fixture', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
  );
  fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), 'export function run() { return 1; }\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'tested_hub.ts'), 'export function testedFn() { return 1; }\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'untested_hub.ts'), 'export function untestedHub(x) {\n  return x + 1;\n}\n');
  fs.writeFileSync(path.join(repoDir, 'tests', 'tested_hub.test.ts'), 'import { testedFn } from "../src/tested_hub";\n');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'init']);

  if (withAstDb && DatabaseSync) {
    fs.mkdirSync(path.join(repoDir, '.ast-graph'), { recursive: true });
    const db = new DatabaseSync(path.join(repoDir, '.ast-graph', 'ast.db'));
    db.exec(
      `CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL, package_name TEXT NOT NULL, file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, start_col INTEGER NOT NULL, end_line INTEGER NOT NULL, end_col INTEGER NOT NULL, signature TEXT NOT NULL, docstring TEXT NOT NULL, exported INTEGER NOT NULL, complexity INTEGER NOT NULL, properties_json TEXT NOT NULL) STRICT;
       CREATE TABLE symbol_ids (sid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE) STRICT;
       CREATE TABLE edge_kinds (kid INTEGER PRIMARY KEY, kind TEXT NOT NULL UNIQUE) STRICT;
       CREATE TABLE edge_rows (src_sid INTEGER NOT NULL, kid INTEGER NOT NULL, dst_sid INTEGER NOT NULL, fid INTEGER NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL, weight REAL NOT NULL, properties_json TEXT NOT NULL, PRIMARY KEY (src_sid, kid, dst_sid, fid, line)) WITHOUT ROWID, STRICT;`,
    );
    const insN = db.prepare("INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,0,?,0,'','',1,?,?)");
    const insS = db.prepare('INSERT INTO symbol_ids VALUES (?,?)');
    const insE = db.prepare("INSERT INTO edge_rows VALUES (?,?,?,?,?,0,1.0,'{}')");
    insN.run('n_thub', 'Function', 'testedFn', 'testedFn', 'pkg', 'src/tested_hub.ts', 'typescript', 1, 1, 6, '{}');
    insS.run(1, 'n_thub');
    insN.run('n_ttest', 'TestCase', 'testFn', 'testFn', 'pkg', 'tests/tested_hub.test.ts', 'typescript', 1, 1, 1, '{}');
    insS.run(2, 'n_ttest');
    insN.run('n_uhub', 'Function', 'untestedHub', 'untestedHub', 'pkg', 'src/untested_hub.ts', 'typescript', 1, 3, 24, '{}');
    insS.run(3, 'n_uhub');
    insN.run('n_uc1', 'Function', 'uc1', 'uc1', 'pkg', 'src/uc1.ts', 'typescript', 1, 1, 1, '{}');
    insS.run(4, 'n_uc1');
    insN.run('n_uc2', 'Function', 'uc2', 'uc2', 'pkg', 'src/uc2.ts', 'typescript', 1, 1, 1, '{}');
    insS.run(5, 'n_uc2');
    db.prepare("INSERT INTO edge_kinds VALUES (1, 'CALLS'), (2, 'TESTS_SYMBOL')").run();
    insE.run(2, 2, 1, 1, 1);
    insE.run(4, 1, 3, 1, 1);
    insE.run(5, 1, 3, 1, 1);
    for (let i = 1; i <= 10; i += 1) {
      insN.run(`n_tc_${i}`, 'Function', `tc_${i}`, `tc_${i}`, 'pkg', `src/tc_${i}.ts`, 'typescript', 1, 1, 1, '{}');
      insS.run(10 + i, `n_tc_${i}`);
      insE.run(10 + i, 1, 1, 1, i);
    }
    db.close();
  }
  return repoDir;
}

function writeTranscript(brainDir, convId, lines) {
  const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    lines.map((obj) => JSON.stringify(obj)).join('\n') + '\n',
  );
}

function seedBuildingProposal(statePath, repoDir, slug, overrides = {}) {
  const wt = createSpeculativeWorktree(repoDir, slug);
  const nowIso = new Date().toISOString();
  const state = emptyState();
  const proposal = {
    id: overrides.id || 'spec_guard001',
    slug,
    fingerprint: `fp-${slug}`,
    title: overrides.title || 'Guarded Verify Fixture',
    category: 'reliability',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    files: overrides.files || ['src/app.js'],
    ...(overrides.ideaSize ? { ideaSize: overrides.ideaSize } : {}),
    testHint: 'npm test',
    status: 'building',
    createdAt: nowIso,
    updatedAt: nowIso,
    build: {
      repoRoot: repoDir,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseBranch: 'main',
      baseCommit: wt.baseCommit,
      dispatchStatus: 'dispatched',
      conversationId: overrides.conversationId || 'conv-guard-1',
      launchedAt: nowIso,
      executor: overrides.executor || 'local',
      ...(overrides.build || {}),
    },
  };
  state.proposals.push(proposal);
  writeState(state, statePath);
  return { wt, proposal };
}

test('HTTP POST /api/proposals/:id/verify blocks with 409 BUILDER_ACTIVE while background task or live builder is active, and proceeds when idle or forced', async () => {
  const tmpDir = makeTempDir('spec-verify-http-');
  const repoDir = seedSimpleRepo(false);
  const brainDir = path.join(tmpDir, 'brain');
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  const convId = 'conv-bg-guard-1';
  const { wt } = seedBuildingProposal(statePath, repoDir, 'bg-guard', {
    id: 'spec_bgguard1',
    conversationId: convId,
  });
  fs.writeFileSync(path.join(wt.worktreePath, 'src', 'app.js'), 'export function run() { return 42; }\n');

  const nowIso = new Date().toISOString();
  writeTranscript(brainDir, convId, [
    {
      step_index: 10,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Tool is running as a background task with task id: ${convId}/task-239\nTask Description: cross-review.mjs`,
    },
  ]);

  let fakeRunState = 'RUN_STATE_IDLE';
  const fakeFetch = async (url) => {
    if (String(url).includes('ConversationService/GetConversation')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            conversation: { state: { runState: fakeRunState, updateTime: nowIso } },
          });
        },
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const srv = createSpeculativeServer({
    port: 0,
    statePath,
    userConfigPath,
    brainDir,
    ambientEnabled: false,
    buildPollIntervalMs: 0,
    fetchImpl: fakeFetch,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999',
      ANTIGRAVITY_CSRF_TOKEN: 'test-ls-token',
    },
  });

  try {
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const html = await (await fetch(`${baseUrl}/`)).text();
    const csrfMatch = html.match(/name="speculative-csrf"\s+content="([^"]+)"/);
    assert.ok(csrfMatch, 'CSRF meta tag should be rendered');
    const headers = {
      'Content-Type': 'application/json',
      'x-speculative-csrf': csrfMatch[1],
    };

    // 1. Invalid force flag -> 400
    const badForceRes = await fetch(`${baseUrl}/api/proposals/spec_bgguard1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: 'yes' }),
    });
    assert.equal(badForceRes.status, 400);

    // 2. Active background task -> 409 BUILDER_ACTIVE and worktree preserved
    const bgRes = await fetch(`${baseUrl}/api/proposals/spec_bgguard1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(bgRes.status, 409);
    const bgBody = await bgRes.json();
    assert.equal(bgBody.code, 'BUILDER_ACTIVE');
    assert.equal(bgBody.reason, 'background_task_running');
    assert.deepEqual(bgBody.activeTaskIds, [`${convId}/task-239`]);
    assert.equal(bgBody.proposal.build.autoVerifyDeferredReason, 'background_task_running');
    assert.equal(fs.existsSync(wt.worktreePath), true, 'worktree must survive blocked verify');

    // 3. Complete background task, but live conversation is still RUN_STATE_RUNNING -> 409 BUILDER_ACTIVE
    writeTranscript(brainDir, convId, [
      {
        step_index: 10,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content: `Tool is running as a background task with task id: ${convId}/task-239`,
      },
      {
        step_index: 11,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: nowIso,
        content: `sender=${convId}/task-239 Task id "${convId}/task-239" finished`,
      },
    ]);
    fakeRunState = 'RUN_STATE_RUNNING';

    const runningRes = await fetch(`${baseUrl}/api/proposals/spec_bgguard1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(runningRes.status, 409);
    const runningBody = await runningRes.json();
    assert.equal(runningBody.code, 'BUILDER_ACTIVE');
    assert.equal(runningBody.reason, 'builder_running');
    assert.equal(runningBody.runState, 'RUN_STATE_RUNNING');
    assert.equal(fs.existsSync(wt.worktreePath), true);

    // 4. Git index.lock blocks even when conversation is idle
    fakeRunState = 'RUN_STATE_IDLE';
    const gitDir = git(wt.worktreePath, ['rev-parse', '--git-dir']);
    const lockPath = path.resolve(wt.worktreePath, gitDir, 'index.lock');
    fs.writeFileSync(lockPath, 'locked');
    try {
      const lockRes = await fetch(`${baseUrl}/api/proposals/spec_bgguard1/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(lockRes.status, 409);
      const lockBody = await lockRes.json();
      assert.equal(lockBody.code, 'BUILDER_ACTIVE');
      assert.equal(lockBody.reason, 'git_index_locked');
    } finally {
      fs.rmSync(lockPath, { force: true });
    }

    // 5. Once idle and unlocked, verify succeeds cleanly -> 200 ready_branch
    const okRes = await fetch(`${baseUrl}/api/proposals/spec_bgguard1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.outcome, 'ready_branch');
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('HTTP POST /api/proposals/:id/verify supports force:true override and blocks running uncollected fleet builds', async () => {
  const tmpDir = makeTempDir('spec-verify-force-');
  const repoDir = seedSimpleRepo(false);
  const brainDir = path.join(tmpDir, 'brain');
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  const wtLocal = createSpeculativeWorktree(repoDir, 'force-local');
  const wtFleet = createSpeculativeWorktree(repoDir, 'fleet-running');
  fs.writeFileSync(path.join(wtLocal.worktreePath, 'src', 'app.js'), 'export function run() { return 99; }\n');

  const nowIso = new Date().toISOString();
  const state = emptyState();
  state.proposals.push(
    {
      id: 'spec_forceloc1',
      slug: 'force-local',
      fingerprint: 'fp-force-local',
      title: 'Force Override Local',
      category: 'reliability',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/app.js'],
      testHint: 'npm test',
      status: 'building',
      createdAt: nowIso,
      updatedAt: nowIso,
      build: {
        repoRoot: repoDir,
        worktreePath: wtLocal.worktreePath,
        branch: wtLocal.branch,
        baseBranch: 'main',
        baseCommit: wtLocal.baseCommit,
        dispatchStatus: 'dispatched',
        conversationId: 'conv-force-1',
        launchedAt: nowIso,
        executor: 'local',
      },
    },
    {
      id: 'spec_fleetrun1',
      slug: 'fleet-running',
      fingerprint: 'fp-fleet-running',
      title: 'Running Fleet Build',
      category: 'reliability',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/app.js'],
      testHint: 'npm test',
      status: 'building',
      createdAt: nowIso,
      updatedAt: nowIso,
      build: {
        repoRoot: repoDir,
        worktreePath: wtFleet.worktreePath,
        branch: wtFleet.branch,
        baseBranch: 'main',
        baseCommit: wtFleet.baseCommit,
        dispatchStatus: 'dispatched',
        launchedAt: nowIso,
        executor: 'fleet',
        fleetJobId: 'job-20261222-test',
        builderRunState: 'FLEET_RUNNING',
      },
    },
  );
  writeState(state, statePath);
  writeTranscript(brainDir, 'conv-force-1', [
    {
      step_index: 1,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: 'Tool is running as a background task with task id: conv-force-1/task-1',
    },
  ]);

  const srv = createSpeculativeServer({
    port: 0,
    statePath,
    userConfigPath,
    brainDir,
    ambientEnabled: false,
    buildPollIntervalMs: 0,
  });

  try {
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const html = await (await fetch(`${baseUrl}/`)).text();
    const csrfMatch = html.match(/name="speculative-csrf"\s+content="([^"]+)"/);
    const headers = {
      'Content-Type': 'application/json',
      'x-speculative-csrf': csrfMatch[1],
    };

    // Fleet running build -> 409 BUILDER_ACTIVE (and verifyingProposalIds is cleared in returned view)
    const fleetRes = await fetch(`${baseUrl}/api/proposals/spec_fleetrun1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(fleetRes.status, 409);
    const fleetBody = await fleetRes.json();
    assert.equal(fleetBody.code, 'BUILDER_ACTIVE');
    assert.equal(fleetBody.reason, 'fleet_build_running');
    assert.deepEqual(fleetBody.view?.ambient?.verifyingProposalIds || [], []);

    // Invalid ignoreAstRisk flag -> 400
    const badIgnoreRes = await fetch(`${baseUrl}/api/proposals/spec_forceloc1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ignoreAstRisk: 'yes' }),
    });
    assert.equal(badIgnoreRes.status, 400);

    // Local active task overridden with force: true -> 200 ready_branch
    const forceRes = await fetch(`${baseUrl}/api/proposals/spec_forceloc1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ force: true }),
    });
    assert.equal(forceRes.status, 200);
    const forceBody = await forceRes.json();
    assert.equal(forceBody.ok, true);
    assert.equal(forceBody.outcome, 'ready_branch');
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('CLI verify guards active builder, prints compact JSON on BUILDER_ACTIVE, handles ALREADY_RESOLVED, and supports --force + --no-ast-risk', { skip: !DatabaseSync }, async () => {
  const tmpDir = makeTempDir('spec-verify-cli-');
  const repoDir = seedSimpleRepo(true);
  const brainDir = path.join(tmpDir, 'brain');
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  const convId = 'conv-cli-guard-1';
  const { wt } = seedBuildingProposal(statePath, repoDir, 'cli-risk-guard', {
    id: 'spec_cliguard1',
    conversationId: convId,
    files: ['src/tested_hub.ts'],
  });
  const bodyLines = Array.from({ length: 160 }, (_, i) => `export const e${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(
    path.join(wt.worktreePath, 'src', 'tested_hub.ts'),
    'export function testedFn() { return 1; }\n' + bodyLines,
  );

  const nowIso = new Date().toISOString();
  writeTranscript(brainDir, convId, [
    {
      step_index: 5,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Tool is running as a background task with task id: ${convId}/task-5`,
    },
  ]);

  const callCli = async (argv) => {
    let stdout = '';
    let stderr = '';
    const code = await runCli(argv, {
      stdout: (s) => {
        stdout += `${s}\n`;
      },
      stderr: (s) => {
        stderr += `${s}\n`;
      },
      notify: false,
      env: { ...process.env, SPECULATIVE_DEV_BRAIN_DIRS: brainDir },
    });
    return { code, stdout, stderr };
  };

  try {
    // 1. Active background task blocks CLI verify (text + compact JSON)
    const blockedText = await callCli([
      'verify',
      'spec_cliguard1',
      '--state',
      statePath,
      '--config',
      userConfigPath,
      '--no-drain',
    ]);
    assert.equal(blockedText.code, 1);
    assert.match(blockedText.stderr, /active background task/i);
    assert.match(blockedText.stderr, /--force/);
    assert.equal(fs.existsSync(wt.worktreePath), true);

    const blockedJson = await callCli([
      'verify',
      'spec_cliguard1',
      '--json',
      '--state',
      statePath,
      '--config',
      userConfigPath,
      '--no-drain',
    ]);
    assert.equal(blockedJson.code, 1);
    const parsedErr = JSON.parse(blockedJson.stderr);
    assert.equal(parsedErr.code, 'BUILDER_ACTIVE');
    assert.equal(parsedErr.reason, 'background_task_running');
    assert.equal(parsedErr.state, undefined, 'CLI JSON error must not dump full state');
    assert.equal(parsedErr.view, undefined, 'CLI JSON error must not dump full view');

    // 2. --force bypasses active-task guard, hits AST risk-weighted cap (160 > 150, <= 300) -> needs_attention, worktree preserved
    const riskHeld = await flushWorktreeForProposalAsync('spec_cliguard1', {
      statePath,
      userConfigPath,
      brainDir,
      guardActiveBuilder: true,
      force: true,
    });
    assert.equal(riskHeld.ok, false);
    assert.equal(riskHeld.outcome, 'needs_attention');
    assert.equal(riskHeld.proposal.status, 'building');
    assert.equal(riskHeld.proposal.build.autoVerifyStatus, 'needs_attention');
    assert.equal(riskHeld.proposal.build.diffLines, 160);
    assert.equal(riskHeld.proposal.build.structuralRisk?.effectiveMaxDiffLines, 150);
    assert.equal(fs.existsSync(wt.worktreePath), true, 'worktree must be preserved on AST risk cap hold');

    // 3. Auto-poller also records needs_attention cleanly without flushing or looping
    const pollRes = await pollActiveBuildsAndDrain({
      statePath,
      userConfigPath,
      brainDir,
      minAgeMs: 0,
      drain: false,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999',
        ANTIGRAVITY_CSRF_TOKEN: 'test-ls-token',
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            conversation: { state: { runState: 'RUN_STATE_IDLE', updateTime: nowIso } },
          });
        },
      }),
    });
    assert.equal(pollRes.verified.length, 0);
    assert.equal(fs.existsSync(wt.worktreePath), true);

    // 4. CLI verify with --force --no-ast-risk succeeds cleanly -> ready_branch
    const overrideRes = await callCli([
      'verify',
      '--no-ast-risk',
      '--force',
      '--no-drain',
      '--json',
      'spec_cliguard1',
      '--state',
      statePath,
      '--config',
      userConfigPath,
    ]);
    assert.equal(overrideRes.code, 0, overrideRes.stderr);
    const parsedOk = JSON.parse(overrideRes.stdout);
    assert.equal(parsedOk.ok, true);
    assert.equal(parsedOk.outcome, 'ready_branch');

    // 5. Re-running verify on an already-resolved proposal fails cleanly without crashing
    const stateAfter = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    stateAfter.proposals[0].status = 'adopted';
    writeState(stateAfter, statePath);
    const alreadyRes = await callCli([
      'verify',
      'spec_cliguard1',
      '--state',
      statePath,
      '--config',
      userConfigPath,
      '--no-drain',
    ]);
    assert.equal(alreadyRes.code, 1);
    assert.match(alreadyRes.stderr, /already adopted/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('fleet guard covers FLEET_SYNCING/SETUP/uncollected states, allows live done collect, and preserves worktree on fleet AST risk cap + HTTP ignoreAstRisk', { skip: !DatabaseSync }, async () => {
  const tmpDir = makeTempDir('spec-verify-fleet-risk-');
  const repoDir = seedSimpleRepo(true);
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(
    userConfigPath,
    JSON.stringify({
      mode: 'propose',
      budget: { maxDiffLines: 250 },
      executor: { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
    }),
  );

  // 1. Sync guard treats all non-terminal uncollected fleet states as active
  for (const st of ['', 'FLEET_QUEUED', 'FLEET_SYNCING', 'FLEET_SETUP', 'FLEET_RUNNING', 'FLEET_DONE', 'FLEET_COLLECT_RETRY']) {
    const chk = checkBuilderActiveForVerifySync({
      status: 'building',
      build: { executor: 'fleet', fleetJobId: 'job-sync-check', builderRunState: st, worktreePath: '' },
    });
    assert.equal(chk.active, true, `expected ${st || '(empty)'} to be guarded`);
    assert.equal(chk.reason, 'fleet_build_running');
  }
  for (const st of ['FLEET_FAILED', 'FLEET_CANCELLED']) {
    const chk = checkBuilderActiveForVerifySync({
      status: 'building',
      build: { executor: 'fleet', fleetJobId: 'job-sync-check', builderRunState: st, worktreePath: '' },
    });
    assert.equal(chk.active, false, `expected ${st} not to be guarded as active`);
  }

  // 2. Async guard with live fleet status: syncing & setup return BUILDER_ACTIVE; done collects and verifies
  const { wt: wtLive } = seedBuildingProposal(statePath, repoDir, 'fleet-live-states', {
    id: 'spec_fleetlive1',
    executor: 'fleet',
    files: ['src/app.js'],
    build: { fleetJobId: 'job-live-1', fleetWorker: 'worker-node-1', builderRunState: 'FLEET_RUNNING' },
  });

  let remoteStatus = 'syncing';
  let collectHubRisk = false;
  const fleetExecImpl = async (_bin, args) => {
    const sub = args[0];
    if (sub === 'status') {
      return {
        stdout: JSON.stringify({
          job_id: args[1],
          worker_name: 'worker-node-1',
          status: remoteStatus,
        }),
        stderr: '',
      };
    }
    if (sub === 'collect') {
      const branchIdx = args.indexOf('--branch');
      const tempBranch = args[branchIdx + 1];
      const tempWt = makeTempDir('spec-fleet-collect-sim-');
      git(repoDir, ['worktree', 'add', '-b', tempBranch, tempWt, 'HEAD']);
      if (collectHubRisk) {
        const bodyLines = Array.from({ length: 160 }, (_, i) => `export const f${i} = ${i};`).join('\n') + '\n';
        fs.writeFileSync(
          path.join(tempWt, 'src', 'tested_hub.ts'),
          'export function testedFn() { return 1; }\n' + bodyLines,
        );
        git(tempWt, ['add', 'src/tested_hub.ts']);
      } else {
        fs.writeFileSync(path.join(tempWt, 'src', 'app.js'), 'export function run() { return 7; }\n');
        git(tempWt, ['add', 'src/app.js']);
      }
      git(tempWt, ['-c', 'user.name=Fleet', '-c', 'user.email=fleet@local', 'commit', '-m', 'feat: fleet commit']);
      const headSha = git(tempWt, ['rev-parse', 'HEAD']);
      git(repoDir, ['worktree', 'remove', '--force', tempWt]);
      return {
        stdout: JSON.stringify({ branch: tempBranch, head_sha: headSha, has_commits: true }),
        stderr: '',
      };
    }
    if (sub === 'cleanup' || sub === 'cancel') return { stdout: 'ok\n', stderr: '' };
    throw new Error(`Unexpected fleet args: ${args.join(' ')}`);
  };

  const fleetOpts = {
    statePath,
    userConfigPath,
    fleetExecImpl,
    existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
  };

  try {
    for (const activeState of ['syncing', 'setup']) {
      remoteStatus = activeState;
      const blocked = await flushWorktreeForProposalAsync('spec_fleetlive1', {
        ...fleetOpts,
        guardActiveBuilder: true,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'BUILDER_ACTIVE');
      assert.equal(blocked.reason, 'fleet_build_running');
      assert.equal(blocked.runState, `FLEET_${activeState.toUpperCase()}`);
      if (activeState === 'setup') {
        assert.match(blocked.error, /is still setting up/i);
      }
      assert.equal(fs.existsSync(wtLive.worktreePath), true);
    }

    // Live done status still collects & promotes to ready_branch even with guardActiveBuilder: true
    remoteStatus = 'done';
    const doneRes = await flushWorktreeForProposalAsync('spec_fleetlive1', {
      ...fleetOpts,
      guardActiveBuilder: true,
    });
    assert.equal(doneRes.ok, true, doneRes.verification?.reason || doneRes.error);
    assert.equal(doneRes.outcome, 'ready_branch');

    // 3. Fleet poller hitting AST risk-weighted cap preserves worktree as needs_attention (never flushes red)
    collectHubRisk = true;
    remoteStatus = 'done';
    const { wt: wtRisk } = seedBuildingProposal(statePath, repoDir, 'fleet-risk-cap', {
      id: 'spec_fleetrisk1',
      executor: 'fleet',
      files: ['src/tested_hub.ts'],
      build: { fleetJobId: 'job-risk-1', fleetWorker: 'worker-node-1', builderRunState: 'FLEET_RUNNING' },
    });

    const poll1 = await pollActiveBuildsAndDrain({
      ...fleetOpts,
      drain: false,
      promoteDeferred: false,
      minAgeMs: 0,
    });
    const riskProp = poll1.state.proposals.find((p) => p.id === 'spec_fleetrisk1');
    assert.equal(riskProp.status, 'building', 'fleet risk-capped build must not be flushed_red');
    assert.equal(riskProp.build.autoVerifyStatus, 'needs_attention');
    assert.ok(riskProp.build.fleetCollectedAt);
    assert.equal(riskProp.build.diffLines, 160);
    assert.equal(riskProp.build.structuralRisk?.effectiveMaxDiffLines, 150);
    assert.match(riskProp.build.verifyReason, /worktree preserved for review/i);
    assert.equal(fs.existsSync(wtRisk.worktreePath), true, 'fleet risk-capped worktree must stay on disk');

    // Second poll is a clean no-op (fleetCollectedAt is set, does not re-collect or flush)
    const poll2 = await pollActiveBuildsAndDrain({
      ...fleetOpts,
      drain: false,
      promoteDeferred: false,
      minAgeMs: 0,
    });
    assert.equal(poll2.verified.length, 0);
    assert.equal(fs.existsSync(wtRisk.worktreePath), true);

    // 4. Served UI HTML exposes Verify anyway button for risk-cap needs_attention (with aria-describedby & ignoreAstRisk)
    const srv = createSpeculativeServer({
      port: 0,
      statePath,
      userConfigPath,
      ambientEnabled: false,
      buildPollIntervalMs: 0,
    });
    try {
      await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
      const html = await (await fetch(`${baseUrl}/`)).text();
      assert.match(html, /function isRiskCapNeedsAttention\(proposal\)/);
      assert.match(html, /function isDiffCapNeedsAttention\(proposal\)/);
      assert.doesNotMatch(html, /id="cap-diff"/, 'Max diff lines input must be removed from Budget UI');
      assert.match(html, /'data-action':\s*'verify-ignore-ast-risk'/);
      assert.match(html, /'data-action':\s*'verify-ignore-diff-cap'/);
      assert.match(html, /textContent:\s*'Verify anyway'/);
      assert.match(html, /\{\s*ignoreAstRisk:\s*true\s*\}/);
      assert.match(html, /\{\s*ignoreDiffCap:\s*true\s*\}/);
      assert.match(html, /'aria-describedby':\s*noticeId/);
      assert.match(html, /builder_running:\s*'Waiting for builder conversation to finish'/);
      assert.match(html, /fleet_build_running:\s*'Waiting for remote fleet build to finish'/);
      const csrfMatch = html.match(/name="speculative-csrf"\s+content="([^"]+)"/);
      // HTTP POST /api/proposals/:id/verify with ignoreAstRisk: true accepts the preserved risk-capped worktree
      const acceptRes = await fetch(`${baseUrl}/api/proposals/spec_fleetrisk1/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': csrfMatch[1],
        },
        body: JSON.stringify({ ignoreAstRisk: true }),
      });
      assert.equal(acceptRes.status, 200);
      const acceptBody = await acceptRes.json();
      assert.equal(acceptBody.ok, true);
      assert.equal(acceptBody.outcome, 'ready_branch');
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('UI isRiskCapNeedsAttention stays accurate across sensitive->risk_cap and risk_cap->empty_diff transitions, and ignoreAstRisk does not bypass blocked hubs', { skip: !DatabaseSync }, async () => {
  const tmpDir = makeTempDir('spec-verify-transitions-');
  const repoDir = seedSimpleRepo(true);
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(userConfigPath, JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 } }));

  const srv = createSpeculativeServer({
    port: 0,
    statePath,
    userConfigPath,
    ambientEnabled: false,
    buildPollIntervalMs: 0,
  });

  try {
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
    const html = await (await fetch(`${baseUrl}/`)).text();
    const csrfMatch = html.match(/name="speculative-csrf"\s+content="([^"]+)"/);
    const headers = {
      'Content-Type': 'application/json',
      'x-speculative-csrf': csrfMatch[1],
    };

    // Extract the real isRiskCapNeedsAttention & isDiffCapNeedsAttention functions from served HTML
    const fnMatch = html.match(/function isRiskCapNeedsAttention\(proposal\)\s*\{[\s\S]*?\n    \}/);
    assert.ok(fnMatch, 'isRiskCapNeedsAttention must be present in served HTML');
    const isRiskCapNeedsAttention = vm.runInNewContext(`(${fnMatch[0]})`);
    const diffFnMatch = html.match(/function isDiffCapNeedsAttention\(proposal\)\s*\{[\s\S]*?\n    \}/);
    assert.ok(diffFnMatch, 'isDiffCapNeedsAttention must be present in served HTML');
    const isDiffCapNeedsAttention = vm.runInNewContext(`(${diffFnMatch[0]})`);

    // Sequence 1: Sensitive hold (.env) -> delete .env & grow hub diff to 150 lines -> Verify
    const { wt: wt1 } = seedBuildingProposal(statePath, repoDir, 'sens-then-risk', {
      id: 'spec_trans001',
      files: ['src/tested_hub.ts'],
    });
    fs.writeFileSync(path.join(wt1.worktreePath, '.env'), 'API_KEY=secret\n');
    const rSens = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans001/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(rSens.outcome, 'needs_attention');
    assert.equal(rSens.proposal.build.holdKind, 'sensitive');
    assert.equal(isRiskCapNeedsAttention(rSens.proposal), false, 'must NOT show Verify anyway on sensitive hold');

    fs.rmSync(path.join(wt1.worktreePath, '.env'), { force: true });
    const body160 = Array.from({ length: 160 }, (_, i) => `export const t${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(
      path.join(wt1.worktreePath, 'src', 'tested_hub.ts'),
      'export function testedFn() { return 1; }\n' + body160,
    );
    const rRiskAfterSens = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans001/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(rRiskAfterSens.outcome, 'needs_attention');
    assert.equal(rRiskAfterSens.proposal.build.holdKind, 'ast_risk_cap');
    assert.equal(rRiskAfterSens.proposal.build.mergeReadiness, null, 'stale sensitive mergeReadiness must be cleared');
    assert.equal(
      isRiskCapNeedsAttention(rRiskAfterSens.proposal),
      true,
      'must show Verify anyway after sensitive hold transitions to risk-cap hold',
    );

    // Sequence 2: Risk-cap hold -> revert worktree to clean -> Verify -> empty_diff clears button
    git(wt1.worktreePath, ['checkout', '--', '.']);
    const rEmptyAfterRisk = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans001/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(rEmptyAfterRisk.outcome, 'empty_diff');
    assert.equal(rEmptyAfterRisk.proposal.build.autoVerifyStatus, '');
    assert.equal(rEmptyAfterRisk.proposal.build.holdKind, '');
    assert.equal(rEmptyAfterRisk.proposal.build.lastVerifyOutcome, 'empty_diff');
    assert.equal(
      isRiskCapNeedsAttention(rEmptyAfterRisk.proposal),
      false,
      'must NOT show Verify anyway after risk-cap hold reverts to empty_diff',
    );

    // Sequence 3: ignoreAstRisk: true must NOT bypass untested blocked-hub protection
    const { wt: wt2 } = seedBuildingProposal(statePath, repoDir, 'ignore-risk-blocked-hub', {
      id: 'spec_trans002',
      files: ['src/untested_hub.ts'],
    });
    fs.writeFileSync(
      path.join(wt2.worktreePath, 'src', 'untested_hub.ts'),
      'export function untestedHub(x) {\n  return x + 99;\n}\n',
    );
    const rBlockedHub = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans002/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ignoreAstRisk: true }),
      })
    ).json();
    assert.equal(rBlockedHub.ok, false);
    assert.equal(rBlockedHub.outcome, 'needs_attention');
    assert.equal(rBlockedHub.proposal?.build?.holdKind, 'ast_risk_blocked');
    assert.equal(fs.existsSync(wt2.worktreePath), true, 'Blocked hub must preserve worktree as alert instead of flushing');
    assert.match(rBlockedHub.verification?.reason || '', /untestedHub/);

    // Sequence 4: Risk-cap hold -> Verify anyway (ignoreAstRisk: true) -> Merge (adopt) succeeds cleanly!
    const { wt: wt3 } = seedBuildingProposal(statePath, repoDir, 'accept-and-merge', {
      id: 'spec_trans003',
      files: ['src/tested_hub.ts'],
    });
    fs.writeFileSync(
      path.join(wt3.worktreePath, 'src', 'tested_hub.ts'),
      'export function testedFn() { return 1; }\n' + body160,
    );
    const rHold3 = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans003/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(rHold3.outcome, 'needs_attention');
    assert.equal(rHold3.proposal.build.holdKind, 'ast_risk_cap');

    const rAccept3 = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans003/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ignoreAstRisk: true }),
      })
    ).json();
    assert.equal(rAccept3.ok, true);
    assert.equal(rAccept3.outcome, 'ready_branch');
    assert.equal(rAccept3.proposal.build.acceptedMaxDiffLines, 300);

    // 4a. Unchanged risk-cap-accepted branch merges cleanly into main via POST /adopt!
    const rMergeRes = await fetch(`${baseUrl}/api/proposals/spec_trans003/adopt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(rMergeRes.status, 200);
    const rMergeBody = await rMergeRes.json();
    assert.equal(rMergeBody.ok, true);
    assert.equal(rMergeBody.merged, true);
    assert.equal(fs.existsSync(wt3.worktreePath), false, 'merged worktree should be cleaned up');
    assert.match(fs.readFileSync(path.join(repoDir, 'src', 'tested_hub.ts'), 'utf8'), /export const t159 = 159;/);

    // 4b. Verify CHECKS_STALE demotion sets holdKind='stale_checks' and hides Verify anyway
    git(repoDir, ['reset', '--hard', 'HEAD~1']);
    const { wt: wt4 } = seedBuildingProposal(statePath, repoDir, 'accept-then-stale', {
      id: 'spec_trans004',
      files: ['src/tested_hub.ts'],
    });
    fs.writeFileSync(
      path.join(wt4.worktreePath, 'src', 'tested_hub.ts'),
      'export function testedFn() { return 1; }\n' + body160,
    );
    const rAccept4 = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans004/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ignoreAstRisk: true }),
      })
    ).json();
    assert.equal(rAccept4.ok, true);
    // Add an extra commit after checks passed so adopt demotes with CHECKS_STALE
    fs.appendFileSync(path.join(wt4.worktreePath, 'src', 'tested_hub.ts'), 'export const extra = 1;\n');
    git(wt4.worktreePath, ['add', 'src/tested_hub.ts']);
    git(wt4.worktreePath, ['commit', '-m', 'extra unchecked commit']);
    const rStaleRes = await fetch(`${baseUrl}/api/proposals/spec_trans004/adopt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(rStaleRes.status, 409);
    const rStaleBody = await rStaleRes.json();
    assert.equal(rStaleBody.code, 'CHECKS_STALE');
    assert.equal(rStaleBody.proposal.build.holdKind, 'stale_checks');
    assert.equal(rStaleBody.proposal.build.acceptedMaxDiffLines, null);
    assert.equal(
      isRiskCapNeedsAttention(rStaleBody.proposal),
      false,
      'must NOT show Verify anyway on a CHECKS_STALE demotion',
    );
    assert.equal(
      isDiffCapNeedsAttention(rStaleBody.proposal),
      false,
      'must NOT show diff-cap Verify anyway on a CHECKS_STALE demotion',
    );

    // Sequence 5: Size-tier derived diff cap + non-destructive diff_cap hold -> ignoreDiffCap: true -> Merge!
    // XS cap is 150 (with 2x isolated-leaf boost = 300 on new code file; 1x = 150 on markdown docs).
    const { wt: wt5 } = seedBuildingProposal(statePath, repoDir, 'size-tier-diff-hold', {
      id: 'spec_trans005',
      ideaSize: 'XS',
      files: ['NOTES.md'],
    });
    const doc180 = Array.from({ length: 180 }, (_, i) => `Line ${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(wt5.worktreePath, 'NOTES.md'), doc180);

    // Invalid ignoreDiffCap flag -> 400
    const badIgnoreDiff = await fetch(`${baseUrl}/api/proposals/spec_trans005/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ignoreDiffCap: 'yes' }),
    });
    assert.equal(badIgnoreDiff.status, 400);

    const rDiffHold = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans005/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(rDiffHold.ok, false);
    assert.equal(rDiffHold.outcome, 'needs_attention');
    assert.equal(rDiffHold.proposal.build.holdKind, 'diff_cap');
    assert.equal(fs.existsSync(wt5.worktreePath), true, 'diff_cap hold must preserve worktree');
    assert.equal(isDiffCapNeedsAttention(rDiffHold.proposal), true);
    assert.equal(isRiskCapNeedsAttention(rDiffHold.proposal), false);

    // Accept via ignoreDiffCap: true -> ready_branch -> merge into main cleanly
    const rDiffAccept = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans005/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ignoreDiffCap: true }),
      })
    ).json();
    assert.equal(rDiffAccept.ok, true, rDiffAccept.verification?.reason || rDiffAccept.error);
    assert.equal(rDiffAccept.outcome, 'ready_branch');
    assert.ok(rDiffAccept.proposal.build.acceptedMaxDiffLines >= 180);
    assert.match(rDiffAccept.verification?.reason || '', /180 lines \(XS cap 150, accepted\)/);

    // Re-verifying an accepted ready_branch without ignoreDiffCap demotes cleanly back to building/needs_attention
    const rDiffRehold = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans005/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(rDiffRehold.ok, false);
    assert.equal(rDiffRehold.outcome, 'needs_attention');
    assert.equal(rDiffRehold.proposal.status, 'building');
    assert.equal(rDiffRehold.proposal.build.holdKind, 'diff_cap');
    assert.equal(rDiffRehold.proposal.build.acceptedMaxDiffLines, null);
    assert.equal(isDiffCapNeedsAttention(rDiffRehold.proposal), true);

    // Re-accept with ignoreDiffCap: true and merge into main cleanly
    const rDiffReaccept = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans005/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ignoreDiffCap: true }),
      })
    ).json();
    assert.equal(rDiffReaccept.ok, true, rDiffReaccept.verification?.reason || rDiffReaccept.error);
    assert.equal(rDiffReaccept.outcome, 'ready_branch');

    const rDiffMerge = await fetch(`${baseUrl}/api/proposals/spec_trans005/adopt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(rDiffMerge.status, 200);
    const rDiffMergeBody = await rDiffMerge.json();
    assert.equal(rDiffMergeBody.ok, true);
    assert.equal(rDiffMergeBody.merged, true);
    assert.equal(fs.existsSync(wt5.worktreePath), false);

    // Sequence 6: L proposal automatically gets 2500-line cap so a 600-line doc passes without holding!
    const { wt: wt6 } = seedBuildingProposal(statePath, repoDir, 'large-size-tier-cap', {
      id: 'spec_trans006',
      ideaSize: 'L',
      files: ['DESIGN_L.md'],
    });
    const doc600 = Array.from({ length: 600 }, (_, i) => `Large feature spec line ${i}`).join('\n') + '\n';
    fs.writeFileSync(path.join(wt6.worktreePath, 'DESIGN_L.md'), doc600);
    const rLargeOk = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans006/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      })
    ).json();
    assert.equal(rLargeOk.ok, true, rLargeOk.verification?.reason || rLargeOk.error);
    assert.equal(rLargeOk.outcome, 'ready_branch');
    assert.equal(rLargeOk.proposal.build.acceptedMaxDiffLines, 2500);

    // Sequence 7: ignoreDiffCap: true must NEVER bypass untested blocked-hub protection
    const { wt: wt7 } = seedBuildingProposal(statePath, repoDir, 'ignore-diff-blocked-hub', {
      id: 'spec_trans007',
      files: ['src/untested_hub.ts'],
    });
    fs.writeFileSync(
      path.join(wt7.worktreePath, 'src', 'untested_hub.ts'),
      'export function untestedHub(x) {\n  return x + 123;\n}\n',
    );
    const rBlockedByDiffIgnore = await (
      await fetch(`${baseUrl}/api/proposals/spec_trans007/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ignoreDiffCap: true }),
      })
    ).json();
    assert.equal(rBlockedByDiffIgnore.ok, false);
    assert.equal(rBlockedByDiffIgnore.outcome, 'needs_attention');
    assert.equal(rBlockedByDiffIgnore.proposal?.build?.holdKind, 'ast_risk_blocked');
    assert.equal(fs.existsSync(wt7.worktreePath), true, 'Blocked hub must preserve worktree as alert instead of flushing');
    assert.match(rBlockedByDiffIgnore.verification?.reason || '', /untestedHub/);

    // Sequence 8: AST risk-cap hold -> Verify anyway (ignoreAstRisk: true) -> cross-review blocked -> Run review succeeds without bouncing back to ast_risk_cap
    const { wt: wt8 } = seedBuildingProposal(statePath, repoDir, 'ast-risk-cr-retry', {
      id: 'spec_trans008',
      files: ['src/tested_hub.ts'],
    });
    // Also seed a stale awaiting_ls recoveryState to confirm verification clears it on needs_attention
    const st8 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const p8 = st8.proposals.find((p) => p.id === 'spec_trans008');
    if (p8?.build) p8.build.recoveryState = 'awaiting_ls';
    writeState(st8, statePath);
    fs.writeFileSync(
      path.join(wt8.worktreePath, 'src', 'tested_hub.ts'),
      'export function testedFn() { return 1; }\n' + body160,
    );
    const rRiskHold8 = await flushWorktreeForProposalAsync('spec_trans008', {
      statePath,
      userConfigPath,
      requireCrossReview: true,
      testCommand: '',
    });
    assert.equal(rRiskHold8.outcome, 'needs_attention');
    assert.equal(rRiskHold8.proposal.build.holdKind, 'ast_risk_cap');
    assert.equal(rRiskHold8.proposal.build.recoveryState, '', 'stale awaiting_ls recoveryState must clear after verification holds as ast_risk_cap');

    const rRiskCrBlocked = await flushWorktreeForProposalAsync('spec_trans008', {
      statePath,
      userConfigPath,
      requireCrossReview: true,
      ignoreAstRiskCap: true,
      testCommand: '',
      crossReviewImpl: async () => {
        throw new Error('transient opus outage');
      },
    });
    assert.equal(rRiskCrBlocked.outcome, 'needs_attention');
    assert.equal(rRiskCrBlocked.proposal.build.holdKind, 'cross_review_blocked');
    const head8 = git(wt8.worktreePath, ['rev-parse', 'HEAD']);
    assert.deepEqual(rRiskCrBlocked.proposal.build.acceptedCapOverride, {
      commit: head8,
      ignoreAstRiskCap: true,
      ignoreDiffCap: false,
    });

    let crReached8 = false;
    const rRiskCrRetry = await runCrossReviewForProposal('spec_trans008', {
      statePath,
      userConfigPath,
      requireCrossReview: true,
      testCommand: '',
      crossReviewImpl: async () => {
        crReached8 = true;
        throw new Error('still blocked');
      },
    });
    assert.equal(crReached8, true, 'Run review must reuse ignoreAstRiskCap on unchanged commit instead of bouncing back to ast_risk_cap');
    assert.equal(rRiskCrRetry.proposal.build.holdKind, 'cross_review_blocked');
    assert.deepEqual(rRiskCrRetry.proposal.build.acceptedCapOverride, {
      commit: head8,
      ignoreAstRiskCap: true,
      ignoreDiffCap: false,
    });
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Stale index.lock auto-recovers past threshold, clearStaleLock clears unheld recent locks, live holders & symlinks fail closed, and poll self-heals markers', async () => {
  const tmpDir = makeTempDir('spec-stale-lock-');
  const repoDir = seedSimpleRepo(false);
  const statePath = path.join(tmpDir, 'state.json');
  const userConfigPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(
    userConfigPath,
    JSON.stringify({ mode: 'propose', budget: { maxDiffLines: 250 }, crossReview: { required: false } }),
  );

  const wt = createSpeculativeWorktree(repoDir, 'stale-lock-recovery');
  fs.writeFileSync(path.join(wt.worktreePath, 'src', 'app.js'), 'export function run() { return 42; }\n');
  const gitDir = path.resolve(wt.worktreePath, git(wt.worktreePath, ['rev-parse', '--git-dir']));
  const lockPath = path.join(gitDir, 'index.lock');

  const nowIso = new Date().toISOString();
  const state = emptyState();
  state.proposals.push({
    id: 'spec_lockrec1',
    slug: 'stale-lock-recovery',
    fingerprint: 'fp-stale-lock-1',
    title: 'Recover from stale worktree git index.lock',
    category: 'reliability',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    files: ['src/app.js'],
    testHint: 'npm test',
    status: 'building',
    createdAt: nowIso,
    updatedAt: nowIso,
    build: {
      repoRoot: repoDir,
      worktreePath: wt.worktreePath,
      branch: wt.branch,
      baseBranch: wt.baseBranch,
      baseCommit: wt.baseCommit,
      dispatchStatus: 'worktree_ready',
      launchedAt: nowIso,
    },
  });
  writeState(state, statePath);

  const srv = createSpeculativeServer({
    port: 0,
    statePath,
    userConfigPath,
    pollIntervalMs: 0,
    scanOnStart: false,
    reconcileOnStart: false,
  });

  try {
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const html = await (await fetch(`${baseUrl}/`)).text();
    const csrfMatch = html.match(/name="speculative-csrf"\s+content="([^"]+)"/);
    assert.ok(csrfMatch, 'CSRF meta tag should be rendered');
    const headers = {
      'Content-Type': 'application/json',
      'x-speculative-csrf': csrfMatch[1],
    };
    // 1. Security confinement: never touch primary checkout, broken .worktrees/spec-* without .git,
    //    tampered .git pointers, symlinked worktrees, or symlink index.lock
    const primaryLock = path.join(repoDir, '.git', 'index.lock');
    fs.writeFileSync(primaryLock, '');
    const brokenWt = path.join(repoDir, '.worktrees', 'spec-broken-no-dotgit');
    const tamperedWt = path.join(repoDir, '.worktrees', 'spec-tampered-dotgit');
    const symlinkWt = path.join(repoDir, '.worktrees', 'spec-symlink-wt');
    fs.mkdirSync(brokenWt, { recursive: true });
    fs.mkdirSync(tamperedWt, { recursive: true });
    fs.writeFileSync(path.join(tamperedWt, '.git'), `gitdir: ${path.join(repoDir, '.git')}\n`);
    fs.symlinkSync(repoDir, symlinkWt);
    try {
      const confined = clearStaleWorktreeGitIndexLock(repoDir, { forceClearUnheld: true });
      assert.equal(confined.cleared, false);
      assert.equal(fs.existsSync(primaryLock), true, 'Must refuse to delete locks outside .worktrees/spec-*');

      assert.equal(inspectWorktreeGitIndexLock(brokenWt).exists, false, 'Broken worktree without .git must never inspect primary .git/index.lock');
      const brokenClear = clearStaleWorktreeGitIndexLock(brokenWt, { forceClearUnheld: true });
      assert.equal(brokenClear.cleared, false);
      assert.equal(fs.existsSync(primaryLock), true, 'Broken worktree without .git must never unlink primary .git/index.lock');

      assert.equal(inspectWorktreeGitIndexLock(tamperedWt).exists, false, 'Tampered .git pointing to primary .git must fail closed');
      const tamperedClear = clearStaleWorktreeGitIndexLock(tamperedWt, { forceClearUnheld: true });
      assert.equal(tamperedClear.cleared, false);
      assert.equal(fs.existsSync(primaryLock), true, 'Tampered .git pointer must never unlink primary .git/index.lock');

      assert.equal(inspectWorktreeGitIndexLock(symlinkWt).exists, false, 'Symlinked worktree directory must fail closed');
      const symlinkClear = clearStaleWorktreeGitIndexLock(symlinkWt, { forceClearUnheld: true });
      assert.equal(symlinkClear.cleared, false);
      assert.equal(fs.existsSync(primaryLock), true, 'Symlinked worktree must never unlink primary .git/index.lock');

      // Crafted .git pointing to a sibling worktree's metadata dir must fail backlink verification
      const siblingTamperWt = path.join(repoDir, '.worktrees', 'spec-sibling-tamper');
      fs.mkdirSync(siblingTamperWt, { recursive: true });
      fs.writeFileSync(path.join(siblingTamperWt, '.git'), `gitdir: ${gitDir}\n`);
      fs.writeFileSync(lockPath, '');
      try {
        assert.equal(inspectWorktreeGitIndexLock(siblingTamperWt).exists, false, 'Crafted sibling .git pointer must fail backlink check');
        const sibClear = clearStaleWorktreeGitIndexLock(siblingTamperWt, { forceClearUnheld: true });
        assert.equal(sibClear.cleared, false);
        assert.equal(fs.existsSync(lockPath), true, 'Crafted sibling .git pointer must never unlink sibling worktree index.lock');
      } finally {
        fs.rmSync(lockPath, { force: true });
        fs.rmSync(siblingTamperWt, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(primaryLock, { force: true });
      fs.rmSync(brokenWt, { recursive: true, force: true });
      fs.rmSync(tamperedWt, { recursive: true, force: true });
      fs.rmSync(symlinkWt, { force: true });
    }

    const outsideTarget = path.join(tmpDir, 'do-not-delete.txt');
    fs.writeFileSync(outsideTarget, 'precious');
    fs.symlinkSync(outsideTarget, lockPath);
    try {
      const symInfo = inspectWorktreeGitIndexLock(wt.worktreePath);
      assert.equal(symInfo.exists, true);
      assert.equal(symInfo.isRegularFile, false);
      assert.equal(symInfo.stale, false);
      const symClear = clearStaleWorktreeGitIndexLock(wt.worktreePath, { forceClearUnheld: true });
      assert.equal(symClear.cleared, false);
      assert.equal(fs.existsSync(outsideTarget), true, 'Must never unlink symlink target');
      const symVerify = await fetch(`${baseUrl}/api/proposals/spec_lockrec1/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ clearStaleLock: true }),
      });
      assert.equal(symVerify.status, 409);
    } finally {
      fs.rmSync(lockPath, { force: true });
    }

    // 2. Fresh unheld lock -> 409 BUILDER_ACTIVE with git_index_locked, invalid clearStaleLock -> 400,
    //    then explicit clearStaleLock: true clears it and succeeds cleanly (200 ready_branch).
    fs.writeFileSync(lockPath, '');
    const freshInfo = inspectWorktreeGitIndexLock(wt.worktreePath);
    assert.equal(freshInfo.exists, true);
    assert.equal(freshInfo.stale, false);

    const badTypeRes = await fetch(`${baseUrl}/api/proposals/spec_lockrec1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ clearStaleLock: 'yes' }),
    });
    assert.equal(badTypeRes.status, 400);

    const blockedRes = await fetch(`${baseUrl}/api/proposals/spec_lockrec1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(blockedRes.status, 409);
    const blockedBody = await blockedRes.json();
    assert.equal(blockedBody.code, 'BUILDER_ACTIVE');
    assert.equal(blockedBody.reason, 'git_index_locked');
    assert.equal(blockedBody.staleLock, false);
    assert.equal(blockedBody.heldByProcess, false);
    assert.equal(blockedBody.proposal.build.autoVerifyDeferredReason, 'git_index_locked');

    // Deterministic live-holder refusal (even with clearStaleLock: true and force: true)
    const liveHeldRes = await flushWorktreeForProposalAsync('spec_lockrec1', {
      statePath,
      userConfigPath,
      guardActiveBuilder: true,
      clearStaleLock: true,
      force: true,
      isLockHeldImpl: () => true,
    });
    assert.equal(liveHeldRes.ok, false);
    assert.equal(liveHeldRes.code, 'BUILDER_ACTIVE');
    assert.equal(liveHeldRes.reason, 'git_index_locked');
    assert.equal(liveHeldRes.heldByProcess, true);
    assert.equal(fs.existsSync(lockPath), true, 'Must never unlink lock held by a live process');

    // Real OS lsof live-holder check when lsof is installed on POSIX
    const hasLsof = process.platform !== 'win32' && spawnSync('lsof', ['-v'], { stdio: 'ignore' }).error == null;
    if (hasLsof) {
      const holder = spawn(
        process.execPath,
        [
          '-e',
          'const fs=require("node:fs"); const fd=fs.openSync(process.argv[1],"r+"); process.stdout.write("READY\\n"); setInterval(()=>{}, 1000);',
          lockPath,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      try {
        await new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('holder timeout')), 4000);
          holder.stdout.once('data', () => {
            clearTimeout(t);
            resolve();
          });
          holder.once('exit', () => {
            clearTimeout(t);
            reject(new Error('holder exited early'));
          });
        });
        const realHeldRes = await fetch(`${baseUrl}/api/proposals/spec_lockrec1/verify`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ clearStaleLock: true }),
        });
        assert.equal(realHeldRes.status, 409);
        const realHeldBody = await realHeldRes.json();
        assert.equal(realHeldBody.reason, 'git_index_locked');
        assert.equal(realHeldBody.heldByProcess, true);
        assert.equal(fs.existsSync(lockPath), true, 'Real live holder must prevent index.lock deletion');
      } finally {
        holder.kill('SIGKILL');
        await new Promise((resolve) => holder.once('close', resolve));
      }
    }

    // Explicit clearStaleLock: true clears unheld fresh lock and completes verify -> 200 ready_branch
    const clearedRes = await fetch(`${baseUrl}/api/proposals/spec_lockrec1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ clearStaleLock: true }),
    });
    assert.equal(clearedRes.status, 200);
    const clearedBody = await clearedRes.json();
    assert.equal(clearedBody.ok, true);
    assert.equal(clearedBody.outcome, 'ready_branch');
    assert.equal(clearedBody.clearedStaleLock, true);
    assert.equal(fs.existsSync(lockPath), false, 'Cleared lock must be removed from disk');
    assert.equal(clearedBody.proposal.build.autoVerifyDeferredReason, '');

    // 3. Stale (>= 10m old) unheld lock auto-clears on normal POST /verify {} AND CLI --clear-lock works
    const wt2 = createSpeculativeWorktree(repoDir, 'auto-stale-lock');
    fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'app.js'), 'export function run() { return 77; }\n');
    const gitDir2 = path.resolve(wt2.worktreePath, git(wt2.worktreePath, ['rev-parse', '--git-dir']));
    const lockPath2 = path.join(gitDir2, 'index.lock');
    fs.writeFileSync(lockPath2, '');
    const oldTime = new Date(Date.now() - DEFAULT_STALE_GIT_INDEX_LOCK_MS - 60_000);
    fs.utimesSync(lockPath2, oldTime, oldTime);

    const staleInfo = inspectWorktreeGitIndexLock(wt2.worktreePath);
    assert.equal(staleInfo.exists, true);
    assert.equal(staleInfo.stale, true);
    assert.equal(staleInfo.heldByProcess, false);

    const st2 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st2.proposals.push({
      id: 'spec_lockrec2',
      slug: 'auto-stale-lock',
      fingerprint: 'fp-stale-lock-2',
      title: 'Auto-recover stale 10m+ lock on normal verify',
      category: 'reliability',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/app.js'],
      testHint: 'npm test',
      status: 'building',
      createdAt: nowIso,
      updatedAt: nowIso,
      build: {
        repoRoot: repoDir,
        worktreePath: wt2.worktreePath,
        branch: wt2.branch,
        baseBranch: wt2.baseBranch,
        baseCommit: wt2.baseCommit,
        dispatchStatus: 'worktree_ready',
        autoVerifyDeferredReason: 'git_index_locked',
        launchedAt: nowIso,
      },
    });
    writeState(st2, statePath);

    const autoRes = await fetch(`${baseUrl}/api/proposals/spec_lockrec2/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(autoRes.status, 200);
    const autoBody = await autoRes.json();
    assert.equal(autoBody.ok, true);
    assert.equal(autoBody.outcome, 'ready_branch');
    assert.equal(autoBody.clearedStaleLock, true);
    assert.equal(fs.existsSync(lockPath2), false);

    // 4. pollActiveBuildsAndDrain self-heals persisted git_index_locked marker on needs_attention cards
    const wt3 = createSpeculativeWorktree(repoDir, 'poll-self-heal-lock');
    const gitDir3 = path.resolve(wt3.worktreePath, git(wt3.worktreePath, ['rev-parse', '--git-dir']));
    const lockPath3 = path.join(gitDir3, 'index.lock');
    fs.writeFileSync(lockPath3, '');
    fs.utimesSync(lockPath3, oldTime, oldTime);

    const st3 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st3.proposals.push({
      id: 'spec_lockrec3',
      slug: 'poll-self-heal-lock',
      fingerprint: 'fp-stale-lock-3',
      title: 'Poll clears stale lock marker on needs_attention build',
      category: 'reliability',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/app.js'],
      testHint: 'npm test',
      status: 'building',
      createdAt: nowIso,
      updatedAt: nowIso,
      build: {
        repoRoot: repoDir,
        worktreePath: wt3.worktreePath,
        branch: wt3.branch,
        baseBranch: wt3.baseBranch,
        baseCommit: wt3.baseCommit,
        dispatchStatus: 'worktree_ready',
        autoVerifyStatus: 'needs_attention',
        holdKind: 'sensitive',
        autoVerifyDeferredReason: 'git_index_locked',
        launchedAt: nowIso,
      },
    });
    writeState(st3, statePath);

    const pollRes = await pollActiveBuildsAndDrain({
      statePath,
      userConfigPath,
      drain: false,
      promoteDeferred: false,
      forceRotSweep: false,
    });
    const healed = pollRes.state.proposals.find((p) => p.id === 'spec_lockrec3');
    assert.equal(healed.build.autoVerifyDeferredReason, '', 'poll must self-heal stale git_index_locked marker');
    assert.equal(fs.existsSync(lockPath3), false, 'poll must remove confirmed-stale unheld index.lock');

    // 5. POST /api/proposals/:id/revise (e.g. Fix secrets) hitting a recent index.lock persists
    //    autoVerifyDeferredReason: 'git_index_locked' and returns updated view so Clear lock CTA renders immediately
    fs.writeFileSync(path.join(wt3.worktreePath, 'src', 'app.js'), 'export function run() { return 88; }\n');
    fs.writeFileSync(lockPath3, '');
    const reviseBlockedRes = await fetch(`${baseUrl}/api/proposals/spec_lockrec3/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ instructions: 'Clean up synthetic test fixture token.' }),
    });
    assert.equal(reviseBlockedRes.status, 409);
    const reviseBlockedBody = await reviseBlockedRes.json();
    assert.equal(reviseBlockedBody.code, 'BUILDER_ACTIVE');
    assert.equal(reviseBlockedBody.reason, 'git_index_locked');
    assert.equal(reviseBlockedBody.staleLock, false);
    assert.equal(reviseBlockedBody.heldByProcess, false);
    assert.equal(reviseBlockedBody.state, undefined, 'Must not leak internal state object over HTTP');
    assert.equal(reviseBlockedBody.proposal.build.autoVerifyDeferredReason, 'git_index_locked');
    const viewLockedProp = reviseBlockedBody.view?.activeProposals?.find((p) => p.id === 'spec_lockrec3');
    assert.equal(
      viewLockedProp?.build?.autoVerifyDeferredReason,
      'git_index_locked',
      'Returned view must reflect git_index_locked so Clear lock button renders immediately',
    );

    // 6. CLI verify --clear-lock clears a recent unheld lock cleanly and reports clearedStaleLock: true
    const outLines = [];
    const errLines = [];
    const cliCode = await runCli(
      ['verify', 'spec_lockrec3', '--clear-lock', '--state', statePath, '--config', userConfigPath, '--no-drain', '--json'],
      {
        notify: false,
        stdout: (l) => outLines.push(l),
        stderr: (l) => errLines.push(l),
      },
    );
    assert.equal(cliCode, 0, `CLI verify --clear-lock failed: ${errLines.join('\n')}`);
    assert.equal(fs.existsSync(lockPath3), false);
    const cliParsed = JSON.parse(outLines.join('\n'));
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.outcome, 'ready_branch');
    assert.equal(cliParsed.clearedStaleLock, true);

    // 7. Repro A (Running builder): clearStaleLock: true MUST check builder activity FIRST and
    //    preserve index.lock when the builder conversation is RUN_STATE_RUNNING.
    const wt4 = createSpeculativeWorktree(repoDir, 'running-builder-lock');
    fs.writeFileSync(path.join(wt4.worktreePath, 'src', 'app.js'), 'export function run() { return 99; }\n');
    const gitDir4 = path.resolve(wt4.worktreePath, git(wt4.worktreePath, ['rev-parse', '--git-dir']));
    const lockPath4 = path.join(gitDir4, 'index.lock');
    fs.writeFileSync(lockPath4, '');

    const st4 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st4.proposals.push({
      id: 'spec_lockrec4',
      slug: 'running-builder-lock',
      fingerprint: 'fp-stale-lock-4',
      title: 'Running builder must keep its index.lock intact on clearStaleLock',
      category: 'reliability',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/app.js'],
      testHint: 'npm test',
      status: 'building',
      createdAt: nowIso,
      updatedAt: nowIso,
      build: {
        repoRoot: repoDir,
        worktreePath: wt4.worktreePath,
        branch: wt4.branch,
        baseBranch: wt4.baseBranch,
        baseCommit: wt4.baseCommit,
        conversationId: 'conv-running-lock-guard-123',
        dispatchStatus: 'dispatched',
        autoVerifyDeferredReason: 'git_index_locked',
        launchedAt: nowIso,
      },
    });
    writeState(st4, statePath);

    const fakeRunningLsFetch = async () => ({
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          conversation: {
            state: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() },
          },
        });
      },
    });
    const fakeLsEnv = {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41998',
      ANTIGRAVITY_CSRF_TOKEN: 'test-ls-token',
    };
    const runningClearRes = await flushWorktreeForProposalAsync('spec_lockrec4', {
      statePath,
      userConfigPath,
      guardActiveBuilder: true,
      clearStaleLock: true,
      fetchImpl: fakeRunningLsFetch,
      env: fakeLsEnv,
    });
    assert.equal(runningClearRes.ok, false);
    assert.equal(runningClearRes.code, 'BUILDER_ACTIVE');
    assert.equal(runningClearRes.reason, 'builder_running');
    assert.equal(
      fs.existsSync(lockPath4),
      true,
      'clearStaleLock: true MUST NOT delete index.lock while builder is RUN_STATE_RUNNING',
    );

    // Stale 10m+ lock ALSO must survive pollActiveBuildsAndDrain when builder is RUN_STATE_RUNNING
    fs.utimesSync(lockPath4, oldTime, oldTime);
    await pollActiveBuildsAndDrain({
      statePath,
      userConfigPath,
      drain: false,
      promoteDeferred: false,
      forceRotSweep: false,
      fetchImpl: fakeRunningLsFetch,
      env: fakeLsEnv,
    });
    assert.equal(
      fs.existsSync(lockPath4),
      true,
      'pollActiveBuildsAndDrain must NOT auto-clear stale index.lock while builder is RUN_STATE_RUNNING',
    );
    fs.rmSync(lockPath4, { force: true });

    // 8. Repro B (Real git commit -a running a pre-commit hook where git closes index.lock fd):
    //    isActiveGitProcessInWorktree detects the live git process and refuses clearStaleLock,
    //    allowing git commit -a to finish cleanly with exit 0 and an uncorrupted index.
    if (process.platform !== 'win32') {
      const hooksDir = path.join(repoDir, '.git', 'hooks');
      const hookMarker = path.join(tmpDir, 'pre-commit-started');
      const hookRelease = path.join(tmpDir, 'pre-commit-release');
      const hookPath = path.join(hooksDir, 'pre-commit');
      fs.mkdirSync(hooksDir, { recursive: true });
      fs.writeFileSync(
        hookPath,
        `#!/bin/sh\ntouch "${hookMarker}"\nwhile [ ! -f "${hookRelease}" ]; do sleep 0.05; done\nexit 0\n`,
        { mode: 0o755 },
      );
      const gitCommitProc = spawn('git', ['commit', '-a', '-m', 'hook-active commit'], {
        cwd: wt4.worktreePath,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        // Wait until the pre-commit hook is running (git has closed index.lock fd while waiting on hook)
        const hookDeadline = Date.now() + 5000;
        while (!fs.existsSync(hookMarker) && Date.now() < hookDeadline) {
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(fs.existsSync(hookMarker), true, 'pre-commit hook must have started');
        assert.equal(fs.existsSync(lockPath4), true, 'git commit -a must hold index.lock during pre-commit hook');

        const midHookClear = clearStaleWorktreeGitIndexLock(wt4.worktreePath, {
          forceClearUnheld: true,
        });
        assert.equal(midHookClear.cleared, false, 'Must refuse to clear index.lock while git commit -a pre-commit hook is running');
        assert.equal(midHookClear.heldByProcess, true);
        assert.equal(fs.existsSync(lockPath4), true, 'index.lock must survive mid-hook clear attempt');

        // Release pre-commit hook and confirm git commit -a finishes cleanly with intact index
        fs.writeFileSync(hookRelease, 'go');
        const exitCode = await new Promise((resolve) => gitCommitProc.once('close', resolve));
        assert.equal(exitCode, 0, 'git commit -a must exit 0 with uncorrupted index');
        const postStatus = git(wt4.worktreePath, ['status', '--porcelain']);
        assert.equal(postStatus, '', 'worktree index must stay clean and aligned with HEAD after commit');
      } finally {
        fs.writeFileSync(hookRelease, 'go');
        if (gitCommitProc.exitCode === null) gitCommitProc.kill('SIGKILL');
        fs.rmSync(hookPath, { force: true });
      }
    }

    // 9. Startup reconcile clears BOTH a stale 10m+ lock AND the persisted git_index_locked marker
    const wt5 = createSpeculativeWorktree(repoDir, 'startup-clear-marker');
    const gitDir5 = path.resolve(wt5.worktreePath, git(wt5.worktreePath, ['rev-parse', '--git-dir']));
    const lockPath5 = path.join(gitDir5, 'index.lock');
    fs.writeFileSync(lockPath5, '');
    fs.utimesSync(lockPath5, oldTime, oldTime);
    const st5 = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st5.proposals.push({
      id: 'spec_lockrec5',
      slug: 'startup-clear-marker',
      fingerprint: 'fp-stale-lock-5',
      title: 'Startup reconcile clears stale lock and UI lock marker',
      category: 'reliability',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/app.js'],
      testHint: 'npm test',
      status: 'building',
      createdAt: nowIso,
      updatedAt: nowIso,
      build: {
        repoRoot: repoDir,
        worktreePath: wt5.worktreePath,
        branch: wt5.branch,
        baseBranch: wt5.baseBranch,
        baseCommit: wt5.baseCommit,
        dispatchStatus: 'worktree_ready',
        autoVerifyDeferredReason: 'git_index_locked',
        launchedAt: nowIso,
      },
    });
    writeState(st5, statePath);
    const recStartup = await reconcileBuildsOnStartup({ statePath, userConfigPath });
    const recProp5 = recStartup.state.proposals.find((p) => p.id === 'spec_lockrec5');
    assert.equal(fs.existsSync(lockPath5), false, 'Startup reconcile must remove stale 10m+ lock');
    assert.equal(
      recProp5.build.autoVerifyDeferredReason,
      '',
      'Startup reconcile must clear stale git_index_locked marker so card copy stays current',
    );

    // 10. Concurrent index.lock during git add staging preserves worktree as needs_attention instead of flushing
    fs.writeFileSync(path.join(wt5.worktreePath, 'src', 'app.js'), 'export function run() { return 123; }\n');
    fs.writeFileSync(lockPath5, '');
    try {
      const stageLockedRes = verifyAndGateWorktree(wt5.worktreePath, {
        repoRoot: repoDir,
        branch: wt5.branch,
        baseBranch: wt5.baseBranch,
        baseCommit: wt5.baseCommit,
        maxDiffLines: 250,
        testCommands: [],
        preserveOnFailure: true,
      });
      assert.equal(stageLockedRes.ok, false);
      assert.equal(stageLockedRes.outcome, 'needs_attention');
      assert.equal(stageLockedRes.holdKind, 'git_index_locked');
      assert.equal(stageLockedRes.flushed, false);
      assert.equal(fs.existsSync(wt5.worktreePath), true, 'Concurrent index.lock during staging must preserve worktree');
    } finally {
      fs.rmSync(lockPath5, { force: true });
    }
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
