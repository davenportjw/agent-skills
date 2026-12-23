import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFederatedWorkGraph,
  closeWorkNodeInState,
  promoteWorkNodeToProposalInState,
  reconcileFederatedClosure,
  reopenWorkNodeInState,
  toggleMarkdownChecklistLine,
} from '../scripts/federated-backlog.mjs';
import { emptyState, readState, saveUserConfig, writeState } from '../scripts/ledger.mjs';
import { adoptProposal, runProposalRotSweep } from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempDir(prefix = 'spec-wg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTempGitRepo(name = 'demo-repo') {
  const base = makeTempDir('spec-wg-repo-');
  const repoDir = path.join(base, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  return { base, repoDir };
}

function commitAll(repoDir, message) {
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

async function listenEphemeral(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test('1. buildFederatedWorkGraph aggregates all 6 adapters, deduplicates across sources, and links AST/overlay', () => {
  const { base, repoDir } = makeTempGitRepo('alpha-app');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.speculative'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.cross-reviews', 'runs', 'rev-100'), { recursive: true });

    fs.writeFileSync(
      path.join(repoDir, 'src', 'auth.mjs'),
      [
        'export function refreshSessionToken(token) {',
        '  // TODO: add jitter backoff when rotating refresh tokens in auth flow',
        '  return token;',
        '}',
        '',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '## Auth Hardening',
        '- [ ] Harden OAuth PKCE callback validation in `src/auth.mjs` (`refreshSessionToken`)',
        '- [ ] Add rate limiter metrics export for API gateway',
        '',
        '```md',
        '- [ ] Fake fenced checklist item that must be ignored',
        '```',
        '',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(repoDir, '.speculative', 'backlog.json'),
      JSON.stringify({
        items: [
          {
            key: 'harden-oauth-pkce',
            title: 'Harden OAuth PKCE callback validation in src/auth.mjs',
            summary: 'Validate PKCE verifier and state nonce strictly.',
            files: ['src/auth.mjs'],
            priority: 1,
            status: 'todo',
          },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(repoDir, '.cross-reviews', 'runs', 'rev-100', 'review.md'),
      [
        '# Review',
        '## Non-Blocking Notes',
        '- Guard null cookie headers inside `src/auth.mjs` before signature parsing',
        '## Unverified Gaps',
        '- Verify concurrent refresh token rotation under burst traffic',
        '',
      ].join('\n'),
    );

    commitAll(repoDir, 'chore: initial fixture');

    const state = emptyState();
    state.backlog = {
      repos: {
        [repoDir]: {
          repoPath: repoDir,
          repoName: 'alpha-app',
          items: [
            {
              id: 'blk_oauth01',
              key: 'harden-oauth-pkce',
              title: 'Harden OAuth PKCE callback validation',
              summary: 'Tracked backlog duplicate of roadmap + manifest item',
              sourceDoc: 'ROADMAP.md',
              files: ['src/auth.mjs'],
              priority: 1,
              status: 'todo',
              source: 'doc',
            },
          ],
        },
      },
    };
    const config = {
      backlog: { enabled: true, registeredRepos: [{ path: repoDir, name: 'alpha-app' }] },
      ambientContext: { smartDocs: true, reviewDebt: true, astGraph: true },
    };

    const wg = buildFederatedWorkGraph({
      state,
      config,
      queryInsightsImpl: () => ({
        available: true,
        driftFindings: [
          {
            kind: 'broken_link',
            feature: 'OAuth Login',
            behavior: 'Rotate refresh token safely',
            detail: 'missing symbol oldRotate in src/auth.mjs',
            files: ['src/auth.mjs'],
          },
        ],
        untestedHighFanInHubs: [
          {
            name: 'refreshSessionToken',
            kind: 'Function',
            filePath: 'src/auth.mjs',
            startLine: 1,
            endLine: 4,
            fanIn: 5,
            complexity: 12,
            riskScore: 60,
          },
        ],
      }),
      queryFootprintImpl: (_rp, files) =>
        files.includes('src/auth.mjs')
          ? { available: true, upstreamCallers: ['a.mjs', 'b.mjs'], intentFeatures: ['OAuth Login'] }
          : null,
    });

    assert.equal(wg.repos.length, 1);
    assert.ok(wg.nodes.length >= 5, `expected >= 5 canonical nodes, got ${wg.nodes.length}`);

    // Fenced fake checklist must never appear
    assert.equal(
      wg.nodes.some((n) => /Fake fenced checklist/i.test(n.title)),
      false,
      'fenced checklist items must be ignored',
    );

    // Cross-source deduplication: backlog + manifest + ROADMAP.md merged into ONE canonical node
    const oauthNode = wg.nodes.find((n) => /Harden OAuth PKCE callback validation/i.test(n.title));
    assert.ok(oauthNode, 'expected deduplicated OAuth PKCE work node');
    assert.ok(oauthNode.sourceKinds.includes('backlog'));
    assert.ok(oauthNode.sourceKinds.includes('manifest'));
    assert.ok(oauthNode.sourceKinds.includes('doc'));
    assert.equal(oauthNode.priority, 1);
    assert.equal(oauthNode.intentFeature, 'OAuth Login');
    assert.equal(oauthNode.astFootprint?.externalCallers, 2);

    // Review debt, intent drift, AST hub, and code TODO all present
    assert.ok(wg.nodes.some((n) => n.sourceKinds.includes('review')));
    assert.ok(wg.nodes.some((n) => n.sourceKinds.includes('intent')));
    assert.ok(wg.nodes.some((n) => n.sourceKinds.includes('ast')));
    assert.ok(wg.nodes.some((n) => n.sourceKinds.includes('todo')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('2. toggleMarkdownChecklistLine enforces path/symlink/audit/dirty-file safety and preserves formatting', () => {
  const { base, repoDir } = makeTempGitRepo('md-safety');
  const outsideFile = path.join(base, 'outside.md');
  try {
    fs.writeFileSync(outsideFile, '- [ ] Secret outside checklist item\n');
    fs.mkdirSync(path.join(repoDir, '.cross-reviews', 'runs', 'rev-1'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.cross-reviews', 'runs', 'rev-1', 'review.md'),
      '- [ ] Historical audit artifact checkbox\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      [
        '# Plan',
        '```md',
        '- [ ] Ship zero-downtime migration script',
        '```',
        '  * [ ] Ship zero-downtime migration script',
        '- [ ] Add telemetry export endpoint',
        '',
      ].join('\r\n'),
    );
    fs.symlinkSync(outsideFile, path.join(repoDir, 'escape.md'));
    commitAll(repoDir, 'chore: add roadmap');

    // Blocks traversal, non-md, cross-review audit files, and escaping symlinks
    assert.equal(
      toggleMarkdownChecklistLine(repoDir, '../outside.md', 'Secret outside checklist item').code,
      'INVALID_PATH',
    );
    assert.equal(
      toggleMarkdownChecklistLine(repoDir, 'script.mjs', 'Something').code,
      'INVALID_PATH',
    );
    assert.equal(
      toggleMarkdownChecklistLine(repoDir, '.cross-reviews/runs/rev-1/review.md', 'Historical audit artifact checkbox')
        .code,
      'INVALID_PATH',
    );
    assert.equal(
      toggleMarkdownChecklistLine(repoDir, 'escape.md', 'Secret outside checklist item').code,
      'PATH_OUTSIDE_REPO',
    );

    // Clean toggle checks off ONLY the non-fenced item, preserving `*` bullet, indent, and CRLF
    const checkRes = toggleMarkdownChecklistLine(repoDir, 'ROADMAP.md', 'Ship zero-downtime migration script', {
      checked: true,
    });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.line, 5);
    const updatedRaw = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    assert.ok(updatedRaw.includes('\r\n'), 'must preserve CRLF');
    assert.ok(updatedRaw.includes('```md\r\n- [ ] Ship zero-downtime migration script\r\n```'), 'must not touch fenced line');
    assert.ok(updatedRaw.includes('  * [x] Ship zero-downtime migration script'), 'must check off real checklist item');

    // Now ROADMAP.md is dirty -> subsequent toggle without allowDirty MUST fail closed with DIRTY_FILE
    const dirtyRes = toggleMarkdownChecklistLine(repoDir, 'ROADMAP.md', 'Add telemetry export endpoint', {
      checked: true,
    });
    assert.equal(dirtyRes.ok, false);
    assert.equal(dirtyRes.code, 'DIRTY_FILE');

    // Commit and verify reopen flips `[x]` back to `[ ]`
    commitAll(repoDir, 'docs: check off migration item');
    const reopenRes = toggleMarkdownChecklistLine(repoDir, 'ROADMAP.md', 'Ship zero-downtime migration script', {
      checked: false,
    });
    assert.equal(reopenRes.ok, true);
    assert.ok(
      fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8').includes('  * [ ] Ship zero-downtime migration script'),
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('3. reconcileFederatedClosure auto-closes markdown checklists, backlog items, review debt, and redundant proposals from human commits', () => {
  const { base, repoDir } = makeTempGitRepo('reconcile-repo');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.cross-reviews', 'runs', 'rev-202'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'cache.mjs'), 'export function invalidateCacheEntry() { return true; }\n');
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      '# Roadmap\n\n- [ ] Add LRU eviction bounds to `src/cache.mjs` (`invalidateCacheEntry`)\n- [ ] Unrelated future milestone\n',
    );
    const reviewFilePath = path.join(repoDir, '.cross-reviews', 'runs', 'rev-202', 'review.md');
    const originalReviewContent = '# Review\n## Non-Blocking Notes\n- Clamp TTL jitter bounds in `src/cache.mjs` (`invalidateCacheEntry`)\n';
    fs.writeFileSync(reviewFilePath, originalReviewContent);
    commitAll(repoDir, 'chore: baseline');

    const config = {
      backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'reconcile-repo' }] },
      ambientContext: { smartDocs: true, reviewDebt: true, astGraph: false },
    };
    const state = emptyState();
    state.backlog = {
      repos: {
        [repoDir]: {
          repoPath: repoDir,
          repoName: 'reconcile-repo',
          items: [
            {
              id: 'blk_lru01',
              key: 'add-lru-eviction-bounds',
              title: 'Add LRU eviction bounds to src/cache.mjs',
              sourceDoc: 'ROADMAP.md',
              files: ['src/cache.mjs'],
              priority: 2,
              status: 'todo',
              source: 'doc',
            },
          ],
        },
      },
    };

    // Promote the LRU node to an open proposed card first so we verify stale cleanup too
    const wgBefore = buildFederatedWorkGraph({ state, config });
    const lruNode = wgBefore.nodes.find((n) => /LRU eviction bounds/i.test(n.title));
    assert.ok(lruNode);
    const promoted = promoteWorkNodeToProposalInState({ state, config, nodeId: lruNode.id });
    assert.equal(promoted.ok, true);

    // Now simulate a HUMAN commit touching src/cache.mjs and closing both the LRU item & review note
    fs.writeFileSync(
      path.join(repoDir, 'src', 'cache.mjs'),
      'export function invalidateCacheEntry(maxEntries = 128) { return maxEntries; }\n',
    );
    const commitSha = commitAll(
      repoDir,
      'feat(cache): add LRU eviction bounds and clamp TTL jitter in invalidateCacheEntry',
    );

    const rec = reconcileFederatedClosure({
      state: promoted.state,
      config,
      repoPaths: [repoDir],
    });

    assert.equal(rec.ok, true);
    assert.equal(rec.closedCount, 2);
    assert.equal(rec.markdownUpdatedCount, 1);
    assert.equal(rec.backlogMarkedDoneCount, 1);
    assert.equal(rec.staleProposalsCount, 1);

    // ROADMAP.md checkbox flipped cleanly to [x], unrelated item untouched
    const roadmapAfter = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    assert.ok(roadmapAfter.includes('- [x] Add LRU eviction bounds to `src/cache.mjs`'));
    assert.ok(roadmapAfter.includes('- [ ] Unrelated future milestone'));

    // Historical .cross-reviews/ review.md is NEVER mutated; closure lives in state.federatedClosure
    assert.equal(fs.readFileSync(reviewFilePath, 'utf8'), originalReviewContent);
    assert.equal(rec.state.federatedClosure.closedNodes[lruNode.id]?.commitSha, commitSha);
    assert.equal(rec.state.backlog.repos[repoDir].items[0].status, 'done');
    assert.equal(rec.state.proposals[0].status, 'stale');
    assert.equal(rec.state.proposals[0].invalidityCategory, 'already_implemented');

    // Rebuilding work graph now shows those 2 items in recentClosed and only the unrelated item open
    const wgAfter = buildFederatedWorkGraph({ state: rec.state, config });
    assert.equal(wgAfter.nodes.length, 1);
    assert.match(wgAfter.nodes[0].title, /Unrelated future milestone/i);
    assert.equal(wgAfter.recentClosed.length, 2);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('4. adoptProposal merge automatically triggers post-merge federated auto-closure & runProposalRotSweep reconciles human commits', async () => {
  const { base, repoDir } = makeTempGitRepo('merge-autoclose');
  const tmpCfg = makeTempDir('spec-wg-cfg-');
  const statePath = path.join(tmpCfg, 'state.json');
  const userConfigPath = path.join(tmpCfg, 'config.json');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'util.mjs'), 'export const v = 1;\n');
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      '# Roadmap\n\n- [ ] Add formatDuration helper in `src/util.mjs`\n- [ ] Add parseDuration helper in `src/util.mjs`\n',
    );
    const baseSha = commitAll(repoDir, 'chore: init');

    saveUserConfig(
      { backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'merge-autoclose' }] } },
      userConfigPath,
    );

    // Create a speculative branch with a clean commit implementing formatDuration
    execFileSync('git', ['checkout', '-b', 'spec/format-duration'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'util.mjs'),
      'export const v = 1;\nexport function formatDuration(ms) { return `${ms}ms`; }\n',
    );
    const branchHead = commitAll(repoDir, 'feat: add formatDuration helper');
    execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'ignore' });

    const initState = emptyState();
    const cfg = { backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'merge-autoclose' }] } };
    const wg0 = buildFederatedWorkGraph({ state: initState, config: cfg });
    const fmtNode = wg0.nodes.find((n) => /formatDuration/i.test(n.title));
    assert.ok(fmtNode);

    const prop = {
      id: 'prop_fmt01',
      fingerprint: `worknode:${repoDir}:${fmtNode.id}`,
      workNodeId: fmtNode.id,
      title: fmtNode.title,
      repoPath: repoDir,
      repoName: 'merge-autoclose',
      files: ['src/util.mjs'],
      targetFiles: ['src/util.mjs'],
      status: 'ready_branch',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      build: {
        repoRoot: repoDir,
        branch: 'spec/format-duration',
        baseBranch: 'main',
        baseCommit: baseSha,
        diffLines: 1,
        testExitCode: 0,
        mergeReadiness: {
          baseBranch: 'main',
          headCommit: branchHead,
          workingTreeClean: true,
          mergeable: true,
        },
      },
    };
    writeState({ ...initState, proposals: [prop] }, statePath);

    const adoptRes = adoptProposal('prop_fmt01', { statePath, userConfigPath });
    assert.equal(adoptRes.ok, true);
    assert.equal(adoptRes.merged, true);
    assert.equal(adoptRes.federatedClosure?.closedCount, 1);
    assert.equal(adoptRes.federatedClosure?.markdownUpdatedCount, 1);

    const mdAfterAdopt = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    assert.ok(mdAfterAdopt.includes('- [x] Add formatDuration helper in `src/util.mjs`'));
    assert.ok(mdAfterAdopt.includes('- [ ] Add parseDuration helper in `src/util.mjs`'));

    // Commit the checked-off ROADMAP.md + implement parseDuration in a human commit, then runProposalRotSweep
    fs.writeFileSync(
      path.join(repoDir, 'src', 'util.mjs'),
      'export const v = 1;\nexport function formatDuration(ms) { return `${ms}ms`; }\nexport function parseDuration(s) { return Number(s); }\n',
    );
    commitAll(repoDir, 'feat: add parseDuration helper in src/util.mjs');

    const rotRes = await runProposalRotSweep({ statePath, userConfigPath, force: true });
    assert.equal(rotRes.ok, true);
    const mdAfterRot = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    assert.ok(mdAfterRot.includes('- [x] Add parseDuration helper in `src/util.mjs`'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

test('5. HTTP API (/api/work-graph, promote, close, reopen, reconcile), CSRF, ETag 304, and CLI work-graph', async () => {
  const { base, repoDir } = makeTempGitRepo('http-wg-repo');
  const tmpCfg = makeTempDir('spec-wg-srv-');
  const statePath = path.join(tmpCfg, 'state.json');
  const userConfigPath = path.join(tmpCfg, 'config.json');
  const csrfToken = 'test-csrf-phase2';
  let server;
  let close;
  try {
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      '# Roadmap\n\n- [ ] Add webhook retry queue with exponential backoff\n',
    );
    commitAll(repoDir, 'chore: roadmap');

    saveUserConfig(
      { backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'http-wg-repo' }] } },
      userConfigPath,
    );
    writeState(emptyState(), statePath);

    const created = createSpeculativeServer({
      statePath,
      userConfigPath,
      csrfToken,
      ambient: false,
      reconcileOnStartup: false,
      includeDirtyGit: false,
    });
    server = created.server;
    close = created.close;
    const baseUrl = await listenEphemeral(server);

    // 1. GET /api/state includes slim workGraph nodes (omitting heavy technicalNotes/sources) and preserves 304 ETag stability
    const st1 = await fetch(`${baseUrl}/api/state`);
    assert.equal(st1.status, 200);
    const etag1 = st1.headers.get('etag');
    assert.ok(etag1);
    const view1 = await st1.json();
    assert.equal(view1.workGraph?.nodes?.length, 1);
    assert.equal(view1.workGraph.nodes[0].technicalNotes, undefined);
    assert.equal(view1.workGraph.nodes[0].sources, undefined);
    assert.ok(Array.isArray(view1.workGraph.nodes[0].sourceKinds));

    const st2 = await fetch(`${baseUrl}/api/state`, { headers: { 'If-None-Match': etag1 } });
    assert.equal(st2.status, 304);

    // 2. GET /api/work-graph with source filter
    const wgRes = await fetch(`${baseUrl}/api/work-graph?source=doc`);
    assert.equal(wgRes.status, 200);
    const wgBody = await wgRes.json();
    assert.equal(wgBody.ok, true);
    assert.equal(wgBody.nodes.length, 1);
    const nodeId = wgBody.nodes[0].id;

    // 3. CSRF guard blocks POST without token (403)
    const noCsrf = await fetch(`${baseUrl}/api/work-graph/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId }),
    });
    assert.equal(noCsrf.status, 403);

    // 4. Input validation rejects non-string nodeId (400) and non-git repoPath (400)
    const badId = await fetch(`${baseUrl}/api/work-graph/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({ nodeId: ['bad'] }),
    });
    assert.equal(badId.status, 400);

    const badRepo = await fetch(`${baseUrl}/api/work-graph/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({ repoPath: '/nonexistent/not-a-git-repo' }),
    });
    assert.equal(badRepo.status, 400);

    // 5. Promote -> deduplicated second promote
    const prom1 = await fetch(`${baseUrl}/api/work-graph/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({ nodeId }),
    });
    assert.equal(prom1.status, 200);
    const prom1Json = await prom1.json();
    assert.equal(prom1Json.ok, true);
    assert.equal(prom1Json.deduplicated, false);
    assert.equal(prom1Json.proposal.workNodeId, nodeId);

    const prom2 = await fetch(`${baseUrl}/api/work-graph/promote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({ nodeId }),
    });
    const prom2Json = await prom2.json();
    assert.equal(prom2Json.deduplicated, true);
    assert.equal(prom2Json.proposal.id, prom1Json.proposal.id);

    // 6. Close -> immediately reopen WITHOUT committing in between (self-written hash allows clean undo!)
    const closeRes = await fetch(`${baseUrl}/api/work-graph/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({ nodeId, reason: 'Completed manually' }),
    });
    assert.equal(closeRes.status, 200);
    const closeJson = await closeRes.json();
    assert.equal(closeJson.markdownCheckedOff.length, 1);
    assert.ok(fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8').includes('- [x] Add webhook retry queue'));

    const reopenRes = await fetch(`${baseUrl}/api/work-graph/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({ nodeId }),
    });
    assert.equal(reopenRes.status, 200);
    const reopenJson = await reopenRes.json();
    assert.equal(reopenJson.markdownReopened.length, 1);
    assert.ok(fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8').includes('- [ ] Add webhook retry queue'));

    // Reconcile right after reopen must NOT re-close the item!
    const recAfterReopen = await fetch(`${baseUrl}/api/work-graph/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({}),
    });
    assert.equal(recAfterReopen.status, 200);
    const recAfterJson = await recAfterReopen.json();
    assert.equal(recAfterJson.closedCount, 0);

    // Reject relative and unwatched repoPath on /api/work-graph/reconcile
    const relRepoRes = await fetch(`${baseUrl}/api/work-graph/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-speculative-csrf': csrfToken },
      body: JSON.stringify({ repoPath: '../../' }),
    });
    assert.equal(relRepoRes.status, 400);

    // 7. CLI `work-graph list --json` & `work-graph reconcile --json`
    const cliLines = [];
    const codeList = await runCli(['work-graph', 'list', '--json', '--state', statePath, '--config', userConfigPath], {
      stdout: (s) => cliLines.push(s),
      stderr: () => {},
      notify: false,
    });
    assert.equal(codeList, 0);
    const cliParsed = JSON.parse(cliLines.join('\n'));
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.nodes.length, 1);

    const recLines = [];
    const codeRec = await runCli(
      ['work-graph', 'reconcile', '--json', '--state', statePath, '--config', userConfigPath],
      { stdout: (s) => recLines.push(s), stderr: () => {}, notify: false },
    );
    assert.equal(codeRec, 0);
    const recParsed = JSON.parse(recLines.join('\n'));
    assert.equal(recParsed.ok, true);
    assert.ok(readState(statePath).federatedClosure.lastReconcileAt);
  } finally {
    if (close) await close();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

test('6. UI index.html preserves Backlog tab/panel landmarks, uses postJson (zero apiPost), zero innerHTML, and parses inline JS cleanly', () => {
  const htmlPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'ui', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.match(html, /id="tab-backlog"/);
  assert.match(html, /id="backlog-pane"/);
  assert.match(html, /id="wg-node-list"/);
  assert.match(html, /id="btn-wg-reconcile"/);
  assert.match(html, /id="wg-closed-section"/);
  assert.doesNotMatch(html, /\bapiPost\s*\(/, 'UI must call postJson, never undefined apiPost');
  assert.match(html, /postJson\('\/api\/work-graph\/reconcile'/);
  assert.match(html, /postJson\('\/api\/work-graph\/promote'/);
  assert.match(html, /postJson\('\/api\/work-graph\/close'/);
  assert.match(html, /postJson\('\/api\/work-graph\/reopen'/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'expected inline script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]));
});

test('7. Regression: docs-only authoring commits never auto-close themselves, reopen sticks across reconciles, and human dirty edits fail closed on reopen', () => {
  const { base, repoDir } = makeTempGitRepo('regression-reconcile');
  try {
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      '# Roadmap\n\n- [ ] Add pagination to the users table\n- [ ] Add rate limit headers to public API\n',
    );
    commitAll(repoDir, 'docs(roadmap): add pagination to the users table');

    const config = {
      backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'regression-reconcile' }] },
      ambientContext: { smartDocs: true, reviewDebt: false, astGraph: false },
    };
    const state0 = emptyState();

    // Reconcile immediately after authoring ROADMAP.md must close 0 items!
    const rec0 = reconcileFederatedClosure({ state: state0, config, repoPaths: [repoDir] });
    assert.equal(rec0.closedCount, 0);
    assert.ok(fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8').includes('- [ ] Add pagination to the users table'));

    // Close BOTH items back-to-back without committing -> selfWrittenFileHashes allows second write-back cleanly!
    const wg0 = buildFederatedWorkGraph({ state: rec0.state, config });
    assert.equal(wg0.nodes.length, 2);
    const close1 = closeWorkNodeInState({ state: rec0.state, config, nodeId: wg0.nodes[0].id });
    assert.equal(close1.ok, true);
    assert.equal(close1.markdownCheckedOff.length, 1);

    const close2 = closeWorkNodeInState({ state: close1.state, config, nodeId: wg0.nodes[1].id });
    assert.equal(close2.ok, true);
    assert.equal(close2.markdownCheckedOff.length, 1);
    assert.equal(close2.skippedDirtyFiles.length, 0);

    // Now simulate a REAL human edit appended to ROADMAP.md -> reopen MUST fail closed with DIRTY_FILE instead of vanishing!
    fs.appendFileSync(path.join(repoDir, 'ROADMAP.md'), '\nHuman WIP notes in progress...\n');
    const blockedReopen = reopenWorkNodeInState({ state: close2.state, nodeId: wg0.nodes[0].id });
    assert.equal(blockedReopen.ok, false);
    assert.equal(blockedReopen.code, 'DIRTY_FILE');
    assert.ok(close2.state.federatedClosure.closedNodes[wg0.nodes[0].id], 'node must stay in closed ledger when reopen fails closed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('8. Regression: code TODOs are never auto-closed by authoring or unrelated edits, and duplicate checklist lines are both checked off', () => {
  const { base, repoDir } = makeTempGitRepo('todo-dup-guard');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'orders.js'),
      'export function loadOrders() {\n  // TODO: add caching to loadOrders results\n  return [];\n}\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'src', 'app.js'),
      '// TODO: handle network timeout in fetchUser helper\nexport function fetchUser() { return null; }\n',
    );
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      '# Plan\n\n- [ ] Add CSV export to the reports page\n- [ ] Add CSV export to the reports page\n',
    );
    commitAll(repoDir, 'feat: add loadOrders (caching results to follow)');

    const config = {
      backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'todo-dup-guard' }] },
      ambientContext: { smartDocs: true, reviewDebt: false, astGraph: false },
    };

    // Reconcile right after committing TODOs must close 0 items (TODOs still live in files!)
    const rec1 = reconcileFederatedClosure({ state: emptyState(), config, repoPaths: [repoDir] });
    assert.equal(rec1.closedCount, 0);

    // Unrelated edit to src/app.js leaving TODO intact must NOT close the TODO
    fs.appendFileSync(path.join(repoDir, 'src', 'app.js'), '// tidy helper note\n');
    commitAll(repoDir, 'refactor: tidy fetchUser network helper');
    const rec2 = reconcileFederatedClosure({ state: rec1.state, config, repoPaths: [repoDir] });
    assert.equal(rec2.closedCount, 0);

    // Closing the deduplicated CSV export node checks off BOTH duplicate checklist lines in ROADMAP.md
    const wg = buildFederatedWorkGraph({ state: rec2.state, config });
    const csvNode = wg.nodes.find((n) => /Add CSV export/i.test(n.title));
    assert.ok(csvNode);
    assert.equal(csvNode.sources.filter((s) => s.kind === 'doc').length, 2);

    const closed = closeWorkNodeInState({ state: rec2.state, config, nodeId: csvNode.id });
    assert.equal(closed.ok, true);
    assert.equal(closed.markdownCheckedOff.length, 2);
    const mdAfter = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    assert.equal((mdAfter.match(/- \[x\] Add CSV export to the reports page/g) || []).length, 2);
    assert.equal((mdAfter.match(/- \[ \] Add CSV export to the reports page/g) || []).length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('9. Regression: mixed ROADMAP+FIXME items do not close while FIXME stays in code, close cleanly once FIXME is removed, and explicit wn_ ref closes TODO', () => {
  const { base, repoDir } = makeTempGitRepo('mixed-todo-guard');
  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'app.js'),
      [
        '// TODO: handle network timeout in fetchUser helper',
        '// FIXME: rate limit the login endpoint',
        'export function loginEndpoint() { return true; }',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      '# Roadmap\n\n- [ ] Rate limit the login endpoint\n',
    );
    commitAll(repoDir, 'chore: seed mixed roadmap and fixme');

    const config = {
      backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'mixed-todo-guard' }] },
      ambientContext: { smartDocs: true, reviewDebt: false, astGraph: false },
    };

    // Baseline reconcile sets watermark without closing anything
    const rec0 = reconcileFederatedClosure({ state: emptyState(), config, repoPaths: [repoDir] });
    assert.equal(rec0.closedCount, 0);

    // Unrelated edit to src/app.js leaving FIXME intact MUST NOT close the mixed ROADMAP+FIXME node!
    fs.appendFileSync(path.join(repoDir, 'src', 'app.js'), '// login endpoint wiring\n');
    commitAll(repoDir, 'refactor: login endpoint wiring cleanup');
    const rec1 = reconcileFederatedClosure({ state: rec0.state, config, repoPaths: [repoDir] });
    assert.equal(rec1.closedCount, 0);
    assert.ok(fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8').includes('- [ ] Rate limit the login endpoint'));

    // Explicit wn_ reference in commit message closes a TODO-only node even while the TODO is still present
    const wgMid = buildFederatedWorkGraph({ state: rec1.state, config });
    const todoOnly = wgMid.nodes.find((n) => /network timeout/i.test(n.title));
    assert.ok(todoOnly);
    fs.writeFileSync(path.join(repoDir, 'src', 'other.js'), 'export const ok = true;\n');
    commitAll(repoDir, `chore: prep network timeout tracking (refs ${todoOnly.id})`);
    const recRef = reconcileFederatedClosure({ state: rec1.state, config, repoPaths: [repoDir] });
    assert.equal(recRef.closedCount, 1);
    assert.equal(recRef.closedNodes[0].nodeId, todoOnly.id);
    assert.equal(recRef.closedNodes[0].closedBy, 'commit_ref');

    // Remove FIXME and ship the rate limiter -> now mixed ROADMAP item closes cleanly and checks off ROADMAP.md!
    fs.writeFileSync(
      path.join(repoDir, 'src', 'app.js'),
      'export function loginEndpoint(limit = 60) { return limit; }\n',
    );
    commitAll(repoDir, 'feat: rate limit the login endpoint');
    const rec2 = reconcileFederatedClosure({ state: recRef.state, config, repoPaths: [repoDir] });
    assert.equal(rec2.closedCount, 1);
    assert.equal(rec2.markdownUpdatedCount, 1);
    assert.ok(fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8').includes('- [x] Rate limit the login endpoint'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('10. Regression: large checklist docs (>12/file) and checklist docs past LLM char budget are fully harvested while artifacts/ checklists are skipped', () => {
  const { base, repoDir } = makeTempGitRepo('large-checklist-repo');
  try {
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'artifacts', 'ratings', '20261213-run'), { recursive: true });

    // 6 long narrative docs with 0 checkboxes that exhaust the 24KB LLM excerpt budget
    const filler = 'Narrative architecture overview without checkboxes. '.repeat(140);
    for (const name of ['STATUS.md', 'SWARM_PLAN.md', 'ROADMAP.md', 'HANDOFF.md', 'PLAN.md', 'TODO.md']) {
      fs.writeFileSync(path.join(repoDir, 'docs', name), `# ${name}\n\n${filler}\n`);
    }

    // Large launch checklist (30 distinct open items, exceeding old 12/file cap, including backticked secret names)
    const launchTopics = [
      '**`turflight-jwt-secret`** (`TURFLIGHT_JWT_SECRET`): Generate fresh random hex signing token',
      '**`turflight-auth-bridge-secret`** (`TURFLIGHT_AUTH_BRIDGE_SECRET`): Generate isolated bridge HMAC secret',
      '**`turflight-bar-claim-secret`** (`TURFLIGHT_BAR_CLAIM_SECRET`): Generate bar claim verification secret',
      '**Verify Strictly 1-Level Subdomains (`*.turflight.com`):** Confirm only 1-level hosts',
      '**Sign in with Apple (`apple.com`):** Configure Services ID and key rotation',
    ];
    const launchLines = [
      '# Production Launch Checklist',
      '',
      '## 1. Core Secrets (`turflight-cloud`, [guide](docs/guide.md))',
      ...launchTopics.map((t) => `- [ ] ${t}`),
    ];
    for (let i = 6; i <= 30; i += 1) {
      launchLines.push(`- [ ] Launch gate cluster step item_${String(i).padStart(3, '0')} verifying subsystem_${String(i).padStart(3, '0')}`);
    }
    fs.writeFileSync(path.join(repoDir, 'docs', 'PRODUCTION_LAUNCH_CHECKLIST.md'), launchLines.join('\n') + '\n');

    // Second checklist file ranked past the first 6 narrative docs
    const secLines = ['# Pre-Production Device Security', ''];
    for (let i = 1; i <= 8; i += 1) {
      secLines.push(`- [ ] Rotate hardware signing credential stage_${String(i).padStart(3, '0')} on enclave_${String(i).padStart(3, '0')}`);
    }
    fs.writeFileSync(path.join(repoDir, 'docs', 'PRE_PRODUCTION_DEVICE_SECURITY.md'), secLines.join('\n') + '\n');

    // Master backlog doc should also receive priority 2 (not buried at priority 3)
    const backlogLines = ['# Master Backlog', ''];
    for (let i = 1; i <= 15; i += 1) {
      backlogLines.push(`- [ ] Ship gameplay polish milestone_${String(i).padStart(3, '0')} in arena_${String(i).padStart(3, '0')}`);
    }
    fs.writeFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), backlogLines.join('\n') + '\n');

    // Ephemeral rating artifact checklist must NOT pollute the live backlog
    fs.writeFileSync(
      path.join(repoDir, 'artifacts', 'ratings', '20261213-run', 'council_grader_bar.md'),
      '# Council Rubric\n- [ ] Historical snapshot grader check that must stay excluded\n',
    );

    commitAll(repoDir, 'chore: seed large checklist docs');

    const config = {
      backlog: { enabled: true, registeredRepos: [{ path: repoDir, name: 'large-checklist-repo' }] },
      ambientContext: { smartDocs: true, reviewDebt: false, astGraph: false },
    };

    const wg = buildFederatedWorkGraph({ state: emptyState(), config, includeTodos: false, includeAstFootprints: false });
    assert.equal(wg.counts.total, 53, `expected all 30 + 8 + 15 = 53 doc checklists, got ${wg.counts.total}`);
    assert.equal(wg.nodes.length, 53);
    assert.equal(wg.counts.returned, 53);
    assert.equal(wg.counts.truncated, 0);

    // Leading bold+backtick checklist titles and bold spans containing `*` must stay clean
    const jwtNode = wg.nodes.find((n) => /turflight-jwt-secret/i.test(n.title));
    assert.ok(jwtNode, 'expected turflight-jwt-secret node');
    assert.match(jwtNode.title, /Generate fresh random hex signing token/i);
    assert.doesNotMatch(jwtNode.title, /`/);
    assert.doesNotMatch(jwtNode.summary, /`|\[guide\]\(/, 'heading summary must strip raw markdown links and backticks');
    assert.ok(wg.nodes.some((n) => /turflight-auth-bridge-secret/i.test(n.title)), 'distinct secret lines must not falsely merge');
    const subdomainNode = wg.nodes.find((n) => /Verify Strictly 1-Level Subdomains/i.test(n.title));
    assert.ok(subdomainNode);
    assert.doesNotMatch(subdomainNode.title, /\*\*/, 'bold markers wrapping wildcard asterisks must be stripped');
    assert.ok(wg.nodes.some((n) => /Sign in with Apple/i.test(n.title)));

    // Every item from all 3 docs is present and none from artifacts/
    assert.equal(wg.nodes.filter((n) => n.sources.some((s) => s.file === 'docs/PRODUCTION_LAUNCH_CHECKLIST.md')).length, 30);
    assert.equal(wg.nodes.filter((n) => n.sources.some((s) => s.file === 'docs/PRE_PRODUCTION_DEVICE_SECURITY.md')).length, 8);
    assert.equal(wg.nodes.filter((n) => n.sources.some((s) => s.file === 'docs/BACKLOG.md')).length, 15);
    assert.equal(
      wg.nodes.some((n) => /Historical snapshot grader check/i.test(n.title)),
      false,
      'artifacts/ checklists must not pollute the federated backlog',
    );

    // docs/BACKLOG.md items receive priority 2
    const backlogSample = wg.nodes.find((n) => n.sources.some((s) => s.file === 'docs/BACKLOG.md'));
    assert.equal(backlogSample?.priority, 2);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('11. Regression: multi-repo graphs >80 nodes return all nodes without starving any repo, fair round-robin when capped, and promote/close/API work past index 80', async () => {
  const { base: baseA, repoDir: repoA } = makeTempGitRepo('alpha-big');
  const { base: baseB, repoDir: repoB } = makeTempGitRepo('turflight-sim');
  const tmpCfg = makeTempDir('spec-wg-big-');
  const statePath = path.join(tmpCfg, 'state.json');
  const userConfigPath = path.join(tmpCfg, 'config.json');
  let close;
  try {
    // Repo A: 60 distinct checklist items
    const linesA = ['# Roadmap A', ''];
    for (let i = 1; i <= 60; i += 1) {
      linesA.push(`- [ ] Alpha pipeline module_${String(i).padStart(3, '0')} ingestion handler_${String(i).padStart(3, '0')}`);
    }
    fs.writeFileSync(path.join(repoA, 'ROADMAP.md'), linesA.join('\n') + '\n');
    commitAll(repoA, 'chore: seed alpha-big');

    // Repo B: 60 distinct checklist items (total 120 > legacy 80 cap)
    const linesB = ['# Backlog B', ''];
    for (let i = 1; i <= 60; i += 1) {
      linesB.push(`- [ ] Turflight arena scene_${String(i).padStart(3, '0')} lighting pass_${String(i).padStart(3, '0')}`);
    }
    fs.writeFileSync(path.join(repoB, 'BACKLOG.md'), linesB.join('\n') + '\n');
    commitAll(repoB, 'chore: seed turflight-sim');

    const config = {
      backlog: {
        enabled: true,
        autoCloseMarkdown: true,
        registeredRepos: [
          { path: repoA, name: 'alpha-big' },
          { path: repoB, name: 'turflight-sim' },
        ],
      },
      ambientContext: { smartDocs: true, reviewDebt: false, astGraph: false },
    };
    saveUserConfig(config, userConfigPath);
    writeState(emptyState(), statePath);

    // 1. Default build returns all 120 nodes (zero truncation!)
    const wgAll = buildFederatedWorkGraph({ state: emptyState(), config, includeTodos: false, includeAstFootprints: false });
    assert.equal(wgAll.counts.total, 120);
    assert.equal(wgAll.counts.returned, 120);
    assert.equal(wgAll.counts.truncated, 0);
    assert.equal(wgAll.nodes.length, 120);
    assert.equal(wgAll.nodes.filter((n) => n.repoName === 'turflight-sim').length, 60);

    // 2. Explicit small cap (maxNodes=20) selects fairly round-robin (10 per repo, never starving repoB)
    const wgCapped = buildFederatedWorkGraph({
      state: emptyState(),
      config,
      includeTodos: false,
      includeAstFootprints: false,
      maxNodes: 20,
    });
    assert.equal(wgCapped.counts.total, 120);
    assert.equal(wgCapped.counts.returned, 20);
    assert.equal(wgCapped.counts.truncated, 100);
    assert.equal(wgCapped.nodes.length, 20);
    assert.equal(wgCapped.nodes.filter((n) => n.repoName === 'alpha-big').length, 10);
    assert.equal(wgCapped.nodes.filter((n) => n.repoName === 'turflight-sim').length, 10);

    // 3. HTTP GET /api/work-graph?repo=turflight-sim returns all 60 nodes for that repo
    const created = createSpeculativeServer({
      statePath,
      userConfigPath,
      csrfToken: 'csrf-big',
      ambient: false,
      reconcileOnStartup: false,
      includeDirtyGit: false,
      includeWorkGraphTodos: false,
      includeWorkGraphAstFootprints: false,
    });
    close = created.close;
    const baseUrl = await listenEphemeral(created.server);
    const res = await fetch(`${baseUrl}/api/work-graph?repo=turflight-sim`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.nodes.length, 60);
    assert.ok(body.nodes.every((n) => n.repoName === 'turflight-sim'));

    // 4. Promote and close succeed even on the 120th node (past legacy index 80)
    const lastNode = wgAll.nodes[wgAll.nodes.length - 1];
    const promoted = promoteWorkNodeToProposalInState({ state: emptyState(), config, nodeId: lastNode.id });
    assert.equal(promoted.ok, true);
    assert.equal(promoted.proposal.workNodeId, lastNode.id);

    const closed = closeWorkNodeInState({ state: promoted.state, config, nodeId: lastNode.id });
    assert.equal(closed.ok, true);
    assert.equal(closed.markdownCheckedOff.length, 1);
  } finally {
    if (close) await close();
    fs.rmSync(baseA, { recursive: true, force: true });
    fs.rmSync(baseB, { recursive: true, force: true });
    fs.rmSync(tmpCfg, { recursive: true, force: true });
  }
});

test('12. Regression: UI Backlog tab computes repo-scoped source filter counts, resets pagination on filter switch, and uses content-visibility safely', () => {
  const htmlPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'ui', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.match(html, /const WG_DEFAULT_VISIBLE_LIMIT = 100;/);
  assert.match(html, /const repoScopedNodes = activeWgRepoFilter/);
  assert.match(html, /all: repoScopedNodes\.length/);
  assert.match(html, /doc: repoScopedNodes\.filter\(\(n\) => matchesWgSourceFilter\(n, 'doc'\)\)\.length/);
  assert.match(html, /\.wg-node-card-deferred\s*\{[\s\S]*?content-visibility:\s*auto;[\s\S]*?contain-intrinsic-size:/);
  assert.match(html, /Show all \(\$\{filtered\.length\}\)/);
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
});
