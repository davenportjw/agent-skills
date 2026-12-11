import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateBranchPrediction } from '../scripts/decisions-client.mjs';
import { makeCandidate } from '../scripts/harvester.mjs';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import { groundIdeatorCandidates } from '../scripts/ideator.mjs';
import {
  buildViewPayload,
  loadConfig,
  readState,
  recordSessionObservation,
  saveUserConfig,
  upsertProposals,
  writeState,
} from '../scripts/ledger.mjs';
import {
  collectActiveThreads,
  discardProposal,
  drainBuildQueue,
  enqueueSpeculativeBuild,
  launchSpeculativeBuild,
  matchProposalToActiveThread,
  pollActiveBuildsAndDrain,
  runSpeculativeScan,
  setSpeculativeMode,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-active-thread-cfg-'));
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

function makeTempGitRepo(branchName = '') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-active-thread-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(repo, 'src', 'cache.mjs'), 'export const get = () => null;\n');
  fs.writeFileSync(path.join(repo, 'src', 'metrics.mjs'), 'export const count = () => 0;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  if (branchName && branchName !== 'main') {
    execFileSync('git', ['checkout', '-b', branchName], { cwd: repo, stdio: 'ignore' });
  }
  return repo;
}

function makeDecisionsFetch(pAdopt = 0.92, lane = 'auto_build', reviewTax = 0.35) {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    const payload = {
      model: 'gemini-decision-1',
      answers: {
        worth_speculating: { type: 'noul', noul: pAdopt, confidence: pAdopt },
        execution_lane: {
          type: 'choice',
          choice: lane,
          confidence: 0.9,
          probabilities: {
            auto_build: lane === 'auto_build' ? 0.9 : 0.05,
            propose_only: lane === 'propose_only' ? 0.9 : 0.08,
            skip: 0.02,
          },
        },
        review_tax: { type: 'score', score: reviewTax, confidence: 0.85 },
      },
      usage: { total_input_tokens: 90, total_output_tokens: 0 },
    };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  };
  return { fetchImpl, getCalls: () => calls };
}

test('hooks.json registers PreInvocation; PreInvocation marks thread active, bumps turnSeq, unqueues only matching auto-queued builds, filters subagents/headless, and triggers active scans', async () => {
  const hooksCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'hooks.json'), 'utf8'));
  const preInvHooks = hooksCfg['speculative-dev-hooks']?.PreInvocation || [];
  assert.ok(
    preInvHooks.some((h) => h.command === 'node ./scripts/hook-handler.mjs pre-invocation'),
    'hooks.json must wire PreInvocation to hook-handler.mjs pre-invocation',
  );

  const cfg = makeTempPaths();
  const repo = makeTempGitRepo('feat/thread-liveness');
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-preinv-brain-'));
  const txPath = path.join(brainDir, 'conv-live-11112222', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(txPath), { recursive: true });
  fs.writeFileSync(
    txPath,
    JSON.stringify({
      type: 'USER_INPUT',
      content: 'Next we should add retry jitter tests for cache.mjs',
      created_at: new Date().toISOString(),
    }) + '\n',
  );

  const { fetchImpl } = makeDecisionsFetch(0.88, 'propose_only', 0.6);
  const srv = createSpeculativeServer({
    ...cfg,
    port: 0,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    env: { GEMINI_API_KEY: 'test-key' },
    fetchImpl,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const port = srv.server.address().port;

  try {
    const t0 = new Date('2026-12-11T10:00:00.000Z');
    // Subagent and headless PreInvocation are silently ignored
    const subRes = await handleHookEvent(
      'pre-invocation',
      JSON.stringify({ conversationId: 'sub-1', parentConversationId: 'conv-live-11112222', lastUserInput: 'run' }),
      { ...cfg, notify: false, now: t0, env: { GEMINI_API_KEY: 'test-key' } },
    );
    assert.deepEqual(subRes.stdout, {});
    assert.equal(subRes.spawnedScan, false);
    assert.equal(readState(cfg.statePath).sessions.length, 0);

    const hlRes = await handleHookEvent(
      'pre-invocation',
      JSON.stringify({ conversationId: 'hl-1', lastUserInput: 'hi', headless: true }),
      { ...cfg, notify: false, now: t0, env: { GEMINI_API_KEY: 'test-key' } },
    );
    assert.deepEqual(hlRes.stdout, {});
    assert.equal(readState(cfg.statePath).sessions.length, 0);

    // Hostile/traversal conversationId is ignored and never inflates activeThreadsCount
    const junkRes = await handleHookEvent(
      'pre-invocation',
      JSON.stringify({ conversationId: '../../etc/passwd', workspacePaths: ['/etc'], lastUserInput: 'probe' }),
      { ...cfg, notify: false, allowSpawn: false, now: t0, env: {} },
    );
    assert.deepEqual(junkRes.stdout, {});
    assert.equal(readState(cfg.statePath).sessions.length, 0);
    assert.equal(buildViewPayload(readState(cfg.statePath), loadConfig(cfg), {}, { now: t0 }).activeThreadsCount, 0);

    // Turn 1 PreInvocation marks thread active, records non-default branch, notifies live daemon -> schedules scan
    const spawned = [];
    const turn1 = await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-live-11112222',
        workspacePaths: [repo],
        transcript_path: txPath,
        lastUserInput: 'Implement cache eviction logic',
      }),
      {
        ...cfg,
        port,
        now: t0,
        env: { GEMINI_API_KEY: 'test-key' },
        spawnFn: (...args) => {
          spawned.push(args);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.deepEqual(turn1.stdout, {});
    assert.equal(turn1.daemonScanScheduled, true, 'Live daemon must schedule ambient scan while conversation is active');
    assert.equal(turn1.spawnedScan, false, 'Live daemon owns scan; no duplicate CLI spawn');
    assert.equal(spawned.length, 0);

    const st1 = readState(cfg.statePath);
    const sess1 = st1.sessions.find((s) => s.conversationId === 'conv-live-11112222');
    assert.ok(sess1);
    assert.equal(sess1.status, 'active');
    assert.equal(sess1.turnSeq, 1);
    assert.equal(sess1.stoppedAt, null);
    assert.equal(sess1.branch, 'feat/thread-liveness');
    assert.ok(sess1.transcriptMtimeMs > 0);
    const view1 = buildViewPayload(st1, loadConfig(cfg), {}, { now: t0 });
    assert.equal(view1.activeThreadsCount, 1);
    assert.equal(view1.policy.threadQuietMinutes, 5);

    // Same-turn PreInvocation within 5s with identical input does NOT bump turnSeq
    const t0Plus2s = new Date(t0.getTime() + 2000);
    await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-live-11112222',
        workspacePaths: [repo],
        transcript_path: txPath,
        lastUserInput: 'Implement cache eviction logic',
      }),
      { ...cfg, notify: false, allowSpawn: false, now: t0Plus2s, env: { GEMINI_API_KEY: 'test-key' } },
    );
    assert.equal(
      readState(cfg.statePath).sessions.find((s) => s.conversationId === 'conv-live-11112222').turnSeq,
      1,
    );

    // Seed 3 queued builds: auto-matching (via 8-char prefix), manual-matching, and auto-unrelated
    const stQ = readState(cfg.statePath);
    stQ.proposals.push(
      {
        id: 'spec_auto_match',
        fingerprint: 'fp-auto-match',
        title: 'Auto-queued idea for active thread',
        repoPath: repo,
        linkedSessionIds: ['conv-liv'],
        status: 'queued',
        queue: { priority: 'auto', order: 1, queuedAt: t0.toISOString() },
        gate: { action: 'auto_build', effectivePAdopt: 0.9 },
      },
      {
        id: 'spec_manual_match',
        fingerprint: 'fp-manual-match',
        title: 'Manual-queued idea for active thread',
        repoPath: repo,
        conversationId: 'conv-live-11112222',
        status: 'queued',
        queue: { priority: 'manual', order: 0, queuedAt: t0.toISOString() },
        gate: { action: 'propose', effectivePAdopt: 0.9 },
      },
      {
        id: 'spec_auto_other',
        fingerprint: 'fp-auto-other',
        title: 'Auto-queued idea for unrelated thread',
        repoPath: repo,
        conversationId: 'conv-other-99998888',
        status: 'queued',
        queue: { priority: 'auto', order: 2, queuedAt: t0.toISOString() },
        gate: { action: 'auto_build', effectivePAdopt: 0.9 },
      },
    );
    writeState(stQ, cfg.statePath);

    // Turn 2 PreInvocation (offline fallback -> spawns scan; bumps turnSeq -> 2; holds ONLY auto-matching queue item)
    const t2 = new Date(t0.getTime() + 60_000);
    const offlineSpawned = [];
    const turn2 = await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-live-11112222',
        workspacePaths: [repo],
        lastUserInput: 'Actually switch the cache to LRU instead of FIFO',
      }),
      {
        ...cfg,
        notify: false,
        now: t2,
        env: { GEMINI_API_KEY: 'test-key' },
        spawnFn: (...args) => {
          offlineSpawned.push(args);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.deepEqual(turn2.stdout, {});
    assert.deepEqual(turn2.heldQueuedIds, ['spec_auto_match']);

    const st2 = readState(cfg.statePath);
    assert.equal(
      st2.sessions.find((s) => s.conversationId === 'conv-live-11112222').turnSeq,
      2,
    );
    const pAutoMatch = st2.proposals.find((p) => p.id === 'spec_auto_match');
    assert.equal(pAutoMatch.status, 'proposed');
    assert.equal(pAutoMatch.queue, undefined);
    assert.equal(pAutoMatch.gate.heldByActiveThread, true);
    assert.equal(pAutoMatch.gate.threadContinued, true);

    assert.equal(
      st2.proposals.find((p) => p.id === 'spec_manual_match').status,
      'queued',
      'Manual queued build must never be unqueued by PreInvocation',
    );
    assert.equal(
      st2.proposals.find((p) => p.id === 'spec_auto_other').status,
      'queued',
      'Unrelated auto-queued build must remain queued',
    );

    // Offline fallback spawns scan when outside cooldown
    const t3 = new Date(t2.getTime() + 20 * 60_000);
    const offlineRes = await handleHookEvent(
      'user-prompt-submit',
      JSON.stringify({
        conversationId: 'conv-offline-33334444',
        workspacePaths: [repo],
        prompt: 'Keep going on offline session',
      }),
      {
        ...cfg,
        notify: false,
        now: t3,
        env: { GEMINI_API_KEY: 'test-key' },
        spawnFn: (...args) => {
          offlineSpawned.push(args);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(offlineRes.spawnedScan, true, 'Offline active hook must spawn detached CLI scan when eligible');
    assert.ok(offlineSpawned.length >= 1);
  } finally {
    await srv.close();
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Stop hook respects fullyIdle & terminationReason, and pollBrainActivity scans actively-writing transcripts immediately with default ambientSettleMs=0', async () => {
  const cfg = makeTempPaths();
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-stop-settle-brain-'));

  const { fetchImpl, getCalls } = makeDecisionsFetch(0.86, 'propose_only', 0.7);
  // Deliberately omit ambientSettleMs to verify default is 0 (no 15s silence wait)
  const srv = createSpeculativeServer({
    ...cfg,
    port: 0,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    env: { GEMINI_API_KEY: 'test-key' },
    fetchImpl,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    const t0 = new Date();
    // 1. Stop with fullyIdle: false keeps session active
    const stopMid = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-stop-11112222',
        workspacePaths: [repo],
        lastUserInput: 'Refactor parser',
        fullyIdle: false,
      }),
      { ...cfg, notify: false, allowSpawn: false, now: t0, env: {} },
    );
    assert.deepEqual(stopMid.stdout, { decision: 'allow' });
    let sess = readState(cfg.statePath).sessions.find((s) => s.conversationId === 'conv-stop-11112222');
    assert.equal(sess.status, 'active');
    assert.equal(sess.stoppedAt, null);

    // 1b. String "false" for fullyIdle safely resolves as idle (only real boolean false keeps active)
    await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-stop-strfalse',
        workspacePaths: [repo],
        lastUserInput: 'Check string boolean coercion',
        fullyIdle: 'false',
      }),
      { ...cfg, notify: false, allowSpawn: false, now: t0, env: {} },
    );
    const strFalseSess = readState(cfg.statePath).sessions.find((s) => s.conversationId === 'conv-stop-strfalse');
    assert.equal(strFalseSess.status, 'idle');

    // 2. Stop with fullyIdle: false + abnormal terminationReason (USER_CANCELED) transitions to idle
    const stopCanceled = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-stop-11112222',
        workspacePaths: [repo],
        lastUserInput: 'Refactor parser',
        fullyIdle: false,
        terminationReason: 'USER_CANCELED',
      }),
      { ...cfg, notify: false, allowSpawn: false, now: new Date(t0.getTime() + 1000), env: {} },
    );
    assert.deepEqual(stopCanceled.stdout, { decision: 'allow' });
    sess = readState(cfg.statePath).sessions.find((s) => s.conversationId === 'conv-stop-11112222');
    assert.equal(sess.status, 'idle');
    assert.ok(sess.stoppedAt);
    assert.equal(sess.turnSeq, 1);

    // 3. Re-entering via PreInvocation transitions idle -> active and bumps turnSeq to 2
    await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-stop-11112222',
        workspacePaths: [repo],
        lastUserInput: 'Refactor parser',
      }),
      { ...cfg, notify: false, allowSpawn: false, now: new Date(t0.getTime() + 2000), env: {} },
    );
    sess = readState(cfg.statePath).sessions.find((s) => s.conversationId === 'conv-stop-11112222');
    assert.equal(sess.status, 'active');
    assert.equal(sess.turnSeq, 2);

    // 4. Normal Stop (fullyIdle: true) transitions to idle cleanly
    await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-stop-11112222',
        workspacePaths: [repo],
        lastUserInput: 'Refactor parser',
        fullyIdle: true,
      }),
      { ...cfg, notify: false, allowSpawn: false, now: new Date(t0.getTime() + 3000), env: {} },
    );
    sess = readState(cfg.statePath).sessions.find((s) => s.conversationId === 'conv-stop-11112222');
    assert.equal(sess.status, 'idle');

    // 5. pollBrainActivity picks up a brand-new actively-writing transcript immediately (0ms silence)
    saveUserConfig({ harvester: { scanCooldownMinutes: 0 } }, cfg.userConfigPath);
    srv.pollBrainActivity(); // initialize baseline with empty brainDir
    const txActive = path.join(brainDir, 'conv-writing-now', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txActive), { recursive: true });
    fs.writeFileSync(
      txActive,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Next we should add streaming backpressure tests for the socket handler.',
        created_at: new Date().toISOString(),
      }) + '\n',
    );
    // Do NOT backdate mtime: file was literally just written right now
    srv.pollBrainActivity();

    let view = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      view = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (view.activeProposals.length >= 1 && !view.ambient?.scanning) break;
    }
    assert.ok(getCalls() >= 1, 'Expected immediate ambient scan while transcript is actively writing');
    assert.equal(view.activeProposals.length, 1);
    assert.match(view.activeProposals[0].title, /streaming backpressure tests/i);
  } finally {
    await srv.close();
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('groundIdeatorCandidates preserves full conversationId and linkedConversationIds while keeping 8-char linkedSessionIds', () => {
  const snapshot = {
    sessions: [
      {
        conversationId: 'aaaa1111-0000-0000-0000-000000000001',
        shortId: 'aaaa1111',
        repoPath: '/tmp/repo-alpha',
        repoName: 'repo-alpha',
        files: ['src/cache.mjs'],
      },
      {
        conversationId: 'bbbb2222-0000-0000-0000-000000000002',
        shortId: 'bbbb2222',
        repoPath: '/tmp/repo-alpha',
        repoName: 'repo-alpha',
        files: ['src/metrics.mjs'],
      },
    ],
    repos: [
      {
        repoPath: '/tmp/repo-alpha',
        repoName: 'repo-alpha',
        currentBranch: 'feat/cache-layer',
        activeBranches: [{ name: 'feat/cache-layer' }],
        worktrees: [],
        branchDiffs: [],
      },
    ],
  };

  const grounded = groundIdeatorCandidates(
    [
      {
        title: 'Add cache eviction instrumentation for telemetry exports',
        repoName: 'repo-alpha',
        angle: 'cross_session_pattern',
        impactSummary: 'Connects cache eviction counters with telemetry export checks.',
        technicalNotes: 'Update src/cache.mjs and add a unit test.',
        files: ['src/cache.mjs'],
        linkedSessionIds: ['aaaa1111', 'bbbb2222'],
        branchContext: 'feat/cache-layer',
      },
    ],
    snapshot,
  );

  assert.equal(grounded.length, 1);
  assert.equal(grounded[0].conversationId, 'aaaa1111-0000-0000-0000-000000000001');
  assert.deepEqual(grounded[0].linkedSessionIds, ['aaaa1111', 'bbbb2222']);
  assert.deepEqual(grounded[0].linkedConversationIds, [
    'aaaa1111-0000-0000-0000-000000000001',
    'bbbb2222-0000-0000-0000-000000000002',
  ]);
});

test('auto-budget holds proposals linked to active thread (session, prefix, branch, non-meta files) while auto-building unrelated ideas', async () => {
  const cfg = makeTempPaths();
  const repoA = makeTempGitRepo('feat/cache-layer');
  const repoB = makeTempGitRepo();
  const { fetchImpl } = makeDecisionsFetch(0.93, 'auto_build', 0.3);

  try {
    setSpeculativeMode('auto-budget', cfg);
    saveUserConfig(
      { budget: { dailySpeculativeBuilds: 8, maxConcurrentBuilds: 4, dailyDecisionCalls: 50 } },
      cfg.userConfigPath,
    );

    const now = new Date('2026-12-11T12:00:00.000Z');
    // Record an active thread on repoA feat/cache-layer touching src/cache.mjs and README.md
    let st = readState(cfg.statePath, now);
    st = recordSessionObservation(
      st,
      {
        conversationId: 'conv-alpha-11112222',
        workspaceRoot: repoA,
        lastUserInput: 'Working on cache eviction',
        status: 'active',
        branch: 'feat/cache-layer',
      },
      now,
    );
    st.sessions[0].files = ['src/cache.mjs', 'README.md'];
    writeState(st, cfg.statePath);

    // Direct policy gate unit assertion
    const gateHold = evaluateBranchPrediction(
      { pAdopt: 0.93, lane: 'auto_build', reviewTax: 0.3 },
      {
        mode: 'auto-budget',
        budgetRemaining: { builds: 5, tokens: 100_000 },
        activeThreadHold: {
          blocked: true,
          threadContinued: false,
          matchType: 'session',
          threadIds: ['conv-alpha-11112222'],
          reason: 'Held: conversation thread conv-alp is currently active.',
        },
      },
    );
    assert.equal(gateHold.action, 'propose');
    assert.equal(gateHold.autoEligible, true);
    assert.equal(gateHold.heldByActiveThread, true);
    assert.equal(gateHold.threadContinued, false);
    assert.deepEqual(gateHold.heldThreadIds, ['conv-alpha-11112222']);
    assert.equal(gateHold.heldMatchType, 'session');

    const cSessionFull = makeCandidate({
      title: 'Add TTL cleanup helper for active full session',
      repoPath: repoA,
      conversationId: 'conv-alpha-11112222',
      files: ['src/metrics.mjs'],
      evidence: 'Full session link',
    });
    const cSessionPrefix = makeCandidate({
      title: 'Add LRU boundary test for active prefix session',
      repoPath: repoA,
      linkedSessionIds: ['conv-alp'],
      files: ['src/metrics.mjs'],
      evidence: '8-char prefix link',
    });
    const cBranch = makeCandidate({
      title: 'Add cache benchmark on same feature branch',
      repoPath: repoA,
      branchContext: 'feat/cache-layer',
      files: ['src/metrics.mjs'],
      evidence: 'Feature branch link',
    });
    const cFileOverlap = makeCandidate({
      title: 'Add null guard in shared cache module',
      repoPath: repoA,
      branchContext: 'main',
      files: ['src/cache.mjs'],
      evidence: 'Concrete file overlap',
    });
    const cMetaOnly = makeCandidate({
      title: 'Add repo-root README badge for unrelated task',
      repoPath: repoA,
      branchContext: 'main',
      files: ['README.md'],
      evidence: 'Meta-only file should NOT block',
    });
    const cUnrelatedRepo = makeCandidate({
      title: 'Add metrics exporter test in unrelated repoB',
      repoPath: repoB,
      branchContext: 'main',
      files: ['src/metrics.mjs'],
      evidence: 'Different repo',
    });

    const scanRes = await runSpeculativeScan({
      ...cfg,
      candidates: [cSessionFull, cSessionPrefix, cBranch, cFileOverlap, cMetaOnly, cUnrelatedRepo],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl,
      dispatchConversation: false,
      now,
    });

    assert.equal(scanRes.autoBuiltCount, 2, 'Only unrelated proposals (meta-only + repoB) should auto-build');
    const byTitle = (re) => scanRes.state.proposals.find((p) => re.test(p.title));

    for (const [re, expectedType] of [
      [/active full session/i, 'session'],
      [/active prefix session/i, 'session'],
      [/same feature branch/i, 'branch'],
      [/shared cache module/i, 'files'],
    ]) {
      const p = byTitle(re);
      assert.equal(p.status, 'proposed', `${p.title} must stay proposed while thread is active`);
      assert.equal(p.gate.heldByActiveThread, true);
      assert.equal(p.gate.heldMatchType, expectedType);
    }

    assert.equal(byTitle(/README badge/i).status, 'building');
    assert.equal(byTitle(/unrelated repoB/i).status, 'building');
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

test('Quiet-window settlement auto-promotes deferred ideas via pollActiveBuildsAndDrain, whereas thread continuation keeps Turn-1 ideas held across future scans', async () => {
  const cfg = makeTempPaths();
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-promote-brain-'));
  const { fetchImpl } = makeDecisionsFetch(0.93, 'auto_build', 0.3);

  try {
    setSpeculativeMode('auto-budget', cfg);
    saveUserConfig(
      {
        budget: { dailySpeculativeBuilds: 8, maxConcurrentBuilds: 4, dailyDecisionCalls: 50 },
        harvester: { threadQuietMinutes: 5 },
      },
      cfg.userConfigPath,
    );

    const t0 = new Date('2026-12-11T13:00:00.000Z');
    let st = readState(cfg.statePath, t0);
    // Thread A: will stop and settle quietly
    st = recordSessionObservation(
      st,
      { conversationId: 'conv-settle-11112222', workspaceRoot: repo, lastUserInput: 'Turn 1 A', status: 'active' },
      t0,
    );
    // Thread B: will continue with Turn 2
    st = recordSessionObservation(
      st,
      { conversationId: 'conv-cont-33334444', workspaceRoot: repo, lastUserInput: 'Turn 1 B', status: 'active' },
      t0,
    );
    writeState(st, cfg.statePath);

    const cSettle = makeCandidate({
      title: 'Add edge case test for settled thread A',
      repoPath: repo,
      conversationId: 'conv-settle-11112222',
      evidence: 'From thread A turn 1',
    });
    const cCont = makeCandidate({
      title: 'Add edge case test for continuing thread B',
      repoPath: repo,
      conversationId: 'conv-cont-33334444',
      evidence: 'From thread B turn 1',
    });

    // Scan while both threads are active -> both held with sourceThreadTurnSeq=1
    const scan1 = await runSpeculativeScan({
      ...cfg,
      candidates: [cSettle, cCont],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl,
      dispatchConversation: false,
      now: t0,
    });
    assert.equal(scan1.autoBuiltCount, 0);
    const pSettle1 = scan1.state.proposals.find((p) => /thread A/i.test(p.title));
    const pCont1 = scan1.state.proposals.find((p) => /thread B/i.test(p.title));
    assert.equal(pSettle1.sourceThreadTurnSeq, 1);
    assert.equal(pCont1.sourceThreadTurnSeq, 1);
    assert.equal(pSettle1.gate.heldByActiveThread, true);
    assert.equal(pSettle1.gate.threadContinued, false);

    // At t0 + 1m: Thread A stops (idle, turnSeq still 1); Thread B continues to Turn 2 then stops
    const tStop = new Date(t0.getTime() + 60_000);
    await handleHookEvent(
      'stop',
      JSON.stringify({ conversationId: 'conv-settle-11112222', workspacePaths: [repo], lastUserInput: 'Turn 1 A', fullyIdle: true }),
      { ...cfg, notify: false, allowSpawn: false, now: tStop, env: {} },
    );
    await handleHookEvent(
      'pre-invocation',
      JSON.stringify({ conversationId: 'conv-cont-33334444', workspacePaths: [repo], lastUserInput: 'Turn 2 B keeps going' }),
      { ...cfg, notify: false, allowSpawn: false, now: tStop, env: {} },
    );
    await handleHookEvent(
      'stop',
      JSON.stringify({ conversationId: 'conv-cont-33334444', workspacePaths: [repo], lastUserInput: 'Turn 2 B keeps going', fullyIdle: true }),
      { ...cfg, notify: false, allowSpawn: false, now: new Date(tStop.getTime() + 1000), env: {} },
    );

    // At tStop + 2m (< 5m quiet window): pollActiveBuildsAndDrain must NOT promote Thread A yet,
    // and marks Thread B as threadContinued=true!
    const pollTooEarly = await pollActiveBuildsAndDrain({
      ...cfg,
      dispatchConversation: false,
      now: new Date(tStop.getTime() + 2 * 60_000),
    });
    assert.equal(pollTooEarly.promoted.length, 0);
    assert.equal(
      pollTooEarly.state.proposals.find((p) => p.id === pSettle1.id).status,
      'proposed',
      'Thread A still inside 5m quiet window',
    );
    assert.equal(
      pollTooEarly.state.proposals.find((p) => p.id === pCont1.id).gate.threadContinued,
      true,
      'Thread B continued to turnSeq=2 and must be flagged threadContinued=true',
    );

    // At tStop + 6m (>= 5m quiet window): Thread A auto-promotes & launches; Thread B stays held!
    const tQuiet = new Date(tStop.getTime() + 6 * 60_000);
    const pollSettled = await pollActiveBuildsAndDrain({
      ...cfg,
      dispatchConversation: false,
      now: tQuiet,
    });
    assert.equal(pollSettled.promoted.length, 1);
    assert.equal(pollSettled.promoted[0].proposal.id, pSettle1.id);
    assert.equal(pollSettled.state.proposals.find((p) => p.id === pSettle1.id).status, 'building');
    assert.equal(
      pollSettled.state.proposals.find((p) => p.id === pCont1.id).status,
      'proposed',
      'Turn-1 idea from continuing thread B must NOT auto-build even after quiet time',
    );

    // Subsequent ambient scan (reuseExistingScores: true) re-harvesting the same Turn-1 idea MUST
    // preserve sourceThreadTurnSeq=1 and sticky threadContinued=true and NEVER pre-build pCont1,
    // while a brand-new Turn-2 idea (different fingerprint) CAN auto-build once Turn 2 is quiet!
    const cContTurn1Reharvested = makeCandidate({
      title: 'Add edge case test for continuing thread B',
      repoPath: repo,
      conversationId: 'conv-cont-33334444',
      evidence: 'Re-harvested Turn-1 line on later ambient scan',
    });
    const cContTurn2BrandNew = makeCandidate({
      title: 'Add telemetry histogram export for Turn 2 follow-up',
      repoPath: repo,
      conversationId: 'conv-cont-33334444',
      evidence: 'Brand new follow-up from Turn 2 after settling',
    });
    const scanAmbient = await runSpeculativeScan({
      ...cfg,
      candidates: [cContTurn1Reharvested, cContTurn2BrandNew],
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl,
      dispatchConversation: false,
      now: new Date(tQuiet.getTime() + 60_000),
    });
    assert.equal(scanAmbient.autoBuiltCount, 1, 'Only brand-new Turn-2 idea should auto-build; Turn-1 idea stays held');
    const pContAfterAmbient = scanAmbient.state.proposals.find((p) => p.id === pCont1.id);
    assert.equal(pContAfterAmbient.status, 'proposed');
    assert.equal(pContAfterAmbient.sourceThreadTurnSeq, 1, 'Earliest turn cursor must be preserved');
    assert.equal(pContAfterAmbient.gate.heldByActiveThread, true);
    assert.equal(pContAfterAmbient.gate.threadContinued, true);
    assert.equal(
      scanAmbient.state.proposals.find((p) => /Turn 2 follow-up/i.test(p.title)).status,
      'building',
    );

    // Even a manual rescan (reuseExistingScores: false) keeps Turn-1 continued idea demoted to manual approval
    const scanManualRescore = await runSpeculativeScan({
      ...cfg,
      candidates: [cContTurn1Reharvested],
      reuseExistingScores: false,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl,
      dispatchConversation: false,
      now: new Date(tQuiet.getTime() + 120_000),
    });
    assert.equal(scanManualRescore.autoBuiltCount, 0);
    assert.equal(scanManualRescore.state.proposals.find((p) => p.id === pCont1.id).status, 'proposed');
    assert.equal(scanManualRescore.state.proposals.find((p) => p.id === pCont1.id).gate.threadContinued, true);

    // Manual "Build branch" click STILL works anytime on a threadContinued proposal
    const manualBuildCont = await launchSpeculativeBuild(pCont1.id, {
      ...cfg,
      dispatchConversation: false,
      now: new Date(tQuiet.getTime() + 180_000),
    });
    assert.equal(manualBuildCont.ok, true);
    assert.equal(manualBuildCont.proposal.status, 'building');

    // Case D (Flow 7): idea raised on Turn 1, scan cooldown suppresses scanning until AFTER Turn 2
    // has already been written to transcript.jsonl -> harvester flags sourceTurnSuperseded=true so
    // it is IMMEDIATELY marked threadContinued=true and NEVER auto-builds after Turn 2 settles!
    const txDelayed = path.join(
      brainDir,
      'conv-delayed-77778888',
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(txDelayed), { recursive: true });
    const tDelayed1 = new Date(tQuiet.getTime() + 200_000);
    const tDelayed2 = new Date(tQuiet.getTime() + 205_000);
    fs.writeFileSync(
      txDelayed,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Next we should add retry jitter tests for the socket reconnect logic.',
          created_at: tDelayed1.toISOString(),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Got it, noted.',
          created_at: new Date(tDelayed1.getTime() + 1000).toISOString(),
        }),
        JSON.stringify({
          type: 'USER_INPUT',
          content: "Great, I'm going to write those retry jitter tests myself right now.",
          created_at: tDelayed2.toISOString(),
        }),
      ].join('\n') + '\n',
    );
    await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-delayed-77778888',
        workspacePaths: [repo],
        transcript_path: txDelayed,
        lastUserInput: 'Next we should add retry jitter tests for the socket reconnect logic.',
      }),
      { ...cfg, notify: false, allowSpawn: false, now: tDelayed1, env: {} },
    );
    await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-delayed-77778888',
        workspacePaths: [repo],
        transcript_path: txDelayed,
        lastUserInput: "Great, I'm going to write those retry jitter tests myself right now.",
      }),
      { ...cfg, notify: false, allowSpawn: false, now: tDelayed2, env: {} },
    );
    // First harvest runs ONLY after Turn 2 is already in the transcript
    const scanDelayed = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      ideator: false,
      backlog: false,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl,
      dispatchConversation: false,
      now: new Date(tDelayed2.getTime() + 1000),
    });
    const pDelayed = scanDelayed.state.proposals.find((p) => /retry jitter tests/i.test(p.title));
    assert.ok(pDelayed, 'Expected delayed Turn-1 candidate to be harvested');
    assert.equal(pDelayed.sourceTurnSuperseded, true);
    assert.equal(pDelayed.status, 'proposed');
    assert.equal(pDelayed.gate.heldByActiveThread, true);
    assert.equal(pDelayed.gate.threadContinued, true);

    // Stop Turn 2 and wait past the quiet window -> MUST STILL STAY PROPOSED (never auto-builds or auto-queues)
    const tDelayedStop = new Date(tDelayed2.getTime() + 2000);
    await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-delayed-77778888',
        workspacePaths: [repo],
        transcript_path: txDelayed,
        lastUserInput: "Great, I'm going to write those retry jitter tests myself right now.",
        fullyIdle: true,
      }),
      { ...cfg, notify: false, allowSpawn: false, now: tDelayedStop, env: {} },
    );
    const pollDelayed = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      dispatchConversation: false,
      now: new Date(tDelayedStop.getTime() + 10 * 60_000),
    });
    assert.equal(
      pollDelayed.state.proposals.find((p) => p.id === pDelayed.id).status,
      'proposed',
      'Turn-1 idea harvested after Turn 2 must NEVER auto-build or auto-queue after quiet window',
    );

    // Case E (Flow E over-hold guard): ONE user turn with two PLANNER_RESPONSE steps (penultimate
    // contains Next steps, final is brief "Done.") and NO subsequent user turn -> MUST NOT set
    // sourceTurnSuperseded, and MUST auto-build once the quiet window passes!
    const txSingleTurnMultiReply = path.join(
      brainDir,
      'conv-single-multi-99990000',
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(txSingleTurnMultiReply), { recursive: true });
    const tMulti1 = new Date(tDelayedStop.getTime() + 12 * 60_000);
    fs.writeFileSync(
      txSingleTurnMultiReply,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Please refactor the cache module eviction code.',
          created_at: tMulti1.toISOString(),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content:
            'I refactored the cache eviction code and tests pass.\n\nNext steps:\n- Add property-based fuzz tests for the cache eviction helper',
          created_at: new Date(tMulti1.getTime() + 1000).toISOString(),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Done.',
          created_at: new Date(tMulti1.getTime() + 2000).toISOString(),
        }),
      ].join('\n') + '\n',
    );
    await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-single-multi-99990000',
        workspacePaths: [repo],
        transcript_path: txSingleTurnMultiReply,
        lastUserInput: 'Please refactor the cache module eviction code.',
      }),
      { ...cfg, notify: false, allowSpawn: false, now: tMulti1, env: {} },
    );
    const scanMultiReply = await runSpeculativeScan({
      ...cfg,
      workspaceRoot: repo,
      brainDir,
      ideator: false,
      backlog: false,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl,
      dispatchConversation: false,
      now: new Date(tMulti1.getTime() + 3000),
    });
    const pFuzz = scanMultiReply.state.proposals.find((p) => /property-based fuzz tests/i.test(p.title));
    assert.ok(pFuzz, 'Expected penultimate PLANNER_RESPONSE Next step to be harvested');
    assert.equal(pFuzz.sourceTurnSuperseded, undefined, 'Same-turn multi-step assistant reply must NOT be superseded');
    assert.equal(pFuzz.status, 'proposed');
    assert.equal(pFuzz.gate.heldByActiveThread, true);
    assert.equal(pFuzz.gate.threadContinued, false);

    // Stop and wait past quiet window -> MUST promote & auto-build cleanly!
    const tMultiStop = new Date(tMulti1.getTime() + 4000);
    await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-single-multi-99990000',
        workspacePaths: [repo],
        transcript_path: txSingleTurnMultiReply,
        lastUserInput: 'Please refactor the cache module eviction code.',
        fullyIdle: true,
      }),
      { ...cfg, notify: false, allowSpawn: false, now: tMultiStop, env: {} },
    );
    const pollMulti = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      dispatchConversation: false,
      now: new Date(tMultiStop.getTime() + 10 * 60_000),
    });
    const pFuzzAfter = pollMulti.state.proposals.find((p) => p.id === pFuzz.id);
    assert.ok(
      pFuzzAfter.status === 'building' || pFuzzAfter.status === 'queued',
      `Single-turn multi-reply Next step must promote after quiet window, got ${pFuzzAfter.status}`,
    );

    // Case C: transcript mtime growth without hook tracking also triggers threadContinued=true
    const txNoHook = path.join(brainDir, 'conv-mtime-55556666', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txNoHook), { recursive: true });
    fs.writeFileSync(txNoHook, JSON.stringify({ type: 'USER_INPUT', content: 'Initial prompt' }) + '\n');
    const m1 = Date.now() - 15 * 60_000;
    const m2 = m1 + 5000;
    fs.utimesSync(txNoHook, m2 / 1000, m2 / 1000);
    const threadsMtime = collectActiveThreads(
      { sessions: [], proposals: [] },
      loadConfig(cfg),
      { brainDir, now: new Date() },
    );
    const mtimeMatch = matchProposalToActiveThread(
      {
        id: 'spec_mtime',
        conversationId: 'conv-mtime-55556666',
        sourceThreadMtimeMs: m1,
      },
      threadsMtime,
      { config: loadConfig(cfg) },
    );
    assert.equal(mtimeMatch.blocked, true);
    assert.equal(mtimeMatch.threadContinued, true);
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Manual builds & manual queue are NEVER blocked by active threads; drainBuildQueue holds auto-queued active-thread items while draining unrelated items', async () => {
  const cfg = makeTempPaths();
  const repo = makeTempGitRepo();

  try {
    saveUserConfig(
      { budget: { dailySpeculativeBuilds: 8, maxConcurrentBuilds: 1 } },
      cfg.userConfigPath,
    );
    const now = new Date('2026-12-11T14:00:00.000Z');
    let st = readState(cfg.statePath, now);
    st = recordSessionObservation(
      st,
      { conversationId: 'conv-busy-99990000', workspaceRoot: repo, lastUserInput: 'Active work', status: 'active' },
      now,
    );
    st = upsertProposals(
      st,
      [
        {
          ...makeCandidate({ title: 'Slot holder build', repoPath: repo }),
          status: 'proposed',
        },
        {
          ...makeCandidate({
            title: 'Manual build on active thread',
            repoPath: repo,
            conversationId: 'conv-busy-99990000',
          }),
          status: 'proposed',
          gate: { action: 'propose', heldByActiveThread: true, reason: 'Held' },
        },
        {
          ...makeCandidate({
            title: 'Auto queued build on active thread',
            repoPath: repo,
            conversationId: 'conv-busy-99990000',
          }),
          status: 'proposed',
          gate: { action: 'auto_build', effectivePAdopt: 0.95 },
        },
        {
          ...makeCandidate({
            title: 'Auto queued build on unrelated idle thread',
            repoPath: repo,
            conversationId: 'conv-idle-77778888',
          }),
          status: 'proposed',
          gate: { action: 'auto_build', effectivePAdopt: 0.9 },
        },
      ],
      { now },
    );
    writeState(st, cfg.statePath);

    const byTitle = (re) => readState(cfg.statePath).proposals.find((p) => re.test(p.title));
    const pHolder = byTitle(/Slot holder/i);
    const pManual = byTitle(/Manual build on active/i);
    const pAutoBusy = byTitle(/Auto queued build on active/i);
    const pAutoOther = byTitle(/unrelated idle/i);

    // 1. Occupy the single build slot
    const lHolder = await launchSpeculativeBuild(pHolder.id, { ...cfg, dispatchConversation: false, now });
    assert.equal(lHolder.ok, true);

    // 2. Enqueue manual (for active thread), auto (for active thread), auto (unrelated)
    assert.equal(
      enqueueSpeculativeBuild(pManual.id, { ...cfg, priority: 'manual', now }).ok,
      true,
    );
    assert.equal(
      enqueueSpeculativeBuild(pAutoBusy.id, { ...cfg, priority: 'auto', now }).ok,
      true,
    );
    assert.equal(
      enqueueSpeculativeBuild(pAutoOther.id, { ...cfg, priority: 'auto', now }).ok,
      true,
    );

    // 3. Free slot and raise concurrency to 2 -> drainBuildQueue launches pManual + pAutoOther, holds pAutoBusy
    assert.equal(discardProposal(pHolder.id, { ...cfg, now }).ok, true);
    saveUserConfig({ budget: { maxConcurrentBuilds: 2 } }, cfg.userConfigPath);
    const drain = await drainBuildQueue({ ...cfg, dispatchConversation: false, now });

    const launchedIds = drain.launched.map((x) => x.proposal.id);
    assert.deepEqual(launchedIds, [pManual.id, pAutoOther.id]);
    const heldAuto = drain.state.proposals.find((p) => p.id === pAutoBusy.id);
    assert.equal(heldAuto.status, 'proposed');
    assert.equal(heldAuto.queue, undefined);
    assert.equal(heldAuto.gate.heldByActiveThread, true);

    // 4. Direct manual launchSpeculativeBuild on a held proposal succeeds immediately
    saveUserConfig({ budget: { maxConcurrentBuilds: 3 } }, cfg.userConfigPath);
    const manualDirect = await launchSpeculativeBuild(pAutoBusy.id, {
      ...cfg,
      dispatchConversation: false,
      now,
    });
    assert.equal(manualDirect.ok, true);
    assert.equal(manualDirect.proposal.status, 'building');
  } finally {
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Live ConversationService/GetConversation RUN_STATE_RUNNING holds auto-build, and CLI/UI expose thread-quiet and held metadata', async () => {
  const cfg = makeTempPaths();
  const repo = makeTempGitRepo();
  const { fetchImpl } = makeDecisionsFetch(0.94, 'auto_build', 0.25);

  const lsServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const runState =
          body.conversationId === 'conv-rpc-running-1111' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            conversation: { conversationId: body.conversationId, state: { runState } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${lsServer.address().port}`;

  try {
    setSpeculativeMode('auto-budget', cfg);
    saveUserConfig({ budget: { dailySpeculativeBuilds: 8, maxConcurrentBuilds: 2 } }, cfg.userConfigPath);

    const env = {
      GEMINI_API_KEY: 'test-key',
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'rpc-csrf',
    };
    const cRunning = makeCandidate({
      title: 'Follow-up for live RPC running conversation',
      repoPath: repo,
      conversationId: 'conv-rpc-running-1111',
      evidence: 'Live running thread',
    });
    const cIdle = makeCandidate({
      title: 'Follow-up for live RPC idle conversation',
      repoPath: repo,
      conversationId: 'conv-rpc-idle-2222',
      evidence: 'Idle thread',
    });

    const routingFetch = async (url, init) => {
      if (String(url).includes('/product.v1.ConversationService/')) {
        return globalThis.fetch(url, init);
      }
      return fetchImpl(url, init);
    };

    const scanRes = await runSpeculativeScan({
      ...cfg,
      candidates: [cRunning, cIdle],
      env,
      fetchImpl: routingFetch,
      dispatchConversation: false,
    });
    assert.equal(scanRes.autoBuiltCount, 1);
    const pRun = scanRes.state.proposals.find((p) => /running conversation/i.test(p.title));
    const pIdle = scanRes.state.proposals.find((p) => /idle conversation/i.test(p.title));
    assert.equal(pRun.status, 'proposed');
    assert.equal(pRun.gate.heldByActiveThread, true);
    assert.match(pRun.gate.reason, /RUN_STATE_RUNNING/);
    assert.equal(pIdle.status, 'building');

    // CLI budget --thread-quiet and status [held: active thread] tag
    const stdoutLines = [];
    const codeBudget = await runCli(
      ['budget', '--thread-quiet', '3', '--state', cfg.statePath, '--config', cfg.userConfigPath, '--no-drain'],
      { notify: false, stdout: (s) => stdoutLines.push(s), stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' } },
    );
    assert.equal(codeBudget, 0);
    assert.equal(loadConfig(cfg).harvester.threadQuietMinutes, 3);

    const statusLines = [];
    const codeStatus = await runCli(
      ['status', '--state', cfg.statePath, '--config', cfg.userConfigPath],
      { notify: false, stdout: (s) => statusLines.push(s), stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' } },
    );
    assert.equal(codeStatus, 0);
    assert.match(statusLines.join('\n'), /\[held: active thread\]/);

    // Server pollBuildsOnce wakes up for auto-budget heldByActiveThread proposals once thread settles
    const stForServer = readState(cfg.statePath);
    const oldStoppedIso = new Date(Date.now() - 10 * 60_000).toISOString();
    stForServer.sessions = [
      {
        conversationId: 'conv-rpc-idle-3333',
        workspaceRoot: repo,
        status: 'idle',
        startedAt: oldStoppedIso,
        lastActivityAt: oldStoppedIso,
        stoppedAt: oldStoppedIso,
        observedAt: oldStoppedIso,
        turnSeq: 1,
        transcriptMtimeMs: 0,
        branch: '',
      },
    ];
    stForServer.proposals.push({
      ...makeCandidate({
        title: 'Deferred proposal promoted by server pollBuildsOnce',
        repoPath: repo,
        conversationId: 'conv-rpc-idle-3333',
        sourceThreadTurnSeq: 1,
      }),
      status: 'proposed',
      decisionStatus: 'scored',
      decision: {
        pAdopt: 0.94,
        lane: 'auto_build',
        laneProbabilities: { auto_build: 0.9, propose_only: 0.08, skip: 0.02 },
        reviewTax: 0.25,
      },
      gate: {
        action: 'propose',
        autoEligible: true,
        heldByActiveThread: true,
        threadContinued: false,
        reason: 'Held: waiting for thread',
      },
    });
    writeState(stForServer, cfg.statePath);
    const srvPromote = createSpeculativeServer({
      ...cfg,
      port: 0,
      ambient: false,
      env,
      dispatchConversation: false,
    });
    try {
      const pollRes = await srvPromote.pollBuildsOnce();
      assert.ok(pollRes, 'pollBuildsOnce must wake up for deferred auto-budget held proposals');
      assert.equal(pollRes.promoted.length, 1);
      assert.equal(
        pollRes.state.proposals.find((p) => /server pollBuildsOnce/i.test(p.title)).status,
        'building',
      );
    } finally {
      await srvPromote.close();
    }

    // UI HTML contract check
    const html = fs.readFileSync(path.join(PLUGIN_ROOT, 'ui', 'index.html'), 'utf8');
    assert.match(html, /waiting for thread/);
    assert.match(html, /thread continued/);
  } finally {
    await new Promise((r) => lsServer.close(r));
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
