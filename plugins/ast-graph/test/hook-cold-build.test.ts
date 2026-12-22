import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeCliCommand } from '../src/cli.js';
import { isWorkspaceFilesystemClean } from '../src/candidate-files.js';
import { AstGraphDatabase, AstGraphIndexer, WebCompilerAdapter } from '../src/index.js';
import {
  DEFAULT_BACKGROUND_MAX_OLD_SPACE_MB,
  drainStdin,
  handleHookInvocation,
  resolveBackgroundMaxOldSpaceMb,
} from '../src/hook-handler.js';
import { globalSyncLockPath, syncLockPath } from '../src/sync-lock.js';

const tempDirs: string[] = [];
const children: ChildProcess[] = [];
const distCli = path.resolve(__dirname, '..', 'dist', 'cli.js');
let prevGlobalLockEnv: string | undefined;

beforeEach(() => {
  prevGlobalLockEnv = process.env.AST_GRAPH_GLOBAL_SYNC_LOCK_PATH;
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-graph-glock-'));
  tempDirs.push(lockDir);
  process.env.AST_GRAPH_GLOBAL_SYNC_LOCK_PATH = path.join(lockDir, 'global-sync.lock');
});

function makeTempRepo(name: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ast-graph-${name}-`)));
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function alpha(): number { return 1; }\n');
  tempDirs.push(dir);
  return dir;
}

function liveForeignPid(): number {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}

function fileCount(dbPath: string): number {
  const db = new AstGraphDatabase(dbPath);
  try {
    return db.getCounts().files;
  } finally {
    db.close();
  }
}

afterEach(() => {
  if (prevGlobalLockEnv === undefined) {
    delete process.env.AST_GRAPH_GLOBAL_SYNC_LOCK_PATH;
  } else {
    process.env.AST_GRAPH_GLOBAL_SYNC_LOCK_PATH = prevGlobalLockEnv;
  }
  while (children.length > 0) children.pop()!.kill('SIGKILL');
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('hook cold builds and lock contention', () => {
  it.skipIf(!fs.existsSync(distCli))(
    'returns immediately on a cold repo and builds the index in a detached background sync',
    async () => {
      const repo = makeTempRepo('hook-cold');
      const dbPath = path.join(repo, '.ast-graph', 'ast.db');
      const payload = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'src', 'a.ts') } });

      const result = await handleHookInvocation('PostToolUse', payload, { coldBuild: 'background' });
      expect(result.filesUpdated).toBe(0);
      expect(result.workspaceRoots).toEqual([repo]);

      const deadline = Date.now() + 15_000;
      while (fileCount(dbPath) === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(fileCount(dbPath)).toBeGreaterThan(0);
      // Background builds never write the large snapshot exports.
      expect(fs.existsSync(path.join(repo, '.ast-graph', 'export.cypher'))).toBe(false);
      expect(fs.existsSync(path.join(repo, '.ast-graph', 'snapshot.jsonl'))).toBe(false);
    },
    20_000,
  );

  it('treats a cold repo locked by another live process as a no-op instead of failing the hook', async () => {
    const repo = makeTempRepo('hook-locked');
    const dbPath = path.join(repo, '.ast-graph', 'ast.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const pid = liveForeignPid();
    const now = Date.now();
    fs.writeFileSync(
      syncLockPath(dbPath),
      JSON.stringify({ pid, host: os.hostname(), startedAt: now, heartbeatAt: now }),
    );

    const payload = JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'src', 'a.ts') } });
    for (const coldBuild of ['inline', 'background'] as const) {
      const result = await handleHookInvocation('PostToolUse', payload, { coldBuild });
      expect(result.filesUpdated).toBe(0);
    }
    const session = await handleHookInvocation('SessionStart', JSON.stringify({ cwd: repo }), { coldBuild: 'inline' });
    expect(session.filesUpdated).toBe(0);
    expect(fileCount(dbPath)).toBe(0);
  });

  it('pre-tool-use does not statically import indexer.js or typescript so missing node_modules never bricks Bash/run_command', async () => {
    const distHook = path.resolve(__dirname, '..', 'dist', 'hook-handler.js');
    expect(fs.existsSync(distHook)).toBe(true);
    const src = fs.readFileSync(distHook, 'utf8');
    // Must not have a top-level static import of ./indexer.js or typescript
    expect(src).not.toMatch(/^\s*import\s+.*from\s+['"]\.\/indexer\.js['"]/m);
    expect(src).not.toMatch(/^\s*import\s+.*from\s+['"]typescript['"]/m);

    // Run pre-tool-use in an isolated copy of dist/ with ZERO node_modules present
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-graph-no-nm-'));
    tempDirs.push(isolated);
    const distDir = path.resolve(__dirname, '..', 'dist');
    fs.cpSync(distDir, path.join(isolated, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(isolated, 'package.json'), JSON.stringify({ type: 'module' }));

    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath, ['--no-warnings', path.join(isolated, 'dist', 'hook-handler.js'), 'pre-tool-use'], {
      input: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } }, workspacePaths: [isolated] }),
      encoding: 'utf8',
    });
    expect(JSON.parse(out.trim())).toEqual({ decision: 'allow' });
  });

  it('hook-handler keeps db/assessor/sync-lock/http lazy-loaded and honors custom busyTimeoutMs', () => {
    const distHook = path.resolve(__dirname, '..', 'dist', 'hook-handler.js');
    const src = fs.readFileSync(distHook, 'utf8');
    expect(src).not.toMatch(/^\s*import\s+.*from\s+['"]\.\/db\.js['"]/m);
    expect(src).not.toMatch(/^\s*import\s+.*from\s+['"]\.\/assessor\.js['"]/m);
    expect(src).not.toMatch(/^\s*import\s+.*from\s+['"]\.\/sync-lock\.js['"]/m);
    expect(src).not.toMatch(/^\s*import\s+.*from\s+['"]node:http['"]/m);

    const repo = makeTempRepo('busy-timeout');
    const dbPath = path.join(repo, '.ast-graph', 'ast.db');
    const db = new AstGraphDatabase(dbPath, undefined, { busyTimeoutMs: 250 });
    try {
      const row = db.db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
      expect(row.timeout).toBe(250);
    } finally {
      db.close();
    }
  });

  it('serializes background syncs across repos via the global sync lock and clamps heap size', async () => {
    expect(resolveBackgroundMaxOldSpaceMb({})).toBe(DEFAULT_BACKGROUND_MAX_OLD_SPACE_MB);
    expect(resolveBackgroundMaxOldSpaceMb({ AST_GRAPH_MAX_OLD_SPACE_MB: '64' })).toBe(256);
    expect(resolveBackgroundMaxOldSpaceMb({ AST_GRAPH_MAX_OLD_SPACE_MB: '32768' })).toBe(8192);
    expect(resolveBackgroundMaxOldSpaceMb({ AST_GRAPH_MAX_OLD_SPACE_MB: '2048' })).toBe(2048);
    expect(resolveBackgroundMaxOldSpaceMb({ AST_GRAPH_MAX_OLD_SPACE_MB: 'not-a-num' })).toBe(
      DEFAULT_BACKGROUND_MAX_OLD_SPACE_MB,
    );

    const repo = makeTempRepo('hook-global-lock');
    const dbPath = path.join(repo, '.ast-graph', 'ast.db');
    const ownerPid = liveForeignPid();
    const now = Date.now();
    fs.writeFileSync(
      globalSyncLockPath(),
      JSON.stringify({ pid: ownerPid, host: os.hostname(), startedAt: now, heartbeatAt: now }),
    );

    // Hook does not spawn a second background sync while the global lock is held.
    const hookRes = await handleHookInvocation(
      'PostToolUse',
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'src', 'a.ts') } }),
      { coldBuild: 'background' },
    );
    expect(hookRes.filesUpdated).toBe(0);
    expect(fs.existsSync(dbPath)).toBe(false);

    // Direct CLI `sync --background` also skips cleanly without loading the indexer or touching the DB.
    const cliRes = await executeCliCommand(['sync', '--background', '--workspace', repo]);
    expect(cliRes.exitCode).toBe(0);
    expect((cliRes.data as { sync: { mode: string; reason: string } }).sync.reason).toBe('global_sync_busy');
    expect(fs.existsSync(dbPath)).toBe(false);

    // Foreground (non-background) sync is not blocked by the background global lock.
    const fgRes = await executeCliCommand(['sync', '--workspace', repo]);
    expect(fgRes.exitCode).toBe(0);
    expect(fileCount(dbPath)).toBeGreaterThan(0);
  });

  it.skipIf(!fs.existsSync(distCli))(
    'warm-repo background PostToolUse skips minified/static-asset edits and updates edited source asynchronously',
    async () => {
      const repo = makeTempRepo('hook-warm-bg');
      const dbPath = path.join(repo, '.ast-graph', 'ast.db');
      await executeCliCommand(['sync', '--workspace', repo]);
      expect(fileCount(dbPath)).toBe(1);

      // Editing a compiled asset under static/assets is ignored in background mode.
      const assetPath = path.join(repo, 'cmd', 'srv', 'static', 'assets', 'index-AbCd1234.css');
      fs.mkdirSync(path.dirname(assetPath), { recursive: true });
      fs.writeFileSync(assetPath, '.a{color:red}'.repeat(600));
      const assetRes = await handleHookInvocation(
        'PostToolUse',
        JSON.stringify({ tool_name: 'Write', tool_input: { file_path: assetPath } }),
        { coldBuild: 'background' },
      );
      expect(assetRes.filesUpdated).toBe(0);

      // Adding a real source file returns immediately (0) and refreshes in the background.
      const newFile = path.join(repo, 'src', 'b.ts');
      fs.writeFileSync(newFile, 'export function beta(): number { return 2; }\n');
      const srcRes = await handleHookInvocation(
        'PostToolUse',
        JSON.stringify({ tool_name: 'Write', tool_input: { file_path: newFile } }),
        { coldBuild: 'background' },
      );
      expect(srcRes.filesUpdated).toBe(0);

      const deadline = Date.now() + 15_000;
      while (fileCount(dbPath) < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(fileCount(dbPath)).toBe(2);
    },
    20_000,
  );

  it('parses multi-rule CSS lines in O(N) without selector accumulation, skips minified/cross-review assets, and bounds DB node columns', async () => {
    const repo = makeTempRepo('css-bounds');
    // Compact (under 4 KB) multi-rule CSS line still yields distinct, short, bounded headers.
    const compactCss = ':root{--a:1;--b:2;}.card{color:red;}.btn{padding:4px;}@media (min-width:600px){.btn{padding:8px;}}';
    const adapter = new WebCompilerAdapter();
    const emitted: Array<{ id: string; name: string; qualifiedName: string; signature: string }> = [];
    adapter.indexStylesheetRegion({
      content: compactCss,
      baseLineOffset: 1,
      relPath: 'src/compact.css',
      pkgName: 'css-bounds',
      fileId: 'file#1',
      addNode: (n) => emitted.push({ id: n.id, name: n.name, qualifiedName: n.qualifiedName, signature: n.signature }),
      addEdge: () => {},
    });
    expect(emitted.length).toBeGreaterThanOrEqual(3);
    for (const n of emitted) {
      expect(n.name.length).toBeLessThanOrEqual(160);
      expect(n.id.length).toBeLessThanOrEqual(256);
    }
    const rootNode = emitted.find((n) => n.name.includes(':root'));
    expect(rootNode?.name).toContain('2 CSS vars');
    // `.btn` header must not contain `:root` or `.card` from earlier on the same line.
    const ruleNode = emitted.find((n) => n.signature.includes('.card') || n.signature.includes('.btn'));
    expect(ruleNode?.name.includes(':root')).toBe(false);

    // Minified >4 KB CSS, minified JS, static/assets bundle, and .cross-reviews are skipped,
    // while hand-written src/static/styles.css is kept.
    fs.mkdirSync(path.join(repo, 'src', 'static'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'static', 'styles.css'), '.panel {\n  display: flex;\n}\n');
    fs.writeFileSync(path.join(repo, 'src', 'minified.css'), '.x{color:#000;}'.repeat(500));
    fs.writeFileSync(path.join(repo, 'src', 'bundle.min.js'), 'function f(){return 1}');
    fs.mkdirSync(path.join(repo, 'cmd', 'app', 'static', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'cmd', 'app', 'static', 'assets', 'index-Ab12Cd34.css'), '.a{color:red}\n');
    fs.writeFileSync(path.join(repo, 'cmd', 'app', 'static', 'assets', 'vendor-Xy99Zz00.js'), 'export const v = 1;\n');
    fs.mkdirSync(path.join(repo, '.cross-reviews', 'runs', 'r1', 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.cross-reviews', 'runs', 'r1', 'evidence', 'sample.ts'), 'export const e = 1;\n');

    await executeCliCommand(['sync', '--workspace', repo]);
    const db = new AstGraphDatabase(path.join(repo, '.ast-graph', 'ast.db'));
    try {
      const tracked = [...db.getTrackedFilesMap().keys()].sort();
      expect(tracked).toEqual(['src/a.ts', 'src/static/styles.css']);

      // Direct applyBatch with an oversized 20 KB ID/name/signature gets bounded and keeps edge linkage.
      const huge = 'x'.repeat(20_000);
      const hugeId = `scip-test pkg 0.1.0 ${huge}#`;
      db.applyBatch(
        {
          compiler: 'test',
          files: [],
          nodes: [
            {
              id: hugeId,
              kind: 'Function',
              name: huge,
              qualifiedName: huge,
              packageName: 'pkg',
              filePath: 'src/a.ts',
              language: 'typescript',
              startLine: 1,
              startCol: 1,
              endLine: 1,
              endCol: 10,
              signature: huge,
              docstring: huge,
              exported: true,
              complexity: 1,
              labels: ['Function'],
              properties: { blob: huge },
            },
          ],
          edges: [
            {
              srcId: 'scip-test pkg 0.1.0 src/a.ts/',
              dstId: hugeId,
              kind: 'CONTAINS',
              filePath: 'src/a.ts',
              line: 1,
              col: 1,
              weight: 1,
              properties: {},
            },
          ],
          diagnostics: [],
        },
        false,
      );
      const row = db.db
        .prepare("SELECT id, name, qualified_name, signature, docstring, properties_json FROM nodes WHERE id LIKE 'scip-test pkg 0.1.0 %'")
        .get() as Record<string, string>;
      expect(row.id.length).toBeLessThanOrEqual(512);
      expect(row.name.length).toBeLessThanOrEqual(256);
      expect(row.qualified_name.length).toBeLessThanOrEqual(512);
      expect(row.signature.length).toBeLessThanOrEqual(1024);
      expect(row.docstring.length).toBeLessThanOrEqual(2048);
      expect(row.properties_json).toBe('{}');
      const edgeRow = db.db
        .prepare('SELECT s.id FROM edge_rows e JOIN symbol_ids s ON s.sid = e.dst_sid WHERE s.id = ?')
        .get(row.id) as { id: string } | undefined;
      expect(edgeRow?.id).toBe(row.id);
    } finally {
      db.close();
    }
  });

  it.skipIf(!fs.existsSync(distCli))(
    'syncMode=background returns immediately on a warm edit and updates the edited file via detached --target sync',
    async () => {
      const repo = makeTempRepo('hook-warm-bg');
      const dbPath = path.join(repo, '.ast-graph', 'ast.db');
      const fileA = path.join(repo, 'src', 'a.ts');

      // Seed warm index synchronously first
      await handleHookInvocation(
        'PostToolUse',
        JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: fileA } }),
        { coldBuild: 'inline', syncMode: 'inline' },
      );
      expect(fileCount(dbPath)).toBeGreaterThan(0);

      // Modify src/a.ts to add a new exported function beta()
      fs.writeFileSync(
        fileA,
        'export function alpha(): number { return 1; }\nexport function beta(): number { return 2; }\n',
      );

      const res = await handleHookInvocation(
        'PostToolUse',
        JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: fileA } }),
        { coldBuild: 'background', syncMode: 'background' },
      );
      expect(res.filesUpdated).toBe(0);
      expect(res.workspaceRoots).toEqual([repo]);

      const deadline = Date.now() + 15_000;
      let foundBeta = false;
      while (!foundBeta && Date.now() < deadline) {
        const db = new AstGraphDatabase(dbPath);
        try {
          foundBeta = db.searchSymbols('beta').length > 0;
        } finally {
          db.close();
        }
        if (!foundBeta) await new Promise((r) => setTimeout(r, 150));
      }
      expect(foundBeta).toBe(true);
    },
    20_000,
  );

  it.skipIf(!fs.existsSync(distCli))(
    'prunes deleted tracked files via background hooks (including symlinked paths) and settles without repeated syncs',
    async () => {
      const repo = makeTempRepo('hook-delete');
      const dbPath = path.join(repo, '.ast-graph', 'ast.db');
      const nestedDir = path.join(repo, 'src', 'sub');
      fs.mkdirSync(nestedDir, { recursive: true });
      const fileB = path.join(nestedDir, 'b.ts');
      fs.writeFileSync(fileB, 'export function gone(): number { return 7; }\n');

      // Also verify non-JS/CSS source files under static/assets remain tracked and fast-scan clean.
      const pyAsset = path.join(repo, 'app', 'static', 'assets', 'helper.py');
      fs.mkdirSync(path.dirname(pyAsset), { recursive: true });
      fs.writeFileSync(pyAsset, 'def helper():\n    return 1\n');

      // Symlink alias mimicking macOS /var -> /private/var or /tmp -> /private/tmp.
      const aliasParent = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-graph-alias-'));
      tempDirs.push(aliasParent);
      const repoAlias = path.join(aliasParent, 'repo-link');
      fs.symlinkSync(repo, repoAlias);

      await executeCliCommand(['sync', '--workspace', repo]);
      expect(fileCount(dbPath)).toBe(3);
      {
        const db = new AstGraphDatabase(dbPath);
        try {
          expect(isWorkspaceFilesystemClean(repo, db.getTrackedFilesMap())).toBe(true);
        } finally {
          db.close();
        }
      }

      // Delete nested directory containing b.ts, then send PostToolUse via the symlink alias path.
      fs.rmSync(nestedDir, { recursive: true, force: true });
      await handleHookInvocation(
        'PostToolUse',
        JSON.stringify({
          tool_input: { file_path: path.join(repoAlias, 'src', 'sub', 'b.ts') },
          workspacePaths: [repoAlias],
        }),
        { coldBuild: 'background' },
      );

      const deadline = Date.now() + 15_000;
      while (fileCount(dbPath) !== 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      const db = new AstGraphDatabase(dbPath);
      try {
        const tracked = [...db.getTrackedFilesMap().keys()].sort();
        expect(tracked).toEqual(['app/static/assets/helper.py', 'src/a.ts']);
        expect(isWorkspaceFilesystemClean(repo, db.getTrackedFilesMap())).toBe(true);
        const runsBefore = (db.db.prepare('SELECT COUNT(*) as c FROM sync_runs').get() as { c: number }).c;

        // Subsequent SessionStart hooks on the clean repo must not spawn further syncs.
        for (let i = 0; i < 3; i++) {
          await handleHookInvocation('SessionStart', JSON.stringify({ cwd: repo }), {
            coldBuild: 'background',
          });
        }
        // PostToolUse for a ghost file missing from both disk and index must not spawn a sync.
        await handleHookInvocation(
          'PostToolUse',
          JSON.stringify({
            tool_input: { file_path: path.join(repo, 'src', 'ghost.ts') },
            workspacePaths: [repo],
          }),
          { coldBuild: 'background' },
        );
        await new Promise((r) => setTimeout(r, 300));
        const runsAfter = (db.db.prepare('SELECT COUNT(*) as c FROM sync_runs').get() as { c: number }).c;
        expect(runsAfter).toBe(runsBefore);

        // Untargeted incremental syncWorkspace({ full: false }) also prunes deleted files directly.
        fs.unlinkSync(pyAsset);
        const indexer = new AstGraphIndexer(repo, db);
        const inc = indexer.syncWorkspace({ full: false });
        expect(inc.filesDeleted).toBe(1);
        expect([...db.getTrackedFilesMap().keys()]).toEqual(['src/a.ts']);
      } finally {
        db.close();
      }
    },
    20_000,
  );

  it('bypasses hooks completely when AST_GRAPH_DISABLE_HOOKS=1 without creating .ast-graph', async () => {
    const repo = makeTempRepo('hook-disabled');
    const prev = process.env.AST_GRAPH_DISABLE_HOOKS;
    process.env.AST_GRAPH_DISABLE_HOOKS = '1';
    try {
      const pre = await handleHookInvocation(
        'pre-tool-use',
        JSON.stringify({
          workspacePaths: [repo],
          toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
        }),
        { coldBuild: 'inline' },
      );
      expect(pre.stdoutJson).toEqual({ decision: 'allow' });
      expect(pre.filesUpdated).toBe(0);

      const post = await handleHookInvocation(
        'post-tool-use',
        JSON.stringify({ tool_input: { file_path: path.join(repo, 'src', 'a.ts') } }),
        { coldBuild: 'inline' },
      );
      expect(post.filesUpdated).toBe(0);
      expect(fs.existsSync(path.join(repo, '.ast-graph'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.AST_GRAPH_DISABLE_HOOKS;
      else process.env.AST_GRAPH_DISABLE_HOOKS = prev;
    }

    const distHook = path.resolve(__dirname, '..', 'dist', 'hook-handler.js');
    if (fs.existsSync(distHook)) {
      const { execFileSync } = await import('node:child_process');
      const out = execFileSync(process.execPath, ['--no-warnings', distHook, 'pre-tool-use'], {
        encoding: 'utf8',
        input: '',
        env: { ...process.env, AST_GRAPH_DISABLE_HOOKS: '1' },
      });
      expect(JSON.parse(out.trim())).toEqual({ decision: 'allow' });
      expect(fs.existsSync(path.join(repo, '.ast-graph'))).toBe(false);

      // Large (> 64 KB pipe buffer) stdin payload must be drained completely without EPIPE.
      const largePayload = JSON.stringify({
        workspacePaths: [repo],
        toolCall: { name: 'write_file', args: { Content: 'x'.repeat(1024 * 1024) } },
      });
      const largeResult = await new Promise<{ code: number | null; stdout: string; stdinErrors: string[] }>(
        (resolve) => {
          const child = spawn(process.execPath, ['--no-warnings', distHook, 'pre-tool-use'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, AST_GRAPH_DISABLE_HOOKS: '1' },
          });
          children.push(child);
          const stdinErrors: string[] = [];
          let stdout = '';
          child.stdin.on('error', (err) => stdinErrors.push(err.message));
          child.stdout.on('data', (chunk) => {
            stdout += String(chunk);
          });
          child.on('close', (code) => resolve({ code, stdout, stdinErrors }));
          child.stdin.end(largePayload);
        },
      );
      expect(largeResult.stdinErrors).toEqual([]);
      expect(largeResult.code).toBe(0);
      expect(JSON.parse(largeResult.stdout.trim())).toEqual({ decision: 'allow' });
      expect(fs.existsSync(path.join(repo, '.ast-graph'))).toBe(false);

      // An open, unclosed stdin pipe must still hit the idle timeout and exit cleanly without hanging.
      const started = Date.now();
      const openPipeResult = await new Promise<{ code: number | null; stdout: string; elapsedMs: number }>(
        (resolve) => {
          const child = spawn(process.execPath, ['--no-warnings', distHook, 'post-tool-use'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: { ...process.env, AST_GRAPH_DISABLE_HOOKS: '1', CLAUDE_PROJECT_DIR: repo },
          });
          children.push(child);
          let stdout = '';
          child.stdout.on('data', (chunk) => {
            stdout += String(chunk);
          });
          child.on('close', (code) => {
            child.stdin.destroy();
            resolve({ code, stdout, elapsedMs: Date.now() - started });
          });
        },
      );
      expect(openPipeResult.code).toBe(0);
      expect(openPipeResult.elapsedMs).toBeLessThan(2000);
      expect(JSON.parse(openPipeResult.stdout.trim())).toEqual({ continue: true });
    }
  });

  it('drainStdin handles TTY, ended, idle, and continuously streaming inputs within bounds', async () => {
    const { PassThrough } = await import('node:stream');

    // Already ended stream returns immediately.
    const ended = new PassThrough();
    ended.end();
    ended.resume();
    await new Promise((r) => ended.once('end', r));
    await drainStdin(ended, 500, 1000);

    // TTY stream returns immediately without waiting.
    const ttyLike = Object.assign(new PassThrough(), { isTTY: true });
    const ttyStart = Date.now();
    await drainStdin(ttyLike, 500, 1000);
    expect(Date.now() - ttyStart).toBeLessThan(150);

    // Continuous stream stops at maxTotalMs, pauses/unrefs, and tolerates a late error.
    let unrefCalled = false;
    const noisy = Object.assign(new PassThrough(), {
      unref: () => {
        unrefCalled = true;
      },
    });
    const ticker = setInterval(() => {
      if (!noisy.destroyed) noisy.write('chunk');
    }, 10);
    try {
      const start = Date.now();
      await drainStdin(noisy, 60, 120);
      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(90);
      expect(elapsed).toBeLessThan(500);
      expect(unrefCalled).toBe(true);
      expect(() => noisy.emit('error', new Error('late pipe error'))).not.toThrow();
    } finally {
      clearInterval(ticker);
      noisy.destroy();
    }
  });
});
