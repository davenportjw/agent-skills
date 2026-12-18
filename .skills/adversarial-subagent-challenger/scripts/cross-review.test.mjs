import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parseAgyModelsOutput,
  selectOppositeModel,
  inferFamilyFromModel,
  isGeneratedDiffPath,
  selectTierForChange,
  parseDurationMs,
  runCommandInOwnProcessGroup,
  ensureGitExclude,
  getGitContext,
  detectRepoMutations,
  buildReviewId,
  buildVerifierPrompt,
  stageBlindMedia,
  buildBlindIgnorantPrompt,
  parseVerdictFromMarkdown,
  checkProductProof,
} from './cross-review.mjs';

const SAMPLE_AGY_MODELS = `
\r⠋ Fetching available models...
gemini-4-carbon-medium    Gemini 4 Carbon (Medium)
gemini-4-carbon-high      Gemini 4 Carbon (High)
gemini-4-neon-high        Gemini 4 Neon (High)
gemini-4-neon-medium      Gemini 4 Neon (Medium)
gemini-3.8-flash-high     Gemini 3.8 Flash (High)
claude-opus-5-5-max       Claude Opus 5.5 (Max)
claude-opus-5-5-high      Claude Opus 5.5 (High)
claude-opus-5-5-medium    Claude Opus 5.5 (Medium)
claude-sonnet-5-5-high    Claude Sonnet 5.5 (High)
`;

test('parseAgyModelsOutput extracts clean model slugs from both TTY spaces and piped TSV tabs', () => {
  const slugs = parseAgyModelsOutput(SAMPLE_AGY_MODELS);
  assert.ok(slugs.includes('claude-opus-5-5-high'));
  assert.ok(slugs.includes('gemini-4-neon-high'));
  assert.equal(slugs.length, 9);

  const pipedTsv = 'Fetching available models...\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\ngemini-4-neon-high\tGemini 4 Neon (High)\n';
  assert.deepEqual(parseAgyModelsOutput(pipedTsv), ['claude-opus-5-5-high', 'gemini-4-neon-high']);
});

test('selectOppositeModel picks frontier opposite-family model by effort and never selects flash/sonnet', () => {
  const slugs = parseAgyModelsOutput(SAMPLE_AGY_MODELS);
  assert.equal(selectOppositeModel(slugs, 'gemini', 'high'), 'claude-opus-5-5-high');
  assert.equal(selectOppositeModel(slugs, 'gemini', 'medium'), 'claude-opus-5-5-medium');
  assert.equal(selectOppositeModel(slugs, 'claude', 'high'), 'gemini-4-neon-high');
  assert.equal(selectOppositeModel(slugs, 'claude', 'medium'), 'gemini-4-neon-medium');
  // Never downgrades to sonnet or flash if frontier is absent
  assert.equal(selectOppositeModel(['claude-sonnet-5-5-high'], 'gemini', 'high'), null);
  assert.equal(selectOppositeModel(['fable-5.2-high'], 'gemini', 'high'), null);
  assert.equal(selectOppositeModel(['gemini-3.8-flash-high'], 'claude', 'high'), null);

  // Matches unprefixed opus-5.5-* slugs, newest revisions, low effort, and gemini-4-neon-2-*
  const modernSlugs = [
    'gemini-4-neon-high',
    'gemini-4-neon-2-high',
    'gemini-4-neon-2-low',
    'fable-5.2-high',
    'opus-5.0-high',
    'opus-5.5-max',
    'opus-5.5-high',
    'opus-5.5-medium',
    'opus-5.5-low',
  ];
  assert.equal(selectOppositeModel(modernSlugs, 'gemini', 'high'), 'opus-5.5-high');
  assert.equal(selectOppositeModel(modernSlugs, 'gemini', 'medium'), 'opus-5.5-medium');
  assert.equal(selectOppositeModel(modernSlugs, 'gemini', 'low'), 'opus-5.5-low');
  assert.equal(selectOppositeModel(modernSlugs, 'claude', 'high'), 'gemini-4-neon-2-high');
  assert.equal(selectOppositeModel(modernSlugs, 'claude', 'low'), 'gemini-4-neon-2-low');
  assert.equal(inferFamilyFromModel('opus-5.5-high'), 'claude');
  assert.equal(inferFamilyFromModel('fable-5.2-high'), 'claude');
  assert.equal(inferFamilyFromModel('hydrogen-l-tf-high'), 'gemini');
});

test('selectTierForChange chooses quick/lib/surface tiers conditionally by non-generated diff size and risk', () => {
  // Tiny low-risk code tweak -> quick
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 1, lines: 18, changed_files: ['src/util.ts'] } }).tier,
    'quick',
  );
  // Docs/tests only up to 400 lines -> quick
  assert.equal(
    selectTierForChange({
      diffMetrics: { files: 5, lines: 250, changed_files: ['README.md', 'test/a.test.ts', 'docs/x.md'] },
    }).tier,
    'quick',
  );
  // Tiny UI change stays ui
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 1, lines: 4, changed_files: ['web/src/App.tsx'] } }).tier,
    'ui',
  );
  // Tiny security/auth change escalates out of quick
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 1, lines: 5, changed_files: ['src/auth/token.ts'] } }).tier,
    'cli',
  );
  // Medium non-UI/non-security change -> lib
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 4, lines: 180, changed_files: ['src/a.ts', 'src/b.ts'] } }).tier,
    'lib',
  );
  // Large CLI change -> cli
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 12, lines: 650, changed_files: ['src/cli.ts'] } }).tier,
    'cli',
  );
  // Parent recheck: tiny -> quick, larger -> recheck
  assert.equal(
    selectTierForChange({
      parent: 'r1',
      diffMetrics: { files: 1, lines: 12, changed_files: ['src/util.ts'] },
    }).tier,
    'quick',
  );
  assert.equal(
    selectTierForChange({
      parent: 'r1',
      diffMetrics: { files: 3, lines: 150, changed_files: ['src/util.ts'] },
    }).tier,
    'recheck',
  );
  // Generated-only diff -> quick
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 0, lines: 0, excluded_generated_files: 30, changed_files: [] } }).tier,
    'quick',
  );
  // Dependency & agent instruction files are NOT downgraded as plain docs
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 1, lines: 2, changed_files: ['requirements.txt'] } }).tier,
    'cli',
  );
  assert.equal(
    selectTierForChange({ diffMetrics: { files: 1, lines: 2, changed_files: ['plugins/p/hooks.json'] } }).tier,
    'cli',
  );
  assert.equal(
    selectTierForChange({
      diffMetrics: { files: 1, lines: 350, changed_files: ['.skills/foo/SKILL.md'] },
    }).tier,
    'lib',
  );
  // Nested src/build/compiler.ts is NOT treated as a generated build dir, while root build/ is.
  assert.equal(isGeneratedDiffPath('src/build/compiler.ts'), false);
  assert.equal(isGeneratedDiffPath('build/output.js'), true);
  assert.equal(isGeneratedDiffPath('plugins/p/build/output.js'), true);
});

test('getGitContext excludes dist/, *.map, and lockfiles from diffPatch/diffMetrics while still hashing them for mutation detection', () => {
  assert.equal(isGeneratedDiffPath('dist/index.js'), true);
  assert.equal(isGeneratedDiffPath('plugins/ast-graph/dist/cli.js.map'), true);
  assert.equal(isGeneratedDiffPath('package-lock.json'), true);
  assert.equal(isGeneratedDiffPath('cmd/app/static/assets/index-Ab12.css'), true);
  assert.equal(isGeneratedDiffPath('app/static/assets/helper.py'), false);
  assert.equal(isGeneratedDiffPath('src/index.ts'), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-gen-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', tmp, ...a], { encoding: 'utf8' });
    git('init', '-q');
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'plugins', 'p', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(tmp, 'plugins', 'p', 'dist', 'a.js'), 'exports.a = 1;\n');
    fs.writeFileSync(path.join(tmp, 'plugins', 'p', 'dist', 'a.js.map'), '{"version":3}\n');
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), '{"lockfileVersion":3}\n');
    git('add', '.');
    git('-c', 'user.email=v@x', '-c', 'user.name=v', 'commit', '-qm', 'init');

    fs.writeFileSync(path.join(tmp, 'src', 'a.ts'), 'export const a = 2;\nexport const b = 3;\n');
    fs.writeFileSync(path.join(tmp, 'plugins', 'p', 'dist', 'a.js'), 'exports.a = 2;\n'.repeat(500));
    fs.writeFileSync(path.join(tmp, 'plugins', 'p', 'dist', 'a.js.map'), 'x'.repeat(20_000));
    fs.writeFileSync(path.join(tmp, 'package-lock.json'), '{"lockfileVersion":3,"n":1}\n');

    const ctx = getGitContext(tmp, 'HEAD');
    assert.equal(ctx.diffMetrics.files, 1);
    assert.equal(ctx.diffMetrics.lines, 3);
    assert.equal(ctx.diffMetrics.excluded_generated_files, 3);
    assert.deepEqual(ctx.diffMetrics.changed_files, ['src/a.ts']);
    assert.ok(ctx.diffPatch.includes('src/a.ts'));
    assert.equal(ctx.diffPatch.includes('dist/a.js'), false);
    assert.equal(ctx.diffPatch.includes('package-lock.json'), false);

    // Tampering with excluded dist/a.js is still detected by detectRepoMutations.
    fs.writeFileSync(path.join(tmp, 'plugins', 'p', 'dist', 'a.js'), 'tampered\n');
    const after = getGitContext(tmp, 'HEAD');
    assert.deepEqual(detectRepoMutations(ctx, after), ['plugins/p/dist/a.js']);

    // Oversized (>512 KB) untracked source file must NOT round down to 0 lines / quick tier,
    // and untracked generated files are counted in excluded_generated_files.
    fs.writeFileSync(path.join(tmp, 'src', 'engine.ts'), 'export const line = "abcdef0123456789abcdef0123456789";\n'.repeat(12_000));
    fs.writeFileSync(path.join(tmp, 'plugins', 'p', 'dist', 'new-bundle.js'), 'x'.repeat(100));
    const bigCtx = getGitContext(tmp, 'HEAD');
    assert.ok(bigCtx.diffMetrics.lines > 400, `expected >400 lines, got ${bigCtx.diffMetrics.lines}`);
    assert.equal(selectTierForChange({ diffMetrics: bigCtx.diffMetrics }).tier, 'lib');
    assert.equal(bigCtx.diffMetrics.excluded_generated_files, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runCommandInOwnProcessGroup reaps leaked grandchildren holding stdout open and parseDurationMs parses units', async () => {
  assert.equal(parseDurationMs('150s'), 150_000);
  assert.equal(parseDurationMs('5m'), 300_000);
  assert.equal(parseDurationMs('1m30s'), 90_000);
  assert.equal(parseDurationMs('250ms'), 250);
  assert.equal(parseDurationMs('42'), 42_000);
  assert.equal(parseDurationMs('bad', 1234), 1234);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-pg-'));
  const pidFile = path.join(tmp, 'grandchild.pid');
  try {
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      gc.unref();
      process.stdout.write('{"ok":true}\\n');
      process.exit(0);
    `;
    const res = await runCommandInOwnProcessGroup(process.execPath, ['-e', script], {
      cwd: tmp,
      timeoutMs: 10_000,
      killGraceMs: 150,
    });
    assert.match(res.stdout, /\{"ok":true\}/);
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(gcPid > 0);
    let alive = false;
    try {
      process.kill(gcPid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    assert.equal(alive, false, `grandchild pid ${gcPid} should have been reaped`);

    // Top-level await subprocess with stdio:'ignore' grandchild must exit 0 (never 13) and reap grandchild.
    const moduleUrl = new URL('./cross-review.mjs', import.meta.url).href;
    const pidFile2 = path.join(tmp, 'grandchild-ignore.pid');
    const tlaScript = `
      import { runCommandInOwnProcessGroup } from ${JSON.stringify(moduleUrl)};
      const childCode = \`
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(pidFile2)}, String(gc.pid));
        gc.unref();
        process.stdout.write('DONE\\\\n');
      \`;
      const r = await runCommandInOwnProcessGroup(process.execPath, ['-e', childCode], {
        cwd: ${JSON.stringify(tmp)},
        timeoutMs: 10000,
        killGraceMs: 150,
      });
      process.stdout.write(JSON.stringify({ ok: true, out: r.stdout.trim() }) + '\\n');
    `;
    const tlaOut = execFileSync(process.execPath, ['--input-type=module', '-e', tlaScript], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(tlaOut.trim()), { ok: true, out: 'DONE' });
    const gcPid2 = Number(fs.readFileSync(pidFile2, 'utf8').trim());
    assert.ok(gcPid2 > 0);
    let alive2 = false;
    try {
      process.kill(gcPid2, 0);
      alive2 = true;
    } catch {
      alive2 = false;
    }
    assert.equal(alive2, false, `stdio:ignore grandchild pid ${gcPid2} should have been reaped`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureGitExclude adds .cross-reviews/ to .git/info/exclude idempotently without dirtying git status', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-git-'));
  try {
    execFileSync('git', ['init', '-q', tmp]);
    assert.equal(ensureGitExclude(tmp), true);
    assert.equal(ensureGitExclude(tmp), true); // idempotent
    const excludeContent = fs.readFileSync(path.join(tmp, '.git', 'info', 'exclude'), 'utf8');
    const count = excludeContent.split('\n').filter((l) => l.trim() === '.cross-reviews/').length;
    assert.equal(count, 1);

    fs.mkdirSync(path.join(tmp, '.cross-reviews', 'runs', 'test-1'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.cross-reviews', 'runs', 'test-1', 'review.md'), 'hi');
    const status = execFileSync('git', ['-C', tmp, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.equal(status.trim(), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('buildVerifierPrompt puts Role Banner and Pass 1 Use the Product before Pass 2 Technical Audit', () => {
  const prompt = buildVerifierPrompt({
    repoRoot: '/tmp/my-app',
    authorFamily: 'gemini',
    verifierFamily: 'claude',
    verifierModel: 'claude-opus-5-5-high',
    tier: 'ui',
    userPrompt: 'Make the calendar gray out uncompleted days',
    launchInfo: 'npm run dev -> http://127.0.0.1:3000',
    testCmd: 'npm test',
    invariantFiles: ['/tmp/my-app/AGENTS.md'],
    evidenceDir: '/tmp/my-app/.cross-reviews/runs/r1/evidence',
    diffStat: ' ui/cal.css | 4 ++--',
    statusPorcelain: ' M ui/cal.css',
    astGraphCli: '/Users/test/.gemini/config/plugins/ast-graph/dist/cli.js',
    images: ['/tmp/ref.png'],
    parentReview: null,
  });

  const idxRole = prompt.indexOf('# ROLE BANNER');
  const idxPass1 = prompt.indexOf('# PASS 1 (MANDATORY FIRST): USE THE PRODUCT');
  const idxPass2 = prompt.indexOf('# PASS 2: ADVERSARIAL TECHNICAL AUDIT');
  assert.ok(idxRole >= 0 && idxPass1 > idxRole && idxPass2 > idxPass1);
  assert.match(prompt, /\*\*DO NOT\*\* invoke another cross-family verifier/i);
  assert.match(prompt, /\/tmp\/my-app\/\.cross-reviews\/runs\/r1\/evidence/);
  assert.match(prompt, /## Live Product Verification/);
});

test('parseVerdictFromMarkdown and checkProductProof detect missing product proof on UI APPROVED', () => {
  const codeOnlyApproval = `VERDICT: APPROVED

## Live Product Verification
None. Read the CSS diff only.

## Blocking Findings
None.`;

  assert.equal(parseVerdictFromMarkdown(codeOnlyApproval), 'APPROVED');
  const check1 = checkProductProof({
    tier: 'ui',
    verdict: 'APPROVED',
    reviewText: codeOnlyApproval,
    evidenceFiles: [],
  });
  assert.equal(check1.productUsed, false);
  assert.equal(check1.missingProofWarning, true);

  const realProductApproval = `VERDICT: APPROVED

## Live Product Verification
Booted http://127.0.0.1:3000, drove Playwright across desktop (1440x900) and mobile (390x844), saved desktop.png and inspected by eye.

## Blocking Findings
None.`;

  const check2 = checkProductProof({
    tier: 'ui',
    verdict: 'APPROVED',
    reviewText: realProductApproval,
    evidenceFiles: ['/tmp/evidence/desktop.png'],
  });
  assert.equal(check2.productUsed, true);
  assert.equal(check2.missingProofWarning, false);

  // Pure library tier does not trigger missing proof warning
  const checkLib = checkProductProof({
    tier: 'lib',
    verdict: 'APPROVED',
    reviewText: codeOnlyApproval,
    evidenceFiles: [],
  });
  assert.equal(checkLib.missingProofWarning, false);

  // Negated prose + stray evidence file must NOT pass product proof
  const lazySkip = `VERDICT: APPROVED

## Live Product Verification
Did not run the product; did not probe anything at https://example.com because I could not.

## Blocking Findings
None.`;
  assert.equal(
    checkProductProof({ tier: 'ui', verdict: 'APPROVED', reviewText: lazySkip, evidenceFiles: ['/x/notes.txt'] }).productUsed,
    false,
  );
  assert.equal(
    checkProductProof({ tier: 'ui', verdict: 'APPROVED', reviewText: lazySkip, evidenceFiles: [] }).productUsed,
    false,
  );
  // 3c: "never" / "was not" negation must NOT pass
  const neverRan = `VERDICT: APPROVED

## Live Product Verification
- The live probe was never actually executed by me today ok.

## Blocking Findings
None.`;
  assert.equal(
    checkProductProof({ tier: 'ui', verdict: 'APPROVED', reviewText: neverRan, evidenceFiles: [] }).productUsed,
    false,
  );
  // 3e: Missing ## Live Product Verification section + stray evidence file must NOT pass
  assert.equal(
    checkProductProof({ tier: 'ui', verdict: 'APPROVED', reviewText: 'VERDICT: APPROVED\n\nLooks good.', evidenceFiles: ['/x/unrun-probe.mjs'] }).productUsed,
    false,
  );

  // Negated / free-text verdict prose without explicit VERDICT: line must fail closed (never APPROVED)
  assert.equal(parseVerdictFromMarkdown('I have not APPROVED this; rework needed'), 'REWORK_REQUESTED');
  assert.equal(parseVerdictFromMarkdown('I cannot say this is APPROVED'), 'REWORK_REQUESTED');
  assert.equal(parseVerdictFromMarkdown('Not yet approved'), 'REWORK_REQUESTED');
  assert.equal(parseVerdictFromMarkdown('Everything looks approved to me'), 'UNKNOWN');
});

test('detectRepoMutations catches edits to dirty files, untracked dirs, and non-ASCII filenames, and buildReviewId has zero collisions in 2000 calls', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-mut-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', tmp, ...a], { encoding: 'utf8' });
    execFileSync('git', ['init', '-q', tmp]);
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'v1\n');
    fs.writeFileSync(path.join(tmp, 'ünï.txt'), 'u1\n');
    git('add', 'a.txt', 'ünï.txt');
    git('-c', 'user.email=v@x', '-c', 'user.name=v', 'commit', '-qm', 'init');
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'v1\nauthor\n');
    fs.writeFileSync(path.join(tmp, 'ünï.txt'), 'u1\nauthor\n');
    fs.mkdirSync(path.join(tmp, 'newdir'));
    fs.writeFileSync(path.join(tmp, 'newdir', 'x.ts'), 'author\n');

    const before = getGitContext(tmp, 'HEAD');
    // Simulate verifier tampering with dirty a.txt, dirty non-ASCII ünï.txt, and dropping a file in untracked newdir/
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'v1\nauthor\ntampered\n');
    fs.writeFileSync(path.join(tmp, 'ünï.txt'), 'u1\nauthor\ntampered\n');
    fs.writeFileSync(path.join(tmp, 'newdir', 'stray.mjs'), 'probe\n');
    const after = getGitContext(tmp, 'HEAD');
    const mutated = detectRepoMutations(before, after);
    assert.deepEqual(mutated, ['a.txt', 'newdir/stray.mjs', 'ünï.txt'].sort());

    // 2000 same-second review IDs must have zero collisions
    const ids = new Set(Array.from({ length: 2000 }, () => buildReviewId(1, 'abcdef0')));
    assert.equal(ids.size, 2000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI dry-run creates run dir, brief, manifest, and refuses same-family override', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-dry-'));
  try {
    execFileSync('git', ['init', '-q', tmp]);
    // Same-family override must fail with exit 2
    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'run',
            '--repo', tmp,
            '--author-family', 'gemini',
            '--model', 'gemini-4-carbon-high',
            '--prompt', 'test prompt',
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Cross-family violation/.test(String(err.stderr)),
    );

    // Valid opposite-family dry-run succeeds and writes manifest + brief + evidence dir
    const out = execFileSync(
      'node',
      [
        script,
        'run',
        '--repo', tmp,
        '--author-family', 'gemini',
        '--model', 'claude-opus-5-5-high',
        '--tier', 'cli',
        '--launch', 'node mycli.js --help',
        '--prompt', 'Verify CLI flags',
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'DRY_RUN');
    assert.equal(parsed.manifest.verifier_family, 'claude');
    assert.ok(fs.existsSync(parsed.manifest.brief_md));
    assert.ok(fs.existsSync(parsed.manifest.evidence_dir));
    // Git status remains completely clean
    const status = execFileSync('git', ['-C', tmp, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.equal(status.trim(), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('blind ignorant mode stages opaque neutral filenames, leaks zero repo/diff/doc info, and runs sandboxed dry-run', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-blind-'));
  const sandbox = path.join(tmp, 'sbx');
  try {
    const fakeShot = path.join(tmp, 'phase2a_brass_wind_rail_prototype.png');
    const fakeClip = path.join(tmp, 'milestone1_smoke_capture.mp4');
    fs.writeFileSync(fakeShot, 'PNGDATA');
    fs.writeFileSync(fakeClip, 'MP4DATA');

    const staged = stageBlindMedia([fakeShot, fakeClip], sandbox);
    assert.equal(staged.length, 2);
    assert.equal(staged[0].neutralName, 'frame_01.png');
    assert.equal(staged[1].neutralName, 'clip_01.mp4');
    assert.ok(fs.existsSync(staged[0].sandboxPath));

    const prompt = buildBlindIgnorantPrompt({
      verifierFamily: 'claude',
      verifierModel: 'claude-opus-5-5-high',
      premise: 'A cel-shaded sky-island arcade shooter for a big projector bay.',
      stagedFiles: staged,
    });
    assert.match(prompt, /Literal What-I-See Inventory/i);
    assert.match(prompt, /Immediate WTF & Immersion Breakers/i);
    assert.match(prompt, /frame_01\.png/);
    assert.match(prompt, /clip_01\.mp4/);
    // Must NEVER leak source filenames, repo paths, git diffs, or internal docs
    assert.ok(!prompt.includes('phase2a_brass_wind_rail_prototype'));
    assert.ok(!prompt.includes('milestone1_smoke_capture'));
    assert.ok(!prompt.includes('AGENTS.md'));
    assert.ok(!prompt.includes('RATER_BRIEF.md'));
    assert.ok(!prompt.includes('git diff'));

    // Dry-run via CLI subcommand `blind` enforces --sandbox and blind_isolated manifest
    const repoTmp = path.join(tmp, 'repo');
    fs.mkdirSync(repoTmp);
    execFileSync('git', ['init', '-q', repoTmp]);
    const out = execFileSync(
      'node',
      [
        script,
        'blind',
        '--repo', repoTmp,
        '--author-family', 'gemini',
        '--model', 'claude-opus-5-5-high',
        '--premise', 'A cel-shaded sky-island arcade shooter.',
        '--images', `${fakeShot},${fakeClip}`,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'DRY_RUN');
    assert.equal(parsed.manifest.tier, 'blind');
    assert.equal(parsed.manifest.blind_isolated, true);
    assert.deepEqual(parsed.manifest.staged_media, ['frame_01.png', 'clip_01.mp4']);
    assert.ok(parsed.agy_args_preview.includes('--sandbox'));
    const briefContent = fs.readFileSync(parsed.manifest.brief_md, 'utf8');
    assert.ok(!briefContent.includes(repoTmp));
    assert.ok(!briefContent.includes('phase2a_brass_wind_rail_prototype'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
