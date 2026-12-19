import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildCrossRepoContext,
  buildCrossSessionSnapshot,
  cleanTitle,
  collectRepoProjectLaws,
  collectRepoReviewDebt,
  collectRepoRoadmapDocs,
  computeLegacyTruncatedFingerprints,
  detectTestCommand,
  discoverLocalRepos,
  discoverRecentTranscripts,
  extractCandidatesFromTranscript,
  harvestCandidates,
  inspectRepoContext,
  isLegacyTruncatedFingerprintMatch,
  isNonBuildableGitAction,
  isNonBuildableUiShortcut,
  makeCandidate,
  mergeLinkedSessions,
  normalizeRepoFilePath,
  parseTranscriptFile,
  pickBetterSessionLabel,
  recoverTruncatedTitle,
  resolvePrimaryRepoRoot,
  sanitizeSessionLabel,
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

    // Internal headless agy --print LLM transcript ([speculative-dev:internal-llm]) is skipped
    const internalLlmTx = path.join(dir, 'internal-llm-transcript.jsonl');
    fs.writeFileSync(
      internalLlmTx,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: '[speculative-dev:internal-llm]\n\nDo NOT call any tools.\n\n## Task\nAudit backlog.',
          created_at: '2026-12-10T10:02:00Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: '{"invalidItems":[]}',
          created_at: '2026-12-10T10:02:02Z',
        }),
      ].join('\n') + '\n',
    );
    assert.equal(parseTranscriptFile(internalLlmTx), null);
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

test('discoverRecentTranscripts deduplicates transcript_full vs transcript and skips subagent noise before maxSessions', () => {
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-sub-'));
  try {
    // Create 1 real user conversation with BOTH transcript.jsonl and transcript_full.jsonl
    const userLogs = path.join(brainDir, 'real-user-conv', '.system_generated', 'logs');
    fs.mkdirSync(userLogs, { recursive: true });
    const compactPath = path.join(userLogs, 'transcript.jsonl');
    const fullPath = path.join(userLogs, 'transcript_full.jsonl');
    const userLine = JSON.stringify({
      type: 'USER_INPUT',
      content: 'Next we should add connection pool metrics to the server.',
      created_at: new Date().toISOString(),
    }) + '\n';
    fs.writeFileSync(compactPath, userLine);
    fs.writeFileSync(fullPath, userLine);

    // Create 10 newer subagent transcripts (no USER_INPUT) that previously crowded out real conversations
    const baseSec = Math.floor(Date.now() / 1000) + 10;
    for (let i = 0; i < 10; i += 1) {
      const subTx = path.join(brainDir, `subagent-${i}`, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(subTx), { recursive: true });
      fs.writeFileSync(
        subTx,
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'Subagent brief' }) + '\n',
      );
      fs.utimesSync(subTx, baseSec + i, baseSec + i);
    }

    const discovered = discoverRecentTranscripts({
      brainDir,
      maxSessions: 4,
      trackedSessions: [
        {
          conversationId: 'real-user-conv',
          transcriptPath: fullPath,
          workspaceRoot: '/tmp/my-repo',
        },
      ],
    });
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].conversationId, 'real-user-conv');
    assert.equal(path.basename(discovered[0].transcriptPath), 'transcript.jsonl');
    assert.equal(discovered[0].workspaceRoot, '/tmp/my-repo');
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('extractCandidatesFromTranscript captures closing offers and numbered lists while rejecting mid-sentence fragments', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-qual-'));
  try {
    const txPath = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(
      txPath,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: '/compact',
        }),
        JSON.stringify({
          type: 'USER_INPUT',
          content:
            'Keep this scheduled for the next 3 days, or (d) `draft: true` after this rounds of work.',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content:
            'All set.\n\n**Next steps**\n\n1. Add end-to-end polling checks for the Aux Pane sidecar\n\nWant me to knock out **Section 1 + Section 3** in one clean worktree PR right now?',
        }),
      ].join('\n') + '\n',
    );
    const parsed = parseTranscriptFile(txPath);
    const candidates = extractCandidatesFromTranscript(parsed, {
      repoPath: '/tmp/demo',
      repoName: 'demo',
    });
    assert.ok(candidates.some((c) => /end-to-end polling checks/i.test(c.title)));
    assert.ok(candidates.some((c) => /Section 1 \+ Section 3/i.test(c.title)));
    assert.equal(candidates.some((c) => /3 days/i.test(c.title)), false);
    assert.equal(candidates.some((c) => /rounds of work/i.test(c.title)), false);

    // excludeFingerprints skips already-dropped candidates before applying maxCandidates
    const excluded = new Set([candidates[0].fingerprint]);
    const filtered = harvestCandidates({
      transcripts: [{ conversationId: parsed.conversationId, transcriptPath: txPath, workspaceRoot: '' }],
      excludeFingerprints: excluded,
      maxCandidates: 6,
    });
    assert.equal(filtered.some((c) => c.fingerprint === candidates[0].fingerprint), false);
    assert.ok(filtered.length >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectRepoContext captures branch topology, worktrees, and untested changes; buildCrossSessionSnapshot spans multi-brain dirs', () => {
  const repoA = makeTempGitRepo();
  const repoB = makeTempGitRepo();
  const ideBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ide-brain-'));
  const cliBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-cli-brain-'));
  const wtDir = path.join(repoA, '.worktrees', 'feat-branch-test');

  try {
    // Create an active feature branch + worktree + untested file edit on repoA
    execFileSync('git', ['checkout', '-b', 'feat/branch-momentum'], { cwd: repoA, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(repoA, 'src', 'queue.mjs'),
      'export function enqueue(x) { return x; }\n',
    );
    execFileSync('git', ['add', '.'], { cwd: repoA, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Add queue module'], { cwd: repoA, stdio: 'ignore' });
    execFileSync('git', ['worktree', 'add', '-b', 'feat/side-wt', wtDir, 'main'], {
      cwd: repoA,
      stdio: 'ignore',
    });

    const ctx = inspectRepoContext(repoA);
    assert.equal(ctx.currentBranch, 'feat/branch-momentum');
    assert.equal(ctx.defaultBranch, 'main');
    assert.ok(ctx.activeBranches.some((b) => b.name === 'feat/branch-momentum'));
    assert.ok(ctx.worktrees.some((w) => w.branch === 'feat/side-wt'));
    assert.ok(ctx.branchAheadCommits.some((c) => /Add queue module/.test(c)));
    assert.ok(ctx.branchDiffStat.includes('src/queue.mjs'));
    assert.ok(ctx.untestedChangedFiles.includes('src/queue.mjs'));

    // Session 1 (IDE brain): workspace reported as repoB, but tool calls overwhelmingly edited repoA (dominant repo attribution!)
    // Also includes a non-buildable "push to origin/main" offer which should be filtered out.
    const tx1 = path.join(ideBrain, 'sess-ide-1111', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(tx1), { recursive: true });
    fs.writeFileSync(
      tx1,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Harden src/queue.mjs retry behavior.',
          created_at: new Date().toISOString(),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Done! Want me to push feat/branch-momentum to origin/main right now?',
          tool_calls: [
            { name: 'read_file', args: { Path: path.join(repoA, 'src', 'queue.mjs') } },
            { name: 'edit_file', args: { Path: path.join(repoA, 'src', 'queue.mjs') } },
            { name: 'read_file', args: { Path: path.join(repoA, 'src', 'worker.mjs') } },
          ],
          created_at: new Date().toISOString(),
        }),
      ].join('\n') + '\n',
    );

    // Session 2 (CLI brain): also touches repoA/src/queue.mjs -> creates cross-session theme!
    const tx2 = path.join(cliBrain, 'sess-cli-2222', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(tx2), { recursive: true });
    fs.writeFileSync(
      tx2,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Audit backpressure in src/queue.mjs.',
          created_at: new Date().toISOString(),
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: 'Checked backpressure paths.',
          tool_calls: [
            { name: 'read_file', args: { Path: path.join(repoA, 'src', 'queue.mjs') } },
          ],
          created_at: new Date().toISOString(),
        }),
      ].join('\n') + '\n',
    );

    // Non-buildable "push" offer is filtered out of literal extraction
    const parsed1 = parseTranscriptFile(tx1);
    const literalCands = extractCandidatesFromTranscript(parsed1, ctx);
    assert.equal(literalCands.some((c) => /^push\b/i.test(c.title)), false);

    // buildCrossSessionSnapshot discovers BOTH IDE & CLI brains, attributes session 1 to repoA, and clusters shared files
    const snapshot = buildCrossSessionSnapshot({
      brainDirs: [ideBrain, cliBrain],
      trackedSessions: [
        { conversationId: 'sess-ide-1111', workspaceRoot: repoB, transcriptPath: tx1 },
      ],
      maxSessionsContext: 6,
    });
    assert.equal(snapshot.sessions.length, 2);
    const s1 = snapshot.sessions.find((s) => s.conversationId === 'sess-ide-1111');
    assert.equal(s1.repoName, path.basename(repoA), 'Dominant tool-call repo should win over mismatched workspaceRoot');
    assert.equal(snapshot.crossSessionThemes.length, 1);
    assert.equal(snapshot.crossSessionThemes[0].sessionCount, 2);
    assert.ok(snapshot.crossSessionThemes[0].sharedFiles.includes('src/queue.mjs'));
    assert.ok(snapshot.contextHash.length === 16);

    // Primary stays on `main`, while non-primary linked worktree holds unmerged work (commits + dirty WIP)
    const extWtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ext-wt-'));
    fs.rmSync(extWtDir, { recursive: true, force: true });
    try {
      execFileSync('git', ['checkout', 'main'], { cwd: repoA, stdio: 'ignore' });
      execFileSync('git', ['worktree', 'add', '-b', 'feat/ext-swarm', extWtDir, 'main'], {
        cwd: repoA,
        stdio: 'ignore',
      });
      fs.writeFileSync(path.join(extWtDir, 'src', 'ext.mjs'), 'export const ext = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: extWtDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'Add ext helper in worktree'], { cwd: extWtDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(extWtDir, 'src', 'wip.mjs'), 'export const wip = true;\n');

      // resolvePrimaryRepoRoot maps linked worktrees outside .worktrees/ back to primary via .git gitdir pointer
      assert.equal(resolvePrimaryRepoRoot(extWtDir), fs.realpathSync(repoA));

      const mainCtx = inspectRepoContext(repoA);
      assert.equal(mainCtx.currentBranch, 'main');
      assert.ok(mainCtx.worktrees.some((w) => w.isPrimary === true), 'Primary worktree must be marked isPrimary on macOS /var');
      const extDiff = mainCtx.branchDiffs.find((b) => b.branch === 'feat/ext-swarm');
      assert.ok(extDiff, 'inspectRepoContext must capture unmerged non-primary worktree branch diffs');
      assert.ok(extDiff.aheadCommits.some((c) => /Add ext helper/.test(c)));
      assert.ok(extDiff.diffStat.includes('src/ext.mjs'));
      assert.ok(extDiff.untestedFiles.includes('src/ext.mjs'));
      assert.ok(extDiff.dirtyFiles.includes('src/wip.mjs'));
    } finally {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', extWtDir], { cwd: repoA, stdio: 'ignore' });
      } catch {}
      fs.rmSync(extWtDir, { recursive: true, force: true });
    }

    // Self-referential cross-review verifier & speculative build transcripts are skipped
    const verifierTx = path.join(ideBrain, 'verifier-conv', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(verifierTx), { recursive: true });
    fs.writeFileSync(
      verifierTx,
      JSON.stringify({
        type: 'USER_INPUT',
        content: '# ROLE BANNER (READ FIRST)\nYou are the **INDEPENDENT OPPOSITE-FAMILY CONTEXT-ZERO VERIFIER** reviewing work.',
      }) + '\n',
    );
    assert.equal(parseTranscriptFile(verifierTx), null);

    const specBuildTx = path.join(ideBrain, 'spec-build-conv', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(specBuildTx), { recursive: true });
    fs.writeFileSync(
      specBuildTx,
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Speculative task: Add tests\n\nWorktree path: /tmp/repo/.worktrees/spec-add-tests (branch: spec/add-tests)',
      }) + '\n',
    );
    assert.equal(parseTranscriptFile(specBuildTx), null);
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoA, stdio: 'ignore' });
    } catch {}
    fs.rmSync(repoA, { recursive: true, force: true });
    fs.rmSync(repoB, { recursive: true, force: true });
    fs.rmSync(ideBrain, { recursive: true, force: true });
    fs.rmSync(cliBrain, { recursive: true, force: true });
  }
});

test('discoverLocalRepos finds local git repos sorted by activity and collectRepoRoadmapDocs harvests docs + manifest', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-discover-root-'));
  const repoA = path.join(root, 'alpha-game');
  const repoB = path.join(root, 'beta-tool');
  const nonGit = path.join(root, 'not-a-repo');
  try {
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    fs.mkdirSync(nonGit, { recursive: true });

    for (const [dir, msg] of [
      [repoA, 'Initial alpha'],
      [repoB, 'Initial beta'],
    ]) {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
      fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n`);
      execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', msg], { cwd: dir, stdio: 'ignore' });
    }

    fs.mkdirSync(path.join(repoA, 'docs', 'cards'), { recursive: true });
    fs.writeFileSync(
      path.join(repoA, 'docs', 'STATUS.md'),
      '# Status\n- Wave 1: Shipped\n- Wave 2: Prototype target bay awaiting sign-off\n- Wave 3: Queued after Wave 2\n',
    );
    fs.writeFileSync(
      path.join(repoA, 'docs', 'cards', 'target_bay.md'),
      '# Target Bay Card\nNext: finalize 3-stage radar scoring.\n',
    );
    fs.mkdirSync(path.join(repoA, '.speculative'), { recursive: true });
    fs.writeFileSync(
      path.join(repoA, '.speculative', 'backlog.json'),
      JSON.stringify({
        items: [
          { key: 'wave2-signoff', title: 'Wave 2 sign-off', priority: 1, dependsOn: [] },
          { key: 'wave3-coop', title: 'Wave 3 co-op mode', priority: 2, dependsOn: ['wave2-signoff'] },
        ],
      }),
    );

    const found = discoverLocalRepos([root], {
      registeredRepos: [{ path: repoA, name: 'alpha-game' }],
      ignoreRepos: ['beta-tool'],
    });
    assert.equal(found.length, 2, 'Non-git directory should be skipped');
    const aInfo = found.find((r) => r.repoName === 'alpha-game');
    const bInfo = found.find((r) => r.repoName === 'beta-tool');
    assert.equal(aInfo.registered, true);
    assert.equal(aInfo.hasPlanningDocs, true);
    assert.equal(aInfo.ignored, false);
    assert.equal(bInfo.registered, false);
    assert.equal(bInfo.ignored, true);

    // Symlink escaping outside the repo root must be skipped by collectRepoRoadmapDocs
    const outsideSecret = path.join(root, 'outside-secret.md');
    fs.writeFileSync(outsideSecret, '# Secret outside repo\nDO NOT EXFILTRATE\n');
    fs.mkdirSync(path.join(repoA, 'docs', 'planning'), { recursive: true });
    fs.symlinkSync(outsideSecret, path.join(repoA, 'docs', 'planning', 'escape.md'));

    const docs1 = collectRepoRoadmapDocs(repoA);
    assert.equal(docs1.repoName, 'alpha-game');
    assert.ok(docs1.files.some((f) => f.relPath === 'docs/STATUS.md'));
    assert.ok(docs1.files.some((f) => f.relPath === 'docs/cards/target_bay.md'));
    assert.equal(
      docs1.files.some((f) => f.relPath === 'docs/planning/escape.md'),
      false,
      'Symlink escaping outside the repo must never be harvested',
    );
    assert.equal(docs1.manifestItems.length, 2);
    assert.ok(docs1.docHash.length === 16);

    // Modifying a planning doc deterministically changes docHash
    fs.appendFileSync(path.join(repoA, 'docs', 'STATUS.md'), '- Wave 4: Added new milestone\n');
    const docs2 = collectRepoRoadmapDocs(repoA);
    assert.notEqual(docs2.docHash, docs1.docHash);

    // Smart doc discovery finds HANDOFF.md, docs/design/gap-analysis.md, open checklists, and skips history/drafts
    fs.writeFileSync(path.join(repoA, 'HANDOFF.md'), '# Handoff\n- [ ] Wire retry jitter on webhook\n- [x] Done item\n');
    fs.mkdirSync(path.join(repoA, 'docs', 'design', 'history'), { recursive: true });
    fs.writeFileSync(path.join(repoA, 'docs', 'design', 'gap-analysis.md'), '# Gap Analysis\nRemaining: add 4:3 layout test\n');
    fs.writeFileSync(path.join(repoA, 'docs', 'design', 'history', 'old-plan.md'), '# Old Plan\nArchived\n');
    const smartDocs = collectRepoRoadmapDocs(repoA);
    assert.ok(smartDocs.files.some((f) => f.relPath === 'HANDOFF.md'));
    assert.ok(smartDocs.files.some((f) => f.relPath === 'docs/design/gap-analysis.md'));
    assert.equal(smartDocs.files.some((f) => f.relPath.includes('history/')), false);
    assert.ok(smartDocs.openChecklists.some((c) => /Wire retry jitter/.test(c.text)));

    // smartDocs: false preserves legacy docs/planning/* and docs/cards/* alongside priority files
    const legacyDocs = collectRepoRoadmapDocs(repoA, { smartDocs: false });
    assert.ok(legacyDocs.files.some((f) => f.relPath === 'docs/STATUS.md'));
    assert.ok(legacyDocs.files.some((f) => f.relPath === 'docs/cards/target_bay.md'));
    assert.equal(legacyDocs.files.some((f) => f.relPath === 'docs/design/gap-analysis.md'), false);

    // Project laws digest reads AGENTS.md & DESIGN.md cleanly
    fs.writeFileSync(path.join(repoA, 'AGENTS.md'), '# Repo Laws\n- Zero em-dashes in UI copy.\n- Never mock hardware state.\n');
    fs.writeFileSync(path.join(repoA, 'DESIGN.md'), '# Design\n- Keep one primary action per view.\n');
    const laws = collectRepoProjectLaws(repoA);
    assert.deepEqual(laws.files, ['AGENTS.md', 'DESIGN.md']);
    assert.match(laws.digest, /Zero em-dashes/);
    assert.ok(laws.lawsHash.length === 16);

    // Cross-review debt harvester parses Non-Blocking Notes & Unverified Gaps, skipping None.
    const revDir = path.join(repoA, '.cross-reviews', 'runs', '20261210T100000Z-r1');
    fs.mkdirSync(revDir, { recursive: true });
    fs.writeFileSync(
      path.join(revDir, 'review.md'),
      [
        'VERDICT: APPROVED',
        '## Non-Blocking Notes',
        '- Add overflow menu for secondary row actions.',
        '- Surface fallback warning cleanly on partial sync.',
        '## Unverified Gaps',
        '- None.',
        '- Safari/WebKit not verified.',
        '- Webhook retry backoff under 503 burst not yet tested.',
      ].join('\n'),
    );
    const debt = collectRepoReviewDebt(repoA);
    assert.equal(debt.items.length, 3);
    assert.ok(debt.items.some((i) => i.section === 'non_blocking' && /overflow menu/.test(i.text)));
    assert.ok(debt.items.some((i) => i.section === 'unverified_gap' && /Webhook retry backoff/.test(i.text)));
    assert.equal(
      debt.items.some((i) => /Safari\/WebKit/.test(i.text)),
      false,
      'Generic Safari-not-verified boilerplate should be filtered out of review debt',
    );
    assert.ok(debt.reviewDebtHash.length === 16);

    // Cross-repo context aggregates recent shipped commits across sibling repos
    const xr = buildCrossRepoContext([repoA, repoB]);
    assert.equal(xr.repos.length, 2);
    assert.ok(xr.crossRepoHash.length === 16);
    assert.ok(xr.repos.some((r) => r.repoName === 'alpha-game' && r.recentShipped.length >= 1));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('harvester filters sidecar UI deep links, manual settings steps, git ops, and ephemeral files while generating whats-new technicalNotes', () => {
  const repo = makeTempGitRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-ui-link-'));
  try {
    const txPath = path.join(dir, '114e2d3a-test', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txPath), { recursive: true });
    fs.writeFileSync(
      txPath,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Improve worker retry handling in src/worker.mjs.',
          created_at: '2026-12-11T16:20:00Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: [
            'Shipped the core change.',
            '',
            '### Next Steps to See Bigger Ideas Right Away',
            '- Your saved config (~/.config/agent-skills/speculative-dev.json) currently has impactFocus set to refactors. Switch on Net-new features under Settings and click Scan now.',
            '- [Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)',
            '- Push main to origin right now',
            '- Add jittered exponential backoff in src/worker.mjs for HTTP 503 retries',
          ].join('\n'),
          tool_calls: [
            { name: 'read_file', args: { Path: path.join(repo, '.ast-graph', 'last', 'outline.txt') } },
            { name: 'read_file', args: { Path: path.join(repo, 'src', 'worker.mjs') } },
          ],
          created_at: '2026-12-11T16:26:39Z',
        }),
      ].join('\n') + '\n',
    );

    const parsed = parseTranscriptFile(txPath);
    assert.ok(parsed);
    assert.equal(
      parsed.referencedFiles.some((f) => f.includes('.ast-graph')),
      false,
      'Ephemeral .ast-graph cache paths must be excluded from referencedFiles',
    );

    const ctx = inspectRepoContext(repo);
    assert.ok(ctx.todoCandidates.length >= 1);
    assert.match(ctx.todoCandidates[0].technicalNotes, /^What's new:/);
    assert.match(ctx.todoCandidates[0].technicalNotes, /\(in run\)/);

    const cands = extractCandidatesFromTranscript(parsed, ctx);
    assert.equal(
      cands.some((c) => /open speculative inbox/i.test(c.title)),
      false,
      'sidecar:// UI deep links must never be harvested as code ideas',
    );
    assert.equal(
      cands.some((c) => /saved config|switch on/i.test(c.title)),
      false,
      'Manual Settings instructions must not be harvested as code ideas',
    );
    assert.equal(
      cands.some((c) => /^push main/i.test(c.title)),
      false,
      'Git push actions in Next Steps lists must be filtered out',
    );
    const real = cands.find((c) => /jittered exponential backoff/i.test(c.title));
    assert.ok(real, 'Genuine buildable next step must still be harvested');
    assert.match(real.technicalNotes, /^What's new:/);
    assert.match(real.technicalNotes, /Target files: src\/worker\.mjs/);
    assert.match(real.technicalNotes, /Verify with npm test/);
    assert.equal(real.technicalNotes.includes('.ast-graph'), false);
    assert.equal(real.files.some((f) => f.includes('.ast-graph')), false);

    // Worktree paths map to repo-relative source files, Godot .import assets are preserved,
    // and real code tasks mentioning "open Speculative Inbox" or file:// links are NOT dropped
    const wtTxPath = path.join(dir, 'wt-sess-2222', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(wtTxPath), { recursive: true });
    fs.writeFileSync(
      wtTxPath,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Check sprite imports in assets/hero.png.import and worker retries.',
          created_at: '2026-12-11T17:00:00Z',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: [
            'Done.',
            '',
            'Next steps:',
            '- Add a CLI open command to open Speculative Inbox from terminal via [worker.mjs](file:///tmp/worker.mjs)',
            '- Verify assets/hero.png.import sidecars stay aligned with PNG sprites',
          ].join('\n'),
          tool_calls: [
            {
              name: 'edit_file',
              args: { Path: path.join(repo, '.worktrees', 'feat-retry', 'src', 'worker.mjs') },
            },
            {
              name: 'read_file',
              args: { Path: path.join(repo, 'assets', 'hero.png.import') },
            },
          ],
          created_at: '2026-12-11T17:01:00Z',
        }),
      ].join('\n') + '\n',
    );
    const wtParsed = parseTranscriptFile(wtTxPath);
    assert.ok(wtParsed);
    const wtCands = extractCandidatesFromTranscript(wtParsed, ctx);
    assert.ok(
      wtCands.some((c) => /CLI open command to open Speculative Inbox/i.test(c.title)),
      'Real code task mentioning "open Speculative Inbox" and a file:// link must be kept',
    );
    const importCand = wtCands.find((c) => /hero\.png\.import/i.test(c.title));
    assert.ok(importCand, 'Candidate touching Godot .import sidecars must be kept');
    assert.ok(
      importCand.files.includes('src/worker.mjs'),
      `Linked worktree source path must map to src/worker.mjs, got: ${JSON.stringify(importCand.files)}`,
    );
    assert.ok(
      importCand.files.includes('assets/hero.png.import'),
      `Committed .import file must be preserved, got: ${JSON.stringify(importCand.files)}`,
    );

    // Boundary checks: real feature titles and nested tools/dist-release paths must never be falsely rejected
    for (const realTitle of [
      'Deploy script for staging worker (Terraform module + Cloud Run service)',
      'Open settings deep-link support via ?tab=settings URL param',
      'Open Speculative Inbox automatically after a scan finishes',
      'Your saved config migrates to v2 schema automatically',
      'Add a Scan now keyboard shortcut in the sidecar header',
    ]) {
      assert.equal(isNonBuildableUiShortcut(realTitle), false, `Must not flag UI shortcut: ${realTitle}`);
      assert.equal(isNonBuildableGitAction(realTitle), false, `Must not flag git action: ${realTitle}`);
    }
    assert.equal(isNonBuildableUiShortcut('Open Speculative Inbox'), true);
    assert.equal(isNonBuildableUiShortcut('[Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)'), true);
    const wtRoot = path.join(repo, '.worktrees', 'feat-retry');
    assert.equal(
      normalizeRepoFilePath(path.join(wtRoot, 'src', 'worker.mjs'), wtRoot),
      'src/worker.mjs',
    );
    assert.equal(normalizeRepoFilePath('tools/dist-release/build.mjs', repo), 'tools/dist-release/build.mjs');
    assert.equal(normalizeRepoFilePath('dist-release/bundle.js', repo), '');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('harvester extracts session labels, merges multi-session candidates, and keeps repo TODOs code-only', () => {
  const repo = makeTempGitRepo();
  const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-prov-'));
  try {
    fs.writeFileSync(
      path.join(repo, 'src', 'retry.mjs'),
      '// TODO: add exponential backoff jitter to retry queue\nexport function runRetry() {}\n',
    );
    const idA = '1111aaaa-2222-4333-8444-555555555555';
    const idB = '2222bbbb-3333-4444-8555-666666666666';
    const writeTr = (convId, userPrompt, assistantText, ts) => {
      const logDir = path.join(brainDir, convId, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const file = path.join(logDir, 'transcript.jsonl');
      const lines = [
        JSON.stringify({ type: 'USER_INPUT', content: '/compact', created_at: ts }),
        JSON.stringify({ type: 'USER_INPUT', content: userPrompt, created_at: ts }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: assistantText,
          created_at: ts,
          tool_calls: [{ name: 'read_file', args: { Path: path.join(repo, 'src', 'retry.mjs') } }],
        }),
      ];
      fs.writeFileSync(file, `${lines.join('\n')}\n`);
      return file;
    };

    const trA = writeTr(
      idA,
      'Investigate retry queue failures with AIzaSyDUMMYSECRETKEY1234567890abcd in logs',
      'Done.\n\n### Next steps\n- Add circuit breaker metrics to retry queue worker in src/retry.mjs\n',
      '2026-12-10T18:00:00.000Z',
    );
    const trB = writeTr(
      idB,
      'Audit retry queue worker behavior under burst load',
      'Done.\n\n### Next steps\n- Add circuit breaker metrics to retry queue worker in src/retry.mjs\n',
      '2026-12-11T12:00:00.000Z',
    );

    const parsedA = parseTranscriptFile(trA);
    assert.ok(parsedA.sessionLabel.includes('Investigate retry queue failures'));
    assert.ok(!parsedA.sessionLabel.includes('AIzaSyDUMMY'), 'Session label must scrub API keys');
    assert.ok(parsedA.sessionLabel.includes('[REDACTED]'));
    assert.equal(sanitizeSessionLabel('3'), '');
    assert.equal(sanitizeSessionLabel('/swarm'), '');

    const cands = harvestCandidates({
      workspaceRoot: repo,
      brainDirs: [brainDir],
      maxCandidates: 6,
    });
    const multi = cands.find((c) => /circuit breaker metrics/i.test(c.title));
    assert.ok(multi, 'Expected deduplicated candidate from both transcripts');
    assert.equal(multi.linkedSessions.length, 2);
    assert.deepEqual(
      multi.linkedSessions.map((s) => s.id).sort(),
      [idA, idB].sort(),
    );
    assert.equal(multi.linkedSessions[0].hasFullId, true);
    assert.equal(multi.linkedSessions[1].hasFullId, true);
    assert.deepEqual([...multi.linkedSessionIds].sort(), ['1111aaaa', '2222bbbb']);

    const todo = cands.find((c) => c.sourceKind === 'repo_todo');
    assert.ok(todo, 'Expected code-only repo TODO candidate');
    assert.equal(todo.conversationId, '');
    assert.equal(todo.linkedSessions, undefined);
    assert.equal(todo.linkedSessionIds, undefined);

    // Prefix collision protection: two distinct full IDs sharing an 8-char prefix stay separate,
    // while an 8-char shortId upgrades cleanly into a matching full UUID.
    const merged = mergeLinkedSessions(
      ['e7f8d6e1'],
      [{ id: 'e7f8d6e1-1111-4222-8333-444444444444', label: 'Refactor auth' }],
      ['session-alpha-0001', 'session-beta-0002'],
    );
    assert.equal(merged.length, 3);
    assert.equal(merged[0].id, 'e7f8d6e1-1111-4222-8333-444444444444');
    assert.equal(merged[0].hasFullId, true);
    assert.equal(merged[0].label, 'Refactor auth');
    assert.deepEqual(
      merged.slice(1).map((s) => s.id),
      ['session-alpha-0001', 'session-beta-0002'],
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test('cleanTitle preserves 94-200 char messages and truncates >400 chars on a word boundary with ellipsis', () => {
  const msg94 =
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region cluster deploys';
  assert.ok(msg94.length >= 94 && msg94.length <= 200);
  assert.equal(cleanTitle(msg94), msg94);

  const msg180 =
    'Migrate the speculative worker retry loop to track jittered exponential backoff budgets per repository while keeping concurrent branch verification checks completely deterministic';
  assert.ok(msg180.length >= 160 && msg180.length <= 200);
  assert.equal(cleanTitle(msg180), msg180);

  const over400 = Array.from({ length: 70 }, (_, i) => `token${String(i).padStart(2, '0')}`).join(' ');
  assert.ok(over400.length > 400);
  const truncated = cleanTitle(over400);
  assert.ok(truncated.length <= 400);
  assert.ok(truncated.endsWith('…'));
  const head = truncated.slice(0, -1).toLowerCase();
  assert.ok(over400.startsWith(head));
  assert.equal(over400[head.length], ' ', 'Expected word-boundary truncation');
});

test('extractCandidatesFromTranscript preserves ~160-char deferred user turns and assistant closing offers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-harv-long-'));
  try {
    const txPath = path.join(dir, 'transcript.jsonl');
    const longDeferred =
      'Next we should persist normalized per-repository retry budgets alongside cached transcript fingerprints so ambient scans avoid rescoring unchanged work queues';
    const longOffer =
      'Would you like me to refactor the speculative worktree cleanup helper to prune orphaned temporary directories after verification finishes cleanly right now?';
    assert.ok(longDeferred.length >= 140 && longDeferred.length <= 200);
    assert.ok(longOffer.length >= 140 && longOffer.length <= 200);
    fs.writeFileSync(
      txPath,
      [
        JSON.stringify({ type: 'USER_INPUT', content: longDeferred }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', content: `Done.\n\n${longOffer}` }),
      ].join('\n') + '\n',
    );
    const parsed = parseTranscriptFile(txPath);
    const candidates = extractCandidatesFromTranscript(parsed, {
      repoPath: '/tmp/demo',
      repoName: 'demo',
    });
    const deferredCand = candidates.find((c) => /per-repository retry budgets/i.test(c.title));
    assert.ok(deferredCand, 'Expected long deferred user candidate');
    assert.ok(deferredCand.title.includes('unchanged work queues'), `Expected full deferred title, got: ${deferredCand.title}`);
    assert.equal(deferredCand.title.endsWith('...'), false);

    const offerCand = candidates.find((c) => /worktree cleanup helper/i.test(c.title));
    assert.ok(offerCand, 'Expected long assistant offer candidate');
    assert.ok(offerCand.title.includes('verification finishes cleanly'), `Expected full offer title, got: ${offerCand.title}`);
    assert.equal(offerCand.title.endsWith('...'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recoverTruncatedTitle recovers legacy truncated titles safely and rejects invalid matches', () => {
  const userEvidence =
    'Deferred user request (1234abcd): "Next we should store `PENDING_COMMIT_TIMESTAMP` on every mutation audit row across multi-region clusters"';
  const legacyUserTitle = 'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region...';
  assert.equal(
    recoverTruncatedTitle(legacyUserTitle, userEvidence),
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters',
  );

  const offerEvidence =
    'Assistant closing offer (1234abcd): "Would you like me to migrate the `PENDING_COMMIT_TIMESTAMP` backfill helper to reuse the shared batch writer right now?"';
  const legacyOfferTitle = 'Migrate the PENDING_COMMIT_TIMESTAMP backfill helper to reuse the shared batch...';
  assert.equal(
    recoverTruncatedTitle(legacyOfferTitle, offerEvidence),
    'Migrate the PENDING_COMMIT_TIMESTAMP backfill helper to reuse the shared batch writer',
  );

  // Untruncated title stays unchanged
  const untruncated = 'Store PENDING_COMMIT_TIMESTAMP on every row';
  assert.equal(recoverTruncatedTitle(untruncated, userEvidence), untruncated);

  // Prefix mismatch stays unchanged
  const mismatched = 'Completely different prefix that does not match the evidence string at all...';
  assert.equal(recoverTruncatedTitle(mismatched, userEvidence), mismatched);

  // Prefix shorter than 12 chars stays unchanged
  const shortPrefix = 'Store PEN...';
  assert.equal(recoverTruncatedTitle(shortPrefix, userEvidence), shortPrefix);

  // Tournament variant suffix is preserved while recovering the truncated base title
  const variantTitle = `${legacyUserTitle} [Variant B · Modular Helper]`;
  assert.equal(
    recoverTruncatedTitle(variantTitle, userEvidence),
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters [Variant B · Modular Helper]',
  );

  // Missing or unquoted evidence stays unchanged
  assert.equal(recoverTruncatedTitle(legacyUserTitle, ''), legacyUserTitle);
  assert.equal(recoverTruncatedTitle(legacyUserTitle, 'No quotes here'), legacyUserTitle);
  assert.equal(recoverTruncatedTitle(null, userEvidence), null);
});

test('computeLegacyTruncatedFingerprints matches legacy 84-char fingerprints and returns [] for <= 84 chars', () => {
  const repoPath = '/tmp/demo-repo';
  assert.deepEqual(computeLegacyTruncatedFingerprints(repoPath, ''), []);
  assert.deepEqual(computeLegacyTruncatedFingerprints(repoPath, 'a'.repeat(84)), []);

  const longTitle =
    'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters safely';
  assert.ok(longTitle.length > 84);
  const charLegacyTitle = `${longTitle.slice(0, 81).trimEnd()}...`;
  const slice = longTitle.slice(0, 81);
  const lastSpace = slice.lastIndexOf(' ');
  const wordLegacyTitle = `${slice.slice(0, lastSpace).replace(/[,;:\s]+$/, '')}...`;
  assert.notEqual(charLegacyTitle, wordLegacyTitle);

  const charLegacyFp = makeCandidate({ repoPath, title: charLegacyTitle }).fingerprint;
  const wordLegacyFp = makeCandidate({ repoPath, title: wordLegacyTitle }).fingerprint;
  const legacyFps = computeLegacyTruncatedFingerprints(repoPath, longTitle);
  assert.ok(legacyFps.includes(charLegacyFp), 'Expected char-81 legacy fingerprint');
  assert.ok(legacyFps.includes(wordLegacyFp), 'Expected word-84 legacy fingerprint');
  assert.equal(new Set(legacyFps).size, legacyFps.length, 'Expected unique legacy fingerprints');
  assert.ok(legacyFps.every((fp) => fp.length === 14));
});

test('harvestCandidates skips a long candidate when its legacy 84-char fingerprint is excluded', () => {
  const dir = makeTempGitRepo();
  try {
    const longTodo =
      'handle exponential backoff on 429 responses with jittered retry budgets across background workers';
    assert.ok(longTodo.length > 84);
    fs.writeFileSync(
      path.join(dir, 'src', 'retry.mjs'),
      `export function retry() {\n  // TODO: ${longTodo}\n  return true;\n}\n`,
    );
    const initial = harvestCandidates({ workspaceRoot: dir, transcripts: [], maxCandidates: 10 });
    const target = initial.find((c) => c.title.length > 84 && c.title.toLowerCase().includes('jittered retry budgets'));
    assert.ok(target, `Expected long TODO candidate, got: ${initial.map((c) => c.title).join(' | ')}`);

    const legacyCharTitle = `${target.title.slice(0, 81).trimEnd()}...`;
    const legacyFp = makeCandidate({ repoPath: target.repoPath, title: legacyCharTitle }).fingerprint;
    assert.notEqual(legacyFp, target.fingerprint);

    const filtered = harvestCandidates({
      workspaceRoot: dir,
      transcripts: [],
      maxCandidates: 10,
      excludeFingerprints: new Set([legacyFp]),
    });
    assert.equal(
      filtered.some((c) => c.fingerprint === target.fingerprint),
      false,
      'Candidate matching legacy 84-char fingerprint in excludeFingerprints should be skipped',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pickBetterSessionLabel prefers untruncated and longer labels', () => {
  assert.equal(pickBetterSessionLabel('', 'Fresh label'), 'Fresh label');
  assert.equal(pickBetterSessionLabel('Existing label', ''), 'Existing label');
  assert.equal(
    pickBetterSessionLabel('Investigate flaky retries…', 'Investigate flaky retries across worker queue'),
    'Investigate flaky retries across worker queue',
  );
  assert.equal(
    pickBetterSessionLabel('Investigate flaky retries...', 'Investigate flaky retries'),
    'Investigate flaky retries',
  );
  assert.equal(
    pickBetterSessionLabel('Short…', 'Much longer truncated label...'),
    'Much longer truncated label...',
  );
  assert.equal(
    pickBetterSessionLabel(
      'Short untruncated',
      'Much longer truncated label that should not overwrite untruncated…',
    ),
    'Short untruncated',
  );
});

test('mergeLinkedSessions heals a truncated stored label when an incoming untruncated or longer label arrives', () => {
  const id = '11112222-3333-4444-5555-666677778888';
  const merged = mergeLinkedSessions(
    [{ id, label: 'Investigate flaky retries in queue…' }],
    [{ id, label: 'Investigate flaky retries in queue worker after timeout' }],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0].label, 'Investigate flaky retries in queue worker after timeout');

  const keptUntruncated = mergeLinkedSessions(
    [{ id, label: 'Investigate flaky retries in queue' }],
    [{ id, label: 'Investigate flaky retries in queue worker after timeout…' }],
  );
  assert.equal(keptUntruncated[0].label, 'Investigate flaky retries in queue');
});

test('sanitizeSessionLabel preserves 245-char message without ellipsis and truncates >1000 chars on word boundary', () => {
  const msg245 = `${'alpha '.repeat(40)}omega`;
  assert.equal(msg245.length, 245);
  const kept = sanitizeSessionLabel(msg245);
  assert.equal(kept, msg245);
  assert.equal(kept.includes('…'), false);

  const over1000 = Array.from({ length: 160 }, (_, i) => `word${String(i).padStart(3, '0')}`).join(' ');
  assert.ok(over1000.length > 1000);
  const truncated = sanitizeSessionLabel(over1000);
  assert.ok(truncated.length <= 1000, `Expected <= 1000 chars, got ${truncated.length}`);
  assert.ok(truncated.endsWith('…'));
  const withoutEllipsis = truncated.slice(0, -1);
  assert.ok(over1000.startsWith(withoutEllipsis));
  assert.equal(over1000[withoutEllipsis.length], ' ', 'Expected truncation on a word boundary');

  assert.equal(sanitizeSessionLabel(over1000, 0), over1000);
  assert.equal(sanitizeSessionLabel(over1000, -10), over1000);
});

test('isLegacyTruncatedFingerprintMatch matches truncated and already-repaired titles only', () => {
  const full = 'Store PENDING_COMMIT_TIMESTAMP on every mutation audit row across multi-region clusters';
  assert.equal(isLegacyTruncatedFingerprintMatch({ title: 'Store PENDING_COMMIT_TIMESTAMP...' }, full), true);
  assert.equal(isLegacyTruncatedFingerprintMatch({ title: 'Store PENDING_COMMIT_TIMESTAMP…' }, full), true);
  assert.equal(
    isLegacyTruncatedFingerprintMatch({ title: full.toLowerCase().replace(/_/g, ' ') }, full),
    true,
  );
  assert.equal(
    isLegacyTruncatedFingerprintMatch({ title: 'Completely different full title without ellipsis' }, full),
    false,
  );
});
