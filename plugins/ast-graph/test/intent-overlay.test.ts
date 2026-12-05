import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { executeCliCommand } from '../src/cli.js';
import type {
  CaptureSessionsResult,
  DriftReportResult,
  FeaturesReportResult,
  IntentOverlayDocument,
} from '../src/intent-overlay.js';

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-intent-overlay-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'sample-app', type: 'module' }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'auth.ts'),
    [
      'export function buildUidCookie(host: string, uid: string): string {',
      '  return `${host}:${uid}`;',
      '}',
      '',
      'export function handleRequest(host: string, uid: string): string {',
      '  return buildUidCookie(host, uid);',
      '}',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'calendar.ts'),
    [
      'export function classifyCellColor(completed: boolean): string {',
      "  return completed ? 'green' : 'gray';",
      '}',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'test', 'auth.test.ts'),
    [
      "import { buildUidCookie } from '../src/auth.js';",
      "describe('auth', () => {",
      "  it('builds cookie', () => {",
      "    expect(buildUidCookie('example.com', 'u1')).toContain('u1');",
      '  });',
      '});',
    ].join('\n'),
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Intent Overlay (User Features, Rules, Guardrails, Drift & Capture)', () => {
  it('enriches blast-radius and symbol output with active rules and superseded decisions when overlay exists', async () => {
    const repo = createTempRepo();
    await executeCliCommand(['sync'], { workspaceRoot: repo });

    // Without overlay, blast output has no User Features block
    const before = await executeCliCommand(['blast', 'buildUidCookie'], { workspaceRoot: repo });
    expect(before.exitCode).toBe(0);
    expect(before.output).not.toContain('User Features');

    const overlay: IntentOverlayDocument = {
      schemaVersion: '1.0',
      product: 'Sample App',
      features: [
        {
          id: 'uf-identity',
          name: 'Keep Moniker & Rank',
          summary: 'Stable handle across restarts and alternate Cloud Run hostnames',
          updatedAt: '2026-12-02',
          rules: [
            {
              id: 'rule-canonical-host',
              title: 'Canonical host redirect before cookie mint',
              detail: '302-redirect alternate hosts before calling buildUidCookie',
              status: 'active',
              updatedAt: '2026-12-02',
              symbols: ['src/auth.ts#buildUidCookie'],
              tests: ['test/auth.test.ts'],
              sessions: ['912debb5'],
            },
            {
              id: 'rule-old-host-cookie',
              title: 'Mint cookie on any incoming host',
              detail: 'Split user identities across *.a.run.app and *.run.app',
              status: 'superseded',
              updatedAt: '2026-12-01',
              supersededBy: 'rule-canonical-host',
              symbols: ['buildUidCookie'],
            },
          ],
        },
      ],
    };

    fs.mkdirSync(path.join(repo, '.intent-graph'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.intent-graph', 'overlay.json'), JSON.stringify(overlay, null, 2));

    const blast = await executeCliCommand(['blast', 'buildUidCookie'], { workspaceRoot: repo });
    expect(blast.exitCode).toBe(0);
    expect(blast.output).toContain('User Features (1): Keep Moniker & Rank (2026-12-02)');
    expect(blast.output).toContain('Rule [2026-12-02] Canonical host redirect before cookie mint');
    expect(blast.output).toContain('Rejected/Superseded [2026-12-01] Mint cookie on any incoming host');

    const sym = await executeCliCommand(['symbol', 'buildUidCookie'], { workspaceRoot: repo });
    expect(sym.exitCode).toBe(0);
    expect(sym.output).toContain('Keep Moniker & Rank');
    expect(sym.output).toContain('Canonical host redirect before cookie mint');
  });

  it('reports features sorted by freshness and detects orphaned, unprotected, and stale rules via drift', async () => {
    const repo = createTempRepo();
    await executeCliCommand(['sync'], { workspaceRoot: repo });

    const overlay: IntentOverlayDocument = {
      schemaVersion: '1.0',
      product: 'Sample App',
      features: [
        {
          id: 'uf-old',
          name: 'Track & Catch Up',
          summary: '4-week history calendar',
          updatedAt: '2020-01-01',
          rules: [
            {
              id: 'rule-gray',
              title: 'Uncompleted days stay gray',
              detail: 'Only color cells after completion',
              status: 'active',
              updatedAt: '2020-01-01',
              symbols: ['classifyCellColor', 'deletedLegacyHelper'],
              files: ['src/missing-file.ts'],
            },
          ],
        },
        {
          id: 'uf-fresh',
          name: 'Keep Moniker & Rank',
          summary: 'Stable handle',
          updatedAt: '2026-12-02',
          rules: [
            {
              id: 'rule-cookie',
              title: 'Canonical host redirect',
              detail: 'Redirect before minting cookie',
              status: 'active',
              updatedAt: '2099-01-01',
              symbols: ['buildUidCookie'],
              tests: ['test/auth.test.ts'],
            },
          ],
        },
      ],
    };

    fs.mkdirSync(path.join(repo, '.intent-graph'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.intent-graph', 'overlay.json'), JSON.stringify(overlay, null, 2));

    const featsRes = await executeCliCommand(['features'], { workspaceRoot: repo });
    expect(featsRes.exitCode).toBe(0);
    const featsData = featsRes.data as FeaturesReportResult;
    expect(featsData.hasOverlay).toBe(true);
    expect(featsData.features[0]?.id).toBe('uf-fresh');
    expect(featsData.features[1]?.id).toBe('uf-old');

    const driftRes = await executeCliCommand(['drift'], { workspaceRoot: repo });
    expect(driftRes.exitCode).toBe(0);
    const driftData = driftRes.data as DriftReportResult;
    expect(driftData.clean).toBe(false);
    expect(driftData.orphanedAnchors.some((o) => o.anchor === 'deletedLegacyHelper')).toBe(true);
    expect(driftData.orphanedAnchors.some((o) => o.anchor === 'src/missing-file.ts')).toBe(true);
    expect(driftData.unprotectedRules.some((u) => u.ruleId === 'rule-gray')).toBe(true);
    expect(driftData.staleRules.some((s) => s.ruleId === 'rule-gray' && s.filePath === 'src/calendar.ts')).toBe(true);
  });

  it('catches renamed prefix symbols, deleted declared tests, and path traversal anchors in drift', async () => {
    const repo = createTempRepo();
    await executeCliCommand(['sync'], { workspaceRoot: repo });

    const overlay: IntentOverlayDocument = {
      schemaVersion: '1.0',
      features: [
        {
          id: 'uf-strict',
          name: 'Strict Drift Checks',
          summary: 'Verify exact symbol matching and test existence',
          updatedAt: '2099-01-01',
          rules: [
            {
              id: 'rule-prefix-rename',
              title: 'Renamed prefix symbol should not fuzzy-match',
              detail: 'buildUid is a prefix of buildUidCookie, not an exact symbol',
              status: 'active',
              updatedAt: '2099-01-01',
              symbols: ['src/auth.ts#buildUid'],
              files: ['../../../../../../etc/hosts'],
              tests: ['test/deleted.test.ts'],
            },
          ],
        },
      ],
    };

    fs.mkdirSync(path.join(repo, '.intent-graph'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.intent-graph', 'overlay.json'), JSON.stringify(overlay, null, 2));

    const driftRes = await executeCliCommand(['drift'], { workspaceRoot: repo });
    const driftData = driftRes.data as DriftReportResult;
    expect(driftData.clean).toBe(false);
    expect(driftData.orphanedAnchors.some((o) => o.anchorKind === 'symbol' && o.anchor === 'src/auth.ts#buildUid')).toBe(true);
    expect(driftData.orphanedAnchors.some((o) => o.anchorKind === 'file' && o.anchor.includes('etc/hosts'))).toBe(true);
    expect(driftData.orphanedAnchors.some((o) => o.anchorKind === 'test' && o.anchor === 'test/deleted.test.ts')).toBe(true);
    expect(driftData.unprotectedRules.some((u) => u.ruleId === 'rule-prefix-rename')).toBe(true);

    // Features report must NOT list missing/deleted tests as covering tests
    const featsRes = await executeCliCommand(['features'], { workspaceRoot: repo });
    const featsData = featsRes.data as FeaturesReportResult;
    expect(featsData.features[0]?.coveringTests).not.toContain('test/deleted.test.ts');
  });

  it('allows legit filenames with double dots, blocks symlink escapes, rejects non-test files as test anchors, and generates live UI HTML', async () => {
    const repo = createTempRepo();
    fs.writeFileSync(path.join(repo, 'src', 'v1..v2.ts'), 'export const VERSION_BRIDGE = 2;\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Sample\n');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    try {
      fs.symlinkSync('/etc', path.join(repo, 'docs', 'etc-link'));
    } catch {
      // ignore if symlink creation is unavailable
    }
    await executeCliCommand(['sync'], { workspaceRoot: repo });

    const overlay: IntentOverlayDocument = {
      schemaVersion: '1.0',
      product: 'Sample Product',
      features: [
        {
          id: 'uf-bridge',
          name: 'Version Bridge',
          summary: 'Keep v1 and v2 compatible',
          updatedAt: '2099-01-01',
          rules: [
            {
              id: 'rule-dotdot',
              title: 'Support double-dot filename',
              how: 'preserved v1..v2 compatibility module',
              detail: 'Legit filename with double dots must resolve cleanly',
              status: 'active',
              updatedAt: '2099-01-01',
              symbols: ['src/auth.ts#buildUidCookie'],
              files: ['src/v1..v2.ts', 'docs/etc-link/hosts'],
              tests: ['README.md', 'test/auth.test.ts'],
            },
          ],
        },
      ],
      sessions: [
        {
          sessionId: 'abc12345',
          title: 'Add version bridge',
          date: '2026-12-02',
          how: 'created v1..v2 bridge module',
          promptSummary: 'Keep v1 and v2 working together',
          features: ['uf-bridge'],
        },
      ],
    };

    fs.mkdirSync(path.join(repo, '.intent-graph'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.intent-graph', 'overlay.json'), JSON.stringify(overlay, null, 2));

    const driftRes = await executeCliCommand(['drift'], { workspaceRoot: repo });
    const driftData = driftRes.data as DriftReportResult;
    // src/v1..v2.ts is valid (NOT orphaned)
    expect(driftData.orphanedAnchors.some((o) => o.anchor === 'src/v1..v2.ts')).toBe(false);
    // Symlink escape docs/etc-link/hosts IS blocked and flagged orphaned
    expect(driftData.orphanedAnchors.some((o) => o.anchor === 'docs/etc-link/hosts')).toBe(true);
    // Non-test file README.md IS rejected as a test anchor
    expect(driftData.orphanedAnchors.some((o) => o.anchorKind === 'test' && o.anchor === 'README.md')).toBe(true);
    // test/auth.test.ts IS valid so rule is still protected
    expect(driftData.unprotectedRules).toHaveLength(0);

    // Live UI generation produces valid HTML + parseable inline JS with real payload
    const uiRes = await executeCliCommand(['ui'], { workspaceRoot: repo });
    expect(uiRes.exitCode).toBe(0);
    const outPath = path.join(repo, '.ast-graph', 'intent-overlay.html');
    expect(fs.existsSync(outPath)).toBe(true);
    const html = fs.readFileSync(outPath, 'utf8');
    expect(html).toContain('Sample Product — Intent Overlay');
    expect(html).toContain('preserved v1..v2 compatibility module');
    expect(html).toContain('computeProjectedEdges');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    expect(() => new Function(scripts[0]![1]!)).not.toThrow();
  });

  it('captures verified Antigravity sessions while filtering hook-injected noise from unrelated repos', async () => {
    const repo = createTempRepo();
    await executeCliCommand(['sync'], { workspaceRoot: repo });

    const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-brain-'));
    tempDirs.push(brainDir);

    const writeTranscript = (cid: string, lines: Array<Record<string, unknown>>) => {
      const logDir = path.join(brainDir, cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        lines.map((l) => JSON.stringify(l)).join('\n'),
      );
    };

    // 1. Genuine session that edited src/auth.ts inside this repo
    writeTranscript('11111111-1111-1111-1111-111111111111', [
      {
        type: 'USER_INPUT',
        created_at: '2026-12-02T07:51:00Z',
        content: '<USER_REQUEST> my user name keeps resetting on restart </USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T07:55:00Z',
        tool_calls: [
          {
            name: 'edit_file',
            args: { Path: JSON.stringify(path.join(repo, 'src', 'auth.ts')) },
          },
        ],
      },
    ]);

    // 2. False-positive hook noise from an unrelated repo that mentions repo path in a banner only
    writeTranscript('22222222-2222-2222-2222-222222222222', [
      {
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-01T09:23:00Z',
        content: `Hook banner mentioning ${repo} casually`,
      },
      {
        type: 'USER_INPUT',
        created_at: '2026-12-01T09:23:05Z',
        content: '<USER_REQUEST> check toolroll routing demo </USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T09:24:00Z',
        tool_calls: [
          {
            name: 'edit_file',
            arguments: { Path: '/tmp/other-repo/demo.py' },
          },
        ],
      },
    ]);

    // 3. Subagent worker with 0 user prompts
    writeTranscript('33333333-3333-3333-3333-333333333333', [
      {
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T15:51:00Z',
        tool_calls: [
          {
            name: 'write_file',
            arguments: { Path: path.join(repo, 'src', 'calendar.ts') },
          },
        ],
      },
    ]);

    const capRes = await executeCliCommand(['capture', '--brain-dir', brainDir], {
      workspaceRoot: repo,
    });
    expect(capRes.exitCode).toBe(0);
    const data = capRes.data as CaptureSessionsResult;
    expect(data.sessions).toHaveLength(1);
    expect(data.sessions[0]?.sessionId).toBe('11111111-1111-1111-1111-111111111111');
    expect(data.sessions[0]?.firstPrompt).toContain('my user name keeps resetting');
    expect(data.sessions[0]?.filesTouched).toEqual(['src/auth.ts']);
    expect(data.filteredNoiseCount).toBe(2);
  });
});
