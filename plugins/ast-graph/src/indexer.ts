import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import ts from 'typescript';
import { ContractCompilerAdapter } from './adapters/contract-adapter.js';
import { DockerfileCompilerAdapter } from './adapters/dockerfile-adapter.js';
import { GoCompilerAdapter } from './adapters/go-adapter.js';
import { PolyglotCompilerAdapter } from './adapters/polyglot-adapter.js';
import { PythonCompilerAdapter } from './adapters/python-adapter.js';
import { RustCompilerAdapter } from './adapters/rust-adapter.js';
import { SqlCompilerAdapter } from './adapters/sql-adapter.js';
import { TerraformCompilerAdapter } from './adapters/terraform-adapter.js';
import { TypeScriptCompilerAdapter, isPublicMember } from './adapters/ts-adapter.js';
import { WebCompilerAdapter } from './adapters/web-adapter.js';
import {
  assessWorkspace,
  canonicalizeWorkspaceRoot,
  resolveGitHeadSignature,
  resolveGitInfo,
} from './assessor.js';
import type { AstGraphDatabase } from './db.js';
import { isPathInExcludedSubtree } from './repo-boundary.js';
import { isIgnoredAssetPath, isLikelyMinifiedAssetFile } from './candidate-files.js';
import { activeLockOwner, syncLockPath, tryAcquireSyncLock, type SyncLockInfo } from './sync-lock.js';
import type {
  CompilerGraphBatch,
  EdgeKind,
  GraphEdgeRecord,
  GraphFileRecord,
  GraphNodeRecord,
  NodeKind,
  ProjectAssessmentManifest,
  ScipSymbolUri,
} from './types.js';

export interface SyncResult {
  mode: 'full' | 'incremental' | 'noop';
  durationMs: number;
  filesScanned: number;
  filesUpdated: number;
  filesDeleted: number;
  totals: {
    files: number;
    nodes: number;
    edges: number;
    diagnostics: number;
    packages: number;
  };
  manifest?: ProjectAssessmentManifest;
  /** Set when another live process owns the repo's sync lock; results come from the last committed index. */
  lockedBy?: { pid: number; startedAt: number };
}

export class AstGraphIndexer {
  public readonly workspaceRoot: string;
  public readonly db: AstGraphDatabase;
  public readonly tsAdapter: TypeScriptCompilerAdapter;
  public readonly tfAdapter: TerraformCompilerAdapter;
  public readonly pyAdapter: PythonCompilerAdapter;
  public readonly goAdapter: GoCompilerAdapter;
  public readonly sqlAdapter: SqlCompilerAdapter;
  public readonly webAdapter: WebCompilerAdapter;
  public readonly dockerAdapter: DockerfileCompilerAdapter;
  public readonly contractAdapter: ContractCompilerAdapter;
  public readonly rustAdapter: RustCompilerAdapter;
  public readonly polyglotAdapter: PolyglotCompilerAdapter;

  constructor(workspaceRoot: string, db: AstGraphDatabase) {
    this.workspaceRoot = canonicalizeWorkspaceRoot(workspaceRoot);
    this.db = db;
    this.db.verifyRepoBinding(this.workspaceRoot);
    this.tsAdapter = new TypeScriptCompilerAdapter();
    this.tfAdapter = new TerraformCompilerAdapter();
    this.pyAdapter = new PythonCompilerAdapter();
    this.goAdapter = new GoCompilerAdapter();
    this.sqlAdapter = new SqlCompilerAdapter();
    this.webAdapter = new WebCompilerAdapter();
    this.dockerAdapter = new DockerfileCompilerAdapter();
    this.contractAdapter = new ContractCompilerAdapter();
    this.rustAdapter = new RustCompilerAdapter();
    this.polyglotAdapter = new PolyglotCompilerAdapter();
  }

  public normalizeRelPath(filePath: string): string {
    const abs = path.isAbsolute(filePath)
      ? filePath
      : path.resolve(this.workspaceRoot, filePath);
    return path.relative(this.workspaceRoot, abs).split(path.sep).join('/');
  }

  public discoverAllCandidateFiles(): string[] {
    const tsFiles = this.tsAdapter.discoverAllSourceFiles(this.workspaceRoot);
    const tfFiles = this.tfAdapter.discoverTfFiles(this.workspaceRoot);
    const pyFiles = this.pyAdapter.discoverPythonFiles(this.workspaceRoot);
    const goFiles = this.goAdapter.discoverGoFiles(this.workspaceRoot);
    const sqlFiles = this.sqlAdapter.discoverSqlFiles(this.workspaceRoot);
    const webFiles = this.webAdapter.discoverWebFiles(this.workspaceRoot);
    const dockerFiles = this.dockerAdapter.discoverDockerfiles(this.workspaceRoot);
    const contractFiles = this.contractAdapter.discoverContractFiles(this.workspaceRoot);
    const rustFiles = this.rustAdapter.discoverRustFiles(this.workspaceRoot);
    const polyglotFiles = this.polyglotAdapter.discoverPolyglotFiles(this.workspaceRoot);
    return [
      ...tsFiles,
      ...tfFiles,
      ...pyFiles,
      ...goFiles,
      ...sqlFiles,
      ...webFiles,
      ...dockerFiles,
      ...contractFiles,
      ...rustFiles,
      ...polyglotFiles,
    ];
  }

  /**
   * Fast (<3ms) check comparing filesystem mtimeMs and SHA-256 against tracked files in SQLite.
   * Automatically incrementally re-indexes any modified/added/deleted files.
   */
  /**
   * When opening a newly created Git worktree whose index is still empty, seed its `ast.db` from
   * the parent repository's index (~10ms) so the worktree avoids a multi-second cold parse.
   */
  private trySeedWorktreeFromParent(): boolean {
    if (this.db.dbPath === ':memory:' || this.db.getCounts().files > 0) return false;
    const gitInfo = resolveGitInfo(this.workspaceRoot);
    if (!gitInfo?.isWorktree || !gitInfo.parentRepoRoot) return false;
    const parentDbPath = path.join(gitInfo.parentRepoRoot, '.ast-graph', 'ast.db');
    if (!fs.existsSync(parentDbPath)) return false;

    const lock = tryAcquireSyncLock(this.db.dbPath);
    if (!lock) return false;
    try {
      assessWorkspace(this.workspaceRoot);
      return this.db.seedFromParentDatabase(parentDbPath, this.workspaceRoot);
    } finally {
      lock.release();
    }
  }

  private refreshTrackedMtimes(updates: Array<{ relPath: string; mtimeMs: number }>): void {
    if (updates.length === 0) return;
    try {
      const stmt = this.db.db.prepare('UPDATE files SET mtime_ms = ? WHERE file_path = ?');
      this.db.db.exec('BEGIN IMMEDIATE');
      try {
        for (const u of updates) {
          stmt.run(u.mtimeMs, u.relPath);
        }
        this.db.db.exec('COMMIT');
      } catch {
        try {
          this.db.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
      }
    } catch {
      // non-fatal
    }
  }

  public lazySyncIfDirty(options?: { targetFileHint?: string; onHeartbeat?: () => void }): SyncResult {
    const t0 = performance.now();
    let tracked = this.db.getTrackedFilesMap();
    const owner = activeLockOwner(syncLockPath(this.db.dbPath));
    if (owner && owner.pid !== process.pid) {
      // Another session/hook/daemon is indexing this repo: serve the last committed index instead of
      // rescanning or queueing behind its write transaction.
      if (tracked.size === 0) {
        throw new Error(
          `INDEX_BUILDING: another process (pid ${owner.pid}) is building the index for ${this.workspaceRoot}` +
            ` (started ${Math.round((Date.now() - owner.startedAt) / 1000)}s ago); retry shortly.`,
        );
      }
      return this.busyResult(t0, owner);
    }
    if (tracked.size === 0) {
      if (this.trySeedWorktreeFromParent()) {
        tracked = this.db.getTrackedFilesMap();
      }
      if (tracked.size === 0) {
        return this.syncWorkspace({ full: true, onHeartbeat: options?.onHeartbeat });
      }
    }

    const currentHead = resolveGitHeadSignature(this.workspaceRoot);
    const storedHead = this.db.getMeta('last_git_head');
    const headChanged = Boolean(currentHead && currentHead !== storedHead);

    // Fast path for target-scoped queries (e.g., outline <file>): only stat/sync the requested file
    // when Git HEAD has not changed since the last sync (branch switches / pulls must scan the repo).
    if (options?.targetFileHint && !headChanged) {
      const cleanHint = options.targetFileHint.replace(/\\/g, '/').replace(/^\.\//, '');
      let matchedRel: string | null = null;
      if (tracked.has(cleanHint)) {
        matchedRel = cleanHint;
      } else {
        for (const rel of tracked.keys()) {
          if (rel.endsWith(cleanHint)) {
            matchedRel = rel;
            break;
          }
        }
      }
      if (matchedRel) {
        const absPath = path.join(this.workspaceRoot, matchedRel);
        const prev = tracked.get(matchedRel);
        try {
          const stat = fs.statSync(absPath);
          if (!prev || Math.abs(stat.mtimeMs - prev.mtimeMs) > 1) {
            const content = fs.readFileSync(absPath, 'utf8');
            const sha256 = crypto.createHash('sha256').update(content).digest('hex');
            if (!prev || sha256 !== prev.sha256) {
              return this.syncWorkspace({ full: false, targetPaths: [matchedRel], onHeartbeat: options?.onHeartbeat });
            }
          }
          return {
            mode: 'noop',
            durationMs: performance.now() - t0,
            filesScanned: 1,
            filesUpdated: 0,
            filesDeleted: 0,
            totals: this.db.getCounts(),
          };
        } catch {
          // Fall through to full candidate check if file was moved/deleted
        }
      }
    }

    const candidates = this.discoverAllCandidateFiles();
    const currentRelSet = new Set<string>();
    const dirtyRelPaths: string[] = [];
    const mtimeUpdates: Array<{ relPath: string; mtimeMs: number }> = [];

    for (const absPath of candidates) {
      const relPath = this.normalizeRelPath(absPath);
      currentRelSet.add(relPath);
      const prev = tracked.get(relPath);
      try {
        const stat = fs.statSync(absPath);
        if (!prev || headChanged || Math.abs(stat.mtimeMs - prev.mtimeMs) > 1) {
          const content = fs.readFileSync(absPath, 'utf8');
          const sha256 = crypto.createHash('sha256').update(content).digest('hex');
          if (!prev || sha256 !== prev.sha256) {
            dirtyRelPaths.push(relPath);
          } else if (Math.abs(stat.mtimeMs - prev.mtimeMs) > 1) {
            mtimeUpdates.push({ relPath, mtimeMs: stat.mtimeMs });
          }
        }
      } catch {
        // File might have been removed mid-scan
      }
    }

    let hasMissingTracked = false;
    for (const trackedRel of tracked.keys()) {
      if (!currentRelSet.has(trackedRel)) {
        hasMissingTracked = true;
        break;
      }
    }

    if (dirtyRelPaths.length > 0) {
      if (hasMissingTracked || mtimeUpdates.length > 0) {
        const preLock = tryAcquireSyncLock(this.db.dbPath);
        if (preLock) {
          try {
            if (hasMissingTracked) this.db.removeDeletedFiles(currentRelSet);
            if (mtimeUpdates.length > 0) this.refreshTrackedMtimes(mtimeUpdates);
          } finally {
            preLock.release();
          }
        }
      }
      return this.syncWorkspace({ full: false, targetPaths: dirtyRelPaths, onHeartbeat: options?.onHeartbeat });
    }

    if (!hasMissingTracked && mtimeUpdates.length === 0 && !headChanged) {
      return {
        mode: 'noop',
        durationMs: performance.now() - t0,
        filesScanned: candidates.length,
        filesUpdated: 0,
        filesDeleted: 0,
        totals: this.db.getCounts(),
      };
    }

    let deletedCount = 0;
    const metaLock = tryAcquireSyncLock(this.db.dbPath);
    if (metaLock) {
      try {
        if (hasMissingTracked) {
          deletedCount = this.db.removeDeletedFiles(currentRelSet);
        }
        if (mtimeUpdates.length > 0) {
          this.refreshTrackedMtimes(mtimeUpdates);
        }
        if (currentHead) {
          this.db.setMeta('last_git_head', currentHead);
        }
        if (deletedCount > 0) {
          const durationMs = performance.now() - t0;
          this.db.recordSyncRun({
            durationMs,
            mode: 'incremental',
            filesScanned: candidates.length,
            filesUpdated: 0,
          });
          this.db.compactIfNeeded();
        }
        this.db.checkpointWal();
      } finally {
        metaLock.release();
      }
    }

    return {
      mode: deletedCount > 0 ? 'incremental' : 'noop',
      durationMs: performance.now() - t0,
      filesScanned: candidates.length,
      filesUpdated: 0,
      filesDeleted: deletedCount,
      totals: this.db.getCounts(),
    };
  }

  private busyResult(t0: number, owner: SyncLockInfo): SyncResult {
    return {
      mode: 'noop',
      durationMs: performance.now() - t0,
      filesScanned: 0,
      filesUpdated: 0,
      filesDeleted: 0,
      totals: this.db.getCounts(),
      lockedBy: { pid: owner.pid, startedAt: owner.startedAt },
    };
  }

  public syncWorkspace(options: {
    full?: boolean;
    targetPaths?: string[];
    force?: boolean;
    exportSnapshots?: boolean;
    onHeartbeat?: () => void;
  } = {}): SyncResult {
    const t0 = performance.now();
    let tracked = this.db.getTrackedFilesMap();
    if (tracked.size === 0 && !options.full && !options.force && (!options.targetPaths || options.targetPaths.length === 0)) {
      if (this.trySeedWorktreeFromParent()) {
        return this.lazySyncIfDirty({ onHeartbeat: options.onHeartbeat });
      }
      tracked = this.db.getTrackedFilesMap();
    }
    const isCold = tracked.size === 0 || Boolean(options.full);
    const lock = tryAcquireSyncLock(this.db.dbPath);
    if (!lock) {
      // Never run two writers against one repo index (even for cold/forced syncs): concurrent full
      // re-indexes were the source of multi-minute MCP stalls when several sessions shared a repo.
      const owner = activeLockOwner(syncLockPath(this.db.dbPath)) ?? {
        pid: -1,
        host: '',
        startedAt: Date.now(),
        heartbeatAt: Date.now(),
      };
      if (tracked.size === 0) {
        throw new Error(
          `INDEX_BUILDING: another process (pid ${owner.pid}) is building the index for ${this.workspaceRoot}; retry shortly.`,
        );
      }
      return this.busyResult(t0, owner);
    }
    const beat = () => {
      lock.heartbeat();
      options.onHeartbeat?.();
    };
    const releaseLock = () => {
      this.db.checkpointWal();
      lock.release();
    };

    try {
      const manifest = assessWorkspace(this.workspaceRoot);
      this.db.verifyRepoBinding(this.workspaceRoot);

      if (isCold) {
        const candidates = this.discoverAllCandidateFiles();
        const currentRelSet = new Set(candidates.map((c) => this.normalizeRelPath(c)));
        const deletedCount = this.db.removeDeletedFiles(currentRelSet);

        const tsBatch = this.tsAdapter.extract(this.workspaceRoot);
        if (tsBatch.files.length > 0 || tsBatch.nodes.length > 0) {
          this.db.applyBatch(tsBatch, true);
          beat();
        }

        const tfBatch = this.tfAdapter.extract(this.workspaceRoot);
        if (tfBatch.files.length > 0 || tfBatch.nodes.length > 0) {
          this.db.applyBatch(tfBatch, true);
          beat();
        }

        const pyBatch = this.pyAdapter.extract(this.workspaceRoot);
        if (pyBatch.files.length > 0 || pyBatch.nodes.length > 0) {
          this.db.applyBatch(pyBatch, true);
          beat();
        }

        const goBatch = this.goAdapter.extract(this.workspaceRoot);
        if (goBatch.files.length > 0 || goBatch.nodes.length > 0) {
          this.db.applyBatch(goBatch, true);
          beat();
        }

        const sqlBatch = this.sqlAdapter.extract(this.workspaceRoot);
        if (sqlBatch.files.length > 0 || sqlBatch.nodes.length > 0) {
          this.db.applyBatch(sqlBatch, true);
          beat();
        }

        const webBatch = this.webAdapter.extract(this.workspaceRoot);
        if (webBatch.files.length > 0 || webBatch.nodes.length > 0) {
          this.db.applyBatch(webBatch, true);
          beat();
        }

        const dockerBatch = this.dockerAdapter.extract(this.workspaceRoot);
        if (dockerBatch.files.length > 0 || dockerBatch.nodes.length > 0) {
          this.db.applyBatch(dockerBatch, true);
          beat();
        }

        const contractBatch = this.contractAdapter.extract(this.workspaceRoot);
        if (contractBatch.files.length > 0 || contractBatch.nodes.length > 0) {
          this.db.applyBatch(contractBatch, true);
          beat();
        }

        const rustBatch = this.rustAdapter.extract(this.workspaceRoot);
        if (rustBatch.files.length > 0 || rustBatch.nodes.length > 0) {
          this.db.applyBatch(rustBatch, true);
          beat();
        }

        const polyglotBatch = this.polyglotAdapter.extract(this.workspaceRoot);
        if (polyglotBatch.files.length > 0 || polyglotBatch.nodes.length > 0) {
          this.db.applyBatch(polyglotBatch, true);
          beat();
        }

        if (options.exportSnapshots) {
          this.db.exportGraph(path.dirname(this.db.dbPath));
        }

        const durationMs = performance.now() - t0;
        const updatedCount =
          tsBatch.files.length +
          tfBatch.files.length +
          pyBatch.files.length +
          goBatch.files.length +
          sqlBatch.files.length +
          webBatch.files.length +
          dockerBatch.files.length +
          contractBatch.files.length +
          rustBatch.files.length +
          polyglotBatch.files.length;
        const headSig = resolveGitHeadSignature(this.workspaceRoot);
        if (headSig) {
          this.db.setMeta('last_git_head', headSig);
        }
        this.db.recordSyncRun({
          durationMs,
          mode: 'full',
          filesScanned: candidates.length,
          filesUpdated: updatedCount,
        });
        this.db.compactIfNeeded();

        return {
          mode: 'full',
          durationMs,
          filesScanned: candidates.length,
          filesUpdated: updatedCount,
          filesDeleted: deletedCount,
          totals: this.db.getCounts(),
          manifest,
        };
      }

      // Incremental sync for targetPaths (or auto-discovered dirty files)
      const isUntargeted = !options.targetPaths || options.targetPaths.length === 0;
      const rawTargets = isUntargeted
        ? this.discoverAllCandidateFiles().map((p) => this.normalizeRelPath(p))
        : options.targetPaths!.map((p) => this.normalizeRelPath(p));
      // Explicit targets (hooks, daemon watchers) bypass the walkers; never index files that live in
      // a nested worktree/submodule/clone or an excluded directory.
      const scopedTargets = rawTargets.filter(
        (rel) => !isPathInExcludedSubtree(path.join(this.workspaceRoot, rel), this.workspaceRoot),
      );
      rawTargets.length = 0;
      rawTargets.push(...scopedTargets);

      const tsTargets: string[] = [];
      const tfTargets: string[] = [];
      const pyTargets: string[] = [];
      const goTargets: string[] = [];
      const sqlTargets: string[] = [];
      const webTargets: string[] = [];
      const dockerTargets: string[] = [];
      const contractTargets: string[] = [];
      const rustTargets: string[] = [];
      const polyglotTargets: string[] = [];
      let deletedCount = isUntargeted ? this.db.removeDeletedFiles(new Set(rawTargets)) : 0;

      for (const relPath of rawTargets) {
        const absPath = path.join(this.workspaceRoot, relPath);
        if (!fs.existsSync(absPath)) {
          // File was deleted
          const allTracked = new Set(tracked.keys());
          allTracked.delete(relPath);
          deletedCount += this.db.removeDeletedFiles(allTracked);
          continue;
        }
        if (isIgnoredAssetPath(relPath) || isLikelyMinifiedAssetFile(absPath)) {
          if (tracked.has(relPath)) {
            const allTracked = new Set(tracked.keys());
            allTracked.delete(relPath);
            deletedCount += this.db.removeDeletedFiles(allTracked);
          }
          continue;
        }

        if (!options.force) {
          const prev = tracked.get(relPath);
          if (prev) {
            const content = fs.readFileSync(absPath, 'utf8');
            const sha256 = crypto.createHash('sha256').update(content).digest('hex');
            if (sha256 === prev.sha256) {
              continue;
            }
          }
        }

        if (this.tsAdapter.supportsFile(relPath)) {
          tsTargets.push(relPath);
        } else if (this.tfAdapter.supportsFile(relPath)) {
          tfTargets.push(relPath);
        } else if (this.pyAdapter.supportsFile(relPath)) {
          pyTargets.push(relPath);
        } else if (this.goAdapter.supportsFile(relPath)) {
          goTargets.push(relPath);
        } else if (this.sqlAdapter.supportsFile(relPath)) {
          sqlTargets.push(relPath);
        } else if (this.webAdapter.supportsFile(relPath)) {
          webTargets.push(relPath);
        } else if (this.dockerAdapter.supportsFile(relPath)) {
          dockerTargets.push(absPath);
        } else if (this.contractAdapter.supportsFile(relPath)) {
          contractTargets.push(absPath);
        } else if (this.rustAdapter.supportsFile(relPath)) {
          rustTargets.push(absPath);
        } else if (this.polyglotAdapter.supportsFile(relPath)) {
          polyglotTargets.push(absPath);
        }
      }

      let filesUpdated = 0;

      if (tsTargets.length > 0) {
        if (tsTargets.length <= 32 && tracked.size > 0) {
          // Fast incremental AST + symbol-table resolution (<45ms for up to 32 files)
          const fastBatch = this.extractFastIncrementalTsBatch(tsTargets);
          this.db.applyBatch(fastBatch, true);
          beat();
          filesUpdated += fastBatch.files.length;
        } else {
          const tsBatch = this.tsAdapter.extract(this.workspaceRoot, tsTargets);
          this.db.applyBatch(tsBatch, true);
          beat();
          filesUpdated += tsBatch.files.length;
        }
      }

      if (tfTargets.length > 0) {
        const tfBatch = this.tfAdapter.extract(this.workspaceRoot, tfTargets);
        this.db.applyBatch(tfBatch, true);
        beat();
        filesUpdated += tfBatch.files.length;
      }

      if (pyTargets.length > 0) {
        const pyBatch = this.pyAdapter.extract(this.workspaceRoot, pyTargets);
        this.db.applyBatch(pyBatch, true);
        beat();
        filesUpdated += pyBatch.files.length;
      }

      if (goTargets.length > 0) {
        const goBatch = this.goAdapter.extract(this.workspaceRoot, goTargets);
        this.db.applyBatch(goBatch, true);
        beat();
        filesUpdated += goBatch.files.length;
      }

      if (sqlTargets.length > 0) {
        const sqlBatch = this.sqlAdapter.extract(this.workspaceRoot, sqlTargets);
        this.db.applyBatch(sqlBatch, true);
        beat();
        filesUpdated += sqlBatch.files.length;
      }

      if (webTargets.length > 0) {
        const webBatch = this.webAdapter.extract(this.workspaceRoot, webTargets);
        this.db.applyBatch(webBatch, true);
        beat();
        filesUpdated += webBatch.files.length;
      }

      if (dockerTargets.length > 0) {
        const dockerBatch = this.dockerAdapter.extract(this.workspaceRoot, dockerTargets);
        this.db.applyBatch(dockerBatch, true);
        beat();
        filesUpdated += dockerBatch.files.length;
      }

      if (contractTargets.length > 0) {
        const contractBatch = this.contractAdapter.extract(this.workspaceRoot, contractTargets);
        this.db.applyBatch(contractBatch, true);
        beat();
        filesUpdated += contractBatch.files.length;
      }

      if (rustTargets.length > 0) {
        const rustBatch = this.rustAdapter.extract(this.workspaceRoot, rustTargets);
        this.db.applyBatch(rustBatch, true);
        beat();
        filesUpdated += rustBatch.files.length;
      }

      if (polyglotTargets.length > 0) {
        const polyglotBatch = this.polyglotAdapter.extract(this.workspaceRoot, polyglotTargets);
        this.db.applyBatch(polyglotBatch, true);
        beat();
        filesUpdated += polyglotBatch.files.length;
      }

      if (options.exportSnapshots) {
        this.db.exportGraph(path.dirname(this.db.dbPath));
      }

      const headSig = resolveGitHeadSignature(this.workspaceRoot);
      if (headSig) {
        this.db.setMeta('last_git_head', headSig);
      }
      const durationMs = performance.now() - t0;
      this.db.recordSyncRun({
        durationMs,
        mode: filesUpdated > 0 || deletedCount > 0 ? 'incremental' : 'noop',
        filesScanned: rawTargets.length,
        filesUpdated,
      });
      this.db.compactIfNeeded();

      return {
        mode: filesUpdated > 0 || deletedCount > 0 ? 'incremental' : 'noop',
        durationMs,
        filesScanned: rawTargets.length,
        filesUpdated,
        filesDeleted: deletedCount,
        totals: this.db.getCounts(),
        manifest,
      };
    } finally {
      releaseLock();
    }
  }

  /**
   * Sub-30ms incremental single-file TypeScript AST parser & graph linker.
   * Uses ts.createSourceFile + the existing SQLite symbol table to resolve cross-file
   * calls, references, Zod schemas, Fastify routes, and Vitest test lineage without
   * re-parsing all of node_modules/@types.
   */
  private extractFastIncrementalTsBatch(relPaths: string[]): CompilerGraphBatch {
    const pkgs = this.tsAdapter.discoverWorkspacePackages(this.workspaceRoot);
    const findPkg = (relPath: string) => {
      for (const p of pkgs) {
        if (p.relDir === '.' || relPath === p.relDir || relPath.startsWith(`${p.relDir}/`)) return p;
      }
      return {
        name: path.basename(this.workspaceRoot),
        version: '0.1.0',
        relDir: '.',
        absDir: this.workspaceRoot,
        entryRelPath: relPath,
      };
    };

    // Load known exported symbol names -> SCIP IDs from SQLite for cross-file resolution
    const knownRows = this.db.db
      .prepare(
        `SELECT id, name, kind, file_path
         FROM nodes
         WHERE kind NOT IN ('WorkspacePackage', 'TestCase', 'TestSuite')
         ORDER BY exported DESC`,
      )
      .all() as Array<{ id: string; name: string; kind: string; file_path: string }>;

    const symbolByName = new Map<string, string>();
    const propertyByName = new Map<string, string>();
    const fileIdByRelPath = new Map<string, string>();
    for (const r of knownRows) {
      if (r.kind === 'File') {
        fileIdByRelPath.set(r.file_path, r.id);
      } else if (r.kind === 'Property') {
        if (!propertyByName.has(r.name)) {
          propertyByName.set(r.name, r.id);
        }
      } else if (!symbolByName.has(r.name)) {
        symbolByName.set(r.name, r.id);
      }
    }

    const filesBatch: GraphFileRecord[] = [];
    const nodesMap = new Map<string, GraphNodeRecord>();
    const edgesMap = new Map<string, GraphEdgeRecord>();

    const addNode = (n: GraphNodeRecord) => nodesMap.set(n.id, n);
    const addEdge = (e: GraphEdgeRecord) => {
      if (!e.srcId || !e.dstId || e.srcId === e.dstId) return;
      edgesMap.set(`${e.srcId}|${e.dstId}|${e.kind}|${e.filePath}|${e.line}`, e);
    };

    for (const relPath of relPaths) {
      const absPath = path.join(this.workspaceRoot, relPath);
      if (!fs.existsSync(absPath)) continue;
      const stat = fs.statSync(absPath);
      const content = fs.readFileSync(absPath, 'utf8');
      const sha256 = crypto.createHash('sha256').update(content).digest('hex');
      const lineCount = content.split('\n').length;
      const pkg = findPkg(relPath);
      const language =
        relPath.endsWith('.mjs') ||
        relPath.endsWith('.cjs') ||
        relPath.endsWith('.js') ||
        relPath.endsWith('.jsx')
          ? 'javascript'
          : 'typescript';
      const isTestFile =
        relPath.endsWith('.test.ts') ||
        relPath.endsWith('.test.tsx') ||
        relPath.endsWith('.spec.ts') ||
        relPath.endsWith('.spec.tsx') ||
        relPath.endsWith('.test.js') ||
        relPath.endsWith('.test.jsx') ||
        relPath.endsWith('.spec.js') ||
        relPath.includes('/test/') ||
        relPath.includes('/__tests__/');

      filesBatch.push({
        filePath: relPath,
        packageName: pkg.name,
        language,
        sha256,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.size,
        lineCount,
      });

      const pkgNodeId = `scip-ts npm ${pkg.name} ${pkg.version} package#`;
      const fileNodeId = `scip-ts npm ${pkg.name} ${pkg.version} ${relPath}/`;
      const makeSymId = (desc: string): ScipSymbolUri =>
        `scip-ts npm ${pkg.name} ${pkg.version} ${relPath}/${desc}`;

      addNode({
        id: fileNodeId,
        kind: 'File',
        name: path.basename(relPath),
        qualifiedName: relPath,
        packageName: pkg.name,
        filePath: relPath,
        language,
        startLine: 1,
        startCol: 1,
        endLine: lineCount,
        endCol: 1,
        signature: `file ${relPath}`,
        docstring: `Source file ${relPath} in ${pkg.name}`,
        exported: true,
        complexity: 1,
        labels: isTestFile ? ['File', 'TestFile'] : ['File'],
        properties: { sizeBytes: stat.size, lineCount },
      });

      addEdge({
        srcId: pkgNodeId,
        dstId: fileNodeId,
        kind: 'CONTAINS',
        filePath: relPath,
        line: 1,
        col: 1,
        weight: 1,
        properties: {},
      });

      const scriptKind = relPath.endsWith('.tsx')
        ? ts.ScriptKind.TSX
        : relPath.endsWith('.jsx')
          ? ts.ScriptKind.JSX
          : language === 'javascript'
            ? ts.ScriptKind.JS
            : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.ES2023, true, scriptKind);
      const posToLineCol = (pos: number) => {
        const lc = sf.getLineAndCharacterOfPosition(pos);
        return { line: lc.line + 1, col: lc.character + 1 };
      };

      // Pre-register local declarations in this file
      const visitLocalDecls = (node: ts.Node, containerName?: string): void => {
        if (ts.isFunctionDeclaration(node) && node.name) {
          const fnName = node.name.text;
          const desc = containerName ? `${containerName}#${fnName}().` : `${fnName}().`;
          symbolByName.set(fnName, makeSymId(desc));
          ts.forEachChild(node, (c) => visitLocalDecls(c, fnName));
          return;
        } else if (ts.isClassDeclaration(node) && node.name) {
          const className = node.name.text;
          symbolByName.set(className, makeSymId(`${className}#`));
          for (const member of node.members) {
            if (ts.isPropertyDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
              propertyByName.set(member.name.text, makeSymId(`${className}#${member.name.text}.`));
            } else if (ts.isMethodDeclaration(member) && member.name && ts.isIdentifier(member.name)) {
              symbolByName.set(member.name.text, makeSymId(`${className}#${member.name.text}().`));
            }
          }
        } else if (ts.isInterfaceDeclaration(node) && node.name) {
          const ifaceName = node.name.text;
          symbolByName.set(ifaceName, makeSymId(`${ifaceName}#`));
          for (const member of node.members) {
            if (ts.isPropertySignature(member) && member.name && ts.isIdentifier(member.name)) {
              propertyByName.set(member.name.text, makeSymId(`${ifaceName}#${member.name.text}.`));
            }
          }
        } else if (ts.isTypeAliasDeclaration(node) && node.name) {
          const typeName = node.name.text;
          symbolByName.set(typeName, makeSymId(`${typeName}#`));
          ts.forEachChild(node, (c) => visitLocalDecls(c, typeName));
          return;
        } else if (ts.isPropertySignature(node) && node.name && ts.isIdentifier(node.name) && containerName) {
          propertyByName.set(node.name.text, makeSymId(`${containerName}#${node.name.text}.`));
        } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
          const varName = node.name.text;
          const isFuncLike =
            node.initializer &&
            (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer));
          const desc = containerName
            ? isFuncLike
              ? `${containerName}#${varName}().`
              : `${containerName}#${varName}.`
            : isFuncLike
              ? `${varName}().`
              : `${varName}.`;
          symbolByName.set(varName, makeSymId(desc));
          if (isFuncLike && node.initializer) {
            ts.forEachChild(node.initializer, (c) => visitLocalDecls(c, varName));
            return;
          }
        }
        ts.forEachChild(node, (c) => visitLocalDecls(c, containerName));
      };
      ts.forEachChild(sf, (c) => visitLocalDecls(c));

      const symbolStack: Array<{ id: ScipSymbolUri; kind: NodeKind; name: string }> = [
        { id: fileNodeId, kind: 'File', name: path.basename(relPath) },
      ];
      const currentEnclosing = () => symbolStack[symbolStack.length - 1]!;
      const currentTestContext = () => {
        for (let i = symbolStack.length - 1; i >= 0; i--) {
          if (symbolStack[i]!.kind === 'TestCase' || symbolStack[i]!.kind === 'TestSuite') {
            return symbolStack[i]!;
          }
        }
        return null;
      };

      const visit = (node: ts.Node): void => {
        const startPos = posToLineCol(node.getStart(sf));
        const endPos = posToLineCol(node.getEnd());

        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const spec = node.moduleSpecifier.text;
          for (const p of pkgs) {
            if (spec === p.name || spec.startsWith(`${p.name}/`)) {
              const dstFileId =
                fileIdByRelPath.get(p.entryRelPath) ??
                `scip-ts npm ${p.name} ${p.version} ${p.entryRelPath}/`;
              addEdge({
                srcId: fileNodeId,
                dstId: dstFileId,
                kind: 'IMPORTS',
                filePath: relPath,
                line: startPos.line,
                col: startPos.col,
                weight: 1,
                properties: { specifier: spec },
              });
            }
          }
        }

        if (ts.isFunctionDeclaration(node) && node.name) {
          const fnName = node.name.text;
          const enclosing = currentEnclosing();
          const containerPrefix = enclosing.kind !== 'File' ? `${enclosing.name}#` : '';
          const fnId = makeSymId(`${containerPrefix}${fnName}().`);
          const exported = Boolean(
            ts.canHaveModifiers(node) &&
              ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
          );
          const qualName =
            enclosing.kind !== 'File' ? `${pkg.name}/${enclosing.name}.${fnName}` : `${pkg.name}/${fnName}`;
          addNode({
            id: fnId,
            kind: 'Function',
            name: fnName,
            qualifiedName: qualName,
            packageName: pkg.name,
            filePath: relPath,
            language,
            startLine: startPos.line,
            startCol: startPos.col,
            endLine: endPos.line,
            endCol: endPos.col,
            signature: node.getText(sf).split('{')[0]?.replace(/\s+/g, ' ').trim().slice(0, 240) ?? `function ${fnName}()`,
            docstring: '',
            exported,
            complexity: 1,
            labels: ['Function'],
            properties: {},
          });
          addEdge({
            srcId: enclosing.id,
            dstId: fnId,
            kind: 'CONTAINS',
            filePath: relPath,
            line: startPos.line,
            col: startPos.col,
            weight: 1,
            properties: {},
          });
          if (exported) {
            addEdge({
              srcId: fileNodeId,
              dstId: fnId,
              kind: 'EXPORTS',
              filePath: relPath,
              line: startPos.line,
              col: startPos.col,
              weight: 1,
              properties: {},
            });
          }
          symbolStack.push({ id: fnId, kind: 'Function', name: fnName });
          ts.forEachChild(node, visit);
          symbolStack.pop();
          return;
        }

        if (ts.isClassDeclaration(node) && node.name) {
          const className = node.name.text;
          const classId = makeSymId(`${className}#`);
          const exported = Boolean(
            ts.canHaveModifiers(node) &&
              ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
          );
          addNode({
            id: classId,
            kind: 'Class',
            name: className,
            qualifiedName: `${pkg.name}/${className}`,
            packageName: pkg.name,
            filePath: relPath,
            language,
            startLine: startPos.line,
            startCol: startPos.col,
            endLine: endPos.line,
            endCol: endPos.col,
            signature: `class ${className}`,
            docstring: '',
            exported,
            complexity: 1,
            labels: ['Class'],
            properties: {},
          });
          addEdge({
            srcId: currentEnclosing().id,
            dstId: classId,
            kind: 'CONTAINS',
            filePath: relPath,
            line: startPos.line,
            col: startPos.col,
            weight: 1,
            properties: {},
          });
          symbolStack.push({ id: classId, kind: 'Class', name: className });
          ts.forEachChild(node, visit);
          symbolStack.pop();
          return;
        }

        if (ts.isInterfaceDeclaration(node) && node.name) {
          const ifaceName = node.name.text;
          const ifaceId = makeSymId(`${ifaceName}#`);
          const exported = Boolean(
            ts.canHaveModifiers(node) &&
              ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
          );
          addNode({
            id: ifaceId,
            kind: 'Interface',
            name: ifaceName,
            qualifiedName: `${pkg.name}/${ifaceName}`,
            packageName: pkg.name,
            filePath: relPath,
            language,
            startLine: startPos.line,
            startCol: startPos.col,
            endLine: endPos.line,
            endCol: endPos.col,
            signature: `interface ${ifaceName}`,
            docstring: '',
            exported,
            complexity: 1,
            labels: ['Interface'],
            properties: {},
          });
          addEdge({
            srcId: currentEnclosing().id,
            dstId: ifaceId,
            kind: 'CONTAINS',
            filePath: relPath,
            line: startPos.line,
            col: startPos.col,
            weight: 1,
            properties: {},
          });
          symbolStack.push({ id: ifaceId, kind: 'Interface', name: ifaceName });
          ts.forEachChild(node, visit);
          symbolStack.pop();
          return;
        }

        if (ts.isTypeAliasDeclaration(node) && node.name) {
          const typeName = node.name.text;
          const typeId = makeSymId(`${typeName}#`);
          const exported = Boolean(
            ts.canHaveModifiers(node) &&
              ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
          );
          addNode({
            id: typeId,
            kind: 'TypeAlias',
            name: typeName,
            qualifiedName: `${pkg.name}/${typeName}`,
            packageName: pkg.name,
            filePath: relPath,
            language,
            startLine: startPos.line,
            startCol: startPos.col,
            endLine: endPos.line,
            endCol: endPos.col,
            signature: node.getText(sf).replace(/\s+/g, ' ').trim().slice(0, 200),
            docstring: '',
            exported,
            complexity: 1,
            labels: ['TypeAlias'],
            properties: {},
          });
          addEdge({
            srcId: currentEnclosing().id,
            dstId: typeId,
            kind: 'CONTAINS',
            filePath: relPath,
            line: startPos.line,
            col: startPos.col,
            weight: 1,
            properties: {},
          });
          symbolStack.push({ id: typeId, kind: 'TypeAlias', name: typeName });
          ts.forEachChild(node, visit);
          symbolStack.pop();
          return;
        }

        if (ts.isMethodDeclaration(node) && node.name) {
          const methodName = node.name.getText(sf);
          const enclosing = currentEnclosing();
          const methodId = makeSymId(`${enclosing.name}#${methodName}().`);
          addNode({
            id: methodId,
            kind: 'Method',
            name: methodName,
            qualifiedName: `${enclosing.name}.${methodName}`,
            packageName: pkg.name,
            filePath: relPath,
            language,
            startLine: startPos.line,
            startCol: startPos.col,
            endLine: endPos.line,
            endCol: endPos.col,
            signature: `${enclosing.name}.${methodName}()`,
            docstring: '',
            exported: isPublicMember(node),
            complexity: 1,
            labels: ['Method'],
            properties: {},
          });
          addEdge({
            srcId: enclosing.id,
            dstId: methodId,
            kind: 'CONTAINS',
            filePath: relPath,
            line: startPos.line,
            col: startPos.col,
            weight: 1,
            properties: {},
          });
          symbolStack.push({ id: methodId, kind: 'Method', name: `${enclosing.name}.${methodName}` });
          ts.forEachChild(node, visit);
          symbolStack.pop();
          return;
        }

        if (
          (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) &&
          node.name &&
          ts.isIdentifier(node.name)
        ) {
          const propName = node.name.text;
          const enclosing = currentEnclosing();
          if (
            enclosing.kind === 'Class' ||
            enclosing.kind === 'Interface' ||
            enclosing.kind === 'TypeAlias'
          ) {
            const propId = makeSymId(`${enclosing.name}#${propName}.`);
            propertyByName.set(propName, propId);
            addNode({
              id: propId,
              kind: 'Property',
              name: propName,
              qualifiedName: `${pkg.name}/${enclosing.name}.${propName}`,
              packageName: pkg.name,
              filePath: relPath,
              language,
              startLine: startPos.line,
              startCol: startPos.col,
              endLine: endPos.line,
              endCol: endPos.col,
              signature: node.getText(sf).replace(/\s+/g, ' ').trim().slice(0, 200),
              docstring: '',
              exported: isPublicMember(node),
              complexity: 1,
              labels: ['Property'],
              properties: { container: enclosing.name, containerKind: enclosing.kind },
            });
            addEdge({
              srcId: enclosing.id,
              dstId: propId,
              kind: 'CONTAINS',
              filePath: relPath,
              line: startPos.line,
              col: startPos.col,
              weight: 1,
              properties: {},
            });
          }
        }

        if (ts.isVariableStatement(node)) {
          const exported = Boolean(
            ts.canHaveModifiers(node) &&
              ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
          );
          for (const decl of node.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) {
              const varName = decl.name.text;
              const initText = decl.initializer ? decl.initializer.getText(sf) : '';
              const isZod = initText.includes('z.') || varName.endsWith('Schema');
              const isFunc =
                decl.initializer &&
                (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer));
              const enclosing = currentEnclosing();
              if (exported || isZod || isFunc || enclosing.kind === 'File') {
                const containerPrefix = enclosing.kind !== 'File' ? `${enclosing.name}#` : '';
                const varId = makeSymId(
                  isFunc ? `${containerPrefix}${varName}().` : `${containerPrefix}${varName}.`,
                );
                const kind: NodeKind = isZod ? 'ZodSchema' : isFunc ? 'Function' : 'Variable';
                const labels = isZod
                  ? ['ZodSchema', 'Variable']
                  : isFunc
                    ? ['Function', 'ArrowFunction', 'Variable']
                    : ['Variable'];
                const dStart = posToLineCol(decl.getStart(sf));
                const dEnd = posToLineCol(decl.getEnd());
                const qualName =
                  enclosing.kind !== 'File'
                    ? `${pkg.name}/${enclosing.name}.${varName}`
                    : `${pkg.name}/${varName}`;
                addNode({
                  id: varId,
                  kind,
                  name: varName,
                  qualifiedName: qualName,
                  packageName: pkg.name,
                  filePath: relPath,
                  language,
                  startLine: dStart.line,
                  startCol: dStart.col,
                  endLine: dEnd.line,
                  endCol: dEnd.col,
                  signature: `${exported ? 'export ' : ''}const ${varName}`,
                  docstring: '',
                  exported,
                  complexity: 1,
                  labels,
                  properties: {},
                });
                addEdge({
                  srcId: enclosing.id,
                  dstId: varId,
                  kind: 'CONTAINS',
                  filePath: relPath,
                  line: dStart.line,
                  col: dStart.col,
                  weight: 1,
                  properties: {},
                });
                if (decl.initializer) {
                  symbolStack.push({ id: varId, kind, name: varName });
                  visit(decl.initializer);
                  symbolStack.pop();
                }
              } else if (decl.initializer) {
                visit(decl.initializer);
              }
            } else if (decl.initializer) {
              visit(decl.initializer);
            }
          }
          return;
        }

        if (ts.isCallExpression(node) && isTestFile) {
          const exprText = node.expression.getText(sf);
          const isSuite = exprText === 'describe' || exprText.startsWith('describe.');
          const isTest = exprText === 'it' || exprText.startsWith('it.') || exprText === 'test';
          if ((isSuite || isTest) && node.arguments.length >= 2) {
            const firstArg = node.arguments[0]!;
            const title = ts.isStringLiteralLike(firstArg) ? firstArg.text : firstArg.getText(sf);
            const testKind: NodeKind = isSuite ? 'TestSuite' : 'TestCase';
            const slug = title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);
            const testId = makeSymId(`${testKind}:${slug}:${startPos.line}#`);
            addNode({
              id: testId,
              kind: testKind,
              name: title,
              qualifiedName: `${relPath}::${title}`,
              packageName: pkg.name,
              filePath: relPath,
              language,
              startLine: startPos.line,
              startCol: startPos.col,
              endLine: endPos.line,
              endCol: endPos.col,
              signature: `${exprText}('${title}')`,
              docstring: '',
              exported: false,
              complexity: 1,
              labels: [testKind, 'Vitest'],
              properties: {},
            });
            addEdge({
              srcId: currentEnclosing().id,
              dstId: testId,
              kind: 'CONTAINS',
              filePath: relPath,
              line: startPos.line,
              col: startPos.col,
              weight: 1,
              properties: {},
            });
            symbolStack.push({ id: testId, kind: testKind, name: title });
            ts.forEachChild(node, visit);
            symbolStack.pop();
            return;
          }
        }

        if (ts.isCallExpression(node)) {
          const enclosing = currentEnclosing();
          if (ts.isPropertyAccessExpression(node.expression)) {
            const objText = node.expression.expression.getText(sf);
            const propName = node.expression.name.text;
            const httpMethods = new Set(['get', 'post', 'put', 'delete', 'patch', 'all']);
            if (
              (objText === 'app' || objText === 'fastify' || objText === 'server') &&
              httpMethods.has(propName) &&
              node.arguments.length >= 1
            ) {
              const routeArg = node.arguments[0]!;
              if (ts.isStringLiteralLike(routeArg)) {
                const routePath = routeArg.text;
                const methodUpper = propName.toUpperCase();
                const routeId: ScipSymbolUri = `scip-endpoint http ${pkg.name} ${pkg.version} ${methodUpper}:${routePath}#`;
                addNode({
                  id: routeId,
                  kind: 'RouteEndpoint',
                  name: `${methodUpper} ${routePath}`,
                  qualifiedName: `${pkg.name} ${methodUpper} ${routePath}`,
                  packageName: pkg.name,
                  filePath: relPath,
                  language,
                  startLine: startPos.line,
                  startCol: startPos.col,
                  endLine: endPos.line,
                  endCol: endPos.col,
                  signature: `${objText}.${propName}('${routePath}', handler)`,
                  docstring: `Fastify HTTP ${methodUpper} endpoint ${routePath} in ${pkg.name}`,
                  exported: true,
                  complexity: 1,
                  labels: ['RouteEndpoint', 'HttpEndpoint'],
                  properties: { method: methodUpper, path: routePath },
                });
                addEdge({
                  srcId: enclosing.id,
                  dstId: routeId,
                  kind: 'HANDLES_ROUTE',
                  filePath: relPath,
                  line: startPos.line,
                  col: startPos.col,
                  weight: 1,
                  properties: { method: methodUpper, path: routePath },
                });
              }
            }
          }

          if (ts.isIdentifier(node.expression) && node.expression.text === 'fetch') {
            const firstArg = node.arguments[0];
            if (firstArg) {
              const argText = firstArg.getText(sf);
              const routeMatch = argText.match(/\/(api\/[a-zA-Z0-9/_-]+|internal\/[a-zA-Z0-9/_-]+|healthz|readyz)/);
              if (routeMatch) {
                const routePath = `/${routeMatch[1]}`;
                const methodGuess = argText.includes('POST') || node.getText(sf).includes('POST') ? 'POST' : 'GET';
                const endpointId: ScipSymbolUri = `scip-endpoint http @warehouse/lobby 0.1.0 ${methodGuess}:${routePath}#`;
                addEdge({
                  srcId: enclosing.id,
                  dstId: endpointId,
                  kind: 'CONNECTS_ENDPOINT',
                  filePath: relPath,
                  line: startPos.line,
                  col: startPos.col,
                  weight: 1,
                  properties: { path: routePath },
                });
              }
            }
          }

          const calleeName = ts.isIdentifier(node.expression)
            ? node.expression.text
            : ts.isPropertyAccessExpression(node.expression)
              ? node.expression.name.text
              : null;
          if (calleeName) {
            const targetId = symbolByName.get(calleeName);
            if (targetId) {
              const testCtx = currentTestContext();
              const edgeKind: EdgeKind =
                calleeName === 'parse' || calleeName === 'safeParse' ? 'VALIDATES_SCHEMA' : 'CALLS';
              addEdge({
                srcId: enclosing.id,
                dstId: targetId,
                kind: edgeKind,
                filePath: relPath,
                line: startPos.line,
                col: startPos.col,
                weight: 1,
                properties: {},
              });
              if (testCtx) {
                addEdge({
                  srcId: testCtx.id,
                  dstId: targetId,
                  kind: 'TESTS_SYMBOL',
                  filePath: relPath,
                  line: startPos.line,
                  col: startPos.col,
                  weight: 1,
                  properties: {},
                });
              }
            }
          }
        }

        const isWriteExpr = (expr: ts.Node): boolean => {
          const parent = expr.parent;
          if (!parent) return false;
          if (
            ts.isBinaryExpression(parent) &&
            parent.left === expr &&
            parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
          ) {
            return true;
          }
          if (
            (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
            (parent.operator === ts.SyntaxKind.PlusPlusToken ||
              parent.operator === ts.SyntaxKind.MinusMinusToken)
          ) {
            return true;
          }
          if (ts.isDeleteExpression(parent) && parent.expression === expr) {
            return true;
          }
          return false;
        };

        if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
          const propName = node.name.text;
          const targetId = propertyByName.get(propName);
          if (targetId) {
            const enclosing = currentEnclosing();
            const testCtx = currentTestContext();
            if (targetId !== enclosing.id) {
              const edgeKind = isWriteExpr(node) ? 'WRITES_PROPERTY' : 'READS_PROPERTY';
              addEdge({
                srcId: enclosing.id,
                dstId: targetId,
                kind: edgeKind,
                filePath: relPath,
                line: startPos.line,
                col: startPos.col,
                weight: edgeKind === 'WRITES_PROPERTY' ? 1 : 0.75,
                properties: { property: propName },
              });
              if (testCtx && !targetId.includes('.test.ts')) {
                addEdge({
                  srcId: testCtx.id,
                  dstId: targetId,
                  kind: 'TESTS_SYMBOL',
                  filePath: relPath,
                  line: startPos.line,
                  col: startPos.col,
                  weight: 1,
                  properties: {},
                });
              }
            }
          }
        }

        if (
          ts.isIdentifier(node) &&
          !(node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
        ) {
          const targetId = symbolByName.get(node.text);
          if (targetId) {
            const enclosing = currentEnclosing();
            const testCtx = currentTestContext();
            if (targetId !== enclosing.id) {
              const edgeKind = isWriteExpr(node) ? 'WRITES_PROPERTY' : 'REFERENCES';
              addEdge({
                srcId: enclosing.id,
                dstId: targetId,
                kind: edgeKind,
                filePath: relPath,
                line: startPos.line,
                col: startPos.col,
                weight: edgeKind === 'WRITES_PROPERTY' ? 1 : 0.5,
                properties: {},
              });
              if (testCtx && !targetId.includes('.test.ts')) {
                addEdge({
                  srcId: testCtx.id,
                  dstId: targetId,
                  kind: 'TESTS_SYMBOL',
                  filePath: relPath,
                  line: startPos.line,
                  col: startPos.col,
                  weight: 1,
                  properties: {},
                });
              }
            }
          }
        }

        ts.forEachChild(node, visit);
      };

      ts.forEachChild(sf, visit);
    }

    return {
      compiler: 'typescript-incremental',
      files: filesBatch,
      nodes: [...nodesMap.values()],
      edges: [...edgesMap.values()],
      diagnostics: [],
    };
  }
}
