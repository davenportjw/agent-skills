import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeCandidate, readConversationTokenUsage } from '../scripts/harvester.mjs';
import {
  buildViewPayload,
  dropAutoQueuedBuildsForTokenLimit,
  getBudgetSnapshot,
  loadConfig,
  nextDayKey,
  normalizeTokenLimitOverflow,
  readState,
  saveUserConfig,
  todayKey,
  writeState,
} from '../scripts/ledger.mjs';
import {
  adoptProposal,
  discardProposal,
  drainBuildQueue,
  enqueueSpeculativeBuild,
  flushWorktreeForProposal,
  launchSpeculativeBuild,
  pollActiveBuildsAndDrain,
  runSpeculativeScan,
  setSpeculativeMode,
  syncBuildTranscriptTokens,
  updateSpeculativeBudget,
} from '../scripts/runner.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-toklim-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const sum = (a, b) => a + b;\n');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'toklim-demo', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }),
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function makeTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-toklim-cfg-'));
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

function makeAutoDecisionFetch() {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'gemini-decision-2',
          answers: {
            worth_speculating: { noul: 0.93, confidence: 0.93 },
            execution_lane: {
              choice: 'auto_build',
              confidence: 0.9,
              probabilities: { auto_build: 0.9, propose_only: 0.08, skip: 0.02 },
            },
            review_tax: { score: 0.4, confidence: 0.85 },
          },
          usage: { total_input_tokens: 180, total_output_tokens: 0 },
        });
      },
    };
  };
  return { fetchImpl, getCalls: () => calls };
}

function seedProposals(statePath, repo, count = 3, opts = {}) {
  const now = opts.now || new Date();
  const st = readState(statePath, now);
  for (let i = 1; i <= count; i += 1) {
    st.proposals.push({
      id: `spec_tok0000${i}`,
      fingerprint: `fp-tok-${i}`,
      slug: `tok-item-${i}`,
      title: `Token limit task ${i}`,
      repoPath: repo,
      repoName: path.basename(repo),
      status: 'proposed',
      testHint: 'node -e "process.exit(0)"',
      decisionStatus: 'scored',
      decision: {
        pAdopt: 0.92,
        lane: 'auto_build',
        laneProbabilities: { auto_build: 0.9, propose_only: 0.08, skip: 0.02 },
        reviewTax: 0.4,
      },
      gate: {
        action: 'auto_build',
        autoEligible: true,
        effectivePAdopt: 0.9,
        expectedValue: 0.85,
        reason: 'Ready',
      },
    });
  }
  writeState(st, statePath);
  return st;
}

test('readConversationTokenUsage validates IDs, excludes cache_read_tokens, skips malformed lines, and reads builder SELF_SESSION_RE transcripts', () => {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-brain-tok-'));
  try {
    // Reject invalid / unsafe conversation IDs
    assert.equal(readConversationTokenUsage('', { brainDir }), null);
    assert.equal(readConversationTokenUsage('../escape', { brainDir }), null);
    assert.equal(readConversationTokenUsage('a/b', { brainDir }), null);
    assert.equal(readConversationTokenUsage('a\\b', { brainDir }), null);
    assert.equal(readConversationTokenUsage('id with spaces', { brainDir }), null);
    assert.equal(readConversationTokenUsage(`bad\0id`, { brainDir }), null);
    assert.equal(readConversationTokenUsage('x'.repeat(161), { brainDir }), null);
    assert.equal(readConversationTokenUsage('missing-conv-123', { brainDir }), null);

    // Builder transcript with SELF_SESSION_RE banner, cache_read_tokens, and a partial JSONL line
    const convId = 'builder-conv-12345678';
    const logsDir = path.join(brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Speculative task: add unit test\nWorktree path: /tmp/wt',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 1200,
          output_tokens: 350,
          cache_read_tokens: 85000,
        }),
        '{"type":"PLANNER_RESPONSE","input_tokens":99999', // partial in-flight write
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 800,
          output_tokens: 450,
          cache_read_tokens: 90000,
        }),
      ].join('\n') + '\n',
    );

    const usage = readConversationTokenUsage(convId, { brainDir });
    assert.ok(usage);
    assert.equal(usage.conversationId, convId);
    assert.equal(usage.inputTokens, 2000);
    assert.equal(usage.outputTokens, 800);
    assert.equal(usage.cacheReadTokens, 175000);
    assert.equal(usage.totalTokens, 2800, 'cache_read_tokens must be excluded from totalTokens');
    assert.equal(usage.steps, 3);

    // Fallback to transcript_full.jsonl
    const convFull = 'builder-full-87654321';
    const logsFull = path.join(brainDir, convFull, '.system_generated', 'logs');
    fs.mkdirSync(logsFull, { recursive: true });
    fs.writeFileSync(
      path.join(logsFull, 'transcript_full.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 500, output_tokens: 250, cache_read_tokens: 40000 }) + '\n',
    );
    const fullUsage = readConversationTokenUsage(convFull, { brainDir });
    assert.ok(fullUsage);
    assert.equal(fullUsage.totalTokens, 750);
    assert.equal(fullUsage.cacheReadTokens, 40000);

    // Test injection hook support
    const injected = readConversationTokenUsage('conv-hook-1', {
      readConversationTokens: () => ({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 999999 }),
    });
    assert.ok(injected);
    assert.equal(injected.totalTokens, 1200);
    assert.equal(injected.cacheReadTokens, 999999);
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('In-flight builds sync real transcript tokens monotonically (excluding cache reads) and ALWAYS complete & auto-verify past daily token cap', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-brain-inflight-'));
  try {
    saveUserConfig(
      { budget: { dailyTokenEstimateCap: 2000, maxConcurrentBuilds: 2, tokenLimitOverflow: 'drop' } },
      cfg.userConfigPath,
    );
    seedProposals(cfg.statePath, repo, 2);

    const builderConvId = 'builder-live-abcdef01';
    const logsDir = path.join(brainDir, builderConvId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const lsEnv = { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' };
    const launched = await launchSpeculativeBuild('spec_tok00001', {
      ...cfg,
      env: lsEnv,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ conversationId: builderConvId });
        },
      }),
    });
    assert.equal(launched.ok, true);
    assert.equal(launched.dispatchStatus, 'dispatched');
    assert.equal(launched.conversationId, builderConvId);
    assert.ok(launched.proposal.build.promptTokensEstimate > 0);
    const initialTokens = launched.state.dailyUsage.tokensUsed;
    assert.ok(initialTokens < 2000);

    // Write transcript steps pushing uncached tokens (3200) past cap (2000) + huge cache reads
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', content: 'Speculative task: do work\nWorktree path: /tmp/x' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 2400, output_tokens: 800, cache_read_tokens: 250000 }),
      ].join('\n') + '\n',
    );
    // Builder edits a file inside its isolated worktree
    fs.writeFileSync(path.join(launched.worktreePath, 'new-feature.js'), 'export const ok = true;\n');

    // Poll while builder is still RUNNING: syncs real tokens, crosses cap, does NOT abort in-flight build
    const pollRunning = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      env: lsEnv,
      minAgeMs: 0,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ conversation: { runState: 'RUN_STATE_RUNNING', updateTime: new Date().toISOString() } });
        },
      }),
    });
    assert.equal(pollRunning.changed, true);
    assert.equal(pollRunning.state.dailyUsage.tokensUsed, 3200);
    assert.equal(pollRunning.state.dailyUsage.buildTokensUsed, 3200);
    assert.equal(pollRunning.view.budget.tokenLimitReached, true);
    assert.equal(pollRunning.view.budget.tokensRemaining, 0);
    const syncedProp = pollRunning.state.proposals.find((p) => p.id === 'spec_tok00001');
    assert.equal(syncedProp.status, 'building');
    assert.equal(syncedProp.build.transcriptInputTokens, 2400);
    assert.equal(syncedProp.build.transcriptOutputTokens, 800);
    assert.equal(syncedProp.build.transcriptCacheReadTokens, 250000);

    // Idempotent repeat sync does not double-count
    const again = syncBuildTranscriptTokens(pollRunning.state, 'spec_tok00001', { brainDir });
    assert.equal(again.changed, false);
    assert.equal(again.delta, 0);

    // Rebuilt session with prior accumulated tokensUsed still counts new session delta accurately
    const rebuiltState = {
      ...pollRunning.state,
      proposals: pollRunning.state.proposals.map((p) =>
        p.id === 'spec_tok00001'
          ? {
              ...p,
              build: {
                ...p.build,
                conversationId: 'builder-rebuilt-session-2',
                promptTokensEstimate: 200,
                sessionTokensUsed: 200,
                tokensUsed: 3400, // 3200 from prior run + 200 prompt for rebuild
              },
            }
          : p,
      ),
    };
    const rebuiltSync = syncBuildTranscriptTokens(rebuiltState, 'spec_tok00001', {
      readConversationTokens: () => ({ inputTokens: 600, outputTokens: 200, cacheReadTokens: 0 }),
    });
    assert.equal(rebuiltSync.changed, true);
    assert.equal(rebuiltSync.delta, 600, 'Should add 800 - 200 new session delta even when cumulative tokensUsed is 3400');
    assert.equal(rebuiltSync.proposal.build.sessionTokensUsed, 800);
    assert.equal(rebuiltSync.proposal.build.tokensUsed, 4000);

    // Builder finishes with additional 500 tokens -> pollActiveBuildsAndDrain MUST still auto-verify even past cap!
    fs.appendFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 300, output_tokens: 200, cache_read_tokens: 50000 }) + '\n',
    );
    const pollIdle = await pollActiveBuildsAndDrain({
      ...cfg,
      brainDir,
      env: lsEnv,
      minAgeMs: 0,
      testCommand: 'node -e "process.exit(0)"',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ conversation: { runState: 'RUN_STATE_IDLE', updateTime: new Date().toISOString() } });
        },
      }),
    });
    assert.equal(pollIdle.verified.length, 1);
    assert.equal(pollIdle.verified[0].outcome, 'ready_branch');
    assert.equal(pollIdle.state.dailyUsage.tokensUsed, 3700);

    // Final transcript delta also syncs on manual adopt even when cap is exceeded
    fs.appendFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 200, output_tokens: 100 }) + '\n',
    );
    const adopted = adoptProposal('spec_tok00001', { ...cfg, brainDir, env: {} });
    assert.equal(adopted.ok, true);
    assert.equal(adopted.state.dailyUsage.tokensUsed, 4000);
    assert.equal(adopted.state.dailyUsage.tokensAdopted, 4000);

    // Also confirm discard syncs final tokens on a second forced build
    const b2 = await launchSpeculativeBuild('spec_tok00002', {
      ...cfg,
      force: true,
      env: lsEnv,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ conversationId: 'builder-disc-1' });
        },
      }),
    });
    assert.equal(b2.ok, true);
    const disc = discardProposal('spec_tok00002', {
      ...cfg,
      env: {},
      readConversationTokens: () => ({ inputTokens: 1500, outputTokens: 500, cacheReadTokens: 10000 }),
    });
    assert.equal(disc.ok, true);
    assert.ok(disc.state.dailyUsage.tokensUsed >= 6000);
    assert.equal(disc.state.dailyUsage.tokensWasted, 2000);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Overflow drop vs queue_next_day policies, auto-queue cleanup preserving manual queue, manual explicit queue-for-tomorrow, and next-day local date rollover auto-drain', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempPaths();
  try {
    const day1 = new Date(2026, 5, 10, 14, 0, 0);
    const day2 = new Date(2026, 5, 11, 9, 0, 0);
    assert.equal(nextDayKey(day1), todayKey(day2));
    assert.equal(normalizeTokenLimitOverflow('queue_next_day'), 'queue_next_day');
    assert.equal(normalizeTokenLimitOverflow('anything-else'), 'drop');

    saveUserConfig(
      { budget: { dailyTokenEstimateCap: 1000, maxConcurrentBuilds: 1, tokenLimitOverflow: 'queue_next_day' } },
      cfg.userConfigPath,
    );
    setSpeculativeMode('auto-budget', { ...cfg, now: day1 });
    seedProposals(cfg.statePath, repo, 3, { now: day1 });

    // Exhaust token cap on Day 1
    const st = readState(cfg.statePath, day1);
    st.dailyUsage.tokensUsed = 1200;
    writeState(st, cfg.statePath);

    // 1. Under queue_next_day, auto-budget scan auto-queues eligible proposals with forNextDay=true
    const stub = makeAutoDecisionFetch();
    const scanQueue = await runSpeculativeScan({
      ...cfg,
      now: day1,
      candidates: [],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: stub.fetchImpl,
      dispatchConversation: false,
      ideator: false,
    });
    assert.equal(scanQueue.autoBuiltCount, 0);
    assert.equal(scanQueue.autoQueuedCount, 3);
    assert.equal(scanQueue.view.buildQueue.tokenLimitReached, true);
    assert.equal(scanQueue.view.buildQueue.items.every((x) => x.priority === 'auto' && x.forNextDay === true), true);

    // Upgrade item #1 to manual priority so we can verify manual preservation when switching to `drop`
    const manEnq = enqueueSpeculativeBuild('spec_tok00001', { ...cfg, now: day1, priority: 'manual', env: {} });
    assert.equal(manEnq.ok, true);
    assert.equal(manEnq.forNextDay, true);
    assert.equal(manEnq.proposal.queue.priority, 'manual');

    // 2. Switch overflow policy to `drop` -> immediately drops auto-queued items (#2, #3) back to proposed, preserves manual (#1)!
    const updDrop = updateSpeculativeBudget({ tokenLimitOverflow: 'drop' }, { ...cfg, now: day1, env: {} });
    assert.equal(updDrop.ok, true);
    assert.equal(updDrop.droppedCount, 2);
    const p1AfterDrop = updDrop.state.proposals.find((p) => p.id === 'spec_tok00001');
    const p2AfterDrop = updDrop.state.proposals.find((p) => p.id === 'spec_tok00002');
    const p3AfterDrop = updDrop.state.proposals.find((p) => p.id === 'spec_tok00003');
    assert.equal(p1AfterDrop.status, 'queued');
    assert.equal(p1AfterDrop.queue.priority, 'manual');
    assert.equal(p2AfterDrop.status, 'proposed', 'Dropped auto-queued proposal must remain in inbox, never discarded');
    assert.equal(p2AfterDrop.gate.droppedByTokenLimit, true);
    assert.equal(p3AfterDrop.status, 'proposed');
    assert.equal(p3AfterDrop.gate.droppedByTokenLimit, true);

    // Auto-enqueue under `drop` at cap fails cleanly with TOKEN_LIMIT_DROPPED
    const autoDenied = enqueueSpeculativeBuild('spec_tok00002', { ...cfg, now: day1, priority: 'auto', env: {} });
    assert.equal(autoDenied.ok, false);
    assert.equal(autoDenied.code, 'TOKEN_LIMIT_DROPPED');
    assert.equal(autoDenied.dropped, true);

    // Manual explicit build click (enqueueIfBusy: true, queuePriority: 'manual') STILL queues for tomorrow even under `drop`!
    const manualForTomorrow = await launchSpeculativeBuild('spec_tok00002', {
      ...cfg,
      now: day1,
      enqueueIfBusy: true,
      queuePriority: 'manual',
      dispatchConversation: false,
      env: {},
    });
    assert.equal(manualForTomorrow.ok, true);
    assert.equal(manualForTomorrow.queued, true);
    assert.equal(manualForTomorrow.forNextDay, true);
    assert.equal(manualForTomorrow.proposal.queue.priority, 'manual');

    // Direct helper check on dropAutoQueuedBuildsForTokenLimit preserves manual
    const directDrop = dropAutoQueuedBuildsForTokenLimit(manualForTomorrow.state, 'cap hit', day1);
    assert.equal(directDrop.droppedCount, 0);

    // Polling on Day 1 does NOT launch anything while capped
    const pollDay1 = await pollActiveBuildsAndDrain({
      ...cfg,
      now: day1,
      dispatchConversation: false,
      env: {},
    });
    assert.equal(pollDay1.drained.length, 0);

    // 3. Advance to Day 2 (local date rolls over) -> dailyUsage resets and pollActiveBuildsAndDrain auto-drains up to maxConcurrentBuilds (1), manual FIFO first!
    const pollDay2 = await pollActiveBuildsAndDrain({
      ...cfg,
      now: day2,
      dispatchConversation: false,
      env: {},
    });
    assert.equal(pollDay2.state.dailyUsage.date, todayKey(day2));
    assert.equal(pollDay2.drained.length, 1);
    assert.equal(pollDay2.drained[0].proposal.id, 'spec_tok00001');
    const p2Day2 = pollDay2.state.proposals.find((p) => p.id === 'spec_tok00002');
    assert.equal(p2Day2.status, 'queued', 'maxConcurrentBuilds=1 holds second item until slot opens');
    assert.equal(p2Day2.queue.forNextDay, false, 'Stale forNextDay flag clears after local date rollover');
    const p2ViewItem = pollDay2.view.buildQueue.items.find((x) => x.id === 'spec_tok00002');
    assert.equal(p2ViewItem.forNextDay, false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('Split AGY vs Decisions API token caps gate each rail independently, migrate legacy state, and pause triggerAmbientScan', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempPaths();
  try {
    // 0. Legacy pre-split state file cleanly separates AGY subscription tokens from billed Decisions tokens
    const today = readState(cfg.statePath).dailyUsage.date;
    fs.writeFileSync(
      cfg.statePath,
      JSON.stringify({
        version: 1,
        mode: 'propose',
        dailyUsage: {
          date: today,
          decisionCalls: 72,
          ideatorCalls: 33,
          speculativeBuilds: 2,
          tokensUsed: 1795854,
          ideatorTokensUsed: 618242,
          decisionTokensUsed: 28168,
          buildTokensUsed: 1149444,
        },
        stats: {
          lifetimeTokensUsed: 9970222,
        },
        proposals: [],
      }),
    );
    const migrated = readState(cfg.statePath);
    assert.equal(migrated.dailyUsage.tokensSplitVersion, 2);
    assert.equal(migrated.dailyUsage.tokensUsed, 618242 + 1149444);
    assert.equal(migrated.dailyUsage.decisionTokensUsed, 28168);
    assert.equal(migrated.stats.lifetimeAgyTokensUsed, 9970222 - 28168);
    assert.equal(migrated.stats.lifetimeDecisionTokensUsed, 28168);
    const migSnap = getBudgetSnapshot(migrated, loadConfig({ userConfigPath: cfg.userConfigPath }));
    assert.equal(migSnap.agyTokensUsed, 618242 + 1149444);
    assert.equal(migSnap.decisionTokensUsed, 28168);
    assert.equal(migSnap.agyTokenLimitReached, true, 'AGY 1.77M exceeds default 400k AGY cap');
    assert.equal(migSnap.decisionTokenLimitReached, false, 'Decisions 28k stays well below 200k Decisions cap');
    fs.unlinkSync(cfg.statePath);

    saveUserConfig(
      {
        budget: {
          dailyTokenEstimateCap: 1000,
          dailyDecisionTokenCap: 500,
          dailyDecisionCalls: 50,
          tokenLimitOverflow: 'drop',
        },
      },
      cfg.userConfigPath,
    );
    const cExisting = makeCandidate({
      title: 'Already scored proposal',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'Already scored',
    });
    const cAfterAgyCap = makeCandidate({
      title: 'Candidate scored after AGY subscription cap is exhausted',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'AGY exhausted, Decisions still has room',
    });
    const cAfterDecisionCap = makeCandidate({
      title: 'Brand new candidate after Decisions API token limit',
      repoPath: repo,
      repoName: path.basename(repo),
      evidence: 'Brand new signal',
    });

    // 1. Score cExisting while under both caps
    const dec = makeAutoDecisionFetch();
    const first = await runSpeculativeScan({
      ...cfg,
      candidates: [cExisting],
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: dec.fetchImpl,
      ideator: false,
    });
    assert.equal(first.scoredCount, 1);
    assert.equal(dec.getCalls(), 1);
    assert.equal(first.state.dailyUsage.tokensUsed, 0, 'Decisions API scoring must NOT consume AGY token counter');
    assert.ok(first.state.dailyUsage.decisionTokensUsed > 0);

    // 2. Exhaust ONLY AGY subscription cap -> Decisions API MUST STILL score new candidates
    const stAgyFull = readState(cfg.statePath);
    stAgyFull.dailyUsage.tokensUsed = 1000;
    writeState(stAgyFull, cfg.statePath);

    const afterAgyFull = await runSpeculativeScan({
      ...cfg,
      candidates: [cExisting, cAfterAgyCap],
      reuseExistingScores: true,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: dec.fetchImpl,
      ideator: false,
    });
    assert.equal(dec.getCalls(), 2, 'Exhausting AGY subscription cap must NOT block Decisions API scoring');
    assert.equal(afterAgyFull.scoredCount, 1);
    assert.equal(afterAgyFull.view.budget.agyTokenLimitReached, true);
    assert.equal(afterAgyFull.view.budget.decisionTokenLimitReached, false);

    // 3. Exhaust Decisions API token cap -> scoring loop reuses existing valid scores and holds new candidate without calling API
    const stDecFull = readState(cfg.statePath);
    stDecFull.dailyUsage.tokensUsed = 0; // AGY has plenty of room
    stDecFull.dailyUsage.decisionTokensUsed = 500;
    writeState(stDecFull, cfg.statePath);

    const second = await runSpeculativeScan({
      ...cfg,
      candidates: [cExisting, cAfterDecisionCap],
      reuseExistingScores: false,
      env: { GEMINI_API_KEY: 'test-key' },
      fetchImpl: dec.fetchImpl,
      ideator: false,
    });
    assert.equal(dec.getCalls(), 2, 'Must not call Decisions API when decisionTokensRemaining <= 0');
    assert.equal(second.reusedScoreCount, 1);
    assert.equal(second.scoredCount, 0);
    const existingProp = second.state.proposals.find((p) => p.fingerprint === cExisting.fingerprint);
    const newProp = second.state.proposals.find((p) => p.fingerprint === cAfterDecisionCap.fingerprint);
    assert.equal(existingProp.decisionStatus, 'scored');
    assert.equal(newProp.decisionStatus, 'budget_exhausted');
    assert.match(newProp.decisionError, /Daily Decisions API token cap reached/);

    // 4. Exhausted Decisions API cap must NOT block manual/AGY speculative builds when AGY budget remains
    const buildWhileDecFull = await launchSpeculativeBuild(existingProp.id, {
      ...cfg,
      dispatchConversation: false,
      env: { GEMINI_NO_KEYRING: '1' },
    });
    assert.equal(buildWhileDecFull.ok, true, 'Exhausting Decisions API cap must NOT block AGY speculative builds');
    assert.equal(buildWhileDecFull.view.budget.decisionTokenLimitReached, true);
    assert.equal(buildWhileDecFull.view.budget.agyTokenLimitReached, false);

    // 5. Verify server triggerAmbientScan returns false when decisionTokensRemaining <= 0
    const srv = createSpeculativeServer({
      ...cfg,
      ambient: true,
      ambientPollIntervalMs: 60000,
      ambientStartupDelayMs: 60000,
      env: { GEMINI_API_KEY: 'test-key' },
      log: () => {},
    });
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    try {
      assert.equal(srv.triggerAmbientScan({ reason: 'stop_hook', force: true }), false);
    } finally {
      await new Promise((resolve) => srv.server.close(resolve));
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('CLI budget/queue flags and HTTP /api/proposals/:id/build expose overflow policy and [tomorrow] queue state', async () => {
  const repo = makeTempGitRepo();
  const cfg = makeTempPaths();
  try {
    seedProposals(cfg.statePath, repo, 2);

    // CLI budget --tokens, --decision-tokens & --overflow + legacy --builds gracefully ignored
    let out1 = '';
    const code1 = await runCli(
      [
        'budget',
        '--tokens',
        '250000',
        '--decision-tokens',
        '75000',
        '--overflow',
        'queue_next_day',
        '--builds',
        '99',
        '--json',
        '--state',
        cfg.statePath,
        '--config',
        cfg.userConfigPath,
      ],
      { stdout: (s) => { out1 += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false },
    );
    assert.equal(code1, 0);
    const b1 = JSON.parse(out1);
    assert.equal(b1.budget.tokensCap, 250000);
    assert.equal(b1.budget.agyTokensCap, 250000);
    assert.equal(b1.budget.decisionTokensCap, 75000);
    assert.equal(b1.budget.tokenLimitOverflow, 'queue_next_day');
    assert.equal(b1.budget.buildsCap, null);

    // Alias --on-limit drop works too
    let out2 = '';
    const code2 = await runCli(
      ['budget', '--on-limit', 'drop', '--tokens', '100', '--decision-tokens', '50000', '--state', cfg.statePath, '--config', cfg.userConfigPath],
      { stdout: (s) => { out2 += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false },
    );
    assert.equal(code2, 0);
    assert.match(out2, /overflow=drop/);
    assert.match(out2, /agyTokens=100/);
    assert.match(out2, /decisionTokens=50000/);

    // Exhaust tokens and test HTTP /build manual opt-in queues for tomorrow + CLI queue list prints [tomorrow]
    const st = readState(cfg.statePath);
    st.dailyUsage.tokensUsed = 150;
    writeState(st, cfg.statePath);

    const srv = createSpeculativeServer({
      ...cfg,
      ambient: false,
      dispatchConversation: false,
      env: { GEMINI_NO_KEYRING: '1' },
      log: () => {},
    });
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${srv.server.address().port}`;
    try {
      const buildRes = await fetch(`${url}/api/proposals/spec_tok00001/build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
        body: JSON.stringify({}),
      }).then((r) => r.json());
      assert.equal(buildRes.ok, true);
      assert.equal(buildRes.queued, true);
      assert.equal(buildRes.forNextDay, true);
      assert.equal(buildRes.view.buildQueue.tokenLimitReached, true);
      assert.equal(buildRes.view.buildQueue.items[0].forNextDay, true);

      // HTTP POST /api/budget updates dailyDecisionTokenCap independently and validates bounds
      const budgetRes = await fetch(`${url}/api/budget`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
        body: JSON.stringify({ dailyDecisionTokenCap: 120000 }),
      }).then((r) => r.json());
      assert.equal(budgetRes.ok, true);
      assert.equal(budgetRes.budget.decisionTokensCap, 120000);
      assert.equal(budgetRes.budget.agyTokensCap, 100);
      const badBudgetResp = await fetch(`${url}/api/budget`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
        body: JSON.stringify({ dailyDecisionTokenCap: -5 }),
      });
      assert.equal(badBudgetResp.status, 400);
      for (const badVal of [null, '', true, false, [5], {}, 'abc', 50_000_001]) {
        const resp = await fetch(`${url}/api/budget`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
          body: JSON.stringify({ dailyDecisionTokenCap: badVal }),
        });
        assert.equal(resp.status, 400, `Expected 400 for dailyDecisionTokenCap=${JSON.stringify(badVal)}`);
      }
    } finally {
      await new Promise((resolve) => srv.server.close(resolve));
    }

    let qOut = '';
    const qCode = await runCli(
      ['queue', 'list', '--state', cfg.statePath, '--config', cfg.userConfigPath],
      { stdout: (s) => { qOut += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false },
    );
    assert.equal(qCode, 0);
    assert.match(qOut, /\[tomorrow\]/);
    assert.match(qOut, /token limit reached/i);

    let stOut = '';
    const stCode = await runCli(
      ['status', '--state', cfg.statePath, '--config', cfg.userConfigPath],
      { stdout: (s) => { stOut += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false },
    );
    assert.equal(stCode, 0);
    assert.match(stOut, /builds today 0/);
    assert.match(stOut, /AGY tokens/);
    assert.match(stOut, /Decisions API/);
    assert.match(stOut, /overflow drop/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(cfg.dir, { recursive: true, force: true });
  }
});
