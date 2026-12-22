import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { emptyState, writeState } from '../scripts/ledger.mjs';
import {
  createSpeculativeWorktree,
  flushWorktreeForProposalAsync,
  pollActiveBuildsAndDrain,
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
    db.prepare("INSERT INTO edge_kinds VALUES (1, 'CALLS'), (2, 'TESTS_SYMBOL')").run();
    insE.run(2, 2, 1, 1, 1);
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

    // Fleet running build -> 409 BUILDER_ACTIVE
    const fleetRes = await fetch(`${baseUrl}/api/proposals/spec_fleetrun1/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(fleetRes.status, 409);
    const fleetBody = await fleetRes.json();
    assert.equal(fleetBody.code, 'BUILDER_ACTIVE');
    assert.equal(fleetBody.reason, 'fleet_build_running');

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
  const bodyLines = Array.from({ length: 150 }, (_, i) => `export const e${i} = ${i};`).join('\n') + '\n';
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

    // 2. --force bypasses active-task guard, hits AST risk-weighted cap (150 > 125, <= 250) -> needs_attention, worktree preserved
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
    assert.equal(riskHeld.proposal.build.diffLines, 150);
    assert.equal(riskHeld.proposal.build.structuralRisk?.effectiveMaxDiffLines, 125);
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
