import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
import { isIndexableCandidatePath, isWorkspaceFilesystemClean } from '../src/candidate-files.js';
import { executeCliCommand, isSqliteBusyError, withSqliteBusyRetry } from '../src/cli.js';
import { AstGraphDatabase, SQLITE_BUSY_TIMEOUT_MS } from '../src/db.js';
import { AstGraphIndexer } from '../src/indexer.js';
import { clearRepoBoundaryCache, isExcludedSubtree, isPathInExcludedSubtree } from '../src/repo-boundary.js';
import type { CompilerGraphBatch, GraphFileRecord, GraphNodeRecord } from '../src/types.js';

const tempDirs: string[] = [];

function makeTempRepo(name: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ast-graph-${name}-`)));
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content, 'utf8');
}

afterEach(() => {
  clearRepoBoundaryCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Godot GDScript & Shader indexing, bundle/artifact exclusions, and SQLite busy_timeout', () => {
  it('indexes .gd, .gdshader, and .gdshaderinc symbols, indentation/brace endLines, and intra-file call edges', async () => {
    const repo = makeTempRepo('godot');
    write(repo, 'project.godot', '[application]\nconfig/name="Turflight"\n');
    write(
      repo,
      'scripts/flight_controller.gd',
      [
        'class_name FlightController',
        'extends CharacterBody3D',
        '',
        'const HUD_SCENE := preload("res://scenes/hud.tscn")',
        'const MAX_SPEED := 10.0',
        'const PLAIN_LIMIT = 5',
        'const MAX_THRUST: float = 240.0',
        '',
        'signal altitude_changed(meters: float)',
        '',
        'enum FlightMode {',
        '\tCRUISE,',
        '\tLANDING,',
        '}',
        '',
        '@export var wing_span: float = 14.5',
        '@export_range(0.0, 1.0)',
        'var throttle: float = 0.5',
        '@onready var hud: Control = $HUD',
        'var _internal_timer := 0.0',
        '',
        'class TelemetrySample:',
        '\tvar speed: float = 0.0',
        '\tfunc reset() -> void:',
        '\t\tspeed = 0.0',
        '',
        'func _physics_process(delta: float) -> void:',
        '\tvar clamped := clamp_thrust(throttle * MAX_THRUST)',
        '\t_internal_timer += delta + clamped',
        '\taltitude_changed.emit(global_position.y)',
        '',
        'static func clamp_thrust(',
        '\traw_value: float,',
        ') -> float:',
        '\treturn clampf(raw_value, 0.0, MAX_THRUST)',
        '',
      ].join('\n'),
    );

    write(
      repo,
      'shaders/noise.gdshaderinc',
      [
        '#define MAX_NOISE_OCTAVES 6',
        'const float NOISE_SCALE = 0.25;',
        '',
        'float hash21(vec2 p) {',
        '\tp = fract(p * vec2(123.34, 456.21));',
        '\tp += dot(p, p + 45.32);',
        '\treturn fract(p.x * p.y);',
        '}',
        '',
      ].join('\n'),
    );

    write(
      repo,
      'shaders/atmosphere.gdshader',
      [
        'shader_type spatial;',
        '#include "res://shaders/noise.gdshaderinc"',
        '',
        'struct SkySample {',
        '\tvec3 horizon;',
        '\tfloat density;',
        '};',
        '',
        'global uniform vec3 sun_direction;',
        'uniform lowp vec4 horizon_tint : source_color = vec4(0.4, 0.6, 0.9, 1.0);',
        'varying vec3 v_world_pos;',
        'const float RAYLEIGH_COEFF = 0.0025;',
        '',
        'vec3 compute_scatter(vec3 dir, float altitude) {',
        '\tfloat local_const_ignored = altitude * RAYLEIGH_COEFF;',
        '\treturn horizon_tint.rgb * (1.0 + local_const_ignored);',
        '}',
        '',
        'void fragment() {',
        '\tALBEDO = compute_scatter(VIEW, 120.0);',
        '}',
        '',
      ].join('\n'),
    );

    expect(isIndexableCandidatePath('scripts/flight_controller.gd')).toBe(true);
    expect(isIndexableCandidatePath('shaders/atmosphere.gdshader')).toBe(true);
    expect(isIndexableCandidatePath('shaders/noise.gdshaderinc')).toBe(true);

    const dbPath = path.join(repo, '.ast-graph', 'ast.db');
    const db = new AstGraphDatabase(dbPath);
    try {
      const indexer = new AstGraphIndexer(repo, db);
      const sync = indexer.syncWorkspace({ full: true });
      expect(sync.manifest?.frameworks).toContain('Godot');
      expect(sync.manifest?.activeAdapters).toContain('scip-polyglot');

      const gdOutline = db.getFileOutline('scripts/flight_controller.gd', { limit: 40 });
      const gdByName = new Map(gdOutline.symbols.map((s) => [s.name, s]));

      expect(gdByName.get('FlightController')?.kind).toBe('Class');
      expect(gdByName.get('FlightController')?.exported).toBe(true);
      expect(gdByName.get('HUD_SCENE')?.kind).toBe('Variable');
      expect(gdByName.get('MAX_SPEED')?.kind).toBe('Variable');
      expect(gdByName.get('PLAIN_LIMIT')?.kind).toBe('Variable');
      expect(gdByName.get('MAX_THRUST')?.kind).toBe('Variable');
      expect(gdByName.get('altitude_changed')?.kind).toBe('Variable');
      expect(gdByName.get('FlightMode')?.kind).toBe('Enum');
      expect(gdByName.get('FlightMode')?.startLine).toBe(11);
      expect(gdByName.get('FlightMode')?.endLine).toBe(14);
      expect(gdByName.get('wing_span')?.kind).toBe('Variable');
      expect(gdByName.get('wing_span')?.exported).toBe(true);
      expect(gdByName.get('throttle')?.kind).toBe('Variable');
      expect(gdByName.get('throttle')?.exported).toBe(true);
      expect(gdByName.get('hud')?.kind).toBe('Variable');
      expect(gdByName.get('_internal_timer')?.exported).toBe(false);
      // Inner-class `var speed` is indexed as Property (discoverable via --kind Property)
      const propOutline = db.getFileOutline('scripts/flight_controller.gd', { kind: 'Property', limit: 20 });
      expect(propOutline.symbols.map((s) => s.name)).toContain('speed');
      expect(gdByName.get('TelemetrySample')?.kind).toBe('Class');
      expect(gdByName.get('TelemetrySample')?.endLine).toBe(25);
      expect(gdByName.get('reset')?.kind).toBe('Method');
      expect(gdByName.get('_physics_process')?.kind).toBe('Function');
      expect(gdByName.get('_physics_process')?.startLine).toBe(27);
      expect(gdByName.get('_physics_process')?.endLine).toBe(30);
      expect(gdByName.get('clamp_thrust')?.kind).toBe('Function');
      expect(gdByName.get('clamp_thrust')?.startLine).toBe(32);
      expect(gdByName.get('clamp_thrust')?.endLine).toBe(35);
      // Local `var clamped` inside `_physics_process` must NOT pollute top-level outline
      expect(gdByName.has('clamped')).toBe(false);

      // Intra-file CALLS edge from _physics_process -> clamp_thrust
      const clampHood = db.getSymbolNeighborhood('clamp_thrust');
      expect(clampHood.callers.map((c) => c.srcName)).toContain('_physics_process');

      // Shader outline (.gdshader & .gdshaderinc)
      const shaderOutline = db.getFileOutline('shaders/atmosphere.gdshader', { limit: 40 });
      const shByName = new Map(shaderOutline.symbols.map((s) => [s.name, s]));
      expect(shByName.get('SkySample')?.kind).toBe('Class');
      expect(shByName.get('SkySample')?.startLine).toBe(4);
      expect(shByName.get('SkySample')?.endLine).toBe(7);
      expect(shByName.get('sun_direction')?.kind).toBe('Variable');
      expect(shByName.get('horizon_tint')?.kind).toBe('Variable');
      expect(shByName.get('v_world_pos')?.kind).toBe('Variable');
      expect(shByName.get('RAYLEIGH_COEFF')?.kind).toBe('Variable');
      expect(shByName.get('compute_scatter')?.kind).toBe('Function');
      expect(shByName.get('compute_scatter')?.startLine).toBe(14);
      expect(shByName.get('compute_scatter')?.endLine).toBe(17);
      expect(shByName.get('fragment')?.kind).toBe('Function');
      expect(shByName.get('fragment')?.startLine).toBe(19);
      expect(shByName.get('fragment')?.endLine).toBe(21);

      const scatterHood = db.getSymbolNeighborhood('compute_scatter');
      expect(scatterHood.callers.map((c) => c.srcName)).toContain('fragment');

      const incOutline = db.getFileOutline('shaders/noise.gdshaderinc', { limit: 20 });
      expect(incOutline.symbols.map((s) => s.name)).toEqual(['MAX_NOISE_OCTAVES', 'NOISE_SCALE', 'hash21']);
    } finally {
      db.close();
    }

    // Verify CLI fast-path outline works cleanly on .gd
    const cliRes = await executeCliCommand(['outline', 'scripts/flight_controller.gd', '--workspace', repo]);
    expect(cliRes.exitCode).toBe(0);
    expect(cliRes.output).toContain('FlightController');
    expect(cliRes.output).toContain('clamp_thrust');
  });

  it('excludes dist-release, artifacts, .cross-reviews, and packaged .app/.xcarchive/.framework bundles', () => {
    const repo = makeTempRepo('bundles');
    write(repo, 'package.json', JSON.stringify({ name: 'turflight-host' }));
    write(repo, 'src/app.ts', 'export function realSource(): number { return 1; }\n');

    // Packaged bundles, Godot .godot cache, and evidence/artifact directories that must NEVER be indexed
    write(repo, '.godot/imported/cached_script.gd', 'func cached_gd():\n\tpass\n');
    write(repo, 'Turflight.app/Contents/Resources/scripts/leak.gd', 'func bundled_gd():\n\tpass\n');
    write(repo, 'dist-release/Turflight.app/Contents/Resources/app.js', 'export function distReleaseJs() {}\n');
    write(repo, 'dist-release/bundle.ts', 'export function distReleaseTs() {}\n');
    write(repo, 'artifacts/report.html', '<html><body><main id="artifact">Artifact</main></body></html>\n');
    write(repo, 'artifacts/helper.py', 'def artifact_py():\n    return 1\n');
    write(repo, '.cross-reviews/runs/rev-1/evidence/capture.ts', 'export const crossReview = true;\n');
    write(repo, 'ios/Build.xcarchive/Products/main.swift', 'struct ArchivedSwift {}\n');
    write(repo, 'macos/Godot.framework/Headers/godot.h', 'void godot_init(void);\n');

    expect(isExcludedSubtree(path.join(repo, '.godot'), repo)).toBe(true);
    expect(isExcludedSubtree(path.join(repo, 'Turflight.app'), repo)).toBe(true);
    expect(isExcludedSubtree(path.join(repo, 'ios', 'Build.xcarchive'), repo)).toBe(true);
    expect(isExcludedSubtree(path.join(repo, 'macos', 'Godot.framework'), repo)).toBe(true);
    expect(isPathInExcludedSubtree(path.join(repo, 'Turflight.app/Contents/Resources/scripts/leak.gd'), repo)).toBe(true);
    expect(isPathInExcludedSubtree(path.join(repo, 'artifacts/helper.py'), repo)).toBe(true);
    expect(isPathInExcludedSubtree(path.join(repo, 'dist-release/bundle.ts'), repo)).toBe(true);
    expect(isPathInExcludedSubtree(path.join(repo, '.cross-reviews/runs/rev-1/evidence/capture.ts'), repo)).toBe(true);

    const db = new AstGraphDatabase(path.join(repo, '.ast-graph', 'ast.db'));
    try {
      const indexer = new AstGraphIndexer(repo, db);
      indexer.syncWorkspace({ full: true });
      const tracked = db.getTrackedFilesMap();
      expect([...tracked.keys()]).toEqual(['src/app.ts']);
      expect(isWorkspaceFilesystemClean(repo, tracked)).toBe(true);

      // Explicit hook target syncs inside excluded subtrees must also be ignored
      indexer.syncWorkspace({
        targetPaths: [
          'Turflight.app/Contents/Resources/scripts/leak.gd',
          'artifacts/helper.py',
          'dist-release/bundle.ts',
          '.cross-reviews/runs/rev-1/evidence/capture.ts',
        ],
        force: true,
      });
      expect([...db.getTrackedFilesMap().keys()]).toEqual(['src/app.ts']);
    } finally {
      db.close();
    }
  });

  it('configures 15s SQLite busy_timeout, avoids redundant write locks on read-only opens, and retries SQLITE_BUSY with jitter', async () => {
    const repo = makeTempRepo('busy-timeout');
    write(repo, 'package.json', JSON.stringify({ name: 'busy-test' }));
    write(repo, 'src/index.ts', 'export function concurrentTarget(): number { return 42; }\n');
    const dbPath = path.join(repo, '.ast-graph', 'ast.db');

    const writerDb = new AstGraphDatabase(dbPath);
    try {
      expect(SQLITE_BUSY_TIMEOUT_MS).toBe(15000);
      const row = writerDb.db.prepare('PRAGMA busy_timeout').get() as { timeout?: number };
      expect(row?.timeout).toBe(15000);

      new AstGraphIndexer(repo, writerDb).syncWorkspace({ full: true });
    } finally {
      writerDb.close();
    }

    // Hold an active BEGIN IMMEDIATE write transaction on a separate raw connection (with tiny timeout on reader test)
    // and verify a new AstGraphDatabase open + CLI query succeeds immediately in WAL mode without hitting `database is locked`!
    const holder = new DatabaseSync(dbPath, { open: true, timeout: 15000 });
    fs.writeFileSync(
      path.join(repo, '.ast-graph', 'sync.lock'),
      JSON.stringify({ pid: 999999, host: 'remote-swarm-host', startedAt: Date.now(), heartbeatAt: Date.now() }),
      'utf8',
    );
    holder.exec('BEGIN IMMEDIATE');
    try {
      const cliOut = await executeCliCommand(['symbol', 'concurrentTarget', '--workspace', repo]);
      expect(cliOut.exitCode).toBe(0);
      expect(cliOut.output).toContain('concurrentTarget');
    } finally {
      holder.exec('ROLLBACK');
      holder.close();
      fs.rmSync(path.join(repo, '.ast-graph', 'sync.lock'), { force: true });
    }

    // Verify bounded jittered retry wrapper recovers cleanly from transient SQLITE_BUSY errors
    let attempts = 0;
    const result = await withSqliteBusyRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          const busyErr = new Error('database is locked (SQLITE_BUSY)');
          (busyErr as Error & { code: string }).code = 'ERR_SQLITE_ERROR';
          throw busyErr;
        }
        return 'recovered';
      },
      { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 25 },
    );
    expect(result).toBe('recovered');
    expect(attempts).toBe(3);
    expect(isSqliteBusyError(new Error('database is locked'))).toBe(true);
    expect(isSqliteBusyError(new Error('WORKSPACE_NOT_FOUND'))).toBe(false);
  });

  it('deletes and re-indexes 5,000 FTS5 nodes via O(1) rowid query plan, preserves alignment across VACUUM, and upgrades concurrently without constraint errors', async () => {
    const repo = makeTempRepo('fts-rowid-perf');
    const dbPath = path.join(repo, '.ast-graph', 'ast.db');
    const db = new AstGraphDatabase(dbPath, repo);
    try {
      // 1. Algorithmic verification via EXPLAIN QUERY PLAN:
      //    FTS5 emits `VIRTUAL TABLE INDEX 0:=` (FTS5_PLAN_ROWID O(1) lookup) for `WHERE rowid = ?`,
      //    as opposed to `VIRTUAL TABLE INDEX 0:` (FTS5_PLAN_SCAN full-table scan) for `WHERE id = ?`.
      const fileDeletePlan = db.db
        .prepare('EXPLAIN QUERY PLAN DELETE FROM nodes_fts WHERE rowid IN (SELECT rowid FROM nodes WHERE file_path = ?)')
        .all('scripts/module_0.gd') as Array<{ detail?: string }>;
      const filePlanText = fileDeletePlan.map((r) => String(r.detail ?? '')).join(' | ');
      expect(filePlanText).toMatch(/idx_nodes_file/);
      expect(filePlanText).toContain('VIRTUAL TABLE INDEX 0:=');
      expect(filePlanText).not.toMatch(/SCAN nodes\b/i);

      const rowDeletePlan = db.db
        .prepare('EXPLAIN QUERY PLAN DELETE FROM nodes_fts WHERE rowid = ?')
        .all(1) as Array<{ detail?: string }>;
      const rowPlanText = rowDeletePlan.map((r) => String(r.detail ?? '')).join(' | ');
      expect(rowPlanText).toContain('VIRTUAL TABLE INDEX 0:=');

      const files: GraphFileRecord[] = [];
      const nodes: GraphNodeRecord[] = [];
      const fileCount = 50;
      const nodesPerFile = 100; // 5,000 nodes total

      for (let f = 0; f < fileCount; f++) {
        const relPath = `scripts/module_${f}.gd`;
        files.push({
          filePath: relPath,
          packageName: 'gdscript',
          language: 'gdscript',
          sha256: `sha-${f}`,
          mtimeMs: 1700000000000,
          sizeBytes: 4096,
          lineCount: 400,
        });
        for (let n = 0; n < nodesPerFile; n++) {
          const symName = `computeAeroForce_${f}_${n}`;
          nodes.push({
            id: `scip-gdscript pkg 0.1.0 ${relPath}/${symName}().`,
            kind: 'Function',
            name: symName,
            qualifiedName: `Module${f}.${symName}`,
            packageName: 'gdscript',
            filePath: relPath,
            language: 'gdscript',
            startLine: n * 4 + 1,
            startCol: 1,
            endLine: n * 4 + 3,
            endCol: 1,
            signature: `func ${symName}(delta: float) -> Vector3`,
            docstring: '',
            exported: true,
            complexity: 1,
            labels: ['Function'],
            properties: {},
          });
        }
      }

      const batch: CompilerGraphBatch = {
        compiler: 'scip-polyglot',
        files,
        nodes,
        edges: [],
        diagnostics: [],
      };

      // Initial 5,000-node cold insert (old O(N^2) scan took >30,000ms)
      const tCold = performance.now();
      db.applyBatch(batch, true);
      const coldMs = performance.now() - tCold;
      expect(coldMs).toBeLessThan(4000);
      expect(db.getCounts().nodes).toBe(5000);

      // Re-index all 5,000 nodes (clearExistingForFiles = true + per-node upsert)
      const tReindex = performance.now();
      db.applyBatch(batch, true);
      const reindexMs = performance.now() - tReindex;
      expect(reindexMs).toBeLessThan(4000);

      // Delete first 20 files to create rowid gaps, run VACUUM via compactIfNeeded({ force: true }),
      // and verify nodes_fts.rowid remains 100% aligned with nodes.rowid after VACUUM
      const remainingSet = new Set(files.slice(20).map((f) => f.filePath));
      expect(db.removeDeletedFiles(remainingSet)).toBe(20);
      expect(db.compactIfNeeded({ force: true })).toBe(true);
      const misalignedAfterVacuum = (
        db.db
          .prepare('SELECT COUNT(*) AS c FROM nodes_fts f LEFT JOIN nodes n ON n.rowid = f.rowid WHERE n.rowid IS NULL')
          .get() as { c: number }
      ).c;
      expect(misalignedAfterVacuum).toBe(0);

      // Verify FTS5 BM25 lexical search works accurately after VACUUM resync
      const hits = db.searchSymbols('aero force 42 77', undefined, 5);
      expect(hits.map((h) => h.name)).toContain('computeAeroForce_42_77');

      // Delete remaining 30 files (3,000 nodes) via removeDeletedFiles
      const tDelete = performance.now();
      const removed = db.removeDeletedFiles(new Set());
      const deleteMs = performance.now() - tDelete;
      expect(removed).toBe(30);
      expect(deleteMs).toBeLessThan(4000);
      expect(db.getCounts().nodes).toBe(0);

      // Re-populate 300 nodes to test concurrent multi-process upgrade from an unmigrated v4 DB
      db.applyBatch(
        {
          compiler: 'scip-polyglot',
          files: files.slice(0, 3),
          nodes: nodes.slice(0, 300),
          edges: [],
          diagnostics: [],
        },
        true,
      );
    } finally {
      db.close();
    }

    // Simulate an unmigrated pre-fix v4 database with offset FTS rowids and missing `fts_rowid_aligned`
    const raw = new DatabaseSync(dbPath, { open: true, timeout: 15000 });
    raw.exec(`
      DELETE FROM meta WHERE key = 'fts_rowid_aligned';
      DELETE FROM nodes_fts;
      INSERT INTO nodes_fts (rowid, id, name, qualified_name, signature, docstring, package_name, file_path)
        SELECT rowid + 50000, id, name, qualified_name, signature, docstring, package_name, file_path
        FROM nodes;
    `);
    raw.close();

    // Spawn 6 concurrent Node processes opening and querying the unmigrated DB simultaneously
    const distDbUrl = new URL('../dist/db.js', import.meta.url).href;
    const workerScript = `
      import { AstGraphDatabase } from ${JSON.stringify(distDbUrl)};
      const db = new AstGraphDatabase(process.env.TEST_DB_PATH, process.env.TEST_REPO_ROOT);
      const hits = db.searchSymbols('computeAero 15', undefined, 5);
      const flag = db.getMeta('fts_rowid_aligned');
      db.close();
      if (flag !== '1' || hits.length === 0) {
        console.error('unexpected worker state:', { flag, hitsLen: hits.length });
        process.exit(2);
      }
    `;
    const here = path.dirname(fileURLToPath(import.meta.url));
    const parallelRuns = await Promise.all(
      Array.from({ length: 6 }, () =>
        execFileAsync(process.execPath, ['--no-warnings', '--input-type=module', '-e', workerScript], {
          cwd: here,
          env: { ...process.env, TEST_DB_PATH: dbPath, TEST_REPO_ROOT: repo },
          timeout: 15000,
        }),
      ),
    );
    expect(parallelRuns).toHaveLength(6);

    const verifyDb = new AstGraphDatabase(dbPath, repo);
    try {
      expect(verifyDb.getMeta('fts_rowid_aligned')).toBe('1');
      const orphans = (
        verifyDb.db
          .prepare('SELECT COUNT(*) AS c FROM nodes_fts f LEFT JOIN nodes n ON n.rowid = f.rowid WHERE n.rowid IS NULL')
          .get() as { c: number }
      ).c;
      expect(orphans).toBe(0);
    } finally {
      verifyDb.close();
    }
  });

  it('self-heals mixed-version FTS5 rowid skew when fts_rowid_aligned is already 1 (both on DB open and mid-session applyBatch)', () => {
    const repo = makeTempRepo('fts-mixed-version-skew');
    const dbPath = path.join(repo, '.ast-graph', 'ast.db');

    const makeBatch = (prefix: string, count: number): CompilerGraphBatch => ({
      compiler: 'scip-polyglot',
      files: [
        {
          filePath: `scripts/${prefix}.gd`,
          packageName: 'gdscript',
          language: 'gdscript',
          sha256: `sha-${prefix}`,
          mtimeMs: 1700000000000,
          sizeBytes: 1024,
          lineCount: 100,
        },
      ],
      nodes: Array.from({ length: count }, (_, idx) => ({
        id: `scip-gdscript pkg 0.1.0 scripts/${prefix}.gd/${prefix}Fn_${idx}().`,
        kind: 'Function',
        name: `${prefix}Fn_${idx}`,
        qualifiedName: `${prefix}.${prefix}Fn_${idx}`,
        packageName: 'gdscript',
        filePath: `scripts/${prefix}.gd`,
        language: 'gdscript',
        startLine: idx * 3 + 1,
        startCol: 1,
        endLine: idx * 3 + 2,
        endCol: 1,
        signature: `func ${prefix}Fn_${idx}()`,
        docstring: '',
        exported: true,
        complexity: 1,
        labels: ['Function'],
        properties: {},
      })),
      edges: [],
      diagnostics: [],
    });

    // 1. Seed a clean aligned DB (`fts_rowid_aligned = '1'`, max nodes.rowid = 20)
    const initDb = new AstGraphDatabase(dbPath, repo);
    initDb.applyBatch(makeBatch('alpha', 20), true);
    expect(initDb.getMeta('fts_rowid_aligned')).toBe('1');
    initDb.close();

    // 2. Simulate an old-version MCP/hook writer modifying the DB WITHOUT clearing `fts_rowid_aligned = '1'`:
    //    inject orphan high-rowid FTS entries (including rowid 21..35 right where the next `nodes` inserts will land!)
    //    plus misaligned boundary rows.
    const staleWriter = new DatabaseSync(dbPath, { open: true, timeout: 15000 });
    for (let r = 21; r <= 40; r++) {
      staleWriter
        .prepare(
          'INSERT INTO nodes_fts (rowid, id, name, qualified_name, signature, docstring, package_name, file_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(r, `orphan-${r}`, `orphanSym_${r}`, `Orphan.${r}`, 'func orphan()', '', 'gdscript', 'scripts/orphan.gd');
    }
    staleWriter.close();

    // 3. Reopen with AstGraphDatabase -> ensureFtsRowidAligned() must detect drift despite fts_rowid_aligned='1' and heal!
    const reopened = new AstGraphDatabase(dbPath, repo);
    try {
      const orphansOnOpen = (
        reopened.db
          .prepare('SELECT COUNT(*) AS c FROM nodes_fts f LEFT JOIN nodes n ON n.rowid = f.rowid WHERE n.rowid IS NULL')
          .get() as { c: number }
      ).c;
      expect(orphansOnOpen).toBe(0);

      // 4. Simulate mid-session skew while `reopened` is ALREADY open: another process injects colliding rowids 21..45
      //    into `nodes_fts` right before `reopened.applyBatch(...)` allocates new `nodes` rowids 21..35!
      const liveStaleWriter = new DatabaseSync(dbPath, { open: true, timeout: 15000 });
      for (let r = 21; r <= 45; r++) {
        liveStaleWriter
          .prepare(
            'INSERT INTO nodes_fts (rowid, id, name, qualified_name, signature, docstring, package_name, file_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(r, `mid-orphan-${r}`, `midOrphan_${r}`, `Mid.${r}`, 'func mid()', '', 'gdscript', 'scripts/mid.gd');
      }
      liveStaleWriter.close();

      // applyBatch must succeed with 0 `constraint failed` errors and leave clean search results
      expect(() => reopened.applyBatch(makeBatch('beta', 15), true)).not.toThrow();
      const hits = reopened.searchSymbols('betaFn 12', undefined, 5);
      expect(hits.map((h) => h.name)).toContain('betaFn_12');
    } finally {
      reopened.close();
    }

    // Next open cleans any remaining high-rowid orphans (>35) to 0
    const finalCheck = new AstGraphDatabase(dbPath, repo);
    try {
      const remainingOrphans = (
        finalCheck.db
          .prepare('SELECT COUNT(*) AS c FROM nodes_fts f LEFT JOIN nodes n ON n.rowid = f.rowid WHERE n.rowid IS NULL')
          .get() as { c: number }
      ).c;
      const missingFts = (
        finalCheck.db
          .prepare('SELECT COUNT(*) AS c FROM nodes n LEFT JOIN nodes_fts f ON f.rowid = n.rowid WHERE f.rowid IS NULL')
          .get() as { c: number }
      ).c;
      expect(remainingOrphans).toBe(0);
      expect(missingFts).toBe(0);
    } finally {
      finalCheck.close();
    }
  });
});
