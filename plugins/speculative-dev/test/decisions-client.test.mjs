import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_DECISIONS_MODEL,
  buildDecisionRequest,
  buildVertexDecisionsUrl,
  clearAdcTokenCache,
  clearKeychainCache,
  computeEmpiricalPrior,
  deleteKeychainSecret,
  evaluateBranchPrediction,
  inferIdeaSize,
  isAdcReauthError,
  isSupportedVertexDecisionsLocation,
  parseDecisionResponse,
  readKeychainSecret,
  readKeychainSecretCached,
  resolveDecisionsAuth,
  resolveVertexAdcToken,
  scoreCandidateWithDecisions,
  verifyDecisionsConnection,
  writeKeychainSecret,
} from '../scripts/decisions-client.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';

function startMockDecisionsServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      let body = null;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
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
        model: 'gemini-decision-2',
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
      config: { baseUrl: mock.url, model: 'gemini-decision-2' },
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
    assert.equal(capturedBody.model, 'gemini-decision-2');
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
    env: { GEMINI_NO_KEYRING: '1' },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'unconfigured');
  assert.match(res.error, /GEMINI_API_KEY/);
  assert.match(res.error, /Keychain/i);
  assert.match(res.error, /gemini-api/);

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
  assert.equal(req.model, DEFAULT_DECISIONS_MODEL);
  assert.equal(DEFAULT_DECISIONS_MODEL, 'gemini-decision-2');
  assert.equal(req.input.length, 1);

  const zeroBound = parseDecisionResponse({
    answers: {
      worth_speculating: { type: 'noul', noul: 0, confidence: 1 },
      execution_lane: { type: 'choice', choice: 'skip', confidence: 1 },
      review_tax: { type: 'score', score: 0, confidence: 1 },
    },
  });
  assert.equal(zeroBound.model, 'gemini-decision-2');
  assert.equal(zeroBound.pAdopt, 0);
  assert.equal(zeroBound.worthConfidence, 1);

  const oneBound = parseDecisionResponse({
    answers: {
      worth_speculating: { type: 'noul', noul: 1, confidence: 1 },
      execution_lane: { type: 'choice', choice: 'auto_build', confidence: 1 },
      review_tax: { type: 'score', score: 0, confidence: 1 },
    },
  });
  assert.equal(oneBound.pAdopt, 1);
  assert.equal(oneBound.worthConfidence, 1);
});

test('SPECULATIVE_DEV_DECISIONS_URL env overrides defaults.json baseUrl', async () => {
  const mock = await startMockDecisionsServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'gemini-decision-2',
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

  // Legacy `builds: 0` is retired and does NOT block auto_build when tokens remain
  const legacyBuildsIgnored = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    budgetRemaining: { builds: 0, tokens: 100000 },
  });
  assert.equal(legacyBuildsIgnored.action, 'auto_build');

  // Auto-budget with exhausted daily token limit falls back to propose (drop vs queue_next_day)
  const exhaustedDrop = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    budgetRemaining: { tokens: 0 },
    tokenLimitOverflow: 'drop',
  });
  assert.equal(exhaustedDrop.action, 'propose');
  assert.equal(exhaustedDrop.autoEligible, true);
  assert.equal(exhaustedDrop.deferredByTokenLimit, true);
  assert.match(exhaustedDrop.reason, /daily token limit is reached.*dropped/i);

  const exhaustedQueue = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    budgetRemaining: { tokens: 0 },
    tokenLimitOverflow: 'queue_next_day',
  });
  assert.equal(exhaustedQueue.action, 'propose');
  assert.equal(exhaustedQueue.autoEligible, true);
  assert.equal(exhaustedQueue.deferredByTokenLimit, true);
  assert.match(exhaustedQueue.reason, /daily token limit is reached.*next day/i);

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

test('readKeychainSecret supports darwin/linux, validates inputs, and fails closed on errors', () => {
  const calls = [];
  const fakeExec = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return '  kc-secret-value-123  \n';
  };

  // darwin without account
  assert.equal(
    readKeychainSecret({ service: 'gemini-api', platform: 'darwin', execFileSyncImpl: fakeExec, timeoutMs: 900 }),
    'kc-secret-value-123',
  );
  assert.equal(calls[0].cmd, 'security');
  assert.deepEqual(calls[0].args, ['find-generic-password', '-s', 'gemini-api', '-w']);
  assert.equal(calls[0].opts.timeout, 900);
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'ignore']);

  // darwin with account
  assert.equal(
    readKeychainSecret({
      service: 'gemini-api',
      account: 'jason',
      platform: 'darwin',
      execFileSyncImpl: fakeExec,
    }),
    'kc-secret-value-123',
  );
  assert.deepEqual(calls[1].args, ['find-generic-password', '-s', 'gemini-api', '-a', 'jason', '-w']);

  // linux with account
  assert.equal(
    readKeychainSecret({
      service: 'gemini-api',
      account: 'jason',
      platform: 'linux',
      execFileSyncImpl: fakeExec,
    }),
    'kc-secret-value-123',
  );
  assert.equal(calls[2].cmd, 'secret-tool');
  assert.deepEqual(calls[2].args, ['lookup', 'service', 'gemini-api', 'account', 'jason']);

  // unsupported platform does not invoke execFileSync
  const beforeUnsupported = calls.length;
  assert.equal(
    readKeychainSecret({ service: 'gemini-api', platform: 'win32', execFileSyncImpl: fakeExec }),
    '',
  );
  assert.equal(calls.length, beforeUnsupported);

  // invalid service/account inputs (empty, NUL, control chars, leading hyphen) never invoke execFileSync
  for (const bad of [
    { service: '' },
    { service: '   ' },
    { service: 'gemini\0api' },
    { service: 'gemini\napi' },
    { service: '-w' },
    { service: 'gemini-api', account: 'bad\0acct' },
    { service: 'gemini-api', account: '-a' },
  ]) {
    assert.equal(
      readKeychainSecret({ ...bad, platform: 'darwin', execFileSyncImpl: fakeExec }),
      '',
    );
  }
  assert.equal(calls.length, beforeUnsupported);

  // throwing execFileSync fails closed cleanly
  assert.equal(
    readKeychainSecret({
      service: 'gemini-api',
      platform: 'darwin',
      execFileSyncImpl: () => {
        throw new Error('security: SecKeychainSearchCopyNext: item not found');
      },
    }),
    '',
  );
});

test('resolveDecisionsAuth enforces precedence (env > config > keychain), opt-outs, and fail-closed', () => {
  let keychainCalls = 0;
  const mockKeychain = () => {
    keychainCalls += 1;
    return 'keychain-secret-abc';
  };

  // 1. Keychain resolves when env/config are unset
  const fromKeychain = resolveDecisionsAuth({}, {}, { readKeychainImpl: mockKeychain });
  assert.equal(fromKeychain.apiKey, 'keychain-secret-abc');
  assert.equal(fromKeychain.source, 'keychain');
  assert.equal(fromKeychain.keychainService, 'gemini-api');
  assert.equal(keychainCalls, 1);

  // 2. Env precedence: SPECULATIVE_DEV_API_KEY > GEMINI_API_KEY > GOOGLE_API_KEY > config.apiKey > keychain
  const fromSpecEnv = resolveDecisionsAuth(
    { apiKey: 'cfg-key' },
    { SPECULATIVE_DEV_API_KEY: 'spec-key', GEMINI_API_KEY: 'gem-key', GOOGLE_API_KEY: 'goog-key' },
    { readKeychainImpl: mockKeychain },
  );
  assert.equal(fromSpecEnv.apiKey, 'spec-key');
  assert.equal(fromSpecEnv.source, 'env');
  assert.equal(keychainCalls, 1); // keychain was NOT called

  const fromGeminiEnv = resolveDecisionsAuth(
    { apiKey: 'cfg-key' },
    { GEMINI_API_KEY: 'gem-key', GOOGLE_API_KEY: 'goog-key' },
    { readKeychainImpl: mockKeychain },
  );
  assert.equal(fromGeminiEnv.apiKey, 'gem-key');
  assert.equal(fromGeminiEnv.source, 'env');
  assert.equal(keychainCalls, 1);

  const fromGoogleEnv = resolveDecisionsAuth(
    { apiKey: 'cfg-key' },
    { GOOGLE_API_KEY: 'goog-key' },
    { readKeychainImpl: mockKeychain },
  );
  assert.equal(fromGoogleEnv.apiKey, 'goog-key');
  assert.equal(fromGoogleEnv.source, 'env');
  assert.equal(keychainCalls, 1);

  const fromConfig = resolveDecisionsAuth(
    { apiKey: 'cfg-key' },
    {},
    { readKeychainImpl: mockKeychain },
  );
  assert.equal(fromConfig.apiKey, 'cfg-key');
  assert.equal(fromConfig.source, 'config');
  assert.equal(keychainCalls, 1);

  // 3. Opt-outs prevent keychain lookup
  const optOutNoKeyring = resolveDecisionsAuth(
    {},
    { GEMINI_NO_KEYRING: '1' },
    { readKeychainImpl: mockKeychain },
  );
  assert.equal(optOutNoKeyring.apiKey, '');
  assert.equal(optOutNoKeyring.source, 'none');

  const optOutSpecFlag = resolveDecisionsAuth(
    {},
    { SPECULATIVE_DEV_NO_KEYCHAIN: '1' },
    { readKeychainImpl: mockKeychain },
  );
  assert.equal(optOutSpecFlag.apiKey, '');
  assert.equal(optOutSpecFlag.source, 'none');

  const optOutConfig = resolveDecisionsAuth(
    { useKeychain: false },
    {},
    { readKeychainImpl: mockKeychain },
  );
  assert.equal(optOutConfig.apiKey, '');
  assert.equal(optOutConfig.source, 'none');
  assert.equal(keychainCalls, 1); // none of the opt-outs invoked keychain

  // 4. Failing keychain fails closed
  const failedKeychain = resolveDecisionsAuth(
    {},
    {},
    {
      readKeychainImpl: () => {
        throw new Error('keychain locked');
      },
    },
  );
  assert.equal(failedKeychain.apiKey, '');
  assert.equal(failedKeychain.source, 'none');
});

test('readKeychainSecretCached respects TTL and clearKeychainCache()', () => {
  clearKeychainCache();
  try {
    let calls = 0;
    let secret = 'first-keychain-key';
    const fakeExec = () => {
      calls += 1;
      return `${secret}\n`;
    };

    const t0 = 1_700_000_000_000;
    const v1 = readKeychainSecretCached({
      service: 'gemini-api',
      platform: 'darwin',
      execFileSyncImpl: fakeExec,
      ttlMs: 60_000,
      nowMs: t0,
    });
    assert.equal(v1, 'first-keychain-key');
    assert.equal(calls, 1);

    // Within TTL: served from cache without calling execFileSync again
    secret = 'rotated-keychain-key';
    const v2 = readKeychainSecretCached({
      service: 'gemini-api',
      platform: 'darwin',
      execFileSyncImpl: fakeExec,
      ttlMs: 60_000,
      nowMs: t0 + 30_000,
    });
    assert.equal(v2, 'first-keychain-key');
    assert.equal(calls, 1);

    // After TTL expires: refreshes from keychain
    const v3 = readKeychainSecretCached({
      service: 'gemini-api',
      platform: 'darwin',
      execFileSyncImpl: fakeExec,
      ttlMs: 60_000,
      nowMs: t0 + 60_001,
    });
    assert.equal(v3, 'rotated-keychain-key');
    assert.equal(calls, 2);

    // clearKeychainCache() forces immediate reload even within TTL
    secret = 'third-keychain-key';
    clearKeychainCache();
    const v4 = readKeychainSecretCached({
      service: 'gemini-api',
      platform: 'darwin',
      execFileSyncImpl: fakeExec,
      ttlMs: 60_000,
      nowMs: t0 + 60_005,
    });
    assert.equal(v4, 'third-keychain-key');
    assert.equal(calls, 3);
  } finally {
    clearKeychainCache();
  }
});

test('scoreCandidateWithDecisions uses keychain key and redacts echoed secret on error', async () => {
  const secret = 'AIzaSyTestSecretKeyNeverLeak12345';
  const mock = await startMockDecisionsServer((req, res) => {
    assert.equal(req.headers['x-goog-api-key'], secret);
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid key: ${secret}` } }));
  });

  try {
    const res = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
      config: { baseUrl: mock.url },
      env: {},
      readKeychainImpl: () => secret,
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'auth_error');
    assert.equal(res.error.includes(secret), false);
    assert.match(res.error, /\[REDACTED\]/);
  } finally {
    await mock.close();
  }
});

test('writeKeychainSecret and deleteKeychainSecret support darwin/linux, validate inputs, clear cache, and redact errors', () => {
  clearKeychainCache();
  try {
    const calls = [];
    const secret = 'AIzaSyFakeKeychainWriteSecret777';
    let stored = '';
    const fakeExec = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (cmd === 'security' && args[0] === 'find-generic-password') {
        if (!stored) throw new Error('item not found');
        return `${stored}\n`;
      }
      if (cmd === 'security' && args[0] === 'add-generic-password') {
        stored = args[args.indexOf('-w') + 1];
        return '';
      }
      if (cmd === 'security' && args[0] === 'delete-generic-password') {
        stored = '';
        return '';
      }
      if (cmd === 'secret-tool' && args[0] === 'store') {
        stored = opts.input;
        return '';
      }
      if (cmd === 'secret-tool' && args[0] === 'clear') {
        stored = '';
        return '';
      }
      return '';
    };

    // Prime cache with empty lookup
    assert.equal(
      readKeychainSecretCached({
        service: 'gemini-api',
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        ttlMs: 60_000,
      }),
      '',
    );

    // 1. darwin write uses `security add-generic-password -U ...`, clears cache, never returns secret
    const dWrite = writeKeychainSecret({
      apiKey: secret,
      service: 'gemini-api',
      account: 'alice',
      platform: 'darwin',
      execFileSyncImpl: fakeExec,
    });
    assert.deepEqual(dWrite, { ok: true, service: 'gemini-api', account: 'alice' });
    assert.equal(JSON.stringify(dWrite).includes(secret), false);
    const writeCall = calls.find((c) => c.cmd === 'security' && c.args[0] === 'add-generic-password');
    assert.deepEqual(writeCall.args, [
      'add-generic-password',
      '-U',
      '-s',
      'gemini-api',
      '-a',
      'alice',
      '-w',
      secret,
    ]);
    assert.deepEqual(writeCall.opts.stdio, ['ignore', 'ignore', 'pipe']);
    assert.equal(writeCall.opts.timeout, 3000);

    // Cache was cleared on write, so immediate cached read sees new secret
    assert.equal(
      readKeychainSecretCached({
        service: 'gemini-api',
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        ttlMs: 60_000,
      }),
      secret,
    );

    // 2. darwin delete uses `security delete-generic-password`, clears cache
    const dDel = deleteKeychainSecret({
      service: 'gemini-api',
      account: 'alice',
      platform: 'darwin',
      execFileSyncImpl: fakeExec,
    });
    assert.deepEqual(dDel, { ok: true, service: 'gemini-api', account: 'alice' });
    const delCall = calls.find((c) => c.cmd === 'security' && c.args[0] === 'delete-generic-password');
    assert.deepEqual(delCall.args, ['delete-generic-password', '-s', 'gemini-api', '-a', 'alice']);
    assert.equal(
      readKeychainSecretCached({
        service: 'gemini-api',
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        ttlMs: 60_000,
      }),
      '',
    );

    // 3. linux write passes secret via stdin (never argv) and delete uses `secret-tool clear`
    const lWrite = writeKeychainSecret({
      apiKey: secret,
      service: 'gemini-api',
      account: 'bob',
      platform: 'linux',
      execFileSyncImpl: fakeExec,
    });
    assert.deepEqual(lWrite, { ok: true, service: 'gemini-api', account: 'bob' });
    const linuxWriteCall = calls.find((c) => c.cmd === 'secret-tool' && c.args[0] === 'store');
    assert.deepEqual(linuxWriteCall.args, [
      'store',
      '--label=Gemini API Key (speculative-dev)',
      'service',
      'gemini-api',
      'account',
      'bob',
    ]);
    assert.equal(linuxWriteCall.args.includes(secret), false);
    assert.equal(linuxWriteCall.opts.input, secret);
    assert.deepEqual(linuxWriteCall.opts.stdio, ['pipe', 'ignore', 'pipe']);

    const lDel = deleteKeychainSecret({
      service: 'gemini-api',
      account: 'bob',
      platform: 'linux',
      execFileSyncImpl: fakeExec,
    });
    assert.deepEqual(lDel, { ok: true, service: 'gemini-api', account: 'bob' });
    const linuxDelCall = calls.find((c) => c.cmd === 'secret-tool' && c.args[0] === 'clear');
    assert.deepEqual(linuxDelCall.args, ['clear', 'service', 'gemini-api', 'account', 'bob']);

    // 4. Invalid API keys (empty, spaces, newlines, control chars) and bad service/account are rejected without invoking exec
    const beforeInvalid = calls.length;
    for (const bad of [
      { apiKey: '' },
      { apiKey: '   ' },
      { apiKey: 'key with space' },
      { apiKey: 'key\nnewline' },
      { apiKey: 'key\x00nul' },
      { apiKey: secret, service: '' },
      { apiKey: secret, service: '-s' },
      { apiKey: secret, account: '-a' },
      { apiKey: secret, platform: 'win32' },
    ]) {
      const r = writeKeychainSecret({
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        ...bad,
      });
      assert.equal(r.ok, false);
      assert.equal(r.error.includes(secret), false);
    }
    assert.equal(calls.length, beforeInvalid);

    // 5. Errors redact any accidental secret echo in stderr or message
    const failedWrite = writeKeychainSecret({
      apiKey: secret,
      service: 'gemini-api',
      account: 'alice',
      platform: 'darwin',
      execFileSyncImpl: () => {
        const err = new Error(`Command failed: security add-generic-password -w ${secret}`);
        err.stderr = Buffer.from(`security failed for secret ${secret}\n`);
        throw err;
      },
    });
    assert.equal(failedWrite.ok, false);
    assert.equal(failedWrite.error.includes(secret), false);
    assert.match(failedWrite.error, /\[REDACTED\]/);
  } finally {
    clearKeychainCache();
  }
});

test('verifyDecisionsConnection sends 1-question health check, handles errors, and respects fetchImpl', async () => {
  const secret = 'AIzaSyVerifySecret99999';
  let capturedBody = null;
  let capturedHeaders = null;
  const mock = await startMockDecisionsServer((req, res, body) => {
    capturedHeaders = req.headers;
    capturedBody = body;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.91, confidence: 0.91 },
        },
        usage: { total_input_tokens: 40, total_output_tokens: 0 },
      }),
    );
  });

  try {
    // 1. Live HTTP test server success
    const okRes = await verifyDecisionsConnection({
      config: { baseUrl: mock.url },
      env: {},
      readKeychainImpl: () => secret,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.source, 'keychain');
    assert.equal(okRes.model, 'gemini-decision-2');
    assert.equal(typeof okRes.latencyMs, 'number');
    assert.equal(okRes.error, '');
    assert.equal(JSON.stringify(okRes).includes(secret), false);
    assert.equal(capturedHeaders['x-goog-api-key'], secret);
    assert.deepEqual(Object.keys(capturedBody.questions), ['worth_speculating']);

    // 2. Unconfigured fails closed
    const unconf = await verifyDecisionsConnection({
      config: { baseUrl: mock.url },
      env: { GEMINI_NO_KEYRING: '1' },
    });
    assert.equal(unconf.ok, false);
    assert.equal(unconf.source, 'none');
    assert.match(unconf.error, /GEMINI_API_KEY/);

    // 3. Injected fetchImpl 401 redacts echoed secret
    const badAuth = await verifyDecisionsConnection({
      config: { baseUrl: 'https://example.invalid/v1beta/decisions' },
      env: { GEMINI_API_KEY: secret },
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: { message: `Rejected ${secret}` } }),
      }),
    });
    assert.equal(badAuth.ok, false);
    assert.equal(badAuth.source, 'env');
    assert.equal(badAuth.error.includes(secret), false);
    assert.match(badAuth.error, /\[REDACTED\]/);
  } finally {
    await mock.close();
  }
});

test('Thumbs up/down ratings feed Decisions prompt feedback block, unsettled empirical prior, and auto-build guard', () => {
  const req = buildDecisionRequest(SAMPLE_CANDIDATE, {
    adopted: 1,
    discarded: 0,
    thumbsUp: 3,
    thumbsDown: 1,
    recentUpvoted: [
      { title: 'Add timeout regression test', repoName: 'demo-repo', angle: 'branch_momentum', note: 'Super useful' },
    ],
    recentDownvoted: [
      { title: 'Rename internal helper variables', repoName: 'demo-repo', angle: 'creative_leverage', note: 'Cosmetic' },
    ],
    anglePreferences: {
      branch_momentum: { up: 3, down: 0 },
      creative_leverage: { up: 0, down: 1 },
    },
  });
  assert.equal(req.input.length, 2);
  const fbText = req.input[1].text;
  assert.match(fbText, /thumbs_up=3, thumbs_down=1/);
  assert.match(fbText, /branch_momentum \(3 up \/ 0 down\)/);
  assert.match(fbText, /explicitly upvoted/);
  assert.match(fbText, /Add timeout regression test/);
  assert.match(fbText, /explicitly downvoted/);
  assert.match(fbText, /Rename internal helper variables/);

  // Unsettled thumbs gently nudge posteriorMean without inflating hard resolved/hit-rate counts
  const neutral = computeEmpiricalPrior({ adopted: 0, discarded: 0, flushedRed: 0 });
  const upPrior = computeEmpiricalPrior({
    adopted: 0,
    discarded: 0,
    flushedRed: 0,
    thumbsUp: 4,
    unsettledThumbsUp: 4,
  });
  const downPrior = computeEmpiricalPrior({
    adopted: 0,
    discarded: 0,
    flushedRed: 0,
    thumbsDown: 4,
    unsettledThumbsDown: 4,
  });
  assert.equal(upPrior.resolved, 0);
  assert.equal(upPrior.observedHitRate, null);
  assert.ok(upPrior.posteriorMean > neutral.posteriorMean);
  assert.ok(downPrior.posteriorMean < neutral.posteriorMean);

  // Downvoted proposal never auto-builds even when lane=auto_build and P(adopt) is very high
  const highDecision = {
    pAdopt: 0.94,
    lane: 'auto_build',
    reviewTax: 0.3,
  };
  const gatedDown = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    userRating: 'down',
    stats: { adopted: 3, discarded: 0, flushedRed: 0 },
    budgetRemaining: { builds: 2, tokens: 50000 },
  });
  assert.equal(gatedDown.action, 'propose');
  assert.match(gatedDown.reason, /downvoted/i);
});

test('Setup preferences and learned Taste Memory rules feed Decisions prompt and scrub secrets', () => {
  const req = buildDecisionRequest(SAMPLE_CANDIDATE, {
    preferences: {
      configured: true,
      impactFocus: ['edge_case_tests', 'reliability_guards'],
      avoidWork: ['docs_copy'],
      focusRepos: ['agent-skills'],
      ignoreRepos: ['scratch-repo'],
      customGuidance: 'Keep token AIzaSyPrefSecretLeak1234567890 out and favor branch tests.',
    },
    tasteRules: [
      {
        kind: 'prefer',
        repo: 'agent-skills',
        text: 'Favor focused regression tests over broad refactors.',
        pinned: true,
      },
      {
        kind: 'avoid',
        repo: '',
        text: 'Avoid doc tweaks containing Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.a.b.',
        pinned: false,
      },
    ],
    recentUpvoted: [
      { title: 'Add ETag test', repoName: 'agent-skills', angle: 'branch_momentum', note: 'Key ghp_AbCdEfGhIjKlMnOpQrStUvWxYz1234' },
    ],
  });
  assert.equal(req.input.length, 2);
  const fbText = req.input[1].text;
  assert.match(fbText, /Regression & edge-case tests/);
  assert.match(fbText, /Docs & copy tweaks/);
  assert.match(fbText, /Priority repos: agent-skills/);
  assert.match(fbText, /Ignored repos \(should skip\): scratch-repo/);
  assert.match(fbText, /Learned developer taste memory rules:/);
  assert.match(fbText, /Favor focused regression tests/);
  assert.equal(fbText.includes('AIzaSyPrefSecretLeak1234567890'), false);
  assert.equal(fbText.includes('ghp_AbCdEfGhIjKlMnOpQrStUvWxYz1234'), false);
  assert.equal(fbText.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), false);
  assert.match(fbText, /\[REDACTED\]/);

  const backlogReq = buildDecisionRequest({
    title: 'Complete Wave 3 Dual Opus sign-off for practice_throwing',
    repoName: 'turflight',
    sourceKind: 'backlog',
    angle: 'roadmap_unblocked',
    sourceDoc: 'docs/STATUS.md',
    unblocksCount: 3,
    astBlastRadius: {
      callers: 4,
      affectedFiles: 2,
      affectedRoutes: ['/api/throw'],
      riskLevel: 'low',
      summary: '4 callers across 2 files (low blast radius)',
    },
    targetedTestCommand: 'npx --no -- vitest run tests/throwing.test.ts',
    projectLawsDigest: 'Zero em-dashes. Secret AIzaSyLawSecretLeak1234567890 must scrub.',
    impactSummary: 'Promotes the 3-stage throwing bay prototype to shipped kiosk status.',
  });
  assert.match(backlogReq.input[0].text, /Source roadmap doc: docs\/STATUS\.md/);
  assert.match(backlogReq.input[0].text, /Dependency impact: Unblocks 3 downstream project items/);
  assert.match(backlogReq.input[0].text, /AST blast radius: 4 callers across 2 files \(low blast radius\) \(routes: \/api\/throw\)/);
  assert.match(backlogReq.input[0].text, /AST targeted test command: npx --no -- vitest run tests\/throwing\.test\.ts/);
  assert.match(backlogReq.input[0].text, /Project laws reminder:/);
  assert.equal(backlogReq.input[0].text.includes('AIzaSyLawSecretLeak1234567890'), false);
});

test('ideaSize and challengeNote flow into Decisions prompt and L/XL ideas never auto-build', () => {
  const bigCand = {
    ...SAMPLE_CANDIDATE,
    title: 'Build interactive scenario simulator for speculative branches',
    angle: 'bold_feature',
    ideaSize: 'XL',
    challengeNote: 'Static text proposals hide UX tradeoffs until after code is written.',
  };
  const req = buildDecisionRequest(bigCand, {
    preferences: { impactFocus: ['new_features', 'bold_bets'] },
    sizePreferences: { XL: { up: 2, down: 0 }, S: { up: 0, down: 3 } },
  });
  assert.match(req.input[0].text, /Estimated idea size: XL \(Big bet \/ epic/);
  assert.match(req.input[0].text, /Adversarial challenge: Static text proposals hide UX tradeoffs/);
  assert.match(req.input[1].text, /Net-new features & capabilities/);
  assert.match(req.input[1].text, /Bold bets & adversarial challenges/);
  assert.match(req.input[1].text, /Idea size preferences: XL \(2 up \/ 0 down\), S \(0 up \/ 3 down\)/);

  const highDecision = { pAdopt: 0.94, lane: 'auto_build', reviewTax: 0.5 };
  const heldL = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    ideaSize: 'L',
    budgetRemaining: { builds: 2, tokens: 100000 },
  });
  assert.equal(heldL.action, 'propose');
  assert.match(heldL.reason, /Size L idea held for human review/);

  const heldXL = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    ideaSize: 'XL',
    budgetRemaining: { builds: 2, tokens: 100000 },
  });
  assert.equal(heldXL.action, 'propose');
  assert.match(heldXL.reason, /Size XL idea held for human review/);

  const allowedS = evaluateBranchPrediction(highDecision, {
    mode: 'auto-budget',
    ideaSize: 'S',
    budgetRemaining: { builds: 2, tokens: 100000 },
  });
  assert.equal(allowedS.action, 'auto_build');

  // Roadmap priority (unblocksCount) must not inflate implementation size to L
  const tinyUnblocker = {
    sourceKind: 'backlog',
    angle: 'roadmap_unblocked',
    unblocksCount: 3,
    files: ['scripts/config.mjs'],
    decision: { reviewTax: 0.3 },
  };
  assert.equal(inferIdeaSize(tinyUnblocker), 'XS');
  const smallUnblocker = {
    sourceKind: 'backlog',
    angle: 'roadmap_unblocked',
    unblocksCount: 3,
    files: ['scripts/config.mjs', 'scripts/helper.mjs'],
    decision: { reviewTax: 0.8 },
  };
  assert.equal(inferIdeaSize(smallUnblocker), 'S');
  const heavyUnblocker = {
    sourceKind: 'backlog',
    angle: 'roadmap_unblocked',
    unblocksCount: 1,
    files: ['scripts/a.mjs'],
    decision: { reviewTax: 2.0 },
  };
  assert.equal(inferIdeaSize(heavyUnblocker), 'L');
});

test('buildDecisionRequest labels whats-new technical notes, signals missing notes, and penalizes UI deep links', () => {
  const withNotes = buildDecisionRequest({
    ...SAMPLE_CANDIDATE,
    technicalNotes: "What's new: add exponential backoff jitter in src/worker.mjs and unit tests.",
  });
  assert.match(withNotes.input[0].text, /Technical notes \(what's new\): What's new: add exponential backoff/);
  assert.match(withNotes.questions.worth_speculating.criteria.false_description, /sidecar:\/\//);
  assert.match(withNotes.questions.worth_speculating.criteria.false_description, /net-new code or behavior change/i);

  const withoutNotes = buildDecisionRequest({
    ...SAMPLE_CANDIDATE,
    technicalNotes: '',
    implementationSketch: '',
  });
  assert.match(withoutNotes.input[0].text, /Technical notes \(what's new\): none provided/);
});

test('Google Cloud Vertex AI Decisions API (vertex-adc): URL builder, ADC OAuth refresh cache, Bearer scoring, and CLI auth vertex', async () => {
  clearAdcTokenCache();
  assert.equal(
    buildVertexDecisionsUrl('my-gcp-project', 'global'),
    'https://aiplatform.googleapis.com/v1/projects/my-gcp-project/locations/global/decisions',
  );
  assert.equal(
    buildVertexDecisionsUrl('my-gcp-project', 'us-central1'),
    'https://us-central1-aiplatform.googleapis.com/v1/projects/my-gcp-project/locations/us-central1/decisions',
  );
  assert.throws(() => buildVertexDecisionsUrl('../evil', 'global'), /Invalid Google Cloud project ID/);
  assert.throws(() => buildVertexDecisionsUrl('my-gcp-project', 'bad/loc'), /Invalid Google Cloud location/);

  // Env SPECULATIVE_DEV_VERTEX_PROJECT selects vertex-adc even when keychain would return a key
  const vertexEnvAuth = resolveDecisionsAuth(
    {},
    { SPECULATIVE_DEV_VERTEX_PROJECT: 'demo-proj' },
    { readKeychainImpl: () => 'keychain-key' },
  );
  assert.equal(vertexEnvAuth.configured, true);
  assert.equal(vertexEnvAuth.authType, 'vertex');
  assert.equal(vertexEnvAuth.source, 'vertex-adc');
  assert.equal(vertexEnvAuth.vertexProject, 'demo-proj');
  assert.equal(vertexEnvAuth.vertexLocation, 'global');
  assert.equal(
    vertexEnvAuth.baseUrl,
    'https://aiplatform.googleapis.com/v1/projects/demo-proj/locations/global/decisions',
  );

  // ADC authorized_user JSON refresh token exchange + caching + secret redaction
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-vertex-adc-'));
  const adcFile = path.join(tmpDir, 'adc.json');
  const statePath = path.join(tmpDir, 'state.json');
  const configPath = path.join(tmpDir, 'config.json');
  let oauthCalls = 0;
  let capturedVertexHeaders = null;
  let capturedVertexBody = null;

  const mock = await startMockDecisionsServer((req, res, body) => {
    if (req.url === '/token') {
      oauthCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'ya29.MockVertexBearerTokenSecret', expires_in: 3600 }));
      return;
    }
    capturedVertexHeaders = req.headers;
    capturedVertexBody = body;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // Vertex AI omits top-level `model` in response body; client fills resolved model
    res.end(
      JSON.stringify({
        answers: {
          worth_speculating: { type: 'noul', noul: 0.91, confidence: 0.91 },
          execution_lane: {
            type: 'choice',
            choice: 'auto_build',
            confidence: 0.85,
            probabilities: { auto_build: 0.85, propose_only: 0.12, skip: 0.03 },
          },
          review_tax: { type: 'score', score: 0.45, confidence: 0.8 },
        },
        usage: { total_input_tokens: 210, total_output_tokens: 0 },
      }),
    );
  });

  try {
    const tokenEndpoint = mock.url.replace('/v1beta/decisions', '/token');
    fs.writeFileSync(
      adcFile,
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid-123',
        client_secret: 'csec-super-secret-xyz',
        refresh_token: '1//rtok-super-secret-abc',
        token_uri: tokenEndpoint,
      }),
    );

    const tok1 = await resolveVertexAdcToken({
      env: { GOOGLE_APPLICATION_CREDENTIALS: adcFile },
      nowMs: 1_000_000,
    });
    assert.equal(tok1.ok, true);
    assert.equal(tok1.source, 'adc-authorized-user');
    assert.equal(tok1.accessToken, 'ya29.MockVertexBearerTokenSecret');
    assert.equal(oauthCalls, 1);

    // Cached within TTL
    const tok2 = await resolveVertexAdcToken({
      env: { GOOGLE_APPLICATION_CREDENTIALS: adcFile },
      nowMs: 1_060_000,
    });
    assert.equal(tok2.accessToken, 'ya29.MockVertexBearerTokenSecret');
    assert.equal(oauthCalls, 1);

    // Full scoring over Vertex AI Bearer auth
    const scored = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
      config: { useVertex: true, vertexProject: 'demo-proj' },
      env: {
        GOOGLE_APPLICATION_CREDENTIALS: adcFile,
        SPECULATIVE_DEV_DECISIONS_URL: mock.url,
      },
    });
    assert.equal(scored.ok, true);
    assert.equal(scored.decision.model, 'gemini-decision-2');
    assert.equal(scored.decision.pAdopt, 0.91);
    assert.equal(capturedVertexHeaders.authorization, 'Bearer ya29.MockVertexBearerTokenSecret');
    assert.equal(capturedVertexHeaders['x-goog-api-key'], undefined);
    assert.equal(capturedVertexBody.model, 'gemini-decision-2');

    // Failed `auth vertex --verify` MUST NOT overwrite config (preserves working Keychain)
    let failErr = '';
    const failCode = await runCli(
      [
        'auth',
        'vertex',
        '--project',
        'unreadable-proj',
        '--verify',
        '--json',
        '--state',
        statePath,
        '--config',
        configPath,
      ],
      {
        stdout: () => {},
        stderr: (s) => {
          failErr += s;
        },
        env: { SPECULATIVE_DEV_DECISIONS_URL: mock.url },
        resolveAdcTokenImpl: async () => ({ ok: false, accessToken: '', error: 'no ADC' }),
        notify: false,
      },
    );
    assert.equal(failCode, 1);
    const parsedFail = JSON.parse(failErr);
    assert.equal(parsedFail.saved, false);
    assert.equal(fs.existsSync(configPath), false);

    // CLI `auth vertex --project ... --verify` warns when GEMINI_API_KEY in env overrides Vertex
    let warnOut = '';
    const warnCode = await runCli(
      [
        'auth',
        'vertex',
        '--project',
        'demo-proj',
        '--location',
        'global',
        '--verify',
        '--json',
        '--state',
        statePath,
        '--config',
        configPath,
      ],
      {
        stdout: (s) => {
          warnOut += s;
        },
        stderr: () => {},
        env: {
          GEMINI_API_KEY: 'ENV-KEY-OVERRIDE',
          GOOGLE_APPLICATION_CREDENTIALS: adcFile,
          SPECULATIVE_DEV_DECISIONS_URL: mock.url,
        },
        notify: false,
      },
    );
    assert.equal(warnCode, 0);
    const parsedWarn = JSON.parse(warnOut);
    assert.equal(parsedWarn.saved, true);
    assert.match(parsedWarn.warning, /environment variable GEMINI_API_KEY currently overrides Google Cloud Vertex AI/i);
    assert.equal(parsedWarn.warning.includes('SPECULATIVE_DEV_API_KEY'), false);
    assert.equal(parsedWarn.warning.includes('GOOGLE_API_KEY'), false);

    // CLI `auth vertex --project ... --verify` and `auth status --json` and `auth vertex --clear`
    let cliOut = '';
    const vCode = await runCli(
      [
        'auth',
        'vertex',
        '--project',
        'demo-proj',
        '--location',
        'global',
        '--verify',
        '--json',
        '--state',
        statePath,
        '--config',
        configPath,
      ],
      {
        stdout: (s) => {
          cliOut += s;
        },
        stderr: () => {},
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: adcFile,
          SPECULATIVE_DEV_DECISIONS_URL: mock.url,
        },
        notify: false,
      },
    );
    assert.equal(vCode, 0);
    assert.equal(cliOut.includes('ya29.MockVertexBearerTokenSecret'), false);
    const parsedV = JSON.parse(cliOut);
    assert.equal(parsedV.ok, true);
    assert.equal(parsedV.vertexProject, 'demo-proj');
    assert.equal(parsedV.verification.source, 'vertex-adc');

    let stOut = '';
    await runCli(['auth', 'status', '--json', '--state', statePath, '--config', configPath], {
      stdout: (s) => {
        stOut += s;
      },
      stderr: () => {},
      env: { GEMINI_NO_KEYRING: '1' },
      notify: false,
    });
    const parsedSt = JSON.parse(stOut);
    assert.equal(parsedSt.configured, true);
    assert.equal(parsedSt.source, 'vertex-adc');
    assert.equal(parsedSt.vertexProject, 'demo-proj');

    let clrOut = '';
    const clrCode = await runCli(
      ['auth', 'vertex', '--clear', '--json', '--state', statePath, '--config', configPath],
      {
        stdout: (s) => {
          clrOut += s;
        },
        stderr: () => {},
        env: { GEMINI_NO_KEYRING: '1' },
        notify: false,
      },
    );
    assert.equal(clrCode, 0);
    assert.equal(JSON.parse(clrOut).useVertex, false);
  } finally {
    clearAdcTokenCache();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Vertex region guard, invalid SPECULATIVE_DEV_VERTEX_PROJECT reporting, and active env override diagnostics', async () => {
  assert.equal(isSupportedVertexDecisionsLocation('global'), true);
  assert.equal(isSupportedVertexDecisionsLocation('GLOBAL'), true);
  assert.equal(isSupportedVertexDecisionsLocation('us-central1'), false);
  const badProjAuth = resolveDecisionsAuth({}, { SPECULATIVE_DEV_VERTEX_PROJECT: '../evil' }, { readKeychainImpl: () => 'keychain-key' });
  assert.equal(badProjAuth.configured, false);
  assert.match(badProjAuth.error, /\.\.\/evil.*SPECULATIVE_DEV_VERTEX_PROJECT/);
  const badScored = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, { env: { SPECULATIVE_DEV_VERTEX_PROJECT: '../evil' } });
  assert.equal(badScored.ok, false);
  assert.match(badScored.error, /SPECULATIVE_DEV_VERTEX_PROJECT/);
  let fetchCalled = false;
  const badLocVerify = await verifyDecisionsConnection({
    config: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'us-central1' },
    env: {},
    fetchImpl: async () => { fetchCalled = true; throw new Error('should not fetch'); },
  });
  assert.equal(badLocVerify.ok, false);
  assert.equal(fetchCalled, false);
  assert.match(badLocVerify.error, /us-central1.*global/s);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-vertex-guards-'));
  const [statePath, configPath] = [path.join(tmpDir, 'state.json'), path.join(tmpDir, 'config.json')];
  const runCap = async (args, env = {}, extra = {}) => {
    let stdout = '', stderr = '';
    const code = await runCli([...args, '--state', statePath, '--config', configPath], {
      stdout: (s) => { stdout += s; }, stderr: (s) => { stderr += s; }, env, notify: false, ...extra,
    });
    return { code, stdout, stderr };
  };
  try {
    const rRegion = await runCap(['auth', 'vertex', '--project', 'demo-proj', '--location', 'us-central1', '--json']);
    assert.equal(rRegion.code, 1);
    assert.equal(JSON.parse(rRegion.stderr).saved, false);
    assert.match(rRegion.stderr, /us-central1.*global/s);
    assert.equal(fs.existsSync(configPath), false);
    const rEnvLoc = await runCap(['auth', 'vertex', '--project', 'demo-proj', '--json'], { SPECULATIVE_DEV_VERTEX_LOCATION: 'us-central1' });
    assert.equal(rEnvLoc.code, 1);
    assert.match(rEnvLoc.stderr, /SPECULATIVE_DEV_VERTEX_LOCATION/);
    const rBadEnvProj = await runCap(['auth', 'vertex', '--json'], { SPECULATIVE_DEV_VERTEX_PROJECT: '../evil' });
    assert.equal(rBadEnvProj.code, 1);
    assert.match(rBadEnvProj.stderr, /SPECULATIVE_DEV_VERTEX_PROJECT/);
    const rStatusBad = await runCap(['auth', 'status', '--json'], { SPECULATIVE_DEV_VERTEX_PROJECT: '../evil' });
    assert.equal(rStatusBad.code, 0);
    assert.match(JSON.parse(rStatusBad.stdout).error, /SPECULATIVE_DEV_VERTEX_PROJECT/);
    const rViewStatus = await runCap(['status', '--json'], { SPECULATIVE_DEV_VERTEX_PROJECT: '../evil' });
    assert.equal(rViewStatus.code, 0);
    const vBad = JSON.parse(rViewStatus.stdout);
    assert.equal(vBad.decisionsConfigured, false);
    assert.match(vBad.decisionsAuthError, /SPECULATIVE_DEV_VERTEX_PROJECT/);
    assert.equal(vBad.decisionsAuthWarnings.length, 1);
    const wMulti = JSON.parse((await runCap(['auth', 'vertex', '--project', 'demo-proj', '--json'], { SPECULATIVE_DEV_API_KEY: 's-k', GOOGLE_API_KEY: 'g-k' })).stdout).warning;
    assert.match(wMulti, /SPECULATIVE_DEV_API_KEY.*GOOGLE_API_KEY/);
    assert.equal(wMulti.includes('GEMINI_API_KEY'), false);
    const wProj = JSON.parse((await runCap(['auth', 'vertex', '--project', 'demo-proj', '--json'], { SPECULATIVE_DEV_VERTEX_PROJECT: 'other-proj' })).stdout).warning;
    assert.match(wProj, /SPECULATIVE_DEV_VERTEX_PROJECT.*other-proj\/global/);
    assert.equal(wProj.includes('SPECULATIVE_DEV_VERTEX_LOCATION'), false);
    const wSet = JSON.parse((await runCap(['auth', 'set', '--json'], { GOOGLE_API_KEY: 'g-k' }, {
      readSecret: async () => 'AIzaSyTestKeyForStorage123456',
      writeKeychainImpl: ({ service }) => ({ ok: true, service, account: 'u' }),
    })).stdout).warning;
    assert.match(wSet, /environment variable GOOGLE_API_KEY currently overrides OS Keychain/);
    assert.equal(wSet.includes('GEMINI_API_KEY'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Vertex ADC invalid_rapt returns actionable reauth guidance, does not hit Decisions API, and invalidates cache on file mtime change', async () => {
  clearAdcTokenCache();
  assert.equal(isAdcReauthError('reauth related error (invalid_rapt)'), true);
  assert.equal(isAdcReauthError('invalid_grant'), true);
  assert.equal(isAdcReauthError('Reauthentication failed. cannot prompt during non-interactive execution.'), true);
  assert.equal(isAdcReauthError('ADC OAuth refresh failed: HTTP 500'), false);
  assert.equal(isAdcReauthError('HTTP 500 internal error'), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-adc-rapt-'));
  const adcFile = path.join(tmpDir, 'adc.json');
  let decisionsHits = 0;
  let oauthCalls = 0;
  let tokenBehavior = 'rapt';

  const mock = await startMockDecisionsServer((req, res) => {
    if (req.url === '/token') {
      oauthCalls += 1;
      if (tokenBehavior === 'rapt') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'reauth related error (invalid_rapt)' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: `ya29.FreshToken_${oauthCalls}`, expires_in: 3600 }));
      }
      return;
    }
    decisionsHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ answers: {} }));
  });

  try {
    const tokenEndpoint = mock.url.replace('/v1beta/decisions', '/token');
    fs.writeFileSync(
      adcFile,
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'cid-rapt',
        client_secret: 'csec-secret-rapt-999',
        refresh_token: '1//rtok-secret-rapt-999',
        token_uri: tokenEndpoint,
      }),
    );

    const scoreFail = await scoreCandidateWithDecisions(SAMPLE_CANDIDATE, {
      config: { useVertex: true, vertexProject: 'demo-proj' },
      env: {
        GOOGLE_APPLICATION_CREDENTIALS: adcFile,
        SPECULATIVE_DEV_DECISIONS_URL: mock.url,
      },
      execFileSyncImpl: () => {
        throw new Error('Please run: gcloud auth application-default login');
      },
    });
    assert.equal(scoreFail.ok, false);
    assert.equal(scoreFail.status, 'auth_error');
    assert.equal(scoreFail.apiCallAttempted, false);
    assert.equal(scoreFail.needsReauth, true);
    assert.match(scoreFail.error, /invalid_rapt/);
    assert.match(scoreFail.error, /gcloud auth application-default login/);
    assert.equal(scoreFail.error.includes('csec-secret-rapt-999'), false);
    assert.equal(scoreFail.error.includes('1//rtok-secret-rapt-999'), false);
    assert.equal(decisionsHits, 0, 'Local ADC OAuth failure must never hit Decisions API endpoint');

    // Now simulate re-login writing updated credentials to disk -> cache tracks file mtime
    tokenBehavior = 'ok';
    const tokA = await resolveVertexAdcToken({
      env: { GOOGLE_APPLICATION_CREDENTIALS: adcFile },
      nowMs: 2_000_000,
    });
    assert.equal(tokA.ok, true);
    assert.equal(tokA.accessToken, 'ya29.FreshToken_2');

    // Rewrite file with bumped mtime -> cache invalidates automatically without manual clear
    const nextTime = new Date(Date.now() + 5000);
    fs.utimesSync(adcFile, nextTime, nextTime);
    const tokB = await resolveVertexAdcToken({
      env: { GOOGLE_APPLICATION_CREDENTIALS: adcFile },
      nowMs: 2_001_000,
    });
    assert.equal(tokB.ok, true);
    assert.equal(tokB.accessToken, 'ya29.FreshToken_3');
  } finally {
    clearAdcTokenCache();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
