import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  MAX_UNTRACKED_DIFF_BYTES,
  UNTRACKED_LINE_COUNT_MAX_BYTES,
  parseAgyModelsOutput,
  selectOppositeModel,
  selectSameFamilyModel,
  isLightweightModel,
  inferFamilyFromModel,
  isGeneratedDiffPath,
  isSecretUntrackedPath,
  hasSecretUntrackedContent,
  selectTierForChange,
  parseDurationMs,
  runCommandInOwnProcessGroup,
  ensureGitExclude,
  computeWorktreeReviewsKey,
  resolveDurableReviewsRoot,
  getGitContext,
  detectRepoMutations,
  detectQualityBar,
  detectQualityRubrics,
  resolveExplicitRubric,
  excerptPriorReviewForPrompt,
  parseRubricSummaryFromMarkdown,
  extractConcreteP0Findings,
  applyFloorGateDowngradeToMarkdown,
  enforceMinimumCriticBar,
  evaluateDeltaFloorStall,
  formatRubricBadge,
  parseCliArgs,
  buildReviewId,
  buildVerifierPrompt,
  buildBrutalCriticPrompt,
  stageBlindMedia,
  buildBlindIgnorantPrompt,
  parseVerdictFromMarkdown,
  checkProductProof,
  checkCriticProof,
  DEFAULT_KEEP_MEDIA_ROUNDS,
  DEFAULT_DELTA_FLOOR,
  MIN_READY_FOR_OPUS_SCORE,
  classifyVideoSeries,
  pruneCrossReviews,
  pruneGeneratedMediaAssets,
  compressWorktreeGit,
  compactWorktreeAfterCritic,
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
  assert.equal(selectOppositeModel(['sonnet-5.5-high'], 'gemini', 'high'), null);
  assert.equal(selectOppositeModel(['gemini-3.8-flash-high'], 'claude', 'high'), null);

  // Matches unprefixed opus-5.5-* slugs, synthetic newer numeric revisions, and low effort
  const modernSlugs = [
    'gemini-4-neon-high',
    'gemini-4-neon-99-high',
    'gemini-4-neon-99-low',
    'sonnet-5.5-high',
    'opus-5.0-high',
    'opus-5.5-max',
    'opus-5.5-high',
    'opus-5.5-medium',
    'opus-5.5-low',
  ];
  assert.equal(selectOppositeModel(modernSlugs, 'gemini', 'high'), 'opus-5.5-high');
  assert.equal(selectOppositeModel(modernSlugs, 'gemini', 'medium'), 'opus-5.5-medium');
  assert.equal(selectOppositeModel(modernSlugs, 'gemini', 'low'), 'opus-5.5-low');
  assert.equal(selectOppositeModel(modernSlugs, 'claude', 'high'), 'gemini-4-neon-99-high');
  assert.equal(selectOppositeModel(modernSlugs, 'claude', 'low'), 'gemini-4-neon-99-low');
  assert.equal(inferFamilyFromModel('opus-5.5-high'), 'claude');
  assert.equal(inferFamilyFromModel('sonnet-5.5-high'), 'claude');
  assert.equal(inferFamilyFromModel('gemini-4-hydrogen-high'), 'gemini');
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
    assert.ok(bigCtx.diffPatch.includes('diff --git a/src/engine.ts b/src/engine.ts'));
    assert.match(bigCtx.diffPatch, /omitted from diff\.patch:.*per-file cap/);
    assert.ok(bigCtx.diffPatch.length < UNTRACKED_LINE_COUNT_MAX_BYTES);
    assert.equal(bigCtx.diffPatch.includes('new-bundle.js'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('getGitContext includes non-generated untracked files in diffPatch and diffStat across edge cases', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-untracked-'));
  const cleanTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-apply-'));
  try {
    const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });
    git(tmp, 'init', '-q');
    git(cleanTarget, 'init', '-q');

    // Unborn HEAD: brand-new untracked text files, executable, empty, spaces/quotes, and no trailing newline.
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'one.ts'), 'export const one = 1;\n');
    fs.writeFileSync(path.join(tmp, 'src', 'no-nl.ts'), 'line1\nline2');
    fs.writeFileSync(path.join(tmp, 'src', 'empty.ts'), '');
    fs.writeFileSync(path.join(tmp, 'src', 'hello world.ts'), 'export const msg = "hi";\n');
    fs.writeFileSync(path.join(tmp, 'src', 'quote"name.ts'), 'export const q = true;\n');
    fs.writeFileSync(path.join(tmp, 'src', 'run.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tmp, 'dist-ignored.min.js'), 'minified();\n');

    const unbornCtx = getGitContext(tmp, 'HEAD');
    assert.equal(unbornCtx.head, null);
    assert.equal(unbornCtx.diffMetrics.tracked_files, 0);
    assert.equal(unbornCtx.diffMetrics.untracked_files, 6);
    assert.equal(unbornCtx.diffMetrics.lines, 7); // 1 + 2 + 0 + 1 + 1 + 2
    assert.equal(unbornCtx.diffMetrics.excluded_generated_files, 1);
    assert.ok(unbornCtx.diffPatch.includes('@@ -0,0 +1 @@\n+export const one = 1;\n'));
    assert.ok(unbornCtx.diffPatch.includes('@@ -0,0 +1,2 @@\n+line1\n+line2\n\\ No newline at end of file\n'));
    assert.ok(unbornCtx.diffPatch.includes('diff --git a/src/empty.ts b/src/empty.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/empty.ts\n'));
    assert.ok(unbornCtx.diffPatch.includes('diff --git "a/src/quote\\"name.ts" "b/src/quote\\"name.ts"'));
    assert.ok(unbornCtx.diffPatch.includes('new file mode 100755'));
    assert.equal(unbornCtx.diffPatch.includes('dist-ignored.min.js'), false);
    assert.ok(unbornCtx.diffStat.includes('Untracked (non-generated):'));
    assert.ok(unbornCtx.diffStat.includes('src/one.ts (new, untracked) | 1 +'));

    // Generated unified diff applies cleanly via git apply --check on an empty repo without mutating tmp.
    const patchFile = path.join(tmp, '.cross-reviews-test.patch');
    fs.writeFileSync(patchFile, unbornCtx.diffPatch, 'utf8');
    try {
      git(cleanTarget, 'apply', '--check', patchFile);
    } finally {
      fs.unlinkSync(patchFile);
    }
    assert.equal(git(tmp, 'diff', '--cached'), '');

    // Commit a baseline, then add a single untracked binary (NUL past 4096 but within 8000 bytes) and check dry-run writes diff.patch.
    fs.writeFileSync(path.join(tmp, 'README.md'), '# hi\n');
    git(tmp, 'add', 'README.md');
    git(tmp, '-c', 'user.email=v@x', '-c', 'user.name=v', 'commit', '-qm', 'init');
    const binBuf = Buffer.alloc(6000, 0x41);
    binBuf[5000] = 0x00;
    fs.writeFileSync(path.join(tmp, 'src', 'blob.dat'), binBuf);

    const binCtx = getGitContext(tmp, 'HEAD');
    assert.ok(binCtx.diffPatch.includes('Binary files /dev/null and b/src/blob.dat differ'));
    assert.equal(binCtx.diffPatch.includes('\0'), false);
    assert.ok(binCtx.diffStat.includes('src/blob.dat (new, untracked) | Bin 0 -> 6000 bytes'));

    // Dry-run on an untracked-only diff writes diff.patch on disk and keeps diffStat/diffPatch wired.
    const dryRaw = execFileSync(
      process.execPath,
      [script, 'run', '--repo', tmp, '--author-family', 'gemini', '--model', 'opus-5.5-low', '--prompt', 'add helper', '--dry-run'],
      { encoding: 'utf8' },
    );
    const dry = JSON.parse(dryRaw);
    const writtenDiff = fs.readFileSync(path.join(dry.manifest.run_dir, 'diff.patch'), 'utf8');
    assert.ok(writtenDiff.includes('+export const one = 1;'));
    assert.ok(writtenDiff.includes('Binary files /dev/null and b/src/blob.dat differ'));

    // Total untracked diff budget cap (MAX_UNTRACKED_DIFF_BYTES) omits excess files cleanly without dropping metrics.
    const chunk = 'a'.repeat(100) + '\n';
    const perFile = chunk.repeat(Math.floor((UNTRACKED_LINE_COUNT_MAX_BYTES - 1024) / chunk.length));
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(tmp, 'src', `bulk-${i}.txt`), perFile);
    }
    const cappedCtx = getGitContext(tmp, 'HEAD');
    assert.equal(cappedCtx.diffMetrics.untracked_files, 12); // 6 original + blob.dat + 5 bulk files
    assert.match(cappedCtx.diffPatch, /omitted from diff\.patch:.*total untracked diff cap/);
    assert.ok(Buffer.byteLength(cappedCtx.diffPatch, 'utf8') < MAX_UNTRACKED_DIFF_BYTES + 16 * 1024);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(cleanTarget, { recursive: true, force: true });
  }
});

test('getGitContext omits untracked secret-file contents from diff.patch and brief.md and treats invalid UTF-8 as binary', () => {
  for (const secretPath of [
    '.env',
    '.env.local',
    '.envrc',
    'apps/web/prod.env',
    'certs/server.pem',
    'tls.key',
    'cert.p12',
    'cert.pfx',
    'id_rsa',
    'id_ed25519',
    'id_ed25519_work',
    'credentials.json',
    'client_secret_abc.json',
    'secrets.yaml',
    'gcp-service-account.json',
    '.npmrc',
    '.netrc',
    '.pypirc',
    'terraform.tfvars',
    'prod.tfvars.json',
    'secrets/token.txt',
  ]) {
    assert.equal(isSecretUntrackedPath(secretPath), true, `expected secret: ${secretPath}`);
  }
  for (const safePath of [
    '.env.example',
    '.env.sample',
    '.env.template',
    'src/secret-validator.ts',
    'src/credentials.ts',
    'test/secret.test.ts',
    'docs/secrets.md',
    'src/secrets/loader.ts',
  ]) {
    assert.equal(isSecretUntrackedPath(safePath), false, `expected non-secret: ${safePath}`);
  }

  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-secret-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', tmp, ...a], { encoding: 'utf8' });
    git('init', '-q');
    fs.writeFileSync(path.join(tmp, 'README.md'), '# hi\n');
    git('add', 'README.md');
    git('-c', 'user.email=v@x', '-c', 'user.name=v', 'commit', '-qm', 'init');

    const sentinel = crypto.randomBytes(12).toString('hex');
    fs.writeFileSync(path.join(tmp, '.env'), `API_KEY=${sentinel}\nOTHER=val\n`);
    fs.writeFileSync(path.join(tmp, '.env.example'), 'API_KEY=your_key_here\n');
    fs.writeFileSync(path.join(tmp, 'credentials.json'), `{"token":"${sentinel}"}\n`);
    fs.writeFileSync(path.join(tmp, 'server.pem'), `-----BEGIN PRIVATE KEY-----\n${sentinel}\n`);
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'secret-validator.ts'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(tmp, 'src', 'bad-utf8.txt'), Buffer.from([0xff, 0xfe, 0x20, 0x62, 0x61, 0x64]));

    const ctx = getGitContext(tmp, 'HEAD');
    // Secret files still count toward tier metrics (2 + 1 + 2 = 5 lines, plus 1 + 1 + 1 binary = 8 total).
    assert.equal(ctx.diffMetrics.untracked_files, 6);
    assert.equal(ctx.diffMetrics.lines, 8);
    assert.ok(ctx.diffMetrics.changed_files.includes('.env'));
    assert.equal(ctx.diffPatch.includes(sentinel), false);
    assert.equal(ctx.diffStat.includes(sentinel), false);
    assert.ok(ctx.diffPatch.includes('diff --git a/.env b/.env'));
    assert.ok(ctx.diffPatch.includes('# [omitted from diff.patch: possible secret; inspect directly on disk]'));
    assert.ok(ctx.diffStat.includes('.env (new, untracked) | 2 (omitted: possible secret)'));
    // Safe template & source code remain visible in diffPatch.
    assert.ok(ctx.diffPatch.includes('+API_KEY=your_key_here\n'));
    assert.ok(ctx.diffPatch.includes('+export const ok = true;\n'));
    // Invalid UTF-8 is treated as binary rather than lossily emitting replacement characters.
    assert.ok(ctx.diffPatch.includes('Binary files /dev/null and b/src/bad-utf8.txt differ'));
    assert.equal(ctx.diffPatch.includes('\uFFFD'), false);

    // Dry-run brief.md and diff.patch must never contain the secret sentinel.
    const dryRaw = execFileSync(
      process.execPath,
      [script, 'run', '--repo', tmp, '--author-family', 'gemini', '--model', 'opus-5.5-low', '--prompt', 'check', '--dry-run'],
      { encoding: 'utf8' },
    );
    const dry = JSON.parse(dryRaw);
    const brief = fs.readFileSync(dry.manifest.brief_md, 'utf8');
    const patch = fs.readFileSync(path.join(dry.manifest.run_dir, 'diff.patch'), 'utf8');
    assert.equal(brief.includes(sentinel), false);
    assert.equal(patch.includes(sentinel), false);
    assert.equal(dryRaw.includes(sentinel), false);

    // Arbitrarily named untracked files carrying private keys, GCP service-account/ADC JSON, or live token prefixes are also omitted by content.
    const pemMarker = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const saType = ['"type"', ': ', '"service_account"'].join('');
    const adcType = ['"type"', ':"authorized_user"'].join('');
    const tokenRand = crypto.randomBytes(20).toString('hex');
    const contentSentinel = crypto.randomBytes(12).toString('hex');
    fs.mkdirSync(path.join(tmp, 'config'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'config', 'myproj-1a2b3c.json'), `{\n  ${saType},\n  "project_id": "${contentSentinel}"\n}\n`);
    fs.writeFileSync(path.join(tmp, 'config', 'adc-copy.json'), `{${adcType},"refresh_token":"${contentSentinel}"}\n`);
    fs.writeFileSync(path.join(tmp, 'config', 'late-key.txt'), `${'x'.repeat(25_000)}\n${pemMarker}\n${contentSentinel}\n`);
    fs.writeFileSync(path.join(tmp, 'config', 'live-tok.txt'), `${['sk', 'live', tokenRand].join('-')}\n`);
    fs.writeFileSync(path.join(tmp, 'config', 'public-cert.txt'), '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0B\n');
    fs.writeFileSync(path.join(tmp, 'config', 'normal-user.json'), `{${adcType},"name":"alice"}\n`);

    assert.equal(hasSecretUntrackedContent(fs.readFileSync(script, 'utf8')), false);
    assert.equal(hasSecretUntrackedContent(['PuTTY-User-Key-File', '3: ssh-rsa'].join('-')), true);
    assert.equal(hasSecretUntrackedContent(['AIza', tokenRand.slice(0, 35)].join('')), true);
    assert.equal(hasSecretUntrackedContent(['AKIA', tokenRand.slice(0, 16).toUpperCase()].join('')), true);
    assert.equal(hasSecretUntrackedContent(['sk', 'ant', tokenRand].join('-')), true);

    const dry2 = JSON.parse(
      execFileSync(
        process.execPath,
        [script, 'run', '--repo', tmp, '--author-family', 'gemini', '--model', 'opus-5.5-low', '--prompt', 'check2', '--dry-run'],
        { encoding: 'utf8' },
      ),
    );
    const brief2 = fs.readFileSync(dry2.manifest.brief_md, 'utf8');
    const patch2 = fs.readFileSync(path.join(dry2.manifest.run_dir, 'diff.patch'), 'utf8');
    assert.equal(patch2.includes(contentSentinel), false);
    assert.equal(brief2.includes(contentSentinel), false);
    assert.equal(patch2.includes(tokenRand), false);
    assert.equal(brief2.includes(tokenRand), false);
    assert.ok(patch2.includes('diff --git a/config/myproj-1a2b3c.json b/config/myproj-1a2b3c.json'));
    assert.ok(patch2.includes('# [omitted from diff.patch: possible secret content; inspect directly on disk]'));
    assert.ok(dry2.manifest.diff_metrics.changed_files.includes('config/myproj-1a2b3c.json'));
    assert.ok(patch2.includes('+-----BEGIN PUBLIC KEY-----\n'));
    assert.ok(patch2.includes(`+{${adcType},"name":"alice"}\n`));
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

    // blind --same-family uses same-family frontier model, marks pre_opus_critic, and rejects lightweight/opposite models
    const sfOut = execFileSync(
      'node',
      [
        script,
        'blind',
        '--same-family',
        '--repo', repoTmp,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--premise', 'A cel-shaded sky-island arcade shooter.',
        '--images', `${fakeShot},${fakeClip}`,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    const sfParsed = JSON.parse(sfOut);
    assert.equal(sfParsed.status, 'DRY_RUN');
    assert.equal(sfParsed.manifest.same_family, true);
    assert.equal(sfParsed.manifest.pre_opus_critic, true);
    assert.equal(sfParsed.manifest.verifier_family, 'gemini');
    assert.equal(sfParsed.manifest.verifier_model, 'gemini-4-neon-high');
    const sfBrief = fs.readFileSync(sfParsed.manifest.brief_md, 'utf8');
    assert.match(sfBrief, /PRE-OPUS BLIND CRITIC/);
    assert.match(sfBrief, /READY_FOR_OPUS/);
    assert.match(sfBrief, /FIX_FIRST/);
    assert.match(sfBrief, /Quality Rubric & Distance-to-Bar/);
    assert.match(sfBrief, /self-defined/);
    assert.ok(!sfBrief.includes('VERDICT: APPROVED'));
    // Opposite-family blind prompt stays strictly binary (no /10 rubric)
    assert.ok(!prompt.includes('Quality Rubric & Distance-to-Bar'));

    // blind --same-family rejects lightweight models (helium/flash/hydrogen) and opposite-family models
    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'blind',
            '--same-family',
            '--repo', repoTmp,
            '--author-family', 'gemini',
            '--model', 'gemini-helium-high',
            '--premise', 'Shooter.',
            '--images', fakeShot,
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Lightweight\/non-frontier model/.test(String(err.stderr)),
    );
    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'blind',
            '--same-family',
            '--repo', repoTmp,
            '--author-family', 'gemini',
            '--model', 'claude-opus-5-5-high',
            '--premise', 'Shooter.',
            '--images', fakeShot,
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Same-family mismatch/.test(String(err.stderr)),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('selectSameFamilyModel, critic subcommand, and verdict parsing enforce frontier same-family pre-Opus hygiene', () => {
  const slugs = [
    'gemini-4-neon-high',
    'gemini-4-carbon-high',
    'gemini-4-hydrogen-high',
    'gemini-helium-high',
    'gemini-3.8-flash-high',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-high',
  ];
  assert.equal(selectSameFamilyModel(slugs, 'gemini', 'high'), 'gemini-4-neon-high');
  assert.equal(selectSameFamilyModel(['gemini-4-hydrogen-high', 'gemini-helium-high'], 'gemini', 'high'), null);
  assert.equal(selectOppositeModel(['gemini-4-hydrogen-high', 'gemini-helium-high'], 'claude', 'high'), null);
  assert.equal(selectSameFamilyModel(slugs, 'claude', 'high'), 'claude-opus-5-5-high');
  assert.equal(selectSameFamilyModel(['claude-sonnet-5-5-high'], 'claude', 'high'), null);
  assert.equal(isLightweightModel('gemini-helium-medium'), true);
  assert.equal(isLightweightModel('gemini-4-hydrogen-low'), true);
  assert.equal(isLightweightModel('claude-sonnet-5-5-high'), true);
  assert.equal(isLightweightModel('gemini-pro-orchestrator'), true);
  assert.equal(isLightweightModel('Gemini 3 Pro'), true);
  assert.equal(isLightweightModel('gemini-4-neon-high'), false);
  assert.equal(isLightweightModel('claude-opus-5-5-high'), false);
  assert.equal(inferFamilyFromModel('Claude Opus 5.5 (High)'), 'claude');
  assert.equal(inferFamilyFromModel('gpt-6.3-astra-high'), 'openai');

  // Verdict parser strictly separates opposite-family verdicts from pre-Opus verdicts
  assert.equal(parseVerdictFromMarkdown('VERDICT: READY_FOR_OPUS\n\n## Checked\n- ok', { preOpus: true }), 'READY_FOR_OPUS');
  assert.equal(parseVerdictFromMarkdown('VERDICT: APPROVED\n\n## Checked\n- ok', { preOpus: true }), 'READY_FOR_OPUS');
  assert.equal(parseVerdictFromMarkdown('VERDICT: FIX_FIRST\n\n## P0\n- bug', { preOpus: true }), 'FIX_FIRST');
  assert.equal(parseVerdictFromMarkdown('Not yet READY_FOR_OPUS', { preOpus: true }), 'FIX_FIRST');
  assert.equal(parseVerdictFromMarkdown('VERDICT: READY_FOR_OPUS\n\n## Checked\n- ok', { preOpus: false }), 'UNKNOWN');
  assert.equal(parseVerdictFromMarkdown('VERDICT: FIX_FIRST\n\n## P0\n- bug', { preOpus: false }), 'REWORK_REQUESTED');

  // Critic proof detects CLI/test execution in ## Checked even without evidence files
  assert.equal(
    checkCriticProof({
      reviewText: 'VERDICT: READY_FOR_OPUS\n\n## Checked\n- Ran `node --test cross-review.test.mjs` (51/51 passed)',
      resolvedImages: [],
      evidenceFiles: [],
    }),
    true,
  );
  assert.equal(
    checkCriticProof({
      reviewText: 'VERDICT: READY_FOR_OPUS\n\n## Checked\n- Did not run tests.',
      resolvedImages: [],
      evidenceFiles: [],
    }),
    false,
  );

  // Lean brutal critic prompt stays concise, defines its own rubric when no repo rubric exists, and tracks distance-to-bar
  const criticBrief = buildBrutalCriticPrompt({
    repoRoot: '/tmp/r',
    criticFamily: 'gemini',
    criticModel: 'gemini-4-neon-high',
    evidenceDir: '/tmp/r/.cross-reviews/runs/x/evidence',
    images: ['/tmp/frame_01.png', '/tmp/play.mp4'],
    diffStat: ' stage.gd | 20 +++',
  });
  assert.match(criticBrief, /PRE-OPUS BRUTAL CRITIC/);
  assert.match(criticBrief, /READY_FOR_OPUS/);
  assert.match(criticBrief, /FIX_FIRST/);
  assert.match(criticBrief, /\/tmp\/play\.mp4/);
  assert.match(criticBrief, /Quality Rubric & Distance-to-Bar/);
  assert.match(criticBrief, /Define your own concise, task-specific rubric/i);
  assert.ok(criticBrief.length < 2500, `expected lean critic prompt (<2500 chars), got ${criticBrief.length}`);

  // When a repo defines docs/QUALITY_BAR.md, the brutal critic enforces it for gameplay/visuals OR defines its own concise rubric when scope doesn't fit
  const qbCriticBrief = buildBrutalCriticPrompt({
    repoRoot: '/tmp/r',
    criticFamily: 'gemini',
    criticModel: 'gemini-4-neon-high',
    evidenceDir: '/tmp/r/.cross-reviews/runs/x/evidence',
    qualityBarPath: '/tmp/r/docs/QUALITY_BAR.md',
    rubricPaths: ['/tmp/r/docs/QUALITY_BAR.md', '/tmp/r/DESIGN.md'],
    images: ['/tmp/play.mp4'],
  });
  assert.match(qbCriticBrief, /docs\/QUALITY_BAR\.md/);
  assert.match(qbCriticBrief, /DESIGN\.md/);
  assert.match(qbCriticBrief, /Quality Rubric & Distance-to-Bar/);
  assert.match(qbCriticBrief, />= 9\.5\/10/);
  assert.match(qbCriticBrief, /define your own concise 3-5 dimension rubric/i);
  assert.ok(qbCriticBrief.length < 2500, `expected lean QB critic prompt (<2500 chars), got ${qbCriticBrief.length}`);

  // Round 2+ parentReview locks prior rubric dimensions without contradicting itself by asking to define a new rubric
  const r2Brief = buildBrutalCriticPrompt({
    repoRoot: '/tmp/r',
    criticFamily: 'gemini',
    criticModel: 'gemini-4-neon-high',
    evidenceDir: '/tmp/r/.cross-reviews/runs/r2/evidence',
    parentReview: {
      review_id: 'r1-id',
      round: 1,
      reviewText: 'VERDICT: FIX_FIRST\n\n## Quality Rubric & Distance-to-Bar\n- **Rubric:** `self-defined` (target `>= 9.0/10`)\n- **Overall:** 6.8/10 | **Distance to Ready:** Far',
    },
  });
  assert.match(r2Brief, /PRIOR CRITIC ROUND \(Round 2, parent: r1-id\)/);
  assert.match(r2Brief, /Lock and reuse the exact rubric dimensions & target bar/i);
  assert.match(r2Brief, /prev -> now/);
  assert.equal(/Define your own concise/i.test(r2Brief), false);

  // Round 2 chained off a legacy parent without a rubric section falls back cleanly to defining one
  const legacyR2Brief = buildBrutalCriticPrompt({
    repoRoot: '/tmp/r',
    criticFamily: 'gemini',
    criticModel: 'gemini-4-neon-high',
    evidenceDir: '/tmp/r/.cross-reviews/runs/r2/evidence',
    parentReview: {
      review_id: 'legacy-r1',
      round: 1,
      reviewText: 'VERDICT: FIX_FIRST\n\n## Checked\n- ok\n\n## P0 (Fix Before Opus)\n- Fix bug.',
    },
  });
  assert.match(legacyR2Brief, /PRIOR CRITIC ROUND \(Round 2, parent: legacy-r1\)/);
  assert.match(legacyR2Brief, /Define your own concise/i);

  // excerptPriorReviewForPrompt preserves ## Quality Rubric & Distance-to-Bar even past truncation budget
  const longBlindReview =
    'VERDICT: FIX_FIRST\n\n## Literal What-I-See Inventory\n' +
    '- Long scene description.\n'.repeat(220) +
    '\n## Quality Rubric & Distance-to-Bar\n- **Rubric:** `self-defined` (target `>= 9.5/10`)\n- **Visual Craft:** 7.0/10\n- **Overall:** 7.0/10\n\n## Blocking Findings\n- Clipped wall.';
  assert.ok(longBlindReview.length > 5000);
  const excerpted = excerptPriorReviewForPrompt(longBlindReview, 4000);
  assert.ok(excerpted.length <= 4000);
  assert.match(excerpted, /## Quality Rubric & Distance-to-Bar/);
  assert.match(excerpted, /\*\*Visual Craft:\*\* 7\.0\/10/);
  assert.match(excerpted, /Clipped wall\.$/);

  // parseRubricSummaryFromMarkdown parses Pass 1, Pass 2/3 tables, bulleted arrows in Distance prose, and non->= header formats
  const p1Sum = parseRubricSummaryFromMarkdown(`VERDICT: FIX_FIRST

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`docs/QUALITY_BAR.md\` (target \`>= 9.5/10\`)
- Visuals: 7.0/10 (-2.5)
- **Overall:** **7.4/10** | **Distance to Ready:** Moderate — need 7.4 -> 9.5`);
  assert.deepEqual(p1Sum, {
    rubric_source: 'docs/QUALITY_BAR.md',
    overall_score: 7.4,
    previous_overall: null,
    delta: null,
    target_bar: 9.5,
    gap: -2.1,
    distance: 'Moderate — need 7.4 -> 9.5',
    dimensions: [{ name: 'Visuals', score: 7, previous_score: null }],
  });

  const p1VariantSum = parseRubricSummaryFromMarkdown(`VERDICT: FIX_FIRST

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target 9.0/10)
- Progress bar: 6.5/10
- **Overall Score:** 8.1/10 | **Distance to Ready:** Close — 0.9 below target`);
  assert.equal(p1VariantSum.target_bar, 9);
  assert.equal(p1VariantSum.overall_score, 8.1);
  assert.equal(p1VariantSum.gap, -0.9);

  const p2Sum = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (Target: >= 9.0)
- **Overall:** 9.2/10 (7.4 -> 9.2, +1.8) | **Distance to Ready:** Ready — all dimensions met`);
  assert.deepEqual(p2Sum, {
    rubric_source: 'self-defined',
    overall_score: 9.2,
    previous_overall: 7.4,
    delta: 1.8,
    target_bar: 9.0,
    gap: 0.2,
    distance: 'Ready — all dimensions met',
    dimensions: [],
  });

  // Pass 2 & Pass 3 Markdown tables (headered and headerless)
  const tableR3 = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)

| Dimension | R2 | R3 | Delta |
| --- | --- | --- | --- |
| **Overall** | 8.2/10 | 9.4/10 | +1.2 |`);
  assert.equal(tableR3.previous_overall, 8.2);
  assert.equal(tableR3.overall_score, 9.4);
  assert.equal(tableR3.delta, 1.2);

  const tableHeaderlessPass2 = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
| **Overall** | 7.2/10 | 9.3/10 | +2.1 |`);
  assert.equal(tableHeaderlessPass2.previous_overall, 7.2);
  assert.equal(tableHeaderlessPass2.overall_score, 9.3);

  const tableHeaderlessPass1 = parseRubricSummaryFromMarkdown(`VERDICT: FIX_FIRST

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`docs/QUALITY_BAR.md\` (target \`>= 9.5/10\`)
| **Overall** | 7.4/10 | 9.5/10 | -2.1 |`);
  assert.equal(tableHeaderlessPass1.previous_overall, null);
  assert.equal(tableHeaderlessPass1.overall_score, 7.4);
  assert.equal(tableHeaderlessPass1.target_bar, 9.5);

  // Parenthetical target arrow on Pass 1 bullet does not overwrite leading score; leading prev/10 -> now/10 arrows parse cleanly
  const parenTargetArrow = parseRubricSummaryFromMarkdown(`VERDICT: FIX_FIRST

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
- **Overall:** 7.5/10 (needs 7.5 -> 9.0 to pass) | **Distance to Ready:** Moderate`);
  assert.equal(parenTargetArrow.overall_score, 7.5);
  assert.equal(parenTargetArrow.previous_overall, null);
  assert.equal(parenTargetArrow.gap, -1.5);

  const subdimParenArrow = parseRubricSummaryFromMarkdown(`VERDICT: FIX_FIRST

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
- **Overall:** 8.0/10 (Visuals 6 -> 7)`);
  assert.equal(subdimParenArrow.overall_score, 8.0);
  assert.equal(subdimParenArrow.previous_overall, null);

  const leadingSlashArrow = parseRubricSummaryFromMarkdown(`VERDICT: FIX_FIRST

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
- **Overall:** \`6.5/10 -> 8.0/10\` (+1.5) | **Distance to Ready:** Close — gap -1.0`);
  assert.equal(leadingSlashArrow.previous_overall, 6.5);
  assert.equal(leadingSlashArrow.overall_score, 8.0);
  assert.equal(leadingSlashArrow.delta, 1.5);
  assert.equal(leadingSlashArrow.gap, -1);

  const leadingUnicodeArrow = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
- **Overall:** 6.5/10 → 9.1/10 (+2.6)`);
  assert.equal(leadingUnicodeArrow.previous_overall, 6.5);
  assert.equal(leadingUnicodeArrow.overall_score, 9.1);
  assert.equal(leadingUnicodeArrow.delta, 2.6);

  const colonTable = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
| **Overall:** | 9.3/10 |`);
  assert.equal(colonTable.overall_score, 9.3);

  // formatRubricBadge clarifies /10 vs bar and never stamps (met) on FIX_FIRST even when overall >= bar
  assert.equal(formatRubricBadge(p2Sum, 'READY_FOR_OPUS'), ' | rubric=7.4->9.2/10 (bar 9, met)');
  assert.equal(formatRubricBadge(p2Sum, 'FIX_FIRST'), ' | rubric=7.4->9.2/10 (bar 9, overall>=bar, FIX_FIRST)');
  assert.equal(formatRubricBadge(p1Sum, 'FIX_FIRST'), ' | rubric=7.4/10 (bar 9.5, gap -2.1)');
  assert.equal(formatRubricBadge(leadingSlashArrow, 'FIX_FIRST'), ' | rubric=6.5->8/10 (bar 9, gap -1)');
  assert.equal(parseRubricSummaryFromMarkdown('VERDICT: READY_FOR_OPUS\n\n## Checked\n- ok'), null);

  // detectQualityBar & detectQualityRubrics handle null/empty, dirs, broken/dir symlinks, file symlinks, and precedence
  assert.equal(detectQualityBar(null), null);
  assert.equal(detectQualityBar(undefined), null);
  assert.equal(detectQualityBar(''), null);
  assert.equal(detectQualityBar('   '), null);
  assert.deepEqual(detectQualityRubrics(null), []);
  const qbTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-qb-detect-'));
  try {
    assert.equal(detectQualityBar(qbTmp), null);
    assert.deepEqual(detectQualityRubrics(qbTmp), []);
    // Directory named docs/QUALITY_BAR.md must NOT match and must fall through to root QUALITY_BAR.md
    fs.mkdirSync(path.join(qbTmp, 'docs', 'QUALITY_BAR.md'), { recursive: true });
    assert.equal(detectQualityBar(qbTmp), null);
    const rootQb = path.join(qbTmp, 'QUALITY_BAR.md');
    fs.writeFileSync(rootQb, '# Quality Bar\n');
    assert.equal(detectQualityBar(qbTmp), rootQb);
    // Additional rubrics (docs/RATERS.md, DESIGN.md) are discovered after Quality Bar
    const docsRatersMd = path.join(qbTmp, 'docs', 'RATERS.md');
    fs.writeFileSync(docsRatersMd, '# Raters\n');
    const designMd = path.join(qbTmp, 'DESIGN.md');
    fs.writeFileSync(designMd, '# Design\n');
    assert.deepEqual(detectQualityRubrics(qbTmp), [rootQb, docsRatersMd, designMd]);
    // resolveExplicitRubric resolves files, rejects missing path-like inputs, and supports inline criteria
    assert.deepEqual(resolveExplicitRubric('DESIGN.md', qbTmp), {
      source: 'explicit_file',
      path: designMd,
      text: '',
    });
    assert.deepEqual(resolveExplicitRubric('Correctness, Latency, Error Handling (target >= 9.0/10)', qbTmp), {
      source: 'explicit_inline',
      path: null,
      text: 'Correctness, Latency, Error Handling (target >= 9.0/10)',
    });
    assert.throws(() => resolveExplicitRubric('./missing-rubric.md', qbTmp), /Rubric file not found/);
    assert.throws(() => resolveExplicitRubric('missing.md', qbTmp), /Rubric file not found/);
    // Single-word inline criterion without slash or rubric extension must NOT accidentally resolve to a bare file
    fs.writeFileSync(path.join(qbTmp, 'clarity'), 'not a rubric file\n');
    assert.deepEqual(resolveExplicitRubric('clarity', qbTmp), {
      source: 'explicit_inline',
      path: null,
      text: 'clarity',
    });
    // Broken symlink and symlink-to-directory must NOT match
    fs.rmSync(path.join(qbTmp, 'docs', 'QUALITY_BAR.md'), { recursive: true, force: true });
    fs.symlinkSync(path.join(qbTmp, 'does-not-exist.md'), path.join(qbTmp, 'docs', 'QUALITY_BAR.md'));
    assert.equal(detectQualityBar(qbTmp), rootQb);
    fs.unlinkSync(path.join(qbTmp, 'docs', 'QUALITY_BAR.md'));
    const realDir = path.join(qbTmp, 'subdir');
    fs.mkdirSync(realDir);
    fs.symlinkSync(realDir, path.join(qbTmp, 'docs', 'QUALITY_BAR.md'));
    assert.equal(detectQualityBar(qbTmp), rootQb);
    // Symlink to a real file DOES match
    fs.unlinkSync(path.join(qbTmp, 'docs', 'QUALITY_BAR.md'));
    const targetQb = path.join(qbTmp, 'real_qb.md');
    fs.writeFileSync(targetQb, '# Real Quality Bar\n');
    fs.symlinkSync(targetQb, path.join(qbTmp, 'docs', 'QUALITY_BAR.md'));
    assert.equal(detectQualityBar(qbTmp), path.join(qbTmp, 'docs', 'QUALITY_BAR.md'));
    // Real docs/QUALITY_BAR.md file takes precedence over root QUALITY_BAR.md
    fs.unlinkSync(path.join(qbTmp, 'docs', 'QUALITY_BAR.md'));
    const docsQb = path.join(qbTmp, 'docs', 'QUALITY_BAR.md');
    fs.writeFileSync(docsQb, '# Docs Quality Bar\n');
    assert.equal(detectQualityBar(qbTmp), docsQb);
  } finally {
    fs.rmSync(qbTmp, { recursive: true, force: true });
  }

  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-critic-'));
  try {
    execFileSync('git', ['init', '-q', tmp]);
    const shot = path.join(tmp, 'capture.png');
    fs.writeFileSync(shot, 'PNG');

    // `run --same-family` must fail closed with exit 2
    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'run',
            '--same-family',
            '--repo', tmp,
            '--author-family', 'gemini',
            '--prompt', 'test',
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /--same-family is not allowed on "run"/.test(String(err.stderr)),
    );

    // `critic` rejects opposite-family override, display-name/third-party bypasses, orchestrator, and lightweight models
    for (const [badModel, errRe] of [
      ['claude-opus-5-5-high', /Same-family mismatch/],
      ['Claude Opus 5.5 (High)', /expects a model slug/],
      ['Gemini 4 Neon (High)', /expects a model slug/],
      ['gpt-6.3-astra-high', /Same-family mismatch/],
      ['unknown-mystery-model', /Same-family mismatch/],
      ['gemini-helium-medium', /Lightweight\/non-frontier model/],
      ['gemini-pro-orchestrator', /Lightweight\/non-frontier model/],
    ]) {
      assert.throws(
        () =>
          execFileSync(
            'node',
            [script, 'critic', '--repo', tmp, '--author-family', 'gemini', '--model', badModel, '--dry-run'],
            { encoding: 'utf8', stdio: 'pipe' },
          ),
        (err) => err.status === 2 && errRe.test(String(err.stderr)),
        `expected critic to reject ${badModel}`,
      );
    }
    // Opposite-family `run` and `blind` also reject lightweight overrides (e.g. claude-sonnet)
    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'run',
            '--repo', tmp,
            '--author-family', 'gemini',
            '--model', 'claude-sonnet-5-5-high',
            '--prompt', 'test',
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Lightweight\/non-frontier model/.test(String(err.stderr)),
    );
    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'blind',
            '--repo', tmp,
            '--author-family', 'gemini',
            '--model', 'claude-sonnet-5-5-high',
            '--premise', 'Shooter.',
            '--images', shot,
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Lightweight\/non-frontier model/.test(String(err.stderr)),
    );

    // `critic` dry-run works without requiring --prompt, omits --sandbox, and marks same_family/pre_opus_critic
    const out = execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', tmp,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--images', shot,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'DRY_RUN');
    assert.equal(parsed.manifest.quality_bar_path, null);
    assert.equal(parsed.manifest.rubric_source, 'self_defined');
    assert.equal(parsed.manifest.rubric_path, null);

    // Explicit --rubric inline criteria (including bulleted markdown starting with '- ') and missing-file/flag rejection
    const inlineOut = JSON.parse(
      execFileSync(
        'node',
        [
          script,
          'critic',
          '--repo', tmp,
          '--author-family', 'gemini',
          '--model', 'gemini-4-neon-high',
          '--rubric', '- Correctness >= 9.0/10\n- UX clarity >= 9.0/10',
          '--dry-run',
        ],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(inlineOut.manifest.rubric_source, 'explicit_inline');
    assert.equal(inlineOut.manifest.rubric_text, '- Correctness >= 9.0/10\n- UX clarity >= 9.0/10');
    assert.match(fs.readFileSync(inlineOut.manifest.brief_md, 'utf8'), /Correctness >= 9\.0\/10/);

    // Chaining off a --dry-run review fails closed with exit 2 (never injects empty prior block)
    assert.throws(
      () =>
        execFileSync(
          'node',
          [script, 'critic', '--repo', tmp, '--author-family', 'gemini', '--model', 'gemini-4-neon-high', '--parent', inlineOut.manifest.review_id, '--dry-run'],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /cannot chain off a dry-run or empty review/.test(String(err.stderr)),
    );
    // `--rubric --dry-run` (flag token) and whitespace-only `--rubric "  "` fail closed with exit 2
    assert.throws(
      () =>
        execFileSync(
          'node',
          [script, 'critic', '--repo', tmp, '--author-family', 'gemini', '--model', 'gemini-4-neon-high', '--rubric', '--dry-run'],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Missing or invalid value for --rubric/.test(String(err.stderr)),
    );
    assert.throws(
      () =>
        execFileSync(
          'node',
          [script, 'critic', '--repo', tmp, '--author-family', 'gemini', '--model', 'gemini-4-neon-high', '--rubric', '   ', '--dry-run'],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Missing or invalid value for --rubric/.test(String(err.stderr)),
    );

    const runsBeforeBadRubric = fs.existsSync(path.join(tmp, '.cross-reviews', 'runs'))
      ? fs.readdirSync(path.join(tmp, '.cross-reviews', 'runs'))
      : [];
    assert.throws(
      () =>
        execFileSync(
          'node',
          [script, 'critic', '--repo', tmp, '--author-family', 'gemini', '--model', 'gemini-4-neon-high', '--rubric', './nope.md', '--dry-run'],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /Rubric file not found/.test(String(err.stderr)),
    );
    // Failing --rubric validation must NOT leave behind an orphan empty run directory
    const runsAfterBadRubric = fs.existsSync(path.join(tmp, '.cross-reviews', 'runs'))
      ? fs.readdirSync(path.join(tmp, '.cross-reviews', 'runs'))
      : [];
    assert.deepEqual(runsAfterBadRubric, runsBeforeBadRubric);
    assert.throws(
      () =>
        execFileSync(
          'node',
          [script, 'run', '--repo', tmp, '--author-family', 'gemini', '--model', 'claude-opus-5-5-high', '--prompt', 'x', '--rubric', 'foo', '--dry-run'],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /--rubric is only supported on the "critic"/.test(String(err.stderr)),
    );
    assert.throws(
      () =>
        execFileSync(
          'node',
          [script, 'blind', '--same-family', '--repo', tmp, '--author-family', 'gemini', '--model', 'gemini-4-neon-high', '--premise', 'x', '--images', shot, '--rubric', 'foo', '--dry-run'],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /--rubric is only supported on the "critic"/.test(String(err.stderr)),
    );

    // End-to-end CLI `critic --dry-run` in a repo WITH docs/QUALITY_BAR.md wires it into brief.md + manifest.json
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    const tmpQb = path.join(tmp, 'docs', 'QUALITY_BAR.md');
    fs.writeFileSync(tmpQb, '# Repo Quality Bar\n');
    const qbOut = execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', tmp,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--images', shot,
        '--dry-run',
      ],
      { encoding: 'utf8' },
    );
    const qbParsed = JSON.parse(qbOut);
    assert.equal(qbParsed.status, 'DRY_RUN');
    assert.equal(qbParsed.manifest.quality_bar_path, tmpQb);
    assert.equal(qbParsed.manifest.rubric_source, 'repo_quality_bar');
    assert.equal(qbParsed.manifest.rubric_path, tmpQb);
    const qbBriefOnDisk = fs.readFileSync(qbParsed.manifest.brief_md, 'utf8');
    assert.match(qbBriefOnDisk, /docs\/QUALITY_BAR\.md/);
    assert.match(qbBriefOnDisk, /Quality Rubric & Distance-to-Bar/);
    assert.equal(parsed.manifest.tier, 'critic');
    assert.equal(parsed.manifest.same_family, true);
    assert.equal(parsed.manifest.pre_opus_critic, true);
    assert.equal(parsed.manifest.verifier_family, 'gemini');
    assert.equal(parsed.manifest.verifier_model, 'gemini-4-neon-high');
    assert.equal(parsed.agy_args_preview.includes('--sandbox'), false);
    assert.ok(fs.existsSync(parsed.manifest.brief_md));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('classifyVideoSeries and pruneGeneratedMediaAssets retain newest K rounds, clean raw frame dumps (nested and direct) and temp avis, and avoid player/width false positives', () => {
  assert.deepEqual(
    classifyVideoSeries('/tmp/plastic_platoon_room1_warzone_pass12_13.mp4'),
    {
      isVideo: true,
      seriesKey: 'plastic_platoon_room1_warzone',
      suffixKind: 'round',
      roundTuple: [12, 13],
      hasRoundSuffix: true,
      base: 'plastic_platoon_room1_warzone_pass12_13.mp4',
    },
  );
  assert.deepEqual(
    classifyVideoSeries('/tmp/plastic_platoon_room1_warzone_r18.mp4').roundTuple,
    [18],
  );
  assert.equal(classifyVideoSeries('/tmp/demo_20261220T100000Z.mp4').suffixKind, 'timestamp');
  assert.equal(classifyVideoSeries('/tmp/standalone_demo.mp4').hasRoundSuffix, false);
  assert.equal(classifyVideoSeries('/tmp/standalone_demo.mp4').suffixKind, 'none');
  // Player suffixes (_p1.._p4) and pixel widths (_w480.._w1920) MUST NOT be treated as rounds!
  assert.equal(classifyVideoSeries('/tmp/podium_p1.mp4').hasRoundSuffix, false);
  assert.equal(classifyVideoSeries('/tmp/hero_w480.mp4').hasRoundSuffix, false);
  assert.equal(classifyVideoSeries('/tmp/hero_w1920.mp4').hasRoundSuffix, false);
  assert.equal(classifyVideoSeries('/tmp/clip_r1080.mp4').hasRoundSuffix, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-media-prune-'));
  try {
    // 5 round videos in one series + canonical un-suffixed video + timestamped clip + player/width clips + avis
    const videos = ['pass12_12', 'pass12_13', 'pass14', 'pass15', 'pass16'];
    for (const tag of videos) {
      fs.writeFileSync(path.join(tmp, `warzone_${tag}.mp4`), Buffer.alloc(1024, 1));
    }
    // Player 1..4 and width 480..1920 videos MUST all survive!
    for (let p = 1; p <= 4; p++) {
      fs.writeFileSync(path.join(tmp, `podium_p${p}.mp4`), Buffer.alloc(1024, p));
    }
    for (const w of [480, 720, 1280, 1920]) {
      fs.writeFileSync(path.join(tmp, `hero_w${w}.mp4`), Buffer.alloc(1024, 5));
    }
    // Canonical un-suffixed video sharing stem "warzone" MUST NEVER be deleted by round series!
    const canonical = path.join(tmp, 'warzone.mp4');
    fs.writeFileSync(canonical, Buffer.alloc(1024, 9));
    // Ancient timestamped clip sharing stem "warzone" MUST NOT compete with numeric rounds!
    const ancientTs = path.join(tmp, 'warzone_20261220T100000Z.mp4');
    fs.writeFileSync(ancientTs, Buffer.alloc(1024, 8));

    const unrelated = path.join(tmp, 'standalone_trailer.mp4');
    fs.writeFileSync(unrelated, Buffer.alloc(1024, 2));

    // Explicit temp .avi AND matching-stem .avi are deleted; unrelated .avi MUST survive!
    const rawAvi = path.join(tmp, 'raw_seg_0_demo.avi');
    fs.writeFileSync(rawAvi, Buffer.alloc(2048, 3));
    const matchedAvi = path.join(tmp, 'standalone_trailer.avi');
    fs.writeFileSync(matchedAvi, Buffer.alloc(2048, 3));
    const unrelatedAvi = path.join(tmp, 'unrelated_cutscene.avi');
    fs.writeFileSync(unrelatedAvi, Buffer.alloc(2048, 3));

    // Intermediate raw frame dump (>= 12 frame_XXXX.jpg files + optional audio_events.json, with encoded .mp4 present)
    const framesDir = path.join(tmp, 'pp15_frames');
    fs.mkdirSync(framesDir);
    for (let i = 0; i < 15; i++) {
      fs.writeFileSync(path.join(framesDir, `frame_${String(i).padStart(4, '0')}.jpg`), Buffer.alloc(512, 4));
    }
    fs.writeFileSync(path.join(framesDir, 'audio_events.json'), '{}');

    // Kept rating run dir holding gameplay_60fps.mp4 + manifest.json + 15 PNGs MUST NEVER be deleted as raw frame dump!
    const keptCaptureDir = path.join(tmp, 'run_latest');
    fs.mkdirSync(keptCaptureDir);
    for (let i = 0; i < 15; i++) {
      fs.writeFileSync(path.join(keptCaptureDir, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
    }
    fs.writeFileSync(path.join(keptCaptureDir, 'gameplay_60fps.mp4'), 'MP4');
    fs.writeFileSync(path.join(keptCaptureDir, 'manifest.json'), '{}');

    // Directory with code files must NOT be misclassified as a raw frame dump
    const codeDir = path.join(tmp, 'mixed_frames_with_code');
    fs.mkdirSync(codeDir);
    for (let i = 0; i < 15; i++) {
      fs.writeFileSync(path.join(codeDir, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
    }
    fs.writeFileSync(path.join(codeDir, 'capture.gd'), 'extends Node\n');

    // Dry run reports removals without deleting anything
    const dry = pruneGeneratedMediaAssets([tmp], {
      keepVideos: 3,
      protectedPaths: [path.join(tmp, 'warzone_pass16.mp4')],
      dryRun: true,
    });
    assert.equal(dry.removedVideos.length, 2);
    assert.equal(dry.removedFrameDirs.length, 1);
    assert.equal(dry.removedIntermediates.length, 2);
    assert.ok(fs.existsSync(path.join(tmp, 'warzone_pass12_12.mp4')));
    assert.ok(fs.existsSync(framesDir));

    // Real run keeps newest 3 (pass16..14) + canonical + ancientTs + player/width videos + unrelated + unrelatedAvi + keptCaptureDir + codeDir
    const real = pruneGeneratedMediaAssets([tmp], {
      keepVideos: 3,
      protectedPaths: [path.join(tmp, 'warzone_pass16.mp4')],
      dryRun: false,
    });
    assert.equal(real.removedVideos.length, 2);
    assert.equal(real.removedFrameDirs.length, 1);
    assert.equal(real.removedIntermediates.length, 2);
    assert.ok(fs.existsSync(path.join(tmp, 'warzone_pass16.mp4')));
    assert.ok(fs.existsSync(path.join(tmp, 'warzone_pass15.mp4')));
    assert.ok(fs.existsSync(path.join(tmp, 'warzone_pass14.mp4')));
    assert.ok(fs.existsSync(path.join(tmp, 'podium_p1.mp4')));
    assert.ok(fs.existsSync(path.join(tmp, 'hero_w480.mp4')));
    assert.ok(fs.existsSync(canonical));
    assert.ok(fs.existsSync(ancientTs));
    assert.equal(fs.existsSync(path.join(tmp, 'warzone_pass12_13.mp4')), false);
    assert.equal(fs.existsSync(path.join(tmp, 'warzone_pass12_12.mp4')), false);
    assert.ok(fs.existsSync(unrelated));
    assert.equal(fs.existsSync(rawAvi), false);
    assert.equal(fs.existsSync(matchedAvi), false);
    assert.ok(fs.existsSync(unrelatedAvi));
    assert.equal(fs.existsSync(framesDir), false);
    assert.ok(fs.existsSync(keptCaptureDir));
    assert.ok(fs.existsSync(path.join(keptCaptureDir, 'gameplay_60fps.mp4')));
    assert.ok(fs.existsSync(codeDir));

    // Direct raw frame-dump root (`/tmp/direct_frames`) is removed when paired with an encoded video
    const directFrames = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-direct-frames-'));
    try {
      for (let i = 0; i < 15; i++) {
        fs.writeFileSync(path.join(directFrames, `frame_${String(i).padStart(4, '0')}.jpg`), 'JPG');
      }
      const directRes = pruneGeneratedMediaAssets([directFrames], {
        protectedPaths: [path.join(tmp, 'warzone_pass16.mp4')],
        dryRun: false,
      });
      assert.equal(directRes.removedFrameDirs.length, 1);
      assert.equal(fs.existsSync(directFrames), false);
    } finally {
      fs.rmSync(directFrames, { recursive: true, force: true });
    }

    // Raw frame dump with NO encoded video anywhere MUST NOT be deleted
    const noMp4Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-no-mp4-'));
    try {
      const unencodedFrames = path.join(noMp4Dir, 'raw_frames');
      fs.mkdirSync(unencodedFrames);
      for (let i = 0; i < 15; i++) {
        fs.writeFileSync(path.join(unencodedFrames, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
      }
      const noMp4Res = pruneGeneratedMediaAssets([noMp4Dir], { dryRun: false });
      assert.equal(noMp4Res.removedFrameDirs.length, 0);
      assert.ok(fs.existsSync(unencodedFrames));
    } finally {
      fs.rmSync(noMp4Dir, { recursive: true, force: true });
    }

    // Per-parent encoded-video scoping: nested raw_frames under dirB (no sibling mp4) MUST NOT be deleted
    // even when dirA has clip.mp4, when clip.mp4 is passed in protectedPaths, or when an external unrelated
    // .mp4 or fake.mp4 dir is in protectedPaths; hidden AppleDouble ._clip.mp4 and 0-byte empty.mp4 must also not trigger deletion.
    const scopedParent = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-scoped-mp4-'));
    const externalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-ext-mp4-'));
    try {
      const dirA = path.join(scopedParent, 'dirA');
      const dirAFrames = path.join(dirA, 'raw_frames');
      const dirB = path.join(scopedParent, 'dirB');
      const dirBFrames = path.join(dirB, 'raw_frames');
      const dirC = path.join(scopedParent, 'dirC');
      const dirCFrames = path.join(dirC, 'raw_frames');
      const dirD = path.join(scopedParent, 'dirD');
      const dirDFrames = path.join(dirD, 'raw_frames');
      fs.mkdirSync(dirAFrames, { recursive: true });
      fs.mkdirSync(dirBFrames, { recursive: true });
      fs.mkdirSync(dirCFrames, { recursive: true });
      fs.mkdirSync(dirDFrames, { recursive: true });

      const dirAClip = path.join(dirA, 'clip.mp4');
      fs.writeFileSync(dirAClip, 'MP4');
      // dirC has only a hidden macOS AppleDouble dotfile ._clip.mp4
      fs.writeFileSync(path.join(dirC, '._clip.mp4'), 'APPLEDOUBLE');
      // dirD has only a 0-byte failed/truncated encode + matching empty.avi
      fs.writeFileSync(path.join(dirD, 'empty.mp4'), '');
      const dirDAvi = path.join(dirD, 'empty.avi');
      fs.writeFileSync(dirDAvi, 'AVI');
      // External unrelated mp4 + directory named fake.mp4
      const extClip = path.join(externalDir, 'unrelated_other.mp4');
      fs.writeFileSync(extClip, 'MP4');
      const fakeMp4Dir = path.join(externalDir, 'fake.mp4');
      fs.mkdirSync(fakeMp4Dir);

      for (let i = 0; i < 15; i++) {
        fs.writeFileSync(path.join(dirAFrames, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
        fs.writeFileSync(path.join(dirBFrames, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
        fs.writeFileSync(path.join(dirCFrames, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
        fs.writeFileSync(path.join(dirDFrames, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
      }

      // Passing dirAClip, extClip, and fakeMp4Dir in protectedPaths must ONLY prune dirA/raw_frames
      const scopedRes = pruneGeneratedMediaAssets([scopedParent], {
        protectedPaths: [dirAClip, extClip, fakeMp4Dir],
        dryRun: false,
      });
      assert.equal(scopedRes.removedFrameDirs.length, 1);
      assert.equal(scopedRes.removedFrameDirs[0].path, dirAFrames);
      assert.equal(fs.existsSync(dirAFrames), false);
      assert.ok(fs.existsSync(dirBFrames), 'dirB/raw_frames must survive unrelated protectedPaths');
      assert.ok(fs.existsSync(dirCFrames), 'dirC/raw_frames must survive hidden ._clip.mp4');
      assert.ok(fs.existsSync(dirDFrames), 'dirD/raw_frames must survive 0-byte empty.mp4');
      assert.ok(fs.existsSync(dirDAvi), 'empty.avi must survive 0-byte empty.mp4');

      // Directory named fake.mp4 alone must not trigger direct-root deletion either
      const fakeDirect = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-fake-mp4-direct-'));
      try {
        for (let i = 0; i < 15; i++) {
          fs.writeFileSync(path.join(fakeDirect, `frame_${String(i).padStart(4, '0')}.jpg`), 'JPG');
        }
        const fakeDirectRes = pruneGeneratedMediaAssets([fakeDirect], {
          protectedPaths: [fakeMp4Dir],
          dryRun: false,
        });
        assert.equal(fakeDirectRes.removedFrameDirs.length, 0);
        assert.ok(fs.existsSync(fakeDirect));
      } finally {
        fs.rmSync(fakeDirect, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(scopedParent, { recursive: true, force: true });
      fs.rmSync(externalDir, { recursive: true, force: true });
    }

    // Git-tracked asset dir outside hardcoded list (`assets/sprites`) MUST be refused and untouched
    const gitTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-tracked-assets-'));
    try {
      execFileSync('git', ['init', '-q', gitTmp]);
      execFileSync('git', ['-C', gitTmp, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', gitTmp, 'config', 'user.name', 't']);
      const spritesDir = path.join(gitTmp, 'assets', 'sprites');
      fs.mkdirSync(spritesDir, { recursive: true });
      for (let i = 0; i < 15; i++) {
        fs.writeFileSync(path.join(spritesDir, `frame_${String(i).padStart(4, '0')}.png`), 'PNG');
      }
      fs.writeFileSync(path.join(gitTmp, 'assets', 'preview.mp4'), 'MP4');
      execFileSync('git', ['-C', gitTmp, 'add', '.']);
      execFileSync('git', ['-C', gitTmp, 'commit', '-qm', 'init']);
      const trackedRes = pruneGeneratedMediaAssets([path.join(gitTmp, 'assets')], { dryRun: false });
      assert.equal(trackedRes.scannedDirs.length, 0);
      assert.equal(trackedRes.skippedUnsafeDirs.length, 1);
      assert.ok(fs.existsSync(path.join(spritesDir, 'frame_0000.png')));
    } finally {
      fs.rmSync(gitTmp, { recursive: true, force: true });
    }

    // Unsafe roots (/, os.tmpdir(), /tmp symlink) are refused and reported in skippedUnsafeDirs
    const unsafe = pruneGeneratedMediaAssets([os.tmpdir(), '/tmp', '/'], { dryRun: true });
    assert.equal(unsafe.scannedDirs.length, 0);
    assert.ok(unsafe.skippedUnsafeDirs.length >= 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pruneCrossReviews keeps newest K runs intact and prunes heavy media/scratch dirs from older runs while preserving lineage', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-runs-prune-'));
  try {
    const runsDir = path.join(tmp, '.cross-reviews', 'runs');
    const ids = [
      '20261226T010000Z-r1-aaaa111-00000001',
      '20261226T020000Z-r2-bbbb222-00000002',
      '20261226T030000Z-r3-cccc333-00000003',
      '20261226T040000Z-r4-dddd444-00000004',
      '20261226T050000Z-r5-eeee555-00000005',
    ];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const runDir = path.join(runsDir, id);
      const evDir = path.join(runDir, 'evidence');
      const captureDir = path.join(evDir, 'capture');
      fs.mkdirSync(captureDir, { recursive: true });
      fs.writeFileSync(
        path.join(runDir, 'manifest.json'),
        JSON.stringify({ review_id: id, created_at: `2026-12-26T0${i + 1}:00:00.000Z` }),
      );
      fs.writeFileSync(path.join(runDir, 'review.md'), `VERDICT: FIX_FIRST\nRound ${i + 1}\n`);
      fs.writeFileSync(path.join(runDir, 'brief.md'), 'brief');
      fs.writeFileSync(path.join(evDir, 'probe.log'), 'small text log');
      fs.writeFileSync(path.join(evDir, 'clip_01.mp4'), Buffer.alloc(4096, 7));
      fs.writeFileSync(path.join(captureDir, 'frame_0001.png'), Buffer.alloc(4096, 8));
    }

    // Add 3 newer dry_run manifests: they MUST NOT consume keep slots or evict the 3 real runs!
    for (let d = 6; d <= 8; d++) {
      const did = `20261226T0${d}0000Z-r1-ffff00${d}-0000000${d}`;
      const dryRunDir = path.join(runsDir, did);
      fs.mkdirSync(path.join(dryRunDir, 'evidence'), { recursive: true });
      fs.writeFileSync(
        path.join(dryRunDir, 'manifest.json'),
        JSON.stringify({ review_id: did, dry_run: true, created_at: `2026-12-26T0${d}:00:00.000Z` }),
      );
    }

    const res = pruneCrossReviews(tmp, { keepMediaRounds: 3 });
    assert.equal(res.totalRuns, 8);
    assert.equal(res.keptRuns, 3);
    assert.equal(res.prunedRuns, 2);
    assert.ok(res.reclaimedBytes >= 16384);

    // Newest 3 runs keep their videos and capture dirs intact
    for (const id of ids.slice(2)) {
      assert.ok(fs.existsSync(path.join(runsDir, id, 'evidence', 'clip_01.mp4')));
      assert.ok(fs.existsSync(path.join(runsDir, id, 'evidence', 'capture', 'frame_0001.png')));
    }
    // Oldest 2 runs lose heavy media/capture dirs, keep manifest/review/brief/small log + .pruned.json stub
    for (const id of ids.slice(0, 2)) {
      assert.ok(fs.existsSync(path.join(runsDir, id, 'manifest.json')));
      assert.ok(fs.existsSync(path.join(runsDir, id, 'review.md')));
      assert.ok(fs.existsSync(path.join(runsDir, id, 'brief.md')));
      assert.ok(fs.existsSync(path.join(runsDir, id, 'evidence', 'probe.log')));
      assert.ok(fs.existsSync(path.join(runsDir, id, 'evidence', '.pruned.json')));
      assert.equal(fs.existsSync(path.join(runsDir, id, 'evidence', 'clip_01.mp4')), false);
      assert.equal(fs.existsSync(path.join(runsDir, id, 'evidence', 'capture')), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('compressWorktreeGit squashes unpushed WIP commits in a clean linked worktree while refusing primary, dirty, or pushed branches', () => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-wt-squash-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' }).trim();
  try {
    const primary = path.join(baseTmp, 'repo');
    const bareRemote = path.join(baseTmp, 'remote.git');
    const wt = path.join(primary, '.worktrees', 'polish');
    fs.mkdirSync(primary, { recursive: true });
    git(primary, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(primary, 'app.txt'), 'v0\n');
    git(primary, ['add', 'app.txt']);
    git(primary, ['commit', '-q', '-m', 'init']);

    // Primary checkout must NEVER be squashed
    const primaryRes = compressWorktreeGit(primary, { allowSquash: true });
    assert.equal(primaryRes.squashAction, 'skipped');
    assert.equal(primaryRes.squashReason, 'not_linked_worktree');

    // Create linked worktree with 3 local WIP commits
    git(primary, ['worktree', 'add', '-q', '-b', 'feat/polish', wt, 'HEAD']);
    for (let r = 1; r <= 3; r++) {
      fs.writeFileSync(path.join(wt, 'app.txt'), `v${r}\n`);
      git(wt, ['add', 'app.txt']);
      git(wt, ['commit', '-q', '-m', `fix: round ${r}`]);
    }
    assert.equal(Number(git(wt, ['rev-list', '--count', 'main..HEAD'])), 3);

    // Dirty worktree must be refused
    fs.writeFileSync(path.join(wt, 'dirty.tmp'), 'uncommitted');
    const dirtyRes = compressWorktreeGit(wt, { allowSquash: true });
    assert.equal(dirtyRes.squashAction, 'skipped');
    assert.equal(dirtyRes.squashReason, 'dirty_worktree');
    fs.unlinkSync(path.join(wt, 'dirty.tmp'));

    // Dry-run reports would_squash without mutating commit count
    const dryRes = compressWorktreeGit(wt, { allowSquash: true, dryRun: true });
    assert.equal(dryRes.squashAction, 'would_squash');
    assert.equal(dryRes.commitsBefore, 3);
    assert.equal(Number(git(wt, ['rev-list', '--count', 'main..HEAD'])), 3);

    // Real squash compresses 3 commits -> 1 while preserving exact file content & tree hash
    const treeBefore = git(wt, ['rev-parse', 'HEAD^{tree}']);
    const squashRes = compressWorktreeGit(wt, { allowSquash: true });
    assert.equal(squashRes.squashAction, 'squashed');
    assert.equal(squashRes.commitsBefore, 3);
    assert.equal(Number(git(wt, ['rev-list', '--count', 'main..HEAD'])), 1);
    assert.equal(git(wt, ['rev-parse', 'HEAD^{tree}']), treeBefore);
    assert.equal(fs.readFileSync(path.join(wt, 'app.txt'), 'utf8'), 'v3\n');

    // Push branch to bare remote, add 1 more commit -> must refuse to squash because commit 1 is pushed!
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ['init', '-q', '--bare']);
    git(primary, ['remote', 'add', 'origin', bareRemote]);
    git(wt, ['push', '-q', 'origin', 'feat/polish']);
    fs.writeFileSync(path.join(wt, 'app.txt'), 'v4\n');
    git(wt, ['add', 'app.txt']);
    git(wt, ['commit', '-q', '-m', 'fix: round 4']);
    const pushedRes = compressWorktreeGit(wt, { allowSquash: true });
    assert.equal(pushedRes.squashAction, 'skipped');
    assert.equal(pushedRes.squashReason, 'has_pushed_commits');

    // Stacked local branch & tag protection: MUST refuse squash when parent branch or tag points into mergeBase..HEAD
    const stackedWt = path.join(primary, '.worktrees', 'stacked-child');
    git(primary, ['branch', 'feat/stacked-parent', 'main']);
    git(primary, ['worktree', 'add', '-q', '-b', 'feat/stacked-child', stackedWt, 'feat/stacked-parent']);
    fs.writeFileSync(path.join(stackedWt, 'app.txt'), 'parent-v1\n');
    git(stackedWt, ['add', 'app.txt']);
    git(stackedWt, ['commit', '-q', '-m', 'parent commit']);
    git(stackedWt, ['branch', '-f', 'feat/stacked-parent', 'HEAD']);
    fs.writeFileSync(path.join(stackedWt, 'app.txt'), 'child-v2\n');
    git(stackedWt, ['add', 'app.txt']);
    git(stackedWt, ['commit', '-q', '-m', 'child commit']);
    const stackedRes = compressWorktreeGit(stackedWt, { allowSquash: true });
    assert.equal(stackedRes.squashAction, 'skipped');
    assert.equal(stackedRes.squashReason, 'referenced_by_branch_or_tag');

    // Tag protection after removing parent branch
    git(stackedWt, ['branch', '-D', 'feat/stacked-parent']);
    git(stackedWt, ['tag', 'milestone-1', 'HEAD~1']);
    const taggedRes = compressWorktreeGit(stackedWt, { allowSquash: true });
    assert.equal(taggedRes.squashAction, 'skipped');
    assert.equal(taggedRes.squashReason, 'referenced_by_branch_or_tag');
    git(stackedWt, ['tag', '-d', 'milestone-1']);

    // Certified READY_FOR_OPUS commit ANYWHERE in mergeBase..HEAD (not just HEAD) is protected!
    ensureGitExclude(stackedWt);
    const certAncestor = git(stackedWt, ['rev-parse', '--short', 'HEAD~1']);
    fs.mkdirSync(path.join(stackedWt, '.cross-reviews'), { recursive: true });
    fs.writeFileSync(
      path.join(stackedWt, '.cross-reviews', 'index.jsonl'),
      JSON.stringify({ review_id: 'r1', git_head: certAncestor, verdict: 'READY_FOR_OPUS' }) + '\n',
    );
    const certRes = compressWorktreeGit(stackedWt, { allowSquash: true });
    assert.equal(certRes.squashAction, 'skipped');
    assert.equal(certRes.squashReason, 'certified_review_head_protected');
    fs.rmSync(path.join(stackedWt, '.cross-reviews'), { recursive: true, force: true });

    // Merge commit protection
    const helperWt = path.join(primary, '.worktrees', 'helper');
    git(primary, ['worktree', 'add', '-q', '-b', 'feat/helper', helperWt, 'main']);
    fs.writeFileSync(path.join(helperWt, 'helper.txt'), 'h\n');
    git(helperWt, ['add', 'helper.txt']);
    git(helperWt, ['commit', '-q', '-m', 'helper commit']);
    git(stackedWt, ['merge', '--no-ff', '-q', 'feat/helper', '-m', 'merge helper']);
    const mergeRes = compressWorktreeGit(stackedWt, { allowSquash: true });
    assert.equal(mergeRes.squashAction, 'skipped');
    assert.equal(mergeRes.squashReason, 'contains_merge_commits');

    // Net-empty diff skips cleanly (no failure/rollback)
    const emptyWt = path.join(primary, '.worktrees', 'empty-net');
    git(primary, ['worktree', 'add', '-q', '-b', 'feat/empty-net', emptyWt, 'main']);
    fs.writeFileSync(path.join(emptyWt, 'app.txt'), 'temp\n');
    git(emptyWt, ['add', 'app.txt']);
    git(emptyWt, ['commit', '-q', '-m', 'add temp']);
    fs.writeFileSync(path.join(emptyWt, 'app.txt'), 'v0\n');
    git(emptyWt, ['add', 'app.txt']);
    git(emptyWt, ['commit', '-q', '-m', 'revert temp']);
    const emptyNetRes = compressWorktreeGit(emptyWt, { allowSquash: true });
    assert.equal(emptyNetRes.squashAction, 'skipped');
    assert.equal(emptyNetRes.squashReason, 'empty_net_diff');

    // Subdirectory inside a linked worktree resolves toplevel properly
    const subDir = path.join(emptyWt, 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    const subRes = compressWorktreeGit(subDir, { allowSquash: true });
    assert.equal(subRes.isLinkedWorktree, true);
    assert.equal(subRes.squashReason, 'empty_net_diff');

    // Simulated git submodule (.git file pointing to gitdir WITHOUT commondir) must NOT be classified as linked worktree
    const submodDir = path.join(baseTmp, 'fake-submod');
    const submodGitDir = path.join(baseTmp, 'modules', 'submod');
    fs.mkdirSync(submodDir, { recursive: true });
    fs.mkdirSync(submodGitDir, { recursive: true });
    execFileSync('git', ['--git-dir', submodGitDir, '--work-tree', submodDir, 'init', '-q', '-b', 'feat/sub'], {
      env: gitEnv,
    });
    fs.writeFileSync(path.join(submodDir, '.git'), `gitdir: ${submodGitDir}\n`);
    fs.writeFileSync(path.join(submodDir, 'f.txt'), '1\n');
    git(submodDir, ['add', 'f.txt']);
    git(submodDir, ['commit', '-q', '-m', 'sub init']);
    const submodRes = compressWorktreeGit(submodDir, { allowSquash: true });
    assert.equal(submodRes.isLinkedWorktree, false);
    assert.equal(submodRes.squashReason, 'not_linked_worktree');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('CLI prune subcommand validates unknown flags, --flag=val, missing values, explicit --artifact-dir, and compacts end-to-end', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-cli-prune-'));
  try {
    const repo = path.join(tmp, 'repo');
    const media = path.join(tmp, 'captures');
    const envArt = path.join(tmp, 'env-artifact-dir');
    fs.mkdirSync(path.join(repo, '.cross-reviews', 'runs', '20261226T010000Z-r1-111-111', 'evidence'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(repo, '.cross-reviews', 'runs', '20261226T020000Z-r2-222-222', 'evidence'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(repo, '.cross-reviews', 'runs', '20261226T010000Z-r1-111-111', 'evidence', 'old.mp4'),
      Buffer.alloc(2048, 1),
    );
    fs.writeFileSync(
      path.join(repo, '.cross-reviews', 'runs', '20261226T020000Z-r2-222-222', 'evidence', 'new.mp4'),
      Buffer.alloc(2048, 2),
    );
    fs.mkdirSync(media, { recursive: true });
    fs.mkdirSync(envArt, { recursive: true });
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(media, `clip_r${i}.mp4`), Buffer.alloc(1024, i));
      fs.writeFileSync(path.join(envArt, `env_r${i}.mp4`), Buffer.alloc(1024, i));
    }

    // Typo flag `--dryrun` must exit 2 and delete NOTHING
    assert.throws(
      () => execFileSync('node', [script, 'prune', '--repo', repo, '--media-dir', media, '--dryrun'], { stdio: 'pipe' }),
      (err) => err.status === 2 && /Unknown option: --dryrun/.test(String(err.stderr)),
    );
    assert.ok(fs.existsSync(path.join(media, 'clip_r1.mp4')));

    // Option-like token after value flag (`--media-dir --dry-run`) must exit 2 and delete NOTHING
    assert.throws(
      () => execFileSync('node', [script, 'prune', '--repo', repo, '--media-dir', '--dry-run'], { stdio: 'pipe' }),
      (err) => err.status === 2 && /Missing or invalid value for --media-dir/.test(String(err.stderr)),
    );
    assert.ok(fs.existsSync(path.join(repo, '.cross-reviews', 'runs', '20261226T010000Z-r1-111-111', 'evidence', 'old.mp4')));

    // `prune --no-compact` must exit 2 instead of misleadingly pruning
    assert.throws(
      () => execFileSync('node', [script, 'prune', '--repo', repo, '--no-compact'], { stdio: 'pipe' }),
      (err) => err.status === 2 && /cannot be used with the "prune"/.test(String(err.stderr)),
    );

    // Unexpected positional arg on `prune` must exit 2 (never silently prune process.cwd())
    assert.throws(
      () => execFileSync('node', [script, 'prune', repo, '--dry-run'], { stdio: 'pipe' }),
      (err) => err.status === 2 && /Unexpected positional argument/.test(String(err.stderr)),
    );

    // `--keep-media=5` inline syntax must be honored (keeps all 4 videos)
    const keep5 = JSON.parse(
      execFileSync('node', [script, 'prune', `--repo=${repo}`, '--keep-media=5', `--media-dir=${media}`, '--json'], {
        encoding: 'utf8',
        env: { ...process.env, AGY_ARTIFACT_DIR: envArt },
      }),
    );
    assert.equal(keep5.keepMediaRounds, 5);
    assert.equal(keep5.generatedMedia.removedVideos.length, 0);
    // Implicit AGY_ARTIFACT_DIR MUST NOT be destructively pruned unless `--artifact-dir` is explicitly passed!
    assert.ok(fs.existsSync(path.join(envArt, 'env_r1.mp4')));

    const out = execFileSync(
      'node',
      [script, 'prune', '--repo', repo, '--keep-media', '1', '--media-dir', media, '--json'],
      { encoding: 'utf8', env: { ...process.env, AGY_ARTIFACT_DIR: envArt } },
    );
    const parsed = JSON.parse(out);
    assert.equal(DEFAULT_KEEP_MEDIA_ROUNDS, 3);
    assert.equal(parsed.crossReviews.prunedRuns, 1);
    assert.equal(parsed.generatedMedia.removedVideos.length, 3);
    assert.ok(fs.existsSync(path.join(media, 'clip_r4.mp4')));
    assert.equal(fs.existsSync(path.join(media, 'clip_r1.mp4')), false);
    assert.ok(fs.existsSync(path.join(envArt, 'env_r1.mp4')));
    assert.ok(fs.existsSync(path.join(repo, '.cross-reviews', 'runs', '20261226T020000Z-r2-222-222', 'evidence', 'new.mp4')));
    assert.equal(fs.existsSync(path.join(repo, '.cross-reviews', 'runs', '20261226T010000Z-r1-111-111', 'evidence', 'old.mp4')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('compactWorktreeAfterCritic forwards --protect-path and --skip-git-gc and avoids double-counting artifacts/ratings on dry-run', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-repo-hook-'));
  try {
    const toolsDir = path.join(tmp, 'tools');
    const ratingsDir = path.join(tmp, 'artifacts', 'ratings', 'run_old');
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.mkdirSync(ratingsDir, { recursive: true });
    const protectedClip = path.join(ratingsDir, 'gameplay_r1.mp4');
    fs.writeFileSync(protectedClip, Buffer.alloc(1024, 1));
    fs.writeFileSync(path.join(ratingsDir, 'gameplay_r2.mp4'), Buffer.alloc(1024, 2));
    fs.writeFileSync(path.join(ratingsDir, 'gameplay_r3.mp4'), Buffer.alloc(1024, 3));
    fs.writeFileSync(path.join(ratingsDir, 'gameplay_r4.mp4'), Buffer.alloc(1024, 4));
    fs.writeFileSync(
      path.join(toolsDir, 'worktree-gc.mjs'),
      `const args = process.argv.slice(2);\nconsole.log(JSON.stringify({ mode: 'compact', ok: true, ratingsResult: { removedDirs: [], reclaimedBytes: 4096 }, receivedArgs: args, totalReclaimedBytes: 4096 }));\n`,
      'utf8',
    );
    const report = compactWorktreeAfterCritic(tmp, {
      keepMediaRounds: 1,
      protectedPaths: [protectedClip],
      dryRun: true,
    });
    assert.equal(report.repoCompactor?.ok, true);
    assert.ok(report.repoCompactor?.receivedArgs?.includes('--compact-current'));
    assert.ok(report.repoCompactor?.receivedArgs?.includes('--skip-cross-reviews'));
    assert.ok(report.repoCompactor?.receivedArgs?.includes('--skip-git-gc'));
    assert.ok(report.repoCompactor?.receivedArgs?.includes('--protect-path'));
    assert.ok(report.repoCompactor?.receivedArgs?.includes('--dry-run'));
    // Because repoCompactor handled artifacts/ratings, pruneGeneratedMediaAssets must NOT double-count it
    assert.equal(report.generatedMedia.removedVideos.length, 0);
    assert.equal(report.totalReclaimedBytes, 4096);

    // Failed repo compactor emits an explicit advisory instead of silently printing clean
    fs.writeFileSync(path.join(toolsDir, 'worktree-gc.mjs'), `console.error('stale script'); process.exit(2);\n`, 'utf8');
    const failedReport = compactWorktreeAfterCritic(tmp, { keepMediaRounds: 1, dryRun: true });
    assert.equal(failedReport.repoCompactor?.ok, false);
    assert.ok(failedReport.advisories.some((a) => /worktree-gc\.mjs exit 2/.test(a)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('non-dry-run CLI run and critic serialize manifest, review, and ledger cleanly with stub agy', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-live-stub-'));
  const binDir = path.join(tmp, 'bin');
  const repoDir = path.join(tmp, 'repo');
  const globalLedger = path.join(tmp, 'global-index.jsonl');
  try {
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    execFileSync('git', ['init', '-q', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    const qbPath = path.join(repoDir, 'docs', 'QUALITY_BAR.md');
    fs.writeFileSync(qbPath, '# Quality Bar\n');
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'export const x = 1;\n');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'init']);

    // Tiny executable stub `agy` returning valid JSON envelopes for `critic` (R1 -> R2), `blind --same-family`, and `run`
    const stubAgy = path.join(binDir, 'agy');
    fs.writeFileSync(
      stubAgy,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const printIdx = args.indexOf('--print');
const prompt = printIdx >= 0 ? String(args[printIdx + 1] || '') : '';
const isCritic = prompt.includes('PRE-OPUS BRUTAL CRITIC');
const isBlindSf = prompt.includes('PRE-OPUS BLIND CRITIC');
const isRound2 = prompt.includes('PRIOR CRITIC ROUND') || prompt.includes('PRIOR BLIND CRITIC ROUND');
let response;
if (isCritic) {
  response = isRound2
    ? 'VERDICT: READY_FOR_OPUS\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`docs/QUALITY_BAR.md\` (target \`>= 9.5/10\`)\\n- **Overall:** 9.6/10 (7.2 -> 9.6, +2.4) | **Distance to Ready:** Ready — all dimensions >= 9.5/10\\n\\n## P0 (Fix Before Opus)\\n- None.\\n\\n## P1 (Worth Fixing)\\n- None.'
    : 'VERDICT: FIX_FIRST\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`docs/QUALITY_BAR.md\` (target \`>= 9.5/10\`)\\n- **Overall:** 7.2/10 | **Distance to Ready:** Far — gap -2.3 on pacing\\n\\n## P0 (Fix Before Opus)\\n- Fix pacing hitch.\\n\\n## P1 (Worth Fixing)\\n- None.';
} else if (isBlindSf) {
  response = isRound2
    ? 'VERDICT: READY_FOR_OPUS\\n\\n## Live Product Verification\\n- Inspected frame_01.png via read_file.\\n\\n## Literal What-I-See Inventory\\n- Clean scene.\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.5/10\`)\\n- **Overall:** 9.5/10 (7.5 -> 9.5, +2.0) | **Distance to Ready:** Ready\\n\\n## Blocking Findings\\n### Immediate WTF & Immersion Breakers\\n- None.'
    : 'VERDICT: FIX_FIRST\\n\\n## Live Product Verification\\n- Inspected frame_01.png via read_file.\\n\\n## Literal What-I-See Inventory\\n- Rough lighting.\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.5/10\`)\\n- **Overall:** 7.5/10 | **Distance to Ready:** Moderate — lighting gap -2.0\\n\\n## Blocking Findings\\n### Immediate WTF & Immersion Breakers\\n- Flat lighting in frame_01.png.';
} else {
  response = 'VERDICT: APPROVED\\n\\n## Live Product Verification\\n- Ran live cli-probe and node --test (passed exit=0).\\n\\n## Blocking Findings\\n### Product & UX\\n- None.\\n### Technical & Security\\n- None.\\n\\n## Non-Blocking Notes\\n- None.\\n\\n## Unverified Gaps\\n- None.';
}
console.log(JSON.stringify({ conversation_id: 'stub-cid-1', duration_seconds: 0.1, num_turns: 1, response }));
`,
      { mode: 0o755 },
    );

    const stubEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` };

    // 1. Non-dry-run `critic` Round 1 -> Round 2 (`--parent`) serializes rubric_summary, manifest, review.md, and history deltas
    const criticR1Out = execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(criticR1Out, /VERDICT:\s*FIX_FIRST/);
    assert.match(criticR1Out, /Rubric:\s*7\.2\/10 \(bar 9\.5, gap -2\.3\)/);
    const repoIndexPath = path.join(repoDir, '.cross-reviews', 'index.jsonl');
    const r1Rows = fs.readFileSync(repoIndexPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(r1Rows.length, 1);
    assert.equal(r1Rows[0].verdict, 'FIX_FIRST');
    assert.equal(r1Rows[0].rubric_summary.overall_score, 7.2);
    assert.equal(r1Rows[0].rubric_summary.gap, -2.3);
    const criticR1Manifest = JSON.parse(
      fs.readFileSync(path.join(r1Rows[0].run_dir, 'manifest.json'), 'utf8'),
    );
    assert.equal(criticR1Manifest.quality_bar_path, qbPath);
    assert.equal(criticR1Manifest.rubric_source, 'repo_quality_bar');

    const criticR2Out = execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--parent', r1Rows[0].review_id,
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(criticR2Out, /VERDICT:\s*READY_FOR_OPUS/);
    assert.match(criticR2Out, /Rubric:\s*7\.2->9\.6\/10 \(bar 9\.5, met\)/);

    const histOut = execFileSync('node', [script, 'history', '--repo', repoDir], { encoding: 'utf8' });
    assert.match(histOut, /rubric=7\.2->9\.6\/10 \(bar 9\.5, met\)/);
    assert.match(histOut, /rubric=7\.2\/10 \(bar 9\.5, gap -2\.3\)/);

    // 1b. Non-dry-run `blind --same-family` Round 1 -> Round 2 chains prior blind rubric, while rejecting non-blind --parent
    const fakeFrame = path.join(tmp, 'scene.png');
    fs.writeFileSync(fakeFrame, 'PNG');
    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'blind',
            '--same-family',
            '--repo', repoDir,
            '--author-family', 'gemini',
            '--model', 'gemini-4-neon-high',
            '--premise', 'Arcade game',
            '--images', fakeFrame,
            '--parent', r1Rows[0].review_id,
            '--global-ledger', globalLedger,
          ],
          { encoding: 'utf8', stdio: 'pipe', env: stubEnv },
        ),
      (err) => err.status === 2 && /not a blind review/.test(String(err.stderr)),
    );
    const blindR1Out = execFileSync(
      'node',
      [
        script,
        'blind',
        '--same-family',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--premise', 'Arcade game',
        '--images', fakeFrame,
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(blindR1Out, /Rubric:\s*7\.5\/10 \(bar 9\.5, gap -2\)/);
    const afterBlindR1Rows = fs.readFileSync(repoIndexPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const blindR1Row = afterBlindR1Rows[afterBlindR1Rows.length - 1];
    const blindR2Out = execFileSync(
      'node',
      [
        script,
        'blind',
        '--same-family',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--premise', 'Arcade game',
        '--images', fakeFrame,
        '--parent', blindR1Row.review_id,
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(blindR2Out, /round 2\)/);
    assert.match(blindR2Out, /Rubric:\s*7\.5->9\.5\/10 \(bar 9\.5, met\)/);

    // 1c. Round 1 explicit `--rubric` (both file and inline) is automatically inherited by Round 2 `--parent`
    const customRubricFile = path.join(repoDir, 'custom-rubric.md');
    fs.writeFileSync(customRubricFile, '# Custom Rubric\nTarget >= 9.0/10\n');
    const customR1Out = execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--rubric', 'custom-rubric.md',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(customR1Out, /VERDICT:\s*FIX_FIRST/);
    const afterCustomR1 = fs.readFileSync(repoIndexPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const customR1Row = afterCustomR1[afterCustomR1.length - 1];
    const customR2Dry = JSON.parse(
      execFileSync(
        'node',
        [
          script,
          'critic',
          '--repo', repoDir,
          '--author-family', 'gemini',
          '--model', 'gemini-4-neon-high',
          '--parent', customR1Row.review_id,
          '--global-ledger', globalLedger,
          '--dry-run',
        ],
        { encoding: 'utf8', env: stubEnv },
      ),
    );
    assert.equal(customR2Dry.manifest.rubric_source, 'explicit_file');
    assert.equal(customR2Dry.manifest.rubric_path, customRubricFile);
    assert.match(fs.readFileSync(customR2Dry.manifest.brief_md, 'utf8'), /custom-rubric\.md/);

    // Explicit inline `--rubric` is also inherited across Round 2 `--parent`
    execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--rubric', '- Latency >= 9.0/10\n- Safety >= 9.0/10',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    const afterInlineR1 = fs.readFileSync(repoIndexPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const inlineR1Row = afterInlineR1[afterInlineR1.length - 1];
    const inlineR2Dry = JSON.parse(
      execFileSync(
        'node',
        [
          script,
          'critic',
          '--repo', repoDir,
          '--author-family', 'gemini',
          '--model', 'gemini-4-neon-high',
          '--parent', inlineR1Row.review_id,
          '--global-ledger', globalLedger,
          '--dry-run',
        ],
        { encoding: 'utf8', env: stubEnv },
      ),
    );
    assert.equal(inlineR2Dry.manifest.rubric_source, 'explicit_inline');
    assert.equal(inlineR2Dry.manifest.rubric_text, '- Latency >= 9.0/10\n- Safety >= 9.0/10');
    assert.match(fs.readFileSync(inlineR2Dry.manifest.brief_md, 'utf8'), /Latency >= 9\.0\/10/);

    // 2. Non-dry-run `run` serializes manifest, review.md, repo index, and global ledger without throwing
    const runOut = execFileSync(
      'node',
      [
        script,
        'run',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'claude-opus-5-5-high',
        '--tier', 'quick',
        '--prompt', 'Verify quick run serialization',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(runOut, /VERDICT:\s*APPROVED/);
    const allRows = fs.readFileSync(repoIndexPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(allRows.length, 7);
    assert.equal(allRows[6].verdict, 'APPROVED');
    const runManifest = JSON.parse(
      fs.readFileSync(path.join(allRows[6].run_dir, 'manifest.json'), 'utf8'),
    );
    assert.equal(runManifest.verdict, 'APPROVED');
    assert.equal('quality_bar_path' in runManifest, false);
    const globalRows = fs.readFileSync(globalLedger, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(globalRows.length, 7);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('critic anti-churn gates: --reference, --delta-floor, root-cause tags, and UPSTREAM_PIVOT_REQUIRED', () => {
  assert.equal(DEFAULT_DELTA_FLOOR, 0.4);

  // CLI parsing: comma-separated & repeatable --reference, default and custom --delta-floor
  const parsedDefault = parseCliArgs(['critic', '--author-family', 'gemini']);
  assert.deepEqual(parsedDefault.opts.reference, []);
  assert.equal(parsedDefault.opts.deltaFloor, 0.4);

  const parsedCustom = parseCliArgs([
    'critic',
    '--author-family', 'gemini',
    '--reference', 'anchor1.png,anchor2.png',
    '--reference', 'anchor3.mp4',
    '--delta-floor', '0.6',
  ]);
  assert.deepEqual(parsedCustom.opts.reference, ['anchor1.png', 'anchor2.png', 'anchor3.mp4']);
  assert.equal(parsedCustom.opts.deltaFloor, 0.6);

  assert.throws(
    () => parseCliArgs(['critic', '--delta-floor', 'notanumber']),
    /Invalid --delta-floor value/,
  );

  // buildBrutalCriticPrompt: root-cause tag rule, side-by-side reference anchor block, and upstream-pivot directive
  const refBrief = buildBrutalCriticPrompt({
    repoRoot: '/tmp/r',
    criticFamily: 'gemini',
    criticModel: 'gemini-4-neon-high',
    evidenceDir: '/tmp/r/.cross-reviews/runs/x/evidence',
    images: ['/tmp/live.png'],
    referencePaths: ['/tmp/style_anchor.png', '/tmp/ref_clip.mp4'],
    upstreamPivotRequired: true,
  });
  assert.match(refBrief, /\[SPINE\/GENERATOR\].*\[SHARED_KIT\].*\[PACK_LOCAL\]/);
  assert.match(refBrief, /Side-by-Side Reference Anchor/);
  assert.match(refBrief, /\/tmp\/style_anchor\.png/);
  assert.match(refBrief, /\/tmp\/ref_clip\.mp4/);
  assert.match(refBrief, /UPSTREAM PIVOT REQUIRED/);

  // evaluateDeltaFloorStall unit coverage
  const stalledExplicit = evaluateDeltaFloorStall({
    parentProvided: true,
    verdict: 'FIX_FIRST',
    rubricSummary: { overall_score: 7.4, delta: 0.2 },
    deltaFloor: 0.4,
  });
  assert.equal(stalledExplicit.stall_detected, true);
  assert.equal(stalledExplicit.upstream_pivot_required, true);
  assert.equal(stalledExplicit.computed_delta, 0.2);
  assert.match(stalledExplicit.pivot_reason, /Delta < \+0\.4 \(\+0\.2\)/);

  // Computes delta from parentManifest.rubric_summary.overall_score when delta wasn't explicitly parsed
  const stalledFallback = evaluateDeltaFloorStall({
    parentProvided: true,
    verdict: 'FIX_FIRST',
    rubricSummary: { overall_score: 7.5, delta: null },
    parentRubricSummary: { overall_score: 7.2 },
    deltaFloor: 0.4,
  });
  assert.equal(stalledFallback.stall_detected, true);
  assert.equal(stalledFallback.upstream_pivot_required, true);
  assert.equal(stalledFallback.computed_delta, 0.3);

  // Delta >= 0.4 on FIX_FIRST does NOT trigger stall (including exact 0.4 boundary)
  const progressing = evaluateDeltaFloorStall({
    parentProvided: true,
    verdict: 'FIX_FIRST',
    rubricSummary: { overall_score: 7.6, delta: null },
    parentRubricSummary: { overall_score: 7.2 },
    deltaFloor: 0.4,
  });
  assert.equal(progressing.computed_delta, 0.4);
  assert.equal(progressing.stall_detected, false);
  assert.equal(progressing.upstream_pivot_required, false);
  assert.equal(progressing.pivot_reason, null);

  // READY_FOR_OPUS with delta < 0.4 does NOT trigger stall
  const readySmallDelta = evaluateDeltaFloorStall({
    parentProvided: true,
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 9.6, delta: 0.2 },
    deltaFloor: 0.4,
  });
  assert.equal(readySmallDelta.stall_detected, false);
  assert.equal(readySmallDelta.upstream_pivot_required, false);

  // E2E CLI: Round 1 (--reference) -> Round 2 (inherits reference, stalls on +0.2 FIX_FIRST) -> Round 3 (injects pivot directive, progresses on +0.5 FIX_FIRST & READY_FOR_OPUS)
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-antichurn-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const binDir = path.join(tmp, 'bin');
    const globalLedger = path.join(tmp, 'global-ledger.jsonl');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    execFileSync('git', ['init', '-q', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'export const x = 1;\n');
    const refAnchor = path.join(repoDir, 'style_anchor.png');
    fs.writeFileSync(refAnchor, 'PNG');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'init']);

    const stubAgy = path.join(binDir, 'agy');
    fs.writeFileSync(
      stubAgy,
      `#!/usr/bin/env node
const mode = process.env.STUB_MODE || 'r1';
let response;
if (mode === 'r1') {
  response = 'VERDICT: FIX_FIRST\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)\\n- **Overall:** 7.2/10 | **Distance to Ready:** Far\\n\\n## P0 (Fix Before Opus)\\n- [PACK_LOCAL] Flat lighting.';
} else if (mode === 'r2_stall') {
  response = 'VERDICT: FIX_FIRST\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)\\n- **Overall:** 7.4/10 | **Distance to Ready:** Far\\n\\n## P0 (Fix Before Opus)\\n- [SPINE/GENERATOR] Lighting still flat.';
} else if (mode === 'r3_progress') {
  response = 'VERDICT: FIX_FIRST\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)\\n- **Overall:** 7.9/10 (7.4 -> 7.9, +0.5) | **Distance to Ready:** Moderate\\n\\n## P0 (Fix Before Opus)\\n- [SHARED_KIT] Trim cliff seam.';
} else {
  response = 'VERDICT: READY_FOR_OPUS\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)\\n- **Overall:** 9.5/10 (9.3 -> 9.5, +0.2) | **Distance to Ready:** Ready\\n\\n## P0 (Fix Before Opus)\\n- None.';
}
console.log(JSON.stringify({ conversation_id: 'stub-ac-1', duration_seconds: 0.1, num_turns: 1, response }));
`,
      { mode: 0o755 },
    );

    const runCritic = (extraArgs, stubMode) =>
      execFileSync(
        'node',
        [
          script,
          'critic',
          '--repo', repoDir,
          '--author-family', 'gemini',
          '--model', 'gemini-4-neon-high',
          '--global-ledger', globalLedger,
          '--no-compact',
          ...extraArgs,
        ],
        { encoding: 'utf8', env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}`, STUB_MODE: stubMode } },
      );

    const repoIndexPath = path.join(repoDir, '.cross-reviews', 'index.jsonl');
    const readRows = () => fs.readFileSync(repoIndexPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

    // Round 1 with --reference
    const r1Out = runCritic(['--reference', refAnchor], 'r1');
    assert.doesNotMatch(r1Out, /UPSTREAM_PIVOT_REQUIRED/);
    const r1Row = readRows()[0];
    const r1Manifest = JSON.parse(fs.readFileSync(path.join(r1Row.run_dir, 'manifest.json'), 'utf8'));
    assert.deepEqual(r1Manifest.reference_paths, [refAnchor]);
    assert.equal(r1Manifest.delta_floor, 0.4);
    assert.equal(r1Manifest.upstream_pivot_required, false);
    assert.match(fs.readFileSync(r1Manifest.brief_md, 'utf8'), /style_anchor\.png/);

    // Round 2 omits --reference (inherited from Round 1) and improves only +0.2 on FIX_FIRST -> stall
    const r2Out = runCritic(['--parent', r1Row.review_id], 'r2_stall');
    assert.match(r2Out, /UPSTREAM_PIVOT_REQUIRED/);
    const r2Row = readRows()[1];
    const r2Manifest = JSON.parse(fs.readFileSync(path.join(r2Row.run_dir, 'manifest.json'), 'utf8'));
    assert.deepEqual(r2Manifest.reference_paths, [refAnchor]);
    assert.equal(r2Manifest.stall_detected, true);
    assert.equal(r2Manifest.upstream_pivot_required, true);
    assert.equal(r2Manifest.computed_delta, 0.2);
    assert.match(r2Manifest.pivot_reason, /Delta < \+0\.4 \(\+0\.2\)/);

    // Round 3 chains off stalled Round 2 -> injects UPSTREAM PIVOT REQUIRED directive in brief; +0.5 FIX_FIRST clears stall flag
    const r3Out = runCritic(['--parent', r2Row.review_id], 'r3_progress');
    assert.doesNotMatch(r3Out, /UPSTREAM_PIVOT_REQUIRED/);
    const r3Row = readRows()[2];
    const r3Manifest = JSON.parse(fs.readFileSync(path.join(r3Row.run_dir, 'manifest.json'), 'utf8'));
    assert.match(fs.readFileSync(r3Manifest.brief_md, 'utf8'), /UPSTREAM PIVOT REQUIRED/);
    assert.equal(r3Manifest.stall_detected, false);
    assert.equal(r3Manifest.upstream_pivot_required, false);

    // Round 4 READY_FOR_OPUS with +0.2 delta does NOT flag stall
    const r4Out = runCritic(['--parent', r3Row.review_id], 'r4_ready');
    assert.doesNotMatch(r4Out, /UPSTREAM_PIVOT_REQUIRED/);
    const r4Row = readRows()[3];
    const r4Manifest = JSON.parse(fs.readFileSync(path.join(r4Row.run_dir, 'manifest.json'), 'utf8'));
    assert.equal(r4Manifest.verdict, 'READY_FOR_OPUS');
    assert.equal(r4Manifest.upstream_pivot_required, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('programmatic >= 9.0/10 critic floor gate downgrades sub-9.0 READY_FOR_OPUS on overall, target_bar, or any dimension across critic and blind --same-family', () => {
  assert.equal(MIN_READY_FOR_OPUS_SCORE, 9.0);

  // Unit checks: overall_score < 9.0, target_bar < 9.0, and per-dimension < 9.0 (array & map forms)
  const lowOverall = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 8.8, target_bar: 9.0, dimensions: [{ name: 'Craft', score: 9.1 }] },
  });
  assert.equal(lowOverall.verdict, 'FIX_FIRST');
  assert.equal(lowOverall.bar_floor_enforced, true);
  assert.match(lowOverall.bar_floor_reason, /overall_score 8\.8\/10 < 9\.0\/10/);

  const lowTargetBar = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 9.1, target_bar: 8.5, dimensions: [{ name: 'Craft', score: 9.1 }] },
  });
  assert.equal(lowTargetBar.verdict, 'FIX_FIRST');
  assert.equal(lowTargetBar.bar_floor_enforced, true);
  assert.match(lowTargetBar.bar_floor_reason, /target_bar 8\.5\/10 < 9\.0\/10/);

  const tableWithWeakDim = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)

| Dimension | R1 | R2 | Delta |
| --- | --- | --- | --- |
| Visual Craft | 8.2/10 | 9.3/10 | +1.1 |
| Lighting & Readability | 7.9/10 | 8.7/10 | +0.8 |
| **Overall** | 8.1/10 | 9.0/10 | +0.9 |`);
  assert.equal(tableWithWeakDim.overall_score, 9.0);
  assert.equal(tableWithWeakDim.dimensions.length, 2);
  assert.deepEqual(tableWithWeakDim.dimensions[1], {
    name: 'Lighting & Readability',
    score: 8.7,
    previous_score: 7.9,
  });
  const lowDim = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: tableWithWeakDim,
  });
  assert.equal(lowDim.verdict, 'FIX_FIRST');
  assert.equal(lowDim.bar_floor_enforced, true);
  assert.match(lowDim.bar_floor_reason, /dimension "Lighting & Readability" 8\.7\/10 < 9\.0\/10/);

  const mapWeakDim = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 9.2, target_bar: 9.0, dimensions: { Gameplay: 9.4, Audio: 8.9 } },
  });
  assert.equal(mapWeakDim.verdict, 'FIX_FIRST');
  assert.equal(mapWeakDim.bar_floor_enforced, true);
  assert.match(mapWeakDim.bar_floor_reason, /dimension "Audio" 8\.9\/10 < 9\.0\/10/);

  const passing90 = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: {
      overall_score: 9.0,
      target_bar: 9.0,
      dimensions: [
        { name: 'Craft', score: 9.0 },
        { name: 'Gameplay', score: 9.3 },
      ],
    },
  });
  assert.equal(passing90.verdict, 'READY_FOR_OPUS');
  assert.equal(passing90.bar_floor_enforced, false);
  assert.equal(passing90.bar_floor_reason, null);

  // buildBrutalCriticPrompt mandates target >= 9.0/10 minimum (never < 9.0/10)
  const selfPrompt = buildBrutalCriticPrompt({
    repoRoot: '/tmp/r',
    criticFamily: 'gemini',
    criticModel: 'gemini-4-neon-high',
    evidenceDir: '/tmp/r/.cross-reviews/runs/x/evidence',
  });
  assert.match(selfPrompt, /target >= 9\.0\/10/);
  assert.match(selfPrompt, /never `< 9\.0\/10`/);

  // E2E CLI: stub agy emits READY_FOR_OPUS with 8.8/10 -> downgraded to FIX_FIRST on both critic and blind --same-family
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-floor-gate-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const binDir = path.join(tmp, 'bin');
    const globalLedger = path.join(tmp, 'global.jsonl');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    execFileSync('git', ['init', '-q', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const a = 1;\n');
    const frame = path.join(tmp, 'frame.png');
    fs.writeFileSync(frame, 'PNG');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'init']);

    const stubAgy = path.join(binDir, 'agy');
    fs.writeFileSync(
      stubAgy,
      `#!/usr/bin/env node
const response = 'VERDICT: READY_FOR_OPUS\\n\\n## Checked\\n- Inspected live run (passed exit 0).\\n\\n## Live Product Verification\\n- Inspected frame_01.png via read_file.\\n\\n## Literal What-I-See Inventory\\n- Good scene.\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 8.5/10\`)\\n- **Craft:** 8.8/10\\n- **Overall:** 8.8/10 | **Distance to Ready:** Ready\\n\\n## P0 (Fix Before Opus)\\n- None.\\n\\n## Blocking Findings\\n### Immediate WTF & Immersion Breakers\\n- None.';
console.log(JSON.stringify({ conversation_id: 'stub-fg-1', duration_seconds: 0.1, num_turns: 1, response }));
`,
      { mode: 0o755 },
    );
    const stubEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` };

    const criticOut = execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(
      criticOut,
      /\[cross-review\] Floor gate: READY_FOR_OPUS downgraded to FIX_FIRST \(.*minimum >= 9\.0\/10 required before cross-model review\)/,
    );
    assert.match(criticOut, /Verdict:\s+FIX_FIRST/);
    const rows = fs
      .readFileSync(path.join(repoDir, '.cross-reviews', 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const criticManifest = JSON.parse(fs.readFileSync(path.join(rows[0].run_dir, 'manifest.json'), 'utf8'));
    assert.equal(criticManifest.verdict, 'FIX_FIRST');
    assert.equal(criticManifest.bar_floor_enforced, true);
    assert.match(criticManifest.bar_floor_reason, /overall_score 8\.8\/10 < 9\.0\/10/);
    assert.match(criticManifest.bar_floor_reason, /target_bar 8\.5\/10 < 9\.0\/10/);
    assert.match(criticManifest.bar_floor_reason, /dimension "Craft" 8\.8\/10 < 9\.0\/10/);

    const blindOut = execFileSync(
      'node',
      [
        script,
        'blind',
        '--same-family',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--premise', 'Arcade racer',
        '--images', frame,
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(
      blindOut,
      /\[cross-review\] Floor gate: READY_FOR_OPUS downgraded to FIX_FIRST \(.*minimum >= 9\.0\/10 required before cross-model review\)/,
    );
    const rowsAfterBlind = fs
      .readFileSync(path.join(repoDir, '.cross-reviews', 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(rowsAfterBlind[1].verdict, 'FIX_FIRST');
    assert.equal(rowsAfterBlind[1].bar_floor_enforced, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveDurableReviewsRoot isolates concurrent linked worktrees under <gitCommonDir>/cross-reviews/worktrees/<wtKey>, survives git worktree remove, guards read-only info/exclude, and dual-reads legacy local .cross-reviews', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-durable-wt-'));
  const excludePathsToRestore = [];
  try {
    const primary = path.join(tmp, 'primary');
    const binDir = path.join(tmp, 'bin');
    const globalLedger = path.join(tmp, 'global.jsonl');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', primary]);
    execFileSync('git', ['-C', primary, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', primary, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(primary, 'app.js'), 'export const v = 1;\n');
    execFileSync('git', ['-C', primary, 'add', '.']);
    execFileSync('git', ['-C', primary, 'commit', '-qm', 'init']);

    // Primary checkout keeps <primary>/.cross-reviews unchanged
    const primaryStorage = resolveDurableReviewsRoot(primary);
    assert.equal(primaryStorage.isLinkedWorktree, false);
    assert.equal(primaryStorage.reviewsRoot, fs.realpathSync(primary) + '/.cross-reviews');

    // Non-git dir keeps <dir>/.cross-reviews unchanged
    const nonGit = path.join(tmp, 'plain-dir');
    fs.mkdirSync(nonGit, { recursive: true });
    const nonGitStorage = resolveDurableReviewsRoot(nonGit);
    assert.equal(nonGitStorage.isLinkedWorktree, false);
    assert.equal(nonGitStorage.reviewsRoot, path.join(nonGit, '.cross-reviews'));

    // Linked worktrees wt1 & wtB: store runs in isolated <gitCommonDir>/cross-reviews/worktrees/<wtKey>
    const wt1 = path.join(primary, '.worktrees', 'wt-alpha');
    const wtB = path.join(primary, '.worktrees', 'wt-beta');
    execFileSync('git', ['-C', primary, 'worktree', 'add', '-q', '-b', 'feat/alpha', wt1]);
    execFileSync('git', ['-C', primary, 'worktree', 'add', '-q', '-b', 'feat/beta', wtB]);
    const stubAgy = path.join(binDir, 'agy');
    fs.writeFileSync(
      stubAgy,
      `#!/usr/bin/env node
const mode = process.env.WT_MODE || 'ready';
const response = mode === 'fix'
  ? 'VERDICT: FIX_FIRST\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)\\n- **Craft:** 7.5/10\\n- **Overall:** 7.5/10 | **Distance to Ready:** Moderate\\n\\n## P0 (Fix Before Opus)\\n- Fix beta issue.'
  : 'VERDICT: READY_FOR_OPUS\\n\\n## Checked\\n- Ran node --test (passed exit 0).\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)\\n- **Craft:** 9.3/10\\n- **Overall:** 9.3/10 | **Distance to Ready:** Ready\\n\\n## P0 (Fix Before Opus)\\n- None.';
console.log(JSON.stringify({ conversation_id: 'stub-wt-1', duration_seconds: 0.1, num_turns: 1, response }));
`,
      { mode: 0o755 },
    );
    const stubEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` };

    execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', wt1,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', wtB,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: { ...stubEnv, WT_MODE: 'fix' } },
    );

    const symStat1 = fs.lstatSync(path.join(wt1, '.cross-reviews'));
    const symStatB = fs.lstatSync(path.join(wtB, '.cross-reviews'));
    assert.equal(symStat1.isSymbolicLink(), true);
    assert.equal(symStatB.isSymbolicLink(), true);

    const wt1Key = computeWorktreeReviewsKey(wt1);
    const wtBKey = computeWorktreeReviewsKey(wtB);
    assert.notEqual(wt1Key, wtBKey);
    const wt1DurableDir = path.join(fs.realpathSync(primary), '.git', 'cross-reviews', 'worktrees', wt1Key);
    const wtBDurableDir = path.join(fs.realpathSync(primary), '.git', 'cross-reviews', 'worktrees', wtBKey);
    assert.equal(fs.realpathSync(path.join(wt1, '.cross-reviews')), wt1DurableDir);
    assert.equal(fs.realpathSync(path.join(wtB, '.cross-reviews')), wtBDurableDir);
    const excludeText = fs.readFileSync(path.join(primary, '.git', 'info', 'exclude'), 'utf8');
    assert.ok(excludeText.split(/\r?\n/).map((l) => l.trim()).includes('.cross-reviews'));
    assert.equal(execFileSync('git', ['-C', wt1, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
    assert.equal(execFileSync('git', ['-C', wtB, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');

    const wt1Rows = fs
      .readFileSync(path.join(wt1DurableDir, 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const wtBRows = fs
      .readFileSync(path.join(wtBDurableDir, 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(wt1Rows.length, 1);
    assert.equal(wtBRows.length, 1);
    assert.notEqual(wt1Rows[0].review_id, wtBRows[0].review_id);
    const durableReviewId = wt1Rows[0].review_id;
    const wtBReviewId = wtBRows[0].review_id;
    const durableReviewMd = wt1Rows[0].review_md;
    assert.ok(durableReviewMd.startsWith(wt1DurableDir));

    // Per-worktree history isolation vs --all-worktrees / primary checkout aggregation
    const histWt1Only = execFileSync('node', [script, 'history', '--repo', wt1], { encoding: 'utf8' });
    assert.match(histWt1Only, new RegExp(durableReviewId));
    assert.doesNotMatch(histWt1Only, new RegExp(wtBReviewId));

    const histAllFromWt1 = execFileSync('node', [script, 'history', '--repo', wt1, '--all-worktrees'], {
      encoding: 'utf8',
    });
    assert.match(histAllFromWt1, new RegExp(durableReviewId));
    assert.match(histAllFromWt1, new RegExp(wtBReviewId));

    // Cross-worktree `show <id>` and `--parent <id>` resolve across <gitCommonDir>/cross-reviews/worktrees/*
    const showWt1FromWtB = execFileSync('node', [script, 'show', durableReviewId, '--repo', wtB], {
      encoding: 'utf8',
    });
    assert.match(showWt1FromWtB, /VERDICT: READY_FOR_OPUS/);

    // Remove wt1 WITHOUT --force -> succeeds cleanly AND review.md / manifest.json survive!
    execFileSync('git', ['-C', primary, 'worktree', 'remove', wt1]);
    assert.equal(fs.existsSync(wt1), false);
    assert.equal(fs.existsSync(durableReviewMd), true);
    assert.equal(fs.existsSync(path.join(wt1Rows[0].run_dir, 'manifest.json')), true);

    const showFromPrimary = execFileSync('node', [script, 'show', durableReviewId, '--repo', primary], {
      encoding: 'utf8',
    });
    assert.match(showFromPrimary, /VERDICT: READY_FOR_OPUS/);

    const histFromPrimary = execFileSync('node', [script, 'history', '--repo', primary], { encoding: 'utf8' });
    assert.match(histFromPrimary, new RegExp(durableReviewId));
    assert.match(histFromPrimary, new RegExp(wtBReviewId));

    // Linked worktree can chain `--parent <removed_wt1_review_id>` even with an empty global ledger!
    const parentDryFromWtB = JSON.parse(
      execFileSync(
        'node',
        [
          script,
          'critic',
          '--repo', wtB,
          '--author-family', 'gemini',
          '--model', 'gemini-4-neon-high',
          '--parent', durableReviewId,
          '--global-ledger', path.join(tmp, 'empty-global.jsonl'),
          '--dry-run',
        ],
        { encoding: 'utf8', env: stubEnv },
      ),
    );
    assert.equal(parentDryFromWtB.manifest.round, 2);
    assert.equal(parentDryFromWtB.manifest.root_review_id, durableReviewId);

    // Linked worktree WITH pre-existing real .cross-reviews directory: dual-reads parent & history, writes new runs to <gitCommonDir>/cross-reviews/worktrees/<wtKey>
    const wt2 = path.join(primary, '.worktrees', 'wt-legacy');
    execFileSync('git', ['-C', primary, 'worktree', 'add', '-q', '-b', 'feat/legacy', wt2]);
    const wt2DurableDir = path.join(
      fs.realpathSync(primary),
      '.git',
      'cross-reviews',
      'worktrees',
      computeWorktreeReviewsKey(wt2),
    );
    const legacyId = '20261229T010000Z-r1-abc1234-legacy01';
    const legacyRunDir = path.join(wt2, '.cross-reviews', 'runs', legacyId);
    fs.mkdirSync(legacyRunDir, { recursive: true });
    const legacyReviewPath = path.join(legacyRunDir, 'review.md');
    fs.writeFileSync(
      legacyReviewPath,
      'VERDICT: FIX_FIRST\n\n## Checked\n- ok\n\n## Quality Rubric & Distance-to-Bar\n- **Rubric:** `self-defined` (target `>= 9.0/10`)\n- **Overall:** 8.2/10\n\n## P0 (Fix Before Opus)\n- Fix legacy item.\n',
    );
    fs.writeFileSync(
      path.join(legacyRunDir, 'manifest.json'),
      JSON.stringify({ review_id: legacyId, root_review_id: legacyId, round: 1, tier: 'critic', review_md: legacyReviewPath }),
    );
    fs.writeFileSync(
      path.join(wt2, '.cross-reviews', 'index.jsonl'),
      JSON.stringify({
        review_id: legacyId,
        root_review_id: legacyId,
        round: 1,
        created_at: '2026-12-29T01:00:00Z',
        tier: 'critic',
        author_family: 'gemini',
        verifier_model: 'gemini-4-neon-high',
        verdict: 'FIX_FIRST',
        run_dir: legacyRunDir,
        review_md: legacyReviewPath,
      }) + '\n',
    );

    const r2FromLegacy = execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', wt2,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--parent', legacyId,
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.match(r2FromLegacy, new RegExp(`parent: ${legacyId}, round 2`));
    assert.equal(fs.lstatSync(path.join(wt2, '.cross-reviews')).isDirectory(), true);
    assert.equal(fs.lstatSync(path.join(wt2, '.cross-reviews')).isSymbolicLink(), false);

    const wt2DurableRows = fs
      .readFileSync(path.join(wt2DurableDir, 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(wt2DurableRows.length, 1);
    assert.equal(wt2DurableRows[0].parent_review_id, legacyId);
    assert.ok(wt2DurableRows[0].run_dir.startsWith(wt2DurableDir));

    const mergedHistory = execFileSync('node', [script, 'history', '--repo', wt2], { encoding: 'utf8' });
    assert.match(mergedHistory, new RegExp(legacyId));
    assert.match(mergedHistory, new RegExp(wt2DurableRows[0].review_id));
    assert.doesNotMatch(mergedHistory, new RegExp(wtBReviewId));

    // Probe 2C: Read-only `.git/info/exclude` (without `.cross-reviews` entry) MUST NOT create an unignored symlink
    const primaryRo = path.join(tmp, 'primary-ro');
    fs.mkdirSync(primaryRo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', primaryRo]);
    execFileSync('git', ['-C', primaryRo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', primaryRo, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(primaryRo, 'index.js'), 'export const ro = 1;\n');
    execFileSync('git', ['-C', primaryRo, 'add', '.']);
    execFileSync('git', ['-C', primaryRo, 'commit', '-qm', 'init']);
    const wtRo = path.join(tmp, 'wt-readonly-exclude');
    execFileSync('git', ['-C', primaryRo, 'worktree', 'add', '-q', '-b', 'feat/ro', wtRo]);
    const roExcludePath = path.join(primaryRo, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(roExcludePath), { recursive: true });
    fs.writeFileSync(roExcludePath, '# locked exclude\n', 'utf8');
    fs.chmodSync(roExcludePath, 0o444);
    excludePathsToRestore.push(roExcludePath);

    assert.equal(ensureGitExclude(wtRo), false);
    execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', wtRo,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );
    assert.equal(fs.existsSync(path.join(wtRo, '.cross-reviews')), false, 'must not create unignored symlink');
    assert.equal(
      execFileSync('git', ['-C', wtRo, 'status', '--porcelain'], { encoding: 'utf8' }).trim(),
      '',
      'git status --porcelain must stay 100% clean on read-only info/exclude',
    );
    const wtRoDurableDir = path.join(
      fs.realpathSync(primaryRo),
      '.git',
      'cross-reviews',
      'worktrees',
      computeWorktreeReviewsKey(wtRo),
    );
    assert.equal(fs.existsSync(path.join(wtRoDurableDir, 'index.jsonl')), true);
    const roHist = execFileSync('node', [script, 'history', '--repo', wtRo], { encoding: 'utf8' });
    assert.match(roHist, /READY_FOR_OPUS/);
  } finally {
    for (const p of excludePathsToRestore) {
      try {
        fs.chmodSync(p, 0o644);
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('run supports --preverified-media fast-path and enforces Pass-1 time-budget discipline on ui/api/cli tiers', () => {
  const parsed = parseCliArgs([
    'run',
    '--author-family', 'gemini',
    '--prompt', 'Verify UI',
    '--preverified-media', '/tmp/a.png,/tmp/b.mp4',
    '--preverified-media', '/tmp/c.png',
  ]);
  assert.deepEqual(parsed.opts.preverifiedMedia, ['/tmp/a.png', '/tmp/b.mp4', '/tmp/c.png']);

  for (const tier of ['ui', 'api', 'cli']) {
    const prompt = buildVerifierPrompt({
      repoRoot: '/tmp/app',
      authorFamily: 'gemini',
      verifierFamily: 'claude',
      verifierModel: 'claude-opus-5-5-high',
      tier,
      userPrompt: 'Ship new dashboard',
      launchInfo: 'npm start',
      testCmd: 'npm test',
      invariantFiles: [],
      evidenceDir: '/tmp/app/.cross-reviews/runs/r1/evidence',
      diffStat: ' src/ui.tsx | 10 +++++-----',
      statusPorcelain: ' M src/ui.tsx',
      astGraphCli: '',
      images: [],
      preverifiedMedia: ['/tmp/pre_shot.png', '/tmp/pre_walkthrough.mp4'],
      parentReview: null,
    });
    assert.match(prompt, /<= 150 s/);
    assert.match(prompt, /<= 12` screenshots/);
    assert.match(prompt, /Single-SHA Pre-Verified Product Captures/);
    assert.match(prompt, /\/tmp\/pre_shot\.png/);
    assert.match(prompt, /\/tmp\/pre_walkthrough\.mp4/);
    assert.match(prompt, /<= 45 s/);
  }

  // CLI dry-run validates --preverified-media existence and records resolved paths in manifest
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-preverified-'));
  try {
    execFileSync('git', ['init', '-q', tmp]);
    const shot = path.join(tmp, 'verified_sha.png');
    fs.writeFileSync(shot, 'PNG');

    assert.throws(
      () =>
        execFileSync(
          'node',
          [
            script,
            'run',
            '--repo', tmp,
            '--author-family', 'gemini',
            '--model', 'claude-opus-5-5-high',
            '--tier', 'ui',
            '--prompt', 'Verify app',
            '--preverified-media', path.join(tmp, 'missing.png'),
            '--dry-run',
          ],
          { encoding: 'utf8', stdio: 'pipe' },
        ),
      (err) => err.status === 2 && /preverified media file not found/.test(String(err.stderr)),
    );

    const dryJson = JSON.parse(
      execFileSync(
        'node',
        [
          script,
          'run',
          '--repo', tmp,
          '--author-family', 'gemini',
          '--model', 'claude-opus-5-5-high',
          '--tier', 'ui',
          '--prompt', 'Verify app',
          '--preverified-media', shot,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      ),
    );
    assert.deepEqual(dryJson.manifest.preverified_media, [shot]);
    assert.match(fs.readFileSync(dryJson.manifest.brief_md, 'utf8'), /verified_sha\.png/);

    // P1 regression: `--tier auto` + `--preverified-media` on a small non-UI code diff selects `ui` (not `quick`)
    fs.writeFileSync(path.join(tmp, 'engine.js'), 'export const speed = 10;\n');
    execFileSync('git', ['-C', tmp, 'add', 'engine.js']);
    execFileSync('git', ['-C', tmp, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-qm', 'init']);
    fs.writeFileSync(path.join(tmp, 'engine.js'), 'export const speed = 12;\n');
    const autoPreverifiedDry = JSON.parse(
      execFileSync(
        'node',
        [
          script,
          'run',
          '--repo', tmp,
          '--author-family', 'gemini',
          '--model', 'claude-opus-5-5-high',
          '--tier', 'auto',
          '--prompt', 'Verify frame pacing',
          '--preverified-media', shot,
          '--dry-run',
        ],
        { encoding: 'utf8' },
      ),
    );
    assert.equal(autoPreverifiedDry.manifest.tier, 'ui');
    assert.match(fs.readFileSync(autoPreverifiedDry.manifest.brief_md, 'utf8'), /Single-SHA Pre-Verified Product Captures/);

    // Strict subcommand flag validation: reject --preverified-media on critic/blind and --reference/--delta-floor on run/blind
    for (const badArgs of [
      ['critic', '--preverified-media', shot],
      ['blind', '--preverified-media', shot],
      ['run', '--reference', shot],
      ['run', '--delta-floor', '0.5'],
      ['blind', '--reference', shot],
      ['blind', '--delta-floor', '0.5'],
    ]) {
      assert.throws(() => parseCliArgs(badArgs));
      assert.throws(
        () => execFileSync('node', [script, ...badArgs], { encoding: 'utf8', stdio: 'pipe' }),
        (err) => err.status === 2,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Probes 1A-1E, 2B, P0 section guard, review.md/history downgrade parity, and per-repo_root pruneCrossReviews retention', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'cross-review.mjs');

  // Probe 1A: Fail closed when rubricSummary is null (critic omitted Quality Rubric section)
  const probe1A = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: null,
  });
  assert.equal(probe1A.verdict, 'FIX_FIRST');
  assert.equal(probe1A.bar_floor_enforced, true);
  assert.match(probe1A.bar_floor_reason, /missing parsed numeric rubric\/overall score/);

  // Probe 1B: Fail closed when overall_score is null/unparsed (e.g. `Overall: nine` or missing `/10`)
  const parsedNoSlashTen = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
- **Overall:** 9 (almost there)
`);
  assert.equal(parsedNoSlashTen.overall_score, null);
  const probe1B = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: parsedNoSlashTen,
  });
  assert.equal(probe1B.verdict, 'FIX_FIRST');
  assert.equal(probe1B.bar_floor_enforced, true);
  assert.match(probe1B.bar_floor_reason, /missing parsed numeric rubric\/overall score/);

  // Probe 1C: Parenthetical scores before colon & em-dash/hyphen separators parse dimensions accurately
  const parsed1C = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)
- **Visual Craft (8.4/10):** weak silhouettes
- **Character Readability** (8.2/10 -> 9.1/10): crisp
- **Gameplay — 8.6/10:** sluggish
- **Audio - 9.2/10:** punchy
- **\`>= 9.0/10\` Critic Floor Enforcement:** \`9.3/10\` — solid
- **Overall:** 9.0/10
`);
  assert.equal(parsed1C.overall_score, 9.0);
  assert.equal(parsed1C.dimensions.length, 5);
  assert.deepEqual(parsed1C.dimensions[0], { name: 'Visual Craft', score: 8.4, previous_score: null });
  assert.deepEqual(parsed1C.dimensions[1], { name: 'Character Readability', score: 9.1, previous_score: 8.2 });
  assert.deepEqual(parsed1C.dimensions[2], { name: 'Gameplay', score: 8.6, previous_score: null });
  assert.deepEqual(parsed1C.dimensions[3], { name: 'Audio', score: 9.2, previous_score: null });
  assert.deepEqual(parsed1C.dimensions[4], {
    name: '>= 9.0/10 Critic Floor Enforcement',
    score: 9.3,
    previous_score: null,
  });
  const probe1C = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: parsed1C,
  });
  assert.equal(probe1C.verdict, 'FIX_FIRST');
  assert.equal(probe1C.bar_floor_enforced, true);
  assert.match(probe1C.bar_floor_reason, /dimension "Visual Craft" 8\.4\/10 < 9\.0\/10/);
  assert.match(probe1C.bar_floor_reason, /dimension "Gameplay" 8\.6\/10 < 9\.0\/10/);

  // Probe 1D: Stage 3 ship gate `target_bar: 9.5` fails closed on `overall_score: 9.2` OR any dimension < 9.5, while passing `9.5` with all dims >= 9.5
  const probe1DFail = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: {
      overall_score: 9.2,
      target_bar: 9.5,
      dimensions: [
        { name: 'Visuals', score: 9.6 },
        { name: 'Gameplay', score: 9.5 },
      ],
    },
  });
  assert.equal(probe1DFail.verdict, 'FIX_FIRST');
  assert.equal(probe1DFail.bar_floor_enforced, true);
  assert.match(probe1DFail.bar_floor_reason, /overall_score 9\.2\/10 < 9\.5\/10 \(target_bar\)/);

  const probe1DPass = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: {
      overall_score: 9.5,
      target_bar: 9.5,
      dimensions: [
        { name: 'Visuals', score: 9.7 },
        { name: 'Audio', score: 9.5 },
      ],
    },
    reviewText: 'VERDICT: READY_FOR_OPUS\n\n## P0 (Fix Before Opus)\n- None.\n',
  });
  assert.equal(probe1DPass.verdict, 'READY_FOR_OPUS');
  assert.equal(probe1DPass.bar_floor_enforced, false);

  // PROBE_D.d1_dim91_on_bar95: `overall_score: 9.5` on `target_bar: 9.5` MUST reject a `9.1` dimension
  const probeD1Array = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: {
      overall_score: 9.5,
      target_bar: 9.5,
      dimensions: [
        { name: 'Visuals', score: 9.9 },
        { name: 'Physics', score: 9.1 },
      ],
    },
    reviewText: 'VERDICT: READY_FOR_OPUS\n\n## P0\n- None.\n',
  });
  assert.equal(probeD1Array.verdict, 'FIX_FIRST');
  assert.equal(probeD1Array.bar_floor_enforced, true);
  assert.match(probeD1Array.bar_floor_reason, /dimension "Physics" 9\.1\/10 < 9\.5\/10 \(target_bar\)/);

  const probeD1Map = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: {
      overall_score: 9.5,
      target_bar: 9.5,
      dimensions: { Visuals: 9.9, Physics: 9.1 },
    },
  });
  assert.equal(probeD1Map.verdict, 'FIX_FIRST');
  assert.equal(probeD1Map.bar_floor_enforced, true);
  assert.match(probeD1Map.bar_floor_reason, /dimension "Physics" 9\.1\/10 < 9\.5\/10 \(target_bar\)/);

  // PROBE_D.d2_tableTarget_bulletOverall: dimension table `Target` column populates `target_bar` even when `Overall` is a bullet outside the table
  const parsedD2 = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar

| Dimension | Score | Target | Notes |
| --- | --- | --- | --- |
| Visual Craft | 9.6/10 | 9.5/10 | Crisp |
| Physics | 9.5/10 | 9.5/10 | Tight |

- **Overall:** 9.3/10
`);
  assert.equal(parsedD2.target_bar, 9.5);
  assert.equal(parsedD2.overall_score, 9.3);
  const probeD2 = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: parsedD2,
  });
  assert.equal(probeD2.verdict, 'FIX_FIRST');
  assert.equal(probeD2.bar_floor_enforced, true);
  assert.match(probeD2.bar_floor_reason, /overall_score 9\.3\/10 < 9\.5\/10 \(target_bar\)/);

  const parsedD2Bare = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Overall:** 9.5/10

| Dimension | Score | Target |
| --- | --- | --- |
| Visual Craft | 9.8 | 9.5 |
| Physics | 9.2 | 9.5 |
`);
  assert.equal(parsedD2Bare.target_bar, 9.5);
  assert.equal(parsedD2Bare.overall_score, 9.5);
  const probeD2Bare = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: parsedD2Bare,
  });
  assert.equal(probeD2Bare.verdict, 'FIX_FIRST');
  assert.match(probeD2Bare.bar_floor_reason, /dimension "Physics" 9\.2\/10 < 9\.5\/10 \(target_bar\)/);

  // PROBE_D.d3_headingTarget95: `target_bar` specified directly in the `## Quality Rubric ...` heading line
  for (const rubricHeading of [
    '## Quality Rubric & Distance-to-Bar (target >= 9.5/10)',
    '## Quality Bar Ratings (Target Bar: 9.5/10)',
    '## Quality Rubric (>= 9.5/10)',
  ]) {
    const parsedD3 = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

${rubricHeading}
- **Visual Craft:** 9.6/10
- **Overall:** 9.3/10
`);
    assert.equal(parsedD3.target_bar, 9.5, `failed target_bar extraction for heading: ${rubricHeading}`);
    assert.equal(parsedD3.overall_score, 9.3);
    const probeD3 = enforceMinimumCriticBar({
      verdict: 'READY_FOR_OPUS',
      rubricSummary: parsedD3,
    });
    assert.equal(probeD3.verdict, 'FIX_FIRST');
    assert.match(probeD3.bar_floor_reason, /overall_score 9\.3\/10 < 9\.5\/10 \(target_bar\)/);
  }

  // Probe 1E: Markdown tables with `Grade`, `Value`, `Result`, `Pass N` headers & bare [0..10] numbers
  for (const colHdr of ['Grade', 'Value', 'Result', 'Score', 'Now', 'Rating', 'Pass 2']) {
    const parsedTbl = parseRubricSummaryFromMarkdown(`VERDICT: READY_FOR_OPUS

## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)

| Dimension | ${colHdr} | Notes |
| --- | --- | --- |
| Visual Craft | 9.3 | Great |
| Gameplay | 8.5 | Floaty |
| **Overall** | 9.0 | Near bar |
`);
    assert.equal(parsedTbl.overall_score, 9.0, `failed overall for header ${colHdr}`);
    assert.equal(parsedTbl.dimensions.length, 2, `failed dimensions for header ${colHdr}`);
    assert.equal(parsedTbl.dimensions[1].score, 8.5);
    const gated = enforceMinimumCriticBar({ verdict: 'READY_FOR_OPUS', rubricSummary: parsedTbl });
    assert.equal(gated.verdict, 'FIX_FIRST');
    assert.match(gated.bar_floor_reason, /dimension "Gameplay" 8\.5\/10 < 9\.0\/10/);
  }

  // Non-`None.` `## P0` section guard
  const p0Violation = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 9.4, target_bar: 9.0, dimensions: [{ name: 'Craft', score: 9.4 }] },
    reviewText:
      'VERDICT: READY_FOR_OPUS\n\n## P0 (Fix Before Opus)\n- [SPINE/GENERATOR] Missing bridge collision.\n',
  });
  assert.equal(p0Violation.verdict, 'FIX_FIRST');
  assert.equal(p0Violation.bar_floor_enforced, true);
  assert.match(p0Violation.bar_floor_reason, /non-empty ## P0 section/);

  const sneakyNoneOfViolation = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 9.4, target_bar: 9.0, dimensions: [{ name: 'Craft', score: 9.4 }] },
    reviewText:
      'VERDICT: READY_FOR_OPUS\n\n## P0 (Fix Before Opus)\n- None of the mobile HUD buttons respond.\n',
  });
  assert.equal(sneakyNoneOfViolation.verdict, 'FIX_FIRST');
  assert.equal(sneakyNoneOfViolation.bar_floor_enforced, true);

  for (const cleanP0Line of [
    '- None.',
    '- None',
    '- N/A',
    '- 0 P0s',
    '- No open P0 findings.',
    '- None — all resolved.',
    'None.',
    '\nNone.\n',
    '> _None — all Round 1 P0s verified fixed._',
    '---\nNone.\n```\n### P0-fake inside fenced block\n```',
  ]) {
    const cleanGate = enforceMinimumCriticBar({
      verdict: 'READY_FOR_OPUS',
      rubricSummary: { overall_score: 9.4, target_bar: 9.0, dimensions: [{ name: 'Craft', score: 9.4 }] },
      reviewText: `VERDICT: READY_FOR_OPUS\n\n## P0 (Fix Before Opus)\n${cleanP0Line}\n\n## P1\n### P1-1: Non-blocking polish\n`,
    });
    assert.equal(cleanGate.verdict, 'READY_FOR_OPUS', `unexpected failure on ${cleanP0Line}`);
  }

  // PROBE_D.d4_headingP0 & d4_plainP0: `### P0-1: ...` subheadings and plain-text paragraphs under `## P0` MUST block READY_FOR_OPUS
  const probeD4Heading = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 9.6, target_bar: 9.5, dimensions: [{ name: 'Craft', score: 9.6 }] },
    reviewText:
      'VERDICT: READY_FOR_OPUS\n\n## P0 (Fix Before Opus)\n\n### P0-1: Crash on null\n\n## P1\n- Minor note.\n',
  });
  assert.equal(probeD4Heading.verdict, 'FIX_FIRST');
  assert.equal(probeD4Heading.bar_floor_enforced, true);
  assert.match(probeD4Heading.bar_floor_reason, /non-empty ## P0 section contains 1 blocking finding/);

  const probeD4Plain = enforceMinimumCriticBar({
    verdict: 'READY_FOR_OPUS',
    rubricSummary: { overall_score: 9.6, target_bar: 9.5, dimensions: [{ name: 'Craft', score: 9.6 }] },
    reviewText:
      'VERDICT: READY_FOR_OPUS\n\n## P0\n\nClicking Export throws an unhandled TypeError when the list is empty.\n',
  });
  assert.equal(probeD4Plain.verdict, 'FIX_FIRST');
  assert.equal(probeD4Plain.bar_floor_enforced, true);
  assert.match(probeD4Plain.bar_floor_reason, /non-empty ## P0 section contains 1 blocking finding/);

  // Opus R1 note 1a: trailing reviewer signature footers inside `## P0` when `## P1` is omitted must NOT false-flag
  for (const sigFooter of [
    'Pre-Opus Brutal Critic: gemini (gemini-4-neon-high) [same-family pre-gate]',
    '`Pre-Opus Brutal Critic: gemini (gemini-4-neon-high) [same-family pre-gate]`',
    'Pre-Opus Blind Critic: gemini (gemini-4-neon-high) [same-family pre-gate]',
    'Blind Reviewer: claude (claude-opus-4-6)',
    'Cross-Family Verifier: claude (claude-opus-4-6)',
    'Author -> Verifier: gemini -> claude (claude-opus-4-6)',
  ]) {
    const mdNoP1 = `VERDICT: READY_FOR_OPUS\n\n## P0\nNone.\n\n${sigFooter}\n`;
    assert.deepEqual(extractConcreteP0Findings(mdNoP1), [], `unexpected P0 match for footer: ${sigFooter}`);
    const sigGate = enforceMinimumCriticBar({
      verdict: 'READY_FOR_OPUS',
      rubricSummary: { overall_score: 9.5, target_bar: 9.0, dimensions: [{ name: 'Craft', score: 9.5 }] },
      reviewText: mdNoP1,
    });
    assert.equal(sigGate.verdict, 'READY_FOR_OPUS', `unexpected downgrade for footer: ${sigFooter}`);
    assert.equal(sigGate.bar_floor_enforced, false);
  }

  // Opus R1 note 1b: non-template P0 findings (when no level-2 `## P0...` heading exists) via `### P0...` subheadings
  // or inline `- **[P0]** ...` / `- [P0] ...` / `- P0: ...` bullets under `## Findings` / `## Blocking Findings`
  for (const nonTemplateBlockingMd of [
    'VERDICT: READY_FOR_OPUS\n\n## Findings\n### P0 (Fix Before Opus)\n- Crash on empty project load.\n\n### P1\n- Minor spacing.\n',
    'VERDICT: READY_FOR_OPUS\n\n## Blocking Findings\n### P0-1: HUD overlaps minimap at 4:3\nBoost meter clips into minimap in `frame_02.png`.\n\n### P1-1: Skybox seam\n',
    'VERDICT: READY_FOR_OPUS\n\n## Findings\n### [P0] Missing bridge collision mesh\n',
    'VERDICT: READY_FOR_OPUS\n\n## Findings\n- **[P0]** Unhandled rejection when saving empty workspace.\n- [P1] Button hover polish.\n',
    'VERDICT: READY_FOR_OPUS\n\n## Blocking Findings\n### Immediate WTF & Immersion Breakers\n- [P0] Foreground tree blocks 60% of player car in `frame_01.png`.\n',
    'VERDICT: READY_FOR_OPUS\n\n## Findings\n### Technical & Security\n- P0: Path traversal in export route.\n',
  ]) {
    const extracted = extractConcreteP0Findings(nonTemplateBlockingMd);
    assert.equal(extracted.length, 1, `expected 1 non-template P0 finding for:\n${nonTemplateBlockingMd}`);
    const nonTemplateGate = enforceMinimumCriticBar({
      verdict: 'READY_FOR_OPUS',
      rubricSummary: { overall_score: 9.5, target_bar: 9.0, dimensions: [{ name: 'Craft', score: 9.5 }] },
      reviewText: nonTemplateBlockingMd,
    });
    assert.equal(nonTemplateGate.verdict, 'FIX_FIRST', `expected FIX_FIRST for:\n${nonTemplateBlockingMd}`);
    assert.equal(nonTemplateGate.bar_floor_enforced, true);
    assert.match(nonTemplateGate.bar_floor_reason, /non-empty ## P0 section contains 1 blocking finding/);
  }

  for (const nonTemplateCleanMd of [
    'VERDICT: READY_FOR_OPUS\n\n## Findings\n### P0\nNone.\n\nPre-Opus Brutal Critic: gemini (gemini-4-neon-high) [same-family pre-gate]\n',
    'VERDICT: READY_FOR_OPUS\n\n## Blocking Findings\n### Immediate WTF & Immersion Breakers\n- **[P0]** None.\n- [P1] Not a P0: minor spacing.\n',
  ]) {
    assert.deepEqual(extractConcreteP0Findings(nonTemplateCleanMd), []);
    const cleanNonTemplateGate = enforceMinimumCriticBar({
      verdict: 'READY_FOR_OPUS',
      rubricSummary: { overall_score: 9.5, target_bar: 9.0, dimensions: [{ name: 'Craft', score: 9.5 }] },
      reviewText: nonTemplateCleanMd,
    });
    assert.equal(cleanNonTemplateGate.verdict, 'READY_FOR_OPUS');
    assert.equal(cleanNonTemplateGate.bar_floor_enforced, false);
  }

  // applyFloorGateDowngradeToMarkdown unit check + PROBE_E_APPROVED_REWRITE
  const rewrittenMd = applyFloorGateDowngradeToMarkdown(
    'VERDICT: READY_FOR_OPUS\n\n## Checked\n- ok\n',
    'overall_score 8.8/10 < 9.0/10',
  );
  assert.match(rewrittenMd, /^VERDICT: FIX_FIRST\n> \[FLOOR GATE ENFORCED\] READY_FOR_OPUS downgraded to FIX_FIRST: overall_score 8\.8\/10 < 9\.0\/10/);
  assert.equal(parseVerdictFromMarkdown(rewrittenMd, { preOpus: true }), 'FIX_FIRST');

  for (const approvedHeader of [
    'VERDICT: APPROVED',
    'verdict: approved',
    '**VERDICT: APPROVED**',
    '**VERDICT:** `APPROVED`',
    '## VERDICT: APPROVED',
  ]) {
    const rewrittenApproved = applyFloorGateDowngradeToMarkdown(
      `${approvedHeader}\n\n## Checked\n- ok\n\n${approvedHeader}\n`,
      'overall_score 8.7/10 < 9.0/10',
    );
    assert.match(
      rewrittenApproved,
      /^VERDICT: FIX_FIRST\n> \[FLOOR GATE ENFORCED\] READY_FOR_OPUS downgraded to FIX_FIRST: overall_score 8\.7\/10 < 9\.0\/10/,
    );
    assert.doesNotMatch(rewrittenApproved, /VERDICT[*_`:\s]+APPROVED/i);
    assert.equal(parseVerdictFromMarkdown(rewrittenApproved, { preOpus: true }), 'FIX_FIRST');
  }

  // Probe 2B E2E: downgraded review.md + mirrored artifact review.md + show + history `[FLOOR_GATE: ...]` & `[UPSTREAM_PIVOT]`
  // + per-repo_root pruneCrossReviews retention bucketing
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-probe2b-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const binDir = path.join(tmp, 'bin');
    const artifactDir = path.join(tmp, 'artifacts-mirror');
    const globalLedger = path.join(tmp, 'global.jsonl');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    execFileSync('git', ['init', '-q', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(repoDir, 'a.js'), 'export const a = 1;\n');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'init']);

    const stubAgy = path.join(binDir, 'agy');
    fs.writeFileSync(
      stubAgy,
      `#!/usr/bin/env node
const mode = process.env.P2B_MODE || 'downgrade';
const response = mode === 'stall'
  ? 'VERDICT: FIX_FIRST\\n\\n## Checked\\n- ok\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.0/10\`)\\n- **Craft:** 8.9/10\\n- **Overall:** 8.9/10 (8.8 -> 8.9, +0.1)\\n\\n## P0 (Fix Before Opus)\\n- Still weak.'
  : mode === 'approved_subfloor'
    ? 'VERDICT: APPROVED\\n\\n## Checked\\n- ok\\n\\n## Quality Rubric & Distance-to-Bar (target >= 9.5/10)\\n- **Craft:** 9.1/10\\n- **Overall:** 9.5/10\\n\\n## P0\\n\\n### P0-1: Crash on null'
    : 'VERDICT: READY_FOR_OPUS\\n\\n## Checked\\n- ok\\n\\n## Quality Rubric & Distance-to-Bar\\n- **Rubric:** \`self-defined\` (target \`>= 9.5/10\`)\\n- **Visual Craft (8.8/10):** needs polish\\n- **Overall:** 9.2/10\\n\\n## P0 (Fix Before Opus)\\n- None.';
console.log(JSON.stringify({ conversation_id: 'stub-2b', duration_seconds: 0.1, num_turns: 1, response }));
`,
      { mode: 0o755 },
    );
    const stubEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH || ''}` };

    execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--artifact-dir', artifactDir,
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: stubEnv },
    );

    const rows = fs
      .readFileSync(path.join(repoDir, '.cross-reviews', 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].verdict, 'FIX_FIRST');
    assert.equal(rows[0].bar_floor_enforced, true);
    assert.match(rows[0].bar_floor_reason, /overall_score 9\.2\/10 < 9\.5\/10 \(target_bar\)/);
    assert.match(rows[0].bar_floor_reason, /dimension "Visual Craft" 8\.8\/10 < 9\.5\/10 \(target_bar\)/);

    const diskReviewMd = fs.readFileSync(rows[0].review_md, 'utf8');
    assert.match(diskReviewMd, /^VERDICT: FIX_FIRST\n> \[FLOOR GATE ENFORCED\] READY_FOR_OPUS downgraded to FIX_FIRST:/);
    assert.doesNotMatch(diskReviewMd, /^VERDICT: READY_FOR_OPUS/m);

    const mirroredReviewMd = fs.readFileSync(
      path.join(artifactDir, 'cross-reviews', rows[0].review_id, 'review.md'),
      'utf8',
    );
    assert.equal(mirroredReviewMd, diskReviewMd);

    const showOut = execFileSync('node', [script, 'show', rows[0].review_id, '--repo', repoDir], {
      encoding: 'utf8',
    });
    assert.match(showOut, /VERDICT: FIX_FIRST\n> \[FLOOR GATE ENFORCED\]/);
    assert.doesNotMatch(showOut, /^VERDICT: READY_FOR_OPUS/m);

    // Round 2 stall (+0.1 < +0.4) -> surfaces both `[FLOOR_GATE: ...]` (on R1) and `[UPSTREAM_PIVOT]` (on R2) in `history`
    execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--parent', rows[0].review_id,
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: { ...stubEnv, P2B_MODE: 'stall' } },
    );

    const histOut = execFileSync('node', [script, 'history', '--repo', repoDir], { encoding: 'utf8' });
    assert.match(histOut, /\[FLOOR_GATE: overall_score 9\.2\/10 < 9\.5\/10 \(target_bar\)/);
    assert.match(histOut, /\[UPSTREAM_PIVOT\]/);

    // PROBE_E_APPROVED_REWRITE + PROBE_D E2E: critic accidentally emits `VERDICT: APPROVED` with heading target 9.5,
    // 9.1 dimension, and `### P0-1: Crash on null` -> rewritten cleanly to `VERDICT: FIX_FIRST` on disk without stale `VERDICT: APPROVED`
    execFileSync(
      'node',
      [
        script,
        'critic',
        '--repo', repoDir,
        '--author-family', 'gemini',
        '--model', 'gemini-4-neon-high',
        '--global-ledger', globalLedger,
        '--no-compact',
      ],
      { encoding: 'utf8', env: { ...stubEnv, P2B_MODE: 'approved_subfloor' } },
    );
    const rowsAfterE = fs
      .readFileSync(path.join(repoDir, '.cross-reviews', 'index.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(rowsAfterE.length, 3);
    assert.equal(rowsAfterE[2].verdict, 'FIX_FIRST');
    assert.equal(rowsAfterE[2].bar_floor_enforced, true);
    assert.match(rowsAfterE[2].bar_floor_reason, /dimension "Craft" 9\.1\/10 < 9\.5\/10 \(target_bar\)/);
    assert.match(rowsAfterE[2].bar_floor_reason, /non-empty ## P0 section contains 1 blocking finding/);
    const diskApprovedRewrite = fs.readFileSync(rowsAfterE[2].review_md, 'utf8');
    assert.match(diskApprovedRewrite, /^VERDICT: FIX_FIRST\n> \[FLOOR GATE ENFORCED\]/);
    assert.doesNotMatch(diskApprovedRewrite, /VERDICT:\s*APPROVED/i);

    // Per-repo_root pruneCrossReviews retention bucketing: 3 older wtA runs + 4 newer wtB runs in one runs/ pool
    const poolRepo = path.join(tmp, 'pool-repo');
    const wtAPath = path.join(tmp, 'wt-A');
    const wtBPath = path.join(tmp, 'wt-B');
    fs.mkdirSync(wtAPath, { recursive: true });
    fs.mkdirSync(wtBPath, { recursive: true });
    const seedRun = (id, createdIso, ownerRoot) => {
      const rDir = path.join(poolRepo, '.cross-reviews', 'runs', id);
      fs.mkdirSync(path.join(rDir, 'evidence'), { recursive: true });
      fs.writeFileSync(path.join(rDir, 'evidence', 'shot.png'), Buffer.alloc(1024, 7));
      fs.writeFileSync(
        path.join(rDir, 'manifest.json'),
        JSON.stringify({ review_id: id, created_at: createdIso, repo_root: ownerRoot, dry_run: false }),
      );
    };
    seedRun('20261229T010000Z-r1-wta1', '2026-12-29T01:00:00Z', wtAPath);
    seedRun('20261229T020000Z-r2-wta2', '2026-12-29T02:00:00Z', wtAPath);
    seedRun('20261229T030000Z-r3-wta3', '2026-12-29T03:00:00Z', wtAPath);
    seedRun('20261229T040000Z-r1-wtb1', '2026-12-29T04:00:00Z', wtBPath);
    seedRun('20261229T050000Z-r2-wtb2', '2026-12-29T05:00:00Z', wtBPath);
    seedRun('20261229T060000Z-r3-wtb3', '2026-12-29T06:00:00Z', wtBPath);
    seedRun('20261229T070000Z-r4-wtb4', '2026-12-29T07:00:00Z', wtBPath);

    const pruneRes = pruneCrossReviews(poolRepo, { keepMediaRounds: 3 });
    assert.equal(pruneRes.prunedRuns, 1);
    assert.equal(pruneRes.details[0].review_id, '20261229T040000Z-r1-wtb1');
    for (const keptId of [
      '20261229T010000Z-r1-wta1',
      '20261229T020000Z-r2-wta2',
      '20261229T030000Z-r3-wta3',
      '20261229T050000Z-r2-wtb2',
      '20261229T060000Z-r3-wtb3',
      '20261229T070000Z-r4-wtb4',
    ]) {
      assert.equal(
        fs.existsSync(path.join(poolRepo, '.cross-reviews', 'runs', keptId, 'evidence', 'shot.png')),
        true,
        `expected ${keptId} evidence to be retained`,
      );
    }
    assert.equal(
      fs.existsSync(path.join(poolRepo, '.cross-reviews', 'runs', '20261229T040000Z-r1-wtb1', 'evidence', 'shot.png')),
      false,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
