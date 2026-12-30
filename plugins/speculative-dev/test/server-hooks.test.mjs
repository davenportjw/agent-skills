import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearAdcTokenCache, clearKeychainCache } from '../scripts/decisions-client.mjs';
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

    // POST /api/budget (including dailyTokenEstimateCap, tokenLimitOverflow, dailyIdeatorCalls, scanCooldownMinutes; legacy dailySpeculativeBuilds & maxDiffLines ignored)
    const budRes = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        dailySpeculativeBuilds: 4,
        dailyTokenEstimateCap: 650000,
        tokenLimitOverflow: 'queue_next_day',
        dailyIdeatorCalls: 18,
        scanCooldownMinutes: 20,
        maxDiffLines: 180,
      }),
    }).then((r) => r.json());
    assert.equal(budRes.ok, true);
    assert.equal(budRes.budget.buildsCap, null);
    assert.equal(budRes.budget.buildsRemaining, null);
    assert.equal(budRes.budget.tokensCap, 650000);
    assert.equal(budRes.budget.tokenLimitOverflow, 'queue_next_day');
    assert.equal(budRes.budget.ideatorCallsCap, 18);
    assert.equal(budRes.budget.scanCooldownMinutes, 20);
    assert.deepEqual(budRes.budget.sizeTierMaxDiffLines, { XS: 150, S: 300, M: 700, L: 2500, XL: 2500 });
    assert.deepEqual(budRes.view.policy.sizeTierMaxDiffLines, { XS: 150, S: 300, M: 700, L: 2500, XL: 2500 });
    assert.equal(budRes.view.policy.scanCooldownMinutes, 20);
    assert.equal(budRes.view.policy.dailyTokenEstimateCap, 650000);
    assert.equal(budRes.view.policy.tokenLimitOverflow, 'queue_next_day');

    const badOverflowBud = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ tokenLimitOverflow: 'explode' }),
    });
    assert.equal(badOverflowBud.status, 400);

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
    assert.equal(parsedCli.budget.buildsCap, null);
    assert.equal(parsedCli.budget.tokensCap, 650000);
    assert.equal(parsedCli.budget.tokenLimitOverflow, 'queue_next_day');

    // GET / serves clean offline UI HTML with injected CSRF meta tag, data-ui-hash, and strong anti-cache headers
    const htmlResp = await fetch(`${baseUrl}/`);
    assert.equal(htmlResp.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
    assert.equal(htmlResp.headers.get('pragma'), 'no-cache');
    const html = await htmlResp.text();
    const expectedUiHash = srv.getUiHash();
    assert.match(expectedUiHash, /^[a-f0-9]{12}$/);
    assert.equal(
      html,
      fs
        .readFileSync(UI_INDEX_PATH, 'utf8')
        .replace('__SPECULATIVE_CSRF_TOKEN__', srv.csrfToken)
        .replace(/<html\b/i, `<html data-ui-hash="${expectedUiHash}" data-server-boot="${srv.serverBootId}"`),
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
    assert.match(html, /id="cap-tokens"/);
    assert.match(html, /id="cap-decision-tokens"/);
    assert.doesNotMatch(html, /id="cap-builds"/);
    assert.match(html, /id="overflow-drop"/);
    assert.match(html, /id="overflow-queue-next-day"/);
    assert.match(html, /aria-describedby="overflow-policy-help"/);
    assert.match(html, /When AGY token limit is hit/);
    assert.match(html, /Queue for tomorrow/);
    assert.match(html, /id="prefs-setup-card"/);
    assert.match(html, /id="taste-panel"/);
    assert.match(html, /id="prefs-summary"/);
    assert.match(html, /id="btn-edit-prefs"/);
    assert.match(html, /id="prefs-form"/);
    assert.match(html, /<fieldset class="pref-fieldset">/);
    assert.match(html, /id="memory-rules-list"/);
    assert.match(html, /id="btn-refresh-memory"/);
    assert.match(html, /id="btn-toggle-add-rule"/);
    assert.match(html, /id="memory-add-form"/);
    assert.match(html, /id="known-repos-datalist"/);
    assert.match(html, /id="stale-section"/);
    assert.match(html, /id="tokens-inline"/);
    assert.match(html, /id="decision-tokens-inline"/);
    assert.match(html, /id="token-meter"/);
    assert.match(html, /id="decision-token-meter"/);
    assert.match(html, /<progress id="token-bar-fill"/);
    assert.match(html, /<progress id="decision-token-bar-fill"/);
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
    assert.match(html, /id="repo-filter-bar"/);
    assert.match(html, /data-repo-filter/);
    assert.match(html, /repo-group-header/);
    assert.doesNotMatch(html, /id="branch-filter-bar"/);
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
    assert.equal(parsedStatus.model, 'gemini-decision-2');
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
                model: 'gemini-decision-2',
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
                  ? { model: 'gemini-decision-2', answers: { worth_speculating: { type: 'noul', noul: 0.9 } } }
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
                model: 'gemini-decision-2',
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
  const mockFetch = async (url) => {
    if (String(url || '').includes('/interactions')) {
      const interactionPayload = {
        model: 'gemini-4-hydrogen',
        steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"invalidItems":[]}' }] }],
        usage: { total_input_tokens: 120, total_output_tokens: 12 },
      };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(interactionPayload),
        json: async () => interactionPayload,
      };
    }
    decisionsCalls += 1;
    const payload = {
      model: 'gemini-decision-2',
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
    const scanSpawns = () =>
      spawned.filter(([, args]) => Array.isArray(args) && args.includes('scan'));
    assert.equal(offlineSubStop.spawnedScan, false, 'Subfolder must normalize to repoA git root cooldown');
    assert.equal(scanSpawns().length, 0);

    // 2. Global cooldown: offline fallback Stop hook for repo B obeys global lastScanAt inside 15m,
    //    then spawns cleanly once cooldown elapses (preventing cross-repo scan bursts).
    const stopBInCooldown = await handleHookEvent(
      'stop',
      JSON.stringify({
        conversationId: 'conv-repo-b-cool',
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
    assert.equal(stopBInCooldown.spawnedScan, false, 'Repo B offline Stop hook must obey global scanCooldownMinutes');
    assert.equal(scanSpawns().length, 0);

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
        now: new Date(Date.now() + 20 * 60_000),
        env: { GEMINI_API_KEY: 'ambient-test-key' },
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(stopB.spawnedScan, true, 'Repo B offline Stop hook should spawn once global cooldown elapses');
    assert.equal(scanSpawns().length, 1);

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

test('Ambient daemon queues a new conversation stop arriving mid-scan when cooldown is disabled (0m)', async () => {
  const paths = makeTempPaths();
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({ harvester: { scanCooldownMinutes: 0 } }),
  );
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
      model: 'gemini-decision-2',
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
      model: 'gemini-decision-2',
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
    assert.equal(beforeState.budget.decisionInFlightTokensApprox, 0);

    const scanPromise = fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());

    let scanDone;
    try {
      await decisionEnteredPromise;
      const liveStateResp = await fetch(`${baseUrl}/api/state?etag=${encodeURIComponent(beforeEtag)}`);
      const liveState = await liveStateResp.json();
      assert.equal(liveState.unchanged, undefined, 'In-flight token tick must invalidate ETag');
      assert.equal(liveState.ambient.scanning, true);
      assert.ok(
        liveState.budget.decisionInFlightTokensApprox > 0,
        'In-flight approximate Decisions API tokens should be > 0 mid-scan',
      );
      assert.equal(
        liveState.budget.decisionTokensApproxTotal,
        liveState.budget.decisionTokensUsed + liveState.budget.decisionInFlightTokensApprox,
      );
      assert.equal(
        liveState.budget.agyInFlightTokensApprox,
        0,
        'Scoring-only scan should keep AGY in-flight tokens at 0',
      );
    } finally {
      releaseSlowDecision();
    }
    scanDone = await scanPromise;
    assert.equal(scanDone.ok, true);
    assert.equal(scanDone.view.budget.inFlightTokensApprox, 0);
    assert.equal(scanDone.view.budget.decisionInFlightTokensApprox, 0);
    assert.equal(scanDone.view.budget.decisionTokensUsed, 240);
    assert.equal(scanDone.view.budget.agyTokensUsed, 0);
    assert.equal(scanDone.view.budget.tokensUsed, 0);
    assert.equal(scanDone.view.budget.lifetimeDecisionTokensUsed, 240);
    assert.equal(scanDone.view.budget.lifetimeAgyTokensUsed, 0);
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
    assert.match(statusTxt, /AGY tokens ~0\/~400k/);
    assert.match(statusTxt, /Decisions API ~240\/~200k/);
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
    assert.equal(rateUp.proposal.ratingNote, 'Helpful');
    assert.equal(rateUp.view.stats.thumbsUp, 1);
    const signalCountAfterUp = rateUp.view.tasteMemory.signalCounter;

    const rateUpNote = await fetch(`${baseUrl}/api/proposals/spec_active01/rate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rating: 'up', note: 'Clear scope' }),
    }).then((r) => r.json());
    assert.equal(rateUpNote.ok, true);
    assert.equal(rateUpNote.proposal.ratingNote, 'Clear scope');
    assert.equal(
      rateUpNote.view.activeProposals.find((p) => p.id === 'spec_active01')?.ratingNote,
      'Clear scope',
    );
    assert.equal(rateUpNote.view.stats.thumbsUp, 1);
    assert.equal(rateUpNote.view.tasteMemory.signalCounter, signalCountAfterUp);

    const rateUpClearNote = await fetch(`${baseUrl}/api/proposals/spec_active01/rate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rating: 'up', note: '' }),
    }).then((r) => r.json());
    assert.equal(rateUpClearNote.ok, true);
    assert.equal(rateUpClearNote.proposal.ratingNote, undefined);
    assert.equal(
      rateUpClearNote.view.activeProposals.find((p) => p.id === 'spec_active01')?.ratingNote,
      undefined,
    );
    assert.equal(rateUpClearNote.view.stats.thumbsUp, 1);
    assert.equal(rateUpClearNote.view.tasteMemory.signalCounter, signalCountAfterUp);

    const uiHtml = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(uiHtml.includes('rating-feedback-form'));
    assert.ok(uiHtml.includes('rating-note-link'));
    assert.ok(uiHtml.includes('Unclear description'));
    assert.ok(uiHtml.includes('saveRatingNote'));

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
          model: 'gemini-decision-2',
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

    // POST /api/memory/distill with mock agyExecImpl returns refreshed rules and charges tokens (with ZERO Gemini API key)
    const distillSrv = createSpeculativeServer({
      ...paths,
      port: 0,
      env: { GEMINI_NO_KEYRING: '1' },
      agyExecImpl: async () => ({
        conversation_id: 'agy-distill-http',
        status: 'SUCCESS',
        structured_output: {
          rules: [{ kind: 'avoid', repo: '', text: 'Avoid cosmetic formatting churn.' }],
        },
        usage: { input_tokens: 210, cache_read_tokens: 0, output_tokens: 40 },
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

test('Build queue HTTP routes, budget concurrency auto-drain, pollBuildsOnce, CLI queue commands, and UI HTML contract', async () => {
  const paths = makeTempPaths();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-srv-qrepo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'index.mjs'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  const convStates = {};
  let convSeq = 1;
  const lsServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        const id = `srv-conv-${convSeq++}`;
        convStates[id] = { runState: 'RUN_STATE_RUNNING', updateTime: '2026-06-01T00:00:05.000Z' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { id } }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const st = convStates[body.conversationId] || { runState: 'RUN_STATE_RUNNING', updateTime: '' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: { conversationId: body.conversationId, state: st } }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${lsServer.address().port}`;

  const st = readState(paths.statePath);
  for (let i = 1; i <= 5; i += 1) {
    st.proposals.push({
      id: `spec_sq00000${i}`,
      fingerprint: `fp-sq-${i}`,
      slug: `srv-queue-${i}`,
      title: `Server queue item ${i}`,
      repoPath: repo,
      repoName: path.basename(repo),
      status: 'proposed',
      testHint: 'node -e "process.exit(0)"',
    });
  }
  writeState(st, paths.statePath);

  const srvEnv = {
    GEMINI_NO_KEYRING: '1',
    ANTIGRAVITY_LS_ADDRESS: lsAddr,
    ANTIGRAVITY_CSRF_TOKEN: 'srv-csrf',
  };
  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: srvEnv,
    buildPollMinAgeMs: 0,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    'x-speculative-csrf': srv.csrfToken,
  };

  try {
    // 1. UI HTML contract checks for build queue controls
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(html.includes('id="cap-concurrent"'), 'Missing Max concurrent input');
    assert.ok(html.includes('id="queue-banner"'), 'Missing build queue status banner');
    assert.ok(html.includes('id="hiw-count-queued"'), 'Missing How it works queued count');
    assert.ok(html.includes('pill queued'), 'Missing queued pill class');
    assert.ok(html.includes('Queue build'), 'Missing Queue build CTA');
    assert.ok(html.includes('Move to front'), 'Missing Move to front action');
    assert.ok(html.includes('Unqueue'), 'Missing Unqueue action');
    assert.equal(html.includes('new EventSource'), false, 'UI must not use EventSource');

    // 2. Launch 2 builds (fills default maxConcurrentBuilds=2), 3rd & 4th auto-queue via /build and /queue
    const b1 = await fetch(`${baseUrl}/api/proposals/spec_sq000001/build`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(b1.ok, true);
    assert.equal(b1.queued, false);
    assert.equal(b1.dispatchStatus, 'dispatched');

    const b2 = await fetch(`${baseUrl}/api/proposals/spec_sq000002/build`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(b2.ok, true);
    assert.equal(b2.queued, false);

    const b3 = await fetch(`${baseUrl}/api/proposals/spec_sq000003/build`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(b3.ok, true);
    assert.equal(b3.queued, true);
    assert.equal(b3.queuePosition, 1);

    const b4 = await fetch(`${baseUrl}/api/proposals/spec_sq000004/queue`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'Queued explicitly' }),
    }).then((r) => r.json());
    assert.equal(b4.ok, true);
    assert.equal(b4.queued, true);
    assert.equal(b4.queuePosition, 2);

    // 3. Promote #2 -> #1, then unqueue #2 (spec_sq000003) and re-add via CLI
    const prom = await fetch(`${baseUrl}/api/proposals/spec_sq000004/promote`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(prom.ok, true);
    assert.equal(prom.queuePosition, 1);
    assert.deepEqual(
      prom.view.buildQueue.items.map((x) => x.id),
      ['spec_sq000004', 'spec_sq000003'],
    );

    const unq = await fetch(`${baseUrl}/api/proposals/spec_sq000003/unqueue`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(unq.ok, true);
    assert.equal(unq.proposal.status, 'proposed');
    assert.equal(unq.view.counts.queued, 1);

    // 4. pollBuildsOnce auto-verifies builder 1 on RUN_STATE_IDLE & auto-drains spec_sq000004
    fs.writeFileSync(path.join(b1.worktreePath, 'done1.mjs'), 'export const d1 = 1;\n');
    convStates[b1.proposal.build.conversationId] = {
      runState: 'RUN_STATE_IDLE',
      updateTime: '2026-06-01T00:02:00.000Z',
    };
    const pollRes = await srv.pollBuildsOnce();
    assert.ok(pollRes);
    assert.equal(pollRes.verified.length, 1);
    assert.equal(pollRes.verified[0].id, 'spec_sq000001');
    assert.equal(pollRes.drained.length, 1);
    assert.equal(pollRes.drained[0].proposal.id, 'spec_sq000004');
    assert.equal(pollRes.view.counts.readyBranches, 1);
    assert.equal(pollRes.view.counts.building, 2);
    assert.equal(pollRes.view.counts.queued, 0);

    // 5. Queue spec_sq000003 & spec_sq000005, then discard spec_sq000002 -> auto-drains spec_sq000003
    await fetch(`${baseUrl}/api/proposals/spec_sq000003/queue`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    await fetch(`${baseUrl}/api/proposals/spec_sq000005/queue`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });

    const disc = await fetch(`${baseUrl}/api/proposals/spec_sq000002/discard`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'Not needed' }),
    }).then((r) => r.json());
    assert.equal(disc.ok, true);
    assert.equal(disc.drainedCount, 1);
    assert.equal(disc.view.counts.queued, 1);
    assert.equal(disc.view.buildQueue.items[0].id, 'spec_sq000005');

    // 6. Raising maxConcurrentBuilds via POST /api/budget auto-drains spec_sq000005
    const budRes = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ maxConcurrentBuilds: 3 }),
    }).then((r) => r.json());
    assert.equal(budRes.ok, true);
    assert.equal(budRes.budget.maxConcurrentBuilds, 3);
    assert.equal(budRes.drainedCount, 1);
    assert.equal(budRes.view.counts.queued, 0);
    assert.equal(budRes.view.counts.building, 3);

    // 7. POST /api/queue/drain when empty returns 0 launched cleanly
    const drainEmpty = await fetch(`${baseUrl}/api/queue/drain`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(drainEmpty.ok, true);
    assert.equal(drainEmpty.launchedCount, 0);

    // 8. CLI parity: budget --concurrent, queue add/list/promote/remove/drain
    const cliBase = ['--state', paths.statePath, '--config', paths.userConfigPath];
    let out = '';
    assert.equal(
      await runCli(['budget', '--concurrent', '2', '--no-drain', '--json', ...cliBase], {
        stdout: (s) => { out += s; },
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(out).budget.maxConcurrentBuilds, 2);

    // Add two fresh proposed items for CLI queue commands
    const st2 = readState(paths.statePath);
    st2.proposals.push(
      {
        id: 'spec_cq000001',
        fingerprint: 'fp-cq-1',
        slug: 'cli-queue-1',
        title: 'CLI queue 1',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
      },
      {
        id: 'spec_cq000002',
        fingerprint: 'fp-cq-2',
        slug: 'cli-queue-2',
        title: 'CLI queue 2',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
      },
    );
    writeState(st2, paths.statePath);

    out = '';
    assert.equal(
      await runCli(['build', 'spec_cq000001', '--json', ...cliBase], {
        stdout: (s) => { out += s; },
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(out).queued, true);
    assert.equal(JSON.parse(out).queuePosition, 1);

    out = '';
    assert.equal(
      await runCli(['queue', 'add', 'spec_cq000002', '--json', ...cliBase], {
        stdout: (s) => { out += s; },
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(out).queuePosition, 2);

    out = '';
    assert.equal(
      await runCli(['queue', 'promote', 'spec_cq000002', '--json', ...cliBase], {
        stdout: (s) => { out += s; },
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(out).queuePosition, 1);

    out = '';
    assert.equal(
      await runCli(['queue', 'list', '--json', ...cliBase], {
        stdout: (s) => { out += s; },
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    assert.deepEqual(
      JSON.parse(out).items.map((x) => x.id),
      ['spec_cq000002', 'spec_cq000001'],
    );

    out = '';
    assert.equal(
      await runCli(['queue', 'remove', 'spec_cq000001', '--json', ...cliBase], {
        stdout: (s) => { out += s; },
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(out).status, 'proposed');

    // Raise concurrent cap to 4 with --no-drain, then run `queue drain`
    assert.equal(
      await runCli(['budget', '--concurrent', '4', '--no-drain', '--quiet', ...cliBase], {
        stdout: () => {},
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    out = '';
    assert.equal(
      await runCli(['queue', 'drain', '--no-dispatch', '--json', ...cliBase], {
        stdout: (s) => { out += s; },
        stderr: () => {},
        env: srvEnv,
        notify: false,
      }),
      0,
    );
    assert.equal(JSON.parse(out).launchedCount, 1);
    assert.equal(JSON.parse(out).launched[0].proposalId, 'spec_cq000002');
  } finally {
    await srv.close();
    await new Promise((r) => lsServer.close(r));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('Concurrent /build, /queue mid-dispatch, and /api/queue/drain requests enforce maxConcurrentBuilds without orphaned builds or lost queue writes', async () => {
  const paths = makeTempPaths();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-srv-race-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'index.mjs'), 'export const v = 1;\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  let createCalls = 0;
  const lsServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.url === '/product.v1.ConversationService/CreateConversation') {
        createCalls += 1;
        const id = `race-conv-${createCalls}`;
        // Deliberately slow network dispatch to expose stale-snapshot / concurrent-slot races
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ conversation: { id } }));
        }, 160);
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${lsServer.address().port}`;

  const st = readState(paths.statePath);
  for (let i = 1; i <= 8; i += 1) {
    st.proposals.push({
      id: `spec_rc00000${i}`,
      fingerprint: `fp-rc-${i}`,
      slug: `race-item-${i}`,
      title: `Race item ${i}`,
      repoPath: repo,
      repoName: path.basename(repo),
      status: 'proposed',
    });
  }
  writeState(st, paths.statePath);

  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: {
      GEMINI_NO_KEYRING: '1',
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'race-csrf',
    },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    'x-speculative-csrf': srv.csrfToken,
  };

  try {
    // R1 + R2: Fire 3 concurrent /build requests + 1 /queue request while slots=2 are open and dispatch takes 160ms
    const buildReq = (id) =>
      fetch(`${baseUrl}/api/proposals/${id}/build`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      }).then((r) => r.json());
    const queueReq = (id) =>
      fetch(`${baseUrl}/api/proposals/${id}/queue`, {
        method: 'POST',
        headers: authHeaders,
        body: '{}',
      }).then((r) => r.json());

    const p1 = buildReq('spec_rc000001');
    const p2 = buildReq('spec_rc000002');
    const p3 = buildReq('spec_rc000003');
    // Fire /queue mid-dispatch to verify Phase 2 never clobbers concurrent queue mutations
    const p4 = new Promise((r) => setTimeout(r, 40)).then(() => queueReq('spec_rc000004'));
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, true);
    assert.equal(r4.ok, true);
    const launchedInR1 = [r1, r2, r3].filter((r) => !r.queued).length;
    const queuedInR1 = [r1, r2, r3].filter((r) => r.queued).length;
    assert.equal(launchedInR1, 2, 'Exactly 2 of 3 concurrent /build clicks must launch');
    assert.equal(queuedInR1, 1, 'The 3rd concurrent /build click must enqueue');
    assert.equal(createCalls, 2, 'Fake LS must receive exactly 2 CreateConversation calls (zero orphans)');

    const afterR1 = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(afterR1.budget.runningBuilds, 2);
    assert.equal(afterR1.budget.buildsUsed, 2);
    assert.equal(afterR1.counts.queued, 2, 'Both the 3rd /build and the mid-dispatch /queue item must persist');
    assert.equal(
      afterR1.activeProposals.find((p) => p.id === 'spec_rc000004')?.status,
      'queued',
      'Mid-dispatch /queue write must not be lost when slow dispatch finishes',
    );

    // R3: Clear active builds, queue 4 items, then fire two concurrent POST /api/queue/drain
    await fetch(`${baseUrl}/api/proposals/spec_rc000001/discard`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    });
    // Reset cleanly: write 4 queued items and 0 running directly, then race two /api/queue/drain calls
    const resetSt = readState(paths.statePath);
    for (const p of resetSt.proposals) {
      if (p.status === 'building' || p.status === 'queued') {
        p.status = 'discarded';
        delete p.queue;
      }
    }
    for (let i = 5; i <= 8; i += 1) {
      const target = resetSt.proposals.find((p) => p.id === `spec_rc00000${i}`);
      target.status = 'queued';
      target.queue = { priority: 'manual', queuedAt: new Date().toISOString(), order: i, reason: 'Queued' };
    }
    resetSt.dailyUsage.speculativeBuilds = 0;
    writeState(resetSt, paths.statePath);
    createCalls = 0;

    const [d1, d2] = await Promise.all([
      fetch(`${baseUrl}/api/queue/drain`, { method: 'POST', headers: authHeaders, body: '{}' }).then((r) => r.json()),
      fetch(`${baseUrl}/api/queue/drain`, { method: 'POST', headers: authHeaders, body: '{}' }).then((r) => r.json()),
    ]);
    assert.equal(d1.ok, true);
    assert.equal(d2.ok, true);
    assert.equal(d1.launchedCount + d2.launchedCount, 2, 'Concurrent drains must launch exactly maxConcurrentBuilds (2) total');
    assert.equal(createCalls, 2, 'Concurrent drains must dispatch exactly 2 conversations (zero duplicates)');

    const afterR3 = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(afterR3.budget.runningBuilds, 2);
    assert.equal(afterR3.budget.buildsUsed, 2);
    assert.equal(afterR3.counts.queued, 2);

    // Ensure no duplicate worktree directories were created (e.g. spec-race-item-5-2)
    const wtDir = path.join(repo, '.worktrees');
    const wtEntries = fs.existsSync(wtDir) ? fs.readdirSync(wtDir) : [];
    assert.equal(
      wtEntries.some((name) => /^spec-race-item-\d+-\d+$/.test(name)),
      false,
      `Expected zero duplicate worktrees, found: ${wtEntries.join(', ')}`,
    );
  } finally {
    await srv.close();
    await new Promise((r) => lsServer.close(r));
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('manual backlog ideas, CLI status/add, UI form, and worktree briefs carry whats-new technicalNotes end-to-end', async () => {
  const paths = makeTempPaths();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-notes-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'README.md'), '# Notes Repo\n');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  const srv = createSpeculativeServer({
    port: 0,
    statePath: paths.statePath,
    userConfigPath: paths.userConfigPath,
    env: { GEMINI_NO_KEYRING: '1' },
    ambient: false,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    'x-speculative-csrf': srv.csrfToken,
  };

  try {
    // 1. UI HTML exposes technicalNotes input on manual add form and labeled breakdown
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.match(html, /id="backlog-item-notes"/);
    assert.match(html, /name="technicalNotes"/);
    assert.match(html, /Technical notes \(what's new\)/);

    // 2. Register repo and add manual backlog item with technicalNotes via HTTP API
    const regRes = await fetch(`${baseUrl}/api/projects/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoPath: repo }),
    }).then((r) => r.json());
    assert.equal(regRes.ok, true);

    const httpAdd = await fetch(`${baseUrl}/api/projects/items`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoPath: repo,
        title: 'Add webhook dead-letter replay endpoint',
        technicalNotes: "What's new: persist failed webhook payloads and add POST /api/webhooks/replay.",
        priority: 1,
      }),
    }).then((r) => r.json());
    assert.equal(httpAdd.ok, true);
    assert.match(httpAdd.item.technicalNotes, /POST \/api\/webhooks\/replay/);

    // 3. CLI backlog add --notes & backlog list preserve and display technicalNotes
    const cliEnv = {
      GEMINI_API_KEY: 'test-notes-key',
      SPECULATIVE_DEV_STATE_PATH: paths.statePath,
      SPECULATIVE_DEV_CONFIG_PATH: paths.userConfigPath,
    };
    let cliOut = '';
    const addCode = await runCli(
      [
        'backlog',
        'add',
        path.basename(repo),
        'Add queue backpressure telemetry gauge',
        '--notes',
        "What's new: expose waiting queue depth gauge in /api/state (not tracked today).",
      ],
      {
        env: cliEnv,
        notify: false,
        stdout: (s) => {
          cliOut += s;
        },
        stderr: () => {},
      },
    );
    assert.equal(addCode, 0);
    assert.match(cliOut, /Added backlog item/);

    let listOut = '';
    const listCode = await runCli(['backlog', 'list', path.basename(repo)], {
      env: cliEnv,
      notify: false,
      stdout: (s) => {
        listOut += s;
      },
      stderr: () => {},
    });
    assert.equal(listCode, 0);
    assert.match(listOut, /What's new: expose waiting queue depth gauge/);
    assert.equal(
      /What's new:\s*What's new:/i.test(listOut),
      false,
      'CLI backlog list must never double-prefix "What\'s new:"',
    );

    // 4. Legacy non-buildable building/proposed cards are flagged & sanitized; proposed ones sweep to stale on scan
    const st = readState(paths.statePath);
    st.proposals.push(
      {
        id: 'spec_notes001',
        slug: 'webhook-replay',
        fingerprint: 'fp_notes_001',
        title: 'Add webhook dead-letter replay endpoint',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        impactSummary: 'Lets operators replay failed webhooks without manual database edits.',
        technicalNotes: "What's new: persist failed deliveries and expose POST /api/webhooks/replay (current worker drops them).",
        evidence: 'Roadmap item',
      },
      {
        id: 'spec_legacy_bld',
        slug: 'open-speculative-inbox',
        fingerprint: 'fp_legacy_bld',
        title: 'Open Speculative Inbox',
        sourceKind: 'assistant_next_step',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'building',
        files: ['.ast-graph/last/outline.txt', 'README.md'],
        technicalNotes: 'Harvested from session 114e2d3a touching .ast-graph/last/outline.txt, README.md.',
        evidence: 'Open next step from session 114e2d3a: "Open Speculative Inbox"',
      },
      {
        id: 'spec_legacy_prop',
        slug: 'open-speculative-inbox-prop',
        fingerprint: 'fp_legacy_prop',
        title: 'Open Speculative Inbox',
        sourceKind: 'assistant_next_step',
        branchContext: 'main',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        files: ['.ast-graph/last/outline.txt'],
        technicalNotes: 'Harvested from session 114e2d3a touching .ast-graph/last/outline.txt.',
      },
      {
        id: 'spec_backlog_deploy',
        slug: 'deploy-script-staging',
        fingerprint: 'fp_backlog_deploy',
        title: 'Deploy script for staging worker (Terraform module + Cloud Run service)',
        sourceKind: 'backlog',
        branchContext: 'main',
        repoPath: repo,
        repoName: path.basename(repo),
        status: 'proposed',
        technicalNotes: 'Add infra/staging.tf and scripts/deploy-staging.sh.',
      },
    );
    writeState(st, paths.statePath);

    const preScanState = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    const legacyBldView = preScanState.activeProposals.find((p) => p.id === 'spec_legacy_bld');
    assert.ok(legacyBldView);
    assert.equal(legacyBldView.nonBuildable, true);
    assert.equal(legacyBldView.technicalNotesQuality, 'legacy');
    assert.deepEqual(legacyBldView.files, ['README.md']);
    assert.equal(legacyBldView.technicalNotes.includes('.ast-graph'), false);

    // Deterministic scan sweep marks saved harvested `proposed` UI link stale, never sweeps backlog items
    const scanRes = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspaceRoot: repo }),
    }).then((r) => r.json());
    assert.equal(scanRes.ok, true);
    assert.ok(
      scanRes.view.staleProposals.some((p) => p.id === 'spec_legacy_prop'),
      'Saved proposed non-buildable UI link must deterministically move to stale on scan',
    );
    assert.equal(
      scanRes.view.activeProposals.some((p) => p.id === 'spec_legacy_prop'),
      false,
    );
    assert.ok(
      scanRes.view.activeProposals.some((p) => p.id === 'spec_backlog_deploy'),
      'Backlog proposal titled "Deploy script..." must NEVER be swept to stale',
    );

    // Restoring a swept item must be respected for the 24h restore grace period even when branchContext is set
    const restoreRes = await fetch(`${baseUrl}/api/proposals/spec_legacy_prop/restore`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(restoreRes.ok, true);
    const rescanAfterRestore = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspaceRoot: repo }),
    }).then((r) => r.json());
    assert.equal(rescanAfterRestore.ok, true);
    assert.ok(
      rescanAfterRestore.view.activeProposals.some((p) => p.id === 'spec_legacy_prop'),
      'Restored proposal must stay active inside its 24h restore grace window on subsequent scans',
    );

    let statusOut = '';
    const stCode = await runCli(['status'], {
      env: cliEnv,
      notify: false,
      stdout: (s) => {
        statusOut += s;
      },
      stderr: () => {},
    });
    assert.equal(stCode, 0);
    assert.match(statusOut, /Notes: What's new: persist failed deliveries/);
    assert.match(statusOut, /Legacy notes: Harvested from session 114e2d3a/);
    assert.match(statusOut, /Warning: Non-buildable UI link/);

    const buildRes = await fetch(`${baseUrl}/api/proposals/spec_notes001/build`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(buildRes.ok, true);
    const briefPath = path.join(buildRes.proposal.build.worktreePath, '.speculative-brief.md');
    const briefText = fs.readFileSync(briefPath, 'utf8');
    assert.match(briefText, /## What's New & Technical Notes/);
    assert.match(briefText, /Technical notes \(what's new\): What's new: persist failed deliveries/);
  } finally {
    await srv.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('server /api/state, CLI status, and UI HTML expose proposedAt timestamps and single/multi-session/code-only provenance', async () => {
  const paths = makeTempPaths();
  try {
    const fullA = 'e7f8d6e1-1111-4222-8333-444444444444';
    const fullB = '563990a9-5555-4666-8777-888888888888';
    const st = readState(paths.statePath);
    st.sessions.push(
      {
        conversationId: fullA,
        workspaceRoot: '/tmp/demo-repo',
        label: 'Investigate queue race conditions',
        lastUserInput: 'Investigate queue race conditions',
        observedAt: '2026-12-11T14:00:00.000Z',
      },
      {
        conversationId: fullB,
        workspaceRoot: '/tmp/demo-repo',
        label: 'Audit build slot starvation',
        lastUserInput: 'Audit build slot starvation',
        observedAt: '2026-12-11T15:00:00.000Z',
      },
    );
    st.proposals.push(
      {
        id: 'spec_prov_one',
        fingerprint: 'fp_prov_one_01',
        title: 'Add single-session correlation proposal',
        status: 'proposed',
        sourceKind: 'assistant_next_step',
        conversationId: 'e7f8d6e1',
        repoPath: '/tmp/demo-repo',
        repoName: 'demo-repo',
        technicalNotes: "What's new: wire correlation ID through queue events in scripts/runner.mjs.",
        createdAt: '2026-12-11T14:15:00.000Z',
        updatedAt: '2026-12-11T14:15:00.000Z',
        decision: { pAdopt: 0.74, reviewTax: 0.8, lane: 'propose_only' },
        decisionStatus: 'scored',
        gate: { action: 'propose', effectivePAdopt: 0.74 },
      },
      {
        id: 'spec_prov_two',
        fingerprint: 'fp_prov_two_02',
        title: 'Unify multi-session queue mutexes',
        status: 'proposed',
        sourceKind: 'cross_session_synthesis',
        angle: 'cross_session_pattern',
        linkedSessionIds: ['e7f8d6e1', '563990a9'],
        repoPath: '/tmp/demo-repo',
        repoName: 'demo-repo',
        technicalNotes: "What's new: combine state and queue mutex guards across scripts/runner.mjs.",
        proposedAt: '2026-12-11T15:20:00.000Z',
        createdAt: '2026-12-11T15:20:00.000Z',
        updatedAt: '2026-12-11T15:25:00.000Z',
        decision: { pAdopt: 0.81, reviewTax: 1.0, lane: 'propose_only' },
        decisionStatus: 'scored',
        gate: { action: 'propose', effectivePAdopt: 0.81 },
      },
      {
        id: 'spec_prov_code',
        fingerprint: 'fp_prov_code_03',
        title: 'Resolve AST high fan-in hub without tests',
        status: 'proposed',
        sourceKind: 'creative_synthesis',
        angle: 'structural_health',
        repoPath: '/tmp/demo-repo',
        repoName: 'demo-repo',
        technicalNotes: "What's new: add edge-case tests for buildViewPayload in test/ledger-runner.test.mjs.",
        proposedAt: '2026-12-10T20:00:00.000Z',
        createdAt: '2026-12-10T20:00:00.000Z',
        updatedAt: '2026-12-10T20:00:00.000Z',
        decision: { pAdopt: 0.68, reviewTax: 0.7, lane: 'propose_only' },
        decisionStatus: 'scored',
        gate: { action: 'propose', effectivePAdopt: 0.68 },
      },
      {
        id: 'spec_prov_stale',
        fingerprint: 'fp_prov_stale_04',
        title: 'Old stale roadmap idea',
        status: 'stale',
        sourceKind: 'backlog',
        angle: 'roadmap_unblocked',
        sourceDoc: 'ROADMAP.md',
        repoPath: '/tmp/demo-repo',
        repoName: 'demo-repo',
        staleReason: 'Superseded by newer design.',
        staleAt: '2026-12-11T16:00:00.000Z',
        createdAt: '2026-12-09T10:00:00.000Z',
        updatedAt: '2026-12-11T16:00:00.000Z',
      },
    );
    writeState(st, paths.statePath);

    const srv = createSpeculativeServer({
      port: 0,
      statePath: paths.statePath,
      userConfigPath: paths.userConfigPath,
      env: { GEMINI_API_KEY: 'test-key', GEMINI_NO_KEYRING: '1' },
      ambient: false,
    });
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    try {
      const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
      const view = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      const pOne = view.activeProposals.find((p) => p.id === 'spec_prov_one');
      const pTwo = view.activeProposals.find((p) => p.id === 'spec_prov_two');
      const pCode = view.activeProposals.find((p) => p.id === 'spec_prov_code');
      const pStale = view.staleProposals.find((p) => p.id === 'spec_prov_stale');

      assert.equal(pOne.proposedAt, '2026-12-11T14:15:00.000Z');
      assert.equal(pOne.provenance.kind, 'session');
      assert.equal(pOne.provenance.sessions[0].id, fullA);
      assert.equal(pOne.provenance.sessions[0].hasFullId, true);

      assert.equal(pTwo.proposedAt, '2026-12-11T15:20:00.000Z');
      assert.equal(pTwo.provenance.kind, 'multi_session');
      assert.deepEqual(
        pTwo.provenance.sessions.map((s) => s.id),
        [fullA, fullB],
      );

      assert.equal(pCode.proposedAt, '2026-12-10T20:00:00.000Z');
      assert.equal(pCode.provenance.kind, 'code');
      assert.equal(pCode.provenance.label, 'Code only · AST structural analysis');

      assert.equal(pStale.proposedAt, '2026-12-09T10:00:00.000Z');
      assert.equal(pStale.provenance.kind, 'code');
      assert.equal(pStale.provenance.label, 'Code only · Roadmap (ROADMAP.md)');

      const html = await fetch(`${baseUrl}/`).then((r) => r.text());
      assert.match(html, /function buildCardProvenanceRow\(/);
      assert.match(html, /function buildTimeEl\(/);
      assert.match(html, /SAFE_UI_CONVERSATION_ID_RE/);
      assert.match(html, /conversation:\/\//);
      assert.match(html, /Code only \(no spawning session\)/);
      assert.match(html, /Spawned by \$\{prov\.sessions\.length\} sessions:/);
    } finally {
      await srv.close();
    }

    let statusOut = '';
    const cliEnv = {
      ...process.env,
      GEMINI_API_KEY: 'test-key',
      SPECULATIVE_DEV_STATE_PATH: paths.statePath,
      SPECULATIVE_DEV_CONFIG_PATH: paths.userConfigPath,
    };
    const code = await runCli(['status'], {
      env: cliEnv,
      notify: false,
      stdout: (s) => {
        statusOut += s;
      },
      stderr: () => {},
    });
    assert.equal(code, 0);
    assert.match(statusOut, /Proposed: 2026-12-11T14:15:00\.000Z \| Origin: Session e7f8d6e1 \("Investigate queue race conditions"\)/);
    assert.match(statusOut, /Proposed: 2026-12-11T15:20:00\.000Z \| Origin: 2 sessions \(e7f8d6e1, 563990a9\)/);
    assert.match(statusOut, /Proposed: 2026-12-10T20:00:00\.000Z \| Origin: Code only · AST structural analysis/);
    assert.match(statusOut, /Proposed: 2026-12-09T10:00:00\.000Z \| Origin: Code only · Roadmap \(ROADMAP\.md\)/);
  } finally {
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('CLI status --branch filters proposals by branchContext and groups multi-branch output', async () => {
  const paths = makeTempPaths();
  try {
    const st = readState(paths.statePath);
    st.proposals.push(
      { id: 'spec_br_main1', fingerprint: 'fp-m1', title: 'Main guard', repoName: 'turflight', branchContext: 'main', status: 'proposed', decision: { pAdopt: 0.8, lane: 'propose_only', reviewTax: 0.8 }, gate: { action: 'propose', effectivePAdopt: 0.8, expectedValue: 0.6 } },
      { id: 'spec_br_feat1', fingerprint: 'fp-f1', title: 'Swarm cache fix', repoName: 'turflight', branchContext: 'feat/swarm-a', status: 'proposed', decision: { pAdopt: 0.85, lane: 'propose_only', reviewTax: 1.0 }, gate: { action: 'propose', effectivePAdopt: 0.85, expectedValue: 0.7 } },
      { id: 'spec_br_stale', fingerprint: 'fp-fs', title: 'Old swarm idea', repoName: 'turflight', branchContext: 'feat/swarm-a', status: 'stale', staleReason: 'Updated' },
    );
    writeState(st, paths.statePath);

    let groupedTxt = '';
    assert.equal(await runCli(['status', '--state', paths.statePath, '--config', paths.userConfigPath], { stdout: (s) => { groupedTxt += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false }), 0);
    assert.match(groupedTxt, /\[main\] \(1\)/);
    assert.match(groupedTxt, /\[feat\/swarm-a\] \(1\)/);

    let jsonOut = '';
    assert.equal(await runCli(['status', '--branch', 'feat/swarm-a', '--json', '--state', paths.statePath, '--config', paths.userConfigPath], { stdout: (s) => { jsonOut += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false }), 0);
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.branchFilter, 'feat/swarm-a');
    assert.deepEqual(parsed.activeProposals.map((p) => p.id), ['spec_br_feat1']);
    assert.deepEqual(parsed.staleProposals.map((p) => p.id), ['spec_br_stale']);
    assert.equal(parsed.counts.proposed, 1);

    let txtOut = '';
    assert.equal(await runCli(['status', '--branch=missing-branch', '--state', paths.statePath, '--config', paths.userConfigPath], { stdout: (s) => { txtOut += s; }, stderr: () => {}, env: { GEMINI_NO_KEYRING: '1' }, notify: false }), 0);
    assert.match(txtOut, /No active proposals for branch "missing-branch"/);

    let errTxt = '';
    assert.equal(await runCli(['status', '--branch', '--state', paths.statePath, '--config', paths.userConfigPath], { stdout: () => {}, stderr: (s) => { errTxt += s; }, env: { GEMINI_NO_KEYRING: '1' }, notify: false }), 1);
    assert.match(errTxt, /Missing value for --branch/);
  } finally {
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('Sidecar UI auto-reload: uiHash injection, anti-cache headers, live disk-watch SSE & ETag invalidation, restart detection, and HTML contract', async () => {
  const paths = makeTempPaths();
  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ui-hot-reload-'));
  const tempUiPath = path.join(uiDir, 'index.html');
  const originalUi = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  fs.writeFileSync(tempUiPath, originalUi, 'utf8');

  const sidecarToken = 'sidecar-ui-reload-token-77aa88bb';
  let srv = createSpeculativeServer({
    ...paths,
    uiIndexPath: tempUiPath,
    port: 0,
    env: {
      GEMINI_NO_KEYRING: '1',
      ANTIGRAVITY_SIDECAR_UI_TOKEN: sidecarToken,
    },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const port = srv.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. GET / injects data-ui-hash matching /api/state ambient.uiHash + anti-cache headers
    const stateResp1 = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateResp1.status, 200);
    assert.equal(stateResp1.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
    const etag1 = stateResp1.headers.get('etag');
    const cleanEtag1 = String(etag1 || '').replace(/^W\//, '').replace(/^"|"$/g, '');
    const state1 = await stateResp1.json();
    const hash1 = state1.ambient?.uiHash;
    const boot1 = state1.ambient?.serverBootId;
    assert.match(String(hash1 || ''), /^[a-f0-9]{12}$/);
    assert.match(String(boot1 || ''), /^[a-f0-9]{12}$/);

    // Verify 304 & ?etag unchanged before any edit
    const notMod = await fetch(`${baseUrl}/api/state`, { headers: { 'If-None-Match': etag1 } });
    assert.equal(notMod.status, 304);
    const unchangedPoll = await fetch(`${baseUrl}/api/state?etag=${encodeURIComponent(cleanEtag1)}`).then((r) => r.json());
    assert.equal(unchangedPoll.unchanged, true);

    for (const route of ['/', '/index.html', '/settings', '/how-it-works']) {
      const resp = await fetch(`${baseUrl}${route}`);
      assert.equal(resp.status, 200, `GET ${route} should succeed`);
      assert.equal(resp.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
      assert.equal(resp.headers.get('pragma'), 'no-cache');
      const body = await resp.text();
      assert.match(body, new RegExp(`<html\\s+data-ui-hash="${hash1}"\\s+data-server-boot="${boot1}"`));
      assert.equal((body.match(/data-ui-hash="/g) || []).length, 1);
    }

    // Query params ?ui=<hash>&token=<tok> work over proxied non-loopback hosts
    const proxiedRes = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/?token=${encodeURIComponent(sidecarToken)}&ui=${encodeURIComponent(hash1)}`,
          method: 'GET',
          headers: { Host: 'remote-gateway.internal:8443' },
        },
        (res) => {
          let data = '';
          res.on('data', (c) => { data += c.toString('utf8'); });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(proxiedRes.status, 200);
    assert.match(proxiedRes.body, new RegExp(`data-ui-hash="${hash1}"`));

    // Verify HTML client contract for auto-reload, loop prevention, generic dirty-form deferral, CSRF refresh, and cache busting
    const uiBody = proxiedRes.body;
    assert.match(uiBody, /document\.documentElement\.dataset\.uiHash/);
    assert.match(uiBody, /pendingUiReloadHash/);
    assert.match(uiBody, /hasUnsavedFormEdits/);
    assert.match(uiBody, /discardFeedbackDrafts\.values\(\)/);
    assert.match(uiBody, /maybeAutoReloadForUiHash/);
    assert.match(uiBody, /refreshCsrfToken/);
    assert.match(uiBody, /id="ui-update-banner"/);
    assert.match(uiBody, /id="btn-reload-ui-now"/);
    assert.match(uiBody, /speculative_reloaded_ui_hash/);
    assert.match(uiBody, /speculative_reloaded_from_sig/);
    assert.match(uiBody, /alreadyAttemptedUrl/);
    assert.match(uiBody, /UI update ready — save your changes to reload/);
    assert.match(uiBody, /Updated UI is available — reopen or reload the pane to apply\./);
    assert.match(uiBody, /Sidecar restarted and refreshed its session/);
    assert.match(uiBody, /nextUrl\.searchParams\.set\('ui',\s*reloadToken\)/);
    assert.match(uiBody, /window\.location\.replace\(nextUrl\.toString\(\)\)/);
    assert.match(uiBody, /stopPolling\(\)/);

    // 2. Editing temp ui/index.html broadcasts a new ambient.uiHash over SSE and invalidates ETag (no stale 304)
    const sseFrames = [];
    const sseUpdatePromise = new Promise((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/events`, (res) => {
        assert.equal(res.statusCode, 200);
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop();
          for (const frame of parts) {
            if (!frame.startsWith('data: ')) continue;
            const parsed = JSON.parse(frame.slice(6));
            sseFrames.push(parsed);
            if (parsed.ambient?.uiHash && parsed.ambient.uiHash !== hash1) {
              req.destroy();
              resolve(parsed);
              return;
            }
          }
        });
      });
      req.on('error', (err) => {
        if (sseFrames.some((f) => f.ambient?.uiHash && f.ambient.uiHash !== hash1)) resolve(sseFrames[sseFrames.length - 1]);
        else reject(err);
      });
      setTimeout(() => {
        req.destroy();
        resolve(null);
      }, 3000);
    });

    await new Promise((r) => setTimeout(r, 80));
    const editedUiV2 = `${originalUi}\n<!-- ui-hot-reload-v2 -->\n`;
    fs.writeFileSync(tempUiPath, editedUiV2, 'utf8');

    const updatedSse = await sseUpdatePromise;
    assert.ok(updatedSse, 'Expected SSE frame after editing temp ui/index.html');
    const hash2 = updatedSse.ambient?.uiHash;
    assert.match(String(hash2 || ''), /^[a-f0-9]{12}$/);
    assert.notEqual(hash2, hash1);

    // Old If-None-Match ETag MUST NOT return stale 304 after uiHash change
    const stateAfterEdit = await fetch(`${baseUrl}/api/state`, { headers: { 'If-None-Match': etag1 } });
    assert.equal(stateAfterEdit.status, 200);
    const etag2 = stateAfterEdit.headers.get('etag');
    assert.notEqual(etag2, etag1);
    const state2 = await stateAfterEdit.json();
    assert.equal(state2.ambient?.uiHash, hash2);

    // Old ?etag= poll MUST return full view instead of { unchanged: true }
    const pollAfterEdit = await fetch(`${baseUrl}/api/state?etag=${encodeURIComponent(cleanEtag1)}`).then((r) => r.json());
    assert.notEqual(pollAfterEdit.unchanged, true);
    assert.equal(pollAfterEdit.ambient?.uiHash, hash2);

    // GET / now serves the updated HTML with the new data-ui-hash
    const htmlV2 = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.match(htmlV2, new RegExp(`data-ui-hash="${hash2}"`));
    assert.match(htmlV2, /<!-- ui-hot-reload-v2 -->/);

    // 3. Restarting server with modified HTML produces a new uiHash & serverBootId on reconnect
    await srv.close();
    const editedUiV3 = `${originalUi}\n<!-- ui-hot-reload-v3-after-restart -->\n`;
    fs.writeFileSync(tempUiPath, editedUiV3, 'utf8');

    srv = createSpeculativeServer({
      ...paths,
      uiIndexPath: tempUiPath,
      port: 0,
      env: { GEMINI_NO_KEYRING: '1' },
    });
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    const restartedUrl = `http://127.0.0.1:${srv.server.address().port}`;

    const restartedStateResp = await fetch(`${restartedUrl}/api/state`, {
      headers: { 'If-None-Match': etag2 },
    });
    assert.equal(restartedStateResp.status, 200);
    const restartedState = await restartedStateResp.json();
    const hash3 = restartedState.ambient?.uiHash;
    const boot2 = restartedState.ambient?.serverBootId;
    assert.match(String(hash3 || ''), /^[a-f0-9]{12}$/);
    assert.notEqual(hash3, hash2);
    assert.notEqual(boot2, boot1);

    const htmlV3 = await fetch(`${restartedUrl}/`).then((r) => r.text());
    assert.match(htmlV3, new RegExp(`data-ui-hash="${hash3}"`));
    assert.match(htmlV3, new RegExp(`data-server-boot="${boot2}"`));
    assert.match(htmlV3, /<!-- ui-hot-reload-v3-after-restart -->/);

    // 4. Restarting server with UNCHANGED HTML still rotates serverBootId and invalidates ETag so stale CSRF reloads,
    //    and fetching fresh GET / provides the updated CSRF meta token so saving dirty forms succeeds before reload
    const etag3 = restartedStateResp.headers.get('etag');
    const oldCsrfToken = srv.csrfToken;
    await srv.close();
    srv = createSpeculativeServer({
      ...paths,
      uiIndexPath: tempUiPath,
      port: 0,
      env: { GEMINI_NO_KEYRING: '1' },
    });
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    const restartedSameHtmlUrl = `http://127.0.0.1:${srv.server.address().port}`;
    const sameHtmlStateResp = await fetch(`${restartedSameHtmlUrl}/api/state`, {
      headers: { 'If-None-Match': etag3 },
    });
    assert.equal(sameHtmlStateResp.status, 200);
    const sameHtmlState = await sameHtmlStateResp.json();
    assert.equal(sameHtmlState.ambient?.uiHash, hash3);
    assert.notEqual(sameHtmlState.ambient?.serverBootId, boot2);

    // Old CSRF fails 403, refreshing from GET / yields new CSRF and retry POST /api/preferences succeeds 200
    const stalePost = await fetch(`${restartedSameHtmlUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': oldCsrfToken },
      body: JSON.stringify({ configured: true, customGuidance: 'Keep edits across restart' }),
    });
    assert.equal(stalePost.status, 403);

    const refreshedHtml = await fetch(`${restartedSameHtmlUrl}/`).then((r) => r.text());
    const csrfMatch = refreshedHtml.match(/<meta\s+name="speculative-csrf"\s+content="([^"<>]+)"/i);
    assert.ok(csrfMatch && csrfMatch[1] && csrfMatch[1] !== oldCsrfToken);
    const retriedPost = await fetch(`${restartedSameHtmlUrl}/api/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfMatch[1] },
      body: JSON.stringify({ configured: true, customGuidance: 'Keep edits across restart' }),
    });
    assert.equal(retriedPost.status, 200);
    const retriedJson = await retriedPost.json();
    assert.equal(retriedJson.preferences?.customGuidance, 'Keep edits across restart');
    assert.equal(retriedJson.view?.ambient?.serverBootId, srv.serverBootId);
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});

test('PreInvocation and Stop hooks skip Keychain reads during cooldown and debounce in-flight spawns', async () => {
  const paths = makeTempPaths();
  try {
    const t0 = new Date('2026-12-14T20:00:00.000Z');
    const st = readState(paths.statePath, t0);
    st.lastScanAt = t0.toISOString();
    st.lastScanByWorkspace = { '/tmp': t0.toISOString() };
    st.lastValidityCheckAt = new Date(t0.getTime() - 20 * 60_000).toISOString();
    st.proposals.push({
      id: 'spec_kc_cool_1',
      fingerprint: 'fp_kc_cool_1',
      title: 'Verify cooldown skips keychain',
      status: 'proposed',
      repoName: 'tmp',
      repoPath: '/tmp',
    });
    writeState(st, paths.statePath);

    let keychainCalls = 0;
    const spawned = [];

    // 1. Within 15m scanCooldownMinutes: zero Keychain lookups across rapid PreInvocation & Stop calls
    for (let i = 1; i <= 5; i += 1) {
      const res = await handleHookEvent(
        i % 2 === 1 ? 'pre-invocation' : 'stop',
        JSON.stringify({
          conversationId: 'conv-kc-cool',
          workspacePaths: ['/tmp'],
          lastUserInput: 'Keep working',
        }),
        {
          ...paths,
          notify: false,
          now: new Date(t0.getTime() + i * 3_000),
          env: {},
          inflightDebounceMs: 90_000,
          readKeychainImpl: () => {
            keychainCalls += 1;
            return 'AIzaSyTestCooldownSecretKey123456';
          },
          spawnFn: (...args) => {
            spawned.push(args);
            return { on() {}, unref() {} };
          },
        },
      );
      assert.equal(res.spawnedScan, false);
      // Validity check spawns once on i=1, then is suppressed by inflightDebounceMs on i=2..5
      assert.equal(res.spawnedValidityCheck, i === 1);
    }
    assert.equal(keychainCalls, 0, 'Must never fork Keychain reads while inside scanCooldownMinutes');
    assert.equal(spawned.length, 1, 'In-flight debounce must prevent duplicate validity-check spawns');

    // 2. Once 16m elapsed: reads Keychain once, spawns scan once, and debounces concurrent turns during the 90s run window
    const tDue = new Date(t0.getTime() + 16 * 60_000);
    const due1 = await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-kc-cool',
        workspacePaths: ['/tmp'],
        lastUserInput: 'Next milestone',
      }),
      {
        ...paths,
        notify: false,
        now: tDue,
        env: {},
        inflightDebounceMs: 90_000,
        readKeychainImpl: () => {
          keychainCalls += 1;
          return 'AIzaSyTestCooldownSecretKey123456';
        },
        spawnFn: (...args) => {
          spawned.push(args);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(due1.spawnedScan, true);
    assert.equal(keychainCalls, 1);

    const due2 = await handleHookEvent(
      'pre-invocation',
      JSON.stringify({
        conversationId: 'conv-kc-cool-2',
        workspacePaths: ['/tmp'],
        lastUserInput: 'Concurrent session turn 5s later',
      }),
      {
        ...paths,
        notify: false,
        now: new Date(tDue.getTime() + 5_000),
        env: {},
        inflightDebounceMs: 90_000,
        readKeychainImpl: () => {
          keychainCalls += 1;
          return 'AIzaSyTestCooldownSecretKey123456';
        },
        spawnFn: (...args) => {
          spawned.push(args);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(due2.spawnedScan, false);
    assert.equal(keychainCalls, 1, 'In-flight scan debounce must skip Keychain reads on concurrent sessions');

    // 3. Keyless / timed-out Keychain (empty return) still stamps 90s backoff so subsequent turns do not hammer Keychain
    const keylessPaths = makeTempPaths();
    try {
      let keylessLookups = 0;
      for (let i = 0; i < 6; i += 1) {
        const res = await handleHookEvent(
          i % 2 === 0 ? 'pre-invocation' : 'stop',
          JSON.stringify({
            conversationId: 'conv-keyless',
            workspacePaths: ['/tmp'],
            lastUserInput: `turn ${i}`,
          }),
          {
            ...keylessPaths,
            notify: false,
            now: new Date(t0.getTime() + i * 2_000),
            env: {},
            inflightDebounceMs: 90_000,
            readKeychainImpl: () => {
              keylessLookups += 1;
              return '';
            },
            spawnFn: () => ({ on() {}, unref() {} }),
          },
        );
        assert.equal(res.spawnedScan, false);
      }
      assert.equal(keylessLookups, 1, 'Unconfigured/timed-out Keychain must be queried at most once per 90s debounce window');
    } finally {
      fs.rmSync(keylessPaths.dir, { recursive: true, force: true });
    }

    // 4. Multi-process race: 6 simultaneous hook subprocesses claim the atomic slot once (1 Keychain lookup total)
    const racePaths = makeTempPaths();
    try {
      const binDir = path.join(racePaths.dir, 'bin');
      const kcLog = path.join(racePaths.dir, 'kc.log');
      fs.mkdirSync(binDir, { recursive: true });
      const fakeSec = path.join(binDir, 'security');
      fs.writeFileSync(
        fakeSec,
        `#!/bin/sh\necho "$$" >> "${kcLog}"\nsleep 0.15\necho ""\nexit 44\n`,
        { mode: 0o755 },
      );
      const childEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || '/usr/bin:/bin'}`,
        SPECULATIVE_DEV_PORT: '59996',
        SPECULATIVE_DEV_STATE_PATH: racePaths.statePath,
        SPECULATIVE_DEV_CONFIG_PATH: racePaths.userConfigPath,
      };
      delete childEnv.AGY_HEADLESS;
      delete childEnv.ANTIGRAVITY_HEADLESS;
      delete childEnv.SPECULATIVE_DEV_HEADLESS;
      delete childEnv.SPECULATIVE_DEV_DISABLE;
      delete childEnv.GEMINI_API_KEY;
      delete childEnv.GOOGLE_API_KEY;
      delete childEnv.SPECULATIVE_DEV_API_KEY;

      const { spawn: spawnProc } = await import('node:child_process');
      await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          new Promise((resolve, reject) => {
            const p = spawnProc(process.execPath, [HOOK_SCRIPT, 'pre-invocation'], {
              env: childEnv,
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            p.on('error', reject);
            p.on('close', (code) => resolve(code));
            p.stdin.end(
              JSON.stringify({
                conversationId: `conv-race-${idx}`,
                workspacePaths: ['/tmp'],
                lastUserInput: `parallel ${idx}`,
              }),
            );
          }),
        ),
      );
      const lines = fs.existsSync(kcLog)
        ? fs.readFileSync(kcLog, 'utf8').trim().split('\n').filter(Boolean)
        : [];
      assert.equal(lines.length, 1, `Expected exactly 1 Keychain lookup across 6 parallel hooks, got ${lines.length}`);
    } finally {
      fs.rmSync(racePaths.dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('Ambient daemon removes force:true mid-scan cooldown bypass for both active_conversation and stop_hook', async () => {
  const paths = makeTempPaths();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-burst-brain-'));
  const writeTx = (convId, text) => {
    const txPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txPath), { recursive: true });
    fs.writeFileSync(
      txPath,
      JSON.stringify({ type: 'USER_INPUT', content: text, created_at: new Date().toISOString() }) + '\n',
    );
  };
  writeTx('conv-act-1', 'Next we should add retry backoff to sync.');

  let gateResolve = null;
  let enteredFirst = null;
  const firstEnteredPromise = new Promise((r) => { enteredFirst = r; });
  let decisionCalls = 0;
  const slowDecisions = async () => {
    decisionCalls += 1;
    if (decisionCalls === 1) {
      enteredFirst();
      await new Promise((r) => { gateResolve = r; });
    }
    const payload = {
      model: 'gemini-decision-2',
      answers: {
        worth_speculating: { type: 'noul', noul: 0.85, confidence: 0.85 },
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
    ambientPollIntervalMs: 60_000,
    ambientStartupDelayMs: 60_000,
    ambientSettleMs: 0,
    env: { GEMINI_API_KEY: 'burst-test-key' },
    fetchImpl: slowDecisions,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 1. Trigger active_conversation scan #1 and hold mid-flight (default 15m cooldown)
    assert.equal(srv.triggerAmbientScan({ reason: 'active_conversation', conversationId: 'conv-act-1' }), true);
    await firstEnteredPromise;

    // 2. Parallel active_conversation AND brand-new stop_hook arriving mid-scan MUST NOT bypass 15m cooldown
    for (const [ev, cid] of [
      ['pre-invocation', 'conv-act-2'],
      ['pre-invocation', 'conv-act-3'],
      ['stop', 'conv-stop-mid-1'],
      ['stop', 'conv-stop-mid-2'],
    ]) {
      writeTx(cid, `Next we should add unit tests for ${cid}.`);
      const res = await fetch(`${baseUrl}/api/notify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: ev, conversationId: cid, triggerScan: true }),
      }).then((r) => r.json());
      assert.equal(res.scanScheduled, false, `${ev} (${cid}) must not force a mid-scan cooldown bypass`);
    }

    gateResolve();
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      const st = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (!st.ambient?.scanning) break;
    }
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(decisionCalls, 1, 'Strictly 1 scan should run per 15m cooldown window');
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('Hooks skip spawns when daily budget is exhausted, enforce global active cooldown across repos, and pollBuildsOnce prunes orphaned ready branches past token cap', async () => {
  const paths = makeTempPaths();
  const repoA = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-hook-repoA-'));
  const repoB = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-hook-repoB-'));
  for (const r of [repoA, repoB]) {
    execFileSync('git', ['init', '-b', 'main'], { cwd: r, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: r, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: r, stdio: 'ignore' });
    fs.writeFileSync(path.join(r, 'index.js'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd: r, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: r, stdio: 'ignore' });
  }

  try {
    const t0 = new Date('2026-12-15T15:00:00.000Z');
    const st = readState(paths.statePath, t0);
    st.dailyUsage.tokensUsed = 400_000;
    st.dailyUsage.ideatorTokensUsed = 400_000;
    st.dailyUsage.decisionTokensUsed = 200_000;
    st.lastScanAt = new Date(t0.getTime() - 30 * 60_000).toISOString();
    st.lastValidityCheckAt = new Date(t0.getTime() - 30 * 60_000).toISOString();
    st.proposals.push(
      {
        id: 'spec_old_ttl',
        fingerprint: 'fp_old_ttl',
        title: 'Expired proposal past 48h TTL',
        repoName: 'repoA',
        repoPath: repoA,
        status: 'proposed',
        proposedAt: new Date(t0.getTime() - 50 * 3600_000).toISOString(),
        createdAt: new Date(t0.getTime() - 50 * 3600_000).toISOString(),
        updatedAt: new Date(t0.getTime() - 50 * 3600_000).toISOString(),
      },
      {
        id: 'spec_dead_ready',
        fingerprint: 'fp_dead_ready',
        title: 'Orphaned ready branch whose git ref & worktree were removed',
        repoName: 'repoA',
        repoPath: repoA,
        status: 'ready_branch',
        createdAt: new Date(t0.getTime() - 96 * 3600_000).toISOString(),
        updatedAt: new Date(t0.getTime() - 96 * 3600_000).toISOString(),
        build: {
          repoRoot: repoA,
          branch: 'spec/deleted-orphan-branch',
          worktreePath: path.join(repoA, '.worktrees', 'spec-deleted-orphan-branch'),
        },
      },
    );
    writeState(st, paths.statePath);

    // 1. Exhausted daily token budget blocks both scan & validity spawns AND skips Keychain
    let kcReads = 0;
    const spawned = [];
    for (const ev of ['pre-invocation', 'stop']) {
      const res = await handleHookEvent(
        ev,
        JSON.stringify({ conversationId: `conv-exhausted-${ev}`, workspacePaths: [repoA], lastUserInput: 'keep coding' }),
        {
          ...paths,
          notify: false,
          now: t0,
          env: {},
          inflightDebounceMs: 90_000,
          readKeychainImpl: () => {
            kcReads += 1;
            return 'AIzaSyTestBudgetGuard123456';
          },
          spawnFn: (...a) => {
            spawned.push(a);
            return { on() {}, unref() {} };
          },
        },
      );
      assert.equal(res.spawnedScan, false, `${ev} must not spawn scan when token budget is exhausted`);
      assert.equal(res.spawnedValidityCheck, false, `${ev} must not spawn validity-check when token budget is exhausted`);
    }
    assert.equal(kcReads, 0, 'Budget-exhausted hooks must skip Keychain reads');
    assert.equal(spawned.length, 0);

    // 2. Even with token budget exhausted, sidecar pollBuildsOnce prunes orphaned ready_branch & expires 48h TTL items
    const srv = createSpeculativeServer({
      ...paths,
      port: 0,
      ambient: false,
      buildPoll: false,
      env: { GEMINI_API_KEY: 'poll-hygiene-key' },
    });
    try {
      const pollRes = await srv.pollBuildsOnce({ now: t0 });
      assert.ok(pollRes && pollRes.changed, 'pollBuildsOnce must run hygiene when orphaned ready_branch or expired TTL exists');
      assert.equal(pollRes.prunedReadyCount, 1);
      assert.equal(pollRes.expiredCount, 1);
      const afterPoll = readState(paths.statePath, t0);
      assert.equal(afterPoll.proposals.find((p) => p.id === 'spec_dead_ready').status, 'expired');
      assert.equal(afterPoll.proposals.find((p) => p.id === 'spec_old_ttl').status, 'expired');
    } finally {
      await srv.close();
    }

    // 3. Fresh budget: BOTH active (PreInvocation) and stop hooks in repoB obey global lastScanAt from repoA
    const st2 = readState(paths.statePath, t0);
    st2.dailyUsage.tokensUsed = 0;
    st2.dailyUsage.ideatorTokensUsed = 0;
    st2.dailyUsage.decisionTokensUsed = 0;
    st2.lastScanAt = new Date(t0.getTime() - 2 * 60_000).toISOString();
    st2.lastScanByWorkspace = { [repoA]: new Date(t0.getTime() - 2 * 60_000).toISOString() };
    writeState(st2, paths.statePath);

    for (const ev of ['pre-invocation', 'stop']) {
      const repoBHook = await handleHookEvent(
        ev,
        JSON.stringify({ conversationId: `conv-${ev}-repoB`, workspacePaths: [repoB], lastUserInput: 'work in repoB' }),
        {
          ...paths,
          notify: false,
          now: t0,
          env: {},
          inflightDebounceMs: 90_000,
          readKeychainImpl: () => {
            kcReads += 1;
            return 'AIzaSyTestBudgetGuard123456';
          },
          spawnFn: (...a) => {
            spawned.push(a);
            return { on() {}, unref() {} };
          },
        },
      );
      assert.equal(repoBHook.spawnedScan, false, `${ev} in repoB must respect global lastScanAt cooldown`);
    }
    assert.equal(kcReads, 0);

    // 4. Simultaneous offline Stop hooks across repoA and repoB share global inflight lock (only 1 CLI scan spawns)
    const tPastCooldown = new Date(t0.getTime() + 20 * 60_000);
    const stopA = await handleHookEvent(
      'stop',
      JSON.stringify({ conversationId: 'conv-stop-repoA', workspacePaths: [repoA], lastUserInput: 'done A' }),
      {
        ...paths,
        notify: false,
        now: tPastCooldown,
        env: { GEMINI_API_KEY: 'stop-race-key' },
        inflightDebounceMs: 90_000,
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    const stopB = await handleHookEvent(
      'stop',
      JSON.stringify({ conversationId: 'conv-stop-repoB', workspacePaths: [repoB], lastUserInput: 'done B' }),
      {
        ...paths,
        notify: false,
        now: new Date(tPastCooldown.getTime() + 3_000),
        env: { GEMINI_API_KEY: 'stop-race-key' },
        inflightDebounceMs: 90_000,
        spawnFn: (...a) => {
          spawned.push(a);
          return { on() {}, unref() {} };
        },
      },
    );
    assert.equal(stopA.spawnedScan, true);
    assert.equal(stopB.spawnedScan, false, 'Concurrent stop in repoB 3s later must share global inflight scan debounce');
  } finally {
    fs.rmSync(paths.dir, { recursive: true, force: true });
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
  }
});

test('POST /api/auth/refresh { verify: true } checks Vertex ADC, clears stale invalid_rapt error on recovery, and UI exposes ADC re-auth card', async () => {
  clearKeychainCache();
  clearAdcTokenCache();
  const paths = makeTempPaths();
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({ decisions: { useVertex: true, vertexProject: 'demo-proj', vertexLocation: 'global' } }),
  );
  const st0 = readState(paths.statePath);
  writeState(
    {
      ...st0,
      lastScanStatus: 'error',
      lastScanError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt)',
      proposals: [
        {
          id: 'spec_rapt_pending',
          fingerprint: 'fp_rapt_pending',
          title: 'Pending proposal held on invalid_rapt',
          repoPath: paths.dir,
          repoName: 'demo',
          status: 'proposed',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt)',
        },
      ],
    },
    paths.statePath,
  );

  let adcHealthy = false;
  let scoreApiCalls = 0;
  const secretToken = 'ya29.SuperSecretVertexTokenShouldNotLeak';
  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: {},
    fetchImpl: async () => {
      scoreApiCalls += 1;
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.85, confidence: 0.85 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.6, confidence: 0.8 },
        },
        usage: { total_input_tokens: 95, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    },
    resolveAdcTokenImpl: async () =>
      adcHealthy
        ? { ok: true, accessToken: secretToken, source: 'adc-authorized-user' }
        : {
            ok: false,
            accessToken: '',
            source: 'none',
            needsReauth: true,
            error: 'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.',
          },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 1. UI HTML includes dedicated Vertex ADC re-auth recovery card and scoreOnly scan trigger
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(html.includes('id="adc-reauth-card"'));
    assert.ok(html.includes('gcloud auth application-default login'));
    assert.ok(html.includes('id="btn-check-adc-auth"'));
    assert.ok(html.includes('scoreOnly: true'));

    // 2. Verify while ADC is still expired -> verified=false, needsReauth=true, actionable error saved
    const failRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ verify: true }),
    });
    assert.equal(failRes.status, 200);
    const failBody = await failRes.json();
    assert.equal(failBody.ok, true);
    assert.equal(failBody.verified, false);
    assert.equal(failBody.needsReauth, true);
    assert.equal(failBody.view.decisionsNeedsReauth, true);
    assert.match(failBody.authError, /gcloud auth application-default login/);
    assert.match(failBody.view.lastScanError, /gcloud auth application-default login/);

    // 3. Re-authenticate externally, then POST /api/auth/refresh { verify: true } -> clears error & auth_error proposals, never leaks token
    adcHealthy = true;
    const okRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ verify: true }),
    });
    assert.equal(okRes.status, 200);
    const okText = await okRes.text();
    assert.equal(okText.includes(secretToken), false);
    const okBody = JSON.parse(okText);
    assert.equal(okBody.ok, true);
    assert.equal(okBody.verified, true);
    assert.equal(okBody.authError, '');
    assert.equal(okBody.view.decisionsNeedsReauth, false);
    assert.equal(okBody.view.lastScanError, '');
    assert.equal(okBody.view.lastScanStatus, 'ok');
    assert.equal(okBody.view.activeProposals[0].decisionStatus, 'unscored');

    // 4. POST /api/scan { scoreOnly: true } scores pending proposals without spending AGY ideation tokens
    const scoreOnlyRes = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ scoreOnly: true }),
    });
    assert.equal(scoreOnlyRes.status, 200);
    const scoreOnlyBody = await scoreOnlyRes.json();
    assert.equal(scoreOnlyBody.ok, true);
    assert.equal(scoreOnlyBody.ideatorCount, 0);
    assert.equal(scoreOnlyBody.scoredCount, 1);
    assert.equal(scoreApiCalls, 1);
    assert.equal(scoreOnlyBody.view.budget.ideatorCallsUsed, 0);
    assert.equal(scoreOnlyBody.view.budget.agyTokensUsed, 0);
    assert.equal(scoreOnlyBody.view.activeProposals[0].decisionStatus, 'scored');
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('POST /api/proposals/:id/verify broadcasts live verifyingProposalIds, reconciles 409 VERIFY_IN_PROGRESS with view, and UI exposes sticky & inline progress contract', async () => {
  const paths = makeTempPaths();
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-verify-live-repo-'));
  const git = (args, cwd = repoDir) =>
    execFileSync('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@local',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@local',
      },
      stdio: 'pipe',
    });

  git(['init', '-b', 'main']);
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({
      name: 'verify-live-test',
      version: '1.0.0',
      scripts: { test: 'node -e "setTimeout(() => process.exit(0), 450)"' },
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const n = 1;\n', 'utf8');
  git(['add', 'package.json', 'app.js']);
  git(['commit', '-m', 'init']);

  const st = readState(paths.statePath);
  st.proposals.push({
    id: 'spec_liveverify1',
    slug: 'live-verify-feedback',
    fingerprint: 'fp-liveverify-1',
    title: 'Add helper export',
    status: 'proposed',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    files: ['app.js'],
    testHint: 'npm test',
    decisionStatus: 'scored',
    decision: { pAdopt: 0.85, lane: 'propose_only', reviewTax: 0.4 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  writeState(st, paths.statePath);

  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    ambient: false,
    dispatchConversation: false,
    env: { GEMINI_API_KEY: 'key' },
  });

  const sseFrames = [];
  let sseReq = null;
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    // 1. Launch build so worktree exists
    const buildRes = await fetch(`${baseUrl}/api/proposals/spec_liveverify1/build`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(buildRes.status, 200);
    const buildBody = await buildRes.json();
    assert.equal(buildBody.ok, true);
    assert.ok(buildBody.worktreePath);

    // 1b. Verify before any edits -> empty_diff persists lastVerifyOutcome & verifyReason for reloads
    const emptyVerifyRes = await fetch(`${baseUrl}/api/proposals/spec_liveverify1/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(emptyVerifyRes.status, 200);
    const emptyVerifyBody = await emptyVerifyRes.json();
    assert.equal(emptyVerifyBody.ok, false);
    assert.equal(emptyVerifyBody.outcome, 'empty_diff');
    assert.equal(emptyVerifyBody.proposal?.build?.lastVerifyOutcome, 'empty_diff');
    assert.match(emptyVerifyBody.proposal?.build?.verifyReason || '', /No code changes/i);

    // 2. Write a real edit in the worktree so verification runs the slow npm test script
    fs.writeFileSync(path.join(buildBody.worktreePath, 'app.js'), 'export const n = 1;\nexport const m = 2;\n', 'utf8');

    // 3. Record pre-verify state & ETag and subscribe to SSE
    const beforeStateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(beforeStateRes.status, 200);
    const beforeEtag = (beforeStateRes.headers.get('etag') || '').replace(/"/g, '');
    const beforeState = await beforeStateRes.json();
    assert.deepEqual(beforeState.ambient.verifyingProposalIds, []);

    await new Promise((resolve, reject) => {
      sseReq = http.get(`${baseUrl}/api/events`, (res) => {
        let buf = '';
        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const parts = buf.split('\n\n');
          buf = parts.pop() || '';
          for (const frame of parts) {
            if (frame.startsWith('data: ')) {
              try {
                sseFrames.push(JSON.parse(frame.slice(6)));
              } catch {
                // ignore
              }
            }
          }
          if (sseFrames.length >= 1) resolve();
        });
      });
      sseReq.on('error', reject);
    });

    // 4. Trigger slow POST /verify without awaiting yet
    const verifyPromise = fetch(`${baseUrl}/api/proposals/spec_liveverify1/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({}),
    });

    // Wait until /api/state reflects active verification
    let midState = null;
    let midEtag = '';
    for (let i = 0; i < 30; i += 1) {
      const r = await fetch(`${baseUrl}/api/state`);
      midEtag = (r.headers.get('etag') || '').replace(/"/g, '');
      midState = await r.json();
      if (midState.ambient?.verifyingProposalIds?.includes('spec_liveverify1')) break;
      await new Promise((rWait) => setTimeout(rWait, 25));
    }
    assert.ok(
      midState.ambient?.verifyingProposalIds?.includes('spec_liveverify1'),
      'GET /api/state should expose active verifyingProposalIds while tests run',
    );
    assert.notEqual(midEtag, beforeEtag, 'ETag must invalidate while verification is active');
    assert.ok(
      sseFrames.some((f) => f?.ambient?.verifyingProposalIds?.includes('spec_liveverify1')),
      'SSE should broadcast verifyingProposalIds immediately when verification starts',
    );

    // 5. Concurrent POST /verify returns 409 VERIFY_IN_PROGRESS WITH reconciling view
    const dupRes = await fetch(`${baseUrl}/api/proposals/spec_liveverify1/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({}),
    });
    assert.equal(dupRes.status, 409);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.ok, false);
    assert.equal(dupBody.code, 'VERIFY_IN_PROGRESS');
    assert.ok(dupBody.view?.ambient?.verifyingProposalIds?.includes('spec_liveverify1'));

    // 6. First verify finishes cleanly -> ready_branch and verifyingProposalIds clears
    const doneRes = await verifyPromise;
    assert.equal(doneRes.status, 200);
    const doneBody = await doneRes.json();
    assert.equal(doneBody.ok, true);
    assert.equal(doneBody.outcome, 'ready_branch');
    assert.deepEqual(doneBody.view.ambient.verifyingProposalIds, []);

    const afterState = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.deepEqual(afterState.ambient.verifyingProposalIds, []);

    // 7. Served UI HTML contract for plain-English Run checks / Merge labels, spinner, sticky banner, Completed section, and inline notices
    const uiHtml = await (await fetch(`${baseUrl}/`)).text();
    assert.match(uiHtml, /#feedback-banner\s*\{[\s\S]*?position:\s*sticky/);
    assert.match(uiHtml, /progress\.loading-spinner:indeterminate::-webkit-progress-bar\s*\{/);
    assert.match(uiHtml, /progress\.loading-spinner:indeterminate::-webkit-progress-value\s*\{/);
    assert.match(uiHtml, /progress\.loading-spinner:indeterminate::-moz-progress-bar\s*\{/);
    assert.match(uiHtml, /progress\.loading-spinner:indeterminate::slider-fill\s*\{/);
    assert.match(uiHtml, /progress\.loading-spinner:indeterminate\s*\{/);
    assert.match(uiHtml, /background-clip:\s*border-area/);
    assert.match(uiHtml, /@supports\s+not\s*\(background-clip:\s*border-area\)/);
    assert.match(uiHtml, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(uiHtml, /@media\s*\(forced-colors:\s*active\)/);
    assert.match(uiHtml, /function isProposalVerifying/);
    assert.match(uiHtml, /function hasInFlightProposalAction/);
    assert.match(uiHtml, /function renderCompletedCard/);
    assert.match(uiHtml, /verifyingProposalIds/);
    assert.match(uiHtml, /inFlightProposalActions/);
    assert.match(uiHtml, /proposalInlineNotices/);
    assert.match(uiHtml, /Run checks/);
    assert.match(uiHtml, /Checking\.\.\./);
    assert.match(uiHtml, /Ready to merge/);
    assert.match(uiHtml, /Merging\.\.\./);
    assert.match(uiHtml, /id="completed-section"/);
    assert.match(uiHtml, /Discarded \/ Failed/);
    assert.match(uiHtml, /pill verifying/);
    assert.match(uiHtml, /data-verify-status/);
    assert.match(uiHtml, /data-merge-status/);
    assert.match(uiHtml, /data-merge-fallback-cmd/);
    assert.match(uiHtml, /function clearFeedback/);
    assert.match(uiHtml, /VERIFY_IN_PROGRESS/);
  } finally {
    try {
      sseReq?.destroy();
    } catch {
      // ignore
    }
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('POST /api/notify hook heartbeats preserve 60s Keychain cache and support compact responses, while CLI notify still invalidates Keychain cache', async () => {
  clearKeychainCache();
  const paths = makeTempPaths();
  let keychainCalls = 0;
  let storedSecret = 'AIzaSyInitialSecret001';
  const fakeExec = (_cmd, args) => {
    if (args[0] === 'find-generic-password') {
      keychainCalls += 1;
      return `${storedSecret}\n`;
    }
    return '';
  };

  // Verify hook-handler.mjs keeps heavy modules lazy (no top-level static imports)
  const hookSrc = fs.readFileSync(HOOK_SCRIPT, 'utf8');
  assert.doesNotMatch(hookSrc, /^\s*import\s+.*from\s+['"]\.\/decisions-client\.mjs['"]/m);
  assert.doesNotMatch(hookSrc, /^\s*import\s+.*from\s+['"]\.\/harvester\.mjs['"]/m);
  assert.doesNotMatch(hookSrc, /^\s*import\s+.*from\s+['"]\.\/ledger\.mjs['"]/m);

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
    // Prime keychain cache via /api/state (1 call)
    const st1 = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(st1.decisionsConfigured, true);
    assert.equal(keychainCalls, 1);

    // Hook heartbeats (pre-invocation / stop with compact: true) MUST NOT clear Keychain cache or serialize full view
    for (const ev of ['pre-invocation', 'stop']) {
      const res = await fetch(`${baseUrl}/api/notify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: ev, compact: true, conversationId: 'conv-fast-1' }),
      }).then((r) => r.json());
      assert.equal(res.ok, true);
      assert.equal('view' in res, false, `${ev} compact notify should omit full view payload`);
    }
    assert.equal(keychainCalls, 1, 'Hook heartbeats must not defeat the 60s Keychain cache');

    // CLI /api/notify (empty body without hook event) MUST still invalidate Keychain cache immediately
    storedSecret = 'AIzaSyRotatedSecret002';
    const cliNotify = await fetch(`${baseUrl}/api/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then((r) => r.json());
    assert.equal(cliNotify.ok, true);
    assert.ok(cliNotify.view, 'Non-compact CLI notify preserves full view');
    assert.equal(keychainCalls, 2, 'CLI /api/notify must refresh Keychain cache');
  } finally {
    clearKeychainCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('ui/index.html inline script parses cleanly and includes expandable card title markup hooks', () => {
  const html = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  for (const token of [
    'buildExpandableTitle',
    'card-title-clamped',
    'card-title-toggle',
    'Show more',
    'Show less',
    'ResizeObserver',
    'syncOverflow',
    'session-topic-toggle',
    'topic:',
  ]) {
    assert.ok(html.includes(token), `Expected ui/index.html to contain ${token}`);
  }
  const inlineScripts = [];
  const scriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptRe.exec(html)) !== null) {
    if (match[1].trim()) inlineScripts.push(match[1]);
  }
  assert.ok(inlineScripts.length > 0, 'Expected at least one inline <script> block');
  for (const code of inlineScripts) {
    assert.doesNotThrow(() => new Function(code), 'Inline <script> in ui/index.html must be valid JS syntax');
  }
});

test('POST /api/auth/reauth launches single-flight browser sign-in, auto-verifies & rescores on exit 0, surfaces failure, and UI places alert outside tabs', async () => {
  const paths = makeTempPaths();
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({
      decisions: { useVertex: true, vertexProject: 'test-proj-123', vertexLocation: 'global' },
    }),
    'utf8',
  );
  const st = readState(paths.statePath);
  st.decisionsNeedsReauth = true;
  st.lastScanStatus = 'error';
  st.lastScanError = 'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
  st.proposals.push({
    id: 'spec_reauth_flow1',
    slug: 'reauth-flow-1',
    fingerprint: 'fp-reauth-flow-1',
    title: 'Shared helper extraction',
    status: 'proposed',
    repoPath: paths.dir,
    repoName: 'demo-repo',
    files: ['a.js'],
    decisionStatus: 'auth_error',
    decisionError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt).',
    createdAt: new Date().toISOString(),
  });
  writeState(st, paths.statePath);

  const makeMockChild = () => {
    const handlers = new Map();
    const stderrHandlers = new Map();
    return {
      killed: false,
      stderr: {
        on(ev, fn) {
          if (!stderrHandlers.has(ev)) stderrHandlers.set(ev, []);
          stderrHandlers.get(ev).push(fn);
        },
        emit(ev, val) {
          for (const fn of stderrHandlers.get(ev) || []) fn(val);
        },
      },
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      emit(ev, val) {
        for (const fn of handlers.get(ev) || []) fn(val);
      },
      kill() {
        this.killed = true;
      },
    };
  };

  let adcHealthy = false;
  let scoreApiCalls = 0;
  const spawnedCalls = [];
  let activeChild = null;
  const srv = createSpeculativeServer({
    statePath: paths.statePath,
    userConfigPath: paths.userConfigPath,
    ambient: false,
    env: {},
    fetchImpl: async () => {
      scoreApiCalls += 1;
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.84, confidence: 0.84 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.8,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.9, confidence: 0.8 },
        },
        usage: { total_input_tokens: 180, total_output_tokens: 0 },
      };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
        json: async () => body,
      };
    },
    resolveAdcTokenImpl: async () =>
      adcHealthy
        ? { ok: true, accessToken: 'ya29.test-reauth-recovered', source: 'adc-authorized-user' }
        : {
            ok: false,
            accessToken: '',
            source: 'none',
            needsReauth: true,
            error: 'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.',
          },
    spawnReauthImpl: (cmd, args) => {
      spawnedCalls.push({ cmd, args });
      activeChild = makeMockChild();
      return activeChild;
    },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 1. UI HTML mounts #adc-reauth-card outside #inbox-pane so it stays visible across all tabs
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    const reauthIdx = html.indexOf('id="adc-reauth-card"');
    const inboxIdx = html.indexOf('id="inbox-pane"');
    assert.ok(reauthIdx > 0 && inboxIdx > 0 && reauthIdx < inboxIdx, 'adc-reauth-card must render above inbox-pane across all tabs');
    assert.ok(html.includes('id="btn-launch-adc-reauth"'));
    assert.ok(html.includes('id="adc-reauth-badge"'));
    assert.ok(html.includes('id="adc-reauth-live-status"'));
    assert.ok(html.includes('.auth-source[data-state="reauth"]'));

    // 2. CSRF is enforced on /api/auth/reauth
    const noCsrf = await fetch(`${baseUrl}/api/auth/reauth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrf.status, 403);

    // 3. First POST /api/auth/reauth spawns exact gcloud command and marks decisionsReauthInProgress=true
    const startRes = await fetch(`${baseUrl}/api/auth/reauth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: '{}',
    });
    assert.equal(startRes.status, 202);
    const startBody = await startRes.json();
    assert.equal(startBody.ok, true);
    assert.equal(startBody.started, true);
    assert.equal(startBody.alreadyRunning, false);
    assert.equal(startBody.view.decisionsReauthInProgress, true);
    assert.equal(startBody.view.unscoredProposalsCount, 1);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(spawnedCalls[0].cmd, 'gcloud');
    assert.deepEqual(spawnedCalls[0].args, ['auth', 'application-default', 'login']);

    // 4. Second concurrent POST returns alreadyRunning=true without spawning a second browser flow
    const dupRes = await fetch(`${baseUrl}/api/auth/reauth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: '{}',
    });
    assert.equal(dupRes.status, 200);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.alreadyRunning, true);
    assert.equal(spawnedCalls.length, 1);

    // 5. Simulate failed exit -> clears in-progress and surfaces decisionsReauthActionError
    activeChild.stderr.emit('data', 'ERROR: user cancelled login\n');
    activeChild.emit('close', 1);
    await new Promise((r) => setTimeout(r, 40));
    const afterFail = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(afterFail.decisionsReauthInProgress, false);
    assert.equal(afterFail.decisionsNeedsReauth, true);
    assert.match(afterFail.decisionsReauthActionError, /user cancelled login/);

    // 6. Retry and succeed -> clears decisionsNeedsReauth, clears error, and auto-rescores pending proposals
    const retryRes = await fetch(`${baseUrl}/api/auth/reauth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: '{}',
    });
    assert.equal(retryRes.status, 202);
    adcHealthy = true;
    activeChild.emit('close', 0);

    let finalView = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      finalView = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (finalView.decisionsNeedsReauth === false && finalView.activeProposals[0]?.decisionStatus === 'scored') {
        break;
      }
    }
    assert.equal(finalView.decisionsReauthInProgress, false);
    assert.equal(finalView.decisionsNeedsReauth, false);
    assert.equal(finalView.decisionsReauthActionError || '', '');
    assert.equal(finalView.activeProposals[0].decisionStatus, 'scored');
    assert.equal(scoreApiCalls, 1);
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('SessionStart hook surfaces prominent auth-expired warning with unscored count even after onboarding', async () => {
  const paths = makeTempPaths();
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({
      decisions: { useVertex: true, vertexProject: 'test-proj-123', vertexLocation: 'global' },
    }),
    'utf8',
  );
  const st = readState(paths.statePath);
  st.onboardingNotifiedAt = new Date().toISOString();
  st.decisionsNeedsReauth = true;
  st.lastScanStatus = 'error';
  st.lastScanError = 'ADC OAuth refresh failed: reauth related error (invalid_rapt).';
  st.proposals.push({
    id: 'spec_ss_unscored1',
    slug: 'ss-unscored-1',
    fingerprint: 'fp-ss-1',
    title: 'Unscored idea 1',
    status: 'proposed',
    repoPath: paths.dir,
    repoName: 'demo-repo',
    decisionStatus: 'auth_error',
    decisionError: 'ADC OAuth refresh failed: reauth related error (invalid_rapt).',
    createdAt: new Date().toISOString(),
  });
  writeState(st, paths.statePath);

  try {
    const res1 = await handleHookEvent('SessionStart', JSON.stringify({ conversation_id: 'conv-reauth-1' }), {
      statePath: paths.statePath,
      userConfigPath: paths.userConfigPath,
      env: {},
      notify: false,
      allowSpawn: false,
    });
    const msg1 = res1.stdout?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg1, /ACTION REQUIRED: Google Cloud Vertex AI auth expired/);
    assert.match(msg1, /1 unscored idea/);
    assert.match(msg1, /gcloud auth application-default login/);

    // Also surfaces when there are 0 active proposals so expired auth is never silent
    st.proposals = [];
    writeState(st, paths.statePath);
    const res2 = await handleHookEvent('SessionStart', JSON.stringify({ conversation_id: 'conv-reauth-2' }), {
      statePath: paths.statePath,
      userConfigPath: paths.userConfigPath,
      env: {},
      notify: false,
      allowSpawn: false,
    });
    const msg2 = res2.stdout?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(msg2, /ACTION REQUIRED: Google Cloud Vertex AI auth expired/);
  } finally {
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('POST /api/auth/refresh { verify: true }, POST /api/auth/reauth, and CLI auth vertex --verify clear stale auth_error on queued + proposed proposals without looping', async () => {
  const paths = makeTempPaths();
  const raptErr =
    'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({
      decisions: { useVertex: true, vertexProject: 'test-proj-123', vertexLocation: 'global' },
    }),
    'utf8',
  );

  const seedStaleAuthState = () => {
    const st = readState(paths.statePath);
    st.decisionsNeedsReauth = true;
    st.lastScanStatus = 'error';
    st.lastScanError = raptErr;
    st.proposals = [
      {
        id: 'spec_loop_queued',
        slug: 'loop-queued',
        fingerprint: 'fp-loop-queued',
        title: 'Queued proposal with historical auth_error',
        status: 'queued',
        repoPath: paths.dir,
        repoName: 'demo-repo',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'spec_loop_proposed',
        slug: 'loop-proposed',
        fingerprint: 'fp-loop-proposed',
        title: 'Proposed item with auth_error',
        status: 'proposed',
        repoPath: paths.dir,
        repoName: 'demo-repo',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'spec_loop_building',
        slug: 'loop-building',
        fingerprint: 'fp-loop-building',
        title: 'Building item with stale rapt decisionError',
        status: 'building',
        repoPath: paths.dir,
        repoName: 'demo-repo',
        decision: { pAdopt: 0.9, lane: 'auto_build', reviewTax: 0.4 },
        decisionStatus: 'scored',
        decisionError: raptErr,
        createdAt: new Date().toISOString(),
      },
    ];
    writeState(st, paths.statePath);
  };

  let activeChild = null;
  const makeMockChild = () => {
    const handlers = new Map();
    const stderrHandlers = new Map();
    return {
      stderr: {
        on(ev, fn) {
          if (!stderrHandlers.has(ev)) stderrHandlers.set(ev, []);
          stderrHandlers.get(ev).push(fn);
        },
      },
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, []);
        handlers.get(ev).push(fn);
      },
      emit(ev, val) {
        for (const fn of handlers.get(ev) || []) fn(val);
      },
      kill() {},
    };
  };

  seedStaleAuthState();
  const srv = createSpeculativeServer({
    statePath: paths.statePath,
    userConfigPath: paths.userConfigPath,
    ambient: false,
    autoRescoreOnReauth: false,
    reconcileOnStartup: false,
    env: {},
    resolveAdcTokenImpl: async () => ({
      ok: true,
      accessToken: 'ya29.test-fresh-token',
      source: 'adc-authorized-user',
    }),
    spawnReauthImpl: () => {
      activeChild = makeMockChild();
      return activeChild;
    },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 1. POST /api/auth/refresh { verify: true } clears queued + proposed + building stale errors immediately
    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: JSON.stringify({ verify: true }),
    });
    assert.equal(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.equal(refreshBody.ok, true);
    assert.equal(refreshBody.verified, true);
    assert.equal(refreshBody.needsReauth, false);
    assert.equal(refreshBody.view.decisionsNeedsReauth, false);

    const afterRefresh = readState(paths.statePath);
    assert.equal(afterRefresh.decisionsNeedsReauth, false);
    assert.equal(afterRefresh.lastScanError, '');
    assert.equal(afterRefresh.proposals.find((p) => p.id === 'spec_loop_queued')?.decisionStatus, 'unscored');
    assert.equal(afterRefresh.proposals.find((p) => p.id === 'spec_loop_queued')?.decisionError, '');
    assert.equal(afterRefresh.proposals.find((p) => p.id === 'spec_loop_proposed')?.decisionStatus, 'unscored');
    assert.equal(afterRefresh.proposals.find((p) => p.id === 'spec_loop_proposed')?.decisionError, '');
    assert.equal(afterRefresh.proposals.find((p) => p.id === 'spec_loop_building')?.decisionError, '');

    // 2. POST /api/auth/reauth also clears queued + proposed stale auth_error and never loops
    seedStaleAuthState();
    const reauthRes = await fetch(`${baseUrl}/api/auth/reauth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
      body: '{}',
    });
    assert.equal(reauthRes.status, 202);
    activeChild.emit('close', 0);

    let reauthView = null;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      reauthView = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (reauthView.decisionsNeedsReauth === false && reauthView.decisionsReauthInProgress === false) {
        break;
      }
    }
    assert.equal(reauthView.decisionsNeedsReauth, false);
    const afterReauth = readState(paths.statePath);
    assert.equal(afterReauth.proposals.find((p) => p.id === 'spec_loop_queued')?.decisionStatus, 'unscored');
    assert.equal(afterReauth.proposals.find((p) => p.id === 'spec_loop_proposed')?.decisionStatus, 'unscored');
    assert.equal(afterReauth.proposals.find((p) => p.id === 'spec_loop_building')?.decisionError, '');

    // 3. CLI `auth vertex --verify` reconciles stale statePath after live verification succeeds
    seedStaleAuthState();
    const cliCode = await runCli(
      [
        'auth',
        'vertex',
        '--project',
        'test-proj-123',
        '--location',
        'global',
        '--verify',
        '--json',
        '--state',
        paths.statePath,
        '--config',
        paths.userConfigPath,
      ],
      {
        env: {},
        notify: false,
        stdout: () => {},
        stderr: () => {},
        resolveAdcTokenImpl: async () => ({
          ok: true,
          accessToken: 'ya29.cli-verified',
          source: 'adc-authorized-user',
        }),
        fetchImpl: async () => {
          const body = {
            model: 'gemini-decision-2',
            answers: { worth_speculating: { type: 'noul', noul: 0.7, confidence: 0.7 } },
          };
          return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
        },
      },
    );
    assert.equal(cliCode, 0);
    const afterCli = readState(paths.statePath);
    assert.equal(afterCli.decisionsNeedsReauth, false);
    assert.equal(afterCli.lastScanStatus, 'ok');
    assert.equal(afterCli.lastScanError, '');
    assert.equal(afterCli.proposals.find((p) => p.id === 'spec_loop_queued')?.decisionStatus, 'unscored');
    assert.equal(afterCli.proposals.find((p) => p.id === 'spec_loop_proposed')?.decisionStatus, 'unscored');
    assert.equal(afterCli.proposals.find((p) => p.id === 'spec_loop_building')?.decisionError, '');
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('updating ADC credentials file on disk (CLOUDSDK_CONFIG mtime advance) automatically reconciles decisionsNeedsReauth', async () => {
  const paths = makeTempPaths();
  const cloudDir = path.join(paths.dir, 'gcloud-config');
  fs.mkdirSync(cloudDir, { recursive: true });
  const adcFilePath = path.join(cloudDir, 'application_default_credentials.json');
  fs.writeFileSync(adcFilePath, JSON.stringify({ type: 'authorized_user', refresh_token: 'old-token' }), 'utf8');
  const oldTime = new Date(Date.now() - 10_000);
  fs.utimesSync(adcFilePath, oldTime, oldTime);

  const raptErr =
    'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({
      decisions: { useVertex: true, vertexProject: 'test-proj-123', vertexLocation: 'global' },
    }),
    'utf8',
  );
  const st = readState(paths.statePath);
  st.decisionsNeedsReauth = true;
  st.lastScanStatus = 'error';
  st.lastScanError = raptErr;
  st.proposals.push(
    {
      id: 'spec_ext_adc_proposed',
      slug: 'ext-adc-proposed',
      fingerprint: 'fp-ext-adc-proposed',
      title: 'Pending proposal awaiting external ADC sign-in',
      status: 'proposed',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'spec_ext_adc_queued',
      slug: 'ext-adc-queued',
      fingerprint: 'fp-ext-adc-queued',
      title: 'Queued proposal with stale auth_error',
      status: 'queued',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
  );
  writeState(st, paths.statePath);

  let adcHealthy = false;
  const srv = createSpeculativeServer({
    statePath: paths.statePath,
    userConfigPath: paths.userConfigPath,
    ambient: false,
    autoRescoreOnReauth: false,
    reconcileOnStartup: false,
    env: { CLOUDSDK_CONFIG: cloudDir },
    platform: 'darwin',
    resolveAdcTokenImpl: async () =>
      adcHealthy
        ? { ok: true, accessToken: 'ya29.external-adc-recovered', source: 'adc-authorized-user' }
        : {
            ok: false,
            accessToken: '',
            source: 'none',
            needsReauth: true,
            error: raptErr,
          },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    const before = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(before.decisionsNeedsReauth, true);

    // Simulate external `gcloud auth application-default login` updating the ADC file on disk
    adcHealthy = true;
    fs.writeFileSync(adcFilePath, JSON.stringify({ type: 'authorized_user', refresh_token: 'fresh-token' }), 'utf8');
    const newerTime = new Date(Date.now() + 2_000);
    fs.utimesSync(adcFilePath, newerTime, newerTime);

    let after = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      after = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (after.decisionsNeedsReauth === false) break;
    }
    assert.equal(after.decisionsNeedsReauth, false);
    assert.equal(after.lastScanError, '');
    const persisted = readState(paths.statePath);
    assert.equal(persisted.decisionsNeedsReauth, false);
    assert.equal(persisted.proposals.find((p) => p.id === 'spec_ext_adc_proposed')?.decisionStatus, 'unscored');
    assert.equal(persisted.proposals.find((p) => p.id === 'spec_ext_adc_queued')?.decisionStatus, 'unscored');
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('ui/index.html btnCheckAdcAuth filters p.status === "proposed" and inline script parses cleanly', () => {
  const html = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  const btnIdx = html.indexOf('if (btnCheckAdcAuth)');
  assert.ok(btnIdx > 0, 'btnCheckAdcAuth handler must exist in ui/index.html');
  const handlerSlice = html.slice(btnIdx, btnIdx + 1200);
  assert.match(
    handlerSlice,
    /p\s*&&\s*p\.status\s*===\s*'proposed'\s*&&\s*!p\.decision\s*&&\s*p\.decisionStatus\s*!==\s*'api_error'/,
    'btnCheckAdcAuth must only trigger scoreOnly scan when a proposed item lacks a decision',
  );

  const scriptMatches = Array.from(html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi));
  assert.ok(scriptMatches.length > 0, 'ui/index.html must contain inline script blocks');
  for (const match of scriptMatches) {
    const code = match[1] || '';
    if (!code.trim()) continue;
    assert.doesNotThrow(() => new Function(code), 'Inline <script> in ui/index.html must parse cleanly');
  }
});

test('server startup/restart auto-reconciles stale Vertex ADC auth errors across proposed/queued/stale proposals and auto-rescores unscored proposed items', async () => {
  clearKeychainCache();
  clearAdcTokenCache();
  const paths = makeTempPaths();
  const raptErr =
    'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({
      decisions: { useVertex: true, vertexProject: 'test-startup-proj', vertexLocation: 'global' },
    }),
    'utf8',
  );
  const st = readState(paths.statePath);
  st.decisionsNeedsReauth = true;
  st.lastScanStatus = 'error';
  st.lastScanError = raptErr;
  st.proposals.push(
    {
      id: 'spec_startup_proposed',
      slug: 'startup-proposed',
      fingerprint: 'fp-startup-proposed',
      title: 'Proposed idea held on expired ADC before daemon restart',
      status: 'proposed',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      files: ['a.js'],
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'spec_startup_queued',
      slug: 'startup-queued',
      fingerprint: 'fp-startup-queued',
      title: 'Queued idea with historical ADC auth_error',
      status: 'queued',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      files: ['b.js'],
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'spec_startup_stale',
      slug: 'startup-stale',
      fingerprint: 'fp-startup-stale',
      title: 'Stale idea with historical ADC auth_error',
      status: 'stale',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      files: ['c.js'],
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
  );
  writeState(st, paths.statePath);

  let scoreApiCalls = 0;
  let adcProbeCalls = 0;
  const srv = createSpeculativeServer({
    statePath: paths.statePath,
    userConfigPath: paths.userConfigPath,
    ambient: false,
    env: {},
    resolveAdcTokenImpl: async () => {
      adcProbeCalls += 1;
      return { ok: true, accessToken: 'ya29.startup-already-valid', source: 'adc-authorized-user' };
    },
    fetchImpl: async () => {
      scoreApiCalls += 1;
      const body = {
        model: 'gemini-decision-2',
        answers: {
          worth_speculating: { type: 'noul', noul: 0.82, confidence: 0.82 },
          execution_lane: {
            type: 'choice',
            choice: 'propose_only',
            confidence: 0.78,
            probabilities: { auto_build: 0.2, propose_only: 0.75, skip: 0.05 },
          },
          review_tax: { type: 'score', score: 0.7, confidence: 0.8 },
        },
        usage: { total_input_tokens: 120, total_output_tokens: 0 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    let view = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      view = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      const prop = view.activeProposals?.find((p) => p.id === 'spec_startup_proposed');
      if (view.decisionsNeedsReauth === false && prop?.decisionStatus === 'scored') {
        break;
      }
    }
    assert.ok(adcProbeCalls >= 1, 'Expected startup reconciliation to probe ADC');
    assert.equal(view.decisionsNeedsReauth, false);
    assert.equal(view.lastScanError, '');
    assert.equal(view.lastScanStatus, 'ok');
    assert.equal(scoreApiCalls, 1, 'Unscored proposed item must be auto-rescored after startup auth reconciliation');

    const persisted = readState(paths.statePath);
    assert.equal(persisted.decisionsNeedsReauth, false);
    assert.equal(persisted.lastScanError, '');
    const propProposed = persisted.proposals.find((p) => p.id === 'spec_startup_proposed');
    const propQueued = persisted.proposals.find((p) => p.id === 'spec_startup_queued');
    const propStale = persisted.proposals.find((p) => p.id === 'spec_startup_stale');
    assert.equal(propProposed?.decisionStatus, 'scored');
    assert.equal(propProposed?.decisionError || '', '');
    assert.equal(propQueued?.decisionStatus, 'unscored');
    assert.equal(propQueued?.decisionError, '');
    assert.equal(propStale?.status, 'stale');
    assert.equal(propStale?.decisionStatus, 'unscored');
    assert.equal(propStale?.decisionError, '');
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('drop-safe ADC mtime watcher queues a second ADC write arriving mid-reconcile and clears decisionsNeedsReauth on follow-up pass', async () => {
  clearKeychainCache();
  clearAdcTokenCache();
  const paths = makeTempPaths();
  const cloudDir = path.join(paths.dir, 'gcloud-config');
  fs.mkdirSync(cloudDir, { recursive: true });
  const adcFilePath = path.join(cloudDir, 'application_default_credentials.json');
  fs.writeFileSync(adcFilePath, JSON.stringify({ type: 'authorized_user', refresh_token: 'v0' }), 'utf8');
  const t0 = new Date(Date.now() - 20_000);
  fs.utimesSync(adcFilePath, t0, t0);

  const raptErr =
    'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({
      decisions: { useVertex: true, vertexProject: 'test-drop-safe-proj', vertexLocation: 'global' },
    }),
    'utf8',
  );
  const st = readState(paths.statePath);
  st.decisionsNeedsReauth = true;
  st.lastScanStatus = 'error';
  st.lastScanError = raptErr;
  st.proposals.push(
    {
      id: 'spec_dropsafe_proposed',
      slug: 'dropsafe-proposed',
      fingerprint: 'fp-dropsafe-proposed',
      title: 'Proposed item awaiting drop-safe ADC reconcile',
      status: 'proposed',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'spec_dropsafe_stale',
      slug: 'dropsafe-stale',
      fingerprint: 'fp-dropsafe-stale',
      title: 'Stale item awaiting drop-safe ADC reconcile',
      status: 'stale',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
  );
  writeState(st, paths.statePath);

  let adcCallCount = 0;
  let markFirstStarted;
  const firstAdcStarted = new Promise((resolve) => {
    markFirstStarted = resolve;
  });
  let releaseFirstAdc;
  const firstAdcGate = new Promise((resolve) => {
    releaseFirstAdc = resolve;
  });

  const srv = createSpeculativeServer({
    statePath: paths.statePath,
    userConfigPath: paths.userConfigPath,
    ambient: false,
    autoRescoreOnReauth: false,
    reconcileOnStartup: false,
    env: { CLOUDSDK_CONFIG: cloudDir },
    platform: 'darwin',
    resolveAdcTokenImpl: async () => {
      adcCallCount += 1;
      if (adcCallCount === 1) {
        markFirstStarted();
        await firstAdcGate;
        return { ok: false, accessToken: '', source: 'none', needsReauth: true, error: raptErr };
      }
      return { ok: true, accessToken: 'ya29.second-write-recovered', source: 'adc-authorized-user' };
    },
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;

  try {
    // 1. First ADC file write starts reconcile call #1 (which stays paused on firstAdcGate)
    fs.writeFileSync(adcFilePath, JSON.stringify({ type: 'authorized_user', refresh_token: 'v1-expired' }), 'utf8');
    const t1 = new Date(Date.now() - 5_000);
    fs.utimesSync(adcFilePath, t1, t1);
    await Promise.race([
      firstAdcStarted,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for first ADC reconcile')), 3000)),
    ]);
    assert.equal(adcCallCount, 1);

    // 2. Second ADC file write arrives WHILE call #1 is still in-flight; wait past one 500ms tick so watcher latches pendingAdcReconcile
    fs.writeFileSync(adcFilePath, JSON.stringify({ type: 'authorized_user', refresh_token: 'v2-fresh' }), 'utf8');
    const t2 = new Date(Date.now() + 5_000);
    fs.utimesSync(adcFilePath, t2, t2);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(adcCallCount, 1, 'Second ADC reconcile must stay serialized until first finishes');

    // 3. Release call #1 (expired) -> pending second reconcile runs immediately without any further file writes and clears reauth
    releaseFirstAdc();
    let after = null;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      after = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
      if (after.decisionsNeedsReauth === false && adcCallCount >= 2) break;
    }
    assert.equal(adcCallCount, 2, 'Queued second ADC write must trigger follow-up verifyVertexAuthAndReconcile');
    assert.equal(after.decisionsNeedsReauth, false);
    assert.equal(after.lastScanError, '');
    const persisted = readState(paths.statePath);
    assert.equal(persisted.decisionsNeedsReauth, false);
    assert.equal(persisted.proposals.find((p) => p.id === 'spec_dropsafe_proposed')?.decisionStatus, 'unscored');
    assert.equal(persisted.proposals.find((p) => p.id === 'spec_dropsafe_stale')?.decisionStatus, 'unscored');
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('CLI auth mode transitions (auth vertex --clear, auth set --verify, auth vertex project switch) clear stale ADC errors across state, /api/state, and chat-card', async () => {
  clearKeychainCache();
  clearAdcTokenCache();
  const paths = makeTempPaths();
  const raptErr =
    'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';

  const seedExpiredVertex = ({ includeApiKeyErr = false } = {}) => {
    fs.writeFileSync(
      paths.userConfigPath,
      JSON.stringify({
        decisions: { useVertex: true, vertexProject: 'expired-proj-1', vertexLocation: 'global' },
      }),
      'utf8',
    );
    const st = readState(paths.statePath);
    st.decisionsNeedsReauth = true;
    st.lastScanStatus = 'error';
    st.lastScanError = includeApiKeyErr ? 'Gemini Decisions API failed (401): API key not valid' : raptErr;
    st.proposals = [
      {
        id: 'spec_cli_switch_proposed',
        slug: 'cli-switch-proposed',
        fingerprint: 'fp-cli-switch-proposed',
        title: 'Proposed item with ADC auth_error',
        status: 'proposed',
        repoPath: paths.dir,
        repoName: 'demo-repo',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'spec_cli_switch_stale',
        slug: 'cli-switch-stale',
        fingerprint: 'fp-cli-switch-stale',
        title: 'Stale item with ADC auth_error',
        status: 'stale',
        repoPath: paths.dir,
        repoName: 'demo-repo',
        decision: null,
        decisionStatus: 'auth_error',
        decisionError: raptErr,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'spec_cli_switch_building',
        slug: 'cli-switch-building',
        fingerprint: 'fp-cli-switch-building',
        title: 'Building item with stale ADC decisionError',
        status: 'building',
        repoPath: paths.dir,
        repoName: 'demo-repo',
        decision: { pAdopt: 0.88, lane: 'auto_build', reviewTax: 0.5 },
        decisionStatus: 'scored',
        decisionError: raptErr,
        createdAt: new Date().toISOString(),
      },
      ...(includeApiKeyErr
        ? [
            {
              id: 'spec_cli_switch_401',
              slug: 'cli-switch-401',
              fingerprint: 'fp-cli-switch-401',
              title: 'Proposed item with non-ADC 401 auth_error',
              status: 'proposed',
              repoPath: paths.dir,
              repoName: 'demo-repo',
              decision: null,
              decisionStatus: 'auth_error',
              decisionError: 'Gemini Decisions API failed (401): API key not valid',
              createdAt: new Date().toISOString(),
            },
          ]
        : []),
    ];
    writeState(st, paths.statePath);
  };

  let storedKeychainSecret = '';
  const keychainIo = {
    readSecret: async () => 'AIzaSyMockedKeychainSwitch001',
    writeKeychainImpl: ({ apiKey, service, account }) => {
      storedKeychainSecret = apiKey;
      return { ok: true, service, account };
    },
    readKeychainImpl: () => storedKeychainSecret,
    fetchImpl: async () => {
      const body = {
        model: 'gemini-decision-2',
        answers: { worth_speculating: { type: 'noul', noul: 0.72, confidence: 0.72 } },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    },
  };

  let srv = null;
  try {
    // 1. Re-saving the exact SAME expired Vertex project without --verify preserves decisionsNeedsReauth
    seedExpiredVertex();
    const sameProjCode = await runCli(
      [
        'auth',
        'vertex',
        '--project',
        'expired-proj-1',
        '--location',
        'global',
        '--json',
        '--state',
        paths.statePath,
        '--config',
        paths.userConfigPath,
      ],
      { env: {}, notify: false, stdout: () => {}, stderr: () => {} },
    );
    assert.equal(sameProjCode, 0);
    assert.equal(readState(paths.statePath).decisionsNeedsReauth, true);

    // 2. Switching to a different Vertex project without --verify clears old project's stale ADC errors
    const switchProjCode = await runCli(
      [
        'auth',
        'vertex',
        '--project',
        'fresh-proj-2',
        '--location',
        'global',
        '--json',
        '--state',
        paths.statePath,
        '--config',
        paths.userConfigPath,
      ],
      { env: {}, notify: false, stdout: () => {}, stderr: () => {} },
    );
    assert.equal(switchProjCode, 0);
    const afterProjSwitch = readState(paths.statePath);
    assert.equal(afterProjSwitch.decisionsNeedsReauth, false);
    assert.equal(afterProjSwitch.lastScanError, '');
    assert.equal(afterProjSwitch.proposals.find((p) => p.id === 'spec_cli_switch_stale')?.decisionStatus, 'unscored');

    // 3. `auth vertex --clear` clears ADC errors on disk (including stale + building)
    seedExpiredVertex();
    const clearCode = await runCli(
      ['auth', 'vertex', '--clear', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      { env: {}, notify: false, stdout: () => {}, stderr: () => {} },
    );
    assert.equal(clearCode, 0);
    const afterClear = readState(paths.statePath);
    assert.equal(afterClear.decisionsNeedsReauth, false);
    assert.equal(afterClear.lastScanStatus, 'ok');
    assert.equal(afterClear.lastScanError, '');
    assert.equal(afterClear.proposals.find((p) => p.id === 'spec_cli_switch_proposed')?.decisionStatus, 'unscored');
    assert.equal(afterClear.proposals.find((p) => p.id === 'spec_cli_switch_stale')?.decisionStatus, 'unscored');
    assert.equal(afterClear.proposals.find((p) => p.id === 'spec_cli_switch_building')?.decisionError, '');

    // 4. `auth set --verify` after clearing Vertex reconciles both ADC and non-ADC 401 errors, and /api/state + chat-card report clean Keychain auth
    seedExpiredVertex({ includeApiKeyErr: true });
    const clearAgainCode = await runCli(
      ['auth', 'vertex', '--clear', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      { env: {}, notify: false, stdout: () => {}, stderr: () => {} },
    );
    assert.equal(clearAgainCode, 0);
    // Non-ADC 401 error remains until `auth set --verify` succeeds
    assert.equal(readState(paths.statePath).proposals.find((p) => p.id === 'spec_cli_switch_401')?.decisionStatus, 'auth_error');

    const setVerifyCode = await runCli(
      ['auth', 'set', '--verify', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      { ...keychainIo, env: {}, notify: false, stdout: () => {}, stderr: () => {} },
    );
    assert.equal(setVerifyCode, 0);
    const afterSetVerify = readState(paths.statePath);
    assert.equal(afterSetVerify.decisionsNeedsReauth, false);
    assert.equal(afterSetVerify.lastScanStatus, 'ok');
    assert.equal(afterSetVerify.lastScanError, '');
    assert.equal(afterSetVerify.proposals.find((p) => p.id === 'spec_cli_switch_401')?.decisionStatus, 'unscored');
    assert.equal(afterSetVerify.proposals.find((p) => p.id === 'spec_cli_switch_proposed')?.decisionStatus, 'unscored');
    assert.equal(afterSetVerify.proposals.find((p) => p.id === 'spec_cli_switch_stale')?.decisionStatus, 'unscored');

    // Verify GET /api/state has zero stale ADC errors under Keychain auth
    srv = createSpeculativeServer({
      statePath: paths.statePath,
      userConfigPath: paths.userConfigPath,
      ambient: false,
      reconcileOnStartup: false,
      env: {},
      readKeychainImpl: keychainIo.readKeychainImpl,
    });
    await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
    const apiState = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(apiState.decisionsConfigured, true);
    assert.equal(apiState.decisionsAuthSource, 'keychain');
    assert.equal(apiState.decisionsNeedsReauth, false);
    assert.equal(apiState.lastScanError, '');

    // Verify CLI `chat-card` also reports zero stale ADC errors with injected env/readKeychainImpl
    const cardOut = [];
    const cardCode = await runCli(
      ['chat-card', 'overview', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      {
        env: {},
        notify: false,
        fetchMonitor: false,
        includeDirtyGit: false,
        includeTodos: false,
        readKeychainImpl: keychainIo.readKeychainImpl,
        stdout: (s) => cardOut.push(s),
        stderr: () => {},
      },
    );
    assert.equal(cardCode, 0);
    const cardJson = JSON.parse(cardOut.join('\n'));
    assert.equal(cardJson.summary.authAlert.needsReauth, false);
    assert.equal(cardJson.html.includes('id="card-auth-alert"'), false);

    // 5. `auth set --verify` must NOT wipe an unrelated non-auth scan error containing "credentials"
    {
      const stNonAuth = readState(paths.statePath);
      const unrelatedErr = 'Failed to parse fixture credentials.json while indexing repository';
      stNonAuth.decisionsNeedsReauth = false;
      stNonAuth.lastScanStatus = 'error';
      stNonAuth.lastScanError = unrelatedErr;
      writeState(stNonAuth, paths.statePath);

      const nonAuthVerifyCode = await runCli(
        ['auth', 'set', '--verify', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
        { ...keychainIo, env: {}, notify: false, stdout: () => {}, stderr: () => {} },
      );
      assert.equal(nonAuthVerifyCode, 0);
      const afterNonAuth = readState(paths.statePath);
      assert.equal(afterNonAuth.lastScanStatus, 'error');
      assert.equal(afterNonAuth.lastScanError, unrelatedErr);
    }

    // 6. POST /api/auth/refresh { verify: true } with Keychain auth cleans stale ADC errors on disk (while keeping non-ADC auth errors)
    {
      const stStaleAdcOnDisk = readState(paths.statePath);
      stStaleAdcOnDisk.decisionsNeedsReauth = true;
      stStaleAdcOnDisk.lastScanStatus = 'error';
      stStaleAdcOnDisk.lastScanError = raptErr;
      stStaleAdcOnDisk.proposals = [
        {
          id: 'spec_refresh_keychain_proposed',
          slug: 'refresh-keychain-proposed',
          fingerprint: 'fp-refresh-keychain-proposed',
          title: 'Proposed item with stale ADC auth_error under Keychain auth',
          status: 'proposed',
          repoPath: paths.dir,
          repoName: 'demo-repo',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: raptErr,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'spec_refresh_keychain_stale',
          slug: 'refresh-keychain-stale',
          fingerprint: 'fp-refresh-keychain-stale',
          title: 'Stale item with stale ADC auth_error under Keychain auth',
          status: 'stale',
          repoPath: paths.dir,
          repoName: 'demo-repo',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: raptErr,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'spec_refresh_keychain_building',
          slug: 'refresh-keychain-building',
          fingerprint: 'fp-refresh-keychain-building',
          title: 'Building item with stale ADC decisionError under Keychain auth',
          status: 'building',
          repoPath: paths.dir,
          repoName: 'demo-repo',
          decision: { pAdopt: 0.88, lane: 'auto_build', reviewTax: 0.5 },
          decisionStatus: 'scored',
          decisionError: raptErr,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'spec_refresh_keychain_401',
          slug: 'refresh-keychain-401',
          fingerprint: 'fp-refresh-keychain-401',
          title: 'Proposed item with non-ADC 401 auth_error preserved by ADC-only cleanup',
          status: 'proposed',
          repoPath: paths.dir,
          repoName: 'demo-repo',
          decision: null,
          decisionStatus: 'auth_error',
          decisionError: 'Gemini Decisions API failed (401): API key not valid',
          createdAt: new Date().toISOString(),
        },
      ];
      writeState(stStaleAdcOnDisk, paths.statePath);

      const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': srv.csrfToken },
        body: JSON.stringify({ verify: true }),
      });
      assert.equal(refreshRes.status, 200);
      const refreshBody = await refreshRes.json();
      assert.equal(refreshBody.ok, true);
      assert.equal(refreshBody.verified, true);
      assert.equal(refreshBody.needsReauth, false);
      assert.equal(refreshBody.decisionsAuthSource, 'keychain');

      const persistedAfterRefresh = readState(paths.statePath);
      assert.equal(persistedAfterRefresh.decisionsNeedsReauth, false);
      assert.equal(persistedAfterRefresh.lastScanStatus, 'ok');
      assert.equal(persistedAfterRefresh.lastScanError, '');
      assert.equal(
        persistedAfterRefresh.proposals.find((p) => p.id === 'spec_refresh_keychain_proposed')?.decisionStatus,
        'unscored',
      );
      assert.equal(
        persistedAfterRefresh.proposals.find((p) => p.id === 'spec_refresh_keychain_proposed')?.decisionError,
        '',
      );
      assert.equal(
        persistedAfterRefresh.proposals.find((p) => p.id === 'spec_refresh_keychain_stale')?.decisionStatus,
        'unscored',
      );
      assert.equal(
        persistedAfterRefresh.proposals.find((p) => p.id === 'spec_refresh_keychain_building')?.decisionError,
        '',
      );
      assert.equal(
        persistedAfterRefresh.proposals.find((p) => p.id === 'spec_refresh_keychain_401')?.decisionStatus,
        'auth_error',
      );
    }
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    if (srv) await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('POST /api/monitor/hold-collision clears stale auth_error when holding queued proposal and /api/auth/refresh clears non-rapt ADC errors on decided proposals', async () => {
  clearKeychainCache();
  clearAdcTokenCache();
  const paths = makeTempPaths();
  const raptErr =
    'ADC OAuth refresh failed: reauth related error (invalid_rapt). Run "gcloud auth application-default login" to re-authenticate.';
  const nonRaptAdcErr = 'Vertex AI ADC token request failed (HTTP 500)';
  fs.writeFileSync(
    paths.userConfigPath,
    JSON.stringify({
      decisions: { useVertex: true, vertexProject: 'test-proj-123', vertexLocation: 'global' },
    }),
    'utf8',
  );
  const st = readState(paths.statePath);
  st.decisionsNeedsReauth = false;
  st.lastScanStatus = 'ok';
  st.lastScanError = '';
  st.proposals.push(
    {
      id: 'spec_hold_collision_auth',
      slug: 'hold-collision-auth',
      fingerprint: 'fp-hold-collision-auth',
      title: 'Queued proposal with stale invalid_rapt held by collision radar',
      status: 'queued',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      queue: { priority: 'manual', queuedAt: new Date().toISOString(), order: 1 },
      decision: null,
      decisionStatus: 'auth_error',
      decisionError: raptErr,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'spec_decided_nonrapt_adc',
      slug: 'decided-nonrapt-adc',
      fingerprint: 'fp-decided-nonrapt-adc',
      title: 'Already decided proposal carrying non-rapt Vertex AI ADC error',
      status: 'proposed',
      repoPath: paths.dir,
      repoName: 'demo-repo',
      decision: { pAdopt: 0.85, lane: 'propose_only', reviewTax: 0.5 },
      decisionStatus: 'scored',
      decisionError: nonRaptAdcErr,
      createdAt: new Date().toISOString(),
    },
  );
  writeState(st, paths.statePath);

  const srv = createSpeculativeServer({
    statePath: paths.statePath,
    userConfigPath: paths.userConfigPath,
    ambient: false,
    reconcileOnStartup: false,
    env: {},
    resolveAdcTokenImpl: async () => ({
      ok: true,
      accessToken: 'ya29.ValidAfterHoldCollision',
      source: 'adc-authorized-user',
    }),
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    // 1. Initial GET /api/state hides historical queued auth_error
    const beforeState = await fetch(`${baseUrl}/api/state`).then((r) => r.json());
    assert.equal(beforeState.decisionsNeedsReauth, false);

    // 2. POST /api/monitor/hold-collision moves queued -> proposed and clears stale auth_error without resurrecting reauth
    const holdRes = await fetch(`${baseUrl}/api/monitor/hold-collision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({
        proposalId: 'spec_hold_collision_auth',
        collisionId: 'col-1',
        reason: 'Live file overlap with active stream',
      }),
    });
    assert.equal(holdRes.status, 200);
    const holdBody = await holdRes.json();
    assert.equal(holdBody.ok, true);
    assert.equal(holdBody.proposal.status, 'proposed');
    assert.equal(holdBody.proposal.decisionStatus, 'unscored');
    assert.equal(holdBody.proposal.decisionError, '');
    assert.equal(holdBody.view.decisionsNeedsReauth, false);

    // 3. POST /api/auth/refresh { verify: true } clears non-rapt ADC decisionError on already-decided proposals
    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ verify: true }),
    });
    assert.equal(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.equal(refreshBody.ok, true);
    assert.equal(refreshBody.verified, true);
    const decidedAfter = readState(paths.statePath).proposals.find((p) => p.id === 'spec_decided_nonrapt_adc');
    assert.equal(decidedAfter?.decisionStatus, 'scored');
    assert.equal(decidedAfter?.decisionError, '');
  } finally {
    clearKeychainCache();
    clearAdcTokenCache();
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});
