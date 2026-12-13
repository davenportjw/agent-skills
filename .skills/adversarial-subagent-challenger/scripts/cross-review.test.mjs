import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  parseAgyModelsOutput,
  selectOppositeModel,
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
  assert.equal(selectOppositeModel(['gemini-3.8-flash-high'], 'claude', 'high'), null);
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
