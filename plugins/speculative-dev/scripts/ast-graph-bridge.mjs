/**
 * Optional Read-Only AST Graph Bridge (`ast-graph-bridge.mjs`)
 * ============================================================
 *
 * Queries an existing `<repo>/.ast-graph/ast.db` SQLite WAL graph (and optional
 * `.intent-graph/overlay.json`) directly in-process via Node's built-in read-only
 * `node:sqlite` (`{ readOnly: true }`).
 *
 * Design guarantees:
 *   - Strictly optional & zero hard coupling: degrades cleanly to `null` when
 *     `.ast-graph/ast.db` does not exist or `node:sqlite` is unavailable.
 *   - Strictly read-only: never writes, creates, or triggers re-indexing locks.
 *   - Sub-20ms indexed lookups even on multi-GB repos (queries `edge_rows` via
 *     `idx_edge_rows_reverse` + `symbol_ids` + `edge_kinds` when present).
 *   - Same-language, callable-only blast radius and nearest-manifest verified
 *     targeted test commands (never auto-installs packages via bare `npx`).
 *   - File-level test fallback so symbols already exercised by sibling test files
 *     are never misclassified as untested hubs.
 *   - Mtime-cached so unchanged repos cost ~0ms on ambient timer ticks.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const SAFE_REL_FILE_RE = /^[a-zA-Z0-9._/@-]+$/;
const SHELL_META_RE = /[;|&$`><\n\r\0(){}'"'\\*?~#!]/;
const ALLOWED_TARGETED_PREFIXES = [
  'node --test ',
  'npx --no -- vitest run ',
  'npx --no -- jest ',
  'npx --no -- mocha ',
  'uv run pytest ',
  'pytest ',
  'go test ',
  'cargo test ',
  'node tools/run-godot-bounded.mjs ',
  'godot --headless ',
];

const SAFE_GODOT_RES_RE = /^res:\/\/[a-zA-Z0-9._/@-]+\.gd$/;

const IGNORED_PATH_RE =
  /(?:^|\/)(?:\.git|\.worktrees|\.ast-graph|\.intent-graph|\.cross-reviews|\.wrangler|\.next|\.nuxt|\.svelte-kit|\.vite|\.cache|\.turbo|node_modules|dist|dist-release|build|out|target|vendor|coverage|tmp|__pycache__|\.venv|venv|\.pytest_cache|__mocks__)(?:\/|$)|(?:\.min|\.bundle)\.js$|functionsWorker-[^/]+\.js$/i;

const NON_EXECUTABLE_TEST_ASSET_RE =
  /\.(?:uid|import|tres|tscn|png|jpe?g|webp|svg|wav|ogg|mp3|ttf|otf|woff2?|json|jsonl|ya?ml|toml|md|txt|csv|snap|lock|bin|glb|gltf|obj|blend|stl|3mf)$/i;

const TEST_PATH_RE =
  /(?:^|\/)(?:__tests__|tests?|specs?)(?:\/|$)|\.(?:test|spec)\.[^./]+$|_test\.[^./]+$|(?:^|\/)test_[^/]+\.py$|(?:Test|Spec)\.(?:java|kt|cs|swift|rb|php)$/i;

const BLAST_TARGET_KINDS = ['Function', 'Method', 'Class', 'RouteEndpoint'];
const BLAST_EDGE_KINDS = ['CALLS', 'REFERENCES', 'CALLS_ROUTE'];
const CALLER_QUERY_LIMIT = 1000;

const insightsCache = new Map(); // repoPath -> { sig, value }
const blastCache = new Map(); // key -> { sig, value }
const footprintCache = new Map(); // key -> { sig, value }

export function clearAstBridgeCache() {
  insightsCache.clear();
  blastCache.clear();
  footprintCache.clear();
}

export function isIgnoredArtifactPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return true;
  return IGNORED_PATH_RE.test(relPath.replace(/\\/g, '/'));
}

export function isTestFilePath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return false;
  const normalized = relPath.replace(/\\/g, '/');
  if (NON_EXECUTABLE_TEST_ASSET_RE.test(normalized)) return false;
  return TEST_PATH_RE.test(normalized);
}

export function getFileLanguageFamily(relPath) {
  const clean = String(relPath || '').toLowerCase();
  if (/\.(?:[cm]?[jt]sx?)$/.test(clean)) return 'js_ts';
  if (/\.py$/.test(clean)) return 'python';
  if (/\.rs$/.test(clean)) return 'rust';
  if (/\.go$/.test(clean)) return 'go';
  if (/\.gd$/.test(clean)) return 'godot';
  if (/\.(?:java|kt|kts)$/.test(clean)) return 'jvm';
  if (/\.(?:c|cc|cpp|cxx|h|hh|hpp)$/.test(clean)) return 'c_cpp';
  if (/\.rb$/.test(clean)) return 'ruby';
  if (/\.swift$/.test(clean)) return 'swift';
  if (/\.cs$/.test(clean)) return 'csharp';
  if (/\.php$/.test(clean)) return 'php';
  if (/\.exs?$/.test(clean)) return 'elixir';
  if (/\.sql$/.test(clean)) return 'sql';
  if (/\.(?:tf|hcl)$/.test(clean)) return 'terraform';
  return 'other';
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function statMtimeMs(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return 0;
    return Math.round(fs.statSync(filePath).mtimeMs || 0);
  } catch {
    return 0;
  }
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readTextPrefixSafe(filePath, maxBytes = 4096) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) return '';
    const len = Math.min(st.size, maxBytes);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(len);
      const read = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function isSafeRepoRelPath(relPath, repoPath = '') {
  if (typeof relPath !== 'string') return false;
  const clean = relPath.trim().replace(/^\.\//, '');
  if (!clean || clean.length > 220) return false;
  if (clean.startsWith('/') || clean.startsWith('-') || clean.includes('..') || clean.includes('\\')) {
    return false;
  }
  if (!SAFE_REL_FILE_RE.test(clean)) return false;
  if (repoPath) {
    try {
      const repoReal = fs.realpathSync(repoPath);
      const abs = path.join(repoReal, clean);
      if (!fs.existsSync(abs)) return false;
      const real = fs.realpathSync(abs);
      if (!real.startsWith(repoReal + path.sep) && real !== repoReal) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Strictly validates a targeted test command syntax before allowing Silent Flush
 * execution (zero shell metacharacters, allowlisted non-installing test runner prefix only).
 */
export function isSafeTargetedTestCommand(cmd) {
  if (typeof cmd !== 'string') return false;
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 400 || SHELL_META_RE.test(trimmed)) return false;
  const matchedPrefix = ALLOWED_TARGETED_PREFIXES.find((p) => trimmed.startsWith(p));
  if (!matchedPrefix) return false;
  const rest = trimmed.slice(matchedPrefix.length).trim();
  if (!rest) return false;
  const tokens = rest.split(/\s+/);
  const isGodotCmd =
    matchedPrefix === 'node tools/run-godot-bounded.mjs ' ||
    matchedPrefix === 'godot --headless ';
  if (tokens.length === 0 || tokens.length > (isGodotCmd ? 14 : 10)) return false;
  const safeFlags = isGodotCmd
    ? new Set(['--timeout', '--headless', '--path', '-s', '--script', '--quit', '--'])
    : new Set(['-q', '-p', '--test', '--lib', '--']);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : '';
    if (safeFlags.has(tok)) continue;
    if (isGodotCmd && prev === '--timeout') {
      if (!/^\d{1,4}$/.test(tok) || Number(tok) <= 0) return false;
      continue;
    }
    if (isGodotCmd && (prev === '-s' || prev === '--script')) {
      if (tok.includes('..') || !SAFE_GODOT_RES_RE.test(tok)) return false;
      continue;
    }
    if (!isGodotCmd && tok === './...') continue;
    if (!isGodotCmd && tok.startsWith('./') && tok.endsWith('/...')) {
      const inner = tok.slice(2, -4);
      if (!inner || inner.includes('..') || !SAFE_REL_FILE_RE.test(inner)) return false;
      continue;
    }
    if (tok.startsWith('-') || tok.startsWith('/') || tok.includes('..') || !SAFE_REL_FILE_RE.test(tok)) {
      return false;
    }
  }
  return true;
}

function findNearestCargoPackage(repoPath, relFilePath) {
  if (!repoPath || !relFilePath) return null;
  try {
    const repoReal = fs.realpathSync(repoPath);
    let dir = path.dirname(path.resolve(repoReal, relFilePath));
    for (let depth = 0; depth < 12; depth += 1) {
      if (!dir.startsWith(repoReal)) break;
      const tomlPath = path.join(dir, 'Cargo.toml');
      if (fs.existsSync(tomlPath)) {
        const text = readTextPrefixSafe(tomlPath, 4096);
        const pkgSection = text.match(/\[package\][\s\S]*?(?=\n\[|$)/);
        if (pkgSection) {
          const nameMatch = pkgSection[0].match(/^\s*name\s*=\s*["']([a-zA-Z0-9._-]+)["']/m);
          if (nameMatch && nameMatch[1]) {
            const relCrateDir = path.relative(repoReal, dir).replace(/\\/g, '/');
            return {
              crateDir: dir,
              relCrateDir: relCrateDir === '.' ? '' : relCrateDir,
              packageName: nameMatch[1],
            };
          }
        }
      }
      if (dir === repoReal) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // ignore
  }
  return null;
}

function findNearestGodotProject(repoPath, relFilePath) {
  if (!repoPath || !relFilePath) return null;
  try {
    const repoReal = fs.realpathSync(repoPath);
    const absFile = path.resolve(repoReal, relFilePath);
    let dir = path.dirname(absFile);
    for (let depth = 0; depth < 12; depth += 1) {
      if (!dir.startsWith(repoReal)) break;
      if (fs.existsSync(path.join(dir, 'project.godot'))) {
        const relProjectDir = path.relative(repoReal, dir).replace(/\\/g, '/');
        const relScript = path.relative(dir, absFile).replace(/\\/g, '/');
        if (!relScript || relScript.startsWith('..')) return null;
        return {
          projectDir: dir,
          relProjectDir: relProjectDir || '.',
          resScriptPath: `res://${relScript}`,
          relScript,
        };
      }
      if (dir === repoReal) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // ignore
  }
  return null;
}

function isRunnableGodotTestScript(absFilePath) {
  const header = readTextPrefixSafe(absFilePath, 2048);
  return /^\s*extends\s+(?:SceneTree|MainLoop)\b/m.test(header);
}

function hasSystemGodotBinary() {
  const candidates = [
    process.env.GODOT_BIN,
    '/opt/homebrew/bin/godot',
    '/usr/local/bin/godot',
    '/Applications/Godot.app/Contents/MacOS/Godot',
  ].filter(Boolean);
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) return true;
    } catch {
      // ignore
    }
  }
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    try {
      if (fs.existsSync(path.join(dir, 'godot'))) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

function detectGodotTestRunner(repoPath) {
  if (!repoPath) return '';
  if (fs.existsSync(path.join(repoPath, 'tools', 'run-godot-bounded.mjs'))) {
    return 'bounded';
  }
  if (hasSystemGodotBinary()) {
    return 'godot';
  }
  return '';
}

function buildGodotTestCommand(repoPath, relFilePath) {
  const runner = detectGodotTestRunner(repoPath);
  if (!runner) return '';
  const proj = findNearestGodotProject(repoPath, relFilePath);
  if (!proj || !SAFE_GODOT_RES_RE.test(proj.resScriptPath)) return '';
  const absFile = path.join(repoPath, relFilePath);
  if (!isRunnableGodotTestScript(absFile)) return '';
  const pathArg = proj.relProjectDir || '.';
  if (runner === 'bounded') {
    return `node tools/run-godot-bounded.mjs --timeout 90 -- --headless --path ${pathArg} -s ${proj.resScriptPath}`;
  }
  return `godot --headless --path ${pathArg} -s ${proj.resScriptPath}`;
}

function parseGodotCommandDetails(cmd) {
  const tokens = String(cmd || '').trim().split(/\s+/);
  let projectDir = '';
  let scriptRes = '';
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === '--path' && tokens[i + 1]) {
      projectDir = tokens[i + 1];
    } else if ((tokens[i] === '-s' || tokens[i] === '--script') && tokens[i + 1]) {
      scriptRes = tokens[i + 1];
    }
  }
  if (!projectDir || !scriptRes || !SAFE_GODOT_RES_RE.test(scriptRes)) return null;
  const relFromProj = scriptRes.slice('res://'.length);
  const relRepoPath = projectDir === '.' ? relFromProj : `${projectDir.replace(/\/+$/, '')}/${relFromProj}`;
  return { projectDir, scriptRes, relRepoPath };
}

function hasLocalNodeBin(repoPath, binName) {
  if (!repoPath || !binName) return false;
  try {
    const binPath = path.join(repoPath, 'node_modules', '.bin', binName);
    return fs.existsSync(binPath);
  } catch {
    return false;
  }
}

function findNearestPackageJson(repoPath, relFilePath) {
  if (!repoPath || !relFilePath) return null;
  try {
    const repoReal = fs.realpathSync(repoPath);
    let dir = path.dirname(path.resolve(repoReal, relFilePath));
    for (let depth = 0; depth < 12; depth += 1) {
      if (!dir.startsWith(repoReal)) break;
      const pkgPath = path.join(dir, 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = readJsonSafe(pkgPath);
        if (pkg && typeof pkg === 'object') {
          return { dir, pkg };
        }
      }
      if (dir === repoReal) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // ignore
  }
  return null;
}

function detectJsTsFileRunner(repoPath, relFilePath) {
  const nearest = findNearestPackageJson(repoPath, relFilePath);
  const testScript = String(nearest?.pkg?.scripts?.test || '').toLowerCase();
  const absFile = path.join(repoPath, relFilePath);
  const header = readTextPrefixSafe(absFile, 2048);

  // Explicit node:test import or nearest package.json `node --test` always wins
  if (
    /\bfrom\s+['"]node:test['"]|\brequire\(\s*['"]node:test['"]\s*\)/.test(header) ||
    /\bnode\s+--test\b/.test(testScript)
  ) {
    return 'node_test';
  }
  if (/\bvitest\b/.test(testScript)) {
    return hasLocalNodeBin(repoPath, 'vitest') ? 'vitest' : '';
  }
  if (/\bjest\b/.test(testScript)) {
    return hasLocalNodeBin(repoPath, 'jest') ? 'jest' : '';
  }
  if (/\bmocha\b/.test(testScript)) {
    return hasLocalNodeBin(repoPath, 'mocha') ? 'mocha' : '';
  }
  if (/\bfrom\s+['"]vitest['"]|\brequire\(\s*['"]vitest['"]\s*\)/.test(header)) {
    return hasLocalNodeBin(repoPath, 'vitest') ? 'vitest' : '';
  }
  // If no explicit script and no recognized framework import, do not guess vitest
  return '';
}

function detectPythonRunner(repoPath, relFilePath) {
  if (!repoPath) return '';
  const hasUvLock = fs.existsSync(path.join(repoPath, 'uv.lock'));
  const pyprojectPath = path.join(repoPath, 'pyproject.toml');
  const hasPyproject = fs.existsSync(pyprojectPath);
  const hasPytestIni =
    fs.existsSync(path.join(repoPath, 'pytest.ini')) ||
    fs.existsSync(path.join(repoPath, 'conftest.py'));
  if (!hasUvLock && !hasPyproject && !hasPytestIni) {
    return '';
  }
  const absFile = path.join(repoPath, relFilePath);
  const header = readTextPrefixSafe(absFile, 2048);
  const pyprojectText = hasPyproject ? readTextPrefixSafe(pyprojectPath, 4096) : '';
  const mentionsPytest =
    /\bpytest\b/i.test(pyprojectText) ||
    hasPytestIni ||
    /\bimport\s+pytest\b|\bfrom\s+pytest\b/.test(header);
  if (!mentionsPytest) return '';
  return hasUvLock ? 'uv_pytest' : 'pytest';
}

/**
 * Verifies both command syntax AND that the targeted runner is actually installed
 * and compatible with the target repo and file manifests (so Silent Flush never
 * runs an incompatible runner, executes non-test files, omits a proposal's own
 * test files, or lets `npx` download packages from npm).
 */
export function verifyTargetedTestCommandForRepo(repoPath, cmd, targetFiles = []) {
  if (!isSafeTargetedTestCommand(cmd)) return false;
  const trimmed = cmd.trim();
  const hasRepo = Boolean(repoPath && fs.existsSync(repoPath));

  const targetTestFiles = [];
  for (const raw of Array.isArray(targetFiles) ? targetFiles : []) {
    const clean = String(raw || '').trim().replace(/^\.\//, '');
    if (!clean || isIgnoredArtifactPath(clean) || !isTestFilePath(clean)) continue;
    targetTestFiles.push(clean);
  }
  if (hasRepo) {
    for (const tf of targetTestFiles) {
      // If a proposal creates a brand-new test file that doesn't exist yet on disk,
      // reject any narrow existing-file command so callers run the full repo suite.
      if (!isSafeRepoRelPath(tf, repoPath)) return false;
    }
  }

  const checkFileListRunner = (prefix, expectedJsRunner = '', requireLocalBin = '') => {
    if (hasRepo && requireLocalBin && !hasLocalNodeBin(repoPath, requireLocalBin)) return false;
    const tokens = trimmed
      .slice(prefix.length)
      .trim()
      .split(/\s+/)
      .filter((t) => t && !t.startsWith('-'));
    if (tokens.length === 0) return false;
    for (const f of tokens) {
      if (!isTestFilePath(f) || isIgnoredArtifactPath(f)) return false;
      if (hasRepo) {
        if (!isSafeRepoRelPath(f, repoPath)) return false;
        if (expectedJsRunner) {
          const detected = detectJsTsFileRunner(repoPath, f);
          if (detected && detected !== expectedJsRunner) return false;
        }
      }
    }
    if (targetTestFiles.length > 0) {
      const cmdFileSet = new Set(tokens.map((t) => t.replace(/^\.\//, '')));
      for (const tf of targetTestFiles) {
        if (!cmdFileSet.has(tf)) return false;
      }
    }
    return true;
  };

  if (trimmed.startsWith('npx --no -- vitest run ')) {
    return checkFileListRunner('npx --no -- vitest run ', 'vitest', 'vitest');
  }
  if (trimmed.startsWith('npx --no -- jest ')) {
    return checkFileListRunner('npx --no -- jest ', 'jest', 'jest');
  }
  if (trimmed.startsWith('npx --no -- mocha ')) {
    return checkFileListRunner('npx --no -- mocha ', 'mocha', 'mocha');
  }
  if (trimmed.startsWith('node --test ')) {
    return checkFileListRunner('node --test ');
  }
  if (trimmed.startsWith('uv run pytest ')) {
    if (
      hasRepo &&
      !fs.existsSync(path.join(repoPath, 'uv.lock')) &&
      !fs.existsSync(path.join(repoPath, 'pyproject.toml'))
    ) {
      return false;
    }
    return checkFileListRunner('uv run pytest ');
  }
  if (trimmed.startsWith('pytest ')) {
    if (
      hasRepo &&
      !fs.existsSync(path.join(repoPath, 'pyproject.toml')) &&
      !fs.existsSync(path.join(repoPath, 'pytest.ini')) &&
      !fs.existsSync(path.join(repoPath, 'conftest.py'))
    ) {
      return false;
    }
    return checkFileListRunner('pytest ');
  }
  if (trimmed.startsWith('go test ')) {
    return !hasRepo || fs.existsSync(path.join(repoPath, 'go.mod'));
  }
  if (trimmed.startsWith('cargo test ')) {
    return !hasRepo || fs.existsSync(path.join(repoPath, 'Cargo.toml'));
  }
  if (trimmed.startsWith('node tools/run-godot-bounded.mjs ')) {
    const details = parseGodotCommandDetails(trimmed);
    if (!details || !isTestFilePath(details.relRepoPath) || isIgnoredArtifactPath(details.relRepoPath)) {
      return false;
    }
    if (hasRepo) {
      if (!fs.existsSync(path.join(repoPath, 'tools', 'run-godot-bounded.mjs'))) return false;
      if (!fs.existsSync(path.join(repoPath, details.projectDir, 'project.godot'))) return false;
      if (!isSafeRepoRelPath(details.relRepoPath, repoPath)) return false;
    }
    if (targetTestFiles.length > 0 && !targetTestFiles.every((tf) => tf === details.relRepoPath)) {
      return false;
    }
    return true;
  }
  if (trimmed.startsWith('godot --headless ')) {
    const details = parseGodotCommandDetails(trimmed);
    if (!details || !isTestFilePath(details.relRepoPath) || isIgnoredArtifactPath(details.relRepoPath)) {
      return false;
    }
    if (hasRepo) {
      if (!fs.existsSync(path.join(repoPath, details.projectDir, 'project.godot'))) return false;
      if (!isSafeRepoRelPath(details.relRepoPath, repoPath)) return false;
    }
    if (targetTestFiles.length > 0 && !targetTestFiles.every((tf) => tf === details.relRepoPath)) {
      return false;
    }
    return true;
  }
  return false;
}

export function buildTargetedTestCommand(repoPath, coveringTestFiles = [], manifest = null, targetFiles = []) {
  const MAX_TARGETED_FILES = 6;
  const targetLangs = new Set(
    (Array.isArray(targetFiles) ? targetFiles : [])
      .map((f) => getFileLanguageFamily(f))
      .filter((l) => l !== 'other'),
  );

  // Always check target test files first: if any target test file doesn't exist yet
  // (a new test file to be created), return '' so callers run the full repo suite.
  // Existing target test files are prepended first so they are never omitted.
  const existingTargetTests = [];
  for (const raw of Array.isArray(targetFiles) ? targetFiles : []) {
    const clean = String(raw || '').trim().replace(/^\.\//, '');
    if (!clean || isIgnoredArtifactPath(clean) || !isTestFilePath(clean)) continue;
    if (!isSafeRepoRelPath(clean, repoPath)) {
      return '';
    }
    existingTargetTests.push(clean);
  }

  const orderedInputs = [
    ...existingTargetTests,
    ...(Array.isArray(coveringTestFiles) ? coveringTestFiles : []),
  ];

  const validFiles = [];
  const seen = new Set();
  for (const f of orderedInputs) {
    const clean = String(f || '').trim().replace(/^\.\//, '');
    if (!clean || seen.has(clean)) continue;
    if (isIgnoredArtifactPath(clean)) continue;
    if (!isTestFilePath(clean)) continue;
    if (targetLangs.size > 0) {
      const fLang = getFileLanguageFamily(clean);
      if (fLang !== 'other' && !targetLangs.has(fLang)) continue;
    }
    if (!isSafeRepoRelPath(clean, repoPath)) continue;
    seen.add(clean);
    validFiles.push(clean);
  }
  if (validFiles.length === 0) return '';

  const pyFiles = validFiles.filter((f) => f.endsWith('.py'));
  if (pyFiles.length > 0) {
    // Never silently truncate covering tests; fall back to full repo suite when > MAX_TARGETED_FILES
    if (pyFiles.length > MAX_TARGETED_FILES) return '';
    const runner = detectPythonRunner(repoPath, pyFiles[0]);
    if (runner === 'uv_pytest') {
      const cmd = `uv run pytest -q ${pyFiles.join(' ')}`;
      return verifyTargetedTestCommandForRepo(repoPath, cmd, targetFiles) ? cmd : '';
    }
    if (runner === 'pytest') {
      const cmd = `pytest -q ${pyFiles.join(' ')}`;
      return verifyTargetedTestCommandForRepo(repoPath, cmd, targetFiles) ? cmd : '';
    }
    return '';
  }

  const jsTsFiles = validFiles.filter((f) => /\.(?:[cm]?[jt]sx?)$/.test(f));
  if (jsTsFiles.length > 0) {
    const byRunner = new Map();
    for (const f of jsTsFiles) {
      const runner = detectJsTsFileRunner(repoPath, f);
      if (!runner) continue;
      if (!byRunner.has(runner)) byRunner.set(runner, []);
      byRunner.get(runner).push(f);
    }
    const primaryEntry = byRunner.entries().next().value;
    if (!primaryEntry) return '';
    const [runner, files] = primaryEntry;
    if (files.length > MAX_TARGETED_FILES) return '';
    let cmd = '';
    if (runner === 'node_test') cmd = `node --test ${files.join(' ')}`;
    else if (runner === 'vitest') cmd = `npx --no -- vitest run ${files.join(' ')}`;
    else if (runner === 'jest') cmd = `npx --no -- jest ${files.join(' ')}`;
    else if (runner === 'mocha') cmd = `npx --no -- mocha ${files.join(' ')}`;
    return cmd && verifyTargetedTestCommandForRepo(repoPath, cmd, targetFiles) ? cmd : '';
  }

  const goFiles = validFiles.filter((f) => f.endsWith('.go'));
  if (goFiles.length > 0 && fs.existsSync(path.join(repoPath, 'go.mod'))) {
    const dirs = Array.from(
      new Set(
        goFiles.map((f) => {
          const d = path.dirname(f);
          return d === '.' ? './...' : `./${d}`;
        }),
      ),
    );
    if (dirs.length > MAX_TARGETED_FILES) return '';
    const cmd = `go test ${dirs.join(' ')}`;
    return verifyTargetedTestCommandForRepo(repoPath, cmd, targetFiles) ? cmd : '';
  }

  const rsFiles = validFiles.filter((f) => f.endsWith('.rs'));
  if (rsFiles.length > 0 && fs.existsSync(path.join(repoPath, 'Cargo.toml'))) {
    const single = buildRustTargetedCommands(repoPath, rsFiles);
    if (single.commands.length === 1 && rsFiles.every((f) => single.coveredFiles.has(f))) {
      const cmd = single.commands[0];
      return verifyTargetedTestCommandForRepo(repoPath, cmd, targetFiles) ? cmd : '';
    }
  }

  const gdFiles = validFiles.filter((f) => f.endsWith('.gd'));
  if (gdFiles.length === 1) {
    const cmd = buildGodotTestCommand(repoPath, gdFiles[0]);
    if (cmd && verifyTargetedTestCommandForRepo(repoPath, cmd, targetFiles)) {
      return cmd;
    }
  }

  return '';
}

function buildRustTargetedCommands(repoPath, rsFiles) {
  const commands = [];
  const coveredFiles = new Set();
  const seen = new Set();
  const libCrates = new Map(); // packageName ('' = root) -> files[]

  for (const f of rsFiles) {
    if (/^tests\/[a-zA-Z0-9_-]+\.rs$/.test(f)) {
      const stem = path.basename(f, '.rs');
      const cmd = `cargo test --test ${stem}`;
      if (!seen.has(cmd)) {
        seen.add(cmd);
        commands.push(cmd);
      }
      coveredFiles.add(f);
      continue;
    }
    const pkg = findNearestCargoPackage(repoPath, f);
    if (!pkg) continue;
    const relInCrate = pkg.relCrateDir ? f.slice(pkg.relCrateDir.length + 1) : f;
    if (/^tests\/[a-zA-Z0-9_-]+\.rs$/.test(relInCrate)) {
      const stem = path.basename(relInCrate, '.rs');
      const cmd = pkg.relCrateDir
        ? `cargo test -p ${pkg.packageName} --test ${stem}`
        : `cargo test --test ${stem}`;
      if (!seen.has(cmd)) {
        seen.add(cmd);
        commands.push(cmd);
      }
      coveredFiles.add(f);
      continue;
    }
    // Unit test file inside crate src/ (e.g. crates/sim-core/src/..._test.rs or tests/mod.rs)
    if (/^src\//.test(relInCrate)) {
      const key = pkg.relCrateDir ? pkg.packageName : '';
      if (!libCrates.has(key)) libCrates.set(key, []);
      libCrates.get(key).push(f);
    }
  }

  for (const [pkgName, files] of libCrates.entries()) {
    const cmd = pkgName ? `cargo test -p ${pkgName} --lib` : 'cargo test --lib';
    if (!seen.has(cmd)) {
      seen.add(cmd);
      commands.push(cmd);
    }
    for (const f of files) coveredFiles.add(f);
  }

  return { commands, coveredFiles };
}

/**
 * Splits arbitrary numbers of verified test files (including >6 files or mixed
 * language/runner groups) into safe, non-installing batched verification commands,
 * returning both the ordered command list and the exact Set of covered test paths.
 */
export function buildTargetedTestCommandsBatched(repoPath, testFiles = []) {
  const BATCH_SIZE = 6;
  const commands = [];
  const coveredFiles = new Set();
  const seenCmds = new Set();

  if (!repoPath || !fs.existsSync(repoPath)) {
    return { commands, coveredFiles };
  }

  const pushBatch = (cmd, filesCovered) => {
    const clean = typeof cmd === 'string' ? cmd.trim() : '';
    if (!clean || seenCmds.has(clean)) return;
    if (!verifyTargetedTestCommandForRepo(repoPath, clean, filesCovered)) return;
    seenCmds.add(clean);
    commands.push(clean);
    for (const f of filesCovered) coveredFiles.add(f);
  };

  const valid = [];
  const seen = new Set();
  for (const raw of Array.isArray(testFiles) ? testFiles : []) {
    const clean = String(raw || '').trim().replace(/^\.\//, '');
    if (!clean || seen.has(clean)) continue;
    if (isIgnoredArtifactPath(clean) || !isTestFilePath(clean)) continue;
    if (!isSafeRepoRelPath(clean, repoPath)) continue;
    seen.add(clean);
    valid.push(clean);
  }
  if (valid.length === 0) return { commands, coveredFiles };

  // 1. Python test files
  const pyFiles = valid.filter((f) => f.endsWith('.py'));
  if (pyFiles.length > 0) {
    const runner = detectPythonRunner(repoPath, pyFiles[0]);
    if (runner === 'uv_pytest' || runner === 'pytest') {
      const prefix = runner === 'uv_pytest' ? 'uv run pytest -q ' : 'pytest -q ';
      for (let i = 0; i < pyFiles.length; i += BATCH_SIZE) {
        const chunk = pyFiles.slice(i, i + BATCH_SIZE);
        pushBatch(`${prefix}${chunk.join(' ')}`, chunk);
      }
    }
  }

  // 2. JS/TS test files grouped by each file's nearest-manifest runner (supports mixed runners!)
  const jsTsFiles = valid.filter((f) => /\.(?:[cm]?[jt]sx?)$/.test(f));
  if (jsTsFiles.length > 0) {
    const byRunner = new Map();
    for (const f of jsTsFiles) {
      const runner = detectJsTsFileRunner(repoPath, f);
      if (!runner) continue;
      if (!byRunner.has(runner)) byRunner.set(runner, []);
      byRunner.get(runner).push(f);
    }
    const prefixFor = {
      node_test: 'node --test ',
      vitest: 'npx --no -- vitest run ',
      jest: 'npx --no -- jest ',
      mocha: 'npx --no -- mocha ',
    };
    for (const [runner, files] of byRunner.entries()) {
      const prefix = prefixFor[runner];
      if (!prefix) continue;
      for (let i = 0; i < files.length; i += BATCH_SIZE) {
        const chunk = files.slice(i, i + BATCH_SIZE);
        pushBatch(`${prefix}${chunk.join(' ')}`, chunk);
      }
    }
  }

  // 3. Go test files
  const goFiles = valid.filter((f) => f.endsWith('.go'));
  if (goFiles.length > 0 && fs.existsSync(path.join(repoPath, 'go.mod'))) {
    const byDir = new Map();
    for (const f of goFiles) {
      const d = path.dirname(f);
      const pkg = d === '.' ? './...' : `./${d}`;
      if (!byDir.has(pkg)) byDir.set(pkg, []);
      byDir.get(pkg).push(f);
    }
    const entries = Array.from(byDir.entries());
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const slice = entries.slice(i, i + BATCH_SIZE);
      const dirs = slice.map(([pkg]) => pkg);
      const filesCovered = slice.flatMap(([, fsList]) => fsList);
      pushBatch(`go test ${dirs.join(' ')}`, filesCovered);
    }
  }

  // 4. Rust root & Cargo workspace crate integration/unit test files
  const rsFiles = valid.filter((f) => f.endsWith('.rs'));
  if (rsFiles.length > 0 && fs.existsSync(path.join(repoPath, 'Cargo.toml'))) {
    const rustBatched = buildRustTargetedCommands(repoPath, rsFiles);
    for (const cmd of rustBatched.commands) {
      const coveredForCmd = [];
      for (const f of rustBatched.coveredFiles) {
        if (cmd.includes(`--test ${path.basename(f, '.rs')}`) || cmd.endsWith('--lib')) {
          coveredForCmd.push(f);
        }
      }
      pushBatch(cmd, coveredForCmd.length > 0 ? coveredForCmd : Array.from(rustBatched.coveredFiles));
    }
  }

  // 5. Godot SceneTree/MainLoop test scripts (.gd)
  const gdFiles = valid.filter((f) => f.endsWith('.gd'));
  if (gdFiles.length > 0) {
    for (const f of gdFiles) {
      const cmd = buildGodotTestCommand(repoPath, f);
      if (cmd) {
        pushBatch(cmd, [f]);
      }
    }
  }

  return { commands, coveredFiles };
}

function openAstDbReadOnly(repoPath, options = {}) {
  const DbCtor = options.DatabaseSyncImpl || DatabaseSync;
  if (!DbCtor || !repoPath) return null;
  const dbPath = path.join(repoPath, '.ast-graph', 'ast.db');
  if (!fs.existsSync(dbPath)) return null;
  try {
    return new DbCtor(dbPath, { readOnly: true });
  } catch {
    return null;
  }
}

function inspectDbSchema(db) {
  const rows = db
    .prepare("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view')")
    .all();
  const names = new Set(rows.map((r) => r.name));
  const hasNormalized =
    names.has('nodes') && names.has('edge_rows') && names.has('symbol_ids') && names.has('edge_kinds');
  const hasLegacy = names.has('nodes') && names.has('edges');
  return { hasNormalized, hasLegacy };
}

function loadEdgeKindMap(db) {
  const map = new Map();
  for (const row of db.prepare('SELECT kind, kid FROM edge_kinds').all()) {
    map.set(row.kind, row.kid);
  }
  return map;
}

/**
 * Checks whether a repository has an existing `.ast-graph/ast.db` index and optional
 * `.intent-graph/overlay.json`, without ever writing or triggering a sync.
 */
export function getAstGraphStatus(repoPath, options = {}) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    return { available: false, astDbPath: '', astDbMtimeMs: 0, manifest: null, hasIntentOverlay: false, overlayMtimeMs: 0 };
  }
  const astDbPath = path.join(repoPath, '.ast-graph', 'ast.db');
  const astDbMtimeMs = statMtimeMs(astDbPath);
  const available = Boolean(astDbMtimeMs > 0 && (options.DatabaseSyncImpl || DatabaseSync));
  const manifest = readJsonSafe(path.join(repoPath, '.ast-graph', 'manifest.json'));
  const overlayPath = path.join(repoPath, '.intent-graph', 'overlay.json');
  const overlayMtimeMs = statMtimeMs(overlayPath);
  return {
    available,
    astDbPath: available ? astDbPath : '',
    astDbMtimeMs,
    manifest,
    hasIntentOverlay: overlayMtimeMs > 0,
    overlayMtimeMs,
  };
}

function computeIntentDrift(db, repoPath) {
  const overlayPath = path.join(repoPath, '.intent-graph', 'overlay.json');
  const overlay = readJsonSafe(overlayPath);
  if (!overlay || typeof overlay !== 'object') return [];

  const features = Array.isArray(overlay.features)
    ? overlay.features
    : Array.isArray(overlay.cards)
      ? overlay.cards
      : [];
  const findings = [];
  const checkNodeExists = db.prepare('SELECT 1 FROM nodes WHERE file_path = ? AND name = ? LIMIT 1');
  const checkFileExists = db.prepare('SELECT 1 FROM nodes WHERE file_path = ? LIMIT 1');

  for (const feat of features.slice(0, 40)) {
    if (!feat || typeof feat !== 'object') continue;
    const featName = String(feat.name || feat.title || feat.id || 'feature').slice(0, 80);
    const behaviors = Array.isArray(feat.behaviors) ? feat.behaviors : [];
    for (const beh of behaviors.slice(0, 20)) {
      if (!beh || typeof beh !== 'object') continue;
      if (beh.status && beh.status !== 'active') continue;
      const behTitle = String(beh.summary || beh.title || beh.description || '').trim().slice(0, 110);
      if (!behTitle) continue;
      const linkedFiles = Array.isArray(beh.files) ? beh.files : beh.filePath ? [beh.filePath] : [];
      const linkedSymbols = Array.isArray(beh.symbols) ? beh.symbols : beh.symbol ? [beh.symbol] : [];
      const linkedTests = Array.isArray(beh.tests) ? beh.tests : [];

      let brokenLink = '';
      for (const f of linkedFiles.slice(0, 4)) {
        if (typeof f !== 'string' || !f.trim()) continue;
        if (!checkFileExists.get(f.trim())) {
          brokenLink = `missing file ${f.trim()}`;
          break;
        }
      }
      if (!brokenLink && linkedFiles.length > 0 && linkedSymbols.length > 0) {
        const f0 = String(linkedFiles[0] || '').trim();
        for (const sym of linkedSymbols.slice(0, 4)) {
          const sName = typeof sym === 'string' ? sym.trim() : String(sym?.name || '').trim();
          if (sName && f0 && !checkNodeExists.get(f0, sName)) {
            brokenLink = `missing symbol ${sName} in ${f0}`;
            break;
          }
        }
      }

      if (brokenLink) {
        findings.push({
          kind: 'broken_link',
          feature: featName,
          behavior: behTitle,
          detail: brokenLink,
          files: linkedFiles.filter((f) => typeof f === 'string').slice(0, 3),
        });
      } else if (linkedTests.length === 0) {
        findings.push({
          kind: 'untested_behavior',
          feature: featName,
          behavior: behTitle,
          detail: 'Active recorded behavior has no linked tests',
          files: linkedFiles.filter((f) => typeof f === 'string').slice(0, 3),
        });
      }
      if (findings.length >= 6) return findings;
    }
  }
  return findings;
}

function listDirTestFiles(repoPath, relDir, langFamily, outSet, dirScanCache) {
  const key = `${relDir}|${langFamily}`;
  if (dirScanCache.has(key)) {
    for (const f of dirScanCache.get(key)) outSet.add(f);
    return;
  }
  const found = [];
  try {
    const absDir = relDir === '.' ? repoPath : path.join(repoPath, relDir);
    if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
      for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const rel = relDir === '.' ? ent.name : `${relDir}/${ent.name}`;
        if (isIgnoredArtifactPath(rel) || !isTestFilePath(rel)) continue;
        const fLang = getFileLanguageFamily(rel);
        if (langFamily !== 'other' && fLang !== langFamily) continue;
        found.push(rel);
      }
    }
  } catch {
    // ignore
  }
  dirScanCache.set(key, found);
  for (const f of found) outSet.add(f);
}

function readCachedFileContent(repoPath, relPath, fileContentCache) {
  if (fileContentCache.has(relPath)) return fileContentCache.get(relPath);
  let text = '';
  if (isSafeRepoRelPath(relPath, repoPath)) {
    try {
      const abs = path.join(repoPath, relPath);
      const st = fs.statSync(abs);
      if (st.isFile() && st.size > 0 && st.size <= 512 * 1024) {
        text = fs.readFileSync(abs, 'utf8');
      }
    } catch {
      text = '';
    }
  }
  fileContentCache.set(relPath, text);
  return text;
}

/**
 * File-level test verification fallback: before marking a symbol "untested",
 * checks inline Rust `#[cfg(test)]` tests and sibling/package test files
 * (from both the AST file list and local sibling test directories) for whole-word
 * references to the symbol name.
 */
function hasFileLevelTestEvidence(
  repoPath,
  sourceRelPath,
  symbolName,
  dbTestFilesByLang,
  fileContentCache,
  dirScanCache,
) {
  if (!repoPath || !sourceRelPath || !symbolName || symbolName.length < 2) return false;
  const lang = getFileLanguageFamily(sourceRelPath);
  const wordRe = new RegExp(`\\b${escapeRegExp(symbolName)}\\b`);

  // 1. Inline Rust unit tests inside the same file (`#[cfg(test)]`)
  if (lang === 'rust') {
    const srcText = readCachedFileContent(repoPath, sourceRelPath, fileContentCache);
    const cfgTestIdx = srcText.indexOf('#[cfg(test)]');
    if (cfgTestIdx >= 0 && wordRe.test(srcText.slice(cfgTestIdx))) {
      return true;
    }
  }

  // 2. Collect candidate sibling + package + matching-stem test files
  const candidateSet = new Set();
  const srcDir = path.dirname(sourceRelPath);
  const parentDir = path.dirname(srcDir);
  const dirsToScan = new Set([srcDir, 'test', 'tests']);
  for (const sub of ['test', 'tests', '__tests__']) {
    dirsToScan.add(srcDir === '.' ? sub : `${srcDir}/${sub}`);
    if (parentDir && parentDir !== srcDir) {
      dirsToScan.add(parentDir === '.' ? sub : `${parentDir}/${sub}`);
    }
  }
  for (const d of dirsToScan) {
    listDirTestFiles(repoPath, d, lang, candidateSet, dirScanCache);
  }

  // Also include same-package or matching-stem test files already known in ast.db
  const dbTests = dbTestFilesByLang.get(lang) || [];
  const stem = path
    .basename(sourceRelPath)
    .replace(/\.[^.]+$/, '')
    .toLowerCase();
  const segs = sourceRelPath.split('/');
  const pkgPrefix = segs.length >= 2 ? `${segs[0]}/${segs[1]}/` : segs.length === 1 ? '' : `${segs[0]}/`;

  for (const tf of dbTests) {
    if (candidateSet.size >= 30) break;
    const lowerTf = tf.toLowerCase();
    if (
      (pkgPrefix && tf.startsWith(pkgPrefix)) ||
      (stem.length >= 4 && lowerTf.includes(stem)) ||
      tf.startsWith('tests/') ||
      tf.startsWith('test/')
    ) {
      candidateSet.add(tf);
    }
  }

  for (const tf of candidateSet) {
    const text = readCachedFileContent(repoPath, tf, fileContentCache);
    if (text && wordRe.test(text)) {
      return true;
    }
  }
  return false;
}

/**
 * Queries read-only structural insights from `<repo>/.ast-graph/ast.db` (and optional
 * `.intent-graph/overlay.json`), mtime-cached so unchanged repos return in ~0ms.
 *
 * Returns `null` when `.ast-graph/ast.db` is absent or unreadable.
 */
export function queryAstRepoInsights(repoPath, options = {}) {
  const status = getAstGraphStatus(repoPath, options);
  if (!status.available) return null;

  const sig = `${status.astDbMtimeMs}:${status.overlayMtimeMs}`;
  const cached = insightsCache.get(repoPath);
  if (!options.noCache && cached && cached.sig === sig) {
    return cached.value;
  }

  const db = openAstDbReadOnly(repoPath, options);
  if (!db) return null;

  try {
    const schema = inspectDbSchema(db);
    if (!schema.hasNormalized && !schema.hasLegacy) return null;

    const maxHubs = Math.max(1, Math.min(10, Number(options.maxHubs ?? 6)));
    const maxDead = Math.max(0, Math.min(8, Number(options.maxDeadExports ?? 4)));
    let untestedHighFanInHubs = [];
    let deadExports = [];

    // Pre-collect known test files from the graph by language family for fallback verification
    const dbTestFilesByLang = new Map();
    const allFileRows = db.prepare('SELECT DISTINCT file_path FROM nodes').all();
    for (const row of allFileRows) {
      const fp = row.file_path;
      if (!fp || isIgnoredArtifactPath(fp) || !isTestFilePath(fp)) continue;
      const lang = getFileLanguageFamily(fp);
      if (!dbTestFilesByLang.has(lang)) dbTestFilesByLang.set(lang, []);
      dbTestFilesByLang.get(lang).push(fp);
    }
    const fileContentCache = new Map();
    const dirScanCache = new Map();

    if (schema.hasNormalized) {
      const kindMap = loadEdgeKindMap(db);
      const callKinds = ['CALLS', 'REFERENCES']
        .map((k) => kindMap.get(k))
        .filter((v) => v !== undefined);
      const testKinds = ['TESTS_SYMBOL', 'TESTS_FILE']
        .map((k) => kindMap.get(k))
        .filter((v) => v !== undefined);
      const anyUseKinds = ['CALLS', 'REFERENCES', 'IMPORTS', 'TESTS_SYMBOL', 'TESTS_FILE']
        .map((k) => kindMap.get(k))
        .filter((v) => v !== undefined);

      // Over-fetch high-complexity Function/Method candidates and filter paths accurately in JS
      // (avoids SQL `NOT LIKE '%test%'` falsely dropping files like `attestation.ts` or `inspector.ts`).
      const rawCandidates = db
        .prepare(
          `SELECT n.id, n.name, n.kind, n.file_path, n.start_line, n.end_line, n.complexity, s.sid
           FROM nodes n
           JOIN symbol_ids s ON s.id = n.id
           WHERE n.kind IN ('Function', 'Method')
             AND n.complexity >= 8
           ORDER BY n.complexity DESC
           LIMIT 120`,
        )
        .all();

      const candidates = rawCandidates
        .filter(
          (c) =>
            c.file_path &&
            !/\.html?$/i.test(c.file_path) &&
            !isIgnoredArtifactPath(c.file_path) &&
            !isTestFilePath(c.file_path),
        )
        .slice(0, 50);

      const hasTestStmt =
        testKinds.length > 0
          ? db.prepare(
              `SELECT 1 FROM edge_rows WHERE dst_sid = ? AND kid IN (${testKinds.map(() => '?').join(',')}) LIMIT 1`,
            )
          : null;
      const callerFilesStmt =
        callKinds.length > 0
          ? db.prepare(
              `SELECT DISTINCT e.src_sid, sn.file_path
               FROM edge_rows e
               JOIN symbol_ids ss ON ss.sid = e.src_sid
               JOIN nodes sn ON sn.id = ss.id
               WHERE e.dst_sid = ?
                 AND e.kid IN (${callKinds.map(() => '?').join(',')})
               LIMIT 250`,
            )
          : null;

      for (const c of candidates) {
        if (hasTestStmt && hasTestStmt.get(c.sid, ...testKinds)) continue;

        const cLang = getFileLanguageFamily(c.file_path);
        const callerRows = callerFilesStmt ? callerFilesStmt.all(c.sid, ...callKinds) : [];
        let calledByTest = false;
        const prodCallers = new Set();
        for (const r of callerRows) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path)) continue;
          const rLang = getFileLanguageFamily(r.file_path);
          if (cLang !== 'other' && rLang !== cLang) continue;
          if (isTestFilePath(r.file_path)) {
            calledByTest = true;
            break;
          }
          prodCallers.add(r.src_sid);
        }
        if (calledByTest) continue;
        const fanIn = prodCallers.size;
        if (fanIn < 2) continue;

        // File-level fallback: verify no sibling/package test file exercises this symbol
        if (
          hasFileLevelTestEvidence(
            repoPath,
            c.file_path,
            c.name,
            dbTestFilesByLang,
            fileContentCache,
            dirScanCache,
          )
        ) {
          continue;
        }

        untestedHighFanInHubs.push({
          name: c.name,
          kind: c.kind,
          filePath: c.file_path,
          startLine: Number(c.start_line || 1),
          endLine: Number(c.end_line || c.start_line || 1),
          fanIn,
          complexity: Number(c.complexity || 0),
          riskScore: fanIn * Number(c.complexity || 1),
        });
      }
      untestedHighFanInHubs = untestedHighFanInHubs
        .sort((a, b) => b.riskScore - a.riskScore)
        .slice(0, maxHubs);

      if (maxDead > 0 && anyUseKinds.length > 0) {
        const rawExp = db
          .prepare(
            `SELECT n.id, n.name, n.kind, n.file_path, n.start_line, n.complexity, s.sid
             FROM nodes n
             JOIN symbol_ids s ON s.id = n.id
             WHERE n.exported = 1
               AND n.kind IN ('Function', 'Class')
               AND n.complexity >= 4
             ORDER BY n.complexity DESC
             LIMIT 80`,
          )
          .all();
        const expCandidates = rawExp
          .filter(
            (c) =>
              c.file_path &&
              !isIgnoredArtifactPath(c.file_path) &&
              !isTestFilePath(c.file_path) &&
              !/(?:^|\/)(?:index|cli)\.[^/]+$/i.test(c.file_path),
          )
          .slice(0, 30);
        const usedStmt = db.prepare(
          `SELECT 1 FROM edge_rows WHERE dst_sid = ? AND kid IN (${anyUseKinds.map(() => '?').join(',')}) LIMIT 1`,
        );
        for (const c of expCandidates) {
          if (deadExports.length >= maxDead) break;
          if (!usedStmt.get(c.sid, ...anyUseKinds)) {
            deadExports.push({
              name: c.name,
              kind: c.kind,
              filePath: c.file_path,
              startLine: Number(c.start_line || 1),
              complexity: Number(c.complexity || 0),
            });
          }
        }
      }
    } else if (schema.hasLegacy) {
      const rawCandidates = db
        .prepare(
          `SELECT n.id, n.name, n.kind, n.file_path, n.start_line, n.end_line, n.complexity
           FROM nodes n
           WHERE n.kind IN ('Function', 'Method')
             AND n.complexity >= 8
           ORDER BY n.complexity DESC
           LIMIT 80`,
        )
        .all();
      const candidates = rawCandidates
        .filter(
          (c) =>
            c.file_path &&
            !/\.html?$/i.test(c.file_path) &&
            !isIgnoredArtifactPath(c.file_path) &&
            !isTestFilePath(c.file_path),
        )
        .slice(0, 30);

      const hasTestStmt = db.prepare(
        "SELECT 1 FROM edges WHERE dst_id = ? AND kind IN ('TESTS_SYMBOL', 'TESTS_FILE') LIMIT 1",
      );
      const callerFilesStmt = db.prepare(
        `SELECT DISTINCT e.src_id, sn.file_path
         FROM edges e
         JOIN nodes sn ON sn.id = e.src_id
         WHERE e.dst_id = ?
           AND e.kind IN ('CALLS', 'REFERENCES')
         LIMIT 250`,
      );
      for (const c of candidates) {
        if (hasTestStmt.get(c.id)) continue;
        const cLang = getFileLanguageFamily(c.file_path);
        const callerRows = callerFilesStmt.all(c.id);
        let calledByTest = false;
        const prodCallers = new Set();
        for (const r of callerRows) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path)) continue;
          const rLang = getFileLanguageFamily(r.file_path);
          if (cLang !== 'other' && rLang !== cLang) continue;
          if (isTestFilePath(r.file_path)) {
            calledByTest = true;
            break;
          }
          prodCallers.add(r.src_id);
        }
        if (calledByTest) continue;
        const fanIn = prodCallers.size;
        if (fanIn < 2) continue;

        if (
          hasFileLevelTestEvidence(
            repoPath,
            c.file_path,
            c.name,
            dbTestFilesByLang,
            fileContentCache,
            dirScanCache,
          )
        ) {
          continue;
        }

        untestedHighFanInHubs.push({
          name: c.name,
          kind: c.kind,
          filePath: c.file_path,
          startLine: Number(c.start_line || 1),
          endLine: Number(c.end_line || c.start_line || 1),
          fanIn,
          complexity: Number(c.complexity || 0),
          riskScore: fanIn * Number(c.complexity || 1),
        });
      }
      untestedHighFanInHubs = untestedHighFanInHubs
        .sort((a, b) => b.riskScore - a.riskScore)
        .slice(0, maxHubs);
    }

    const driftFindings = status.hasIntentOverlay ? computeIntentDrift(db, repoPath) : [];
    const astHash = crypto
      .createHash('sha1')
      .update(
        JSON.stringify({
          m: status.astDbMtimeMs,
          o: status.overlayMtimeMs,
          h: untestedHighFanInHubs.map((x) => `${x.filePath}:${x.name}:${x.riskScore}`),
          d: driftFindings.map((x) => `${x.kind}:${x.behavior}`),
        }),
      )
      .digest('hex')
      .slice(0, 16);

    const value = {
      available: true,
      astHash,
      astDbMtimeMs: status.astDbMtimeMs,
      languages: Array.isArray(status.manifest?.languages) ? status.manifest.languages : [],
      testRunner: typeof status.manifest?.testRunner === 'string' ? status.manifest.testRunner : '',
      untestedHighFanInHubs,
      deadExports,
      driftFindings,
    };
    insightsCache.set(repoPath, { sig, value });
    return value;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Queries real upstream blast radius, covering test files, verified targeted test command,
 * and key symbol anchors for a candidate's target files in `<repo>/.ast-graph/ast.db`.
 *
 * Scopes blast targets strictly to callable/structural symbols (`Function`, `Method`,
 * `Class`, `RouteEndpoint`) and same-language non-artifact callers so property-name
 * collisions across languages never inflate blast radius or attach wrong-language tests.
 *
 * Returns `null` if `.ast-graph/ast.db` is missing or none of `targetFiles` exist in the graph.
 */
export function queryAstBlastAndTests(repoPath, targetFiles = [], options = {}) {
  const status = getAstGraphStatus(repoPath, options);
  if (!status.available) return null;

  const maxTargetFiles = Math.max(8, Math.min(200, Number(options.maxTargetFiles ?? 8)));
  const cleanFiles = [];
  const seenFiles = new Set();
  for (const raw of Array.isArray(targetFiles) ? targetFiles : []) {
    const clean = String(raw || '').trim().replace(/^\.\//, '');
    if (!clean || seenFiles.has(clean)) continue;
    if (isIgnoredArtifactPath(clean)) continue;
    if (!isSafeRepoRelPath(clean)) continue;
    seenFiles.add(clean);
    cleanFiles.push(clean);
    if (cleanFiles.length >= maxTargetFiles) break;
  }
  if (cleanFiles.length === 0) return null;

  const targetTestFiles = cleanFiles.filter((f) => isTestFilePath(f));
  const sourceTargetFiles = cleanFiles.filter((f) => !isTestFilePath(f));
  const existingTargetTestFiles = targetTestFiles.filter((f) => isSafeRepoRelPath(f, repoPath));
  const hasNewTargetTestFile = targetTestFiles.some((f) => !isSafeRepoRelPath(f, repoPath));

  const cacheKey = `${repoPath}|${cleanFiles.slice().sort().join(',')}`;
  const sig = String(status.astDbMtimeMs);
  const cached = blastCache.get(cacheKey);
  if (!options.noCache && cached && cached.sig === sig) {
    return cached.value;
  }

  const db = openAstDbReadOnly(repoPath, options);
  if (!db) return null;

  try {
    const schema = inspectDbSchema(db);
    if (!schema.hasNormalized && !schema.hasLegacy) return null;

    const kindPh = BLAST_TARGET_KINDS.map(() => '?').join(',');
    let targetNodes = [];
    let fileNodes = [];
    if (sourceTargetFiles.length > 0) {
      const srcFilePh = sourceTargetFiles.map(() => '?').join(',');
      targetNodes = db
        .prepare(
          `SELECT id, name, kind, file_path, start_line, end_line
           FROM nodes
           WHERE file_path IN (${srcFilePh})
             AND kind IN (${kindPh})`,
        )
        .all(...sourceTargetFiles, ...BLAST_TARGET_KINDS);
      fileNodes = db
        .prepare(`SELECT id, file_path FROM nodes WHERE file_path IN (${srcFilePh}) AND kind = 'File'`)
        .all(...sourceTargetFiles);
    }

    if (targetNodes.length === 0 && fileNodes.length === 0 && existingTargetTestFiles.length === 0) {
      return null;
    }

    const targetLangs = new Set(
      cleanFiles.map((f) => getFileLanguageFamily(f)).filter((l) => l !== 'other'),
    );

    const symbols = targetNodes.slice(0, 6).map((n) => ({
      name: n.name,
      kind: n.kind,
      filePath: n.file_path,
      startLine: Number(n.start_line || 1),
      endLine: Number(n.end_line || n.start_line || 1),
    }));

    const callerLimit = Math.max(10, Math.min(2000, Number(options.callerLimit ?? CALLER_QUERY_LIMIT)));
    let callers = 0;
    let callersCapped = false;
    let affectedFileCount = 0;
    let topAffectedFiles = [];
    let affectedRoutes = [];
    const discoveredTestFiles = [];

    if (sourceTargetFiles.length > 0 && schema.hasNormalized) {
      const srcFilePh = sourceTargetFiles.map(() => '?').join(',');
      const kindMap = loadEdgeKindMap(db);
      const blastKinds = BLAST_EDGE_KINDS.map((k) => kindMap.get(k)).filter((v) => v !== undefined);
      const testSymbolKind = kindMap.get('TESTS_SYMBOL');
      const testFileKind = kindMap.get('TESTS_FILE');

      const sidRows = db
        .prepare(
          `SELECT s.sid, n.file_path, n.kind
           FROM nodes n
           JOIN symbol_ids s ON s.id = n.id
           WHERE n.file_path IN (${srcFilePh})
             AND n.kind IN (${kindPh})`,
        )
        .all(...sourceTargetFiles, ...BLAST_TARGET_KINDS);

      const targetSidMeta = new Map();
      for (const r of sidRows) {
        targetSidMeta.set(r.sid, {
          filePath: r.file_path,
          kind: r.kind,
          langFamily: getFileLanguageFamily(r.file_path),
        });
      }
      const targetSids = Array.from(targetSidMeta.keys());

      if (targetSids.length > 0 && blastKinds.length > 0) {
        const sidPh = targetSids.map(() => '?').join(',');
        const bkPh = blastKinds.map(() => '?').join(',');
        const callerRows = db
          .prepare(
            `SELECT DISTINCT e.src_sid, e.dst_sid, sn.file_path, sn.kind, sn.name
             FROM edge_rows e
             JOIN symbol_ids ss ON ss.sid = e.src_sid
             JOIN nodes sn ON sn.id = ss.id
             WHERE e.dst_sid IN (${sidPh})
               AND e.kid IN (${bkPh})
               AND sn.file_path NOT IN (${srcFilePh})
             LIMIT ?`,
          )
          .all(...targetSids, ...blastKinds, ...sourceTargetFiles, callerLimit + 1);

        if (callerRows.length > callerLimit) {
          callersCapped = true;
        }
        const rowsToProcess = callersCapped ? callerRows.slice(0, callerLimit) : callerRows;
        const callerSidSet = new Set();
        const fileSet = new Set();
        const routeSet = new Set();
        for (const r of rowsToProcess) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path) || isTestFilePath(r.file_path)) {
            continue;
          }
          const dstMeta = targetSidMeta.get(r.dst_sid);
          const srcLang = getFileLanguageFamily(r.file_path);
          if (
            dstMeta &&
            dstMeta.kind !== 'RouteEndpoint' &&
            dstMeta.langFamily !== 'other' &&
            srcLang !== dstMeta.langFamily
          ) {
            continue;
          }
          callerSidSet.add(r.src_sid);
          fileSet.add(r.file_path);
          if (r.kind === 'RouteEndpoint' && r.name) routeSet.add(r.name);
        }
        callers = callerSidSet.size;
        affectedFileCount = fileSet.size;
        topAffectedFiles = Array.from(fileSet).slice(0, 5);
        affectedRoutes = Array.from(routeSet).slice(0, 4);
      }

      const rawTestFileSet = new Set();
      if (targetSids.length > 0 && testSymbolKind !== undefined) {
        const sidPh = targetSids.map(() => '?').join(',');
        const testRows = db
          .prepare(
            `SELECT DISTINCT sn.file_path
             FROM edge_rows e
             JOIN symbol_ids ss ON ss.sid = e.src_sid
             JOIN nodes sn ON sn.id = ss.id
             WHERE e.dst_sid IN (${sidPh})
               AND e.kid = ?
               AND sn.file_path NOT IN (${srcFilePh})
             LIMIT 24`,
          )
          .all(...targetSids, testSymbolKind, ...sourceTargetFiles);
        for (const r of testRows) {
          if (r.file_path) rawTestFileSet.add(r.file_path);
        }
      }
      if (testFileKind !== undefined) {
        const fileSidRows = db
          .prepare(
            `SELECT s.sid FROM nodes n JOIN symbol_ids s ON s.id = n.id
             WHERE n.file_path IN (${srcFilePh}) AND n.kind = 'File'`,
          )
          .all(...sourceTargetFiles);
        const fileSids = fileSidRows.map((r) => r.sid);
        if (fileSids.length > 0) {
          const fsPh = fileSids.map(() => '?').join(',');
          const testRows = db
            .prepare(
              `SELECT DISTINCT sn.file_path
               FROM edge_rows e
               JOIN symbol_ids ss ON ss.sid = e.src_sid
               JOIN nodes sn ON sn.id = ss.id
               WHERE e.dst_sid IN (${fsPh})
                 AND e.kid = ?
                 AND sn.file_path NOT IN (${srcFilePh})
               LIMIT 24`,
            )
            .all(...fileSids, testFileKind, ...sourceTargetFiles);
          for (const r of testRows) {
            if (r.file_path) rawTestFileSet.add(r.file_path);
          }
        }
      }

      for (const f of rawTestFileSet) {
        if (isIgnoredArtifactPath(f) || !isTestFilePath(f)) continue;
        const fLang = getFileLanguageFamily(f);
        if (targetLangs.size > 0 && fLang !== 'other' && !targetLangs.has(fLang)) continue;
        if (isSafeRepoRelPath(f, repoPath)) discoveredTestFiles.push(f);
      }
    } else if (sourceTargetFiles.length > 0 && schema.hasLegacy) {
      const srcFilePh = sourceTargetFiles.map(() => '?').join(',');
      const targetIdMeta = new Map();
      for (const n of targetNodes) {
        targetIdMeta.set(n.id, {
          filePath: n.file_path,
          kind: n.kind,
          langFamily: getFileLanguageFamily(n.file_path),
        });
      }
      const targetIds = Array.from(targetIdMeta.keys());
      if (targetIds.length > 0) {
        const idPh = targetIds.map(() => '?').join(',');
        const callerRows = db
          .prepare(
            `SELECT DISTINCT e.src_id, e.dst_id, sn.file_path, sn.kind, sn.name
             FROM edges e
             JOIN nodes sn ON sn.id = e.src_id
             WHERE e.dst_id IN (${idPh})
               AND e.kind IN ('CALLS', 'REFERENCES', 'CALLS_ROUTE')
               AND sn.file_path NOT IN (${srcFilePh})
             LIMIT ?`,
          )
          .all(...targetIds, ...sourceTargetFiles, callerLimit + 1);

        if (callerRows.length > callerLimit) {
          callersCapped = true;
        }
        const rowsToProcess = callersCapped ? callerRows.slice(0, callerLimit) : callerRows;
        const callerIdSet = new Set();
        const fileSet = new Set();
        const routeSet = new Set();
        for (const r of rowsToProcess) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path) || isTestFilePath(r.file_path)) {
            continue;
          }
          const dstMeta = targetIdMeta.get(r.dst_id);
          const srcLang = getFileLanguageFamily(r.file_path);
          if (
            dstMeta &&
            dstMeta.kind !== 'RouteEndpoint' &&
            dstMeta.langFamily !== 'other' &&
            srcLang !== dstMeta.langFamily
          ) {
            continue;
          }
          callerIdSet.add(r.src_id);
          fileSet.add(r.file_path);
          if (r.kind === 'RouteEndpoint' && r.name) routeSet.add(r.name);
        }
        callers = callerIdSet.size;
        affectedFileCount = fileSet.size;
        topAffectedFiles = Array.from(fileSet).slice(0, 5);
        affectedRoutes = Array.from(routeSet).slice(0, 4);

        const allTestTargetIds = [...targetIds, ...fileNodes.map((f) => f.id)];
        const tPh = allTestTargetIds.map(() => '?').join(',');
        const testRows = db
          .prepare(
            `SELECT DISTINCT sn.file_path
             FROM edges e
             JOIN nodes sn ON sn.id = e.src_id
             WHERE e.dst_id IN (${tPh})
               AND e.kind IN ('TESTS_SYMBOL', 'TESTS_FILE')
               AND sn.file_path NOT IN (${srcFilePh})
             LIMIT 24`,
          )
          .all(...allTestTargetIds, ...sourceTargetFiles);
        for (const r of testRows) {
          const f = r.file_path;
          if (!f || isIgnoredArtifactPath(f) || !isTestFilePath(f)) continue;
          const fLang = getFileLanguageFamily(f);
          if (targetLangs.size > 0 && fLang !== 'other' && !targetLangs.has(fLang)) continue;
          if (isSafeRepoRelPath(f, repoPath)) discoveredTestFiles.push(f);
        }
      }
    }

    // Always place the proposal's own existing target test files FIRST so they are never omitted
    const coveringTestFiles = Array.from(new Set([...existingTargetTestFiles, ...discoveredTestFiles]));

    const riskLevel =
      callers >= 25 || affectedFileCount >= 10
        ? 'high'
        : callers >= 8 || affectedFileCount >= 4
          ? 'medium'
          : 'low';
    const callersDisplay = callersCapped ? `${callers}+` : String(callers);
    const filesDisplay = callersCapped ? `${affectedFileCount}+` : String(affectedFileCount);
    const summary =
      callers === 0
        ? '0 external callers (isolated leaf)'
        : `${callersDisplay} caller${callers === 1 && !callersCapped ? '' : 's'} across ${filesDisplay} file${affectedFileCount === 1 && !callersCapped ? '' : 's'} (${riskLevel} blast radius)`;

    const targetedTestCommand = hasNewTargetTestFile
      ? ''
      : buildTargetedTestCommand(repoPath, coveringTestFiles, status.manifest, cleanFiles);
    const value = {
      blastRadius: {
        callers,
        callersCapped,
        affectedFiles: affectedFileCount,
        topAffectedFiles,
        affectedRoutes,
        riskLevel,
        summary,
      },
      coveringTestFiles: coveringTestFiles.slice(0, 8),
      targetedTestCommand,
      symbols,
    };
    blastCache.set(cacheKey, { sig, value });
    return value;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

function hasWorktreeTestEvidence(wt, testFiles, name) {
  if (!wt || !name || name.length < 2 || !testFiles.length) return false;
  const re = new RegExp(`\\b${escapeRegExp(name)}\\b`);
  return testFiles.some((tf) => {
    if (!isSafeRepoRelPath(tf, wt)) return false;
    try {
      const p = path.join(wt, tf), st = fs.statSync(p);
      if (!st.isFile() || st.size <= 0 || st.size > 524288) return false;
      const stripRe = getFileLanguageFamily(tf) === 'python' ? /#.*$/gm : /\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm;
      return re.test(fs.readFileSync(p, 'utf8').replace(stripRe, '$1'));
    } catch { return false; }
  });
}

function inspectChangedSymbolsRisk(db, schema, repoPath, sourceFiles, testFiles, options) {
  const kPh = BLAST_TARGET_KINDS.map(() => '?').join(','), fPh = sourceFiles.map(() => '?').join(',');
  const sql = schema.hasNormalized
    ? `SELECT n.id, n.name, n.kind, n.file_path, n.start_line, n.end_line, n.complexity, s.sid FROM nodes n JOIN symbol_ids s ON s.id = n.id WHERE n.file_path IN (${fPh}) AND n.kind IN (${kPh}) ORDER BY n.complexity DESC`
    : `SELECT id, name, kind, file_path, start_line, end_line, complexity FROM nodes WHERE file_path IN (${fPh}) AND kind IN (${kPh}) ORDER BY complexity DESC`;
  const rows = db.prepare(sql).all(...sourceFiles, ...BLAST_TARGET_KINDS);
  if (!rows.length) return { symbols: [], truncated: false };

  const rangesByFile = options.changedLineRanges instanceof Map ? options.changedLineRanges : null;
  const byFile = new Map();
  for (const r of rows) (byFile.get(r.file_path) || byFile.set(r.file_path, []).get(r.file_path)).push(r);
  const targets = [];
  for (const [fp, syms] of byFile) {
    const rs = rangesByFile?.get(fp);
    targets.push(...(rs?.length ? syms.filter((s) => rs.some(([a, b]) => Number(s.end_line || s.start_line) >= a && Number(s.start_line) <= b)) : syms));
  }
  if (!targets.length) return { symbols: [], truncated: false };

  const dbTests = new Map();
  for (const { file_path: fp } of db.prepare('SELECT DISTINCT file_path FROM nodes').all()) {
    if (fp && !isIgnoredArtifactPath(fp) && isTestFilePath(fp)) (dbTests.get(getFileLanguageFamily(fp)) || dbTests.set(getFileLanguageFamily(fp), []).get(getFileLanguageFamily(fp))).push(fp);
  }
  const km = schema.hasNormalized ? loadEdgeKindMap(db) : null;
  const cKinds = km ? BLAST_EDGE_KINDS.map((k) => km.get(k)).filter((v) => v !== undefined) : [];
  const tKinds = km ? ['TESTS_SYMBOL', 'TESTS_FILE'].map((k) => km.get(k)).filter((v) => v !== undefined) : [];
  const hasTestStmt = schema.hasNormalized ? (tKinds.length ? db.prepare(`SELECT 1 FROM edge_rows WHERE dst_sid = ? AND kid IN (${tKinds.map(() => '?').join(',')}) LIMIT 1`) : null) : db.prepare("SELECT 1 FROM edges WHERE dst_id = ? AND kind IN ('TESTS_SYMBOL', 'TESTS_FILE') LIMIT 1");
  const callerStmt = schema.hasNormalized ? (cKinds.length ? db.prepare(`SELECT DISTINCT e.src_sid AS cid, sn.file_path FROM edge_rows e JOIN symbol_ids ss ON ss.sid = e.src_sid JOIN nodes sn ON sn.id = ss.id WHERE e.dst_sid = ? AND e.kid IN (${cKinds.map(() => '?').join(',')}) LIMIT 250`) : null) : db.prepare("SELECT DISTINCT e.src_id AS cid, sn.file_path FROM edges e JOIN nodes sn ON sn.id = e.src_id WHERE e.dst_id = ? AND e.kind IN ('CALLS', 'REFERENCES', 'CALLS_ROUTE') LIMIT 250");
  const fc = new Map(), dc = new Map();
  const symbols = targets.slice(0, 200).map((sym) => {
    const key = schema.hasNormalized ? sym.sid : sym.id, cLang = getFileLanguageFamily(sym.file_path);
    const cRows = callerStmt ? (schema.hasNormalized ? callerStmt.all(key, ...cKinds) : callerStmt.all(key)) : [];
    let calledByTest = false;
    const prodCallers = new Set();
    for (const r of cRows) {
      if (!r.file_path || isIgnoredArtifactPath(r.file_path) || (sym.kind !== 'RouteEndpoint' && cLang !== 'other' && getFileLanguageFamily(r.file_path) !== cLang)) continue;
      if (isTestFilePath(r.file_path)) calledByTest = true;
      else if (r.file_path !== sym.file_path) prodCallers.add(r.cid);
    }
    const edgeTested = Boolean(hasTestStmt && (schema.hasNormalized ? hasTestStmt.get(key, ...tKinds) : hasTestStmt.get(key)));
    const isTested = edgeTested || calledByTest || hasFileLevelTestEvidence(repoPath, sym.file_path, sym.name, dbTests, fc, dc) || hasWorktreeTestEvidence(options.worktreePath, testFiles, sym.name);
    const fanIn = prodCallers.size, complexity = Math.max(1, Number(sym.complexity || 1));
    return { name: sym.name, kind: sym.kind, filePath: sym.file_path, startLine: Number(sym.start_line || 1), endLine: Number(sym.end_line || sym.start_line || 1), fanIn, complexity, isTested, riskScore: fanIn * complexity };
  });
  return { symbols, truncated: targets.length > 200 };
}

/** Evaluates structural blast radius, untested hubs, and risk-weighted diff budget via `.ast-graph/ast.db`. */
export function evaluateBuildStructuralRisk(repoPath, changedFiles = [], options = {}) {
  if (!getAstGraphStatus(repoPath, options).available) return null;
  const cleanFiles = Array.from(new Set((Array.isArray(changedFiles) ? changedFiles : []).map((r) => String(r || '').trim().replace(/^\.\//, '')).filter((c) => c && !isIgnoredArtifactPath(c) && isSafeRepoRelPath(c))));
  if (!cleanFiles.length) return null;

  const baseMaxDiffLines = Math.max(1, Math.round(Number(options.baseMaxDiffLines ?? options.maxDiffLines ?? 250) || 250));
  const testFiles = cleanFiles.filter((f) => isTestFilePath(f));
  const sourceFiles = cleanFiles.filter((f) => !isTestFilePath(f));
  const fileTruncated = sourceFiles.length > 150;
  let truncated = fileTruncated, symTruncated = false;
  const evalFiles = sourceFiles.slice(0, 150);
  const blast = evalFiles.length ? queryAstBlastAndTests(repoPath, [...evalFiles, ...testFiles], { noCache: options.noCache, callerLimit: options.callerLimit, maxTargetFiles: 180 }) : null;

  let symbols = [];
  const db = evalFiles.length ? openAstDbReadOnly(repoPath, options) : null;
  if (db) {
    try {
      const schema = inspectDbSchema(db);
      if (schema.hasNormalized || schema.hasLegacy) {
        const res = inspectChangedSymbolsRisk(db, schema, repoPath, evalFiles, testFiles, options);
        symbols = res.symbols; if (res.truncated) { truncated = true; symTruncated = true; }
      }
    } catch { symbols = []; } finally { try { db.close(); } catch { /* ignore */ } }
  }

  const untestedHubs = symbols.filter((s) => !s.isTested && s.fanIn >= 2 && (s.riskScore >= 16 || s.fanIn >= 8)).sort((a, b) => b.riskScore - a.riskScore);
  const callers = blast?.blastRadius?.callers ?? 0, affectedFiles = blast?.blastRadius?.affectedFiles ?? 0;
  const riskLevel = blast?.blastRadius?.riskLevel ?? 'low';
  const hasAnyTests = symbols.length > 0 ? symbols.every((s) => s.isTested) : ((blast?.coveringTestFiles?.length ?? 0) > 0 || testFiles.length > 0);
  const hasCodeSource = evalFiles.some((f) => getFileLanguageFamily(f) !== 'other');
  const blocked = truncated || untestedHubs.length > 0 || (riskLevel === 'high' && !hasAnyTests);
  const reason = truncated ? `AST blast-radius gate failed closed (${symTruncated ? '>200 symbols' : `${sourceFiles.length} changed files`} exceeds cap)`
    : untestedHubs.length ? `AST blast-radius gate blocked risky mutation to untested hub ${untestedHubs[0].name} (fanIn=${untestedHubs[0].fanIn}, complexity=${untestedHubs[0].complexity}, risk=${untestedHubs[0].riskScore})`
    : blocked ? `AST blast-radius gate blocked high-risk untested change (${blast?.blastRadius?.summary || `${callers} callers`})`
    : blast?.blastRadius?.summary || '0 external callers (isolated leaf)';
  const multiplier = blocked ? 0.5 : (callers === 0 && affectedFiles === 0) ? (hasCodeSource ? 2.0 : 1.0) : riskLevel === 'low' ? (hasAnyTests ? 1.5 : 1.0) : riskLevel === 'medium' ? (hasAnyTests ? 1.0 : 0.6) : 0.5;
  const effectiveMaxDiffLines = Math.max(baseMaxDiffLines < 10 ? 1 : 10, Math.round(baseMaxDiffLines * multiplier));
  const riskScore = callers * 3 + affectedFiles * 4 + (untestedHubs.length ? Math.max(30, untestedHubs[0].riskScore) : 0) + (!hasAnyTests && callers > 0 ? 15 : 0);
  return { available: true, blocked, riskLevel, riskScore, multiplier, baseMaxDiffLines, effectiveMaxDiffLines, callers, affectedFiles, hasAnyTests, untestedHubs: untestedHubs.slice(0, 5), reason };
}

function matchIntentOverlayFeatures(repoPath, targetFiles = [], targetSymbolNames = new Set()) {
  const overlayPath = path.join(repoPath, '.intent-graph', 'overlay.json');
  const overlay = readJsonSafe(overlayPath);
  if (!overlay || typeof overlay !== 'object') return [];
  const features = Array.isArray(overlay.features)
    ? overlay.features
    : Array.isArray(overlay.cards)
      ? overlay.cards
      : [];
  const fileSet = new Set(targetFiles.map((f) => String(f || '').trim().replace(/^\.\//, '')));
  const matched = [];
  const seen = new Set();

  for (const feat of features.slice(0, 60)) {
    if (!feat || typeof feat !== 'object') continue;
    const featName = String(feat.name || feat.title || feat.id || '').trim().slice(0, 80);
    if (!featName || seen.has(featName)) continue;

    const entries = [
      ...(Array.isArray(feat.rules) ? feat.rules : []),
      ...(Array.isArray(feat.behaviors) ? feat.behaviors : []),
    ];
    let hit = false;
    const featFiles = Array.isArray(feat.files) ? feat.files : [];
    for (const f of featFiles) {
      if (typeof f === 'string' && fileSet.has(f.trim().replace(/^\.\//, ''))) {
        hit = true;
        break;
      }
    }
    if (!hit) {
      for (const entry of entries.slice(0, 30)) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.status && entry.status !== 'active') continue;
        const linkedFiles = Array.isArray(entry.files)
          ? entry.files
          : entry.filePath
            ? [entry.filePath]
            : [];
        if (linkedFiles.some((f) => typeof f === 'string' && fileSet.has(f.trim().replace(/^\.\//, '')))) {
          hit = true;
          break;
        }
        const linkedSymbols = Array.isArray(entry.symbols)
          ? entry.symbols
          : entry.symbol
            ? [entry.symbol]
            : [];
        for (const sym of linkedSymbols) {
          const raw = typeof sym === 'string' ? sym.trim() : String(sym?.name || '').trim();
          if (!raw) continue;
          const hashIdx = raw.indexOf('#');
          if (hashIdx > 0) {
            const symFile = raw.slice(0, hashIdx).replace(/^\.\//, '');
            const symName = raw.slice(hashIdx + 1);
            if (fileSet.has(symFile) || (symName && targetSymbolNames.has(symName))) {
              hit = true;
              break;
            }
          } else if (targetSymbolNames.has(raw)) {
            hit = true;
            break;
          }
        }
        if (hit) break;
      }
    }
    if (hit) {
      seen.add(featName);
      matched.push(featName);
      if (matched.length >= 6) break;
    }
  }
  return matched;
}

/**
 * Computes a live, read-only AST footprint for a set of repo-relative files currently
 * touched by a human chat, swarm worker, speculative build, or fleet job.
 *
 * Returns upstream callers, downstream callees, affected routes, and matching
 * `.intent-graph/overlay.json` features so the Swarm Monitor can detect both
 * direct file overlaps and semantic caller/callee collisions before git sees a conflict.
 */
export function queryAstFootprint(repoPath, targetFiles = [], options = {}) {
  const status = getAstGraphStatus(repoPath, options);
  if (!status.available) return null;

  const maxTargetFiles = Math.max(4, Math.min(48, Number(options.maxTargetFiles ?? 24)));
  const cleanFiles = [];
  const seenFiles = new Set();
  for (const raw of Array.isArray(targetFiles) ? targetFiles : []) {
    const clean = String(raw || '').trim().replace(/^\.\//, '');
    if (!clean || seenFiles.has(clean)) continue;
    if (isIgnoredArtifactPath(clean)) continue;
    if (!isSafeRepoRelPath(clean)) continue;
    seenFiles.add(clean);
    cleanFiles.push(clean);
    if (cleanFiles.length >= maxTargetFiles) break;
  }
  if (cleanFiles.length === 0) return null;

  const sourceTargetFiles = cleanFiles.filter((f) => !isTestFilePath(f));
  const cacheKey = `${repoPath}|${cleanFiles.slice().sort().join(',')}`;
  const sig = `${status.astDbMtimeMs}:${status.overlayMtimeMs}`;
  const cached = footprintCache.get(cacheKey);
  if (!options.noCache && cached && cached.sig === sig) {
    return cached.value;
  }

  const db = openAstDbReadOnly(repoPath, options);
  if (!db) return null;

  try {
    const schema = inspectDbSchema(db);
    if (!schema.hasNormalized && !schema.hasLegacy) return null;

    const kindPh = BLAST_TARGET_KINDS.map(() => '?').join(',');
    let targetNodes = [];
    if (sourceTargetFiles.length > 0) {
      const srcFilePh = sourceTargetFiles.map(() => '?').join(',');
      targetNodes = db
        .prepare(
          `SELECT id, name, kind, file_path, start_line, end_line
           FROM nodes
           WHERE file_path IN (${srcFilePh})
             AND kind IN (${kindPh})`,
        )
        .all(...sourceTargetFiles, ...BLAST_TARGET_KINDS);
    }

    const directSymbols = targetNodes.slice(0, 24).map((n) => ({
      name: n.name,
      kind: n.kind,
      filePath: n.file_path,
      startLine: Number(n.start_line || 1),
    }));
    const targetSymbolNames = new Set(targetNodes.map((n) => n.name).filter(Boolean));

    const edgeLimit = Math.max(32, Math.min(1000, Number(options.edgeLimit ?? 400)));
    const upstreamFileSet = new Set();
    const downstreamFileSet = new Set();
    const routeSet = new Set();
    let callers = 0;

    if (sourceTargetFiles.length > 0 && schema.hasNormalized) {
      const srcFilePh = sourceTargetFiles.map(() => '?').join(',');
      const kindMap = loadEdgeKindMap(db);
      const blastKinds = BLAST_EDGE_KINDS.map((k) => kindMap.get(k)).filter((v) => v !== undefined);
      const sidRows = db
        .prepare(
          `SELECT s.sid, n.file_path, n.kind
           FROM nodes n
           JOIN symbol_ids s ON s.id = n.id
           WHERE n.file_path IN (${srcFilePh})
             AND n.kind IN (${kindPh})`,
        )
        .all(...sourceTargetFiles, ...BLAST_TARGET_KINDS);

      const targetSidMeta = new Map();
      for (const r of sidRows) {
        targetSidMeta.set(r.sid, {
          filePath: r.file_path,
          kind: r.kind,
          langFamily: getFileLanguageFamily(r.file_path),
        });
      }
      const targetSids = Array.from(targetSidMeta.keys());
      if (targetSids.length > 0 && blastKinds.length > 0) {
        const sidPh = targetSids.map(() => '?').join(',');
        const bkPh = blastKinds.map(() => '?').join(',');

        const callerRows = db
          .prepare(
            `SELECT DISTINCT e.src_sid, e.dst_sid, sn.file_path, sn.kind, sn.name
             FROM edge_rows e
             JOIN symbol_ids ss ON ss.sid = e.src_sid
             JOIN nodes sn ON sn.id = ss.id
             WHERE e.dst_sid IN (${sidPh})
               AND e.kid IN (${bkPh})
               AND sn.file_path NOT IN (${srcFilePh})
             LIMIT ?`,
          )
          .all(...targetSids, ...blastKinds, ...sourceTargetFiles, edgeLimit);

        const callerSids = new Set();
        for (const r of callerRows) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path) || isTestFilePath(r.file_path)) {
            continue;
          }
          const dstMeta = targetSidMeta.get(r.dst_sid);
          const srcLang = getFileLanguageFamily(r.file_path);
          if (
            dstMeta &&
            dstMeta.kind !== 'RouteEndpoint' &&
            dstMeta.langFamily !== 'other' &&
            srcLang !== dstMeta.langFamily
          ) {
            continue;
          }
          callerSids.add(r.src_sid);
          upstreamFileSet.add(r.file_path);
          if (r.kind === 'RouteEndpoint' && r.name) routeSet.add(r.name);
        }
        callers = callerSids.size;

        const calleeRows = db
          .prepare(
            `SELECT DISTINCT e.src_sid, e.dst_sid, dn.file_path, dn.kind, dn.name
             FROM edge_rows e
             JOIN symbol_ids ds ON ds.sid = e.dst_sid
             JOIN nodes dn ON dn.id = ds.id
             WHERE e.src_sid IN (${sidPh})
               AND e.kid IN (${bkPh})
               AND dn.file_path NOT IN (${srcFilePh})
             LIMIT ?`,
          )
          .all(...targetSids, ...blastKinds, ...sourceTargetFiles, edgeLimit);

        for (const r of calleeRows) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path) || isTestFilePath(r.file_path)) {
            continue;
          }
          const srcMeta = targetSidMeta.get(r.src_sid);
          const dstLang = getFileLanguageFamily(r.file_path);
          if (
            srcMeta &&
            r.kind !== 'RouteEndpoint' &&
            srcMeta.langFamily !== 'other' &&
            dstLang !== srcMeta.langFamily
          ) {
            continue;
          }
          downstreamFileSet.add(r.file_path);
          if (r.kind === 'RouteEndpoint' && r.name) routeSet.add(r.name);
        }
      }
    } else if (sourceTargetFiles.length > 0 && schema.hasLegacy) {
      const srcFilePh = sourceTargetFiles.map(() => '?').join(',');
      const targetIdMeta = new Map();
      for (const n of targetNodes) {
        targetIdMeta.set(n.id, {
          filePath: n.file_path,
          kind: n.kind,
          langFamily: getFileLanguageFamily(n.file_path),
        });
      }
      const targetIds = Array.from(targetIdMeta.keys());
      if (targetIds.length > 0) {
        const idPh = targetIds.map(() => '?').join(',');
        const callerRows = db
          .prepare(
            `SELECT DISTINCT e.src_id, e.dst_id, sn.file_path, sn.kind, sn.name
             FROM edges e
             JOIN nodes sn ON sn.id = e.src_id
             WHERE e.dst_id IN (${idPh})
               AND e.kind IN ('CALLS', 'REFERENCES', 'CALLS_ROUTE')
               AND sn.file_path NOT IN (${srcFilePh})
             LIMIT ?`,
          )
          .all(...targetIds, ...sourceTargetFiles, edgeLimit);

        const callerIds = new Set();
        for (const r of callerRows) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path) || isTestFilePath(r.file_path)) {
            continue;
          }
          const dstMeta = targetIdMeta.get(r.dst_id);
          const srcLang = getFileLanguageFamily(r.file_path);
          if (
            dstMeta &&
            dstMeta.kind !== 'RouteEndpoint' &&
            dstMeta.langFamily !== 'other' &&
            srcLang !== dstMeta.langFamily
          ) {
            continue;
          }
          callerIds.add(r.src_id);
          upstreamFileSet.add(r.file_path);
          if (r.kind === 'RouteEndpoint' && r.name) routeSet.add(r.name);
        }
        callers = callerIds.size;

        const calleeRows = db
          .prepare(
            `SELECT DISTINCT e.src_id, e.dst_id, dn.file_path, dn.kind, dn.name
             FROM edges e
             JOIN nodes dn ON dn.id = e.dst_id
             WHERE e.src_id IN (${idPh})
               AND e.kind IN ('CALLS', 'REFERENCES', 'CALLS_ROUTE')
               AND dn.file_path NOT IN (${srcFilePh})
             LIMIT ?`,
          )
          .all(...targetIds, ...sourceTargetFiles, edgeLimit);

        for (const r of calleeRows) {
          if (!r.file_path || isIgnoredArtifactPath(r.file_path) || isTestFilePath(r.file_path)) {
            continue;
          }
          const srcMeta = targetIdMeta.get(r.src_id);
          const dstLang = getFileLanguageFamily(r.file_path);
          if (
            srcMeta &&
            r.kind !== 'RouteEndpoint' &&
            srcMeta.langFamily !== 'other' &&
            dstLang !== srcMeta.langFamily
          ) {
            continue;
          }
          downstreamFileSet.add(r.file_path);
          if (r.kind === 'RouteEndpoint' && r.name) routeSet.add(r.name);
        }
      }
    }

    const upstreamCallerFiles = Array.from(upstreamFileSet).slice(0, 64);
    const downstreamCalleeFiles = Array.from(downstreamFileSet).slice(0, 64);
    const affectedRoutes = Array.from(routeSet).slice(0, 8);
    const intentFeatures = status.hasIntentOverlay
      ? matchIntentOverlayFeatures(repoPath, cleanFiles, targetSymbolNames)
      : [];

    const riskLevel =
      callers >= 25 || upstreamCallerFiles.length >= 10
        ? 'high'
        : callers >= 8 || upstreamCallerFiles.length >= 4
          ? 'medium'
          : 'low';

    const fileLabel = `${cleanFiles.length} file${cleanFiles.length === 1 ? '' : 's'}`;
    const callerLabel =
      callers > 0 ? `${callers} caller${callers === 1 ? '' : 's'}` : '0 external callers';
    const summary = `${fileLabel} · ${callerLabel}`;

    const value = {
      available: true,
      directFiles: cleanFiles,
      directSymbols,
      upstreamCallerFiles,
      downstreamCalleeFiles,
      affectedRoutes,
      intentFeatures,
      callers,
      riskLevel,
      summary,
    };
    footprintCache.set(cacheKey, { sig, value });
    return value;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}
