import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_IDEATOR_MODEL,
  DEFAULT_IDEATOR_RUNTIME,
  DEFAULT_IDEATOR_TIMEOUT_MS,
  INTERNAL_LLM_MARKER,
  buildAgyChildEnv,
  buildAgyPromptText,
  buildBacklogExtractRequest,
  buildIdeatorPrompt,
  buildIdeatorRequest,
  buildTasteDistillRequest,
  distillTasteMemory,
  estimateTokensFromText,
  evaluateBacklogValidity,
  extractRepoBacklog,
  formatUnconfiguredAgyError,
  generateCreativeCandidates,
  groundIdeatorCandidates,
  groundStaleReviews,
  parseAgyEnvelope,
  parseBacklogExtractResponse,
  parseIdeatorResponse,
  parseTasteDistillResponse,
  resolveAgyBinary,
  resolveAgyModelSlug,
  scrubSecrets,
} from '../scripts/ideator.mjs';

function makeSampleSnapshot() {
  return {
    sessions: [
      {
        conversationId: 'aaaa1111-0000-0000-0000-000000000001',
        shortId: 'aaaa1111',
        repoPath: '/tmp/repo-alpha',
        repoName: 'repo-alpha',
        latestAt: '2026-12-10T10:00:00Z',
        mtimeMs: 1700000000000,
        turnCount: 3,
        userGoals: ['Wire ETag polling into the sidecar pane'],
        assistantSummary: 'Replaced EventSource with ETag polling.',
        files: ['scripts/server.mjs', 'ui/index.html'],
      },
      {
        conversationId: 'bbbb2222-0000-0000-0000-000000000002',
        shortId: 'bbbb2222',
        repoPath: '/tmp/repo-alpha',
        repoName: 'repo-alpha',
        latestAt: '2026-12-10T11:00:00Z',
        mtimeMs: 1700000100000,
        turnCount: 2,
        userGoals: ['Add reconnect backoff when the sidecar restarts'],
        assistantSummary: 'Updated poll loop backoff timer.',
        files: ['scripts/server.mjs', 'ui/index.html'],
      },
    ],
    repos: [
      {
        repoPath: '/tmp/repo-alpha',
        repoName: 'repo-alpha',
        currentBranch: 'feat/etag-polling',
        defaultBranch: 'main',
        headSha: 'abc1234',
        activeBranches: [
          { name: 'feat/etag-polling', updated: '5 minutes ago', subject: 'Add ETag polling' },
          { name: 'main', updated: '2 hours ago', subject: 'Initial commit' },
        ],
        worktrees: [
          { name: 'repo-alpha', branch: 'main', isPrimary: true, isSpeculative: false },
          { name: 'etag-polling', branch: 'feat/etag-polling', isPrimary: false, isSpeculative: false },
        ],
        dirtyFiles: ['ui/index.html'],
        changedFiles: ['scripts/server.mjs', 'ui/index.html'],
        untestedChangedFiles: ['scripts/server.mjs'],
        branchAheadCommits: ['abc1234 Add ETag polling'],
        branchDiffStat: ' scripts/server.mjs | 42 ++++\n ui/index.html | 30 +++',
        recentCommitStats: 'abc1234 Add ETag polling\n scripts/server.mjs | 42 ++++',
        recentCommits: ['abc1234 Add ETag polling'],
        testHint: 'npm test',
        todoCandidates: [],
      },
    ],
    crossSessionThemes: [
      {
        repoPath: '/tmp/repo-alpha',
        repoName: 'repo-alpha',
        sessionIds: ['aaaa1111', 'bbbb2222'],
        sessionCount: 2,
        sharedFiles: ['scripts/server.mjs', 'ui/index.html'],
      },
    ],
    contextHash: 'deadbeef12345678',
  };
}

test('buildIdeatorRequest formats agy --print descriptor with branch topology, cross-session themes, and schema', () => {
  const snap = makeSampleSnapshot();
  const req = buildIdeatorRequest(snap, {
    existingTitles: ['Existing proposal'],
    droppedTitles: ['Low signal idea'],
    historySummary: {
      adopted: 2,
      discarded: 1,
      recentDiscardReasons: [{ title: 'Add comments', reason: 'Too noisy' }],
    },
  });

  assert.equal(req.runtime, DEFAULT_IDEATOR_RUNTIME);
  assert.equal(req.model, DEFAULT_IDEATOR_MODEL);
  assert.equal(req.modelSlug, 'gemini-4-hydrogen-medium');
  assert.deepEqual(req.generation_config, { thinking_level: 'medium' });
  assert.equal(req.response_format.type, 'text');
  assert.equal(req.response_format.mime_type, 'application/json');
  assert.ok(req.response_format.schema.properties.ideas);
  assert.ok(req.response_format.schema.properties.ideas.items.properties.ideaSize);
  assert.ok(req.response_format.schema.properties.ideas.items.properties.challengeNote);
  assert.match(req.system_instruction, /adversarial/i);
  assert.match(req.input, /bold_feature/);
  assert.match(req.input, /adversarial_challenge/);
  assert.match(req.input, /feat\/etag-polling/);
  assert.match(req.input, /Active worktrees: etag-polling/);
  assert.match(req.input, /Cross-Session Continuity Signals/);
  assert.match(req.input, /aaaa1111, bbbb2222/);
  assert.match(req.input, /Add comments \(Too noisy\)/);
});

test('parseIdeatorResponse supports agy structured_output, response fallback, uncached token subtraction, and legacy shapes', () => {
  const agyResp = parseIdeatorResponse({
    conversation_id: '11111111-1111-4111-8111-111111111111',
    status: 'SUCCESS',
    model: 'gemini-4-hydrogen-medium',
    structured_output: {
      ideas: [
        {
          title: 'Add 304 ETag regression tests for polling',
          repoName: 'repo-alpha',
          angle: 'branch_momentum',
          impactSummary: 'Guards polling cache headers.',
          technicalNotes: "What's new: add 304 ETag test.",
        },
      ],
      staleReviews: [],
    },
    usage: { input_tokens: 900, cache_read_tokens: 250, output_tokens: 180 },
  });
  assert.equal(agyResp.ideas.length, 1);
  assert.equal(agyResp.usage.inputTokens, 650, 'Uncached input tokens must subtract cache_read_tokens');
  assert.equal(agyResp.usage.outputTokens, 180);

  // Fallback to fenced JSON in `response` when structured_output is absent
  const fencedResp = parseIdeatorResponse({
    status: 'SUCCESS',
    response: 'Here is the structured payload:\n```json\n{"ideas":[{"title":"Fenced fallback"}],"staleReviews":[]}\n```',
    usage: { input_tokens: 300, cache_read_tokens: 500, output_tokens: 40 },
  });
  assert.equal(fencedResp.ideas.length, 1);
  assert.equal(fencedResp.usage.inputTokens, 300, 'Should not underflow when cache_read_tokens exceeds input_tokens');

  // Fallback to trailing JSON object after prose in `response`
  const trailingResp = parseIdeatorResponse({
    status: 'SUCCESS',
    response: 'Done analyzing context.\n{"ideas":[],"staleReviews":[]}',
    usage: { input_tokens: 120, output_tokens: 20 },
  });
  assert.deepEqual(trailingResp.ideas, []);

  // Legacy shapes remain parseable
  const stepsResp = parseIdeatorResponse({
    model: 'gemini-4-hydrogen',
    status: 'completed',
    steps: [
      {
        type: 'model_output',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ideas: [
                {
                  title: 'Add 304 ETag regression tests for polling',
                  repoName: 'repo-alpha',
                  angle: 'branch_momentum',
                  rationale: 'Branch changed server.mjs without matching test updates.',
                  implementationSketch: 'Add a node:test case verifying 304 and ?etag unchanged.',
                },
              ],
            }),
          },
        ],
      },
    ],
    usage: { total_input_tokens: 900, total_output_tokens: 180 },
  });
  assert.equal(stepsResp.ideas.length, 1);
  assert.equal(stepsResp.usage.inputTokens, 900);
  assert.equal(stepsResp.usage.outputTokens, 180);

  const outputsResp = parseIdeatorResponse({
    outputs: [{ type: 'text', text: JSON.stringify({ ideas: [] }) }],
    usage: { input_tokens: 100, output_tokens: 10 },
  });
  assert.deepEqual(outputsResp.ideas, []);
  assert.equal(outputsResp.usage.inputTokens, 100);

  assert.throws(() => parseIdeatorResponse({ steps: [] }), /missing text output/);
  assert.throws(
    () => parseIdeatorResponse({ response: '{bad json' }),
    /not valid JSON/,
  );
});

test('groundIdeatorCandidates validates repos/sessions, filters git-ops, and respects excludeFingerprints', () => {
  const snap = makeSampleSnapshot();
  const rawIdeas = [
    {
      title: 'Push feat/etag-polling to origin/main right now',
      repoName: 'repo-alpha',
      angle: 'branch_momentum',
      rationale: 'Git push is not a buildable code branch.',
      implementationSketch: 'Run git push.',
    },
    {
      title: 'Add health metrics to nonexistent repo',
      repoName: 'hallucinated-repo',
      angle: 'creative_leverage',
      rationale: 'Should be rejected because repo does not exist in snapshot.',
      implementationSketch: 'Add endpoint.',
    },
    {
      title: 'Add `304` reconnect backoff regression test for polling',
      repoName: 'repo-alpha',
      angle: 'cross_session_pattern',
      rationale: 'Connects ETag polling from aaaa1111 with reconnect backoff from bbbb2222.',
      implementationSketch: 'Simulate a transient 503 followed by 304 in test/server.test.mjs.',
      files: ['scripts/server.mjs', '/etc/passwd', '../escape.js', 'ui/index.html'],
      linkedSessionIds: ['aaaa1111', 'bbbb2222', 'fake9999'],
      branchContext: 'feat/etag-polling',
    },
  ];

  const grounded = groundIdeatorCandidates(rawIdeas, snap, { maxIdeas: 3 });
  assert.equal(grounded.length, 1);
  const c = grounded[0];
  assert.equal(c.repoPath, '/tmp/repo-alpha');
  assert.equal(c.sourceKind, 'cross_session_synthesis');
  assert.equal(c.angle, 'cross_session_pattern');
  assert.equal(c.title, 'Add 304 reconnect backoff regression test for polling');
  assert.deepEqual(c.files, ['scripts/server.mjs', 'ui/index.html']);
  assert.deepEqual(c.linkedSessionIds, ['aaaa1111', 'bbbb2222']);
  assert.equal(c.branchContext, 'feat/etag-polling');

  // Stale / deleted branch name not in repo's live branches MUST be cleared (never shown on card)
  const staleBranchGrounded = groundIdeatorCandidates(
    [
      {
        title: 'Add regression test for deleted branch handling',
        repoName: 'repo-alpha',
        angle: 'branch_momentum',
        rationale: 'Tests stale branch sanitization.',
        implementationSketch: 'Check rev-parse.',
        branchContext: 'swarm-merged-and-deleted-branch',
      },
    ],
    snap,
  );
  assert.equal(staleBranchGrounded.length, 1);
  assert.equal(staleBranchGrounded[0].branchContext, undefined);

  // Secret scrubbing redacts leaked tokens in session summaries before building outbound prompt
  const secretSnap = makeSampleSnapshot();
  secretSnap.sessions[0].userGoals = [
    'Fix key AIzaSyLeak12345678901234567890 and ghp_AbCdEfGhIjKlMnOpQrStUvWxYz1234',
  ];
  secretSnap.repos[0].branchDiffs = [
    {
      branch: 'feat/etag-polling',
      worktreeName: 'etag-polling',
      aheadCommits: ['abc1234 Add ETag polling'],
      diffStat: ' scripts/server.mjs | 42 ++++',
      untestedFiles: ['scripts/server.mjs'],
      dirtyFiles: ['ui/index.html'],
    },
  ];
  const scrubbedReq = buildIdeatorRequest(secretSnap);
  assert.equal(scrubbedReq.input.includes('AIzaSyLeak12345678901234567890'), false);
  assert.equal(scrubbedReq.input.includes('ghp_AbCdEfGhIjKlMnOpQrStUvWxYz1234'), false);
  assert.match(scrubbedReq.input, /\[REDACTED\]/);
  assert.match(scrubbedReq.input, /Unmerged active feature\/worktree branch diffs/);
  assert.match(scrubbedReq.input, /Worktree dirty WIP: ui\/index\.html/);
  assert.equal(scrubSecrets('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig'), '[REDACTED]');

  const excluded = groundIdeatorCandidates(rawIdeas, snap, {
    excludeFingerprints: new Set([c.fingerprint]),
  });
  assert.equal(excluded.length, 0);
});

test('generateCreativeCandidates runs via agy --print with zero Gemini API key, fails closed without agy, and redacts secrets on errors', async () => {
  const snap = makeSampleSnapshot();

  // Unconfigured fails closed when agy binary is unavailable
  const unconf = await generateCreativeCandidates(snap, {
    env: { PATH: '', SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK: '1', GEMINI_NO_KEYRING: '1' },
    existsSyncImpl: () => false,
  });
  assert.equal(unconf.ok, false);
  assert.equal(unconf.status, 'unconfigured');
  assert.equal(unconf.error, formatUnconfiguredAgyError());
  assert.deepEqual(unconf.ideas, []);

  // Secret is redacted on agy CLI auth error
  const secret = 'AIzaSyIdeatorSuperSecretKey999';
  const errRes = await generateCreativeCandidates(snap, {
    env: { GEMINI_API_KEY: secret, GEMINI_NO_KEYRING: '1' },
    agyExecImpl: async (req) => {
      assert.equal(req.env.GEMINI_API_KEY, undefined, 'Child env must strip GEMINI_API_KEY');
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Not authenticated: leaked ${secret}`,
      };
    },
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 'auth_error');
  assert.equal(errRes.error.includes(secret), false);
  assert.match(errRes.error, /\[REDACTED\]/);

  // Happy path succeeds with ZERO Gemini API key, passes headless flags + internal marker, and subtracts cache_read_tokens
  let capturedReq = null;
  const okRes = await generateCreativeCandidates(snap, {
    env: { GEMINI_NO_KEYRING: '1' },
    agyExecImpl: async (req) => {
      capturedReq = req;
      return {
        conversation_id: '22222222-2222-4222-8222-222222222222',
        status: 'SUCCESS',
        model: 'gemini-4-hydrogen-medium',
        structured_output: {
          ideas: [
            {
              title: 'Add BFCache resume test for polling loop',
              repoName: 'repo-alpha',
              angle: 'creative_leverage',
              impactSummary: 'Ensures pageshow resumes background polling cleanly without stalling.',
              technicalNotes: "What's new: dispatch pagehide then persisted pageshow in UI test.",
              files: ['ui/index.html'],
              linkedSessionIds: ['aaaa1111'],
              branchContext: 'feat/etag-polling',
            },
          ],
          staleReviews: [],
        },
        usage: { input_tokens: 650, cache_read_tokens: 200, output_tokens: 95 },
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(capturedReq.model, 'gemini-4-hydrogen-medium');
  assert.ok(capturedReq.args.includes('--disable-slash-commands'));
  assert.ok(capturedReq.args.includes('--json-schema'));
  assert.ok(capturedReq.args.includes('--print'));
  assert.ok(capturedReq.prompt.startsWith(INTERNAL_LLM_MARKER));
  assert.equal(capturedReq.env.AGY_HEADLESS, '1');
  assert.equal(capturedReq.env.SPECULATIVE_DEV_DISABLE, '1');
  assert.equal(capturedReq.env.GEMINI_API_KEY, undefined);
  assert.equal(okRes.ideas.length, 1);
  assert.equal(okRes.ideas[0].angle, 'creative_leverage');
  assert.equal(okRes.usage.inputTokens, 450);
  assert.equal(okRes.usage.outputTokens, 95);
});

test('ideator fan-out impactSummary/technicalNotes, reduce staleReviews grounding, and token estimation fallback', async () => {
  const snap = makeSampleSnapshot();
  const now = new Date('2026-12-10T15:00:00Z');
  const activeProposals = [
    {
      id: 'spec_old11111',
      title: 'Add basic retry timer to sidecar client',
      repoName: 'repo-alpha',
      status: 'proposed',
      impactSummary: 'Prevents disconnected inbox panes from hanging until reload.',
    },
    {
      id: 'spec_restored',
      title: 'Add offline banner copy polish',
      repoName: 'repo-alpha',
      status: 'proposed',
      restoredAt: '2026-12-10T10:00:00Z', // 5h ago -> protected by 24h restore grace
    },
    {
      id: 'spec_building',
      title: 'Active build in progress',
      repoName: 'repo-alpha',
      status: 'building',
    },
  ];

  // Prompt & schema include activeProposals + impactSummary/technicalNotes + staleReviews
  const req = buildIdeatorRequest(snap, { activeProposals });
  assert.ok(req.response_format.schema.properties.staleReviews);
  assert.ok(req.response_format.schema.properties.ideas.items.properties.impactSummary);
  assert.ok(req.response_format.schema.properties.ideas.items.properties.technicalNotes);
  assert.match(req.input, /Current Active Proposals \(Reduce Pass/);
  assert.match(req.input, /spec_old11111/);
  assert.ok(estimateTokensFromText(req.input) > 50);

  // groundStaleReviews keeps only live `proposed` IDs not in 24h restore grace
  const groundedStale = groundStaleReviews(
    [
      {
        proposalId: 'spec_old11111',
        reason: 'Superseded by the full reconnect backoff and ETag test suite now in progress.',
        supersededByTitle: 'Add reconnect backoff regression test suite',
      },
      { proposalId: 'spec_restored', reason: 'Should be skipped due to 24h restore grace.' },
      { proposalId: 'spec_building', reason: 'Should be skipped because status is building.' },
      { proposalId: 'spec_fake9999', reason: 'Hallucinated ID must be ignored.' },
    ],
    activeProposals,
    { now },
  );
  assert.equal(groundedStale.length, 1);
  assert.equal(groundedStale[0].proposalId, 'spec_old11111');
  assert.match(groundedStale[0].reason, /Superseded/);
  assert.equal(groundedStale[0].supersededByTitle, 'Add reconnect backoff regression test suite');

  // generateCreativeCandidates emits onProgress before agy exec and falls back to estimated tokens when usage is omitted
  const progressEvents = [];
  const res = await generateCreativeCandidates(snap, {
    env: { GEMINI_NO_KEYRING: '1' },
    activeProposals,
    now,
    onProgress: (evt) => progressEvents.push(evt),
    agyExecImpl: async () => ({
      conversation_id: '33333333-3333-4333-8333-333333333333',
      status: 'SUCCESS',
      structured_output: {
        ideas: [
          {
            title: 'Add reconnect backoff regression test suite',
            repoName: 'repo-alpha',
            angle: 'cross_session_pattern',
            impactSummary:
              'Prevents the inbox pane from freezing or hammering the daemon after a restart. Right now reconnect backoff changes have no automated guard, so a subtle timer bug could lock users out silently. Adding a focused test protects both live polling and recovery.',
            technicalNotes:
              'Add a node:test case in scripts/server.mjs tests covering 503 backoff and 304 recovery on feat/etag-polling.',
            files: ['scripts/server.mjs', 'ui/index.html'],
            linkedSessionIds: ['aaaa1111', 'bbbb2222'],
            branchContext: 'feat/etag-polling',
          },
        ],
        staleReviews: [
          {
            proposalId: 'spec_old11111',
            reason: 'Superseded by the broader reconnect backoff test proposal.',
            supersededByTitle: 'Add reconnect backoff regression test suite',
          },
        ],
      },
      // Omit usage to verify approximate token fallback
    }),
  });
  assert.equal(res.ok, true);
  assert.ok(progressEvents.some((e) => e.phase === 'ideating' && e.approxTokens > 0));
  assert.equal(res.ideas.length, 1);
  assert.match(res.ideas[0].impactSummary, /Prevents the inbox pane/);
  assert.match(res.ideas[0].technicalNotes, /node:test/);
  assert.equal(res.staleReviews.length, 1);
  assert.equal(res.staleReviews[0].proposalId, 'spec_old11111');
  assert.ok(res.usage.inputTokens > 0, 'Fallback input token estimate should be positive');
  assert.ok(res.usage.outputTokens > 0, 'Fallback output token estimate should be positive');
});

test('buildIdeatorRequest embeds Developer Taste & Ratings, scrubs rating notes, and tags active proposal ratings', () => {
  const snap = makeSampleSnapshot();
  const req = buildIdeatorRequest(snap, {
    activeProposals: [
      { id: 'spec_up1', title: 'Add ETag 304 test', repoName: 'repo-alpha', status: 'proposed', rating: 'up' },
      {
        id: 'spec_dn1',
        title: 'Reformat comment blocks',
        repoName: 'repo-alpha',
        status: 'proposed',
        rating: 'down',
        ratingNote: 'Not needed, leaks AIzaSyActiveNoteSecret9876543210',
      },
    ],
    historySummary: {
      adopted: 1,
      discarded: 0,
      thumbsUp: 2,
      thumbsDown: 1,
      recentUpvoted: [
        { title: 'Add ETag 304 test', repoName: 'repo-alpha', angle: 'branch_momentum', note: 'Exactly right' },
      ],
      recentDownvoted: [
        {
          title: 'Reformat comment blocks',
          repoName: 'repo-alpha',
          angle: 'creative_leverage',
          note: 'Bad idea key AIzaSyRatingSecretLeak1234567890',
        },
      ],
      anglePreferences: {
        branch_momentum: { up: 2, down: 0 },
        creative_leverage: { up: 0, down: 1 },
      },
    },
  });

  assert.match(req.input, /\[spec_up1\].*\[rated: thumbs-up\]/);
  assert.match(req.input, /\[spec_dn1\].*\[rated: thumbs-down\] \(note: Not needed, leaks \[REDACTED\]\)/);
  assert.equal(req.input.includes('AIzaSyActiveNoteSecret9876543210'), false);
  assert.match(req.input, /## Developer Taste & Ratings/);
  assert.match(req.input, /Angle ratings: branch_momentum \(2 up \/ 0 down\), creative_leverage \(0 up \/ 1 down\)/);
  assert.match(req.input, /Thumbs-up ideas.*Add ETag 304 test.*Exactly right/);
  assert.match(req.input, /Thumbs-down ideas.*Reformat comment blocks/);
  assert.equal(req.input.includes('AIzaSyRatingSecretLeak1234567890'), false);
  assert.match(req.input, /\[REDACTED\]/);
  assert.match(req.input, /conservative with `\[rated: thumbs-up\]`/);
});

test('Preferences and Taste Memory rules inject into ideator prompt and distillTasteMemory parses, scrubs, and fails closed', async () => {
  const snap = makeSampleSnapshot();
  const ideatorReq = buildIdeatorRequest(snap, {
    historySummary: {
      preferences: {
        impactFocus: ['edge_case_tests', 'perf_checks'],
        avoidWork: ['docs_copy'],
        focusRepos: ['repo-alpha'],
        ignoreRepos: ['scratch-repo'],
        customGuidance: 'Focus on deterministic tests, never leak AIzaSyIdeatorPrefLeak1234567890.',
      },
      tasteRules: [
        { kind: 'prefer', repo: 'repo-alpha', text: 'Favor ETag and polling regression guards.', pinned: true },
      ],
    },
  });
  assert.match(ideatorReq.input, /## Developer Preferences & Learned Taste Memory/);
  assert.match(ideatorReq.input, /Regression & edge-case tests, Performance & frame-budget checks/);
  assert.match(ideatorReq.input, /Docs & copy tweaks/);
  assert.match(ideatorReq.input, /Favor ETag and polling regression guards/);
  assert.equal(ideatorReq.input.includes('AIzaSyIdeatorPrefLeak1234567890'), false);

  // Distill fails closed with no signals
  const noSig = await distillTasteMemory({ ratings: [], history: [], preferences: {} }, { env: { GEMINI_NO_KEYRING: '1' } });
  assert.equal(noSig.ok, false);
  assert.equal(noSig.status, 'no_signals');

  // Distill fails closed when agy binary is unavailable
  const noAgy = await distillTasteMemory(
    { ratings: [{ rating: 'up', title: 'Add ETag test' }], history: [], preferences: {} },
    { env: { PATH: '', SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK: '1', GEMINI_NO_KEYRING: '1' }, existsSyncImpl: () => false },
  );
  assert.equal(noAgy.ok, false);
  assert.equal(noAgy.status, 'unconfigured');

  // Distill request & response parsing + secret redaction
  const distillReq = buildTasteDistillRequest({
    preferences: { impactFocus: ['edge_case_tests'], avoidWork: ['docs_copy'] },
    pinnedRules: [{ kind: 'prefer', repo: 'repo-alpha', text: 'Keep unit tests fast.' }],
    ratings: [{ rating: 'up', title: 'Add ETag test', repoName: 'repo-alpha', angle: 'branch_momentum' }],
    history: [{ outcome: 'discarded', title: 'Update README', repoName: 'repo-alpha', reason: 'Noise' }],
  });
  assert.equal(distillReq.runtime, DEFAULT_IDEATOR_RUNTIME);
  assert.equal(distillReq.modelSlug, 'gemini-4-hydrogen-low');
  assert.match(distillReq.input, /Existing Pinned Rules/);
  assert.match(distillReq.input, /Keep unit tests fast/);

  const parsed = parseTasteDistillResponse({
    status: 'SUCCESS',
    structured_output: {
      rules: [
        { kind: 'prefer', repo: 'repo-alpha', text: 'Prioritize ETag and polling edge-case tests.' },
        { kind: 'avoid', repo: '', text: 'Avoid routine documentation edits — keep focused.' },
      ],
    },
    usage: { input_tokens: 420, cache_read_tokens: 0, output_tokens: 75 },
  });
  assert.equal(parsed.rules.length, 2);
  assert.equal(parsed.rules[1].text.includes('—'), false, 'Em-dashes should be normalized out of rules');

  let distillModel = '';
  const liveRes = await distillTasteMemory(
    {
      preferences: { impactFocus: ['edge_case_tests'] },
      pinnedRules: [{ kind: 'prefer', repo: 'repo-alpha', text: 'Keep unit tests fast.' }],
      ratings: [{ rating: 'up', title: 'Add ETag test', repoName: 'repo-alpha' }],
      history: [],
    },
    {
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async (req) => {
        distillModel = req.model;
        return {
          conversation_id: '44444444-4444-4444-8444-444444444444',
          status: 'SUCCESS',
          structured_output: {
            rules: [
              { kind: 'prefer', repo: 'repo-alpha', text: 'Favor regression tests on active branches.' },
            ],
          },
          usage: { input_tokens: 410, cache_read_tokens: 100, output_tokens: 55 },
        };
      },
    },
  );
  assert.equal(liveRes.ok, true);
  assert.equal(distillModel, 'gemini-4-hydrogen-low');
  assert.equal(liveRes.rules.length, 1);
  assert.equal(liveRes.usage.inputTokens, 310);
  assert.equal(liveRes.usage.outputTokens, 55);
});

test('extractRepoBacklog builds scrubbed prompts, handles manifest-only fast path, parses deps, and fails closed', async () => {
  // 1. Fails cleanly with no docs or manifest
  const noDocs = await extractRepoBacklog(
    { repoContext: { repoName: 'empty-repo' }, roadmapDocs: { files: [], manifestItems: [] } },
    { env: { GEMINI_NO_KEYRING: '1' } },
  );
  assert.equal(noDocs.ok, false);
  assert.equal(noDocs.status, 'no_docs');

  // 2. Manifest-only deterministic fast path spends 0 LLM tokens and needs no agy or API key
  const manifestRes = await extractRepoBacklog(
    {
      repoContext: { repoName: 'manifest-repo' },
      roadmapDocs: {
        files: [],
        manifestItems: [{ key: 'step-1', title: 'Build core API', dependsOn: [], priority: 1, status: 'todo' }],
      },
    },
    { env: { PATH: '', SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK: '1', GEMINI_NO_KEYRING: '1' }, existsSyncImpl: () => false },
  );
  assert.equal(manifestRes.ok, true);
  assert.equal(manifestRes.model, 'manifest');
  assert.equal(manifestRes.items.length, 1);
  assert.equal(manifestRes.usage.inputTokens, 0);

  // 3. Fails closed when agy binary is unavailable and markdown docs require LLM extraction
  const unconf = await extractRepoBacklog(
    {
      repoContext: { repoName: 'turflight' },
      roadmapDocs: { files: [{ relPath: 'docs/STATUS.md', excerpt: 'Wave 3 pending' }], manifestItems: [] },
    },
    { env: { PATH: '', SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK: '1', GEMINI_NO_KEYRING: '1' }, existsSyncImpl: () => false },
  );
  assert.equal(unconf.ok, false);
  assert.equal(unconf.status, 'unconfigured');

  // 4. Scrubs secrets in doc excerpts and parses structured dependency graph cleanly
  const req = buildBacklogExtractRequest({
    repoContext: { repoName: 'turflight', currentBranch: 'main', recentCommits: ['abc123 Ship Wave 2'] },
    roadmapDocs: {
      files: [{ relPath: 'docs/STATUS.md', excerpt: 'Next: Wave 3 sign-off. Secret AIzaSyBacklogSecret1234567890' }],
      openChecklists: [{ relPath: 'HANDOFF.md', line: 12, text: 'Add 4:3 reflow check' }],
      manifestItems: [],
    },
    projectLaws: { files: ['AGENTS.md'], digest: '- Zero em-dashes in UI copy.' },
    reviewDebt: { items: [{ reviewId: 'r1', section: 'non_blocking', text: 'Move Pin into menu' }] },
    astInsights: {
      available: true,
      untestedHighFanInHubs: [{ name: 'syncUi', filePath: 'src/panel.ts', startLine: 100, fanIn: 8, complexity: 40, riskScore: 320 }],
      driftFindings: [{ kind: 'untested_behavior', feature: 'Lobby', behavior: 'Handles reconnect', detail: 'No linked tests' }],
    },
    crossRepoContext: {
      repos: [
        { repoName: 'turflight', recentShipped: ['abc123 Ship Wave 2'] },
        { repoName: 'davenporter-site', recentShipped: ['def456 Publish notes'], hasContentPlan: true },
      ],
    },
    preferences: { impactFocus: ['edge_case_tests'], avoidWork: ['docs_copy'] },
    tasteRules: [{ kind: 'prefer', text: 'Keep gameplay PRs focused and verifiable.' }],
  });
  assert.equal(req.runtime, DEFAULT_IDEATOR_RUNTIME);
  assert.equal(req.modelSlug, 'gemini-4-hydrogen-low');
  assert.equal(req.response_format.type, 'text');
  assert.equal(req.response_format.mime_type, 'application/json');
  assert.ok(req.response_format.schema?.properties?.items);
  assert.equal(req.input.includes('AIzaSyBacklogSecret1234567890'), false);
  assert.match(req.input, /\[REDACTED\]/);
  assert.match(req.input, /## Open Markdown Checklists/);
  assert.match(req.input, /Add 4:3 reflow check/);
  assert.match(req.input, /## Project Laws & Rater Constraints/);
  assert.match(req.input, /Zero em-dashes/);
  assert.match(req.input, /## Unresolved Cross-Review Debt/);
  assert.match(req.input, /## AST Graph Structural & Intent Signals/);
  assert.match(req.input, /syncUi at src\/panel\.ts#L100/);
  assert.match(req.input, /## Recent Sibling Repo Milestones/);
  assert.match(req.input, /davenporter-site/);

  // 4c. When both manifest and docs succeed (with ZERO Gemini API key), explicit manifest dependsOn/priority win for matching keys
  const mergeWinRes = await extractRepoBacklog(
    {
      repoContext: { repoName: 'hybrid-repo' },
      roadmapDocs: {
        files: [{ relPath: 'docs/STATUS.md', excerpt: 'Status' }],
        manifestItems: [
          { key: 'dangling-item', title: 'Dangling task', dependsOn: ['missing-prereq'], priority: 1, status: 'todo' },
        ],
      },
    },
    {
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async (execReq) => {
        assert.equal(execReq.model, 'gemini-4-hydrogen-low');
        return {
          status: 'SUCCESS',
          structured_output: {
            items: [
              { key: 'dangling-item', title: 'Dangling task', summary: 'LLM version', dependsOn: [], priority: 3, status: 'todo' },
            ],
          },
          usage: { input_tokens: 100, output_tokens: 40 },
        };
      },
    },
  );
  assert.equal(mergeWinRes.ok, true);
  assert.deepEqual(mergeWinRes.items[0].dependsOn, ['missing-prereq'], 'Manifest dependsOn must win over LLM');
  assert.equal(mergeWinRes.items[0].priority, 1, 'Manifest priority must win over LLM');

  // 4a2. Items derived from AST untested hubs with empty sourceDoc are tagged source='ast' & sourceDoc='ast-graph'
  const astSourceRes = await extractRepoBacklog(
    {
      repoContext: { repoName: 'ast-only-repo' },
      roadmapDocs: { files: [], manifestItems: [] },
      astInsights: {
        available: true,
        untestedHighFanInHubs: [
          { name: 'startSidecarDaemon', filePath: 'plugins/ast-graph/src/daemon.ts', startLine: 26, fanIn: 2, complexity: 101, riskScore: 202 },
        ],
        deadExports: [],
        driftFindings: [],
      },
    },
    {
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async () => ({
        status: 'SUCCESS',
        structured_output: {
          items: [
            {
              key: 'ast-daemon-tests',
              title: 'Add unit tests for startSidecarDaemon',
              summary: 'Cover daemon startup and recovery.',
              technicalNotes: 'Test startSidecarDaemon (fanIn=2, riskScore=202).',
              sourceDoc: '',
              files: ['plugins/ast-graph/src/daemon.ts'],
              dependsOn: [],
              priority: 2,
              status: 'todo',
            },
          ],
        },
      }),
    },
  );
  assert.equal(astSourceRes.ok, true);
  assert.equal(astSourceRes.items[0].source, 'ast');
  assert.equal(astSourceRes.items[0].sourceDoc, 'ast-graph');

  // 4b. When both markdown docs AND manifest exist and agy fails, falls back to manifest_fallback cleanly
  const fallbackRes = await extractRepoBacklog(
    {
      repoContext: { repoName: 'hybrid-repo' },
      roadmapDocs: {
        files: [{ relPath: 'docs/STATUS.md', excerpt: 'Wave 3 pending' }],
        manifestItems: [{ key: 'manifest-1', title: 'Manifest task', dependsOn: [], priority: 1, status: 'todo' }],
      },
    },
    {
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'boom',
      }),
    },
  );
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.model, 'manifest_fallback');
  assert.equal(fallbackRes.items.length, 1);
  assert.equal(fallbackRes.items[0].key, 'manifest-1');

  const parsed = parseBacklogExtractResponse({
    outputs: [
      {
        type: 'text',
        text: JSON.stringify({
          items: [
            {
              key: 'wave3-throwing-opus',
              title: 'Run Wave 3 Dual Opus sign-off for practice_throwing',
              summary: 'Promotes the 3-stage throwing bay prototype to kiosk-ready.',
              technicalNotes: 'Run rater checks on apps/bay-godot/games/practice_throwing/.',
              sourceDoc: 'docs/STATUS.md',
              files: ['apps/bay-godot/games/practice_throwing/', '../escape.txt'],
              dependsOn: ['wave3-throwing-opus', 'already-shipped-wave1'], // self-dep & unknown dep stripped
              priority: 1,
              status: 'todo',
            },
            {
              key: 'wave5b-nerf',
              title: 'Build Wave 5B Nerf co-op games',
              summary: 'Unlocks 6 asymmetric co-op modes after Wave 3 completes.',
              sourceDoc: 'docs/STATUS.md',
              dependsOn: ['wave3-throwing-opus'],
              priority: 2,
              status: 'todo',
            },
            {
              key: 'bad-git-op',
              title: 'Push main to origin',
              summary: 'Git op should be dropped.',
              dependsOn: [],
              priority: 3,
              status: 'todo',
            },
          ],
        }),
      },
    ],
    usage: { total_input_tokens: 450, total_output_tokens: 110 },
  });
  assert.equal(parsed.items.length, 2, 'Git push op should be filtered out');
  assert.deepEqual(parsed.items[0].dependsOn, [], 'Self-dependency must be stripped');
  assert.deepEqual(parsed.items[0].files, ['apps/bay-godot/games/practice_throwing/'], 'Path traversal must be stripped');
  assert.deepEqual(parsed.items[1].dependsOn, ['wave3-throwing-opus']);
  assert.equal(parsed.usage.inputTokens, 450);
});

test('ideator grounds bold_feature/adversarial_challenge angles, rough ideaSize ratings, and challengeNote with secret scrubbing', () => {
  const snap = makeSampleSnapshot();
  const req = buildIdeatorRequest(snap, {
    historySummary: {
      sizePreferences: { L: { up: 3, down: 0 }, S: { up: 0, down: 2 } },
    },
  });
  assert.match(req.input, /Size ratings: L \(3 up \/ 0 down\), S \(0 up \/ 2 down\)/);
  assert.match(req.input, /THINK BIGGER AND CHALLENGE TUNNEL VISION/);
  assert.match(req.input, /ADVERSARIAL & CHALLENGING/);

  const grounded = groundIdeatorCandidates(
    [
      {
        title: 'Add interactive replay timeline for multi-session diff playback',
        repoName: 'repo-alpha',
        angle: 'bold_feature',
        ideaSize: 'XL',
        challengeNote:
          'You keep polishing static polling logs while missing a live time-travel debugger (key AIzaSyLeakSecret98765432109876543210).',
        impactSummary:
          'Turns passive polling diagnostics into an interactive multi-session replay timeline so developers can scrub through state transitions and pinpoint regressions in seconds.',
        technicalNotes:
          'Add an append-only event ring buffer in scripts/server.mjs and a timeline scrubber panel in ui/index.html; stage Milestone 1 as a read-only event log export.',
        files: ['scripts/server.mjs', 'ui/index.html'],
      },
      {
        title: 'Replace polling ETag cache with event-sourced snapshot log',
        repoName: 'repo-alpha',
        angle: 'adversarial_challenge',
        // omit ideaSize to test fallback inference -> L for adversarial_challenge
        challengeNote: 'Polling whole-state hashes scales poorly once multiple panes subscribe concurrently.',
        impactSummary:
          'Challenges the whole-state polling assumption by shifting to lightweight incremental delta streams, cutting redundant serialization and unlocking multi-client sync.',
        technicalNotes:
          'Introduce monotonic revision IDs and a compact delta ring in scripts/server.mjs before the polling contract hardens across clients.',
        files: ['scripts/server.mjs'],
      },
    ],
    snap,
    { maxIdeas: 4 },
  );

  assert.equal(grounded.length, 2);
  assert.equal(grounded[0].angle, 'bold_feature');
  assert.equal(grounded[0].sourceKind, 'bold_feature');
  assert.equal(grounded[0].category, 'new_feature');
  assert.equal(grounded[0].ideaSize, 'XL');
  assert.match(grounded[0].challengeNote, /\[REDACTED\]/);
  assert.equal(grounded[0].challengeNote.includes('AIzaSyLeakSecret98765432109876543210'), false);
  assert.equal(grounded[1].angle, 'adversarial_challenge');
  assert.equal(grounded[1].ideaSize, 'L');
});

test('ideator requires whats-new technicalNotes, flags thin active notes in reduce pass, and filters UI links/ephemeral files', () => {
  const snap = makeSampleSnapshot();
  const req = buildIdeatorRequest(snap, {
    activeProposals: [
      {
        id: 'spec_thin1',
        title: 'Open Speculative Inbox',
        repoName: 'repo-alpha',
        status: 'proposed',
        technicalNotes: 'Harvested from session 114e2d3a touching .ast-graph/last/outline.txt.',
      },
      {
        id: 'spec_rich1',
        title: 'Add webhook replay dead-letter queue',
        repoName: 'repo-alpha',
        status: 'proposed',
        technicalNotes: "What's new: persist failed webhooks in sqlite and add replay CLI command.",
      },
    ],
  });

  assert.match(req.response_format.schema.properties.ideas.items.properties.technicalNotes.description, /what's new/i);
  assert.match(req.input, /lead with \*\*What's new\*\*/i);
  assert.match(req.input, /\[spec_thin1\][\s\S]*\[missing\/thin/);
  assert.match(req.input, /\[spec_rich1\][\s\S]*Technical notes: What's new: persist failed webhooks/);

  const backlogReq = buildBacklogExtractRequest({
    repoContext: { repoName: 'repo-alpha' },
    roadmapDocs: { files: [{ relPath: 'docs/STATUS.md', excerpt: 'Next: ship queue UI' }], manifestItems: [] },
  });
  assert.ok(
    backlogReq.response_format.schema.properties.items.items.required.includes('technicalNotes'),
    'Backlog extraction schema must require technicalNotes',
  );

  const grounded = groundIdeatorCandidates(
    [
      {
        title: '[Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)',
        repoName: 'repo-alpha',
        angle: 'creative_leverage',
        ideaSize: 'S',
        impactSummary: 'Opens the inbox pane.',
        technicalNotes: 'Open the sidecar pane to review proposals.',
      },
      {
        title: 'Add retry metrics panel for sidecar daemon',
        repoName: 'repo-alpha',
        angle: 'creative_leverage',
        ideaSize: 'M',
        impactSummary: 'Surfaces retry latency histograms.',
        technicalNotes: 'Harvested from session 114e2d3a touching scripts/server.mjs.',
      },
      {
        title: 'Add live retry histogram endpoint and drawer to sidecar',
        repoName: 'repo-alpha',
        angle: 'bold_feature',
        ideaSize: 'L',
        impactSummary: 'Adds live visibility into reconnect storms that current counters hide.',
        technicalNotes:
          "What's new: add ring-buffered retry latency buckets in scripts/server.mjs and a collapsible sparkline drawer in ui/index.html (existing status only tracks total count).",
        files: ['.ast-graph/last/outline.txt', 'scripts/server.mjs', 'ui/index.html'],
      },
    ],
    snap,
    { maxIdeas: 4 },
  );

  assert.equal(grounded.length, 1);
  assert.match(grounded[0].title, /retry histogram/i);
  assert.deepEqual(grounded[0].files, ['scripts/server.mjs', 'ui/index.html']);
});

test('ideator grounds full session metadata for single/multi-session ideas and preserves code-only ideas', () => {
  const fullA = 'aaaa1111-1111-4111-8111-111111111111';
  const fullB = 'bbbb2222-2222-4222-8222-222222222222';
  const snap = {
    repos: [
      {
        repoPath: '/tmp/repo-prov',
        repoName: 'repo-prov',
        currentBranch: 'feat/sync',
        defaultBranch: 'main',
        activeBranches: [{ name: 'feat/sync', updated: '10 minutes ago', subject: 'sync queue' }],
        worktrees: [],
        branchDiffs: [],
        dirtyFiles: [],
        untestedChangedFiles: [],
        recentCommits: [],
        testHint: 'npm test',
      },
    ],
    sessions: [
      {
        conversationId: fullA,
        shortId: 'aaaa1111',
        label: 'Debug offline queue replay ordering',
        repoName: 'repo-prov',
        turnCount: 5,
        latestAt: '2026-12-11T16:00:00.000Z',
        userGoals: ['Debug offline queue replay ordering'],
        assistantSummary: 'Added replay test.',
        files: ['src/queue.mjs'],
      },
      {
        conversationId: fullB,
        shortId: 'bbbb2222',
        label: 'Harden SSE reconnect backfill cursor',
        repoName: 'repo-prov',
        turnCount: 3,
        latestAt: '2026-12-11T18:30:00.000Z',
        userGoals: ['Harden SSE reconnect backfill cursor'],
        assistantSummary: 'Tracked cursor state.',
        files: ['src/sse.mjs'],
      },
    ],
    crossSessionThemes: [],
    contextHash: 'prov1234',
  };

  const prompt = buildIdeatorPrompt(snap);
  assert.match(prompt, /active 2026-12-11T16:00:00\.000Z/);
  assert.match(prompt, /Leave `linkedSessionIds` empty \(`\[\]`\) when no session spawned it/);

  const grounded = groundIdeatorCandidates(
    [
      {
        title: 'Unify offline queue cursor with SSE reconnect sequence numbers',
        repoName: 'repo-prov',
        angle: 'cross_session_pattern',
        ideaSize: 'L',
        impactSummary: 'Connects queue replay and SSE reconnect cursors so clients never drop events.',
        technicalNotes:
          "What's new: share monotonic sequence IDs across src/queue.mjs and src/sse.mjs instead of independent timestamps; verify with npm test.",
        linkedSessionIds: ['aaaa1111', 'bbbb2222', 'deadbeef'],
        files: ['src/queue.mjs', 'src/sse.mjs'],
      },
      {
        title: 'Split monolithic sync branch state machine into explicit phases',
        repoName: 'repo-prov',
        angle: 'structural_health',
        ideaSize: 'M',
        impactSummary: 'Reduces branch state complexity flagged by static analysis.',
        technicalNotes:
          "What's new: extract pure phase transition table from src/sync.mjs without touching public exports; verify with npm test.",
        linkedSessionIds: [],
        branchContext: 'feat/sync',
        files: ['src/sync.mjs'],
      },
    ],
    snap,
    { maxIdeas: 4 },
  );

  assert.equal(grounded.length, 2);
  const multi = grounded[0];
  assert.equal(multi.conversationId, fullA);
  assert.deepEqual(multi.linkedSessionIds, ['aaaa1111', 'bbbb2222']);
  assert.equal(multi.linkedSessions.length, 2);
  assert.equal(multi.linkedSessions[0].id, fullA);
  assert.equal(multi.linkedSessions[0].hasFullId, true);
  assert.equal(multi.linkedSessions[0].label, 'Debug offline queue replay ordering');
  assert.equal(multi.linkedSessions[1].id, fullB);
  assert.equal(multi.linkedSessions[1].observedAt, '2026-12-11T18:30:00.000Z');

  const codeOnly = grounded[1];
  assert.equal(codeOnly.conversationId, '');
  assert.equal(codeOnly.linkedSessionIds, undefined);
  assert.equal(codeOnly.linkedSessions, undefined);
  assert.equal(codeOnly.branchContext, 'feat/sync');
});

test('buildAgyChildEnv strips Gemini API keys and sets all headless anti-recursion guards', () => {
  const child = buildAgyChildEnv({
    HOME: '/Users/dev',
    PATH: '/usr/local/bin',
    GEMINI_API_KEY: 'AIzaSySecret1',
    GOOGLE_API_KEY: 'AIzaSySecret2',
    SPECULATIVE_DEV_API_KEY: 'AIzaSySecret3',
    CUSTOM_FLAG: 'keep-me',
  });
  assert.equal(child.GEMINI_API_KEY, undefined);
  assert.equal(child.GOOGLE_API_KEY, undefined);
  assert.equal(child.SPECULATIVE_DEV_API_KEY, undefined);
  assert.equal(child.HOME, '/Users/dev');
  assert.equal(child.PATH, '/usr/local/bin');
  assert.equal(child.CUSTOM_FLAG, 'keep-me');
  assert.equal(child.AGY_HEADLESS, '1');
  assert.equal(child.ANTIGRAVITY_HEADLESS, '1');
  assert.equal(child.SPECULATIVE_DEV_DISABLE, '1');
  assert.equal(child.SPECULATIVE_DEV_HEADLESS, '1');
  assert.equal(child.THINKING_ARCADE_HEADLESS, '1');
  assert.equal(child.THINKING_ARCADE_DISABLE, '1');
  assert.equal(child.THINKING_ARCADE_DISPLAY_MODE, 'off');
  assert.equal(child.THINKING_ARCADE_FLAGS, 'display_mode=off');
});

test('resolveAgyModelSlug, resolveAgyBinary precedence, buildAgyPromptText, and parseAgyEnvelope', () => {
  assert.equal(DEFAULT_IDEATOR_TIMEOUT_MS, 90000);
  // Model slug mapping
  assert.equal(resolveAgyModelSlug('gemini-4-hydrogen', 'low'), 'gemini-4-hydrogen-low');
  assert.equal(resolveAgyModelSlug('gemini-4-hydrogen', 'medium'), 'gemini-4-hydrogen-medium');
  assert.equal(resolveAgyModelSlug('gemini-4-hydrogen', 'high'), 'gemini-4-hydrogen-high');
  assert.equal(resolveAgyModelSlug('gemini-4-hydrogen', 'xhigh'), 'gemini-4-hydrogen-xhigh');
  assert.equal(resolveAgyModelSlug('gemini-4-hydrogen', 'bogus'), 'gemini-4-hydrogen-medium');
  assert.equal(resolveAgyModelSlug('gemini-4-hydrogen-low', 'high'), 'gemini-4-hydrogen-low');
  assert.equal(resolveAgyModelSlug('gemini-helium', 'low'), 'gemini-helium-low');
  assert.equal(resolveAgyModelSlug('gemini-helium', 'medium'), 'gemini-helium-medium');
  assert.equal(resolveAgyModelSlug('gemini-helium', 'high'), 'gemini-helium-high');
  assert.equal(resolveAgyModelSlug('gemini-helium', 'xhigh'), 'gemini-helium-xhigh');
  assert.equal(resolveAgyModelSlug('gemini-helium', 'bogus'), 'gemini-helium-medium');
  assert.equal(resolveAgyModelSlug('gemini-helium-low', 'high'), 'gemini-helium-low');
  assert.equal(resolveAgyModelSlug('claude-opus-4-6', 'low'), 'claude-opus-4-6');

  // Binary resolution precedence: SPECULATIVE_DEV_AGY_BIN > AGY_BIN > ideatorConfig.agyPath > PATH > fallbacks
  const existing = new Set([
    '/custom/spec-agy',
    '/custom/env-agy',
    '/custom/cfg-agy',
    '/path/bin/agy',
    '/Users/tester/.local/bin/agy',
    '/opt/homebrew/bin/agy',
  ]);
  const existsSyncImpl = (p) => existing.has(p);

  assert.equal(
    resolveAgyBinary(
      { agyPath: '/custom/cfg-agy' },
      { SPECULATIVE_DEV_AGY_BIN: '/custom/spec-agy', AGY_BIN: '/custom/env-agy', PATH: '/path/bin', HOME: '/Users/tester' },
      { existsSyncImpl },
    ),
    '/custom/spec-agy',
  );
  assert.equal(
    resolveAgyBinary(
      { agyPath: '/custom/cfg-agy' },
      { AGY_BIN: '/custom/env-agy', PATH: '/path/bin', HOME: '/Users/tester' },
      { existsSyncImpl },
    ),
    '/custom/env-agy',
  );
  assert.equal(
    resolveAgyBinary(
      { agyPath: '/custom/cfg-agy' },
      { PATH: '/path/bin', HOME: '/Users/tester' },
      { existsSyncImpl },
    ),
    '/custom/cfg-agy',
  );
  assert.equal(
    resolveAgyBinary({}, { PATH: '/path/bin', HOME: '/Users/tester' }, { existsSyncImpl }),
    '/path/bin/agy',
  );
  assert.equal(
    resolveAgyBinary({}, { PATH: '', HOME: '/Users/tester' }, { existsSyncImpl }),
    '/Users/tester/.local/bin/agy',
  );
  assert.equal(
    resolveAgyBinary(
      {},
      { PATH: '', HOME: '/Users/tester', SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK: '1' },
      { existsSyncImpl },
    ),
    '',
  );

  // buildAgyPromptText prepends internal marker and scrubs secrets
  const prompt = buildAgyPromptText('System rule', 'Secret AIzaSyLeakPrompt1234567890123456');
  assert.ok(prompt.startsWith(INTERNAL_LLM_MARKER));
  assert.ok(!prompt.includes('AIzaSyLeakPrompt'));
  assert.match(prompt, /\[REDACTED\]/);

  // parseAgyEnvelope handles direct JSON, progress lines + trailing single-line JSON, and multi-line trailing JSON
  const direct = parseAgyEnvelope('{"status":"SUCCESS","conversation_id":"c1","structured_output":{"ok":true}}');
  assert.equal(direct.status, 'SUCCESS');
  assert.equal(direct.conversation_id, 'c1');

  const withProgress = parseAgyEnvelope(
    'Booting headless session...\nApplying schema...\n{"status":"SUCCESS","conversation_id":"c2","usage":{"input_tokens":50}}',
  );
  assert.equal(withProgress.conversation_id, 'c2');
  assert.equal(withProgress.usage.input_tokens, 50);

  const withPrettyTail = parseAgyEnvelope(
    'Progress line 1\nProgress line 2\n{\n  "status": "SUCCESS",\n  "conversation_id": "c3",\n  "structured_output": { "invalidItems": [] }\n}\n',
  );
  assert.equal(withPrettyTail.conversation_id, 'c3');
  assert.deepEqual(withPrettyTail.structured_output, { invalidItems: [] });

  assert.throws(() => parseAgyEnvelope(''), /empty stdout/);
  assert.throws(
    () => parseAgyEnvelope('not json AIzaSySecretEnvelopeLeak1234567890'),
    (err) => !err.message.includes('AIzaSySecretEnvelopeLeak') && /\[REDACTED\]/.test(err.message),
  );
});

test('all 4 ideator async functions succeed without Gemini API key and fail closed when agy is unavailable', async () => {
  const noKeyEnv = { GEMINI_NO_KEYRING: '1' };
  const noAgyEnv = { PATH: '', SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK: '1', GEMINI_NO_KEYRING: '1' };
  const noExists = () => false;
  const snap = makeSampleSnapshot();

  // 1. generateCreativeCandidates
  const gFail = await generateCreativeCandidates(snap, { env: noAgyEnv, existsSyncImpl: noExists });
  assert.equal(gFail.ok, false);
  assert.equal(gFail.status, 'unconfigured');
  const gOk = await generateCreativeCandidates(snap, {
    env: noKeyEnv,
    agyExecImpl: async () => ({
      status: 'SUCCESS',
      structured_output: { ideas: [], staleReviews: [] },
      usage: { input_tokens: 150, cache_read_tokens: 50, output_tokens: 20 },
    }),
  });
  assert.equal(gOk.ok, true);
  assert.equal(gOk.usage.inputTokens, 100);

  // 2. distillTasteMemory
  const tasteCtx = { ratings: [{ rating: 'up', title: 'Add regression tests' }], history: [], preferences: {} };
  const tFail = await distillTasteMemory(tasteCtx, { env: noAgyEnv, existsSyncImpl: noExists });
  assert.equal(tFail.ok, false);
  assert.equal(tFail.status, 'unconfigured');
  const tOk = await distillTasteMemory(tasteCtx, {
    env: noKeyEnv,
    agyExecImpl: async () => ({
      status: 'SUCCESS',
      structured_output: { rules: [{ kind: 'prefer', repo: '', text: 'Favor fast regression tests.' }] },
      usage: { input_tokens: 180, cache_read_tokens: 30, output_tokens: 25 },
    }),
  });
  assert.equal(tOk.ok, true);
  assert.equal(tOk.usage.inputTokens, 150);

  // 3. extractRepoBacklog
  const backlogCtx = {
    repoContext: { repoName: 'repo-alpha' },
    roadmapDocs: { files: [{ relPath: 'docs/STATUS.md', excerpt: 'Ship feature X' }], manifestItems: [] },
  };
  const bFail = await extractRepoBacklog(backlogCtx, { env: noAgyEnv, existsSyncImpl: noExists });
  assert.equal(bFail.ok, false);
  assert.equal(bFail.status, 'unconfigured');
  const bOk = await extractRepoBacklog(backlogCtx, {
    env: noKeyEnv,
    agyExecImpl: async () => ({
      status: 'SUCCESS',
      structured_output: {
        items: [
          {
            key: 'ship-x',
            title: 'Ship feature X',
            summary: 'Delivers feature X.',
            technicalNotes: "What's new: implement X in src/x.mjs.",
            dependsOn: [],
            priority: 1,
            status: 'todo',
          },
        ],
      },
      usage: { input_tokens: 220, cache_read_tokens: 20, output_tokens: 45 },
    }),
  });
  assert.equal(bOk.ok, true);
  assert.equal(bOk.usage.inputTokens, 200);

  // 4. evaluateBacklogValidity
  const valCtx = {
    proposals: [{ id: 'spec_v1', title: 'Add health check', repoName: 'repo-alpha', repoPath: '/tmp/repo-alpha', status: 'proposed' }],
    backlogItems: [],
  };
  const vFail = await evaluateBacklogValidity(valCtx, { env: noAgyEnv, existsSyncImpl: noExists });
  assert.equal(vFail.ok, false);
  assert.equal(vFail.status, 'unconfigured');
  const vOk = await evaluateBacklogValidity(valCtx, {
    env: noKeyEnv,
    agyExecImpl: async () => ({
      status: 'SUCCESS',
      structured_output: { invalidItems: [] },
      usage: { input_tokens: 160, cache_read_tokens: 60, output_tokens: 15 },
    }),
  });
  assert.equal(vOk.ok, true);
  assert.equal(vOk.usage.inputTokens, 100);
});

test('static invariant: only decisions-client.mjs references Interactions API or x-goog-api-key', () => {
  const scriptsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scripts');
  const mjsFiles = fs.readdirSync(scriptsDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(mjsFiles.includes('decisions-client.mjs'));
  assert.ok(mjsFiles.includes('ideator.mjs'));

  for (const file of mjsFiles) {
    if (file === 'decisions-client.mjs') continue;
    const content = fs.readFileSync(path.join(scriptsDir, file), 'utf8');
    assert.equal(
      content.includes('generativelanguage.googleapis.com/v1beta/interactions'),
      false,
      `${file} must not reference generativelanguage.googleapis.com/v1beta/interactions`,
    );
    assert.equal(
      content.includes('x-goog-api-key'),
      false,
      `${file} must not reference x-goog-api-key`,
    );
  }
});

test('real spawn path strips Gemini API keys, passes schema file, awaits conversations clean, and removes leftover CLI brain dir before resolving', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-agy-spawn-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeBin = path.join(tmpRoot, 'fake-agy');
  const logFile = path.join(tmpRoot, 'calls.jsonl');
  const convId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  fs.mkdirSync(fakeHome, { recursive: true });

  // Fake agy executable written in Node (no shell quoting issues)
  const script = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    `const logFile = ${JSON.stringify(logFile)};`,
    `const convId = ${JSON.stringify(convId)};`,
    'const args = process.argv.slice(2);',
    'const record = {',
    '  args,',
    '  hasGeminiKey: "GEMINI_API_KEY" in process.env,',
    '  hasGoogleKey: "GOOGLE_API_KEY" in process.env,',
    '  hasSpecKey: "SPECULATIVE_DEV_API_KEY" in process.env,',
    '  agyHeadless: process.env.AGY_HEADLESS,',
    '  specDisable: process.env.SPECULATIVE_DEV_DISABLE,',
    '};',
    'const schemaIdx = args.indexOf("--json-schema");',
    'if (schemaIdx >= 0 && args[schemaIdx + 1]) {',
    '  record.schemaExists = fs.existsSync(args[schemaIdx + 1]);',
    '}',
    'fs.appendFileSync(logFile, JSON.stringify(record) + "\\n");',
    'if (args[0] === "conversations" && args[1] === "clean") {',
    '  // Intentionally leave brain/<convId> behind to mirror real agy conversations clean behavior',
    '  setTimeout(() => process.exit(0), 50);',
    '} else {',
    '  const brainDir = path.join(process.env.HOME, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");',
    '  fs.mkdirSync(brainDir, { recursive: true });',
    '  fs.writeFileSync(path.join(brainDir, "transcript.jsonl"), "stub\\n");',
    '  console.log("Booting headless session...");',
    '  console.log(JSON.stringify({',
    '    conversation_id: convId,',
    '    status: "SUCCESS",',
    '    model: "gemini-4-hydrogen-low",',
    '    structured_output: { invalidItems: [] },',
    '    usage: { input_tokens: 500, cache_read_tokens: 120, output_tokens: 30 },',
    '  }));',
    '}',
  ].join('\n');
  fs.writeFileSync(fakeBin, script, { mode: 0o755 });

  try {
    const res = await evaluateBacklogValidity(
      {
        proposals: [
          {
            id: 'spec_spawn_1',
            title: 'Test real spawn cleanup',
            repoName: 'repo-alpha',
            repoPath: '/tmp/repo-alpha',
            status: 'proposed',
          },
        ],
        backlogItems: [],
      },
      {
        env: {
          PATH: process.env.PATH,
          HOME: fakeHome,
          SPECULATIVE_DEV_AGY_BIN: fakeBin,
          GEMINI_API_KEY: 'AIzaSyMustBeStripped12345678901234',
          GOOGLE_API_KEY: 'AIzaSyMustBeStripped23456789012345',
          SPECULATIVE_DEV_API_KEY: 'AIzaSyMustBeStripped34567890123456',
          GEMINI_NO_KEYRING: '1',
        },
      },
    );

    // Immediately upon resolution (zero extra wait, as in one-shot CLI process.exit):
    assert.equal(res.ok, true);
    assert.equal(res.usage.inputTokens, 380);
    assert.equal(res.usage.outputTokens, 30);

    const leakedBrainDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', convId);
    assert.equal(
      fs.existsSync(leakedBrainDir),
      false,
      'Leftover CLI brain dir must be removed BEFORE evaluateBacklogValidity resolves',
    );

    const calls = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.length, 2, 'Expected 1 --print call followed by 1 awaited conversations clean call');
    assert.equal(calls[0].hasGeminiKey, false);
    assert.equal(calls[0].hasGoogleKey, false);
    assert.equal(calls[0].hasSpecKey, false);
    assert.equal(calls[0].agyHeadless, '1');
    assert.equal(calls[0].specDisable, '1');
    assert.equal(calls[0].schemaExists, true);
    assert.deepEqual(calls[1].args, ['conversations', 'clean', '--yes', convId]);
    assert.equal(calls[1].hasGeminiKey, false);

    // Also verify standalone top-level-await ESM process settles cleanly (never exits 13) and cleans brain dir before exit
    const ideatorUrl = new URL('../scripts/ideator.mjs', import.meta.url).href;
    const standaloneOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { evaluateBacklogValidity } from ${JSON.stringify(ideatorUrl)};` +
          `const r = await evaluateBacklogValidity({ proposals: [{ id: "spec_tla", title: "TLA check", repoName: "r", repoPath: "/tmp/r", status: "proposed" }], backlogItems: [] });` +
          `console.log(JSON.stringify({ ok: r.ok, status: r.status }));`,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: fakeHome,
          SPECULATIVE_DEV_AGY_BIN: fakeBin,
          GEMINI_NO_KEYRING: '1',
        },
        encoding: 'utf8',
      },
    );
    assert.deepEqual(JSON.parse(standaloneOut.trim()), { ok: true, status: 'ok' });
    assert.equal(fs.existsSync(leakedBrainDir), false, 'Standalone top-level-await exit must leave zero CLI brain dirs');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
