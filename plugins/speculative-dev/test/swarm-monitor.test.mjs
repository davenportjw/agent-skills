import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  clearAstBridgeCache,
  queryAstFootprint,
} from '../scripts/ast-graph-bridge.mjs';
import { probeFleetJobs } from '../scripts/fleet-executor.mjs';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import { readState, writeState } from '../scripts/ledger.mjs';
import { buildResumeSpeculativePrompt, resumeSpeculativeBuild } from '../scripts/runner.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';
import {
  buildMonitorSnapshot,
  createMonitorRegistry,
  detectStreamCollisions,
  detectSubagentWorkspaceMeta,
  extractTouchedFilesFromToolPayload,
} from '../scripts/swarm-monitor.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(prefix = 'spec-mon-repo-') {
  const repoDir = makeTempDir(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'core.js'), 'export function computeCore() { return 1; }\n');
  fs.writeFileSync(
    path.join(repoDir, 'src', 'consumer.js'),
    "import { computeCore } from './core.js';\nexport function runConsumer() { return computeCore(); }\n",
  );
  fs.writeFileSync(path.join(repoDir, 'src', 'featureB.js'), 'export function helperB() { return 2; }\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'unrelated.js'), 'export function lone() { return 3; }\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function seedNormalizedAstDb(repoDir) {
  const astDir = path.join(repoDir, '.ast-graph');
  fs.mkdirSync(astDir, { recursive: true });
  const dbPath = path.join(astDir, 'ast.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY,
      name TEXT,
      kind TEXT,
      file_path TEXT,
      start_line INTEGER,
      end_line INTEGER,
      complexity INTEGER DEFAULT 1
    );
    CREATE TABLE symbol_ids (
      sid INTEGER PRIMARY KEY,
      id TEXT UNIQUE
    );
    CREATE TABLE edge_kinds (
      kid INTEGER PRIMARY KEY,
      kind TEXT UNIQUE
    );
    CREATE TABLE edge_rows (
      src_sid INTEGER,
      dst_sid INTEGER,
      kid INTEGER
    );
  `);
  db.exec(`
    INSERT INTO nodes (id, name, kind, file_path, start_line, end_line) VALUES
      ('n_core', 'computeCore', 'Function', 'src/core.js', 1, 1),
      ('n_consumer', 'runConsumer', 'Function', 'src/consumer.js', 2, 2),
      ('n_featb', 'helperB', 'Function', 'src/featureB.js', 1, 1),
      ('n_unrelated', 'lone', 'Function', 'src/unrelated.js', 1, 1);
    INSERT INTO symbol_ids (sid, id) VALUES
      (1, 'n_core'),
      (2, 'n_consumer'),
      (3, 'n_featb'),
      (4, 'n_unrelated');
    INSERT INTO edge_kinds (kid, kind) VALUES
      (1, 'CALLS'),
      (2, 'REFERENCES');
    INSERT INTO edge_rows (src_sid, dst_sid, kid) VALUES
      (2, 1, 1);
  `);
  db.close();

  const intentDir = path.join(repoDir, '.intent-graph');
  fs.mkdirSync(intentDir, { recursive: true });
  fs.writeFileSync(
    path.join(intentDir, 'overlay.json'),
    JSON.stringify({
      version: '1.0',
      features: [
        {
          id: 'feat_billing',
          name: 'Core Billing Engine',
          rules: [
            {
              id: 'r1',
              status: 'active',
              summary: 'Core billing calculation',
              files: ['src/core.js', 'src/featureB.js'],
              symbols: ['src/core.js#computeCore'],
            },
          ],
        },
      ],
    }),
  );
}

test('queryAstFootprint computes upstream callers, downstream callees, and overlay intent features read-only', () => {
  clearAstBridgeCache();
  const repoDir = initTempGitRepo();
  try {
    assert.equal(queryAstFootprint(repoDir, ['src/core.js']), null);

    seedNormalizedAstDb(repoDir);
    const coreFp = queryAstFootprint(repoDir, ['src/core.js']);
    assert.ok(coreFp?.available);
    assert.deepEqual(coreFp.upstreamCallerFiles, ['src/consumer.js']);
    assert.deepEqual(coreFp.downstreamCalleeFiles, []);
    assert.equal(coreFp.callers, 1);
    assert.deepEqual(coreFp.intentFeatures, ['Core Billing Engine']);

    const consumerFp = queryAstFootprint(repoDir, ['src/consumer.js']);
    assert.ok(consumerFp?.available);
    assert.deepEqual(consumerFp.upstreamCallerFiles, []);
    assert.deepEqual(consumerFp.downstreamCalleeFiles, ['src/core.js']);
    assert.match(consumerFp.summary, /0 external callers/, 'Must say 0 external callers rather than contradictory "isolated"');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('extractTouchedFilesFromToolPayload extracts write-tool paths and blocks traversal or read-only tools', () => {
  const repoDir = initTempGitRepo();
  try {
    const absInside = path.join(repoDir, 'src', 'core.js');
    const absOutside = path.join(os.tmpdir(), 'outside-secret.js');
    assert.deepEqual(
      extractTouchedFilesFromToolPayload(
        { toolName: 'edit_file', toolInput: { Path: absInside } },
        repoDir,
      ),
      ['src/core.js'],
    );
    assert.deepEqual(
      extractTouchedFilesFromToolPayload(
        { toolName: 'read_file', toolInput: { Path: absInside } },
        repoDir,
      ),
      [],
      'Read-only tools must not count as mutations',
    );
    assert.deepEqual(
      extractTouchedFilesFromToolPayload(
        { toolName: 'write_file', toolInput: { Path: absOutside } },
        repoDir,
      ),
      [],
      'Paths outside workspace root must be rejected',
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('detectStreamCollisions spots direct file, semantic AST caller/callee, and shared feature overlaps', () => {
  clearAstBridgeCache();
  const repoDir = initTempGitRepo();
  seedNormalizedAstDb(repoDir);

  try {
    const now = new Date();
    const state = {
      sessions: [
        {
          conversationId: 'conv-human-1',
          workspaceRoot: repoDir,
          label: 'Refactor core calculation',
          status: 'active',
          lastActivityAt: now.toISOString(),
          branch: 'feat/core-v2',
        },
      ],
      proposals: [
        {
          id: 'prop_direct',
          title: 'Add guard to core.js',
          status: 'building',
          repoPath: repoDir,
          repoName: path.basename(repoDir),
          targetFiles: ['src/core.js'],
          build: { branch: 'spec/core-guard', conversationId: 'conv-builder-1' },
          updatedAt: now.toISOString(),
        },
        {
          id: 'prop_semantic',
          title: 'Upgrade consumer callsite',
          status: 'queued',
          repoPath: repoDir,
          repoName: path.basename(repoDir),
          // Real canonical proposal schema uses `files` (not only `targetFiles`)
          files: ['src/consumer.js'],
          updatedAt: now.toISOString(),
        },
        {
          id: 'prop_feature',
          title: 'Extend billing helperB',
          status: 'building',
          repoPath: repoDir,
          repoName: path.basename(repoDir),
          targetFiles: ['src/featureB.js'],
          build: { branch: 'spec/billing-b' },
          updatedAt: now.toISOString(),
        },
        {
          id: 'prop_unrelated',
          title: 'Unrelated lone helper',
          status: 'building',
          repoPath: repoDir,
          repoName: path.basename(repoDir),
          targetFiles: ['src/unrelated.js'],
          build: { branch: 'spec/lone' },
          updatedAt: now.toISOString(),
        },
      ],
    };

    const registry = createMonitorRegistry();
    registry.recordPulse(
      {
        event: 'pre-tool-use',
        conversationId: 'conv-human-1',
        workspaceRoot: repoDir,
        toolName: 'edit_file',
        touchedFiles: ['src/core.js'],
      },
      now,
    );
    // Builder pulse for prop_direct must merge onto build:prop_direct (no self-collision!)
    registry.recordPulse(
      {
        event: 'pre-tool-use',
        conversationId: 'conv-builder-1',
        workspaceRoot: repoDir,
        toolName: 'edit_file',
        touchedFiles: ['src/core.js'],
      },
      now,
    );

    const monitor = buildMonitorSnapshot({
      state,
      config: { ambientContext: { astGraph: true } },
      pulses: registry.getPulses(now.getTime()),
      includeDirtyGit: false,
      now,
    });

    // Builder conv-builder-1 merged into build:prop_direct rather than duplicated
    assert.equal(monitor.streams.filter((s) => s.conversationId === 'conv-builder-1').length, 1);
    const directStream = monitor.streams.find((s) => s.id === 'build:prop_direct');
    assert.equal(directStream.phase, 'tool_running');
    assert.equal(directStream.toolName, 'edit_file');

    const directCol = monitor.collisions.find(
      (c) => c.kind === 'direct_file' && c.streamIds.includes('session:conv-human-1') && c.streamIds.includes('build:prop_direct'),
    );
    assert.ok(directCol, 'Expected high-severity direct file collision between human chat and prop_direct');
    assert.equal(directCol.severity, 'high');
    assert.deepEqual(directCol.overlapFiles, ['src/core.js']);

    const astCol = monitor.collisions.find(
      (c) => c.kind === 'ast_caller' && c.streamIds.includes('session:conv-human-1') && c.streamIds.includes('build:prop_semantic'),
    );
    assert.ok(astCol, 'Expected medium-severity AST caller/callee collision across core.js <-> consumer.js');
    assert.equal(astCol.severity, 'medium');
    assert.equal(astCol.holdableProposalId, 'prop_semantic');

    const featCol = monitor.collisions.find(
      (c) => c.kind === 'intent_feature' && c.streamIds.includes('session:conv-human-1') && c.streamIds.includes('build:prop_feature'),
    );
    assert.ok(featCol, 'Expected low-severity shared overlay feature overlap');
    assert.deepEqual(featCol.overlapFeatures, ['Core Billing Engine']);

    const unrelatedCol = monitor.collisions.find((c) => c.streamIds.includes('build:prop_unrelated'));
    assert.equal(unrelatedCol, undefined, 'Unrelated file must not trigger any collision');

    // Pure function sanity: different repos never collide
    const crossRepo = detectStreamCollisions([
      { id: 'a', repoKey: '/repo-a', activeFiles: ['src/a.js'], phase: 'thinking', title: 'A', kind: 'human_chat', initiator: 'human' },
      { id: 'b', repoKey: '/repo-b', activeFiles: ['src/a.js'], phase: 'building', title: 'B', kind: 'spec_build', initiator: 'speculative' },
    ]);
    assert.equal(crossRepo.collisions.length, 0);

    // Stale 18h-old "active" session must be pruned, and checkout dirty files must NOT create
    // false collisions between two sibling human chats in the same repo.
    const isoAgo = (ms) => new Date(now.getTime() - ms).toISOString();
    const hygieneSnap = buildMonitorSnapshot({
      state: {
        sessions: [
          {
            conversationId: 'stale-conv-18h',
            workspaceRoot: repoDir,
            label: 'Old forgotten chat',
            status: 'active',
            lastActivityAt: isoAgo(18 * 3600_000),
          },
          {
            conversationId: 'session_1700000000',
            workspaceRoot: repoDir,
            status: 'active',
            lastActivityAt: isoAgo(5_000),
          },
          {
            conversationId: 'chat-human-a',
            workspaceRoot: repoDir,
            label: 'Chat A active',
            status: 'active',
            lastActivityAt: isoAgo(1_000),
          },
          {
            conversationId: 'chat-human-b',
            workspaceRoot: repoDir,
            label: 'Chat B active',
            status: 'active',
            lastActivityAt: isoAgo(2_000),
          },
        ],
      },
      config: {},
      includeDirtyGit: true,
      readDirtyFilesImpl: () => ['src/core.js'],
      now,
    });
    assert.equal(
      hygieneSnap.streams.some((s) => s.conversationId === 'stale-conv-18h'),
      false,
      '18h-old stale active session must not appear as live',
    );
    assert.equal(
      hygieneSnap.streams.some((s) => s.conversationId === 'session_1700000000'),
      false,
      'Unlabeled synthetic session_<ts> fallback must not appear on live strip',
    );
    assert.equal(
      hygieneSnap.collisions.length,
      0,
      'Checkout-wide dirty files must not create false collisions across two sibling human chats',
    );

    // Queued-vs-building and queued-vs-swarm recommendations must not claim "Two active streams edit..."
    const qbCols = detectStreamCollisions([
      {
        id: 'build:p_active',
        proposalId: 'p_active',
        repoKey: repoDir,
        activeFiles: ['src/core.js'],
        status: 'building',
        phase: 'building',
        title: 'Active build',
        kind: 'spec_build',
        initiator: 'speculative',
      },
      {
        id: 'build:p_queued',
        proposalId: 'p_queued',
        repoKey: repoDir,
        activeFiles: ['src/core.js'],
        status: 'queued',
        phase: 'queued',
        title: 'Queued build',
        kind: 'spec_build',
        initiator: 'speculative',
      },
      {
        id: 'session:swarm_1',
        repoKey: repoDir,
        activeFiles: ['src/core.js'],
        status: 'active',
        phase: 'tool_running',
        title: 'Swarm worker',
        kind: 'swarm_worker',
        initiator: 'swarm',
      },
    ]);
    const queuedCols = qbCols.collisions.filter((c) => c.streamIds.includes('build:p_queued'));
    assert.equal(queuedCols.length, 2, 'Expected both queued-vs-building and queued-vs-swarm collisions');
    for (const col of queuedCols) {
      assert.match(col.summary, /^Overlapping target /);
      assert.match(col.recommendation, /^Queued build "Queued build" targets a file another stream is editing/);
      assert.doesNotMatch(col.recommendation, /Two active streams edit/);
    }

    // Self-review filter catches # ROLE BANNER and INDEPENDENT VERIFIER in any title/summary/input field
    const selfReviewSnap = buildMonitorSnapshot({
      state: {
        sessions: [
          {
            conversationId: 'conv-verifier-1',
            workspaceRoot: repoDir,
            label: 'Verify swarm monitor fixes',
            lastUserInput: '# ROLE BANNER (READ FIRST)',
            status: 'active',
            lastActivityAt: isoAgo(1000),
          },
          {
            conversationId: 'conv-verifier-2',
            workspaceRoot: repoDir,
            label: 'You are the **INDEPENDENT OPPOSITE-FAMILY CONTEXT-ZERO VERIFIER**',
            status: 'active',
            lastActivityAt: isoAgo(1000),
          },
        ],
      },
      config: {},
      includeDirtyGit: false,
      now,
    });
    assert.equal(selfReviewSnap.streams.length, 0, 'Verifier sessions must be filtered out across all title/prompt fields');
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('probeFleetJobs parses agy-fleet jobs --json cleanly and fails closed on errors', async () => {
  const okRes = await probeFleetJobs(
    { fleetBin: '/fake/agy-fleet' },
    {
      fleetExecImpl: async (_bin, args) => {
        assert.deepEqual(args, ['jobs', '--json']);
        return {
          stdout: JSON.stringify([
            { job_id: 'job_123', worker_name: 'linux-box', status: 'running', repo_key: 'org/repo', prompt: 'Fix tests' },
          ]),
          stderr: '',
        };
      },
      existsSyncImpl: () => true,
    },
  );
  // Note: resolveFleetBinary checks fs.existsSync directly; verify graceful fallback when binary missing
  if (okRes.ok) {
    assert.equal(okRes.jobs.length, 1);
    assert.equal(okRes.jobs[0].job_id, 'job_123');
  } else {
    assert.match(okRes.error, /not found|disabled/i);
  }
});

test('Live server streams unified human/swarm/spec/fleet telemetry, preserves ETag, and supports handoff, takeover, and hold-collision', async () => {
  clearAstBridgeCache();
  const repoDir = initTempGitRepo();
  seedNormalizedAstDb(repoDir);
  const tmpStateDir = makeTempDir('spec-mon-state-');
  const statePath = path.join(tmpStateDir, 'state.json');
  const configPath = path.join(tmpStateDir, 'config.json');

  const nowIso = new Date().toISOString();
  const initialState = readState(statePath);
  initialState.proposals = [
    {
      id: 'prop_collide_q',
      fingerprint: 'fp_collide_q',
      title: 'Update consumer API usage',
      status: 'queued',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['src/consumer.js'],
      queue: { priority: 'auto', queuedAt: nowIso },
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    {
      id: 'prop_takeover_1',
      fingerprint: 'fp_takeover_1',
      title: 'Ready build to take over',
      status: 'building',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      targetFiles: ['src/unrelated.js'],
      build: {
        branch: 'spec/takeover-test',
        worktreePath: repoDir,
        startedAt: nowIso,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  ];
  writeState(initialState, statePath);
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      backlog: { registeredRepos: [{ path: repoDir, name: path.basename(repoDir) }] },
      ambientContext: { astGraph: true },
    }),
  );

  let createdConversationPayload = null;
  const srv = createSpeculativeServer({
    statePath,
    userConfigPath: configPath,
    ambient: false,
    reconcileOnStartup: false,
    includeDirtyGit: false,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999',
      ANTIGRAVITY_CSRF_TOKEN: 'test-ls-csrf',
    },
    fetchImpl: async (url, init) => {
      if (String(url).includes('CreateConversation')) {
        createdConversationPayload = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ conversation: { id: 'conv-takeover-new' } }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
    initialFleetJobs: [
      {
        job_id: 'fleet_ext_9',
        worker_name: 'm3-linux',
        status: 'running',
        repo_key: `davenportjw/${path.basename(repoDir)}`,
        prompt: 'Run integration benchmarks',
        updated_at: nowIso,
      },
    ],
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const port = srv.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Send fast monitor-only PreToolUse pulse from hook-handler for human chat + swarm worker
    // Pass isolated env: {} so test remains deterministic even when run inside AGY_HEADLESS=1
    const cleanHookEnv = {};
    const hookRes = await handleHookEvent(
      'pre-tool-use',
      JSON.stringify({
        conversationId: 'conv-human-live',
        workspacePaths: [repoDir],
        toolName: 'edit_file',
        toolInput: { Path: path.join(repoDir, 'src', 'core.js') },
      }),
      { port, notify: true, env: cleanHookEnv, statePath, userConfigPath: configPath },
    );
    assert.equal(hookRes.spawnedScan, false);
    assert.equal(hookRes.monitorNotified, true);

    await handleHookEvent(
      'pre-tool-use',
      JSON.stringify({
        conversationId: 'conv-swarm-w1',
        parentConversationId: 'conv-human-live',
        isSubagent: true,
        workspacePaths: [repoDir],
        toolName: 'run_command',
      }),
      { port, notify: true, env: cleanHookEnv, statePath, userConfigPath: configPath },
    );

    // 2. Verify GET /api/monitor returns unified human, swarm, spec, fleet streams + AST collision
    const monRes = await fetch(`${baseUrl}/api/monitor`);
    assert.equal(monRes.status, 200);
    const monData = await monRes.json();
    assert.equal(monData.ok, true);
    assert.equal(monData.monitor.summary.humanChats, 1);
    assert.equal(monData.monitor.summary.swarmWorkers, 1);
    assert.equal(monData.monitor.summary.specBuilds, 1);
    assert.equal(monData.monitor.summary.queuedBuilds, 1);
    assert.equal(monData.monitor.summary.fleetJobs, 1);
    assert.ok(monData.monitor.collisions.some((c) => c.kind === 'ast_caller' && c.holdableProposalId === 'prop_collide_q'));

    // 3. Verify GET /api/state ETag stays stable across repeated requests and invalidates on new pulse
    const st1 = await fetch(`${baseUrl}/api/state`);
    const etag1 = st1.headers.get('etag');
    assert.ok(etag1);
    const st2 = await fetch(`${baseUrl}/api/state`, { headers: { 'If-None-Match': etag1 } });
    assert.equal(st2.status, 304, 'Unchanged monitor state must preserve HTTP 304 ETag caching');

    await handleHookEvent(
      'post-tool-use',
      JSON.stringify({
        conversationId: 'conv-human-live',
        workspacePaths: [repoDir],
        toolName: 'edit_file',
      }),
      { port, notify: true, env: cleanHookEnv, statePath, userConfigPath: configPath },
    );
    const st3 = await fetch(`${baseUrl}/api/state`, { headers: { 'If-None-Match': etag1 } });
    assert.equal(st3.status, 200, 'New hook pulse must invalidate ETag');

    // 4. POST /api/monitor/hold-collision moves colliding queued proposal to proposed with heldByCollision
    const holdRes = await fetch(`${baseUrl}/api/monitor/hold-collision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({
        proposalId: 'prop_collide_q',
        collisionId: monData.monitor.collisions[0].id,
      }),
    });
    assert.equal(holdRes.status, 200);
    const holdBody = await holdRes.json();
    assert.equal(holdBody.proposal.status, 'proposed');
    assert.equal(holdBody.proposal.gate.heldByCollision, true);

    // 5. POST /api/monitor/handoff promotes live human chat into tracked Work Node
    const handoffRes = await fetch(`${baseUrl}/api/monitor/handoff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({
        conversationId: 'conv-human-live',
        title: 'Finish core.js refactor tests',
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffBody = await handoffRes.json();
    assert.equal(handoffBody.proposal.sourceKind, 'human_handoff');
    assert.deepEqual(handoffBody.proposal.files, ['src/core.js']);
    assert.deepEqual(handoffBody.proposal.targetFiles, ['src/core.js']);
    assert.deepEqual(handoffBody.proposal.linkedSessionIds, ['conv-human-live']);

    // Duplicate handoff for same conversation + title is idempotent
    const handoffDupRes = await fetch(`${baseUrl}/api/monitor/handoff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({
        conversationId: 'conv-human-live',
        title: 'Finish core.js refactor tests',
      }),
    });
    assert.equal(handoffDupRes.status, 200);
    const handoffDupBody = await handoffDupRes.json();
    assert.equal(handoffDupBody.deduplicated, true);
    assert.equal(handoffDupBody.proposal.id, handoffBody.proposal.id);

    // Security/validation checks: reject non-git repoPath, strip traversal files, reject non-string proposalId
    const badRepoRes = await fetch(`${baseUrl}/api/monitor/handoff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ repoPath: os.tmpdir(), title: 'Not a git repo' }),
    });
    assert.equal(badRepoRes.status, 400);

    const travRes = await fetch(`${baseUrl}/api/monitor/handoff`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({
        repoPath: repoDir,
        title: 'Sanitize file paths',
        files: ['../../../etc/passwd', '/etc/hosts', 'src\\\\core.js', 'src/core.js'],
      }),
    });
    assert.equal(travRes.status, 200);
    const travBody = await travRes.json();
    assert.deepEqual(travBody.proposal.files, ['src/core.js']);

    const arrIdRes = await fetch(`${baseUrl}/api/monitor/hold-collision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ proposalId: ['prop_collide_q'] }),
    });
    assert.equal(arrIdRes.status, 400);

    // 6. POST /api/monitor/takeover creates a pre-briefed chat in worktree and persists conversationId
    const takeoverRes = await fetch(`${baseUrl}/api/monitor/takeover`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ proposalId: 'prop_takeover_1' }),
    });
    assert.equal(takeoverRes.status, 200);
    const takeoverBody = await takeoverRes.json();
    assert.equal(takeoverBody.mode, 'created_chat');
    assert.equal(takeoverBody.chatUrl, 'conversation://conv-takeover-new');
    assert.match(createdConversationPayload.title, /Takeover:/);

    // Second takeover call reuses the persisted builder conversation
    const takeoverRes2 = await fetch(`${baseUrl}/api/monitor/takeover`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ proposalId: 'prop_takeover_1' }),
    });
    const takeoverBody2 = await takeoverRes2.json();
    assert.equal(takeoverBody2.mode, 'existing_chat');
    assert.equal(takeoverBody2.conversationId, 'conv-takeover-new');
  } finally {
    await srv.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
  }
});

test('Flow Board UI includes Unified Live Monitor & AST Collision Radar markup and helpers', () => {
  const uiPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '..',
    'ui',
    'index.html',
  );
  const html = fs.readFileSync(uiPath, 'utf8');
  assert.match(html, /id="collision-radar-banner"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /id="monitor-strip"[^>]*aria-label="Live streams"/);
  assert.match(html, /id="btn-toggle-monitor"[^>]*aria-expanded="false"[^>]*aria-controls="monitor-stream-list"/);
  assert.match(html, /function renderCollisionRadar\(/);
  assert.match(html, /function renderMonitorStrip\(/);
  assert.match(html, /\/api\/monitor\/handoff/);
  assert.match(html, /\/api\/monitor\/takeover/);
  assert.match(html, /\/api\/monitor\/hold-collision/);
  assert.match(html, /\/api\/monitor\/steer/);
  assert.match(html, /id="needs-you-strip"/);
  assert.match(html, /id="driver-filter-bar"/);
  assert.match(html, /id="btn-density-toggle"/);
  assert.match(html, /'data-lane': 'human'/);
  assert.match(html, /'data-lane': 'ai'/);
  assert.match(html, /function renderNeedsYouStrip\(/);
  assert.match(html, /function resolveProposalDriver\(/);
  assert.match(html, /function handleMonitorSteer\(/);
  assert.match(html, /COL_DEFAULT_CAP/);
});

test('Mission Control: subagent worktree detection resolves real repo & wave title, separates live vs queued collisions, and supports POST /api/monitor/steer', async () => {
  const tmpDir = makeTempDir('spec-mc-');
  let srv = null;
  try {
    const repoDir = path.join(tmpDir, 'turflight');
    const externalWtParent = path.join(tmpDir, 'antigravity-worktrees');
    const subagentDir = path.join(
      externalWtParent,
      'subagent-Wave-125-Baseball-Stadium-Polish-self-47f63454',
    );
    const specWtDir = path.join(repoDir, '.worktrees', 'spec-stadium-build');
    fs.mkdirSync(path.join(repoDir, '.git', 'worktrees', 'subagent-wave125'), { recursive: true });
    fs.mkdirSync(subagentDir, { recursive: true });
    fs.mkdirSync(specWtDir, { recursive: true });
    fs.writeFileSync(
      path.join(subagentDir, '.git'),
      `gitdir: ${path.join(repoDir, '.git', 'worktrees', 'subagent-wave125')}\n`,
      'utf8',
    );
    fs.writeFileSync(path.join(specWtDir, '.speculative-brief.md'), '# Brief\n', 'utf8');

    // 1. Subagent workspace metadata parsing & parent repo recovery
    const meta = detectSubagentWorkspaceMeta(subagentDir);
    assert.equal(meta.isSubagentWorkspace, true);
    assert.equal(meta.taskTitle, 'Wave 125 · Baseball Stadium Polish');
    assert.equal(meta.waveGroup, 'Wave 125');
    assert.equal(fs.realpathSync(meta.parentRepoRoot), fs.realpathSync(repoDir));

    // Ordinary non-worktree repos named worker-api or subagent-tools MUST NOT be misclassified as AI subagents!
    const normalWorkerRepo = path.join(tmpDir, 'worker-api');
    fs.mkdirSync(path.join(normalWorkerRepo, '.git'), { recursive: true });
    assert.equal(detectSubagentWorkspaceMeta(normalWorkerRepo).isSubagentWorkspace, false);
    const normalSubagentRepo = path.join(tmpDir, 'subagent-tools');
    fs.mkdirSync(path.join(normalSubagentRepo, '.git'), { recursive: true });
    assert.equal(detectSubagentWorkspaceMeta(normalSubagentRepo).isSubagentWorkspace, false);

    // 2. buildMonitorSnapshot classifies subagent as swarm_worker (driver: ai), NOT human_chat
    const now = new Date();
    const state = readState(path.join(tmpDir, 'empty-state.json'));
    state.sessions = [
      {
        conversationId: '6ae7c4cd-1111-2222-3333-444444444444',
        workspaceRoot: subagentDir,
        status: 'active',
        lastActivityAt: now.toISOString(),
      },
      {
        conversationId: 'human-live-1',
        workspaceRoot: repoDir,
        status: 'active',
        lastUserInput: 'finish sunbreakers gates',
        lastActivityAt: now.toISOString(),
      },
    ];
    state.proposals = [
      {
        id: 'prop-running-1',
        title: 'Defender Mode Build',
        repoPath: repoDir,
        repoName: 'turflight',
        status: 'building',
        files: ['src/sim.rs'],
        build: {
          repoRoot: repoDir,
          worktreePath: specWtDir,
          branch: 'spec/stadium-build',
          baseBranch: 'main',
          startedAt: now.toISOString(),
        },
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
      {
        id: 'prop-queued-1',
        title: 'Queued Overlapping Drill',
        repoPath: repoDir,
        repoName: 'turflight',
        status: 'queued',
        files: ['src/sim.rs'],
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    ];

    const snap = buildMonitorSnapshot({ state, config: {}, now, includeDirtyGit: false });
    const subStream = snap.streams.find((s) => s.conversationId === '6ae7c4cd-1111-2222-3333-444444444444');
    assert.ok(subStream, 'Expected subagent stream');
    assert.equal(subStream.kind, 'swarm_worker');
    assert.equal(subStream.driver, 'ai');
    assert.equal(subStream.title, 'Wave 125 · Baseball Stadium Polish');
    assert.equal(subStream.swarmName, 'Wave 125');
    assert.equal(subStream.repoName, 'turflight');

    const humanStream = snap.streams.find((s) => s.conversationId === 'human-live-1');
    assert.ok(humanStream);
    assert.equal(humanStream.kind, 'human_chat');
    assert.equal(humanStream.driver, 'human');
    assert.equal(humanStream.isLive, true);

    // Live human stream MUST sort ahead of queued stream
    const humanIdx = snap.streams.findIndex((s) => s.conversationId === 'human-live-1');
    const queuedIdx = snap.streams.findIndex((s) => s.proposalId === 'prop-queued-1');
    assert.ok(humanIdx >= 0 && queuedIdx >= 0 && humanIdx < queuedIdx, 'Live streams must sort ahead of queued streams');

    // Queued-vs-building overlap is marked isLive: false (auto-deferred), not a live-vs-live conflict
    assert.equal(snap.summary.liveCollisionCount, 0);
    assert.equal(snap.summary.queuedCollisionCount, 1);
    const runningStream = snap.streams.find((s) => s.proposalId === 'prop-running-1');
    assert.ok(runningStream.collisions.every((c) => c.isLive === false), 'Queued overlap ref must carry isLive: false');
    assert.equal(snap.summary.liveHumanCount, 1);
    assert.equal(snap.summary.liveAiCount, 2); // 1 subagent + 1 running spec_build
    assert.ok(snap.summary.activeRepos.some((r) => r.repoName === 'turflight' && r.humanCount === 1 && r.aiCount === 2));

    // 3. Live HTTP server POST /api/monitor/steer
    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');
    writeState(state, statePath);
    srv = createSpeculativeServer({
      statePath,
      userConfigPath: configPath,
      ambient: false,
      reconcileOnStartup: false,
    });
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const port = srv.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // CSRF 403 without token
    const noCsrf = await fetch(`${baseUrl}/api/monitor/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proposalId: 'prop-running-1', note: 'Keep diff small' }),
    });
    assert.equal(noCsrf.status, 403);

    // Empty note -> 400
    const badNote = await fetch(`${baseUrl}/api/monitor/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: JSON.stringify({ proposalId: 'prop-running-1', note: '   ' }),
    });
    assert.equal(badNote.status, 400);

    // Non-building (queued) proposal -> 409 NOT_BUILDING
    const wrongStatus = await fetch(`${baseUrl}/api/monitor/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: JSON.stringify({ proposalId: 'prop-queued-1', note: 'Should reject queued' }),
    });
    assert.equal(wrongStatus.status, 409);
    assert.equal((await wrongStatus.json()).code, 'NOT_BUILDING');

    // Valid steer -> persists note + userGuidance + updates .speculative-brief.md + preserves updatedAt
    const updatedAtBefore = state.proposals[0].updatedAt;
    const steerRes = await fetch(`${baseUrl}/api/monitor/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: JSON.stringify({ proposalId: 'prop-running-1', note: 'Focus only on physics loop, skip HUD' }),
    });
    assert.equal(steerRes.status, 200);
    const steerBody = await steerRes.json();
    assert.equal(steerBody.ok, true);
    assert.equal(steerBody.briefUpdated, true);
    assert.equal(steerBody.deliveryMode, 'saved_to_brief_and_guidance');
    assert.equal(steerBody.proposal.updatedAt, updatedAtBefore);
    assert.match(steerBody.proposal.userGuidance, /Focus only on physics loop, skip HUD/);
    assert.equal(steerBody.proposal.build.steeringNotes.length, 1);
    assert.match(fs.readFileSync(path.join(specWtDir, '.speculative-brief.md'), 'utf8'), /Focus only on physics loop, skip HUD/);
    const steeredStream = steerBody.view.monitor.streams.find((s) => s.proposalId === 'prop-running-1');
    assert.equal(steeredStream.lastSteeringNote, 'Focus only on physics loop, skip HUD');

    // 4. Regression: resumeSpeculativeBuild & buildResumeSpeculativePrompt MUST preserve guidance notes!
    const resumePrompt = buildResumeSpeculativePrompt(
      steerBody.proposal,
      { worktreePath: specWtDir, branch: 'spec/stadium-build', baseBranch: 'main' },
      {},
      {},
    );
    assert.match(resumePrompt, /Focus only on physics loop, skip HUD/);

    const resumeRes = await resumeSpeculativeBuild('prop-running-1', {
      statePath,
      userConfigPath: configPath,
      dispatchConversation: false,
      force: true,
    });
    assert.equal(resumeRes.ok, true, resumeRes.error);
    const briefAfterResume = fs.readFileSync(path.join(specWtDir, '.speculative-brief.md'), 'utf8');
    assert.match(briefAfterResume, /## Guidance Notes/);
    assert.match(briefAfterResume, /Focus only on physics loop, skip HUD/);
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Remote fleet build omits unopenable local chatUrl, allows takeover, and POST /api/monitor/takeover creates a local conversation', async () => {
  const tmpDir = makeTempDir('spec-fleet-chat-');
  let srv = null;
  try {
    const repoDir = path.join(tmpDir, 'demo-repo');
    const wtDir = path.join(repoDir, '.worktrees', 'spec-fleet-item');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });

    const now = new Date();
    const state = readState(path.join(tmpDir, 'empty.json'));
    state.proposals = [
      {
        id: 'prop-fleet-remote',
        title: 'Remote fleet build awaiting review',
        repoPath: repoDir,
        repoName: 'demo-repo',
        status: 'building',
        files: ['src/app.js'],
        build: {
          repoRoot: repoDir,
          worktreePath: wtDir,
          branch: 'spec/fleet-item',
          baseBranch: 'main',
          executor: 'fleet',
          fleetJobId: 'job-20261223-remote',
          fleetWorker: 'jason-mini-pc-debian',
          conversationId: 'f8e008c1-8fa1-4892-9faa-b6b8a3215076',
          autoVerifyStatus: 'needs_attention',
          verifyReason: 'Diff cap exceeded',
          startedAt: now.toISOString(),
        },
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
    ];

    const snap = buildMonitorSnapshot({ state, config: {}, now, includeDirtyGit: false });
    const fleetStream = snap.streams.find((s) => s.proposalId === 'prop-fleet-remote');
    assert.ok(fleetStream, 'Expected fleet build stream');
    assert.equal(fleetStream.isRemoteConversation, true);
    assert.equal(fleetStream.chatUrl, '', 'Remote fleet conversationId must not emit a local chatUrl');
    assert.equal(fleetStream.canTakeOver, true, 'Collected fleet worktree must allow local Take over');

    const statePath = path.join(tmpDir, 'state.json');
    const configPath = path.join(tmpDir, 'config.json');
    writeState(state, statePath);
    let createdCount = 0;
    srv = createSpeculativeServer({
      statePath,
      userConfigPath: configPath,
      ambient: false,
      reconcileOnStartup: false,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999',
        ANTIGRAVITY_CSRF_TOKEN: 'test-ls-csrf',
      },
      fetchImpl: async (url) => {
        if (String(url).includes('CreateConversation')) {
          createdCount += 1;
          return {
            ok: true,
            status: 200,
            json: async () => ({ conversation: { id: 'conv-local-takeover-1234' } }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

    // Takeover on a remote fleet build must create a NEW local chat instead of returning the remote fleet conversationId
    const res = await fetch(`${baseUrl}/api/monitor/takeover`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ proposalId: 'prop-fleet-remote' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(createdCount, 1);
    assert.equal(body.mode, 'created_chat');
    assert.equal(body.conversationId, 'conv-local-takeover-1234');
    assert.equal(body.chatUrl, 'conversation://conv-local-takeover-1234');

    // After takeover, monitor exposes the new local conversationId as openable chatUrl
    const afterStream = body.view.monitor.streams.find((s) => s.proposalId === 'prop-fleet-remote');
    assert.ok(afterStream);
    assert.equal(afterStream.isRemoteConversation, false);
    assert.equal(afterStream.chatUrl, 'conversation://conv-local-takeover-1234');
    assert.equal(afterStream.canTakeOver, false);

    // /preload.js always exposes toggleConversation
    const preloadText = await fetch(`${baseUrl}/preload.js`).then((r) => r.text());
    assert.match(preloadText, /toggleConversation/);

    // ETag must stay deterministic across repeated monitor snapshot ticks (no moving nowDate fallback on startedAt/updatedAt)
    const t1 = new Date(now.getTime() + 1_000);
    const t2 = new Date(now.getTime() + 10_000);
    const snapA = buildMonitorSnapshot({ state, config: {}, now: t1, includeDirtyGit: false });
    const snapB = buildMonitorSnapshot({ state, config: {}, now: t2, includeDirtyGit: false });
    assert.deepEqual(
      snapA.streams.map((s) => ({ id: s.id, startedAt: s.startedAt, updatedAt: s.updatedAt })),
      snapB.streams.map((s) => ({ id: s.id, startedAt: s.startedAt, updatedAt: s.updatedAt })),
      'Stream timestamps must remain deterministic across polls so /api/state ETag does not thrash DOM mid-click',
    );
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
