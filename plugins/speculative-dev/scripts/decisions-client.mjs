/**
 * Gemini Decisions API (`gemini-decision-2`) Branch-Prediction Client
 * ===================================================================
 *
 * Uses a single forward-pass POST /v1beta/decisions call (zero output tokens)
 * to score each speculative branch candidate across three typed questions:
 *   1. `worth_speculating` (noul)   -> calibrated P(adopt) in [0, 1]
 *   2. `execution_lane`    (choice) -> probabilities over auto_build | propose_only | skip
 *   3. `review_tax`        (score)  -> expected human review cost on a 0..3 rubric
 *
 * Combines calibrated Decisions probabilities with an empirical Beta-Binomial
 * prior from the user's real adopt/discard ledger to gate propose vs auto-build.
 *
 * Never fabricates or mocks API scores: if credentials are missing or the API
 * fails, returns an explicit error status and fails closed for auto-building.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_DECISIONS_MODEL = 'gemini-decision-2';
export const DEFAULT_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const DEFAULT_VERTEX_DECISIONS_LOCATION = 'global';
export const DEFAULT_GET_KEY_URL = 'https://aistudio.google.com/apikey';
export const DEFAULT_KEYCHAIN_SERVICE = 'gemini-api';
export const DEFAULT_KEYCHAIN_CACHE_TTL_MS = 60_000;
export const DEFAULT_KEYCHAIN_TIMEOUT_MS = 1500;
export const DEFAULT_KEYCHAIN_WRITE_TIMEOUT_MS = 3000;
export const DEFAULT_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const MAX_KEYCHAIN_CACHE_ENTRIES = 64;
const keychainCache = new Map();
const adcTokenCache = new Map();

export const IDEA_SIZE_CATALOG = [
  {
    id: 'XS',
    label: 'Tiny win',
    scope: '<50 lines · 1 file',
    detail: 'One-line guard, typo/edge-case fix, or focused unit test; ideal first autoship tier.',
  },
  {
    id: 'S',
    label: 'Quick win',
    scope: '~50–150 lines · 1–2 files',
    detail: 'Isolated guard, targeted test, or crisp ergonomics fix; eligible for Auto-build.',
  },
  {
    id: 'M',
    label: 'Focused slice',
    scope: '~150–400 lines · multi-file',
    detail: 'Scoped feature slice, workflow upgrade, or module refactor; auto-builds only when size ceiling, tax & diff cap permit.',
  },
  {
    id: 'L',
    label: 'Feature / subsystem',
    scope: '~400–1k+ lines · new capability',
    detail: 'Substantial net-new feature, cross-module design, or adversarial rethink; propose-only.',
  },
  {
    id: 'XL',
    label: 'Big bet / epic',
    scope: 'Multi-branch · architectural or orthogonal shift',
    detail: 'Ambitious product bet, paradigm shift, or multi-stage roadmap initiative; propose-only.',
  },
];

export const VALID_IDEA_SIZES = new Set(IDEA_SIZE_CATALOG.map((s) => s.id));
const IDEA_SIZE_BY_ID = new Map(IDEA_SIZE_CATALOG.map((s) => [s.id, s]));
export const IDEA_SIZE_RANK = Object.freeze({ XS: 1, S: 2, M: 3, L: 4, XL: 5 });
export const SIZE_TIER_MAX_DIFF_LINES = Object.freeze({
  XS: 150,
  S: 300,
  M: 700,
  L: 2500,
  XL: 2500,
});
export const AUTO_BUILD_SIZE_LEVELS = Object.freeze(['off', 'XS', 'S', 'M']);
export const AUTO_MERGE_SIZE_LEVELS = Object.freeze(['off', 'XS', 'S']);
export const DEFAULT_AUTOSHIP_CONFIG = Object.freeze({
  autoBuildMaxSize: 'S',
  autoMergeMaxSize: 'off',
  autoMergeMinConfidence: 0.85,
  autoMergeMaxReviewTax: 0.85,
  autoMergeMaxDiffLines: 100,
  requireCleanPrimaryTree: true,
  requireTestsPassed: true,
  requireCrossReview: true,
});

export function normalizeIdeaSize(raw, fallback = '') {
  const s = String(raw || '')
    .trim()
    .toUpperCase();
  if (VALID_IDEA_SIZES.has(s)) return s;
  if (s === 'TINY' || s === 'EXTRA_SMALL' || s === 'EXTRA-SMALL' || s === 'XSMALL') return 'XS';
  if (s === 'SMALL') return 'S';
  if (s === 'MEDIUM' || s === 'MED') return 'M';
  if (s === 'LARGE' || s === 'BIG') return 'L';
  if (s === 'EXTRA_LARGE' || s === 'EXTRA-LARGE' || s === 'EPIC' || s === 'XXL') return 'XL';
  return VALID_IDEA_SIZES.has(fallback) ? fallback : '';
}

export function normalizeAutoBuildMaxSize(raw, fallback = DEFAULT_AUTOSHIP_CONFIG.autoBuildMaxSize) {
  const s = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!s) return AUTO_BUILD_SIZE_LEVELS.includes(fallback) ? fallback : 'S';
  if (s === 'OFF' || s === 'NONE' || s === '0' || s === 'PROPOSE') return 'off';
  const norm = normalizeIdeaSize(s);
  if (norm === 'XS' || norm === 'S' || norm === 'M') return norm;
  return AUTO_BUILD_SIZE_LEVELS.includes(fallback) ? fallback : 'S';
}

export function normalizeAutoMergeMaxSize(raw, fallback = DEFAULT_AUTOSHIP_CONFIG.autoMergeMaxSize) {
  const s = String(raw ?? '')
    .trim()
    .toUpperCase();
  if (!s) return AUTO_MERGE_SIZE_LEVELS.includes(fallback) ? fallback : 'off';
  if (s === 'OFF' || s === 'NONE' || s === '0') return 'off';
  const norm = normalizeIdeaSize(s);
  if (norm === 'XS' || norm === 'S') return norm;
  return AUTO_MERGE_SIZE_LEVELS.includes(fallback) ? fallback : 'off';
}

export function normalizeAutoshipConfig(raw = {}, defaults = DEFAULT_AUTOSHIP_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = defaults && typeof defaults === 'object' ? defaults : DEFAULT_AUTOSHIP_CONFIG;
  const fallbackBuild = normalizeAutoBuildMaxSize(base.autoBuildMaxSize, 'S');
  const fallbackMerge = normalizeAutoMergeMaxSize(base.autoMergeMaxSize, 'off');
  const autoBuildMaxSize = normalizeAutoBuildMaxSize(src.autoBuildMaxSize, fallbackBuild);
  let autoMergeMaxSize = normalizeAutoMergeMaxSize(src.autoMergeMaxSize, fallbackMerge);
  if (autoBuildMaxSize === 'off') {
    autoMergeMaxSize = 'off';
  } else if (
    autoMergeMaxSize !== 'off' &&
    (IDEA_SIZE_RANK[autoMergeMaxSize] || 0) > (IDEA_SIZE_RANK[autoBuildMaxSize] || 0)
  ) {
    autoMergeMaxSize = autoBuildMaxSize === 'XS' ? 'XS' : 'S';
  }
  const minConfRaw = Number(src.autoMergeMinConfidence ?? base.autoMergeMinConfidence ?? 0.85);
  const autoMergeMinConfidence = Number.isFinite(minConfRaw)
    ? Math.max(0.5, Math.min(0.99, Math.round(minConfRaw * 100) / 100))
    : 0.85;
  const maxTaxRaw = Number(src.autoMergeMaxReviewTax ?? base.autoMergeMaxReviewTax ?? 0.85);
  const autoMergeMaxReviewTax = Number.isFinite(maxTaxRaw)
    ? Math.max(0, Math.min(3, Math.round(maxTaxRaw * 100) / 100))
    : 0.85;
  const maxDiffRaw = Number(src.autoMergeMaxDiffLines ?? base.autoMergeMaxDiffLines ?? 100);
  const autoMergeMaxDiffLines = Number.isFinite(maxDiffRaw)
    ? Math.max(10, Math.min(1000, Math.round(maxDiffRaw)))
    : 100;
  const requireCleanPrimaryTree =
    src.requireCleanPrimaryTree !== undefined
      ? Boolean(src.requireCleanPrimaryTree)
      : base.requireCleanPrimaryTree !== false;
  const requireTestsPassed =
    src.requireTestsPassed !== undefined
      ? Boolean(src.requireTestsPassed)
      : base.requireTestsPassed !== false;
  const requireCrossReview =
    src.requireCrossReview !== undefined
      ? Boolean(src.requireCrossReview)
      : base.requireCrossReview !== false;
  return {
    autoBuildMaxSize,
    autoMergeMaxSize,
    autoMergeMinConfidence,
    autoMergeMaxReviewTax,
    autoMergeMaxDiffLines,
    requireCleanPrimaryTree,
    requireTestsPassed,
    requireCrossReview,
  };
}

export function sizeExceedsCeiling(size, ceiling, { unknownAllowed = false } = {}) {
  if (ceiling === 'off') return true;
  const ceilingRank = IDEA_SIZE_RANK[ceiling] || 0;
  if (!ceilingRank) return true;
  const norm = normalizeIdeaSize(size);
  const sizeRank = IDEA_SIZE_RANK[norm] || 0;
  if (!sizeRank) return !unknownAllowed;
  return sizeRank > ceilingRank;
}

export function getIdeaSizeMeta(size) {
  const norm = normalizeIdeaSize(size);
  return norm ? IDEA_SIZE_BY_ID.get(norm) || null : null;
}

export function inferIdeaSize(item = {}) {
  const explicit = normalizeIdeaSize(item?.ideaSize);
  if (explicit) return explicit;
  const angle = String(item?.angle || '').trim();
  if (angle === 'bold_feature' || angle === 'adversarial_challenge') return 'L';
  const filesCount = Array.isArray(item?.files) ? item.files.length : 0;
  const tax = Number(item?.decision?.reviewTax);
  if (Number.isFinite(tax)) {
    if (tax >= 2.4) return 'XL';
    if (tax >= 1.75) return 'L';
    if (tax >= 1.15) return 'M';
    if (tax <= 0.5 && filesCount <= 1) return 'XS';
    return 'S';
  }
  if (filesCount >= 5) return 'L';
  if (filesCount >= 3 || angle === 'cross_session_pattern' || angle === 'creative_leverage') return 'M';
  return 'S';
}

export function resolveMaxDiffLinesForSize(sizeOrProposal, fallback = SIZE_TIER_MAX_DIFF_LINES.S) {
  const norm =
    typeof sizeOrProposal === 'string'
      ? normalizeIdeaSize(sizeOrProposal)
      : sizeOrProposal && typeof sizeOrProposal === 'object'
        ? normalizeIdeaSize(sizeOrProposal.ideaSize) || inferIdeaSize(sizeOrProposal)
        : '';
  return SIZE_TIER_MAX_DIFF_LINES[norm] ?? fallback;
}

export const REVIEW_TAX_RUBRIC = [
  'Trivial triage under 1 minute: isolated fix or test with deterministic pass/fail proof.',
  'Light review of 2 to 5 minutes: focused single-module diff under 120 lines.',
  'Moderate review of 5 to 15 minutes: multi-file logic change with meaningful design choices.',
  'Heavy review over 15 minutes: cross-cutting feature, architectural bet, or high design/merge scope.',
];

export const EXECUTION_LANE_CRITERIA = {
  auto_build:
    'Tiny (XS, <=150 lines) or small (S, <=300 lines), self-contained next step with clear intent and an automated test or verification gate.',
  propose_only:
    'Valuable M/L/XL net-new feature, orthogonal product bet, adversarial blind-spot challenge, or multi-file design tradeoff worth surfacing for human review before writing code.',
  skip:
    'Noise, already completed, generic ungrounded fluff, or low-leverage busywork (cosmetic renames, trivial boilerplate).',
};

function isSafeKeychainIdentifier(value, { allowEmpty = false } = {}) {
  if (value === undefined || value === null) return allowEmpty;
  if (typeof value !== 'string') return false;
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed) return allowEmpty;
  if (trimmed.length > 256) return false;
  if (trimmed.startsWith('-')) return false;
  return true;
}

function isOptOutFlag(value) {
  return /^(1|true)$/i.test(String(value ?? '').trim());
}

function trimNonEmpty(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return '';
  return trimmed;
}

function redactSecret(text, secret) {
  const str = String(text || '');
  if (!secret || typeof secret !== 'string') return str;
  if (secret.length < 4) return str;
  return str.split(secret).join('[REDACTED]');
}

function isValidApiKeyForStorage(apiKey) {
  if (typeof apiKey !== 'string') return false;
  if (apiKey.length === 0 || apiKey.length > 4096) return false;
  if (/[\s\x00-\x1f\x7f]/.test(apiKey)) return false;
  return true;
}

function resolveDefaultDarwinAccount() {
  try {
    const username = os.userInfo()?.username;
    if (isSafeKeychainIdentifier(username, { allowEmpty: false })) {
      return username.trim();
    }
  } catch {
    // fallback below
  }
  const envUser = process.env.USER || process.env.LOGNAME || '';
  if (isSafeKeychainIdentifier(envUser, { allowEmpty: false })) {
    return envUser.trim();
  }
  return '';
}

function extractExecErrorText(err, secret = '') {
  const stderr =
    err?.stderr && typeof err.stderr === 'string'
      ? err.stderr.trim()
      : Buffer.isBuffer(err?.stderr)
        ? err.stderr.toString('utf8').trim()
        : '';
  const raw = stderr || err?.message || String(err || 'Keychain command failed');
  let firstLine = raw.split(/\r?\n/)[0].trim();
  // Defense in depth: never echo `-w <secret>` argv values even for short strings.
  firstLine = firstLine.replace(/(-w\s+)\S+/g, '$1[REDACTED]');
  if (!secret) return firstLine;
  return secret.length >= 4 ? redactSecret(firstLine, secret) : firstLine;
}

/**
 * Formats the user-facing unconfigured credentials message without leaking secrets
 * or recommending plaintext config storage.
 */
export function formatUnconfiguredDecisionsError(keychainService = DEFAULT_KEYCHAIN_SERVICE) {
  const svc = isSafeKeychainIdentifier(keychainService)
    ? keychainService.trim()
    : DEFAULT_KEYCHAIN_SERVICE;
  return `Gemini Decisions API credentials not configured. Run "speculative-cli.mjs auth set --verify" to store a Gemini API key in OS Keychain (service "${svc}", compatible with gemini-api configure), run "speculative-cli.mjs auth vertex --project <gcp-project-id> --verify" for Google Cloud Vertex AI ADC, or set GEMINI_API_KEY to score branches with ${DEFAULT_DECISIONS_MODEL}.`;
}

export function isSafeGcpProjectId(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 100) return false;
  if (trimmed.includes('..') || /[/?#\\]/.test(trimmed)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{1,99}$/.test(trimmed);
}

export function isSafeGcpLocation(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{1,63}$/.test(trimmed);
}

export function isSupportedVertexDecisionsLocation(value) {
  return isSafeGcpLocation(value) && value.trim().toLowerCase() === DEFAULT_VERTEX_DECISIONS_LOCATION;
}

export function formatUnsupportedVertexLocationError(location, sourceLabel = '') {
  const loc = typeof location === 'string' && location.trim() ? location.trim().toLowerCase() : String(location ?? '');
  const from = sourceLabel && sourceLabel !== 'default' ? ` (from ${sourceLabel})` : '';
  return `Unsupported Vertex AI Decisions location "${loc}"${from}: ${DEFAULT_DECISIONS_MODEL} is currently only served on "${DEFAULT_VERTEX_DECISIONS_LOCATION}" (regional endpoints return 404).`;
}

export function buildVertexDecisionsUrl(
  project,
  location = DEFAULT_VERTEX_DECISIONS_LOCATION,
) {
  const proj = typeof project === 'string' ? project.trim() : '';
  if (!isSafeGcpProjectId(proj)) {
    throw new Error(`Invalid Google Cloud project ID for Vertex Decisions API: "${project}"`);
  }
  const rawLoc = typeof location === 'string' && location.trim()
    ? location.trim().toLowerCase()
    : DEFAULT_VERTEX_DECISIONS_LOCATION;
  if (!isSafeGcpLocation(rawLoc)) {
    throw new Error(`Invalid Google Cloud location for Vertex Decisions API: "${location}"`);
  }
  const host =
    rawLoc === 'global'
      ? 'aiplatform.googleapis.com'
      : `${encodeURIComponent(rawLoc)}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${encodeURIComponent(proj)}/locations/${encodeURIComponent(rawLoc)}/decisions`;
}

/**
 * Clears the in-memory Google Cloud ADC OAuth2 access-token cache.
 */
export function clearAdcTokenCache() {
  adcTokenCache.clear();
}

/**
 * Clears the in-memory OS Keychain and Vertex ADC lookup caches (for tests and immediate refresh after write/delete).
 */
export function clearKeychainCache() {
  keychainCache.clear();
  adcTokenCache.clear();
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function resolveDefaultAdcFilePath(env = process.env, platform = process.platform) {
  const explicit = trimNonEmpty(env?.GOOGLE_APPLICATION_CREDENTIALS);
  if (explicit) return explicit;
  if (platform === 'win32') {
    const appData = trimNonEmpty(env?.APPDATA) || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'gcloud', 'application_default_credentials.json');
  }
  const clouddir = trimNonEmpty(env?.CLOUDSDK_CONFIG) || path.join(os.homedir(), '.config', 'gcloud');
  return path.join(clouddir, 'application_default_credentials.json');
}

/**
 * Resolves a short-lived Google Cloud Application Default Credentials (ADC) Bearer token
 * using Node.js built-ins only (zero external npm dependencies):
 *   1. Explicit env token (`SPECULATIVE_DEV_VERTEX_TOKEN` / `GOOGLE_GENAI_ACCESS_TOKEN`)
 *   2. ADC JSON file (`GOOGLE_APPLICATION_CREDENTIALS` or `~/.config/gcloud/application_default_credentials.json`)
 *      supporting both `authorized_user` (OAuth2 refresh token) and `service_account` (RS256 JWT)
 *   3. Cloud Run / GCE metadata server (`metadata.google.internal`) when `K_SERVICE` / `GCE_METADATA_HOST` is set
 *   4. `gcloud auth application-default print-access-token` CLI fallback
 */
export function isAdcReauthError(text) {
  return /\b(?:invalid_rapt|invalid_grant|rapt_required|reauth(?:enticat(?:e|ion))?)\b|token has been expired or revoked|application-default login/i.test(
    String(text || ''),
  );
}

export async function resolveVertexAdcToken({
  env = process.env,
  fetchImpl = globalThis.fetch,
  execFileSyncImpl = execFileSync,
  fsImpl = fs,
  platform = process.platform,
  nowMs = Date.now(),
  timeoutMs = 5000,
} = {}) {
  const e = env && typeof env === 'object' ? env : {};
  const explicitToken =
    trimNonEmpty(e.SPECULATIVE_DEV_VERTEX_TOKEN) || trimNonEmpty(e.GOOGLE_GENAI_ACCESS_TOKEN);
  if (explicitToken) {
    return { ok: true, accessToken: explicitToken, source: 'env-token' };
  }

  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const adcPath = resolveDefaultAdcFilePath(e, platform);
  let adcMtimeMs = 0;
  if (adcPath) {
    try {
      if (typeof fsImpl.statSync === 'function' && fsImpl.existsSync(adcPath)) {
        adcMtimeMs = Number(fsImpl.statSync(adcPath)?.mtimeMs || 0);
      }
    } catch {
      adcMtimeMs = 0;
    }
  }
  const cacheKey = `adc:${adcPath}:${adcMtimeMs}`;
  const cached = adcTokenCache.get(cacheKey);
  if (cached && now < cached.expiresAt && cached.accessToken) {
    return { ok: true, accessToken: cached.accessToken, source: cached.source };
  }

  const errors = [];
  let needsReauth = false;

  if (adcPath && typeof fetchImpl === 'function') {
    let rawJson = '';
    try {
      if (fsImpl.existsSync(adcPath)) {
        rawJson = fsImpl.readFileSync(adcPath, 'utf8');
      }
    } catch {
      rawJson = '';
    }
    if (rawJson) {
      let cred = null;
      try {
        cred = JSON.parse(rawJson);
      } catch {
        errors.push('Invalid JSON in Google Cloud ADC credentials file');
      }
      if (cred && cred.type === 'authorized_user' && cred.client_id && cred.client_secret && cred.refresh_token) {
        try {
          const tokenUrl = trimNonEmpty(cred.token_uri) || DEFAULT_OAUTH_TOKEN_URL;
          const body = new URLSearchParams({
            client_id: String(cred.client_id),
            client_secret: String(cred.client_secret),
            refresh_token: String(cred.refresh_token),
            grant_type: 'refresh_token',
          }).toString();
          const res = await fetchImpl(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
          const txt = await res.text();
          let parsed = null;
          try {
            parsed = txt ? JSON.parse(txt) : null;
          } catch {
            parsed = null;
          }
          const tok = trimNonEmpty(parsed?.access_token);
          if (res.ok && tok) {
            const ttlSec = Math.max(60, Number(parsed?.expires_in || 3600) - 60);
            adcTokenCache.set(cacheKey, {
              accessToken: tok,
              source: 'adc-authorized-user',
              expiresAt: now + ttlSec * 1000,
            });
            return { ok: true, accessToken: tok, source: 'adc-authorized-user' };
          }
          const safeMsg = redactSecret(
            redactSecret(parsed?.error_description || parsed?.error || `HTTP ${res.status}`, String(cred.refresh_token)),
            String(cred.client_secret),
          );
          const reauth = isAdcReauthError(parsed?.error) || isAdcReauthError(safeMsg);
          if (reauth) needsReauth = true;
          errors.push(
            reauth
              ? `ADC OAuth refresh failed: ${safeMsg}. Run "gcloud auth application-default login" to re-authenticate.`
              : `ADC OAuth refresh failed: ${safeMsg}`,
          );
        } catch (err) {
          const safeMsg = redactSecret(
            redactSecret(err?.message || String(err), String(cred.refresh_token)),
            String(cred.client_secret),
          );
          errors.push(`ADC OAuth refresh error: ${safeMsg}`);
        }
      } else if (cred && cred.type === 'service_account' && cred.client_email && cred.private_key) {
        try {
          const tokenUrl = trimNonEmpty(cred.token_uri) || DEFAULT_OAUTH_TOKEN_URL;
          const iat = Math.floor(now / 1000);
          const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
          const claim = base64UrlEncode(
            JSON.stringify({
              iss: cred.client_email,
              scope: 'https://www.googleapis.com/auth/cloud-platform',
              aud: tokenUrl,
              iat,
              exp: iat + 3600,
            }),
          );
          const signer = crypto.createSign('RSA-SHA256');
          signer.update(`${header}.${claim}`);
          signer.end();
          const sig = base64UrlEncode(signer.sign(cred.private_key));
          const body = new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${header}.${claim}.${sig}`,
          }).toString();
          const res = await fetchImpl(tokenUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
          const txt = await res.text();
          let parsed = null;
          try {
            parsed = txt ? JSON.parse(txt) : null;
          } catch {
            parsed = null;
          }
          const tok = trimNonEmpty(parsed?.access_token);
          if (res.ok && tok) {
            const ttlSec = Math.max(60, Number(parsed?.expires_in || 3600) - 60);
            adcTokenCache.set(cacheKey, {
              accessToken: tok,
              source: 'adc-service-account',
              expiresAt: now + ttlSec * 1000,
            });
            return { ok: true, accessToken: tok, source: 'adc-service-account' };
          }
          errors.push(`Service account token exchange failed (HTTP ${res.status})`);
        } catch (err) {
          errors.push(`Service account JWT sign/exchange failed: ${err?.message || String(err)}`);
        }
      }
    }
  }

  if ((trimNonEmpty(e.K_SERVICE) || trimNonEmpty(e.GCE_METADATA_HOST)) && typeof fetchImpl === 'function') {
    try {
      const host = trimNonEmpty(e.GCE_METADATA_HOST) || 'metadata.google.internal';
      const res = await fetchImpl(
        `http://${host}/computeMetadata/v1/instance/service-accounts/default/token`,
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: AbortSignal.timeout(1200),
        },
      );
      const txt = await res.text();
      const parsed = txt ? JSON.parse(txt) : null;
      const tok = trimNonEmpty(parsed?.access_token);
      if (res.ok && tok) {
        const ttlSec = Math.max(60, Number(parsed?.expires_in || 1800) - 60);
        adcTokenCache.set(cacheKey, {
          accessToken: tok,
          source: 'adc-metadata',
          expiresAt: now + ttlSec * 1000,
        });
        return { ok: true, accessToken: tok, source: 'adc-metadata' };
      }
    } catch (err) {
      errors.push(`Metadata token failed: ${err?.message || String(err)}`);
    }
  }

  try {
    const raw = execFileSyncImpl('gcloud', ['auth', 'application-default', 'print-access-token'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tok = trimNonEmpty(typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : '');
    if (tok) {
      adcTokenCache.set(cacheKey, {
        accessToken: tok,
        source: 'adc-gcloud',
        expiresAt: now + 30 * 60_000,
      });
      return { ok: true, accessToken: tok, source: 'adc-gcloud' };
    }
  } catch (err) {
    const gcloudErr = extractExecErrorText(err);
    if (isAdcReauthError(gcloudErr)) {
      needsReauth = true;
    }
    // fallback exhausted
  }

  return {
    ok: false,
    accessToken: '',
    source: 'none',
    needsReauth,
    error:
      errors[0] ||
      'Google Cloud Application Default Credentials not found. Run "gcloud auth application-default login" or configure an API key via "speculative-cli.mjs auth set --verify".',
  };
}

/**
 * Stores a Gemini API key in the OS Keychain / Keystore without passing secrets through a shell.
 * Calls `clearKeychainCache()` on success and never logs or returns the secret.
 */
export function writeKeychainSecret({
  apiKey,
  service = DEFAULT_KEYCHAIN_SERVICE,
  account = '',
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  timeoutMs = DEFAULT_KEYCHAIN_WRITE_TIMEOUT_MS,
} = {}) {
  if (!isValidApiKeyForStorage(apiKey)) {
    return {
      ok: false,
      error: 'Invalid API key: must be a non-empty string without whitespace, newlines, or control characters.',
    };
  }
  if (!isSafeKeychainIdentifier(service, { allowEmpty: false })) {
    return { ok: false, error: 'Invalid Keychain service name.' };
  }
  if (!isSafeKeychainIdentifier(account, { allowEmpty: true })) {
    return { ok: false, error: 'Invalid Keychain account name.' };
  }

  const safeService = service.trim();
  const safeAccount = typeof account === 'string' ? account.trim() : '';
  const parsedTimeout = Number(timeoutMs);
  const timeout =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_KEYCHAIN_WRITE_TIMEOUT_MS;

  if (platform === 'darwin') {
    const resolvedAccount = safeAccount || resolveDefaultDarwinAccount();
    if (!isSafeKeychainIdentifier(resolvedAccount, { allowEmpty: false })) {
      return { ok: false, error: 'Unable to determine a valid macOS Keychain account name.' };
    }
    try {
      execFileSyncImpl(
        'security',
        ['add-generic-password', '-U', '-s', safeService, '-a', resolvedAccount, '-w', apiKey],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          timeout,
        },
      );
      clearKeychainCache();
      return { ok: true, service: safeService, account: resolvedAccount };
    } catch (err) {
      return {
        ok: false,
        error: `Failed to store key in macOS Keychain: ${extractExecErrorText(err, apiKey)}`,
      };
    }
  }

  if (platform === 'linux') {
    const args = [
      'store',
      '--label=Gemini API Key (speculative-dev)',
      'service',
      safeService,
      ...(safeAccount ? ['account', safeAccount] : []),
    ];
    try {
      execFileSyncImpl('secret-tool', args, {
        input: apiKey,
        stdio: ['pipe', 'ignore', 'pipe'],
        timeout,
      });
      clearKeychainCache();
      return { ok: true, service: safeService, account: safeAccount };
    } catch (err) {
      return {
        ok: false,
        error: `Failed to store key with secret-tool: ${extractExecErrorText(err, apiKey)}`,
      };
    }
  }

  return {
    ok: false,
    error: `OS Keychain storage is not supported on platform "${platform}". Set GEMINI_API_KEY in your shell environment instead.`,
  };
}

/**
 * Deletes a stored Gemini API key from the OS Keychain / Keystore.
 * Calls `clearKeychainCache()` on success.
 */
export function deleteKeychainSecret({
  service = DEFAULT_KEYCHAIN_SERVICE,
  account = '',
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  timeoutMs = DEFAULT_KEYCHAIN_WRITE_TIMEOUT_MS,
} = {}) {
  if (!isSafeKeychainIdentifier(service, { allowEmpty: false })) {
    return { ok: false, error: 'Invalid Keychain service name.' };
  }
  if (!isSafeKeychainIdentifier(account, { allowEmpty: true })) {
    return { ok: false, error: 'Invalid Keychain account name.' };
  }

  const safeService = service.trim();
  const safeAccount = typeof account === 'string' ? account.trim() : '';
  const parsedTimeout = Number(timeoutMs);
  const timeout =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_KEYCHAIN_WRITE_TIMEOUT_MS;

  if (platform === 'darwin') {
    const args = [
      'delete-generic-password',
      '-s',
      safeService,
      ...(safeAccount ? ['-a', safeAccount] : []),
    ];
    try {
      execFileSyncImpl('security', args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout,
      });
      clearKeychainCache();
      return { ok: true, service: safeService, account: safeAccount };
    } catch (err) {
      return {
        ok: false,
        error: `Failed to remove key from macOS Keychain: ${extractExecErrorText(err)}`,
      };
    }
  }

  if (platform === 'linux') {
    const args = [
      'clear',
      'service',
      safeService,
      ...(safeAccount ? ['account', safeAccount] : []),
    ];
    try {
      execFileSyncImpl('secret-tool', args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout,
      });
      clearKeychainCache();
      return { ok: true, service: safeService, account: safeAccount };
    } catch (err) {
      return {
        ok: false,
        error: `Failed to remove key with secret-tool: ${extractExecErrorText(err)}`,
      };
    }
  }

  return {
    ok: false,
    error: `OS Keychain removal is not supported on platform "${platform}".`,
  };
}

/**
 * Reads a secret from the OS Keychain / Keystore (macOS `security` or Linux `secret-tool`).
 * Never throws; returns `''` on invalid inputs, unsupported platforms, or lookup errors.
 */
export function readKeychainSecret({
  service = DEFAULT_KEYCHAIN_SERVICE,
  account = '',
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  timeoutMs = DEFAULT_KEYCHAIN_TIMEOUT_MS,
} = {}) {
  if (!isSafeKeychainIdentifier(service, { allowEmpty: false })) return '';
  if (!isSafeKeychainIdentifier(account, { allowEmpty: true })) return '';

  const safeService = service.trim();
  const safeAccount = typeof account === 'string' ? account.trim() : '';
  const parsedTimeout = Number(timeoutMs);
  const timeout =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_KEYCHAIN_TIMEOUT_MS;

  let cmd = '';
  let args = [];
  if (platform === 'darwin') {
    cmd = 'security';
    args = [
      'find-generic-password',
      '-s',
      safeService,
      ...(safeAccount ? ['-a', safeAccount] : []),
      '-w',
    ];
  } else if (platform === 'linux') {
    cmd = 'secret-tool';
    args = [
      'lookup',
      'service',
      safeService,
      ...(safeAccount ? ['account', safeAccount] : []),
    ];
  } else {
    return '';
  }

  try {
    const raw = execFileSyncImpl(cmd, args, {
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : '';
    return trimNonEmpty(text);
  } catch {
    return '';
  }
}

/**
 * Cached wrapper around `readKeychainSecret` with an in-memory TTL so repeated
 * `/api/state` polls and Stop hooks do not fork `security` / `secret-tool` every tick.
 */
export function readKeychainSecretCached({
  service = DEFAULT_KEYCHAIN_SERVICE,
  account = '',
  platform = process.platform,
  execFileSyncImpl = execFileSync,
  timeoutMs = DEFAULT_KEYCHAIN_TIMEOUT_MS,
  ttlMs = DEFAULT_KEYCHAIN_CACHE_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  if (!isSafeKeychainIdentifier(service, { allowEmpty: false })) return '';
  if (!isSafeKeychainIdentifier(account, { allowEmpty: true })) return '';

  const safeService = service.trim();
  const safeAccount = typeof account === 'string' ? account.trim() : '';
  const effectivePlatform = String(platform || process.platform);
  const parsedTtl = Number(ttlMs);
  const effectiveTtl = Number.isFinite(parsedTtl) ? parsedTtl : DEFAULT_KEYCHAIN_CACHE_TTL_MS;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();

  if (effectiveTtl <= 0) {
    return readKeychainSecret({
      service: safeService,
      account: safeAccount,
      platform: effectivePlatform,
      execFileSyncImpl,
      timeoutMs,
    });
  }

  const cacheKey = JSON.stringify([safeService, safeAccount, effectivePlatform]);
  const cached = keychainCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return cached.value;
  }

  const value = readKeychainSecret({
    service: safeService,
    account: safeAccount,
    platform: effectivePlatform,
    execFileSyncImpl,
    timeoutMs,
  });

  if (keychainCache.size >= MAX_KEYCHAIN_CACHE_ENTRIES && !keychainCache.has(cacheKey)) {
    keychainCache.clear();
  }
  keychainCache.set(cacheKey, { value, expiresAt: now + effectiveTtl });
  return value;
}

/**
 * Resolves Decisions API credentials from env, explicit config, OS Keychain, or
 * Google Cloud Vertex AI Application Default Credentials (`vertex-adc`) without leaking secrets.
 * Precedence:
 *   1. env.SPECULATIVE_DEV_VERTEX_PROJECT / SPECULATIVE_DEV_USE_VERTEX=1 (source: 'vertex-adc')
 *   2. env.SPECULATIVE_DEV_API_KEY / GEMINI_API_KEY / GOOGLE_API_KEY     (source: 'env')
 *   3. config.useVertex === true && vertexProject                        (source: 'vertex-adc')
 *   4. config.apiKey                                                     (source: 'config')
 *   5. OS Keychain                                                       (source: 'keychain')
 *   6. config.vertexProject (when useVertex !== false)                   (source: 'vertex-adc')
 */
export function resolveDecisionsAuth(config = {}, env = process.env, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const e = env && typeof env === 'object' ? env : {};
  const opts = options && typeof options === 'object' ? options : {};

  const rawKeychainService =
    e.SPECULATIVE_DEV_KEYCHAIN_SERVICE !== undefined && e.SPECULATIVE_DEV_KEYCHAIN_SERVICE !== ''
      ? e.SPECULATIVE_DEV_KEYCHAIN_SERVICE
      : cfg.keychainService !== undefined && cfg.keychainService !== ''
        ? cfg.keychainService
        : DEFAULT_KEYCHAIN_SERVICE;
  const rawKeychainAccount =
    e.SPECULATIVE_DEV_KEYCHAIN_ACCOUNT !== undefined && e.SPECULATIVE_DEV_KEYCHAIN_ACCOUNT !== ''
      ? e.SPECULATIVE_DEV_KEYCHAIN_ACCOUNT
      : cfg.keychainAccount !== undefined
        ? cfg.keychainAccount
        : '';
  const keychainService = isSafeKeychainIdentifier(rawKeychainService)
    ? rawKeychainService.trim()
    : DEFAULT_KEYCHAIN_SERVICE;

  const explicitUrlOverride =
    trimNonEmpty(e.SPECULATIVE_DEV_DECISIONS_URL) ||
    (trimNonEmpty(cfg.baseUrl) && trimNonEmpty(cfg.baseUrl) !== DEFAULT_DECISIONS_URL
      ? trimNonEmpty(cfg.baseUrl)
      : '');
  const baseUrl =
    trimNonEmpty(e.SPECULATIVE_DEV_DECISIONS_URL) ||
    trimNonEmpty(cfg.baseUrl) ||
    DEFAULT_DECISIONS_URL;
  const model =
    trimNonEmpty(e.SPECULATIVE_DEV_DECISIONS_MODEL) ||
    trimNonEmpty(cfg.model) ||
    DEFAULT_DECISIONS_MODEL;

  const envUseVertex = isOptOutFlag(e.SPECULATIVE_DEV_USE_VERTEX);
  const envVertexProj = trimNonEmpty(e.SPECULATIVE_DEV_VERTEX_PROJECT);
  const warnings = [];
  const projCandidates = [
    ['SPECULATIVE_DEV_VERTEX_PROJECT', envVertexProj],
    ['config.vertexProject', trimNonEmpty(cfg.vertexProject)],
    ...(envUseVertex || cfg.useVertex === true
      ? [['GOOGLE_CLOUD_PROJECT', trimNonEmpty(e.GOOGLE_CLOUD_PROJECT)], ['GCP_PROJECT_ID', trimNonEmpty(e.GCP_PROJECT_ID)], ['GCLOUD_PROJECT', trimNonEmpty(e.GCLOUD_PROJECT)]]
      : []),
  ].filter(([, v]) => Boolean(v));
  const [projSrc, rawVertexProject] = projCandidates[0] || ['', ''];
  const vertexProject = isSafeGcpProjectId(rawVertexProject) ? rawVertexProject : '';
  if (rawVertexProject && !vertexProject) {
    const err = `Invalid Google Cloud project ID "${rawVertexProject}" in ${projSrc} (must be 2-100 chars matching [A-Za-z0-9][A-Za-z0-9._:-] without ".." or URL separators).`;
    if (projSrc === 'SPECULATIVE_DEV_VERTEX_PROJECT') {
      return { configured: false, authType: 'none', apiKey: '', source: 'none', baseUrl, vertexProject: '', vertexLocation: '', model, keychainService, error: err, warnings: [err] };
    }
    warnings.push(err);
  }
  const envVertexLoc = trimNonEmpty(e.SPECULATIVE_DEV_VERTEX_LOCATION);
  const [locSrc, rawVertexLocation] = [['SPECULATIVE_DEV_VERTEX_LOCATION', envVertexLoc], ['config.vertexLocation', trimNonEmpty(cfg.vertexLocation)]].find(([, v]) => Boolean(v)) || ['default', DEFAULT_VERTEX_DECISIONS_LOCATION];
  const safeLoc = isSafeGcpLocation(rawVertexLocation);
  if (rawVertexLocation && !safeLoc) warnings.push(`Invalid Google Cloud location "${rawVertexLocation}" in ${locSrc}; falling back to "${DEFAULT_VERTEX_DECISIONS_LOCATION}".`);
  const vertexLocation = safeLoc ? rawVertexLocation.toLowerCase() : DEFAULT_VERTEX_DECISIONS_LOCATION;
  const unsupportedLocationError = !explicitUrlOverride && !isSupportedVertexDecisionsLocation(vertexLocation)
    ? formatUnsupportedVertexLocationError(vertexLocation, locSrc)
    : '';

  const vertexWarnings = unsupportedLocationError ? [...warnings, unsupportedLocationError] : warnings;
  const makeVertexAuth = () => ({
    configured: !unsupportedLocationError,
    authType: 'vertex',
    apiKey: '',
    source: 'vertex-adc',
    baseUrl: explicitUrlOverride || buildVertexDecisionsUrl(vertexProject, vertexLocation),
    vertexProject,
    vertexLocation,
    vertexProjectEnvVar: projSrc === 'config.vertexProject' ? '' : projSrc,
    vertexLocationEnvVar: locSrc === 'SPECULATIVE_DEV_VERTEX_LOCATION' ? locSrc : '',
    ...(unsupportedLocationError ? { error: unsupportedLocationError } : {}),
    ...(vertexWarnings.length ? { warnings: vertexWarnings } : {}),
    model,
    keychainService,
  });

  if ((envUseVertex || envVertexProj) && vertexProject) {
    return makeVertexAuth();
  }

  const activeEnvKeyVars = [['SPECULATIVE_DEV_API_KEY', trimNonEmpty(e.SPECULATIVE_DEV_API_KEY)], ['GEMINI_API_KEY', trimNonEmpty(e.GEMINI_API_KEY)], ['GOOGLE_API_KEY', trimNonEmpty(e.GOOGLE_API_KEY)]].filter(([, v]) => Boolean(v));
  const envKey = activeEnvKeyVars[0]?.[1] || '';
  if (envKey) {
    const envVars = activeEnvKeyVars.map(([k]) => k);
    return {
      configured: true,
      authType: 'api-key',
      apiKey: envKey,
      source: 'env',
      envVar: envVars[0],
      envVars,
      baseUrl,
      vertexProject: '',
      vertexLocation: '',
      model,
      keychainService,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  if (cfg.useVertex === true && vertexProject) {
    return makeVertexAuth();
  }

  const configKey = trimNonEmpty(cfg.apiKey);
  if (configKey) {
    return {
      configured: true,
      authType: 'api-key',
      apiKey: configKey,
      source: 'config',
      baseUrl,
      vertexProject: '',
      vertexLocation: '',
      model,
      keychainService,
    };
  }

  const keychainDisabled =
    cfg.useKeychain === false ||
    isOptOutFlag(e.GEMINI_NO_KEYRING) ||
    isOptOutFlag(e.SPECULATIVE_DEV_NO_KEYCHAIN);

  if (!keychainDisabled) {
    const reader =
      typeof opts.readKeychainImpl === 'function' ? opts.readKeychainImpl : readKeychainSecretCached;
    let rawSecret = '';
    try {
      rawSecret = reader({
        service: rawKeychainService,
        account: rawKeychainAccount,
        platform: opts.platform,
        execFileSyncImpl: opts.execFileSyncImpl,
        timeoutMs: opts.keychainTimeoutMs,
        ttlMs: opts.keychainCacheTtlMs,
        nowMs: opts.nowMs,
      });
    } catch {
      rawSecret = '';
    }
    const keychainKey = trimNonEmpty(rawSecret);
    if (keychainKey) {
      return {
        configured: true,
        authType: 'api-key',
        apiKey: keychainKey,
        source: 'keychain',
        baseUrl,
        vertexProject: '',
        vertexLocation: '',
        model,
        keychainService,
      };
    }
  }

  if (vertexProject && cfg.useVertex !== false) {
    return makeVertexAuth();
  }

  return {
    configured: false,
    authType: 'none',
    apiKey: '',
    source: 'none',
    baseUrl,
    vertexProject: '',
    vertexLocation: '',
    model,
    keychainService,
    ...(rawVertexProject && !vertexProject && warnings[0] ? { error: warnings[0] } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * Builds the exact `/v1beta/decisions` request payload for one candidate branch.
 */
export function buildDecisionRequest(candidate, historySummary = {}, model = DEFAULT_DECISIONS_MODEL) {
  const ideaSize = normalizeIdeaSize(candidate.ideaSize);
  const sizeMeta = ideaSize ? getIdeaSizeMeta(ideaSize) : null;
  const repoContext = [
    `Repository: ${candidate.repoName || candidate.repoPath || 'unknown'}`,
    `Candidate title: ${candidate.title}`,
    `Category: ${candidate.category || 'follow_up'}`,
    `Source signal: ${candidate.sourceKind || 'conversation'}`,
    candidate.angle ? `Synthesis angle: ${candidate.angle}` : '',
    sizeMeta ? `Estimated idea size: ${sizeMeta.id} (${sizeMeta.label}, ${sizeMeta.scope})` : '',
    candidate.challengeNote ? `Adversarial challenge: ${candidate.challengeNote}` : '',
    candidate.branchContext ? `Branch context: ${candidate.branchContext}` : '',
    candidate.activeBranches?.length
      ? `Active repo branches: ${candidate.activeBranches.slice(0, 6).join(', ')}`
      : '',
    (() => {
      const ids =
        Array.isArray(candidate.linkedSessions) && candidate.linkedSessions.length > 0
          ? candidate.linkedSessions
              .map((s) => String(s?.shortId || s?.id || '').trim().slice(0, 8))
              .filter(Boolean)
          : Array.isArray(candidate.linkedSessionIds) && candidate.linkedSessionIds.length > 0
            ? candidate.linkedSessionIds.map((s) => String(s || '').trim().slice(0, 8)).filter(Boolean)
            : candidate.conversationId
              ? [String(candidate.conversationId).trim().slice(0, 8)]
              : [];
      if (ids.length >= 2) {
        return `Cross-session references: ${ids.length} sessions (${ids.join(', ')})`;
      }
      if (ids.length === 1) {
        return `Spawning session: ${ids[0]}`;
      }
      return 'Origin: Code only (no spawning session)';
    })(),
    candidate.sourceDoc ? `Source roadmap doc: ${candidate.sourceDoc}` : '',
    Number(candidate.unblocksCount || 0) > 0
      ? `Dependency impact: Unblocks ${candidate.unblocksCount} downstream project item${candidate.unblocksCount === 1 ? '' : 's'}`
      : '',
    candidate.astBlastRadius?.summary
      ? `AST blast radius: ${candidate.astBlastRadius.summary}${candidate.astBlastRadius.affectedRoutes?.length ? ` (routes: ${candidate.astBlastRadius.affectedRoutes.join(', ')})` : ''}`
      : '',
    candidate.targetedTestCommand
      ? `AST targeted test command: ${candidate.targetedTestCommand}`
      : '',
    candidate.projectLawsDigest
      ? `Project laws reminder:\n${scrubFeedbackText(candidate.projectLawsDigest).slice(0, 350)}`
      : '',
    candidate.impactSummary
      ? `Impact & value: ${candidate.impactSummary}`
      : candidate.rationale
        ? `Rationale: ${candidate.rationale}`
        : '',
    candidate.technicalNotes
      ? `Technical notes (what's new): ${candidate.technicalNotes}`
      : candidate.implementationSketch
        ? `Technical notes (what's new): ${candidate.implementationSketch}`
        : "Technical notes (what's new): none provided",
    candidate.evidence ? `Evidence excerpt:\n${candidate.evidence}` : '',
    candidate.files?.length ? `Referenced files: ${candidate.files.join(', ')}` : '',
    candidate.testHint ? `Detected verification command: ${candidate.testHint}` : 'Detected verification command: none',
    candidate.recentCommits?.length
      ? `Recent commits:\n${candidate.recentCommits.slice(0, 5).map((c) => `- ${c}`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const feedbackContext = buildFeedbackBlock(historySummary);

  return {
    model,
    input: [
      { type: 'text', text: repoContext },
      ...(feedbackContext ? [{ type: 'text', text: feedbackContext }] : []),
    ],
    questions: {
      worth_speculating: {
        type: 'noul',
        instructions:
          'Is this candidate idea a genuine, high-signal proposal that the developer is likely to value or pursue rather than dismiss as noise?',
        criteria: {
          true_description:
            'Directly grounded in the repository and active direction: an unresolved request, active branch momentum, an unblocked roadmap deliverable, an untested high fan-in AST hub, unresolved review debt, a cross-session/cross-repo pattern, OR a substantive M/L/XL net-new feature, orthogonal product capability, or sharp adversarial challenge exposing a real blind spot or architectural ceiling.',
          false_description:
            'Already done or already exists in the repo, UI navigation/deep links (e.g. sidecar:// or "Open Speculative Inbox"), manual user settings clicks, generic platitude ungrounded in the repo, candidates whose technical notes fail to identify any net-new code or behavior change, non-code git ops (push/commit), low-leverage busywork (cosmetic renames, trivial boilerplate tests), or likely to annoy the developer as review noise.',
        },
      },
      execution_lane: {
        type: 'choice',
        instructions:
          'Considering scope clarity, blast radius, and whether automated tests can verify it, which lane should the speculative plugin use?',
        criteria: EXECUTION_LANE_CRITERIA,
      },
      review_tax: {
        type: 'score',
        instructions:
          'How expensive will this speculative branch be for a human developer to verify and triage?',
        criteria: REVIEW_TAX_RUBRIC,
      },
    },
  };
}

const FEEDBACK_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b/g,
  /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
];

function scrubFeedbackText(text) {
  let out = String(text || '');
  for (const re of FEEDBACK_SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

const PREF_LABELS = {
  new_features: 'Net-new features & capabilities',
  bold_bets: 'Bold bets & adversarial challenges',
  edge_case_tests: 'Regression & edge-case tests',
  reliability_guards: 'Bug & reliability guards',
  perf_checks: 'Performance & frame-budget checks',
  ui_polish: 'UI, layout & accessibility polish',
  small_refactors: 'Small simplification & cleanup',
  docs_copy: 'Docs & copy tweaks',
  cosmetic_renames: 'Cosmetic formatting or renames',
  speculative_features: 'Unrequested new features',
  dirty_wip: 'Touching uncommitted WIP files',
};

function buildFeedbackBlock(historySummary = {}) {
  const adopted = Number(historySummary.adopted) || 0;
  const discarded = Number(historySummary.discarded) || 0;
  const thumbsUp = Number(historySummary.thumbsUp) || 0;
  const thumbsDown = Number(historySummary.thumbsDown) || 0;
  const recentRejects = Array.isArray(historySummary.recentDiscardReasons)
    ? historySummary.recentDiscardReasons.slice(0, 5)
    : [];
  const recentUpvoted = Array.isArray(historySummary.recentUpvoted)
    ? historySummary.recentUpvoted.slice(0, 6)
    : [];
  const recentDownvoted = Array.isArray(historySummary.recentDownvoted)
    ? historySummary.recentDownvoted.slice(0, 6)
    : [];
  const anglePrefs =
    historySummary.anglePreferences && typeof historySummary.anglePreferences === 'object'
      ? Object.entries(historySummary.anglePreferences)
          .filter(([, counts]) => (counts?.up || 0) + (counts?.down || 0) > 0)
          .slice(0, 5)
      : [];
  const sizePrefs =
    historySummary.sizePreferences && typeof historySummary.sizePreferences === 'object'
      ? Object.entries(historySummary.sizePreferences)
          .filter(([, counts]) => (counts?.up || 0) + (counts?.down || 0) > 0)
          .slice(0, 5)
      : [];
  const prefs = historySummary.preferences || {};
  const tasteRules = Array.isArray(historySummary.tasteRules)
    ? historySummary.tasteRules.slice(0, 8)
    : [];
  const validityFeedback = Array.isArray(historySummary.validityFeedback)
    ? historySummary.validityFeedback.slice(0, 12)
    : [];
  const validityNegOrSteer = validityFeedback
    .filter((v) => v && (v.polarity === 'negative' || v.polarity === 'steer'))
    .slice(0, 6);
  const validityBuiltMyself = validityFeedback
    .filter((v) => v && v.feedbackReasonId === 'built_myself')
    .slice(0, 6);
  const hasPrefs =
    Boolean(prefs.impactFocus?.length) ||
    Boolean(prefs.avoidWork?.length) ||
    Boolean(prefs.focusRepos?.length) ||
    Boolean(prefs.ignoreRepos?.length) ||
    Boolean(typeof prefs.customGuidance === 'string' && prefs.customGuidance.trim());

  if (
    adopted === 0 &&
    discarded === 0 &&
    thumbsUp === 0 &&
    thumbsDown === 0 &&
    recentRejects.length === 0 &&
    recentUpvoted.length === 0 &&
    recentDownvoted.length === 0 &&
    validityNegOrSteer.length === 0 &&
    validityBuiltMyself.length === 0 &&
    !hasPrefs &&
    tasteRules.length === 0
  ) {
    return '';
  }

  const lines = [];
  if (hasPrefs) {
    if (prefs.impactFocus?.length) {
      lines.push(
        `Developer impact priorities (favor higher P(adopt)): ${prefs.impactFocus
          .map((id) => PREF_LABELS[id] || id)
          .join(', ')}.`,
      );
    }
    if (prefs.avoidWork?.length) {
      lines.push(
        `Developer hard avoids (lower P(adopt) / prefer skip): ${prefs.avoidWork
          .map((id) => PREF_LABELS[id] || id)
          .join(', ')}.`,
      );
    }
    if (prefs.focusRepos?.length) {
      lines.push(`Priority repos: ${prefs.focusRepos.join(', ')}.`);
    }
    if (prefs.ignoreRepos?.length) {
      lines.push(`Ignored repos (should skip): ${prefs.ignoreRepos.join(', ')}.`);
    }
    if (typeof prefs.customGuidance === 'string' && prefs.customGuidance.trim()) {
      lines.push(`Developer guidance: ${scrubFeedbackText(prefs.customGuidance.trim())}`);
    }
  }
  if (tasteRules.length > 0) {
    lines.push('Learned developer taste memory rules:');
    for (const r of tasteRules) {
      const scope = r.repo ? ` [${r.repo}]` : '';
      lines.push(`- (${r.kind === 'avoid' ? 'avoid' : 'prefer'}${scope}) ${scrubFeedbackText(r.text)}`);
    }
  }
  if (adopted > 0 || discarded > 0 || thumbsUp > 0 || thumbsDown > 0 || recentRejects.length > 0 || recentUpvoted.length > 0 || recentDownvoted.length > 0) {
    lines.push(
      `Developer calibration history: adopted=${adopted}, discarded=${discarded}, thumbs_up=${thumbsUp}, thumbs_down=${thumbsDown}.`,
    );
  }
  if (anglePrefs.length > 0) {
    lines.push(
      `Angle preferences: ${anglePrefs.map(([k, v]) => `${k} (${v.up || 0} up / ${v.down || 0} down)`).join(', ')}.`,
    );
  }
  if (sizePrefs.length > 0) {
    lines.push(
      `Idea size preferences: ${sizePrefs.map(([k, v]) => `${k} (${v.up || 0} up / ${v.down || 0} down)`).join(', ')}.`,
    );
  }
  if (recentUpvoted.length > 0) {
    lines.push('Proposals the developer explicitly upvoted (favor similar value, scope, and clarity):');
    for (const r of recentUpvoted) {
      const ctx = [r.repoName, r.angle].filter(Boolean).join(', ');
      lines.push(
        `- ${scrubFeedbackText(r.title)}${ctx ? ` [${ctx}]` : ''}${r.note ? ` (note: ${scrubFeedbackText(r.note)})` : ''}`,
      );
    }
  }
  if (recentDownvoted.length > 0) {
    lines.push('Proposals the developer explicitly downvoted (lower P(adopt) and avoid similar patterns):');
    for (const r of recentDownvoted) {
      const ctx = [r.repoName, r.angle].filter(Boolean).join(', ');
      lines.push(
        `- ${scrubFeedbackText(r.title)}${ctx ? ` [${ctx}]` : ''}${r.note ? ` (note: ${scrubFeedbackText(r.note)})` : ''}`,
      );
    }
  }
  if (recentRejects.length > 0) {
    lines.push('Recently discarded proposals (avoid repeating similar noise):');
    for (const r of recentRejects) {
      lines.push(`- ${scrubFeedbackText(r.title)}${r.reason ? ` (reason: ${scrubFeedbackText(r.reason)})` : ''}`);
    }
  }
  if (validityNegOrSteer.length > 0) {
    lines.push(
      "Unimplemented ideas auto-discarded after dev progressed (developer explained why they weren't implemented):",
    );
    for (const v of validityNegOrSteer) {
      const repoTag = v.repoName ? ` [${scrubFeedbackText(v.repoName)}]` : '';
      const why = v.feedbackLabel || v.feedbackReasonId || 'discarded';
      const detail = v.note || v.invalidityReason || '';
      lines.push(
        `- ${scrubFeedbackText(v.title)}${repoTag} (${scrubFeedbackText(why)}${detail ? `: ${scrubFeedbackText(detail)}` : ''})`,
      );
    }
  }
  if (validityBuiltMyself.length > 0) {
    lines.push(
      'Ideas the developer actually built themselves before auto-build — topic/direction was on target:',
    );
    for (const v of validityBuiltMyself) {
      const repoTag = v.repoName ? ` [${scrubFeedbackText(v.repoName)}]` : '';
      lines.push(
        `- ${scrubFeedbackText(v.title)}${repoTag}${v.note ? ` (note: ${scrubFeedbackText(v.note)})` : ''}`,
      );
    }
  }
  return lines.join('\n');
}

/**
 * Parses and validates the `/v1beta/decisions` response into a normalized score record.
 */
export function parseDecisionResponse(body, latencyMs = 0) {
  const answers = body?.answers;
  if (!answers || typeof answers !== 'object') {
    throw new Error('Malformed Gemini Decisions response: missing answers object');
  }
  const worth = answers.worth_speculating;
  const lane = answers.execution_lane;
  const tax = answers.review_tax;

  if (!worth || typeof worth.noul !== 'number') {
    throw new Error('Malformed Gemini Decisions response: missing worth_speculating.noul');
  }
  if (!lane || typeof lane.choice !== 'string') {
    throw new Error('Malformed Gemini Decisions response: missing execution_lane.choice');
  }
  if (!tax || typeof tax.score !== 'number') {
    throw new Error('Malformed Gemini Decisions response: missing review_tax.score');
  }

  return {
    model: body.model || DEFAULT_DECISIONS_MODEL,
    latencyMs: Math.round(latencyMs),
    pAdopt: clamp01(worth.noul),
    worthConfidence: clamp01(worth.confidence ?? Math.max(worth.noul, 1 - worth.noul)),
    lane: lane.choice,
    laneConfidence: clamp01(lane.confidence ?? lane.probabilities?.[lane.choice] ?? 0),
    laneProbabilities: lane.probabilities && typeof lane.probabilities === 'object' ? lane.probabilities : {},
    reviewTax: Math.max(0, Math.min(3, tax.score)),
    reviewTaxConfidence: clamp01(tax.confidence ?? 0),
    reviewTaxProbabilities: tax.probabilities && typeof tax.probabilities === 'object' ? tax.probabilities : {},
    usage: {
      inputTokens: Number(body.usage?.total_input_tokens ?? body.usage?.totalInputTokens ?? 0),
      outputTokens: Number(body.usage?.total_output_tokens ?? body.usage?.totalOutputTokens ?? 0),
    },
    scoredAt: new Date().toISOString(),
  };
}

/**
 * Calls the live Gemini Decisions API (`POST /v1beta/decisions` or Google Cloud Vertex AI
 * `POST /v1/projects/{project}/locations/{location}/decisions`).
 * Returns `{ ok: true, decision }` or `{ ok: false, status, error }`.
 */
export async function scoreCandidateWithDecisions(candidate, options = {}) {
  const auth = resolveDecisionsAuth(
    options.config || {},
    options.env || process.env,
    options,
  );
  const { apiKey, authType, baseUrl, model, keychainService } = auth;
  if (!auth.configured) {
    return {
      ok: false,
      status: 'unconfigured',
      apiCallAttempted: false,
      error: auth.error || formatUnconfiguredDecisionsError(keychainService),
    };
  }

  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, status: 'error', error: 'Global fetch is unavailable in this Node runtime.' };
  }

  let secretForRedaction = apiKey;
  const headers = { 'Content-Type': 'application/json' };
  if (authType === 'vertex') {
    const resolveAdc =
      typeof options.resolveAdcTokenImpl === 'function'
        ? options.resolveAdcTokenImpl
        : resolveVertexAdcToken;
    const adcRes = await resolveAdc({
      env: options.env || process.env,
      fetchImpl: fetchFn,
      execFileSyncImpl: options.execFileSyncImpl,
      platform: options.platform,
      nowMs: options.nowMs,
    });
    if (!adcRes?.ok || !adcRes.accessToken) {
      return {
        ok: false,
        status: 'auth_error',
        apiCallAttempted: false,
        needsReauth: Boolean(adcRes?.needsReauth),
        error: adcRes?.error || 'Failed to resolve Google Cloud Vertex AI ADC access token.',
      };
    }
    headers.Authorization = `Bearer ${adcRes.accessToken}`;
    secretForRedaction = adcRes.accessToken;
  } else {
    headers['x-goog-api-key'] = apiKey;
  }

  const payload = buildDecisionRequest(candidate, options.historySummary, model);
  const timeoutMs = Number(options.config?.timeoutMs) || 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const res = await fetchFn(baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      if (authType === 'vertex' && res.status === 401) {
        clearAdcTokenCache();
      }
      const msg = redactSecret(
        parsed?.error?.message || text.slice(0, 240) || `HTTP ${res.status}`,
        secretForRedaction,
      );
      return {
        ok: false,
        status: res.status === 401 || res.status === 403 ? 'auth_error' : 'api_error',
        apiCallAttempted: true,
        httpStatus: res.status,
        error: `Gemini Decisions API failed (${res.status}): ${msg}`,
      };
    }
    const decision = parseDecisionResponse(
      parsed && !parsed.model ? { ...parsed, model } : parsed,
      Date.now() - started,
    );
    return { ok: true, status: 'scored', decision };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: isAbort ? 'timeout' : 'network_error',
      error: isAbort
        ? `Gemini Decisions API timed out after ${timeoutMs}ms`
        : `Gemini Decisions API request failed: ${redactSecret(err?.message || String(err), secretForRedaction)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends a minimal 1-question (`worth_speculating`) `gemini-decision-2` health check
 * using resolved credentials (API key / Keychain or Google Cloud Vertex AI ADC).
 * Never leaks secrets and respects `fetchImpl` injection.
 */
export async function verifyDecisionsConnection(options = {}) {
  let effectiveConfig = options.config || {};
  let effectiveEnv = options.env || process.env;
  if (options.forceKeychain === true) {
    effectiveConfig = {
      ...effectiveConfig,
      apiKey: '',
      useKeychain: true,
      useVertex: false,
      vertexProject: '',
    };
    effectiveEnv = { ...effectiveEnv };
    delete effectiveEnv.SPECULATIVE_DEV_API_KEY;
    delete effectiveEnv.GEMINI_API_KEY;
    delete effectiveEnv.GOOGLE_API_KEY;
    delete effectiveEnv.GEMINI_NO_KEYRING;
    delete effectiveEnv.SPECULATIVE_DEV_NO_KEYCHAIN;
    delete effectiveEnv.SPECULATIVE_DEV_USE_VERTEX;
    delete effectiveEnv.SPECULATIVE_DEV_VERTEX_PROJECT;
  } else if (options.forceVertex === true) {
    effectiveConfig = { ...effectiveConfig, apiKey: '', useKeychain: false, useVertex: true };
    effectiveEnv = { ...effectiveEnv };
    delete effectiveEnv.SPECULATIVE_DEV_API_KEY;
    delete effectiveEnv.GEMINI_API_KEY;
    delete effectiveEnv.GOOGLE_API_KEY;
    delete effectiveEnv.SPECULATIVE_DEV_VERTEX_PROJECT;
    delete effectiveEnv.SPECULATIVE_DEV_VERTEX_LOCATION;
  }
  const auth = resolveDecisionsAuth(
    effectiveConfig,
    effectiveEnv,
    options,
  );
  const { apiKey, authType, source, baseUrl, model, keychainService, vertexProject, vertexLocation } = auth;
  if (!auth.configured) {
    return {
      ok: false,
      source,
      model,
      ...(vertexProject ? { vertexProject, vertexLocation } : {}),
      latencyMs: 0,
      error: auth.error || formatUnconfiguredDecisionsError(keychainService),
    };
  }

  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      source,
      model,
      latencyMs: 0,
      error: 'Global fetch is unavailable in this Node runtime.',
    };
  }

  let secretForRedaction = apiKey;
  const headers = { 'Content-Type': 'application/json' };
  if (authType === 'vertex') {
    const resolveAdc =
      typeof options.resolveAdcTokenImpl === 'function'
        ? options.resolveAdcTokenImpl
        : resolveVertexAdcToken;
    const adcRes = await resolveAdc({
      env: effectiveEnv,
      fetchImpl: fetchFn,
      execFileSyncImpl: options.execFileSyncImpl,
      platform: options.platform,
      nowMs: options.nowMs,
    });
    if (!adcRes?.ok || !adcRes.accessToken) {
      return {
        ok: false,
        source,
        model,
        vertexProject,
        vertexLocation,
        latencyMs: 0,
        needsReauth: Boolean(adcRes?.needsReauth),
        error: adcRes?.error || 'Failed to resolve Google Cloud Vertex AI ADC access token.',
      };
    }
    headers.Authorization = `Bearer ${adcRes.accessToken}`;
    secretForRedaction = adcRes.accessToken;
  } else {
    headers['x-goog-api-key'] = apiKey;
  }

  const payload = {
    model,
    input: [
      {
        type: 'text',
        text: 'Health check: Developer asked to add a focused unit test for an existing helper.',
      },
    ],
    questions: {
      worth_speculating: {
        type: 'noul',
        instructions: 'Is this a grounded coding follow-up?',
        criteria: {
          true_description: 'Concrete follow-up requested by the developer.',
          false_description: 'Unrelated noise.',
        },
      },
    },
  };

  const timeoutMs = Number(options.config?.timeoutMs) || 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const res = await fetchFn(baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    const latencyMs = Math.round(Date.now() - started);
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      if (authType === 'vertex' && res.status === 401) {
        clearAdcTokenCache();
      }
      const msg = redactSecret(
        parsed?.error?.message || text.slice(0, 240) || `HTTP ${res.status}`,
        secretForRedaction,
      );
      return {
        ok: false,
        source,
        model,
        ...(vertexProject ? { vertexProject, vertexLocation } : {}),
        latencyMs,
        error: `Gemini Decisions API failed (${res.status}): ${msg}`,
      };
    }
    const worth = parsed?.answers?.worth_speculating;
    if (!worth || typeof worth.noul !== 'number') {
      return {
        ok: false,
        source,
        model: parsed?.model || model,
        ...(vertexProject ? { vertexProject, vertexLocation } : {}),
        latencyMs,
        error: 'Malformed Gemini Decisions response: missing worth_speculating.noul',
      };
    }
    return {
      ok: true,
      source,
      model: parsed.model || model,
      ...(vertexProject ? { vertexProject, vertexLocation } : {}),
      latencyMs,
      error: '',
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      source,
      model,
      ...(vertexProject ? { vertexProject, vertexLocation } : {}),
      latencyMs: Math.round(Date.now() - started),
      error: isAbort
        ? `Gemini Decisions API timed out after ${timeoutMs}ms`
        : `Gemini Decisions API request failed: ${redactSecret(err?.message || String(err), secretForRedaction)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Computes empirical Beta-Binomial posterior mean and observed hit rate from ledger outcomes.
 */
export function computeEmpiricalPrior(stats = {}, calibration = {}) {
  const alpha0 = Number(calibration.priorAlpha ?? 2);
  const beta0 = Number(calibration.priorBeta ?? 2);
  const ratingWeight = Math.max(0, Math.min(1, Number(calibration.ratingWeight ?? 0.25)));
  const adopted = Number(stats.adopted ?? 0) + Number(stats.steered ?? 0) * 0.5;
  const rejected = Number(stats.discarded ?? 0) + Number(stats.flushedRed ?? 0);
  const resolved = Number(stats.adopted ?? 0) + Number(stats.steered ?? 0) + rejected;
  const unsettledUp = Math.max(0, Number(stats.unsettledThumbsUp ?? 0));
  const unsettledDown = Math.max(0, Number(stats.unsettledThumbsDown ?? 0));
  const ratingPos = unsettledUp * ratingWeight;
  const ratingNeg = unsettledDown * ratingWeight;
  const effectiveEvidence = resolved + ratingPos + ratingNeg;
  const posteriorMean =
    (alpha0 + adopted + ratingPos) / (alpha0 + beta0 + adopted + rejected + ratingPos + ratingNeg);
  const observedHitRate = resolved > 0 ? adopted / resolved : null;
  return {
    resolved,
    adopted,
    rejected,
    thumbsUp: Number(stats.thumbsUp ?? 0),
    thumbsDown: Number(stats.thumbsDown ?? 0),
    effectiveEvidence: round3(effectiveEvidence),
    posteriorMean: round3(posteriorMean),
    observedHitRate: observedHitRate === null ? null : round3(observedHitRate),
  };
}

/**
 * Branch-prediction policy gate combining:
 *   - calibrated Gemini Decisions output (`pAdopt`, `lane`, `reviewTax`)
 *   - developer empirical Beta-Binomial prior (shrinkage + low-hit-rate auto-throttle)
 *   - expected value net of review tax
 *   - user mode toggle (`propose` vs `auto-budget`) and remaining daily budget
 */
export function evaluateBranchPrediction(decision, context = {}) {
  const mode = context.mode === 'auto-budget' ? 'auto-budget' : 'propose';
  const decCfg = context.decisionsConfig || {};
  const calCfg = context.calibrationConfig || {};
  const budgetRemaining = context.budgetRemaining || { tokens: 0 };
  const tokenLimitOverflow =
    context.tokenLimitOverflow === 'queue_next_day' ? 'queue_next_day' : 'drop';

  if (!decision) {
    return {
      action: 'propose',
      effectivePAdopt: null,
      expectedValue: null,
      throttled: false,
      reason: 'Unscored (awaiting Gemini Decisions API); auto-build fails closed.',
    };
  }

  const prior = computeEmpiricalPrior(context.stats, calCfg);
  // Blend model probability with empirical posterior as evidence grows (caps weight at 0.35).
  const evidenceMass = Number(prior.effectiveEvidence ?? prior.resolved ?? 0);
  const priorWeight = Math.min(0.35, evidenceMass / (evidenceMass + 12));
  const effectivePAdopt = round3((1 - priorWeight) * decision.pAdopt + priorWeight * prior.posteriorMean);

  // Expected value: gain of an adopted branch (+1.0) minus review tax penalty if discarded.
  const reviewPenalty = 0.25 + (decision.reviewTax / 3) * 0.75;
  const expectedValue = round3(effectivePAdopt * 1.0 - (1 - effectivePAdopt) * reviewPenalty);

  const minPropose = Number(decCfg.minProposeConfidence ?? 0.45);
  const minAuto = Number(decCfg.minAutoConfidence ?? 0.78);
  const maxAutoTax = Number(decCfg.maxAutoReviewTax ?? 1.25);
  const minResolved = Number(calCfg.minResolvedForThrottle ?? 5);
  const minHitRate = Number(calCfg.minHitRateForAuto ?? 0.35);

  const throttled =
    prior.resolved >= minResolved &&
    prior.observedHitRate !== null &&
    prior.observedHitRate < minHitRate;

  if (decision.lane === 'skip' || effectivePAdopt < minPropose) {
    return {
      action: 'drop',
      effectivePAdopt,
      expectedValue,
      throttled,
      prior,
      reason:
        decision.lane === 'skip'
          ? `Decisions lane=skip (P(adopt)=${effectivePAdopt})`
          : `Below propose floor (${effectivePAdopt} < ${minPropose})`,
    };
  }

  const ideaSize = normalizeIdeaSize(context.ideaSize) || inferIdeaSize({ decision });
  const autoshipCfg = normalizeAutoshipConfig(context.autoshipConfig || {});
  const autoBuildMaxSize =
    mode === 'auto-budget' ? autoshipCfg.autoBuildMaxSize : 'off';
  const isLargeIdea = ideaSize === 'L' || ideaSize === 'XL';
  const exceedsAutoBuildSize =
    isLargeIdea || sizeExceedsCeiling(ideaSize, autoshipCfg.autoBuildMaxSize, { unknownAllowed: true });
  const autoEligible =
    !exceedsAutoBuildSize &&
    decision.lane === 'auto_build' &&
    effectivePAdopt >= minAuto &&
    decision.reviewTax <= maxAutoTax &&
    expectedValue > 0.25;

  if (mode === 'auto-budget') {
    if (autoshipCfg.autoBuildMaxSize === 'off') {
      return {
        action: 'propose',
        effectivePAdopt,
        expectedValue,
        throttled: false,
        prior,
        autoBuildMaxSize: 'off',
        reason: 'Held: auto-build size ceiling is Off.',
      };
    }
    if (context.userRating === 'down') {
      return {
        action: 'propose',
        effectivePAdopt,
        expectedValue,
        throttled: false,
        prior,
        autoBuildMaxSize,
        reason: 'Held: downvoted by developer; auto-build skipped.',
      };
    }
    if (throttled) {
      return {
        action: 'propose',
        effectivePAdopt,
        expectedValue,
        throttled: true,
        prior,
        autoBuildMaxSize,
        reason: `Auto-build throttled: hit rate ${Math.round((prior.observedHitRate || 0) * 100)}% < ${Math.round(minHitRate * 100)}% floor.`,
      };
    }
    if (autoEligible && context.activeThreadHold?.blocked) {
      return {
        action: 'propose',
        autoEligible: true,
        heldByActiveThread: true,
        threadContinued: Boolean(context.activeThreadHold.threadContinued),
        heldThreadIds: Array.isArray(context.activeThreadHold.threadIds)
          ? context.activeThreadHold.threadIds
          : [],
        heldMatchType: context.activeThreadHold.matchType || 'session',
        effectivePAdopt,
        expectedValue,
        throttled: false,
        prior,
        autoBuildMaxSize,
        reason:
          context.activeThreadHold.reason ||
          'Held: related conversation thread is currently active or settling.',
      };
    }
    const tokensRemaining = Number(budgetRemaining.tokens ?? 0);
    if (autoEligible && tokensRemaining > 0) {
      return {
        action: 'auto_build',
        autoEligible: true,
        effectivePAdopt,
        expectedValue,
        throttled: false,
        prior,
        autoBuildMaxSize,
        reason: `Calibrated P(adopt)=${effectivePAdopt}, size=${ideaSize} (<= ${autoBuildMaxSize}), lane=auto_build, review_tax=${decision.reviewTax.toFixed(2)}, EV=+${expectedValue}.`,
      };
    }
    if (autoEligible && tokensRemaining <= 0) {
      return {
        action: 'propose',
        autoEligible: true,
        deferredByTokenLimit: true,
        effectivePAdopt,
        expectedValue,
        throttled: false,
        prior,
        autoBuildMaxSize,
        reason:
          tokenLimitOverflow === 'queue_next_day'
            ? 'Qualified for auto-build, but daily token limit is reached; queued for next day.'
            : 'Qualified for auto-build, but daily token limit is reached; overflow dropped (kept in inbox).',
      };
    }
  }

  return {
    action: 'propose',
    effectivePAdopt,
    expectedValue,
    throttled,
    prior,
    autoBuildMaxSize,
    reason: isLargeIdea
      ? `Size ${ideaSize} idea held for human review before building (P=${effectivePAdopt}, tax=${decision.reviewTax.toFixed(2)}).`
      : exceedsAutoBuildSize
        ? `Size ${ideaSize} exceeds auto-build ceiling (${autoshipCfg.autoBuildMaxSize}); held for human review (P=${effectivePAdopt}, tax=${decision.reviewTax.toFixed(2)}).`
        : mode === 'propose' && autoEligible
          ? `Ready for auto-build (size=${ideaSize}, P=${effectivePAdopt}), held in propose-only mode.`
          : `Queued for human input (lane=${decision.lane}, P=${effectivePAdopt}, tax=${decision.reviewTax.toFixed(2)}).`,
  };
}

/**
 * Stage-2 autoship policy gate: determines whether a verified `ready_branch`
 * qualifies for automatic merge into its base branch.
 * Always fails closed when mode !== 'auto-budget', autoMergeMaxSize === 'off',
 * or any safety invariant (size ceiling, confidence, review tax, diff lines,
 * tests passed, AST risk, merge readiness, tournament variant, or rating) fails.
 */
export function evaluateAutoMergeEligibility(proposal = {}, verification = {}, context = {}) {
  const mode = context.mode === 'auto-budget' ? 'auto-budget' : 'propose';
  const autoship = normalizeAutoshipConfig(context.autoshipConfig || {});
  const calCfg = context.calibrationConfig || {};

  if (mode !== 'auto-budget') {
    return { eligible: false, enabled: false, reason: 'Auto-merge paused in propose-only mode.' };
  }
  if (autoship.autoMergeMaxSize === 'off' || autoship.autoBuildMaxSize === 'off') {
    return { eligible: false, enabled: false, reason: 'Auto-merge is Off.' };
  }
  if (proposal.tournament) {
    return { eligible: false, enabled: true, reason: 'Held: tournament comparison variants require human selection.' };
  }
  if (proposal.rating === 'down') {
    return { eligible: false, enabled: true, reason: 'Held: proposal was downvoted by developer.' };
  }

  const prior = computeEmpiricalPrior(context.stats || {}, calCfg);
  const minResolved = Number(calCfg.minResolvedForThrottle ?? 5);
  const minHitRate = Number(calCfg.minHitRateForAuto ?? 0.35);
  const throttled =
    prior.resolved >= minResolved &&
    prior.observedHitRate !== null &&
    prior.observedHitRate < minHitRate;
  if (throttled) {
    return {
      eligible: false,
      enabled: true,
      reason: `Held: hit rate ${Math.round((prior.observedHitRate || 0) * 100)}% < ${Math.round(minHitRate * 100)}% floor.`,
    };
  }

  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  if (sizeExceedsCeiling(ideaSize, autoship.autoMergeMaxSize, { unknownAllowed: false })) {
    return {
      eligible: false,
      enabled: true,
      reason: `Held: size ${ideaSize || 'unknown'} exceeds auto-merge ceiling (${autoship.autoMergeMaxSize}).`,
    };
  }

  const decision = proposal.decision || null;
  if (!decision) {
    return { eligible: false, enabled: true, reason: 'Held: unscored proposal cannot auto-merge.' };
  }
  if (decision.lane !== 'auto_build') {
    return { eligible: false, enabled: true, reason: `Held: Decisions lane is ${decision.lane} (requires auto_build).` };
  }

  const evidenceMass = Number(prior.effectiveEvidence ?? prior.resolved ?? 0);
  const priorWeight = Math.min(0.35, evidenceMass / (evidenceMass + 12));
  const computedPAdopt = round3((1 - priorWeight) * Number(decision.pAdopt ?? 0) + priorWeight * prior.posteriorMean);
  const effectivePAdopt = Number.isFinite(Number(proposal.gate?.effectivePAdopt))
    ? Number(proposal.gate.effectivePAdopt)
    : computedPAdopt;
  if (effectivePAdopt < autoship.autoMergeMinConfidence) {
    return {
      eligible: false,
      enabled: true,
      reason: `Held: P(adopt) ${Math.round(effectivePAdopt * 100)}% < ${Math.round(autoship.autoMergeMinConfidence * 100)}% auto-merge floor.`,
    };
  }

  const reviewTax = Number(decision.reviewTax);
  if (!Number.isFinite(reviewTax) || reviewTax > autoship.autoMergeMaxReviewTax) {
    return {
      eligible: false,
      enabled: true,
      reason: `Held: review tax ${Number.isFinite(reviewTax) ? reviewTax.toFixed(2) : '?'} > ${autoship.autoMergeMaxReviewTax.toFixed(2)} auto-merge ceiling.`,
    };
  }

  const diffLines = Number(verification?.diffLines ?? 0);
  if (!Number.isFinite(diffLines) || diffLines <= 0) {
    return { eligible: false, enabled: true, reason: 'Held: no committed diff lines to auto-merge.' };
  }
  if (diffLines > autoship.autoMergeMaxDiffLines) {
    return {
      eligible: false,
      enabled: true,
      reason: `Held: diff ${diffLines} lines > ${autoship.autoMergeMaxDiffLines}-line auto-merge cap.`,
    };
  }

  if (autoship.requireTestsPassed) {
    const testsRan = Number(verification?.testsRan ?? 0);
    if (testsRan <= 0 || verification?.testExitCode !== 0) {
      return {
        eligible: false,
        enabled: true,
        reason: 'Held: auto-merge requires at least one passing automated test command.',
      };
    }
  }

  if (autoship.requireCrossReview) {
    const cr = verification?.crossReview || proposal?.build?.crossReview || null;
    const crApproved = Boolean(
      cr &&
        cr.ok === true &&
        String(cr.verdict || '').toUpperCase() === 'APPROVED' &&
        cr.productProofWarning !== true &&
        cr.sameFamilyViolation !== true &&
        cr.repoMutated !== true,
    );
    if (!crApproved) {
      return {
        eligible: false,
        enabled: true,
        reason: cr?.reason
          ? `Held: auto-merge requires an APPROVED opposite-family cross-model review (${cr.reason}).`
          : 'Held: auto-merge requires an APPROVED opposite-family cross-model review.',
      };
    }
  }

  const riskLevel = String(verification?.structuralRisk?.level || '').toLowerCase();
  if (riskLevel === 'high' || riskLevel === 'critical' || verification?.structuralRisk?.blocked === true) {
    return {
      eligible: false,
      enabled: true,
      reason: `Held: structural AST risk (${riskLevel || 'elevated'}) requires human review.`,
    };
  }

  if (!verification?.mergeReadiness?.clean || verification?.mergeReadiness?.mergeable !== true) {
    return {
      eligible: false,
      enabled: true,
      reason: `Held: branch not clean to merge (${verification?.mergeReadiness?.reason || 'unverified'}).`,
    };
  }

  return {
    eligible: true,
    enabled: true,
    ideaSize,
    effectivePAdopt,
    reviewTax,
    diffLines,
    reason: `Qualified for auto-merge (size=${ideaSize} <= ${autoship.autoMergeMaxSize}, P=${Math.round(effectivePAdopt * 100)}%, tax=${reviewTax.toFixed(2)}, ${diffLines}L).`,
  };
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, round3(n)));
}

function round3(v) {
  return Math.round(Number(v) * 1000) / 1000;
}
