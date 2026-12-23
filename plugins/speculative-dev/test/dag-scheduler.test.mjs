import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildDagSchedule,
  buildHandoffContextSnapshot,
  buildTakeoverBrief,
  resolveEffectiveExecutorRoute,
  selectNextWorkStealingQueueItem,
} from '../scripts/dag-scheduler.mjs';
import { readState, writeState } from '../scripts/ledger.mjs';
import {
  buildSpeculativePrompt,
  drainBuildQueue,
  launchExecutionWave,
  launchSpeculativeBuild,
  setProposalExecutorPreference,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { UI_INDEX_PATH, createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempDir(prefix = 'spec-dag-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'auth.mjs'), 'export function login() { return true; }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'session.mjs'), 'import { login } from "./auth.mjs";\nexport function start() { return login(); }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'billing.mjs'), 'export function charge() { return 1; }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'search.mjs'), 'export function find() { return []; }\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'ROADMAP.md'), '# Roadmap\n\n- [ ] Add invoice receipts in `src/billing.mjs`\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: repoDir, stdio: 'ignore' });
  return fs.realpathSync(repoDir);
}

function writeTestConfig(configPath, repos = [], extra = {}) {
  const cfg = {
    mode: 'propose',
    maxConcurrentBuilds: 2,
    backlog: {
      enabled: true,
      registeredRepos: repos.map((p) => ({ path: p, name: path.basename(p) })),
    },
    ...extra,
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

function makeProposal(overrides = {}) {
  const nowIso = new Date().toISOString();
  return {
    id: overrides.id || `prop_${Math.random().toString(16).slice(2, 8)}`,
    title: overrides.title || 'Sample proposal',
    rationale: 'Test rationale',
    impactSummary: 'Test impact',
    repoPath: overrides.repoPath,
    repoName: overrides.repoName || path.basename(overrides.repoPath || 'repo'),
    files: overrides.files || [],
    targetFiles: overrides.files || [],
    status: overrides.status || 'proposed',
    ideaSize: overrides.ideaSize || 'S',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides,
  };
}

test('buildDagSchedule packs conflict-free parallel waves, serializes AST/file overlaps, and resolves explicit dependsOn + cycles', () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(path.join(tmp, 'app'));
    const pAuth = makeProposal({
      id: 'prop_auth',
      title: 'Harden login validation',
      repoPath: repo,
      files: ['src/auth.mjs'],
      status: 'queued',
      queue: { priority: 'manual', order: 1 },
    });
    // Touches src/session.mjs which calls src/auth.mjs (AST caller overlap!)
    const pSession = makeProposal({
      id: 'prop_session',
      title: 'Refactor session startup',
      repoPath: repo,
      files: ['src/session.mjs'],
      status: 'queued',
      queue: { priority: 'manual', order: 2 },
    });
    // Disjoint file src/billing.mjs -> safe in parallel with pAuth in Wave 1!
    const pBilling = makeProposal({
      id: 'prop_billing',
      title: 'Add billing retry',
      repoPath: repo,
      files: ['src/billing.mjs'],
      status: 'proposed',
    });
    // Explicit dependency on prop_billing -> must wait until Wave 2!
    const pSearchAfterBilling = makeProposal({
      id: 'prop_after_billing',
      title: 'Index billing receipts in search',
      repoPath: repo,
      files: ['src/search.mjs'],
      dependsOn: ['prop_billing'],
      status: 'proposed',
    });
    // Cycle between two work nodes
    const workGraph = {
      nodes: [
        {
          id: 'wn_cyc_a',
          title: 'Cycle A',
          repoPath: repo,
          repoName: 'app',
          status: 'open',
          files: [],
          dependsOn: ['wn_cyc_b'],
        },
        {
          id: 'wn_cyc_b',
          title: 'Cycle B',
          repoPath: repo,
          repoName: 'app',
          status: 'open',
          files: [],
          dependsOn: ['wn_cyc_a'],
        },
      ],
      recentClosed: [],
    };

    const astFootprintImpl = (_repoPath, files) => {
      if (files.includes('src/auth.mjs')) {
        return {
          available: true,
          directFiles: ['src/auth.mjs'],
          upstreamCallerFiles: ['src/session.mjs'],
          downstreamCalleeFiles: [],
          affectedRoutes: [],
          intentFeatures: [],
          callers: 1,
          summary: '1 file · 1 caller',
        };
      }
      if (files.includes('src/session.mjs')) {
        return {
          available: true,
          directFiles: ['src/session.mjs'],
          upstreamCallerFiles: [],
          downstreamCalleeFiles: ['src/auth.mjs'],
          affectedRoutes: [],
          intentFeatures: [],
          callers: 0,
          summary: '1 file · 0 external callers',
        };
      }
      return {
        available: true,
        directFiles: files,
        upstreamCallerFiles: [],
        downstreamCalleeFiles: [],
        affectedRoutes: [],
        intentFeatures: [],
        callers: 0,
        summary: `${files.length} file · 0 external callers`,
      };
    };

    const schedule = buildDagSchedule({
      state: { proposals: [pAuth, pSession, pBilling, pSearchAfterBilling] },
      config: { maxConcurrentBuilds: 2, executor: { mode: 'hybrid' } },
      monitor: { streams: [] },
      workGraph,
      astFootprintImpl,
    });

    assert.equal(schedule.waves.length >= 2, true);
    const wave1Ids = schedule.waves[0].items.map((i) => i.proposalId);
    // Wave 1 should pack prop_auth AND prop_billing (disjoint), while deferring prop_session (AST overlap) & prop_after_billing (dependsOn)
    assert.deepEqual(wave1Ids, ['prop_auth', 'prop_billing']);
    const billingItem = schedule.waves[0].items.find((i) => i.proposalId === 'prop_billing');
    assert.equal(billingItem.unblocksCount, 1);
    assert.equal(billingItem.executorRoute.target, 'fleet');

    const wave2Ids = schedule.waves[1].items.map((i) => i.proposalId);
    assert.equal(wave2Ids.includes('prop_session'), true);
    assert.equal(wave2Ids.includes('prop_after_billing'), true);

    const sessionItem = schedule.waves[1].items.find((i) => i.proposalId === 'prop_session');
    assert.match(sessionItem.waitReasons.join(' '), /AST caller\/callee overlap/i);
    const afterBillingItem = schedule.waves[1].items.find((i) => i.proposalId === 'prop_after_billing');
    assert.match(afterBillingItem.waitReasons.join(' '), /prerequisite/i);

    const blockedIds = schedule.blocked.map((b) => b.workNodeId);
    assert.equal(blockedIds.includes('wn_cyc_a'), true);
    assert.equal(blockedIds.includes('wn_cyc_b'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildDagSchedule defers items colliding with active human chats out of Wave 1, except idle origin handoff chats', () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(path.join(tmp, 'app'));
    const pBlockedByHuman = makeProposal({
      id: 'prop_auth_edit',
      title: 'Update auth flow',
      repoPath: repo,
      files: ['src/auth.mjs'],
    });
    const pOwnHandoff = makeProposal({
      id: 'prop_own_handoff',
      title: 'Finish billing handoff',
      repoPath: repo,
      files: ['src/billing.mjs'],
      sourceKind: 'human_handoff',
      handoffContext: { fromConversationId: 'conv-handoff-1' },
    });

    const monitor = {
      streams: [
        {
          id: 'session:conv-live-1',
          kind: 'human_chat',
          initiator: 'human',
          status: 'active',
          phase: 'tool_running',
          title: 'Human editing auth',
          repoPath: repo,
          conversationId: 'conv-live-1',
          activeFiles: ['src/auth.mjs'],
        },
        {
          id: 'session:conv-handoff-1',
          kind: 'human_chat',
          initiator: 'human',
          status: 'active',
          phase: 'idle',
          title: 'Idle handoff origin chat',
          repoPath: repo,
          conversationId: 'conv-handoff-1',
          activeFiles: ['src/billing.mjs'],
        },
      ],
    };

    const schedule = buildDagSchedule({
      state: { proposals: [pBlockedByHuman, pOwnHandoff] },
      config: { maxConcurrentBuilds: 2 },
      monitor,
      workGraph: { nodes: [], recentClosed: [] },
      astFootprintImpl: () => null,
    });

    const wave1 = schedule.waves.find((w) => w.index === 1);
    assert.ok(wave1);
    assert.deepEqual(
      wave1.items.map((i) => i.proposalId),
      ['prop_own_handoff'],
      'Origin idle handoff chat should not block its own handed-off proposal',
    );
    const wave2 = schedule.waves.find((w) => w.index === 2);
    assert.ok(wave2);
    assert.deepEqual(
      wave2.items.map((i) => i.proposalId),
      ['prop_auth_edit'],
    );
    assert.match(wave2.items[0].waitReasons.join(' '), /Human chat "Human editing auth"/);
    assert.equal(schedule.summary.deferredByLiveStreamCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveEffectiveExecutorRoute & setProposalExecutorPreference override hybrid/local routing cleanly', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(path.join(tmp, 'app'));
    const statePath = path.join(tmp, 'state.json');
    const userConfigPath = path.join(tmp, 'config.json');
    writeTestConfig(userConfigPath, [repo], { executor: { mode: 'hybrid' } });

    const pJs = makeProposal({
      id: 'prop_js',
      title: 'JS refactor',
      repoPath: repo,
      files: ['src/billing.mjs'],
      status: 'proposed',
    });
    const pGodot = makeProposal({
      id: 'prop_godot',
      title: 'Godot shader tweak',
      repoPath: repo,
      files: ['shaders/water.gdshader'],
      status: 'proposed',
    });
    writeState({ proposals: [pJs, pGodot] }, statePath);

    assert.equal(resolveEffectiveExecutorRoute(pJs, { executor: { mode: 'hybrid' } }).target, 'fleet');
    assert.equal(resolveEffectiveExecutorRoute(pGodot, { executor: { mode: 'hybrid' } }).target, 'local');

    // Pin JS proposal to local
    const pinRes = await setProposalExecutorPreference('prop_js', 'local', {
      statePath,
      userConfigPath,
    });
    assert.equal(pinRes.ok, true);
    assert.equal(pinRes.executorPreference, 'local');
    assert.equal(
      resolveEffectiveExecutorRoute(pinRes.proposal, { executor: { mode: 'hybrid' } }).target,
      'local',
    );

    // Invalid preference rejected
    const badRes = await setProposalExecutorPreference('prop_js', 'jupiter', {
      statePath,
      userConfigPath,
    });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, 'INVALID_EXECUTOR_PREFERENCE');

    // Launching prop_js under global hybrid mode honors local pin (never calls fleet)
    const launchRes = await launchSpeculativeBuild('prop_js', {
      statePath,
      userConfigPath,
      dispatchConversation: false,
      fleetExecImpl: () => {
        throw new Error('Should NOT dispatch to fleet when pinned to local');
      },
    });
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.executor, 'local');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('drainBuildQueue performs collision-aware work-stealing and persists/clears queue.deferredReason', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(path.join(tmp, 'app'));
    const statePath = path.join(tmp, 'state.json');
    const userConfigPath = path.join(tmp, 'config.json');
    writeTestConfig(userConfigPath, [repo], { maxConcurrentBuilds: 2 });

    const pRunning = makeProposal({
      id: 'prop_running',
      title: 'Active auth build',
      repoPath: repo,
      files: ['src/auth.mjs'],
      status: 'building',
      build: { repoRoot: repo, branch: 'spec/active-auth', worktreePath: path.join(tmp, 'fake-wt') },
    });
    const pCollide = makeProposal({
      id: 'prop_collide',
      title: 'Queued auth tweak (collides)',
      repoPath: repo,
      files: ['src/auth.mjs'],
      status: 'queued',
      queue: { priority: 'manual', order: 1 },
    });
    const pClean = makeProposal({
      id: 'prop_clean',
      title: 'Queued billing tweak (disjoint)',
      repoPath: repo,
      files: ['src/billing.mjs'],
      status: 'queued',
      queue: { priority: 'manual', order: 2 },
    });
    writeState({ proposals: [pRunning, pCollide, pClean] }, statePath);

    // Pure selector verification
    const sel = selectNextWorkStealingQueueItem({
      orderedQueue: [pCollide, pClean],
      state: { proposals: [pRunning, pCollide, pClean] },
      astFootprintImpl: () => null,
    });
    assert.equal(sel.selected?.id, 'prop_clean');
    assert.equal(sel.workStolen, true);
    assert.equal(sel.deferred.length, 1);
    assert.equal(sel.deferred[0].proposalId, 'prop_collide');

    // End-to-end drainBuildQueue: skips prop_collide, steals & launches prop_clean!
    const drain1 = await drainBuildQueue({
      statePath,
      userConfigPath,
      dispatchConversation: false,
      astFootprintImpl: () => null,
    });
    assert.equal(drain1.ok, true);
    assert.equal(drain1.launchedCount, 1);
    assert.equal(drain1.launched[0].proposal.id, 'prop_clean');
    assert.equal(drain1.launched[0].workStolen, true);

    const afterDrain1 = readState(statePath);
    const deferredItem = afterDrain1.proposals.find((p) => p.id === 'prop_collide');
    assert.equal(deferredItem.status, 'queued');
    assert.match(deferredItem.queue.deferredReason || '', /Active auth build/);

    // Now simulate prop_running finishing (status='adopted'), freeing a slot and clearing overlap!
    const freedProposals = afterDrain1.proposals.map((p) =>
      p.id === 'prop_running' ? { ...p, status: 'adopted' } : p,
    );
    writeState({ ...afterDrain1, proposals: freedProposals }, statePath);

    const drain2 = await drainBuildQueue({
      statePath,
      userConfigPath,
      dispatchConversation: false,
      astFootprintImpl: () => null,
    });
    assert.equal(drain2.ok, true);
    assert.equal(drain2.launchedCount, 1);
    assert.equal(drain2.launched[0].proposal.id, 'prop_collide');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('launchExecutionWave & CLI schedule/executor-pin/takeover promote and launch Wave 1 conflict-free items', async () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(path.join(tmp, 'app'));
    const statePath = path.join(tmp, 'state.json');
    const userConfigPath = path.join(tmp, 'config.json');
    writeTestConfig(userConfigPath, [repo], { maxConcurrentBuilds: 2 });

    const pAuth = makeProposal({
      id: 'prop_wave_auth',
      title: 'Add auth lockout',
      repoPath: repo,
      files: ['src/auth.mjs'],
      status: 'proposed',
    });
    const pAuthConflict = makeProposal({
      id: 'prop_wave_auth2',
      title: 'Second auth edit (conflicts with wave 1)',
      repoPath: repo,
      files: ['src/auth.mjs'],
      status: 'proposed',
    });
    writeState({ proposals: [pAuth, pAuthConflict] }, statePath);

    // CLI schedule show --json
    let cliOut = '';
    const showCode = await runCli(
      ['schedule', 'show', '--json', '--state', statePath, '--config', userConfigPath],
      { stdout: (s) => { cliOut += s; }, stderr: () => {}, notify: false },
    );
    assert.equal(showCode, 0);
    const showJson = JSON.parse(cliOut);
    assert.equal(showJson.ok, true);
    assert.equal(showJson.scheduler.waves[0].items.length, 2, 'Wave 1 packs prop_wave_auth + ROADMAP billing work node');

    // Dry run launch-wave
    const dryRes = await launchExecutionWave({
      statePath,
      userConfigPath,
      dryRun: true,
      dispatchConversation: false,
      astFootprintImpl: () => null,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.planned.length, 2);
    assert.equal(readState(statePath).proposals.length, 2, 'Dry run must not mutate state');

    // Live launch-wave: launches prop_wave_auth + promotes & launches ROADMAP billing node, skipping prop_wave_auth2
    const liveRes = await launchExecutionWave({
      statePath,
      userConfigPath,
      dispatchConversation: false,
      astFootprintImpl: () => null,
    });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.launchedCount, 2);
    const launchedIds = liveRes.launched.map((l) => l.proposalId);
    assert.equal(launchedIds.includes('prop_wave_auth'), true);
    assert.equal(launchedIds.includes('prop_wave_auth2'), false);

    // CLI executor-pin on remaining proposed item
    let pinOut = '';
    const pinCode = await runCli(
      ['executor-pin', 'prop_wave_auth2', 'fleet', '--json', '--state', statePath, '--config', userConfigPath],
      { stdout: (s) => { pinOut += s; }, stderr: () => {}, notify: false },
    );
    assert.equal(pinCode, 0);
    assert.equal(JSON.parse(pinOut).executorPreference, 'fleet');

    // CLI takeover brief on launched build
    let takeOut = '';
    const takeCode = await runCli(
      ['takeover', 'prop_wave_auth', '--json', '--state', statePath, '--config', userConfigPath],
      { stdout: (s) => { takeOut += s; }, stderr: () => {}, notify: false },
    );
    assert.equal(takeCode, 0);
    const takeJson = JSON.parse(takeOut);
    assert.equal(takeJson.ok, true);
    assert.match(takeJson.takeoverBrief.prompt, /Taking over speculative build/);
    assert.ok(takeJson.worktreePath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Live HTTP server exposes /api/scheduler, /launch-wave, /executor, rich handoff/takeover, and preserves ETag 304 + CSRF', async () => {
  const tmp = makeTempDir();
  const repo = initGitRepo(path.join(tmp, 'app'));
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  writeTestConfig(userConfigPath, [repo], { maxConcurrentBuilds: 2 });

  // Dirty one file in repo to verify read-only handoff context snapshot
  fs.writeFileSync(path.join(repo, 'src', 'search.mjs'), 'export function find(q) { return [q]; }\n', 'utf8');

  const p1 = makeProposal({
    id: 'prop_srv_1',
    title: 'Server scheduler slice 1',
    repoPath: repo,
    files: ['src/auth.mjs'],
    status: 'proposed',
  });
  writeState({ proposals: [p1] }, statePath);

  let createConvPayload = null;
  const mockFetch = async (url, init) => {
    if (String(url).includes('CreateConversation')) {
      createConvPayload = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ conversation: { id: 'conv_takeover_99' } }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath,
    port: 0,
    ambient: false,
    buildPoll: false,
    reconcileOnStartup: false,
    dispatchConversation: false,
    fetchImpl: mockFetch,
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999',
      ANTIGRAVITY_CSRF_TOKEN: 'ls-test-csrf',
      ANTIGRAVITY_PROJECT_ID: 'proj_test_1',
    },
    astFootprintImpl: () => null,
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Fetch HTML to get CSRF token
    const htmlRes = await fetch(`${baseUrl}/`);
    const html = await htmlRes.text();
    const csrfMatch = html.match(/name="speculative-csrf"\s+content="([^"]+)"/);
    assert.ok(csrfMatch, 'CSRF meta token must be present');
    const csrf = csrfMatch[1];

    // 2. GET /api/state includes `scheduler` AND preserves 304 Not Modified via ETag!
    const st1 = await fetch(`${baseUrl}/api/state`);
    assert.equal(st1.status, 200);
    const etag = st1.headers.get('etag');
    assert.ok(etag);
    const view1 = await st1.json();
    assert.ok(view1.scheduler);
    assert.equal(Array.isArray(view1.scheduler.waves), true);

    const st2 = await fetch(`${baseUrl}/api/state`, { headers: { 'If-None-Match': etag } });
    assert.equal(st2.status, 304, 'ETag must stay stable with view.scheduler.updatedAt nulled');

    // 3. GET /api/scheduler
    const schedRes = await fetch(`${baseUrl}/api/scheduler`);
    assert.equal(schedRes.status, 200);
    const schedJson = await schedRes.json();
    assert.equal(schedJson.ok, true);
    assert.equal(schedJson.scheduler.waves[0].items.length >= 1, true);

    // 4. CSRF protection on POST /api/scheduler/launch-wave & /api/proposals/:id/executor
    const noCsrfWave = await fetch(`${baseUrl}/api/scheduler/launch-wave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(noCsrfWave.status, 403);

    const pinRes = await fetch(`${baseUrl}/api/proposals/prop_srv_1/executor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({ preference: 'local' }),
    });
    assert.equal(pinRes.status, 200);
    const pinJson = await pinRes.json();
    assert.equal(pinJson.executorPreference, 'local');

    // 5. Rich /api/monitor/handoff captures dirty file `src/search.mjs` without modifying repo
    const handoffRes = await fetch(`${baseUrl}/api/monitor/handoff`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({
        conversationId: 'conv_human_1',
        repoPath: repo,
        title: 'Finish search query helper',
        executorPreference: 'fleet',
        notes: 'Keep query case-insensitive',
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffJson = await handoffRes.json();
    assert.equal(handoffJson.ok, true);
    assert.equal(handoffJson.proposal.executorPreference, 'fleet');
    assert.equal(handoffJson.handoffContext.dirtyFiles.includes('src/search.mjs'), true);
    assert.match(handoffJson.handoffContext.diffStat, /search\.mjs/);
    // Verify buildSpeculativePrompt injects handoffContext
    const builtPrompt = buildSpeculativePrompt(
      handoffJson.proposal,
      { worktreePath: '/tmp/wt', branch: 'spec/test', baseBranch: 'main' },
      { ambientContext: { projectLaws: false } },
    );
    assert.match(builtPrompt, /Live handoff context/);
    assert.match(builtPrompt, /src\/search\.mjs/);

    // 6. Launch wave via HTTP
    const waveRes = await fetch(`${baseUrl}/api/scheduler/launch-wave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({ maxItems: 1, includeWorkNodes: false }),
    });
    assert.equal(waveRes.status, 200);
    const waveJson = await waveRes.json();
    assert.equal(waveJson.ok, true);
    assert.equal(waveJson.launchedCount, 1);
    const launchedId = waveJson.launched[0].proposalId;

    // 7. Rich /api/monitor/takeover sends takeoverBrief to CreateConversation and marks handoffState
    const takeRes = await fetch(`${baseUrl}/api/monitor/takeover`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrf },
      body: JSON.stringify({ proposalId: launchedId }),
    });
    assert.equal(takeRes.status, 200);
    const takeJson = await takeRes.json();
    assert.equal(takeJson.ok, true);
    assert.equal(takeJson.mode, 'created_chat');
    assert.equal(takeJson.conversationId, 'conv_takeover_99');
    assert.ok(createConvPayload);
    assert.equal(createConvPayload.projectId, 'proj_test_1');
    assert.match(createConvPayload.prompt[0].text, /Taking over speculative build/);

    const finalState = readState(statePath);
    const takenProp = finalState.proposals.find((p) => p.id === launchedId);
    assert.equal(takenProp.handoffState?.status, 'taken_over');
    assert.equal(takenProp.handoffState?.conversationId, 'conv_takeover_99');

    // Pure snapshot helper sanity
    const snap = buildHandoffContextSnapshot({ repoPath: repo, notes: 'quick note' });
    assert.equal(snap.dirtyFiles.includes('src/search.mjs'), true);
    const brief = buildTakeoverBrief({ proposal: takenProp });
    assert.match(brief.prompt, /Worktree:/);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('UI Phase 3 static invariants: valid JS, postJson only, zero innerHTML, no interactive controls in summary', () => {
  const html = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Inline <script> block must exist');
  const script = scriptMatch[1];

  // Must parse cleanly
  assert.doesNotThrow(() => new Function(script));
  assert.equal(/\binnerHTML\b/.test(script), false, 'Must never use innerHTML');
  assert.equal(/\bapiPost\s*\(/.test(script), false, 'Must use postJson, never undefined apiPost');
  assert.match(script, /postJson\('\/api\/scheduler\/launch-wave'/);
  assert.match(script, /\/executor`/);
  assert.match(html, /id="dag-waves-section"/);
  assert.match(html, /id="btn-wg-launch-wave"/);
  assert.equal(
    /<summary[^>]*id="dag-waves-summary"[^>]*>(?:(?!<\/summary>)[\s\S])*?<button\b/i.test(html),
    false,
    'Never nest interactive <button> inside <summary>',
  );
});

test('Regression: directory-contains-file overlap serializes waves with clear path labels, and full slots / token cap explain unavailability', () => {
  const tmp = makeTempDir();
  try {
    const repo = initGitRepo(path.join(tmp, 'sim'));
    const pDir = makeProposal({
      id: 'prop_dir',
      title: 'Shadow-Canary Replay Gate',
      repoPath: repo,
      files: ['crates/sim-core/src'],
    });
    const pNested = makeProposal({
      id: 'prop_nested',
      title: 'Youth Arm-Care Governor',
      repoPath: repo,
      files: ['crates/sim-core/src/modes/spiral_forge.rs'],
    });
    const pRunning = makeProposal({
      id: 'prop_running_full',
      title: 'Already running build',
      repoPath: repo,
      files: ['src/other.mjs'],
      status: 'building',
      build: { repoRoot: repo, branch: 'spec/running' },
    });

    // First verify directory-contains-file overlap serializes even when 2 parallel slots are available
    const schedOverlap = buildDagSchedule({
      state: { proposals: [pDir, pNested] },
      config: { budget: { maxConcurrentBuilds: 2 } },
      monitor: { streams: [] },
      workGraph: { nodes: [], recentClosed: [] },
      astFootprintImpl: () => null,
    });
    assert.equal(schedOverlap.waves.length, 2);
    assert.deepEqual(
      schedOverlap.waves[0].items.map((i) => i.proposalId),
      ['prop_dir'],
      'Directory target and nested file target must serialize into separate waves',
    );
    assert.deepEqual(
      schedOverlap.waves[1].items.map((i) => i.proposalId),
      ['prop_nested'],
    );
    assert.match(
      schedOverlap.waves[1].items[0].waitReasons.join(' '),
      /Directory\/file overlap on modes\/spiral_forge\.rs/,
    );

    // Next verify full slots (1/1 running) reports truthful Wave 1 label & availabilityReason
    const sched = buildDagSchedule({
      state: { proposals: [pRunning, pDir, pNested] },
      config: { budget: { maxConcurrentBuilds: 1 } },
      monitor: { streams: [] },
      workGraph: { nodes: [], recentClosed: [] },
      astFootprintImpl: () => null,
    });
    assert.equal(sched.waves[0].runnableNow, false, 'Wave 1 is not runnableNow when 1/1 slots are busy');
    assert.equal(sched.canLaunchWaveNow, false);
    assert.doesNotMatch(sched.waves[0].label, /Safe to run now/);
    assert.match(sched.availabilityReason, /build slot.*currently running/i);

    // Also verify trailing-slash directory overlap reports 3 segments (not bare "src/")
    const pDirSlash1 = makeProposal({
      id: 'prop_slash_1',
      title: 'Dir slash 1',
      repoPath: repo,
      files: ['crates/sim-core/src/'],
    });
    const pDirSlash2 = makeProposal({
      id: 'prop_slash_2',
      title: 'Dir slash 2',
      repoPath: repo,
      files: ['crates/sim-core/src/'],
    });
    const schedSlash = buildDagSchedule({
      state: { proposals: [pDirSlash1, pDirSlash2] },
      config: { maxConcurrentBuilds: 2 },
      monitor: { streams: [] },
      workGraph: { nodes: [], recentClosed: [] },
      astFootprintImpl: () => null,
    });
    assert.match(schedSlash.waves[1].items[0].waitReasons.join(' '), /crates\/sim-core\/src\//);

    // Also verify dotted directory names (`apps/my.app`) still catch containment overlap
    const pDottedDir = makeProposal({
      id: 'prop_dotted_dir',
      title: 'Dotted dir',
      repoPath: repo,
      files: ['apps/my.app'],
    });
    const pDottedChild = makeProposal({
      id: 'prop_dotted_child',
      title: 'Dotted child',
      repoPath: repo,
      files: ['apps/my.app/main.ts'],
    });
    const schedDotted = buildDagSchedule({
      state: { proposals: [pDottedDir, pDottedChild] },
      config: { budget: { maxConcurrentBuilds: 2 } },
      monitor: { streams: [] },
      workGraph: { nodes: [], recentClosed: [] },
      astFootprintImpl: () => null,
    });
    assert.equal(schedDotted.waves.length, 2, 'Dotted directory path must still serialize against nested file');

    // Verify partial slot availability (1 free of 2) shows "1 of 2 can start now"
    const pPart1 = makeProposal({ id: 'prop_part_1', title: 'Part 1', repoPath: repo, files: ['src/auth.mjs'] });
    const pPart2 = makeProposal({ id: 'prop_part_2', title: 'Part 2', repoPath: repo, files: ['src/billing.mjs'] });
    const schedPartial = buildDagSchedule({
      state: { proposals: [pRunning, pPart1, pPart2] },
      config: { budget: { maxConcurrentBuilds: 2 } },
      monitor: { streams: [] },
      workGraph: { nodes: [], recentClosed: [] },
      astFootprintImpl: () => null,
    });
    assert.equal(schedPartial.waves[0].label, 'Wave 1 · 1 of 2 can start now');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
