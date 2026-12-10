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

    // POST /api/budget
    const budRes = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ dailySpeculativeBuilds: 4, maxDiffLines: 180 }),
    }).then((r) => r.json());
    assert.equal(budRes.ok, true);
    assert.equal(budRes.budget.buildsCap, 4);
    assert.equal(budRes.budget.maxDiffLines, 180);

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
    assert.match(html, /\/api\/events\?token=/);
    assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|gstatic|googleapis)/i);
    assert.doesNotMatch(html, /<summary[^>]*>(?:(?!<\/summary>)[\s\S])*?<h[1-6]/i);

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
  } finally {
    await srv.close();
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});
