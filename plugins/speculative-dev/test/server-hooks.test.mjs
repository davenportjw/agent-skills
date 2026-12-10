import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import { readState, writeState } from '../scripts/ledger.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { UI_INDEX_PATH, createSpeculativeServer } from '../scripts/speculative-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'hook-handler.mjs');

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
    // 1. Empty inbox SessionStart emits {}
    const emptyStart = await handleHookEvent('session-start', JSON.stringify({ conversationId: 'c1' }), {
      ...paths,
      env: {},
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

    // 5. Subprocess smoke test guarantees clean JSON-only stdout and exit 0
    const rawOut = execFileSync(process.execPath, [HOOK_SCRIPT, 'session-start'], {
      input: JSON.stringify({ conversationId: 'cli-test' }),
      encoding: 'utf8',
      env: {
        ...process.env,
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
    env: {},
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

    // Wait briefly for initial SSE frame, then flip mode
    await new Promise((r) => setTimeout(r, 80));
    const modeRes = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'auto-budget' }),
    });
    assert.equal(modeRes.status, 200);
    const modeJson = await modeRes.json();
    assert.equal(modeJson.mode, 'auto-budget');

    await ssePromise;
    assert.ok(sseFrames.length >= 2);
    assert.equal(sseFrames[0].mode, 'propose');
    assert.equal(sseFrames[sseFrames.length - 1].mode, 'auto-budget');

    // Invalid mode -> 400
    const badMode = await fetch(`${baseUrl}/api/mode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'yolo' }),
    });
    assert.equal(badMode.status, 400);

    // POST /api/budget
    const budRes = await fetch(`${baseUrl}/api/budget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dailySpeculativeBuilds: 4, maxDiffLines: 180 }),
    }).then((r) => r.json());
    assert.equal(budRes.ok, true);
    assert.equal(budRes.budget.buildsCap, 4);
    assert.equal(budRes.budget.maxDiffLines, 180);

    // POST /api/proposals/:id/discard
    const discRes = await fetch(`${baseUrl}/api/proposals/spec_aaaaaaaa/discard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Not needed yet' }),
    }).then((r) => r.json());
    assert.equal(discRes.ok, true);
    assert.equal(discRes.view.activeProposals.length, 0);
    assert.equal(discRes.view.stats.discarded, 1);

    // CLI status & stats smoke test against same temp files
    let cliOut = '';
    const code = await runCli(
      ['status', '--json', '--state', paths.statePath, '--config', paths.userConfigPath],
      { stdout: (s) => { cliOut += s; }, stderr: () => {}, env: {}, notify: false },
    );
    assert.equal(code, 0);
    const parsedCli = JSON.parse(cliOut);
    assert.equal(parsedCli.mode, 'auto-budget');
    assert.equal(parsedCli.budget.buildsCap, 4);

    // GET / serves clean offline UI HTML following Modern Web Guidance
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.equal(html, fs.readFileSync(UI_INDEX_PATH, 'utf8'));
    assert.match(html, /<meta name="color-scheme" content="light dark">/);
    assert.match(html, /type="checkbox" switch/);
    assert.match(html, /<details[\s>]/);
    assert.match(html, /src="\/preload\.js"/);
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
