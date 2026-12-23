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
  adoptProposal,
  discardProposal,
  flushWorktreeForProposalAsync,
  launchSpeculativeBuild,
  pollActiveBuildsAndDrain,
  resumeSpeculativeBuild,
  updateSpeculativeBudget,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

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
      repoPath: '/tmp/my-app',
      files: ['apps/bay-godot/scripts/', 'apps/ml-forge/src/views/evalDeployView.ts'],
      testHint: 'npm test',
    },
    '/tmp/my-app',
    cfg,
  );
  assert.equal(godotDirProp.eligible, false);
  assert.match(godotDirProp.reason, /bay-godot/);

  // Root Godot project manifest (project.godot) must stay local.
  const godotProjectProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/my-app',
      files: ['project.godot'],
    },
    '/tmp/my-app',
    cfg,
  );
  assert.equal(godotProjectProp.eligible, false);
  assert.match(godotProjectProp.reason, /\.godot/);

  // Non-Godot directory files whose filename happens to contain "godot" stay fleet-eligible.
  const godotBridgeProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/my-app',
      files: ['src/godotBridge.ts', 'tools/export_godot_assets.py'],
      testHint: 'npm test',
    },
    '/tmp/my-app',
    cfg,
  );
  assert.equal(godotBridgeProp.eligible, true);
  assert.deepEqual(godotBridgeProp.requiredTags, ['node', 'python']);

  // Directory-only Rust crate path must infer rust toolchain, and fleetPack appends pack:<name>.
  const rustDirProp = classifyProposalForFleet(
    {
      repoPath: '/tmp/my-app',
      files: ['crates/sim-core/src/', 'apps/dev-studio/src/index.ts'],
    },
    '/tmp/my-app',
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
      name: 'worker-node-1',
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
      name: 'worker-node-2',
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

  // Node task must select worker-node-1 (worker-node-2 lacks node).
  // Also omit active_jobs (Go omitempty when 0) to verify routing reason never prints NaN.
  delete workers[1].health.active_jobs;
  const nodePick = selectFleetWorkerForProposal(workers, { requiredOS: 'linux', requiredTags: ['node'] });
  assert.equal(nodePick.worker?.name, 'worker-node-1');
  assert.match(nodePick.reason, /2\/2 free slots/);
  assert.ok(!nodePick.reason.includes('NaN'));

  // If worker-node-1 is busy (1/2) and task only needs python, pick worker-node-2 (2/2 free).
  workers[1].health.active_jobs = 1;
  const pyPick = selectFleetWorkerForProposal(workers, { requiredOS: 'linux', requiredTags: ['python'] });
  assert.equal(pyPick.worker?.name, 'worker-node-2');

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
  assert.equal(packPick.worker?.name, 'worker-node-1');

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
        cached_repos: ['acme/my-app'],
      },
    },
  ];
  assert.equal(
    selectFleetWorkerForProposal(twinWorkers, { requiredOS: 'linux', requiredTags: ['node'] }, 'acme/my-app').worker?.name,
    'worker-b',
  );
  twinWorkers[0].health.cached_repos = ['acme/my-app'];
  twinWorkers[1].health.cached_repos = [];
  assert.equal(
    selectFleetWorkerForProposal(twinWorkers, { requiredOS: 'linux', requiredTags: ['node'] }, 'acme/my-app').worker?.name,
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
            name: 'worker-node-1',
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
          worker: 'worker-node-1',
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
          worker_name: 'worker-node-1',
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

  // 1. Launch speculative build -> should dispatch to worker-node-1 via agy-fleet!
  const launched = await launchSpeculativeBuild('spec_fleet_1', {
    ...commonOpts,
    dispatchConversation: false,
  });
  assert.equal(launched.ok, true);
  assert.equal(launched.executor, 'fleet');
  assert.equal(launched.fleetJobId, 'job-fleet-123');
  assert.equal(launched.fleetWorker, 'worker-node-1');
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

  // 3. Poll once remote job finishes -> collects into local worktree, defers remote cleanup (warm), Silent Flushes to ready_branch!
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
  assert.equal(finalProp.build.fleetRemoteRetained, true, 'Remote fleet job stays retained for warm follow-ups until resolved');
  assert.equal(
    fleetCalls.some((c) => c[0] === 'cleanup' && c[1] === 'job-fleet-123'),
    false,
    'Remote cleanup must be deferred until terminal resolution or TTL',
  );
  const branches = spawnSync('git', ['branch', '--list', 'fleet/spec-import-*'], {
    cwd: repoDir,
    encoding: 'utf8',
  }).stdout.trim();
  assert.equal(branches, '');

  // 4. Adopting (merging) the verified branch triggers deferred remote cleanup cleanly
  //    and persists fleetRemoteCleanedAt ONLY after cleanupFleetBuild confirms ok.
  const adoptRes = adoptProposal('spec_fleet_1', {
    ...commonOpts,
    requireCrossReview: false,
    now: new Date('2026-12-22T12:04:00Z'),
  });
  assert.equal(adoptRes.ok, true);
  assert.ok(adoptRes.fleetCleanupPromise, 'adoptProposal must expose fleetCleanupPromise for retained fleet jobs');
  await adoptRes.fleetCleanupPromise;
  assert.ok(
    fleetCalls.some((c) => c[0] === 'cleanup' && c[1] === 'job-fleet-123'),
    'adoptProposal must trigger deferred remote cleanup for retained fleet job',
  );
  const stateAfterAdoptCleanup = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const adoptedAfter = stateAfterAdoptCleanup.proposals.find((p) => p.id === 'spec_fleet_1');
  assert.equal(adoptedAfter.build.fleetRemoteRetained, false);
  assert.ok(adoptedAfter.build.fleetRemoteCleanedAt);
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
            name: 'worker-node-1',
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
          worker: 'worker-node-1',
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
            name: 'worker-node-1',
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
          worker: 'worker-node-1',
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
            name: 'worker-node-1',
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
          worker: 'worker-node-1',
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
          worker_name: 'worker-node-1',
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
    assert.match(vRunning.verification.reason, /job-manual-1.*worker-node-1.*still running/i);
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

test('multi-turn fleet interaction: warm continue, fallback re-dispatch with dirty edits, explicit local/fleet target, TTL sweep, HTTP logs & CLI parity', async () => {
  const dir = makeTempDir('spec-fleet-interact-');
  const repoDir = makeTempRepo();
  const statePath = path.join(dir, 'state.json');
  const userConfigPath = path.join(dir, 'config.json');

  const baseNowMs = Date.now();
  const tsAt = (offsetMin) => new Date(baseNowMs + offsetMin * 60_000);
  seedProposalState(
    statePath,
    userConfigPath,
    {
      id: 'spec_fleet_multi',
      slug: 'fleet-multi-turn',
      title: 'Add multi-turn helper',
      status: 'proposed',
      repoPath: repoDir,
      repoName: path.basename(repoDir),
      files: ['index.mjs'],
      technicalNotes: 'Export helper function and tests.',
      createdAt: tsAt(-20).toISOString(),
      updatedAt: tsAt(-20).toISOString(),
    },
    {
      mode: 'hybrid',
      fleetOS: 'linux',
      fleetBin: '/fake/agy-fleet',
      retainRemoteUntilResolved: true,
      remoteCleanupTtlHours: 6,
    },
  );

  const calls = [];
  let remoteStatus = 'running';
  let currentJobId = 'job-mt-1';
  let turnCount = 1;
  let continueMode = 'ok'; // 'ok' | 'not_found'
  let dispatchSeq = 1;
  let latestCommitText = 'export const value = 1;\nexport const turn1 = true;\n';

  const fleetExecImpl = async (_bin, args) => {
    calls.push(args);
    const sub = args[0];
    if (sub === 'workers') {
      return {
        stdout: JSON.stringify([
          {
            name: 'debian-worker-1',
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
      currentJobId = `job-mt-${dispatchSeq++}`;
      turnCount = 1;
      remoteStatus = 'running';
      return {
        stdout: JSON.stringify({
          worker: 'debian-worker-1',
          sync_mode: 'bundle',
          job: {
            job_id: currentJobId,
            branch: `fleet/${currentJobId}`,
            status: 'running',
            turn_count: 1,
            conversation_id: `remote-conv-${currentJobId}`,
          },
        }),
        stderr: '',
      };
    }
    if (sub === 'continue') {
      if (continueMode === 'not_found') {
        throw new Error(`job "${args[1]}" not found on any reachable worker`);
      }
      turnCount += 1;
      remoteStatus = 'running';
      return {
        stdout: JSON.stringify({
          job_id: args[1],
          worker_name: 'debian-worker-1',
          branch: `fleet/${args[1]}`,
          status: 'running',
          turn_count: turnCount,
          conversation_id: `remote-conv-${args[1]}`,
        }),
        stderr: '',
      };
    }
    if (sub === 'status') {
      if (continueMode === 'not_found' && args[1] === 'job-mt-1') {
        throw new Error(`job "${args[1]}" not found`);
      }
      return {
        stdout: JSON.stringify({
          job_id: args[1],
          worker_name: 'debian-worker-1',
          status: remoteStatus,
          turn_count: turnCount,
          conversation_id: `remote-conv-${args[1]}`,
          commits_ahead: remoteStatus === 'done' ? turnCount : 0,
          diff_stat: ' index.mjs | 2 ++',
          response: `Completed turn ${turnCount}`,
          recent_steps: [
            {
              timestamp: '2026-12-22T12:02:00Z',
              event: 'step_update',
              step_type: 'tool',
              state: 'DONE',
              tool_name: 'edit_file',
              summary: `Updated index.mjs (turn ${turnCount})`,
            },
          ],
          usage: {
            input_tokens: 1000 * turnCount,
            output_tokens: 300 * turnCount,
            cache_read_tokens: 4000,
            total_tokens: 1300 * turnCount + 4000,
          },
        }),
        stderr: '',
      };
    }
    if (sub === 'logs') {
      return {
        stdout: [
          JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', state: 'DONE', tool_name: 'run_command', summary: 'npm test passed' } }),
          JSON.stringify({ event: 'fleet_done', status: 'done' }),
        ].join('\n'),
        stderr: '',
      };
    }
    if (sub === 'collect') {
      const branchIdx = args.indexOf('--branch');
      const tempBranch = args[branchIdx + 1];
      const tempWt = makeTempDir('spec-fleet-mt-sim-');
      execFileSync('git', ['worktree', 'add', '-b', tempBranch, tempWt, 'HEAD'], { cwd: repoDir, stdio: 'pipe' });
      fs.writeFileSync(path.join(tempWt, 'index.mjs'), latestCommitText, 'utf8');
      execFileSync('git', ['add', 'index.mjs'], { cwd: tempWt, stdio: 'pipe' });
      execFileSync(
        'git',
        ['-c', 'user.name=Fleet', '-c', 'user.email=fleet@local', 'commit', '-m', `feat: turn ${turnCount}`],
        { cwd: tempWt, stdio: 'pipe' },
      );
      const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tempWt, encoding: 'utf8' }).trim();
      execFileSync('git', ['worktree', 'remove', '--force', tempWt], { cwd: repoDir, stdio: 'pipe' });
      return {
        stdout: JSON.stringify({
          branch: tempBranch,
          head_sha: headSha,
          has_commits: true,
          commit_log: `${headSha.slice(0, 7)} feat: turn ${turnCount}`,
        }),
        stderr: '',
      };
    }
    if (sub === 'cleanup' || sub === 'cancel') {
      return { stdout: 'ok\n', stderr: '' };
    }
    throw new Error(`Unexpected fleet args: ${args.join(' ')}`);
  };

  const baseOpts = {
    statePath,
    userConfigPath,
    fleetExecImpl,
    existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
  };

  try {
    // 1. Initial launch & Turn 1 completion (retained remote job)
    const launch = await launchSpeculativeBuild('spec_fleet_multi', {
      ...baseOpts,
      dispatchConversation: false,
      now: tsAt(-15),
    });
    assert.equal(launch.ok, true);
    assert.equal(launch.fleetJobId, 'job-mt-1');

    remoteStatus = 'done';
    const poll1 = await pollActiveBuildsAndDrain({
      ...baseOpts,
      drain: false,
      promoteDeferred: false,
      testCommand: '',
      now: tsAt(-12),
    });
    assert.equal(poll1.verified[0]?.outcome, 'ready_branch');
    const ready1 = poll1.state.proposals[0];
    assert.equal(ready1.build.fleetRemoteRetained, true);
    assert.ok(ready1.build.fleetHeadSha);
    assert.equal(ready1.build.fleetRecentSteps?.length, 1);

    // 2. Request changes on ready_branch -> warm `agy-fleet continue` reuses job-mt-1 (turn 2)!
    calls.length = 0;
    const rev1 = await resumeSpeculativeBuild('spec_fleet_multi', {
      ...baseOpts,
      instructions: 'Add turn2 export and keep tests green',
      requireInstructions: true,
      executorTarget: 'fleet',
      now: tsAt(-10),
    });
    assert.equal(rev1.ok, true);
    assert.equal(rev1.executor, 'fleet');
    assert.equal(rev1.fleetMode, 'continued');
    assert.equal(rev1.fleetJobId, 'job-mt-1');
    assert.equal(rev1.fleetTurnCount, 2);
    assert.equal(rev1.proposal.status, 'building');
    assert.equal(rev1.proposal.build.fleetCollectedAt, '');
    assert.equal(rev1.proposal.build.builderRunState, 'FLEET_RUNNING');
    const contCall = calls.find((c) => c[0] === 'continue' && c[1] === 'job-mt-1');
    assert.ok(contCall, 'Must invoke agy-fleet continue on retained remote job');
    const promptArg = contCall[contCall.indexOf('--prompt') + 1];
    assert.match(promptArg, /Add turn2 export/);
    assert.doesNotMatch(promptArg, new RegExp(launch.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'Remote fleet prompt must not reference local host worktree path');

    // 3. Turn 2 completes -> polls & re-collects into local worktree -> ready_branch again!
    latestCommitText = 'export const value = 1;\nexport const turn1 = true;\nexport const turn2 = true;\n';
    remoteStatus = 'done';
    const poll2 = await pollActiveBuildsAndDrain({
      ...baseOpts,
      drain: false,
      promoteDeferred: false,
      testCommand: '',
      now: tsAt(-8),
    });
    assert.equal(poll2.verified[0]?.outcome, 'ready_branch');
    assert.match(fs.readFileSync(path.join(launch.worktreePath, 'index.mjs'), 'utf8'), /turn2 = true/);

    // 4. Local dirty edit in worktree forces fresh `dispatch --include-dirty` instead of overwriting via continue!
    fs.writeFileSync(path.join(launch.worktreePath, 'index.mjs'), `${latestCommitText}export const localEdit = 1;\n`, 'utf8');
    calls.length = 0;
    const revDirty = await resumeSpeculativeBuild('spec_fleet_multi', {
      ...baseOpts,
      instructions: 'Keep localEdit and refine formatting',
      requireInstructions: true,
      executorTarget: 'fleet',
      now: tsAt(-6),
    });
    assert.equal(revDirty.ok, true);
    assert.equal(revDirty.executor, 'fleet');
    assert.equal(revDirty.fleetMode, 'dispatched');
    assert.equal(revDirty.fleetJobId, 'job-mt-2');
    assert.ok(
      calls.some((c) => c[0] === 'dispatch' && c.includes('--include-dirty')),
      'Dirty local worktree must re-dispatch with --include-dirty instead of warm continue',
    );
    assert.ok(revDirty.fleetCleanupPromise, 'Superseded fleet dispatch must expose fleetCleanupPromise');
    await revDirty.fleetCleanupPromise;
    assert.ok(
      calls.some((c) => c[0] === 'cleanup' && c[1] === 'job-mt-1'),
      'Superseded remote job must be cleaned up when re-dispatching',
    );
    const stateAfterSuperseded = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(
      stateAfterSuperseded.proposals[0].build.pendingRemoteCleanups || [],
      [],
      'pendingRemoteCleanups must drain once superseded job cleanup succeeds',
    );

    // Finish job-mt-2 so we can test HTTP /fleet-logs, CLI fleet-logs, explicit local target, and TTL sweep.
    latestCommitText = 'export const value = 1;\nexport const localEdit = 1;\nexport const turn3 = true;\n';
    remoteStatus = 'done';
    const poll3 = await pollActiveBuildsAndDrain({
      ...baseOpts,
      drain: false,
      promoteDeferred: false,
      testCommand: '',
      now: tsAt(-4),
    });
    assert.equal(poll3.verified[0]?.outcome, 'ready_branch');

    // 5. HTTP server GET /api/proposals/:id/fleet-logs (live + raw) and POST /revise validation
    const srv = createSpeculativeServer({
      port: 0,
      statePath,
      userConfigPath,
      ambient: false,
      buildPollIntervalMs: 0,
      reconcileOnStartup: false,
      fleetExecImpl,
      existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
      dispatchConversation: false,
      log: () => {},
    });
    try {
      await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
      const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
      const htmlText = await (await fetch(`${baseUrl}/`)).text();
      const csrfToken = htmlText.match(/name="speculative-csrf" content="([^"]+)"/)?.[1] || srv.csrfToken;

      const logsResp = await fetch(`${baseUrl}/api/proposals/spec_fleet_multi/fleet-logs?raw=1`);
      assert.equal(logsResp.status, 200);
      const logsJson = await logsResp.json();
      assert.equal(logsJson.ok, true);
      assert.equal(logsJson.jobId, 'job-mt-2');
      assert.equal(logsJson.worker, 'debian-worker-1');
      assert.equal(logsJson.recentSteps.length, 1);
      assert.equal(logsJson.rawEvents.length, 2);

      // Rapid repeat GET hits the short 2.5s server cache without spawning a second agy-fleet status process,
      // while ?fresh=1 bypasses the cache explicitly.
      const statusCallsBefore = calls.filter((c) => c[0] === 'status').length;
      const cachedResp = await fetch(`${baseUrl}/api/proposals/spec_fleet_multi/fleet-logs?raw=1`);
      assert.equal(cachedResp.status, 200);
      assert.equal(
        calls.filter((c) => c[0] === 'status').length,
        statusCallsBefore,
        'Repeat /fleet-logs GET within 2.5s must serve from cache without spawning agy-fleet status',
      );
      const freshResp = await fetch(`${baseUrl}/api/proposals/spec_fleet_multi/fleet-logs?raw=1&fresh=1`);
      assert.equal(freshResp.status, 200);
      assert.equal(
        calls.filter((c) => c[0] === 'status').length,
        statusCallsBefore + 1,
        '?fresh=1 must bypass /fleet-logs cache',
      );

      // Invalid executorTarget returns 400
      const badRev = await fetch(`${baseUrl}/api/proposals/spec_fleet_multi/revise`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': csrfToken,
        },
        body: JSON.stringify({ instructions: 'Tweak something', executorTarget: 'mars' }),
      });
      assert.equal(badRev.status, 400);

      // Explicit local target routes locally instead of fleet
      const localRev = await fetch(`${baseUrl}/api/proposals/spec_fleet_multi/revise`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-speculative-csrf': csrfToken,
        },
        body: JSON.stringify({ instructions: 'Run locally this time', executorTarget: 'local' }),
      });
      assert.equal(localRev.status, 200);
      const localRevJson = await localRev.json();
      assert.equal(localRevJson.executor, 'local');
      assert.equal(localRevJson.conversationId, '', 'Switching from Fleet to Local without a new local chat must clear remote conversationId');
    } finally {
      await srv.close();
    }

    // 6. CLI `fleet-logs <id> --json` works cleanly
    const cliOut = [];
    const cliRc = await runCli(['fleet-logs', 'spec_fleet_multi', '--json', '--state', statePath, '--config', userConfigPath], {
      stdout: (s) => cliOut.push(s),
      stderr: () => {},
      notify: false,
      fleetExecImpl,
      existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
    });
    assert.equal(cliRc, 0);
    const cliLogs = JSON.parse(cliOut.join('\n'));
    assert.equal(cliLogs.jobId, 'job-mt-2');

    // 7. TTL sweep cleans up retained remote worktree after remoteCleanupTtlHours (6h) without deleting local worktree!
    calls.length = 0;
    const sweepPoll = await pollActiveBuildsAndDrain({
      ...baseOpts,
      drain: false,
      promoteDeferred: false,
      now: tsAt(7 * 60), // +7h > 6h remoteCleanupTtlHours
    });
    assert.ok(
      calls.some((c) => c[0] === 'cleanup' && c[1] === 'job-mt-2'),
      'TTL sweep must clean up retained remote job once remoteCleanupTtlHours elapsed',
    );
    const sweptProp = sweepPoll.state.proposals.find((p) => p.id === 'spec_fleet_multi');
    assert.equal(sweptProp.build.fleetRemoteRetained, false);
    assert.ok(sweptProp.build.fleetRemoteCleanedAt);
    assert.equal(fs.existsSync(launch.worktreePath), true, 'Local worktree must stay intact after remote TTL cleanup');

    // 8. Offline worker during CLI discard leaves fleetRemoteRetained:true so terminal sweep retries once online,
    //    and online CLI discard awaits BOTH cancel and cleanup before returning!
    let cleanupShouldFail = true;
    const discardCalls = [];
    const discardFleetExec = async (_bin, args) => {
      discardCalls.push(args);
      if (args[0] === 'cleanup' && cleanupShouldFail) {
        throw new Error('worker offline: connection refused');
      }
      return { stdout: 'ok\n', stderr: '' };
    };
    const stOffline = emptyState(tsAt(0));
    stOffline.proposals = [
      {
        id: 'spec_offline_disc',
        slug: 'offline-disc',
        title: 'Offline discard retry test',
        status: 'ready_branch',
        repoPath: repoDir,
        repoName: path.basename(repoDir),
        files: ['index.mjs'],
        build: {
          executor: 'fleet',
          fleetJobId: 'job-offline-99',
          fleetWorker: 'debian-worker-1',
          fleetRemoteRetained: true,
          fleetRemoteCleanedAt: '',
          fleetCollectedAt: tsAt(-2).toISOString(),
        },
        createdAt: tsAt(-10).toISOString(),
        updatedAt: tsAt(-2).toISOString(),
      },
      {
        id: 'spec_online_disc',
        slug: 'online-disc',
        title: 'Online CLI discard awaits cleanup',
        status: 'ready_branch',
        repoPath: repoDir,
        repoName: path.basename(repoDir),
        files: ['index.mjs'],
        build: {
          executor: 'fleet',
          fleetJobId: 'job-online-88',
          fleetWorker: 'debian-worker-1',
          fleetRemoteRetained: true,
          fleetRemoteCleanedAt: '',
          fleetCollectedAt: tsAt(-2).toISOString(),
        },
        createdAt: tsAt(-10).toISOString(),
        updatedAt: tsAt(-2).toISOString(),
      },
    ];
    writeState(stOffline, statePath);

    // 8a. Offline CLI discard -> cleanup fails -> state MUST keep fleetRemoteRetained:true, fleetRemoteCleanedAt:''
    const offRc = await runCli(
      ['discard', 'spec_offline_disc', '--no-drain', '--state', statePath, '--config', userConfigPath],
      {
        stdout: () => {},
        stderr: () => {},
        notify: false,
        fleetExecImpl: discardFleetExec,
        existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
      },
    );
    assert.equal(offRc, 0);
    const afterOffState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const offProp = afterOffState.proposals.find((p) => p.id === 'spec_offline_disc');
    assert.equal(offProp.status, 'discarded');
    assert.equal(
      offProp.build.fleetRemoteRetained,
      true,
      'Failed remote cleanup must NOT prematurely mark fleetRemoteRetained=false',
    );
    assert.equal(offProp.build.fleetRemoteCleanedAt, '', 'Failed remote cleanup must NOT stamp fleetRemoteCleanedAt');

    // 8b. Worker comes back online -> pollActiveBuildsAndDrain terminal sweep retries and succeeds!
    cleanupShouldFail = false;
    discardCalls.length = 0;
    const retrySweep = await pollActiveBuildsAndDrain({
      statePath,
      userConfigPath,
      drain: false,
      promoteDeferred: false,
      now: tsAt(5),
      fleetExecImpl: discardFleetExec,
      existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
    });
    assert.ok(
      discardCalls.some((c) => c[0] === 'cleanup' && c[1] === 'job-offline-99'),
      'Terminal sweep must retry previously failed remote cleanup once worker returns',
    );
    const retriedProp = retrySweep.state.proposals.find((p) => p.id === 'spec_offline_disc');
    assert.equal(retriedProp.build.fleetRemoteRetained, false);
    assert.ok(retriedProp.build.fleetRemoteCleanedAt);

    // 8c. Online CLI discard awaits BOTH cancel and cleanup BEFORE runCli resolves!
    discardCalls.length = 0;
    const onRc = await runCli(
      ['discard', 'spec_online_disc', '--no-drain', '--state', statePath, '--config', userConfigPath],
      {
        stdout: () => {},
        stderr: () => {},
        notify: false,
        fleetExecImpl: discardFleetExec,
        existsSyncImpl: (p) => p === '/fake/agy-fleet' || fs.existsSync(p),
      },
    );
    assert.equal(onRc, 0);
    assert.ok(
      discardCalls.some((c) => c[0] === 'cancel' && c[1] === 'job-online-88'),
      'CLI discard must run cancel before exiting',
    );
    assert.ok(
      discardCalls.some((c) => c[0] === 'cleanup' && c[1] === 'job-online-88'),
      'CLI discard must await cleanup before exiting',
    );
    const afterOnState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const onProp = afterOnState.proposals.find((p) => p.id === 'spec_online_disc');
    assert.equal(onProp.build.fleetRemoteRetained, false);
    assert.ok(onProp.build.fleetRemoteCleanedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
