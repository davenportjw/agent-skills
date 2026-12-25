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
  getGitContext,
  detectRepoMutations,
  buildReviewId,
  buildVerifierPrompt,
  buildBrutalCriticPrompt,
  stageBlindMedia,
  buildBlindIgnorantPrompt,
  parseVerdictFromMarkdown,
  checkProductProof,
  checkCriticProof,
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
    assert.ok(!sfBrief.includes('VERDICT: APPROVED'));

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

  // Lean brutal critic prompt stays concise and includes media + diff + P0/P1 structure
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
  assert.ok(criticBrief.length < 2500, `expected lean critic prompt (<2500 chars), got ${criticBrief.length}`);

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
