import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  FEATURES_INDEX_REL_PATH,
  PLANNED_FEATURES_END,
  PLANNED_FEATURES_START,
  SHIPPED_FEATURES_END,
  SHIPPED_FEATURES_START,
  escapeMarkdownHtml,
  formatTaskSpecForPrompt,
  hasRichTaskSpec,
  inspectRepoFeatureDocs,
  markRepoSpecShipped,
  mergeTaskSpecs,
  normalizeTaskSpec,
  parseFeatureSpecMarkdown,
  renderFeatureSpecMarkdown,
  resolveFeatureSpecRelPath,
  saveTaskSpecToRepo,
  slugifyFeatureName,
} from '../scripts/spec-store.mjs';
import {
  BACKLOG_EXTRACT_SCHEMA,
  IDEATOR_PROMPT_VERSION,
  IDEATOR_RESPONSE_SCHEMA,
  REFINE_PROPOSAL_SCHEMA,
  buildIdeatorPrompt,
  groundIdeatorCandidates,
  parseBacklogExtractResponse,
  parseRefineProposalResponse,
} from '../scripts/ideator.mjs';
import {
  buildFederatedWorkGraph,
  promoteWorkNodeToProposalInState,
} from '../scripts/federated-backlog.mjs';
import { handleHookEvent } from '../scripts/hook-handler.mjs';
import { loadConfig, readState, upsertProposals, writeState } from '../scripts/ledger.mjs';
import {
  addBacklogItem,
  adoptProposal,
  buildSpeculativePrompt,
  getProposalSpecPreview,
  launchSpeculativeBuild,
  registerBacklogRepo,
  saveProposalSpecToRepo,
} from '../scripts/runner.mjs';
import { createSpeculativeServer } from '../scripts/speculative-server.mjs';
import { runCli } from '../scripts/speculative-cli.mjs';

function makeTempGitRepo(prefix = 'spec-store-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeTempStateEnv(prefix = 'spec-store-state-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    userConfigPath: path.join(dir, 'config.json'),
  };
}

const SAMPLE_PROPOSAL = {
  id: 'spec_gs123456',
  slug: 'getting-started-visual-setup',
  fingerprint: 'fp_gs123456',
  title: 'Getting Started Visual Setup & Live Demo',
  repoName: 'demo-repo',
  angle: 'bold_feature',
  ideaSize: 'L',
  challengeNote: 'Dropping new users onto an empty dashboard hides critical setup steps.',
  impactSummary: 'Guides first-time users through visual calibration and an interactive live demo.',
  technicalNotes: "What's new: add wizard state, visual cutaway component, and live sandbox mode.",
  files: ['src/wizard.ts', 'src/visualizer.ts'],
  testHint: 'npm test',
  status: 'proposed',
  taskSpec: {
    kind: 'feature',
    why: 'First-time owners currently land directly on the main hub with settings scattered across five tabs and zero visual guidance.',
    whatItDoes: [
      'Walks users through visual room measurement with live FOV feedback.',
      'Provides a 3-shot interactive live demo quarantined from real stats.',
      'Supports optional offline-first video guides with closed captions.',
    ],
    nonGoals: [
      'Never block offline play behind mandatory cloud sign-in.',
      'Never persist sandbox demo shots to real session history.',
    ],
    checklist: [
      {
        phase: 'Phase 0: Persistence Spine',
        title: 'Add onboarding schema and migration',
        detail: 'Auto-migrate existing bays so they are never interrupted.',
        done: false,
      },
      {
        phase: 'Phase 1: Visual Wizard MVP',
        title: 'Build interactive measurement visualizer',
        detail: 'Highlight each active dimension vector with imperial/metric switching.',
        done: false,
      },
      {
        phase: 'Phase 2: Live Demo Sandbox',
        title: 'Implement dual-mode 3-shot demo',
        detail: 'Quarantine onboardingDemo shots from SQLite stats.',
        done: false,
      },
    ],
    verification: [
      'Run unit tests for onboarding schema validation and migration.',
      'Verify live wizard renders cleanly across 16:9 and 4:3 viewports.',
    ],
  },
};

test('normalizeTaskSpec, renderFeatureSpecMarkdown, and parseFeatureSpecMarkdown round-trip cleanly', () => {
  const normalized = normalizeTaskSpec(SAMPLE_PROPOSAL.taskSpec);
  assert.equal(hasRichTaskSpec({ taskSpec: normalized }), true);
  assert.equal(normalized.checklist.length, 3);
  assert.equal(normalized.whatItDoes.length, 3);

  const md = renderFeatureSpecMarkdown(SAMPLE_PROPOSAL, {
    status: 'in_progress',
    now: new Date('2026-12-23T12:00:00Z'),
  });
  assert.match(md, /# Getting Started Visual Setup & Live Demo/);
  assert.match(md, /\*\*Status:\*\* In Progress/);
  assert.match(md, /## 1\. Why/);
  assert.match(md, /## 2\. What It Does/);
  assert.match(md, /## 3\. Non-Goals & Guardrails/);
  assert.match(md, /## 4\. Detailed Checklist/);
  assert.match(md, /### Phase 0: Persistence Spine/);
  assert.match(md, /## 6\. Verification & Acceptance Criteria/);

  const parsed = parseFeatureSpecMarkdown(md, 'docs/features/getting-started-visual-setup.md');
  assert.equal(parsed.status, 'In Progress');
  assert.equal(parsed.kind, 'feature');
  assert.equal(parsed.ideaSize, 'L');
  assert.equal(parsed.totalSteps, 3);
  assert.equal(parsed.doneSteps, 0);
  assert.equal(parsed.taskSpec.whatItDoes.length, 3);
  assert.equal(parsed.taskSpec.checklist[1].phase, 'Phase 1: Visual Wizard MVP');
  assert.equal(parsed.taskSpec.nonGoals.length, 2);
  assert.equal(parsed.taskSpec.verification.length, 2);
});

test('mergeTaskSpecs preserves completed checklist items and saved specPath', () => {
  const existing = {
    ...SAMPLE_PROPOSAL.taskSpec,
    specPath: 'docs/features/getting-started-visual-setup.md',
    savedAt: '2026-12-23T10:00:00Z',
    checklist: SAMPLE_PROPOSAL.taskSpec.checklist.map((s, idx) => ({ ...s, done: idx === 0 })),
  };
  const incoming = {
    ...SAMPLE_PROPOSAL.taskSpec,
    checklist: SAMPLE_PROPOSAL.taskSpec.checklist.map((s) => ({ ...s, done: false })),
  };
  const merged = mergeTaskSpecs(existing, incoming);
  assert.equal(merged.specPath, 'docs/features/getting-started-visual-setup.md');
  assert.equal(merged.checklist[0].done, true);
  assert.equal(merged.checklist[1].done, false);
});

test('saveTaskSpecToRepo writes docs/features/<slug>.md, preserves hand-written docs/FEATURES.md + ast-graph block, updates docs/BACKLOG.md, and marks shipped cleanly', () => {
  const repo = makeTempGitRepo();
  try {
    // Seed a hand-authored docs/FEATURES.md with an ast-graph shipped section
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, FEATURES_INDEX_REL_PATH),
      [
        '# Custom Product Features',
        '',
        'Hand-written intro that must stay intact.',
        '',
        '## Shipped Features',
        '',
        SHIPPED_FEATURES_START,
        '- **Existing Shipped Capability**',
        SHIPPED_FEATURES_END,
        '',
        '## In-Progress & Planned Features',
        '',
        PLANNED_FEATURES_START,
        '_Old placeholder_',
        PLANNED_FEATURES_END,
        '',
      ].join('\n'),
      'utf8',
    );
    execFileSync('git', ['add', 'docs/FEATURES.md'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add features index'], { cwd: repo, stdio: 'ignore' });

    const proposal = { ...SAMPLE_PROPOSAL, repoPath: repo };
    const saved = saveTaskSpecToRepo(repo, proposal, { now: new Date('2026-12-23T12:00:00Z') });
    assert.equal(saved.ok, true);
    assert.equal(saved.specPath, 'docs/features/getting-started-visual-setup.md');
    assert.equal(saved.specCreated, true);
    assert.equal(saved.featuresUpdated, true);
    assert.equal(saved.backlogUpdated, true);

    const featuresMd = fs.readFileSync(path.join(repo, 'docs/FEATURES.md'), 'utf8');
    assert.match(featuresMd, /Hand-written intro that must stay intact\./);
    assert.match(featuresMd, /- \*\*Existing Shipped Capability\*\*/);
    assert.match(featuresMd, /\[Getting Started Visual Setup & Live Demo\]\(features\/getting-started-visual-setup\.md\)/);
    assert.match(featuresMd, /\*\*Why:\*\* First-time owners/);

    const backlogMd = fs.readFileSync(path.join(repo, 'docs/BACKLOG.md'), 'utf8');
    assert.match(
      backlogMd,
      /- \[ \] \*\*Getting Started Visual Setup & Live Demo \(\[docs\/features\/getting-started-visual-setup\.md\]\(features\/getting-started-visual-setup\.md\)\):\*\*/,
    );
    assert.match(backlogMd, /  - \*\*Phase 0: Persistence Spine:\*\*/);

    // Commit saved docs, then verify dirty-file guard skips modified files
    execFileSync('git', ['add', 'docs/'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'save spec'], { cwd: repo, stdio: 'ignore' });

    fs.appendFileSync(path.join(repo, 'docs/BACKLOG.md'), '\n<!-- uncommitted human note -->\n');
    const second = saveTaskSpecToRepo(repo, proposal, { now: new Date('2026-12-23T13:00:00Z') });
    assert.equal(second.ok, true);
    assert.ok(second.skippedDirtyFiles.includes('docs/BACKLOG.md'));

    // Revert dirty edit and test markRepoSpecShipped
    execFileSync('git', ['checkout', '--', 'docs/BACKLOG.md'], { cwd: repo, stdio: 'ignore' });
    const shipped = markRepoSpecShipped(repo, proposal, {
      mergeCommit: 'abc1234def56',
      now: new Date('2026-12-23T14:00:00Z'),
    });
    assert.equal(shipped.ok, true);

    const shippedSpec = fs.readFileSync(path.join(repo, saved.specPath), 'utf8');
    assert.match(shippedSpec, /\*\*Status:\*\* Shipped/);
    assert.match(shippedSpec, /\*\*Shipped Commit:\*\* `abc1234def56`/);
    assert.match(shippedSpec, /- \[x\] \*\*Add onboarding schema and migration\*\*/);

    const shippedFeatures = fs.readFileSync(path.join(repo, 'docs/FEATURES.md'), 'utf8');
    assert.match(shippedFeatures, /### Completed Feature Specs/);
    assert.match(shippedFeatures, /_\(Shipped\)_/);

    const shippedBacklog = fs.readFileSync(path.join(repo, 'docs/BACKLOG.md'), 'utf8');
    assert.match(shippedBacklog, /- \[x\] \*\*Getting Started Visual Setup & Live Demo/);

    // Verify fast repo doc inspection
    const inspected = inspectRepoFeatureDocs(repo);
    assert.equal(inspected.hasFeaturesIndex, true);
    assert.equal(inspected.hasBacklog, true);
    assert.equal(inspected.featureSpecs.length, 1);
    assert.equal(inspected.featureSpecs[0].status, 'Shipped');
    assert.equal(inspected.featureSpecs[0].doneSteps, 3);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('saveTaskSpecToRepo rejects path traversal and symlink escapes', () => {
  const repo = makeTempGitRepo();
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-outside-'));
  try {
    assert.equal(resolveFeatureSpecRelPath('../escape.md'), 'docs/features/escape-md.md');

    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(repo, 'docs', 'features'));
    const symRes = saveTaskSpecToRepo(repo, SAMPLE_PROPOSAL);
    assert.equal(symRes.ok, false);
    assert.equal(symRes.code, 'UNSAFE_FILE');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('ideator schemas, prompt, candidate grounding, backlog extraction, and refinement produce rich taskSpec', () => {
  assert.equal(IDEATOR_PROMPT_VERSION, 'v4-rich-task-specs');
  assert.ok(IDEATOR_RESPONSE_SCHEMA.properties.ideas.items.properties.why);
  assert.ok(IDEATOR_RESPONSE_SCHEMA.properties.ideas.items.properties.whatItDoes);
  assert.ok(IDEATOR_RESPONSE_SCHEMA.properties.ideas.items.properties.checklist);
  assert.ok(BACKLOG_EXTRACT_SCHEMA.properties.items.items.properties.why);
  assert.ok(REFINE_PROPOSAL_SCHEMA.properties.checklist);

  const snapshot = {
    repos: [
      {
        repoName: 'demo-repo',
        repoPath: '/tmp/demo-repo',
        currentBranch: 'main',
        defaultBranch: 'main',
        testHint: 'npm test',
        recentCommits: ['abc1234 feat: initial'],
      },
    ],
    sessions: [],
  };

  const prompt = buildIdeatorPrompt(snapshot);
  assert.match(prompt, /docs\/features\/<slug>\.md/);
  assert.match(prompt, /`why`/);
  assert.match(prompt, /`whatItDoes`/);
  assert.match(prompt, /`checklist`/);

  const grounded = groundIdeatorCandidates(
    [
      {
        title: SAMPLE_PROPOSAL.title,
        repoName: 'demo-repo',
        angle: 'bold_feature',
        ideaSize: 'L',
        impactSummary: SAMPLE_PROPOSAL.impactSummary,
        why: SAMPLE_PROPOSAL.taskSpec.why,
        whatItDoes: SAMPLE_PROPOSAL.taskSpec.whatItDoes,
        checklist: SAMPLE_PROPOSAL.taskSpec.checklist,
        nonGoals: SAMPLE_PROPOSAL.taskSpec.nonGoals,
        verification: SAMPLE_PROPOSAL.taskSpec.verification,
        technicalNotes: SAMPLE_PROPOSAL.technicalNotes,
        files: SAMPLE_PROPOSAL.files,
      },
    ],
    snapshot,
  );
  assert.equal(grounded.length, 1);
  assert.equal(hasRichTaskSpec(grounded[0]), true);
  assert.equal(grounded[0].taskSpec.checklist.length, 3);
  assert.match(grounded[0].evidence, /What it does:/);

  // Backlog extract carries taskSpec
  const extracted = parseBacklogExtractResponse({
    outputs: [
      {
        type: 'text',
        text: JSON.stringify({
          items: [
            {
              key: 'visual-onboarding',
              title: 'Visual onboarding wizard',
              summary: 'Adds guided setup wizard.',
              why: 'New users struggle with initial bay dimensions.',
              whatItDoes: ['Draws interactive measurement guides'],
              checklist: [{ phase: 'Phase 1', title: 'Build cutaway diagram', detail: 'Support imperial and metric' }],
              verification: ['Run wizard layout test'],
              technicalNotes: "What's new: add wizard component.",
              dependsOn: [],
              priority: 1,
              status: 'todo',
            },
          ],
        }),
      },
    ],
  });
  assert.equal(extracted.items.length, 1);
  assert.equal(extracted.items[0].taskSpec.why, 'New users struggle with initial bay dimensions.');
  assert.equal(extracted.items[0].taskSpec.checklist.length, 1);

  // Refinement preserves and updates taskSpec
  const refined = parseRefineProposalResponse(
    {
      outputs: [
        {
          type: 'text',
          text: JSON.stringify({
            title: 'Getting Started Visual Setup (Offline Edition)',
            impactSummary: 'Offline-first guided calibration and live demo.',
            why: 'Keep setup 100% offline-capable for home bays.',
            whatItDoes: ['Runs visual calibration completely offline', 'Includes embedded Ogg Theora micro-loops'],
            checklist: [{ title: 'Bundle offline micro-loops', detail: 'Keep base package <= 14 MB' }],
            verification: ['Run offline package verification'],
            technicalNotes: "What's new: bundle offline video cards and posters.",
            ideaSize: 'M',
            files: ['src/wizard.ts'],
            changeSummary: 'Scoped Getting Started for offline-first media.',
          }),
        },
      ],
    },
    SAMPLE_PROPOSAL,
  );
  assert.equal(refined.refined.taskSpec.checklist[0].title, 'Bundle offline micro-loops');
  assert.equal(refined.refined.taskSpec.whatItDoes.length, 2);
});

test('runner briefs, server HTTP endpoints, CLI spec commands, federated promotion, and SessionStart hook integrate end-to-end', async () => {
  const repo = makeTempGitRepo('spec-e2e-repo-');
  const { dir, statePath, userConfigPath } = makeTempStateEnv('spec-e2e-state-');
  const runnerOpts = { statePath, userConfigPath };

  try {
    // Seed state with a rich proposal
    const initialState = readState(statePath);
    const proposal = { ...SAMPLE_PROPOSAL, repoPath: repo, repoName: path.basename(repo) };
    const seeded = upsertProposals(initialState, [proposal]);
    writeState(seeded, statePath);
    const savedProposal = readState(statePath).proposals[0];

    // 1. Builder prompt includes structured Why, What it does, and Detailed checklist
    const prompt = buildSpeculativePrompt(
      savedProposal,
      { worktreePath: repo, branch: 'spec/getting-started', baseBranch: 'main', baseCommit: 'HEAD' },
      loadConfig({ userConfigPath }),
    );
    assert.match(prompt, /Why:\nFirst-time owners/);
    assert.match(prompt, /What it does:\n- Walks users/);
    assert.match(prompt, /Detailed checklist:\n- \[ \] \[Phase 0: Persistence Spine\]/);
    assert.match(prompt, /docs\/features\/getting-started-visual-setup\.md/);
    assert.match(formatTaskSpecForPrompt(savedProposal), /Verification criteria:/);

    // 2. Preview & Save via CLI (`spec preview` & `spec save`)
    const previewLogs = [];
    const previewCode = await runCli(['spec', 'preview', savedProposal.id, '--state', statePath, '--config', userConfigPath], {
      stdout: (m) => previewLogs.push(m),
      stderr: () => {},
      notify: false,
    });
    assert.equal(previewCode, 0);
    assert.match(previewLogs.join('\n'), /## 1\. Why/);
    assert.match(previewLogs.join('\n'), /## 4\. Detailed Checklist/);

    const saveLogs = [];
    const saveCode = await runCli(['spec', 'save', savedProposal.id, '--json', '--state', statePath, '--config', userConfigPath], {
      stdout: (m) => saveLogs.push(m),
      stderr: () => {},
      notify: false,
    });
    assert.equal(saveCode, 0);
    const savePayload = JSON.parse(saveLogs.join('\n'));
    assert.equal(savePayload.ok, true);
    assert.equal(savePayload.specPath, 'docs/features/getting-started-visual-setup.md');
    assert.equal(fs.existsSync(path.join(repo, savePayload.specPath)), true);
    assert.equal(fs.existsSync(path.join(repo, 'docs/FEATURES.md')), true);
    assert.equal(fs.existsSync(path.join(repo, 'docs/BACKLOG.md')), true);

    // 3. HTTP server GET /api/proposals/:id/spec and POST /api/proposals/:id/save-spec
    const { server, csrfToken } = createSpeculativeServer({
      ...runnerOpts,
      port: 0,
      buildPoll: false,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const getRes = await fetch(`http://127.0.0.1:${port}/api/proposals/${savedProposal.id}/spec`);
      assert.equal(getRes.status, 200);
      const getJson = await getRes.json();
      assert.equal(getJson.ok, true);
      assert.equal(getJson.specPath, 'docs/features/getting-started-visual-setup.md');
      assert.match(getJson.markdown, /## 2\. What It Does/);

      const postRes = await fetch(`http://127.0.0.1:${port}/api/proposals/${savedProposal.id}/save-spec`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-speculative-csrf': csrfToken,
          origin: `http://127.0.0.1:${port}`,
        },
        body: JSON.stringify({ allowDirty: true }),
      });
      assert.equal(postRes.status, 200);
      const postJson = await postRes.json();
      assert.equal(postJson.ok, true);
      assert.equal(postJson.proposal.specPath, 'docs/features/getting-started-visual-setup.md');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // 4. Register repo and test backlog add --save-spec
    const reg = registerBacklogRepo(repo, runnerOpts);
    assert.equal(reg.ok, true);
    const blRes = addBacklogItem(
      reg.repo.name,
      {
        title: 'Offline Video Pack Builder',
        why: 'Automates 720p Ogg Theora and H.264 transcoding from one master recording.',
        whatItDoes: ['Generates .ogv and .mp4 clips from one source', 'Validates Base package size budgets in CI'],
        checklist: ['Build transcode CLI script', 'Add package budget assertion'],
        verification: ['Run media pipeline unit tests'],
        saveSpec: true,
      },
      { ...runnerOpts, allowDirty: true },
    );
    assert.equal(blRes.ok, true);
    assert.equal(blRes.item.specPath, 'docs/features/offline-video-pack-builder.md');
    assert.equal(fs.existsSync(path.join(repo, blRes.item.specPath)), true);

    // 5. Build real federated work graph & promote node linked to docs/features/*.md -> hydrates full taskSpec
    const latestState = readState(statePath);
    const latestConfig = loadConfig({ userConfigPath });
    const graph = buildFederatedWorkGraph({ state: latestState, config: latestConfig, includeAstFootprints: false });
    const videoNode = graph.nodes.find((n) => /offline video pack builder/i.test(n.title));
    assert.ok(videoNode, 'Expected Offline Video Pack Builder in federated work graph');
    const promo = promoteWorkNodeToProposalInState({
      state: latestState,
      config: latestConfig,
      nodeId: videoNode.id,
    });
    assert.equal(promo.ok, true);
    assert.equal(promo.proposal.specPath, 'docs/features/offline-video-pack-builder.md');
    assert.equal(promo.proposal.taskSpec.whatItDoes.length, 2);
    assert.equal(promo.proposal.taskSpec.checklist.length, 2);

    // 6. SessionStart hook surfaces unified Shared repo backlog + Repo features (hermetic env)
    const hookRes = await handleHookEvent(
      'session-start',
      JSON.stringify({ workspacePaths: [repo] }),
      {
        statePath,
        userConfigPath,
        env: { HOME: os.homedir(), PATH: process.env.PATH || '' },
        readKeychainImpl: () => 'fake-key-for-test',
      },
    );
    const sysMsg = hookRes.stdout?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(sysMsg, /Shared repo backlog: .*docs\/BACKLOG\.md/);
    assert.match(sysMsg, /Repo features: docs\/FEATURES\.md \(2 feature specs in docs\/features\/\)/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('escapeMarkdownHtml and slugifyFeatureName strip/escape raw HTML tags while preserving inline code spans', () => {
  assert.equal(slugifyFeatureName('Getting Started <img src=x onerror=alert(1)>'), 'getting-started');
  assert.equal(
    escapeMarkdownHtml('Use `Map<string, number>` and avoid <script>alert(1)</script> tags'),
    'Use `Map<string, number>` and avoid &lt;script&gt;alert(1)&lt;/script&gt; tags',
  );

  const repo = makeTempGitRepo('spec-html-escape-');
  try {
    const res = saveTaskSpecToRepo(repo, {
      title: 'Getting Started <img src=x onerror=alert(1)>',
      impactSummary: 'Avoid <script>alert(2)</script> injection in Markdown.',
      taskSpec: {
        why: 'Prevent <svg onload=alert(3)> in rendered docs while preserving `Array<T>`.',
        whatItDoes: ['Escapes <iframe> tags cleanly'],
        checklist: [{ title: 'Add <object> sanitizer', detail: 'Guard `Record<string, unknown>` spans' }],
        verification: ['Verify no raw <script> tags land in docs/'],
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.specPath, 'docs/features/getting-started.md');
    for (const rel of [res.specPath, 'docs/FEATURES.md', 'docs/BACKLOG.md']) {
      const content = fs.readFileSync(path.join(repo, rel), 'utf8');
      assert.equal(/<(?:img|script|svg|iframe|object)\b/i.test(content), false, `Unescaped HTML found in ${rel}`);
    }
    const specContent = fs.readFileSync(path.join(repo, res.specPath), 'utf8');
    assert.match(specContent, /`Array<T>`/);
    assert.match(specContent, /&lt;img src=x onerror=alert\(1\)&gt;/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('adoptProposal merges a spec-bearing branch, marks repo spec Shipped, commits doc updates, and leaves primary checkout completely clean', async () => {
  const repo = makeTempGitRepo('spec-adopt-clean-');
  const { dir, statePath, userConfigPath } = makeTempStateEnv('spec-adopt-state-');
  const runnerOpts = { statePath, userConfigPath };

  try {
    // Disable crossReview requirement in temp config for unit test of adoptProposal merge + ship commit
    fs.writeFileSync(
      userConfigPath,
      JSON.stringify({ crossReview: { required: false } }, null, 2),
      'utf8',
    );
    const proposal = { ...SAMPLE_PROPOSAL, repoPath: repo, repoName: path.basename(repo) };
    writeState(upsertProposals(readState(statePath), [proposal]), statePath);
    const savedProp = readState(statePath).proposals[0];

    // Save spec to repo and commit cleanly to main so primary checkout starts clean
    const specRes = await saveProposalSpecToRepo(savedProp.id, runnerOpts);
    assert.equal(specRes.ok, true);
    execFileSync('git', ['add', 'docs/'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'docs: add planned feature spec'], { cwd: repo, stdio: 'ignore' });
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(), '');

    // Launch real isolated worktree, commit a feature change on the spec branch, and mark ready_branch
    const buildRes = await launchSpeculativeBuild(savedProp.id, {
      ...runnerOpts,
      force: true,
      dispatchConversation: false,
    });
    assert.equal(buildRes.ok, true);
    fs.writeFileSync(path.join(buildRes.worktreePath, 'feature.txt'), 'implemented\n', 'utf8');
    execFileSync('git', ['add', 'feature.txt'], { cwd: buildRes.worktreePath, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: implement getting started'], {
      cwd: buildRes.worktreePath,
      stdio: 'ignore',
    });
    const branchHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: buildRes.worktreePath,
      encoding: 'utf8',
    }).trim();

    // Mark ready_branch with verified headCommit matching live tip
    const curState = readState(statePath);
    curState.proposals = curState.proposals.map((p) =>
      p.id === savedProp.id
        ? {
            ...p,
            status: 'ready_branch',
            build: {
              ...p.build,
              headCommit: branchHead,
              mergeReadiness: { headCommit: branchHead, clean: true, mergeable: true, baseBranch: 'main' },
            },
          }
        : p,
    );
    writeState(curState, statePath);

    // Adopt (real git merge into main + post-merge markRepoSpecShipped + scoped commit)
    const adoptRes = adoptProposal(savedProp.id, runnerOpts);
    assert.equal(adoptRes.ok, true, adoptRes.error || 'adoptProposal failed');
    assert.equal(adoptRes.merged, true);
    assert.equal(adoptRes.specShipUpdate?.committed, true);
    assert.ok(adoptRes.specShipUpdate?.shipCommitSha);

    // Primary checkout MUST be 100% clean (zero uncommitted or untracked changes)
    const porcelainAfter = execFileSync('git', ['status', '--porcelain', '-uall'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    assert.equal(porcelainAfter, '', `Primary checkout left dirty after adoptProposal:\n${porcelainAfter}`);

    // Verify committed repo docs reflect Shipped state
    assert.match(fs.readFileSync(path.join(repo, specRes.specPath), 'utf8'), /\*\*Status:\*\* Shipped/);
    assert.match(fs.readFileSync(path.join(repo, 'docs/BACKLOG.md'), 'utf8'), /- \[x\] \*\*Getting Started Visual Setup & Live Demo/);
    assert.match(fs.readFileSync(path.join(repo, 'docs/FEATURES.md'), 'utf8'), /### Completed Feature Specs/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
