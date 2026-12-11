import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearKeychainCache } from '../scripts/decisions-client.mjs';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import { readState, writeState } from '../scripts/ledger.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { UI_INDEX_PATH, createSpeculativeServer } from '../scripts/speculative-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'hook-handler.mjs');
const CLI_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'speculative-cli.mjs');

function makeTempPaths() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-srv-'));
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

test('SessionStart and Stop hooks enforce strict protojson stdout, filter subagents, and respect cooldown', async () => {
  const paths = makeTempPaths();
  try {
    // 1. Empty configured inbox SessionStart emits {}
    const emptyStart = await handleHookEvent('session-start', JSON.stringify({ conversationId: 'c1' }), {
      ...paths,
      env: { GEMINI_API_KEY: 'key' },
    });
    assert.deepEqual(emptyStart.stdout, {});

    // 2. Populated inbox emits systemMessage without metadata field
    const st = readState(paths.statePath);
    st.proposals.push({
      id: 'spec_12345678',
      fingerprint: 'fp1',
      title: 'Add timeout tests',
      status: 'ready_branch',
    });
    writeState(st, paths.statePath);

    const populatedStart = await handleHookEvent('session-start', JSON.stringify({ conversationId: 'c2' }), {
      ...paths,
      env: {},
    });
    assert.ok(Array.isArray(populatedStart.stdout.injectSteps));
    const sysMsg = populatedStart.stdout.injectSteps[0].systemMessage;
    assert.match(sysMsg.systemMessage, /1 ready branch/);
    assert.match(sysMsg.systemMessage, /sidecar:\/\/speculative-dev\/speculative-daemon\//);
    assert.equal('metadata' in sysMsg, false);

    // 3. Subagent Stop (lastUserInput === "") is ignored
    const spawned = [];
    const subStop = await handleHookEvent(
      'stop',
      JSON.stringify({ conversationId: 'sub-1', lastUserInput: '', workspacePaths: ['/tmp/ws'] }),
      {
        ...paths,
        notify: false,
        env: { GEMINI_API_KEY: 'key' },
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.deepEqual(subStop.stdout, { decision: 'allow' });
    assert.equal(subStop.spawnedScan, false);
    assert.equal(readState(paths.statePath).sessions.length, 0);

    // 4. User Stop records observation and spawns detached scan when API key is configured
    const userStop = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'user-1',
        lastUserInput: 'Fix the flaky test',
        workspacePaths: ['/tmp/ws'],
      }),
      {
        ...paths,
        notify: false,
        env: { GEMINI_API_KEY: 'key' },
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.deepEqual(userStop.stdout, { decision: 'allow' });
    assert.equal(userStop.spawnedScan, true);
    assert.equal(spawned.length, 1);
    assert.equal(readState(paths.statePath).sessions.length, 1);

    // 5. Subprocess smoke test guarantees clean JSON-only stdout and exit 0 (even inside headless shells)
    const cleanEnv = { ...process.env };
    delete cleanEnv.AGY_HEADLESS;
    delete cleanEnv.ANTIGRAVITY_HEADLESS;
    delete cleanEnv.SPECULATIVE_DEV_HEADLESS;
    delete cleanEnv.SPECULATIVE_DEV_DISABLE;
    const rawOut = execFileSync(process.execPath, [HOOK_SCRIPT, 'session-start'], {
      input: JSON.stringify({ conversationId: 'cli-test' }),
      encoding: 'utf8',
      env: {
        ...cleanEnv,
        SPECULATIVE_DEV_STATE_PATH: paths.statePath,
        SPECULATIVE_DEV_CONFIG_PATH: paths.userConfigPath,
      },
    });
    const parsedOut = JSON.parse(rawOut);
    assert.ok(parsedOut.injectSteps);
  } finally {
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('HTTP server routes, SSE live broadcasts, CLI commands, and UI HTML contract', async () => {
  const paths = makeTempPaths();
  const st = readState(paths.statePath);
  st.proposals.push({
    id: 'spec_aaaaaaaa',
    fingerprint: 'fp-a',
    title: 'Add unit tests for parser',
    repoName: 'demo-repo',
    status: 'proposed',
    evidence: 'User turn: add unit tests for parser',
    decision: {
      pAdopt: 0.82,
      lane: 'propose_only',
      laneProbabilities: { auto_build: 0.2, propose_only: 0.72, skip: 0.08 },
      reviewTax: 1.1,
    },
    gate: { action: 'propose', effectivePAdopt: 0.8, expectedValue: 0.69, reason: 'Queued' },
  });
  writeState(st, paths.statePath);

  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: { GEMINI_NO_KEYRING: '1' },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // /healthz
    const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'speculative-dev');
    assert.equal(health.port, srv.server.address().port);

    // /api/state
    const stateRes = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(stateRes.mode, 'propose');
    assert.equal(stateRes.decisionsConfigured, false);
    assert.equal(stateRes.decisionsAuthSource, 'none');
    assert.equal(stateRes.activeProposals.length, 1);

    // SSE /api/events receives initial frame and subsequent broadcast on POST /api/mode
    const sseFrames = [];
    const ssePromise = new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(String(res.headers['content-type']), /text\/event-stream/);
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop();
          for (const frame of parts) {
            if (frame.startsWith('data: ')) {
              sseFrames.push(JSON.parse(frame.slice(6)));
              if (sseFrames.length >= 2) {
                req.destroy();
                resolve();
              }
            }
          }
        });
      });
      req.on('error', (err) => {
        if (sseFrames.length >= 2) resolve();
        else reject(err);
      });
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 3000);
    });

    const authHeaders = {
      'Content-Type': 'application/json',
      'x-speculative-csrf': srv.csrfToken,
    };

    // Wait briefly for initial SSE frame, then flip mode
    await new Promise((r) => setTimeout(r, 80));
    const modeRes = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'auto-budget' }),
    });
    assert.equal(modeRes.status, 200);
    const modeJson = await modeRes.json();
    assert.equal(modeJson.mode, 'auto-budget');
    assert.equal(modeRes.headers.get('access-control-allow-origin'), null);

    await ssePromise;
    assert.ok(sseFrames.length >= 2);
    assert.equal(sseFrames[0].mode, 'propose');
    assert.equal(sseFrames[sseFrames.length - 1].mode, 'auto-budget');

    // Security checks:
    // 1. Missing CSRF token -> 403
    const noCsrf = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'propose' }),
    });
    assert.equal(noCsrf.status, 403);

    // 2. Non-JSON Content-Type (e.g. text/plain CSRF bypass) -> 415
    const textPlain = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'x-speculative-csrf': srv.csrfToken },
      body: JSON.stringify({ mode: 'propose' }),
    });
    assert.equal(textPlain.status, 415);

    // 3. External cross-origin Origin header (even with valid CSRF) -> 403
    const crossOrigin = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { ...authHeaders, Origin: 'https://evil.example.com' },
      body: JSON.stringify({ mode: 'propose' }),
    });
    assert.equal(crossOrigin.status, 403);

    // 4. Spoofed Host header (DNS rebinding) -> 403
    const spoofedHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: srv.server.address().port,
          path: '/api/state',
          method: 'GET',
          headers: { Host: 'evil.example.com' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(spoofedHostStatus, 403);

    // 5. Custom testCommand and custom maxDiffLines over HTTP /verify are forbidden -> 400
    const customCmd = await fetch(`${baseUrl}/api/proposals/spec_aaaaaaaa/verify`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ testCommand: 'id > /tmp/should-never-run' }),
    });
    assert.equal(customCmd.status, 400);

    const customMaxDiff = await fetch(`${baseUrl}/api/proposals/spec_aaaaaaaa/verify`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ maxDiffLines: 'abc' }),
    });
    assert.equal(customMaxDiff.status, 400);

    // 6. Malformed URI encoding returns 400 (not 500)
    const badUri = await fetch(`${baseUrl}/api/proposals/%E0%A4%A/adopt`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(badUri.status, 400);

    // 7. Adopting an unbuilt proposal returns 409 Conflict
    const unbuiltAdopt = await fetch(`${baseUrl}/api/proposals/spec_aaaaaaaa/adopt`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(unbuiltAdopt.status, 409);

    // Invalid mode -> 400
    const badMode = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'yolo' }),
    });
    assert.equal(badMode.status, 400);

    // POST /api/budget (including dailyIdeatorCalls and scanCooldownMinutes)
    const budRes = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        dailySpeculativeBuilds: 4,
        dailyIdeatorCalls: 18,
        scanCooldownMinutes: 20,
        maxDiffLines: 180,
      }),
    }).then((r) => r.json());
    assert.equal(budRes.ok, true);
    assert.equal(budRes.budget.buildsCap, 4);
    assert.equal(budRes.budget.ideatorCallsCap, 18);
    assert.equal(budRes.budget.scanCooldownMinutes, 20);
    assert.equal(budRes.budget.maxDiffLines, 180);
    assert.equal(budRes.view.policy.scanCooldownMinutes, 20);

    const badIdeatorBud = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ dailyIdeatorCalls: 999 }),
    });
    assert.equal(badIdeatorBud.status, 400);

    const badIntervalBud = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ scanCooldownMinutes: 999 }),
    });
    assert.equal(badIntervalBud.status, 400);

    // POST /api/proposals/:id/discard -> 200, second discard -> 409
    const discRes = await fetch(`${baseUrl}/api/proposals/spec_aaaaaaaa/discard`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'Not needed yet' }),
    }).then((r) => r.json());
    assert.equal(discRes.ok, true);
    assert.equal(discRes.view.activeProposals.length, 0);
    assert.equal(discRes.view.stats.discarded, 1);

    const dupDisc = await fetch(`${baseUrl}/api/proposals/spec_aaaaaaaa/discard`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'Again' }),
    });
    assert.equal(dupDisc.status, 409);

    // CLI status & stats smoke test against same temp files
    let cliOut = '';
    const code = await runCli(
      ['status', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      { stdout: (s) => { cliOut += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false },
    );
    assert.equal(code, 0);
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.mode, 'auto-budget');
    assert.equal(parsedCli.budget.buildsCap, 4);

    // GET / serves clean offline UI HTML with injected CSRF meta tag
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.equal(
      html,
      fs.readFileSync(UI_INDEX_PATH, 'utf8').replace('__SPECULATIVE_CSRF_TOKEN__', srv.csrfToken),
    );
    assert.match(html, /<meta name="color-scheme" content="light dark">/);
    assert.match(html, new RegExp(`<meta name="speculative-csrf" content="${srv.csrfToken}">`));
    assert.match(html, /type="checkbox" switch/);
    assert.match(html, /<details[\s>]/);
    assert.match(html, /src="\/preload\.js"/);
    assert.match(html, /id="setup-card"/);
    assert.match(html, /https:\/\/aistudio\.google\.com\/apikey/);
    assert.match(html, /rel="noopener noreferrer"/);
    assert.match(html, /command="--copy"/);
    assert.match(html, /commandfor="setup-command"/);
    assert.match(html, /id="btn-check-key"/);
    assert.match(html, /\/api\/auth\/refresh/);
    assert.match(html, /__ANTIGRAVITY_SIDECAR_CONFIG__/);
    assert.match(html, /x-sidecar-token/);
    assert.match(html, /X-Sidecar-Background-Poll/);
    assert.match(html, /window\.sidecar\?\.fetch/);
    assert.match(html, /\/api\/state/);
    assert.match(html, /id="cap-ideator"/);
    assert.match(html, /id="cap-interval"/);
    assert.match(html, /id="prefs-setup-card"/);
    assert.match(html, /id="taste-panel"/);
    assert.match(html, /id="prefs-form"/);
    assert.match(html, /id="memory-rules-list"/);
    assert.match(html, /id="btn-refresh-memory"/);
    assert.match(html, /id="memory-add-form"/);
    assert.match(html, /id="stale-section"/);
    assert.match(html, /id="tokens-inline"/);
    assert.match(html, /id="token-meter"/);
    assert.match(html, /Technical notes & scoring/);
    assert.match(html, /Dismiss all/);
    assert.match(html, /rate-btn/);
    assert.match(html, /Thumbs up/);
    assert.match(html, /Thumbs down/);
    assert.match(html, /ratings-summary/);
    assert.match(html, /id="tab-inbox"/);
    assert.match(html, /id="tab-settings"/);
    assert.match(html, /id="settings-pane"/);
    assert.match(html, /id="tab-how-it-works"/);
    assert.match(html, /id="how-it-works-pane"/);
    assert.match(html, /id="score-guide-panel"/);
    assert.match(html, /Idea size \(rough scope\)/);
    assert.match(html, /id="size-filter-bar"/);
    assert.match(html, /data-size-filter="XL"/);
    assert.match(html, /card-challenge/);
    assert.match(html, /bold feature/);
    assert.match(html, /Review tax \(0–3\)/);
    assert.match(html, /id="btn-clear-proposals"/);
    assert.match(html, /id="btn-clear-proposals-settings"/);
    assert.match(html, /id="clear-proposals-dialog"/);
    assert.match(html, /\/api\/proposals\/clear/);
    assert.match(html, /class="hiw-flow-grid"/);
    assert.match(html, /id="hiw-count-ready"/);
    assert.match(html, /id="hiw-count-proposed"/);
    assert.match(html, /id="hiw-count-stale"/);
    assert.match(html, /id="hiw-count-dropped"/);
    assert.match(html, /card-rationale/);
    assert.match(html, /cross-session/);
    assert.match(html, /branch momentum/);
    assert.doesNotMatch(html, /gemini-4-hydrogen/);
    assert.doesNotMatch(html, /new\s+EventSource\s*\(/);
    assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|gstatic|googleapis)/i);
    assert.doesNotMatch(html, /<summary[^>]*>(?:(?!<\/summary>)[\s\S])*?<h[1-6]/i);

    // GET /how-it-works serves the same CSRF-injected HTML pane directly and enforces cross-site rules
    const hiwRes = await fetch(`${baseUrl}/how-it-works`);
    assert.equal(hiwRes.status, 200);
    assert.match(String(hiwRes.headers.get('content-type')), /text\/html/);
    assert.equal(await hiwRes.text(), html);

    const rawStatus = (pathStr, headers) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port: srv.server.address().port, path: pathStr, method: 'GET', headers },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
        req.end();
      });

    assert.equal(
      await rawStatus('/how-it-works', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' }),
      200,
    );
    assert.equal(
      await rawStatus('/how-it-works/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' }),
      200,
    );
    assert.equal(
      await rawStatus('/how-it-works', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' }),
      403,
    );

    // GET /settings serves the same CSRF-injected HTML pane directly and enforces cross-site rules
    const settingsRes = await fetch(`${baseUrl}/settings`);
    assert.equal(settingsRes.status, 200);
    assert.match(String(settingsRes.headers.get('content-type')), /text\/html/);
    assert.equal(await settingsRes.text(), html);
    assert.equal(
      await rawStatus('/settings', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' }),
      200,
    );
    assert.equal(
      await rawStatus('/settings/', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' }),
      200,
    );
    assert.equal(
      await rawStatus('/settings', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors' }),
      403,
    );

    // GET /preload.js
    const preload = await fetch(`${baseUrl}/preload.js`).then((r) => r.text());
    assert.match(preload, /sidecar/);
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('Keychain auth integrates with /api/state, SSE, CLI, and Stop hook without ever leaking the secret', async () => {
  const paths = makeTempPaths();
  const secret = 'AIzaSyKeychainSecretDoNotExpose999';
  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: {},
    readKeychainImpl: () => secret,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 1. /api/state exposes configured + source='keychain' and never leaks secret
    const stateText = await fetch(`${baseUrl}/api/state`).then((r) => r.text());
    assert.equal(stateText.includes(secret), false);
    const stateJson = JSON.parse(stateText);
    assert.equal(stateJson.decisionsConfigured, true);
    assert.equal(stateJson.decisionsAuthSource, 'keychain');
    assert.equal(stateJson.decisionsKeychainService, 'gemini-api');
    assert.equal('apiKey' in stateJson, false);

    // 1b. SSE /api/events initial frame exposes keychain source and never leaks secret
    const sseRaw = await new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('\n\n')) {
            req.destroy();
            resolve(buf);
          }
        });
      });
      req.on('error', (err) => {
        if (err.code === 'ECONNRESET') resolve('');
        else reject(err);
      });
    });
    assert.equal(sseRaw.includes(secret), false);
    const ssePayload = JSON.parse(sseRaw.split('\n\n')[0].replace(/^data:\s*/, ''));
    assert.equal(ssePayload.decisionsConfigured, true);
    assert.equal(ssePayload.decisionsAuthSource, 'keychain');

    // 2. CLI status (JSON & plain) reports keychain source and never leaks secret
    let cliJsonOut = '';
    const codeJson = await runCli(
      ['status', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: (s) => { cliJsonOut += s; },
        stderr: () => {},
        env: {},
        readKeychainImpl: () => secret,
        notify: false,
      },
    );
    assert.equal(codeJson, 0);
    assert.equal(cliJsonOut.includes(secret), false);
    const parsedCli = JSON.parse(cliJsonOut);
    assert.equal(parsedCli.decisionsConfigured, true);
    assert.equal(parsedCli.decisionsAuthSource, 'keychain');

    let cliTextOut = '';
    const codeText = await runCli(
      ['status', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: (s) => { cliTextOut += s; },
        stderr: () => {},
        env: {},
        readKeychainImpl: () => secret,
        notify: false,
      },
    );
    assert.equal(codeText, 0);
    assert.equal(cliTextOut.includes(secret), false);
    assert.match(cliTextOut, /\(keychain\)/);

    // 3. Stop hook spawns background scan via keychain key (without passing secret in args/env)
    const spawned = [];
    const kcStop = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'user-kc-1',
        lastUserInput: 'Finish adding tests',
        workspacePaths: ['/tmp/ws'],
      }),
      {
        ...paths,
        notify: false,
        env: {},
        readKeychainImpl: () => secret,
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.deepEqual(kcStop.stdout, { decision: 'allow' });
    assert.equal(kcStop.spawnedScan, true);
    assert.equal(spawned.length, 1);
    assert.equal(JSON.stringify(spawned[0]).includes(secret), false);

    // 4. Stop hook fails closed when keychain returns empty or GEMINI_NO_KEYRING=1
    const emptyStop = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'user-kc-2',
        lastUserInput: 'Another turn',
        workspacePaths: ['/tmp/ws'],
      }),
      {
        ...paths,
        notify: false,
        env: {},
        readKeychainImpl: () => '',
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(emptyStop.spawnedScan, false);
    assert.equal(spawned.length, 1);

    const optOutStop = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'user-kc-3',
        lastUserInput: 'Opted out turn',
        workspacePaths: ['/tmp/ws'],
      }),
      {
        ...paths,
        notify: false,
        env: { GEMINI_NO_KEYRING: '1' },
        readKeychainImpl: () => secret,
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(optOutStop.spawnedScan, false);
    assert.equal(spawned.length, 1);
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('SessionStart emits one-time onboarding notice when unconfigured and suppresses subsequent sessions', async () => {
  const paths = makeTempPaths();
  try {
    // 1. Headless and subagent sessions never emit onboarding notice or consume onboardingNotifiedAt
    const headlessStart = await handleHookEvent(
      'session-start',
      JSON.stringify({ conversationId: 'hl-1', headless: true }),
      { ...paths, env: { GEMINI_NO_KEYRING: '1' } },
    );
    assert.deepEqual(headlessStart.stdout, {});
    assert.equal(readState(paths.statePath).onboardingNotifiedAt, null);

    const subStart = await handleHookEvent(
      'session-start',
      JSON.stringify({ conversationId: 'sub-1', isSubagent: true }),
      { ...paths, env: { GEMINI_NO_KEYRING: '1' } },
    );
    assert.deepEqual(subStart.stdout, {});
    assert.equal(readState(paths.statePath).onboardingNotifiedAt, null);

    // 2. First real unconfigured SessionStart emits concise notice and persists onboardingNotifiedAt
    const firstStart = await handleHookEvent(
      'session-start',
      JSON.stringify({ conversationId: 'u-1' }),
      { ...paths, env: { GEMINI_NO_KEYRING: '1' } },
    );
    assert.ok(Array.isArray(firstStart.stdout.injectSteps));
    const sysMsg = firstStart.stdout.injectSteps[0].systemMessage;
    assert.match(sysMsg.systemMessage, /\/speculate/);
    assert.match(sysMsg.systemMessage, /sidecar:\/\/speculative-dev\/speculative-daemon\//);
    assert.equal('metadata' in sysMsg, false);
    const savedState = readState(paths.statePath);
    assert.equal(typeof savedState.onboardingNotifiedAt, 'string');
    assert.ok(savedState.onboardingNotifiedAt.length > 0);

    // 3. Second SessionStart with same state suppresses onboarding notice
    const secondStart = await handleHookEvent(
      'session-start',
      JSON.stringify({ conversationId: 'u-2' }),
      { ...paths, env: { GEMINI_NO_KEYRING: '1' } },
    );
    assert.deepEqual(secondStart.stdout, {});
  } finally {
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('POST /api/auth/refresh enforces CSRF, clears keychain cache immediately, and broadcasts SSE', async () => {
  clearKeychainCache();
  const paths = makeTempPaths();
  const secret = 'AIzaSyRefreshedKeychainSecret888';
  let keychainPresent = false;
  const fakeExec = (_cmd, args) => {
    if (args[0] === 'find-generic-password') {
      if (!keychainPresent) throw new Error('item not found');
      return `${secret}\n`;
    }
    return '';
  };

  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: {},
    platform: 'darwin',
    execFileSyncImpl: fakeExec,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 1. Initial /api/state caches unconfigured state
    const st1 = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(st1.decisionsConfigured, false);
    assert.equal(st1.decisionsAuthSource, 'none');

    // 2. Missing CSRF -> 403
    const noCsrf = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrf.status, 403);

    // 3. Key is saved externally; cached /api/state still shows false until refresh
    keychainPresent = true;
    const stCached = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(stCached.decisionsConfigured, false);

    // 4. Connect SSE, call POST /api/auth/refresh -> immediately flips to connected & broadcasts SSE
    const sseFrames = [];
    const ssePromise = new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop();
          for (const frame of parts) {
            if (frame.startsWith('data: ')) {
              sseFrames.push(JSON.parse(frame.slice(6)));
              if (sseFrames.length >= 2) {
                req.destroy();
                resolve();
              }
            }
          }
        });
      });
      req.on('error', (err) => {
        if (sseFrames.length >= 2) resolve();
        else reject(err);
      });
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 3000);
    });

    await new Promise((r) => setTimeout(r, 60));
    const refreshRaw = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: '{}',
    });
    assert.equal(refreshRaw.status, 200);
    const refreshText = await refreshRaw.text();
    assert.equal(refreshText.includes(secret), false);
    const refreshJson = JSON.parse(refreshText);
    assert.equal(refreshJson.ok, true);
    assert.equal(refreshJson.decisionsConfigured, true);
    assert.equal(refreshJson.decisionsAuthSource, 'keychain');
    assert.equal(refreshJson.view.decisionsConfigured, true);

    await ssePromise;
    assert.ok(sseFrames.length >= 2);
    assert.equal(sseFrames[sseFrames.length - 1].decisionsConfigured, true);
    assert.equal(sseFrames[sseFrames.length - 1].decisionsAuthSource, 'keychain');

    // Subsequent /api/state reflects refreshed cache
    const st2 = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(st2.decisionsConfigured, true);
    assert.equal(st2.decisionsAuthSource, 'keychain');
  } finally {
    clearKeychainCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('CLI auth status/set/clear works safely via piped stdin and shimmed keychain binary without touching real Keychain', async () => {
  clearKeychainCache();
  const paths = makeTempPaths();
  const secret = 'AIzaSyCliAuthTestSecret456';
  let inMemoryStored = '';

  const fakeExec = (cmd, args, opts) => {
    if (cmd === 'security' && args[0] === 'add-generic-password') {
      inMemoryStored = args[args.indexOf('-w') + 1];
      return '';
    }
    if (cmd === 'security' && args[0] === 'find-generic-password') {
      if (!inMemoryStored) throw new Error('not found');
      return `${inMemoryStored}\n`;
    }
    if (cmd === 'security' && args[0] === 'delete-generic-password') {
      inMemoryStored = '';
      return '';
    }
    if (cmd === 'secret-tool' && args[0] === 'store') {
      inMemoryStored = opts.input;
      return '';
    }
    if (cmd === 'secret-tool' && args[0] === 'lookup') {
      if (!inMemoryStored) throw new Error('not found');
      return `${inMemoryStored}\n`;
    }
    if (cmd === 'secret-tool' && args[0] === 'clear') {
      inMemoryStored = '';
      return '';
    }
    throw new Error(`unexpected command: ${cmd}`);
  };

  try {
    // 1. Rejects --key flag in argv without echoing secret
    let errFlag = '';
    const badFlagCode = await runCli(
      ['auth', 'set', '--key', secret, '--state', paths.statePath, '--config', paths.userConfigPath],
      { stdout: () => {}, stderr: (s) => { errFlag += s; }, env: {}, notify: false },
    );
    assert.equal(badFlagCode, 1);
    assert.equal(errFlag.includes(secret), false);
    assert.match(errFlag, /disabled/i);

    // 2. auth status --json reports getKeyUrl and unconfigured
    let statusOut = '';
    const stCode = await runCli(
      ['auth', 'status', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: (s) => { statusOut += s; },
        stderr: () => {},
        env: {},
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        notify: false,
      },
    );
    assert.equal(stCode, 0);
    const parsedStatus = JSON.parse(statusOut);
    assert.equal(parsedStatus.configured, false);
    assert.equal(parsedStatus.source, 'none');
    assert.equal(parsedStatus.keychainService, 'gemini-api');
    assert.equal(parsedStatus.model, 'gemini-decision-1');
    assert.equal(parsedStatus.getKeyUrl, 'https://aistudio.google.com/apikey');

    // 3. auth set --verify via piped stdin saves key and runs 1-question verification without echoing secret
    let setOut = '';
    let setErr = '';
    const setCode = await runCli(
      ['auth', 'set', '--verify', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: (s) => { setOut += s; },
        stderr: (s) => { setErr += s; },
        stdin: Readable.from([`${secret}\n`]),
        env: {},
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        fetchImpl: async (_url, init) => {
          assert.equal(init.headers['x-goog-api-key'], secret);
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                model: 'gemini-decision-1',
                answers: { worth_speculating: { type: 'noul', noul: 0.84 } },
              }),
          };
        },
        notify: false,
      },
    );
    assert.equal(setCode, 0, setErr);
    assert.equal(setOut.includes(secret), false);
    assert.equal(setErr.includes(secret), false);
    const parsedSet = JSON.parse(setOut);
    assert.equal(parsedSet.ok, true);
    assert.equal(parsedSet.saved, true);
    assert.equal(parsedSet.verification.ok, true);
    assert.equal(parsedSet.verification.source, 'keychain');

    // 3b. auth set --verify ALWAYS tests the newly saved Keychain key, ignoring stale/valid env keys and GEMINI_NO_KEYRING=1
    // Case A: stale GEMINI_API_KEY in env + valid piped key -> verifies piped key (succeeds) and warns about env override
    let staleEnvOut = '';
    let sentKeyA = '';
    const staleEnvCode = await runCli(
      ['auth', 'set', '--verify', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: (s) => { staleEnvOut += s; },
        stderr: () => {},
        stdin: Readable.from([`${secret}\n`]),
        env: { GEMINI_API_KEY: 'STALE-ENV-KEY-SHOULD-NOT-BE-TESTED' },
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        fetchImpl: async (_url, init) => {
          sentKeyA = init.headers['x-goog-api-key'];
          return {
            ok: sentKeyA === secret,
            status: sentKeyA === secret ? 200 : 401,
            text: async () =>
              JSON.stringify(
                sentKeyA === secret
                  ? { model: 'gemini-decision-1', answers: { worth_speculating: { type: 'noul', noul: 0.9 } } }
                  : { error: { message: 'bad key' } },
              ),
          };
        },
        notify: false,
      },
    );
    assert.equal(staleEnvCode, 0);
    assert.equal(sentKeyA, secret);
    const parsedStale = JSON.parse(staleEnvOut);
    assert.equal(parsedStale.ok, true);
    assert.equal(parsedStale.verification.source, 'keychain');
    assert.match(parsedStale.warning, /environment variable.*overrides OS Keychain/i);

    // Case B: valid GEMINI_API_KEY in env + invalid piped key -> MUST FAIL (never falsely pass via env)
    let badPipedErr = '';
    let sentKeyB = '';
    const badPipedCode = await runCli(
      ['auth', 'set', '--verify', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: () => {},
        stderr: (s) => { badPipedErr += s; },
        stdin: Readable.from(['INVALID-PIPED-KEY-999\n']),
        env: { GEMINI_API_KEY: secret },
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        fetchImpl: async (_url, init) => {
          sentKeyB = init.headers['x-goog-api-key'];
          return {
            ok: sentKeyB === secret,
            status: sentKeyB === secret ? 200 : 401,
            text: async () => JSON.stringify({ error: { message: 'API key not valid' } }),
          };
        },
        notify: false,
      },
    );
    assert.equal(badPipedCode, 1);
    assert.equal(sentKeyB, 'INVALID-PIPED-KEY-999');
    const parsedBadPiped = JSON.parse(badPipedErr);
    assert.equal(parsedBadPiped.ok, false);
    assert.equal(parsedBadPiped.verification.source, 'keychain');
    assert.match(parsedBadPiped.warning, /environment variable.*overrides OS Keychain/i);

    // Case C: GEMINI_NO_KEYRING=1 in env + valid piped key -> verifies Keychain key and warns about opt-out
    let noKeyringOut = '';
    let sentKeyC = '';
    const noKeyringCode = await runCli(
      ['auth', 'set', '--verify', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: (s) => { noKeyringOut += s; },
        stderr: () => {},
        stdin: Readable.from([`${secret}\n`]),
        env: { GEMINI_NO_KEYRING: '1' },
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        fetchImpl: async (_url, init) => {
          sentKeyC = init.headers['x-goog-api-key'];
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                model: 'gemini-decision-1',
                answers: { worth_speculating: { type: 'noul', noul: 0.88 } },
              }),
          };
        },
        notify: false,
      },
    );
    assert.equal(noKeyringCode, 0);
    assert.equal(sentKeyC, secret);
    const parsedNoKeyring = JSON.parse(noKeyringOut);
    assert.equal(parsedNoKeyring.ok, true);
    assert.equal(parsedNoKeyring.verification.source, 'keychain');
    assert.match(parsedNoKeyring.warning, /disabled/i);

    // 4. auth clear removes key
    let clearOut = '';
    const clearCode = await runCli(
      ['auth', 'clear', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        stdout: (s) => { clearOut += s; },
        stderr: () => {},
        env: {},
        platform: 'darwin',
        execFileSyncImpl: fakeExec,
        notify: false,
      },
    );
    assert.equal(clearCode, 0);
    assert.equal(JSON.parse(clearOut).cleared, true);
    assert.equal(inMemoryStored, '');

    // 5. Subprocess piped CLI test with fake `security` / `secret-tool` shim in temp PATH (NEVER touches host keychain)
    const binDir = path.join(paths.dir, 'fake-bin');
    const storeFile = path.join(paths.dir, 'fake-keychain.txt');
    fs.mkdirSync(binDir, { recursive: true });
    const shimName = process.platform === 'linux' ? 'secret-tool' : 'security';
    const shimPath = path.join(binDir, shimName);
    const shimScript =
      process.platform === 'linux'
        ? `#!/bin/sh
if [ "$1" = "store" ]; then
  cat > "${storeFile}"
  exit 0
elif [ "$1" = "lookup" ]; then
  [ -f "${storeFile}" ] || exit 1
  cat "${storeFile}"
  exit 0
elif [ "$1" = "clear" ]; then
  rm -f "${storeFile}"
  exit 0
fi
exit 1
`
        : `#!/bin/sh
if [ "$1" = "add-generic-password" ]; then
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "-w" ]; then
      printf '%s' "$arg" > "${storeFile}"
      exit 0
    fi
    prev="$arg"
  done
  exit 1
elif [ "$1" = "find-generic-password" ]; then
  [ -f "${storeFile}" ] || exit 44
  cat "${storeFile}"
  exit 0
elif [ "$1" = "delete-generic-password" ]; then
  rm -f "${storeFile}"
  exit 0
fi
exit 1
`;
    fs.writeFileSync(shimPath, shimScript, { mode: 0o755 });

    const subEnv = {
      PATH: `${binDir}:${process.env.PATH || ''}`,
      HOME: paths.dir,
      USER: 'testuser',
      SPECULATIVE_DEV_PORT: '9',
      SPECULATIVE_DEV_STATE_PATH: paths.statePath,
      SPECULATIVE_DEV_CONFIG_PATH: paths.userConfigPath,
    };

    const subSetOut = execFileSync(process.execPath, [CLI_SCRIPT, 'auth', 'set', '--json'], {
      input: `${secret}\n`,
      encoding: 'utf8',
      env: subEnv,
    });
    assert.equal(subSetOut.includes(secret), false);
    assert.equal(JSON.parse(subSetOut).saved, true);
    assert.equal(fs.readFileSync(storeFile, 'utf8'), secret);

    const subStatusOut = execFileSync(process.execPath, [CLI_SCRIPT, 'auth', 'status', '--json'], {
      encoding: 'utf8',
      env: subEnv,
    });
    assert.equal(subStatusOut.includes(secret), false);
    assert.equal(JSON.parse(subStatusOut).configured, true);
    assert.equal(JSON.parse(subStatusOut).source, 'keychain');

    const subClearOut = execFileSync(process.execPath, [CLI_SCRIPT, 'auth', 'clear', '--json'], {
      encoding: 'utf8',
      env: subEnv,
    });
    assert.equal(JSON.parse(subClearOut).cleared, true);
    assert.equal(fs.existsSync(storeFile), false);
  } finally {
    clearKeychainCache();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('Antigravity sidecar proxy hosts, origins, SafeContentFrame null origins, and UI tokens work while preserving DNS-rebinding & CSRF defenses', async () => {
  const paths = makeTempPaths();
  const sidecarToken = 'sidecar-ui-gateway-token-9f8e7d6c';
  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: {
      GEMINI_NO_KEYRING: '1',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: sidecarToken,
    },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const port = srv.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  function rawRequest({ method = 'GET', reqPath = '/api/state', headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: reqPath,
          method,
          headers,
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk.toString('utf8'); });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        },
      );
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });
  }

  try {
    // 1. Proxied loopback Host headers succeed on GET / and GET /api/state
    const allowedHosts = [
      'localhost:5387',
      '127.0.0.1:61999',
      'speculative-dev.localhost:5387',
      'sub.speculative-dev.localhost:8080',
      '[::1]:5387',
      'localhost',
      'LOCALHOST:5387',
    ];
    for (const host of allowedHosts) {
      const htmlRes = await rawRequest({ reqPath: '/', headers: { Host: host } });
      assert.equal(htmlRes.status, 200, `GET / should allow proxied loopback Host=${host}`);
      assert.match(htmlRes.body, /<title>Speculative Dev<\/title>/);

      const stateRes = await rawRequest({ reqPath: '/api/state', headers: { Host: host } });
      assert.equal(stateRes.status, 200, `GET /api/state should allow proxied loopback Host=${host}`);
      assert.equal(JSON.parse(stateRes.body).mode, 'propose');
    }

    // 2. Non-loopback / gateway hosts succeed ONLY with valid ANTIGRAVITY_SIDECAR_UI_TOKEN (header or ?token=)
    const tokenHeaderGet = await rawRequest({
      reqPath: '/api/state',
      headers: {
        Host: 'remote-gateway.internal:8443',
        'x-sidecar-token': sidecarToken,
      },
    });
    assert.equal(tokenHeaderGet.status, 200);

    const tokenQueryGet = await rawRequest({
      reqPath: `/api/state?token=${encodeURIComponent(sidecarToken)}`,
      headers: { Host: 'remote-gateway.internal:8443' },
    });
    assert.equal(tokenQueryGet.status, 200);

    const tokenQueryHtml = await rawRequest({
      reqPath: `/?token=${encodeURIComponent(sidecarToken)}`,
      headers: { Host: 'remote-gateway.internal:8443' },
    });
    assert.equal(tokenQueryHtml.status, 200);

    // SSE with ?token= over proxied host delivers initial frame
    const sseRaw = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/events?token=${encodeURIComponent(sidecarToken)}`,
          method: 'GET',
          headers: { Host: 'remote-gateway.internal:8443' },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          let buf = '';
          res.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            if (buf.includes('\n\n')) {
              req.destroy();
              resolve(buf);
            }
          });
        },
      );
      req.on('error', (err) => {
        if (err.code === 'ECONNRESET') resolve('');
        else reject(err);
      });
      req.end();
    });
    assert.match(sseRaw, /^data:\s*\{/);

    // Authenticated remote gateway POST succeeds with CSRF, still fails 403 without CSRF
    const gatewayPostOk = await rawRequest({
      method: 'POST',
      reqPath: '/api/mode',
      headers: {
        Host: 'remote-gateway.internal:8443',
        Origin: 'https://remote-gateway.internal:8443',
        'Sec-Fetch-Site': 'cross-site',
        'Content-Type': 'application/json',
        'x-sidecar-token': sidecarToken,
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ mode: 'auto-budget' }),
    });
    assert.equal(gatewayPostOk.status, 200);
    assert.equal(JSON.parse(gatewayPostOk.body).mode, 'auto-budget');

    const gatewayPostNoCsrf = await rawRequest({
      method: 'POST',
      reqPath: '/api/mode',
      headers: {
        Host: 'remote-gateway.internal:8443',
        'Content-Type': 'application/json',
        'x-sidecar-token': sidecarToken,
      },
      body: JSON.stringify({ mode: 'propose' }),
    });
    assert.equal(gatewayPostNoCsrf.status, 403);

    // Wrong sidecar token is rejected on non-loopback Host
    const badTokenHeader = await rawRequest({
      reqPath: '/api/state',
      headers: {
        Host: 'remote-gateway.internal:8443',
        'x-sidecar-token': 'wrong-token',
      },
    });
    assert.equal(badTokenHeader.status, 403);

    const badTokenQuery = await rawRequest({
      reqPath: '/api/state?token=wrong-token',
      headers: { Host: 'remote-gateway.internal:8443' },
    });
    assert.equal(badTokenQuery.status, 403);

    // 3. Proxied loopback, SafeContentFrame null, and webview Origin headers succeed on POST with CSRF
    const authHeaders = {
      'Content-Type': 'application/json',
      'x-speculative-csrf': srv.csrfToken,
    };
    const allowedPostOrigins = [
      'http://localhost:5387',
      'https://localhost:5387',
      'http://127.0.0.1:61999',
      'http://speculative-dev.localhost:5387',
      'http://[::1]:5387',
      'null',
      'sidecar://speculative-dev',
      'vscode-webview://abc123def456',
      'antigravity://aux-pane',
    ];
    for (const origin of allowedPostOrigins) {
      const res = await fetch(`${baseUrl}/api/mode`, {
        method: 'POST',
        headers: { ...authHeaders, Origin: origin },
        body: JSON.stringify({ mode: 'propose' }),
      });
      assert.equal(res.status, 200, `POST /api/mode with valid CSRF should allow Origin=${origin}`);
    }

    // SafeContentFrame blob: GET /api/state and GET /api/events with Origin: null succeed
    const nullOriginState = await fetch(`${baseUrl}/api/state`, {
      headers: { Origin: 'null' },
    });
    assert.equal(nullOriginState.status, 200);
    assert.equal(nullOriginState.headers.get('access-control-allow-origin'), null);

    // 4. DNS-rebinding & malformed Host headers MUST be rejected with 403
    const forbiddenHosts = [
      'evil.com:4778',
      'attacker.test:4778',
      '192.168.1.5:4778',
      '127.0.0.2:4778',
      '0.0.0.0:4778',
      'localhost:0',
      'localhost:65536',
      'localhost:abc',
      'localhost:',
      '[::1]garbage',
      '.localhost:5387',
      '-bad.localhost:5387',
      'bad-.localhost:5387',
      'evil.localhost.attacker.com:5387',
      'evil/path.localhost:5387',
      'evil localhost:5387',
    ];
    for (const host of forbiddenHosts) {
      const res = await rawRequest({ reqPath: '/api/state', headers: { Host: host } });
      assert.equal(res.status, 403, `Forbidden Host=${host} must return 403`);
      assert.equal(JSON.parse(res.body).error, 'Forbidden host header');
    }

    // 5. External origins (even with valid CSRF!), Sec-Fetch-Site: cross-site, and Origin: null / sidecar without CSRF MUST return 403
    const forbiddenOrigins = [
      'https://evil.com',
      'http://attacker.test:4778',
      'http://192.168.1.5:4778',
      'http://localhost.evil.com:5387',
      'http://localhost:0',
      'http://user:pass@localhost:5387',
      'http://localhost:5387/extra',
      'file:///etc/passwd',
      'not-a-valid-origin',
    ];
    for (const origin of forbiddenOrigins) {
      const res = await fetch(`${baseUrl}/api/mode`, {
        method: 'POST',
        headers: { ...authHeaders, Origin: origin },
        body: JSON.stringify({ mode: 'auto-budget' }),
      });
      assert.equal(res.status, 403, `Forbidden Origin=${origin} must return 403 even with CSRF`);
      assert.equal((await res.json()).error, 'Forbidden cross-origin request');
    }

    const crossSitePost = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Sec-Fetch-Site': 'cross-site' },
      body: JSON.stringify({ mode: 'auto-budget' }),
    });
    assert.equal(crossSitePost.status, 403);

    const crossSiteGet = await fetch(`${baseUrl}/api/state`, {
      headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'null' },
    });
    assert.equal(crossSiteGet.status, 403);

    const nullOriginNoCsrf = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null' },
      body: JSON.stringify({ mode: 'auto-budget' }),
    });
    assert.equal(nullOriginNoCsrf.status, 403);

    const nullOriginNotifyNoCsrf = await fetch(`${baseUrl}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null' },
      body: '{}',
    });
    assert.equal(nullOriginNotifyNoCsrf.status, 403);

    const sidecarOriginNoCsrf = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'sidecar://speculative-dev' },
      body: JSON.stringify({ mode: 'auto-budget' }),
    });
    assert.equal(sidecarOriginNoCsrf.status, 403);

    // 6. ETag polling, HEAD readiness probes, cross-site iframe navigate / preload.js, and /_sidecar metadata stub
    const firstState = await fetch(`${baseUrl}/api/state`);
    assert.equal(firstState.status, 200);
    const etagHeader = firstState.headers.get('etag');
    assert.ok(etagHeader && etagHeader.length >= 10);
    const cleanEtag = etagHeader.replace(/^W\//, '').replace(/^"|"$/g, '');

    const notModified = await fetch(`${baseUrl}/api/state`, {
      headers: { 'If-None-Match': etagHeader },
    });
    assert.equal(notModified.status, 304);

    const queryUnchanged = await fetch(`${baseUrl}/api/state?etag=${encodeURIComponent(cleanEtag)}`, {
      headers: { 'X-Sidecar-Background-Poll': '1' },
    }).then((r) => r.json());
    assert.equal(queryUnchanged.unchanged, true);
    assert.equal(queryUnchanged.etag, cleanEtag);

    const faviconRes = await fetch(`${baseUrl}/favicon.ico`);
    assert.equal(faviconRes.status, 204);

    for (const headPath of ['/', '/index.html', '/healthz', '/preload.js', '/api/state']) {
      const hRes = await fetch(`${baseUrl}${headPath}`, { method: 'HEAD' });
      assert.equal(hRes.status, 200, `HEAD ${headPath} must succeed`);
      assert.equal(await hRes.text(), '');
    }

    const crossSitePreload = await fetch(`${baseUrl}/preload.js`, {
      headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'null' },
    });
    assert.equal(crossSitePreload.status, 200);

    const crossSiteNavigate = await rawRequest({
      reqPath: '/',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
      },
    });
    assert.equal(crossSiteNavigate.status, 200);

    const crossSiteFetchHtml = await rawRequest({
      reqPath: '/',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'cors',
      },
    });
    assert.equal(crossSiteFetchHtml.status, 403);

    const metaStub = await fetch(`${baseUrl}/_sidecar/get-conversation-metadata`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'null' },
      body: JSON.stringify({ conversationId: 'conv-1' }),
    });
    assert.equal(metaStub.status, 200);
    assert.equal((await metaStub.json()).response.conversationMetadata.metadata.projectId, '');

    // 7. SSE client cap evicts oldest socket instead of exhausting connection pool
    const sseSockets = [];
    let oldestClosed = false;
    try {
      for (let i = 0; i < 7; i += 1) {
        const opened = await new Promise((resolve, reject) => {
          const req = http.get(`${baseUrl}/api/events`, (res) => {
            if (i === 0) {
              res.on('end', () => { oldestClosed = true; });
              res.on('close', () => { oldestClosed = true; });
            }
            res.once('data', () => resolve({ req, res }));
          });
          req.on('error', reject);
        });
        sseSockets.push(opened);
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(oldestClosed, true, '7th SSE connection should evict oldest client');
    } finally {
      for (const s of sseSockets) {
        try { s.req.destroy(); } catch {}
      }
    }
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('Ambient daemon listener handles Stop hook notify, brain watcher ticks, and per-workspace cooldowns', async () => {
  const paths = makeTempPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ambient-brain-'));
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ambient-repoA-'));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ambient-repoB-'));

  for (const repo of [repoA, repoB]) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  }

  let decisionsCalls = 0;
  const mockFetch = async () => {
    decisionsCalls += 1;
    const payload = {
      model: 'gemini-decision-1',
      answers: {
        worth_speculating: { type: 'noul', noul: 0.84, confidence: 0.84 },
        execution_lane: {
          type: 'choice',
          choice: 'propose_only',
          confidence: 0.7,
          probabilities: { auto_build: 0.25, propose_only: 0.7, skip: 0.05 },
        },
        review_tax: { type: 'score', score: 0.9, confidence: 0.8 },
      },
      usage: { total_input_tokens: 80, total_output_tokens: 0 },
    };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  };

  const txA = path.join(brainDir, 'conv-repo-a', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(txA), { recursive: true });
  fs.writeFileSync(
    txA,
    [
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Next we should add retry backoff tests for the queue consumer.',
        created_at: new Date().toISOString(),
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        content: 'Implemented the core queue consumer.',
        created_at: new Date().toISOString(),
      }),
    ].join('\n') + '\n',
  );

  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60000,
    ambientStartupDelayMs: 60000,
    ambientSettleMs: 0,
    env: { GEMINI_API_KEY: 'ambient-test-key' },
    fetchImpl: mockFetch,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const port = srv.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Stop hook notifies running daemon, which schedules ambient scan in-process without spawning CLI
    const spawned = [];
    const stopA = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-repo-a',
        lastUserInput: 'Next we should add retry backoff tests for the queue consumer.',
        workspacePaths: [repoA],
        transcript_path: txA,
      }),
      {
        ...paths,
        port,
        env: { GEMINI_API_KEY: 'ambient-test-key' },
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.deepEqual(stopA.stdout, { decision: 'allow' });
    assert.equal(stopA.daemonScanScheduled, true);
    assert.equal(stopA.spawnedScan, false);
    assert.equal(spawned.length, 0);

    // Wait briefly for in-process ambient scan to finish
    let stateView = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      stateView = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (stateView.activeProposals.length >= 1 && !stateView.ambient?.scanning) break;
    }
    assert.equal(stateView.ambient?.listening, true);
    assert.ok(stateView.ambient?.lastAmbientScanAt);
    assert.equal(stateView.activeProposals.length, 1);
    assert.equal(stateView.activeProposals[0].decisionStatus, 'scored');
    assert.match(stateView.activeProposals[0].title, /retry backoff tests/i);
    assert.equal(decisionsCalls, 1);

    // 1b. POST /api/mode preserves view.ambient.listening === true (no Listening -> Synced flicker)
    const modePost = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ mode: 'propose' }),
    }).then((r) => r.json());
    assert.equal(modePost.view.ambient?.listening, true);

    // 1c. Generic POST /api/notify { triggerScan: true } obeys cooldown (cannot spam scans)
    const spamNotify = await fetch(`${baseUrl}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ triggerScan: true }),
    }).then((r) => r.json());
    assert.equal(spamNotify.ok, true);
    assert.equal(spamNotify.scanScheduled, false);
    assert.equal(spamNotify.ambientListening, true);

    // 1d. Stop hook from a subfolder or new conversation while live ambient daemon is in cooldown
    //     MUST NOT fall back to spawning a detached CLI scan that bypasses the 15m timer.
    const repoASub = path.join(repoA, 'src');
    fs.mkdirSync(repoASub, { recursive: true });
    const stopInCooldown = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-in-cooldown-sub',
        lastUserInput: 'Another turn inside cooldown',
        workspacePaths: [repoASub],
      }),
      {
        ...paths,
        port,
        env: { GEMINI_API_KEY: 'ambient-test-key' },
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(stopInCooldown.daemonScanScheduled, false);
    assert.equal(stopInCooldown.spawnedScan, false, 'Live ambient daemon owns timer; hook must not spawn fallback');
    assert.equal(spawned.length, 0);

    // 1e. Even when daemon is offline (notify: false), subfolder Stop hook normalizes to git root and obeys cooldown
    const offlineSubStop = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-offline-sub',
        lastUserInput: 'Offline turn in subfolder',
        workspacePaths: [repoASub],
      }),
      {
        ...paths,
        notify: false,
        env: { GEMINI_API_KEY: 'ambient-test-key' },
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(offlineSubStop.spawnedScan, false, 'Subfolder must normalize to repoA git root cooldown');
    assert.equal(spawned.length, 0);

    // 2. Per-workspace cooldown: fallback Stop hook for repo B is NOT blocked by repo A's scan
    const stopB = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-repo-b',
        lastUserInput: 'Ship the parser cleanup next',
        workspacePaths: [repoB],
      }),
      {
        ...paths,
        notify: false,
        env: { GEMINI_API_KEY: 'ambient-test-key' },
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(stopB.spawnedScan, true, 'Repo B must not be blocked by Repo A cooldown');
    assert.equal(spawned.length, 1);

    // 3. Brain watcher ignores subagent-only transcripts, then picks up a brand-new user transcript
    srv.pollBrainActivity(); // initialize baseline
    const curCfg = JSON.parse(fs.existsSync(paths.userConfigPath) ? fs.readFileSync(paths.userConfigPath, 'utf8') : '{}');
    fs.writeFileSync(
      paths.userConfigPath,
      JSON.stringify({ ...curCfg, harvester: { ...(curCfg.harvester || {}), scanCooldownMinutes: 0 } }),
    );

    const subOnlyTx = path.join(brainDir, 'subagent-noise', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(subOnlyTx), { recursive: true });
    fs.writeFileSync(subOnlyTx, JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Subagent internal run' }) + '\n');
    const subSettledMs = Date.now() - 200;
    fs.utimesSync(subOnlyTx, subSettledMs / 1000, subSettledMs / 1000);
    const lastBeforeSub = srv.ambientState.lastAmbientScanAt;
    srv.pollBrainActivity();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(srv.ambientState.lastAmbientScanAt, lastBeforeSub, 'Subagent-only transcript must not trigger ambient scan');

    const txB = path.join(brainDir, 'conv-brain-watch', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txB), { recursive: true });
    fs.writeFileSync(
      txB,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Check the cache layer for stale keys.',
          created_at: new Date().toISOString(),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Done auditing.\n\nWant me to add TTL eviction tests for the cache layer right now?',
          created_at: new Date().toISOString(),
        }),
      ].join('\n') + '\n',
    );
    // Keep mtime <= nowMs so settleMs=0 immediately treats it as newly modified & settled
    const settledMs = Date.now() - 200;
    fs.utimesSync(txB, settledMs / 1000, settledMs / 1000);
    srv.pollBrainActivity();

    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      stateView = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (stateView.activeProposals.length >= 2 && !stateView.ambient?.scanning) break;
    }
    assert.equal(stateView.activeProposals.length, 2);
    assert.ok(stateView.activeProposals.some((p) => /TTL eviction tests/i.test(p.title)));
    // Only 1 new Decisions call was made (the first proposal's score was reused!)
    assert.equal(decisionsCalls, 2);
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

test('Ambient daemon queues a new conversation stop arriving mid-scan instead of dropping it behind minGap', async () => {
  const paths = makeTempPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-midscan-brain-'));
  const tx1 = path.join(brainDir, 'conv-first', '.system_generated', 'logs', 'transcript.jsonl');
  const tx2 = path.join(brainDir, 'conv-second', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(tx1), { recursive: true });
  fs.mkdirSync(path.dirname(tx2), { recursive: true });
  fs.writeFileSync(
    tx1,
    JSON.stringify({
      type: 'USER_INPUT',
      content: 'Next we should add schema checks for config parsing.',
      created_at: new Date().toISOString(),
    }) + '\n',
  );

  let releaseFirst;
  let firstEntered;
  const firstEnteredPromise = new Promise((r) => { firstEntered = r; });
  let callNum = 0;
  const slowDecisions = async () => {
    callNum += 1;
    if (callNum === 1) {
      firstEntered();
      await new Promise((r) => { releaseFirst = r; });
    }
    const payload = {
      model: 'gemini-decision-1',
      answers: {
        worth_speculating: { type: 'noul', noul: 0.86, confidence: 0.86 },
        execution_lane: {
          type: 'choice',
          choice: 'propose_only',
          confidence: 0.75,
          probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
        },
        review_tax: { type: 'score', score: 0.8, confidence: 0.8 },
      },
      usage: { total_input_tokens: 60, total_output_tokens: 0 },
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
  };

  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    brainDir,
    ambient: true,
    ambientPollIntervalMs: 60000,
    ambientStartupDelayMs: 60000,
    ambientSettleMs: 0,
    env: { GEMINI_API_KEY: 'midscan-test-key' },
    fetchImpl: slowDecisions,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const port = srv.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Trigger first scan and wait until it is mid-flight inside Decisions scoring
    const s1 = srv.triggerAmbientScan({ reason: 'stop_hook', conversationId: 'conv-first' });
    assert.equal(s1, true);
    await firstEnteredPromise;

    // 2. While first scan is still running, write conv-second and send its Stop notify
    fs.writeFileSync(
      tx2,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Next we should add retry jitter for webhook delivery.',
        created_at: new Date().toISOString(),
      }) + '\n',
    );
    const midRes = await fetch(`${baseUrl}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'stop', conversationId: 'conv-second', triggerScan: true }),
    }).then((r) => r.json());
    assert.equal(midRes.scanScheduled, true, 'Stop from new conversation mid-scan must queue instead of failing minGap');

    // 3. Release first scan and verify queued second scan picks up conv-second automatically
    releaseFirst();
    let view = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
      view = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (view.activeProposals.length >= 2 && !view.ambient?.scanning) break;
    }
    assert.equal(view.activeProposals.length, 2);
    assert.ok(view.activeProposals.some((p) => /retry jitter/i.test(p.title)));
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Stale review endpoints, CLI restore/dismiss-stale, and live in-flight speculation token updates over /api/state', async () => {
  const paths = makeTempPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-live-tok-brain-'));
  const tx = path.join(brainDir, 'sess-tok1', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(tx), { recursive: true });
  fs.writeFileSync(
    tx,
    JSON.stringify({
      type: 'USER_INPUT',
      content: 'Next we should add rate-limit tests for the webhook queue.',
      created_at: new Date().toISOString(),
    }) + '\n',
  );

  // Seed 2 stale proposals + 1 active proposal (already scored so scan #1 tests only the new candidate)
  const st = readState(paths.statePath);
  const scoredStub = {
    decision: { pAdopt: 0.78, lane: 'propose_only', reviewTax: 0.9 },
    decisionStatus: 'scored',
    gate: { action: 'propose', effectivePAdopt: 0.78, expectedValue: 0.65, reason: 'Queued' },
  };
  st.proposals.push(
    {
      id: 'spec_stale001',
      fingerprint: 'fp-stale-1',
      title: 'Old stale idea one',
      repoName: 'demo-repo',
      status: 'stale',
      staleReason: 'Superseded by a cleaner queue test plan.',
      staleAt: new Date().toISOString(),
      impactSummary: 'Catches stale webhook retries before they silently drop customer events.',
      ...scoredStub,
    },
    {
      id: 'spec_stale002',
      fingerprint: 'fp-stale-2',
      title: 'Old stale idea two',
      repoName: 'demo-repo',
      status: 'stale',
      staleReason: 'Target branch was merged and deleted.',
      staleAt: new Date().toISOString(),
      impactSummary: 'Verifies cleanup of expired retry jobs.',
      ...scoredStub,
    },
    {
      id: 'spec_active01',
      fingerprint: 'fp-active-1',
      title: 'Active proposal one',
      repoName: 'demo-repo',
      status: 'proposed',
      impactSummary: 'Keeps active proposal visible in the inbox.',
      ...scoredStub,
    },
  );
  writeState(st, paths.statePath);

  let releaseSlowDecision;
  let decisionEntered;
  const decisionEnteredPromise = new Promise((r) => { decisionEntered = r; });
  const slowDecisions = async () => {
    decisionEntered();
    await new Promise((r) => { releaseSlowDecision = r; });
    const payload = {
      model: 'gemini-decision-1',
      answers: {
        worth_speculating: { type: 'noul', noul: 0.84, confidence: 0.84 },
        execution_lane: {
          type: 'choice',
          choice: 'propose_only',
          confidence: 0.78,
          probabilities: { auto_build: 0.2, propose_only: 0.74, skip: 0.06 },
        },
        review_tax: { type: 'score', score: 0.9, confidence: 0.8 },
      },
      usage: { total_input_tokens: 240, total_output_tokens: 0 },
    };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
  };

  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    brainDir,
    ideator: false,
    env: { GEMINI_API_KEY: 'live-tok-key' },
    fetchImpl: slowDecisions,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    'x-speculative-csrf': srv.csrfToken,
  };

  try {
    // 1. CSRF enforced on restore and dismiss-all
    const noCsrfRestore = await fetch(`${baseUrl}/api/proposals/spec_stale001/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrfRestore.status, 403);

    const noCsrfDismissAll = await fetch(`${baseUrl}/api/proposals/stale/dismiss-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrfDismissAll.status, 403);

    const noCsrfClearAll = await fetch(`${baseUrl}/api/proposals/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrfClearAll.status, 403);

    // 2. Restore unknown -> 404; restore non-stale -> 409; restore stale -> 200
    const nfRes = await fetch(`${baseUrl}/api/proposals/spec_missing/restore`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(nfRes.status, 404);

    const notStaleRes = await fetch(`${baseUrl}/api/proposals/spec_active01/restore`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(notStaleRes.status, 409);

    const restoreRes = await fetch(`${baseUrl}/api/proposals/spec_stale001/restore`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.proposal.status, 'proposed');
    assert.equal(restoreRes.view.counts.stale, 1);

    // 3. Batch dismiss-all clears remaining stale proposal
    const dismissAllRes = await fetch(`${baseUrl}/api/proposals/stale/dismiss-all`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(dismissAllRes.ok, true);
    assert.equal(dismissAllRes.dismissedCount, 1);
    assert.equal(dismissAllRes.view.counts.stale, 0);

    // 4. Live in-flight approximate token tracking during POST /api/scan breaks ETag and settles to 0
    const beforeStateResp = await fetch(`${baseUrl}/api/state`);
    const beforeEtag = (beforeStateResp.headers.get('etag') || '').replace(/"/g, '');
    const beforeState = await beforeStateResp.json();
    assert.equal(beforeState.budget.inFlightTokensApprox, 0);

    const scanPromise = fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());

    await decisionEnteredPromise;
    const liveStateResp = await fetch(`${baseUrl}/api/state?etag=${encodeURIComponent(beforeEtag)}`);
    const liveState = await liveStateResp.json();
    assert.equal(liveState.unchanged, undefined, 'In-flight token tick must invalidate ETag');
    assert.equal(liveState.ambient.scanning, true);
    assert.ok(
      liveState.budget.inFlightTokensApprox > 0,
      'In-flight approximate speculation tokens should be > 0 mid-scan',
    );
    assert.equal(
      liveState.budget.tokensApproxTotal,
      liveState.budget.tokensUsed + liveState.budget.inFlightTokensApprox,
    );

    releaseSlowDecision();
    const scanDone = await scanPromise;
    assert.equal(scanDone.ok, true);
    assert.equal(scanDone.view.budget.inFlightTokensApprox, 0);
    assert.equal(scanDone.view.budget.decisionTokensUsed, 240);
    assert.equal(scanDone.view.budget.tokensUsed, 240);
    assert.equal(scanDone.view.budget.lifetimeTokensUsed, 240);
    assert.ok(
      scanDone.view.sessionsTracked >= 1,
      'Brain-folder scan must report discovered sessions in sessionsTracked even without Stop hooks',
    );
    assert.equal(scanDone.view.policy.minProposeConfidence, 0.45);
    assert.equal(scanDone.view.policy.minAutoConfidence, 0.78);

    // 5. CLI restore, dismiss-stale, and status token formatting
    const st2 = readState(paths.statePath);
    st2.proposals.push(
      {
        id: 'spec_cli_s1',
        fingerprint: 'fp-cli-s1',
        title: 'CLI stale 1',
        status: 'stale',
        staleReason: 'Outdated.',
        ...scoredStub,
      },
      {
        id: 'spec_cli_s2',
        fingerprint: 'fp-cli-s2',
        title: 'CLI stale 2',
        status: 'stale',
        staleReason: 'Merged.',
        ...scoredStub,
      },
    );
    writeState(st2, paths.statePath);

    let statusTxt = '';
    assert.equal(
      await runCli(['status', '--state', paths.statePath, '--config', paths.userConfigPath], {
        stdout: (s) => { statusTxt += s; },
        stderr: () => {},
        env: { GEMINI_API_KEY: 'live-tok-key' },
        notify: false,
      }),
      0,
    );
    assert.match(statusTxt, /Stale ideas to review:/);
    assert.match(statusTxt, /~240\/~400k/);
    assert.match(statusTxt, /scan interval 15m/);

    let restoreOut = '';
    assert.equal(
      await runCli(['restore', 'spec_cli_s1', '--json', '--state', paths.statePath, '--config', paths.userConfigPath], {
        stdout: (s) => { restoreOut += s; },
        stderr: () => {},
        env: {},
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(restoreOut).status, 'proposed');

    let dismissOut = '';
    assert.equal(
      await runCli(['dismiss-stale', '--json', '--state', paths.statePath, '--config', paths.userConfigPath], {
        stdout: (s) => { dismissOut += s; },
        stderr: () => {},
        env: {},
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(dismissOut).dismissedCount, 1);

    // 6. POST /api/proposals/:id/rate enforces CSRF/validation and CLI rate up|down|clear works
    const noCsrfRate = await fetch(`${baseUrl}/api/proposals/spec_active01/rate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating: 'up' }),
    });
    assert.equal(noCsrfRate.status, 403);

    const badRate = await fetch(`${baseUrl}/api/proposals/spec_active01/rate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rating: 'five_stars' }),
    });
    assert.equal(badRate.status, 400);

    const nfRate = await fetch(`${baseUrl}/api/proposals/spec_missing/rate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rating: 'up' }),
    });
    assert.equal(nfRate.status, 404);

    const rateUp = await fetch(`${baseUrl}/api/proposals/spec_active01/rate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rating: 'up', note: 'Helpful' }),
    }).then((r) => r.json());
    assert.equal(rateUp.ok, true);
    assert.equal(rateUp.rating, 'up');
    assert.equal(rateUp.proposal.rating, 'up');
    assert.equal(rateUp.view.stats.thumbsUp, 1);

    const rateClear = await fetch(`${baseUrl}/api/proposals/spec_active01/rate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rating: null }),
    }).then((r) => r.json());
    assert.equal(rateClear.ok, true);
    assert.equal(rateClear.rating, null);
    assert.equal(rateClear.view.stats.thumbsUp, 0);

    // Rating an already-discarded proposal returns 409
    const resolvedRate = await fetch(`${baseUrl}/api/proposals/spec_stale002/rate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rating: 'down' }),
    });
    assert.equal(resolvedRate.status, 409);

    // CLI rate up -> down -> clear + stats display
    let cliRateOut = '';
    assert.equal(
      await runCli(
        ['rate', 'spec_active01', 'up', '--note', 'Nice catch', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
        { stdout: (s) => { cliRateOut += s; }, stderr: () => {}, env: {}, notify: false },
      ),
      0,
    );
    assert.equal(JSON.parse(cliRateOut).rating, 'up');

    let statsOut = '';
    assert.equal(
      await runCli(['stats', '--state', paths.statePath, '--config', paths.userConfigPath], {
        stdout: (s) => { statsOut += s; },
        stderr: () => {},
        env: {},
        notify: false,
      }),
      0,
    );
    assert.match(statsOut, /Ratings: 1 up \/ 0 down/);

    let cliClearOut = '';
    assert.equal(
      await runCli(
        ['rate', 'spec_active01', 'clear', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
        { stdout: (s) => { cliClearOut += s; }, stderr: () => {}, env: {}, notify: false },
      ),
      0,
    );
    assert.equal(JSON.parse(cliClearOut).rating, null);

    // 7. Manual POST /api/scan reuses valid scores and backfills previously unscored proposals automatically
    const stBackfill = readState(paths.statePath);
    stBackfill.proposals.push({
      id: 'spec_unscored_bf',
      fingerprint: 'fp-unscored-bf',
      title: 'Previously cap-blocked unscored proposal',
      repoName: 'demo-repo',
      status: 'proposed',
      decision: null,
      decisionStatus: 'budget_exhausted',
      decisionError: 'Daily Gemini Decisions API call cap reached',
      impactSummary: 'Verifies unscored proposals automatically backfill once daily cap headroom exists.',
    });
    writeState(stBackfill, paths.statePath);
    let scan2Calls = 0;
    const backfillSrv = createSpeculativeServer({
      ...paths,
      port: 0,
      brainDir,
      ideator: false,
      env: { GEMINI_API_KEY: 'live-tok-key' },
      fetchImpl: async () => {
        scan2Calls += 1;
        const payload = {
          model: 'gemini-decision-1',
          answers: {
            worth_speculating: { type: 'noul', noul: 0.81, confidence: 0.81 },
            execution_lane: {
              type: 'choice',
              choice: 'propose_only',
              confidence: 0.78,
              probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
            },
            review_tax: { type: 'score', score: 0.9, confidence: 0.8 },
          },
          usage: { total_input_tokens: 100, total_output_tokens: 0 },
        };
        return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
      },
    });
    await new Promise((r) => backfillSrv.server.listen(0, '127.0.0.1', r));
    const backfillBase = `http://127.0.0.1:${backfillSrv.server.address().port}`;
    try {
      const bfRes = await fetch(`${backfillBase}/api/scan`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': backfillSrv.csrfToken,
        },
        body: '{}',
      }).then((r) => r.json());
      assert.equal(bfRes.ok, true);
      assert.equal(
        scan2Calls,
        1,
        'Manual scan should reuse all already-scored proposals and spend only 1 call backfilling spec_unscored_bf',
      );
      const backfilled = bfRes.view.activeProposals.find((p) => p.id === 'spec_unscored_bf');
      assert.equal(backfilled.decisionStatus, 'scored');
      assert.equal(bfRes.view.budget.decisionCallsCap, 200);
      assert.equal(bfRes.view.budget.ideatorCallsCap, 24);
      assert.equal(bfRes.view.budget.tokensCap, 400000);
      assert.equal(bfRes.view.budget.scanCooldownMinutes, 15);
    } finally {
      await backfillSrv.close();
    }

    // 8. Preferences & Taste Memory HTTP routes (CSRF/validation/distill/pin/forget) + CLI parity
    const noCsrfPrefs = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ impactFocus: ['edge_case_tests'] }),
    });
    assert.equal(noCsrfPrefs.status, 403);

    const noCsrfMem = await fetch(`${baseUrl}/api/memory/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Favor small tests' }),
    });
    assert.equal(noCsrfMem.status, 403);

    const badPrefType = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ impactFocus: 'edge_case_tests' }),
    });
    assert.equal(badPrefType.status, 400);

    const badPrefUnknown = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ impactFocus: ['edge_case_tests', 'bogus_id'] }),
    });
    assert.equal(badPrefUnknown.status, 400);

    const savePrefs = await fetch(`${baseUrl}/api/preferences`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        impactFocus: ['edge_case_tests'],
        avoidWork: ['docs_copy'],
        focusRepos: ['demo-repo'],
        ignoreRepos: ['ignored-repo'],
        customGuidance: 'Keep diffs concise.',
      }),
    }).then((r) => r.json());
    assert.equal(savePrefs.ok, true);
    assert.equal(savePrefs.preferences.configured, true);
    assert.deepEqual(savePrefs.preferences.impactFocus, ['edge_case_tests']);
    assert.deepEqual(savePrefs.preferences.avoidWork, ['docs_copy']);

    const badRule = await fetch(`${baseUrl}/api/memory/rules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal(badRule.status, 400);

    const badRuleObj = await fetch(`${baseUrl}/api/memory/rules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: { a: 'b' } }),
    });
    assert.equal(badRuleObj.status, 400);

    const addRule = await fetch(`${baseUrl}/api/memory/rules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ text: 'Prefer regression tests on active branches.', kind: 'prefer', repo: 'demo-repo' }),
    }).then((r) => r.json());
    assert.equal(addRule.ok, true);
    assert.equal(addRule.rule.pinned, true);

    const badPinUri = await fetch(`${baseUrl}/api/memory/rules/%E0%A4%A/pin`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    assert.equal(badPinUri.status, 400);

    const nfPin = await fetch(`${baseUrl}/api/memory/rules/mem_missing/pin`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ pinned: false }),
    });
    assert.equal(nfPin.status, 404);

    const unpinRes = await fetch(`${baseUrl}/api/memory/rules/${addRule.rule.id}/pin`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ pinned: false }),
    }).then((r) => r.json());
    assert.equal(unpinRes.ok, true);
    assert.equal(unpinRes.rule.pinned, false);

    // POST /api/memory/distill with mock ideator returns refreshed rules and charges tokens
    const distillSrv = createSpeculativeServer({
      ...paths,
      port: 0,
      env: { GEMINI_API_KEY: 'live-tok-key' },
      ideatorFetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            steps: [
              {
                type: 'model_output',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      rules: [{ kind: 'avoid', repo: '', text: 'Avoid cosmetic formatting churn.' }],
                    }),
                  },
                ],
              },
            ],
            usage: { total_input_tokens: 210, total_output_tokens: 40 },
          }),
      }),
    });
    await new Promise((r) => distillSrv.server.listen(0, '127.0.0.1', r));
    const distillBase = `http://127.0.0.1:${distillSrv.server.address().port}`;
    try {
      const distRes = await fetch(`${distillBase}/api/memory/distill`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': distillSrv.csrfToken,
        },
        body: '{}',
      }).then((r) => r.json());
      assert.equal(distRes.ok, true);
      assert.equal(distRes.rules.length, 1);
      assert.match(distRes.rules[0].text, /cosmetic formatting/i);
      assert.ok(distRes.view.budget.ideatorTokensUsed >= 250);

      const forgetRes = await fetch(`${distillBase}/api/memory/rules/${distRes.rules[0].id}/forget`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': distillSrv.csrfToken,
        },
        body: '{}',
      }).then((r) => r.json());
      assert.equal(forgetRes.ok, true);
      assert.equal(forgetRes.view.tasteMemory.rules.length, 0);

      // Filling all 8 slots with pinned rules returns 409 SLOTS_FULL on 9th add and on distill
      const pinnedIds = [];
      for (let i = 1; i <= 8; i += 1) {
        const r = await fetch(`${distillBase}/api/memory/rules`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-speculative-csrf': distillSrv.csrfToken,
          },
          body: JSON.stringify({ text: `Pinned HTTP rule number ${i} stays locked.`, kind: 'prefer', pinned: true }),
        });
        assert.equal(r.status, 200);
        pinnedIds.push((await r.json()).rule.id);
      }
      const ninthHttp = await fetch(`${distillBase}/api/memory/rules`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': distillSrv.csrfToken,
        },
        body: JSON.stringify({ text: 'Ninth HTTP rule must fail with 409 SLOTS_FULL.', kind: 'prefer', pinned: true }),
      });
      assert.equal(ninthHttp.status, 409);
      assert.equal((await ninthHttp.json()).code, 'SLOTS_FULL');
      const fullDistillHttp = await fetch(`${distillBase}/api/memory/distill`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': distillSrv.csrfToken,
        },
        body: '{}',
      });
      assert.equal(fullDistillHttp.status, 409);
      for (const pid of pinnedIds) {
        await fetch(`${distillBase}/api/memory/rules/${pid}/forget`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-speculative-csrf': distillSrv.csrfToken,
          },
          body: '{}',
        });
      }
    } finally {
      await distillSrv.close();
    }

    // CLI prefs & memory subcommands (including validation rejection on unknown focus ID)
    let cliBadErr = '';
    assert.equal(
      await runCli(
        ['prefs', 'set', '--focus', 'bogus_id', '--state', paths.statePath, '--config', paths.userConfigPath],
        { stdout: () => {}, stderr: (s) => { cliBadErr += s; }, env: {}, notify: false },
      ),
      1,
    );
    assert.match(cliBadErr, /Unknown impactFocus/i);
    assert.match(cliBadErr, /edge_case_tests/);
    let cliPrefsOut = '';
    assert.equal(
      await runCli(
        ['prefs', 'set', '--focus', 'reliability_guards', '--avoid', 'cosmetic_renames', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
        { stdout: (s) => { cliPrefsOut += s; }, stderr: () => {}, env: {}, notify: false },
      ),
      0,
    );
    assert.deepEqual(JSON.parse(cliPrefsOut).preferences.impactFocus, ['reliability_guards']);

    let cliMemAdd = '';
    assert.equal(
      await runCli(
        ['memory', 'add', 'Favor unit tests over docs', '--kind', 'prefer', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
        { stdout: (s) => { cliMemAdd += s; }, stderr: () => {}, env: {}, notify: false },
      ),
      0,
    );
    const addedRuleId = JSON.parse(cliMemAdd).rule.id;
    assert.equal(
      await runCli(['memory', 'unpin', addedRuleId, '--state', paths.statePath, '--config', paths.userConfigPath], {
        stdout: () => {},
        stderr: () => {},
        env: {},
        notify: false,
      }),
      0,
    );
    assert.equal(
      await runCli(['memory', 'forget', addedRuleId, '--state', paths.statePath, '--config', paths.userConfigPath], {
        stdout: () => {},
        stderr: () => {},
        env: {},
        notify: false,
      }),
      0,
    );

    // 9. Projects & Backlog HTTP endpoints (CSRF, validation, register, sync, item CRUD, unregister) + CLI parity
    const projRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-proj-http-'));
    const projRepo = path.join(projRoot, 'sample-game');
    try {
      fs.mkdirSync(projRepo, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: projRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: projRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: projRepo, stdio: 'ignore' });
      fs.mkdirSync(path.join(projRepo, '.speculative'), { recursive: true });
      fs.writeFileSync(
        path.join(projRepo, '.speculative', 'backlog.json'),
        JSON.stringify({
          items: [
            { key: 'core-engine', title: 'Core physics engine', priority: 1, dependsOn: [] },
            { key: 'coop-mode', title: 'Co-op arena mode', priority: 2, dependsOn: ['core-engine'] },
          ],
        }),
      );
      execFileSync('git', ['add', '.'], { cwd: projRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'Initial'], { cwd: projRepo, stdio: 'ignore' });

      const noCsrfReg = await fetch(`${baseUrl}/api/projects/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: projRepo }),
      });
      assert.equal(noCsrfReg.status, 403);

      const nonGitReg = await fetch(`${baseUrl}/api/projects/register`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRoot }),
      });
      assert.equal(nonGitReg.status, 400);

      const unwatchedItem = await fetch(`${baseUrl}/api/projects/items`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo, title: 'Ghost item before register' }),
      });
      assert.equal(unwatchedItem.status, 404);

      const regOk = await fetch(`${baseUrl}/api/projects/register`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo }),
      }).then((r) => r.json());
      assert.equal(regOk.ok, true);
      assert.equal(regOk.repo.name, 'sample-game');
      assert.equal(regOk.view.backlog.watchedCount, 1);

      const discoverRes = await fetch(`${baseUrl}/api/projects/discover`).then((r) => r.json());
      assert.equal(discoverRes.ok, true);
      assert.ok(Array.isArray(discoverRes.repos));

      // Deterministic manifest sync works with zero LLM calls
      const syncOk = await fetch(`${baseUrl}/api/projects/sync`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo }),
      }).then((r) => r.json());
      assert.equal(syncOk.ok, true);
      assert.equal(syncOk.items.length, 2);
      assert.equal(syncOk.items.find((i) => i.key === 'core-engine').effectiveStatus, 'ready');
      assert.equal(syncOk.items.find((i) => i.key === 'coop-mode').effectiveStatus, 'blocked');

      // Bad non-string title rejected with 400
      const badItem = await fetch(`${baseUrl}/api/projects/items`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo, title: { obj: true } }),
      });
      assert.equal(badItem.status, 400);

      // Add manual item depending on coop-mode
      const addItem = await fetch(`${baseUrl}/api/projects/items`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          repoPath: projRepo,
          title: 'Add replay highlights',
          dependsOn: ['coop-mode'],
          priority: 2,
        }),
      }).then((r) => r.json());
      assert.equal(addItem.ok, true);
      assert.equal(addItem.item.pinned, true);

      // Self-dependency update rejected 400; bad URI 400; missing ID 404
      const selfDep = await fetch(`${baseUrl}/api/projects/items/${addItem.item.id}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo, dependsOn: [addItem.item.key] }),
      });
      assert.equal(selfDep.status, 400);

      const badItemUri = await fetch(`${baseUrl}/api/projects/items/%E0%A4%A`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo, status: 'done' }),
      });
      assert.equal(badItemUri.status, 400);

      const missingItem = await fetch(`${baseUrl}/api/projects/items/blk_nope`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo, status: 'done' }),
      });
      assert.equal(missingItem.status, 404);

      // Mark core-engine done -> coop-mode becomes ready!
      const coreItem = syncOk.items.find((i) => i.key === 'core-engine');
      const doneOk = await fetch(`${baseUrl}/api/projects/items/${coreItem.id}`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo, status: 'done' }),
      }).then((r) => r.json());
      assert.equal(doneOk.ok, true);
      const updatedRepoView = doneOk.view.backlog.registeredRepos.find((r) => r.repoName === 'sample-game');
      assert.equal(updatedRepoView.items.find((i) => i.key === 'coop-mode').effectiveStatus, 'ready');

      // Remove manual item & unregister repo via HTTP
      const rmOk = await fetch(`${baseUrl}/api/projects/items/${addItem.item.id}/remove`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo }),
      }).then((r) => r.json());
      assert.equal(rmOk.ok, true);

      const unregOk = await fetch(`${baseUrl}/api/projects/unregister`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoPath: projRepo }),
      }).then((r) => r.json());
      assert.equal(unregOk.ok, true);
      assert.equal(unregOk.view.backlog.watchedCount, 0);

      // CLI projects & backlog parity
      let cliProjOut = '';
      assert.equal(
        await runCli(
          ['projects', 'add', projRepo, '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
          { stdout: (s) => { cliProjOut += s; }, stderr: () => {}, env: {}, notify: false },
        ),
        0,
      );
      assert.equal(JSON.parse(cliProjOut).repo.name, 'sample-game');

      let cliBlAdd = '';
      assert.equal(
        await runCli(
          ['backlog', 'add', 'sample-game', 'Ship leaderboard sync', '--priority', '1', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
          { stdout: (s) => { cliBlAdd += s; }, stderr: () => {}, env: {}, notify: false },
        ),
        0,
      );
      const cliItemId = JSON.parse(cliBlAdd).item.id;
      assert.equal(
        await runCli(
          ['backlog', 'done', 'sample-game', cliItemId, '--state', paths.statePath, '--config', paths.userConfigPath],
          { stdout: () => {}, stderr: () => {}, env: {}, notify: false },
        ),
        0,
      );
      assert.equal(
        await runCli(
          ['projects', 'remove', 'sample-game', '--state', paths.statePath, '--config', paths.userConfigPath],
          { stdout: () => {}, stderr: () => {}, env: {}, notify: false },
        ),
        0,
      );

      // Clear all proposals via HTTP preserves stats.discarded, preferences, and taste memory while clearing proposals & dropped cache
      const beforeClearState = readState(paths.statePath);
      const discardedBeforeClear = beforeClearState.stats.discarded;
      const rulesBeforeClear = (beforeClearState.tasteMemory?.rules || []).length;
      const clearRes = await fetch(`${baseUrl}/api/proposals/clear`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      }).then((r) => r.json());
      assert.equal(clearRes.ok, true);
      assert.ok(clearRes.clearedCount >= 1, 'Expected at least 1 proposal cleared');
      assert.equal(clearRes.view.activeProposals.length, 0);
      assert.equal(clearRes.view.staleProposals.length, 0);
      assert.equal(clearRes.view.droppedRemembered, 0);
      assert.equal(clearRes.view.stats.discarded, discardedBeforeClear);
      assert.equal((clearRes.view.tasteMemory?.rules || []).length, rulesBeforeClear);

      // CLI clear parity (idempotent on empty inbox)
      let cliClearOut = '';
      assert.equal(
        await runCli(
          ['clear', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
          { stdout: (s) => { cliClearOut += s; }, stderr: () => {}, env: {}, notify: false },
        ),
        0,
      );
      const parsedClear = JSON.parse(cliClearOut);
      assert.equal(parsedClear.ok, true);
      assert.equal(parsedClear.clearedCount, 0);
    } finally {
      fs.rmSync(projRoot, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});
