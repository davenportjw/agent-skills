#!/usr/bin/env node
/**
 * cross-review.mjs — Durable Product-First + Adversarial Cross-Family Verifier Runner
 *
 * Enforces opposite-family Context-Zero verification (Gemini <-> Claude Opus) with:
 *   1. Pass 1 ("Use the Product" live walkthrough + evidence capture) before Pass 2 (Technical/Adversarial)
 *   2. Per-repo hidden storage (<repo>/.cross-reviews/runs/<review_id>/) auto-excluded via .git/info/exclude
 *   3. Global cross-repo lineage ledger (~/.gemini/cross-reviews/ledger.jsonl) linking author & verifier CIDs
 *   4. Multi-round rework chaining (--parent <review_id>) & automated Proof-of-Use + repo-cleanliness checks
 *   5. Headless-safe agy invocation (no --sandbox EPERM, auto opposite model discovery, Thinking Arcade suppressed)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_GLOBAL_DIR = path.join(os.homedir(), '.gemini', 'cross-reviews');
const DEFAULT_GLOBAL_LEDGER = path.join(DEFAULT_GLOBAL_DIR, 'ledger.jsonl');

export const TIER_DEFAULTS = {
  quick: { effort: 'low', timeout: '150s', requireProductUse: false },
  ui: { effort: 'high', timeout: '480s', requireProductUse: true },
  api: { effort: 'high', timeout: '480s', requireProductUse: true },
  cli: { effort: 'high', timeout: '480s', requireProductUse: true },
  lib: { effort: 'medium', timeout: '240s', requireProductUse: false },
  recheck: { effort: 'medium', timeout: '360s', requireProductUse: true },
  blind: { effort: 'high', timeout: '360s', requireProductUse: true },
};

export const CRITIC_DEFAULTS = { effort: 'high', timeout: '300s' };
export const DEFAULT_KEEP_MEDIA_ROUNDS = 3;
export const DEFAULT_DELTA_FLOOR = 0.4;
export const MIN_READY_FOR_OPUS_SCORE = 9.0;
const EVIDENCE_MAX_PRESERVE_BYTES = 2 * 1024 * 1024;
const RAW_FRAME_DIR_MIN_FILES = 12;
const MEDIA_EXT_RE =
  /\.(?:mp4|mov|webm|mkv|avi|m4v|gif|png|jpe?g|webp|bmp|tiff?|exr|hdr|wav|flac|aiff?|mp3|ogg|m4a)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|m4v)$/i;
const RAW_FRAME_FILE_RE =
  /^(?:keyframe|frame|img|shot|capture|render|seq)?[_-]?\d{3,6}\.(?:png|jpe?g|bmp|webp|tga|tiff?)$/i;
const HEAVY_EVIDENCE_DIR_RE =
  /^(?:capture\d*|captures|frames\d*|raw(?:_frames)?|synth\d*|shots(?:_.*)?|clips|tiers|bay_crops|empty_captures|fresh_clone(?:_.*)?|\.godot|node_modules|target)$/i;
const RAW_FRAME_ALLOWED_SIDECAR_RE = /^(?:audio_events\.json|playthrough_audit\.json|frame_times\.json|\.DS_Store)$/i;
const PROTECTED_BRANCH_RE = /^(?:main|master|develop|release\/.+)$/i;

export const QUICK_TIER_MAX_FILES = 3;
export const QUICK_TIER_MAX_LINES = 80;
export const MEDIUM_TIER_MAX_FILES = 10;
export const MEDIUM_TIER_MAX_LINES = 400;
const INLINE_DIFF_MAX_CHARS = 12_000;
export const UNTRACKED_LINE_COUNT_MAX_BYTES = 512 * 1024;
export const MAX_UNTRACKED_DIFF_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8000;

export const GENERATED_DIFF_EXCLUDES = [
  ':(exclude,glob)dist/**',
  ':(exclude,glob)**/dist/**',
  ':(exclude,glob)build/**',
  ':(exclude,glob)out/**',
  ':(exclude,glob)packages/*/build/**',
  ':(exclude,glob)packages/*/out/**',
  ':(exclude,glob)apps/*/build/**',
  ':(exclude,glob)apps/*/out/**',
  ':(exclude,glob)plugins/*/build/**',
  ':(exclude,glob)plugins/*/out/**',
  ':(exclude,glob)services/*/build/**',
  ':(exclude,glob)services/*/out/**',
  ':(exclude,glob)web/*/build/**',
  ':(exclude,glob)web/*/out/**',
  ':(exclude,glob)frontend/*/build/**',
  ':(exclude,glob)frontend/*/out/**',
  ':(exclude,glob)node_modules/**',
  ':(exclude,glob)**/node_modules/**',
  ':(exclude,glob).next/**',
  ':(exclude,glob)**/.next/**',
  ':(exclude,glob).nuxt/**',
  ':(exclude,glob)**/.nuxt/**',
  ':(exclude,glob).svelte-kit/**',
  ':(exclude,glob)**/.svelte-kit/**',
  ':(exclude,glob)storybook-static/**',
  ':(exclude,glob)**/storybook-static/**',
  ':(exclude,glob)coverage/**',
  ':(exclude,glob)**/coverage/**',
  ':(exclude,glob)**/*.map',
  ':(exclude,glob)**/*.min.js',
  ':(exclude,glob)**/*.min.mjs',
  ':(exclude,glob)**/*.min.cjs',
  ':(exclude,glob)**/*.min.css',
  ':(exclude,glob)**/*.bundle.js',
  ':(exclude,glob)**/*.bundle.css',
  ':(exclude,glob)**/*.chunk.js',
  ':(exclude,glob)**/*.chunk.css',
  ':(exclude,glob)static/assets/**/*.js',
  ':(exclude,glob)static/assets/**/*.mjs',
  ':(exclude,glob)static/assets/**/*.cjs',
  ':(exclude,glob)static/assets/**/*.css',
  ':(exclude,glob)**/static/assets/**/*.js',
  ':(exclude,glob)**/static/assets/**/*.mjs',
  ':(exclude,glob)**/static/assets/**/*.cjs',
  ':(exclude,glob)**/static/assets/**/*.css',
  ':(exclude,glob)public/assets/**/*.js',
  ':(exclude,glob)public/assets/**/*.mjs',
  ':(exclude,glob)public/assets/**/*.cjs',
  ':(exclude,glob)public/assets/**/*.css',
  ':(exclude,glob)**/public/assets/**/*.js',
  ':(exclude,glob)**/public/assets/**/*.mjs',
  ':(exclude,glob)**/public/assets/**/*.cjs',
  ':(exclude,glob)**/public/assets/**/*.css',
  ':(exclude,glob)package-lock.json',
  ':(exclude,glob)**/package-lock.json',
  ':(exclude,glob)pnpm-lock.yaml',
  ':(exclude,glob)**/pnpm-lock.yaml',
  ':(exclude,glob)yarn.lock',
  ':(exclude,glob)**/yarn.lock',
  ':(exclude,glob)bun.lock',
  ':(exclude,glob)**/bun.lock',
  ':(exclude,glob)bun.lockb',
  ':(exclude,glob)**/bun.lockb',
  ':(exclude,glob)uv.lock',
  ':(exclude,glob)**/uv.lock',
  ':(exclude,glob)Cargo.lock',
  ':(exclude,glob)**/Cargo.lock',
  ':(exclude,glob)go.sum',
  ':(exclude,glob)**/go.sum',
  ':(exclude,glob)poetry.lock',
  ':(exclude,glob)**/poetry.lock',
  ':(exclude,glob)Gemfile.lock',
  ':(exclude,glob)**/Gemfile.lock',
  ':(exclude,glob)composer.lock',
  ':(exclude,glob)**/composer.lock',
];

const GENERATED_DIR_RE =
  /(?:^|\/)(?:dist|\.next|\.nuxt|\.svelte-kit|storybook-static|coverage|node_modules)\//i;
const ROOT_OR_PKG_BUILD_DIR_RE =
  /^(?:(?:packages|apps|plugins|services|web|frontend)\/[^/]+\/)?(?:build|out)\//i;
const GENERATED_SUFFIX_RE = /(?:\.map|\.(?:min|bundle|chunk)\.(?:[cm]?js|css))$/i;
const GENERATED_STATIC_ASSET_RE = /(?:^|\/)(?:static|public)\/assets\/.*\.(?:[cm]?js|css)$/i;
const LOCKFILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock)$/i;

/** True for compiled outputs, sourcemaps, minified bundles, and lockfiles excluded from diff snapshots & sizing. */
export function isGeneratedDiffPath(relPath = '') {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  return (
    GENERATED_DIR_RE.test(norm) ||
    ROOT_OR_PKG_BUILD_DIR_RE.test(norm) ||
    GENERATED_SUFFIX_RE.test(norm) ||
    GENERATED_STATIC_ASSET_RE.test(norm) ||
    LOCKFILE_RE.test(norm)
  );
}

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|schema|defaults?)$/i;
const SECRET_FILE_BASENAME_RE =
  /^(?:\.env.*|\.npmrc|\.yarnrc\.yml|\.pypirc|\.netrc|\.htpasswd|\.git-credentials|\.dockercfg|kubeconfig|id_(?:rsa|ed25519|ecdsa|dsa)[^/]*|master\.key|.*service[-_]?account.*\.json)$/i;
const SECRET_FILE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars(?:\.json)?|env)$/i;
const SECRET_FILE_PATH_RE = /(?:^|\/)(?:\.docker\/config\.json|\.kube\/config|\.aws\/credentials|\.gcp\/.*credentials.*\.json)$/i;
const SECRET_KEYWORD_RE = /(?:secret|credential)/i;
const SECRET_DIR_RE = /(?:^|\/)(?:secrets?|credentials?)\//i;
const CODE_OR_DOC_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|rb|php|c|h|cc|cpp|hpp|cs|swift|zig|lua|sh|bash|zsh|ps1|sql|graphql|proto|md|rst|adoc|html?|css|scss|less|vue|svelte|astro|templ|tf|hcl|dockerfile)$/i;

/** True for untracked secret/credential files whose raw contents must never be copied into diff.patch or brief.md. */
export function isSecretUntrackedPath(relPath = '') {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  const base = path.posix.basename(norm);
  if (SAFE_ENV_TEMPLATE_RE.test(base)) return false;
  if (SECRET_FILE_BASENAME_RE.test(base) || SECRET_FILE_EXT_RE.test(base) || SECRET_FILE_PATH_RE.test(norm)) {
    return true;
  }
  if (!CODE_OR_DOC_EXT_RE.test(base) && (SECRET_KEYWORD_RE.test(base) || SECRET_DIR_RE.test(norm))) {
    return true;
  }
  return false;
}

const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-[23]:/;
const GCP_SERVICE_ACCOUNT_RE = /"type"\s{0,16}:\s{0,16}"service_account"/;
const GCP_ADC_USER_RE = /"type"\s{0,16}:\s{0,16}"authorized_user"/;
const OAUTH_SECRET_FIELD_RE = /"(?:refresh_token|client_secret)"\s{0,16}:\s{0,16}"[^"\r\n]{8,2048}"/;
const SECRET_TOKEN_PREFIX_RE =
  /(?:^|[^A-Za-z0-9_])(?:(?:sk|rk)[-_](?:live|proj)[-_][A-Za-z0-9_-]{12,}|sk-ant-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}|A[KS]IA[0-9A-Z]{16}(?:$|[^A-Z0-9])|xox[baprs]-[A-Za-z0-9-]{10,})/;

/**
 * True when an untracked UTF-8 file contains a high-confidence private key header,
 * GCP credential payload (e.g. an arbitrarily named service-account JSON), or live token prefix.
 */
export function hasSecretUntrackedContent(text = '') {
  const s = typeof text === 'string' ? text : '';
  if (!s) return false;
  if (PRIVATE_KEY_HEADER_RE.test(s) || GCP_SERVICE_ACCOUNT_RE.test(s) || SECRET_TOKEN_PREFIX_RE.test(s)) {
    return true;
  }
  return GCP_ADC_USER_RE.test(s) && OAUTH_SECRET_FIELD_RE.test(s);
}

export function normalizeFamily(raw = '') {
  const s = String(raw).trim().toLowerCase();
  if (s === 'gemini' || s === 'google' || s.startsWith('gemini-') || s.startsWith('hydrogen-')) return 'gemini';
  if (
    s === 'claude' ||
    s === 'anthropic' ||
    s === 'opus' ||
    s.startsWith('claude-') ||
    s.startsWith('opus-') ||
    s.startsWith('sonnet-') ||
    s.startsWith('haiku-')
  ) {
    return 'claude';
  }
  return '';
}

export function inferFamilyFromModel(modelSlug = '') {
  const s = String(modelSlug).trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (/^(?:claude|opus|sonnet|haiku)(?:-|$)/.test(s)) return 'claude';
  if (/^(?:gemini|hydrogen)(?:-|$)/.test(s)) return 'gemini';
  if (/^(?:gpt|openai|o[134])(?:-|\d|$)/.test(s)) return 'openai';
  return '';
}

export function oppositeFamily(family) {
  const norm = normalizeFamily(family);
  if (norm === 'gemini') return 'claude';
  if (norm === 'claude') return 'gemini';
  return '';
}

/**
 * Parses `agy models` output into an array of model slugs.
 */
export function parseAgyModelsOutput(rawOutput = '') {
  const clean = String(rawOutput).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
  const slugs = [];
  for (const line of clean.split('\n')) {
    const m = line.trim().match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,}).+$/i);
    if (m) slugs.push(m[1]);
  }
  return slugs;
}

function parseVersionTuple(slug = '') {
  const nums = String(slug).match(/\d+/g);
  return nums ? nums.map((n) => Number(n)) : [];
}

function compareVersionDesc(a, b) {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const diff = (vb[i] || 0) - (va[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * True for lightweight/non-frontier models that must never critique a frontier author
 * (helium, hydrogen, flash, lite, sonnet, haiku, mini, nano, orchestrator, or legacy <4 Gemini).
 */
export function isLightweightModel(modelSlug = '') {
  const s = String(modelSlug).trim().toLowerCase();
  if (!s) return false;
  if (
    /(?:^|[-_./\s])(?:helium|hydrogen|flash|lite|sonnet|haiku|mini|nano|orchestrator|coordinator)(?:$|[-_./\s0-9])/i.test(
      s,
    )
  ) {
    return true;
  }
  if (/(?:^|[-_.\s])gemini[-_.\s]?(?:1|2|3)(?:[-_.\s]|$)/i.test(s)) return true;
  return false;
}

/**
 * Validates an explicit `--model` override against expected family and frontier-only rules.
 * Returns an error message string if invalid, or null when valid.
 */
export function validateExplicitModel(modelSlug = '', { authorFamily, targetFamily, sameFamily = false, label = 'review' }) {
  if (/[\s()]/.test(String(modelSlug || ''))) {
    return `Error: --model expects a model slug from \`agy models\` (e.g. "gemini-4-neon-high" or "claude-opus-5-5-high"), not display label "${modelSlug}".`;
  }
  const explicitFam = inferFamilyFromModel(modelSlug);
  if (!explicitFam || explicitFam !== targetFamily) {
    if (sameFamily) {
      return `Error: Same-family mismatch! Author is "${authorFamily}" (${label}), expected a "${targetFamily}" frontier model, got "${modelSlug}" ("${explicitFam || 'unknown'}").`;
    }
    return `Error: Cross-family violation! Author is "${authorFamily}" but requested verifier "${modelSlug}" ("${explicitFam || 'unknown'}") is not "${targetFamily}".`;
  }
  if (isLightweightModel(modelSlug)) {
    return `Error: Lightweight/non-frontier model "${modelSlug}" cannot run ${label} (frontier ${targetFamily} model required).`;
  }
  return null;
}

/**
 * Selects the best live frontier model slug for a target family (`claude` or `gemini`).
 * Never selects flash, lite, helium, sonnet, haiku, or legacy (<4) Gemini models.
 */
export function selectFrontierModelForFamily(
  availableSlugs = [],
  targetFamily = '',
  effort = 'high',
  { allowHydrogen = false } = {},
) {
  const target = normalizeFamily(targetFamily);
  if (!target) return null;

  if (target === 'claude') {
    const opus = availableSlugs.filter((s) => /^(?:claude-)?opus-/i.test(s));
    if (opus.length === 0) return null;
    const preferredOrder =
      effort === 'low'
        ? [/-low$/i, /-medium$/i, /-high$/i, /-max$/i]
        : effort === 'medium'
          ? [/-medium$/i, /-high$/i, /-max$/i, /-low$/i]
          : [/-high$/i, /-max$/i, /-medium$/i, /-low$/i];
    for (const rx of preferredOrder) {
      const hits = opus.filter((s) => rx.test(s)).sort(compareVersionDesc);
      if (hits.length > 0) return hits[0];
    }
    return [...opus].sort(compareVersionDesc)[0];
  }

  if (target === 'gemini') {
    const tierOrder = allowHydrogen ? ['neon', 'carbon', 'argon', 'hydrogen'] : ['neon', 'carbon', 'argon'];
    const tierRe = new RegExp(`^gemini-4-(${tierOrder.join('|')})`, 'i');
    const g4 = availableSlugs.filter((s) => tierRe.test(s));
    if (g4.length === 0) return null;
    const effortOrder =
      effort === 'low'
        ? ['low', 'medium', 'high']
        : effort === 'medium'
          ? ['medium', 'high', 'low']
          : ['high', 'xhigh', 'medium', 'low'];
    for (const eff of effortOrder) {
      for (const tier of tierOrder) {
        const rx = new RegExp(`^gemini-4-${tier}(?:-(\\d+))?-${eff}$`, 'i');
        const hits = g4
          .map((slug) => {
            const m = slug.match(rx);
            return m ? { slug, rev: m[1] ? Number(m[1]) : 1 } : null;
          })
          .filter(Boolean)
          .sort((a, b) => b.rev - a.rev);
        if (hits.length > 0) return hits[0].slug;
      }
    }
    return g4[0];
  }

  return null;
}

/**
 * Selects the best live opposite-family frontier model slug from `agy models`.
 * Never selects flash, lite, helium, hydrogen, sonnet, haiku, or legacy (<4) Gemini models.
 */
export function selectOppositeModel(availableSlugs = [], authorFamily = '', effort = 'high') {
  return selectFrontierModelForFamily(availableSlugs, oppositeFamily(authorFamily), effort, { allowHydrogen: false });
}

/**
 * Selects the best live same-family frontier model slug for Pre-Opus Brutal Critic checks.
 * Strictly frontier (`gemini-4-neon|carbon|argon` or `claude-opus-*`); never helium/hydrogen/flash/sonnet/haiku.
 */
export function selectSameFamilyModel(availableSlugs = [], authorFamily = '', effort = 'high') {
  return selectFrontierModelForFamily(availableSlugs, normalizeFamily(authorFamily), effort, { allowHydrogen: false });
}

const UI_FILE_RE =
  /(?:\.(?:tsx|jsx|vue|svelte|astro|css|scss|less|html|htm|templ)$|(?:^|\/)(?:ui|components|pages|views|frontend)\/)/i;
const SECURITY_FILE_RE =
  /(?:auth|oauth|session|token|jwt|crypto|secret|keychain|keyring|rbac|acl|policy|security|permission|tenant|csrf|cors|middleware|migration|schema|terraform|\.tf$|dockerfile|iam|login|password|credential|(?:^|\/)\.env(?:\.|$)|(?:^|\/)hooks\.json$|(?:^|\/)package\.json$|(?:^|\/)(?:requirements|constraints)[^/]*\.txt$|(?:^|\/)\.github\/workflows\/)/i;
const API_FILE_RE =
  /(?:server|router|routes|handler|controller|endpoint|api|graphql|grpc|\.proto$)/i;
const CLI_FILE_RE =
  /(?:(?:^|\/)bin\/|(?:^|\/)cli\.|hook-handler|mcp|daemon|entrypoint|main\.m?[jt]s$|\.skills\/)/i;
const DOC_OR_TEST_RE =
  /(?:\.(?:md|txt|rst)$|(?:^|\/)(?:test|tests|__tests__|spec|docs)\/|\.(?:test|spec)\.[a-z0-9]+$)/i;
const EXECUTABLE_DOC_OR_DEP_RE =
  /(?:^|\/)(?:(?:requirements|constraints)[^/]*\.txt|SKILL\.md|AGENTS\.md|CLAUDE\.md|GEMINI\.md|rules\/[^/]+\.md)$/i;

function isDocOrTestFile(relPath) {
  return DOC_OR_TEST_RE.test(relPath) && !EXECUTABLE_DOC_OR_DEP_RE.test(relPath);
}

/**
 * Conditionally chooses the review tier based on non-generated diff size and touched surface/risk.
 * Explicit tiers passed via `--tier` bypass this helper; `--tier auto` (default) uses it.
 */
export function selectTierForChange({ diffMetrics, parent = '', launch = '', images = [] } = {}) {
  const m = diffMetrics || {};
  const files = Number(m.files) || 0;
  const lines = Number(m.lines) || 0;
  const excludedGenerated = Number(m.excluded_generated_files) || 0;
  const changedFiles = Array.isArray(m.changed_files) ? m.changed_files : [];
  const codeFiles = changedFiles.filter((f) => !isDocOrTestFile(f));

  const hasExplicitMedia = Array.isArray(images) && images.length > 0;
  const hasUi = hasExplicitMedia || codeFiles.some((f) => UI_FILE_RE.test(f));
  const hasSecurity = codeFiles.some((f) => SECURITY_FILE_RE.test(f));
  const hasApi = codeFiles.some((f) => API_FILE_RE.test(f) && !/hook-handler/i.test(f));
  const hasCli = codeFiles.some((f) => CLI_FILE_RE.test(f));
  const isDocsOrTestsOnly = changedFiles.length > 0 && codeFiles.length === 0;
  const isSmall = files <= QUICK_TIER_MAX_FILES && lines <= QUICK_TIER_MAX_LINES;
  const isMedium = files <= MEDIUM_TIER_MAX_FILES && lines <= MEDIUM_TIER_MAX_LINES;

  if (parent) {
    if (files > 0 && isSmall && !hasUi && !hasSecurity) {
      return { tier: 'quick', reason: 'small_recheck' };
    }
    return { tier: 'recheck', reason: 'parent_recheck' };
  }

  if (files === 0) {
    if (excludedGenerated > 0 && !hasExplicitMedia) return { tier: 'quick', reason: 'generated_only' };
    if (/https?:\/\//i.test(String(launch || '')) || hasExplicitMedia) {
      return { tier: 'ui', reason: 'empty_diff_with_url' };
    }
    return { tier: 'quick', reason: 'empty_diff' };
  }

  if (isDocsOrTestsOnly && !hasExplicitMedia && lines <= MEDIUM_TIER_MAX_LINES) {
    return { tier: 'quick', reason: 'docs_or_tests_only' };
  }

  if (isSmall && !hasUi && !hasSecurity) {
    return { tier: 'quick', reason: 'small_change' };
  }

  if (hasUi) return { tier: 'ui', reason: isMedium ? 'ui_change' : 'large_ui_change' };
  if (hasSecurity) return { tier: hasApi ? 'api' : 'cli', reason: 'security_sensitive_change' };
  if (hasApi) return { tier: 'api', reason: isMedium ? 'api_change' : 'large_api_change' };

  if (isMedium) {
    return { tier: 'lib', reason: 'medium_change' };
  }
  if (hasCli) return { tier: 'cli', reason: 'large_cli_change' };
  return { tier: 'lib', reason: 'large_change' };
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function canonicalizePath(targetPath) {
  const abs = path.resolve(String(targetPath || ''));
  try {
    return fs.realpathSync(abs);
  } catch {
    const trailing = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      trailing.unshift(path.basename(cur));
      cur = parent;
      try {
        const realBase = fs.realpathSync(cur);
        return path.join(realBase, ...trailing);
      } catch {
        // continue walking up to nearest existing ancestor
      }
    }
  }
}

function isPathGitIgnored(repoRoot, relPath = '.cross-reviews') {
  try {
    const res = spawnSync('git', ['-C', repoRoot, 'check-ignore', '-q', relPath], {
      stdio: 'ignore',
      timeout: 5_000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

export function computeWorktreeReviewsKey(toplevelPath) {
  const canon = canonicalizePath(toplevelPath);
  const rawBase = path.basename(canon) || 'worktree';
  const slug =
    rawBase
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'worktree';
  const sha8 = crypto.createHash('sha256').update(canon, 'utf8').digest('hex').slice(0, 8);
  return `${slug}-${sha8}`;
}

function listWorktreeDurableDirs(durableCommonReviews) {
  const wtParent = path.join(durableCommonReviews, 'worktrees');
  if (!fs.existsSync(wtParent)) return [];
  try {
    return fs
      .readdirSync(wtParent, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'))
      .map((d) => d.name)
      .sort()
      .map((name) => path.join(wtParent, name));
  } catch {
    return [];
  }
}

function dedupeExistingOrPrimaryRoots(candidates = [], alwaysIncludeSet = new Set()) {
  const out = [];
  const seen = new Set();
  for (const cand of candidates) {
    if (!cand) continue;
    const abs = path.resolve(cand);
    const exists = fs.existsSync(abs);
    if (!exists && !alwaysIncludeSet.has(abs)) continue;
    const key = exists ? safeRealpath(abs) : canonicalizePath(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

export function ensureGitExclude(repoRoot) {
  try {
    const excludeRel = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!excludeRel) return false;
    const excludePath = path.isAbsolute(excludeRel) ? excludeRel : path.resolve(repoRoot, excludeRel);
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    const additions = [];
    if (!lines.includes('.cross-reviews/')) additions.push('.cross-reviews/');
    if (!lines.includes('.cross-reviews')) additions.push('.cross-reviews');
    if (additions.length > 0) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}${additions.join('\n')}\n`, 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves durable cross-review storage for `repoRoot`.
 * - Linked git worktrees (`--git-common-dir` resolves to a shared `.git` directory outside `toplevel`
 *   with `<gitDir>/commondir` present): stores runs in a per-worktree durable directory
 *   `<gitCommonDir>/cross-reviews/worktrees/<wtKey>` so concurrent worktrees never collide while
 *   `git worktree remove` never destroys `review.md` or `manifest.json`. Creates/refreshes a
 *   convenience symlink `<toplevel>/.cross-reviews -> <gitCommonDir>/cross-reviews/worktrees/<wtKey>`
 *   ONLY when `<toplevel>/.cross-reviews` does not already exist as a real directory AND `.cross-reviews`
 *   is confirmed git-ignored (`ensureGitExclude(toplevel)` or `git check-ignore`), keeping `git status`
 *   100% clean even when `.git/info/exclude` is read-only.
 * - Primary git checkouts, submodules, and non-git directories: keeps `<repoRoot>/.cross-reviews`
 *   unchanged (while also reading `<gitCommonDir>/cross-reviews` and `<gitCommonDir>/cross-reviews/worktrees/*`
 *   on primary checkouts / `--all-worktrees` / `show` / `--parent`).
 */
export function resolveDurableReviewsRoot(repoRoot, { createSymlink = true } = {}) {
  const absRepo = path.resolve(repoRoot);
  const fallbackLocal = path.join(absRepo, '.cross-reviews');

  const runGit = (args, cwd = absRepo) => {
    try {
      return execFileSync('git', ['-C', cwd, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return '';
    }
  };

  const toplevelRaw = runGit(['rev-parse', '--show-toplevel']);
  if (!toplevelRaw) {
    return {
      reviewsRoot: fallbackLocal,
      readRoots: [fallbackLocal],
      allReadRoots: [fallbackLocal],
      localReviewsPath: fallbackLocal,
      gitCommonDir: null,
      worktreeKey: null,
      isLinkedWorktree: false,
      hasLegacyLocalDir: false,
    };
  }

  const toplevel = path.resolve(toplevelRaw);
  const topLocalDir = path.join(toplevel, '.cross-reviews');
  const gitDirRaw = runGit(['rev-parse', '--git-dir'], toplevel);
  const commonDirRaw = runGit(['rev-parse', '--git-common-dir'], toplevel);
  if (!gitDirRaw || !commonDirRaw) {
    return {
      reviewsRoot: topLocalDir,
      readRoots: [topLocalDir],
      allReadRoots: [topLocalDir],
      localReviewsPath: topLocalDir,
      gitCommonDir: null,
      worktreeKey: null,
      isLinkedWorktree: false,
      hasLegacyLocalDir: false,
    };
  }

  const resolvedGitDir = path.resolve(toplevel, gitDirRaw);
  const resolvedCommonDir = path.resolve(toplevel, commonDirRaw);
  const realToplevel = safeRealpath(toplevel);
  const realGitDir = safeRealpath(resolvedGitDir);
  const realCommonDir = safeRealpath(resolvedCommonDir);

  const commonInsideToplevel =
    realCommonDir === realToplevel || realCommonDir.startsWith(`${realToplevel}${path.sep}`);
  const isLinkedWorktree = Boolean(
    !commonInsideToplevel &&
      realGitDir !== realCommonDir &&
      fs.existsSync(path.join(resolvedGitDir, 'commondir')),
  );

  const durableCommonReviews = path.join(resolvedCommonDir, 'cross-reviews');

  if (!isLinkedWorktree) {
    const readRoots = dedupeExistingOrPrimaryRoots(
      [topLocalDir, durableCommonReviews, ...listWorktreeDurableDirs(durableCommonReviews)],
      new Set([topLocalDir]),
    );
    return {
      reviewsRoot: topLocalDir,
      readRoots,
      allReadRoots: readRoots,
      localReviewsPath: topLocalDir,
      gitCommonDir: resolvedCommonDir,
      worktreeKey: null,
      isLinkedWorktree: false,
      hasLegacyLocalDir: false,
    };
  }

  const wtKey = computeWorktreeReviewsKey(realToplevel);
  const durableWorktreeReviews = path.join(durableCommonReviews, 'worktrees', wtKey);

  let localLstat = null;
  try {
    localLstat = fs.lstatSync(topLocalDir);
  } catch {
    localLstat = null;
  }

  const hasLegacyLocalDir = Boolean(
    localLstat && localLstat.isDirectory() && !localLstat.isSymbolicLink(),
  );

  if (createSymlink && !hasLegacyLocalDir) {
    const canIgnoreSymlink = ensureGitExclude(toplevel) || isPathGitIgnored(toplevel, '.cross-reviews');
    if (canIgnoreSymlink) {
      try {
        fs.mkdirSync(durableWorktreeReviews, { recursive: true });
        if (localLstat && localLstat.isSymbolicLink()) {
          const curTarget = fs.readlinkSync(topLocalDir);
          const resolvedTarget = path.resolve(path.dirname(topLocalDir), curTarget);
          if (safeRealpath(resolvedTarget) !== safeRealpath(durableWorktreeReviews)) {
            fs.unlinkSync(topLocalDir);
            fs.symlinkSync(durableWorktreeReviews, topLocalDir, 'dir');
          }
        } else if (!localLstat) {
          fs.symlinkSync(durableWorktreeReviews, topLocalDir, 'dir');
        }
      } catch {
        // Best-effort convenience symlink
      }
    }
  }

  const primaryLocalDir =
    path.basename(realCommonDir) === '.git'
      ? path.join(path.dirname(realCommonDir), '.cross-reviews')
      : '';
  const readRoots = hasLegacyLocalDir ? [durableWorktreeReviews, topLocalDir] : [durableWorktreeReviews];
  const allReadRoots = dedupeExistingOrPrimaryRoots(
    [
      ...readRoots,
      topLocalDir,
      durableCommonReviews,
      ...listWorktreeDurableDirs(durableCommonReviews),
      primaryLocalDir,
    ],
    new Set(readRoots),
  );
  return {
    reviewsRoot: durableWorktreeReviews,
    readRoots,
    allReadRoots,
    localReviewsPath: topLocalDir,
    gitCommonDir: resolvedCommonDir,
    worktreeKey: wtKey,
    isLinkedWorktree: true,
    hasLegacyLocalDir,
  };
}

function hashFileSafe(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) return 'symlink:' + fs.readlinkSync(absPath);
    if (!st.isFile()) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

function formatDiffSide(prefix, relPath) {
  const combined = `${prefix}${relPath}`;
  if (!/[\t\n\r"\\]/.test(relPath)) return combined;
  const escaped = combined
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
  return `"${escaped}"`;
}

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function formatOmittedUntrackedPatch(header, bPath, reason) {
  return `${header}--- /dev/null\n+++ ${bPath}\n# [omitted from diff.patch: ${reason}; inspect directly on disk]\n`;
}

/**
 * Inspects a single non-generated untracked regular file without mutating the git index,
 * returning its line count (matching tier-sizing rules), unified diff patch entry, and stat line.
 * Secret-like, binary, invalid-UTF-8, and oversized files are noted without copying raw payloads.
 */
function buildUntrackedDiffEntry(relPath, absPath, remainingDiffBytes) {
  let st;
  try {
    st = fs.lstatSync(absPath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const mode = (st.mode & 0o111) !== 0 ? '100755' : '100644';
  const aPath = formatDiffSide('a/', relPath);
  const bPath = formatDiffSide('b/', relPath);
  const displayPath = /[\t\n\r]/.test(relPath) ? JSON.stringify(relPath) : relPath;
  const header = `diff --git ${aPath} ${bPath}\nnew file mode ${mode}\n`;
  const perFileCapKb = Math.round(UNTRACKED_LINE_COUNT_MAX_BYTES / 1024);
  const totalCapKb = Math.round(MAX_UNTRACKED_DIFF_BYTES / 1024);
  const isSecret = isSecretUntrackedPath(relPath);

  const makeSecretEntry = (lines, label = `${lines}`, reason = 'possible secret') => ({
    lines,
    patch: formatOmittedUntrackedPatch(header, bPath, reason),
    patchBytes: 0,
    statLine: ` ${displayPath} (new, untracked) | ${label} (omitted: ${reason})`,
  });

  const makeBinaryEntry = (sizeBytes) => ({
    lines: Math.max(1, Math.ceil(sizeBytes / 256)), // non-zero weight for binary files
    patch: `${header}Binary files /dev/null and ${bPath} differ\n`,
    patchBytes: 0,
    statLine: ` ${displayPath} (new, untracked) | Bin 0 -> ${sizeBytes} bytes`,
  });

  const makeEmptyEntry = () =>
    isSecret
      ? makeSecretEntry(0)
      : {
          lines: 0,
          patch: `${header}--- /dev/null\n+++ ${bPath}\n`,
          patchBytes: 0,
          statLine: ` ${displayPath} (new, untracked) | 0`,
        };

  const makeOversizedEntry = (sizeBytes) => {
    const estLines = Math.max(MEDIUM_TIER_MAX_LINES + 1, Math.ceil(sizeBytes / 40));
    if (isSecret) return makeSecretEntry(estLines, `~${estLines}`);
    const sizeKb = Math.ceil(sizeBytes / 1024);
    return {
      lines: estLines,
      patch: formatOmittedUntrackedPatch(header, bPath, `untracked file is ${sizeKb} KB (> ${perFileCapKb} KB per-file cap)`),
      patchBytes: 0,
      statLine: ` ${displayPath} (new, untracked, ${sizeKb} KB) | ~${estLines} (omitted: > ${perFileCapKb} KB)`,
    };
  };

  if (st.size === 0) return makeEmptyEntry();
  // Oversized untracked files must push the tier up rather than rounding down to 0 lines,
  // and stay out of diff.patch so a huge untracked file cannot bloat the review bundle.
  if (st.size > UNTRACKED_LINE_COUNT_MAX_BYTES) return makeOversizedEntry(st.size);

  let buf;
  try {
    buf = fs.readFileSync(absPath);
  } catch {
    return null;
  }
  const actualSize = buf.length;
  if (actualSize === 0) return makeEmptyEntry();
  if (actualSize > UNTRACKED_LINE_COUNT_MAX_BYTES) return makeOversizedEntry(actualSize);

  const probeLen = Math.min(actualSize, BINARY_PROBE_BYTES);
  let hasNul = false;
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) {
      hasNul = true;
      break;
    }
  }
  if (hasNul) {
    const bin = makeBinaryEntry(actualSize);
    return isSecret ? makeSecretEntry(bin.lines, `Bin 0 -> ${actualSize} bytes`) : bin;
  }

  let lines = 1;
  for (let i = 0; i < actualSize; i++) {
    if (buf[i] === 10) lines += 1;
  }
  if (buf[actualSize - 1] === 10) lines -= 1;

  // Never decode or copy secret-like untracked file contents; count lines only for tier sizing.
  if (isSecret) return makeSecretEntry(lines);

  let text;
  try {
    text = UTF8_FATAL_DECODER.decode(buf);
  } catch {
    return makeBinaryEntry(actualSize);
  }
  if (hasSecretUntrackedContent(text)) {
    return makeSecretEntry(lines, `${lines}`, 'possible secret content');
  }

  const sizeKb = Math.ceil(actualSize / 1024);
  if (actualSize + lines > remainingDiffBytes) {
    return {
      lines,
      patch: formatOmittedUntrackedPatch(header, bPath, `untracked file is ${sizeKb} KB (would exceed ${totalCapKb} KB total untracked diff cap)`),
      patchBytes: 0,
      statLine: ` ${displayPath} (new, untracked, ${sizeKb} KB) | ${lines} (omitted: total cap)`,
    };
  }

  const hasTrailingNewline = text.endsWith('\n');
  const body = hasTrailingNewline ? text.slice(0, -1) : text;
  const fileLines = body.split('\n');
  const hunkHeader = fileLines.length === 1 ? '@@ -0,0 +1 @@' : `@@ -0,0 +1,${fileLines.length} @@`;
  const parts = [`${header}--- /dev/null\n+++ ${bPath}\n${hunkHeader}\n`];
  for (const line of fileLines) {
    parts.push(`+${line}\n`);
  }
  if (!hasTrailingNewline) {
    parts.push('\\ No newline at end of file\n');
  }
  const patch = parts.join('');
  const patchBytes = Buffer.byteLength(patch, 'utf8');
  if (patchBytes > remainingDiffBytes) {
    return {
      lines,
      patch: formatOmittedUntrackedPatch(header, bPath, `untracked file is ${sizeKb} KB (would exceed ${totalCapKb} KB total untracked diff cap)`),
      patchBytes: 0,
      statLine: ` ${displayPath} (new, untracked, ${sizeKb} KB) | ${lines} (omitted: total cap)`,
    };
  }

  return {
    lines,
    patch,
    patchBytes,
    statLine: ` ${displayPath} (new, untracked) | ${lines} ${'+'.repeat(Math.min(lines, 20))}`,
  };
}

function parseNumstatZ(raw = '') {
  const entries = [];
  if (!raw) return entries;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    const parts = tok.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    let file = parts.slice(2).join('\t');
    if (file === '') {
      // Rename/copy entry in -z format: "<ins>\t<del>\t\0<old>\0<new>\0"
      const nextNew = tokens[i + 2];
      file = nextNew || tokens[i + 1] || '';
      i += 2;
    }
    if (file) entries.push({ file, insertions: ins, deletions: del });
  }
  return entries;
}

const EMPTY_DIFF_METRICS = {
  files: 0,
  tracked_files: 0,
  untracked_files: 0,
  insertions: 0,
  deletions: 0,
  lines: 0,
  excluded_generated_files: 0,
  excluded_paths: [],
  changed_files: [],
};

export function getGitContext(repoRoot, diffBase = 'HEAD') {
  const runGit = (args) => {
    try {
      return execFileSync('git', ['-C', repoRoot, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch {
      return null;
    }
  };

  const isRepo = runGit(['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
  if (!isRepo) {
    return {
      isRepo: false,
      branch: null,
      head: null,
      statusPorcelain: '',
      fileFingerprints: {},
      diffStat: '',
      diffPatch: '',
      diffMetrics: { ...EMPTY_DIFF_METRICS },
    };
  }

  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  const head = runGit(['rev-parse', '--short', 'HEAD'])?.trim() || null;
  // Use core.quotePath=false + -z -uall so spaces, renames, untracked dirs, and non-ASCII filenames hash cleanly
  const statusPorcelain = runGit(['-c', 'core.quotePath=false', 'status', '--porcelain', '-uall']) || '';
  const statusZ = runGit(['-c', 'core.quotePath=false', 'status', '--porcelain', '-z', '-uall']) || '';
  const fileFingerprints = {};
  const untrackedFiles = [];
  const untrackedExcluded = [];
  const tokens = statusZ.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const statusCode = entry.slice(0, 2);
    const relPath = entry.slice(3);
    // In -z format, rename/copy entries are followed by an extra NUL-terminated original path token
    if (statusCode.includes('R') || statusCode.includes('C')) i += 1;
    const hash = hashFileSafe(path.join(repoRoot, relPath));
    fileFingerprints[relPath] = `${statusCode}:${hash || 'missing'}`;
    if (statusCode === '??' && !String(hash || '').startsWith('symlink:')) {
      if (isGeneratedDiffPath(relPath)) untrackedExcluded.push(relPath);
      else untrackedFiles.push(relPath);
    }
  }

  const numstatRaw = head ? runGit(['-c', 'core.quotePath=false', 'diff', '--numstat', '-z', diffBase]) || '' : '';
  const numstatEntries = parseNumstatZ(numstatRaw);
  const included = numstatEntries.filter((e) => !isGeneratedDiffPath(e.file));
  const excluded = numstatEntries.filter((e) => isGeneratedDiffPath(e.file));

  let diffStat = '';
  let diffPatch = '';
  if (head && included.length > 0) {
    const filterArgs =
      excluded.length === 0
        ? []
        : excluded.length <= 200
          ? ['--', '.', ...excluded.map((e) => `:(exclude,literal)${e.file}`)]
          : ['--', '.', ...GENERATED_DIFF_EXCLUDES];
    diffStat = runGit(['-c', 'core.quotePath=false', 'diff', '--stat', diffBase, ...filterArgs]) || '';
    diffPatch = runGit(['-c', 'core.quotePath=false', 'diff', diffBase, ...filterArgs]) || '';
  }

  const trackedSet = new Set(included.map((e) => e.file));
  let insertions = included.reduce((acc, e) => acc + e.insertions, 0);
  const deletions = included.reduce((acc, e) => acc + e.deletions, 0);
  const extraUntracked = untrackedFiles.filter((f) => !trackedSet.has(f)).sort();
  const presentUntracked = [];
  const untrackedPatches = [];
  const untrackedStatLines = [];
  let untrackedDiffBytes = 0;
  for (const rel of extraUntracked) {
    const entry = buildUntrackedDiffEntry(
      rel,
      path.join(repoRoot, rel),
      Math.max(0, MAX_UNTRACKED_DIFF_BYTES - untrackedDiffBytes),
    );
    if (!entry) continue;
    presentUntracked.push(rel);
    insertions += entry.lines;
    untrackedPatches.push(entry.patch);
    untrackedStatLines.push(entry.statLine);
    untrackedDiffBytes += entry.patchBytes;
  }
  if (untrackedPatches.length > 0) {
    const prefix = diffPatch ? (diffPatch.endsWith('\n') ? diffPatch : `${diffPatch}\n`) : '';
    diffPatch = `${prefix}${untrackedPatches.join('')}`;
  }
  if (untrackedStatLines.length > 0) {
    const untrackedBlock = `Untracked (non-generated):\n${untrackedStatLines.join('\n')}`;
    diffStat = diffStat ? `${diffStat.trimEnd()}\n\n${untrackedBlock}\n` : `${untrackedBlock}\n`;
  }
  const allExcludedPaths = [...new Set([...excluded.map((e) => e.file), ...untrackedExcluded])].sort();
  const diffMetrics = {
    files: included.length + presentUntracked.length,
    tracked_files: included.length,
    untracked_files: presentUntracked.length,
    insertions,
    deletions,
    lines: insertions + deletions,
    excluded_generated_files: allExcludedPaths.length,
    excluded_paths: allExcludedPaths,
    changed_files: [...included.map((e) => e.file), ...presentUntracked].sort(),
  };

  return { isRepo: true, branch, head, statusPorcelain, fileFingerprints, diffStat, diffPatch, diffMetrics };
}

export function detectRepoMutations(gitBefore, gitAfter) {
  const beforeMap = (gitBefore && gitBefore.fileFingerprints) || {};
  const afterMap = (gitAfter && gitAfter.fileFingerprints) || {};
  const allPaths = new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)]);
  const mutated = [];
  for (const rel of allPaths) {
    if (beforeMap[rel] !== afterMap[rel]) {
      mutated.push(rel);
    }
  }
  return mutated.sort();
}

export function resolveAstGraphCli() {
  const candidates = [
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'ast-graph', 'dist', 'cli.js'),
    path.join(os.homedir(), 'GitHub', 'agent-skills', 'plugins', 'ast-graph', 'dist', 'cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function detectRepoInvariants(repoRoot) {
  const found = [];
  for (const name of ['AGENTS.md', 'RATERS.md', 'DESIGN.md']) {
    const p = path.join(repoRoot, name);
    if (fs.existsSync(p)) found.push(p);
  }
  return found;
}

export function detectQualityBar(repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return null;
  for (const rel of ['docs/QUALITY_BAR.md', 'QUALITY_BAR.md']) {
    const p = path.join(repoRoot, rel);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // ignore missing path or broken symlink
    }
  }
  return null;
}

/**
 * Discovers repo quality/design rubrics in priority order (Quality Bar first, then dedicated
 * rubric/rater/design docs) while deduplicating symlinks and ignoring dirs/broken links.
 */
export function detectQualityRubrics(repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return [];
  const groups = [
    ['docs/QUALITY_BAR.md', 'QUALITY_BAR.md'],
    ['docs/RUBRIC.md', 'RUBRIC.md'],
    ['RATERS.md', 'docs/RATERS.md'],
    ['DESIGN.md', 'docs/DESIGN.md'],
    ['docs/UI_DESIGN_SYSTEM.md'],
  ];
  const found = [];
  const seenReal = new Set();
  for (const candidates of groups) {
    for (const rel of candidates) {
      const p = path.join(repoRoot, rel);
      try {
        if (fs.statSync(p).isFile()) {
          const real = safeRealpath(p);
          if (!seenReal.has(real)) {
            seenReal.add(real);
            found.push(p);
          }
          break;
        }
      } catch {
        // ignore missing path or broken symlink
      }
    }
  }
  return found;
}

/**
 * Resolves an explicit `--rubric <path-or-text>` override.
 * Existing files resolve to `{ source: 'explicit_file', path, text: '' }`; path-like strings
 * pointing to missing files fail closed; concise inline criteria resolve to `'explicit_inline'`.
 */
export function resolveExplicitRubric(raw = '', repoRoot = process.cwd()) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const expanded = trimmed.startsWith('~/') ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
  const looksLikePath =
    /^(?:~\/|\.\.?\/|\/)/.test(trimmed) ||
    (!/\s/.test(trimmed) && (trimmed.includes('/') || /\.(?:md|txt|ya?ml|json|rst)$/i.test(trimmed)));

  if (looksLikePath) {
    const candidate = path.isAbsolute(expanded) ? expanded : path.resolve(repoRoot, expanded);
    try {
      if (fs.statSync(candidate).isFile()) {
        return { source: 'explicit_file', path: candidate, text: '' };
      }
    } catch {
      // fall through to missing-file error
    }
    throw new Error(`Rubric file not found: ${trimmed}`);
  }
  return { source: 'explicit_inline', path: null, text: trimmed };
}

/**
 * Extracts a bounded excerpt of a prior critic review for Round 2+ prompts while guaranteeing
 * that `## Quality Rubric & Distance-to-Bar` (or `## Quality Bar Ratings`) is never truncated away.
 */
export function excerptPriorReviewForPrompt(reviewText = '', maxChars = 5000) {
  const text = String(reviewText || '').trim();
  if (!text || text.length <= maxChars) return text;

  const rubricMatch = text.match(
    /(^|\n)(##\s+(?:Quality Rubric(?:\s*&\s*Distance-to-Bar)?|Quality Bar Ratings)[^\n]*\n[\s\S]*?)(?=\n##\s+|$)/i,
  );
  if (!rubricMatch) return text.slice(0, maxChars);

  const rubricSection = rubricMatch[2].trim();
  const rubricStart = (rubricMatch.index || 0) + rubricMatch[1].length;
  const rubricEnd = rubricStart + rubricSection.length;
  if (rubricEnd <= maxChars) return text.slice(0, maxChars);

  const blockingMatch = text.match(
    /(^|\n)(##\s+(?:P0\b[^\n]*|Blocking Findings[^\n]*)\n[\s\S]*?)(?=\n##\s+|$)/i,
  );
  const blockingSection = blockingMatch ? blockingMatch[2].trim() : '';

  const sep = '\n\n...[truncated]...\n\n';
  const rubricCap = Math.min(rubricSection.length, Math.max(800, Math.floor(maxChars * 0.45)));
  const keptRubric = rubricSection.slice(0, rubricCap);
  const remainingAfterRubric = maxChars - keptRubric.length - sep.length;
  if (remainingAfterRubric <= 200) return keptRubric.slice(0, maxChars);

  const keptBlocking =
    blockingSection && remainingAfterRubric > 600
      ? blockingSection.slice(0, Math.floor(remainingAfterRubric * 0.55))
      : '';
  const leadBudget =
    remainingAfterRubric - (keptBlocking ? keptBlocking.length + sep.length : 0);
  const lead = leadBudget > 120 ? text.slice(0, leadBudget).trimEnd() : '';

  const parts = [lead, keptRubric, keptBlocking].filter(Boolean);
  return parts.join(sep).slice(0, maxChars);
}

/**
 * Extracts a compact rubric & distance-to-bar summary from a Pre-Opus Brutal Critic report
 * so manifest.json, index.jsonl, and `history` display Pass 1 -> Pass N convergence at a glance.
 */
export function parseRubricSummaryFromMarkdown(text = '') {
  const s = String(text || '');
  const sectionMatch = s.match(
    /(##\s+(?:Quality Rubric(?:\s*&\s*Distance-to-Bar)?|Quality Bar Ratings)[^\n]*)(?:\n([\s\S]*?))?(?=\n[ \t]*##(?!#)\s+|$)/i,
  );
  if (!sectionMatch) return null;
  const headingLine = sectionMatch[1];
  const body = sectionMatch[2] || '';

  let rubricSource = null;
  const srcLineMatch = body.match(/^\s*(?:[-*]\s*)?(?:\*\*)?Rubric(?:\s+Source)?(?:\*\*)?:\s*(.+)$/im);
  if (srcLineMatch) {
    rubricSource =
      srcLineMatch[1]
        .replace(/[`*]/g, '')
        .replace(/\s*\((?:target|bar)[^)]*\)\s*$/i, '')
        .trim() || null;
  }

  let targetBar = null;
  const parseScoreVal = (raw) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 && n <= 10 ? n : null;
  };
  const headerBarLines = [headingLine];
  if (srcLineMatch) headerBarLines.push(srcLineMatch[0]);
  const explicitTargetLine = body.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(?:Target(?:\s+Bar)?|Bar)(?:\*\*)?:\s*(.+)$/im);
  if (explicitTargetLine) headerBarLines.push(explicitTargetLine[0]);
  const cleanHeader = headerBarLines.join('\n').replace(/[`*]/g, '');
  const cleanBody = body.replace(/[`*]/g, '');
  const headerBarMatch =
    cleanHeader.match(
      /(?:target(?:\s+bar)?|bar)\s*(?::\s*|=\s*)?(?:>=|≥|of\s+)?\s*(\d+(?:\.\d+)?)(?:\s*\/\s*10)?/i,
    ) || cleanHeader.match(/(?:>=|≥)\s*(\d+(?:\.\d+)?)(?:\s*\/\s*10)?/);
  if (headerBarMatch) {
    const n = parseScoreVal(headerBarMatch[1]);
    if (n !== null && n > 0) targetBar = n;
  }
  const proseBodyBarMatch =
    cleanBody.match(/(?:target|bar)\s*(?::\s*)?(?:>=|≥)\s*(\d+(?:\.\d+)?)(?:\s*\/\s*10)?/i) ||
    cleanBody.match(/vs\.?\s*(\d+(?:\.\d+)?)\s*\/\s*10/i) ||
    cleanBody.match(/(?:>=|≥)\s*(\d+(?:\.\d+)?)\s*\/\s*10/i);
  const proseBodyBarVal = proseBodyBarMatch ? parseScoreVal(proseBodyBarMatch[1]) : null;
  const proseFallbackTargetBar = proseBodyBarVal !== null && proseBodyBarVal > 0 ? proseBodyBarVal : null;

  const parseDeltaExpr = (raw) => {
    const m = raw.match(/(\d+(?:\.\d+)?)\s*(?:\/\s*10)?\s*(?:->|→)\s*(\d+(?:\.\d+)?)(?:\s*\/\s*10)?/);
    if (!m) return null;
    const prev = parseScoreVal(m[1]);
    const curr = parseScoreVal(m[2]);
    return prev !== null && curr !== null ? { prev, curr } : null;
  };

  const SCORE_COL_HEADER_RE =
    /\b(?:now|curr(?:ent)?|score|scores|rating|ratings|grade|grades|value|values|result|results)\b/i;
  const ROUND_COL_HEADER_RE = /\b(?:r|round\s*|pass\s*)(\d+)\b/i;
  const PREV_COL_HEADER_RE = /\b(?:prev(?:ious)?|prior|before|was|baseline)\b/i;
  const TARGET_COL_HEADER_RE = /\b(?:target|bar|goal|floor|min(?:imum)?)\b/i;
  const DELTA_COL_HEADER_RE = /\b(?:delta|change|diff|gap|distance)\b/i;
  const NOTES_COL_HEADER_RE = /\b(?:notes?|comments?|rationale|evidence|findings|details|remarks)\b/i;

  const parseTableColumns = (headers = []) => {
    const roundCols = headers
      .map((h, idx) => {
        const m = h.match(ROUND_COL_HEADER_RE);
        return m ? { idx, num: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.num - b.num);
    const explicitPrevCol = headers.findIndex((h) => PREV_COL_HEADER_RE.test(h));
    const prevCol =
      explicitPrevCol >= 0 ? explicitPrevCol : roundCols.length >= 2 ? roundCols[roundCols.length - 2].idx : -1;
    const targetCol = headers.findIndex((h) => TARGET_COL_HEADER_RE.test(h));
    const deltaCol = headers.findIndex((h) => DELTA_COL_HEADER_RE.test(h));
    const notesCol = headers.findIndex((h) => NOTES_COL_HEADER_RE.test(h));
    let nowCol =
      roundCols.length > 0
        ? roundCols[roundCols.length - 1].idx
        : headers.findIndex((h, idx) => idx !== prevCol && idx !== targetCol && SCORE_COL_HEADER_RE.test(h));
    if (nowCol < 0) {
      nowCol = headers.findIndex(
        (h, idx) => idx !== prevCol && idx !== targetCol && idx !== deltaCol && /\/\s*10\b/.test(h),
      );
    }
    return { prevCol, nowCol, targetCol, deltaCol, notesCol };
  };

  const parseTableScoreCell = (cellText, { allowBare = true } = {}) => {
    const c = String(cellText || '').trim();
    if (!c || /^(?:n\/a|tbd|-+|—|–)$/i.test(c)) return null;
    if (/^(?:>=|≥|[+-]\d)/.test(c)) return null;
    if (/%/.test(c) || /\d\s*\/\s*(?!10\b)\d/.test(c)) return null;
    const slashTen = c.match(/(\d+(?:\.\d+)?)\s*\/\s*10\b/);
    if (slashTen) return parseScoreVal(slashTen[1]);
    if (!allowBare) return null;
    const bare = c.match(/^(\d+(?:\.\d+)?)(?:\s*\([^)]*\))?$/);
    return bare ? parseScoreVal(bare[1]) : null;
  };

  const extractRowScoreFromTableCells = (
    cells,
    cols,
    { allowBareFallback = false, updateTargetBar = false, updateTargetBarFromTargetCol = false } = {},
  ) => {
    const { prevCol, nowCol, targetCol, deltaCol, notesCol } = cols;
    if ((updateTargetBar || updateTargetBarFromTargetCol) && targetCol >= 0 && cells[targetCol] && targetBar === null) {
      const rawTargetCell = String(cells[targetCol]).trim();
      if (!/%/.test(rawTargetCell) && !/\d\s*\/\s*(?!10\b)\d/.test(rawTargetCell)) {
        const tm = rawTargetCell.match(/(\d+(?:\.\d+)?)/);
        const tv = tm ? parseScoreVal(tm[1]) : null;
        if (tv !== null && tv > 0) targetBar = tv;
      }
    }

    let curr = null;
    let prev = null;
    if (nowCol >= 0 && cells[nowCol]) {
      const dm = parseDeltaExpr(cells[nowCol]);
      if (dm) {
        prev = dm.prev;
        curr = dm.curr;
      } else {
        curr = parseTableScoreCell(cells[nowCol], { allowBare: true });
        if (prevCol >= 0 && cells[prevCol]) {
          prev = parseTableScoreCell(cells[prevCol], { allowBare: true });
        }
      }
    }

    if (curr === null) {
      for (let i = 0; i < cells.length; i++) {
        if (i === targetCol || i === notesCol) continue;
        const dm = parseDeltaExpr(cells[i]);
        if (dm) {
          prev = dm.prev;
          curr = dm.curr;
          break;
        }
      }
    }

    if (curr === null) {
      const scoreCells = [];
      let signedVal = null;
      for (let i = 0; i < cells.length; i++) {
        if (i === targetCol || i === notesCol) continue;
        const c = cells[i];
        if (signedVal === null && /^[+-]\d+(?:\.\d+)?$/.test(c)) {
          signedVal = Number(c);
          continue;
        }
        if (i === deltaCol) continue;
        const v = parseTableScoreCell(c, { allowBare: allowBareFallback });
        if (v !== null) scoreCells.push(v);
      }
      if (scoreCells.length >= 2) {
        const [a, b] = scoreCells;
        const knownBar = targetBar ?? proseFallbackTargetBar;
        const looksLikeDelta = signedVal !== null && Math.abs(b - a - signedVal) < 0.05;
        const looksLikeGap =
          (signedVal !== null && Math.abs(a - b - signedVal) < 0.05) ||
          (knownBar !== null && Math.abs(b - knownBar) < 0.01);
        if (looksLikeDelta && !looksLikeGap) {
          prev = a;
          curr = b;
        } else if (looksLikeGap) {
          curr = a;
          if (updateTargetBar && targetBar === null && b > 0) targetBar = b;
        } else {
          prev = a;
          curr = b;
        }
      } else if (scoreCells.length === 1) {
        curr = scoreCells[0];
      }
    }

    return { curr, prev };
  };

  const parseSegmentScoreAndPrev = (rawSeg) => {
    const seg = String(rawSeg || '')
      .replace(/[`*]/g, '')
      .split('|')[0]
      .split(/\bDistance(?:\s+to|\s*:)/i)[0]
      .trim();
    if (!/\/\s*10\b/.test(seg)) return null;
    const leadDelta = seg.match(
      /^(\d+(?:\.\d+)?)\s*(?:\/\s*10)?\s*(?:->|→)\s*(\d+(?:\.\d+)?)(?:\s*\/\s*10)?/,
    );
    if (leadDelta) {
      const p = parseScoreVal(leadDelta[1]);
      const c = parseScoreVal(leadDelta[2]);
      if (p !== null && c !== null) return { curr: c, prev: p };
    }
    const leadScoreMatch = seg.match(/^(\d+(?:\.\d+)?)\s*\/\s*10\b/);
    const leadScore = leadScoreMatch ? parseScoreVal(leadScoreMatch[1]) : null;
    const dm = parseDeltaExpr(seg);
    if (dm && (leadScore === null || Math.abs(dm.curr - leadScore) < 0.01)) {
      return { curr: dm.curr, prev: dm.prev };
    }
    if (leadScore !== null) {
      return { curr: leadScore, prev: null };
    }
    const single = seg.match(/(\d+(?:\.\d+)?)\s*\/\s*10\b/);
    if (single) {
      const sv = parseScoreVal(single[1]);
      if (sv !== null) return { curr: sv, prev: null };
    }
    return null;
  };

  let overallScore = null;
  let previousOverall = null;
  const bulletOverall = body.match(
    /^\s*(?:[-*]\s*)?(?:\*\*)?Overall(?:\s+Score)?(?:\s*(?:&|\/)\s*Distance[^:]*)?(?:\*\*)?:\s*(.+)$/im,
  );
  const tableOverall = body.match(/^\s*\|\s*(?:\*\*)?Overall(?:\s+Score)?:?(?:\*\*)?\s*\|(.+)$/im);

  const defaultHeaderMatch = body.match(/^\s*\|([^\n]+)\|\s*\n\s*\|(?:\s*:?-{2,}:?\s*\|)+/m);
  const defaultHeaderRaw = defaultHeaderMatch ? defaultHeaderMatch[1].trim() : null;
  const defaultHeaders = defaultHeaderMatch
    ? defaultHeaderMatch[1]
        .split('|')
        .slice(1)
        .map((h) => h.replace(/[`*]/g, '').trim().toLowerCase())
    : [];
  const defaultTableCols = parseTableColumns(defaultHeaders);
  const bodyHasTenPointContext =
    targetBar !== null ||
    proseFallbackTargetBar !== null ||
    defaultTableCols.nowCol >= 0 ||
    defaultTableCols.targetCol >= 0 ||
    /\/\s*10\b/.test(body);

  if (bulletOverall) {
    const parsedOverall = parseSegmentScoreAndPrev(bulletOverall[1]);
    if (parsedOverall) {
      overallScore = parsedOverall.curr;
      previousOverall = parsedOverall.prev;
    }
  } else if (tableOverall) {
    const cells = tableOverall[1]
      .replace(/\|\s*$/, '')
      .split('|')
      .map((c) => c.replace(/[`*]/g, '').trim());
    const extracted = extractRowScoreFromTableCells(cells, defaultTableCols, {
      allowBareFallback: bodyHasTenPointContext,
      updateTargetBar: true,
    });
    overallScore = extracted.curr;
    previousOverall = extracted.prev;
  }

  let distanceLabel = null;
  const distMatch = body.match(/(?:\*\*)?Distance(?:\s+to\s+(?:READY_FOR_OPUS|Ready))?(?:\*\*)?:\s*([^\n|]+)/i);
  if (distMatch) {
    distanceLabel = distMatch[1].replace(/[`*]/g, '').trim().slice(0, 120) || null;
  }

  // Parse per-dimension scores from bullet items and markdown table rows so floor gates catch sub-bar dimensions.
  const NON_DIM_LABEL_RE =
    /^(?:rubric(?:\s+source)?|target(?:\s+bar)?|bar|overall(?:\s+score)?(?:\s*(?:&|\/)\s*distance.*)?|distance(?:\s+to.*)?|total|average|summary|dimension|dimensions|category|criterion|criteria|metric|aspect|area)$/i;
  const OVERALL_LABEL_RE = /^overall(?:\s+score)?(?:\s*(?:&|\/)\s*distance.*)?$/i;
  const parsedDimensions = [];
  const seenDimKeys = new Set();
  const addParsedDim = (rawName, curr, prev = null) => {
    const cleanName = String(rawName || '')
      .replace(/[`*]/g, '')
      .replace(/^\d+[.)]\s*/, '')
      .replace(/:\s*$/, '')
      .trim();
    if (!cleanName) return;
    if (OVERALL_LABEL_RE.test(cleanName)) {
      if (overallScore === null && typeof curr === 'number' && Number.isFinite(curr)) {
        overallScore = curr;
        if (typeof prev === 'number' && Number.isFinite(prev)) previousOverall = prev;
      }
      return;
    }
    if (NON_DIM_LABEL_RE.test(cleanName)) return;
    if (typeof curr !== 'number' || !Number.isFinite(curr)) return;
    const key = cleanName.toLowerCase();
    if (seenDimKeys.has(key)) return;
    seenDimKeys.add(key);
    parsedDimensions.push({
      name: cleanName,
      score: curr,
      previous_score: typeof prev === 'number' && Number.isFinite(prev) ? prev : null,
    });
  };

  for (const rawLine of body.split(/\r?\n/)) {
    const listMatch = rawLine.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (!listMatch) continue;
    const cleanItem = listMatch[1].replace(/[`*]/g, '').trim();

    // 1. Parenthetical score attached to dimension label before colon/dash/EOL:
    //    e.g. `- **Visual Craft (8.4/10):** notes` or `- **Visual Craft** (8.2/10 -> 9.1/10): notes`
    const parenMatch = cleanItem.match(
      /^([^:|\n]+?)\s*\(\s*((?:\d+(?:\.\d+)?\s*(?:\/\s*10)?\s*(?:->|→)\s*\d+(?:\.\d+)?\s*\/\s*10|\d+(?:\.\d+)?\s*\/\s*10\s*(?:->|→)\s*\d+(?:\.\d+)?(?:\s*\/\s*10)?|\d+(?:\.\d+)?\s*\/\s*10)(?:\s*[,;][^)]*)?)\s*\)\s*(?::|\s+[—–-]\s+|$)/,
    );
    if (parenMatch) {
      const parsed = parseSegmentScoreAndPrev(parenMatch[2]);
      if (parsed) {
        addParsedDim(parenMatch[1], parsed.curr, parsed.prev);
        continue;
      }
    }

    // 2. Em-dash / en-dash / hyphen separator before score:
    //    e.g. `- **Gameplay — 8.6/10:** sluggish` or `- **Gameplay - 8.2/10 -> 9.1/10:** snappy`
    const dashMatch = cleanItem.match(
      /^([^:|\n]+?)\s+(?:—|–|-)\s+((?:\d+(?:\.\d+)?\s*(?:\/\s*10)?\s*(?:->|→)\s*\d+(?:\.\d+)?\s*\/\s*10|\d+(?:\.\d+)?\s*\/\s*10\s*(?:->|→)\s*\d+(?:\.\d+)?(?:\s*\/\s*10)?|\d+(?:\.\d+)?\s*\/\s*10)\b.*)$/,
    );
    if (dashMatch) {
      const parsed = parseSegmentScoreAndPrev(dashMatch[2]);
      if (parsed) {
        addParsedDim(dashMatch[1], parsed.curr, parsed.prev);
        continue;
      }
    }

    // 3. Standard `Label: <score segment>`
    const colonMatch = rawLine.match(/^\s*(?:[-*+]|\d+[.)])\s+([^:\n|]+?):\s*(.+)$/);
    if (!colonMatch) continue;
    const rawDimName = colonMatch[1].replace(/[`*]/g, '').replace(/^\d+[.)]\s*/, '').trim();
    if (!rawDimName || NON_DIM_LABEL_RE.test(rawDimName)) continue;
    const parsed = parseSegmentScoreAndPrev(colonMatch[2]);
    if (parsed) {
      addParsedDim(rawDimName, parsed.curr, parsed.prev);
    }
  }

  const bodyLines = body.split(/\r?\n/);
  let activeTableCols = defaultTableCols;
  let activeHeaderLineIdx = -1;
  for (let li = 0; li < bodyLines.length; li++) {
    const rawLine = bodyLines[li];
    const tm = rawLine.match(/^\s*\|(.+)\|\s*$/);
    if (!tm) continue;
    const allCells = tm[1].split('|').map((c) => c.replace(/[`*]/g, '').trim());
    if (allCells.length < 2) continue;
    const isSeparatorRow = allCells.every((c) => !c || /^:?-{2,}:?$/.test(c));
    if (isSeparatorRow) {
      if (li > 0) {
        const prevTm = bodyLines[li - 1].match(/^\s*\|(.+)\|\s*$/);
        if (prevTm) {
          const hdrs = prevTm[1]
            .split('|')
            .slice(1)
            .map((h) => h.replace(/[`*]/g, '').trim().toLowerCase());
          activeTableCols = parseTableColumns(hdrs);
          activeHeaderLineIdx = li - 1;
        }
      }
      continue;
    }
    const nextLine = li + 1 < bodyLines.length ? bodyLines[li + 1] : '';
    const nextTm = nextLine.match(/^\s*\|(.+)\|\s*$/);
    if (
      nextTm &&
      nextTm[1]
        .split('|')
        .map((c) => c.trim())
        .every((c) => !c || /^:?-{2,}:?$/.test(c))
    ) {
      activeHeaderLineIdx = li;
      continue;
    }
    if (li === activeHeaderLineIdx) continue;
    if (defaultHeaderRaw && tm[1].trim() === defaultHeaderRaw) continue;
    const rowLabel = allCells[0].replace(/:\s*$/, '').trim();
    if (!rowLabel) continue;
    const cells = allCells.slice(1);
    const allowBare =
      bodyHasTenPointContext ||
      activeTableCols.nowCol >= 0 ||
      activeTableCols.targetCol >= 0 ||
      targetBar !== null;
    if (OVERALL_LABEL_RE.test(rowLabel)) {
      if (overallScore === null || targetBar === null) {
        const extracted = extractRowScoreFromTableCells(cells, activeTableCols, {
          allowBareFallback: allowBare,
          updateTargetBar: true,
        });
        if (overallScore === null) {
          overallScore = extracted.curr;
          previousOverall = extracted.prev;
        }
      }
      continue;
    }
    if (NON_DIM_LABEL_RE.test(rowLabel)) continue;
    const extracted = extractRowScoreFromTableCells(cells, activeTableCols, {
      allowBareFallback: allowBare,
      updateTargetBar: false,
      updateTargetBarFromTargetCol: true,
    });
    if (extracted.curr !== null) {
      addParsedDim(rowLabel, extracted.curr, extracted.prev);
    }
  }

  if (targetBar === null && proseFallbackTargetBar !== null) {
    targetBar = proseFallbackTargetBar;
  }

  if (
    overallScore === null &&
    targetBar === null &&
    !rubricSource &&
    !distanceLabel &&
    parsedDimensions.length === 0
  ) {
    return null;
  }

  const gap =
    overallScore !== null && targetBar !== null ? Number((overallScore - targetBar).toFixed(2)) : null;
  const delta =
    overallScore !== null && previousOverall !== null
      ? Number((overallScore - previousOverall).toFixed(2))
      : null;

  return {
    rubric_source: rubricSource,
    overall_score: overallScore,
    previous_overall: previousOverall,
    delta,
    target_bar: targetBar,
    gap,
    distance: distanceLabel,
    dimensions: parsedDimensions,
  };
}

const NONE_P0_ITEM_RE =
  /^(?:none|n\/a|nil|(?:0|zero)\s+p0s?(?:\s+(?:remaining|remain|found|open|left|detected|identified))?|no\s+(?:remaining\s+|open\s+|blocking\s+)?p0(?:\s+(?:findings|issues|items|blockers|bugs|defects)|s)?(?:\s+(?:remaining|remain|found|open|left|detected|identified))?)(?:\s*[.!])?(?:\s*(?:[—–-]|[:;(]).*)?$/i;

const REVIEWER_SIGNATURE_FOOTER_RE =
  /^(?:Pre-Opus\s+(?:Brutal|Blind)\s+Critic|Blind\s+(?:Reviewer|Ignorant\s+Critic|Critic)|Cross-Family\s+Verifier|Author\s*(?:->|→)\s*Verifier)\s*:/i;

const FINDINGS_H2_RE =
  /^(?:(?:Blocking|Critical|Key|Review|Critic|Audit|Open)\s+)?(?:Findings|Issues|Blockers|Defects)\b/i;

const P0_SUBHEADING_PREFIX_RE =
  /^(?:\[\s*P0(?:s|[-.#]?\d+)?\s*\]|\(\s*P0(?:s|[-.#]?\d+)?\s*\)|P0(?:s|\b))/i;

const GENERIC_P0_HEADING_RE =
  /^(?:\[\s*P0s?\s*\]|\(\s*P0s?\s*\)|P0s?)(?:\s*(?:\([^()]*\)|[—–:-]\s*(?:fix\s+before\s+opus|blocking(?:\s+(?:findings|issues|items|defects|blockers))?|blockers?|findings|issues|defects|items|critical|must[- ]fix)|\b(?:findings|blockers?|issues|defects|items)\b))?\s*:?\s*$/i;

const INLINE_P0_BULLET_RE =
  /^(?:\[(?:SPINE\/GENERATOR|SHARED_KIT|PACK_LOCAL)\]\s*)?(?:\[\s*P0(?:s|[-.#]?\d+)?\s*\]\s*[:—–-]?|\(\s*P0(?:s|[-.#]?\d+)?\s*\)\s*[:—–-]?|P0(?:s|[-.#]?\d+)?(?:\s*\([^()]*\))?\s*[:—–-])\s*(.+)$/i;

function cleanP0CandidateLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  if (/^(?:-\s*){3,}$|^(?:\*\s*){3,}$|^(?:_\s*){3,}$/.test(trimmed)) return null;
  if (/^\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(trimmed)) return null;

  let candidate = trimmed;
  let prev = '';
  while (candidate && candidate !== prev) {
    prev = candidate;
    candidate = candidate
      .replace(/^(?:>\s*)+/, '')
      .replace(/^#{3,6}\s+/, '')
      .replace(/^(?:[-*+•]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .trim();
  }
  let cleaned = candidate.replace(/[`*_~]/g, '').trim();
  const wrappedParen = cleaned.match(/^\(([^()]+)\)$/);
  if (wrappedParen) cleaned = wrappedParen[1].trim();
  if (!cleaned) return null;
  if (REVIEWER_SIGNATURE_FOOTER_RE.test(cleaned)) return null;
  if (NONE_P0_ITEM_RE.test(cleaned)) return null;
  return cleaned;
}

function extractInlineP0Bullet(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  const listMatch = trimmed.match(/^(?:>\s*)*(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/);
  if (!listMatch) return null;
  const cleanItem = listMatch[1].replace(/[`*_~]/g, '').trim();
  const p0Match = cleanItem.match(INLINE_P0_BULLET_RE);
  if (!p0Match) return null;
  let payload = p0Match[1].trim();
  const wrappedParen = payload.match(/^\(([^()]+)\)$/);
  if (wrappedParen) payload = wrappedParen[1].trim();
  if (!payload) return null;
  if (REVIEWER_SIGNATURE_FOOTER_RE.test(payload)) return null;
  if (NONE_P0_ITEM_RE.test(payload)) return null;
  return cleanItem;
}

export function extractConcreteP0Findings(reviewText = '') {
  const s = String(reviewText || '').replace(/<!--[\s\S]*?-->/g, '');
  if (!s.trim()) return [];
  const h2P0Findings = [];
  const fallbackP0Findings = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let sawH2P0Section = false;
  let inP0Section = false;
  let inFindingsSection = false;
  let inFindingsP0Subsection = false;
  let findingsP0SubLevel = 0;

  for (const rawLine of s.split(/\r?\n/)) {
    const fenceMatch = rawLine.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && !fenceMatch[2].trim()) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }
    if (inFence) continue;

    const h12Match = rawLine.match(/^[ \t]*(#{1,2})(?!#)\s+(.+)$/);
    if (h12Match) {
      const level = h12Match[1].length;
      const headingText = h12Match[2].replace(/[`*_~]/g, '').trim();
      const isP0H2 = level === 2 && /^P0(?:s|\b)/i.test(headingText);
      if (isP0H2) sawH2P0Section = true;
      inP0Section = isP0H2;
      inFindingsSection = !isP0H2 && level === 2 && FINDINGS_H2_RE.test(headingText);
      inFindingsP0Subsection = false;
      findingsP0SubLevel = 0;
      continue;
    }

    if (inP0Section) {
      const cleaned = cleanP0CandidateLine(rawLine);
      if (cleaned) h2P0Findings.push(cleaned);
      continue;
    }

    if (!inFindingsSection) continue;

    const subHeadingMatch = rawLine.match(/^[ \t]*(#{3,6})(?!#)\s+(.+)$/);
    if (subHeadingMatch) {
      const subLevel = subHeadingMatch[1].length;
      const subText = subHeadingMatch[2].replace(/[`*_~]/g, '').trim();
      if (P0_SUBHEADING_PREFIX_RE.test(subText)) {
        if (GENERIC_P0_HEADING_RE.test(subText)) {
          inFindingsP0Subsection = true;
          findingsP0SubLevel = subLevel;
        } else {
          inFindingsP0Subsection = false;
          findingsP0SubLevel = 0;
          const remainder = subText
            .replace(/^(?:\[\s*P0(?:s|[-.#]?\d+)?\s*\]|\(\s*P0(?:s|[-.#]?\d+)?\s*\)|P0(?:s|[-.#]?\d+)?)\s*[:—–-]?\s*/i, '')
            .trim();
          if (
            remainder &&
            !REVIEWER_SIGNATURE_FOOTER_RE.test(remainder) &&
            !NONE_P0_ITEM_RE.test(remainder)
          ) {
            fallbackP0Findings.push(subText);
          }
        }
      } else if (inFindingsP0Subsection && subLevel > findingsP0SubLevel) {
        const cleaned = cleanP0CandidateLine(rawLine);
        if (cleaned) fallbackP0Findings.push(cleaned);
      } else {
        inFindingsP0Subsection = false;
        findingsP0SubLevel = 0;
      }
      continue;
    }

    if (inFindingsP0Subsection) {
      const cleaned = cleanP0CandidateLine(rawLine);
      if (cleaned) fallbackP0Findings.push(cleaned);
      continue;
    }

    const inlineP0 = extractInlineP0Bullet(rawLine);
    if (inlineP0) fallbackP0Findings.push(inlineP0);
  }
  return sawH2P0Section ? h2P0Findings : fallbackP0Findings;
}

/**
 * Rewrites a downgraded Pre-Opus `READY_FOR_OPUS` (or accidental `APPROVED`) markdown report on disk
 * so `review.md`, mirrored artifacts, `show <id>`, and Round 2 `--parent` never display a false pass.
 */
export function applyFloorGateDowngradeToMarkdown(reviewText = '', reason = '') {
  const s = String(reviewText || '');
  const cleanReason = String(reason || 'below minimum critic floor').trim();
  const noteLine = `> [FLOOR GATE ENFORCED] READY_FOR_OPUS downgraded to FIX_FIRST: ${cleanReason}`;
  const firstVerdictRe =
    /^[ \t]*(?:>\s*)?(?:#+\s*)?[*_`]*VERDICT[*_`]*\s*:[*_`]*\s*[*_`]*\b(?:READY_FOR_OPUS|APPROVED)\b[*_`]*[^\n]*$/im;
  if (!firstVerdictRe.test(s)) {
    return `VERDICT: FIX_FIRST\n${noteLine}\n\n${s}`;
  }
  let replacedFirst = false;
  const globalVerdictRe =
    /^[ \t]*(?:>\s*)?(?:#+\s*)?[*_`]*VERDICT[*_`]*\s*:[*_`]*\s*[*_`]*\b(?:READY_FOR_OPUS|APPROVED)\b[*_`]*[^\n]*$/gim;
  return s.replace(globalVerdictRe, () => {
    if (!replacedFirst) {
      replacedFirst = true;
      return `VERDICT: FIX_FIRST\n${noteLine}`;
    }
    return 'VERDICT: FIX_FIRST';
  });
}

/**
 * Programmatic Fail-Closed >= 9.0/10 Critic Floor Gate:
 * Mechanically downgrades `READY_FOR_OPUS` to `FIX_FIRST` whenever:
 *   (a) `rubricSummary` or numeric `overall_score` is missing/unparsed,
 *   (b) `overall_score < Math.max(minScore, target_bar ?? minScore)`,
 *   (c) `target_bar < minScore`,
 *   (d) any parsed dimension current score `< Math.max(minScore, target_bar ?? minScore)`, OR
 *   (e) `reviewText` contains a `## P0` section with non-`None.` findings.
 */
export function enforceMinimumCriticBar({
  verdict = '',
  rubricSummary = null,
  minScore = MIN_READY_FOR_OPUS_SCORE,
  reviewText = '',
} = {}) {
  const floor = Number.isFinite(minScore) ? minScore : MIN_READY_FOR_OPUS_SCORE;
  const fmtScore = (n) => (Number.isInteger(n) ? n.toFixed(1) : String(n));
  const fmtFloor = fmtScore(floor);
  if (verdict !== 'READY_FOR_OPUS') {
    return {
      verdict,
      bar_floor_enforced: false,
      bar_floor_reason: null,
    };
  }

  const violations = [];
  if (!rubricSummary || typeof rubricSummary !== 'object') {
    violations.push('missing parsed numeric rubric/overall score (no Quality Rubric section parsed)');
  } else {
    const hasOverall =
      typeof rubricSummary.overall_score === 'number' && Number.isFinite(rubricSummary.overall_score);
    const hasTarget =
      typeof rubricSummary.target_bar === 'number' && Number.isFinite(rubricSummary.target_bar);
    const effectiveBar = Math.max(floor, hasTarget ? rubricSummary.target_bar : floor);
    const fmtEffectiveBar = fmtScore(effectiveBar);

    if (!hasOverall) {
      violations.push('missing parsed numeric rubric/overall score');
    } else if (rubricSummary.overall_score < effectiveBar) {
      if (effectiveBar > floor) {
        violations.push(
          `overall_score ${rubricSummary.overall_score}/10 < ${fmtEffectiveBar}/10 (target_bar)`,
        );
      } else {
        violations.push(`overall_score ${rubricSummary.overall_score}/10 < ${fmtFloor}/10`);
      }
    }

    if (hasTarget && rubricSummary.target_bar < floor) {
      violations.push(
        `target_bar ${rubricSummary.target_bar}/10 < ${fmtFloor}/10 (target bar below ${fmtFloor}/10 minimum floor)`,
      );
    }

    const dims = rubricSummary.dimensions;
    const extractDimScore = (val) => {
      if (typeof val === 'number' && Number.isFinite(val)) return val;
      if (val && typeof val === 'object') {
        const cand = val.score ?? val.current ?? val.current_score ?? val.now ?? val.value ?? null;
        if (typeof cand === 'number' && Number.isFinite(cand)) return cand;
      }
      return null;
    };

    const formatDimViolation = (label, sc) =>
      effectiveBar > floor
        ? `dimension "${label}" ${sc}/10 < ${fmtEffectiveBar}/10 (target_bar)`
        : `dimension "${label}" ${sc}/10 < ${fmtFloor}/10`;

    if (Array.isArray(dims)) {
      for (let i = 0; i < dims.length; i++) {
        const d = dims[i];
        const sc = extractDimScore(d);
        if (sc !== null && sc < effectiveBar) {
          const label =
            d && typeof d === 'object'
              ? String(d.name ?? d.dimension ?? d.label ?? `dimension[${i}]`).trim()
              : `dimension[${i}]`;
          violations.push(formatDimViolation(label, sc));
        }
      }
    } else if (dims && typeof dims === 'object') {
      for (const [k, v] of Object.entries(dims)) {
        const sc = extractDimScore(v);
        if (sc !== null && sc < effectiveBar) {
          violations.push(formatDimViolation(k, sc));
        }
      }
    }
  }

  const p0Findings = extractConcreteP0Findings(reviewText);
  if (p0Findings.length > 0) {
    violations.push(`non-empty ## P0 section contains ${p0Findings.length} blocking finding(s)`);
  }

  if (violations.length === 0) {
    return {
      verdict,
      bar_floor_enforced: false,
      bar_floor_reason: null,
    };
  }

  return {
    verdict: 'FIX_FIRST',
    bar_floor_enforced: true,
    bar_floor_reason: violations.join('; '),
  };
}

export function evaluateDeltaFloorStall({
  parentProvided = false,
  verdict = '',
  rubricSummary = null,
  parentRubricSummary = null,
  deltaFloor = DEFAULT_DELTA_FLOOR,
} = {}) {
  const floor = Number.isFinite(deltaFloor) && deltaFloor >= 0 ? deltaFloor : DEFAULT_DELTA_FLOOR;
  let computedDelta = null;
  if (rubricSummary && typeof rubricSummary.delta === 'number' && Number.isFinite(rubricSummary.delta)) {
    computedDelta = Number(rubricSummary.delta.toFixed(2));
  } else if (
    rubricSummary &&
    typeof rubricSummary.overall_score === 'number' &&
    Number.isFinite(rubricSummary.overall_score) &&
    parentRubricSummary &&
    typeof parentRubricSummary.overall_score === 'number' &&
    Number.isFinite(parentRubricSummary.overall_score)
  ) {
    computedDelta = Number((rubricSummary.overall_score - parentRubricSummary.overall_score).toFixed(2));
  }

  const stalled = Boolean(parentProvided) && verdict === 'FIX_FIRST' && computedDelta !== null && computedDelta < floor;
  const signedDelta = computedDelta !== null ? (computedDelta >= 0 ? `+${computedDelta}` : `${computedDelta}`) : null;
  const pivotReason = stalled
    ? `Delta < +${floor} (${signedDelta}) across critic rounds; stop local micro-tweaks and pivot upstream (asset kit, floorplan/encounter contract, or generator/spine).`
    : null;

  return {
    computed_delta: computedDelta,
    delta_floor: floor,
    stall_detected: stalled,
    upstream_pivot_required: stalled,
    pivot_reason: pivotReason,
  };
}

export function buildReviewId(round = 1, gitHead = null) {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const sha = (gitHead || 'nogit').slice(0, 7);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${ts}-r${round}-${sha}-${rand}`;
}

/**
 * Stages screenshots/videos into an isolated sandbox directory using strictly neutral
 * filenames (`frame_01.png`, `clip_01.mp4`) so source filenames never leak author intent,
 * milestone labels, or internal code terminology to a blind rater.
 */
export function stageBlindMedia(mediaPaths = [], sandboxDir) {
  fs.mkdirSync(sandboxDir, { recursive: true });
  const staged = [];
  let frameIdx = 0;
  let clipIdx = 0;
  const videoExts = new Set(['.mp4', '.mov', '.webm', '.mkv', '.gif']);
  for (const rawPath of mediaPaths) {
    const abs = path.resolve(rawPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Blind media file not found: ${rawPath}`);
    }
    const ext = (path.extname(abs) || '.png').toLowerCase();
    const isVideo = videoExts.has(ext);
    const neutralName = isVideo
      ? `clip_${String(++clipIdx).padStart(2, '0')}${ext}`
      : `frame_${String(++frameIdx).padStart(2, '0')}${ext}`;
    const dest = path.join(sandboxDir, neutralName);
    fs.copyFileSync(abs, dest);
    staged.push({ neutralName, sandboxPath: dest, originalExt: ext, isVideo });
  }
  return staged;
}

/**
 * Builds a STRICTLY SUBSTANTIALLY IGNORANT blind-user/critic prompt.
 * Structurally excludes repo paths, git diffs, code comments, design briefs, AGENTS/RATERS docs,
 * milestone disclaimers, and original filenames so the critic cannot rationalize glaring flaws.
 */
export function buildBlindIgnorantPrompt({
  verifierFamily,
  verifierModel,
  premise,
  stagedFiles = [],
  sameFamily = false,
  parentReview = null,
}) {
  const fileList = stagedFiles
    .map((f) => `- \`${f.sandboxPath}\` (\`${f.neutralName}\`)`)
    .join('\n');

  const roleHeading = sameFamily
    ? `# ROLE BANNER (PRE-OPUS BLIND CRITIC — SAME-FAMILY PRE-GATE)`
    : `# ROLE BANNER (SUBSTANTIALLY IGNORANT FIRST-TIME USER & COMMERCIAL CRITIC)`;
  const roleLead = sameFamily
    ? `You are a fresh-eyes **Pre-Opus blind critic** (\`${verifierFamily}\` / \`${verifierModel}\`) acting as a **completely naive first-time user and blunt commercial product critic** before final cross-family Opus review.`
    : `You are an independent opposite-family critic (\`${verifierFamily}\` / \`${verifierModel}\`) acting as a **completely naive first-time user and blunt commercial product critic**.`;
  const verdictLines = sameFamily
    ? `- \`VERDICT: READY_FOR_OPUS\`\n- \`VERDICT: FIX_FIRST\``
    : `- \`VERDICT: APPROVED\`\n- \`VERDICT: REWORK_REQUESTED\``;
  const footerLine = sameFamily
    ? `Pre-Opus Blind Critic: ${verifierFamily} (${verifierModel}) [same-family pre-gate]`
    : `Blind Ignorant Critic: ${verifierFamily} (${verifierModel})`;

  const sameFamilyParentBlock =
    sameFamily && parentReview && parentReview.reviewText && parentReview.reviewText.trim()
      ? `\n\n---\n\n# PRIOR BLIND CRITIC ROUND (Round ${parentReview.round + 1}, parent: ${parentReview.review_id})
Re-check every prior WTF/immersion breaker below and **reuse the exact commercial rubric dimensions & target bar from the prior blind round** so you report \`prev -> now (delta)\` progress and remaining distance to \`READY_FOR_OPUS\`:

\`\`\`markdown
${excerptPriorReviewForPrompt(parentReview.reviewText, 4000)}
\`\`\``
      : '';

  const sameFamilyRubricStep = sameFamily
    ? `\n4. **Self-Defined Commercial Rubric & Distance-to-Bar:** ${
        parentReview
          ? 'Reuse the exact 3-5 rubric dimensions and target bar (`>= 9.5/10`) from the prior round above and show `prev -> now (delta)` per dimension plus remaining distance to `READY_FOR_OPUS`.'
          : 'Define a concise 3-5 dimension commercial-bar rubric for this genre (e.g., Visual Craft, Clarity/Readability, Staging/Composition, UI/HUD Fit, Commercial Polish; `/10`, target `>= 9.5/10`) so initial and subsequent passes track exact distance to `READY_FOR_OPUS`.'
      } Emit \`VERDICT: FIX_FIRST\` on any P0 blocker or dimension below bar.`
    : '';

  const sameFamilyRubricSection = sameFamily
    ? `\n\n## Quality Rubric & Distance-to-Bar
- **Rubric:** \`self-defined\` (target \`>= 9.5/10\`)
- Per-dimension \`/10\` scores${parentReview ? ' (`prev -> now`, delta)' : ''}, gap to bar, and blunt 1-line justification each.
- **Overall:** \`<score>/10\`${parentReview ? ' (`prev -> now`, delta)' : ''} | **Distance to Ready:** \`<Ready | Close | Moderate | Far — remaining gap summary>\``
    : '';

  return [
    `${roleHeading}
${roleLead}
- You are **intentionally given ZERO source code, ZERO engineering notes, ZERO design briefs, and ZERO developer explanations**.
- Do **NOT** search outside your current working directory or grade on a "prototype milestone" curve.
- Judge **strictly** what your own eyes see in the rendered frames below, held to the bar of real shipped commercial products in this genre.`,
    `# PRODUCT PREMISE (ALL YOU KNOW)
${premise.trim()}${sameFamilyParentBlock}`,
    `# RENDERED ARTIFACTS TO INSPECT (CALL \`read_file\` ON EVERY ONE)
${fileList || '(none supplied)'}`,
    `# MANDATORY BLIND-EYES AUDIT PROTOCOL
Inspect EVERY artifact above with \`read_file\` before writing a single word of critique:
1. **Literal What-I-See Inventory (Dumb-Eyes Test):** Describe *literally* what every prominent foreground, midground, background, subject, prop, and UI element *actually looks like* to someone walking up cold. Call shapes and layouts by what they visually appear to be in plain English — do **NOT** generously re-interpret crude placeholder geometry, awkward framing props, or weird UI widgets into what you guess the developer "meant" them to be!
2. **Immediate WTF & Immersion Breakers:** List every baffling, amateur, awkward, or un-genre-like thing a normal player/user or harsh commercial critic would immediately call out in the first 5 seconds:
   - Unexplained foreground obstructions, bizarre staging, or camera framing errors
   - UI/HUD patterns that feel unnatural for the genre (layout clutter, awkward text presentation, duplicated info, clipping)
   - Weak silhouettes, sparse/empty composition, mismatched skies/lighting, placeholder shapes, or cheap visuals
3. **Commercial Bar Verdict:** Ask bluntly: *"If a paying customer or kid walked up to this expecting a real shipped commercial title, what would instantly feel wrong, confusing, cheap, or broken?"* Never approve with a "good for a prototype" pass.${sameFamilyRubricStep}`,
    `# REQUIRED OUTPUT FORMAT (STRICT)
Your final response MUST start with one of these exact lines:
${verdictLines}

Followed by these exact markdown sections:
## Live Product Verification
- List every \`frame_XX\` / \`clip_XX\` file you inspected via \`read_file\`.

## Literal What-I-See Inventory
- Bullet list of literal, charitable-free visual descriptions (Foreground, Midground, Background, UI/HUD).${sameFamilyRubricSection}

## Blocking Findings
### Immediate WTF & Immersion Breakers
- Blunt, specific visual/UX/framing defects referencing exact \`frame_XX\` files. Write \`None.\` only if genuinely commercial-grade.

## Non-Blocking Notes
- Secondary polish opportunities.

## Commercial Bar Comparison
- 2-3 sentences comparing directly against real commercial benchmarks in this genre.

End with: \`${footerLine}\``,
  ].join('\n\n---\n\n') + '\n';
}

/**
 * Builds a lean, fresh-eyes Pre-Opus Brutal Critic prompt that uses the repo's quality rubric
 * when appropriate (or defines its own concise rubric) to track distance-to-bar across passes.
 */
export function buildBrutalCriticPrompt({
  repoRoot,
  criticFamily,
  criticModel,
  userPrompt = '',
  launchInfo = '',
  testCmd = '',
  evidenceDir,
  diffStat = '',
  diffPatch = '',
  diffPath = '',
  excludedGeneratedFiles = 0,
  statusPorcelain = '',
  astGraphCli = '',
  qualityBarPath = null,
  rubricPaths = [],
  explicitRubric = null,
  images = [],
  referencePaths = [],
  upstreamPivotRequired = false,
  parentReview = null,
}) {
  const sections = [];
  const allRepoRubrics = [
    ...(qualityBarPath ? [qualityBarPath] : []),
    ...(Array.isArray(rubricPaths) ? rubricPaths : []),
  ].filter((p, idx, arr) => p && arr.indexOf(p) === idx);
  const extraRepoRubrics = allRepoRubrics.filter((p) => p !== qualityBarPath);

  sections.push(`# PRE-OPUS BRUTAL CRITIC (${criticFamily} / ${criticModel})
You are a ruthless, fresh-eyes **Pre-Opus Brutal Critic** catching everything broken, ugly, physically impossible, unfun, or confusing *before* this goes to opposite-family Opus verification.
- **Read-only on \`${repoRoot}\`:** never edit, create, or delete repo files. Write any temp logs or probe screenshots only inside \`${evidenceDir}\`, and stop any server you launch before exiting.`);

  if (userPrompt && userPrompt.trim()) {
    sections.push(`# GOAL\n${userPrompt.trim()}`);
  }

  const hasPriorReview = Boolean(parentReview && parentReview.reviewText && parentReview.reviewText.trim());
  const hasPriorRubric =
    hasPriorReview &&
    /##\s+(?:Quality Rubric(?:\s*&\s*Distance-to-Bar)?|Quality Bar Ratings)\b/i.test(parentReview.reviewText);
  if (hasPriorReview) {
    const rubricCarryNote = hasPriorRubric
      ? ', and **lock/reuse the exact rubric dimensions & target bar from the prior round** to report `prev -> now (delta)` and remaining distance to `READY_FOR_OPUS`'
      : '';
    sections.push(`# PRIOR CRITIC ROUND (Round ${parentReview.round + 1}, parent: ${parentReview.review_id})
Re-check every prior P0 below, hunt for regressions${rubricCarryNote}:

\`\`\`markdown
${excerptPriorReviewForPrompt(parentReview.reviewText, 5000)}
\`\`\``);
  }

  const intake = [`- **Repo:** \`${repoRoot}\``, `- **Evidence dir (only writable path):** \`${evidenceDir}\``];
  if (images.length > 0) {
    intake.push(`- **Frames / Videos to inspect via \`read_file\` (use \`VideoOptions\` on videos):**\n${images.map((p) => `  - \`${p}\``).join('\n')}`);
  }
  if (Array.isArray(referencePaths) && referencePaths.length > 0) {
    intake.push(`- **Side-by-Side Reference Anchor(s) (inspect via \`read_file\` and compare directly against live captures):**\n${referencePaths.map((p) => `  - \`${p}\``).join('\n')}`);
  }
  if (launchInfo) intake.push(`- **How to run / inspect live:** ${launchInfo}`);
  if (testCmd) intake.push(`- **Tests:** \`${testCmd}\``);
  if (astGraphCli) {
    intake.push(`- **Code nav:** \`node ${astGraphCli} outline|symbol|refs|search|blast|tests <targets...> --workspace ${repoRoot}\``);
  }
  if (explicitRubric?.source === 'explicit_file') {
    intake.push(`- **Quality Rubric (explicit):** \`${explicitRubric.path}\``);
  } else if (explicitRubric?.source === 'explicit_inline') {
    intake.push(`- **Quality Rubric (explicit):** ${explicitRubric.text}`);
  } else if (qualityBarPath) {
    const extras = extraRepoRubrics.length > 0 ? ` (also: ${extraRepoRubrics.map((p) => `\`${p}\``).join(', ')})` : '';
    intake.push(`- **Quality Bar / Repo Rubrics:** \`${qualityBarPath}\`${extras}`);
  } else if (allRepoRubrics.length > 0) {
    intake.push(`- **Repo Quality Rubrics:** ${allRepoRubrics.map((p) => `\`${p}\``).join(', ')}`);
  }
  sections.push(`# INPUTS\n${intake.join('\n')}`);

  if (diffStat || diffPatch || statusPorcelain) {
    const scope = ['# CHANGED SCOPE'];
    if (diffStat) scope.push(`\`\`\`\n${diffStat.trim()}\n\`\`\``);
    if (excludedGeneratedFiles > 0) {
      scope.push(`_${excludedGeneratedFiles} generated/lockfile path(s) excluded._`);
    }
    if (diffPatch && diffPatch.length <= INLINE_DIFF_MAX_CHARS) {
      scope.push(`\`\`\`diff\n${diffPatch.trim()}\n\`\`\``);
    } else if (diffPatch && diffPath) {
      scope.push(`Full filtered diff: \`${diffPath}\` (${Math.ceil(diffPatch.length / 1024)} KB)`);
    }
    if (statusPorcelain) scope.push(`\`git status --short\`:\n\`\`\`\n${statusPorcelain.trim().slice(0, 2000)}\n\`\`\``);
    sections.push(scope.join('\n\n'));
  }

  const productStep =
    images.length > 0
      ? `1. **Look at the real product first:** Open every frame/video above with \`read_file\`${launchInfo || testCmd ? ', and run the launch/test command as needed' : ''}.`
      : launchInfo || testCmd
        ? `1. **Use the real product first:** Run the launch/test command above yourself to observe live behavior before judging from code alone.`
        : `1. **Verify real behavior first:** Inspect the live product or run targeted verification commands if applicable before relying on code reading alone.`;

  let rubricRule;
  if (hasPriorReview && hasPriorRubric) {
    const explicitNote = explicitRubric ? ' (from explicit rubric above; `target >= 9.0/10` min)' : '';
    rubricRule = `\n4. **Quality Rubric & Distance-to-Bar (Round ${parentReview.round + 1}):** Lock and reuse the exact rubric dimensions & target bar from the prior round${explicitNote} (enforce \`target >= 9.0/10\` min, never \`< 9.0/10\`; flag new regressions \`[NEW]\`), reporting \`prev -> now (delta)\` and distance to \`READY_FOR_OPUS\`. Emit \`VERDICT: FIX_FIRST\` on any P0 or score \`< bar\`.`;
  } else if (explicitRubric) {
    rubricRule = `\n4. **Quality Rubric & Distance-to-Bar:** Grade against the explicit rubric above (\`target >= 9.0/10\` min, \`>= 9.5/10\` Stage 3 ship gates; never \`< 9.0/10\`). Lock dimensions across passes and emit \`VERDICT: FIX_FIRST\` on any P0 or score \`< bar\`.`;
  } else if (qualityBarPath) {
    rubricRule = `\n4. **Quality Rubric & Distance-to-Bar:** For gameplay/visuals, enforce \`${qualityBarPath}\` (\`target >= 9.5/10\` Stage 3 ship gates, \`target >= 9.0/10\` Stage 2 min; never \`< 9.0/10\`). Otherwise use another repo rubric above or **define your own concise 3-5 dimension rubric** (\`/10\`, \`target >= 9.0/10\` min; never \`< 9.0/10\`). Lock dimensions across passes; emit \`VERDICT: FIX_FIRST\` on any P0 or score \`< bar\`.`;
  } else if (allRepoRubrics.length > 0) {
    rubricRule = `\n4. **Quality Rubric & Distance-to-Bar:** Use a fitting repo rubric above, or **define your own concise 3-5 dimension rubric** (\`/10\`, \`target >= 9.0/10\` min, \`>= 9.5/10\` Stage 3 ship gates; never \`< 9.0/10\`). Lock dimensions across passes; emit \`VERDICT: FIX_FIRST\` on any P0 or score \`< bar\`.`;
  } else {
    rubricRule = `\n4. **Quality Rubric & Distance-to-Bar:** Define your own concise, task-specific rubric (3-5 \`/10\` dimensions, \`target >= 9.0/10\` min, \`>= 9.5/10\` Stage 3 ship gates; never \`< 9.0/10\`). Lock dimensions across passes; emit \`VERDICT: FIX_FIRST\` on any P0 or score \`< bar\`.`;
  }

  const deltaHint = hasPriorRubric ? ' (`prev -> now`, delta)' : '';
  const referenceRule =
    Array.isArray(referencePaths) && referencePaths.length > 0
      ? `\n- **Side-by-Side Reference Anchor:** Compare live renders/flyovers side-by-side against the reference anchor(s) above to prevent subjective oscillation.`
      : '';
  const pivotRule = upstreamPivotRequired
    ? `\n- **UPSTREAM PIVOT REQUIRED:** Prior pass stalled below the delta floor; reject local micro-tweaks and require an upstream pivot (asset kit/sculpt, floorplan/encounter contract, or generator/spine).`
    : '';
  sections.push(`# BRUTAL CRITIC MANDATE (KEEP IT REAL)
${productStep}
2. **Look at the touched code & data too:** Trace *why* visual, gameplay, UX, physics, or state bugs happen (collision/LOS, hardcoded paths, clipping, mocks, regressions).
3. **Zero developer charity:** Hold this to real shipped commercial quality—never grade on a prototype curve. Skip praise and filler.${rubricRule}${referenceRule}${pivotRule}

Start your reply with \`VERDICT: FIX_FIRST\` or \`VERDICT: READY_FOR_OPUS\`, then:
## Checked
- Exact frames, videos, commands, and files inspected.
## Quality Rubric & Distance-to-Bar
- **Rubric:** \`<repo path or "self-defined">\` (target \`>= <bar>/10\`)
- Dimension \`/10\` scores${deltaHint}, gap to bar, and 1-line justification.
- **Overall:** \`<score>/10\`${deltaHint} | **Distance to Ready:** \`<Ready | Close | Moderate | Far — remaining gap>\`
## P0 (Fix Before Opus)
- Concrete defects with frame/timestamp or \`file:///abs/path#Lstart-Lend\`. Tag each FIX_FIRST finding [SPINE/GENERATOR], [SHARED_KIT], or [PACK_LOCAL]. Write \`None.\` only if clean and at/above bar.
## P1 (Worth Fixing)
- Highest-leverage polish items.

End with: \`Pre-Opus Brutal Critic: ${criticFamily} (${criticModel}) [same-family pre-gate]\``);

  return sections.join('\n\n---\n\n') + '\n';
}

/**
 * Builds the strict Context-Zero, Product-First + Adversarial verification prompt.
 */
export function buildVerifierPrompt({
  repoRoot,
  authorFamily,
  verifierFamily,
  verifierModel,
  tier,
  userPrompt,
  launchInfo,
  testCmd,
  invariantFiles,
  evidenceDir,
  diffStat,
  diffPatch,
  diffPath,
  excludedGeneratedFiles = 0,
  statusPorcelain,
  astGraphCli,
  images,
  preverifiedMedia = [],
  parentReview,
}) {
  const tierMeta = TIER_DEFAULTS[tier] || TIER_DEFAULTS.ui;
  const sections = [];

  sections.push(`# ROLE BANNER (READ FIRST)
You are the **INDEPENDENT OPPOSITE-FAMILY CONTEXT-ZERO VERIFIER** (\`${verifierFamily}\` / \`${verifierModel}\`) reviewing work authored by \`${authorFamily}\` in \`${repoRoot}\`.
- **DO NOT** edit, create, or delete any tracked or untracked files inside \`${repoRoot}\` (except inside the dedicated evidence folder below).
- **DO NOT** invoke another cross-family verifier or \`agy --model\` on your own review—you ARE the cross-family verifier.
- **DO NOT** trust assumptions or author claims; verify directly from the running product, live probes, and code.
- **ALWAYS** stop any background server, watcher, or daemon you start before exiting so no orphan processes remain.`);

  sections.push(`# VERBATIM USER REQUEST
${userPrompt.trim()}`);

  if (parentReview) {
    sections.push(`# PRIOR VERIFIER FINDINGS TO RE-CHECK (Parent Review: ${parentReview.review_id})
This is **Round ${parentReview.round + 1}** verifying whether the prior blocking findings were resolved without introducing regressions.
Re-verify EVERY blocking finding below (including live product re-probes where applicable), and do a quick smoke check of the surrounding user journey.

\`\`\`markdown
${parentReview.reviewText.slice(0, 8000)}
\`\`\``);
  }

  const intakeLines = [];
  intakeLines.push(`- **Repository:** \`${repoRoot}\``);
  intakeLines.push(
    `- **Review Tier:** \`${tier}\` (${
      tier === 'quick'
        ? 'Fast Targeted Verification'
        : tierMeta.requireProductUse
          ? 'Live Product-Use Gate REQUIRED'
          : 'Library/Algorithm Verification'
    })`,
  );
  if (launchInfo) intakeLines.push(`- **How to Launch / Use the Product:** ${launchInfo}`);
  if (testCmd) intakeLines.push(`- **Project Test Command:** \`${testCmd}\``);
  if (invariantFiles.length > 0) {
    intakeLines.push(`- **Repository Invariants (read these first):** ${invariantFiles.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (images && images.length > 0) {
    intakeLines.push(`- **User Reference Images (inspect via \`read_file\`):** ${images.map((i) => `\`${i}\``).join(', ')}`);
  }
  const hasPreverifiedMedia = Array.isArray(preverifiedMedia) && preverifiedMedia.length > 0;
  if (hasPreverifiedMedia) {
    intakeLines.push(
      `- **Single-SHA Pre-Verified Product Captures (inspect in Pass 1 via \`read_file\` / \`VideoOptions\`):**\n${preverifiedMedia.map((p) => `  - \`${p}\``).join('\n')}`,
    );
  }
  intakeLines.push(`- **Dedicated Evidence Directory (write ALL temporary probe scripts, screenshots, and logs ONLY here—never in the repo root):** \`${evidenceDir}\``);
  if (astGraphCli) {
    intakeLines.push(`- **Code Navigation:** \`node ${astGraphCli} outline|symbol|refs|search|blast|tests <targets...> --workspace ${repoRoot}\``);
  }
  sections.push(`# CONTEXT-ZERO INTAKE\n${intakeLines.join('\n')}`);

  const buildScopeSection = (heading, allowInlineDiff) => {
    const scopeParts = [heading];
    if (diffStat) scopeParts.push(`**Diff stat (generated/lockfiles excluded):**\n\`\`\`\n${diffStat.trim()}\n\`\`\``);
    if (excludedGeneratedFiles > 0) {
      scopeParts.push(
        `_${excludedGeneratedFiles} generated/lockfile path(s) (dist/, build/, *.map, minified assets, lockfiles) were excluded from the diff snapshot; do not waste turns auditing generated output unless investigating a build defect._`,
      );
    }
    if (allowInlineDiff && diffPatch && diffPatch.length <= INLINE_DIFF_MAX_CHARS) {
      scopeParts.push(`**Filtered diff:**\n\`\`\`diff\n${diffPatch.trim()}\n\`\`\``);
    } else if (diffPatch && diffPath) {
      scopeParts.push(`**Filtered diff snapshot:** \`${diffPath}\` (${Math.ceil(diffPatch.length / 1024)} KB)`);
    }
    if (statusPorcelain) scopeParts.push(`**git status --short:**\n\`\`\`\n${statusPorcelain.trim().slice(0, 3000)}\n\`\`\``);
    return scopeParts.join('\n\n');
  };

  const preverifiedFastPathBlock = hasPreverifiedMedia
    ? `\n- **PRE-VERIFIED SINGLE-SHA MEDIA FAST-PATH:** Single-SHA pre-verified product captures are supplied above. Inspect every pre-verified capture via \`read_file\` (\`VideoOptions\` on videos) first, then run **ONE fast (\`<= 45 s\`) live sanity check** (saved in \`${evidenceDir}\`) to confirm live reproducibility—do **NOT** spend 7 minutes building new capture rigs from scratch.`
    : '';
  const pass1TimeBudgetDiscipline = `\n- **PASS-1 TIME-BUDGET DISCIPLINE (ANTI-TIMEOUT):** Cap Pass 1 strictly at **\`<= 150 s\` wall-clock** and **\`<= 12\` screenshots** max before moving to Pass 2 and emitting your final \`VERDICT:\` line (exceeding the \`480s\` session timeout triggers \`VERIFICATION_BLOCKED\`). Use bounded shell timeouts and reuse existing project scripts/tests instead of building heavy capture harnesses from scratch.`;

  const hasScope = Boolean(diffStat || statusPorcelain || diffPatch || excludedGeneratedFiles > 0);
  if (tier === 'quick' && hasScope) {
    sections.push(buildScopeSection('# WORKING TREE SCOPE POINTER', true));
  }
  if (tier === 'ui') {
    sections.push(`# PASS 1 (MANDATORY FIRST): USE THE PRODUCT LIKE A SUBSTANTIALLY IGNORANT FIRST-TIME USER
**CRITICAL ANTI-BIAS RULE:** Do **NOT** read source files, code comments, diffs, or internal design briefs until **AFTER** you have booted/inspected the product, reviewed screenshots/captures, and written down your raw first-impression critique! Reading developer comments biases reviewers into rationalizing jarring visual or UX blunders.${pass1TimeBudgetDiscipline}${preverifiedFastPathBlock}
1. ${hasPreverifiedMedia ? 'Inspect every single-SHA pre-verified capture above via `read_file`, and run ONE fast (`<= 45 s`) live sanity check against the app/launch command.' : 'Start the local app (or probe the provided live URL).'}
2. ${hasPreverifiedMedia ? `Save your fast live sanity-check output/frame into \`${evidenceDir}\` (\`<= 12\` screenshots total).` : `Capture live rendered screenshots (\`<= 12\` screenshots max) into \`${evidenceDir}\` (desktop/mobile for web apps; live 16:9 + 4:3 gameplay frames for games) across fresh + active states and reload persistence.`}
3. **Visually inspect every captured screenshot/video using \`read_file\` BEFORE looking at any source file**.
4. Judge ruthlessly from an ignorant first-time user's eyes:
   - **Literal What-I-See Test:** Name literally what every prominent foreground/midground/background object and UI element looks like without charitable developer excuses. Flag any bizarre foreground blockers, placeholder shapes, mismatched skies/lighting, sparse staging, or awkward UI conventions.
   - **First-5-second clarity & IA:** Does the active view immediately make sense? Do links/buttons go where a user expects?
   - **Visual craft & layout:** Any clipping, overflow, awkward spacing, wrong colors/states, stale copy, jargon, or clutter?
   - **Interaction & feel:** Does every clickable control actually work, give clear feedback, and complete the user's goal with zero console/network errors?`);
  } else if (tier === 'cli') {
    sections.push(`# PASS 1 (MANDATORY FIRST): USE THE CLI / TOOL LIKE A REAL USER
Before auditing internal code, **run the actual CLI, plugin, or documented commands verbatim**:${pass1TimeBudgetDiscipline}${preverifiedFastPathBlock}
1. Execute the real entrypoints, flags, \`--help\`, and any copyable quickstart commands from docs/UI in a clean shell (always pipe stdin or use \`< /dev/null\` / short timeouts so a command cannot hang).
2. Save real command transcripts/outputs to \`${evidenceDir}/cli-probe.log\`.
3. Verify exit codes, stdout/stderr clarity, error messages on bad input, and that every documented flag/route actually exists.`);
  } else if (tier === 'api') {
    sections.push(`# PASS 1 (MANDATORY FIRST): EXERCISE THE LIVE SERVICE
Before reading deep diffs, **start the real service (or hit the provided live URL)** and send real HTTP/RPC probes:${pass1TimeBudgetDiscipline}${preverifiedFastPathBlock}
1. Exercise the happy path end-to-end and verify persistence across reads/restarts.
2. Send malformed payloads, auth/cross-tenant probes, and path-traversal checks; save probe logs to \`${evidenceDir}/api-probe.log\`.`);
  } else if (tier === 'quick') {
    sections.push(`# PASS 1: FAST TARGETED CHECK (\`quick\` tier)
This is a small or low-risk change. Keep verification sharp and fast:
1. Audit the filtered diff above (or \`${diffPath || 'diff.patch'}\`) for logic bugs, off-by-one boundaries, regressions, error handling, and doc/test parity.
2. Run the provided test command (or one quick targeted command from launch info with \`< /dev/null\` and a short timeout) and save output to \`${evidenceDir}/quick-probe.log\`.
3. Do **NOT** write multiple exploratory benchmark scripts or compare against baseline checkouts unless reproducing a concrete defect.`);
  } else if (tier === 'recheck') {
    sections.push(`# PASS 1: LIVE RE-VERIFICATION OF PRIOR FIXES
Re-run live probes / Playwright screenshots (saved in \`${evidenceDir}\`) for every user-facing or runtime fix from the prior round. Do NOT approve runtime or UI fixes purely by reading source lines.`);
  } else {
    sections.push(`# PASS 1: REAL EXECUTION PROBE
Execute the touched library/algorithm via the native test runner and an independent adversarial repro script saved in \`${evidenceDir}\`.`);
  }

  if (tier !== 'quick' && hasScope) {
    sections.push(
      buildScopeSection(
        '# PASS 2 SCOPE POINTER (OPEN ONLY AFTER PASS 1 VISUAL INSPECTION)',
        tier !== 'ui',
      ),
    );
  }

  if (tier === 'quick') {
    sections.push(`# PASS 2: TARGETED REGRESSION CHECK
Focus strictly on the touched code and its immediate callers:
1. **Boundaries & error paths:** null/empty/zero/max inputs, symlinks/missing files, clean error exits.
2. **Regressions & leaks:** unintended side effects, unbounded loops/processes, or stale state.
3. **Doc-code-test parity:** confirm new flags/behavior match tests and docs, with zero mocks or silent fallbacks.`);
  } else {
    sections.push(`# PASS 2: ADVERSARIAL TECHNICAL AUDIT
Inspect the diff, callers, and run the project's automated test suite. Stress-test:
1. **Exact Boundaries:** off-by-one thresholds, empty/null/zero/max inputs, reload/restart persistence.
2. **Concurrency & State Races:** interleaved requests, duplicate clicks/retries, stale state, lock contention.
3. **Tenant / Auth / Scope Isolation:** cross-user, cross-tenant, CSRF, XSS, path confinement, spoofed headers.
4. **Malformed Inputs & Error Propagation:** invalid schemas/UTF-8, clean 4xx/typed errors, zero panics/500s.
5. **Zero-Mocks & Doc-Code-Test Parity:** no hardcoded fake data, silent fallbacks, dummy credentials, or stale docs/quickstarts.`);
  }

  sections.push(`# REQUIRED OUTPUT FORMAT (STRICT)
Your final response MUST start with one of these exact lines:
- \`VERDICT: APPROVED\`
- \`VERDICT: REWORK_REQUESTED\`
- \`VERDICT: VERIFICATION_BLOCKED\`

Followed by these exact markdown sections:
## Live Product Verification
- List exact commands/URLs run, user flows walked, and every screenshot or probe log saved in \`${evidenceDir}\` and inspected.
- If you could not run the live product, state why explicitly (and do NOT emit \`APPROVED\` for a user-facing change without live proof).

## Blocking Findings
### Product & UX
- Concrete user-facing defects (visual, IA, interaction, copy, missing flow) with reproduction steps and screenshot/file citations. Write \`None.\` if clean.
### Technical & Security
- Concrete code, data, concurrency, or security defects with exact \`file:///abs/path#Lstart-Lend\` citations and reproduction commands. Write \`None.\` if clean.

## Non-Blocking Notes
- Optional polish items that do not block approval.

## Unverified Gaps
- Anything you could not verify live (e.g., prod env vars, Safari/WebKit, external APIs).

End with: \`Author -> Verifier: ${authorFamily} -> ${verifierFamily} (${verifierModel})\``);

  return sections.join('\n\n---\n\n') + '\n';
}

export function parseVerdictFromMarkdown(text = '', { preOpus = false } = {}) {
  const s = String(text || '');
  if (preOpus) {
    const m = s.match(
      /^\s*(?:\*\*|#*\s*)?VERDICT:\s*(READY_FOR_OPUS|FIX_FIRST|APPROVED|REWORK_REQUESTED|VERIFICATION_BLOCKED)\b/im,
    );
    if (m) {
      const v = m[1].toUpperCase();
      if (v === 'APPROVED') return 'READY_FOR_OPUS';
      if (v === 'REWORK_REQUESTED') return 'FIX_FIRST';
      return v;
    }
    if (/\bFIX_FIRST\b|\bREWORK_REQUESTED\b/i.test(s)) return 'FIX_FIRST';
    if (/\bVERIFICATION_BLOCKED\b/i.test(s)) return 'VERIFICATION_BLOCKED';
    if (/\bnot\s+(?:yet\s+)?(?:APPROVED|READY_FOR_OPUS)\b|\bcannot\b.*\b(?:APPROVED|READY_FOR_OPUS)\b|\bREWORK\b/i.test(s)) {
      return 'FIX_FIRST';
    }
    return 'UNKNOWN';
  }
  // Opposite-family fail-closed parser: READY_FOR_OPUS must NEVER pass as APPROVED or exit 0.
  const m = s.match(/^\s*(?:\*\*|#*\s*)?VERDICT:\s*(APPROVED|REWORK_REQUESTED|VERIFICATION_BLOCKED|FIX_FIRST)\b/im);
  if (m) {
    const v = m[1].toUpperCase();
    return v === 'FIX_FIRST' ? 'REWORK_REQUESTED' : v;
  }
  if (/\bREWORK_REQUESTED\b|\bFIX_FIRST\b/i.test(s)) return 'REWORK_REQUESTED';
  if (/\bVERIFICATION_BLOCKED\b/i.test(s)) return 'VERIFICATION_BLOCKED';
  if (/\bnot\s+(?:yet\s+)?APPROVED\b|\bcannot\b.*\bAPPROVED\b|\bREWORK\b/i.test(s)) return 'REWORK_REQUESTED';
  return 'UNKNOWN';
}

export function checkCriticProof({ reviewText = '', resolvedImages = [], evidenceFiles = [] } = {}) {
  if (resolvedImages.length > 0 || evidenceFiles.length > 0) return true;
  const hasChecked = /##\s+Checked\b/i.test(reviewText || '');
  if (!hasChecked) return false;
  const body = (reviewText.split(/##\s+Checked\b/i)[1] || '').split(/\n##\s+/)[0].trim();
  const negationRx = /\b(did not|didn't|could not|couldn't|unable to|skipped|not run|not executed|never\b)\b/i;
  return body
    .split(/\r?\n/)
    .some(
      (line) =>
        !negationRx.test(line) &&
        /\b(node\s|--test|--help|pytest|vitest|cargo|go test|passed|exit\s*0|probe|screenshot|\.png|\.mp4|http:\/\/127\.0\.0\.1|https:\/\/|ran\b|executed|live\s+(?:cli|probe|run|capture))\b/i.test(
          line,
        ),
    );
}

export function checkProductProof({ tier, verdict, reviewText, evidenceFiles }) {
  const tierMeta = TIER_DEFAULTS[tier] || TIER_DEFAULTS.ui;
  const hasSection = /##\s+Live Product Verification/i.test(reviewText || '');
  const sectionBody = hasSection
    ? (reviewText.split(/##\s+Live Product Verification/i)[1] || '').split(/\n##\s+/)[0].trim()
    : '';
  const nonEmptyEvidenceFiles = (Array.isArray(evidenceFiles) ? evidenceFiles : []).filter((f) => {
    try {
      return fs.existsSync(f) ? fs.statSync(f).size > 0 : true;
    } catch {
      return false;
    }
  });
  const hasEvidenceFiles = nonEmptyEvidenceFiles.length > 0;
  // Require the ## Live Product Verification section in every case; stray evidence files alone never bypass it.
  const negationRx =
    /\b(did not|didn't|could not|couldn't|unable to|skipped|not run|not executed|never\b|was not|wasn't|weren't|no (?:live )?probe|without running)\b/i;
  const explicitlySkipped =
    !hasSection ||
    /^\s*(?:[-*]\s*)?(?:none\b|n\/a\b|did not (?:run|boot|probe|execute|test|verify)|could not (?:run|boot|probe|execute)|skipped\b|unable to run\b)/im.test(
      sectionBody,
    );
  const positiveEvidenceLine =
    hasSection &&
    sectionBody
      .split(/\r?\n/)
      .some(
        (line) =>
          !negationRx.test(line) &&
          /\b(playwright|chromium|screenshot|\.png|\.mp4|\.webm|curl|http:\/\/127\.0\.0\.1|https:\/\/|probe|clicked|rendered|executed|booted|live server|cli-probe|exit=0|passed|ran\b|imported|verified live)\b/i.test(
            line,
          ),
      );
  // Evidence files count only alongside a real positive verification line inside ## Live Product Verification.
  const productUsed =
    !explicitlySkipped &&
    positiveEvidenceLine &&
    (hasEvidenceFiles || sectionBody.length >= 40);
  const missingProofWarning =
    Boolean(tierMeta.requireProductUse) && verdict === 'APPROVED' && !productUsed;
  return { productUsed, hasSection, hasEvidenceFiles, missingProofWarning };
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const subcommand = args[0] && !args[0].startsWith('-') ? args.shift() : 'run';
  const envKeepRaw = process.env.CROSS_REVIEW_KEEP_MEDIA_ROUNDS;
  const envKeepNum = envKeepRaw !== undefined && envKeepRaw !== '' ? Number(envKeepRaw) : NaN;
  const defaultKeepMedia =
    Number.isInteger(envKeepNum) && envKeepNum >= 0 ? envKeepNum : DEFAULT_KEEP_MEDIA_ROUNDS;

  const opts = {
    repo: process.cwd(),
    explicitRepo: false,
    authorFamily: '',
    authorModel: '',
    authorConversation: '',
    tier: 'auto',
    prompt: '',
    promptFile: '',
    premise: '',
    launch: '',
    testCmd: '',
    rubric: '',
    parent: '',
    diffBase: 'HEAD',
    model: '',
    timeout: '',
    images: [],
    preverifiedMedia: [],
    reference: [],
    deltaFloor: DEFAULT_DELTA_FLOOR,
    explicitDeltaFloor: false,
    artifactDir: process.env.AGY_ARTIFACT_DIR || '',
    explicitArtifactDir: false,
    mediaDirs: [],
    keepMedia: defaultKeepMedia,
    noCompact: false,
    noSquash: false,
    squashWip: false,
    json: false,
    allWorktrees: false,
    globalLedger: DEFAULT_GLOBAL_LEDGER,
    sameFamily: false,
    dryRun: false,
    limit: 20,
    positional: [],
  };

  const BOOL_FLAGS = new Set([
    '--same-family',
    '--dry-run',
    '--no-compact',
    '--no-prune',
    '--no-squash',
    '--squash-wip',
    '--json',
    '--all-worktrees',
    '--help',
    '-h',
  ]);
  const FREE_TEXT_FLAGS = new Set(['--prompt', '-p', '--premise', '--launch', '--test-cmd', '--rubric']);

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    let a = raw;
    let inlineVal = null;
    if (raw.startsWith('--') && raw.includes('=')) {
      const eq = raw.indexOf('=');
      a = raw.slice(0, eq);
      inlineVal = raw.slice(eq + 1);
      if (BOOL_FLAGS.has(a)) {
        throw new Error(`Flag ${a} does not take a value`);
      }
    }
    const next = () => {
      let val;
      if (inlineVal !== null) {
        val = inlineVal;
      } else {
        if (i + 1 >= args.length) throw new Error(`Missing value for ${a}`);
        val = args[++i];
      }
      if (!FREE_TEXT_FLAGS.has(a) && (val === '' || val.startsWith('-'))) {
        throw new Error(`Missing or invalid value for ${a}: "${val}"`);
      }
      return val;
    };
    if (a === '--repo') {
      opts.repo = path.resolve(next());
      opts.explicitRepo = true;
    } else if (a === '--author-family') opts.authorFamily = next();
    else if (a === '--author-model') opts.authorModel = next();
    else if (a === '--author-conversation') opts.authorConversation = next();
    else if (a === '--tier') opts.tier = next().toLowerCase();
    else if (a === '--prompt' || a === '-p') opts.prompt = next();
    else if (a === '--prompt-file') opts.promptFile = path.resolve(next());
    else if (a === '--premise') opts.premise = next();
    else if (a === '--launch') opts.launch = next();
    else if (a === '--test-cmd') opts.testCmd = next();
    else if (a === '--rubric') {
      const rawRubric = next();
      const trimmedRubric = rawRubric.trim();
      if (!trimmedRubric || /^--[a-z][a-z0-9-]*(?:=|$)/i.test(trimmedRubric)) {
        throw new Error(`Missing or invalid value for --rubric: "${rawRubric}"`);
      }
      opts.rubric = rawRubric;
    }
    else if (a === '--parent') opts.parent = next();
    else if (a === '--diff-base') opts.diffBase = next();
    else if (a === '--model') opts.model = next();
    else if (a === '--timeout') opts.timeout = next();
    else if (a === '--images') {
      opts.images.push(...next().split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a === '--preverified-media') {
      opts.preverifiedMedia.push(...next().split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a === '--reference') {
      opts.reference.push(...next().split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a === '--delta-floor') {
      const rawDf = next();
      const parsedDf = Number(rawDf);
      if (!Number.isFinite(parsedDf) || parsedDf < 0) {
        throw new Error(`Invalid --delta-floor value: ${rawDf} (expected non-negative number)`);
      }
      opts.deltaFloor = parsedDf;
      opts.explicitDeltaFloor = true;
    } else if (a === '--artifact-dir') {
      opts.artifactDir = path.resolve(next());
      opts.explicitArtifactDir = true;
    } else if (a === '--media-dir') {
      const vals = next().split(',').map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(p));
      opts.mediaDirs.push(...vals);
    } else if (a === '--keep-media') {
      const rawVal = next();
      const parsed = Number(rawVal);
      if (!/^\d+$/.test(rawVal) || !Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid --keep-media value: ${rawVal} (expected non-negative integer)`);
      }
      opts.keepMedia = parsed;
    } else if (a === '--no-compact' || a === '--no-prune') opts.noCompact = true;
    else if (a === '--no-squash') opts.noSquash = true;
    else if (a === '--squash-wip') opts.squashWip = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--all-worktrees') opts.allWorktrees = true;
    else if (a === '--global-ledger') opts.globalLedger = path.resolve(next());
    else if (a === '--limit') {
      const rawLim = next();
      const parsedLim = Number(rawLim);
      if (!/^\d+$/.test(rawLim) || parsedLim <= 0) {
        throw new Error(`Invalid --limit value: ${rawLim}`);
      }
      opts.limit = parsedLim;
    } else if (a === '--same-family') opts.sameFamily = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (raw.startsWith('-')) {
      throw new Error(`Unknown option: ${raw}`);
    } else opts.positional.push(raw);
  }
  if (!opts.help && subcommand !== 'help') {
    if (opts.preverifiedMedia.length > 0 && subcommand !== 'run') {
      throw new Error(
        `--preverified-media is only supported on the "run" subcommand (got "${subcommand}"; use --images on "critic" or "blind")`,
      );
    }
    if (opts.reference.length > 0 && subcommand !== 'critic') {
      throw new Error(`--reference is only supported on the "critic" subcommand (got "${subcommand}")`);
    }
    if (opts.explicitDeltaFloor && subcommand !== 'critic') {
      throw new Error(`--delta-floor is only supported on the "critic" subcommand (got "${subcommand}")`);
    }
  }
  return { subcommand, opts };
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const rows = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      // skip corrupt line
    }
  }
  return rows;
}

function appendJsonl(filePath, record) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

function printUsage() {
  console.log(`Usage:
  node cross-review.mjs critic --repo <dir> --author-family <gemini|claude> [--images "<p1,p2>"] [--launch "<cmd|url>"] [options]
  node cross-review.mjs run --repo <dir> --author-family <gemini|claude> --prompt "<verbatim user request>" [options]
  node cross-review.mjs blind --author-family <gemini|claude> --premise "<1-sentence plain-English genre premise>" --images "<p1,p2>" [--same-family] [options]
  node cross-review.mjs prune --repo <dir> [--keep-media 3] [--artifact-dir <dir>] [--media-dir <d1,d2>] [--squash-wip] [--dry-run] [--json]
  node cross-review.mjs history [--repo <dir>] [--all-worktrees] [--limit 20]
  node cross-review.mjs show <review_id> [--repo <dir>]

Options (critic / run / blind / prune):
  --tier <auto|quick|ui|api|cli|lib|recheck|blind>
                                         Review tier for \`run\` (default: auto, selects quick/lib/surface by non-generated diff size)
  --same-family                          (\`blind\` only) Run Pre-Opus blind critic on same-family frontier instead of burning opposite-family Opus quota during iterative polish
  --premise "<1-sentence premise>"       Plain-English user premise for structurally ignorant blind review (zero code/jargon)
  --launch "<cmd or URL>"                How the verifier/critic boots or opens the product
  --test-cmd "<cmd>"                     Exact native test command
  --rubric "<path or inline criteria>"   (\`critic\` only) Explicit rubric file or concise criteria (overrides auto-detected repo rubrics)
  --author-model "<slug>"                Author model name for lineage metadata
  --author-conversation "<cid>"          Author conversation ID for conversation:// lineage
  --parent "<review_id>"                 Parent review_id for Round 2+ rework re-verification
  --diff-base "<git-ref>"                Git base for diff snapshot (default: HEAD)
  --model "<slug>"                       Explicit frontier model override (opposite-family on \`run\`/\`blind\`; same-family on \`critic\`/\`blind --same-family\`)
  --timeout "<duration>"                 Override timeout (e.g. 300s / 480s)
  --images "<p1,p2>"                     Comma-separated rendered screenshot/video paths
  --preverified-media "<p1,p2>"          (\`run\` only) Single-SHA pre-verified product captures so Pass 1 inspects them + runs ONE <=45s live sanity check
  --reference "<p1,p2>"                  (\`critic\` only) Comma-separated or repeatable reference anchor image/video paths for side-by-side comparison
  --delta-floor <N>                      (\`critic\` only) Minimum Round 2+ score improvement before flagging UPSTREAM_PIVOT_REQUIRED (default: ${DEFAULT_DELTA_FLOOR})
  --artifact-dir "<dir>"                 Optional conversation artifact dir to mirror review.md and prune old round videos/frames
  --media-dir "<d1,d2>"                  Additional generated capture/media dir(s) to prune superseded round videos & raw frame dumps
  --keep-media <N>                       Keep heavy media/videos for the most recent N rounds (default: ${DEFAULT_KEEP_MEDIA_ROUNDS}, env: CROSS_REVIEW_KEEP_MEDIA_ROUNDS)
  --no-compact                           Skip automatic post-critic worktree compression and media retention pruning
  --no-squash                            Skip automatic FIX_FIRST WIP commit squashing in linked worktrees (preserves multi-commit branch history)
  --squash-wip                           (\`prune\`) Squash unpushed local WIP commits in a clean linked worktree down to 1 checkpoint commit
  --json                                 (\`prune\`) Emit machine-readable JSON compaction report
  --dry-run                              Preview without calling agy or deleting/squashing files`);
}

function formatBytesCompact(bytes = 0) {
  const b = Number(bytes) || 0;
  if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MiB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KiB`;
  return `${b} B`;
}

function measureTreeBytes(targetPath, maxEntries = 200_000) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch {
    return { bytes: 0, files: 0 };
  }
  if (st.isSymbolicLink()) return { bytes: 0, files: 1 };
  if (st.isFile()) return { bytes: st.size, files: 1 };
  if (!st.isDirectory()) return { bytes: 0, files: 0 };

  let bytes = 0;
  let files = 0;
  let seen = 0;
  const stack = [targetPath];
  while (stack.length > 0 && seen < maxEntries) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      seen += 1;
      if (seen > maxEntries) break;
      if (ent.isSymbolicLink()) {
        files += 1;
        continue;
      }
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        files += 1;
        try {
          bytes += fs.lstatSync(full).size;
        } catch {
          // ignore race
        }
      }
    }
  }
  return { bytes, files };
}

function readRunManifestMeta(runDir, dirName) {
  const manifestPath = path.join(runDir, 'manifest.json');
  let isDryRun = false;
  let repoRootKey = null;
  try {
    if (fs.existsSync(manifestPath)) {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      isDryRun = Boolean(m?.dry_run);
      if (typeof m?.repo_root === 'string' && m.repo_root.trim()) {
        repoRootKey = canonicalizePath(m.repo_root.trim());
      }
      const parsed = Date.parse(m?.created_at || '');
      if (Number.isFinite(parsed)) return { sortMs: parsed, isDryRun, repoRootKey };
    }
  } catch {
    // fallback to dirName / mtime
  }
  const m = String(dirName).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/);
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return { sortMs: parsed, isDryRun, repoRootKey };
  }
  try {
    return { sortMs: fs.lstatSync(runDir).mtimeMs, isDryRun, repoRootKey };
  } catch {
    return { sortMs: 0, isDryRun, repoRootKey };
  }
}

/**
 * Classifies a video filename into its normalized feedback-round series key, suffix kind
 * (`'round' | 'timestamp' | 'none'`), and round tuple so multi-round playthrough videos
 * (e.g. `foo_p14.mp4`, `foo_p15.mp4`, `foo_pass9.mp4`, `foo_r10.mp4`, `foo_20261226T185905Z.mp4`)
 * can be retained to the newest K rounds per series without conflating canonical videos or
 * mixing timestamp and round-number spaces.
 */
export function classifyVideoSeries(filePath) {
  const base = path.basename(String(filePath || ''));
  const ext = path.extname(base).toLowerCase();
  const isVideo = VIDEO_EXT_RE.test(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  if (!isVideo) {
    return {
      isVideo: false,
      seriesKey: stem.toLowerCase(),
      suffixKind: 'none',
      roundTuple: [],
      hasRoundSuffix: false,
      base,
    };
  }

  // Match unambiguous trailing round/pass/version markers: full words (pass, round, rev, iter, wave,
  // run, attempt, try) OR short `_r<N>` / `_v<N>` (capped < 240 so resolution/width markers never match).
  // Deliberately excludes bare `_p<N>` (conflicts with player numbers p1..p4) and `_w<N>` (pixel widths w480..w1920).
  const roundMatch = stem.match(
    /^(.+?)[_-](pass|round|rev|iter|wave|run|attempt|try|r|v)[_-]?(\d+(?:[_-]\d+)*)$/i,
  );
  if (roundMatch) {
    const marker = roundMatch[2].toLowerCase();
    const seriesKey = roundMatch[1].replace(/[_-]+$/, '').toLowerCase();
    const roundTuple = roundMatch[3]
      .split(/[_-]+/)
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n));
    const isShortMarkerHighNum = (marker === 'r' || marker === 'v') && (roundTuple[0] ?? 0) >= 240;
    if (!isShortMarkerHighNum) {
      return {
        isVideo: true,
        seriesKey: seriesKey || stem.toLowerCase(),
        suffixKind: 'round',
        roundTuple,
        hasRoundSuffix: true,
        base,
      };
    }
  }

  // Match trailing ISO timestamps like _20261226T185905Z or _2026-12-26_18-59-05
  const tsMatch = stem.match(
    /^(.+?)[_-](\d{4})-?(\d{2})-?(\d{2})[T_-]?(\d{2})[-:]?(\d{2})[-:]?(\d{2})Z?$/i,
  );
  if (tsMatch) {
    const seriesKey = tsMatch[1].replace(/[_-]+$/, '').toLowerCase();
    const roundTuple = tsMatch.slice(2, 8).map((n) => Number(n));
    return {
      isVideo: true,
      seriesKey: seriesKey || stem.toLowerCase(),
      suffixKind: 'timestamp',
      roundTuple,
      hasRoundSuffix: true,
      base,
    };
  }

  return {
    isVideo: true,
    seriesKey: stem.toLowerCase(),
    suffixKind: 'none',
    roundTuple: [],
    hasRoundSuffix: false,
    base,
  };
}

function compareRoundEntriesDesc(a, b) {
  const ta = a.roundTuple || [];
  const tb = b.roundTuple || [];
  if (ta.length > 0 && tb.length > 0) {
    const len = Math.max(ta.length, tb.length);
    for (let i = 0; i < len; i++) {
      const diff = (tb[i] ?? 0) - (ta[i] ?? 0);
      if (diff !== 0) return diff;
    }
  } else if (ta.length > 0 !== tb.length > 0) {
    return tb.length - ta.length;
  }
  const mDiff = (b.mtimeMs || 0) - (a.mtimeMs || 0);
  if (mDiff !== 0) return mDiff;
  return String(b.filePath).localeCompare(String(a.filePath));
}

/**
 * Prunes heavy media, frame dumps, capture dirs, and probe scratch subdirs inside
 * `<repo>/.cross-reviews/runs/` for runs older than the most recent `keepMediaRounds`,
 * while preserving `manifest.json`, `review.md`, `brief.md`, `index.jsonl`, and small text logs.
 */
export function pruneCrossReviews(
  repoRoot,
  { keepMediaRounds = DEFAULT_KEEP_MEDIA_ROUNDS, protectedRunIds = [], dryRun = false } = {},
) {
  const absRepo = path.resolve(repoRoot);
  const keepCount =
    Number.isInteger(keepMediaRounds) && keepMediaRounds >= 0 ? keepMediaRounds : DEFAULT_KEEP_MEDIA_ROUNDS;
  const storage = resolveDurableReviewsRoot(absRepo, { createSymlink: false });
  const candidateRunsDirs = [];
  const seenRunsReal = new Set();
  for (const root of storage.readRoots) {
    const rd = path.join(root, 'runs');
    if (!fs.existsSync(rd)) continue;
    const realRd = safeRealpath(rd);
    if (seenRunsReal.has(realRd)) continue;
    seenRunsReal.add(realRd);
    candidateRunsDirs.push(rd);
  }
  const protectedSet = new Set((protectedRunIds || []).filter(Boolean));
  const result = {
    repoRoot: absRepo,
    dryRun: Boolean(dryRun),
    keepMediaRounds: keepCount,
    totalRuns: 0,
    keptRuns: 0,
    prunedRuns: 0,
    removedFiles: 0,
    removedDirs: 0,
    reclaimedBytes: 0,
    details: [],
  };

  if (candidateRunsDirs.length === 0) return result;

  const runs = [];
  const seenRunIds = new Set();
  for (const runsDir of candidateRunsDirs) {
    let entries;
    try {
      entries = fs.readdirSync(runsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (seenRunIds.has(ent.name)) continue;
      seenRunIds.add(ent.name);
      const runDir = path.join(runsDir, ent.name);
      const meta = readRunManifestMeta(runDir, ent.name);
      runs.push({
        id: ent.name,
        runDir,
        sortMs: meta.sortMs,
        isDryRun: meta.isDryRun,
        repoRootKey: meta.repoRootKey,
      });
    }
  }
  runs.sort((a, b) => b.sortMs - a.sortMs || b.id.localeCompare(a.id));
  result.totalRuns = runs.length;

  // Only real (non-dry_run) review runs consume `keepMediaRounds` keep slots so repeated
  // `--dry-run` invocations can never evict evidence from actual review rounds.
  // Bucket retention slots per canonical `repo_root` so concurrent worktrees sharing or aggregated
  // across `<gitCommonDir>/cross-reviews` never evict each other's active `keepMediaRounds` evidence.
  const defaultBucketKey = canonicalizePath(absRepo);
  const keptRealRunsByBucket = new Map();
  for (let idx = 0; idx < runs.length; idx++) {
    const run = runs[idx];
    const bucketKey = run.repoRootKey || defaultBucketKey;
    const keptInBucket = keptRealRunsByBucket.get(bucketKey) || 0;
    if (protectedSet.has(run.id)) {
      result.keptRuns += 1;
      if (!run.isDryRun) keptRealRunsByBucket.set(bucketKey, keptInBucket + 1);
      continue;
    }
    if (run.isDryRun) {
      continue;
    }
    if (keptInBucket < keepCount) {
      result.keptRuns += 1;
      keptRealRunsByBucket.set(bucketKey, keptInBucket + 1);
      continue;
    }

    const evidenceDir = path.join(run.runDir, 'evidence');
    if (!fs.existsSync(evidenceDir)) continue;
    let evStat;
    try {
      evStat = fs.lstatSync(evidenceDir);
    } catch {
      continue;
    }
    if (!evStat.isDirectory() || evStat.isSymbolicLink()) continue;

    let runRemovedFiles = 0;
    let runRemovedDirs = 0;
    let runReclaimedBytes = 0;
    const removedSamples = [];

    const pruneEvidenceDir = (dirPath, isTopLevel) => {
      let children;
      try {
        children = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const child of children) {
        if (child.name === '.pruned.json') continue;
        const full = path.join(dirPath, child.name);
        if (child.isSymbolicLink()) {
          if (!dryRun) {
            try {
              fs.unlinkSync(full);
            } catch {
              // ignore
            }
          }
          runRemovedFiles += 1;
          continue;
        }
        if (child.isDirectory()) {
          if (HEAVY_EVIDENCE_DIR_RE.test(child.name)) {
            const m = measureTreeBytes(full);
            runReclaimedBytes += m.bytes;
            runRemovedFiles += m.files;
            runRemovedDirs += 1;
            if (removedSamples.length < 25) removedSamples.push(`${path.relative(evidenceDir, full)}/`);
            if (!dryRun) {
              try {
                fs.rmSync(full, { recursive: true, force: true });
              } catch {
                // ignore
              }
            }
            continue;
          }
          pruneEvidenceDir(full, false);
          try {
            const rem = fs.readdirSync(full);
            if (rem.length === 0) {
              runRemovedDirs += 1;
              if (!dryRun) fs.rmdirSync(full);
            }
          } catch {
            // ignore
          }
          continue;
        }
        if (!child.isFile()) continue;
        let fst;
        try {
          fst = fs.lstatSync(full);
        } catch {
          continue;
        }
        const isMedia = MEDIA_EXT_RE.test(child.name);
        const isOversized = fst.size > EVIDENCE_MAX_PRESERVE_BYTES;
        if (isMedia || isOversized || (!isTopLevel && fst.size > 512 * 1024)) {
          runReclaimedBytes += fst.size;
          runRemovedFiles += 1;
          if (removedSamples.length < 25) removedSamples.push(path.relative(evidenceDir, full));
          if (!dryRun) {
            try {
              fs.unlinkSync(full);
            } catch {
              // ignore
            }
          }
        }
      }
    };

    pruneEvidenceDir(evidenceDir, true);

    if (runRemovedFiles > 0 || runRemovedDirs > 0) {
      result.prunedRuns += 1;
      result.removedFiles += runRemovedFiles;
      result.removedDirs += runRemovedDirs;
      result.reclaimedBytes += runReclaimedBytes;
      result.details.push({
        review_id: run.id,
        removed_files: runRemovedFiles,
        removed_dirs: runRemovedDirs,
        reclaimed_bytes: runReclaimedBytes,
        samples: removedSamples,
      });
      if (!dryRun) {
        const stubPath = path.join(evidenceDir, '.pruned.json');
        try {
          fs.writeFileSync(
            stubPath,
            JSON.stringify(
              {
                pruned_at: new Date().toISOString(),
                keep_media_rounds: keepCount,
                removed_files: runRemovedFiles,
                removed_dirs: runRemovedDirs,
                reclaimed_bytes: runReclaimedBytes,
                samples: removedSamples,
              },
              null,
              2,
            ) + '\n',
            'utf8',
          );
        } catch {
          // ignore
        }
      }
    }
  }

  return result;
}

const ALLOWED_REPO_ARTIFACT_TOP_DIRS = new Set(['artifacts', '.cross-reviews', 'tmp', '.tmp', 'out']);

function findEnclosingGitRepo(realDir) {
  const parts = realDir.split(path.sep);
  for (let i = parts.length; i >= 1; i--) {
    const candidate = parts.slice(0, i).join(path.sep) || path.sep;
    if (fs.existsSync(path.join(candidate, '.git'))) {
      return candidate;
    }
  }
  return null;
}

function hasAnyGitTrackedFiles(repoRoot, targetDir) {
  const rel = path.relative(repoRoot, targetDir);
  if (!rel || rel.startsWith('..')) return true;
  const res = spawnSync('git', ['-C', repoRoot, 'ls-files', '--', rel], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  // Fail closed if git cannot confirm zero tracked files
  if (res.status !== 0) return true;
  return res.stdout.trim().length > 0;
}

function isUnsafeMediaScanRoot(absDir) {
  const real = safeRealpath(absDir);
  const rawHome = os.homedir();
  const home = rawHome ? safeRealpath(rawHome) : '';
  const rawTmp = os.tmpdir();
  const tmp = rawTmp ? safeRealpath(rawTmp) : '';
  const parsed = path.parse(real);
  if (real === parsed.root || (home && real === home) || (tmp && real === tmp) || real === '/tmp' || real === '/private/tmp') {
    return true;
  }
  const enclosingRepo = findEnclosingGitRepo(real);
  if (enclosingRepo) {
    if (safeRealpath(enclosingRepo) === real) return true;
    const top = path.relative(enclosingRepo, real).split(path.sep)[0] || '';
    if (!ALLOWED_REPO_ARTIFACT_TOP_DIRS.has(top)) return true;
    if (hasAnyGitTrackedFiles(enclosingRepo, real)) return true;
  }
  return false;
}

function isRawFrameDumpDir(dirPath, protectedRealSet, { hasEncodedVideo = false } = {}) {
  if (!hasEncodedVideo) return false;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  let frameFiles = 0;
  for (const ent of entries) {
    if (RAW_FRAME_ALLOWED_SIDECAR_RE.test(ent.name)) continue;
    // Reject any dotfile (except .DS_Store), symlink, or nested directory
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || ent.isDirectory()) return false;
    if (!ent.isFile()) return false;
    const full = path.join(dirPath, ent.name);
    if (protectedRealSet.has(safeRealpath(full))) return false;
    // Strictly allow ONLY sequential raw frame images (zero .mp4, manifest.json, code, etc.)
    if (!RAW_FRAME_FILE_RE.test(ent.name)) return false;
    frameFiles += 1;
  }
  if (frameFiles < RAW_FRAME_DIR_MIN_FILES) return false;
  const realDir = safeRealpath(dirPath);
  const enclosingRepo = findEnclosingGitRepo(realDir);
  if (enclosingRepo && hasAnyGitTrackedFiles(enclosingRepo, realDir)) return false;
  return true;
}

/**
 * Inspects generated media/capture/artifact directories and:
 *   1. Removes intermediate raw frame-dump directories (strictly >= 12 sequential `frame_XXXX.{png,jpg,...}`
 *      with zero videos/manifests/code/tracked files, and ONLY when an encoded video exists)
 *   2. Removes leftover raw `.avi` capture intermediates (`raw_seg_*.avi`, `movie_raw*.avi`, `capture_raw*.avi`,
 *      or `<stem>.avi` with a matching same-stem `<stem>.mp4` in the same directory)
 *   3. Retains only the most recent `keepVideos` (default 3) round-versioned videos per `(dir, series, suffixKind)`,
 *      never removing canonical un-suffixed videos, protected paths, or unrelated videos.
 */
export function pruneGeneratedMediaAssets(
  dirs = [],
  { keepVideos = DEFAULT_KEEP_MEDIA_ROUNDS, protectedPaths = [], skipSubpaths = [], dryRun = false } = {},
) {
  const keepCount =
    Number.isInteger(keepVideos) && keepVideos >= 0 ? keepVideos : DEFAULT_KEEP_MEDIA_ROUNDS;
  const protectedRealSet = new Set(
    (protectedPaths || []).filter(Boolean).map((p) => safeRealpath(path.resolve(p))),
  );
  const skipRealList = (skipSubpaths || []).filter(Boolean).map((p) => safeRealpath(path.resolve(p)));
  const isSkippedSubpath = (realPath) =>
    skipRealList.some((sp) => realPath === sp || realPath.startsWith(`${sp}${path.sep}`));

  const result = {
    dryRun: Boolean(dryRun),
    keepVideos: keepCount,
    scannedDirs: [],
    skippedUnsafeDirs: [],
    removedVideos: [],
    keptVideos: [],
    removedFrameDirs: [],
    removedIntermediates: [],
    reclaimedBytes: 0,
  };

  const SKIP_SUBDIRS = new Set([
    '.git',
    'node_modules',
    'target',
    '.godot',
    '.ast-graph',
    '.system_generated',
    '.tempmediaStorage',
    '.user_uploaded',
    'cross-reviews',
    '.cross-reviews',
  ]);

  const uniqueDirs = [...new Set((dirs || []).filter(Boolean).map((d) => path.resolve(d)))];
  const safeRoots = [];
  for (const rootDir of uniqueDirs) {
    if (!fs.existsSync(rootDir)) continue;
    let st;
    try {
      st = fs.lstatSync(rootDir);
    } catch {
      continue;
    }
    if (isUnsafeMediaScanRoot(rootDir)) {
      result.skippedUnsafeDirs.push(rootDir);
      continue;
    }
    if (st.isSymbolicLink()) {
      result.skippedUnsafeDirs.push(rootDir);
      continue;
    }
    if (!st.isDirectory()) continue;
    safeRoots.push(rootDir);
    result.scannedDirs.push(rootDir);
  }

  // Detect whether any real, non-empty encoded (non-.avi) video exists in protectedPaths or scanned roots
  const ENCODED_VIDEO_RE = /\.(?:mp4|mov|webm|mkv|m4v)$/i;
  const isNonEmptyFile = (filePath) => {
    try {
      const fst = fs.statSync(filePath);
      return fst.isFile() && fst.size > 0;
    } catch {
      return false;
    }
  };
  const protectedVideoParentRealSet = new Set();
  let hasProtectedEncodedVideo = false;
  for (const p of protectedPaths || []) {
    if (!p || !ENCODED_VIDEO_RE.test(p)) continue;
    const abs = path.resolve(p);
    if (!isNonEmptyFile(abs)) continue;
    hasProtectedEncodedVideo = true;
    protectedVideoParentRealSet.add(safeRealpath(path.dirname(abs)));
    protectedVideoParentRealSet.add(safeRealpath(path.dirname(safeRealpath(abs))));
  }
  let globalHasEncodedVideo = hasProtectedEncodedVideo;
  if (!globalHasEncodedVideo) {
    const probeHasEncoded = (dir, depth) => {
      if (depth > 3 || globalHasEncodedVideo) return;
      let ents;
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        if (e.isFile() && ENCODED_VIDEO_RE.test(e.name) && isNonEmptyFile(path.join(dir, e.name))) {
          globalHasEncodedVideo = true;
          return;
        }
        if (e.isDirectory() && !SKIP_SUBDIRS.has(e.name)) {
          probeHasEncoded(path.join(dir, e.name), depth + 1);
        }
      }
    };
    for (const r of safeRoots) probeHasEncoded(r, 0);
  }

  const videosByDirSeries = new Map();

  for (const rootDir of safeRoots) {
    if (isSkippedSubpath(safeRealpath(rootDir))) continue;
    // Allow directly passed raw frame-dump directories (e.g. `--media-dir /tmp/pp15_frames`)
    // when an encoded video exists in protectedPaths or sibling scanned roots.
    if (isRawFrameDumpDir(rootDir, protectedRealSet, { hasEncodedVideo: globalHasEncodedVideo })) {
      const m = measureTreeBytes(rootDir);
      result.removedFrameDirs.push({ path: rootDir, files: m.files, bytes: m.bytes });
      result.reclaimedBytes += m.bytes;
      if (!dryRun) {
        try {
          fs.rmSync(rootDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
      continue;
    }

    const walk = (curDir, depth) => {
      if (depth > 3) return;
      if (isSkippedSubpath(safeRealpath(curDir))) return;
      let entries;
      try {
        entries = fs.readdirSync(curDir, { withFileTypes: true });
      } catch {
        return;
      }

      const hasSiblingEncodedVideo = entries.some(
        (e) =>
          !e.name.startsWith('.') &&
          !e.isSymbolicLink() &&
          e.isFile() &&
          ENCODED_VIDEO_RE.test(e.name) &&
          isNonEmptyFile(path.join(curDir, e.name)),
      );
      const hasCurDirEncodedVideo =
        hasSiblingEncodedVideo || protectedVideoParentRealSet.has(safeRealpath(curDir));
      const mp4Stems = new Set(
        entries
          .filter(
            (e) =>
              !e.name.startsWith('.') &&
              !e.isSymbolicLink() &&
              e.isFile() &&
              /\.mp4$/i.test(e.name) &&
              isNonEmptyFile(path.join(curDir, e.name)),
          )
          .map((e) => e.name.slice(0, -4).toLowerCase()),
      );

      for (const ent of entries) {
        if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue;
        const full = path.join(curDir, ent.name);
        const realFull = safeRealpath(full);
        if (isSkippedSubpath(realFull)) continue;

        if (ent.isDirectory()) {
          if (SKIP_SUBDIRS.has(ent.name)) continue;
          if (
            isRawFrameDumpDir(full, protectedRealSet, {
              hasEncodedVideo: hasCurDirEncodedVideo,
            })
          ) {
            const m = measureTreeBytes(full);
            result.removedFrameDirs.push({ path: full, files: m.files, bytes: m.bytes });
            result.reclaimedBytes += m.bytes;
            if (!dryRun) {
              try {
                fs.rmSync(full, { recursive: true, force: true });
              } catch {
                // ignore
              }
            }
            continue;
          }
          walk(full, depth + 1);
          continue;
        }

        if (!ent.isFile()) continue;

        // Remove leftover raw `.avi` capture intermediates ONLY if explicit temp prefix OR matching <same-stem>.mp4 exists
        if (/\.avi$/i.test(ent.name) && !protectedRealSet.has(realFull)) {
          const aviStem = ent.name.slice(0, -4).toLowerCase();
          const isExplicitTempAvi = /^(?:raw_seg_|movie_raw|capture_raw)/i.test(ent.name);
          const hasMatchingMp4 = mp4Stems.has(aviStem);
          if (isExplicitTempAvi || hasMatchingMp4) {
            let sz = 0;
            try {
              sz = fs.lstatSync(full).size;
            } catch {
              // ignore
            }
            result.removedIntermediates.push({ path: full, bytes: sz });
            result.reclaimedBytes += sz;
            if (!dryRun) {
              try {
                fs.unlinkSync(full);
              } catch {
                // ignore
              }
            }
            continue;
          }
        }

        const cls = classifyVideoSeries(full);
        if (!cls.isVideo) continue;
        // Canonical un-suffixed videos are NEVER pruned as round duplicates
        if (!cls.hasRoundSuffix) {
          result.keptVideos.push(full);
          continue;
        }

        let fst;
        try {
          fst = fs.lstatSync(full);
        } catch {
          continue;
        }
        const bucketKey = `${curDir}\0${cls.seriesKey}\0${cls.suffixKind}`;
        const list = videosByDirSeries.get(bucketKey) || [];
        list.push({
          filePath: full,
          realPath: realFull,
          seriesKey: cls.seriesKey,
          suffixKind: cls.suffixKind,
          roundTuple: cls.roundTuple,
          hasRoundSuffix: cls.hasRoundSuffix,
          mtimeMs: fst.mtimeMs,
          bytes: fst.size,
          protected: protectedRealSet.has(realFull),
        });
        videosByDirSeries.set(bucketKey, list);
      }
    };

    walk(rootDir, 0);
  }

  for (const list of videosByDirSeries.values()) {
    if (list.length <= keepCount) {
      for (const item of list) result.keptVideos.push(item.filePath);
      continue;
    }
    list.sort(compareRoundEntriesDesc);
    let kept = 0;
    for (const item of list) {
      if (item.protected || kept < keepCount) {
        result.keptVideos.push(item.filePath);
        kept += 1;
      } else {
        result.removedVideos.push({ path: item.filePath, bytes: item.bytes });
        result.reclaimedBytes += item.bytes;
        if (!dryRun) {
          try {
            fs.unlinkSync(item.filePath);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return result;
}

function hasCertifiedCommitProvenance(toplevel, commitShas = []) {
  const shas = (commitShas || [])
    .map((s) => String(s || '').trim().toLowerCase())
    .filter((s) => s.length >= 7);
  if (shas.length === 0) return null;
  const matchesAnySha = (raw) => {
    const cand = String(raw || '').trim().toLowerCase();
    if (cand.length < 7) return false;
    return shas.some((full) => full.startsWith(cand) || cand.startsWith(full));
  };
  const storage = resolveDurableReviewsRoot(toplevel, { createSymlink: false });
  for (const reviewsDir of storage.readRoots) {
    const indexPath = path.join(reviewsDir, 'index.jsonl');
    if (!fs.existsSync(indexPath)) continue;
    const rows = readJsonl(indexPath);
    for (const row of rows) {
      const v = String(row?.verdict || '').toUpperCase();
      if (v !== 'READY_FOR_OPUS' && v !== 'APPROVED') continue;
      if (matchesAnySha(row?.git_head)) {
        return 'certified_review_head_protected';
      }
    }
  }
  const ratingsDir = path.join(toplevel, 'artifacts', 'ratings');
  if (fs.existsSync(ratingsDir)) {
    try {
      for (const ent of fs.readdirSync(ratingsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        for (const rel of ['telemetry.json', path.join('evidence', 'telemetry.json')]) {
          const tp = path.join(ratingsDir, ent.name, rel);
          if (!fs.existsSync(tp)) continue;
          try {
            const t = JSON.parse(fs.readFileSync(tp, 'utf8'));
            const gc =
              t?.gitCommit || t?.commitSha || t?.provenance?.gitCommit || t?.provenance?.commitSha || '';
            if (matchesAnySha(gc)) {
              return 'certified_capture_head_protected';
            }
          } catch {
            // ignore malformed telemetry
          }
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Safely compresses a linked worktree's git state to the latest:
 *   - When `allowSquash` is true, collapses unpushed local WIP commits on a clean linked
 *     worktree feature branch down to 1 checkpoint commit on top of merge-base (verifying
 *     exact `HEAD^{tree}` preservation and rolling back atomically on any failure).
 *   - Rejects primary checkouts, submodules, protected/detached branches, dirty trees,
 *     in-progress merges/rebases, merge commits, pushed/tagged/stacked-branch commits,
 *     and `READY_FOR_OPUS`/`APPROVED`/capture-certified `HEAD` SHAs.
 *   - Runs non-destructive `git gc --auto --quiet`.
 */
export function compressWorktreeGit(repoRoot, { allowSquash = false, baseBranch = '', dryRun = false } = {}) {
  const absRepo = path.resolve(repoRoot);
  const report = {
    repoRoot: absRepo,
    dryRun: Boolean(dryRun),
    isLinkedWorktree: false,
    branch: null,
    squashAction: 'skipped',
    squashReason: null,
    commitsBefore: 0,
    headBefore: null,
    headAfter: null,
    gcRan: false,
  };

  const runGit = (args, { timeout = 30_000, cwd = absRepo, input = undefined } = {}) =>
    spawnSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout,
      input,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

  const topRes = runGit(['rev-parse', '--show-toplevel']);
  if (topRes.status !== 0 || !topRes.stdout.trim()) {
    report.squashReason = 'not_git_repo';
    return report;
  }
  const toplevel = path.resolve(topRes.stdout.trim());
  report.repoRoot = toplevel;

  const dotGit = path.join(toplevel, '.git');
  let dotGitStat;
  try {
    dotGitStat = fs.lstatSync(dotGit);
  } catch {
    report.squashReason = 'not_git_repo';
    return report;
  }

  const gitDirRes = runGit(['rev-parse', '--git-dir'], { cwd: toplevel });
  const gitCommonRes = runGit(['rev-parse', '--git-common-dir'], { cwd: toplevel });
  const resolvedGitDir =
    gitDirRes.status === 0 && gitDirRes.stdout.trim()
      ? path.resolve(toplevel, gitDirRes.stdout.trim())
      : '';
  const resolvedCommonDir =
    gitCommonRes.status === 0 && gitCommonRes.stdout.trim()
      ? path.resolve(toplevel, gitCommonRes.stdout.trim())
      : '';

  // True linked worktrees have a `.git` file, distinct git-dir vs common-dir, AND `<gitdir>/commondir`
  // (git submodules have `.git` file -> `.git/modules/<name>` with NO `commondir`).
  report.isLinkedWorktree = Boolean(
    dotGitStat.isFile() &&
      resolvedGitDir &&
      resolvedCommonDir &&
      safeRealpath(resolvedGitDir) !== safeRealpath(resolvedCommonDir) &&
      fs.existsSync(path.join(resolvedGitDir, 'commondir')),
  );

  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: toplevel });
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : '';
  const headRes = runGit(['rev-parse', 'HEAD'], { cwd: toplevel });
  const headBefore = headRes.status === 0 ? headRes.stdout.trim() : '';
  report.branch = branch || null;
  report.headBefore = headBefore || null;
  report.headAfter = headBefore || null;

  const hasInProgressOp =
    resolvedGitDir &&
    ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'].some((f) =>
      fs.existsSync(path.join(resolvedGitDir, f)),
    );

  if (!allowSquash) {
    report.squashReason = 'squash_disabled';
  } else if (!report.isLinkedWorktree) {
    report.squashReason = 'not_linked_worktree';
  } else if (!branch || branch === 'HEAD' || PROTECTED_BRANCH_RE.test(branch)) {
    report.squashReason = 'protected_or_detached_branch';
  } else if (!headBefore) {
    report.squashReason = 'no_head_commit';
  } else if (hasInProgressOp) {
    report.squashReason = 'git_operation_in_progress';
  } else {
    const certifiedReason = hasCertifiedCommitProvenance(toplevel, [headBefore]);
    if (certifiedReason) {
      report.squashReason = certifiedReason;
    } else {
      const statusRes = runGit(['status', '--porcelain'], { cwd: toplevel });
      if (statusRes.status !== 0 || statusRes.stdout.trim().length > 0) {
        report.squashReason = 'dirty_worktree';
      } else {
        const candidates = [baseBranch, 'main', 'master', 'origin/main', 'origin/master'].filter(Boolean);
        let resolvedBase = '';
        let mergeBase = '';
        for (const cand of candidates) {
          if (cand === branch) continue;
          const mb = runGit(['merge-base', cand, 'HEAD'], { cwd: toplevel });
          if (mb.status === 0 && mb.stdout.trim()) {
            resolvedBase = cand;
            mergeBase = mb.stdout.trim();
            break;
          }
        }
        if (!mergeBase) {
          report.squashReason = 'no_merge_base';
        } else {
          const rangeShasRes = runGit(['rev-list', `${mergeBase}..HEAD`], { cwd: toplevel });
          const rangeShas =
            rangeShasRes.status === 0
              ? rangeShasRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
              : [];
          const aheadCount = rangeShas.length;
          report.commitsBefore = aheadCount;
          const rangeCertifiedReason = aheadCount > 1 ? hasCertifiedCommitProvenance(toplevel, rangeShas) : null;
          if (aheadCount <= 1) {
            report.squashReason = 'already_single_commit';
          } else if (rangeCertifiedReason) {
            report.squashReason = rangeCertifiedReason;
          } else {
            const mergeCountRes = runGit(['rev-list', '--merges', '--count', `${mergeBase}..HEAD`], { cwd: toplevel });
            const mergeCount = mergeCountRes.status === 0 ? Number(mergeCountRes.stdout.trim()) || 0 : 1;
            if (mergeCount > 0) {
              report.squashReason = 'contains_merge_commits';
            } else {
              // 1. Check whether any commit in mergeBase..HEAD is pushed to any remote
              const localOnlyRes = runGit(['rev-list', '--count', `${mergeBase}..HEAD`, '--not', '--remotes'], {
                cwd: toplevel,
              });
              const localOnlyCount =
                localOnlyRes.status === 0 ? Number(localOnlyRes.stdout.trim()) : -1;
              let hasPushed = localOnlyCount !== aheadCount;
              const upRes = runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: toplevel });
              if (!hasPushed && upRes.status === 0 && upRes.stdout.trim()) {
                const unpushedRes = runGit(['rev-list', '--count', '@{u}..HEAD'], { cwd: toplevel });
                const unpushed = unpushedRes.status === 0 ? Number(unpushedRes.stdout.trim()) : -1;
                if (unpushed < aheadCount) hasPushed = true;
              }
              if (hasPushed) {
                report.squashReason = 'has_pushed_commits';
              } else {
                // 2. Check whether any commit in mergeBase..HEAD is referenced by any other local branch or tag
                const refsRes = runGit(
                  ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/tags'],
                  { cwd: toplevel },
                );
                const otherRefs =
                  refsRes.status === 0
                    ? refsRes.stdout
                        .split(/\r?\n/)
                        .map((r) => r.trim())
                        .filter((r) => r && r !== `refs/heads/${branch}`)
                    : null;
                let referencedByOtherRef = otherRefs === null;
                if (otherRefs && otherRefs.length > 0) {
                  const exclInput = [`${mergeBase}..HEAD`, ...otherRefs.map((r) => `^${r}`)].join('\n') + '\n';
                  const exclRes = runGit(['rev-list', '--count', '--stdin'], {
                    cwd: toplevel,
                    input: exclInput,
                  });
                  const exclCount = exclRes.status === 0 ? Number(exclRes.stdout.trim()) : -1;
                  if (exclCount !== aheadCount) referencedByOtherRef = true;
                }
                if (referencedByOtherRef) {
                  report.squashReason = 'referenced_by_branch_or_tag';
                } else {
                  const treeBeforeRes = runGit(['rev-parse', 'HEAD^{tree}'], { cwd: toplevel });
                  const treeBefore = treeBeforeRes.status === 0 ? treeBeforeRes.stdout.trim() : '';
                  const baseTreeRes = runGit(['rev-parse', `${mergeBase}^{tree}`], { cwd: toplevel });
                  const baseTree = baseTreeRes.status === 0 ? baseTreeRes.stdout.trim() : '';
                  if (!treeBefore || treeBefore === baseTree) {
                    report.squashReason = 'empty_net_diff';
                  } else if (dryRun) {
                    report.squashAction = 'would_squash';
                    report.squashReason = `merge_base=${resolvedBase}`;
                  } else {
                    const latestSubjectRes = runGit(['log', '-1', '--pretty=%s', 'HEAD'], { cwd: toplevel });
                    const latestSubject =
                      (latestSubjectRes.status === 0 ? latestSubjectRes.stdout.trim() : '') ||
                      `chore(${branch}): compress feedback rounds`;
                    const subjectsRes = runGit(['log', '--reverse', '--pretty=- %s', `${mergeBase}..HEAD`], {
                      cwd: toplevel,
                    });
                    const roundLines =
                      subjectsRes.status === 0
                        ? subjectsRes.stdout
                            .trim()
                            .split(/\r?\n/)
                            .slice(0, 12)
                            .join('\n')
                        : '';
                    const commitMsg = [
                      latestSubject,
                      '',
                      `Compressed ${aheadCount} local feedback-round commits onto ${resolvedBase} (${mergeBase.slice(0, 8)}).`,
                      roundLines ? `\nSquashed rounds:\n${roundLines}` : '',
                    ]
                      .filter(Boolean)
                      .join('\n');

                    const resetRes = runGit(['reset', '--soft', mergeBase], { cwd: toplevel });
                    if (resetRes.status !== 0) {
                      report.squashAction = 'failed';
                      report.squashReason = 'reset_failed';
                    } else {
                      const commitRes = runGit(['commit', '--no-verify', '-m', commitMsg], { cwd: toplevel });
                      const treeAfterRes = runGit(['rev-parse', 'HEAD^{tree}'], { cwd: toplevel });
                      const treeAfter = treeAfterRes.status === 0 ? treeAfterRes.stdout.trim() : '';
                      const headAfterRes = runGit(['rev-parse', 'HEAD'], { cwd: toplevel });
                      const headAfter = headAfterRes.status === 0 ? headAfterRes.stdout.trim() : '';

                      if (commitRes.status !== 0 || treeAfter !== treeBefore) {
                        runGit(['reset', '--soft', headBefore], { cwd: toplevel });
                        report.squashAction = 'failed';
                        report.squashReason =
                          commitRes.status !== 0 ? 'commit_failed_rolled_back' : 'tree_mismatch_rolled_back';
                      } else {
                        report.squashAction = 'squashed';
                        report.squashReason = `compressed_${aheadCount}_to_1`;
                        report.headAfter = headAfter || headBefore;
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  if (!dryRun) {
    const gcRes = runGit(['gc', '--auto', '--quiet'], { cwd: toplevel, timeout: 60_000 });
    report.gcRan = gcRes.status === 0;
  }

  return report;
}

function collectSiblingMediaAdvisories(protectedPaths = [], scannedDirs = [], keepCount = DEFAULT_KEEP_MEDIA_ROUNDS) {
  const scannedReal = new Set(scannedDirs.map((d) => safeRealpath(d)));
  const advisories = [];
  const checkedParents = new Set();

  for (const rawPath of protectedPaths || []) {
    if (!rawPath) continue;
    const abs = path.resolve(rawPath);
    const parent = path.dirname(abs);
    const parentReal = safeRealpath(parent);
    if (checkedParents.has(parentReal)) continue;
    checkedParents.add(parentReal);

    // Check if parent itself is inside an already-scanned dir
    let alreadyCovered = false;
    for (const sr of scannedReal) {
      if (parentReal === sr || parentReal.startsWith(`${sr}${path.sep}`)) {
        alreadyCovered = true;
        break;
      }
    }
    if (alreadyCovered || isUnsafeMediaScanRoot(parent)) continue;

    try {
      const entries = fs.readdirSync(parent, { withFileTypes: true });
      const siblingVideos = entries.filter((e) => e.isFile() && VIDEO_EXT_RE.test(e.name));
      if (siblingVideos.length > keepCount) {
        advisories.push(
          `${parent} has ${siblingVideos.length} video(s) (pass --media-dir "${parent}" or run \`cross-review.mjs prune --media-dir "${parent}"\` to keep latest ${keepCount})`,
        );
      }
      const rawDirs = entries.filter(
        (e) =>
          e.isDirectory() &&
          !e.isSymbolicLink() &&
          isRawFrameDumpDir(path.join(parent, e.name), new Set(), { hasEncodedVideo: true }),
      );
      if (rawDirs.length > 0) {
        advisories.push(
          `${parent} contains ${rawDirs.length} raw frame-dump dir(s) (${rawDirs.map((d) => d.name).slice(0, 3).join(', ')}); delete if no longer needed for next round`,
        );
      }
    } catch {
      // ignore unreadable parent
    }
  }

  return advisories;
}

/**
 * Post-critic disk & worktree compaction:
 *   1. Prunes `.cross-reviews/runs/` heavy media/evidence older than `keepMediaRounds` (default 3)
 *   2. Invokes repo-local `<repo>/tools/worktree-gc.mjs --compact-current` when present
 *   3. Compresses linked worktree git history (when `allowSquash`) and runs `git gc --auto`
 *   4. Prunes superseded round videos & raw frame dumps in `--artifact-dir`, `--media-dir`, and `<repo>/artifacts`
 */
export function compactWorktreeAfterCritic(
  repoRoot,
  {
    keepMediaRounds = DEFAULT_KEEP_MEDIA_ROUNDS,
    protectedRunIds = [],
    artifactDir = '',
    extraMediaDirs = [],
    protectedPaths = [],
    allowSquash = false,
    runWorktreeCompactor = true,
    dryRun = false,
  } = {},
) {
  const absRepo = path.resolve(repoRoot);
  const keepCount =
    Number.isInteger(keepMediaRounds) && keepMediaRounds >= 0 ? keepMediaRounds : DEFAULT_KEEP_MEDIA_ROUNDS;

  const crossReviews = pruneCrossReviews(absRepo, {
    keepMediaRounds: keepCount,
    protectedRunIds,
    dryRun,
  });

  let repoCompactor = null;
  let compactorHandledRatings = false;
  const localGcScript = path.join(absRepo, 'tools', 'worktree-gc.mjs');
  if (runWorktreeCompactor && fs.existsSync(localGcScript)) {
    const gcArgs = [
      localGcScript,
      '--compact-current',
      '--cwd',
      absRepo,
      '--keep-rounds',
      String(keepCount),
      '--skip-cross-reviews',
      '--skip-git-gc',
      '--json',
    ];
    for (const pp of protectedPaths || []) {
      if (pp) gcArgs.push('--protect-path', path.resolve(pp));
    }
    if (dryRun) gcArgs.push('--dry-run');
    const gcRes = spawnSync(process.execPath, gcArgs, {
      cwd: absRepo,
      encoding: 'utf8',
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (gcRes.status === 0 && gcRes.stdout.trim()) {
      try {
        repoCompactor = JSON.parse(gcRes.stdout.trim());
        compactorHandledRatings = Boolean(repoCompactor?.ratingsResult);
      } catch {
        repoCompactor = { ok: true, raw: gcRes.stdout.trim().slice(0, 500) };
      }
    } else {
      repoCompactor = {
        ok: false,
        status: gcRes.status,
        stderr: (gcRes.stderr || '').trim().slice(0, 400),
      };
    }
  }

  const git = compressWorktreeGit(absRepo, { allowSquash, dryRun });

  const mediaDirs = [];
  if (artifactDir) mediaDirs.push(path.resolve(artifactDir));
  const repoArtifactsDir = path.join(absRepo, 'artifacts');
  if (fs.existsSync(repoArtifactsDir)) mediaDirs.push(repoArtifactsDir);
  for (const d of extraMediaDirs || []) {
    if (d) mediaDirs.push(path.resolve(d));
  }

  const skipSubpaths = compactorHandledRatings ? [path.join(absRepo, 'artifacts', 'ratings')] : [];
  const generatedMedia = pruneGeneratedMediaAssets(mediaDirs, {
    keepVideos: keepCount,
    protectedPaths,
    skipSubpaths,
    dryRun,
  });

  const advisories = collectSiblingMediaAdvisories(protectedPaths, generatedMedia.scannedDirs, keepCount);
  if (repoCompactor && repoCompactor.ok === false) {
    advisories.push(
      `Repo worktree compactor failed (tools/worktree-gc.mjs exit ${repoCompactor.status ?? 'unknown'}): ${repoCompactor.stderr || 'no details'}`,
    );
  }

  const compactorBytes = Number(repoCompactor?.totalReclaimedBytes) || 0;
  const totalReclaimedBytes =
    crossReviews.reclaimedBytes + generatedMedia.reclaimedBytes + compactorBytes;

  return {
    repoRoot: absRepo,
    dryRun: Boolean(dryRun),
    keepMediaRounds: keepCount,
    crossReviews,
    repoCompactor,
    git,
    generatedMedia,
    advisories,
    totalReclaimedBytes,
  };
}

function formatCompactionSummary(report) {
  if (!report) return '';
  const parts = [];
  if (report.crossReviews?.prunedRuns > 0) {
    parts.push(
      `pruned ${report.crossReviews.prunedRuns} old review run(s) (${formatBytesCompact(report.crossReviews.reclaimedBytes)})`,
    );
  }
  if (report.repoCompactor && Number(report.repoCompactor.totalReclaimedBytes) > 0) {
    parts.push(`worktree caches (${formatBytesCompact(report.repoCompactor.totalReclaimedBytes)})`);
  }
  if (report.generatedMedia?.removedVideos?.length > 0) {
    parts.push(`removed ${report.generatedMedia.removedVideos.length} old video(s)`);
  }
  if (report.generatedMedia?.removedFrameDirs?.length > 0) {
    parts.push(`removed ${report.generatedMedia.removedFrameDirs.length} raw frame dir(s)`);
  }
  if (report.generatedMedia?.removedIntermediates?.length > 0) {
    parts.push(`removed ${report.generatedMedia.removedIntermediates.length} temp .avi file(s)`);
  }
  if (report.git?.squashAction === 'squashed') {
    parts.push(`squashed ${report.git.commitsBefore} WIP commits -> ${String(report.git.headAfter || '').slice(0, 8)}`);
  } else if (report.git?.squashAction === 'would_squash') {
    parts.push(`would squash ${report.git.commitsBefore} WIP commits -> 1`);
  }
  const detail =
    parts.length > 0
      ? `${parts.join(', ')} -> ${report.dryRun ? 'would reclaim' : 'reclaimed'} ${formatBytesCompact(report.totalReclaimedBytes)}`
      : `clean (kept latest ${report.keepMediaRounds} round(s))`;
  return `Disk Hygiene: ${detail}`;
}

function runPrune(opts) {
  if (opts.noCompact) {
    console.error('Error: --no-compact / --no-prune cannot be used with the "prune" subcommand.');
    return 2;
  }
  if (opts.positional && opts.positional.length > 0) {
    console.error(
      `Error: Unexpected positional argument(s): ${opts.positional.join(', ')} (use --repo <dir> or --media-dir <dir>).`,
    );
    return 2;
  }
  const repoRoot = path.resolve(opts.repo);
  if (!fs.existsSync(repoRoot)) {
    console.error(`Error: repo path does not exist: ${repoRoot}`);
    return 2;
  }
  const report = compactWorktreeAfterCritic(repoRoot, {
    keepMediaRounds: opts.keepMedia,
    artifactDir: opts.explicitArtifactDir ? opts.artifactDir : '',
    extraMediaDirs: opts.mediaDirs,
    protectedPaths: (opts.images || []).map((p) => path.resolve(p)),
    allowSquash: Boolean(opts.squashWip) && !opts.noSquash,
    runWorktreeCompactor: true,
    dryRun: opts.dryRun,
  });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log(formatCompactionSummary(report));
  for (const adv of report.advisories || []) {
    console.log(`Advisory:     ${adv}`);
  }
  return 0;
}

export function formatRubricBadge(summary, verdict = '') {
  if (!summary || summary.overall_score === null || summary.overall_score === undefined) return '';
  const scorePart =
    summary.previous_overall !== null && summary.previous_overall !== undefined
      ? `${summary.previous_overall}->${summary.overall_score}/10`
      : `${summary.overall_score}/10`;
  const hasBar = summary.target_bar !== null && summary.target_bar !== undefined;
  const normVerdict = String(verdict || '').toUpperCase();
  let detailPart = '';
  if (hasBar) {
    let statusPart = '';
    if (summary.gap !== null && summary.gap !== undefined) {
      if (summary.gap < 0) {
        statusPart = `, gap ${summary.gap}`;
      } else if (!normVerdict || normVerdict === 'READY_FOR_OPUS' || normVerdict === 'APPROVED') {
        statusPart = ', met';
      } else {
        statusPart = `, overall>=bar, ${normVerdict}`;
      }
    }
    detailPart = ` (bar ${summary.target_bar}${statusPart})`;
  }
  return ` | rubric=${scorePart}${detailPart}`;
}

function collectReviewsReadRoots(repoRoot, explicitReadRoots = [], { includeAllWorktrees = false } = {}) {
  const roots = [];
  const seen = new Set();
  const pushRoot = (p) => {
    if (!p) return;
    const abs = path.resolve(p);
    const key = fs.existsSync(abs) ? safeRealpath(abs) : canonicalizePath(abs);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(abs);
  };
  for (const r of explicitReadRoots || []) pushRoot(r);
  if (repoRoot && fs.existsSync(repoRoot)) {
    const storage = resolveDurableReviewsRoot(repoRoot, { createSymlink: false });
    const selectedRoots = includeAllWorktrees
      ? storage.allReadRoots || storage.readRoots
      : storage.readRoots;
    for (const r of selectedRoots) pushRoot(r);
  } else if (repoRoot) {
    pushRoot(path.join(repoRoot, '.cross-reviews'));
  }
  return roots;
}

function readMergedIndexRows(readRoots = []) {
  const merged = [];
  const byId = new Map();
  for (const root of readRoots) {
    const idxPath = path.join(root, 'index.jsonl');
    if (!fs.existsSync(idxPath)) continue;
    for (const row of readJsonl(idxPath)) {
      const id = row?.review_id;
      if (id) {
        if (!byId.has(id)) {
          byId.set(id, row);
          merged.push(row);
        }
      } else {
        merged.push(row);
      }
    }
  }
  merged.sort((a, b) => {
    const ta = a?.created_at ? Date.parse(a.created_at) : NaN;
    const tb = b?.created_at ? Date.parse(b.created_at) : NaN;
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return 0;
  });
  return merged;
}

function resolveParentReviewRecord({ parentId, repoRoot, readRoots = [], repoIndexPath, globalLedger }) {
  const effectiveRoots = collectReviewsReadRoots(
    repoRoot,
    [...(repoIndexPath ? [path.dirname(repoIndexPath)] : []), ...(readRoots || [])],
    { includeAllWorktrees: true },
  );
  const repoRows = readMergedIndexRows(effectiveRoots);
  const globalRows = globalLedger && fs.existsSync(globalLedger) ? readJsonl(globalLedger) : [];
  let row =
    repoRows.find((r) => r.review_id === parentId) ||
    globalRows.find((r) => r.review_id === parentId) ||
    null;

  let runDir = row?.run_dir && fs.existsSync(row.run_dir) ? row.run_dir : '';
  if (!runDir) {
    for (const root of effectiveRoots) {
      const candRunDir = path.join(root, 'runs', parentId);
      if (fs.existsSync(candRunDir)) {
        runDir = candRunDir;
        break;
      }
    }
  }

  let manifest = null;
  if (runDir) {
    const mp = path.join(runDir, 'manifest.json');
    if (fs.existsSync(mp)) {
      try {
        manifest = JSON.parse(fs.readFileSync(mp, 'utf8'));
      } catch {
        // ignore malformed manifest
      }
    }
  }

  if (!row && manifest) {
    row = {
      review_id: manifest.review_id || parentId,
      root_review_id: manifest.root_review_id || manifest.review_id || parentId,
      round: manifest.round || 1,
      dry_run: Boolean(manifest.dry_run),
      blind_isolated: Boolean(manifest.blind_isolated),
      tier: manifest.tier || null,
      run_dir: runDir,
      review_md: manifest.review_md || path.join(runDir, 'review.md'),
    };
  }

  const found = Boolean(row || manifest);
  const candReviewPaths = [
    row?.review_md,
    manifest?.review_md,
    runDir ? path.join(runDir, 'review.md') : '',
  ].filter(Boolean);
  const reviewPath = candReviewPaths.find((p) => fs.existsSync(p)) || '';
  const reviewText = reviewPath ? fs.readFileSync(reviewPath, 'utf8') : '';
  const isDryRun = Boolean(row?.dry_run || manifest?.dry_run);

  return { found, row, manifest, reviewText, isDryRun };
}

function readFloorReasonFromManifestFallback(runDir) {
  if (!runDir) return '';
  try {
    const mp = path.join(runDir, 'manifest.json');
    if (!fs.existsSync(mp)) return '';
    const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
    return typeof m?.bar_floor_reason === 'string' ? m.bar_floor_reason.trim() : '';
  } catch {
    return '';
  }
}

function runHistory(opts) {
  const storage =
    opts.repo && fs.existsSync(opts.repo)
      ? resolveDurableReviewsRoot(opts.repo, { createSymlink: false })
      : null;
  const includeAllWorktrees = Boolean(opts.allWorktrees) || Boolean(storage && !storage.isLinkedWorktree);
  const readRoots = collectReviewsReadRoots(opts.repo, [], { includeAllWorktrees });
  const presentLedgers = readRoots
    .map((r) => path.join(r, 'index.jsonl'))
    .filter((p) => fs.existsSync(p));
  const useRepoLedgers = presentLedgers.length > 0;
  const source = useRepoLedgers ? presentLedgers.join(' + ') : opts.globalLedger;
  const allRows = useRepoLedgers ? readMergedIndexRows(readRoots) : readJsonl(opts.globalLedger);
  const rows = allRows.slice(-opts.limit).reverse();
  if (rows.length === 0) {
    const emptyLabel = readRoots[0] ? path.join(readRoots[0], 'index.jsonl') : opts.globalLedger;
    console.log(`No cross-review records found in ${useRepoLedgers ? source : emptyLabel}.`);
    return 0;
  }
  console.log(`Cross-Review Lineage (${source}, showing ${rows.length}):`);
  for (const r of rows) {
    const parentTag = r.parent_review_id ? ` <- ${r.parent_review_id}` : '';
    const preTag = r.same_family || r.pre_opus_critic || r.tier === 'critic' ? ' [PRE-OPUS]' : '';
    const proof = r.product_used ? `prod=YES(${r.evidence_count || 0})` : `prod=NO`;
    const warn = r.product_proof_warning ? ' [MISSING_PRODUCT_PROOF]' : '';
    const rubricTag = formatRubricBadge(r.rubric_summary, r.verdict);
    const floorReason = r.bar_floor_enforced
      ? String(r.bar_floor_reason || readFloorReasonFromManifestFallback(r.run_dir) || 'below minimum floor').trim()
      : '';
    const floorTag = r.bar_floor_enforced ? ` [FLOOR_GATE: ${floorReason}]` : '';
    const pivotTag = r.upstream_pivot_required ? ' [UPSTREAM_PIVOT]' : '';
    console.log(
      `${r.review_id}${parentTag}${preTag} | tier=${r.tier} | ${r.author_family}->${r.verifier_model} | ${r.verdict}${floorTag}${pivotTag}${rubricTag} | ${proof}${warn} | ${r.review_md}`,
    );
  }
  return 0;
}

function runShow(opts) {
  const id = opts.positional[0];
  if (!id) {
    console.error('Error: specify <review_id>');
    return 2;
  }
  let runDir = '';
  for (const root of collectReviewsReadRoots(opts.repo, [], { includeAllWorktrees: true })) {
    const cand = path.join(root, 'runs', id);
    if (fs.existsSync(cand)) {
      runDir = cand;
      break;
    }
  }
  if (!runDir) {
    const hit = readJsonl(opts.globalLedger).find((r) => r.review_id === id);
    if (hit?.run_dir && fs.existsSync(hit.run_dir)) runDir = hit.run_dir;
  }
  if (!runDir) {
    console.error(`Review not found: ${id}`);
    return 1;
  }
  const manifestPath = path.join(runDir, 'manifest.json');
  const reviewPath = path.join(runDir, 'review.md');
  if (fs.existsSync(manifestPath)) {
    console.log('=== MANIFEST ===');
    console.log(fs.readFileSync(manifestPath, 'utf8'));
  }
  if (fs.existsSync(reviewPath)) {
    console.log('=== REVIEW ===');
    console.log(fs.readFileSync(reviewPath, 'utf8'));
  }
  return 0;
}

async function executeBlindReview(opts) {
  if (opts.rubric) {
    console.error('Error: --rubric is only supported on the "critic" subcommand (blind mode stays structurally isolated from repo docs).');
    return 2;
  }
  if (Array.isArray(opts.preverifiedMedia) && opts.preverifiedMedia.length > 0) {
    console.error('Error: --preverified-media is only supported on the "run" subcommand (use --images for blind mode).');
    return 2;
  }
  if (Array.isArray(opts.reference) && opts.reference.length > 0) {
    console.error('Error: --reference is only supported on the "critic" subcommand.');
    return 2;
  }
  if (opts.explicitDeltaFloor) {
    console.error('Error: --delta-floor is only supported on the "critic" subcommand.');
    return 2;
  }
  const authorFamily = normalizeFamily(opts.authorFamily || opts.authorModel);
  if (!authorFamily) {
    console.error('Error: --author-family <gemini|claude> is required.');
    return 2;
  }
  const premise = (opts.premise || opts.prompt || '').trim();
  if (!premise) {
    console.error('Error: --premise "<1-sentence plain-English product premise>" is required for blind mode.');
    return 2;
  }
  if (!Array.isArray(opts.images) || opts.images.length === 0) {
    console.error('Error: --images "<img1,img2,...>" is required for blind mode.');
    return 2;
  }
  for (const rawImg of opts.images) {
    const abs = path.resolve(rawImg);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      console.error(`Error: Blind media file not found: ${rawImg}`);
      return 2;
    }
  }

  const sameFamily = Boolean(opts.sameFamily);
  const targetFamily = sameFamily ? authorFamily : oppositeFamily(authorFamily);
  const tierCfg = TIER_DEFAULTS.blind;
  const timeout = opts.timeout || tierCfg.timeout;

  let verifierModel = opts.model.trim();
  if (verifierModel) {
    const modelErr = validateExplicitModel(verifierModel, {
      authorFamily,
      targetFamily,
      sameFamily,
      label: sameFamily ? 'Pre-Opus blind critic' : 'blind review',
    });
    if (modelErr) {
      console.error(modelErr);
      return 2;
    }
  } else {
    const modelsRes = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30000 });
    const available = parseAgyModelsOutput((modelsRes.stdout || '') + '\n' + (modelsRes.stderr || ''));
    verifierModel =
      (sameFamily
        ? selectSameFamilyModel(available, authorFamily, tierCfg.effort)
        : selectOppositeModel(available, authorFamily, tierCfg.effort)) || '';
    if (!verifierModel) {
      console.error(
        `VERIFICATION_BLOCKED: No live ${sameFamily ? 'same-family' : 'opposite-family'} (${targetFamily}) frontier model found via \`agy models\`.`,
      );
      return 1;
    }
  }

  const repoRoot = opts.repo && fs.existsSync(opts.repo) ? path.resolve(opts.repo) : null;
  if (repoRoot) ensureGitExclude(repoRoot);
  const blindStorage = repoRoot ? resolveDurableReviewsRoot(repoRoot) : null;
  const gitBefore = repoRoot ? getGitContext(repoRoot, opts.diffBase) : { isRepo: false, head: null, branch: null };

  let round = 1;
  let rootReviewId = null;
  let parentReview = null;
  if (opts.parent) {
    const repoIdx =
      repoRoot && gitBefore.isRepo && blindStorage
        ? path.join(blindStorage.reviewsRoot, 'index.jsonl')
        : '';
    const resolvedParent = resolveParentReviewRecord({
      parentId: opts.parent,
      repoRoot: repoRoot && gitBefore.isRepo ? repoRoot : null,
      readRoots: repoRoot && gitBefore.isRepo && blindStorage ? blindStorage.readRoots : [],
      repoIndexPath: repoIdx,
      globalLedger: opts.globalLedger,
    });
    if (resolvedParent.found) {
      const parentRow = resolvedParent.row;
      if (!parentRow.blind_isolated && parentRow.tier !== 'blind') {
        console.error(
          `Error: --parent "${opts.parent}" is not a blind review; refusing to chain non-blind context into an isolated blind sandbox.`,
        );
        return 2;
      }
      if (sameFamily && (resolvedParent.isDryRun || !resolvedParent.reviewText.trim())) {
        console.error(
          `Error: --parent "${opts.parent}" has no completed blind review.md (cannot chain off a dry-run or empty review).`,
        );
        return 2;
      }
      round = (Number(parentRow.round) || 1) + 1;
      rootReviewId = parentRow.root_review_id || parentRow.review_id;
      if (sameFamily) {
        parentReview = {
          review_id: parentRow.review_id,
          round: Number(parentRow.round) || 1,
          reviewText: resolvedParent.reviewText,
        };
      }
    } else {
      console.error(
        `Warning: --parent "${opts.parent}" not found in repo or global ledger; running Round 2 without prior blind context.`,
      );
      round = 2;
      rootReviewId = opts.parent;
    }
  }

  const reviewId = buildReviewId(round, gitBefore.head || 'blind');
  const runDir =
    repoRoot && gitBefore.isRepo && blindStorage
      ? path.join(blindStorage.reviewsRoot, 'runs', reviewId)
      : path.join(DEFAULT_GLOBAL_DIR, 'blind-runs', reviewId);
  const evidenceDir = path.join(runDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });

  // Structurally isolated temp sandbox OUTSIDE any repository with neutral opaque filenames
  const blindSandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `cross-review-blind-${reviewId}-`));
  let stagedFiles = [];
  try {
    stagedFiles = stageBlindMedia(opts.images, blindSandboxDir);
    for (const s of stagedFiles) {
      fs.copyFileSync(s.sandboxPath, path.join(evidenceDir, s.neutralName));
    }

    const brief = buildBlindIgnorantPrompt({
      verifierFamily: targetFamily,
      verifierModel,
      premise,
      stagedFiles,
      sameFamily,
      parentReview,
    });

    const briefPath = path.join(runDir, 'brief.md');
    const rawPath = path.join(runDir, 'raw.json');
    const reviewPath = path.join(runDir, 'review.md');
    const manifestPath = path.join(runDir, 'manifest.json');
    fs.writeFileSync(briefPath, brief, 'utf8');

    const agyArgs = [
      '--model', verifierModel,
      '--sandbox',
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
      '--output-format', 'json',
      '--print-timeout', timeout,
      '--print', brief,
    ];

    if (opts.dryRun) {
      const manifest = {
        review_id: reviewId,
        root_review_id: rootReviewId || reviewId,
        parent_review_id: opts.parent || null,
        round,
        dry_run: true,
        blind_isolated: true,
        same_family: sameFamily,
        pre_opus_critic: sameFamily,
        created_at: new Date().toISOString(),
        repo: repoRoot ? path.basename(repoRoot) : 'blind',
        repo_root: repoRoot,
        git_head: gitBefore.head,
        tier: 'blind',
        author_family: authorFamily,
        verifier_family: targetFamily,
        verifier_model: verifierModel,
        timeout,
        staged_media: stagedFiles.map((s) => s.neutralName),
        blind_sandbox_dir: blindSandboxDir,
        run_dir: runDir,
        brief_md: briefPath,
        evidence_dir: evidenceDir,
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      console.log(JSON.stringify({ status: 'DRY_RUN', manifest, agy_args_preview: agyArgs.slice(0, -1) }, null, 2));
      return 0;
    }

    let { res, envelope, reviewText, elapsedSec } = await invokeAgyJsonEnvelope(agyArgs, {
      cwd: blindSandboxDir,
      timeoutMs: parseDurationMs(timeout, 360_000) + 30_000,
      rawPath,
      reviewPath,
      fallbackMessage: 'VERDICT: VERIFICATION_BLOCKED\n\nNo output returned by blind critic.',
    });

    let verdict = parseVerdictFromMarkdown(reviewText, { preOpus: sameFamily });
    if ((res.status !== 0 || res.timedOut) && verdict === 'UNKNOWN') verdict = 'VERIFICATION_BLOCKED';
    const rubricSummary = sameFamily ? parseRubricSummaryFromMarkdown(reviewText) : null;
    const floorGate = sameFamily
      ? enforceMinimumCriticBar({
          verdict,
          rubricSummary,
          minScore: MIN_READY_FOR_OPUS_SCORE,
          reviewText,
        })
      : { verdict, bar_floor_enforced: false, bar_floor_reason: null };
    if (floorGate.bar_floor_enforced) {
      verdict = floorGate.verdict;
      reviewText = applyFloorGateDowngradeToMarkdown(reviewText, floorGate.bar_floor_reason);
      fs.writeFileSync(reviewPath, reviewText + (reviewText.endsWith('\n') ? '' : '\n'), 'utf8');
      console.log(
        `[cross-review] Floor gate: READY_FOR_OPUS downgraded to FIX_FIRST (${floorGate.bar_floor_reason}; minimum >= ${MIN_READY_FOR_OPUS_SCORE.toFixed(1)}/10 required before cross-model review)`,
      );
    }

    const manifest = {
      review_id: reviewId,
      root_review_id: rootReviewId || reviewId,
      parent_review_id: opts.parent || null,
      round,
      blind_isolated: true,
      same_family: sameFamily,
      pre_opus_critic: sameFamily,
      created_at: new Date().toISOString(),
      repo: repoRoot ? path.basename(repoRoot) : 'blind',
      repo_root: repoRoot,
      git_branch: gitBefore.branch,
      git_head: gitBefore.head,
      tier: 'blind',
      author_family: authorFamily,
      verifier_family: targetFamily,
      verifier_model: verifierModel,
      verifier_conversation_id: envelope?.conversation_id || null,
      verdict,
      ...(sameFamily
        ? {
            rubric_summary: rubricSummary,
            bar_floor_enforced: floorGate.bar_floor_enforced,
            bar_floor_reason: floorGate.bar_floor_reason,
          }
        : {}),
      exit_code: res.status,
      duration_seconds: envelope?.duration_seconds ?? elapsedSec,
      evidence_count: stagedFiles.length,
      staged_media: stagedFiles.map((s) => s.neutralName),
      run_dir: runDir,
      brief_md: briefPath,
      review_md: reviewPath,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    if (repoRoot && gitBefore.isRepo && blindStorage) {
      appendJsonl(path.join(blindStorage.reviewsRoot, 'index.jsonl'), manifest);
    }
    appendJsonl(opts.globalLedger, manifest);

    let diskReport = null;
    if (!opts.noCompact && repoRoot && gitBefore.isRepo) {
      if (sameFamily && opts.explicitRepo) {
        diskReport = compactWorktreeAfterCritic(repoRoot, {
          keepMediaRounds: opts.keepMedia,
          protectedRunIds: [reviewId],
          artifactDir: opts.explicitArtifactDir ? opts.artifactDir : '',
          extraMediaDirs: opts.mediaDirs,
          protectedPaths: opts.images.map((p) => path.resolve(p)),
          allowSquash: verdict === 'FIX_FIRST' && !opts.noSquash,
          runWorktreeCompactor: true,
        });
        if (diskReport?.git?.squashAction === 'squashed' && diskReport.git.headAfter) {
          manifest.post_critic_squashed_head = diskReport.git.headAfter;
          fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        }
      } else {
        const crossReviews = pruneCrossReviews(repoRoot, {
          keepMediaRounds: opts.keepMedia,
          protectedRunIds: [reviewId],
        });
        diskReport = {
          keepMediaRounds: opts.keepMedia,
          crossReviews,
          totalReclaimedBytes: crossReviews.reclaimedBytes,
        };
      }
    }

    console.log(
      sameFamily
        ? `=== BLIND IGNORANT REVIEW COMPLETE (PRE-OPUS SAME-FAMILY) ===`
        : `=== BLIND IGNORANT REVIEW COMPLETE ===`,
    );
    console.log(`Review ID:   ${manifest.review_id}${manifest.parent_review_id ? ` (parent: ${manifest.parent_review_id}, round ${manifest.round})` : ''}`);
    console.log(
      `Lineage:     ${manifest.author_family} -> ${manifest.verifier_family} (${manifest.verifier_model}) [${
        sameFamily ? 'PRE-OPUS BLIND SANDBOX' : 'BLIND SANDBOX'
      }]`,
    );
    console.log(`Verdict:     ${manifest.verdict}`);
    if (sameFamily && manifest.rubric_summary) {
      const rs = manifest.rubric_summary;
      const badge = formatRubricBadge(rs, manifest.verdict).replace(/^ \| rubric=/, '');
      const dist = rs.distance ? ` — ${rs.distance}` : '';
      const src = rs.rubric_source ? ` [${rs.rubric_source}]` : '';
      console.log(`Rubric:      ${badge || 'reported'}${dist}${src}`);
    }
    console.log(`Artifacts:   ${manifest.review_md}`);
    if (diskReport) {
      console.log(formatCompactionSummary(diskReport));
      for (const adv of diskReport.advisories || []) console.log(`Advisory:    ${adv}`);
    }
    console.log(`\n--- BLIND CRITIC REPORT ---\n`);
    console.log(reviewText);

    if (verdict === 'VERIFICATION_BLOCKED' || verdict === 'UNKNOWN') return 1;
    return 0;
  } finally {
    fs.rmSync(blindSandboxDir, { recursive: true, force: true });
  }
}

export function parseDurationMs(raw, fallbackMs = 480_000) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallbackMs;
  if (/^\d+$/.test(s)) return Number(s) * 1000;
  let total = 0;
  const re = /(\d+)\s*(ms|s|m|h)/g;
  let m;
  let matched = false;
  while ((m = re.exec(s)) !== null) {
    matched = true;
    const val = Number(m[1]);
    const unit = m[2];
    if (unit === 'ms') total += val;
    else if (unit === 's') total += val * 1000;
    else if (unit === 'm') total += val * 60_000;
    else if (unit === 'h') total += val * 3_600_000;
  }
  return matched && total > 0 ? total : fallbackMs;
}

function isProcessGroupAlive(pid) {
  if (!pid || pid <= 0 || process.platform === 'win32') return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function signalProcessGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      process.kill(pid, signal);
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    // process group already exited
  }
}

/**
 * Runs a command inside its own POSIX process group and tears down the entire group on exit,
 * timeout, or parent SIGINT/SIGTERM so background probe servers started by a verifier never leak.
 */
export function runCommandInOwnProcessGroup(
  cmd,
  args,
  { cwd, env, timeoutMs = 510_000, maxBuffer = 25 * 1024 * 1024, killGraceMs = 300 } = {},
) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ status: null, signal: null, stdout: '', stderr: String(err?.message || err), error: err, timedOut: false });
      return;
    }

    const pid = child.pid;
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let forceKillTimer = null;

    const appendTail = (current, chunkBuf, currentBytes) => {
      const text = chunkBuf.toString('utf8');
      const nextBytes = currentBytes + chunkBuf.length;
      if (nextBytes <= maxBuffer) return { text: current + text, bytes: nextBytes };
      const combined = current + text;
      const keepChars = Math.max(1024, Math.floor(maxBuffer / 2));
      return { text: combined.slice(-keepChars), bytes: maxBuffer };
    };

    child.stdout?.on('data', (chunk) => {
      const r = appendTail(stdout, chunk, stdoutBytes);
      stdout = r.text;
      stdoutBytes = r.bytes;
    });
    child.stderr?.on('data', (chunk) => {
      const r = appendTail(stderr, chunk, stderrBytes);
      stderr = r.text;
      stderrBytes = r.bytes;
    });

    const killGroupNow = () => {
      if (!pid) return;
      signalProcessGroup(pid, 'SIGTERM');
      if (!forceKillTimer && isProcessGroupAlive(pid)) {
        forceKillTimer = setTimeout(() => {
          signalProcessGroup(pid, 'SIGKILL');
        }, Math.max(100, killGraceMs));
      }
    };

    const onParentSignal = () => {
      killGroupNow();
    };
    process.on('SIGINT', onParentSignal);
    process.on('SIGTERM', onParentSignal);

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killGroupNow();
          }, timeoutMs)
        : null;
    timer?.unref?.();

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      process.off('SIGINT', onParentSignal);
      process.off('SIGTERM', onParentSignal);

      const done = () => {
        if (forceKillTimer) clearTimeout(forceKillTimer);
        resolve(result);
      };

      if (pid && isProcessGroupAlive(pid)) {
        signalProcessGroup(pid, 'SIGTERM');
        const deadline = Date.now() + Math.max(50, killGraceMs);
        // Keep the poll timer ref'd so Node cannot exit 13 (unsettled top-level await) while
        // waiting to reap a detached grandchild whose stdout/stderr were redirected to /dev/null.
        const pollReap = () => {
          if (!isProcessGroupAlive(pid)) {
            done();
            return;
          }
          if (Date.now() >= deadline) {
            signalProcessGroup(pid, 'SIGKILL');
            setTimeout(done, 25);
            return;
          }
          setTimeout(pollReap, 25);
        };
        setTimeout(pollReap, 25);
      } else {
        done();
      }
    };

    let exitCleanupTimer = null;
    child.on('error', (err) => {
      if (exitCleanupTimer) clearTimeout(exitCleanupTimer);
      finish({ status: null, signal: null, stdout, stderr: stderr || String(err?.message || err), error: err, timedOut });
    });
    child.on('exit', () => {
      // If a leaked grandchild still holds stdout/stderr pipe FDs open, 'close' won't fire until
      // its process group is terminated; allow a brief drain window then reap the process group.
      if (pid && isProcessGroupAlive(pid)) {
        exitCleanupTimer = setTimeout(() => {
          if (!settled) killGroupNow();
        }, Math.max(150, killGraceMs));
      }
    });
    child.on('close', (code, signal) => {
      if (exitCleanupTimer) clearTimeout(exitCleanupTimer);
      finish({ status: code, signal, stdout, stderr, error: null, timedOut });
    });
  });
}

async function invokeAgyJsonEnvelope(agyArgs, { cwd, timeoutMs, rawPath, reviewPath, fallbackMessage }) {
  const startedAt = Date.now();
  const childEnv = {
    ...process.env,
    THINKING_ARCADE_HEADLESS: '1',
    THINKING_ARCADE_DISABLE: '1',
    THINKING_ARCADE_DISPLAY_MODE: 'off',
    THINKING_ARCADE_FLAGS: 'display_mode=off',
    AST_GRAPH_DISABLE_HOOKS: '1',
    SPECULATIVE_DEV_DISABLE: '1',
    AGY_HEADLESS: '1',
  };

  const res = await runCommandInOwnProcessGroup('agy', agyArgs, {
    cwd,
    env: childEnv,
    timeoutMs,
    maxBuffer: 25 * 1024 * 1024,
  });

  const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
  const rawStdout = res.stdout || '';
  const rawStderr = res.stderr || '';

  let envelope = null;
  const jsonCandidates = [rawStdout.trim()];
  const lines = rawStdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  if (lines.length > 0) jsonCandidates.push(lines[lines.length - 1]);
  for (const cand of jsonCandidates) {
    if (!cand) continue;
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object') {
        envelope = parsed;
        break;
      }
    } catch {
      // try next candidate
    }
  }

  fs.writeFileSync(
    rawPath,
    JSON.stringify(
      {
        exit_code: res.status,
        signal: res.signal,
        timed_out: Boolean(res.timedOut),
        envelope,
        stdout_tail: envelope ? undefined : rawStdout.slice(-4000),
        stderr_tail: rawStderr.slice(-4000),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const reviewText =
    (envelope && typeof envelope.response === 'string' && envelope.response) ||
    rawStdout ||
    rawStderr ||
    fallbackMessage;
  fs.writeFileSync(reviewPath, reviewText + (reviewText.endsWith('\n') ? '' : '\n'), 'utf8');

  return { res, envelope, reviewText, elapsedSec };
}

async function executeBrutalCritic(opts) {
  if (Array.isArray(opts.preverifiedMedia) && opts.preverifiedMedia.length > 0) {
    console.error('Error: --preverified-media is only supported on the "run" subcommand (use --images on "critic").');
    return 2;
  }
  const authorFamily = normalizeFamily(opts.authorFamily || opts.authorModel);
  if (!authorFamily) {
    console.error('Error: --author-family <gemini|claude> is required.');
    return 2;
  }

  const repoRoot = path.resolve(opts.repo);
  if (!fs.existsSync(repoRoot)) {
    console.error(`Error: repo path does not exist: ${repoRoot}`);
    return 2;
  }

  const resolvedImages = [];
  for (const rawImg of opts.images || []) {
    const abs = path.resolve(rawImg);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      console.error(`Error: media file not found: ${rawImg}`);
      return 2;
    }
    resolvedImages.push(abs);
  }

  const resolvedReferences = [];
  for (const rawRef of opts.reference || []) {
    const abs = path.resolve(rawRef);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      console.error(`Error: reference file not found: ${rawRef}`);
      return 2;
    }
    if (!resolvedReferences.includes(abs)) resolvedReferences.push(abs);
  }
  const deltaFloor =
    Number.isFinite(opts.deltaFloor) && opts.deltaFloor >= 0 ? opts.deltaFloor : DEFAULT_DELTA_FLOOR;

  const targetFamily = authorFamily;
  const timeout = opts.timeout || CRITIC_DEFAULTS.timeout;

  let criticModel = opts.model.trim();
  if (criticModel) {
    const modelErr = validateExplicitModel(criticModel, {
      authorFamily,
      targetFamily,
      sameFamily: true,
      label: 'Pre-Opus Brutal Critic',
    });
    if (modelErr) {
      console.error(modelErr);
      return 2;
    }
  } else {
    const modelsRes = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30000 });
    const available = parseAgyModelsOutput((modelsRes.stdout || '') + '\n' + (modelsRes.stderr || ''));
    criticModel = selectSameFamilyModel(available, authorFamily, CRITIC_DEFAULTS.effort) || '';
    if (!criticModel) {
      console.error(
        `VERIFICATION_BLOCKED: No live same-family (${targetFamily}) frontier model found via \`agy models\`.`,
      );
      return 1;
    }
  }

  ensureGitExclude(repoRoot);
  const criticStorage = resolveDurableReviewsRoot(repoRoot);
  const gitBefore = getGitContext(repoRoot, opts.diffBase);
  const repoReviewsDir = criticStorage.reviewsRoot;
  const repoIndexPath = path.join(repoReviewsDir, 'index.jsonl');

  let round = 1;
  let rootReviewId = null;
  let parentReview = null;
  let parentManifest = null;
  if (opts.parent) {
    const resolvedParent = resolveParentReviewRecord({
      parentId: opts.parent,
      repoRoot,
      readRoots: criticStorage.readRoots,
      repoIndexPath,
      globalLedger: opts.globalLedger,
    });
    if (resolvedParent.found) {
      if (resolvedParent.isDryRun || !resolvedParent.reviewText.trim()) {
        console.error(
          `Error: --parent "${opts.parent}" has no completed review.md (cannot chain off a dry-run or empty review).`,
        );
        return 2;
      }
      const parentRow = resolvedParent.row;
      parentManifest = resolvedParent.manifest;
      round = (Number(parentRow.round) || 1) + 1;
      rootReviewId = parentRow.root_review_id || parentRow.review_id;
      parentReview = {
        review_id: parentRow.review_id,
        round: Number(parentRow.round) || 1,
        reviewText: resolvedParent.reviewText,
      };
    } else {
      console.error(
        `Warning: --parent "${opts.parent}" not found in repo or global ledger; running Round 2 without prior review/rubric context.`,
      );
      round = 2;
      rootReviewId = opts.parent;
    }
  }

  if (resolvedReferences.length === 0 && Array.isArray(parentManifest?.reference_paths)) {
    for (const parentRef of parentManifest.reference_paths) {
      try {
        if (parentRef && fs.statSync(parentRef).isFile() && !resolvedReferences.includes(parentRef)) {
          resolvedReferences.push(parentRef);
        }
      } catch {
        // parent reference file no longer exists; skip
      }
    }
  }
  const parentUpstreamPivotRequired = Boolean(parentManifest?.upstream_pivot_required);

  const userPrompt = opts.promptFile ? fs.readFileSync(opts.promptFile, 'utf8') : opts.prompt;
  const astGraphCli = resolveAstGraphCli();
  const qualityBarPath = detectQualityBar(repoRoot);
  const rubricPaths = detectQualityRubrics(repoRoot);
  let explicitRubric = null;
  if (opts.rubric) {
    try {
      explicitRubric = resolveExplicitRubric(opts.rubric, repoRoot);
    } catch (err) {
      console.error(`Error: ${err.message}`);
      return 2;
    }
  } else if (parentManifest) {
    // Inherit Round 1's explicit rubric across Round 2+ when `--rubric` is not re-specified
    if (parentManifest.rubric_source === 'explicit_file' && parentManifest.rubric_path) {
      try {
        if (fs.statSync(parentManifest.rubric_path).isFile()) {
          explicitRubric = { source: 'explicit_file', path: parentManifest.rubric_path, text: '' };
        }
      } catch {
        // parent rubric file no longer exists; fall back to repo/self-defined
      }
    } else if (parentManifest.rubric_source === 'explicit_inline' && parentManifest.rubric_text) {
      explicitRubric = { source: 'explicit_inline', path: null, text: String(parentManifest.rubric_text) };
    }
  }
  const rubricSourceMode = explicitRubric
    ? explicitRubric.source
    : qualityBarPath
      ? 'repo_quality_bar'
      : rubricPaths.length > 0
        ? 'repo_rubrics'
        : 'self_defined';
  const primaryRubricPath = explicitRubric
    ? explicitRubric.path
    : qualityBarPath || rubricPaths[0] || null;
  const explicitRubricText = explicitRubric?.source === 'explicit_inline' ? explicitRubric.text : null;

  const reviewId = buildReviewId(round, gitBefore.head || 'critic');
  const runDir = path.join(repoReviewsDir, 'runs', reviewId);
  const evidenceDir = path.join(runDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const briefPath = path.join(runDir, 'brief.md');
  const diffPath = path.join(runDir, 'diff.patch');
  const rawPath = path.join(runDir, 'raw.json');
  const reviewPath = path.join(runDir, 'review.md');
  const manifestPath = path.join(runDir, 'manifest.json');

  const brief = buildBrutalCriticPrompt({
    repoRoot,
    criticFamily: targetFamily,
    criticModel,
    userPrompt,
    launchInfo: opts.launch,
    testCmd: opts.testCmd,
    evidenceDir,
    diffStat: gitBefore.diffStat,
    diffPatch: gitBefore.diffPatch,
    diffPath,
    excludedGeneratedFiles: gitBefore.diffMetrics?.excluded_generated_files || 0,
    statusPorcelain: gitBefore.statusPorcelain,
    astGraphCli,
    qualityBarPath,
    rubricPaths,
    explicitRubric,
    images: resolvedImages,
    referencePaths: resolvedReferences,
    upstreamPivotRequired: parentUpstreamPivotRequired,
    parentReview,
  });

  fs.writeFileSync(briefPath, brief, 'utf8');
  if (gitBefore.diffPatch) fs.writeFileSync(diffPath, gitBefore.diffPatch, 'utf8');

  const agyArgs = [
    '--model', criticModel,
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--output-format', 'json',
    '--print-timeout', timeout,
    '--print', brief,
  ];

  if (opts.dryRun) {
    const manifest = {
      review_id: reviewId,
      root_review_id: rootReviewId || reviewId,
      parent_review_id: opts.parent || null,
      round,
      dry_run: true,
      same_family: true,
      pre_opus_critic: true,
      created_at: new Date().toISOString(),
      repo: path.basename(repoRoot),
      repo_root: repoRoot,
      git_branch: gitBefore.branch,
      git_head: gitBefore.head,
      tier: 'critic',
      diff_metrics: gitBefore.diffMetrics,
      author_family: authorFamily,
      author_model: opts.authorModel || null,
      author_conversation_id: opts.authorConversation || null,
      verifier_family: targetFamily,
      verifier_model: criticModel,
      timeout,
      quality_bar_path: qualityBarPath,
      rubric_source: rubricSourceMode,
      rubric_path: primaryRubricPath,
      rubric_text: explicitRubricText,
      repo_rubric_paths: rubricPaths,
      images: resolvedImages,
      reference_paths: resolvedReferences,
      delta_floor: deltaFloor,
      run_dir: runDir,
      brief_md: briefPath,
      evidence_dir: evidenceDir,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ status: 'DRY_RUN', manifest, agy_args_preview: agyArgs.slice(0, -1) }, null, 2));
    return 0;
  }

  let { res, envelope, reviewText, elapsedSec } = await invokeAgyJsonEnvelope(agyArgs, {
    cwd: repoRoot,
    timeoutMs: parseDurationMs(timeout, 300_000) + 30_000,
    rawPath,
    reviewPath,
    fallbackMessage: 'VERDICT: VERIFICATION_BLOCKED\n\nNo output returned by Pre-Opus Brutal Critic.',
  });

  const evidenceFiles = fs
    .readdirSync(evidenceDir)
    .filter((f) => !f.startsWith('.'))
    .map((f) => path.join(evidenceDir, f));

  const gitAfter = getGitContext(repoRoot, opts.diffBase);
  const mutatedEntries = detectRepoMutations(gitBefore, gitAfter);

  let verdict = parseVerdictFromMarkdown(reviewText, { preOpus: true });
  if ((res.status !== 0 || res.timedOut) && verdict === 'UNKNOWN') verdict = 'VERIFICATION_BLOCKED';
  const productUsed = checkCriticProof({ reviewText, resolvedImages, evidenceFiles });
  const rubricSummary = parseRubricSummaryFromMarkdown(reviewText);
  const floorGate = enforceMinimumCriticBar({
    verdict,
    rubricSummary,
    minScore: MIN_READY_FOR_OPUS_SCORE,
    reviewText,
  });
  if (floorGate.bar_floor_enforced) {
    verdict = floorGate.verdict;
    reviewText = applyFloorGateDowngradeToMarkdown(reviewText, floorGate.bar_floor_reason);
    fs.writeFileSync(reviewPath, reviewText + (reviewText.endsWith('\n') ? '' : '\n'), 'utf8');
    console.log(
      `[cross-review] Floor gate: READY_FOR_OPUS downgraded to FIX_FIRST (${floorGate.bar_floor_reason}; minimum >= ${MIN_READY_FOR_OPUS_SCORE.toFixed(1)}/10 required before cross-model review)`,
    );
  }
  const stallEval = evaluateDeltaFloorStall({
    parentProvided: Boolean(opts.parent),
    verdict,
    rubricSummary,
    parentRubricSummary: parentManifest?.rubric_summary || null,
    deltaFloor,
  });

  const manifest = {
    review_id: reviewId,
    root_review_id: rootReviewId || reviewId,
    parent_review_id: opts.parent || null,
    round,
    same_family: true,
    pre_opus_critic: true,
    created_at: new Date().toISOString(),
    repo: path.basename(repoRoot),
    repo_root: repoRoot,
    git_branch: gitBefore.branch,
    git_head: gitBefore.head,
    tier: 'critic',
    diff_metrics: gitBefore.diffMetrics,
    author_family: authorFamily,
    author_model: opts.authorModel || null,
    author_conversation_id: opts.authorConversation || null,
    verifier_family: targetFamily,
    verifier_model: criticModel,
    verifier_conversation_id: envelope?.conversation_id || null,
    verdict,
    bar_floor_enforced: floorGate.bar_floor_enforced,
    bar_floor_reason: floorGate.bar_floor_reason,
    exit_code: res.status,
    duration_seconds: envelope?.duration_seconds ?? elapsedSec,
    num_turns: envelope?.num_turns ?? null,
    usage: envelope?.usage ?? null,
    evidence_count: evidenceFiles.length + resolvedImages.length,
    evidence_files: evidenceFiles,
    reference_paths: resolvedReferences,
    delta_floor: deltaFloor,
    computed_delta: stallEval.computed_delta,
    stall_detected: stallEval.stall_detected,
    upstream_pivot_required: stallEval.upstream_pivot_required,
    pivot_reason: stallEval.pivot_reason,
    quality_bar_path: qualityBarPath,
    rubric_source: rubricSourceMode,
    rubric_path: primaryRubricPath,
    rubric_text: explicitRubricText,
    repo_rubric_paths: rubricPaths,
    rubric_summary: rubricSummary,
    repo_mutated_by_verifier: mutatedEntries.length > 0,
    mutated_entries: mutatedEntries,
    run_dir: runDir,
    brief_md: briefPath,
    review_md: reviewPath,
    diff_patch: gitBefore.diffPatch ? diffPath : null,
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const ledgerRow = {
    review_id: manifest.review_id,
    root_review_id: manifest.root_review_id,
    parent_review_id: manifest.parent_review_id,
    round: manifest.round,
    same_family: true,
    pre_opus_critic: true,
    created_at: manifest.created_at,
    repo: manifest.repo,
    repo_root: manifest.repo_root,
    git_head: manifest.git_head,
    tier: manifest.tier,
    author_family: manifest.author_family,
    author_model: manifest.author_model,
    author_conversation_id: manifest.author_conversation_id,
    verifier_family: manifest.verifier_family,
    verifier_model: manifest.verifier_model,
    verifier_conversation_id: manifest.verifier_conversation_id,
    verdict: manifest.verdict,
    bar_floor_enforced: manifest.bar_floor_enforced,
    bar_floor_reason: manifest.bar_floor_reason,
    rubric_summary: manifest.rubric_summary,
    upstream_pivot_required: manifest.upstream_pivot_required,
    pivot_reason: manifest.pivot_reason,
    product_used: productUsed,
    product_proof_warning: false,
    evidence_count: manifest.evidence_count,
    duration_seconds: manifest.duration_seconds,
    run_dir: manifest.run_dir,
    review_md: manifest.review_md,
  };

  appendJsonl(repoIndexPath, ledgerRow);
  appendJsonl(opts.globalLedger, ledgerRow);

  if (opts.artifactDir) {
    const mirrorDir = path.join(opts.artifactDir, 'cross-reviews', reviewId);
    fs.mkdirSync(mirrorDir, { recursive: true });
    fs.writeFileSync(
      path.join(mirrorDir, 'review.md'),
      reviewText + (reviewText.endsWith('\n') ? '' : '\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(mirrorDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  let diskReport = null;
  if (!opts.noCompact) {
    diskReport = compactWorktreeAfterCritic(repoRoot, {
      keepMediaRounds: opts.keepMedia,
      protectedRunIds: [reviewId],
      artifactDir: opts.explicitArtifactDir ? opts.artifactDir : '',
      extraMediaDirs: opts.mediaDirs,
      protectedPaths: [...resolvedImages, ...resolvedReferences],
      allowSquash: verdict === 'FIX_FIRST' && !opts.noSquash,
      runWorktreeCompactor: true,
    });
    if (diskReport?.git?.squashAction === 'squashed' && diskReport.git.headAfter) {
      manifest.post_critic_squashed_head = diskReport.git.headAfter;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      if (opts.artifactDir) {
        const mirrorManifestPath = path.join(opts.artifactDir, 'cross-reviews', reviewId, 'manifest.json');
        fs.writeFileSync(mirrorManifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      }
    }
  }

  console.log(`=== PRE-OPUS BRUTAL CRITIC COMPLETE (SAME-FAMILY PRE-GATE) ===`);
  console.log(`Review ID:   ${manifest.review_id}${manifest.parent_review_id ? ` (parent: ${manifest.parent_review_id}, round ${manifest.round})` : ''}`);
  console.log(`Lineage:     ${manifest.author_family} -> ${manifest.verifier_family} (${manifest.verifier_model}) [PRE-OPUS]`);
  console.log(`Verdict:     ${manifest.verdict} (fix P0s, then run \`cross-review.mjs run\` for final opposite-family sign-off)`);
  if (manifest.rubric_summary) {
    const rs = manifest.rubric_summary;
    const badge = formatRubricBadge(rs, manifest.verdict).replace(/^ \| rubric=/, '');
    const dist = rs.distance ? ` — ${rs.distance}` : '';
    const src = rs.rubric_source ? ` [${rs.rubric_source}]` : '';
    console.log(`Rubric:      ${badge || 'reported'}${dist}${src}`);
  }
  if (manifest.upstream_pivot_required) {
    console.log(`Pivot:       UPSTREAM_PIVOT_REQUIRED — ${manifest.pivot_reason}`);
  }
  if (manifest.repo_mutated_by_verifier) {
    console.log(`WARNING:     VERIFIER_MUTATED_REPO — Unexpected git status changes: ${mutatedEntries.join(', ')}`);
  }
  console.log(`Artifacts:   ${manifest.review_md}`);
  if (diskReport) {
    console.log(formatCompactionSummary(diskReport));
    for (const adv of diskReport.advisories || []) console.log(`Advisory:    ${adv}`);
  }
  console.log(`\n--- BRUTAL CRITIC REPORT ---\n`);
  console.log(reviewText);

  if (verdict === 'VERIFICATION_BLOCKED' || verdict === 'UNKNOWN') return 1;
  return 0;
}

async function executeReview(opts) {
  if (opts.sameFamily) {
    console.error(
      'Error: --same-family is not allowed on "run" (cross-family verification requires the opposite family). Use "critic" or "blind --same-family" for pre-Opus checks.',
    );
    return 2;
  }
  if (opts.rubric) {
    console.error(
      'Error: --rubric is only supported on the "critic" subcommand (opposite-family "run" stays binary APPROVED / REWORK_REQUESTED).',
    );
    return 2;
  }
  if (Array.isArray(opts.reference) && opts.reference.length > 0) {
    console.error('Error: --reference is only supported on the "critic" subcommand.');
    return 2;
  }
  if (opts.explicitDeltaFloor) {
    console.error('Error: --delta-floor is only supported on the "critic" subcommand.');
    return 2;
  }
  const authorFamily = normalizeFamily(opts.authorFamily || opts.authorModel);
  if (!authorFamily) {
    console.error('Error: --author-family <gemini|claude> is required.');
    return 2;
  }
  const requestedTier = opts.tier || 'auto';
  if (requestedTier !== 'auto' && !TIER_DEFAULTS[requestedTier]) {
    console.error(
      `Error: unknown --tier "${requestedTier}". Expected one of: auto, ${Object.keys(TIER_DEFAULTS).join(', ')}`,
    );
    return 2;
  }

  const userPrompt = opts.promptFile ? fs.readFileSync(opts.promptFile, 'utf8') : opts.prompt;
  if (!userPrompt || !userPrompt.trim()) {
    console.error('Error: --prompt or --prompt-file is required.');
    return 2;
  }

  const repoRoot = path.resolve(opts.repo);
  if (!fs.existsSync(repoRoot)) {
    console.error(`Error: repo path does not exist: ${repoRoot}`);
    return 2;
  }

  const resolvedPreverifiedMedia = [];
  for (const rawMedia of opts.preverifiedMedia || []) {
    const abs = path.resolve(rawMedia);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      console.error(`Error: preverified media file not found: ${rawMedia}`);
      return 2;
    }
    if (!resolvedPreverifiedMedia.includes(abs)) resolvedPreverifiedMedia.push(abs);
  }

  // Ensure .cross-reviews is git-excluded, resolve durable worktree-safe reviews root, and inspect filtered diff size
  ensureGitExclude(repoRoot);
  const reviewStorage = resolveDurableReviewsRoot(repoRoot);
  const gitBefore = getGitContext(repoRoot, opts.diffBase);
  const resolvedTierInfo =
    requestedTier === 'auto'
      ? selectTierForChange({
          diffMetrics: gitBefore.diffMetrics,
          parent: opts.parent,
          launch: opts.launch,
          images: [...(opts.images || []), ...resolvedPreverifiedMedia],
        })
      : { tier: requestedTier, reason: 'explicit' };
  const effectiveTier = resolvedTierInfo.tier;
  const tierReason = resolvedTierInfo.reason;

  const targetFamily = oppositeFamily(authorFamily);
  const tierCfg = TIER_DEFAULTS[effectiveTier];
  const timeout = opts.timeout || tierCfg.timeout;

  // Discover live opposite-family model via `agy models` unless overridden
  let verifierModel = opts.model.trim();
  if (verifierModel) {
    const modelErr = validateExplicitModel(verifierModel, {
      authorFamily,
      targetFamily,
      sameFamily: false,
      label: 'cross-family review',
    });
    if (modelErr) {
      console.error(modelErr);
      return 2;
    }
  } else {
    const modelsRes = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30000 });
    const available = parseAgyModelsOutput((modelsRes.stdout || '') + '\n' + (modelsRes.stderr || ''));
    verifierModel = selectOppositeModel(available, authorFamily, tierCfg.effort) || '';
    if (!verifierModel) {
      console.error(
        `VERIFICATION_BLOCKED: No live opposite-family (${targetFamily}) frontier model found via \`agy models\`.`,
      );
      return 1;
    }
  }

  const repoReviewsDir = reviewStorage.reviewsRoot;
  const repoIndexPath = path.join(repoReviewsDir, 'index.jsonl');

  // Resolve parent review lineage if --parent provided (across durable & legacy roots + global ledger)
  let round = 1;
  let rootReviewId = null;
  let parentReview = null;
  if (opts.parent) {
    const resolvedParent = resolveParentReviewRecord({
      parentId: opts.parent,
      repoRoot,
      readRoots: reviewStorage.readRoots,
      repoIndexPath,
      globalLedger: opts.globalLedger,
    });
    if (resolvedParent.found && resolvedParent.row) {
      const parentRow = resolvedParent.row;
      round = (Number(parentRow.round) || 1) + 1;
      rootReviewId = parentRow.root_review_id || parentRow.review_id;
      parentReview = {
        review_id: parentRow.review_id,
        round: Number(parentRow.round) || 1,
        reviewText: resolvedParent.reviewText,
      };
    } else {
      round = 2;
      rootReviewId = opts.parent;
    }
  }

  const reviewId = buildReviewId(round, gitBefore.head);
  const runDir = path.join(repoReviewsDir, 'runs', reviewId);
  const evidenceDir = path.join(runDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });

  const invariantFiles = detectRepoInvariants(repoRoot);
  const astGraphCli = resolveAstGraphCli();

  const briefPath = path.join(runDir, 'brief.md');
  const diffPath = path.join(runDir, 'diff.patch');
  const rawPath = path.join(runDir, 'raw.json');
  const reviewPath = path.join(runDir, 'review.md');
  const manifestPath = path.join(runDir, 'manifest.json');

  const brief = buildVerifierPrompt({
    repoRoot,
    authorFamily,
    verifierFamily: targetFamily,
    verifierModel,
    tier: effectiveTier,
    userPrompt,
    launchInfo: opts.launch,
    testCmd: opts.testCmd,
    invariantFiles,
    evidenceDir,
    diffStat: gitBefore.diffStat,
    diffPatch: gitBefore.diffPatch,
    diffPath,
    excludedGeneratedFiles: gitBefore.diffMetrics?.excluded_generated_files || 0,
    statusPorcelain: gitBefore.statusPorcelain,
    astGraphCli,
    images: opts.images,
    preverifiedMedia: resolvedPreverifiedMedia,
    parentReview,
  });

  fs.writeFileSync(briefPath, brief, 'utf8');
  if (gitBefore.diffPatch) fs.writeFileSync(diffPath, gitBefore.diffPatch, 'utf8');

  const agyArgs = [
    '--model', verifierModel,
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--output-format', 'json',
    '--print-timeout', timeout,
    '--print', brief,
  ];

  if (opts.dryRun) {
    const manifest = {
      review_id: reviewId,
      root_review_id: rootReviewId || reviewId,
      parent_review_id: opts.parent || null,
      round,
      dry_run: true,
      created_at: new Date().toISOString(),
      repo: path.basename(repoRoot),
      repo_root: repoRoot,
      git_branch: gitBefore.branch,
      git_head: gitBefore.head,
      requested_tier: requestedTier,
      tier: effectiveTier,
      tier_reason: tierReason,
      diff_metrics: gitBefore.diffMetrics,
      author_family: authorFamily,
      author_model: opts.authorModel || null,
      author_conversation_id: opts.authorConversation || null,
      verifier_family: targetFamily,
      verifier_model: verifierModel,
      timeout,
      preverified_media: resolvedPreverifiedMedia,
      run_dir: runDir,
      brief_md: briefPath,
      evidence_dir: evidenceDir,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ status: 'DRY_RUN', manifest, agy_args_preview: agyArgs.slice(0, -1) }, null, 2));
    return 0;
  }

  const { res, envelope, reviewText, elapsedSec } = await invokeAgyJsonEnvelope(agyArgs, {
    cwd: repoRoot,
    timeoutMs: parseDurationMs(timeout, 480_000) + 30_000,
    rawPath,
    reviewPath,
    fallbackMessage: 'VERDICT: VERIFICATION_BLOCKED\n\nNo output returned by verifier.',
  });

  // Inspect evidence directory & git cleanliness
  const evidenceFiles = fs
    .readdirSync(evidenceDir)
    .filter((f) => !f.startsWith('.'))
    .map((f) => path.join(evidenceDir, f));

  const gitAfter = getGitContext(repoRoot, opts.diffBase);
  const mutatedEntries = detectRepoMutations(gitBefore, gitAfter);

  let verdict = parseVerdictFromMarkdown(reviewText, { preOpus: false });
  if ((res.status !== 0 || res.timedOut) && verdict === 'UNKNOWN') verdict = 'VERIFICATION_BLOCKED';
  const proof = checkProductProof({ tier: effectiveTier, verdict, reviewText, evidenceFiles });

  const manifest = {
    review_id: reviewId,
    root_review_id: rootReviewId || reviewId,
    parent_review_id: opts.parent || null,
    round,
    created_at: new Date().toISOString(),
    repo: path.basename(repoRoot),
    repo_root: repoRoot,
    git_branch: gitBefore.branch,
    git_head: gitBefore.head,
    requested_tier: requestedTier,
    tier: effectiveTier,
    tier_reason: tierReason,
    diff_metrics: gitBefore.diffMetrics,
    author_family: authorFamily,
    author_model: opts.authorModel || null,
    author_conversation_id: opts.authorConversation || null,
    verifier_family: targetFamily,
    verifier_model: verifierModel,
    verifier_conversation_id: envelope?.conversation_id || null,
    verdict,
    exit_code: res.status,
    duration_seconds: envelope?.duration_seconds ?? elapsedSec,
    num_turns: envelope?.num_turns ?? null,
    usage: envelope?.usage ?? null,
    product_used: proof.productUsed,
    product_proof_warning: proof.missingProofWarning,
    evidence_count: evidenceFiles.length,
    evidence_files: evidenceFiles,
    preverified_media: resolvedPreverifiedMedia,
    repo_mutated_by_verifier: mutatedEntries.length > 0,
    mutated_entries: mutatedEntries,
    run_dir: runDir,
    brief_md: briefPath,
    review_md: reviewPath,
    diff_patch: gitBefore.diffPatch ? diffPath : null,
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const ledgerRow = {
    review_id: manifest.review_id,
    root_review_id: manifest.root_review_id,
    parent_review_id: manifest.parent_review_id,
    round: manifest.round,
    created_at: manifest.created_at,
    repo: manifest.repo,
    repo_root: manifest.repo_root,
    git_head: manifest.git_head,
    tier: manifest.tier,
    author_family: manifest.author_family,
    author_model: manifest.author_model,
    author_conversation_id: manifest.author_conversation_id,
    verifier_family: manifest.verifier_family,
    verifier_model: manifest.verifier_model,
    verifier_conversation_id: manifest.verifier_conversation_id,
    verdict: manifest.verdict,
    product_used: manifest.product_used,
    product_proof_warning: manifest.product_proof_warning,
    evidence_count: manifest.evidence_count,
    duration_seconds: manifest.duration_seconds,
    run_dir: manifest.run_dir,
    review_md: manifest.review_md,
  };

  appendJsonl(repoIndexPath, ledgerRow);
  appendJsonl(opts.globalLedger, ledgerRow);

  // Mirror to conversation artifact directory if provided
  if (opts.artifactDir) {
    const mirrorDir = path.join(opts.artifactDir, 'cross-reviews', reviewId);
    fs.mkdirSync(mirrorDir, { recursive: true });
    fs.writeFileSync(
      path.join(mirrorDir, 'review.md'),
      reviewText + (reviewText.endsWith('\n') ? '' : '\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(mirrorDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  let runPruneReport = null;
  if (!opts.noCompact) {
    const crossReviews = pruneCrossReviews(repoRoot, {
      keepMediaRounds: opts.keepMedia,
      protectedRunIds: [reviewId],
    });
    runPruneReport = {
      keepMediaRounds: opts.keepMedia,
      crossReviews,
      totalReclaimedBytes: crossReviews.reclaimedBytes,
    };
  }

  // Emit crisp structured summary + full review text
  console.log(`=== CROSS-FAMILY REVIEW COMPLETE ===`);
  console.log(`Review ID:   ${manifest.review_id}${manifest.parent_review_id ? ` (parent: ${manifest.parent_review_id}, round ${manifest.round})` : ''}`);
  console.log(
    `Tier:        ${manifest.tier}${manifest.requested_tier === 'auto' ? ` (auto: ${manifest.tier_reason}, ${manifest.diff_metrics?.files ?? 0} files / ${manifest.diff_metrics?.lines ?? 0} lines)` : ''}`,
  );
  console.log(`Lineage:     ${manifest.author_family} (${manifest.author_model || 'unspecified'}) -> ${manifest.verifier_family} (${manifest.verifier_model})`);
  if (manifest.verifier_conversation_id) {
    console.log(`Verifier ID: conversation://${manifest.verifier_conversation_id}`);
  }
  console.log(`Verdict:     ${manifest.verdict}`);
  console.log(`Product Use: ${manifest.product_used ? `YES (${manifest.evidence_count} evidence files)` : 'NO'}`);
  if (manifest.product_proof_warning) {
    console.log(`WARNING:     PRODUCT_PROOF_MISSING — Verifier returned APPROVED on tier="${manifest.tier}" with no live product evidence!`);
  }
  if (manifest.repo_mutated_by_verifier) {
    console.log(`WARNING:     VERIFIER_MUTATED_REPO — Unexpected git status changes: ${mutatedEntries.join(', ')}`);
  }
  console.log(`Artifacts:   ${manifest.review_md}`);
  console.log(`Evidence:    ${evidenceDir}`);
  console.log(`Manifest:    ${manifestPath}`);
  if (runPruneReport && runPruneReport.crossReviews.prunedRuns > 0) {
    console.log(formatCompactionSummary(runPruneReport));
  }
  console.log(`\n--- REVIEW REPORT ---\n`);
  console.log(reviewText);

  if (verdict === 'VERIFICATION_BLOCKED' || verdict === 'UNKNOWN') return 1;
  return 0;
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(__filename);

if (isMain) {
  try {
    const { subcommand, opts } = parseCliArgs(process.argv.slice(2));
    if (opts.help || subcommand === 'help') {
      printUsage();
      process.exit(0);
    }
    if (subcommand === 'history') process.exit(runHistory(opts));
    if (subcommand === 'show') process.exit(runShow(opts));
    if (subcommand === 'prune') process.exit(runPrune(opts));
    if (subcommand === 'critic') process.exit(await executeBrutalCritic(opts));
    if (subcommand === 'blind') process.exit(await executeBlindReview(opts));
    if (subcommand === 'run') process.exit(await executeReview(opts));
    console.error(`Unknown subcommand: ${subcommand}`);
    printUsage();
    process.exit(2);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }
}
