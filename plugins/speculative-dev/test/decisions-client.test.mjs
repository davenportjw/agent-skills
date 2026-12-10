import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  buildDecisionRequest,
  computeEmpiricalPrior,
  evaluateBranchPrediction,
  parseDecisionResponse,
  scoreCandidateWithDecisions,
} from '../scripts/decisions-client.mjs';

function startMockDecisionsServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : null;
      handler(req, res, body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/v1beta/decisions`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

const SAMPLE_CANDIDATE = {
  title: 'Add unit tests for retry backoff',
  category: 'test_coverage',
  sourceKind: 'conversation',
  repoName: 'demo-repo',
  evidence: 'User turn: "Next we should add unit tests for retry backoff in src/http.mjs"',
  files: ['src/http.mjs'],
  testHint: 'npm test',
  recentCommits: ['abc1234 feat: add retry loop'],
};

test('scoreCandidateWithDecisions sends exact /v1beta/decisions wire format and parses noul/choice/score', async () => {
  let capturedHeaders = null;
  let capturedBody = null;
  const mock = await startMockDecisionsServer((req, res, body) => {
    capturedHeaders = req.headers;
    capturedBody = body;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'gemini-decision-1',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.88, confidence: 0.88 },
          execution_lane: {
            type: 'choice',
            choice: 'auto_build',
            confidence: 0.81,
            probabilities: { auto_build: 0.81, propose_only: 0.16, skip: 0.03 },
          },
          review_tax: {
            type: 'score',
            score: 0.72,
            confidence: 0.68,
            probabilities: { '0': 0.35, '1': 0.58, '2': 0.07, '3': 0 },
          },
        },
        usage: { total_input_tokens: 412, total_output_tokens: 0 },
      }),
    );
  });

  try {
    const res = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
      config: { baseUrl: mock.url, model: 'gemini-decision-1' },
      env: { GEMINI_API_KEY: 'test-secret-key' },
      historySummary: {
        adopted: 4,
        discarded: 1,
        recentDiscardReasons: [{ title: 'Refactor docs', reason: 'Low priority' }],
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, 'scored');
    assert.equal(capturedHeaders['x-goog-api-key'], 'test-secret-key');
    assert.equal(capturedBody.model, 'gemini-decision-1');
    assert.equal(capturedBody.questions.worth_speculating.type, 'noul');
    assert.equal(capturedBody.questions.execution_lane.type, 'choice');
    assert.equal(capturedBody.questions.review_tax.type, 'score');
    assert.equal(capturedBody.input.length, 2);
    assert.match(capturedBody.input[1].text, /Refactor docs \(reason: Low priority\)/);

    assert.equal(res.decision.pAdopt, 0.88);
    assert.equal(res.decision.lane, 'auto_build');
    assert.equal(res.decision.reviewTax, 0.72);
    assert.equal(res.decision.usage.inputTokens, 412);
    assert.equal(res.decision.usage.outputTokens, 0);
  } finally {
    await mock.close();
  }
});

test('missing API key fails closed without fabricating scores', async () => {
  const res = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
    config: {},
    env: {},
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'unconfigured');
  assert.match(res.error, /GEMINI_API_KEY/);

  const gate = evaluateBranchPrediction(null, {
    mode: 'auto-budget',
    budgetRemaining: { builds: 2, tokens: 100000 },
  });
  assert.equal(gate.action, 'propose');
  assert.equal(gate.effectivePAdopt, null);
});

test('handles HTTP 401 auth errors and HTTP 500 API errors cleanly', async () => {
  const mock401 = await startMockDecisionsServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'API key not valid' } }));
  });
  const mock500 = await startMockDecisionsServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Internal backend failure' } }));
  });

  try {
    const r401 = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
      config: { baseUrl: mock401.url },
      env: { GEMINI_API_KEY: 'bad-key' },
    });
    assert.equal(r401.ok, false);
    assert.equal(r401.status, 'auth_error');
    assert.equal(r401.httpStatus, 401);

    const r500 = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
      config: { baseUrl: mock500.url },
      env: { GEMINI_API_KEY: 'ok-key' },
    });
    assert.equal(r500.ok, false);
    assert.equal(r500.status, 'api_error');
    assert.equal(r500.httpStatus, 500);
  } finally {
    await mock401.close();
    await mock500.close();
  }
});

test('parseDecisionResponse rejects malformed payloads and env overrides default URL', () => {
  assert.throws(() => parseDecisionResponse({}), /missing answers/);
  assert.throws(
    () => parseDecisionResponse({ answers: { worth_speculating: {} } }),
    /worth_speculating\.noul/,
  );
  const req = buildDecisionRequest(SAMPLE_CANDIDATE);
  assert.equal(req.input.length, 1);
});

test('SPECULATIVE_DEV_DECISIONS_URL env overrides defaults.json baseUrl', async () => {
  const mock = await startMockDecisionsServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'gemini-decision-1',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.77, confidence: 0.77 },
          execution_lane: { type: 'choice', choice: 'propose_only', confidence: 0.7 },
          review_tax: { type: 'score', score: 1.0, confidence: 0.6 },
        },
        usage: { total_input_tokens: 100, total_output_tokens: 0 },
      }),
    );
  });
  try {
    const res = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
      config: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/decisions' },
      env: { GEMINI_API_KEY: 'k', SPECULATIVE_DEV_DECISIONS_URL: mock.url },
    });
    assert.equal(res.ok, true);
    assert.equal(res.decision.pAdopt, 0.77);
  } finally {
    await mock.close();
  }
});

test('Beta-Binomial prior, low-hit-rate auto-throttle, and EV/budget policy gate', () => {
  const highDecision = { pAdopt: 0.9, lane: 'auto_build', reviewTax: 0.6 };

  // Propose-only mode holds auto-eligible candidate
  const holdInPropose = evaluateBranchPrediction(highDecision, {
    mode: 'propose',
    budgetRemaining: { builds: 2, tokens: 100000 },
  });
  assert.equal(holdInPropose.action, 'propose');
  assert.match(holdInPropose.reason, /propose-only/);

  // Auto-budget mode with budget allows auto_build
  const autoAllow = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    budgetRemaining: { builds: 2, tokens: 100000 },
  });
  assert.equal(autoAllow.action, 'auto_build');
  assert.equal(autoAllow.throttled, false);
  assert.ok(autoAllow.expectedValue > 0.25);

  // Auto-budget with exhausted daily builds falls back to propose
  const exhausted = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    budgetRemaining: { builds: 0, tokens: 100000 },
  });
  assert.equal(exhausted.action, 'propose');
  assert.match(exhausted.reason, /budget is exhausted/);

  // Low observed hit rate throttles auto-build after minResolvedForThrottle (5)
  const poorStats = { adopted: 1, steered: 0, discarded: 4, flushedRed: 1 };
  const prior = computeEmpiricalPrior(poorStats, { priorAlpha: 2, priorBeta: 2 });
  assert.equal(prior.resolved, 6);
  assert.ok(prior.observedHitRate < 0.35);

  const throttled = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    stats: poorStats,
    calibrationConfig: { minResolvedForThrottle: 5, minHitRateForAuto: 0.35 },
    budgetRemaining: { builds: 2, tokens: 100000 },
  });
  assert.equal(throttled.action, 'propose');
  assert.equal(throttled.throttled, true);
  assert.match(throttled.reason, /throttled/i);

  // Skip lane drops candidate
  const dropped = evaluateBranchPrediction(
    { pAdopt: 0.85, lane: 'skip', reviewTax: 0.2 },
    { mode: 'auto-budget', budgetRemaining: { builds: 2, tokens: 100000 } },
  );
  assert.equal(dropped.action, 'drop');
});
