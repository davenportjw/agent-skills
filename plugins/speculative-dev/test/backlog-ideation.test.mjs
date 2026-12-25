import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  collectRepoRoadmapDocs,
  extractOpenBacklogExcerpt,
} from '../scripts/harvester.mjs';
import {
  buildBacklogIdeationRequest,
  generateBacklogIdeationCandidates,
  groundBacklogIdeationCandidates,
} from '../scripts/ideator.mjs';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import {
  buildViewPayload,
  loadConfig,
  readState,
  saveUserConfig,
  writeState,
} from '../scripts/ledger.mjs';
import {
  addBacklogItem,
  registerBacklogRepo,
  runBacklogIdeationSweep,
  selectBacklogIdeationRepos,
  updateSpeculativeBudget,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { UI_INDEX_PATH, createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempDir(prefix = 'spec-backlog-ideation-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'pipe' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: dir, stdio: 'pipe' });
}

function makeMockAgyExec(payloadObj, usage = { input_tokens: 900, output_tokens: 320 }) {
  const calls = [];
  const fn = async (_bin, args, _opts) => {
    calls.push(args);
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        response: JSON.stringify(payloadObj),
        usage,
        model: 'gemini-4-hydrogen-medium',
      }),
      stderr: '',
    };
  };
  fn.calls = calls;
  return fn;
}

function makeMockDecisionsFetch(pAdopt = 0.72, reviewTax = 1.4) {
  let calls = 0;
  const payload = {
    model: 'gemini-decision-2',
    answers: {
      worth_speculating: { type: 'noul', noul: pAdopt, confidence: 0.85 },
      execution_lane: {
        type: 'choice',
        choice: 'propose_only',
        confidence: 0.82,
        probabilities: { auto_build: 0.15, propose_only: 0.8, skip: 0.05 },
      },
      review_tax: { type: 'score', score: reviewTax, confidence: 0.8 },
    },
    usage: { total_input_tokens: 240, total_output_tokens: 0 },
  };
  const fn = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    };
  };
  fn.getCalls = () => calls;
  return fn;
}

test('extractOpenBacklogExcerpt and collectRepoRoadmapDocs preserve middle open checkboxes in large BACKLOG.md', () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'turflight');
  const completedFiller = Array.from(
    { length: 80 },
    (_, i) => `- [x] **Completed Wave ${i + 1}:** Forged and shipped historical deliverable number ${i + 1} with detailed audit notes and visual checks across all stages.`,
  ).join('\n');
  const backlogMd = [
    '# Turflight Canonical Master Backlog',
    '',
    '> Single source of truth for all remaining work.',
    '',
    '## Completed Milestones',
    completedFiller,
    '',
    '## Non-Hardware Game & Cloud Tracks',
    '### Gameplay Polish',
    '- [ ] **Add Multi-Player League Brackets:** Support bracketed 4-bay tournament scoring and live bracket board in apps/web/.',
    '  - Wire real-time bracket state updates over WebSocket.',
    '- [ ] **Offline Replay Director Camera:** Record 3D ball trajectory spline for instant slo-mo playback in apps/bay-godot/.',
    '',
    '### Monetization & Venues',
    '- [ ] **Venue Pro Bay Scheduling API:** Add bay reservation windows and automatic kiosk attract-mode handoff.',
    '',
    '## Archived Hardware History',
    completedFiller,
  ].join('\n');

  initGitRepo(repoDir, {
    'docs/BACKLOG.md': backlogMd,
    'docs/STATUS.md': '# Status\n\nAll 59 games present.\n',
  });

  const excerpt = extractOpenBacklogExcerpt(backlogMd, 2400);
  assert.match(excerpt, /Multi-Player League Brackets/);
  assert.match(excerpt, /Offline Replay Director Camera/);
  assert.match(excerpt, /Venue Pro Bay Scheduling API/);
  assert.doesNotMatch(excerpt, /Completed Wave 25/);

  const docs = collectRepoRoadmapDocs(repoDir);
  assert.equal(docs.files[0].relPath, 'docs/BACKLOG.md', 'docs/BACKLOG.md should rank first');
  assert.equal(docs.openChecklists.length, 3);
  assert.equal(docs.openChecklists[0].section, 'Gameplay Polish');
  assert.match(docs.files[0].excerpt, /Multi-Player League Brackets/);
  assert.match(docs.files[0].excerpt, /Venue Pro Bay Scheduling API/);
});

test('selectBacklogIdeationRepos rotates fairly across watched repos and honors focusRepos/ignoreRepos', () => {
  const config = {
    preferences: {
      focusRepos: ['turflight'],
      ignoreRepos: ['archived-repo'],
    },
    backlog: {
      enabled: true,
      ideationEnabled: true,
      ideationReposPerSweep: 2,
      registeredRepos: [
        { path: '/tmp/alpha', name: 'alpha' },
        { path: '/tmp/turflight', name: 'turflight' },
        { path: '/tmp/wakeway', name: 'wakeway' },
        { path: '/tmp/archived-repo', name: 'archived-repo' },
      ],
    },
  };

  // First sweep: never swept -> focusRepos (turflight) first, then alphabetical (alpha)
  const wave1 = selectBacklogIdeationRepos(config, { backlogIdeationCursorByRepo: {} }, { skipDiskCheck: true });
  assert.deepEqual(
    wave1.map((r) => r.name),
    ['turflight', 'alpha'],
  );

  // Second sweep after turflight & alpha were swept -> wakeway (never swept) + turflight (older cursor)
  const wave2 = selectBacklogIdeationRepos(
    config,
    {
      backlogIdeationCursorByRepo: {
        '/tmp/turflight': '2026-12-24T10:00:00.000Z',
        '/tmp/alpha': '2026-12-24T10:01:00.000Z',
      },
    },
    { skipDiskCheck: true },
  );
  assert.deepEqual(
    wave2.map((r) => r.name),
    ['wakeway', 'turflight'],
  );

  // Explicit single-repo targeting
  const single = selectBacklogIdeationRepos(
    config,
    { backlogIdeationCursorByRepo: {} },
    { repo: 'wakeway', skipDiskCheck: true },
  );
  assert.deepEqual(
    single.map((r) => r.name),
    ['wakeway'],
  );
});

test('buildBacklogIdeationRequest and groundBacklogIdeationCandidates produce promotion + missing gap candidates', () => {
  const context = {
    repoContext: {
      repoPath: '/tmp/turflight',
      repoName: 'turflight',
      currentBranch: 'main',
      defaultBranch: 'main',
      testHint: 'cargo test',
      recentCommits: ['abc1234 feat: Rev3 hardware bringup telemetry'],
      activeBranches: [{ name: 'main', subject: 'Rev3 hardware' }],
      worktrees: [],
    },
    roadmapDocs: {
      repoName: 'turflight',
      files: [{ relPath: 'docs/BACKLOG.md', excerpt: '- [ ] Venue Pro Bay Scheduling API' }],
      manifestItems: [],
      openChecklists: [
        { relPath: 'docs/BACKLOG.md', line: 12, section: 'Venues', text: 'Venue Pro Bay Scheduling API' },
      ],
    },
    trackedBacklogItems: [
      {
        id: 'blk_1234',
        key: 'venue-bay-scheduling',
        title: 'Venue Pro Bay Scheduling API',
        status: 'todo',
        priority: 1,
        sourceDoc: 'docs/BACKLOG.md',
        dependsOn: [],
      },
    ],
    recentSessionThemes: ['[branch feat/rev3-dvt] Hardware sensor bringup and IR calibration'],
    existingTitles: ['Rev3 IMU Thermal Drift Guard'],
  };

  const req = buildBacklogIdeationRequest(context, { maxIdeas: 2 });
  assert.match(req.input, /Today's Recent Session Focus in This Repo/);
  assert.match(req.input, /Hardware sensor bringup and IR calibration/);
  assert.match(req.input, /Venue Pro Bay Scheduling API/);

  const grounded = groundBacklogIdeationCandidates(
    [
      {
        originKind: 'backlog_promotion',
        backlogKey: 'venue-bay-scheduling',
        sourceDoc: 'docs/BACKLOG.md',
        title: 'Venue Pro Bay Reservation and Attract-Mode Scheduler',
        ideaSize: 'M',
        impactSummary:
          'Commercial venues currently have no automated way to transition bays between scheduled sessions and attract mode, forcing manual staff resets between bookings.',
        why: 'Venues lose turnover time and staff attention without reservation-aware bay transitions.',
        whatItDoes: [
          'Adds a bay reservation window contract in the venue server',
          'Transitions idle kiosk displays cleanly into attract mode after a reservation ends',
        ],
        checklist: [
          { phase: 'Phase 1', title: 'Define reservation API schema', detail: 'Add window endpoints' },
          { phase: 'Phase 2', title: 'Wire kiosk attract-mode hook', detail: 'Poll schedule cleanly' },
        ],
        technicalNotes:
          "What's new: introduces reservation window endpoints in services/venue-api/src/schedule.rs and kiosk polling in apps/bay-godot/scripts/kiosk_lobby.gd. Verify with cargo test.",
        files: ['services/venue-api/src/schedule.rs', 'apps/bay-godot/scripts/kiosk_lobby.gd'],
      },
      {
        originKind: 'backlog_gap',
        sourceDoc: 'docs/FEATURES.md',
        title: 'Automated Coach Session Summary and Shot-Chart Export',
        ideaSize: 'L',
        impactSummary:
          'Coaches run multi-drill bay sessions without any structured post-session recap for athletes or parents, leaving a high-value retention loop completely absent from the backlog.',
        why: 'Every drill records telemetry but nothing synthesizes a shareable athlete recap.',
        whatItDoes: [
          'Aggregates per-drill accuracy and velocity trends at session end',
          'Generates a shareable summary card and JSON export for coaches',
        ],
        checklist: [
          { title: 'Aggregate session telemetry rollup' },
          { title: 'Render summary card endpoint and test fixtures' },
        ],
        technicalNotes:
          "What's new: adds session_recap.rs aggregator in crates/sim-core/src/ and recap card route in apps/web/src/recap.ts. Verify with cargo test.",
        files: ['crates/sim-core/src/session_recap.rs', 'apps/web/src/recap.ts'],
      },
      {
        originKind: 'backlog_gap',
        title: 'git push main',
        ideaSize: 'XS',
        impactSummary: 'Push commits.',
        technicalNotes: "What's new: run git push.",
        files: [],
      },
    ],
    context,
    { maxIdeas: 2 },
  );

  assert.equal(grounded.length, 2);
  assert.equal(grounded[0].sourceKind, 'backlog');
  assert.equal(grounded[0].angle, 'backlog_promotion');
  assert.equal(grounded[0].backlogItemId, 'blk_1234');
  assert.deepEqual(grounded[0].linkedSessionIds || [], []);
  assert.equal(grounded[1].sourceKind, 'backlog_gap');
  assert.equal(grounded[1].angle, 'backlog_gap');
  assert.equal(grounded[1].category, 'bold_feature');
  assert.deepEqual(grounded[1].linkedSessionIds || [], []);
});

test('runBacklogIdeationSweep mines watched repos even during active hardware sessions and >=3 inbox proposals without mutating backlog', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'turflight');
  initGitRepo(repoDir, {
    'docs/BACKLOG.md': [
      '# Turflight Backlog',
      '- [ ] **Venue Pro Bay Scheduling API:** Automated bay reservation handoff.',
      '- [ ] **League Bracket Leaderboard:** Multi-bay tournament brackets.',
    ].join('\n'),
    'docs/FEATURES.md': '# Features\n\n- Live bay hardware bringup\n',
    'src/index.js': 'export const ok = true;\n',
  });

  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  registerBacklogRepo(repoDir, { statePath, userConfigPath });
  const addRes = addBacklogItem(
    repoDir,
    {
      title: 'Venue Pro Bay Scheduling API',
      summary: 'Automate bay reservations and kiosk attract-mode transitions.',
      technicalNotes: "What's new: add schedule endpoints in src/schedule.js.",
      files: ['src/schedule.js'],
      priority: 1,
    },
    { statePath, userConfigPath },
  );
  assert.equal(addRes.ok, true);

  // Seed 4 active proposals + an active hardware session in turflight (conditions that previously suppressed idle backfill!)
  const now = new Date('2026-12-24T16:00:00.000Z');
  const st = readState(statePath, now);
  st.sessions.push({
    conversationId: 'conv-hardware-today-1234',
    workspaceRoot: repoDir,
    label: 'Hardware bringup Rev3 IR calibration',
    status: 'active',
    lastActivityAt: now.toISOString(),
    observedAt: now.toISOString(),
  });
  for (let i = 1; i <= 4; i += 1) {
    st.proposals.push({
      id: `spec_hw_${i}`,
      fingerprint: `fp_hw_${i}`,
      title: `Hardware proposal ${i}`,
      repoPath: repoDir,
      repoName: 'turflight',
      status: 'proposed',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
  }
  writeState(st, statePath);

  const backlogCountBefore = readState(statePath, now).backlog.repos[fs.realpathSync(repoDir)]?.items?.length ??
    readState(statePath, now).backlog.repos[path.resolve(repoDir)]?.items?.length;
  const backlogFileBefore = fs.readFileSync(path.join(repoDir, 'docs/BACKLOG.md'), 'utf8');

  const agyExecImpl = makeMockAgyExec({
    ideas: [
      {
        originKind: 'backlog_promotion',
        backlogKey: addRes.item.key,
        sourceDoc: 'docs/BACKLOG.md',
        title: 'Venue Pro Bay Scheduling API and Kiosk Attract-Mode Handoff',
        ideaSize: 'M',
        impactSummary:
          'Venues need automated reservation windows so idle bays transition cleanly to attract mode without staff intervention.',
        why: 'Manual bay resets slow commercial turnover.',
        whatItDoes: ['Exposes reservation window schedule API', 'Switches idle bays to attract mode'],
        checklist: [{ title: 'Implement schedule store' }, { title: 'Add kiosk polling tests' }],
        technicalNotes: "What's new: adds src/schedule.js reservation state machine and unit tests.",
        files: ['src/schedule.js'],
      },
      {
        originKind: 'backlog_gap',
        sourceDoc: 'docs/FEATURES.md',
        title: 'Post-Session Coach Recap and Multi-Drill Progression Export',
        ideaSize: 'L',
        impactSummary:
          'Coaches have no unified post-session recap tying drills together, which is missing from both shipped features and the current backlog.',
        why: 'Coaches and parents expect a concrete takeaway after a bay session.',
        whatItDoes: ['Summarizes drill metrics per session', 'Exports shareable JSON/HTML report'],
        checklist: [{ title: 'Build session aggregator' }, { title: 'Add export route & tests' }],
        technicalNotes: "What's new: introduces src/recap.js aggregator and export contract.",
        files: ['src/recap.js'],
      },
    ],
  });
  const fetchImpl = makeMockDecisionsFetch(0.74, 1.3);

  const res = await runBacklogIdeationSweep({
    statePath,
    userConfigPath,
    env: { GEMINI_API_KEY: 'test-key-12345' },
    agyExecImpl,
    existsSyncImpl: () => true,
    fetchImpl,
    now,
  });

  assert.equal(res.ok, true);
  assert.equal(res.addedCount, 2);
  assert.equal(res.promotedCount, 1);
  assert.equal(res.gapCount, 1);
  assert.equal(res.scoredCount, 2);
  assert.equal(fetchImpl.getCalls(), 2);
  assert.equal(agyExecImpl.calls.length, 1);

  const after = readState(statePath, now);
  assert.equal(after.proposals.length, 6, 'both new proposals should land in Inbox');
  const promoted = after.proposals.find((p) => p.angle === 'backlog_promotion');
  const gap = after.proposals.find((p) => p.angle === 'backlog_gap');
  assert.ok(promoted, 'promoted backlog proposal exists');
  assert.ok(gap, 'missing backlog gap proposal exists');
  assert.equal(promoted.status, 'proposed');
  assert.equal(gap.status, 'proposed');
  assert.equal(after.lastBacklogIdeationAt, now.toISOString());
  assert.ok(after.backlogIdeationCursorByRepo[path.resolve(repoDir)] || Object.keys(after.backlogIdeationCursorByRepo).length === 1);

  // Per user choice A3: backlog register & repo BACKLOG.md are NOT mutated
  const backlogCountAfter = after.backlog.repos[fs.realpathSync(repoDir)]?.items?.length ??
    after.backlog.repos[path.resolve(repoDir)]?.items?.length;
  assert.equal(backlogCountAfter, backlogCountBefore);
  assert.equal(fs.readFileSync(path.join(repoDir, 'docs/BACKLOG.md'), 'utf8'), backlogFileBefore);

  // View payload exposes backlogIdeation metadata and clean provenance labels
  assert.equal(res.view.backlogIdeation.intervalMinutes, 240);
  assert.equal(res.view.backlogIdeation.lastRunAt, now.toISOString());
  const gapInView = res.view.activeProposals.find((p) => p.id === gap.id);
  assert.match(gapInView.provenance.codeSource, /Backlog gap/);
});

test('HTTP server /api/backlog/ideate, 4h cadence triggerBacklogIdeation, /api/budget, CLI, hooks, and UI wiring', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'wakeway');
  initGitRepo(repoDir, {
    'docs/BACKLOG.md': '# Wakeway Backlog\n- [ ] **Harbor Fog Weather Shader:** Dynamic coastal fog.',
    'src/app.js': 'export const wakeway = 1;\n',
  });

  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  registerBacklogRepo(repoDir, { statePath, userConfigPath });

  // 1. CLI budget updates backlogIdeationMinutes without losing registeredRepos
  const cliOut = [];
  const codeBudget = await runCli(
    ['budget', '--backlog-ideation-interval', '180', '--backlog-ideation-repos', '3', '--state', statePath, '--config', userConfigPath],
    { stdout: (s) => cliOut.push(s), stderr: () => {}, notify: false },
  );
  assert.equal(codeBudget, 0);
  assert.match(cliOut.join('\n'), /backlogSweep=180m/);
  const cfgAfterBudget = loadConfig({ userConfigPath });
  assert.equal(cfgAfterBudget.backlog.ideationIntervalMinutes, 180);
  assert.equal(cfgAfterBudget.backlog.ideationReposPerSweep, 3);
  assert.equal(cfgAfterBudget.backlog.registeredRepos.length, 1);

  // 2. HTTP server POST /api/backlog/ideate + CSRF + triggerBacklogIdeation cadence
  const agyExecImpl = makeMockAgyExec({
    ideas: [
      {
        originKind: 'backlog_gap',
        sourceDoc: 'docs/BACKLOG.md',
        title: 'Daily Harbor Tide Forecast Preview Overlay',
        ideaSize: 'M',
        impactSummary:
          'Players currently cannot preview incoming tide shifts before committing tug routes, creating a strategic gap missing from the backlog.',
        why: 'Adding a tide forecast gives players meaningful routing foresight.',
        whatItDoes: ['Displays upcoming tide shift timer', 'Highlights affected channel lanes'],
        checklist: [{ title: 'Add tide forecast model' }, { title: 'Render HUD overlay & test' }],
        technicalNotes: "What's new: adds src/tideForecast.js and HUD indicator in src/app.js.",
        files: ['src/tideForecast.js', 'src/app.js'],
      },
    ],
  });
  const fetchImpl = makeMockDecisionsFetch(0.7, 1.4);

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath,
    env: { GEMINI_API_KEY: 'test-key-12345' },
    ambientEnabled: false,
    reconcileOnStartup: false,
    agyExecImpl,
    existsSyncImpl: () => true,
    fetchImpl,
  });

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const { port } = srv.server.address();
  try {
    // Missing CSRF should fail closed with 403
    const badRes = await fetch(`http://127.0.0.1:${port}/api/backlog/ideate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(badRes.status, 403);

    // Valid CSRF triggers manual sweep
    const okRes = await fetch(`http://127.0.0.1:${port}/api/backlog/ideate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ force: true }),
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.addedCount, 1);
    assert.equal(body.gapCount, 1);
    assert.equal(body.view.backlogIdeation.intervalMinutes, 180);

    // Cadence guard: immediately after running, non-forced triggerBacklogIdeation must return false
    assert.equal(srv.triggerBacklogIdeation({ reason: 'cadence' }), false);

    // Unknown repo returns 404
    const notFoundRes = await fetch(`http://127.0.0.1:${port}/api/backlog/ideate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-speculative-csrf': srv.csrfToken,
      },
      body: JSON.stringify({ force: true, repo: 'nonexistent-repo' }),
    });
    assert.equal(notFoundRes.status, 404);
  } finally {
    await srv.close();
  }

  // 3. Hook fallback cadence: spawns backlog-ideate only once interval has elapsed
  const spawned = [];
  const spawnFn = (_exe, args) => {
    spawned.push(args);
    return { on() {}, unref() {} };
  };
  const recentHookRes = await handleHookEvent(
    'stop',
    JSON.stringify({ conversation_id: 'conv-hook-test-1', workspace_root: repoDir, fully_idle: true }),
    {
      statePath,
      userConfigPath,
      env: { GEMINI_API_KEY: 'test-key-12345' },
      notify: false,
      spawnFn,
      now: new Date(Date.now() + 30 * 60_000), // only 30m later (< 180m)
    },
  );
  assert.equal(recentHookRes.spawnedBacklogIdeation, false);

  const overdueHookRes = await handleHookEvent(
    'stop',
    JSON.stringify({ conversation_id: 'conv-hook-test-2', workspace_root: repoDir, fully_idle: true }),
    {
      statePath,
      userConfigPath,
      env: { GEMINI_API_KEY: 'test-key-12345' },
      notify: false,
      spawnFn,
      now: new Date(Date.now() + 4 * 60 * 60_000), // 4h later (> 180m)
    },
  );
  assert.equal(overdueHookRes.spawnedBacklogIdeation, true);
  assert.ok(spawned.some((args) => args.includes('backlog-ideate')));

  // 4. UI markup & inline script sanity check
  const uiHtml = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  assert.match(uiHtml, /id="btn-wg-ideate"/);
  assert.match(uiHtml, /id="btn-backlog-ideate-menu"/);
  assert.match(uiHtml, /Find ideas/);
  assert.match(uiHtml, /id="cap-backlog-ideation-interval"/);
  assert.match(uiHtml, /\/api\/backlog\/ideate/);
  assert.match(uiHtml, /backlog_gap/);
  const scriptMatches = Array.from(uiHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi));
  assert.ok(scriptMatches.length > 0);
  for (const m of scriptMatches) {
    if (m[1].trim()) {
      assert.doesNotThrow(() => new Function(m[1]), 'inline UI script must parse without syntax errors');
    }
  }
});

test('runBacklogIdeationSweep deterministically promotes existing unblocked backlog items even when daily ideation call cap is exhausted', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'turflight');
  initGitRepo(repoDir, {
    'docs/BACKLOG.md': [
      '# Turflight Backlog',
      '## Cloud & Venues',
      '- [ ] **Venue Pro Bay Reservation Scheduler:** Automatically switch bays between booked sessions and attract mode.',
    ].join('\n'),
  });
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  registerBacklogRepo(repoDir, { statePath, userConfigPath });
  saveUserConfig({ budget: { dailyIdeatorCalls: 1 } }, userConfigPath);

  const now = new Date('2026-12-24T18:00:00.000Z');
  const st = readState(statePath, now);
  st.dailyUsage.ideatorCalls = 1; // daily ideation cap already reached!
  writeState(st, statePath);

  const agyExecImpl = makeMockAgyExec({ ideas: [] });
  const fetchImpl = makeMockDecisionsFetch(0.75, 1.2);
  const res = await runBacklogIdeationSweep({
    statePath,
    userConfigPath,
    env: { GEMINI_API_KEY: 'test-key-12345' },
    agyExecImpl,
    existsSyncImpl: () => true,
    fetchImpl,
    now,
  });

  assert.equal(agyExecImpl.calls.length, 0, 'should not invoke LLM ideation when daily cap is exhausted');
  assert.equal(res.ok, true);
  assert.equal(res.status, 'partial');
  assert.equal(res.addedCount, 1, 'should still deterministically promote open backlog item');
  assert.equal(res.promotedCount, 1);
  assert.equal(res.gapCount, 0);
  assert.match(res.error, /Daily ideation call cap reached/);
  assert.match(res.summary, /gap skipped: daily cap/);
  assert.equal(res.view.backlogIdeation.nextRepoName, 'turflight');
});

test('12-sweep round-robin rotation is mathematically fair (8/8/8 across 3 repos) even with empty repo & capped ideation, and 4h cadence still fires when ideation cap is exhausted', async () => {
  const tmp = makeTempDir();
  const repoA = path.join(tmp, 'freightfloor');
  const repoB = path.join(tmp, 'turflight');
  const repoC = path.join(tmp, 'wakeway');
  initGitRepo(repoA, { 'docs/BACKLOG.md': '# A\n- [ ] **Alpha Feature One:** Build alpha.\n' });
  initGitRepo(repoB, { 'docs/BACKLOG.md': '# B\n- [ ] **Beta Feature One:** Build beta.\n' });
  initGitRepo(repoC, { 'README.md': '# C (no open backlog items)\n' });

  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  registerBacklogRepo(repoA, { statePath, userConfigPath });
  registerBacklogRepo(repoB, { statePath, userConfigPath });
  registerBacklogRepo(repoC, { statePath, userConfigPath });
  saveUserConfig({ budget: { dailyIdeatorCalls: 1 } }, userConfigPath);

  const baseNow = new Date('2026-12-25T00:00:00.000Z');
  const st0 = readState(statePath, baseNow);
  st0.dailyUsage.ideatorCalls = 1; // daily ideation cap exhausted
  writeState(st0, statePath);

  const fetchImpl = makeMockDecisionsFetch(0.7, 1.3);
  const counts = { freightfloor: 0, turflight: 0, wakeway: 0 };
  for (let i = 0; i < 12; i += 1) {
    const res = await runBacklogIdeationSweep({
      statePath,
      userConfigPath,
      env: { GEMINI_API_KEY: 'test-key-12345' },
      agyExecImpl: makeMockAgyExec({ ideas: [] }),
      existsSyncImpl: () => true,
      fetchImpl,
      now: new Date(baseNow.getTime() + (i + 1) * 5 * 60 * 60_000),
    });
    for (const r of res.sweptRepos) counts[r.repoName] += 1;
  }
  assert.deepEqual(counts, { freightfloor: 8, turflight: 8, wakeway: 8 });

  // Cadence check under exhausted daily ideation cap: BOTH server triggerBacklogIdeation AND hook fallback must schedule!
  const stOverdue = readState(statePath, new Date());
  stOverdue.dailyUsage.ideatorCalls = 1;
  stOverdue.lastBacklogIdeationAt = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
  writeState(stOverdue, statePath);

  const srv = createSpeculativeServer({
    statePath,
    userConfigPath,
    env: { GEMINI_API_KEY: 'test-key-12345' },
    ambientEnabled: false,
    reconcileOnStartup: false,
    agyExecImpl: makeMockAgyExec({ ideas: [] }),
    existsSyncImpl: () => true,
    fetchImpl,
  });
  try {
    assert.equal(
      srv.triggerBacklogIdeation({ reason: 'cadence' }),
      true,
      'server 4h cadence must still fire in promotion-only mode when daily ideation cap is exhausted',
    );
  } finally {
    await srv.close();
  }

  const spawned = [];
  const hookRes = await handleHookEvent(
    'stop',
    JSON.stringify({ conversation_id: 'conv-capped-cadence', workspace_root: repoB, fully_idle: true }),
    {
      statePath,
      userConfigPath,
      env: { GEMINI_API_KEY: 'test-key-12345' },
      notify: false,
      spawnFn: (_exe, args) => {
        spawned.push(args);
        return { on() {}, unref() {} };
      },
      now: new Date(),
    },
  );
  assert.equal(hookRes.spawnedBacklogIdeation, true, 'hook fallback 4h cadence must still fire when ideation cap is exhausted');
  assert.ok(spawned.some((a) => a.includes('backlog-ideate')));
});

test('non-blocking polish: filters In Progress / bare heading checklists, advances cursor on LLM error, and skips auto-cadence when Inbox is near 40-item cap', async () => {
  const tmp = makeTempDir();
  const repoDir = path.join(tmp, 'turflight');
  initGitRepo(repoDir, {
    'docs/BACKLOG.md': [
      '# Turflight Backlog',
      '- [ ] **Land Skill Drills Polish** *(In Progress in .worktrees/skill-drills)*: active branch.',
      '- [ ] App Store Connect & compliance',
      '- [ ] **Venue Pro Automated Attract Mode:** Switch idle kiosks cleanly into attract mode between bookings.',
    ].join('\n'),
  });
  const statePath = path.join(tmp, 'state.json');
  const userConfigPath = path.join(tmp, 'config.json');
  registerBacklogRepo(repoDir, { statePath, userConfigPath });

  // 1. Failing LLM still advances cursor and falls back to clean backlog promotion (skipping In Progress & App Store Connect)
  const failingAgy = async () => ({ exitCode: 1, stdout: '', stderr: 'transient agy error' });
  const fetchImpl = makeMockDecisionsFetch(0.74, 1.3);
  const now = new Date('2026-12-25T10:00:00.000Z');
  const res = await runBacklogIdeationSweep({
    statePath,
    userConfigPath,
    env: { GEMINI_API_KEY: 'test-key-12345' },
    agyExecImpl: failingAgy,
    existsSyncImpl: () => true,
    fetchImpl,
    now,
  });
  assert.equal(res.addedCount, 1);
  assert.equal(res.proposals[0].title, 'Venue Pro Automated Attract Mode');
  assert.ok(
    Object.keys(readState(statePath, now).backlogIdeationCursorByRepo).length === 1,
    'cursor must advance even when LLM ideation fails',
  );

  // 2. Non-forced cadence sweep skips when Inbox already has >= 38 proposed items so session ideas are not evicted
  const stFull = readState(statePath, now);
  for (let i = 0; i < 38; i += 1) {
    stFull.proposals.push({
      id: `spec_sess_${i}`,
      fingerprint: `fp_sess_${i}`,
      title: `Session idea ${i}`,
      repoPath: repoDir,
      repoName: 'turflight',
      status: 'proposed',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
  }
  writeState(stFull, statePath);
  const resFull = await runBacklogIdeationSweep({
    statePath,
    userConfigPath,
    env: { GEMINI_API_KEY: 'test-key-12345' },
    agyExecImpl: makeMockAgyExec({ ideas: [] }),
    existsSyncImpl: () => true,
    fetchImpl,
    now,
  });
  assert.equal(resFull.skipped, true);
  assert.equal(resFull.skippedReason, 'inbox_full');
});
