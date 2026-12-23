import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildTargetedTestCommand,
  buildTargetedTestCommandsBatched,
  isSafeTargetedTestCommand,
  isTestFilePath,
  verifyTargetedTestCommandForRepo,
} from '../scripts/ast-graph-bridge.mjs';
import { detectTestCommands } from '../scripts/harvester.mjs';
import { buildViewPayload, emptyState, loadConfig, writeState } from '../scripts/ledger.mjs';
import {
  flushWorktreeForProposal,
  launchSpeculativeBuild,
  resolveVerificationPlan,
  verifyAndGateWorktree,
} from '../scripts/runner.mjs';

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempPolyglotRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-polyglot-'));
  runGit(root, ['init', '-b', 'main']);
  runGit(root, ['config', 'user.name', 'Spec Test']);
  runGit(root, ['config', 'user.email', 'spec@test.local']);

  // Root package.json + Cargo.toml workspace + Godot app + bounded runner
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'polyglot-demo', scripts: { test: 'vitest run' } }, null, 2),
  );
  fs.writeFileSync(
    path.join(root, 'Cargo.toml'),
    '[workspace]\nresolver = "2"\nmembers = ["crates/sim-core"]\n',
  );
  fs.mkdirSync(path.join(root, 'crates/sim-core/src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'crates/sim-core/tests'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'crates/sim-core/Cargo.toml'),
    '[package]\nname = "sportsim-sim-core"\nversion = "0.1.0"\nedition = "2021"\n',
  );
  fs.writeFileSync(path.join(root, 'crates/sim-core/src/lib.rs'), 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n');
  fs.writeFileSync(
    path.join(root, 'crates/sim-core/tests/drill_rule_vm_integration.rs'),
    '#[test]\nfn smoke() { assert_eq!(2 + 2, 4); }\n',
  );

  fs.mkdirSync(path.join(root, 'apps/bay-godot/tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps/bay-godot/project.godot'), 'config_version=5\n');
  fs.writeFileSync(
    path.join(root, 'apps/bay-godot/tests/impact_sync_e2e_test.gd'),
    'extends SceneTree\nfunc _initialize():\n\tquit(0)\n',
  );
  fs.writeFileSync(
    path.join(root, 'apps/bay-godot/tests/impact_sync_e2e_test.gd.uid'),
    'uid://abc123\n',
  );
  fs.writeFileSync(
    path.join(root, 'apps/bay-godot/tests/helper_only.gd'),
    'extends RefCounted\nstatic func helper() -> int:\n\treturn 1\n',
  );

  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools/run-godot-bounded.mjs'), 'process.exit(0);\n');

  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-m', 'init polyglot']);
  return root;
}

test('polyglot Cargo workspace crate tests, Godot SceneTree tests, and sidecar exclusions', () => {
  const repo = makeTempPolyglotRepo();
  try {
    // Non-executable sidecar files inside tests/ must NOT count as executable test files
    assert.equal(isTestFilePath('apps/bay-godot/tests/impact_sync_e2e_test.gd'), true);
    assert.equal(isTestFilePath('apps/bay-godot/tests/impact_sync_e2e_test.gd.uid'), false);
    assert.equal(isTestFilePath('apps/bay-godot/tests/fixture.json'), false);
    assert.equal(isTestFilePath('crates/sim-core/tests/drill_rule_vm_integration.rs'), true);

    // Multi-manifest detection returns both npm test and cargo test
    assert.deepEqual(detectTestCommands(repo), ['npm test', 'cargo test']);

    // Cargo workspace crate test resolves real [package] name from crates/sim-core/Cargo.toml
    const rustCmd = buildTargetedTestCommand(
      repo,
      ['crates/sim-core/tests/drill_rule_vm_integration.rs'],
      null,
      ['crates/sim-core/src/lib.rs', 'crates/sim-core/tests/drill_rule_vm_integration.rs'],
    );
    assert.equal(rustCmd, 'cargo test -p sportsim-sim-core --test drill_rule_vm_integration');

    // Godot SceneTree test resolves bounded runner command
    const gdCmd = buildTargetedTestCommand(
      repo,
      ['apps/bay-godot/tests/impact_sync_e2e_test.gd'],
      null,
      ['apps/bay-godot/tests/impact_sync_e2e_test.gd'],
    );
    assert.equal(
      gdCmd,
      'node tools/run-godot-bounded.mjs --timeout 90 -- --headless --path apps/bay-godot -s res://tests/impact_sync_e2e_test.gd',
    );

    // Batched command generation covers both Rust workspace crate and Godot SceneTree tests together
    const batched = buildTargetedTestCommandsBatched(repo, [
      'crates/sim-core/tests/drill_rule_vm_integration.rs',
      'apps/bay-godot/tests/impact_sync_e2e_test.gd',
      'apps/bay-godot/tests/impact_sync_e2e_test.gd.uid',
    ]);
    assert.equal(batched.coveredFiles.has('crates/sim-core/tests/drill_rule_vm_integration.rs'), true);
    assert.equal(batched.coveredFiles.has('apps/bay-godot/tests/impact_sync_e2e_test.gd'), true);
    assert.equal(batched.commands.length, 2);

    // resolveVerificationPlan on Rust+Godot changes covers all executable tests without dragging in unrelated npm test
    const plan = resolveVerificationPlan(
      repo,
      '',
      '',
      [
        'crates/sim-core/src/lib.rs',
        'crates/sim-core/tests/drill_rule_vm_integration.rs',
        'apps/bay-godot/tests/impact_sync_e2e_test.gd',
        'apps/bay-godot/tests/impact_sync_e2e_test.gd.uid',
      ],
      repo,
      [
        'crates/sim-core/src/lib.rs',
        'crates/sim-core/tests/drill_rule_vm_integration.rs',
        'apps/bay-godot/tests/impact_sync_e2e_test.gd',
        'apps/bay-godot/tests/impact_sync_e2e_test.gd.uid',
      ],
    );
    assert.deepEqual(plan.uncoveredTestFiles, []);
    assert.equal(plan.commands.includes('npm test'), false, 'Unrelated npm test should be skipped for pure Rust/Godot diff');
    assert.equal(plan.commands.includes('cargo test -p sportsim-sim-core --test drill_rule_vm_integration'), true);
    assert.equal(
      plan.commands.includes(
        'node tools/run-godot-bounded.mjs --timeout 90 -- --headless --path apps/bay-godot -s res://tests/impact_sync_e2e_test.gd',
      ),
      true,
    );

    // Security validation rejects traversal & shell injection on Godot commands
    assert.equal(
      isSafeTargetedTestCommand(
        'node tools/run-godot-bounded.mjs --timeout 90 -- --headless --path apps/bay-godot -s res://tests/impact_sync_e2e_test.gd',
      ),
      true,
    );
    assert.equal(
      isSafeTargetedTestCommand(
        'node tools/run-godot-bounded.mjs --timeout 90 -- --headless --path apps/bay-godot -s res://../evil.gd',
      ),
      false,
    );
    assert.equal(
      isSafeTargetedTestCommand(
        'node tools/run-godot-bounded.mjs --timeout 90 -- --headless --path apps/bay-godot -s res://tests/a.gd; rm -rf /',
      ),
      false,
    );
    assert.equal(
      verifyTargetedTestCommandForRepo(
        repo,
        'node tools/run-godot-bounded.mjs --timeout 90 -- --headless --path apps/bay-godot -s res://tests/missing_test.gd',
      ),
      false,
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('uncoveredTestFiles and failing checks preserve worktree as needs_attention alert instead of flushing', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-noflush-'));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  try {
    runGit(repo, ['init', '-b', 'main']);
    runGit(repo, ['config', 'user.name', 'Spec Test']);
    runGit(repo, ['config', 'user.email', 'spec@test.local']);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 1;\n');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-m', 'init']);

    const statePath = path.join(tmp, 'state.json');
    const userConfigPath = path.join(tmp, 'config.json');
    fs.writeFileSync(
      userConfigPath,
      JSON.stringify({ mode: 'propose', crossReview: { required: false, autoRun: false } }),
    );
    const seed = emptyState(new Date('2026-12-23T10:00:00Z'));
    seed.proposals = [
      {
        id: 'spec_uncovered_1',
        slug: 'uncovered-1',
        title: 'Preserve worktree on uncovered or failing checks',
        repoPath: repo,
        repoName: 'repo',
        ideaSize: 'S',
        status: 'proposed',
        files: ['app.js'],
        createdAt: '2026-12-23T10:00:00Z',
        updatedAt: '2026-12-23T10:00:00Z',
      },
    ];
    writeState(seed, statePath);
    const opts = { statePath, userConfigPath, force: true, dispatchConversation: false };

    const launch = await launchSpeculativeBuild('spec_uncovered_1', opts);
    assert.equal(launch.ok, true);
    fs.writeFileSync(path.join(launch.worktreePath, 'app.js'), 'export const x = 2;\n');

    // 1. Direct verifyAndGateWorktree with uncoveredTestFiles holds as needs_attention (NEVER flushes)
    const heldUncovered = verifyAndGateWorktree(launch.worktreePath, {
      repoRoot: repo,
      branch: launch.branch,
      baseBranch: 'main',
      baseCommit: launch.baseCommit,
      uncoveredTestFiles: ['apps/bay-godot/tests/helper_only.gd'],
      testCommands: [],
    });
    assert.equal(heldUncovered.ok, false);
    assert.equal(heldUncovered.outcome, 'needs_attention');
    assert.equal(heldUncovered.holdKind, 'uncovered_tests');
    assert.equal(heldUncovered.flushed, false);
    assert.doesNotMatch(heldUncovered.reason, /^Verification needs review:/i);
    assert.equal(fs.existsSync(launch.worktreePath), true, 'Worktree must be preserved on uncoveredTestFiles');

    // 2. flushWorktreeForProposal with a failing test command preserves worktree, cleans side-effect files, and skips bare "failures:" header
    const heldFail = flushWorktreeForProposal('spec_uncovered_1', {
      ...opts,
      testCommand:
        'node -e "require(\'fs\').writeFileSync(\'Cargo.lock\', \'generated\\n\'); console.log(\'failures:\\n    test_add\\ntest result: FAILED. 0 passed; 1 failed\'); process.exit(1)"',
    });
    assert.equal(heldFail.ok, false);
    assert.equal(heldFail.outcome, 'needs_attention');
    assert.equal(heldFail.proposal.status, 'building');
    assert.equal(heldFail.proposal.build.autoVerifyStatus, 'needs_attention');
    assert.equal(heldFail.proposal.build.holdKind, 'test_failed');
    assert.doesNotMatch(heldFail.verification.reason, /\n/, 'test_failed notice reason should stay single-line');
    assert.match(heldFail.verification.reason, /test result: FAILED\. 0 passed; 1 failed/);
    assert.equal(fs.existsSync(path.join(launch.worktreePath, 'Cargo.lock')), false, 'Failing command side-effect files must be cleaned up');
    assert.equal(fs.existsSync(launch.worktreePath), true, 'Worktree must be preserved when checks fail');

    // 3. Verify anyway on uncovered tests with no automated test commands reports honest manual acceptance
    const manualAccepted = verifyAndGateWorktree(launch.worktreePath, {
      repoRoot: repo,
      branch: launch.branch,
      baseBranch: 'main',
      baseCommit: launch.baseCommit,
      uncoveredTestFiles: ['apps/bay-godot/tests/helper_only.gd'],
      ignoreUncoveredTests: true,
      testCommands: [],
    });
    assert.equal(manualAccepted.ok, true);
    assert.match(manualAccepted.reason, /Accepted manually \(0 automated tests ran\)/);

    // 4. Re-running with ignoreUncoveredTests + passing command promotes cleanly to ready_branch
    const passed = flushWorktreeForProposal('spec_uncovered_1', {
      ...opts,
      ignoreUncoveredTests: true,
      testCommand: 'node -e "process.exit(0)"',
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.outcome, 'ready_branch');
    assert.equal(passed.proposal.status, 'ready_branch');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildViewPayload surfaces up to 50 failedProposals and counts up to 50 in done', () => {
  const now = new Date('2026-12-23T12:00:00Z');
  const state = emptyState(now);
  for (let i = 0; i < 40; i += 1) {
    state.proposals.push({
      id: `spec_f_${i}`,
      title: `Failed check ${i}`,
      repoName: 'turflight',
      status: 'flushed_red',
      resolvedAt: new Date(now.getTime() - i * 60_000).toISOString(),
      build: { verifyReason: 'Old flush' },
    });
  }
  const view = buildViewPayload(state, loadConfig(), { GEMINI_NO_KEYRING: '1' }, { now });
  assert.equal(view.failedProposals.length, 40);
  assert.equal(view.counts.flushedRed, 40);
  assert.equal(view.counts.done, 40);
});
