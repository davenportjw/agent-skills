import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_API_REVISION,
  DEFAULT_IDEATOR_MODEL,
  buildIdeatorRequest,
  generateCreativeCandidates,
  groundIdeatorCandidates,
  parseIdeatorResponse,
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

test('buildIdeatorRequest formats Interactions API payload with branch topology, cross-session themes, and schema', () => {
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

  assert.equal(req.model, DEFAULT_IDEATOR_MODEL);
  assert.equal(req.store, false);
  assert.deepEqual(req.generation_config, { thinking_level: 'low' });
  assert.equal(req.response_format.type, 'text');
  assert.equal(req.response_format.mime_type, 'application/json');
  assert.ok(req.response_format.schema.properties.ideas);
  assert.match(req.input, /feat\/etag-polling/);
  assert.match(req.input, /Active worktrees: etag-polling/);
  assert.match(req.input, /Cross-Session Continuity Signals/);
  assert.match(req.input, /aaaa1111, bbbb2222/);
  assert.match(req.input, /Add comments \(Too noisy\)/);
});

test('parseIdeatorResponse supports Interactions steps and outputs shapes and rejects malformed JSON', () => {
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
    () => parseIdeatorResponse({ outputs: [{ type: 'text', text: '{bad json' }] }),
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

test('generateCreativeCandidates sends Api-Revision header, fails closed without key, and redacts secrets on errors', async () => {
  const snap = makeSampleSnapshot();

  // Unconfigured fails closed
  const unconf = await generateCreativeCandidates(snap, {
    env: { GEMINI_NO_KEYRING: '1' },
  });
  assert.equal(unconf.ok, false);
  assert.equal(unconf.status, 'unconfigured');
  assert.deepEqual(unconf.ideas, []);

  // Secret is redacted on HTTP error
  const secret = 'AIzaSyIdeatorSuperSecretKey999';
  const errRes = await generateCreativeCandidates(snap, {
    env: { GEMINI_API_KEY: secret },
    ideatorFetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: { message: `Invalid key ${secret}` } }),
    }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 'auth_error');
  assert.equal(errRes.error.includes(secret), false);
  assert.match(errRes.error, /\[REDACTED\]/);

  // Happy path verifies wire headers and grounded candidates
  let capturedHeaders = null;
  const okRes = await generateCreativeCandidates(snap, {
    env: { GEMINI_API_KEY: secret },
    ideatorFetchImpl: async (_url, init) => {
      capturedHeaders = init.headers;
      const body = {
        model: 'gemini-4-hydrogen',
        steps: [
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ideas: [
                    {
                      title: 'Add BFCache resume test for polling loop',
                      repoName: 'repo-alpha',
                      angle: 'creative_leverage',
                      rationale: 'Ensures pageshow resumes background polling cleanly.',
                      implementationSketch: 'Dispatch pagehide then persisted pageshow in UI test.',
                      files: ['ui/index.html'],
                      linkedSessionIds: ['aaaa1111'],
                      branchContext: 'feat/etag-polling',
                    },
                  ],
                }),
              },
            ],
          },
        ],
        usage: { total_input_tokens: 450, total_output_tokens: 95 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(capturedHeaders['Api-Revision'], DEFAULT_API_REVISION);
  assert.equal(capturedHeaders['x-goog-api-key'], secret);
  assert.equal(okRes.ideas.length, 1);
  assert.equal(okRes.ideas[0].angle, 'creative_leverage');
  assert.equal(okRes.usage.inputTokens, 450);
  assert.equal(okRes.usage.outputTokens, 95);
});
