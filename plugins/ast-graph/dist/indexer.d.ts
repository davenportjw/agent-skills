import { ContractCompilerAdapter } from './adapters/contract-adapter.js';
import { DockerfileCompilerAdapter } from './adapters/dockerfile-adapter.js';
import { GoCompilerAdapter } from './adapters/go-adapter.js';
import { PolyglotCompilerAdapter } from './adapters/polyglot-adapter.js';
import { PythonCompilerAdapter } from './adapters/python-adapter.js';
import { RustCompilerAdapter } from './adapters/rust-adapter.js';
import { SqlCompilerAdapter } from './adapters/sql-adapter.js';
import { TerraformCompilerAdapter } from './adapters/terraform-adapter.js';
import { TypeScriptCompilerAdapter } from './adapters/ts-adapter.js';
import { WebCompilerAdapter } from './adapters/web-adapter.js';
import type { AstGraphDatabase } from './db.js';
import type { ProjectAssessmentManifest } from './types.js';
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
    lockedBy?: {
        pid: number;
        startedAt: number;
    };
}
export declare class AstGraphIndexer {
    readonly workspaceRoot: string;
    readonly db: AstGraphDatabase;
    readonly tsAdapter: TypeScriptCompilerAdapter;
    readonly tfAdapter: TerraformCompilerAdapter;
    readonly pyAdapter: PythonCompilerAdapter;
    readonly goAdapter: GoCompilerAdapter;
    readonly sqlAdapter: SqlCompilerAdapter;
    readonly webAdapter: WebCompilerAdapter;
    readonly dockerAdapter: DockerfileCompilerAdapter;
    readonly contractAdapter: ContractCompilerAdapter;
    readonly rustAdapter: RustCompilerAdapter;
    readonly polyglotAdapter: PolyglotCompilerAdapter;
    constructor(workspaceRoot: string, db: AstGraphDatabase);
    normalizeRelPath(filePath: string): string;
    discoverAllCandidateFiles(): string[];
    /**
     * Fast (<3ms) check comparing filesystem mtimeMs and SHA-256 against tracked files in SQLite.
     * Automatically incrementally re-indexes any modified/added/deleted files.
     */
    /**
     * When opening a newly created Git worktree whose index is still empty, seed its `ast.db` from
     * the parent repository's index (~10ms) so the worktree avoids a multi-second cold parse.
     */
    private trySeedWorktreeFromParent;
    private refreshTrackedMtimes;
    lazySyncIfDirty(options?: {
        targetFileHint?: string;
        onHeartbeat?: () => void;
    }): SyncResult;
    private busyResult;
    syncWorkspace(options?: {
        full?: boolean;
        targetPaths?: string[];
        force?: boolean;
        exportSnapshots?: boolean;
        onHeartbeat?: () => void;
    }): SyncResult;
    /**
     * Sub-30ms incremental single-file TypeScript AST parser & graph linker.
     * Uses ts.createSourceFile + the existing SQLite symbol table to resolve cross-file
     * calls, references, Zod schemas, Fastify routes, and Vitest test lineage without
     * re-parsing all of node_modules/@types.
     */
    private extractFastIncrementalTsBatch;
}
//# sourceMappingURL=indexer.d.ts.map