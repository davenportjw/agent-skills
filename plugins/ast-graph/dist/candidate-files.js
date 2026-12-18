import fs from 'node:fs';
import path from 'node:path';
import { isExcludedSubtree } from './repo-boundary.js';
/**
 * Lightweight, TypeScript-free candidate file matcher shared by the fast CLI freshness check.
 * Kept strictly aligned with the union of all 10 compiler adapters so the fast path never
 * misses a new/gitignored indexable file.
 */
export const FAST_SCAN_IGNORED_DIRS = new Set([
    '.git',
    '.godot',
    'node_modules',
    'dist',
    'dist-release',
    'build',
    'artifacts',
    '.cross-reviews',
    '.venv',
    'venv',
    '.ast-graph',
    '__pycache__',
    '.pytest_cache',
    '.ruff_cache',
    '.terraform',
    'target',
    'vendor',
]);
const INDEXABLE_EXTS = new Set([
    // TypeScript / JavaScript
    '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
    // Python
    '.py',
    // Go / Templ
    '.go', '.templ',
    // Rust
    '.rs',
    // Terraform / HCL
    '.tf', '.hcl', '.tfvars',
    // SQL
    '.sql', '.sqlx',
    // API Contracts
    '.proto', '.graphql', '.gql',
    // Web / Templates / Styles
    '.html', '.htm', '.jinja', '.jinja2', '.njk', '.astro', '.vue', '.svelte', '.css',
    // Polyglot (Java, Kotlin, C#, Ruby, Elixir, PHP, C/C++, Swift, Zig, WASM/WIT, Godot GDScript & Shaders)
    '.java', '.kt', '.kts', '.cs', '.rb', '.ex', '.exs', '.php',
    '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx',
    '.swift', '.zig', '.wat', '.wit', '.wasm',
    '.gd', '.gdshader', '.gdshaderinc',
]);
const MINIFIABLE_ASSET_EXTS = new Set(['.js', '.mjs', '.cjs', '.css']);
const IGNORED_ASSET_SUFFIXES = [
    '.min.js',
    '.min.mjs',
    '.min.cjs',
    '.min.css',
    '.bundle.js',
    '.bundle.css',
    '.chunk.js',
    '.chunk.css',
];
const COMPILED_STATIC_ASSETS_RE = /(?:^|\/)(?:static|public)\/assets\//i;
const MINIFIED_MIN_BYTES = 4096;
const MINIFIED_SNIFF_BYTES = 8192;
const MINIFIED_MAX_AVG_LINE_LEN = 500;
const MINIFIED_MAX_SINGLE_LINE_LEN = 2000;
const MAX_MINIFIABLE_ASSET_BYTES = 1_500_000;
/** True for generated/minified JS/CSS bundle paths (e.g. `*.min.js`, Vite `static/assets/*.{js,css}`). */
export function isIgnoredAssetPath(relOrAbsPath) {
    const norm = relOrAbsPath.replace(/\\/g, '/').toLowerCase();
    const base = path.basename(norm);
    for (const suffix of IGNORED_ASSET_SUFFIXES) {
        if (base.endsWith(suffix))
            return true;
    }
    const ext = path.extname(base);
    if (MINIFIABLE_ASSET_EXTS.has(ext) && COMPILED_STATIC_ASSETS_RE.test(norm)) {
        return true;
    }
    return false;
}
/** Lightweight heuristic for minified JS/CSS text using at most the first 8 KB. */
export function isLikelyMinifiedText(text) {
    if (text.length < MINIFIED_MIN_BYTES)
        return false;
    const sample = text.length > MINIFIED_SNIFF_BYTES ? text.slice(0, MINIFIED_SNIFF_BYTES) : text;
    const lines = sample.split('\n');
    let maxLine = 0;
    for (let i = 0; i < lines.length; i++) {
        const len = lines[i].length;
        if (len > maxLine)
            maxLine = len;
    }
    const avgLine = sample.length / lines.length;
    return avgLine > MINIFIED_MAX_AVG_LINE_LEN || (lines.length <= 4 && maxLine > MINIFIED_MAX_SINGLE_LINE_LEN);
}
/** True when a JS/CSS file on disk is oversized or looks minified (reads at most 8 KB). */
export function isLikelyMinifiedAssetFile(absPath, sizeBytes) {
    const ext = path.extname(absPath).toLowerCase();
    if (!MINIFIABLE_ASSET_EXTS.has(ext))
        return false;
    let size = sizeBytes;
    if (size === undefined) {
        try {
            size = fs.statSync(absPath).size;
        }
        catch {
            return false;
        }
    }
    if (size >= MAX_MINIFIABLE_ASSET_BYTES)
        return true;
    if (size < MINIFIED_MIN_BYTES)
        return false;
    let fd = null;
    try {
        fd = fs.openSync(absPath, 'r');
        const buf = Buffer.allocUnsafe(Math.min(size, MINIFIED_SNIFF_BYTES));
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        return isLikelyMinifiedText(buf.subarray(0, bytesRead).toString('utf8'));
    }
    catch {
        return false;
    }
    finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            }
            catch {
                // ignore
            }
        }
    }
}
export function isIndexableCandidatePath(relOrAbsPath) {
    if (isIgnoredAssetPath(relOrAbsPath))
        return false;
    const base = path.basename(relOrAbsPath);
    const lowerBase = base.toLowerCase();
    if (lowerBase.endsWith('.d.ts') || lowerBase.endsWith('.terraform.lock.hcl')) {
        return false;
    }
    if (lowerBase === 'dockerfile' ||
        lowerBase.startsWith('dockerfile.') ||
        lowerBase.endsWith('.dockerfile') ||
        lowerBase === 'containerfile' ||
        lowerBase.startsWith('containerfile.') ||
        lowerBase.endsWith('.containerfile')) {
        return true;
    }
    const ext = path.extname(lowerBase);
    return INDEXABLE_EXTS.has(ext);
}
/**
 * Fast pure-Node filesystem scan (~2–4ms on typical repos) that checks whether every indexable
 * file on disk matches `tracked` (by presence and mtimeMs within 1ms) with no missing or extra
 * indexable files. Returns `false` (fail-safe) on any discrepancy or I/O error.
 */
export function isWorkspaceFilesystemClean(workspaceRoot, tracked) {
    let matchedTracked = 0;
    const walk = (dir, relPrefix) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return false;
        }
        for (const entry of entries) {
            if (FAST_SCAN_IGNORED_DIRS.has(entry.name))
                continue;
            const full = path.join(dir, entry.name);
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (isExcludedSubtree(full))
                    continue;
                if (!walk(full, rel))
                    return false;
            }
            else if (entry.isFile() && isIndexableCandidatePath(rel)) {
                let stat;
                try {
                    stat = fs.statSync(full);
                }
                catch {
                    return false;
                }
                if (isLikelyMinifiedAssetFile(full, stat.size))
                    continue;
                const prev = tracked.get(rel);
                if (!prev)
                    return false;
                if (Math.abs(stat.mtimeMs - prev.mtimeMs) > 1)
                    return false;
                matchedTracked++;
            }
        }
        return true;
    };
    if (!walk(workspaceRoot, ''))
        return false;
    return matchedTracked === tracked.size;
}
//# sourceMappingURL=candidate-files.js.map