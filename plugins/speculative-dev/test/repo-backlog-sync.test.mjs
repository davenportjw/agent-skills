import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CANONICAL_MANIFEST_REL_PATH,
  appendRepoMarkdownBacklogItem,
  buildFederatedWorkGraph,
  closeWorkNodeInState,
  detectRepoSharedBacklog,
  discoverRepoBacklogTargets,
  removeRepoBacklogManifestItem,
  reopenWorkNodeInState,
  updateRepoBacklogManifestItem,
  upsertRepoBacklogManifestItem,
  validateRepoRelativeMarkdownPath,
} from '../scripts/federated-backlog.mjs';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import { readState, writeState } from '../scripts/ledger.mjs';
import {
  addBacklogItem,
  registerBacklogRepo,
  removeBacklogItem,
  updateBacklogItem,
} from '../scripts/runner.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';

function makeTempDir(prefix = 'spec-rbs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTempGitRepo(name = 'demo-repo') {
  const base = makeTempDir('spec-rbs-repo-');
  const repoDir = path.join(base, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`);
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return { base, repoDir };
}

function commitAll(repoDir, message) {
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function makeTempPaths() {
  const dir = makeTempDir('spec-rbs-state-');
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

test('1. Repo manifest writer creates self-describing .speculative/backlog.json, upserts cleanly, and enforces safety guards', () => {
  const { base, repoDir } = makeTempGitRepo('manifest-repo');
  const outsideFile = path.join(base, 'outside.json');
  fs.writeFileSync(outsideFile, '{"items":[]}\n');
  try {
    const first = upsertRepoBacklogManifestItem(repoDir, {
      title: 'Add webhook dead-letter replay queue',
      summary: 'Store failed deliveries and support replay.',
      technicalNotes: 'Persist payload + retry count in SQLite.',
      files: ['src/webhooks.mjs'],
      priority: 1,
    });
    assert.equal(first.ok, true);
    assert.equal(first.created, true);
    assert.equal(first.relPath, CANONICAL_MANIFEST_REL_PATH);
    assert.equal(first.tracked, false);
    assert.equal(first.ignored, false);

    const parsed1 = JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8'));
    assert.equal(parsed1.version, 1);
    assert.match(parsed1.description, /Shared repository backlog/i);
    assert.equal(parsed1.items.length, 1);
    assert.equal(parsed1.items[0].priority, 1);
    assert.equal(parsed1.items[0].status, 'todo');

    // Upsert by same title updates existing item in place without duplicating
    const second = upsertRepoBacklogManifestItem(repoDir, {
      title: 'Add webhook dead-letter replay queue',
      priority: 2,
      status: 'in_progress',
    });
    assert.equal(second.ok, true);
    assert.equal(second.updated, true);
    const parsed2 = JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8'));
    assert.equal(parsed2.items.length, 1);
    assert.equal(parsed2.items[0].status, 'in_progress');
    assert.equal(parsed2.items[0].priority, 2);

    // Dirty-file guard blocks automatic update when uncommitted human edit diverges from self hash
    fs.appendFileSync(path.join(repoDir, '.speculative', 'backlog.json'), '\n');
    const blocked = updateRepoBacklogManifestItem(
      repoDir,
      { key: parsed2.items[0].key },
      { status: 'done' },
      { allowDirty: false, expectedSelfHash: second.fileHash },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'DIRTY_FILE');

    // Commit manifest -> clean update & remove succeed
    commitAll(repoDir, 'chore: check in shared backlog manifest');
    const upd = updateRepoBacklogManifestItem(repoDir, { key: parsed2.items[0].key }, { status: 'done' });
    assert.equal(upd.ok, true);
    assert.equal(upd.tracked, true);
    assert.equal(upd.status, 'done');

    const rem = removeRepoBacklogManifestItem(
      repoDir,
      { key: parsed2.items[0].key },
      { allowDirty: false, expectedSelfHash: upd.fileHash },
    );
    assert.equal(rem.ok, true);
    const parsed3 = JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8'));
    assert.equal(parsed3.items.length, 0);

    // Malformed JSON fails closed (never silently overwritten)
    fs.writeFileSync(path.join(repoDir, '.speculative', 'backlog.json'), '{not-valid-json');
    const badJson = upsertRepoBacklogManifestItem(repoDir, { title: 'Should fail closed on bad JSON' });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.code, 'INVALID_MANIFEST');

    // Symlinked manifest fails closed
    fs.unlinkSync(path.join(repoDir, '.speculative', 'backlog.json'));
    fs.symlinkSync(outsideFile, path.join(repoDir, '.speculative', 'backlog.json'));
    const symFail = upsertRepoBacklogManifestItem(repoDir, { title: 'Should fail closed on symlink' });
    assert.equal(symFail.ok, false);
    assert.equal(symFail.code, 'UNSAFE_FILE');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('2. Repo markdown writer creates docs/BACKLOG.md, appends cleanly into sections, deduplicates, and rejects unsafe paths', () => {
  const { base, repoDir } = makeTempGitRepo('md-backlog-repo');
  try {
    // Reject unsafe paths upfront
    assert.equal(validateRepoRelativeMarkdownPath(repoDir, '../escape.md').ok, false);
    assert.equal(validateRepoRelativeMarkdownPath(repoDir, '/tmp/abs.md').ok, false);
    assert.equal(validateRepoRelativeMarkdownPath(repoDir, '.cross-reviews/runs/x/review.md').ok, false);
    assert.equal(validateRepoRelativeMarkdownPath(repoDir, 'notes.txt').ok, false);

    // Default target creates docs/BACKLOG.md with clear agent header
    const created = appendRepoMarkdownBacklogItem(repoDir, '', {
      title: 'Add health check endpoint for worker pool',
      technicalNotes: 'Return JSON readiness payload on GET /healthz',
    });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(created.relPath, 'docs/BACKLOG.md');
    const md1 = fs.readFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), 'utf8');
    assert.match(md1, /Shared repository backlog/i);
    assert.ok(md1.includes('- [ ] Add health check endpoint for worker pool'));
    assert.ok(md1.includes('  - Return JSON readiness payload on GET /healthz'));

    // Duplicate add deduplicates cleanly without double line
    const dup = appendRepoMarkdownBacklogItem(repoDir, 'docs/BACKLOG.md', {
      title: 'Add health check endpoint for worker pool',
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.deduplicated, true);
    const mdAfterDup = fs.readFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), 'utf8');
    assert.equal((mdAfterDup.match(/- \[ \] Add health check endpoint/g) || []).length, 1);

    // 2nd and 3rd consecutive items into self-created docs/BACKLOG.md MUST land in order UNDER `## Open` (never under `# Backlog` title!)
    const second = appendRepoMarkdownBacklogItem(repoDir, 'docs/BACKLOG.md', {
      title: 'Migrate config loader to strict schema',
      technicalNotes: 'Validate nested fields on load',
    });
    const third = appendRepoMarkdownBacklogItem(repoDir, 'docs/BACKLOG.md', {
      title: 'Document deployment rollback steps',
    });
    assert.equal(second.ok, true);
    assert.equal(third.ok, true);
    const mdSeq = fs.readFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), 'utf8');
    const idxOpenHeading = mdSeq.indexOf('## Open');
    const idx1 = mdSeq.indexOf('- [ ] Add health check endpoint for worker pool');
    const idx2 = mdSeq.indexOf('- [ ] Migrate config loader to strict schema');
    const idx3 = mdSeq.indexOf('- [ ] Document deployment rollback steps');
    assert.ok(idxOpenHeading > 0, 'Expected ## Open section heading');
    assert.ok(
      idxOpenHeading < idx1 && idx1 < idx2 && idx2 < idx3,
      `Expected all 3 items in chronological order under ## Open:\n${mdSeq}`,
    );

    // Existing file starting with H1 `# Backlog` followed by H2 `## Backlog` MUST insert under `## Backlog`, NOT under `# Backlog`!
    fs.writeFileSync(
      path.join(repoDir, 'BACKLOG.md'),
      '# Backlog\n\n## Backlog\n\n- [ ] Fix flaky login test\n',
    );
    const h1h2Res = appendRepoMarkdownBacklogItem(repoDir, 'BACKLOG.md', {
      title: 'Add session timeout telemetry',
    });
    assert.equal(h1h2Res.ok, true);
    const h1h2Md = fs.readFileSync(path.join(repoDir, 'BACKLOG.md'), 'utf8');
    const idxH2 = h1h2Md.indexOf('## Backlog');
    const idxExist = h1h2Md.indexOf('- [ ] Fix flaky login test');
    const idxAdded = h1h2Md.indexOf('- [ ] Add session timeout telemetry');
    assert.ok(
      idxH2 < idxExist && idxExist < idxAdded,
      `Expected new item under ## Backlog after existing item:\n${h1h2Md}`,
    );

    // Appending into a brand-new ROADMAP.md derives `# Roadmap` heading instead of `# Backlog`
    const newRoad = appendRepoMarkdownBacklogItem(repoDir, 'ROADMAP.md', {
      title: 'Add Prometheus histogram buckets',
    });
    assert.equal(newRoad.ok, true);
    assert.equal(newRoad.created, true);
    const createdRoadMd = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    assert.ok(createdRoadMd.startsWith('# Roadmap\n'), `Expected # Roadmap H1, got:\n${createdRoadMd}`);

    // Appending into existing ROADMAP.md under ## Backlog inserts inside section
    fs.writeFileSync(
      path.join(repoDir, 'ROADMAP.md'),
      '# Roadmap\n\n## Backlog\n\n- [ ] Ship initial telemetry exporter\n\n## Completed\n\n- [x] Init repo\n',
    );
    const roadRes = appendRepoMarkdownBacklogItem(repoDir, 'ROADMAP.md', {
      title: 'Add Prometheus histogram buckets',
    });
    assert.equal(roadRes.ok, true);
    assert.equal(roadRes.created, false);
    const roadMd = fs.readFileSync(path.join(repoDir, 'ROADMAP.md'), 'utf8');
    const idxNew = roadMd.indexOf('- [ ] Add Prometheus histogram buckets');
    const idxCompleted = roadMd.indexOf('## Completed');
    assert.ok(idxNew > 0 && idxNew < idxCompleted, 'New item should be inserted inside ## Backlog before ## Completed');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('2b. Regression: merged manifest+backlog notes never duplicate and similar titles in same markdown file never cross-close', () => {
  const { base, repoDir } = makeTempGitRepo('exact-merge-guard');
  const paths = makeTempPaths();
  try {
    const cfg = { statePath: paths.statePath, userConfigPath: paths.userConfigPath };
    registerBacklogRepo(repoDir, cfg);

    // 1. Add item with notes to manifest -> merged node must carry the note ONCE (never doubled)
    const noteItem = addBacklogItem(
      repoDir,
      {
        title: 'Rotate staging API keys',
        technicalNotes: 'Use secret manager versions',
        writeToRepo: 'both',
      },
      cfg,
    );
    assert.equal(noteItem.ok, true);

    // 2. Add two similarly named items sharing 2-of-3 words ("Markdown target item" vs "Both target item")
    const mdOnly = addBacklogItem(
      repoDir,
      { title: 'Markdown target item', writeToRepo: 'markdown' },
      cfg,
    );
    assert.equal(mdOnly.ok, true);

    const bothItem = addBacklogItem(
      repoDir,
      { title: 'Both target item', writeToRepo: 'both' },
      cfg,
    );
    assert.equal(bothItem.ok, true);

    const config = {
      backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'exact-merge-guard' }] },
      ambientContext: { smartDocs: true, reviewDebt: false, astGraph: false },
    };
    const wg = buildFederatedWorkGraph({ state: bothItem.state, config });

    const rotateNode = wg.nodes.find((n) => n.title === 'Rotate staging API keys');
    assert.ok(rotateNode);
    const noteOccurrences = (rotateNode.technicalNotes.match(/Use secret manager versions/g) || []).length;
    assert.equal(noteOccurrences, 1, `Expected note once, got: ${rotateNode.technicalNotes}`);

    const mdNode = wg.nodes.find((n) => n.title === 'Markdown target item');
    const bothNode = wg.nodes.find((n) => n.title === 'Both target item');
    assert.ok(mdNode, 'Expected Markdown target item node');
    assert.ok(bothNode, 'Expected Both target item node');
    assert.equal(mdNode.sources.filter((s) => s.kind === 'doc').length, 1, 'Markdown node must not steal Both node line');
    assert.equal(bothNode.sources.filter((s) => s.kind === 'doc').length, 1, 'Both node must own its own markdown line');
    assert.equal(bothNode.sources.filter((s) => s.kind === 'manifest').length, 1);

    // Closing "Markdown target item" MUST tick off ONLY "Markdown target item", leaving "Both target item" open!
    const closed = closeWorkNodeInState({ state: bothItem.state, config, nodeId: mdNode.id });
    assert.equal(closed.ok, true);
    const mdText = fs.readFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), 'utf8');
    assert.ok(mdText.includes('- [x] Markdown target item'));
    assert.ok(mdText.includes('- [ ] Both target item'), `Both target item must remain unchecked:\n${mdText}`);
    const manifestJson = JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8'));
    const bothManifest = manifestJson.items.find((i) => i.title === 'Both target item');
    assert.equal(bothManifest.status, 'todo');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('3. End-to-end repo-backed backlog items deduplicate cleanly (including short titles) and sync bidirectionally on close, reopen, update, and remove', () => {
  const { base, repoDir } = makeTempGitRepo('sync-e2e-repo');
  const paths = makeTempPaths();
  try {
    const cfg = { statePath: paths.statePath, userConfigPath: paths.userConfigPath };

    // autoWatch: false (default) still rejects unwatched repo
    const blocked = addBacklogItem(repoDir, { title: 'Unwatched reject check', writeToRepo: 'manifest' }, cfg);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'NOT_FOUND');

    // autoWatch: true registers and writes BOTH manifest + markdown in one go
    const added = addBacklogItem(
      repoDir,
      {
        title: 'Fix UI',
        technicalNotes: 'Tighten mobile padding in backlog composer.',
        priority: 1,
        writeToRepo: 'both',
        autoWatch: true,
      },
      cfg,
    );
    assert.equal(added.ok, true);
    assert.equal(added.autoWatched, true);
    assert.equal(added.repoWrites.length, 2);
    assert.equal(added.item.sourceDoc, CANONICAL_MANIFEST_REL_PATH);
    assert.ok(fs.existsSync(path.join(repoDir, '.speculative', 'backlog.json')));
    assert.ok(fs.existsSync(path.join(repoDir, 'docs', 'BACKLOG.md')));

    // Build Federated Work Graph -> short title "Fix UI" MUST deduplicate to ONE node across backlog + manifest + doc!
    const config = {
      backlog: { enabled: true, autoCloseMarkdown: true, registeredRepos: [{ path: repoDir, name: 'sync-e2e-repo' }] },
      ambientContext: { smartDocs: true, reviewDebt: false, astGraph: false },
    };
    const wg1 = buildFederatedWorkGraph({ state: added.state, config });
    const fixNodes = wg1.nodes.filter((n) => n.title.toLowerCase() === 'fix ui');
    assert.equal(fixNodes.length, 1, `Expected 1 deduplicated node for short title, got ${fixNodes.length}`);
    assert.ok(fixNodes[0].sourceKinds.includes('backlog'));
    assert.ok(fixNodes[0].sourceKinds.includes('manifest'));
    assert.ok(fixNodes[0].sourceKinds.includes('doc'));
    assert.equal(wg1.repos[0].backlogTargets.hasManifest, true);
    assert.equal(wg1.repos[0].backlogTargets.defaultMarkdownPath, 'docs/BACKLOG.md');

    // Closing the work node updates BOTH .speculative/backlog.json ("done") AND docs/BACKLOG.md ("- [x]") using selfWrittenFileHashes!
    const closed = closeWorkNodeInState({ state: added.state, config, nodeId: fixNodes[0].id });
    assert.equal(closed.ok, true);
    assert.equal(closed.markdownCheckedOff.length, 1);
    assert.equal(closed.manifestUpdated.length, 1);
    assert.equal(closed.skippedDirtyFiles.length, 0);

    // Persist state and reload from disk to prove manifestUpdated survives ledger normalization
    writeState(closed.state, paths.statePath);
    const reloadedState = readState(paths.statePath);
    assert.equal(reloadedState.federatedClosure.closedNodes[fixNodes[0].id].manifestUpdated.length, 1);

    const manifestDone = JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8'));
    assert.equal(manifestDone.items[0].status, 'done');
    assert.ok(fs.readFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), 'utf8').includes('- [x] Fix UI'));

    // Reopen from disk-reloaded state flips BOTH .speculative/backlog.json ("todo") AND docs/BACKLOG.md ("- [ ]")
    const reopened = reopenWorkNodeInState({ state: reloadedState, nodeId: fixNodes[0].id });
    assert.equal(reopened.ok, true);
    assert.equal(reopened.markdownReopened.length, 1);
    assert.equal(reopened.manifestReopened.length, 1);
    const manifestReopened = JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8'));
    assert.equal(manifestReopened.items[0].status, 'todo');
    assert.ok(fs.readFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), 'utf8').includes('- [ ] Fix UI'));

    // updateBacklogItem syncs status to .speculative/backlog.json; removeBacklogItem removes it cleanly
    writeState(reopened.state, paths.statePath);
    const upd = updateBacklogItem(repoDir, added.item.id, { status: 'done' }, cfg);
    assert.equal(upd.ok, true);
    assert.equal(upd.repoSync.length, 1);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8')).items[0].status,
      'done',
    );

    const rem = removeBacklogItem(repoDir, added.item.id, cfg);
    assert.equal(rem.ok, true);
    assert.equal(rem.repoSync.length, 1);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(repoDir, '.speculative', 'backlog.json'), 'utf8')).items.length,
      0,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});

test('4. HTTP /api/work-graph/add, CLI backlog/work-graph add, gitignore warning, SessionStart agent discovery, and UI contract', async () => {
  const { base, repoDir } = makeTempGitRepo('http-cli-backlog');
  const paths = makeTempPaths();
  const srv = createSpeculativeServer({
    ...paths,
    port: 0,
    env: { GEMINI_NO_KEYRING: '1' },
    ambient: false,
  });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.server.address().port}`;
  const authHeaders = {
    'Content-Type': 'application/json',
    'x-speculative-csrf': srv.csrfToken,
  };

  try {
    // 1. UI HTML contract checks for Backlog inline composer & Settings save-to target
    const html = await fetch(`${baseUrl}/`).then((r) => r.text());
    assert.ok(html.includes('id="btn-wg-toggle-add"'));
    assert.ok(html.includes('id="wg-add-panel"'));
    assert.ok(html.includes('id="wg-add-form"'));
    assert.ok(html.includes('id="wg-target-manifest"'));
    assert.ok(html.includes('id="wg-target-markdown"'));
    assert.ok(html.includes('id="wg-target-both"'));
    assert.ok(html.includes('id="wg-target-local"'));
    assert.ok(html.includes('id="wg-add-target-hint"'));
    assert.ok(html.includes('id="backlog-add-target"'));

    // 2. HTTP POST /api/work-graph/add auto-watches repo & defaults to .speculative/backlog.json
    const addRes = await fetch(`${baseUrl}/api/work-graph/add`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoPath: repoDir,
        title: 'Add distributed trace IDs to fleet worker logs',
        priority: 1,
        files: ['internal/worker/runner.go'],
        technicalNotes: 'Propagate jobId + traceId through structured logger.',
      }),
    }).then((r) => r.json());
    assert.equal(addRes.ok, true);
    assert.equal(addRes.autoWatched, true);
    assert.equal(addRes.writeToRepo, 'manifest');
    assert.equal(addRes.repoWrites[0].relPath, '.speculative/backlog.json');
    assert.ok(
      addRes.view.workGraph.nodes.some((n) => /distributed trace IDs/i.test(n.title)),
      'Fresh view.workGraph must immediately include newly added item',
    );

    // Invalid markdown path returns 400
    const badMd = await fetch(`${baseUrl}/api/work-graph/add`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoPath: repoDir,
        title: 'Path escape test item',
        writeToRepo: 'markdown',
        markdownFile: '../outside.md',
      }),
    });
    assert.equal(badMd.status, 400);

    // 3. CLI work-graph add with --write-repo markdown writes docs/BACKLOG.md & prints path
    let cliOut = '';
    const cliCode = await runCli(
      [
        'work-graph',
        'add',
        repoDir,
        'Document shared backlog workflow',
        '--write-repo',
        'markdown',
        '--markdown-file',
        'docs/BACKLOG.md',
        '--state',
        paths.statePath,
        '--config',
        paths.userConfigPath,
      ],
      { stdout: (s) => { cliOut += s; }, stderr: () => {}, env: {}, notify: false },
    );
    assert.equal(cliCode, 0);
    assert.match(cliOut, /Added backlog item/);
    assert.match(cliOut, /docs\/BACKLOG\.md/);
    assert.ok(fs.readFileSync(path.join(repoDir, 'docs', 'BACKLOG.md'), 'utf8').includes('- [ ] Document shared backlog workflow'));

    // Re-adding the same title reports "Updated backlog item" rather than "Added"
    let cliDupOut = '';
    const cliDupCode = await runCli(
      [
        'work-graph',
        'add',
        repoDir,
        'Document shared backlog workflow',
        '--write-repo',
        'markdown',
        '--markdown-file',
        'docs/BACKLOG.md',
        '--state',
        paths.statePath,
        '--config',
        paths.userConfigPath,
      ],
      { stdout: (s) => { cliDupOut += s; }, stderr: () => {}, env: {}, notify: false },
    );
    assert.equal(cliDupCode, 0);
    assert.match(cliDupOut, /Updated backlog item/);

    // 4. SessionStart hook surfaces BOTH .speculative/backlog.json and docs/BACKLOG.md even with 0 proposals!
    const detected = detectRepoSharedBacklog(repoDir);
    assert.ok(detected);
    assert.equal(detected.sources.length, 2);
    const ss = await handleHookEvent(
      'session-start',
      JSON.stringify({ conversationId: 'conv-shared-bl-1', cwd: repoDir }),
      {
        statePath: paths.statePath,
        userConfigPath: paths.userConfigPath,
        env: { GEMINI_API_KEY: 'test-key' },
      },
    );
    const injected = ss.stdout?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(injected, /Shared repo backlog:/);
    assert.match(injected, /\.speculative\/backlog\.json \(1 open\)/);
    assert.match(injected, /docs\/BACKLOG\.md \(1 open\)/);

    // 5. Gitignore detection surfaces warning cleanly
    fs.writeFileSync(path.join(repoDir, '.gitignore'), '.speculative/\n');
    const targets = discoverRepoBacklogTargets(repoDir);
    assert.equal(targets.manifestIgnored, true);
    let ignoreOut = '';
    const ignCode = await runCli(
      [
        'backlog',
        'add',
        path.basename(repoDir),
        'Verify gitignore warning output',
        '--state',
        paths.statePath,
        '--config',
        paths.userConfigPath,
      ],
      { stdout: (s) => { ignoreOut += s; }, stderr: () => {}, env: {}, notify: false },
    );
    assert.equal(ignCode, 0);
    assert.match(ignoreOut, /ignored by git/i);
  } finally {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(paths.dir, { recursive: true, force: true });
  }
});
