import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { writeState, saveUserConfig, readState } from '../scripts/ledger.mjs';
import {
  buildDiscussionPrompt,
  buildSpeculativePrompt,
  drainBuildQueue,
  enqueueSpeculativeBuild,
  launchSpeculativeBuild,
  refineSpeculativeProposal,
  resumeSpeculativeBuild,
  sanitizeUserInstructions,
  startProposalDiscussion,
} from '../scripts/runner.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_INDEX_PATH = path.resolve(__dirname, '..', 'ui', 'index.html');

function makeTempDir(prefix = 'spec-mod-discuss-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createTempGitRepo(baseDir, name = 'demo-repo') {
  const repoDir = path.join(baseDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe' });
  return repoDir;
}

function seedState(tempDir, repoDir, proposalOverrides = {}) {
  const statePath = path.join(tempDir, 'state.json');
  const userConfigPath = path.join(tempDir, 'config.json');
  saveUserConfig(
    {
      mode: 'propose',
      budget: {
        maxConcurrentBuilds: 2,
        dailyTokenEstimateCap: 400000,
      },
      ideator: { enabled: true },
    },
    userConfigPath,
  );
  const nowIso = '2026-12-22T17:00:00.000Z';
  const proposal = {
    id: 'prop-1',
    slug: 'shot-freeze-sandbox',
    title: 'Interactive Shot-Freeze Counterfactual Physics Sandbox',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    status: 'proposed',
    ideaSize: 'L',
    impactSummary:
      'Let coaches freeze a missed shot trajectory and scrub launch angle, spin, or velocity on the impact screen.',
    technicalNotes:
      'Add counterfactual replay mode in app.js with full launch, spin, and wind sliders.',
    challengeNote: 'Requires deterministic side-effect-free step functions.',
    files: ['app.js'],
    createdAt: nowIso,
    proposedAt: nowIso,
    updatedAt: nowIso,
    ...proposalOverrides,
  };
  writeState(
    {
      mode: 'propose',
      proposals: [proposal],
    },
    statePath,
  );
  return { statePath, userConfigPath, proposal };
}

function makeMockLsFetch(conversationIds = ['conv-disc-1111', 'conv-disc-2222']) {
  const calls = [];
  let idx = 0;
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init?.method || 'GET', body });
    const convId = conversationIds[Math.min(idx, conversationIds.length - 1)];
    idx += 1;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ conversation: { id: convId } }),
    };
  };
  return { fetchImpl, calls };
}

test('sanitizeUserInstructions trims, collapses blank lines, scrubs secrets, and caps length', () => {
  const fakeKey = `AIza${'A'.repeat(35)}`;
  const cleaned = sanitizeUserInstructions(`  Use golf mode only.\r\n\r\n\r\nKey: ${fakeKey}  `);
  assert.ok(cleaned.includes('Use golf mode only.'));
  assert.ok(!cleaned.includes(fakeKey), 'Must scrub Google API key patterns');
  assert.ok(!cleaned.includes('\n\n\n'), 'Must collapse excessive newlines');

  const huge = sanitizeUserInstructions('x'.repeat(5000));
  assert.equal(huge.length, 2000);
  assert.equal(sanitizeUserInstructions('   \n  '), '');
  assert.equal(sanitizeUserInstructions(null), '');
});

test('Tier 1a: build and queue persist userInstructions and inject highest-priority modifications into prompt and brief', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = createTempGitRepo(tmp);
    const { statePath, userConfigPath } = seedState(tmp, repoDir);

    const instructions = 'Start with golf mode only, skip wind/drag sliders, and keep app.js pure.';
    const res = await launchSpeculativeBuild('prop-1', {
      statePath,
      userConfigPath,
      instructions,
      dispatchConversation: false,
    });

    assert.equal(res.ok, true);
    assert.equal(res.proposal.userInstructions, instructions);
    assert.ok(res.handoffPrompt.includes('User modifications (HIGHEST PRIORITY'));
    assert.ok(res.handoffPrompt.includes(instructions));
    const briefContent = fs.readFileSync(res.briefPath, 'utf8');
    assert.ok(briefContent.includes('## User Modifications (Highest Priority)'));
    assert.ok(briefContent.includes(instructions));

    // Also verify queued proposals preserve userInstructions through enqueue -> drain
    const { statePath: qState, userConfigPath: qCfg } = seedState(
      path.join(tmp, 'q-case'),
      repoDir,
      { id: 'prop-q', slug: 'queued-mod' },
    );
    const qNote = 'Limit scope to CLI flag parsing only.';
    const qRes = enqueueSpeculativeBuild('prop-q', {
      statePath: qState,
      userConfigPath: qCfg,
      instructions: qNote,
    });
    assert.equal(qRes.ok, true);
    assert.equal(qRes.proposal.userInstructions, qNote);

    const drainRes = await drainBuildQueue({
      statePath: qState,
      userConfigPath: qCfg,
      dispatchConversation: false,
    });
    assert.equal(drainRes.launchedCount, 1);
    assert.ok(drainRes.launched[0].handoffPrompt.includes(qNote));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tier 1b: refineSpeculativeProposal runs 1-shot headless ideator rewrite and updates proposal fields & tokens', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = createTempGitRepo(tmp);
    const { statePath, userConfigPath } = seedState(tmp, repoDir);

    let capturedModel = '';
    const agyExecImpl = async ({ model, prompt }) => {
      capturedModel = model;
      assert.ok(prompt.includes('Golf mode only, drop wind sliders'));
      return {
        stdout: JSON.stringify({
          response: JSON.stringify({
            title: 'Golf-Only Shot-Freeze Trajectory Scrubbing',
            impactSummary:
              'Lets golf coaches freeze a missed swing trajectory and scrub launch angle and spin without wind complexity.',
            technicalNotes:
              'Store initial launch angle and spin in app.js and recompute deterministic arc for golf mode only.',
            challengeNote: 'Needs deterministic golf step function isolated from live mode.',
            ideaSize: 'S',
            files: ['app.js', '.ast-graph/ignore-me.db'],
            testHint: 'node --test app.test.js',
            changeSummary: 'Scoped down from all-sports L to golf-only S and dropped wind sliders.',
          }),
          usage: { input_tokens: 420, output_tokens: 180 },
        }),
        exitCode: 0,
      };
    };

    const res = await refineSpeculativeProposal('prop-1', 'Golf mode only, drop wind sliders', {
      statePath,
      userConfigPath,
      agyExecImpl,
    });
    assert.equal(res.ok, true);
    assert.match(capturedModel, /low$/);
    assert.equal(res.proposal.title, 'Golf-Only Shot-Freeze Trajectory Scrubbing');
    assert.equal(res.proposal.ideaSize, 'S');
    assert.deepEqual(res.proposal.files, ['app.js']);
    assert.equal(res.proposal.userInstructions, 'Golf mode only, drop wind sliders');
    assert.equal(res.proposal.refinement.count, 1);
    assert.equal(res.proposal.refinement.previousSize, 'L');
    assert.match(res.proposal.refinement.changeSummary, /golf-only S/i);

    const saved = readState(statePath);
    assert.equal(saved.dailyUsage.ideationTokensUsed, 600);
    assert.equal(saved.dailyUsage.tokensUsed, 600);

    // Reject empty instructions
    const emptyRes = await refineSpeculativeProposal('prop-1', '   ', {
      statePath,
      userConfigPath,
      agyExecImpl,
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.code, 'EMPTY_INSTRUCTIONS');

    // Fail closed when ideator is disabled
    saveUserConfig({ mode: 'propose', ideator: { enabled: false } }, userConfigPath);
    const disabledRes = await refineSpeculativeProposal('prop-1', 'Make it smaller', {
      statePath,
      userConfigPath,
      agyExecImpl,
    });
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledRes.code, 'IDEATOR_DISABLED');

    // Sanitize raw CLI stderr/temp paths on failure
    saveUserConfig({ mode: 'propose', ideator: { enabled: true } }, userConfigPath);
    const cliErrRes = await refineSpeculativeProposal('prop-1', 'Make it smaller', {
      statePath,
      userConfigPath,
      agyExecImpl: async () => ({
        stdout: '',
        stderr: 'agy --json-schema /var/folders/tmp/schema-123.json failed',
        exitCode: 1,
      }),
    });
    assert.equal(cliErrRes.ok, false);
    assert.equal(cliErrRes.code, 'REFINE_FAILED');
    assert.equal(cliErrRes.error.includes('/var/folders'), false);
    assert.equal(cliErrRes.error.includes('--json-schema'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tier 1c: resumeSpeculativeBuild revises a ready_branch in place, clears stale mergeReadiness, and dispatches builder', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = createTempGitRepo(tmp);
    const { statePath, userConfigPath } = seedState(tmp, repoDir);

    const built = await launchSpeculativeBuild('prop-1', {
      statePath,
      userConfigPath,
      dispatchConversation: false,
    });
    assert.equal(built.ok, true);

    // Simulate a ready_branch state with prior commit + mergeReadiness
    fs.writeFileSync(path.join(built.worktreePath, 'app.js'), 'export const value = 2;\n', 'utf8');
    execFileSync('git', ['add', 'app.js'], { cwd: built.worktreePath, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'initial speculative impl'], {
      cwd: built.worktreePath,
      stdio: 'pipe',
    });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: built.worktreePath,
      encoding: 'utf8',
    }).trim();

    const cur = readState(statePath);
    cur.proposals[0].status = 'ready_branch';
    cur.proposals[0].build.verifiedAt = '2026-12-22T17:05:00.000Z';
    cur.proposals[0].build.headCommit = headSha;
    cur.proposals[0].build.mergeReadiness = {
      clean: true,
      baseBranch: 'main',
      headCommit: headSha,
      commitsAhead: 1,
    };
    writeState(cur, statePath);

    // Bare resume without instructions on ready_branch must fail closed
    const bareRes = await resumeSpeculativeBuild('prop-1', {
      statePath,
      userConfigPath,
      dispatchConversation: false,
    });
    assert.equal(bareRes.ok, false);
    assert.equal(bareRes.code, 'NOT_BUILDING');

    // Revise ready_branch with instructions
    const { fetchImpl, calls } = makeMockLsFetch(['conv-revise-9999']);
    const revRes = await resumeSpeculativeBuild('prop-1', {
      statePath,
      userConfigPath,
      instructions: 'Export value = 3 and add a JSDoc comment.',
      requireInstructions: true,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45123',
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      },
      fetchImpl,
    });

    assert.equal(revRes.ok, true);
    assert.equal(revRes.revised, true);
    assert.equal(revRes.reopenedFromReady, true);
    assert.equal(revRes.proposal.status, 'building');
    assert.equal(revRes.proposal.build.mergeReadiness, undefined);
    assert.equal(revRes.proposal.build.headCommit, undefined);
    assert.equal(revRes.proposal.build.revisionCount, 1);
    assert.equal(revRes.proposal.build.lastRevisionInstructions, 'Export value = 3 and add a JSDoc comment.');
    assert.equal(revRes.conversationId, 'conv-revise-9999');
    assert.equal(calls.length, 1);
    const dispatchedPrompt = calls[0].body.prompt[0].text;
    assert.ok(dispatchedPrompt.includes('Revise speculative branch:'));
    assert.ok(dispatchedPrompt.includes('Export value = 3 and add a JSDoc comment.'));
    assert.ok(dispatchedPrompt.includes('initial speculative impl'));

    // Immediate duplicate identical revision must be rejected with DUPLICATE_REVISION (no double token charge)
    const dupRes = await resumeSpeculativeBuild('prop-1', {
      statePath,
      userConfigPath,
      instructions: 'Export value = 3 and add a JSDoc comment.',
      requireInstructions: true,
      dispatchConversation: false,
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.code, 'DUPLICATE_REVISION');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tier 2: startProposalDiscussion dispatches plan-only Antigravity chat, reuses existing session, and fails closed with handoffPrompt when LS unavailable', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = createTempGitRepo(tmp);
    const { statePath, userConfigPath } = seedState(tmp, repoDir);

    // 1. Unavailable LS fails closed with copyable handoffPrompt and zero worktree creation
    const unavailableRes = await startProposalDiscussion('prop-1', {
      statePath,
      userConfigPath,
      instructions: 'Should we do golf only first?',
      env: {},
    });
    assert.equal(unavailableRes.ok, false);
    assert.equal(unavailableRes.code, 'DISPATCH_UNAVAILABLE');
    assert.ok(unavailableRes.handoffPrompt.includes('Discussion & planning ONLY'));
    assert.ok(unavailableRes.handoffPrompt.includes('Should we do golf only first?'));
    assert.equal(fs.existsSync(path.join(repoDir, '.worktrees')), false);

    // 2. Dispatched LS conversation stores discussion metadata and reuses on second click
    const { fetchImpl, calls } = makeMockLsFetch(['conv-disc-1111', 'conv-disc-2222']);
    const lsEnv = {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45123',
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    };
    const disc1 = await startProposalDiscussion('prop-1', {
      statePath,
      userConfigPath,
      instructions: 'Compare modal vs overlay UX',
      env: lsEnv,
      fetchImpl,
    });
    assert.equal(disc1.ok, true);
    assert.equal(disc1.alreadyExists, false);
    assert.equal(disc1.conversationId, 'conv-disc-1111');
    assert.equal(disc1.chatUrl, 'conversation://conv-disc-1111');
    assert.equal(disc1.proposal.status, 'proposed');
    assert.equal(disc1.proposal.discussion.conversationId, 'conv-disc-1111');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].body.title.startsWith('Discuss: '));
    assert.equal(calls[0].body.model, undefined, 'Discussions should use Antigravity default model unless discussionModel configured');
    assert.deepEqual(calls[0].body.tags, ['speculative-dev', 'speculative-discussion']);
    assert.ok(calls[0].body.prompt[0].text.includes('Compare modal vs overlay UX'));

    // Repeat call without new instructions reuses existing conversation without calling LS again
    const discReuse = await startProposalDiscussion('prop-1', {
      statePath,
      userConfigPath,
      env: lsEnv,
      fetchImpl,
    });
    assert.equal(discReuse.ok, true);
    assert.equal(discReuse.alreadyExists, true);
    assert.equal(discReuse.conversationId, 'conv-disc-1111');
    assert.equal(calls.length, 1);

    // Explicit newSession starts a second discussion and archives the first
    const disc2 = await startProposalDiscussion('prop-1', {
      statePath,
      userConfigPath,
      newSession: true,
      env: lsEnv,
      fetchImpl,
    });
    assert.equal(disc2.ok, true);
    assert.equal(disc2.alreadyExists, false);
    assert.equal(disc2.conversationId, 'conv-disc-2222');
    assert.deepEqual(disc2.proposal.discussion.previousConversationIds, ['conv-disc-1111']);
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('HTTP server API exposes /build (instructions), /refine, /revise, and /discuss with CSRF and validation', async () => {
  const tmp = makeTempDir();
  const repoDir = createTempGitRepo(tmp);
  const { statePath, userConfigPath } = seedState(tmp, repoDir);
  const { fetchImpl } = makeMockLsFetch(['conv-http-disc-1', 'conv-http-rev-2']);

  const server = createSpeculativeServer({
    port: 0,
    statePath,
    userConfigPath,
    ambient: false,
    buildPoll: false,
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45999',
      ANTIGRAVITY_CSRF_TOKEN: 'ls-csrf',
    },
    fetchImpl,
    refineImpl: async (proposal, instructions) => ({
      ok: true,
      status: 'ok',
      model: 'gemini-4-hydrogen-low',
      refined: {
        title: `${proposal.title} (Golf MVP)`,
        impactSummary: 'Golf-only counterfactual scrub MVP.',
        technicalNotes: 'Update app.js for golf-only counterfactual replay.',
        challengeNote: 'Keep step pure.',
        ideaSize: 'S',
        files: ['app.js'],
        testHint: '',
        changeSummary: `Applied: ${instructions}`,
      },
      usage: { inputTokens: 100, outputTokens: 50 },
    }),
  });

  try {
    await new Promise((r) => server.server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
    const htmlRes = await fetch(`${baseUrl}/`);
    const htmlBody = await htmlRes.text();
    const csrfMatch = htmlBody.match(/name="speculative-csrf" content="([^"]+)"/);
    assert.ok(csrfMatch, 'Expected CSRF token in served HTML');
    const csrf = csrfMatch[1];

    const post = async (route, body) => {
      const res = await fetch(`${baseUrl}${route}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': csrf,
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };

    // Invalid instructions type -> 400
    const badType = await post('/api/proposals/prop-1/refine', { instructions: 123 });
    assert.equal(badType.status, 400);

    // Refine -> 200
    const ref = await post('/api/proposals/prop-1/refine', { instructions: 'Golf MVP only' });
    assert.equal(ref.status, 200);
    assert.equal(ref.data.ok, true);
    assert.equal(ref.data.proposal.ideaSize, 'S');
    assert.match(ref.data.proposal.title, /Golf MVP/);

    // Discuss -> 200
    const disc = await post('/api/proposals/prop-1/discuss', { instructions: 'Check API shape' });
    assert.equal(disc.status, 200);
    assert.equal(disc.data.ok, true);
    assert.equal(disc.data.conversationId, 'conv-http-disc-1');
    assert.equal(disc.data.chatUrl, 'conversation://conv-http-disc-1');

    // Build with instructions -> 200
    const bld = await post('/api/proposals/prop-1/build', {
      instructions: 'Skip UI polish for now',
      dispatchConversation: false,
    });
    assert.equal(bld.status, 200);
    assert.equal(bld.data.ok, true);
    assert.equal(bld.data.proposal.userInstructions, 'Skip UI polish for now');

    // Revise with empty instructions -> 400
    const badRev = await post('/api/proposals/prop-1/revise', { instructions: '  ' });
    assert.equal(badRev.status, 400);

    // Revise active idle build -> 200
    const rev = await post('/api/proposals/prop-1/revise', {
      instructions: 'Add JSDoc to exported value',
    });
    assert.equal(rev.status, 200);
    assert.equal(rev.data.ok, true);
    assert.equal(rev.data.revised, true);
    assert.equal(rev.data.conversationId, 'conv-http-rev-2');
  } finally {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI supports build --instructions, refine, revise, and discuss subcommands', async () => {
  const tmp = makeTempDir();
  try {
    const repoDir = createTempGitRepo(tmp);
    const { statePath, userConfigPath } = seedState(tmp, repoDir);
    const { fetchImpl } = makeMockLsFetch(['conv-cli-disc-1', 'conv-cli-rev-2']);
    const lsEnv = {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:45888',
      ANTIGRAVITY_CSRF_TOKEN: 'cli-csrf',
    };

    const run = async (argv, extraIo = {}) => {
      const out = [];
      const err = [];
      const code = await runCli(
        [...argv, '--state', statePath, '--config', userConfigPath],
        {
          stdout: (s) => out.push(s),
          stderr: (s) => err.push(s),
          notify: false,
          env: lsEnv,
          fetchImpl,
          ...extraIo,
        },
      );
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    const ref = await run(['refine', 'prop-1', '--instructions', 'Golf only', '--json'], {
      agyExecImpl: async () => ({
        stdout: JSON.stringify({
          response: JSON.stringify({
            title: 'Golf Shot Freeze',
            impactSummary: 'Golf-only trajectory freeze for quick feedback.',
            technicalNotes: 'Update app.js for golf-only replay.',
            ideaSize: 'S',
            files: ['app.js'],
            changeSummary: 'Scoped to golf only.',
          }),
          usage: { input_tokens: 80, output_tokens: 40 },
        }),
        exitCode: 0,
      }),
    });
    assert.equal(ref.code, 0, ref.stderr);
    const refJson = JSON.parse(ref.stdout);
    assert.equal(refJson.ok, true);
    assert.equal(refJson.ideaSize, 'S');

    const disc = await run(['discuss', 'prop-1', '--instructions', 'Check tradeoffs', '--json']);
    assert.equal(disc.code, 0, disc.stderr);
    const discJson = JSON.parse(disc.stdout);
    assert.equal(discJson.chatUrl, 'conversation://conv-cli-disc-1');

    const bld = await run([
      'build',
      'prop-1',
      '--instructions',
      'Keep diff tiny',
      '--no-dispatch',
      '--json',
    ]);
    assert.equal(bld.code, 0, bld.stderr);
    assert.equal(JSON.parse(bld.stdout).ok, true);

    const rev = await run(['revise', 'prop-1', '--instructions', 'Also export helper', '--json']);
    assert.equal(rev.code, 0, rev.stderr);
    const revJson = JSON.parse(rev.stdout);
    assert.equal(revJson.ok, true);
    assert.equal(revJson.revised, true);
    assert.equal(revJson.conversationId, 'conv-cli-rev-2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('UI drawer includes auto-sizing modification box, Refine/Apply/Discuss actions, and SSE-safe focus restore', () => {
  const html = fs.readFileSync(UI_INDEX_PATH, 'utf8');
  assert.match(html, /\.drawer-body > \* \{\s*flex-shrink:\s*0;/);
  assert.match(html, /\.drawer-guidance-details\s*\{[^}]*flex-shrink:\s*0;/);
  assert.doesNotMatch(html, /\.drawer-guidance-details\s*\{[^}]*overflow:\s*hidden;/);
  assert.doesNotMatch(html, /\.drawer-guidance-details\s*>\s*summary::after/);
  assert.match(html, /\.drawer-path-row > button,\s*\.drawer-path-row > a \{\s*flex-shrink:\s*0;/);
  assert.match(html, /\.drawer-guidance-textarea\s*\{[^}]*field-sizing:\s*content;/);
  assert.match(html, /GUIDANCE_DRAFTS_STORAGE_KEY/);
  assert.match(html, /Worktree ready/);
  assert.equal(html.includes('Discuss in chat'), false, 'Should not duplicate Discuss button inside guidance box');
  assert.match(html, /function buildProposalGuidanceSection\(/);
  assert.match(html, /function resolveDiscussionChatUrl\(/);
  assert.match(html, /data-guidance-for/);
  assert.match(html, /data-action': 'refine-proposal'/);
  assert.match(html, /data-action': 'revise-proposal'/);
  assert.match(html, /data-action': 'discuss-proposal'/);
  assert.match(html, /Build with changes/);
  assert.match(html, /Modify before building/);
  assert.match(html, /Request changes/);
  assert.match(html, /Open discussion/);

  // Ensure buildDiscussionPrompt includes key guardrails
  const prompt = buildDiscussionPrompt(
    {
      title: 'Test Idea',
      repoName: 'demo',
      impactSummary: 'Helpful summary',
      technicalNotes: 'Touch app.js',
      files: ['app.js'],
    },
    {},
    { instructions: 'Only support mode A' },
  );
  assert.ok(prompt.includes('Discussion & planning ONLY'));
  assert.ok(prompt.includes('Only support mode A'));
});
