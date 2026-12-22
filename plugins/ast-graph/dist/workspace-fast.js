import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export function canonicalizeWorkspaceRoot(workspaceRoot) {
    const resolved = path.resolve(workspaceRoot);
    try {
        return fs.realpathSync(resolved);
    }
    catch {
        return resolved;
    }
}
const SYSTEM_NON_WORKSPACE_DIRS = new Set([
    '/tmp',
    '/private/tmp',
    '/var',
    '/private/var',
    '/etc',
    '/private/etc',
    '/usr',
    '/System',
    '/Applications',
]);
function canonicalizeNativePath(targetPath) {
    const resolved = path.resolve(targetPath);
    try {
        return typeof fs.realpathSync.native === 'function'
            ? fs.realpathSync.native(resolved)
            : fs.realpathSync(resolved);
    }
    catch {
        return resolved;
    }
}
/**
 * True when `dir` is a filesystem root (`/` or `C:\`), the user's home directory (`~`),
 * or a bare system/temp directory (`/tmp`, `os.tmpdir()`, `/etc`, `/usr`, `/System`, etc.)
 * that must never be indexed or receive a `.ast-graph/` directory.
 * Subdirectories inside home or tmp (e.g. `~/GitHub/repo`, `/tmp/my-repo`) return false.
 */
export function isUnindexableSystemDir(dir) {
    if (!dir || !dir.trim())
        return true;
    const real = canonicalizeNativePath(dir);
    // Filesystem root (`/` on POSIX, `C:\` / UNC root on Windows)
    if (path.dirname(real) === real)
        return true;
    if (SYSTEM_NON_WORKSPACE_DIRS.has(real))
        return true;
    const home = os.homedir();
    if (home) {
        if (real === path.resolve(home) || real === canonicalizeNativePath(home))
            return true;
    }
    const tmp = os.tmpdir();
    if (tmp) {
        if (real === path.resolve(tmp) || real === canonicalizeNativePath(tmp))
            return true;
    }
    return false;
}
export function findEnclosingRepoRoot(targetPath) {
    let current = canonicalizeWorkspaceRoot(targetPath);
    try {
        const st = fs.statSync(current);
        if (st.isFile()) {
            current = path.dirname(current);
        }
    }
    catch {
        current = path.dirname(current);
    }
    let dir = current;
    while (true) {
        if ((fs.existsSync(path.join(dir, '.git')) ||
            fs.existsSync(path.join(dir, '.ast-graph', 'manifest.json'))) &&
            !isUnindexableSystemDir(dir)) {
            return canonicalizeWorkspaceRoot(dir);
        }
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    // Second pass for non-git workspaces (e.g. temp test directories with package.json / pyproject.toml / go.mod / Cargo.toml)
    dir = current;
    while (true) {
        if ((fs.existsSync(path.join(dir, 'package.json')) ||
            fs.existsSync(path.join(dir, 'pyproject.toml')) ||
            fs.existsSync(path.join(dir, 'go.mod')) ||
            fs.existsSync(path.join(dir, 'Cargo.toml')) ||
            fs.existsSync(path.join(dir, 'pom.xml')) ||
            fs.existsSync(path.join(dir, 'build.gradle')) ||
            fs.existsSync(path.join(dir, 'build.gradle.kts')) ||
            fs.existsSync(path.join(dir, 'Gemfile')) ||
            fs.existsSync(path.join(dir, 'mix.exs')) ||
            fs.existsSync(path.join(dir, 'composer.json')) ||
            fs.existsSync(path.join(dir, 'CMakeLists.txt')) ||
            fs.existsSync(path.join(dir, 'Package.swift')) ||
            fs.existsSync(path.join(dir, 'build.zig')) ||
            fs.existsSync(path.join(dir, 'project.godot'))) &&
            !isUnindexableSystemDir(dir)) {
            return canonicalizeWorkspaceRoot(dir);
        }
        const parent = path.dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return null;
}
//# sourceMappingURL=workspace-fast.js.map