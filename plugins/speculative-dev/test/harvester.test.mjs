import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  detectTestCommand,
  extractCandidatesFromTranscript,
  harvestCandidates,
  inspectRepoContext,
  parseTranscriptFile,
} from '../scripts/harvester.mjs';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }),
  );
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'worker.mjs'),
    'export function run() {\n  // TODO: handle exponential backoff on 429 responses\n  return true;\n}\n',
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init worker'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('parseTranscriptFile parses user/assistant turns, strips tags, and skips subagent transcripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-tx-'));
  try {
    const userTx = path.join(dir, 'user-transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>Ship auth flow first. Next we should add tests for token refresh expiry in src/auth.mjs.</USER_REQUEST>',
        created_at: '2026-12-10T10:00:00Z',
        input_tokens: 120,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        content:
          'Done with auth flow.\n\nNext steps:\n- Add integration check for expired refresh cookies\n- Clean up duplicate header parsing',
        created_at: '2026-12-10T10:01:00Z',
        output_tokens: 80,
      }),
    ];
    fs.writeFileSync(userTx, lines.join('\n') + '\n');

    const parsed = parseTranscriptFile(userTx);
    assert.ok(parsed);
    assert.equal(parsed.userTurns.length, 1);
    assert.ok(!parsed.userTurns[0].text.includes('<USER_REQUEST>'));
    assert.ok(parsed.referencedFiles.includes('src/auth.mjs'));
    assert.equal(parsed.tokens.input, 120);
    assert.equal(parsed.tokens.output, 80);

    const candidates = extractCandidatesFromTranscript(parsed, {
      repoPath: '/tmp/demo',
      repoName: 'demo',
      testHint: 'npm test',
    });
    assert.ok(candidates.length >= 2);
    assert.ok(candidates.some((c) => /token refresh expiry/i.test(c.title)));
    assert.ok(candidates.some((c) => c.sourceKind === 'assistant_next_step'));

    // Subagent transcript (only SYSTEM_MESSAGE + PLANNER_RESPONSE, no USER_INPUT) is skipped
    const subagentTx = path.join(dir, 'subagent-transcript.jsonl');
    fs.writeFileSync(
      subagentTx,
      [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Subagent task prompt' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Finished subagent task' }),
      ].join('\n') + '\n',
    );
    assert.equal(parseTranscriptFile(subagentTx), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectRepoContext harvests git TODOs and detects test runner on fresh repos', () => {
  const repo = makeTempGitRepo();
  try {
    assert.equal(detectTestCommand(repo), 'npm test');
    const ctx = inspectRepoContext(repo);
    assert.equal(ctx.repoName, path.basename(repo));
    assert.equal(ctx.testHint, 'npm test');
    assert.ok(ctx.recentCommits.length >= 1);
    assert.ok(ctx.todoCandidates.length >= 1);
    assert.match(ctx.todoCandidates[0].title, /exponential backoff/i);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('harvestCandidates deduplicates overlapping signals across transcripts and repo TODOs', () => {
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-brain-'));
  try {
    const tx1 = path.join(brainDir, 'sess-1', '.system_generated', 'logs', 'transcript.jsonl');
    const tx2 = path.join(brainDir, 'sess-2', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(tx1), { recursive: true });
    fs.mkdirSync(path.dirname(tx2), { recursive: true });
    const dupContent =
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Next we should add tests for rate limiter backoff',
        created_at: '2026-12-10T11:00:00Z',
      }) + '\n';
    fs.writeFileSync(tx1, dupContent);
    fs.writeFileSync(tx2, dupContent);

    const results = harvestCandidates({
      workspaceRoot: repo,
      brainDir,
      maxCandidates: 6,
    });
    const rateMatches = results.filter((c) => /rate limiter backoff/i.test(c.title));
    assert.equal(rateMatches.length, 1);
    assert.ok(results.some((c) => c.sourceKind === 'repo_todo'));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});
