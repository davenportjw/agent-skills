import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildTargetedTestCommand,
  clearAstBridgeCache,
  getAstGraphStatus,
  isIgnoredArtifactPath,
  isSafeTargetedTestCommand,
  isTestFilePath,
  queryAstBlastAndTests,
  queryAstRepoInsights,
  verifyTargetedTestCommandForRepo,
} from '../scripts/ast-graph-bridge.mjs';
import { resolveSafeTestCommand, resolveVerificationCommands } from '../scripts/runner.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

function createFixtureAstRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ast-fixture-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'plugins', 'mini', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'plugins', 'mini', 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'plugins', 'telemetry', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'crates', 'host', 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'apps', 'web', '.wrangler', 'tmp'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.ast-graph'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.intent-graph'), { recursive: true });

  // Root package.json uses vitest with local node_modules/.bin/vitest installed
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'root-app', scripts: { test: 'vitest run' } }),
  );
  fs.writeFileSync(path.join(dir, 'vitest.config.ts'), 'export default {};\n');
  fs.writeFileSync(path.join(dir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\nexit 0\n');

  // Subpackage uses node --test (must NOT inherit repo-wide vitest!)
  fs.writeFileSync(
    path.join(dir, 'plugins', 'mini', 'package.json'),
    JSON.stringify({ name: 'mini-plugin', scripts: { test: 'node --test test/*.test.mjs' } }),
  );
  fs.writeFileSync(
    path.join(dir, 'plugins', 'mini', 'scripts', 'core.mjs'),
    'export function runCore() { return 1; }\n',
  );
  fs.writeFileSync(
    path.join(dir, 'plugins', 'mini', 'test', 'core.test.mjs'),
    "import test from 'node:test';\ntest('ok', () => {});\n",
  );

  // Python module whose sibling test file exercises build_sessions WITHOUT an AST edge
  fs.writeFileSync(
    path.join(dir, 'plugins', 'telemetry', 'scripts', 'weekly_report.py'),
    'def build_sessions(): return []\n',
  );
  fs.writeFileSync(
    path.join(dir, 'plugins', 'telemetry', 'scripts', 'weekly_report.test.py'),
    'from weekly_report import build_sessions\ndef test_build(): assert build_sessions() == []\n',
  );

  // Real source file containing substring "test" (attestation.ts) that IS truly untested
  fs.writeFileSync(path.join(dir, 'src', 'attestation.ts'), 'export function verifyAttestation() { return true; }\n');

  // Core TS fixture files
  fs.writeFileSync(path.join(dir, 'src', 'engine.ts'), 'export function runEngine() { return 1; }\n');
  fs.writeFileSync(path.join(dir, 'src', 'hub.ts'), 'export function complexHub() { return 2; }\n');
  fs.writeFileSync(path.join(dir, 'src', 'caller1.ts'), 'import { runEngine } from "./engine";\n');
  fs.writeFileSync(path.join(dir, 'src', 'caller2.ts'), 'import { complexHub } from "./hub";\n');
  fs.writeFileSync(path.join(dir, 'src', 'unused.ts'), 'export function orphanHelper() { return 0; }\n');
  fs.writeFileSync(path.join(dir, 'tests', 'engine.test.ts'), 'export function testEngine() {}\n');

  // Rust file + unrelated TS files & build artifact that collide on property name `status`
  fs.writeFileSync(path.join(dir, 'crates', 'host', 'src', 'cloud_sync.rs'), 'pub struct Sync { pub status: u8 }\npub fn sync_cloud() {}\n');
  fs.writeFileSync(path.join(dir, 'apps', 'web', '.wrangler', 'tmp', 'functionsWorker-1.js'), 'export const s = obj.status;\n');

  // 14 distinct caller files for uncapped >10-file blast radius verification
  fs.writeFileSync(path.join(dir, 'src', 'wide_hub.ts'), 'export function wideFn() { return 42; }\n');
  for (let i = 1; i <= 14; i += 1) {
    fs.writeFileSync(path.join(dir, 'src', `wide_caller_${i}.ts`), 'import { wideFn } from "./wide_hub";\n');
  }

  fs.writeFileSync(
    path.join(dir, '.ast-graph', 'manifest.json'),
    JSON.stringify({
      repoName: path.basename(dir),
      languages: ['typescript', 'python', 'rust'],
      testRunner: 'npx vitest run',
    }),
  );

  fs.writeFileSync(
    path.join(dir, '.intent-graph', 'overlay.json'),
    JSON.stringify({
      features: [
        {
          id: 'feat-1',
          name: 'Engine Core',
          behaviors: [
            {
              status: 'active',
              summary: 'Handles missing symbol link',
              files: ['src/deleted_file.ts'],
              symbols: ['goneFn'],
              tests: ['tests/engine.test.ts'],
            },
            {
              status: 'active',
              summary: 'Runs hub without covering tests',
              files: ['src/hub.ts'],
              symbols: ['complexHub'],
              tests: [],
            },
          ],
        },
      ],
    }),
  );

  if (DatabaseSync) {
    const db = new DatabaseSync(path.join(dir, '.ast-graph', 'ast.db'));
    db.exec(`
      CREATE TABLE nodes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        qualified_name TEXT NOT NULL,
        package_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        language TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        start_col INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        end_col INTEGER NOT NULL,
        signature TEXT NOT NULL,
        docstring TEXT NOT NULL,
        exported INTEGER NOT NULL,
        complexity INTEGER NOT NULL,
        properties_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE symbol_ids (sid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE) STRICT;
      CREATE TABLE file_ids (fid INTEGER PRIMARY KEY, file_path TEXT NOT NULL UNIQUE) STRICT;
      CREATE TABLE edge_kinds (kid INTEGER PRIMARY KEY, kind TEXT NOT NULL UNIQUE) STRICT;
      CREATE TABLE edge_rows (
        src_sid INTEGER NOT NULL,
        kid INTEGER NOT NULL,
        dst_sid INTEGER NOT NULL,
        fid INTEGER NOT NULL,
        line INTEGER NOT NULL,
        col INTEGER NOT NULL,
        weight REAL NOT NULL,
        properties_json TEXT NOT NULL,
        PRIMARY KEY (src_sid, kid, dst_sid, fid, line)
      ) WITHOUT ROWID, STRICT;
      CREATE INDEX idx_edge_rows_reverse ON edge_rows(dst_sid, kid, src_sid);
      CREATE INDEX idx_nodes_file ON nodes(file_path);
    `);

    const insertNode = db.prepare(
      'INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?)',
    );
    const insertSid = db.prepare('INSERT INTO symbol_ids VALUES (?, ?)');
    const insertFid = db.prepare('INSERT INTO file_ids VALUES (?, ?)');
    const insertKind = db.prepare('INSERT INTO edge_kinds VALUES (?, ?)');
    const insertEdge = db.prepare('INSERT INTO edge_rows VALUES (?, ?, ?, ?, ?, 0, 1.0, ?)');

    const nodeRows = [
      [1, 'n_engine', 'Function', 'runEngine', 'src/engine.ts', 'typescript', 1, 10, 1, 6],
      [2, 'n_hub', 'Function', 'complexHub', 'src/hub.ts', 'typescript', 1, 45, 1, 24],
      [3, 'n_caller1', 'Function', 'c1', 'src/caller1.ts', 'typescript', 1, 5, 0, 2],
      [4, 'n_caller2a', 'Function', 'c2a', 'src/caller2.ts', 'typescript', 1, 5, 0, 2],
      [5, 'n_caller2b', 'Function', 'c2b', 'src/caller2.ts', 'typescript', 10, 15, 0, 2],
      [6, 'n_test_eng', 'TestCase', 'testEngine', 'tests/engine.test.ts', 'typescript', 1, 8, 0, 1],
      [7, 'n_unused', 'Function', 'orphanHelper', 'src/unused.ts', 'typescript', 1, 12, 1, 9],
      // Subpackage node:test
      [8, 'n_mini_core', 'Function', 'runCore', 'plugins/mini/scripts/core.mjs', 'javascript', 1, 10, 1, 5],
      [9, 'n_mini_test', 'TestCase', 'testCore', 'plugins/mini/test/core.test.mjs', 'javascript', 1, 8, 0, 1],
      // Python hub WITH sibling file-level test (NO AST test edge)
      [10, 'n_py_hub', 'Function', 'build_sessions', 'plugins/telemetry/scripts/weekly_report.py', 'python', 1, 50, 1, 30],
      [11, 'n_py_c1', 'Function', 'run_a', 'plugins/telemetry/scripts/weekly_report.py', 'python', 60, 70, 0, 2],
      [12, 'n_py_c2', 'Function', 'run_b', 'plugins/telemetry/scripts/weekly_report.py', 'python', 75, 85, 0, 2],
      // Source file containing "test" substring (`attestation.ts`), truly untested
      [13, 'n_attest', 'Function', 'verifyAttestation', 'src/attestation.ts', 'typescript', 1, 40, 1, 18],
      // Rust file + Property node `status` + cross-language TS/wrangler callers
      [14, 'n_rs_fn', 'Function', 'sync_cloud', 'crates/host/src/cloud_sync.rs', 'rust', 2, 10, 1, 5],
      [15, 'n_rs_prop', 'Property', 'status', 'crates/host/src/cloud_sync.rs', 'rust', 1, 1, 1, 1],
      [16, 'n_wrangler', 'Function', 'workerFn', 'apps/web/.wrangler/tmp/functionsWorker-1.js', 'javascript', 1, 5, 0, 1],
      // Wide hub with 14 distinct caller files
      [17, 'n_wide_hub', 'Function', 'wideFn', 'src/wide_hub.ts', 'typescript', 1, 10, 1, 6],
    ];
    for (let i = 1; i <= 14; i += 1) {
      nodeRows.push([
        100 + i,
        `n_wc_${i}`,
        'Function',
        `wc_${i}`,
        `src/wide_caller_${i}.ts`,
        'typescript',
        1,
        5,
        0,
        1,
      ]);
    }

    for (const [sid, id, kind, name, fp, lang, sl, el, exp, cx] of nodeRows) {
      insertNode.run(id, kind, name, name, 'pkg', fp, lang, sl, el, '', '', exp, cx, '{}');
      insertSid.run(sid, id);
    }
    insertFid.run(1, 'src/caller1.ts');
    insertFid.run(2, 'src/caller2.ts');
    insertFid.run(3, 'tests/engine.test.ts');
    insertKind.run(1, 'CALLS');
    insertKind.run(2, 'TESTS_SYMBOL');
    insertKind.run(3, 'REFERENCES');
    insertKind.run(4, 'READS_PROPERTY');

    // caller1 calls runEngine; testEngine tests runEngine
    insertEdge.run(3, 1, 1, 1, 2, '{}');
    insertEdge.run(6, 2, 1, 3, 2, '{}');
    // caller2a & caller2b call complexHub (fanIn=2, complexity=24, untested!)
    insertEdge.run(4, 1, 2, 2, 2, '{}');
    insertEdge.run(5, 1, 2, 2, 12, '{}');
    // Subpackage core.test.mjs tests runCore
    insertEdge.run(9, 2, 8, 3, 2, '{}');
    // Python build_sessions has fanIn=2, complexity=30, NO AST test edge (but sibling weekly_report.test.py!)
    insertEdge.run(11, 1, 10, 1, 61, '{}');
    insertEdge.run(12, 1, 10, 1, 76, '{}');
    // attestation.ts verifyAttestation has fanIn=2, complexity=18, truly untested
    insertEdge.run(4, 1, 13, 2, 3, '{}');
    insertEdge.run(5, 1, 13, 2, 13, '{}');
    // Cross-language pollution on Rust file: TS caller & wrangler artifact & TS test referencing `status` Property + cross-lang CALLS
    insertEdge.run(3, 4, 15, 1, 4, '{}');
    insertEdge.run(16, 1, 14, 1, 3, '{}');
    insertEdge.run(3, 1, 14, 1, 5, '{}');
    insertEdge.run(6, 2, 15, 3, 4, '{}');
    insertEdge.run(6, 2, 14, 3, 5, '{}');
    // 14 TS callers to wideFn
    for (let i = 1; i <= 14; i += 1) {
      insertEdge.run(100 + i, 1, 17, 1, i, '{}');
    }
    db.close();
  }
  return dir;
}

test('isSafeTargetedTestCommand and resolveSafeTestCommand require non-installing runners and block shell injection', () => {
  assert.equal(isSafeTargetedTestCommand('npx --no -- vitest run tests/engine.test.ts'), true);
  assert.equal(isSafeTargetedTestCommand('npx --no -- jest tests/engine.test.ts'), true);
  assert.equal(isSafeTargetedTestCommand('uv run pytest -q tests/test_voice.py'), true);
  assert.equal(isSafeTargetedTestCommand('node --test test/ideator.test.mjs'), true);
  assert.equal(isSafeTargetedTestCommand('go test ./internal/api'), true);
  assert.equal(isSafeTargetedTestCommand('cargo test --test integration'), true);

  // Bare `npx` without `--no` must be strictly rejected so Silent Flush never auto-installs packages
  assert.equal(isSafeTargetedTestCommand('npx vitest run tests/engine.test.ts'), false);
  assert.equal(isSafeTargetedTestCommand('npx jest tests/engine.test.ts'), false);

  // Path classifiers handle real source names like attestation.ts / inspector.ts vs build artifacts
  assert.equal(isTestFilePath('src/attestation.ts'), false);
  assert.equal(isTestFilePath('src/inspector.ts'), false);
  assert.equal(isTestFilePath('plugins/weekly-agent-telemetry/scripts/weekly_agent_report.test.py'), true);
  assert.equal(isIgnoredArtifactPath('apps/web/.wrangler/tmp/pages-1/functionsWorker-0.1.js'), true);

  // Injection / traversal / arbitrary runners strictly rejected
  for (const bad of [
    'npx --no -- vitest run tests/a.test.ts; rm -rf /',
    'npx --no -- vitest run $(whoami)',
    'node --test test/a.mjs | cat /etc/passwd',
    'node --test ../outside.test.mjs',
    'npx --no -- vitest run /etc/hosts',
    'bash -c "npm test"',
    'node --eval "process.exit(0)"',
    'uv run pytest --eval=1 tests/a.py',
  ]) {
    assert.equal(isSafeTargetedTestCommand(bad), false, `Must reject unsafe command: ${bad}`);
  }

  assert.equal(
    resolveSafeTestCommand('', 'npm test', 'npx --no -- vitest run tests/engine.test.ts'),
    'npx --no -- vitest run tests/engine.test.ts',
    'Validated non-installing targetedTestCommand should take precedence when repoPath omitted',
  );
  assert.equal(
    resolveSafeTestCommand('', 'npm test', 'npx vitest run tests/engine.test.ts'),
    'npm test',
    'Bare npx vitest without --no must fall back to repo test command',
  );
  assert.equal(
    resolveSafeTestCommand('', 'npm test', 'npx --no -- vitest run tests/a.ts; rm -rf /'),
    'npm test',
    'Unsafe targetedTestCommand must be ignored in favor of safe fallback',
  );

  // Missing local node_modules/.bin/vitest must fall back to repo test command
  const noVitestRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-novitest-'));
  try {
    fs.mkdirSync(path.join(noVitestRepo, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(noVitestRepo, 'package.json'),
      JSON.stringify({ name: 'no-vitest', scripts: { test: 'node --test' } }),
    );
    fs.writeFileSync(path.join(noVitestRepo, 'tests', 'a.test.mjs'), "import test from 'node:test';\n");
    assert.equal(
      verifyTargetedTestCommandForRepo(noVitestRepo, 'npx --no -- vitest run tests/a.test.mjs'),
      false,
    );
    assert.equal(
      resolveSafeTestCommand(noVitestRepo, 'npm test', 'npx --no -- vitest run tests/a.test.mjs'),
      'npm test',
    );
    assert.equal(
      resolveSafeTestCommand(noVitestRepo, 'npm test', 'node --test tests/a.test.mjs'),
      'node --test tests/a.test.mjs',
    );
    // node --test must reject non-test source files
    fs.mkdirSync(path.join(noVitestRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(noVitestRepo, 'src', 'app.mjs'), 'export const x = 1;\n');
    assert.equal(
      verifyTargetedTestCommandForRepo(noVitestRepo, 'node --test src/app.mjs'),
      false,
      'node --test must reject non-test source files',
    );
    // Reject narrow command when targetFiles contains an omitted or brand-new test file
    assert.equal(
      verifyTargetedTestCommandForRepo(
        noVitestRepo,
        'node --test tests/a.test.mjs',
        ['tests/a.test.mjs', 'tests/new_uncreated.test.mjs'],
      ),
      false,
      'Must reject narrow command when targetFiles contains a new uncreated test file',
    );
    // resolveVerificationCommands pairs targeted fast-fail + full repo suite so regressions cannot pass green
    assert.deepEqual(
      resolveVerificationCommands(noVitestRepo, 'npm test', 'node --test tests/a.test.mjs', ['tests/a.test.mjs']),
      ['node --test tests/a.test.mjs', 'npm test'],
    );
    assert.deepEqual(
      resolveVerificationCommands(
        noVitestRepo,
        'npm test',
        'node --test tests/a.test.mjs',
        ['tests/new_uncreated.test.mjs'],
      ),
      ['npm test'],
    );
  } finally {
    fs.rmSync(noVitestRepo, { recursive: true, force: true });
  }
});

test('ast-graph-bridge enforces same-language blast, nearest-package runners, uncapped counts, and sibling test fallback', { skip: !DatabaseSync }, () => {
  clearAstBridgeCache();
  const repo = createFixtureAstRepo();
  const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-no-ast-'));
  try {
    // Missing .ast-graph/ast.db degrades cleanly to null
    assert.equal(getAstGraphStatus(emptyRepo).available, false);
    assert.equal(queryAstRepoInsights(emptyRepo), null);
    assert.equal(queryAstBlastAndTests(emptyRepo, ['src/engine.ts']), null);

    const status = getAstGraphStatus(repo);
    assert.equal(status.available, true);
    assert.equal(status.hasIntentOverlay, true);

    const insights = queryAstRepoInsights(repo);
    assert.equal(insights.available, true);
    assert.ok(insights.astHash.length === 16);

    // File-level test fallback must suppress build_sessions (tested by sibling weekly_report.test.py)
    assert.equal(
      insights.untestedHighFanInHubs.some((h) => h.name === 'build_sessions'),
      false,
      'Sibling test file evidence must suppress false-positive untested hub',
    );
    // Real untested hubs including attestation.ts (contains "test" substring) MUST be detected
    assert.ok(insights.untestedHighFanInHubs.some((h) => h.name === 'complexHub' && h.riskScore === 48));
    assert.ok(
      insights.untestedHighFanInHubs.some((h) => h.name === 'verifyAttestation' && h.filePath === 'src/attestation.ts'),
      'Real source files containing "test" (like attestation.ts) must not be dropped',
    );
    assert.ok(insights.deadExports.some((d) => d.name === 'orphanHelper'));
    assert.equal(insights.driftFindings.length, 2);
    assert.ok(insights.driftFindings.some((d) => d.kind === 'broken_link'));
    assert.ok(insights.driftFindings.some((d) => d.kind === 'untested_behavior'));

    // Cached second call returns identical reference
    assert.equal(queryAstRepoInsights(repo), insights);

    // Blast radius + local vitest --no command for src/engine.ts
    const bt = queryAstBlastAndTests(repo, ['src/engine.ts']);
    assert.ok(bt);
    assert.equal(bt.blastRadius.callers, 1);
    assert.equal(bt.blastRadius.callersCapped, false);
    assert.equal(bt.blastRadius.affectedFiles, 1);
    assert.equal(bt.blastRadius.riskLevel, 'low');
    assert.deepEqual(bt.coveringTestFiles, ['tests/engine.test.ts']);
    assert.equal(bt.targetedTestCommand, 'npx --no -- vitest run tests/engine.test.ts');
    assert.equal(bt.symbols[0].name, 'runEngine');

    // Nearest package.json using `node --test` must beat repo-wide `manifest.testRunner: "npx vitest run"`
    const btMini = queryAstBlastAndTests(repo, ['plugins/mini/scripts/core.mjs']);
    assert.ok(btMini);
    assert.deepEqual(btMini.coveringTestFiles, ['plugins/mini/test/core.test.mjs']);
    assert.equal(btMini.targetedTestCommand, 'node --test plugins/mini/test/core.test.mjs');

    // Target list containing BOTH test files AND source files MUST KEEP the target test files!
    const btWithTargetTests = queryAstBlastAndTests(
      repo,
      ['plugins/mini/test/core.test.mjs', 'plugins/mini/scripts/core.mjs'],
      { noCache: true },
    );
    assert.ok(btWithTargetTests);
    assert.ok(
      btWithTargetTests.coveringTestFiles.includes('plugins/mini/test/core.test.mjs'),
      'Target test files must never be dropped from coveringTestFiles by NOT IN',
    );
    assert.equal(
      btWithTargetTests.targetedTestCommand,
      'node --test plugins/mini/test/core.test.mjs',
    );

    // Target list referencing a brand-new (uncreated) test file must NOT return a narrow unrelated command
    const btNewTest = queryAstBlastAndTests(
      repo,
      ['src/engine.ts', 'tests/new_subscribe.test.ts'],
      { noCache: true },
    );
    assert.ok(btNewTest);
    assert.equal(
      btNewTest.targetedTestCommand,
      '',
      'New uncreated target test file must force fallback to full repo suite',
    );

    // Cross-language & Property collisions + .wrangler build artifacts must NOT pollute Rust blast or tests
    const btRust = queryAstBlastAndTests(repo, ['crates/host/src/cloud_sync.rs']);
    assert.ok(btRust);
    assert.equal(btRust.blastRadius.callers, 0, 'TS callers and .wrangler artifacts must not pollute Rust blast');
    assert.equal(btRust.blastRadius.affectedFiles, 0);
    assert.deepEqual(btRust.coveringTestFiles, [], 'TS tests must never attach to Rust target files');
    assert.equal(btRust.targetedTestCommand, '');

    // Uncapped count >10 files reports true 14 files (not 10), and capped limit reports "+"
    const btWide = queryAstBlastAndTests(repo, ['src/wide_hub.ts'], { noCache: true });
    assert.ok(btWide);
    assert.equal(btWide.blastRadius.callers, 14);
    assert.equal(btWide.blastRadius.affectedFiles, 14);
    assert.equal(btWide.blastRadius.callersCapped, false);
    assert.equal(btWide.blastRadius.riskLevel, 'high');
    assert.match(btWide.blastRadius.summary, /14 callers across 14 files/);

    const btCapped = queryAstBlastAndTests(repo, ['src/wide_hub.ts'], { noCache: true, callerLimit: 10 });
    assert.ok(btCapped);
    assert.equal(btCapped.blastRadius.callersCapped, true);
    assert.equal(btCapped.blastRadius.riskLevel, 'high');
    assert.match(btCapped.blastRadius.summary, /10\+ callers across 10\+ files/);

    // buildTargetedTestCommand rejects nonexistent, escaping, or wrong-language files
    assert.equal(buildTargetedTestCommand(repo, ['../outside.test.ts', 'tests/missing.test.ts']), '');
    assert.equal(buildTargetedTestCommand(repo, ['tests/engine.test.ts'], null, ['crates/host/src/cloud_sync.rs']), '');
  } finally {
    clearAstBridgeCache();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(emptyRepo, { recursive: true, force: true });
  }
});
