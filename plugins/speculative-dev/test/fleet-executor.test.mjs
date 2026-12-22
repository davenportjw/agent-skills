import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  classifyProposalForFleet,
  normalizeExecutorConfig,
  resolveRepoKeyHint,
  selectFleetWorkerForProposal,
} from '../scripts/fleet-executor.mjs';
import { writeState, emptyState, saveUserConfig } from '../scripts/ledger.mjs';
import {
  discardProposal,
  flushWorktreeForProposalAsync,
  launchSpeculativeBuild,
  pollActiveBuildsAndDrain,
  updateSpeculativeBudget,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';

function makeTempDir(prefix = 'spec-fleet-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTempRepo() {
  const dir = makeTempDir('spec-fleet-repo-');
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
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
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const value = 1;\n', 'utf8');
  git(['add', 'index.mjs']);
  git(['commit', '-m', 'init']);
  return dir;
}

function seedProposalState(statePath, userConfigPath, proposal, executorConfig = { mode: 'hybrid' }) {
  saveUserConfig({ mode: 'propose', executor: executorConfig }, userConfigPath);
  const st = emptyState(new Date('2026-12-22T12:00:00Z'));
  st.proposals = [proposal];
  writeState(st, statePath);
}

test('classifyProposalForFleet routes Linux toolchains to fleet and keeps Godot/macOS local', () => {
  const cfg = normalizeExecutorConfig({ mode: 'hybrid', fleetOS: 'linux', localOnlyRepoPatterns: ['bay-kiosk'] });

  const nodeProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/web-app',
      files: ['src/app.ts', 'test/app.test.ts'],
      testHint: 'npm test',
    },
    '/tmp/web-app',
    cfg,
  );
  assert.equal(nodeProp.eligible, true);
  assert.equal(nodeProp.requiredOS, 'linux');
  assert.deepEqual(nodeProp.requiredTags, ['node']);

  const pyProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/ml-tools',
      files: ['scripts/report.py'],
      testHint: 'uv run pytest',
    },
    '/tmp/ml-tools',
    cfg,
  );
  assert.equal(pyProp.eligible, true);
  assert.deepEqual(pyProp.requiredTags, ['python']);

  const godotProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/golf-game',
      files: ['apps/bay-godot/scripts/stage.gd'],
      testHint: 'godot --headless',
    },
    '/tmp/golf-game',
    cfg,
  );
  assert.equal(godotProp.eligible, false);
  assert.match(godotProp.reason, /\.gd/);

  const repoPatternProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/bay-kiosk-app',
      files: ['src/index.ts'],
    },
    '/tmp/bay-kiosk-app',
    cfg,
  );
  assert.equal(repoPatternProp.eligible, false);
  assert.match(repoPatternProp.reason, /localOnlyRepoPatterns/);

  // Directory-only Godot path without file extension must stay local.
  const godotDirProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/turflight',
      files: ['apps/bay-godot/scripts/', 'apps/ml-forge/src/views/evalDeployView.ts'],
      testHint: 'npm test',
    },
    '/tmp/turflight',
    cfg,
  );
  assert.equal(godotDirProp.eligible, false);
  assert.match(godotDirProp.reason, /bay-godot/);

  // Root Godot project manifest (project.godot) must stay local.
  const godotProjectProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/turflight',
      files: ['project.godot'],
    },
    '/tmp/turflight',
    cfg,
  );
  assert.equal(godotProjectProp.eligible, false);
  assert.match(godotProjectProp.reason, /\.godot/);

  // Non-Godot directory files whose filename happens to contain "godot" stay fleet-eligible.
  const godotBridgeProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/turflight',
      files: ['src/godotBridge.ts', 'tools/export_godot_assets.py'],
      testHint: 'npm test',
    },
    '/tmp/turflight',
    cfg,
  );
  assert.equal(godotBridgeProp.eligible, true);
  assert.deepEqual(godotBridgeProp.requiredTags, ['node', 'python']);

  // Directory-only Rust crate path must infer rust toolchain, and fleetPack appends pack:<name>.
  const rustDirProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/turflight',
      files: ['crates/sim-core/src/', 'apps/dev-studio/src/index.ts'],
    },
    '/tmp/turflight',
    normalizeExecutorConfig({ mode: 'hybrid', fleetOS: 'linux', fleetPack: 'dev-standard' }),
  );
  assert.equal(rustDirProp.eligible, true);
  assert.deepEqual(rustDirProp.requiredTags, ['pack:dev-standard', 'rust', 'node']);
});

test('selectFleetWorkerForProposal respects OS, toolchains, free slots, and GPU preservation', () => {
  const workers = [
    {
      name: 'mac-gpu',
      trusted: true,
      reachable: true,
      health: {
        os: 'darwin',
        arch: 'arm64',
        cpus: 12,
        metal: true,
        agy_available: true,
        max_concurrent_jobs: 2,
        active_jobs: 0,
        toolchains: ['node', 'python'],
      },
    },
    {
      name: 'nuc-gm1-debian',
      trusted: true,
      reachable: true,
      health: {
        os: 'linux',
        arch: 'amd64',
        cpus: 8,
        agy_available: true,
        max_concurrent_jobs: 2,
        active_jobs: 0,
        toolchains: ['node', 'python'],
        tags: ['linux'],
      },
    },
    {
      name: 'jason-mini-pc-debian',
      trusted: true,
      reachable: true,
      health: {
        os: 'linux',
        arch: 'amd64',
        cpus: 8,
        agy_available: true,
        max_concurrent_jobs: 2,
        active_jobs: 0,
        toolchains: ['python'],
        tags: ['linux'],
      },
    },
  ];

  // Node task must select nuc-gm1-debian (jason-mini-pc-debian lacks node).
  // Also omit active_jobs (Go omitempty when 0) to verify routing reason never prints NaN.
  delete workers[1].health.active_jobs;
  const nodePick = selectFleetWorkerForProposal(workers, { requiredOS: 'linux', requiredTags: ['node'] });
  assert.equal(nodePick.worker?.name, 'nuc-gm1-debian');
  assert.match(nodePick.reason, /2\/2 free slots/);
  assert.ok(!nodePick.reason.includes('NaN'));

  // If nuc is busy (1/2) and task only needs python, pick jason-mini-pc-debian (2/2 free).
  workers[1].health.active_jobs = 1;
  const pyPick = selectFleetWorkerForProposal(workers, { requiredOS: 'linux', requiredTags: ['python'] });
  assert.equal(pyPick.worker?.name, 'jason-mini-pc-debian');

  // No matching worker for rust.
  const rustPick = selectFleetWorkerForProposal(workers, { requiredOS: 'linux', requiredTags: ['rust'] });
  assert.equal(rustPick.worker, null);
  assert.match(rustPick.reason, /No healthy trusted/);

  // Worker advertising pack + cargo matches pack:<name> and rust alias.
  workers[1].health.active_jobs = 0;
  workers[1].health.pack = { name: 'systems', digest: 'sha256:111122223333' };
  workers[1].health.toolchains.push('cargo');
  const packPick = selectFleetWorkerForProposal(
    workers,
    { requiredOS: 'linux', requiredTags: ['pack:systems', 'rust'] },
  );
  assert.equal(packPick.worker?.name, 'nuc-gm1-debian');

  // Isolated cached-repo affinity: two otherwise identical workers (equal CPUs, slots, toolchains)
  // must break ties toward whichever worker already caches the repo mirror.
  const twinWorkers = [
    {
      name: 'worker-a',
      trusted: true,
      reachable: true,
      health: {
        os: 'linux',
        arch: 'amd64',
        cpus: 8,
        agy_available: true,
        max_concurrent_jobs: 2,
        active_jobs: 0,
        toolchains: ['node'],
        cached_repos: [],
      },
    },
    {
      name: 'worker-b',
      trusted: true,
      reachable: true,
      health: {
        os: 'linux',
        arch: 'amd64',
        cpus: 8,
        agy_available: true,
        max_concurrent_jobs: 2,
        active_jobs: 0,
        toolchains: ['node'],
        cached_repos: ['the-davenport/turflight'],
      },
    },
  ];
  assert.equal(
    selectFleetWorkerForProposal(twinWorkers, { requiredOS: 'linux', requiredTags: ['node'] }, 'the-davenport/turflight').worker?.name,
    'worker-b',
  );
  twinWorkers[0].health.cached_repos = ['the-davenport/turflight'];
  twinWorkers[1].health.cached_repos = [];
  assert.equal(
    selectFleetWorkerForProposal(twinWorkers, { requiredOS: 'linux', requiredTags: ['node'] }, 'the-davenport/turflight').worker?.name,
    'worker-a',
  );

  // resolveRepoKeyHint must sanitize non-alphanumeric characters like Go NormalizeRepoKey.
  const weirdRepo = makeTempDir('My Weird Repo! ');
  assert.match(resolveRepoKeyHint(weirdRepo), /^local\/My-Weird-Repo/);
});

test('hybrid executor dispatches Linux proposals to agy-fleet, polls tokens, collects into worktree, and auto-verifies', async () => {
  const dir = makeTempDir();
  const repoDir = makeTempRepo();
  const statePath = path.join(dir, 'state.json');
  const userConfigPath = path.join(dir, 'config.json');

  const proposal = {
    id: 'spec_fleet_1',
    slug: 'add-helper-mjs',
    title: 'Add helper utility',
    status: 'proposed',
    repoPath: repoDir,
    repoName: path.basename(repoDir),
    files: ['index.mjs'],
    testHint: '',
    technicalNotes: 'Add exported helper function.',
    createdAt: '2026-12-22T12:00:00Z',
    updatedAt: '2026-12-22T12:00:00Z',
  };
  seedProposalState(statePath, userConfigPath, proposal, {
    mode: 'hybrid',
    fleetOS: 'linux',
    fleetBin: '/fake/agy-fleet',
  });

  const fleetCalls = [];
  let remoteStatus = 'running';

  const fleetExecImpl = async (_bin, args) => {
    fleetCalls.push(args);
    const sub = args[0];
    if (sub === 'workers') {
      return {
        stdout: JSON.stringify([
          {
            name: 'nuc-gm1-debian',
            trusted: true,
            reachable: true,
            health: {
              os: 'linux',
              arch: 'amd64',
              cpus: 8,
              agy_available: true,
              max_concurrent_jobs: 2,
              active_jobs: 0,
              toolchains: ['node', 'python'],
            },
          },
        ]),
        stderr: '',
      };
    }
    if (sub === 'dispatch') {
      return {
        stdout: JSON.stringify({
          worker: 'nuc-gm1-debian',
          sync_mode: 'bundle',
          job: {
            job_id: 'job-fleet-123',
            branch: 'fleet/job-fleet-123',
            status: 'running',
          },
        }),
        stderr: '',
      };
    }
    if (sub === 'status') {
      return {
        stdout: JSON.stringify({
          job_id: 'job-fleet-123',
          worker_name: 'nuc-gm1-debian',
          status: remoteStatus,
          conversation_id: 'remote-conv-99',
          commits_ahead: remoteStatus === 'done' ? 1 : 0,
          usage: {
            input_tokens: 1200,
            output_tokens: 450,
            cache_read_tokens: 9000,
            total_tokens: 10650,
          },
        }),
        stderr: '',
      };
    }
    if (sub === 'collect') {
      // Simulate agy-fleet collect creating the temp branch with a real commit on top of HEAD in repoDir.
      const branchIdx = args.indexOf('--branch');
      const tempBranch = args[branchIdx + 1];
      const tempWt = makeTempDir('spec-fleet-remote-sim-');
      execFileSync('git', ['worktree', 'add', '-b', tempBranch, tempWt, 'HEAD'], { cwd: repoDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(tempWt, 'index.mjs'), 'export const value = 1;\nexport const helper = () => 42;\n', 'utf8');
      execFileSync('git', ['add', 'index.mjs'], { cwd: tempWt, stdio: 'pipe' });
      execFileSync(
        'git',
        ['-c', 'user.name=Fleet', '-c', 'user.email=fleet@local', 'commit', '-m', 'feat: add helper'],
        { cwd: tempWt, stdio: 'pipe' },
      );
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempWt, encoding: 'utf8' }).trim();
      execFileSync('git', ['worktree', 'remove', '--force', tempWt], { cwd: repoDir, stdio: 'pipe' });
      return {
        stdout: JSON.stringify({
          branch: tempBranch,
          head_sha: headSha,
          has_commits: true,
          commit_log: `${headSha.slice(0, 7)} feat: add helper`,
        }),
        stderr: '',
      };
    }
    if (sub === 'cleanup' || sub === 'cancel') {
      return { stdout: 'ok\n', stderr: '' };
    }
    throw new Error(`Unexpected fleet args: ${args.join(' ')}`);
  };

  const commonOpts = {
    statePath,
    userConfigPath,
    fleetExecImpl,
    existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
    now: new Date('2026-12-22T12:01:00Z'),
  };

  // 1. Launch speculative build -> should dispatch to nuc-gm1-debian via agy-fleet!
  const launched = await launchSpeculativeBuild('spec_fleet_1', {
    ...commonOpts,
    dispatchConversation: false,
  });
  assert.equal(launched.ok, true);
  assert.equal(launched.executor, 'fleet');
  assert.equal(launched.fleetJobId, 'job-fleet-123');
  assert.equal(launched.fleetWorker, 'nuc-gm1-debian');
  assert.equal(launched.dispatchStatus, 'dispatched');

  // 2. Poll while running -> should monotonically sync uncached tokens (1200 + 450 = 1650, NOT cache_read_tokens!).
  const poll1 = await pollActiveBuildsAndDrain({
    ...commonOpts,
    drain: false,
    promoteDeferred: false,
    now: new Date('2026-12-22T12:02:00Z'),
  });
  assert.equal(poll1.checkedCount, 1);
  assert.equal(poll1.verified.length, 0);
  const propAfterPoll1 = poll1.state.proposals.find((p) => p.id === 'spec_fleet_1');
  assert.equal(propAfterPoll1.status, 'building');
  assert.equal(propAfterPoll1.build.builderRunState, 'FLEET_RUNNING');
  assert.ok(propAfterPoll1.build.sessionTokensUsed >= 1650);
  assert.equal(propAfterPoll1.build.transcriptCacheReadTokens, 9000);

  // 3. Poll once remote job finishes -> collects into local worktree, cleans remote, Silent Flushes to ready_branch!
  remoteStatus = 'done';
  const poll2 = await pollActiveBuildsAndDrain({
    ...commonOpts,
    drain: false,
    promoteDeferred: false,
    testCommand: '',
    now: new Date('2026-12-22T12:03:00Z'),
  });
  assert.equal(poll2.verified.length, 1);
  assert.equal(poll2.verified[0].outcome, 'ready_branch');
  const finalProp = poll2.state.proposals.find((p) => p.id === 'spec_fleet_1');
  assert.equal(finalProp.status, 'ready_branch');
  assert.ok(finalProp.build.fleetCollectedAt);
  // Confirm remote cleanup was called and temp branch deleted.
  assert.ok(fleetCalls.some((c) => c[0] === 'cleanup' && c[1] === 'job-fleet-123'));
  const branches = spawnSync('git', ['branch', '--list', 'fleet/spec-import-*'], {
    cwd: repoDir,
    encoding: 'utf8',
  }).stdout.trim();
  assert.equal(branches, '');
});

test('hybrid executor keeps local-only Godot proposals local and CLI executor command persists settings', async () => {
  const dir = makeTempDir();
  const repoDir = makeTempRepo();
  const statePath = path.join(dir, 'state.json');
  const userConfigPath = path.join(dir, 'config.json');

  // Test CLI `executor` command updates config cleanly.
  const outLines = [];
  const rc = await runCli(
    ['executor', 'hybrid', '--os', 'linux', '--tags', 'linux,node', '--state', statePath, '--config', userConfigPath, '--json'],
    { stdout: (s) => outLines.push(s), stderr: () => {}, notify: false },
  );
  assert.equal(rc, 0);
  const cliJson = JSON.parse(outLines.join('\n'));
  assert.equal(cliJson.executor.mode, 'hybrid');
  assert.deepEqual(cliJson.executor.fleetTags, ['linux', 'node']);

  // Seed a Godot proposal and verify fleetExecImpl is never called in hybrid mode.
  const st = emptyState(new Date('2026-12-22T12:00:00Z'));
  st.proposals = [
    {
      id: 'spec_godot_1',
      slug: 'godot-shader',
      title: 'Polish shader in Godot',
      status: 'proposed',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['stage.gd', 'wind.gdshader'],
      createdAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:00Z',
    },
  ];
  writeState(st, statePath);

  let fleetCalled = false;
  const res = await launchSpeculativeBuild('spec_godot_1', {
    statePath,
    userConfigPath,
    dispatchConversation: false,
    fleetExecImpl: async () => {
      fleetCalled = true;
      throw new Error('should not call fleet for Godot proposal');
    },
  });
  assert.equal(res.ok, true);
  assert.equal(fleetCalled, false);
  assert.equal(res.executor, 'local');
  assert.match(res.fleetRoutingReason, /\.gd/);

  // Test updateSpeculativeBudget rejects invalid executorMode and invalid fleetPack.
  assert.throws(
    () => updateSpeculativeBudget({ executorMode: 'warp-drive' }, { statePath, userConfigPath }),
    /Invalid executorMode/,
  );
  assert.throws(
    () => updateSpeculativeBudget({ fleetPack: '../evil/pack' }, { statePath, userConfigPath }),
    /Invalid fleetPack/,
  );

  // Clean up created worktree via discardProposal.
  const disc = discardProposal('spec_godot_1', { statePath, userConfigPath });
  assert.equal(disc.ok, true);
});

test('failed remote fleet job flushes red and releases build slot; discarding running fleet job cleans remote', async () => {
  const dir = makeTempDir();
  const repoDir = makeTempRepo();
  const statePath = path.join(dir, 'state.json');
  const userConfigPath = path.join(dir, 'config.json');

  seedProposalState(
    statePath,
    userConfigPath,
    {
      id: 'spec_fleet_fail',
      slug: 'failing-remote',
      title: 'Failing remote build',
      status: 'proposed',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['index.mjs'],
      createdAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:00Z',
    },
    { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
  );

  const calls = [];
  const fleetExecImpl = async (_bin, args) => {
    calls.push(args);
    if (args[0] === 'workers') {
      return {
        stdout: JSON.stringify([
          {
            name: 'nuc-gm1-debian',
            trusted: true,
            reachable: true,
            health: { os: 'linux', arch: 'amd64', cpus: 8, agy_available: true, max_concurrent_jobs: 2, active_jobs: 0, toolchains: ['node'] },
          },
        ]),
        stderr: '',
      };
    }
    if (args[0] === 'dispatch') {
      return {
        stdout: JSON.stringify({
          worker: 'nuc-gm1-debian',
          sync_mode: 'bundle',
          job: { job_id: 'job-fail-9', branch: 'fleet/job-fail-9', status: 'running' },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'status') {
      return {
        stdout: JSON.stringify({
          job_id: 'job-fail-9',
          status: 'failed',
          error: 'tests timed out on remote worker',
        }),
        stderr: '',
      };
    }
    return { stdout: 'ok\n', stderr: '' };
  };

  const opts = {
    statePath,
    userConfigPath,
    fleetExecImpl,
    existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
    now: new Date('2026-12-22T12:01:00Z'),
  };

  const launched = await launchSpeculativeBuild('spec_fleet_fail', opts);
  assert.equal(launched.ok, true);
  assert.equal(launched.fleetJobId, 'job-fail-9');
  assert.equal(fs.existsSync(launched.worktreePath), true);

  const polled = await pollActiveBuildsAndDrain({ ...opts, drain: false, promoteDeferred: false });
  assert.equal(polled.verified.length, 1);
  assert.equal(polled.verified[0].outcome, 'flushed_red');
  assert.equal(polled.state.proposals[0].status, 'flushed_red');
  assert.equal(fs.existsSync(launched.worktreePath), false);
  assert.ok(calls.some((c) => c[0] === 'cleanup' && c[1] === 'job-fail-9'));

  // Verify discarding an active remote fleet build triggers best-effort remote cancel + cleanup.
  seedProposalState(
    statePath,
    userConfigPath,
    {
      id: 'spec_fleet_discard',
      slug: 'discard-remote',
      title: 'Discard active remote build',
      status: 'proposed',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['index.mjs'],
      createdAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:00Z',
    },
    { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
  );
  const activeLaunch = await launchSpeculativeBuild('spec_fleet_discard', opts);
  assert.equal(activeLaunch.ok, true);
  calls.length = 0;
  const discRes = discardProposal('spec_fleet_discard', opts);
  assert.equal(discRes.ok, true);
  // Wait a tick for best-effort async cleanup promises.
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(calls.some((c) => c[0] === 'cancel' && c[1] === 'job-fail-9'));
  assert.ok(calls.some((c) => c[0] === 'cleanup' && c[1] === 'job-fail-9'));
});

test('fleet collect retries transient errors, flushes red when retries exhaust, and flushes empty-diff fleet completions', async () => {
  const dir = makeTempDir();
  const repoDir = makeTempRepo();
  const statePath = path.join(dir, 'state.json');
  const userConfigPath = path.join(dir, 'config.json');

  // Verify `help` output lists the new executor command.
  const helpLines = [];
  const helpRc = await runCli(['help'], { stdout: (s) => helpLines.push(s), stderr: () => {}, notify: false });
  assert.equal(helpRc, 0);
  assert.match(helpLines.join('\n'), /\bexecutor \[local\|hybrid\|fleet\]/);

  // Case A: Persistent collect failure retries up to maxFleetCollectRetries (2) then flushes red & frees slot.
  seedProposalState(
    statePath,
    userConfigPath,
    {
      id: 'spec_collect_retry',
      slug: 'collect-retry',
      title: 'Collect retry test',
      status: 'proposed',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['index.mjs'],
      createdAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:00Z',
    },
    { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
  );

  let collectAttempts = 0;
  let collectMode = 'fail';
  const calls = [];
  const fleetExecImpl = async (_bin, args) => {
    calls.push(args);
    if (args[0] === 'workers') {
      return {
        stdout: JSON.stringify([
          {
            name: 'nuc-gm1-debian',
            trusted: true,
            reachable: true,
            health: { os: 'linux', arch: 'amd64', cpus: 8, agy_available: true, max_concurrent_jobs: 2, toolchains: ['node'] },
          },
        ]),
        stderr: '',
      };
    }
    if (args[0] === 'dispatch') {
      return {
        stdout: JSON.stringify({
          worker: 'nuc-gm1-debian',
          sync_mode: 'bundle',
          job: { job_id: 'job-col-1', branch: 'fleet/job-col-1', status: 'running' },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'status') {
      return {
        stdout: JSON.stringify({ job_id: 'job-col-1', status: 'done', commits_ahead: collectMode === 'empty' ? 0 : 1 }),
        stderr: '',
      };
    }
    if (args[0] === 'collect') {
      collectAttempts += 1;
      if (collectMode === 'fail') {
        throw new Error('transient tailscale timeout');
      }
      return { stdout: JSON.stringify({ branch: 'fleet/spec-import-job-col-1', has_commits: false }), stderr: '' };
    }
    return { stdout: 'ok\n', stderr: '' };
  };

  const opts = {
    statePath,
    userConfigPath,
    fleetExecImpl,
    existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
    maxFleetCollectRetries: 2,
    fleetCollectRetryDelayMs: 30_000,
    now: new Date('2026-12-22T12:01:00Z'),
  };

  const launched = await launchSpeculativeBuild('spec_collect_retry', opts);
  assert.equal(launched.ok, true);

  // Poll 1: fails collect -> records retry 1/2, stays building.
  const p1 = await pollActiveBuildsAndDrain({ ...opts, drain: false, promoteDeferred: false });
  assert.equal(collectAttempts, 1);
  assert.equal(p1.state.proposals[0].status, 'building');
  assert.equal(p1.state.proposals[0].build.fleetCollectAttempts, 1);
  assert.equal(p1.state.proposals[0].build.builderRunState, 'FLEET_COLLECT_RETRY');

  // Immediate poll within backoff window (10s < 30s) -> skipped cleanly without burning retry budget.
  const pBackoff = await pollActiveBuildsAndDrain({
    ...opts,
    drain: false,
    promoteDeferred: false,
    now: new Date('2026-12-22T12:01:10Z'),
  });
  assert.equal(collectAttempts, 1);
  assert.equal(pBackoff.state.proposals[0].status, 'building');

  // Poll 2 after backoff window (40s >= 30s): fails collect again -> retries exhausted (2/2), flushes red with updated verifyReason!
  const p2 = await pollActiveBuildsAndDrain({
    ...opts,
    drain: false,
    promoteDeferred: false,
    now: new Date('2026-12-22T12:01:40Z'),
  });
  assert.equal(collectAttempts, 2);
  assert.equal(p2.verified.length, 1);
  assert.equal(p2.verified[0].outcome, 'flushed_red');
  assert.equal(p2.state.proposals[0].status, 'flushed_red');
  assert.match(p2.state.proposals[0].build.verifyReason, /after 2 attempts/);
  assert.equal(fs.existsSync(launched.worktreePath), false);
  assert.ok(calls.some((c) => c[0] === 'cleanup' && c[1] === 'job-col-1'));

  // Case B: Finished fleet job that produced no commits (empty_diff) flushes red automatically to release slot.
  collectMode = 'empty';
  seedProposalState(
    statePath,
    userConfigPath,
    {
      id: 'spec_empty_fleet',
      slug: 'empty-fleet',
      title: 'Empty fleet build',
      status: 'proposed',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['index.mjs'],
      createdAt: '2026-12-22T12:00:00Z',
      updatedAt: '2026-12-22T12:00:00Z',
    },
    { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
  );
  const emptyLaunch = await launchSpeculativeBuild('spec_empty_fleet', opts);
  assert.equal(emptyLaunch.ok, true);
  const pEmpty = await pollActiveBuildsAndDrain({ ...opts, drain: false, promoteDeferred: false, testCommand: '' });
  assert.equal(pEmpty.verified.length, 1);
  assert.equal(pEmpty.verified[0].outcome, 'flushed_red');
  assert.equal(pEmpty.state.proposals[0].status, 'flushed_red');
  assert.equal(fs.existsSync(emptyLaunch.worktreePath), false);
});

test('manual flushWorktreeForProposalAsync handles remote fleet builds (running, done with commits, done empty, and failed)', async () => {
  const dir = makeTempDir();
  const repoDir = makeTempRepo();
  const statePath = path.join(dir, 'state.json');
  const userConfigPath = path.join(dir, 'config.json');

  let remoteStatus = 'running';
  let statusError = '';
  let collectHasCommits = true;
  let collectError = '';
  let jobCounter = 0;

  const fleetExecImpl = async (_bin, args) => {
    const sub = args[0];
    if (sub === 'workers') {
      return {
        stdout: JSON.stringify([
          {
            name: 'nuc-gm1-debian',
            trusted: true,
            reachable: true,
            health: {
              os: 'linux',
              arch: 'amd64',
              cpus: 8,
              agy_available: true,
              max_concurrent_jobs: 2,
              active_jobs: 0,
              toolchains: ['node', 'python'],
            },
          },
        ]),
        stderr: '',
      };
    }
    if (sub === 'dispatch') {
      jobCounter += 1;
      const jobId = `job-manual-${jobCounter}`;
      return {
        stdout: JSON.stringify({
          worker: 'nuc-gm1-debian',
          sync_mode: 'bundle',
          job: {
            job_id: jobId,
            branch: `fleet/${jobId}`,
            status: 'running',
          },
        }),
        stderr: '',
      };
    }
    if (sub === 'status') {
      if (statusError) {
        throw new Error(statusError);
      }
      return {
        stdout: JSON.stringify({
          job_id: args[1],
          worker_name: 'nuc-gm1-debian',
          status: remoteStatus,
          error: remoteStatus === 'failed' ? 'remote build crashed' : '',
        }),
        stderr: '',
      };
    }
    if (sub === 'collect') {
      if (collectError) {
        throw new Error(collectError);
      }
      const branchIdx = args.indexOf('--branch');
      const tempBranch = args[branchIdx + 1];
      if (!collectHasCommits) {
        return {
          stdout: JSON.stringify({ branch: tempBranch, has_commits: false }),
          stderr: '',
        };
      }
      const tempWt = makeTempDir('spec-fleet-manual-sim-');
      execFileSync('git', ['worktree', 'add', '-b', tempBranch, tempWt, 'HEAD'], { cwd: repoDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(tempWt, 'index.mjs'), 'export const value = 1;\nexport const manual = true;\n', 'utf8');
      execFileSync('git', ['add', 'index.mjs'], { cwd: tempWt, stdio: 'pipe' });
      execFileSync(
        'git',
        ['-c', 'user.name=Fleet', '-c', 'user.email=fleet@local', 'commit', '-m', 'feat: manual fleet verify'],
        { cwd: tempWt, stdio: 'pipe' },
      );
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempWt, encoding: 'utf8' }).trim();
      execFileSync('git', ['worktree', 'remove', '--force', tempWt], { cwd: repoDir, stdio: 'pipe' });
      return {
        stdout: JSON.stringify({
          branch: tempBranch,
          head_sha: headSha,
          has_commits: true,
          commit_log: `${headSha.slice(0, 7)} feat: manual fleet verify`,
        }),
        stderr: '',
      };
    }
    if (sub === 'cleanup' || sub === 'cancel') {
      return { stdout: 'ok\n', stderr: '' };
    }
    throw new Error(`Unexpected fleet args: ${args.join(' ')}`);
  };

  const opts = {
    statePath,
    userConfigPath,
    fleetExecImpl,
    existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
    now: new Date('2026-12-22T12:10:00Z'),
  };

  try {
    // 1. Running remote fleet job -> informative empty_diff (worktree preserved)
    seedProposalState(
      statePath,
      userConfigPath,
      {
        id: 'spec_fleet_manual_1',
        slug: 'fleet-manual-1',
        title: 'Manual fleet verify green',
        status: 'proposed',
        repoPath: repoDir,
        repoName: path.basename(repoDir),
        files: ['index.mjs'],
        createdAt: '2026-12-22T12:00:00Z',
        updatedAt: '2026-12-22T12:00:00Z',
      },
      { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
    );
    const launch1 = await launchSpeculativeBuild('spec_fleet_manual_1', opts);
    assert.equal(launch1.ok, true);

    const vRunning = await flushWorktreeForProposalAsync('spec_fleet_manual_1', { ...opts, testCommand: '' });
    assert.equal(vRunning.ok, false);
    assert.equal(vRunning.outcome, 'empty_diff');
    assert.match(vRunning.verification.reason, /job-manual-1.*nuc-gm1-debian.*still running/i);
    assert.equal(fs.existsSync(launch1.worktreePath), true);

    // 1b. Transient remote status check error -> needs_attention (preserves worktree for retry)
    statusError = 'tailscale peer unreachable';
    const vStatusErr = await flushWorktreeForProposalAsync('spec_fleet_manual_1', { ...opts, testCommand: '' });
    assert.equal(vStatusErr.ok, false);
    assert.equal(vStatusErr.outcome, 'needs_attention');
    assert.match(vStatusErr.verification.reason, /Could not check remote fleet build.*tailscale peer unreachable/i);
    assert.equal(fs.existsSync(launch1.worktreePath), true);
    statusError = '';

    // 1c. Remote job done but collect fails -> needs_attention (preserves worktree for retry)
    remoteStatus = 'done';
    collectError = 'bundle download timeout';
    const vCollectErr = await flushWorktreeForProposalAsync('spec_fleet_manual_1', { ...opts, testCommand: '' });
    assert.equal(vCollectErr.ok, false);
    assert.equal(vCollectErr.outcome, 'needs_attention');
    assert.match(vCollectErr.verification.reason, /Failed to collect remote fleet build.*bundle download timeout/i);
    assert.equal(fs.existsSync(launch1.worktreePath), true);
    collectError = '';

    // 2. Remote fleet job finishes with commits -> manual Verify collects & promotes to ready_branch
    remoteStatus = 'done';
    collectHasCommits = true;
    const vDone = await flushWorktreeForProposalAsync('spec_fleet_manual_1', { ...opts, testCommand: '' });
    assert.equal(vDone.ok, true);
    assert.equal(vDone.outcome, 'ready_branch');
    assert.equal(vDone.proposal.status, 'ready_branch');
    assert.ok(vDone.proposal.build.fleetCollectedAt);

    // 3. Remote fleet job finishes with 0 commits -> manual Verify flushes red so slot is freed
    remoteStatus = 'done';
    collectHasCommits = false;
    seedProposalState(
      statePath,
      userConfigPath,
      {
        id: 'spec_fleet_manual_empty',
        slug: 'fleet-manual-empty',
        title: 'Manual fleet verify empty',
        status: 'proposed',
        repoPath: repoDir,
        repoName: path.basename(repoDir),
        files: ['index.mjs'],
        createdAt: '2026-12-22T12:00:00Z',
        updatedAt: '2026-12-22T12:00:00Z',
      },
      { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
    );
    const launchEmpty = await launchSpeculativeBuild('spec_fleet_manual_empty', opts);
    assert.equal(launchEmpty.ok, true);
    const vEmpty = await flushWorktreeForProposalAsync('spec_fleet_manual_empty', { ...opts, testCommand: '' });
    assert.equal(vEmpty.ok, false);
    assert.equal(vEmpty.outcome, 'flushed_red');
    assert.match(vEmpty.verification.reason, /finished with no code changes/i);
    assert.equal(fs.existsSync(launchEmpty.worktreePath), false);

    // 4. Remote fleet job failed -> manual Verify cleans up & flushes red
    remoteStatus = 'failed';
    seedProposalState(
      statePath,
      userConfigPath,
      {
        id: 'spec_fleet_manual_fail',
        slug: 'fleet-manual-fail',
        title: 'Manual fleet verify failed',
        status: 'proposed',
        repoPath: repoDir,
        repoName: path.basename(repoDir),
        files: ['index.mjs'],
        createdAt: '2026-12-22T12:00:00Z',
        updatedAt: '2026-12-22T12:00:00Z',
      },
      { mode: 'fleet', fleetOS: 'linux', fleetBin: '/fake/agy-fleet', fallbackToLocal: false },
    );
    const launchFail = await launchSpeculativeBuild('spec_fleet_manual_fail', opts);
    assert.equal(launchFail.ok, true);
    const vFail = await flushWorktreeForProposalAsync('spec_fleet_manual_fail', { ...opts, testCommand: '' });
    assert.equal(vFail.ok, false);
    assert.equal(vFail.outcome, 'flushed_red');
    assert.match(vFail.verification.reason, /remote build crashed/i);
    assert.equal(fs.existsSync(launchFail.worktreePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
