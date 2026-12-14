import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { isIndexableCandidatePath, isWorkspaceFilesystemClean } from '../src/candidate-files.js';
import { executeCliCommand, isSqliteBusyError, withSqliteBusyRetry } from '../src/cli.js';
import { AstGraphDatabase, SQLITE_BUSY_TIMEOUT_MS } from '../src/db.js';
import { AstGraphIndexer } from '../src/indexer.js';
import { clearRepoBoundaryCache, isExcludedSubtree, isPathInExcludedSubtree } from '../src/repo-boundary.js';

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
      expect(gdByName.get('MAX_THRUST')?.kind).toBe('Variable');
      expect(gdByName.get('altitude_changed')?.kind).toBe('Variable');
      expect(gdByName.get('FlightMode')?.kind).toBe('Enum');
      expect(gdByName.get('FlightMode')?.startLine).toBe(9);
      expect(gdByName.get('FlightMode')?.endLine).toBe(12);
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
      expect(gdByName.get('TelemetrySample')?.endLine).toBe(23);
      expect(gdByName.get('reset')?.kind).toBe('Method');
      expect(gdByName.get('_physics_process')?.kind).toBe('Function');
      expect(gdByName.get('_physics_process')?.startLine).toBe(25);
      expect(gdByName.get('_physics_process')?.endLine).toBe(28);
      expect(gdByName.get('clamp_thrust')?.kind).toBe('Function');
      expect(gdByName.get('clamp_thrust')?.startLine).toBe(30);
      expect(gdByName.get('clamp_thrust')?.endLine).toBe(33);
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
      expect(shByName.get('RAYLEIGH_COEFF')?.kind).toBe('Variable');
      expect(shByName.get('compute_scatter')?.kind).toBe('Function');
      expect(shByName.get('compute_scatter')?.startLine).toBe(13);
      expect(shByName.get('compute_scatter')?.endLine).toBe(16);
      expect(shByName.get('fragment')?.kind).toBe('Function');
      expect(shByName.get('fragment')?.startLine).toBe(18);
      expect(shByName.get('fragment')?.endLine).toBe(20);

      const scatterHood = db.getSymbolNeighborhood('compute_scatter');
      expect(scatterHood.callers.map((c) => c.srcName)).toContain('fragment');

      const incOutline = db.getFileOutline('shaders/noise.gdshaderinc', { limit: 20 });
      expect(incOutline.symbols.map((s) => s.name)).toEqual(['NOISE_SCALE', 'hash21']);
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

    // Packaged bundles and evidence/artifact directories that must NEVER be indexed
    write(repo, 'Turflight.app/Contents/Resources/scripts/leak.gd', 'func bundled_gd():\n\tpass\n');
    write(repo, 'dist-release/Turflight.app/Contents/Resources/app.js', 'export function distReleaseJs() {}\n');
    write(repo, 'dist-release/bundle.ts', 'export function distReleaseTs() {}\n');
    write(repo, 'artifacts/report.html', '<html><body><main id="artifact">Artifact</main></body></html>\n');
    write(repo, 'artifacts/helper.py', 'def artifact_py():\n    return 1\n');
    write(repo, '.cross-reviews/runs/rev-1/evidence/capture.ts', 'export const crossReview = true;\n');
    write(repo, 'ios/Build.xcarchive/Products/main.swift', 'struct ArchivedSwift {}\n');
    write(repo, 'macos/Godot.framework/Headers/godot.h', 'void godot_init(void);\n');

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
});
