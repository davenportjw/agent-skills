import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isUnindexableSystemDir } from '../src/assessor.js';
import { executeCliCommand } from '../src/cli.js';
import { handleHookInvocation } from '../src/hook-handler.js';
import { AstMcpServer, PLUGIN_ROOT, isNonWorkspaceDir, isPluginInstallDir } from '../src/mcp.js';

// Isolate from the developer's real ~/GitHub repos and global registry so no real index is opened.
let fakeHome = '';
let realHome: string | undefined;
const tempDirs: string[] = [];

beforeEach(() => {
  realHome = process.env.HOME;
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-graph-home-'));
  tempDirs.push(fakeHome);
  process.env.HOME = fakeHome;
});
afterEach(() => {
  process.env.HOME = realHome;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRepo(name: string): string {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`)));
  tempDirs.push(repo);
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name, type: 'module' }));
  fs.writeFileSync(
    path.join(repo, 'src', 'thing.ts'),
    'export function rootsResolvedFunction(x: number): number {\n  return x + 1;\n}\n',
  );
  return repo;
}

function callTool(mcp: AstMcpServer, name: string, args: Record<string, unknown>) {
  const res = mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return res?.result as { isError: boolean; content: Array<{ text: string }>; structuredContent?: { workspaceRoot?: string } };
}

describe('workspace resolution', () => {
  it('detects the plugin install dir and harness plugin caches', () => {
    expect(isPluginInstallDir(PLUGIN_ROOT)).toBe(true);
    expect(isPluginInstallDir(path.join(PLUGIN_ROOT, 'dist'))).toBe(true);
    expect(isPluginInstallDir(path.join(fakeHome, '.claude', 'plugins', 'cache', 'x'))).toBe(true);
    expect(isPluginInstallDir(makeRepo('user-repo'))).toBe(false);
  });

  it('never falls back to the plugin directory; returns NO_WORKSPACE instead', () => {
    const pluginDb = path.join(PLUGIN_ROOT, '.ast-graph', 'ast.db');
    const before = fs.existsSync(pluginDb) ? fs.statSync(pluginDb).mtimeMs : null;
    const mcp = new AstMcpServer(PLUGIN_ROOT);
    try {
      expect(mcp.defaultWorkspaceRoot).toBeNull();
      const res = callTool(mcp, 'ast_search', { query: 'zzqNoSuchSymbolAnywhere' });
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/NO_WORKSPACE/);
      const after = fs.existsSync(pluginDb) ? fs.statSync(pluginDb).mtimeMs : null;
      expect(after).toBe(before);
    } finally {
      mcp.close();
    }
  });

  it('rejects an unknown explicit workspace instead of silently using the default', () => {
    const repo = makeRepo('explicit-default');
    const mcp = new AstMcpServer(repo);
    try {
      const res = callTool(mcp, 'ast_search', { query: 'rootsResolvedFunction', workspace: 'does-not-exist-repo' });
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/UNKNOWN_WORKSPACE/);
    } finally {
      mcp.close();
    }
  });

  it('uses MCP client roots (roots/list) as the default workspace', () => {
    const repo = makeRepo('client-root');
    const mcp = new AstMcpServer(PLUGIN_ROOT);
    const outbound: Array<Record<string, unknown>> = [];
    mcp.sendToClient = (msg) => outbound.push(msg);
    try {
      mcp.handleRequest({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { capabilities: { roots: { listChanged: true } } },
      });
      expect(mcp.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
      expect(outbound).toHaveLength(1);
      expect(outbound[0]?.method).toBe('roots/list');

      // Client answers the server-initiated request; plugin-dir roots are ignored.
      const reply = {
        jsonrpc: '2.0',
        id: outbound[0]!.id,
        result: { roots: [{ uri: pathToFileURL(PLUGIN_ROOT).href }, { uri: pathToFileURL(repo).href }] },
      };
      expect(mcp.handleRequest(reply as never)).toBeNull();
      expect(mcp.getClientRoots()).toEqual([repo]);

      const res = callTool(mcp, 'ast_search', { query: 'rootsResolvedFunction' });
      expect(res.isError).toBe(false);
      expect(res.structuredContent?.workspaceRoot).toBe(repo);
      expect(res.content[0]?.text).toContain('rootsResolvedFunction');
    } finally {
      mcp.close();
    }
  });

  it('a single client root with a never-synced index wins over another indexed repo with the same symbol', () => {
    const rootRepo = makeRepo('client-root-unsynced');
    const otherRepo = makeRepo('other-indexed');
    const mcp = new AstMcpServer(PLUGIN_ROOT);
    try {
      // Index the other repo so it is a live, populated candidate in the pool.
      expect(callTool(mcp, 'ast_sync', { workspace: otherRepo, full: true }).isError).toBe(false);
      mcp.setClientRoots([pathToFileURL(rootRepo).href]);
      const res = callTool(mcp, 'ast_search', { query: 'rootsResolvedFunction' });
      expect(res.isError).toBe(false);
      expect(res.structuredContent?.workspaceRoot).toBe(rootRepo);
    } finally {
      mcp.close();
    }
  });

  it('does not request roots when the client did not advertise the capability', () => {
    const mcp = new AstMcpServer(PLUGIN_ROOT);
    const outbound: Array<Record<string, unknown>> = [];
    mcp.sendToClient = (msg) => outbound.push(msg);
    try {
      mcp.handleRequest({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { capabilities: {} } });
      mcp.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(outbound).toHaveLength(0);
    } finally {
      mcp.close();
    }
  });

  it('treats filesystem root, home dir, tmp root, and non-directories as non-workspace dirs', () => {
    const repo = makeRepo('valid-sub-repo');
    expect(isUnindexableSystemDir('/')).toBe(true);
    expect(isUnindexableSystemDir(fakeHome)).toBe(true);
    if (process.platform === 'darwin') {
      expect(isUnindexableSystemDir(fakeHome.toLowerCase())).toBe(true);
    }
    expect(isUnindexableSystemDir(os.tmpdir())).toBe(true);
    expect(isUnindexableSystemDir('/tmp')).toBe(true);
    expect(isUnindexableSystemDir(repo)).toBe(false);

    expect(isNonWorkspaceDir('')).toBe(true);
    expect(isNonWorkspaceDir('/')).toBe(true);
    expect(isNonWorkspaceDir(fakeHome)).toBe(true);
    expect(isNonWorkspaceDir(path.join(repo, 'package.json'))).toBe(true);
    expect(isNonWorkspaceDir(path.join(repo, 'does-not-exist'))).toBe(true);
    expect(isNonWorkspaceDir(repo)).toBe(false);
  });

  it('starts cleanly when launched from filesystem root (/) or home dir without mkdir /.ast-graph', () => {
    const repo = makeRepo('launched-from-root');
    const mcpRoot = new AstMcpServer('/');
    try {
      expect(mcpRoot.defaultWorkspaceRoot).toBeNull();
      const init = mcpRoot.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      expect(init?.error).toBeUndefined();
      expect((init?.result as { serverInfo?: { name?: string } })?.serverInfo?.name).toBe('ast-graph');

      const noWs = callTool(mcpRoot, 'ast_search', { query: 'rootsResolvedFunction' });
      expect(noWs.isError).toBe(true);
      expect(noWs.content[0]?.text).toMatch(/NO_WORKSPACE/);
      expect(noWs.content[0]?.text).toContain('non-workspace directory');

      // Explicit workspace and client roots still work cleanly
      mcpRoot.setClientRoots([pathToFileURL('/').href, pathToFileURL(fakeHome).href, pathToFileURL(repo).href]);
      expect(mcpRoot.getClientRoots()).toEqual([repo]);
      const ok = callTool(mcpRoot, 'ast_search', { query: 'rootsResolvedFunction' });
      expect(ok.isError).toBe(false);
      expect(ok.structuredContent?.workspaceRoot).toBe(repo);
    } finally {
      mcpRoot.close();
    }

    const mcpHome = new AstMcpServer(fakeHome);
    try {
      expect(mcpHome.defaultWorkspaceRoot).toBeNull();
      expect(fs.existsSync(path.join(fakeHome, '.ast-graph'))).toBe(false);
    } finally {
      mcpHome.close();
    }
  });

  it('rejects explicit system/root workspace args cleanly and ignores non-repo absolute file paths', () => {
    const mcp = new AstMcpServer('/');
    try {
      const res = callTool(mcp, 'ast_sync', { workspace: '/' });
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/INVALID_WORKSPACE/);

      const hostsRes = callTool(mcp, 'ast_outline', { filePath: '/etc/hosts' });
      expect(hostsRes.isError).toBe(true);
      expect(hostsRes.content[0]?.text).toMatch(/NO_WORKSPACE/);
    } finally {
      mcp.close();
    }

    // Relative workspace names must not resolve against $HOME when launched from $HOME
    const homeChild = path.join(fakeHome, 'GitHub');
    fs.mkdirSync(homeChild, { recursive: true });
    const mcpHome = new AstMcpServer(fakeHome);
    try {
      const relRes = callTool(mcpHome, 'ast_search', { query: 'rootsResolvedFunction', workspace: 'GitHub' });
      expect(relRes.isError).toBe(true);
      expect(relRes.content[0]?.text).toMatch(/UNKNOWN_WORKSPACE/);
      expect(fs.existsSync(path.join(homeChild, '.ast-graph'))).toBe(false);
    } finally {
      mcpHome.close();
    }
  });

  it('survives an unwritable/read-only launch directory (empty or pre-indexed) without crashing on startup', () => {
    // Skip when running as root (uid 0 bypasses POSIX chmod 0o555)
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const roDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ast-graph-ro-')));
    tempDirs.push(roDir);
    fs.chmodSync(roDir, 0o555);
    const repo = makeRepo('explicit-after-ro');
    try {
      const mcp = new AstMcpServer(roDir);
      try {
        expect(mcp.defaultWorkspaceRoot).toBeNull();
        const res = callTool(mcp, 'ast_search', { query: 'rootsResolvedFunction', workspace: repo });
        expect(res.isError).toBe(false);
        expect(res.structuredContent?.workspaceRoot).toBe(repo);
      } finally {
        mcp.close();
      }
    } finally {
      fs.chmodSync(roDir, 0o755);
    }

    // Pre-indexed directory whose `.ast-graph/ast.db` already exists, now read-only (SQLITE_READONLY)
    const roIndexed = makeRepo('ro-preindexed');
    const setupMcp = new AstMcpServer(roIndexed);
    setupMcp.close();
    const astDir = path.join(roIndexed, '.ast-graph');
    const dbFile = path.join(astDir, 'ast.db');
    fs.chmodSync(dbFile, 0o444);
    fs.chmodSync(astDir, 0o555);
    fs.chmodSync(roIndexed, 0o555);
    try {
      const mcp = new AstMcpServer(roIndexed);
      try {
        expect(mcp.defaultWorkspaceRoot).toBeNull();
        const res = callTool(mcp, 'ast_search', { query: 'rootsResolvedFunction', workspace: repo });
        expect(res.isError).toBe(false);
        expect(res.structuredContent?.workspaceRoot).toBe(repo);
      } finally {
        mcp.close();
      }
    } finally {
      fs.chmodSync(roIndexed, 0o755);
      fs.chmodSync(astDir, 0o755);
      fs.chmodSync(dbFile, 0o644);
    }
  });

  it('starts cleanly when launch cwd is unavailable (empty string) and rethrows non-FS database errors', () => {
    const mcpEmpty = new AstMcpServer('');
    try {
      expect(mcpEmpty.defaultWorkspaceRoot).toBeNull();
      const res = callTool(mcpEmpty, 'ast_search', { query: 'rootsResolvedFunction' });
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toMatch(/NO_WORKSPACE/);
      expect(res.content[0]?.text).toContain('unavailable working directory');

      const unknownRel = callTool(mcpEmpty, 'ast_search', {
        query: 'rootsResolvedFunction',
        workspace: 'nonexistent-relative-repo',
      });
      expect(unknownRel.isError).toBe(true);
      expect(unknownRel.content[0]?.text).toMatch(/UNKNOWN_WORKSPACE/);
    } finally {
      mcpEmpty.close();
    }

    // Real DB/schema errors in a valid repo must NOT be silently swallowed as "unwritable"
    const repo = makeRepo('schema-too-new');
    const astDir = path.join(repo, '.ast-graph');
    fs.mkdirSync(astDir, { recursive: true });
    const rawDb = new DatabaseSync(path.join(astDir, 'ast.db'));
    rawDb.exec('PRAGMA user_version = 999999;');
    rawDb.close();
    expect(() => new AstMcpServer(repo)).toThrow(/SCHEMA_TOO_NEW/);
  });

  it('hooks and CLI reject or skip filesystem root (/) and $HOME git commands without indexing them', async () => {
    const hookRes = await handleHookInvocation(
      'session-start',
      JSON.stringify({ workspacePaths: ['/'] }),
      { coldBuild: 'inline' },
    );
    expect(hookRes.workspaceRoots).toEqual([]);
    expect(hookRes.filesUpdated).toBe(0);

    // post-tool-use git lifecycle commands in / or ~ (even with ~/.git) must never index / or ~
    fs.mkdirSync(path.join(fakeHome, '.git'), { recursive: true });
    for (const coldBuild of ['inline', 'background'] as const) {
      const gitHome = await handleHookInvocation(
        'post-tool-use',
        JSON.stringify({
          cwd: fakeHome,
          toolCall: { name: 'run_command', args: { CommandLine: 'git pull' } },
        }),
        { coldBuild },
      );
      expect(gitHome.workspaceRoots).toEqual([]);
      expect(gitHome.filesUpdated).toBe(0);
      expect(fs.existsSync(path.join(fakeHome, '.ast-graph'))).toBe(false);

      const gitRoot = await handleHookInvocation(
        'post-tool-use',
        JSON.stringify({
          cwd: '/',
          toolCall: { name: 'run_command', args: { CommandLine: 'git checkout main' } },
        }),
        { coldBuild },
      );
      expect(gitRoot.workspaceRoots).toEqual([]);
      expect(gitRoot.filesUpdated).toBe(0);
    }

    const cliRes = await executeCliCommand(['status', '--workspace', '/', '--json']);
    expect(cliRes.exitCode).toBe(2);
    expect(JSON.parse(cliRes.output).error).toBe('INVALID_WORKSPACE');
  });

  it('built dist/mcp.js handles JSON-RPC initialize when spawned with cwd=/ or cwd=$HOME', () => {
    const distMcp = path.join(PLUGIN_ROOT, 'dist', 'mcp.js');
    expect(fs.existsSync(distMcp)).toBe(true);
    const initReq = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });

    for (const spawnOpts of [
      { cwd: '/', env: { ...process.env, HOME: fakeHome } },
      { cwd: fakeHome, env: { ...process.env, HOME: fakeHome } },
    ]) {
      const proc = spawnSync(process.execPath, ['--no-warnings', distMcp], {
        ...spawnOpts,
        input: `${initReq}\n`,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(proc.status).toBe(0);
      expect(proc.stderr).not.toContain('ENOENT');
      const firstLine = proc.stdout.trim().split('\n')[0] ?? '';
      const parsed = JSON.parse(firstLine) as { id?: number; result?: { serverInfo?: { name?: string } } };
      expect(parsed.id).toBe(1);
      expect(parsed.result?.serverInfo?.name).toBe('ast-graph');
    }
    expect(fs.existsSync(path.join(fakeHome, '.ast-graph'))).toBe(false);
  });
});
