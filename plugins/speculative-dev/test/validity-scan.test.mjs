import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildDecisionRequest } from '../scripts/decisions-client.mjs';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import {
  VALIDITY_CHECK_SCHEMA,
  buildIdeatorPrompt,
  buildTasteDistillRequest,
  buildValidityCheckPrompt,
  buildValidityCheckRequest,
  evaluateBacklogValidity,
  groundValidityCheckResults,
  parseValidityCheckResponse,
} from '../scripts/ideator.mjs';
import {
  DISCARD_FEEDBACK_REASONS,
  VALID_INVALIDITY_CATEGORIES,
  applyValidityDiscardBlock,
  buildFeedbackSummary,
  buildViewPayload,
  emptyState,
  loadConfig,
  readState,
  writeState,
} from '../scripts/ledger.mjs';
import {
  dismissDiscardBlock,
  restoreDiscardBlockItem,
  runValidityCheck,
  submitDiscardBlockFeedback,
  updateSpeculativeBudget,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempDir(prefix = 'spec-validity-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir, initialBranch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', initialBranch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Sample Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'ignore' });
}

function makeProposal(id, overrides = {}) {
  return {
    id,
    fingerprint: `fp_${id}`,
    title: `Proposal ${id}`,
    repoName: 'demo-repo',
    repoPath: '/tmp/demo-repo',
    status: 'proposed',
    sourceKind: 'creative_leverage',
    impactSummary: `Concrete value for ${id}.`,
    technicalNotes: `Add feature ${id} in src/${id}.js and unit tests.`,
    files: [`src/${id}.js`],
    createdAt: '2026-04-01T10:00:00.000Z',
    updatedAt: '2026-04-01T10:00:00.000Z',
    ...overrides,
  };
}

function makeMockAgyValidityEnvelope(
  invalidItems,
  usage = { input_tokens: 320, cache_read_tokens: 0, output_tokens: 90 },
) {
  return {
    conversation_id: 'agy-validity-mock-1',
    status: 'SUCCESS',
    model: 'gemini-4-hydrogen-low',
    structured_output: { invalidItems },
    usage,
  };
}

function httpRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const bodyStr = body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const reqHeaders = { ...headers };
    if (body !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (bodyStr) {
      reqHeaders['Content-Length'] = Buffer.byteLength(bodyStr);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => {
          raw += c.toString('utf8');
        });
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, raw, json });
        });
      },
    );
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

test('validity prompt, request schema, parser, secret scrubbing, and grounding cover >25 proposals + backlog + 24h restore grace', () => {
  const now = new Date('2026-04-10T12:00:00.000Z');
  const recentRestore = new Date(now.getTime() - 2 * 3600 * 1000).toISOString();
  const expiredRestore = new Date(now.getTime() - 30 * 3600 * 1000).toISOString();

  // 32 proposals (proves we do NOT cap at 25!)
  const proposals = [];
  for (let i = 1; i <= 32; i += 1) {
    proposals.push(
      makeProposal(`spec_${String(i).padStart(4, '0')}`, {
        title: i === 32 ? 'Tail proposal 32 with AIzaSySecretKey1234567890123456' : `Proposal number ${i}`,
        repoPath: '/repo/alpha',
        repoName: 'alpha',
        ...(i === 5 ? { restoredAt: recentRestore } : {}),
        ...(i === 6 ? { restoredAt: expiredRestore } : {}),
        ...(i === 7 ? { status: 'building' } : {}),
      }),
    );
  }
  const backlogItems = [
    {
      id: 'blk_1111aaaa',
      title: 'Migrate legacy webhook signer',
      status: 'todo',
      repoName: 'alpha',
      repoPath: '/repo/alpha',
      summary: 'Replace HMAC helper using ghp_secretTokenValue123456789012345',
    },
    {
      id: 'blk_2222bbbb',
      title: 'Recently restored backlog item',
      status: 'in_progress',
      repoName: 'alpha',
      repoPath: '/repo/alpha',
      restoredAt: recentRestore,
    },
  ];

  const req = buildValidityCheckRequest(
    {
      repos: [
        {
          repoName: 'alpha',
          currentBranch: 'main',
          liveBranches: ['main', 'feat/new-auth'],
          dirtyFiles: ['src/auth.js'],
          recentCommits: [
            {
              sha: 'abc12345',
              subject: 'Ship webhook signer with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload',
              files: ['src/webhook.js'],
            },
          ],
        },
      ],
      sessions: [
        {
          shortId: 'sess1234',
          repoName: 'alpha',
          latestAt: now.toISOString(),
          userGoals: ['Finish tail proposal 32'],
          assistantSummary: 'Implemented proposal 32 and tests.',
        },
      ],
      proposals,
      backlogItems,
    },
    {},
  );

  assert.equal(req.runtime, 'agy');
  assert.equal(req.model, 'gemini-4-hydrogen');
  assert.equal(req.modelSlug, 'gemini-4-hydrogen-low');
  assert.equal(req.generation_config?.thinking_level, 'low');
  assert.deepEqual(req.response_format?.schema, VALIDITY_CHECK_SCHEMA);
  assert.ok(req.input.includes('[spec_0032]'), 'Prompt must include all >25 proposals');
  assert.ok(req.input.includes('[blk_1111aaaa]'), 'Prompt must include watched backlog items');
  assert.ok(!req.input.includes('AIzaSySecretKey'), 'API key must be scrubbed from prompt');
  assert.ok(!req.input.includes('ghp_secretTokenValue'), 'GitHub PAT must be scrubbed from prompt');
  assert.ok(!req.input.includes('eyJhbGciOiJIUzI1NiIs'), 'Bearer token must be scrubbed from prompt');

  const promptDirect = buildValidityCheckPrompt({ proposals, backlogItems });
  assert.ok(promptDirect.includes('[spec_0001]') && promptDirect.includes('[spec_0032]'));

  // Parse steps shape and outputs shape
  const decodedSteps = parseValidityCheckResponse({
    model: 'gemini-4-hydrogen',
    steps: [
      {
        type: 'model_output',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              invalidItems: [
                {
                  itemId: 'spec_0032',
                  kind: 'proposal',
                  category: 'already_implemented',
                  reason: 'Already shipped in recent commit with sk-live-secret99999999999999999999',
                  evidence: 'Session sess1234 completed tail proposal 32',
                },
                {
                  itemId: 'spec_0032',
                  kind: 'proposal',
                  category: 'duplicate',
                  reason: 'Duplicate entry for same id should be ignored',
                },
                {
                  itemId: 'spec_0005',
                  kind: 'proposal',
                  category: 'obsolete_direction',
                  reason: 'Should be skipped because restored <24h ago',
                },
                {
                  itemId: 'spec_0006',
                  kind: 'proposal',
                  category: 'superseded',
                  reason: 'Restored >24h ago so grace period expired and can be discarded',
                },
                {
                  itemId: 'spec_0007',
                  kind: 'proposal',
                  category: 'already_implemented',
                  reason: 'Building proposal must never be grounded as invalid',
                },
                {
                  itemId: 'spec_unknown',
                  kind: 'proposal',
                  category: 'already_implemented',
                  reason: 'Hallucinated ID must be ignored',
                },
                {
                  itemId: 'blk_1111aaaa',
                  kind: 'backlog',
                  category: 'already_implemented',
                  reason: 'Commit abc12345 already migrated the webhook signer.',
                  evidence: 'src/webhook.js',
                },
                {
                  itemId: 'blk_2222bbbb',
                  kind: 'backlog',
                  category: 'already_implemented',
                  reason: 'Recently restored backlog item must honor 24h grace.',
                },
              ],
            }),
          },
        ],
      },
    ],
    usage: { total_input_tokens: 400, total_output_tokens: 110 },
  });

  const grounded = groundValidityCheckResults(decodedSteps, proposals, backlogItems, { now });
  assert.equal(grounded.length, 3);
  assert.deepEqual(
    grounded.map((g) => `${g.kind}:${g.itemId}`).sort(),
    ['backlog:blk_1111aaaa', 'proposal:spec_0006', 'proposal:spec_0032'],
  );
  const p32 = grounded.find((g) => g.itemId === 'spec_0032');
  assert.ok(!p32.reason.includes('sk-live-secret'), 'Grounded reason must scrub secrets');
  assert.equal(p32.repoPath, '/repo/alpha');
  assert.equal(grounded.find((g) => g.itemId === 'blk_1111aaaa').repoPath, '/repo/alpha');

  // Parse outputs shape & reject malformed JSON
  const decodedOutputs = parseValidityCheckResponse({
    outputs: [{ type: 'text', text: '{"invalidItems":[]}' }],
  });
  assert.deepEqual(decodedOutputs.invalidItems, []);
  assert.throws(() => parseValidityCheckResponse({ outputs: [{ type: 'text', text: 'not-json' }] }));
  assert.ok(VALID_INVALIDITY_CATEGORIES.has('already_implemented'));
  assert.equal(DISCARD_FEEDBACK_REASONS.length, 6);
});

test('runValidityCheck runs deterministic sweeps (0 LLM), LLM invalidation into 1 grouped block, hash short-circuit, protects active builds, and chunks >40 items', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'my-app');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');

  // Create and delete a branch to test deterministic branch_gone
  execFileSync('git', ['checkout', '-b', 'feat/old-branch'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['branch', '-D', 'feat/old-branch'], { cwd: repoDir, stdio: 'ignore' });

  fs.writeFileSync(
    configPath,
    JSON.stringify({
      backlog: {
        registeredRepos: [{ path: repoDir, name: 'my-app' }],
      },
      harvester: { validityCheckEnabled: true, validityCheckMinutes: 10 },
    }),
    'utf8',
  );

  const initial = emptyState(new Date('2026-04-10T10:00:00.000Z'));
  initial.proposals = [
    makeProposal('spec_dead_br', {
      title: 'Polish dead branch flow',
      repoName: 'my-app',
      repoPath: repoDir,
      branchContext: 'feat/old-branch',
    }),
    makeProposal('spec_ui_link', {
      title: 'Open [Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)',
      repoName: 'my-app',
      repoPath: repoDir,
      sourceKind: 'assistant_next_step',
    }),
    makeProposal('spec_llm_done', {
      title: 'Add rate limiter middleware',
      repoName: 'my-app',
      repoPath: repoDir,
    }),
    makeProposal('spec_valid_keep', {
      title: 'Add streaming CSV export',
      repoName: 'my-app',
      repoPath: repoDir,
    }),
    makeProposal('spec_building', {
      title: 'Active building branch',
      repoName: 'my-app',
      repoPath: repoDir,
      status: 'building',
    }),
    makeProposal('spec_queued', {
      title: 'Queued proposal',
      repoName: 'my-app',
      repoPath: repoDir,
      status: 'queued',
    }),
    makeProposal('spec_ready', {
      title: 'Ready branch',
      repoName: 'my-app',
      repoPath: repoDir,
      status: 'ready_branch',
    }),
  ];
  initial.ratings = [
    { id: 'spec_llm_done', title: 'Add rate limiter middleware', rating: 'up', settled: false },
  ];
  initial.stats.thumbsUp = 1;
  initial.stats.unsettledThumbsUp = 1;
  initial.backlog = {
    repos: {
      [repoDir]: {
        repoPath: repoDir,
        repoName: 'my-app',
        items: [
          {
            id: 'blk_shipped_1',
            key: 'add-health-endpoint',
            title: 'Add /healthz probe endpoint',
            status: 'in_progress',
            priority: 1,
          },
          {
            id: 'blk_keep_2',
            key: 'add-metrics',
            title: 'Add Prometheus metrics',
            status: 'todo',
            priority: 2,
          },
        ],
      },
    },
  };
  writeState(initial, statePath);

  let llmCalls = 0;
  const mockAgyExec = async (req) => {
    llmCalls += 1;
    assert.equal(req.model, 'gemini-4-hydrogen-low');
    assert.equal(req.env.GEMINI_API_KEY, undefined);
    // Deterministic items shouldn't be sent to LLM; building/queued/ready shouldn't be sent either
    assert.ok(!req.prompt.includes('[spec_dead_br]'));
    assert.ok(!req.prompt.includes('[spec_ui_link]'));
    assert.ok(!req.prompt.includes('[spec_building]'));
    assert.ok(!req.prompt.includes('[spec_queued]'));
    assert.ok(!req.prompt.includes('[spec_ready]'));
    assert.ok(req.prompt.includes('[spec_llm_done]'));
    assert.ok(req.prompt.includes('[blk_shipped_1]'));
    return makeMockAgyValidityEnvelope([
      {
        itemId: 'spec_llm_done',
        kind: 'proposal',
        category: 'already_implemented',
        reason: 'Rate limiter middleware was already added in recent commits.',
        evidence: 'src/rate-limit.js',
      },
      {
        itemId: 'blk_shipped_1',
        kind: 'backlog',
        category: 'already_implemented',
        reason: '/healthz probe endpoint is already live.',
        evidence: 'server.js',
      },
      {
        // Even if LLM attempts to invalidate an active building proposal, grounding rejects it
        itemId: 'spec_building',
        kind: 'proposal',
        category: 'already_implemented',
        reason: 'Attempt to touch building proposal must be ignored.',
      },
    ]);
  };

  // Runs with ZERO Gemini API key configured!
  const env = { GEMINI_NO_KEYRING: '1' };
  const res1 = await runValidityCheck({
    statePath,
    userConfigPath: configPath,
    env,
    agyExecImpl: mockAgyExec,
    sessions: [],
    now: new Date('2026-04-10T10:15:00.000Z'),
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.status, 'ok');
  assert.equal(llmCalls, 1);
  assert.equal(res1.checkedProposals, 4);
  assert.equal(res1.checkedBacklogItems, 2);
  assert.equal(res1.discardedCount, 4);
  assert.ok(res1.block && res1.block.id.startsWith('vblk_'));
  assert.equal(res1.block.items.length, 4);

  // Check transitions and stats protection
  const after1 = readState(statePath);
  assert.equal(after1.stats.discarded, 0, 'Auto-discard must NOT prematurely increment stats.discarded');
  assert.equal(after1.stats.validityDiscarded, 4);
  assert.equal(after1.stats.unsettledThumbsUp, 0, 'Unsettled rating on auto-discarded proposal must settle');
  assert.equal(after1.proposals.find((p) => p.id === 'spec_dead_br').status, 'discarded');
  assert.equal(after1.proposals.find((p) => p.id === 'spec_dead_br').branchContext, undefined);
  assert.equal(after1.proposals.find((p) => p.id === 'spec_ui_link').status, 'discarded');
  assert.equal(after1.proposals.find((p) => p.id === 'spec_llm_done').discardedBy, 'validity_scan');
  assert.equal(after1.proposals.find((p) => p.id === 'spec_valid_keep').status, 'proposed');
  assert.equal(after1.proposals.find((p) => p.id === 'spec_building').status, 'building');
  assert.equal(after1.proposals.find((p) => p.id === 'spec_queued').status, 'queued');
  assert.equal(after1.proposals.find((p) => p.id === 'spec_ready').status, 'ready_branch');
  const dismissedBacklog = after1.backlog.repos[repoDir].items.find((i) => i.id === 'blk_shipped_1');
  assert.equal(dismissedBacklog.status, 'dismissed');
  assert.equal(dismissedBacklog.dismissedBy, 'validity_scan');
  assert.equal(dismissedBacklog.previousStatus, 'in_progress');
  assert.equal(dismissedBacklog.discardBlockId, res1.block.id);

  // Repeat check with NO git/session changes -> hash short-circuit (0 LLM calls!)
  const res2 = await runValidityCheck({
    statePath,
    userConfigPath: configPath,
    env,
    agyExecImpl: mockAgyExec,
    sessions: [],
    now: new Date('2026-04-10T10:25:00.000Z'),
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.status, 'unchanged');
  assert.equal(res2.skippedReason, 'unchanged');
  assert.equal(llmCalls, 1, 'Hash short-circuit must make 0 LLM calls');

  // Make a new commit in repo -> hash changes -> check runs again!
  fs.writeFileSync(path.join(repoDir, 'export.js'), 'export const csv = true;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'Add CSV export'], { cwd: repoDir, stdio: 'ignore' });

  let seenCommitPrompt = '';
  const res3 = await runValidityCheck({
    statePath,
    userConfigPath: configPath,
    env,
    agyExecImpl: async (req) => {
      llmCalls += 1;
      seenCommitPrompt = req.prompt;
      return makeMockAgyValidityEnvelope([]);
    },
    sessions: [],
    now: new Date('2026-04-10T10:35:00.000Z'),
  });
  assert.equal(res3.ok, true);
  assert.equal(res3.status, 'ok');
  assert.equal(llmCalls, 2, 'New git commit must bust validityContextHash');
  assert.ok(seenCommitPrompt.includes('Add CSV export'), 'Prompt must include recent git commit subject');
  assert.ok(seenCommitPrompt.includes('export.js'), 'Prompt must include recent git commit touched file');
  assert.ok(seenCommitPrompt.includes('Current branch: main'), 'Prompt must include live current branch');

  // Test chunking >40 items (46 proposals -> 2 LLM calls of 40 + 6)
  const chunkState = emptyState(new Date('2026-04-10T11:00:00.000Z'));
  for (let i = 1; i <= 46; i += 1) {
    chunkState.proposals.push(
      makeProposal(`spec_c_${String(i).padStart(2, '0')}`, {
        repoName: 'my-app',
        repoPath: repoDir,
      }),
    );
  }
  writeState(chunkState, statePath);
  const chunkCounts = [];
  const resChunk = await runValidityCheck({
    statePath,
    userConfigPath: configPath,
    env,
    force: true,
    sessions: [],
    agyExecImpl: async (req) => {
      const matches = req.prompt.match(/\[spec_c_\d+\]/g) || [];
      chunkCounts.push(matches.length);
      return makeMockAgyValidityEnvelope([]);
    },
  });
  assert.equal(resChunk.ok, true);
  assert.equal(resChunk.checkedProposals, 46);
  assert.deepEqual(chunkCounts, [40, 6]);
});

test('feedback loop handles built_myself vs negative/steer polarity, batch applyToAll, Decisions/Ideator/Taste Memory wiring, restore undo, and dismiss', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'proj');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');

  fs.writeFileSync(
    configPath,
    JSON.stringify({ backlog: { registeredRepos: [{ path: repoDir, name: 'proj' }] } }),
    'utf8',
  );

  let state = emptyState(new Date('2026-04-10T10:00:00.000Z'));
  state.lastIdeatorContextHash = 'old-hash-123';
  state.proposals = [
    makeProposal('spec_p1', { repoName: 'proj', repoPath: repoDir, title: 'Add dark mode tokens' }),
    makeProposal('spec_p2', { repoName: 'proj', repoPath: repoDir, title: 'Rewrite build scripts in Rust' }),
    makeProposal('spec_p3', { repoName: 'proj', repoPath: repoDir, title: 'Add XML sitemap generator' }),
    makeProposal('spec_p4', {
      repoName: 'proj',
      repoPath: repoDir,
      title: 'Fix deleted branch helper',
      branchContext: 'feat/already-deleted',
    }),
  ];
  state.backlog = {
    repos: {
      [repoDir]: {
        repoPath: repoDir,
        repoName: 'proj',
        items: [
          {
            id: 'blk_b1',
            key: 'sync-cli',
            title: 'Add watch mode to sync CLI',
            status: 'in_progress',
            priority: 1,
          },
        ],
      },
    },
  };

  const applied = applyValidityDiscardBlock(
    state,
    [
      {
        itemId: 'spec_p1',
        kind: 'proposal',
        category: 'already_implemented',
        reason: 'Dark mode tokens landed in recent CSS commit.',
        evidence: 'styles/tokens.css',
        repoPath: repoDir,
      },
      {
        itemId: 'spec_p2',
        kind: 'proposal',
        category: 'obsolete_direction',
        reason: 'Repo standardized on Node scripts.',
        evidence: 'package.json',
        repoPath: repoDir,
      },
      {
        itemId: 'spec_p3',
        kind: 'proposal',
        category: 'obsolete_direction',
        reason: 'Static site generator already builds sitemaps.',
        evidence: 'docs/config.js',
        repoPath: repoDir,
      },
      {
        itemId: 'spec_p4',
        kind: 'proposal',
        category: 'branch_gone',
        reason: 'Target branch feat/already-deleted no longer exists.',
        evidence: 'branch deleted',
        repoPath: repoDir,
        clearBranch: false,
      },
      {
        itemId: 'blk_b1',
        kind: 'backlog',
        category: 'superseded',
        reason: 'Replaced by daemon file watcher.',
        evidence: 'daemon.js',
        repoPath: repoDir,
      },
    ],
    { now: new Date('2026-04-10T10:10:00.000Z'), checkedProposals: 4, checkedBacklogItems: 1 },
  );
  assert.equal(applied.discardedCount, 5);
  const blockId = applied.block.id;
  writeState(applied.state, statePath);

  // 1. built_myself -> positive signal, does NOT increment stats.discarded
  const fb1 = await submitDiscardBlockFeedback(
    blockId,
    {
      itemId: 'spec_p1',
      reasonId: 'built_myself',
      note: 'Built it cleanly myself with AIzaSySuperSecretKey123456789012345',
    },
    { statePath, userConfigPath: configPath, now: new Date('2026-04-10T10:12:00.000Z') },
  );
  assert.equal(fb1.ok, true);
  assert.equal(fb1.state.stats.discarded, 0, 'built_myself must NOT increment stats.discarded');
  assert.equal(fb1.state.stats.validityFeedbackSubmitted, 1);
  assert.equal(fb1.state.lastIdeatorContextHash, '');
  assert.equal(fb1.state.tasteMemory.signalCounter, 1);
  const p1Item = fb1.block.items.find((i) => i.itemId === 'spec_p1');
  assert.ok(!p1Item.feedbackNote.includes('AIzaSySuperSecretKey'), 'Secret must be scrubbed from feedback note');
  assert.equal(fb1.state.history.find((h) => h.id === 'spec_p1').outcome, 'self_implemented');

  // 2. low_priority -> negative signal, increments stats.discarded ONCE (idempotent on re-submit)
  const fb2 = await submitDiscardBlockFeedback(
    blockId,
    { itemId: 'spec_p2', reasonId: 'low_priority', note: 'Way too heavy for a tiny repo' },
    { statePath, userConfigPath: configPath, now: new Date('2026-04-10T10:13:00.000Z') },
  );
  assert.equal(fb2.ok, true);
  assert.equal(fb2.state.stats.discarded, 1);
  assert.equal(fb2.state.stats.validityFeedbackSubmitted, 2);

  // Re-submitting same item does not double-count stats
  const fb2Edit = await submitDiscardBlockFeedback(
    blockId,
    { itemId: 'spec_p2', reasonId: 'different_approach', note: 'Sticking with zero-dep ESM' },
    { statePath, userConfigPath: configPath, now: new Date('2026-04-10T10:14:00.000Z') },
  );
  assert.equal(fb2Edit.ok, true);
  assert.equal(fb2Edit.state.stats.discarded, 1);
  assert.equal(fb2Edit.state.stats.validityFeedbackSubmitted, 2);

  // Verify feedback flows into buildFeedbackSummary, Decisions prompt, Ideator prompt, and Taste Memory distill
  const cfg = loadConfig({ userConfigPath: configPath });
  const summary = buildFeedbackSummary(fb2Edit.state, cfg);
  assert.equal(summary.validityFeedback.length, 2);
  assert.ok(
    summary.recentDiscardReasons.some((r) => r.title === 'Rewrite build scripts in Rust'),
    'Negative/steer validity feedback must populate recentDiscardReasons',
  );
  assert.ok(
    !summary.recentDiscardReasons.some((r) => r.title === 'Add dark mode tokens'),
    'built_myself must NOT pollute recentDiscardReasons',
  );

  const decReq = buildDecisionRequest(makeProposal('spec_new', { repoName: 'proj' }), summary);
  const decText = (decReq.input || []).map((x) => x.text || '').join('\n');
  assert.ok(decText.includes('actually built themselves'));
  assert.ok(decText.includes('Add dark mode tokens'));
  assert.ok(decText.includes("why they weren't implemented"));
  assert.ok(decText.includes('Rewrite build scripts in Rust'));

  const ideatorPrompt = buildIdeatorPrompt({ repos: [], sessions: [] }, { historySummary: summary });
  assert.ok(ideatorPrompt.includes('Feedback On Unimplemented Auto-Discarded Ideas'));
  assert.ok(ideatorPrompt.includes('Add dark mode tokens'));
  assert.ok(ideatorPrompt.includes('Sticking with zero-dep ESM'));

  const distillReq = buildTasteDistillRequest({
    validityFeedback: summary.validityFeedback,
    history: fb2Edit.state.history,
  });
  assert.ok(distillReq.input.includes('BUILT IT MYSELF (VALID TOPIC)'));
  assert.ok(distillReq.input.includes('DIFFERENT APPROACH'));

  // 3. Restore proposal (spec_p4 with dead branch -> clears branchContext & grants 24h grace) and backlog item (blk_b1 -> in_progress)
  const restProp = await restoreDiscardBlockItem(blockId, 'spec_p4', {
    statePath,
    userConfigPath: configPath,
    now: new Date('2026-04-10T10:15:00.000Z'),
  });
  assert.equal(restProp.ok, true);
  assert.equal(restProp.proposal.status, 'proposed');
  assert.equal(restProp.proposal.branchContext, undefined, 'Stale deleted branch must be cleared on restore');
  assert.ok(restProp.proposal.restoredAt);

  const restBacklog = await restoreDiscardBlockItem(blockId, 'blk_b1', {
    statePath,
    userConfigPath: configPath,
    now: new Date('2026-04-10T10:15:30.000Z'),
  });
  assert.equal(restBacklog.ok, true);
  assert.equal(restBacklog.backlogItem.status, 'in_progress');
  assert.ok(restBacklog.backlogItem.restoredAt);
  // Confirm restoredAt survives readState() normalization!
  const reloadedBacklog = readState(statePath).backlog.repos[repoDir].items.find((i) => i.id === 'blk_b1');
  assert.equal(reloadedBacklog.status, 'in_progress');
  assert.equal(reloadedBacklog.restoredAt, restBacklog.backlogItem.restoredAt);

  // Restoring an item that previously incremented stats.discarded reverses stats.discarded cleanly
  const restNeg = await restoreDiscardBlockItem(blockId, 'spec_p2', {
    statePath,
    userConfigPath: configPath,
    now: new Date('2026-04-10T10:16:00.000Z'),
  });
  assert.equal(restNeg.ok, true);
  assert.equal(restNeg.state.stats.discarded, 0, 'Restoring negatively-rated discarded proposal must decrement stats.discarded');

  // 4. Batch applyToAll answers remaining pending item (spec_p3) and completes block
  assert.equal(restNeg.view.counts.pendingFeedbackItems, 1);
  const fbAll = await submitDiscardBlockFeedback(
    blockId,
    { applyToAll: true, reasonId: 'wrong_scope', note: 'Handled by docs tool' },
    { statePath, userConfigPath: configPath, now: new Date('2026-04-10T10:17:00.000Z') },
  );
  assert.equal(fbAll.ok, true);
  assert.equal(fbAll.updatedItems.length, 1);
  assert.equal(fbAll.updatedItems[0].itemId, 'spec_p3');
  assert.ok(fbAll.block.feedbackSubmittedAt);
  assert.equal(fbAll.view.discardBlocks.length, 0, 'Completed block leaves active discardBlocks');
  assert.equal(fbAll.view.recentCompletedDiscardBlocks.length, 1);
  assert.equal(fbAll.view.counts.pendingFeedbackItems, 0);

  // 5. Dismiss another block cleanly
  const block2Applied = applyValidityDiscardBlock(
    fbAll.state,
    [
      {
        itemId: 'spec_p4',
        kind: 'proposal',
        category: 'branch_gone',
        reason: 'Force dismiss test',
        repoPath: repoDir,
        forceBranchGone: false,
      },
    ],
    // Advance clock past 24h restore grace so spec_p4 can be discarded again
    { now: new Date('2026-04-12T10:00:00.000Z') },
  );
  writeState(block2Applied.state, statePath);
  const viewBeforeDismiss = buildViewPayload(block2Applied.state, cfg);
  assert.equal(viewBeforeDismiss.discardBlocks.length, 1);
  const disRes = await dismissDiscardBlock(block2Applied.block.id, {
    statePath,
    userConfigPath: configPath,
  });
  assert.equal(disRes.ok, true);
  assert.equal(disRes.view.discardBlocks.length, 0);
  assert.equal(disRes.view.counts.pendingFeedbackBlocks, 0);
});

test('HTTP server validity-check & discard-block routes enforce CSRF, support budget validityCheckMinutes, and triggerValidityCheck cadence', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'srv-repo');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });

  const st = emptyState();
  st.proposals = [
    makeProposal('spec_srv_1', { repoName: 'srv-repo', repoPath: repoDir, title: 'Add healthz metrics' }),
    makeProposal('spec_srv_2', { repoName: 'srv-repo', repoPath: repoDir, title: 'Add cache TTL config' }),
  ];
  writeState(st, statePath);

  let validityAgyCalls = 0;
  const srv = createSpeculativeServer({
    statePath,
    userConfigPath: configPath,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    // Intentionally NO Gemini API key: validity checks run via agy --print while ambient scans still require Decisions auth
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: async () => {
      validityAgyCalls += 1;
      return makeMockAgyValidityEnvelope([
        {
          itemId: 'spec_srv_1',
          kind: 'proposal',
          category: 'already_implemented',
          reason: 'Metrics endpoint already exists.',
          evidence: 'server.js',
        },
        {
          itemId: 'spec_srv_2',
          kind: 'proposal',
          category: 'obsolete_direction',
          reason: 'Cache layer removed.',
          evidence: 'cache.js',
        },
      ]);
    },
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const csrf = { 'x-speculative-csrf': srv.csrfToken };

  try {
    // 1. CSRF check on /api/validity-check
    const noCsrf = await httpRequest(port, '/api/validity-check', { method: 'POST', body: {} });
    assert.equal(noCsrf.status, 403);

    // 2. Update validityCheckMinutes via /api/budget (and validate bounds)
    const badBudget = await httpRequest(port, '/api/budget', {
      method: 'POST',
      headers: csrf,
      body: { validityCheckMinutes: 999 },
    });
    assert.equal(badBudget.status, 400);

    const disableBudget = await httpRequest(port, '/api/budget', {
      method: 'POST',
      headers: csrf,
      body: { validityCheckMinutes: 0 },
    });
    assert.equal(disableBudget.status, 200);
    assert.equal(disableBudget.json.view.budget.validityCheckMinutes, 0);
    assert.equal(disableBudget.json.view.validityCheck.enabled, false);
    assert.equal(
      srv.triggerValidityCheck({ reason: 'cadence' }),
      false,
      'validityCheckMinutes=0 must disable automatic triggerValidityCheck',
    );

    const enableBudget = await httpRequest(port, '/api/budget', {
      method: 'POST',
      headers: csrf,
      body: { validityCheckMinutes: 12, validityCheckEnabled: true },
    });
    assert.equal(enableBudget.status, 200);
    assert.equal(enableBudget.json.view.budget.validityCheckMinutes, 12);
    assert.equal(enableBudget.json.view.policy.validityCheckMinutes, 12);
    assert.equal(enableBudget.json.view.validityCheck.enabled, true);

    // 3. Manual POST /api/validity-check creates discard block (with zero Gemini API key!)
    assert.equal(
      srv.triggerAmbientScan({ reason: 'test', force: true }),
      false,
      'Ambient scan must still require Gemini Decisions API key',
    );
    const runRes = await httpRequest(port, '/api/validity-check', {
      method: 'POST',
      headers: csrf,
      body: { force: true },
    });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.json.ok, true);
    assert.equal(runRes.json.discardedCount, 2);
    assert.equal(validityAgyCalls, 1);
    const blockId = runRes.json.block.id;
    assert.equal(runRes.json.view.discardBlocks.length, 1);
    assert.equal(runRes.json.view.counts.pendingFeedbackItems, 2);

    // Cadence gating blocks immediate re-trigger after check just ran
    assert.equal(srv.triggerValidityCheck({ reason: 'cadence' }), false);

    // 4. Restore one item over HTTP
    const restoreNoCsrf = await httpRequest(
      port,
      `/api/discard-blocks/${blockId}/items/spec_srv_2/restore`,
      { method: 'POST', body: {} },
    );
    assert.equal(restoreNoCsrf.status, 403);

    const restoreRes = await httpRequest(
      port,
      `/api/discard-blocks/${blockId}/items/spec_srv_2/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.proposal.status, 'proposed');
    assert.equal(restoreRes.json.view.counts.pendingFeedbackItems, 1);

    // Duplicate restore returns 409 with fresh view for stale second-tab reconciliation
    const restoreAgain = await httpRequest(
      port,
      `/api/discard-blocks/${blockId}/items/spec_srv_2/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(restoreAgain.status, 409);
    assert.equal(restoreAgain.json.code, 'ALREADY_RESTORED');
    assert.ok(restoreAgain.json.view && typeof restoreAgain.json.view === 'object');
    assert.equal(restoreAgain.json.view.counts.pendingFeedbackItems, 1);

    // 5. Submit feedback on remaining item over HTTP
    const fbRes = await httpRequest(port, `/api/discard-blocks/${blockId}/feedback`, {
      method: 'POST',
      headers: csrf,
      body: { itemId: 'spec_srv_1', reasonId: 'built_myself', note: 'Merged yesterday' },
    });
    assert.equal(fbRes.status, 200);
    assert.equal(fbRes.json.view.discardBlocks.length, 0);
    assert.equal(fbRes.json.view.counts.pendingFeedbackItems, 0);

    // 6. Dismiss block over HTTP
    const disRes = await httpRequest(port, `/api/discard-blocks/${blockId}/dismiss`, {
      method: 'POST',
      headers: csrf,
      body: {},
    });
    assert.equal(disRes.status, 200);
    assert.ok(disRes.json.block.dismissedAt);

    // Unknown block returns 404
    const missing = await httpRequest(port, '/api/discard-blocks/vblk_missing/dismiss', {
      method: 'POST',
      headers: csrf,
      body: {},
    });
    assert.equal(missing.status, 404);
  } finally {
    await srv.close();
  }
});

test('hooks emit SessionStart pending-feedback notice, pass triggerValidityCheck on PreInvocation/Stop, and CLI drives full validity & feedback workflow', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'cli-repo');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');
  const env = { GEMINI_NO_KEYRING: '1' };

  // Seed state with 2 proposals
  const seed = emptyState(new Date('2026-04-10T09:00:00.000Z'));
  seed.proposals = [
    makeProposal('spec_cli_1', { repoName: 'cli-repo', repoPath: repoDir, title: 'Add JSONL exporter' }),
    makeProposal('spec_cli_2', { repoName: 'cli-repo', repoPath: repoDir, title: 'Add webhook retries' }),
  ];
  // Set lastScanAt 11 minutes ago (and NO Gemini API key): full scan does NOT spawn,
  // yet validity-check --quiet DOES spawn without requiring a Gemini API key!
  seed.lastScanAt = '2026-04-10T09:49:00.000Z';
  writeState(seed, statePath);

  // 1. Stop hook without running daemon spawns validity-check --quiet with zero Gemini API key (while ambient scan stays off)
  const spawnedArgs = [];
  const stopRes = await handleHookEvent(
    'stop',
    JSON.stringify({ conversationId: 'conv-111111111111', cwd: repoDir, lastUserInput: 'shipped exporter' }),
    {
      statePath,
      userConfigPath: configPath,
      env,
      now: new Date('2026-04-10T10:00:00.000Z'),
      notify: false,
      spawnFn: (_bin, args) => {
        spawnedArgs.push(args);
        return { on() {}, unref() {} };
      },
    },
  );
  assert.equal(stopRes.spawnedScan, false);
  assert.equal(stopRes.spawnedValidityCheck, true);
  assert.ok(spawnedArgs.some((a) => a.includes('validity-check') && a.includes('--quiet')));

  // 2. CLI budget --validity-interval 7
  const run = async (argv, extraIo = {}) => {
    const out = [];
    const err = [];
    const code = await runCli(argv, {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      env,
      notify: false,
      ...extraIo,
    });
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  };

  const bRes = await run([
    'budget',
    '--validity-interval',
    '7',
    '--no-drain',
    '--json',
    '--state',
    statePath,
    '--config',
    configPath,
  ]);
  assert.equal(bRes.code, 0);
  assert.equal(JSON.parse(bRes.stdout).budget.validityCheckMinutes, 7);

  // 3. CLI validity-check --force --json discards BOTH proposals (leaving 0 active proposals!) without Gemini API key
  const vcRes = await run(
    ['validity-check', '--force', '--json', '--state', statePath, '--config', configPath],
    {
      agyExecImpl: async () =>
        makeMockAgyValidityEnvelope([
          {
            itemId: 'spec_cli_1',
            kind: 'proposal',
            category: 'already_implemented',
            reason: 'JSONL exporter was implemented.',
            evidence: 'exporter.js',
          },
          {
            itemId: 'spec_cli_2',
            kind: 'proposal',
            category: 'superseded',
            reason: 'Replaced by queue-backed delivery.',
            evidence: 'queue.js',
          },
        ]),
    },
  );
  assert.equal(vcRes.code, 0);
  const vcJson = JSON.parse(vcRes.stdout);
  assert.equal(vcJson.discardedCount, 2);
  const blockId = vcJson.block.id;

  // 4. SessionStart hook emits pending feedback notice EVEN WHEN active proposals === 0!
  const ssRes = await handleHookEvent('session-start', JSON.stringify({ cwd: repoDir }), {
    statePath,
    userConfigPath: configPath,
    env,
    now: new Date('2026-04-10T10:05:00.000Z'),
  });
  const injected = ssRes.stdout?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(
    injected.includes('2 discarded ideas awaiting feedback'),
    `Expected SessionStart feedback notice, got: ${injected}`,
  );

  // 5. CLI status & feedback list / submit / restore / dismiss
  const stRes = await run(['status', '--state', statePath, '--config', configPath]);
  assert.equal(stRes.code, 0);
  assert.ok(stRes.stdout.includes('validity check 7m'));
  assert.ok(stRes.stdout.includes('2 awaiting feedback'));
  assert.ok(stRes.stdout.includes(blockId));

  const flRes = await run(['feedback', 'list', '--json', '--state', statePath, '--config', configPath]);
  assert.equal(flRes.code, 0);
  assert.equal(JSON.parse(flRes.stdout).discardBlocks.length, 1);

  const fs1 = await run([
    'feedback',
    'submit',
    blockId,
    '--item',
    'spec_cli_1',
    '--reason',
    'built_myself',
    '--note',
    'Finished in earlier commit',
    '--json',
    '--state',
    statePath,
    '--config',
    configPath,
  ]);
  assert.equal(fs1.code, 0);
  assert.equal(JSON.parse(fs1.stdout).updatedItems.length, 1);

  const fr1 = await run([
    'feedback',
    'restore',
    blockId,
    'spec_cli_2',
    '--json',
    '--state',
    statePath,
    '--config',
    configPath,
  ]);
  assert.equal(fr1.code, 0);
  assert.equal(JSON.parse(fr1.stdout).proposal.status, 'proposed');

  const fd1 = await run([
    'feedback',
    'dismiss',
    blockId,
    '--json',
    '--state',
    statePath,
    '--config',
    configPath,
  ]);
  assert.equal(fd1.code, 0);
  assert.ok(JSON.parse(fd1.stdout).block.dismissedAt);

  // Test updateSpeculativeBudget directly with invalid boolean
  assert.throws(() => updateSpeculativeBudget({ validityCheckEnabled: 'yes' }, { statePath, userConfigPath: configPath }));

  // Test evaluateBacklogValidity fails closed when agy binary is unavailable
  const noAgyRes = await evaluateBacklogValidity(
    { proposals: [makeProposal('spec_x')], backlogItems: [] },
    {
      env: { PATH: '', SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK: '1', GEMINI_NO_KEYRING: '1' },
      existsSyncImpl: () => false,
    },
  );
  assert.equal(noAgyRes.ok, false);
  assert.equal(noAgyRes.status, 'unconfigured');
});

test('Stage B UI contract & end-to-end HTTP flow: served HTML exposes validity trigger, grouped discard block, cadence input, IME-safe submit, and draft preservation', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'ui-flow-repo');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });

  const st = emptyState();
  st.proposals = [
    makeProposal('spec_ui_1', { repoName: 'ui-flow-repo', repoPath: repoDir, title: 'Add OAuth PKCE flow' }),
    makeProposal('spec_ui_2', { repoName: 'ui-flow-repo', repoPath: repoDir, title: 'Add dark mode toggle' }),
    makeProposal('spec_ui_3', { repoName: 'ui-flow-repo', repoPath: repoDir, title: 'Add CSV export' }),
  ];
  writeState(st, statePath);

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath: configPath,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: async () =>
      makeMockAgyValidityEnvelope([
        {
          itemId: 'spec_ui_1',
          kind: 'proposal',
          category: 'already_implemented',
          reason: 'PKCE auth was merged on main.',
          evidence: 'src/auth.mjs',
        },
        {
          itemId: 'spec_ui_2',
          kind: 'proposal',
          category: 'superseded',
          reason: 'Replaced by system color-scheme theme.',
          evidence: 'ui/styles.css',
          supersededBy: 'System light-dark() tokens',
        },
        {
          itemId: 'spec_ui_3',
          kind: 'proposal',
          category: 'obsolete_direction',
          reason: 'Export moved to JSONL.',
          evidence: 'src/export.mjs',
        },
      ]),
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();

  try {
    // 1. Fetch served HTML and verify CSRF injection + Stage B UI contract
    const htmlRes = await httpRequest(port, '/', { method: 'GET' });
    assert.equal(htmlRes.status, 200);
    const html = htmlRes.raw;

    const csrfMatch = html.match(/<meta name="speculative-csrf" content="([^"]+)">/);
    assert.ok(csrfMatch && csrfMatch[1] === srv.csrfToken, 'Expected injected CSRF token in served HTML');
    const csrf = { 'x-speculative-csrf': csrfMatch[1] };

    // Valid JS syntax across inline <script>
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0]), 'Inline UI script must parse cleanly');

    // No innerHTML XSS sinks
    assert.doesNotMatch(html, /\.innerHTML\b/, 'UI must render dynamic data via textContent/el(), never innerHTML');

    // Core Stage B DOM elements & placement order
    assert.match(html, /id="btn-check-validity"/);
    assert.match(html, /Check validity/);
    assert.match(html, /id="discard-blocks-section"/);
    assert.match(html, /id="cap-validity-interval"[^>]*name="validityCheckMinutes"[^>]*min="0"[^>]*max="180"/);
    assert.match(html, /id="hiw-validity-min"/);

    const proposalsIdx = html.indexOf('id="proposals-section"');
    const discardBlocksIdx = html.indexOf('id="discard-blocks-section"');
    const staleIdx = html.indexOf('id="stale-section"');
    assert.ok(proposalsIdx > 0 && discardBlocksIdx > proposalsIdx && staleIdx > discardBlocksIdx,
      'discard-blocks-section must appear between proposals-section and stale-section');

    // Header keeps Scan now as sole primary CTA
    const topbarMatch = html.match(/<header class="topbar">([\s\S]*?)<\/header>/);
    assert.ok(topbarMatch);
    assert.equal((topbarMatch[1].match(/class="primary"/g) || []).length, 1, 'Scan now must remain sole primary CTA in topbar');

    // Endpoint wiring, IME-safe submit, labels, and polling draft preservation
    assert.ok(html.includes('/api/validity-check'));
    assert.ok(html.includes('/api/discard-blocks/'));
    assert.ok(html.includes('applyToAll'));
    assert.ok(html.includes('ev.isComposing || ev.keyCode === 229'));
    assert.ok(html.includes("enterkeyhint: 'done'"));
    assert.ok(html.includes('Discarded · No longer valid'));
    assert.ok(html.includes('Skip feedback'));
    assert.ok(html.includes('Apply to all'));
    assert.ok(html.includes('Save feedback'));
    assert.ok(html.includes('Restore'));
    assert.ok(html.includes('Restored to active list (protected 24h)'));
    assert.ok(html.includes('discardFeedbackDrafts'));
    assert.ok(html.includes('computeDiscardBlocksSignature'));
    assert.ok(html.includes('captureDiscardFocusState'));
    assert.ok(html.includes('restoreDiscardFocusState'));
    for (const label of [
      'Already built',
      'Superseded',
      'Branch removed',
      'Direction changed',
      'Duplicate',
      'Non-buildable',
    ]) {
      assert.ok(html.includes(label), `Missing plain-English discard category label: ${label}`);
    }

    // 2. End-to-end HTTP flow using CSRF token extracted from served HTML
    const budgetRes = await httpRequest(port, '/api/budget', {
      method: 'POST',
      headers: csrf,
      body: { validityCheckMinutes: 15 },
    });
    assert.equal(budgetRes.status, 200);
    assert.equal(budgetRes.json.view.budget.validityCheckMinutes, 15);
    assert.equal(budgetRes.json.view.policy.validityCheckMinutes, 15);
    assert.equal(budgetRes.json.view.validityCheck.intervalMinutes, 15);

    const vcRes = await httpRequest(port, '/api/validity-check', {
      method: 'POST',
      headers: csrf,
      body: { force: true },
    });
    assert.equal(vcRes.status, 200);
    assert.equal(vcRes.json.ok, true);
    assert.equal(vcRes.json.discardedCount, 3);
    assert.equal(vcRes.json.view.validityCheck.checking, false);
    assert.equal(vcRes.json.view.ambient.validityChecking, false);
    const blockId = vcRes.json.block.id;

    // GET /api/state serves populated discardBlocks + discardFeedbackReasons
    const stateRes = await httpRequest(port, '/api/state', { method: 'GET' });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.json.discardBlocks.length, 1);
    assert.equal(stateRes.json.discardBlocks[0].pendingCount, 3);
    assert.equal(stateRes.json.counts.pendingFeedbackBlocks, 1);
    assert.equal(stateRes.json.counts.pendingFeedbackItems, 3);
    assert.equal(stateRes.json.discardFeedbackReasons.length, 6);

    // Restore one item -> pendingCount becomes 2 (batch bar still applicable)
    const restRes = await httpRequest(
      port,
      `/api/discard-blocks/${encodeURIComponent(blockId)}/items/spec_ui_2/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(restRes.status, 200);
    assert.equal(restRes.json.view.discardBlocks[0].pendingCount, 2);
    assert.equal(restRes.json.view.discardBlocks[0].restoredCount, 1);

    // Batch applyToAll feedback resolves the remaining 2 items and completes the block
    const batchRes = await httpRequest(
      port,
      `/api/discard-blocks/${encodeURIComponent(blockId)}/feedback`,
      {
        method: 'POST',
        headers: csrf,
        body: { applyToAll: true, reasonId: 'built_myself', note: 'Merged directly' },
      },
    );
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.updatedItems.length, 2);
    assert.equal(batchRes.json.view.discardBlocks.length, 0);
    assert.equal(batchRes.json.view.counts.pendingFeedbackItems, 0);
  } finally {
    await srv.close();
  }
});

test('Fix 1: validity cadence is independent of lastScanAt/decisionCalls and respects disk lastValidityCheckAt updates/clears', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'cadence-repo');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });

  const nowMs = Date.now();
  const oneMinAgoIso = new Date(nowMs - 60_000).toISOString();
  const thirtyMinAgoIso = new Date(nowMs - 30 * 60_000).toISOString();

  const st = emptyState(new Date(nowMs));
  st.lastScanAt = oneMinAgoIso;
  st.lastValidityCheckAt = thirtyMinAgoIso;
  // Exhaust decisionCalls completely while ideatorCalls/tokens remain available
  st.dailyUsage.decisionCalls = 9999;
  st.proposals = [
    makeProposal('spec_cad_1', { repoName: 'cadence-repo', repoPath: repoDir, title: 'Add health metrics' }),
  ];
  writeState(st, statePath);

  let fetchCalls = 0;
  const srv = createSpeculativeServer({
    statePath,
    userConfigPath: configPath,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    // Also proves automatic cadence triggerValidityCheck runs with ZERO Gemini API key!
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: async () => {
      fetchCalls += 1;
      return makeMockAgyValidityEnvelope([]);
    },
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const csrf = { 'x-speculative-csrf': srv.csrfToken };

  try {
    // 1. Overdue validity (30m ago) triggers even though lastScanAt is 1m ago and decisionCalls is exhausted
    const viewBefore = srv.getView();
    assert.equal(
      viewBefore.validityCheck.nextCheckAt,
      new Date(Date.parse(thirtyMinAgoIso) + 10 * 60_000).toISOString(),
      'nextCheckAt must derive from disk lastValidityCheckAt, not lastScanAt',
    );
    assert.equal(
      srv.triggerValidityCheck({ reason: 'cadence' }),
      true,
      'Overdue validity check must trigger despite recent lastScanAt and exhausted decisionCalls',
    );

    // Wait for debounced cadence execution (60ms timer + fast mock fetch)
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(fetchCalls, 1, 'Cadence validity check must execute LLM call');

    // Immediately after run, cadence blocks re-trigger
    assert.equal(srv.triggerValidityCheck({ reason: 'cadence' }), false);

    // 2. Backdate state.lastValidityCheckAt on disk to 30m ago -> stale in-memory lastValidityMs must NOT override disk
    const onDisk = readState(statePath);
    onDisk.lastValidityCheckAt = thirtyMinAgoIso;
    onDisk.lastValidityCheckHash = '';
    onDisk.lastScanAt = new Date().toISOString();
    writeState(onDisk, statePath);

    const viewAfterBackdate = srv.getView();
    assert.equal(
      viewAfterBackdate.validityCheck.nextCheckAt,
      new Date(Date.parse(thirtyMinAgoIso) + 10 * 60_000).toISOString(),
      'Backdated disk lastValidityCheckAt must not be masked by stale in-memory lastValidityMs',
    );
    assert.equal(
      srv.triggerValidityCheck({ reason: 'cadence' }),
      true,
      'Backdated disk lastValidityCheckAt must make cadence trigger due immediately',
    );
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(fetchCalls, 2);

    // 3. Clearing lastValidityCheckAt to null on disk -> due immediately
    const clearedDisk = readState(statePath);
    clearedDisk.lastValidityCheckAt = null;
    clearedDisk.lastValidityCheckHash = '';
    writeState(clearedDisk, statePath);
    assert.equal(srv.getView().validityCheck.nextCheckAt, null);
    assert.equal(srv.triggerValidityCheck({ reason: 'cadence' }), true);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(fetchCalls, 3);

    // 4. Exhausting ideatorCalls stops automatic cadence triggers
    const cappedDisk = readState(statePath);
    cappedDisk.lastValidityCheckAt = null;
    cappedDisk.dailyUsage.ideatorCalls = 999;
    writeState(cappedDisk, statePath);
    assert.equal(
      srv.triggerValidityCheck({ reason: 'cadence' }),
      false,
      'Exhausted ideatorCallsRemaining must pause automatic cadence validity checks',
    );

    // Clear all proposals resets disk lastValidityCheckAt as well
    const clearRes = await httpRequest(port, '/api/proposals/clear', {
      method: 'POST',
      headers: csrf,
      body: {},
    });
    assert.equal(clearRes.status, 200);
    assert.equal(readState(statePath).lastValidityCheckAt, null);
  } finally {
    await srv.close();
  }
});

test('Fix 2: concurrent POST /api/validity-check and direct runValidityCheck coalesce into a single in-flight LLM call', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'coalesce-repo');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });

  const st = emptyState();
  st.proposals = [
    makeProposal('spec_coal_1', { repoName: 'coalesce-repo', repoPath: repoDir, title: 'Add retry backoff' }),
  ];
  writeState(st, statePath);

  let fetchCalls = 0;
  let releaseFetch = null;
  let fetchStartedResolve = null;
  const fetchStarted = new Promise((r) => {
    fetchStartedResolve = r;
  });

  const delayedAgyExec = async () => {
    fetchCalls += 1;
    fetchStartedResolve?.();
    await new Promise((resolve) => {
      releaseFetch = resolve;
    });
    return makeMockAgyValidityEnvelope([
      {
        itemId: 'spec_coal_1',
        kind: 'proposal',
        category: 'already_implemented',
        reason: 'Retry backoff already landed.',
        evidence: 'src/retry.js',
      },
    ]);
  };

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath: configPath,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: delayedAgyExec,
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const csrf = { 'x-speculative-csrf': srv.csrfToken };

  try {
    const req1Promise = httpRequest(port, '/api/validity-check', {
      method: 'POST',
      headers: csrf,
      body: { force: true },
    });
    await fetchStarted;

    // While req1 is in flight, fire a concurrent manual POST AND a cadence trigger
    const req2Promise = httpRequest(port, '/api/validity-check', {
      method: 'POST',
      headers: csrf,
      body: { force: true },
    });
    assert.equal(
      srv.triggerValidityCheck({ reason: 'cadence', force: true }),
      false,
      'triggerValidityCheck must not fire duplicate check while manual check is in flight',
    );

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, 1, 'Exactly 1 LLM call must be in flight across concurrent requests');

    releaseFetch();
    const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(res1.json.ok, true);
    assert.equal(res2.json.ok, true);
    assert.equal(res1.json.discardedCount, 1);
    assert.equal(res2.json.discardedCount, 1);
    assert.equal(res2.json.coalesced, true);
    assert.equal(res1.json.view.validityCheck.checking, false);
    assert.equal(res1.json.view.ambient.validityChecking, false);
    assert.equal(res2.json.view.validityCheck.checking, false);
    assert.equal(res2.json.view.ambient.validityChecking, false);
    assert.equal(fetchCalls, 1, 'Concurrent POST /api/validity-check calls must make exactly 1 LLM call');
  } finally {
    await srv.close();
  }

  // Also verify direct runner.mjs single-flight coalescing on the same statePath
  const directState = emptyState();
  directState.proposals = [
    makeProposal('spec_coal_2', { repoName: 'coalesce-repo', repoPath: repoDir, title: 'Add trace IDs' }),
  ];
  writeState(directState, statePath);
  let directCalls = 0;
  let releaseDirect = null;
  let directStartedResolve = null;
  const directStarted = new Promise((r) => {
    directStartedResolve = r;
  });
  const directAgyExec = async () => {
    directCalls += 1;
    directStartedResolve?.();
    await new Promise((resolve) => {
      releaseDirect = resolve;
    });
    return makeMockAgyValidityEnvelope([]);
  };
  const p1 = runValidityCheck({
    statePath,
    userConfigPath: configPath,
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: directAgyExec,
    sessions: [],
    force: true,
  });
  await directStarted;
  const p2 = runValidityCheck({
    statePath,
    userConfigPath: configPath,
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: directAgyExec,
    sessions: [],
    force: true,
  });
  releaseDirect();
  const [d1, d2] = await Promise.all([p1, p2]);
  assert.equal(directCalls, 1);
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
  assert.equal(d2.coalesced, true);
});

test('Fix 3, 4 & 5: restore cleans feedback history/stats, non-string note returns 400 INVALID_NOTE, Skip feedback exposes Settings recovery, and empty filter dot stays hidden', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'hardening-repo');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });

  fs.writeFileSync(
    configPath,
    JSON.stringify({ backlog: { registeredRepos: [{ path: repoDir, name: 'hardening-repo' }] } }),
    'utf8',
  );

  const st = emptyState(new Date('2026-04-10T10:00:00.000Z'));
  st.proposals = [
    makeProposal('spec_h1', { repoName: 'hardening-repo', repoPath: repoDir, title: 'Add negative feedback restore check' }),
    makeProposal('spec_h2', { repoName: 'hardening-repo', repoPath: repoDir, title: 'Recover after skip feedback' }),
  ];
  st.backlog = {
    repos: {
      [repoDir]: {
        repoPath: repoDir,
        repoName: 'hardening-repo',
        items: [
          {
            id: 'blk_h1',
            key: 'recover-backlog',
            title: 'Backlog item recoverable after skip feedback',
            status: 'todo',
            priority: 1,
          },
        ],
      },
    },
  };
  const applied = applyValidityDiscardBlock(
    st,
    [
      {
        itemId: 'spec_h1',
        kind: 'proposal',
        category: 'obsolete_direction',
        reason: 'Superseded by simpler design.',
        repoPath: repoDir,
      },
      {
        itemId: 'spec_h2',
        kind: 'proposal',
        category: 'already_implemented',
        reason: 'Already handled.',
        repoPath: repoDir,
      },
      {
        itemId: 'blk_h1',
        kind: 'backlog',
        category: 'already_implemented',
        reason: 'Already shipped.',
        repoPath: repoDir,
      },
    ],
    { now: new Date('2026-04-10T10:05:00.000Z'), checkedProposals: 2, checkedBacklogItems: 1 },
  );
  const blockId = applied.block.id;
  writeState(applied.state, statePath);

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath: configPath,
    brainDir,
    ambient: false,
    env: { GEMINI_API_KEY: 'test-hardening-key-1234567890' },
  });
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const csrf = { 'x-speculative-csrf': srv.csrfToken };

  try {
    // 1. Non-string note returns HTTP 400 INVALID_NOTE across single item, items[], and applyToAll
    for (const badBody of [
      { itemId: 'spec_h1', reasonId: 'low_priority', note: 12345 },
      { itemId: 'spec_h1', reasonId: 'low_priority', note: { text: 'obj' } },
      { applyToAll: true, reasonId: 'low_priority', note: ['arr'] },
      { items: [{ itemId: 'spec_h1', reasonId: 'low_priority', note: true }] },
    ]) {
      const badRes = await httpRequest(port, `/api/discard-blocks/${blockId}/feedback`, {
        method: 'POST',
        headers: csrf,
        body: badBody,
      });
      assert.equal(badRes.status, 400);
      assert.equal(badRes.json.code, 'INVALID_NOTE');
    }

    // 2. Submit negative feedback on spec_h1 -> tags state.history with discardBlockId & validityItemKind
    const fbRes = await httpRequest(port, `/api/discard-blocks/${blockId}/feedback`, {
      method: 'POST',
      headers: csrf,
      body: { itemId: 'spec_h1', reasonId: 'low_priority', note: 'Not worth doing right now' },
    });
    assert.equal(fbRes.status, 200);
    const afterFb = readState(statePath);
    assert.equal(afterFb.stats.discarded, 1);
    assert.equal(afterFb.stats.validityFeedbackSubmitted, 1);
    const histEntry = afterFb.history.find((h) => h.id === 'spec_h1' && h.discardBlockId === blockId);
    assert.ok(histEntry, 'History entry must be tagged with discardBlockId');
    assert.equal(histEntry.validityItemKind, 'proposal');

    const cfg = loadConfig({ userConfigPath: configPath });
    const summaryBeforeRestore = buildFeedbackSummary(afterFb, cfg);
    assert.ok(summaryBeforeRestore.recentDiscardReasons.some((r) => r.title.includes('negative feedback restore check')));
    assert.equal(summaryBeforeRestore.validityFeedback.length, 1);

    // 3. Restore spec_h1 -> removes history entry, decrements stats.discarded & stats.validityFeedbackSubmitted, cleans feedback summary
    const restFbRes = await httpRequest(
      port,
      `/api/discard-blocks/${blockId}/items/spec_h1/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(restFbRes.status, 200);
    const afterRestore = readState(statePath);
    assert.equal(afterRestore.stats.discarded, 0);
    assert.equal(afterRestore.stats.validityFeedbackSubmitted, 0);
    assert.equal(
      afterRestore.history.some((h) => h.id === 'spec_h1' && h.discardBlockId === blockId),
      false,
      'Restoring an answered discard block item must remove its history entry',
    );
    const restoredBlockItem = afterRestore.discardBlocks[0].items.find((i) => i.itemId === 'spec_h1');
    assert.ok(restoredBlockItem.restoredAt);
    assert.equal(restoredBlockItem.feedbackAt, null);
    assert.equal(restoredBlockItem.feedbackReasonId, null);
    assert.equal(restoredBlockItem.feedbackNote, '');

    const summaryAfterRestore = buildFeedbackSummary(afterRestore, cfg);
    assert.equal(
      summaryAfterRestore.recentDiscardReasons.some((r) => r.title.includes('negative feedback restore check')),
      false,
      'Restored idea must not pollute recentDiscardReasons',
    );
    assert.equal(summaryAfterRestore.validityFeedback.length, 0);

    // 4. Dismiss block ("Skip feedback") -> hides active discardBlocks, exposes recentValidityDiscardedItems for BOTH proposal & backlog
    const disRes = await httpRequest(port, `/api/discard-blocks/${blockId}/dismiss`, {
      method: 'POST',
      headers: csrf,
      body: {},
    });
    assert.equal(disRes.status, 200);
    assert.equal(disRes.json.view.discardBlocks.length, 0);
    const recoverable = disRes.json.view.recentValidityDiscardedItems;
    assert.equal(recoverable.length, 2);
    const recProp = recoverable.find((it) => it.kind === 'proposal' && it.itemId === 'spec_h2');
    const recBacklog = recoverable.find((it) => it.kind === 'backlog' && it.itemId === 'blk_h1');
    assert.ok(recProp && recProp.blockId === blockId && recProp.repoName === 'hardening-repo' && recProp.discardedAt);
    assert.ok(recBacklog && recBacklog.blockId === blockId && recBacklog.repoName === 'hardening-repo' && recBacklog.discardedAt);

    // Restore both via the Settings recovery endpoint
    const recPropRestore = await httpRequest(
      port,
      `/api/discard-blocks/${blockId}/items/spec_h2/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(recPropRestore.status, 200);
    assert.equal(recPropRestore.json.proposal.status, 'proposed');
    assert.equal(recPropRestore.json.view.recentValidityDiscardedItems.length, 1);

    const recBacklogRestore = await httpRequest(
      port,
      `/api/discard-blocks/${blockId}/items/blk_h1/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(recBacklogRestore.status, 200);
    assert.equal(recBacklogRestore.json.backlogItem.status, 'todo');
    assert.equal(recBacklogRestore.json.view.recentValidityDiscardedItems.length, 0);

    // 5. Served UI HTML contract: Settings restore recovery + hidden/empty filter CSS prevents stray dot
    const htmlRes = await httpRequest(port, '/', { method: 'GET' });
    assert.equal(htmlRes.status, 200);
    const html = htmlRes.raw;
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0]), 'Inline UI script must parse cleanly');
    assert.doesNotMatch(html, /\.innerHTML\b/);
    assert.ok(html.includes('recentValidityDiscardedItems'));
    assert.ok(html.includes('restore-resolved-item'));
    assert.match(html, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
    assert.match(html, /\.repo-filter-bar:empty/);
    assert.ok(html.includes('allRepos.size < 2'));
  } finally {
    await srv.close();
  }
});

test('Round 2 Fix: hook fallback validity cadence runs independently of scanCooldownMinutes over 2h (5m/10m and 15m/10m on pre-invocation & stop)', async () => {
  const scenarios = [
    { event: 'pre-invocation', scanCooldownMinutes: 5, validityCheckMinutes: 10, expectedScans: 24, expectedValidity: 12 },
    { event: 'pre-invocation', scanCooldownMinutes: 15, validityCheckMinutes: 10, expectedScans: 8, expectedValidity: 12 },
    { event: 'stop', scanCooldownMinutes: 5, validityCheckMinutes: 10, expectedScans: 24, expectedValidity: 12 },
    { event: 'stop', scanCooldownMinutes: 15, validityCheckMinutes: 10, expectedScans: 8, expectedValidity: 12 },
  ];

  for (const sc of scenarios) {
    const tmp = makeTempDir('spec-hook-cadence-');
    const repoDir = path.join(tmp, 'cadence-hook-repo');
    initGitRepo(repoDir, 'main');
    const statePath = path.join(tmp, 'state.json');
    const configPath = path.join(tmp, 'config.json');
    const env = { GEMINI_API_KEY: 'test-hook-cadence-key-1234567890' };

    fs.writeFileSync(
      configPath,
      JSON.stringify({
        harvester: {
          autoScanWhileActive: true,
          autoScanOnStop: true,
          scanCooldownMinutes: sc.scanCooldownMinutes,
          validityCheckEnabled: true,
          validityCheckMinutes: sc.validityCheckMinutes,
        },
      }),
      'utf8',
    );

    const t0Ms = Date.parse('2026-04-10T10:00:00.000Z');
    const t0Iso = new Date(t0Ms).toISOString();
    const seed = emptyState(new Date(t0Ms));
    seed.lastScanAt = t0Iso;
    seed.lastScanByWorkspace = { [fs.realpathSync(repoDir)]: t0Iso };
    seed.lastValidityCheckAt = t0Iso;
    seed.proposals = [
      makeProposal('spec_hook_cad_1', {
        repoName: 'cadence-hook-repo',
        repoPath: repoDir,
        title: 'Keep auditing active proposal on independent cadence',
      }),
    ];
    writeState(seed, statePath);

    const scanMinutes = [];
    const validityMinutes = [];
    let simultaneousCount = 0;

    for (let minute = 1; minute <= 120; minute += 1) {
      const now = new Date(t0Ms + minute * 60_000);
      const spawnedThisTick = [];
      const payload =
        sc.event === 'pre-invocation'
          ? {
              conversationId: 'conv-cadence-22223333',
              workspacePaths: [repoDir],
              lastUserInput: `turn ${minute}`,
            }
          : {
              conversationId: 'conv-cadence-22223333',
              workspacePaths: [repoDir],
              lastUserInput: `turn ${minute}`,
              fullyIdle: true,
            };

      const res = await handleHookEvent(sc.event, JSON.stringify(payload), {
        statePath,
        userConfigPath: configPath,
        env,
        now,
        notify: false,
        spawnFn: (_bin, args) => {
          spawnedThisTick.push(args);
          return { on() {}, unref() {} };
        },
      });

      if (res.spawnedScan) {
        scanMinutes.push(minute);
        assert.ok(
          spawnedThisTick.some((a) => a.includes('scan') && a.includes('--quiet')),
          `Expected scan --quiet spawn at minute ${minute}`,
        );
      }
      if (res.spawnedValidityCheck) {
        validityMinutes.push(minute);
        assert.ok(
          spawnedThisTick.some((a) => a.includes('validity-check') && a.includes('--quiet')),
          `Expected validity-check --quiet spawn at minute ${minute}`,
        );
      }
      if (res.spawnedScan && res.spawnedValidityCheck) {
        simultaneousCount += 1;
      }

      if (res.spawnedScan || res.spawnedValidityCheck) {
        const latest = readState(statePath, now);
        const nowIso = now.toISOString();
        if (res.spawnedScan) {
          latest.lastScanAt = nowIso;
          latest.lastScanByWorkspace = {
            ...(latest.lastScanByWorkspace || {}),
            [fs.realpathSync(repoDir)]: nowIso,
          };
        }
        if (res.spawnedValidityCheck) {
          latest.lastValidityCheckAt = nowIso;
        }
        writeState(latest, statePath);
      }
    }

    assert.equal(
      scanMinutes.length,
      sc.expectedScans,
      `${sc.event} (${sc.scanCooldownMinutes}m/${sc.validityCheckMinutes}m) scan count mismatch: ${JSON.stringify(scanMinutes)}`,
    );
    assert.deepEqual(
      validityMinutes,
      [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120],
      `${sc.event} (${sc.scanCooldownMinutes}m/${sc.validityCheckMinutes}m) must spawn validity checks strictly every 10m`,
    );
    assert.equal(validityMinutes.length, sc.expectedValidity);
    assert.ok(
      simultaneousCount > 0,
      `${sc.event} (${sc.scanCooldownMinutes}m/${sc.validityCheckMinutes}m) must allow scan and validity-check to spawn on the same tick when both are due`,
    );
  }
});

test('Round 2 Polish: POST /api/validity-check returns checking=false, 409 conflict includes fresh view, CLI feedback list --all lists dismissed/completed blocks, and UI has skip-feedback hint & 409 reconciliation', async () => {
  const tmp = makeTempDir('spec-r2-polish-');
  const repoDir = path.join(tmp, 'polish-repo');
  initGitRepo(repoDir, 'main');
  const statePath = path.join(tmp, 'state.json');
  const configPath = path.join(tmp, 'config.json');
  const brainDir = path.join(tmp, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  const env = { GEMINI_API_KEY: 'test-r2-polish-key-1234567890' };

  const st = emptyState(new Date('2026-04-10T10:00:00.000Z'));
  st.proposals = [
    makeProposal('spec_p1', { repoName: 'polish-repo', repoPath: repoDir, title: 'Add streaming metrics' }),
    makeProposal('spec_p2', { repoName: 'polish-repo', repoPath: repoDir, title: 'Add query caching' }),
    makeProposal('spec_p3', { repoName: 'polish-repo', repoPath: repoDir, title: 'Add audit log export' }),
  ];
  writeState(st, statePath);

  let validityPass = 0;
  const srv = createSpeculativeServer({
    statePath,
    userConfigPath: configPath,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: async () => {
      validityPass += 1;
      if (validityPass === 1) {
        return makeMockAgyValidityEnvelope([
          {
            itemId: 'spec_p1',
            kind: 'proposal',
            category: 'already_implemented',
            reason: 'Streaming metrics already landed.',
            evidence: 'src/metrics.mjs',
          },
          {
            itemId: 'spec_p2',
            kind: 'proposal',
            category: 'superseded',
            reason: 'Superseded by shared cache.',
            evidence: 'src/cache.mjs',
          },
        ]);
      }
      return makeMockAgyValidityEnvelope([
        {
          itemId: 'spec_p3',
          kind: 'proposal',
          category: 'obsolete_direction',
          reason: 'Export moved out of scope.',
          evidence: 'docs/plan.md',
        },
      ]);
    },
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  const csrf = { 'x-speculative-csrf': srv.csrfToken };

  try {
    // 1. POST /api/validity-check clears checking flag BEFORE building response view
    const vc1 = await httpRequest(port, '/api/validity-check', {
      method: 'POST',
      headers: csrf,
      body: { force: true },
    });
    assert.equal(vc1.status, 200);
    assert.equal(vc1.json.ok, true);
    assert.equal(vc1.json.discardedCount, 2);
    assert.equal(vc1.json.view.validityCheck.checking, false);
    assert.equal(vc1.json.view.ambient.validityChecking, false);
    assert.equal(vc1.json.view.ambient.inFlightTokensApprox, 0);
    const block1Id = vc1.json.block.id;

    // 2. Restore spec_p1 -> 200; double-restore -> 409 WITH fresh view
    const rest1 = await httpRequest(
      port,
      `/api/discard-blocks/${encodeURIComponent(block1Id)}/items/spec_p1/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(rest1.status, 200);

    const restDup = await httpRequest(
      port,
      `/api/discard-blocks/${encodeURIComponent(block1Id)}/items/spec_p1/restore`,
      { method: 'POST', headers: csrf, body: {} },
    );
    assert.equal(restDup.status, 409);
    assert.equal(restDup.json.code, 'ALREADY_RESTORED');
    assert.ok(restDup.json.view && typeof restDup.json.view === 'object');
    assert.equal(restDup.json.view.counts.pendingFeedbackItems, 1);
    assert.ok(restDup.json.view.activeProposals.some((p) => p.id === 'spec_p1'));

    // 3. Feedback on already-restored item -> 409 WITH fresh view
    const fbRestored = await httpRequest(
      port,
      `/api/discard-blocks/${encodeURIComponent(block1Id)}/feedback`,
      {
        method: 'POST',
        headers: csrf,
        body: { itemId: 'spec_p1', reasonId: 'built_myself', note: 'Stale second tab' },
      },
    );
    assert.equal(fbRestored.status, 409);
    assert.equal(fbRestored.json.code, 'ITEM_RESTORED');
    assert.ok(fbRestored.json.view && typeof fbRestored.json.view === 'object');
    assert.equal(fbRestored.json.view.counts.pendingFeedbackItems, 1);

    // 4. Dismiss block1 so it becomes a dismissed block with spec_p2 still restorable
    const dis1 = await httpRequest(port, `/api/discard-blocks/${encodeURIComponent(block1Id)}/dismiss`, {
      method: 'POST',
      headers: csrf,
      body: {},
    });
    assert.equal(dis1.status, 200);

    // Create a second block and complete it via feedback to test completed status + 409 NO_PENDING_ITEMS
    const vc2 = await httpRequest(port, '/api/validity-check', {
      method: 'POST',
      headers: csrf,
      body: { force: true },
    });
    assert.equal(vc2.status, 200);
    assert.equal(vc2.json.view.validityCheck.checking, false);
    const block2Id = vc2.json.block.id;

    const fb2 = await httpRequest(port, `/api/discard-blocks/${encodeURIComponent(block2Id)}/feedback`, {
      method: 'POST',
      headers: csrf,
      body: { itemId: 'spec_p3', reasonId: 'low_priority' },
    });
    assert.equal(fb2.status, 200);

    const fb2Again = await httpRequest(port, `/api/discard-blocks/${encodeURIComponent(block2Id)}/feedback`, {
      method: 'POST',
      headers: csrf,
      body: { applyToAll: true, reasonId: 'low_priority' },
    });
    assert.equal(fb2Again.status, 409);
    assert.equal(fb2Again.json.code, 'NO_PENDING_ITEMS');
    assert.ok(fb2Again.json.view && typeof fb2Again.json.view === 'object');
    assert.equal(fb2Again.json.view.discardBlocks.length, 0);

    // 5. CLI `feedback list` vs `feedback list --all` (JSON + plain text + --help)
    const run = async (argv) => {
      const out = [];
      const err = [];
      const code = await runCli(argv, {
        stdout: (s) => out.push(s),
        stderr: (s) => err.push(s),
        env,
        notify: false,
      });
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    const helpRes = await run(['--help']);
    assert.equal(helpRes.code, 0);
    assert.ok(helpRes.stdout.includes('list [--all]'));

    const defaultList = await run(['feedback', 'list', '--json', '--state', statePath, '--config', configPath]);
    assert.equal(defaultList.code, 0);
    assert.equal(JSON.parse(defaultList.stdout).discardBlocks.length, 0);

    const allJsonRes = await run(['feedback', 'list', '--all', '--json', '--state', statePath, '--config', configPath]);
    assert.equal(allJsonRes.code, 0);
    const allJson = JSON.parse(allJsonRes.stdout);
    assert.equal(allJson.ok, true);
    assert.equal(allJson.includeAll, true);
    assert.equal(allJson.discardBlocks.length, 2);
    const dismissedBlk = allJson.discardBlocks.find((b) => b.id === block1Id);
    const completedBlk = allJson.discardBlocks.find((b) => b.id === block2Id);
    assert.ok(dismissedBlk && dismissedBlk.status === 'dismissed' && dismissedBlk.dismissedAt);
    assert.ok(dismissedBlk.items.some((it) => it.itemId === 'spec_p2'));
    assert.ok(completedBlk && completedBlk.status === 'completed');
    assert.ok(completedBlk.items.some((it) => it.itemId === 'spec_p3'));

    const allTextRes = await run(['feedback', 'list', '--all', '--state', statePath, '--config', configPath]);
    assert.equal(allTextRes.code, 0);
    assert.ok(allTextRes.stdout.includes(block1Id));
    assert.ok(allTextRes.stdout.includes('spec_p2'));
    assert.ok(allTextRes.stdout.includes('[dismissed]'));
    assert.ok(allTextRes.stdout.includes(`feedback restore ${block1Id} spec_p2`));
    assert.ok(allTextRes.stdout.includes(block2Id));
    assert.ok(allTextRes.stdout.includes('[completed]'));
    assert.ok(allTextRes.stdout.includes(`feedback restore ${block2Id} spec_p3`));

    // 6. Served UI HTML contract for skip-feedback recovery hint + 409 reconciliation
    const htmlRes = await httpRequest(port, '/', { method: 'GET' });
    assert.equal(htmlRes.status, 200);
    const html = htmlRes.raw;
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0]), 'Inline UI script must parse cleanly');
    assert.doesNotMatch(html, /\.innerHTML\b/);
    assert.ok(
      html.includes('Skipped feedback for discarded block (undo anytime in Settings → Recent outcomes)'),
      'Skip feedback toast must hint at Settings → Recent outcomes recovery',
    );
    assert.ok(html.includes('reconcileDiscardBlockError'));
    assert.ok(html.includes('err.status = res.status'));
    assert.ok(html.includes('err.view = data.view'));
  } finally {
    await srv.close();
  }
});
