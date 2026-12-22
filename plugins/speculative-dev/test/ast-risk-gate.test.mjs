import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clearAstBridgeCache, evaluateBuildStructuralRisk } from '../scripts/ast-graph-bridge.mjs';
import { createSpeculativeWorktree, verifyAndGateWorktree, verifyAndGateWorktreeAsync } from '../scripts/runner.mjs';
const { DatabaseSync } = await import('node:sqlite').catch(() => ({ DatabaseSync: null }));
const git = (cwd, args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
const HUB = 'export function complexHub(x) {\n  return x + 1;\n}\n\nexport function safeLeaf() {\n  return 0;\n}\n';
const PASS = 'node -e "process.exit(0)"', lines = (n, p) => Array.from({ length: n }, (_, i) => `${p}${i} = ${i};`).join('\n') + '\n';
const wf = (r, rel, txt) => fs.writeFileSync(path.join(r, rel), txt);
function seedRepoAndAst(withDb = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ast-risk-'));
  for (const a of [['init', '-b', 'main'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test User']]) git(dir, a);
  for (const d of ['src', 'tests']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  for (const [f, c] of [['src/hub.ts', HUB], ['src/tested_hub.ts', 'export function testedFn() { return 1; }\n'], ['src/caller1.ts', 'import { complexHub } from "./hub";\n'], ['src/caller2.ts', 'import { complexHub } from "./hub";\n'], ['tests/tested_hub.test.ts', 'import { testedFn } from "../src/tested_hub";\n']]) wf(dir, f, c);
  git(dir, ['add', '.']); git(dir, ['commit', '-m', 'init']);
  if (!withDb) return dir;
  fs.mkdirSync(path.join(dir, '.ast-graph'), { recursive: true });
  const db = new DatabaseSync(path.join(dir, '.ast-graph', 'ast.db'));
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, qualified_name TEXT NOT NULL, package_name TEXT NOT NULL, file_path TEXT NOT NULL, language TEXT NOT NULL, start_line INTEGER NOT NULL, start_col INTEGER NOT NULL, end_line INTEGER NOT NULL, end_col INTEGER NOT NULL, signature TEXT NOT NULL, docstring TEXT NOT NULL, exported INTEGER NOT NULL, complexity INTEGER NOT NULL, properties_json TEXT NOT NULL) STRICT; CREATE TABLE symbol_ids (sid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE) STRICT; CREATE TABLE edge_kinds (kid INTEGER PRIMARY KEY, kind TEXT NOT NULL UNIQUE) STRICT; CREATE TABLE edge_rows (src_sid INTEGER NOT NULL, kid INTEGER NOT NULL, dst_sid INTEGER NOT NULL, fid INTEGER NOT NULL, line INTEGER NOT NULL, col INTEGER NOT NULL, weight REAL NOT NULL, properties_json TEXT NOT NULL, PRIMARY KEY (src_sid, kid, dst_sid, fid, line)) WITHOUT ROWID, STRICT;`);
  const insN = db.prepare("INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,0,?,0,'','',1,?,?)"), insS = db.prepare('INSERT INTO symbol_ids VALUES (?,?)'), insE = db.prepare("INSERT INTO edge_rows VALUES (?,?,?,?,?,0,1.0,'{}')");
  for (const [sid, id, kind, name, fp, sl, el, cx] of [[1, 'n_hub', 'Function', 'complexHub', 'src/hub.ts', 1, 3, 24], [2, 'n_leaf', 'Function', 'safeLeaf', 'src/hub.ts', 5, 7, 1], [3, 'n_c1', 'Function', 'c1', 'src/caller1.ts', 1, 2, 1], [4, 'n_c2', 'Function', 'c2', 'src/caller2.ts', 1, 2, 1], [5, 'n_thub', 'Function', 'testedFn', 'src/tested_hub.ts', 1, 1, 6], [6, 'n_ttest', 'TestCase', 'testFn', 'tests/tested_hub.test.ts', 1, 1, 1], [7, 'n_lowcx', 'Function', 'lowCxHub', 'src/lowcx.ts', 1, 1, 1]]) { insN.run(id, kind, name, name, 'pkg', fp, 'typescript', sl, el, cx, '{}'); insS.run(sid, id); }
  db.prepare("INSERT INTO edge_kinds VALUES (1, 'CALLS'), (2, 'TESTS_SYMBOL')").run(); insE.run(3, 1, 1, 1, 1); insE.run(4, 1, 1, 1, 1); insE.run(6, 2, 5, 1, 1);
  for (let i = 1; i <= 25; i += 1) { insN.run(`n_hi_${i}`, 'Function', `hi_${i}`, `hi_${i}`, 'pkg', `src/hi_${i}.ts`, 'typescript', 1, 1, 10, '{}'); insS.run(40 + i, `n_hi_${i}`); insE.run(6, 2, 40 + i, 1, i); if (i <= 10) { insN.run(`n_tc_${i}`, 'Function', `tc_${i}`, `tc_${i}`, 'pkg', `src/tc_${i}.ts`, 'typescript', 1, 1, 1, '{}'); insS.run(20 + i, `n_tc_${i}`); insE.run(20 + i, 1, 5, 1, i); insE.run(20 + i, 1, 7, 1, i); } }
  db.close(); return dir;
}
const runGate = (repo, slug, fn, opts = {}) => { const wt = createSpeculativeWorktree(repo, slug); fn(wt.worktreePath); return (opts.async ? verifyAndGateWorktreeAsync : verifyAndGateWorktree)(wt.worktreePath, { maxDiffLines: 250, testCommand: PASS, repoRoot: repo, branch: wt.branch, baseCommit: wt.baseCommit, ...opts }); };

test('AST risk gate fallback, risk-weighted caps, hub blocking, and rename/truncation/comment defenses', { skip: !DatabaseSync }, async () => {
  clearAstBridgeCache(); const repo = seedRepoAndAst(false), astRepo = seedRepoAndAst(true);
  try {
    assert.equal(evaluateBuildStructuralRisk(repo, ['src/hub.ts']), null);
    const overNoAst = runGate(repo, 'no-ast', (w) => wf(w, 'src/a.ts', lines(30, 'export const v')), { maxDiffLines: 20 });
    assert.equal(overNoAst.outcome, 'needs_attention');
    assert.equal(overNoAst.holdKind, 'diff_cap');
    assert.equal(overNoAst.flushed, false);
    const overFailNoAst = runGate(repo, 'no-ast-fail', (w) => wf(w, 'src/a.ts', lines(30, 'export const v')), { maxDiffLines: 20, testCommand: 'node -e "process.exit(1)"' });
    assert.equal(overFailNoAst.outcome, 'flushed_red');
    assert.equal(overFailNoAst.flushed, true);
    const iso = await runGate(astRepo, 'iso-320', (w) => wf(w, 'src/new_feat.ts', lines(320, 'export const f')), { async: true });
    assert.equal(iso.ok, true, iso.reason); assert.equal(iso.maxDiffLines, 500);
    const mdHold = runGate(astRepo, 'md-1x', (w) => wf(w, 'NOTES.md', lines(300, 'n')));
    assert.equal(mdHold.ok, false);
    assert.equal(mdHold.outcome, 'needs_attention');
    assert.equal(mdHold.holdKind, 'diff_cap');
    const wideWt = createSpeculativeWorktree(astRepo, 'wide-half');
    wf(wideWt.worktreePath, 'src/tested_hub.ts', 'export function testedFn() { return 1; }\n' + lines(150, 'export const e'));
    const wide = verifyAndGateWorktree(wideWt.worktreePath, { maxDiffLines: 250, testCommand: PASS, repoRoot: astRepo, branch: wideWt.branch, baseCommit: wideWt.baseCommit });
    assert.equal(wide.ok, false);
    assert.equal(wide.outcome, 'needs_attention');
    assert.equal(wide.flushed, false);
    assert.equal(wide.maxDiffLines, 125);
    assert.match(wide.reason, /within base cap \(250\) but exceeded AST risk-weighted cap \(125/);
    assert.equal(fs.existsSync(wideWt.worktreePath), true, 'worktree must be preserved when within base cap');
    const wideOverride = verifyAndGateWorktree(wideWt.worktreePath, { maxDiffLines: 250, astRiskGate: false, testCommand: PASS, repoRoot: astRepo, branch: wideWt.branch, baseCommit: wideWt.baseCommit });
    assert.equal(wideOverride.ok, true, wideOverride.reason);
    const wideOverBase = runGate(astRepo, 'wide-over-base', (w) => wf(w, 'src/tested_hub.ts', 'export function testedFn() { return 1; }\n' + lines(260, 'export const e')));
    assert.equal(wideOverBase.outcome, 'needs_attention');
    assert.equal(wideOverBase.holdKind, 'diff_cap');
    assert.equal(wideOverBase.flushed, false);
    const wideOverBaseFail = runGate(astRepo, 'wide-over-base-fail', (w) => wf(w, 'src/tested_hub.ts', 'export function testedFn() { return 1; }\n' + lines(260, 'export const e')), { testCommand: 'node -e "process.exit(1)"' });
    assert.equal(wideOverBaseFail.outcome, 'flushed_red');
    assert.equal(wideOverBaseFail.flushed, true);
    const hub = runGate(astRepo, 'hub-block', (w) => wf(w, 'src/hub.ts', HUB.replace('x + 1', 'x + 2')));
    assert.equal(hub.outcome, 'flushed_red'); assert.match(hub.reason, /complexHub/);
    assert.equal(runGate(astRepo, 'hub-25', (w) => { for (let i = 0; i < 24; i += 1) wf(w, `src/a${String(i).padStart(2, '0')}.ts`, `export const a${i} = ${i};\n`); wf(w, 'src/hub.ts', HUB.replace('x + 1', 'x + 9')); }).outcome, 'flushed_red');
    assert.equal(runGate(astRepo, 'hub-cmt', (w) => { wf(w, 'src/hub.ts', HUB.replace('x + 1', 'x + 5')); wf(w, 'tests/z.test.ts', '// TODO complexHub\n'); }).outcome, 'flushed_red');
    assert.equal(runGate(astRepo, 'hub-gap', (w) => wf(w, 'src/hub.ts', HUB.replace('}\n\nexport function safeLeaf', '}\n\nexport function mid() { return 1; }\n\nexport function safeLeaf'))).ok, true);
    assert.equal(runGate(astRepo, 'hub-off', (w) => wf(w, 'src/hub.ts', HUB.replace('x + 1', 'x + 2')), { astRiskGate: false }).ok, true);
    assert.equal(runGate(astRepo, 'safe-leaf', (w) => wf(w, 'src/hub.ts', HUB.replace('return 0;', 'return 42;'))).ok, true);
    const i2 = evaluateBuildStructuralRisk(astRepo, [...Array.from({ length: 25 }, (_, i) => `src/hi_${i + 1}.ts`), 'src/lowcx.ts', 'tests/unrelated.test.ts']);
    assert.equal(i2?.blocked, true); assert.ok(i2?.untestedHubs.some((h) => h.name === 'lowCxHub'));
    assert.equal(runGate(astRepo, 'hub-mv', (w) => { git(w, ['mv', 'src/hub.ts', 'src/hub_v2.ts']); wf(w, 'src/hub_v2.ts', HUB.replace('x + 1', 'x + 9')); git(w, ['add', '-A']); git(w, ['commit', '-m', 'mv']); }).outcome, 'flushed_red');
    assert.equal(runGate(astRepo, 'hub-test', (w) => { wf(w, 'src/hub.ts', HUB.replace('x + 1', 'x + 3')); wf(w, 'tests/hub.test.ts', 'import { complexHub } from "../src/hub";\nconsole.log(complexHub(1));\n'); }).ok, true);
  } finally { clearAstBridgeCache(); fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(astRepo, { recursive: true, force: true }); }
});
