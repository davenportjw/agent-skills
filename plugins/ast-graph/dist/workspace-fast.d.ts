export declare function canonicalizeWorkspaceRoot(workspaceRoot: string): string;
/**
 * True when `dir` is a filesystem root (`/` or `C:\`), the user's home directory (`~`),
 * or a bare system/temp directory (`/tmp`, `os.tmpdir()`, `/etc`, `/usr`, `/System`, etc.)
 * that must never be indexed or receive a `.ast-graph/` directory.
 * Subdirectories inside home or tmp (e.g. `~/GitHub/repo`, `/tmp/my-repo`) return false.
 */
export declare function isUnindexableSystemDir(dir: string): boolean;
export declare function findEnclosingRepoRoot(targetPath: string): string | null;
//# sourceMappingURL=workspace-fast.d.ts.map