/**
 * Lightweight, TypeScript-free candidate file matcher shared by the fast CLI freshness check.
 * Kept strictly aligned with the union of all 10 compiler adapters so the fast path never
 * misses a new/gitignored indexable file.
 */
export declare const FAST_SCAN_IGNORED_DIRS: Set<string>;
/** True for generated/minified JS/CSS bundle paths (e.g. `*.min.js`, Vite `static/assets/*.{js,css}`). */
export declare function isIgnoredAssetPath(relOrAbsPath: string): boolean;
/** Lightweight heuristic for minified JS/CSS text using at most the first 8 KB. */
export declare function isLikelyMinifiedText(text: string): boolean;
/** True when a JS/CSS file on disk is oversized or looks minified (reads at most 8 KB). */
export declare function isLikelyMinifiedAssetFile(absPath: string, sizeBytes?: number): boolean;
export declare function isIndexableCandidatePath(relOrAbsPath: string): boolean;
/**
 * Fast pure-Node filesystem scan (~2–4ms on typical repos) that checks whether every indexable
 * file on disk matches `tracked` (by presence and mtimeMs within 1ms) with no missing or extra
 * indexable files. Returns `false` (fail-safe) on any discrepancy or I/O error.
 */
export declare function isWorkspaceFilesystemClean(workspaceRoot: string, tracked: Map<string, {
    sha256: string;
    mtimeMs: number;
}>): boolean;
//# sourceMappingURL=candidate-files.d.ts.map