/**
 * Creative Branch-Aware & Cross-Session Speculative Ideator
 * =========================================================
 *
 * Uses headless Antigravity CLI (`agy --print` with `gemini-4-hydrogen-medium` /
 * `gemini-4-hydrogen-low`, `--json-schema`, `--disable-slash-commands`, and
 * headless hook guards — zero external npm dependencies, using Antigravity auth
 * instead of the Gemini API key) to synthesize grounded, creative speculative
 * branch proposals by looking across:
 *   1. Active git branches, worktrees, branch diffs, and untested changed files
 *   2. Multiple recent IDE & CLI coding sessions and cross-session themes
 *   3. Past adopt/discard calibration history (avoiding already-rejected noise)
 *
 * Every synthesized idea is grounded to a real repository from the snapshot and
 * still passed through `gemini-decision-2` (`decisions-client.mjs`, the only
 * module using the Gemini API key) for calibrated P(adopt) / review-tax gating
 * before entering the inbox.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  IDEA_SIZE_CATALOG,
  SIZE_TIER_MAX_DIFF_LINES,
  inferIdeaSize,
  normalizeIdeaSize,
} from './decisions-client.mjs';
import {
  SAFE_CONVERSATION_ID_RE,
  hasSubstantiveTechnicalNotes,
  isEphemeralRepoFile,
  isNonBuildableGitAction,
  isNonBuildableRawItem,
  makeCandidate,
  mergeLinkedSessions,
  normalizeRepoFilePath,
  sanitizeSessionLabel,
} from './harvester.mjs';
import {
  AVOID_WORK_OPTIONS,
  IMPACT_FOCUS_OPTIONS,
  VALID_INVALIDITY_CATEGORIES,
} from './ledger.mjs';
import { normalizeTaskSpec } from './spec-store.mjs';

const IMPACT_LABEL_BY_ID = new Map(IMPACT_FOCUS_OPTIONS.map((o) => [o.id, o.label]));
const AVOID_LABEL_BY_ID = new Map(AVOID_WORK_OPTIONS.map((o) => [o.id, o.label]));

export const DEFAULT_IDEATOR_RUNTIME = 'agy';
export const DEFAULT_IDEATOR_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_IDEATOR_TIMEOUT_MS = 90000;
export const INTERNAL_LLM_MARKER = '[speculative-dev:internal-llm]';
export const IDEATOR_PROMPT_VERSION = 'v4-rich-task-specs';
const MAX_AGY_PROMPT_CHARS = 200000;
const MAX_AGY_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_AGY_STDERR_BYTES = 256 * 1024;
const VALID_AGY_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);
const NO_TOOL_DIRECTIVE =
  'Do NOT call any tools, read files, inspect the workspace, or run commands. Answer ONLY from the structured context below and return strictly valid JSON matching the required JSON schema.';
export const VALID_ANGLES = new Set([
  'branch_momentum',
  'cross_session_pattern',
  'creative_leverage',
  'structural_health',
  'review_debt',
  'cross_repo_synergy',
  'bold_feature',
  'adversarial_challenge',
]);

export const IDEATOR_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    ideas: {
      type: 'array',
      maxItems: 6,
      items: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Concrete, plain-English feature or branch title (<= 80 chars, no markdown backticks).',
          },
          repoName: {
            type: 'string',
            description: 'Exact repository name from the provided active repositories list.',
          },
          angle: {
            type: 'string',
            enum: [
              'branch_momentum',
              'cross_session_pattern',
              'creative_leverage',
              'structural_health',
              'review_debt',
              'cross_repo_synergy',
              'bold_feature',
              'adversarial_challenge',
            ],
            description:
              'bold_feature for ambitious net-new/orthogonal capabilities; adversarial_challenge for contrarian blind-spot or architecture challenges; creative_leverage for non-obvious product/workflow upgrades; cross_session_pattern for recurring multi-session themes; branch_momentum for a sharp next slice; structural_health / review_debt / cross_repo_synergy sparingly when AST hubs, review debt, or sibling repo milestones expose a concrete high-value gap.',
          },
          ideaSize: {
            type: 'string',
            enum: ['XS', 'S', 'M', 'L', 'XL'],
            description:
              'Rough scope rating: XS (<50 lines, 1 file tiny win), S (~50-150 lines quick win), M (~150-400 lines focused slice), L (~400-1k+ lines substantial feature/subsystem), XL (multi-branch architectural shift or orthogonal product bet).',
          },
          challengeNote: {
            type: 'string',
            description:
              'Optional sharp 1-sentence provocation (<= 200 chars) naming the unexamined assumption, blind spot, or competing product direction this idea challenges. Strongly recommended for bold_feature and adversarial_challenge ideas.',
          },
          impactSummary: {
            type: 'string',
            description:
              'Clear 45-65 word (2-3 sentence) plain-English impact and value statement: what problem, blind spot, or new capability this unlocks, what meaningfully changes for the user or product, and why thinking about it now beats incremental patching. Avoid raw file paths, git SHAs, and code jargon.',
          },
          kind: {
            type: 'string',
            enum: ['feature', 'architecture', 'reliability', 'bugfix', 'polish', 'task'],
            description: 'Work category for repo feature catalog and backlog grouping.',
          },
          why: {
            type: 'string',
            description:
              'Concrete 2-3 sentence explanation of the gap or problem today, why it matters for users or teammates discovering this repo, and why tackling it now beats workarounds.',
          },
          whatItDoes: {
            type: 'array',
            maxItems: 6,
            items: { type: 'string' },
            description:
              '2-5 crisp user-facing bullets describing concrete capabilities, behaviors, workflows, or UX/API contracts this feature/task delivers.',
          },
          checklist: {
            type: 'array',
            maxItems: 8,
            items: {
              type: 'object',
              properties: {
                phase: {
                  type: 'string',
                  description:
                    'Optional phase header for M/L/XL initiatives (e.g. "Phase 0: Contracts & Persistence", "Phase 1: Core UI").',
                },
                title: {
                  type: 'string',
                  description: 'Actionable step or deliverable title.',
                },
                detail: {
                  type: 'string',
                  description: 'Concrete files, behaviors, or contract details for this step.',
                },
              },
              required: ['title'],
            },
            description:
              '2-8 concrete, ordered checklist items (grouped by phase for M/L/XL work) showing how to build and land this task step by step.',
          },
          nonGoals: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string' },
            description: 'Optional 1-3 explicit guardrails or out-of-scope boundaries.',
          },
          verification: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string' },
            description: '1-3 concrete automated test commands or live product verification checks.',
          },
          technicalNotes: {
            type: 'string',
            description:
              "Concrete technical sketch (2-4 sentences) leading with what's new: explicitly state what net-new capability, behavior, API, UI control, or guard is being added vs what already exists in the repo, the modules/files/subsystems to create or change, key architectural tradeoffs, and how to stage or verify the first milestone (only S ideas need to fit <=250 lines).",
          },
          files: {
            type: 'array',
            maxItems: 6,
            items: { type: 'string' },
            description: 'Relative file paths or directories in the target repo that this idea would touch or extend.',
          },
          linkedSessionIds: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string' },
            description: '8-char session IDs from the provided sessions list that inspired this idea.',
          },
          branchContext: {
            type: 'string',
            description: 'Live active branch or worktree name this builds on, or empty string.',
          },
        },
        required: [
          'title',
          'repoName',
          'angle',
          'ideaSize',
          'impactSummary',
          'why',
          'whatItDoes',
          'checklist',
          'verification',
          'technicalNotes',
        ],
      },
    },
    staleReviews: {
      type: 'array',
      maxItems: 10,
      items: {
        type: 'object',
        properties: {
          proposalId: {
            type: 'string',
            description: 'Exact proposal ID (e.g. spec_a1b2c3d4) from the Current Active Proposals list that should be marked stale for human review.',
          },
          reason: {
            type: 'string',
            description: '1-2 plain-English sentences explaining why this existing proposal is now stale, already shipped, superseded, or low value.',
          },
          supersededByTitle: {
            type: 'string',
            description: 'Title of a stronger new idea replacing this one, or empty string.',
          },
        },
        required: ['proposalId', 'reason'],
      },
    },
  },
  required: ['ideas', 'staleReviews'],
};

export function estimateTokensFromText(text) {
  const len = String(text || '').length;
  if (len === 0) return 0;
  return Math.max(1, Math.ceil(len / 4));
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[0-9A-Za-z_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}\b/g,
  /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
  /((?:api[_-]?key|secret|token|password|passwd|auth[_-]?token)\s*[:=]\s*["']?)([^\s"'`,;]{12,})/gi,
];

export function scrubSecrets(text) {
  let out = String(text || '');
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.source.startsWith('((?:api')) {
      out = out.replace(re, '$1[REDACTED]');
    } else {
      out = out.replace(re, '[REDACTED]');
    }
  }
  return out;
}

const EFFORT_EXPANDABLE_MODELS = new Set(['gemini-4-hydrogen', 'gemini-helium']);

export function resolveAgyModelSlug(model = DEFAULT_IDEATOR_MODEL, thinkingLevel = 'medium') {
  const rawModel = String(model || DEFAULT_IDEATOR_MODEL).trim() || DEFAULT_IDEATOR_MODEL;
  if (EFFORT_EXPANDABLE_MODELS.has(rawModel)) {
    const rawEffort = String(thinkingLevel || 'medium').trim().toLowerCase();
    const effort = VALID_AGY_EFFORTS.has(rawEffort) ? rawEffort : 'medium';
    return `${rawModel}-${effort}`;
  }
  return rawModel;
}

function expandHomeDir(filePath, env = process.env) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  if (raw === '~') return env?.HOME || os.homedir();
  if (raw.startsWith('~/')) {
    return path.join(env?.HOME || os.homedir(), raw.slice(2));
  }
  return raw;
}

export function resolveAgyBinary(ideatorConfig = {}, env = process.env, options = {}) {
  const e = env || {};
  const customExists = typeof options.existsSyncImpl === 'function';
  const existsFn = customExists ? options.existsSyncImpl : fs.existsSync;

  const isUsableBinary = (candidate) => {
    const p = String(candidate || '').trim();
    if (!p || p.includes('\0')) return false;
    try {
      if (!existsFn(p)) return false;
      if (customExists) return true;
      const st = fs.statSync(p);
      if (!st.isFile()) return false;
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const explicitCandidates = [
    e.SPECULATIVE_DEV_AGY_BIN,
    e.AGY_BIN,
    ideatorConfig?.agyPath,
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  for (const explicit of explicitCandidates) {
    const expanded = expandHomeDir(explicit, e);
    if (expanded.includes('/') || expanded.includes('\\')) {
      return isUsableBinary(expanded) ? expanded : '';
    }
    const pathEntries = String(e.PATH || '')
      .split(path.delimiter)
      .map((dir) => dir.trim())
      .filter(Boolean);
    for (const dir of pathEntries) {
      const candidate = path.join(dir, expanded);
      if (isUsableBinary(candidate)) return candidate;
    }
    return '';
  }

  const pathEntries = String(e.PATH || '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, 'agy');
    if (isUsableBinary(candidate)) return candidate;
  }

  if (String(e.SPECULATIVE_DEV_NO_AGY_PATH_FALLBACK || '').trim() !== '1') {
    const homeDir = e.HOME || os.homedir();
    const fallbacks = [
      path.join(homeDir, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
    ];
    for (const fb of fallbacks) {
      if (isUsableBinary(fb)) return fb;
    }
  }

  return '';
}

export function formatUnconfiguredAgyError() {
  return 'Antigravity CLI (agy) not found. Install and sign in to Antigravity CLI (agy), or set SPECULATIVE_DEV_AGY_BIN, to run ideation, taste distillation, backlog sync, and validity checks (Gemini API key is only used for gemini-decision-2 scoring).';
}

export function buildAgyChildEnv(env = process.env) {
  const out = { ...(env || {}) };
  delete out.GEMINI_API_KEY;
  delete out.GOOGLE_API_KEY;
  delete out.SPECULATIVE_DEV_API_KEY;
  out.AGY_HEADLESS = '1';
  out.ANTIGRAVITY_HEADLESS = '1';
  out.SPECULATIVE_DEV_DISABLE = '1';
  out.SPECULATIVE_DEV_HEADLESS = '1';
  out.THINKING_ARCADE_HEADLESS = '1';
  out.THINKING_ARCADE_DISABLE = '1';
  out.THINKING_ARCADE_DISPLAY_MODE = 'off';
  out.THINKING_ARCADE_FLAGS = 'display_mode=off';
  return out;
}

export function buildAgyPromptText(systemInstruction, input) {
  const parts = [INTERNAL_LLM_MARKER, NO_TOOL_DIRECTIVE];
  const sys = String(systemInstruction || '').trim();
  const body = String(input || '').trim();
  if (sys) {
    parts.push(`## System Instructions\n${sys}`);
  }
  if (body) {
    parts.push(body);
  }
  const scrubbed = scrubSecrets(parts.join('\n\n'));
  if (scrubbed.length > MAX_AGY_PROMPT_CHARS) {
    return scrubbed.slice(0, MAX_AGY_PROMPT_CHARS);
  }
  return scrubbed;
}

export function parseAgyEnvelope(rawStdout) {
  const trimmed = String(rawStdout || '').trim();
  if (!trimmed) {
    throw new Error('Malformed agy output: empty stdout');
  }
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch {
    // fall through to line scanning
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsedLine = JSON.parse(line);
      if (parsedLine && typeof parsedLine === 'object' && !Array.isArray(parsedLine)) {
        return parsedLine;
      }
    } catch {
      try {
        const parsedTail = JSON.parse(lines.slice(i).join('\n'));
        if (parsedTail && typeof parsedTail === 'object' && !Array.isArray(parsedTail)) {
          return parsedTail;
        }
      } catch {
        // continue scanning backwards
      }
    }
  }

  throw new Error(`Malformed agy output: no JSON envelope found (${scrubSecrets(trimmed).slice(0, 160)})`);
}

function normalizeTokenUsage(rawUsage) {
  const u = rawUsage && typeof rawUsage === 'object' ? rawUsage : {};
  const rawInput = Math.max(
    0,
    Number(u.total_input_tokens ?? u.totalInputTokens ?? u.input_tokens ?? u.inputTokens ?? 0) || 0,
  );
  const rawOutput = Math.max(
    0,
    Number(u.total_output_tokens ?? u.totalOutputTokens ?? u.output_tokens ?? u.outputTokens ?? 0) || 0,
  );
  const cacheRead = Math.max(0, Number(u.cache_read_tokens ?? u.cacheReadTokens ?? 0) || 0);
  const inputTokens = Math.max(0, rawInput >= cacheRead ? rawInput - cacheRead : rawInput);
  return {
    inputTokens,
    outputTokens: rawOutput,
  };
}

function parseJsonObjectFromModelText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;

  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch {
    // continue
  }

  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsedLine = JSON.parse(line);
      if (parsedLine && typeof parsedLine === 'object' && !Array.isArray(parsedLine)) {
        return parsedLine;
      }
    } catch {
      try {
        const parsedTail = JSON.parse(lines.slice(i).join('\n'));
        if (parsedTail && typeof parsedTail === 'object' && !Array.isArray(parsedTail)) {
          return parsedTail;
        }
      } catch {
        // continue
      }
    }
  }

  const fenceMatches = Array.from(trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi));
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const inner = String(fenceMatches[i][1] || '').trim();
    if (!inner) continue;
    try {
      const parsedFence = JSON.parse(inner);
      if (parsedFence && typeof parsedFence === 'object' && !Array.isArray(parsedFence)) {
        return parsedFence;
      }
    } catch {
      // continue
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced;
      }
    } catch {
      // ignore
    }
  }

  return null;
}

function extractStructuredPayload(body, label) {
  if (!body || typeof body !== 'object') {
    throw new Error(`Malformed ${label} response: empty body`);
  }

  if (body.structured_output && typeof body.structured_output === 'object' && !Array.isArray(body.structured_output)) {
    return {
      parsed: body.structured_output,
      rawText: JSON.stringify(body.structured_output),
    };
  }

  let rawText = '';
  if (typeof body.response === 'string' && body.response.trim()) {
    rawText = body.response;
  }
  if (!rawText && Array.isArray(body.steps)) {
    const modelSteps = body.steps.filter((s) => s && (!s.type || s.type === 'model_output') && Array.isArray(s.content));
    for (let i = modelSteps.length - 1; i >= 0; i -= 1) {
      const joined = modelSteps[i].content
        .filter((c) => c && (!c.type || c.type === 'text') && typeof c.text === 'string')
        .map((c) => c.text)
        .join('');
      if (joined.trim()) {
        rawText = joined;
        break;
      }
    }
  }
  if (!rawText && Array.isArray(body.outputs)) {
    rawText = body.outputs
      .filter((o) => o && (!o.type || o.type === 'text') && typeof o.text === 'string')
      .map((o) => o.text)
      .join('');
  }
  if (!rawText && typeof body.output_text === 'string') {
    rawText = body.output_text;
  }

  if (!rawText.trim()) {
    throw new Error(`Malformed ${label} response: missing text output`);
  }

  const parsed = parseJsonObjectFromModelText(rawText);
  if (!parsed) {
    throw new Error(
      `Malformed ${label} response: output was not valid JSON (${scrubSecrets(rawText).slice(0, 120)})`,
    );
  }
  return { parsed, rawText: rawText.trim() };
}

async function cleanupEphemeralAgyConversation(agyBin, conversationId, childEnv) {
  const convId = String(conversationId || '').trim();
  if (!agyBin || !convId || !SAFE_CONVERSATION_ID_RE.test(convId)) return;
  const removeLeftoverCliBrainDir = () => {
    try {
      const homeDir = childEnv?.HOME || os.homedir();
      if (!homeDir) return;
      const cliBrainRoot = path.join(homeDir, '.gemini', 'antigravity-cli', 'brain');
      const target = path.join(cliBrainRoot, convId);
      if (path.dirname(target) !== cliBrainRoot) return;
      const st = fs.lstatSync(target);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    } catch {
      // already absent or unreadable
    }
  };
  try {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const cleaner = spawn(agyBin, ['conversations', 'clean', '--yes', convId], {
        cwd: os.tmpdir(),
        env: childEnv,
        stdio: 'ignore',
      });
      const killTimer = setTimeout(() => {
        try {
          cleaner.kill('SIGTERM');
        } catch {
          // ignore
        }
        done();
      }, 4000);
      killTimer.unref?.();
      cleaner.on('close', done);
      cleaner.on('error', done);
    });
  } catch {
    // best-effort cleanup
  } finally {
    removeLeftoverCliBrainDir();
  }
}

function classifyAgyFailureStatus(message) {
  if (/(?:not authenticated|unauthenticated|unauthorized|sign in|log ?in|auth(?:entication)? (?:error|failed|required)|401|403)/i.test(message)) {
    return 'auth_error';
  }
  return 'cli_error';
}

async function runAgyStructuredPrompt({
  label,
  model,
  thinkingLevel,
  systemInstruction,
  input,
  schema,
  timeoutMs = DEFAULT_IDEATOR_TIMEOUT_MS,
  ideatorConfig = {},
  env = process.env,
  options = {},
}) {
  const modelSlug = resolveAgyModelSlug(model, thinkingLevel);
  const promptText = buildAgyPromptText(systemInstruction, input);
  const estimatedInputTokens = estimateTokensFromText(promptText);
  const childEnv = buildAgyChildEnv(env);
  const effectiveTimeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_IDEATOR_TIMEOUT_MS);
  const rawTimeoutSec = Math.max(5, Math.ceil(effectiveTimeoutMs / 1000));
  const timeoutSec = effectiveTimeoutMs >= 10000 ? Math.max(5, rawTimeoutSec - 2) : rawTimeoutSec;
  const started = Date.now();

  if (typeof options.agyExecImpl === 'function') {
    const bin = resolveAgyBinary(ideatorConfig, env, options) || 'agy';
    const args = [
      '--model',
      modelSlug,
      '--disable-slash-commands',
      '--output-format',
      'json',
      '--json-schema',
      '<schema.json>',
      '--print-timeout',
      `${timeoutSec}s`,
      '--print',
      promptText,
    ];
    try {
      const res = await options.agyExecImpl({
        bin,
        model: modelSlug,
        args,
        prompt: promptText,
        schema,
        env: childEnv,
        timeoutMs: effectiveTimeoutMs,
        label,
      });
      if (!res || typeof res !== 'object') {
        return {
          ok: false,
          status: 'cli_error',
          error: `${label} failed: empty response from agy`,
          modelSlug,
          estimatedInputTokens,
          latencyMs: Math.round(Date.now() - started),
        };
      }
      if (res.timedOut) {
        return {
          ok: false,
          status: 'timeout',
          error: `${label} timed out after ${effectiveTimeoutMs}ms`,
          modelSlug,
          estimatedInputTokens,
          latencyMs: Math.round(Date.now() - started),
        };
      }
      const isRawExecShape =
        typeof res.stdout === 'string' ||
        typeof res.stderr === 'string' ||
        typeof res.exitCode === 'number';
      if (isRawExecShape) {
        const exitCode = Number(res.exitCode ?? 0);
        const stdout = String(res.stdout || '');
        const stderr = String(res.stderr || '');
        if (exitCode !== 0) {
          const detail = scrubSecrets((stderr || stdout || `exit code ${exitCode}`).trim()).slice(0, 240);
          return {
            ok: false,
            status: classifyAgyFailureStatus(detail),
            error: `${label} failed (agy exit ${exitCode}): ${detail}`,
            modelSlug,
            estimatedInputTokens,
            latencyMs: Math.round(Date.now() - started),
          };
        }
        const envelope = parseAgyEnvelope(stdout);
        if (envelope.status && String(envelope.status).toUpperCase() !== 'SUCCESS') {
          const detail = scrubSecrets(
            String(envelope.error || envelope.message || envelope.response || envelope.status),
          ).slice(0, 240);
          return {
            ok: false,
            status: classifyAgyFailureStatus(detail),
            error: `${label} failed (${envelope.status}): ${detail}`,
            modelSlug,
            estimatedInputTokens,
            latencyMs: Math.round(Date.now() - started),
          };
        }
        return {
          ok: true,
          envelope,
          modelSlug,
          estimatedInputTokens,
          latencyMs: Math.round(Date.now() - started),
        };
      }
      if (res.status && String(res.status).toUpperCase() !== 'SUCCESS') {
        const detail = scrubSecrets(
          String(res.error || res.message || res.response || res.status),
        ).slice(0, 240);
        return {
          ok: false,
          status: classifyAgyFailureStatus(detail),
          error: `${label} failed (${res.status}): ${detail}`,
          modelSlug,
          estimatedInputTokens,
          latencyMs: Math.round(Date.now() - started),
        };
      }
      return {
        ok: true,
        envelope: res,
        modelSlug,
        estimatedInputTokens,
        latencyMs: Math.round(Date.now() - started),
      };
    } catch (err) {
      const isAbort = err?.name === 'AbortError' || err?.code === 'ETIMEDOUT';
      const detail = scrubSecrets(err?.message || String(err)).slice(0, 240);
      return {
        ok: false,
        status: isAbort ? 'timeout' : classifyAgyFailureStatus(detail),
        error: isAbort
          ? `${label} timed out after ${effectiveTimeoutMs}ms`
          : `${label} failed: ${detail}`,
        modelSlug,
        estimatedInputTokens,
        latencyMs: Math.round(Date.now() - started),
      };
    }
  }

  const agyBin = resolveAgyBinary(ideatorConfig, env, options);
  if (!agyBin) {
    return {
      ok: false,
      status: 'unconfigured',
      error: formatUnconfiguredAgyError(),
      modelSlug,
      estimatedInputTokens,
      latencyMs: 0,
    };
  }

  let tmpDir = '';
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-dev-agy-'));
    const schemaFile = path.join(tmpDir, 'schema.json');
    fs.writeFileSync(schemaFile, JSON.stringify(schema || {}), 'utf8');
    const args = [
      '--model',
      modelSlug,
      '--disable-slash-commands',
      '--output-format',
      'json',
      '--json-schema',
      schemaFile,
      '--print-timeout',
      `${timeoutSec}s`,
      '--print',
      promptText,
    ];

    const execResult = await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      let killTimer = null;

      const child = spawn(agyBin, args, {
        cwd: tmpDir,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        resolve(payload);
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 2000);
        killTimer.unref?.();
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();

      child.stdout?.on('data', (chunk) => {
        if (stdout.length < MAX_AGY_STDOUT_BYTES) {
          stdout += chunk.toString('utf8');
        }
      });
      child.stderr?.on('data', (chunk) => {
        if (stderr.length < MAX_AGY_STDERR_BYTES) {
          stderr += chunk.toString('utf8');
        }
      });
      child.on('error', (err) => {
        finish({ spawnError: err, exitCode: null, stdout, stderr, timedOut });
      });
      child.on('close', (code, signal) => {
        finish({ spawnError: null, exitCode: code, signal, stdout, stderr, timedOut });
      });
    });

    if (execResult.spawnError) {
      if (execResult.spawnError.code === 'ENOENT') {
        return {
          ok: false,
          status: 'unconfigured',
          error: formatUnconfiguredAgyError(),
          modelSlug,
          estimatedInputTokens,
          latencyMs: Math.round(Date.now() - started),
        };
      }
      const detail = scrubSecrets(execResult.spawnError.message || String(execResult.spawnError)).slice(0, 240);
      return {
        ok: false,
        status: 'cli_error',
        error: `${label} failed to launch agy: ${detail}`,
        modelSlug,
        estimatedInputTokens,
        latencyMs: Math.round(Date.now() - started),
      };
    }

    if (execResult.timedOut) {
      try {
        const partial = parseAgyEnvelope(execResult.stdout);
        if (partial?.conversation_id) {
          await cleanupEphemeralAgyConversation(agyBin, partial.conversation_id, childEnv);
        }
      } catch {
        // ignore partial parse failure
      }
      return {
        ok: false,
        status: 'timeout',
        error: `${label} timed out after ${effectiveTimeoutMs}ms`,
        modelSlug,
        estimatedInputTokens,
        latencyMs: Math.round(Date.now() - started),
      };
    }

    let envelope = null;
    let parseErr = null;
    try {
      envelope = parseAgyEnvelope(execResult.stdout);
    } catch (err) {
      parseErr = err;
    }

    if (envelope?.conversation_id) {
      await cleanupEphemeralAgyConversation(agyBin, envelope.conversation_id, childEnv);
    }

    if (execResult.exitCode !== 0) {
      const detail = scrubSecrets(
        String(
          envelope?.error ||
            envelope?.message ||
            execResult.stderr ||
            execResult.stdout ||
            `exit code ${execResult.exitCode}`,
        ).trim(),
      ).slice(0, 240);
      return {
        ok: false,
        status: classifyAgyFailureStatus(detail),
        error: `${label} failed (agy exit ${execResult.exitCode}): ${detail}`,
        modelSlug,
        estimatedInputTokens,
        latencyMs: Math.round(Date.now() - started),
      };
    }

    if (parseErr || !envelope) {
      return {
        ok: false,
        status: 'cli_error',
        error: `${label} failed: ${scrubSecrets(parseErr?.message || 'Malformed agy JSON envelope').slice(0, 240)}`,
        modelSlug,
        estimatedInputTokens,
        latencyMs: Math.round(Date.now() - started),
      };
    }

    if (envelope.status && String(envelope.status).toUpperCase() !== 'SUCCESS') {
      const detail = scrubSecrets(
        String(envelope.error || envelope.message || envelope.response || envelope.status),
      ).slice(0, 240);
      return {
        ok: false,
        status: classifyAgyFailureStatus(detail),
        error: `${label} failed (${envelope.status}): ${detail}`,
        modelSlug,
        estimatedInputTokens,
        latencyMs: Math.round(Date.now() - started),
      };
    }

    return {
      ok: true,
      envelope,
      modelSlug,
      estimatedInputTokens,
      latencyMs: Math.round(Date.now() - started),
    };
  } finally {
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }
}

function truncateAtWord(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen - 3);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > maxLen * 0.6 ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:\s]+$/, '')}...`;
}

function cleanIdeaTitle(raw) {
  const cleaned = String(raw || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;:\s]+$/, '');
  return truncateAtWord(cleaned, 240);
}

/**
 * Formats the multi-repo branch topology + cross-session digest into a focused
 * prompt for `gemini-4-hydrogen`.
 */
export function buildIdeatorPrompt(snapshot, options = {}) {
  const maxIdeas = Math.max(1, Math.min(6, Number(options.maxIdeas ?? 4)));
  const maxDiffLines = Number(options.maxDiffLines ?? SIZE_TIER_MAX_DIFF_LINES.S);
  const existingTitles = Array.isArray(options.existingTitles) ? options.existingTitles.slice(0, 25) : [];
  const activeProposals = Array.isArray(options.activeProposals) ? options.activeProposals.slice(0, 25) : [];
  const droppedTitles = Array.isArray(options.droppedTitles) ? options.droppedTitles.slice(0, 15) : [];
  const recentDiscards = Array.isArray(options.historySummary?.recentDiscardReasons)
    ? options.historySummary.recentDiscardReasons.slice(0, 8)
    : [];

  const sections = [];

  if (Array.isArray(snapshot?.repos) && snapshot.repos.length > 0) {
    const repoBlocks = snapshot.repos.map((r) => {
      const lines = [
        `### Repo: ${r.repoName}`,
        `- Current branch: ${r.currentBranch || 'unknown'} (default: ${r.defaultBranch || 'main'}, tests: ${r.testHint || 'none detected'})`,
      ];
      if (Array.isArray(r.activeBranches) && r.activeBranches.length > 0) {
        lines.push(
          `- Recent branches: ${r.activeBranches
            .slice(0, 6)
            .map((b) => `${b.name} (${b.updated}: ${b.subject})`)
            .join('; ')}`,
        );
      }
      const extraWorktrees = (r.worktrees || []).filter((w) => !w.isPrimary);
      if (extraWorktrees.length > 0) {
        lines.push(
          `- Active worktrees: ${extraWorktrees
            .map((w) => `${w.name} [${w.branch || 'detached'}${w.isSpeculative ? ', speculative' : ''}]`)
            .join(', ')}`,
        );
      }
      if (Array.isArray(r.branchAheadCommits) && r.branchAheadCommits.length > 0) {
        lines.push(`- Commits ahead of ${r.defaultBranch}: ${r.branchAheadCommits.slice(0, 6).join(' | ')}`);
      }
      if (r.branchDiffStat) {
        lines.push(`- Active branch/WIP diff stat:\n${r.branchDiffStat}`);
      }
      if (Array.isArray(r.branchDiffs) && r.branchDiffs.length > 0) {
        const bdLines = r.branchDiffs.map((bd) => {
          const parts = [`  * Branch \`${bd.branch}\`${bd.worktreeName ? ` (worktree: ${bd.worktreeName})` : ''}`];
          if (bd.aheadCommits?.length) parts.push(`    Commits ahead: ${bd.aheadCommits.slice(0, 4).join(' | ')}`);
          if (bd.dirtyFiles?.length) parts.push(`    Worktree dirty WIP: ${bd.dirtyFiles.slice(0, 6).join(', ')}`);
          if (bd.untestedFiles?.length) parts.push(`    Untested branch files: ${bd.untestedFiles.slice(0, 5).join(', ')}`);
          if (bd.diffStat) parts.push(`    Diff stat:\n    ${bd.diffStat.replace(/\n/g, '\n    ')}`);
          return parts.join('\n');
        });
        lines.push(`- Unmerged active feature/worktree branch diffs:\n${bdLines.join('\n')}`);
      }
      if (Array.isArray(r.dirtyFiles) && r.dirtyFiles.length > 0) {
        lines.push(`- Dirty/untracked WIP files: ${r.dirtyFiles.slice(0, 10).join(', ')}`);
      }
      if (Array.isArray(r.untestedChangedFiles) && r.untestedChangedFiles.length > 0) {
        lines.push(`- Recently changed files (context only, do not default to test-only chores): ${r.untestedChangedFiles.join(', ')}`);
      }
      if (r.recentCommitStats) {
        lines.push(`- Recent commit activity:\n${r.recentCommitStats}`);
      } else if (Array.isArray(r.recentCommits) && r.recentCommits.length > 0) {
        lines.push(`- Recent commits: ${r.recentCommits.slice(0, 5).join(' | ')}`);
      }
      if (r.projectLaws?.digest) {
        lines.push(`- Project laws & constraints (${(r.projectLaws.files || []).join(', ')}):\n${scrubSecrets(r.projectLaws.digest).slice(0, 1200)}`);
      }
      if (Array.isArray(r.reviewDebt?.items) && r.reviewDebt.items.length > 0) {
        lines.push(
          `- Recent cross-review debt (Non-Blocking Notes / Unverified Gaps):\n${r.reviewDebt.items
            .slice(0, 5)
            .map((d) => `  * [${d.section}] ${scrubSecrets(d.text)}`)
            .join('\n')}`,
        );
      }
      if (r.astInsights?.available) {
        const hubs = r.astInsights.untestedHighFanInHubs || [];
        if (hubs.length > 0) {
          lines.push(
            `- AST graph untested high fan-in hubs:\n${hubs
              .slice(0, 4)
              .map((h) => `  * ${h.name} (${h.filePath}#L${h.startLine}, fanIn=${h.fanIn}, complexity=${h.complexity}, risk=${h.riskScore})`)
              .join('\n')}`,
          );
        }
        const drift = r.astInsights.driftFindings || [];
        if (drift.length > 0) {
          lines.push(
            `- Intent graph drift findings:\n${drift
              .slice(0, 4)
              .map((d) => `  * [${d.kind}] ${d.feature}: ${scrubSecrets(d.behavior)} (${scrubSecrets(d.detail)})`)
              .join('\n')}`,
          );
        }
      }
      return lines.join('\n');
    });
    sections.push(`## Active Repositories & Branch Topology\n${repoBlocks.join('\n\n')}`);
  }

  if (Array.isArray(snapshot?.crossRepoContext?.repos) && snapshot.crossRepoContext.repos.length >= 2) {
    const xrLines = snapshot.crossRepoContext.repos.map((xr) => {
      const parts = [`- ${xr.repoName}${xr.hasContentPlan ? ' (has content plan / essays)' : ''}`];
      if (xr.purpose) parts.push(`  Purpose: ${scrubSecrets(xr.purpose)}`);
      if (xr.recentShipped?.length) {
        parts.push(`  Recent shipped: ${xr.recentShipped.slice(0, 4).map((c) => scrubSecrets(c)).join(' | ')}`);
      }
      if (xr.doneBacklog?.length) {
        parts.push(`  Recently completed backlog: ${xr.doneBacklog.slice(0, 3).map((t) => scrubSecrets(t)).join('; ')}`);
      }
      return parts.join('\n');
    });
    sections.push(
      `## Cross-Repo Recent Milestones (connect sibling milestones to a target repo ONLY when grounded in real files/docs of that target repo)\n${xrLines.join('\n')}`,
    );
  }

  if (Array.isArray(snapshot?.crossSessionThemes) && snapshot.crossSessionThemes.length > 0) {
    const themeLines = snapshot.crossSessionThemes.map((t) => {
      const filesText =
        t.sharedFiles.length > 0 ? ` | overlapping files: ${t.sharedFiles.join(', ')}` : '';
      return `- ${t.repoName}: ${t.sessionCount} recent sessions (${t.sessionIds.join(', ')})${filesText}`;
    });
    sections.push(`## Cross-Session Continuity Signals\n${themeLines.join('\n')}`);
  }

  if (Array.isArray(snapshot?.sessions) && snapshot.sessions.length > 0) {
    const sessionLines = snapshot.sessions.map((s) => {
      const goals = s.userGoals.length > 0 ? scrubSecrets(s.userGoals.join(' / ')) : '(none)';
      const filesText = s.files.length > 0 ? ` | files: ${s.files.slice(0, 6).join(', ')}` : '';
      const activeText = s.latestAt ? `, active ${s.latestAt}` : '';
      const lastText = s.assistantSummary ? `\n  Last outcome: ${scrubSecrets(s.assistantSummary)}` : '';
      return `- [${s.shortId}] repo=${s.repoName} (${s.turnCount} turns${activeText})${filesText}\n  User goals: ${goals}${lastText}`;
    });
    sections.push(`## Recent Coding Sessions (IDE + CLI, newest first)\n${sessionLines.join('\n')}`);
  }

  if (activeProposals.length > 0) {
    const activeLines = activeProposals.map((p) => {
      const pVal = p.gate?.effectivePAdopt ?? p.decision?.pAdopt;
      const scoreText = typeof pVal === 'number' ? ` P(adopt)=${Math.round(pVal * 100)}%` : '';
      const brText = p.branchContext ? ` branch=${p.branchContext}` : '';
      const rateNote =
        (p.rating === 'up' || p.rating === 'down') && typeof p.ratingNote === 'string' && p.ratingNote.trim()
          ? ` (note: ${scrubSecrets(p.ratingNote).replace(/\s+/g, ' ').trim().slice(0, 160)})`
          : '';
      const rateText =
        p.rating === 'up'
          ? ` [rated: thumbs-up]${rateNote}`
          : p.rating === 'down'
            ? ` [rated: thumbs-down]${rateNote}`
            : '';
      const sizeTag = p.ideaSize ? ` size=${p.ideaSize}` : '';
      const summary = scrubSecrets(p.impactSummary || p.rationale || '').slice(0, 160);
      const rawTech = p.technicalNotes || p.implementationSketch || '';
      const techLine = hasSubstantiveTechnicalNotes(rawTech)
        ? `\n  Technical notes: ${scrubSecrets(rawTech).slice(0, 180)}`
        : '\n  Technical notes: [missing/thin — flag stale if already shipped, UI link, or lacks concrete net-new code work]';
      return `- [${p.id}] repo=${p.repoName || 'unknown'}${sizeTag}${brText}${scoreText}${rateText}: ${p.title}${summary ? `\n  Current summary: ${summary}` : ''}${techLine}`;
    });
    sections.push(
      `## Current Active Proposals (Reduce Pass: Flag Stale, Shipped, or Superseded Ideas)\n${activeLines.join('\n')}`,
    );
  }

  const prefs = options.historySummary?.preferences || {};
  const tasteRules = Array.isArray(options.historySummary?.tasteRules)
    ? options.historySummary.tasteRules.slice(0, 10)
    : [];
  const prefLines = [];
  if (Array.isArray(prefs.impactFocus) && prefs.impactFocus.length > 0) {
    prefLines.push(
      `Highest-impact work to prioritize: ${prefs.impactFocus
        .map((id) => IMPACT_LABEL_BY_ID.get(id) || id)
        .join(', ')}`,
    );
  }
  if (Array.isArray(prefs.avoidWork) && prefs.avoidWork.length > 0) {
    prefLines.push(
      `Work types to avoid proposing: ${prefs.avoidWork
        .map((id) => AVOID_LABEL_BY_ID.get(id) || id)
        .join(', ')}`,
    );
  }
  if (Array.isArray(prefs.focusRepos) && prefs.focusRepos.length > 0) {
    prefLines.push(`Priority repositories: ${prefs.focusRepos.join(', ')}`);
  }
  if (Array.isArray(prefs.ignoreRepos) && prefs.ignoreRepos.length > 0) {
    prefLines.push(`Ignored repositories (never propose for these): ${prefs.ignoreRepos.join(', ')}`);
  }
  if (typeof prefs.customGuidance === 'string' && prefs.customGuidance.trim()) {
    prefLines.push(`Developer guidance: ${scrubSecrets(prefs.customGuidance.trim())}`);
  }
  if (tasteRules.length > 0) {
    prefLines.push('Learned taste memory rules (follow these consistently):');
    for (const r of tasteRules) {
      const repoTag = r.repo ? ` [${r.repo}]` : '';
      const pinTag = r.pinned ? ' [pinned]' : '';
      prefLines.push(`- (${r.kind === 'avoid' ? 'avoid' : 'prefer'}${repoTag}${pinTag}) ${scrubSecrets(r.text)}`);
    }
  }
  if (prefLines.length > 0) {
    sections.push(`## Developer Preferences & Learned Taste Memory\n${prefLines.join('\n')}`);
  }

  const recentUpvoted = Array.isArray(options.historySummary?.recentUpvoted)
    ? options.historySummary.recentUpvoted.slice(0, 8)
    : [];
  const recentDownvoted = Array.isArray(options.historySummary?.recentDownvoted)
    ? options.historySummary.recentDownvoted.slice(0, 8)
    : [];
  const anglePrefs =
    options.historySummary?.anglePreferences && typeof options.historySummary.anglePreferences === 'object'
      ? Object.entries(options.historySummary.anglePreferences)
          .filter(([, counts]) => (counts?.up || 0) + (counts?.down || 0) > 0)
          .slice(0, 6)
      : [];
  const sizePrefs =
    options.historySummary?.sizePreferences && typeof options.historySummary.sizePreferences === 'object'
      ? Object.entries(options.historySummary.sizePreferences)
          .filter(([, counts]) => (counts?.up || 0) + (counts?.down || 0) > 0)
          .slice(0, 5)
      : [];
  if (recentUpvoted.length > 0 || recentDownvoted.length > 0 || anglePrefs.length > 0 || sizePrefs.length > 0) {
    const tasteLines = [];
    if (anglePrefs.length > 0) {
      tasteLines.push(
        `Angle ratings: ${anglePrefs.map(([k, v]) => `${k} (${v.up || 0} up / ${v.down || 0} down)`).join(', ')}`,
      );
    }
    if (sizePrefs.length > 0) {
      tasteLines.push(
        `Size ratings: ${sizePrefs.map(([k, v]) => `${k} (${v.up || 0} up / ${v.down || 0} down)`).join(', ')}`,
      );
    }
    if (recentUpvoted.length > 0) {
      tasteLines.push(
        `Thumbs-up ideas (generate more with this kind of concrete value and scope): ${recentUpvoted
          .map((r) => {
            const meta = [r.repoName, r.angle].filter(Boolean).join(', ');
            const noteText = r.note ? ` — ${scrubSecrets(r.note)}` : '';
            return `${scrubSecrets(r.title)}${meta ? ` [${meta}]` : ''}${noteText}`;
          })
          .join('; ')}`,
      );
    }
    if (recentDownvoted.length > 0) {
      tasteLines.push(
        `Thumbs-down ideas (avoid similar topics, granularity, or framing): ${recentDownvoted
          .map((r) => {
            const meta = [r.repoName, r.angle].filter(Boolean).join(', ');
            const noteText = r.note ? ` — ${scrubSecrets(r.note)}` : '';
            return `${scrubSecrets(r.title)}${meta ? ` [${meta}]` : ''}${noteText}`;
          })
          .join('; ')}`,
      );
    }
    sections.push(`## Developer Taste & Ratings (Learn From Thumbs Up / Down)\n${tasteLines.join('\n')}`);
  }

  const avoidLines = [];
  if (existingTitles.length > 0) {
    avoidLines.push(`Already in inbox/history: ${existingTitles.join('; ')}`);
  }
  if (recentDiscards.length > 0) {
    avoidLines.push(
      `Recently discarded by developer (avoid similar patterns): ${recentDiscards
        .map((d) => `${d.title}${d.reason ? ` (${d.reason})` : ''}`)
        .join('; ')}`,
    );
  }
  if (droppedTitles.length > 0) {
    avoidLines.push(`Already filtered out: ${droppedTitles.join('; ')}`);
  }
  if (avoidLines.length > 0) {
    sections.push(`## Avoid Repeating\n${avoidLines.join('\n')}`);
  }

  const validityFeedback = Array.isArray(options.historySummary?.validityFeedback)
    ? options.historySummary.validityFeedback.slice(0, 12)
    : [];
  if (validityFeedback.length > 0) {
    const builtMyself = validityFeedback.filter((v) => v && v.feedbackReasonId === 'built_myself');
    const steeredOrNeg = validityFeedback.filter(
      (v) => v && (v.polarity === 'negative' || v.polarity === 'steer'),
    );
    const vfLines = [];
    if (builtMyself.length > 0) {
      vfLines.push(
        `Ideas the developer implemented themselves (positive direction signal — keep targeting similar high-value areas): ${builtMyself
          .map((v) => {
            const repoTag = v.repoName ? ` [${scrubSecrets(v.repoName)}]` : '';
            const note = v.note ? ` — ${scrubSecrets(v.note)}` : '';
            return `${scrubSecrets(v.title)}${repoTag}${note}`;
          })
          .join('; ')}`,
      );
    }
    if (steeredOrNeg.length > 0) {
      vfLines.push(
        `Unimplemented ideas auto-discarded after dev progressed (why not implemented — steer away from these patterns): ${steeredOrNeg
          .map((v) => {
            const repoTag = v.repoName ? ` [${scrubSecrets(v.repoName)}]` : '';
            const label = v.feedbackLabel || v.feedbackReasonId || 'discarded';
            const detail = v.note || v.invalidityReason || '';
            return `${scrubSecrets(v.title)}${repoTag} (${scrubSecrets(label)}${detail ? `: ${scrubSecrets(detail)}` : ''})`;
          })
          .join('; ')}`,
      );
    }
    if (vfLines.length > 0) {
      sections.push(`## Feedback On Unimplemented Auto-Discarded Ideas\n${vfLines.join('\n')}`);
    }
  }

  const avoidSpeculativeFeatures = Array.isArray(prefs.avoidWork) && prefs.avoidWork.includes('speculative_features');
  const sizeGuideLines = IDEA_SIZE_CATALOG.map((s) => `     - \`${s.id}\` (${s.label}, ${s.scope}): ${s.detail}`);
  const ambitionMandate = avoidSpeculativeFeatures
    ? '   - Note: the developer opted out of unrequested new features, so focus larger (`M`/`L`) ideas on architectural challenges, blind spots, or cross-session consolidation grounded in their active work.'
    : `   - THINK BIGGER AND CHALLENGE TUNNEL VISION: Do NOT fill the inbox with tiny "Add unit/parity tests for X" or "Validate manifest Y" chores. At least HALF of the returned ideas (minimum 1–2 per scan) MUST be \`L\` or \`XL\` (\`bold_feature\` or \`adversarial_challenge\`)—genuinely interesting net-new features, orthogonal product capabilities, workflow inversions, or architectural challenges the developer has not considered yet. Only \`XS\`/\`S\` ideas need to fit <= ${maxDiffLines} lines for auto-build; \`M\`/\`L\`/\`XL\` ideas are explicitly meant for propose-only review and are NOT capped at ${maxDiffLines} lines!`;

  sections.push(
    [
      '## Task (Adversarial Fan-Out & Reduce)',
      `1. FAN-OUT (\`ideas\`): Propose up to ${maxIdeas} grounded, thought-provoking ideas across a deliberate range of sizes—biased toward substantive features and blind-spot challenges rather than tiny incremental chores.`,
      '   Rough idea size scale (REQUIRED \`ideaSize\` on every idea):',
      ...sizeGuideLines,
      ambitionMandate,
      '   Adopt a constructively ADVERSARIAL & CHALLENGING stance:',
      '   - Actively interrogate what the developer is building right now: Where are they optimizing locally while missing a 5x product leap? What assumption in their current architecture, UX, or data model will quietly become a ceiling? What orthogonal feature or user workflow is completely absent from their sessions?',
      '   - Push back directly and concretely (no sycophancy, no generic advice). Name the specific tradeoff, blind spot, or failure mode in `challengeNote` so the developer has to pause and think "Wait—I had not considered that."',
      '   Angles to draw from (prioritize `bold_feature` and `adversarial_challenge` alongside selective smaller slices):',
      '   - `bold_feature` (`L` or `XL`): an ambitious net-new user-facing feature, orthogonal capability, or game-changing product extension implied by the repo domain that the developer has not built or asked for yet.',
      '   - `adversarial_challenge` (`M`, `L`, or `XL`): a sharp contrarian counter-proposal that challenges an assumption in recent commits/sessions, exposes a hidden bottleneck or fragile abstraction, or proposes rethinking an approach before it hardens.',
      '   - `creative_leverage` (`M` or `L`): a non-obvious, high-payoff product, developer-experience, or system-level upgrade connecting existing pieces in a new way.',
      '   - `cross_session_pattern` (`M` or `L`): a synthesis across 2+ sessions or repos—fixing a structural friction point or porting a breakthrough from one project to another.',
      '   - `branch_momentum` (`S` or `M`, use sparingly): only when an active branch has a genuinely sharp, non-trivial missing capability or high-stakes failure mode—never trivial test padding.',
      '   - `structural_health`, `review_debt`, `cross_repo_synergy`: use these sparingly when AST signals, unresolved review notes, or sibling repo milestones expose a concrete high-value gap; never let them crowd out bold features, adversarial challenges, or active work.',
      '   Writing style for EVERY idea (aspire to a self-contained feature spec ready for `docs/features/<slug>.md`):',
      '   - `impactSummary`: write a clear, plain-English 45-65 word value statement (2-3 complete sentences) explaining: (1) what meaningful opportunity, capability, or blind spot this targets, (2) how it materially upgrades the product or architecture, and (3) why exploring it now beats incremental patching. Do NOT put raw filenames, git SHAs, or internal code jargon in `impactSummary`.',
      '   - `why`: concrete 2-3 sentence explanation of the current problem/gap and why solving it matters for users or anyone discovering the repo.',
      '   - `whatItDoes`: 2-5 crisp, plain-English bullets describing the concrete user-facing behaviors, capabilities, workflows, or contracts this adds.',
      '   - `checklist`: 2-6 detailed, actionable steps (`{ phase?, title, detail }`) ordered from contracts/core to UI/verification; for `M`/`L`/`XL` ideas, group steps into clear phases (`Phase 0: ...`, `Phase 1: ...`) so the spec reads like a ready-to-execute roadmap.',
      '   - `nonGoals` (optional): 1-3 clear guardrails or out-of-scope boundaries.',
      '   - `verification`: 1-3 concrete automated test or live verification checks proving the task works end-to-end.',
      '   - `challengeNote`: for `bold_feature`, `adversarial_challenge`, and `L`/`XL` ideas, write 1 crisp, slightly provocative sentence (<= 200 chars) exposing the blind spot or assumption being challenged.',
      '   - `technicalNotes`: lead with **What\'s new** — explicitly state the net-new capability, behavior, or code delta being added vs what already exists in the repo/recent commits (so a builder never confuses it with already-shipped features), plus concrete files/subsystems to create or change, tradeoffs/risks, and how to stage or verify the first milestone. Never write metadata-only notes like "Harvested from session X touching Y".',
      '2. REDUCE (`staleReviews`): Actively audit the `Current Active Proposals` list above against the latest commits, branches, sessions, AND against each other.',
      '   - Flag any existing proposal that is already shipped/merged, targets a deleted branch, is a non-buildable UI navigation link or manual settings instruction (e.g. `sidecar://`, "Open Speculative Inbox", "Switch on X under Settings"), lacks concrete net-new code changes, overlaps heavily or duplicates another active proposal on the same feature (keep the stronger/broader one and flag the narrower duplicate with `supersededByTitle`), is superseded by a stronger/larger new idea in `ideas`, or looks like repetitive low-leverage busywork (especially small test-only spam or `[rated: thumbs-down]` items).',
      '   - Be conservative with `[rated: thumbs-up]` proposals: only flag them stale if already shipped/merged or their target branch was deleted.',
      '   - Only reference exact `proposalId` values from `Current Active Proposals`. Return an empty `staleReviews: []` array only if every active proposal is still fresh, distinct, and high value.',
      '',
      'Strict rules:',
      '- Every `repoName` MUST match one of the `### Repo:` names above verbatim.',
      '- If setting `branchContext`, ONLY use an exact live branch name listed under that repo\'s `Current branch`, `Recent branches`, or `Unmerged active feature/worktree branch diffs`. Never cite deleted or merged branch names from old transcripts; leave `branchContext` empty if the idea targets the default branch.',
      '- Never propose git/ops commands (no "git push", "commit", "open PR", "merge branch", "deploy", or "restart service"), UI deep links or navigation shortcuts (no `sidecar://`, "Open Speculative Inbox", "Click Scan now"), manual user settings clicks, or features already implemented in the repo. Every idea must be a concrete net-new product/code/architecture initiative.',
      '- Never propose vague busywork ("improve docs", "clean up code", "add logging") or repetitive "add manifest/parity test" boilerplate unless guarding a severe live outage risk.',
      '- Include real 8-char `linkedSessionIds` from the sessions list whenever 1 or more sessions spawned or reinforced this idea (list 2-4 IDs when multiple sessions contributed). Leave `linkedSessionIds` empty (`[]`) when no session spawned it and it came purely from repository code, branches, AST hubs, review debt, or roadmap docs.',
      '- If there is not enough grounded signal for a genuinely strong idea, return fewer ideas (or an empty array).',
    ].join('\n'),
  );

  return sections.join('\n\n');
}

/**
 * Builds the structured ideator prompt & schema descriptor for headless `agy --print`.
 */
export function buildIdeatorRequest(snapshot, options = {}) {
  const model = options.model || DEFAULT_IDEATOR_MODEL;
  const thinkingLevel = String(options.thinkingLevel || 'medium').trim().toLowerCase();
  const input = buildIdeatorPrompt(snapshot, options);
  return {
    runtime: DEFAULT_IDEATOR_RUNTIME,
    model,
    modelSlug: resolveAgyModelSlug(model, thinkingLevel),
    system_instruction:
      'You are an opinionated, constructively adversarial Principal Engineer and Product Strategist running ambient ideation for an active developer. Do NOT act like a timid assistant pitching tiny test chores or incremental polish. Challenge unexamined assumptions, expose blind spots and architectural ceilings, and pitch genuinely interesting larger-scope features (L/XL) and orthogonal capabilities the developer has not considered yet—while staying grounded in their real repositories, branches, and sessions. Return strictly valid JSON matching the schema.',
    input,
    ...(thinkingLevel ? { generation_config: { thinking_level: thinkingLevel } } : {}),
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: IDEATOR_RESPONSE_SCHEMA,
    },
  };
}

/**
 * Extracts and validates the JSON payload + uncached token usage from an `agy --print`
 * envelope (or legacy `{ steps, outputs, output_text }` shape).
 */
export function parseIdeatorResponse(body, options = {}) {
  const { parsed, rawText } = extractStructuredPayload(body, 'Gemini Ideator');
  if (!parsed || !Array.isArray(parsed.ideas)) {
    throw new Error('Malformed Gemini Ideator response: missing ideas array');
  }

  return {
    model: body.model || options.defaultModel || DEFAULT_IDEATOR_MODEL,
    ideas: parsed.ideas,
    staleReviews: Array.isArray(parsed.staleReviews) ? parsed.staleReviews : [],
    rawText,
    usage: normalizeTokenUsage(body.usage),
  };
}

const RESTORE_GRACE_MS = 24 * 3600 * 1000;

/**
 * Grounds reducer stale-review recommendations against live `proposed` proposals,
 * protecting building/ready/terminal items and recently user-restored items.
 */
export function groundStaleReviews(rawStaleReviews, activeProposals = [], options = {}) {
  if (!Array.isArray(rawStaleReviews) || rawStaleReviews.length === 0) return [];
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const eligibleById = new Map();
  for (const p of activeProposals || []) {
    if (!p || p.status !== 'proposed' || !p.id) continue;
    if (p.restoredAt) {
      const restoredMs = Date.parse(p.restoredAt);
      if (Number.isFinite(restoredMs) && nowMs - restoredMs < RESTORE_GRACE_MS) {
        continue;
      }
    }
    eligibleById.set(p.id, p);
  }
  if (eligibleById.size === 0) return [];

  const out = [];
  const seen = new Set();
  for (const item of rawStaleReviews) {
    if (!item || typeof item !== 'object') continue;
    const proposalId = String(item.proposalId || '').trim();
    if (!proposalId || seen.has(proposalId) || !eligibleById.has(proposalId)) continue;
    const reason = truncateAtWord(
      String(item.reason || '').replace(/\s*[—–]\s*/g, ', '),
      260,
    );
    if (reason.length < 12) continue;
    const supersededByTitle = cleanIdeaTitle(item.supersededByTitle || '');
    seen.add(proposalId);
    out.push({
      proposalId,
      reason,
      ...(supersededByTitle ? { supersededByTitle } : {}),
    });
  }
  return out;
}

function angleToSourceKind(angle) {
  if (angle === 'bold_feature') return 'bold_feature';
  if (angle === 'adversarial_challenge') return 'adversarial_challenge';
  if (angle === 'cross_session_pattern') return 'cross_session_synthesis';
  if (angle === 'branch_momentum') return 'branch_momentum';
  return 'creative_synthesis';
}

function angleToCategory(angle) {
  if (angle === 'bold_feature') return 'new_feature';
  if (angle === 'adversarial_challenge') return 'adversarial_challenge';
  if (angle === 'cross_session_pattern') return 'cross_session';
  if (angle === 'branch_momentum') return 'branch_momentum';
  return 'creative_leverage';
}

/**
 * Grounds raw model ideas against real repositories and sessions from the snapshot,
 * dropping hallucinated repos, non-code git ops, and duplicate/excluded fingerprints.
 */
export function groundIdeatorCandidates(rawIdeas, snapshot, options = {}) {
  if (!Array.isArray(rawIdeas) || rawIdeas.length === 0) return [];
  const repoByLower = new Map();
  for (const r of snapshot?.repos || []) {
    if (r?.repoName && r?.repoPath) {
      repoByLower.set(r.repoName.toLowerCase(), r);
    }
  }
  if (repoByLower.size === 0) return [];

  const sessionById = new Map();
  const sessionByShortId = new Map();
  for (const s of snapshot?.sessions || []) {
    if (!s || typeof s !== 'object') continue;
    const fullId = String(s.conversationId || '').trim();
    const shortId = String(s.shortId || fullId).trim().slice(0, 8);
    if (fullId) sessionById.set(fullId, s);
    if (shortId && !sessionByShortId.has(shortId)) sessionByShortId.set(shortId, s);
  }
  const excludeFingerprints = new Set(
    options.excludeFingerprints instanceof Set
      ? options.excludeFingerprints
      : Array.isArray(options.excludeFingerprints)
        ? options.excludeFingerprints
        : [],
  );
  const maxIdeas = Math.max(1, Math.min(6, Number(options.maxIdeas ?? 3)));

  const grounded = [];
  const seenFingerprints = new Set();

  for (const raw of rawIdeas) {
    if (!raw || typeof raw !== 'object') continue;
    if (isNonBuildableRawItem(raw.title)) continue;
    const title = cleanIdeaTitle(raw.title);
    if (title.length < 16 || isNonBuildableGitAction(title)) continue;

    const repoNameKey = String(raw.repoName || '').trim().toLowerCase();
    const repoCtx = repoByLower.get(repoNameKey);
    if (!repoCtx) continue; // never allow hallucinated repos

    const angle = VALID_ANGLES.has(raw.angle) ? raw.angle : 'creative_leverage';
    const impactSummary = truncateAtWord(
      String(raw.impactSummary || raw.why || raw.rationale || '').replace(/\s*[—–]\s*/g, ', '),
      520,
    );
    const technicalNotes = truncateAtWord(
      String(raw.technicalNotes || raw.implementationSketch || '').replace(/\s*[—–]\s*/g, ', '),
      900,
    );
    if (!impactSummary || !hasSubstantiveTechnicalNotes(technicalNotes)) continue;
    const rationale = impactSummary;
    const implementationSketch = technicalNotes;
    const challengeNote = truncateAtWord(
      scrubSecrets(String(raw.challengeNote || '').replace(/\s*[—–]\s*/g, ', ')),
      240,
    );

    const resolvedSessions = [];
    if (Array.isArray(raw.linkedSessionIds)) {
      for (const rawId of raw.linkedSessionIds) {
        const cleanId = String(rawId || '').trim();
        if (!cleanId) continue;
        const matched = sessionById.get(cleanId) || sessionByShortId.get(cleanId.slice(0, 8));
        if (!matched) continue;
        const id = String(matched.conversationId || matched.shortId || cleanId).trim();
        const shortId = String(matched.shortId || id).trim().slice(0, 8);
        const label = sanitizeSessionLabel(
          matched.label || (Array.isArray(matched.userGoals) ? matched.userGoals[0] : ''),
        );
        resolvedSessions.push({
          id,
          shortId,
          ...(label ? { label } : {}),
          ...(matched.latestAt ? { observedAt: matched.latestAt } : {}),
          ...(matched.repoName ? { repoName: matched.repoName } : {}),
        });
      }
    }
    const linkedSessions = mergeLinkedSessions(resolvedSessions).slice(0, 4);
    const linkedSessionIds = Array.from(new Set(linkedSessions.map((s) => s.shortId))).slice(0, 4);
    const linkedConversationIds = Array.from(
      new Set(linkedSessions.map((s) => s.id).filter(Boolean)),
    ).slice(0, 4);

    const validBranches = new Set();
    if (repoCtx.currentBranch && repoCtx.currentBranch !== 'HEAD') {
      validBranches.add(repoCtx.currentBranch);
    }
    for (const b of repoCtx.activeBranches || []) {
      if (b?.name) validBranches.add(b.name);
    }
    for (const w of repoCtx.worktrees || []) {
      if (w?.branch && w.branch !== '(detached)') validBranches.add(w.branch);
    }
    for (const bd of repoCtx.branchDiffs || []) {
      if (bd?.branch) validBranches.add(bd.branch);
    }

    const rawBranch = String(raw.branchContext || '').trim().replace(/^refs\/heads\//, '').slice(0, 80);
    const branchContext = rawBranch && validBranches.has(rawBranch) ? rawBranch : '';
    const files = Array.isArray(raw.files)
      ? raw.files
          .map((f) => String(f || '').trim())
          .filter((f) => f && !f.startsWith('/') && !f.includes('..') && !isEphemeralRepoFile(f) && f.length <= 160)
          .slice(0, 6)
      : [];

    const ideaSize =
      normalizeIdeaSize(raw.ideaSize || raw.size) || inferIdeaSize({ angle, files });
    const taskSpec = normalizeTaskSpec(
      {
        kind: raw.kind,
        why: raw.why || impactSummary,
        whatItDoes: raw.whatItDoes,
        checklist: raw.checklist,
        nonGoals: raw.nonGoals,
        verification: raw.verification,
      },
      {
        title,
        angle,
        impactSummary,
        technicalNotes,
        files,
        testHint: repoCtx.testHint || '',
      },
      { synthesize: true },
    );

    const evidenceParts = [`Impact: ${impactSummary}`, `Size: ${ideaSize}`];
    if (challengeNote) evidenceParts.push(`Challenge: ${challengeNote}`);
    if (taskSpec?.why && taskSpec.why !== impactSummary) evidenceParts.push(`Why: ${taskSpec.why}`);
    if (taskSpec?.whatItDoes?.length) {
      evidenceParts.push(`What it does:\n${taskSpec.whatItDoes.map((b) => `- ${b}`).join('\n')}`);
    }
    if (taskSpec?.checklist?.length) {
      evidenceParts.push(
        `Checklist:\n${taskSpec.checklist.map((s) => `- [ ] ${s.phase ? `[${s.phase}] ` : ''}${s.title}${s.detail ? `: ${s.detail}` : ''}`).join('\n')}`,
      );
    }
    if (branchContext) evidenceParts.push(`Branch: ${branchContext}`);
    if (linkedSessionIds.length > 0) {
      evidenceParts.push(`Linked sessions: ${linkedSessionIds.join(', ')}`);
    }
    evidenceParts.push(`Technical notes: ${technicalNotes}`);

    const candidate = makeCandidate({
      title,
      category: angleToCategory(angle),
      sourceKind: angleToSourceKind(angle),
      conversationId: linkedSessions[0]?.id || '',
      repoPath: repoCtx.repoPath,
      repoName: repoCtx.repoName,
      files,
      evidence: evidenceParts.join('\n'),
      testHint: repoCtx.testHint || '',
      recentCommits: repoCtx.recentCommits || [],
      angle,
      ideaSize,
      ...(challengeNote ? { challengeNote } : {}),
      impactSummary,
      technicalNotes,
      rationale,
      implementationSketch,
      ...(taskSpec ? { taskSpec } : {}),
      linkedSessionIds,
      linkedConversationIds,
      linkedSessions,
      branchContext,
      activeBranches: (repoCtx.activeBranches || []).map((b) => b.name),
    });

    if (seenFingerprints.has(candidate.fingerprint) || excludeFingerprints.has(candidate.fingerprint)) {
      continue;
    }
    seenFingerprints.add(candidate.fingerprint);
    grounded.push(candidate);
    if (grounded.length >= maxIdeas) break;
  }

  return grounded;
}

/**
 * Generates grounded creative & cross-session speculative branch candidates using
 * headless `agy --print` (`gemini-4-hydrogen-*`). Fails closed without fabricating ideas.
 */
export async function generateCreativeCandidates(snapshot, options = {}) {
  const ideatorConfig = options.ideatorConfig || {};
  const env = options.env || process.env;

  if (ideatorConfig.enabled === false) {
    return {
      ok: true,
      status: 'disabled',
      ideas: [],
      staleReviews: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  if (!snapshot || ((snapshot.sessions?.length || 0) === 0 && (snapshot.repos?.length || 0) === 0)) {
    return {
      ok: true,
      status: 'empty_context',
      ideas: [],
      staleReviews: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const model =
    String(env.SPECULATIVE_DEV_IDEATOR_MODEL || ideatorConfig.model || DEFAULT_IDEATOR_MODEL).trim();
  const maxIdeas = Number(options.maxIdeas ?? ideatorConfig.maxIdeasPerScan ?? 4);
  const timeoutMs = Number(options.timeoutMs ?? ideatorConfig.timeoutMs) || DEFAULT_IDEATOR_TIMEOUT_MS;
  const thinkingLevel =
    options.thinkingLevel ?? ideatorConfig.thinkingLevel ?? 'medium';

  const payload = buildIdeatorRequest(snapshot, {
    model,
    thinkingLevel,
    maxIdeas,
    maxDiffLines: options.maxDiffLines,
    existingTitles: options.existingTitles,
    activeProposals: options.activeProposals,
    droppedTitles: options.droppedTitles,
    historySummary: options.historySummary,
  });
  const estimatedInputTokens = estimateTokensFromText(
    buildAgyPromptText(payload.system_instruction, payload.input),
  );
  if (typeof options.onProgress === 'function') {
    try {
      options.onProgress({ phase: 'ideating', approxTokens: estimatedInputTokens });
    } catch {
      // ignore callback error
    }
  }

  const runRes = await runAgyStructuredPrompt({
    label: 'Gemini Ideator',
    model,
    thinkingLevel,
    systemInstruction: payload.system_instruction,
    input: payload.input,
    schema: IDEATOR_RESPONSE_SCHEMA,
    timeoutMs,
    ideatorConfig,
    env,
    options,
  });
  if (!runRes.ok) {
    return {
      ok: false,
      status: runRes.status,
      error: runRes.error,
      ideas: [],
      staleReviews: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  try {
    const decoded = parseIdeatorResponse(runRes.envelope, { defaultModel: runRes.modelSlug });
    const ideas = groundIdeatorCandidates(decoded.ideas, snapshot, {
      excludeFingerprints: options.excludeFingerprints,
      maxIdeas,
    });
    const staleReviews = groundStaleReviews(decoded.staleReviews, options.activeProposals, {
      now: options.now,
    });
    const usage =
      decoded.usage.inputTokens > 0 || decoded.usage.outputTokens > 0
        ? decoded.usage
        : {
            inputTokens: runRes.estimatedInputTokens || estimatedInputTokens,
            outputTokens: estimateTokensFromText(decoded.rawText),
            estimated: true,
          };
    return {
      ok: true,
      status: 'ok',
      model: decoded.model,
      latencyMs: runRes.latencyMs,
      ideas,
      staleReviews,
      usage,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'cli_error',
      error: `Gemini Ideator response parse failed: ${scrubSecrets(err?.message || String(err)).slice(0, 240)}`,
      ideas: [],
      staleReviews: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
}

export const TASTE_DISTILL_SCHEMA = {
  type: 'object',
  properties: {
    rules: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['prefer', 'avoid'],
            description: 'Whether future speculative scans should prefer or avoid this pattern.',
          },
          repo: {
            type: 'string',
            description: 'Exact repository name if repo-specific, or empty string for a global preference rule.',
          },
          text: {
            type: 'string',
            description: 'Concise 8-24 word plain-English preference rule grounded directly in the developer history.',
          },
        },
        required: ['kind', 'text'],
      },
    },
  },
  required: ['rules'],
};

/**
 * Builds a compact, secret-scrubbed prompt & schema descriptor for headless `agy --print`
 * to distill developer ratings, adopt/discard history, and setup preferences into durable taste rules.
 */
export function buildTasteDistillRequest(context = {}, options = {}) {
  const model = options.model || DEFAULT_IDEATOR_MODEL;
  const thinkingLevel = String(options.thinkingLevel || 'low').trim().toLowerCase();
  const maxNewRules = Math.max(1, Math.min(8, Number(options.maxNewRules ?? 6)));
  const prefs = context.preferences || {};
  const pinnedRules = Array.isArray(context.pinnedRules) ? context.pinnedRules : [];
  const ratings = Array.isArray(context.ratings) ? context.ratings.slice(-25) : [];
  const history = Array.isArray(context.history) ? context.history.slice(-25) : [];

  const blocks = [];
  const prefParts = [];
  if (prefs.impactFocus?.length) {
    prefParts.push(`Prioritize: ${prefs.impactFocus.map((id) => IMPACT_LABEL_BY_ID.get(id) || id).join(', ')}`);
  }
  if (prefs.avoidWork?.length) {
    prefParts.push(`Avoid: ${prefs.avoidWork.map((id) => AVOID_LABEL_BY_ID.get(id) || id).join(', ')}`);
  }
  if (prefs.focusRepos?.length) prefParts.push(`Focus repos: ${prefs.focusRepos.join(', ')}`);
  if (prefs.ignoreRepos?.length) prefParts.push(`Ignore repos: ${prefs.ignoreRepos.join(', ')}`);
  if (prefs.customGuidance) prefParts.push(`Custom guidance: ${scrubSecrets(prefs.customGuidance)}`);
  if (prefParts.length > 0) {
    blocks.push(`## Explicit Setup Preferences\n${prefParts.join('\n')}`);
  }

  if (pinnedRules.length > 0) {
    blocks.push(
      `## Existing Pinned Rules (Already Locked — Do Not Duplicate or Contradict)\n${pinnedRules
        .map((r) => `- (${r.kind}${r.repo ? `, ${r.repo}` : ''}) ${scrubSecrets(r.text)}`)
        .join('\n')}`,
    );
  }

  if (ratings.length > 0) {
    blocks.push(
      `## Developer Thumbs Up / Down Ratings\n${ratings
        .map((r) => {
          const meta = [r.repoName, r.angle].filter(Boolean).join(', ');
          const note = r.note ? ` — note: ${scrubSecrets(r.note)}` : '';
          return `- [${r.rating === 'up' ? 'THUMBS UP' : 'THUMBS DOWN'}] ${scrubSecrets(r.title)}${meta ? ` (${meta})` : ''}${note}`;
        })
        .join('\n')}`,
    );
  }

  if (history.length > 0) {
    blocks.push(
      `## Branch Outcomes (Adopt / Steer / Discard / Flush)\n${history
        .map((h) => {
          const reason = h.reason ? ` — ${scrubSecrets(h.reason)}` : '';
          return `- [${String(h.outcome || '').toUpperCase()}] ${scrubSecrets(h.title)}${h.repoName ? ` (${h.repoName})` : ''}${reason}`;
        })
        .join('\n')}`,
    );
  }

  const validityFeedback = Array.isArray(context.validityFeedback)
    ? context.validityFeedback.slice(0, 15)
    : [];
  if (validityFeedback.length > 0) {
    blocks.push(
      `## Auto-Discarded Ideas & Developer Explanations (Why Not Implemented)\n${validityFeedback
        .map((v) => {
          const tag =
            v.feedbackReasonId === 'built_myself'
              ? 'BUILT IT MYSELF (VALID TOPIC)'
              : String(v.feedbackLabel || v.feedbackReasonId || 'DISCARDED').toUpperCase();
          const detail = v.note || v.invalidityReason || '';
          return `- [${tag}] ${scrubSecrets(v.title)}${v.repoName ? ` (${scrubSecrets(v.repoName)})` : ''}${detail ? ` — ${scrubSecrets(detail)}` : ''}`;
        })
        .join('\n')}`,
    );
  }

  blocks.push(
    [
      '## Task',
      `Distill the developer's durable speculative-work preferences into up to ${maxNewRules} crisp, plain-English rules (8-24 words each).`,
      '- Synthesize recurring themes (what concrete work they adopt or upvote, what noise they discard or downvote, and any clear per-repo patterns).',
      '- Do NOT repeat or contradict Existing Pinned Rules.',
      '- Avoid quoting raw file paths, commit SHAs, or secrets.',
      '- Return fewer rules (or an empty array) if there is not enough consistent evidence.',
    ].join('\n'),
  );

  return {
    runtime: DEFAULT_IDEATOR_RUNTIME,
    model,
    modelSlug: resolveAgyModelSlug(model, thinkingLevel),
    system_instruction:
      'You distill coding-agent feedback history into a compact, actionable taste profile. Return strictly valid JSON matching the schema.',
    input: blocks.join('\n\n'),
    ...(thinkingLevel ? { generation_config: { thinking_level: thinkingLevel } } : {}),
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: TASTE_DISTILL_SCHEMA,
    },
  };
}

export function parseTasteDistillResponse(body, options = {}) {
  const { parsed, rawText } = extractStructuredPayload(body, 'Taste Memory');
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.rules)) {
    throw new Error('Malformed Taste Memory response: missing rules array');
  }
  return {
    model: body.model || options.defaultModel || DEFAULT_IDEATOR_MODEL,
    rawText,
    rules: parsed.rules
      .filter((r) => r && typeof r.text === 'string' && r.text.trim().length >= 6)
      .slice(0, 8)
      .map((r) => ({
        kind: r.kind === 'avoid' ? 'avoid' : 'prefer',
        repo: typeof r.repo === 'string' ? r.repo.trim().slice(0, 80) : '',
        text: scrubSecrets(String(r.text).replace(/\s*[—–]\s*/g, ', ').replace(/\s+/g, ' ').trim()).slice(0, 180),
      })),
    usage: normalizeTokenUsage(body.usage),
  };
}

/**
 * Runs a compact headless `agy --print` pass (`gemini-4-hydrogen-low`) to
 * distill developer ratings, outcomes, and setup preferences into durable taste rules.
 * Fails closed cleanly without fabricating rules.
 */
export async function distillTasteMemory(context = {}, options = {}) {
  const ideatorConfig = options.ideatorConfig || {};
  const env = options.env || process.env;

  if (ideatorConfig.enabled === false) {
    return { ok: false, status: 'disabled', error: 'Ideation engine is disabled in config.', rules: [], usage: { inputTokens: 0, outputTokens: 0 } };
  }

  const hasSignals =
    (Array.isArray(context.ratings) && context.ratings.length > 0) ||
    (Array.isArray(context.history) && context.history.length > 0) ||
    (Array.isArray(context.validityFeedback) && context.validityFeedback.length > 0) ||
    Boolean(context.preferences?.impactFocus?.length) ||
    Boolean(context.preferences?.avoidWork?.length) ||
    Boolean(context.preferences?.customGuidance);
  if (!hasSignals) {
    return {
      ok: false,
      status: 'no_signals',
      error: 'Rate a few proposals or save setup preferences before refreshing taste memory.',
      rules: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const model = String(env.SPECULATIVE_DEV_IDEATOR_MODEL || ideatorConfig.model || DEFAULT_IDEATOR_MODEL).trim();
  const timeoutMs = Number(options.timeoutMs ?? ideatorConfig.timeoutMs) || DEFAULT_IDEATOR_TIMEOUT_MS;
  const thinkingLevel = options.thinkingLevel ?? 'low';
  const payload = buildTasteDistillRequest(context, {
    model,
    thinkingLevel,
    maxNewRules: options.maxNewRules ?? 6,
  });
  const estimatedInputTokens = estimateTokensFromText(
    buildAgyPromptText(payload.system_instruction, payload.input),
  );
  if (typeof options.onProgress === 'function') {
    try {
      options.onProgress({ phase: 'distilling', approxTokens: estimatedInputTokens });
    } catch {
      // ignore
    }
  }

  const runRes = await runAgyStructuredPrompt({
    label: 'Taste memory distillation',
    model,
    thinkingLevel,
    systemInstruction: payload.system_instruction,
    input: payload.input,
    schema: TASTE_DISTILL_SCHEMA,
    timeoutMs,
    ideatorConfig,
    env,
    options,
  });
  if (!runRes.ok) {
    return {
      ok: false,
      status: runRes.status,
      error: runRes.error,
      rules: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  try {
    const decoded = parseTasteDistillResponse(runRes.envelope, { defaultModel: runRes.modelSlug });
    const usage =
      decoded.usage.inputTokens > 0 || decoded.usage.outputTokens > 0
        ? decoded.usage
        : {
            inputTokens: runRes.estimatedInputTokens || estimatedInputTokens,
            outputTokens: estimateTokensFromText(decoded.rawText),
            estimated: true,
          };
    return {
      ok: true,
      status: 'ok',
      model: decoded.model,
      latencyMs: runRes.latencyMs,
      rules: decoded.rules,
      usage,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'cli_error',
      error: `Taste memory distillation parse failed: ${scrubSecrets(err?.message || String(err)).slice(0, 240)}`,
      rules: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
}

export const BACKLOG_EXTRACT_SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Short stable kebab-case identifier (e.g. wave3-throwing-opus, stage1-greybox) used by dependsOn links.',
          },
          title: {
            type: 'string',
            description: 'Concrete deliverable title for remaining unshipped work.',
          },
          summary: {
            type: 'string',
            description: 'Plain-English ~30-50 word impact and value statement explaining why this work matters.',
          },
          why: {
            type: 'string',
            description: 'Concrete 1-3 sentence explanation of why this backlog item matters and what gap it closes.',
          },
          whatItDoes: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 5,
            description: '2-4 crisp bullets describing what this feature or task does once built.',
          },
          checklist: {
            type: 'array',
            maxItems: 6,
            items: {
              type: 'object',
              properties: {
                phase: { type: 'string' },
                title: { type: 'string' },
                detail: { type: 'string' },
              },
              required: ['title'],
            },
            description: '2-6 concrete actionable steps or phases to complete this item.',
          },
          verification: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 3,
            description: '1-3 test commands or verification checks proving completion.',
          },
          technicalNotes: {
            type: 'string',
            description: "What's new / unshipped: concrete delta vs current code, target files/crates/modules, and verification gates.",
          },
          sourceDoc: {
            type: 'string',
            description: 'Exact relative planning doc path this item came from (e.g. docs/STATUS.md).',
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
          },
          dependsOn: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
            description: 'Keys of prerequisite items in this list that must be completed first; empty array if immediately unblocked.',
          },
          priority: {
            type: 'integer',
            enum: [1, 2, 3],
            description: '1 = highest/next up, 2 = normal, 3 = later wave.',
          },
          ideaSize: {
            type: 'string',
            enum: ['XS', 'S', 'M', 'L', 'XL'],
            description:
              'Rough scope rating: XS (<50 lines, 1 file tiny win), S (~50-150 lines quick win), M (~150-400 lines focused slice), L (~400-1k+ lines substantial feature), XL (multi-branch epic/architectural shift).',
          },
          status: {
            type: 'string',
            enum: ['todo', 'in_progress'],
            description: 'Use in_progress if an active branch or worktree already started it; otherwise todo.',
          },
        },
        required: ['key', 'title', 'summary', 'technicalNotes', 'dependsOn', 'priority', 'status'],
      },
    },
  },
  required: ['items'],
};

const BACKLOG_EXTRACT_SYSTEM_INSTRUCTION = `You are a Principal Technical Program Manager building a dependency-ordered work register for a software repository from its planning docs and git state.

Rules:
1. Prioritize explicit Planning & Status Documents, Repo Manifests, and Open Markdown Checklists FIRST for product and roadmap deliverables (priority 1 or 2). Extract ONLY remaining, unshipped, prototype, queued, or follow-up work grounded directly in the provided docs and git context. Never extract work already marked shipped or complete.
2. Treat AST Graph Structural Signals and Cross-Review Debt as secondary hardening items (priority 2 or 3, at most 1-2 items when planning docs exist). Never fill the register exclusively with generic "Add tests for ..." items or let AST hubs crowd out real roadmap/checklist deliverables.
3. Model real dependencies accurately with short kebab-case \`key\` IDs and \`dependsOn\` arrays (e.g. if Wave 5B is queued after Wave 3 / Showcase upgrades, or lookdev requires Stage 1 Greybox first, encode that exact dependency edge!).
4. Leave \`dependsOn: []\` for items that are immediately unblocked and ready to start now.
5. Write \`summary\` and \`why\` in plain English (~30-50 words) explaining the real user or engineering value without vague buzzwords; populate \`whatItDoes\` (2-4 concrete behavior bullets), \`checklist\` (2-6 concrete actionable steps/phases), and \`verification\` (1-3 test/check gates); in \`technicalNotes\`, clearly state what is net-new / unshipped vs existing code, plus target files and commands.
6. Respect the developer's Setup Preferences and Taste Memory rules; omit work types they explicitly avoid.
7. Keep deliverables concrete and bounded (no generic "improve codebase", no git commit/push chores).
8. Return strictly valid JSON matching the schema.`;

/**
 * Formats the prompt & schema descriptor for headless `agy --print` to synthesize
 * a dependency-ordered backlog register from a repository's roadmap/status docs and git context.
 */
export function buildBacklogExtractRequest(context = {}, options = {}) {
  const model = options.model || DEFAULT_IDEATOR_MODEL;
  const thinkingLevel = options.thinkingLevel ?? 'low';
  const maxItems = Math.max(2, Math.min(12, Number(options.maxItems ?? 10)));
  const repo = context.repoContext || {};
  const docs = context.roadmapDocs || {};
  const sections = [];

  sections.push(
    [
      `## Repository: ${repo.repoName || docs.repoName || 'unknown'}`,
      `- Current branch: ${repo.currentBranch || 'unknown'} (default: ${repo.defaultBranch || 'main'}, tests: ${repo.testHint || 'none detected'})`,
      Array.isArray(repo.recentCommits) && repo.recentCommits.length > 0
        ? `- Recent commits:\n${repo.recentCommits.slice(0, 8).map((c) => `  - ${scrubSecrets(c)}`).join('\n')}`
        : '',
      Array.isArray(repo.activeBranches) && repo.activeBranches.length > 0
        ? `- Active branches: ${repo.activeBranches.slice(0, 6).map((b) => `${b.name} (${scrubSecrets(b.subject || '')})`).join('; ')}`
        : '',
      Array.isArray(repo.worktrees) && repo.worktrees.filter((w) => !w.isPrimary).length > 0
        ? `- Active worktrees: ${repo.worktrees.filter((w) => !w.isPrimary).map((w) => `${w.name} [${w.branch || 'detached'}]`).join(', ')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );

  if (Array.isArray(context.existingItems) && context.existingItems.length > 0) {
    const existingLines = context.existingItems.slice(0, 18).map(
      (i) => `- [${i.status}${i.pinned ? ', pinned' : ''}] ${i.key}: ${scrubSecrets(i.title)}`,
    );
    sections.push(
      `## Existing Register Items (keep matching keys stable; do NOT duplicate pinned or already-done work)\n${existingLines.join('\n')}`,
    );
  }

  const prefLines = [];
  const prefs = context.preferences || {};
  if (Array.isArray(prefs.impactFocus) && prefs.impactFocus.length > 0) {
    prefLines.push(`- Impact focus: ${prefs.impactFocus.join(', ')}`);
  }
  if (Array.isArray(prefs.avoidWork) && prefs.avoidWork.length > 0) {
    prefLines.push(`- Avoid proposing: ${prefs.avoidWork.join(', ')}`);
  }
  if (prefs.customGuidance) {
    prefLines.push(`- Guidance: "${scrubSecrets(prefs.customGuidance).slice(0, 200)}"`);
  }
  if (Array.isArray(context.tasteRules) && context.tasteRules.length > 0) {
    for (const r of context.tasteRules.slice(0, 6)) {
      prefLines.push(`- [${r.kind === 'avoid' ? 'Avoid' : 'Prefer'}] ${scrubSecrets(r.text)}`);
    }
  }
  if (prefLines.length > 0) {
    sections.push(`## Developer Preferences & Taste Memory\n${prefLines.join('\n')}`);
  }

  if (Array.isArray(docs.manifestItems) && docs.manifestItems.length > 0) {
    const manifestLines = docs.manifestItems.slice(0, 16).map(
      (m) => `- ${m.key || m.title} [${m.status}, P${m.priority}] deps=[${(m.dependsOn || []).join(',')}]: ${scrubSecrets(m.title)} ${m.summary ? `(${scrubSecrets(m.summary)})` : ''}`,
    );
    sections.push(`## Repo Manifest (.speculative/backlog.json)\n${manifestLines.join('\n')}`);
  }

  if (Array.isArray(docs.files) && docs.files.length > 0) {
    const docBlocks = docs.files.map(
      (f) => `### File: ${f.relPath}\n${scrubSecrets(f.excerpt)}`,
    );
    sections.push(`## Planning & Status Documents\n${docBlocks.join('\n\n')}`);
  }

  if (Array.isArray(docs.openChecklists) && docs.openChecklists.length > 0) {
    const chkLines = docs.openChecklists
      .slice(0, 14)
      .map((c) => `- [ ] (${c.relPath}#L${c.line}) ${scrubSecrets(c.text)}`);
    sections.push(`## Open Markdown Checklists\n${chkLines.join('\n')}`);
  }

  if (context.projectLaws?.digest) {
    sections.push(
      `## Project Laws & Rater Constraints (${(context.projectLaws.files || []).join(', ')})\nFollow these non-negotiables and surface high-impact compliance gaps if any are open:\n${scrubSecrets(context.projectLaws.digest)}`,
    );
  }

  if (Array.isArray(context.reviewDebt?.items) && context.reviewDebt.items.length > 0) {
    const debtLines = context.reviewDebt.items
      .slice(0, 8)
      .map((d) => `- [${d.section} · ${d.reviewId}] ${scrubSecrets(d.text)}`);
    sections.push(`## Unresolved Cross-Review Debt (Non-Blocking Notes & Unverified Gaps)\n${debtLines.join('\n')}`);
  }

  if (context.astInsights?.available) {
    const astLines = [];
    for (const h of (context.astInsights.untestedHighFanInHubs || []).slice(0, 5)) {
      astLines.push(
        `- Untested high fan-in hub: ${h.name} at ${h.filePath}#L${h.startLine} (fanIn=${h.fanIn}, complexity=${h.complexity}, riskScore=${h.riskScore})`,
      );
    }
    for (const d of (context.astInsights.driftFindings || []).slice(0, 4)) {
      astLines.push(
        `- Intent drift [${d.kind}]: ${d.feature}: ${scrubSecrets(d.behavior)} (${scrubSecrets(d.detail)})`,
      );
    }
    for (const dead of (context.astInsights.deadExports || []).slice(0, 3)) {
      astLines.push(`- Unused export: ${dead.name} at ${dead.filePath}#L${dead.startLine}`);
    }
    if (astLines.length > 0) {
      sections.push(
        `## AST Graph Structural & Intent Signals (read-only, secondary hardening: cap at 1-2 P2/P3 items so planning docs & checklists stay primary)\n${astLines.join('\n')}`,
      );
    }
  }

  if (Array.isArray(context.crossRepoContext?.repos) && context.crossRepoContext.repos.length >= 2) {
    const curName = String(repo.repoName || docs.repoName || '').toLowerCase();
    const siblingLines = context.crossRepoContext.repos
      .filter((xr) => xr.repoName.toLowerCase() !== curName)
      .slice(0, 5)
      .map((xr) => {
        const shipped = (xr.recentShipped || []).slice(0, 3).map((s) => scrubSecrets(s)).join(' | ');
        const done = (xr.doneBacklog || []).slice(0, 2).map((s) => scrubSecrets(s)).join('; ');
        return `- Sibling repo ${xr.repoName}: ${[shipped ? `shipped: ${shipped}` : '', done ? `done: ${done}` : ''].filter(Boolean).join(' ; ')}`;
      })
      .filter((l) => l.includes('shipped:') || l.includes('done:'));
    if (siblingLines.length > 0) {
      sections.push(
        `## Recent Sibling Repo Milestones (propose a cross-repo follow-up ONLY if this repo has a relevant doc, content plan, or integration target)\n${siblingLines.join('\n')}`,
      );
    }
  }

  sections.push(
    `## Task\nExtract up to ${maxItems} concrete remaining work items with explicit \`dependsOn\` dependency keys so the unblocked next steps stand out clearly.`,
  );

  return {
    runtime: DEFAULT_IDEATOR_RUNTIME,
    model,
    modelSlug: resolveAgyModelSlug(model, thinkingLevel),
    system_instruction: BACKLOG_EXTRACT_SYSTEM_INSTRUCTION,
    input: sections.join('\n\n'),
    generation_config: {
      thinking_level: thinkingLevel,
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: BACKLOG_EXTRACT_SCHEMA,
    },
  };
}

export function parseBacklogExtractResponse(body, options = {}) {
  const { parsed, rawText } = extractStructuredPayload(body, 'Backlog extraction');
  const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
  const items = [];
  const seenKeys = new Set();
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const title = scrubSecrets(String(item.title || '').replace(/\s*[—–]\s*/g, ', '))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140);
    if (title.length < 4) continue;
    if (isNonBuildableGitAction(title)) continue;
    const key =
      String(item.key || title)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || `item-${items.length + 1}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const deps = Array.isArray(item.dependsOn)
      ? Array.from(
          new Set(
            item.dependsOn
              .filter((d) => typeof d === 'string' && d.trim())
              .map((d) => d.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 48))
              .filter((d) => d && d !== key),
          ),
        ).slice(0, 6)
      : [];
    const summaryText = scrubSecrets(String(item.summary || item.why || '').replace(/\s*[—–]\s*/g, ', '))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 360);
    const techText = scrubSecrets(String(item.technicalNotes || '').replace(/\s*[—–]\s*/g, ', '))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600);
    const cleanedFiles = Array.isArray(item.files)
      ? item.files
          .filter(
            (f) =>
              typeof f === 'string' &&
              f.trim() &&
              !f.startsWith('/') &&
              !f.includes('..') &&
              !isEphemeralRepoFile(f),
          )
          .map((f) => f.trim().slice(0, 160))
          .slice(0, 6)
      : [];
    const itemTaskSpec = normalizeTaskSpec(
      {
        why: item.why || summaryText,
        whatItDoes: item.whatItDoes,
        checklist: item.checklist,
        nonGoals: item.nonGoals,
        verification: item.verification,
      },
      {
        title,
        summary: summaryText,
        technicalNotes: techText,
        files: cleanedFiles,
      },
      { synthesize: Boolean(item.why || item.whatItDoes?.length || item.checklist?.length) },
    );
    items.push({
      key,
      title,
      summary: summaryText,
      technicalNotes: techText,
      sourceDoc: String(item.sourceDoc || '').trim().slice(0, 120),
      files: cleanedFiles,
      dependsOn: deps,
      priority: [1, 2, 3].includes(Number(item.priority)) ? Number(item.priority) : 2,
      ...(normalizeIdeaSize(item.ideaSize || item.size)
        ? { ideaSize: normalizeIdeaSize(item.ideaSize || item.size) }
        : {}),
      ...(itemTaskSpec ? { taskSpec: itemTaskSpec } : {}),
      status: item.status === 'in_progress' ? 'in_progress' : 'todo',
    });
  }
  const validDepKeys = new Set(seenKeys);
  for (const k of Array.isArray(options.knownKeys) ? options.knownKeys : []) {
    if (typeof k === 'string' && k.trim()) validDepKeys.add(k.trim().toLowerCase());
  }
  for (const it of items) {
    it.dependsOn = it.dependsOn.filter((d) => validDepKeys.has(d));
  }
  const usage = normalizeTokenUsage(body.usage);
  return {
    items,
    rawText,
    model: body?.model || options.defaultModel || DEFAULT_IDEATOR_MODEL,
    usage,
  };
}

/**
 * Extracts a structured dependency-ordered backlog from a repository's roadmap/status
 * docs and git context via headless `agy --print` (`gemini-4-hydrogen-low`).
 * If `.speculative/backlog.json` is the ONLY planning artifact and no LLM docs exist,
 * returns manifest items deterministically with zero tokens spent!
 */
export async function extractRepoBacklog(context = {}, options = {}) {
  const docs = context.roadmapDocs || {};
  const hasDocFiles = Array.isArray(docs.files) && docs.files.length > 0;
  const hasManifest = Array.isArray(docs.manifestItems) && docs.manifestItems.length > 0;
  const hasOpenChecklists = Array.isArray(docs.openChecklists) && docs.openChecklists.length > 0;
  const hasReviewDebt = Array.isArray(context.reviewDebt?.items) && context.reviewDebt.items.length > 0;
  const hasAstSignals = Boolean(
    context.astInsights?.available &&
      ((context.astInsights.untestedHighFanInHubs || []).length > 0 ||
        (context.astInsights.driftFindings || []).length > 0),
  );
  const hasLlmSources = hasDocFiles || hasOpenChecklists || hasReviewDebt || hasAstSignals;

  if (!hasLlmSources && !hasManifest) {
    return {
      ok: false,
      status: 'no_docs',
      error: 'No planning docs, open checklists, review debt, AST signals, or .speculative/backlog.json found in this repository.',
      items: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  // Fast deterministic path when repo provides an explicit .speculative/backlog.json and no other LLM sources
  if (!hasLlmSources && hasManifest) {
    return {
      ok: true,
      status: 'ok',
      model: 'manifest',
      latencyMs: 0,
      items: docs.manifestItems,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const manifestFallback = (warning) => ({
    ok: true,
    status: 'ok',
    model: 'manifest_fallback',
    warning,
    latencyMs: 0,
    items: docs.manifestItems,
    usage: { inputTokens: 0, outputTokens: 0 },
  });

  const ideatorConfig = options.ideatorConfig || {};
  const env = options.env || process.env;

  if (ideatorConfig.enabled === false) {
    if (hasManifest) return manifestFallback('Ideation engine is disabled; loaded items from .speculative/backlog.json.');
    return {
      ok: false,
      status: 'disabled',
      error: 'Ideation engine is disabled in config.',
      items: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const model = String(env.SPECULATIVE_DEV_IDEATOR_MODEL || ideatorConfig.model || DEFAULT_IDEATOR_MODEL).trim();
  const timeoutMs = Number(options.timeoutMs ?? ideatorConfig.timeoutMs) || DEFAULT_IDEATOR_TIMEOUT_MS;
  const thinkingLevel = options.thinkingLevel ?? 'low';
  const payload = buildBacklogExtractRequest(context, {
    model,
    thinkingLevel,
    maxItems: options.maxItems ?? 10,
  });
  const estimatedInputTokens = estimateTokensFromText(
    buildAgyPromptText(payload.system_instruction, payload.input),
  );
  if (typeof options.onProgress === 'function') {
    try {
      options.onProgress({ phase: 'syncing_backlog', approxTokens: estimatedInputTokens });
    } catch {
      // ignore
    }
  }

  const runRes = await runAgyStructuredPrompt({
    label: 'Backlog extraction',
    model,
    thinkingLevel,
    systemInstruction: payload.system_instruction,
    input: payload.input,
    schema: BACKLOG_EXTRACT_SCHEMA,
    timeoutMs,
    ideatorConfig,
    env,
    options,
  });
  if (!runRes.ok) {
    if (hasManifest) {
      const warn =
        runRes.status === 'unconfigured'
          ? 'Antigravity CLI (agy) not found; loaded items from .speculative/backlog.json.'
          : `${runRes.error}; loaded items from .speculative/backlog.json.`;
      return manifestFallback(warn);
    }
    return {
      ok: false,
      status: runRes.status,
      error: runRes.error,
      items: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  try {
    const knownKeys = [
      ...(Array.isArray(context.existingItems) ? context.existingItems.map((i) => i.key) : []),
      ...(hasManifest ? docs.manifestItems.map((i) => i.key) : []),
    ].filter(Boolean);
    const decoded = parseBacklogExtractResponse(runRes.envelope, {
      knownKeys,
      defaultModel: runRes.modelSlug,
    });
    // Explicit .speculative/backlog.json manifest fields (dependsOn, status, priority) win for matching keys
    const manifestByKey = new Map();
    if (hasManifest) {
      for (const m of docs.manifestItems) {
        const mk = String(m.key || m.title).toLowerCase();
        manifestByKey.set(mk, m);
      }
    }
    const astHubFiles = new Set([
      ...(context.astInsights?.untestedHighFanInHubs || []).map((h) => h.filePath),
      ...(context.astInsights?.deadExports || []).map((d) => d.filePath),
      ...(context.astInsights?.driftFindings || []).flatMap((d) => d.files || []),
    ]);
    const mergedItems = decoded.items.map((it) => {
      const m = manifestByKey.get(it.key.toLowerCase());
      if (m) {
        return {
          ...it,
          dependsOn: Array.isArray(m.dependsOn) ? m.dependsOn : it.dependsOn,
          status: m.status || it.status,
          priority: m.priority ?? it.priority,
          sourceDoc: m.sourceDoc || it.sourceDoc,
          source: 'doc',
        };
      }
      const noDoc = !it.sourceDoc || /^ast[-_ ]?graph$/i.test(it.sourceDoc);
      const matchesAstFile =
        Array.isArray(it.files) && it.files.some((f) => astHubFiles.has(f));
      const mentionsAstMetric = /\b(?:fanIn|riskScore|untested high fan-in|intent drift)\b/i.test(
        it.technicalNotes || '',
      );
      if (noDoc && hasAstSignals && (matchesAstFile || mentionsAstMetric)) {
        return {
          ...it,
          source: 'ast',
          sourceDoc: it.sourceDoc || 'ast-graph',
        };
      }
      if (noDoc && hasReviewDebt && !hasDocFiles) {
        return {
          ...it,
          source: 'review',
          sourceDoc: it.sourceDoc || 'cross-review',
        };
      }
      return { ...it, source: 'doc' };
    });
    if (hasManifest) {
      const seenK = new Set(mergedItems.map((i) => i.key.toLowerCase()));
      for (const m of docs.manifestItems) {
        const mk = String(m.key || m.title).toLowerCase();
        if (!seenK.has(mk)) {
          seenK.add(mk);
          mergedItems.push(m);
        }
      }
    }
    const usage =
      decoded.usage.inputTokens > 0 || decoded.usage.outputTokens > 0
        ? decoded.usage
        : {
            inputTokens: runRes.estimatedInputTokens || estimatedInputTokens,
            outputTokens: estimateTokensFromText(decoded.rawText),
            estimated: true,
          };
    return {
      ok: true,
      status: 'ok',
      model: decoded.model,
      latencyMs: runRes.latencyMs,
      items: mergedItems,
      usage,
    };
  } catch (err) {
    const errMsg = `Backlog extraction parse failed: ${scrubSecrets(err?.message || String(err)).slice(0, 240)}`;
    if (hasManifest) return manifestFallback(`${errMsg}; loaded items from .speculative/backlog.json.`);
    return {
      ok: false,
      status: 'cli_error',
      error: errMsg,
      items: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
}

export const VALIDITY_CHECK_SCHEMA = {
  type: 'object',
  properties: {
    invalidItems: {
      type: 'array',
      maxItems: 40,
      items: {
        type: 'object',
        properties: {
          itemId: {
            type: 'string',
            description:
              'Exact itemId from the Backlog & Inbox Items to Audit list (e.g. spec_a1b2c3d4 or blk_a1b2c3d4).',
          },
          kind: {
            type: 'string',
            enum: ['proposal', 'backlog'],
            description: 'Exact kind matching the audited item: "proposal" or "backlog".',
          },
          category: {
            type: 'string',
            enum: [
              'already_implemented',
              'superseded',
              'branch_gone',
              'obsolete_direction',
              'duplicate',
              'non_buildable',
            ],
            description: 'Primary reason the idea is no longer valid.',
          },
          reason: {
            type: 'string',
            description:
              '1-2 concise plain-English sentences explaining specifically why this idea is no longer valid given recent development.',
          },
          evidence: {
            type: 'string',
            description:
              'Concrete grounding evidence from recent commits, changed files, live branches, or sessions above.',
          },
          supersededBy: {
            type: 'string',
            description:
              'Optional commit subject, branch, or stronger active item that replaced this idea, or empty string.',
          },
        },
        required: ['itemId', 'kind', 'category', 'reason'],
      },
    },
  },
  required: ['invalidItems'],
};

/**
 * Formats a compact, secret-scrubbed validity audit prompt comparing recent repository
 * commits/branches/WIP and coding session outcomes against ALL provided Inbox proposals
 * and watched-repo backlog items.
 */
export function buildValidityCheckPrompt(context = {}, _options = {}) {
  const repos = Array.isArray(context.repos) ? context.repos : [];
  const sessions = Array.isArray(context.sessions) ? context.sessions : [];
  const proposals = Array.isArray(context.proposals) ? context.proposals : [];
  const backlogItems = Array.isArray(context.backlogItems) ? context.backlogItems : [];

  const sections = [];

  if (repos.length > 0) {
    const repoBlocks = repos.map((r) => {
      const lines = [`### Repo: ${scrubSecrets(r.repoName || 'unknown')}`];
      if (r.currentBranch) {
        lines.push(`- Current branch: ${scrubSecrets(r.currentBranch)}`);
      }
      if (Array.isArray(r.liveBranches) && r.liveBranches.length > 0) {
        lines.push(`- Live branches: ${r.liveBranches.slice(0, 15).map((b) => scrubSecrets(b)).join(', ')}`);
      }
      if (Array.isArray(r.dirtyFiles) && r.dirtyFiles.length > 0) {
        lines.push(`- Uncommitted WIP files: ${r.dirtyFiles.slice(0, 20).map((f) => scrubSecrets(f)).join(', ')}`);
      }
      if (Array.isArray(r.recentCommits) && r.recentCommits.length > 0) {
        lines.push('- Recent commits (newest first):');
        for (const c of r.recentCommits.slice(0, 10)) {
          if (typeof c === 'string') {
            lines.push(`  * ${scrubSecrets(c).slice(0, 220)}`);
          } else if (c && typeof c === 'object') {
            const sha = c.sha ? `${String(c.sha).slice(0, 8)} ` : '';
            const subj = scrubSecrets(c.subject || '').slice(0, 140);
            const files =
              Array.isArray(c.files) && c.files.length > 0
                ? ` [files: ${c.files.slice(0, 8).map((f) => scrubSecrets(f)).join(', ')}]`
                : '';
            lines.push(`  * ${sha}${subj}${files}`);
          }
        }
      }
      return lines.join('\n');
    });
    sections.push(`## Recent Repository Development Activity\n${repoBlocks.join('\n\n')}`);
  }

  if (sessions.length > 0) {
    const sessionLines = sessions.slice(0, 12).map((s) => {
      const sid = String(s.shortId || s.conversationId || '').slice(0, 8) || 'session';
      const repoTag = s.repoName ? ` repo=${scrubSecrets(s.repoName)}` : '';
      const when = s.latestAt ? ` active=${s.latestAt}` : '';
      const goals =
        Array.isArray(s.userGoals) && s.userGoals.length > 0
          ? scrubSecrets(s.userGoals.join(' / ')).slice(0, 220)
          : s.lastUserInput
            ? scrubSecrets(s.lastUserInput).slice(0, 220)
            : '';
      const outcome = s.assistantSummary ? `\n  Outcome: ${scrubSecrets(s.assistantSummary).slice(0, 220)}` : '';
      const files =
        Array.isArray(s.files) && s.files.length > 0
          ? ` | files: ${s.files.slice(0, 6).map((f) => scrubSecrets(f)).join(', ')}`
          : '';
      return `- [${sid}]${repoTag}${when}${files}${goals ? `\n  Goals: ${goals}` : ''}${outcome}`;
    });
    sections.push(`## Recent Coding Session Outcomes\n${sessionLines.join('\n')}`);
  }

  const auditLines = [];
  for (const p of proposals) {
    if (!p || !p.id) continue;
    const br = p.branchContext ? ` branch=${scrubSecrets(p.branchContext)}` : '';
    const files =
      Array.isArray(p.files) && p.files.length > 0
        ? ` files=[${p.files.slice(0, 6).map((f) => scrubSecrets(f)).join(', ')}]`
        : '';
    const summary = scrubSecrets(p.impactSummary || p.rationale || '').slice(0, 180);
    const notes = scrubSecrets(p.technicalNotes || p.implementationSketch || '').slice(0, 200);
    auditLines.push(
      `- [${p.id}] kind=proposal repo=${scrubSecrets(p.repoName || 'unknown')}${br}${files}: ${scrubSecrets(p.title)}${summary ? `\n  Summary: ${summary}` : ''}${notes ? `\n  Notes: ${notes}` : ''}`,
    );
  }
  for (const b of backlogItems) {
    if (!b || !b.id) continue;
    const files =
      Array.isArray(b.files) && b.files.length > 0
        ? ` files=[${b.files.slice(0, 6).map((f) => scrubSecrets(f)).join(', ')}]`
        : '';
    const summary = scrubSecrets(b.summary || '').slice(0, 180);
    const notes = scrubSecrets(b.technicalNotes || '').slice(0, 200);
    auditLines.push(
      `- [${b.id}] kind=backlog status=${b.status || 'todo'} repo=${scrubSecrets(b.repoName || 'unknown')}${files}: ${scrubSecrets(b.title)}${summary ? `\n  Summary: ${summary}` : ''}${notes ? `\n  Notes: ${notes}` : ''}`,
    );
  }
  sections.push(`## Backlog & Inbox Items to Audit\n${auditLines.join('\n')}`);

  sections.push(
    [
      '## Task (High-Precision Backlog Validity Audit)',
      'Audit every item in `Backlog & Inbox Items to Audit` against `Recent Repository Development Activity`, `Recent Coding Session Outcomes`, and peer items.',
      'Flag an item in `invalidItems` ONLY when there is concrete evidence that it is NO LONGER VALID:',
      '- `already_implemented`: Recent commits, dirty WIP files, or session outcomes show this feature/fix was already built or shipped.',
      '- `superseded`: A newer architectural decision, commit, or broader active item clearly replaced this idea.',
      '- `branch_gone`: The item targets a feature branch that was merged or deleted.',
      '- `obsolete_direction`: Development pivoted to a different approach so this idea no longer fits the codebase.',
      '- `duplicate`: Strictly duplicates another active item in the list (keep the clearer/broader item and flag only the redundant duplicate).',
      '- `non_buildable`: Not an actual code/product change (e.g., UI deep link, git push/commit command, or manual click instruction).',
      '',
      'Strict precision rules:',
      '- Do NOT flag valid unimplemented ideas simply because they have not been built yet or look ambitious.',
      '- Every `itemId` and `kind` MUST match an entry in `Backlog & Inbox Items to Audit` verbatim.',
      '- Cite specific grounding `evidence` (commit subject, file path, branch, or session outcome) for every flagged item.',
      '- Return `{"invalidItems": []}` if all items still appear valid.',
    ].join('\n'),
  );

  return sections.join('\n\n');
}

/**
 * Builds the prompt & schema descriptor for a fast, low-thinking backlog validity
 * audit via headless `agy --print` (`gemini-4-hydrogen-low`).
 */
export function buildValidityCheckRequest(context = {}, options = {}) {
  const model = options.model || DEFAULT_IDEATOR_MODEL;
  const thinkingLevel = String(options.thinkingLevel || 'low').trim().toLowerCase();
  const input = buildValidityCheckPrompt(context, options);
  return {
    runtime: DEFAULT_IDEATOR_RUNTIME,
    model,
    modelSlug: resolveAgyModelSlug(model, thinkingLevel),
    system_instruction:
      'You are a rigorous engineering backlog auditor. Compare pending speculative proposals and project backlog items against live repository commits, WIP files, branches, and recent coding sessions. Flag ONLY items that are clearly already implemented, superseded, targeting deleted branches, made obsolete by a direction change, duplicate, or non-buildable. Return strictly valid JSON matching the schema.',
    input,
    ...(thinkingLevel ? { generation_config: { thinking_level: thinkingLevel } } : {}),
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: VALIDITY_CHECK_SCHEMA,
    },
  };
}

/**
 * Extracts and validates the JSON payload + uncached token usage from a validity-check
 * `agy --print` envelope (or legacy `{ steps, outputs, output_text }` shape).
 */
export function parseValidityCheckResponse(body, options = {}) {
  const { parsed, rawText } = extractStructuredPayload(body, 'Validity Check');
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.invalidItems)) {
    throw new Error('Malformed Validity Check response: missing invalidItems array');
  }

  return {
    model: body.model || options.defaultModel || DEFAULT_IDEATOR_MODEL,
    invalidItems: parsed.invalidItems,
    rawText,
    usage: normalizeTokenUsage(body.usage),
  };
}

/**
 * Grounds raw validity-check findings strictly against eligible `proposed` Inbox proposals
 * and `todo`/`in_progress` watched-repo backlog items, enforcing 24h restore grace,
 * secret scrubbing, length caps, and deduplication.
 */
export function groundValidityCheckResults(
  parsed,
  eligibleProposals = [],
  eligibleBacklogItems = [],
  options = {},
) {
  const rawList = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.invalidItems)
      ? parsed.invalidItems
      : [];
  if (rawList.length === 0) return [];

  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const isWithinGrace = (obj) => {
    if (!obj || !obj.restoredAt) return false;
    const restoredMs = Date.parse(obj.restoredAt);
    return Number.isFinite(restoredMs) && nowMs - restoredMs < RESTORE_GRACE_MS;
  };

  const proposalById = new Map();
  for (const p of eligibleProposals || []) {
    if (!p || !p.id || p.status !== 'proposed') continue;
    if (isWithinGrace(p)) continue;
    proposalById.set(String(p.id).trim(), p);
  }

  const backlogById = new Map();
  for (const b of eligibleBacklogItems || []) {
    if (!b || !b.id) continue;
    if (b.status !== 'todo' && b.status !== 'in_progress') continue;
    if (isWithinGrace(b)) continue;
    backlogById.set(String(b.id).trim(), b);
  }

  if (proposalById.size === 0 && backlogById.size === 0) return [];

  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const itemId = String(raw.itemId || '').trim();
    if (!itemId) continue;

    let kind = raw.kind === 'backlog' ? 'backlog' : raw.kind === 'proposal' ? 'proposal' : '';
    let matched = null;
    if (kind === 'proposal') {
      matched = proposalById.get(itemId) || null;
    } else if (kind === 'backlog') {
      matched = backlogById.get(itemId) || null;
    } else {
      if (proposalById.has(itemId) && !backlogById.has(itemId)) {
        kind = 'proposal';
        matched = proposalById.get(itemId);
      } else if (backlogById.has(itemId) && !proposalById.has(itemId)) {
        kind = 'backlog';
        matched = backlogById.get(itemId);
      }
    }
    if (!matched || !kind) continue;

    const dedupeKey = `${kind}:${itemId}`;
    if (seen.has(dedupeKey)) continue;

    const category = VALID_INVALIDITY_CATEGORIES.has(raw.category)
      ? raw.category
      : 'obsolete_direction';
    const reason = truncateAtWord(
      scrubSecrets(String(raw.reason || '').replace(/\s*[—–]\s*/g, ', ')),
      260,
    );
    if (reason.length < 10) continue;

    const evidence = truncateAtWord(
      scrubSecrets(String(raw.evidence || '').replace(/\s*[—–]\s*/g, ', ')),
      220,
    );
    const supersededBy = truncateAtWord(
      scrubSecrets(String(raw.supersededBy || '').replace(/\s*[—–]\s*/g, ', ')),
      120,
    );

    seen.add(dedupeKey);
    out.push({
      itemId,
      kind,
      category,
      reason,
      evidence,
      supersededBy,
      repoPath: String(matched.repoPath || ''),
    });
  }
  return out;
}

/**
 * Runs a lightweight live headless `agy --print` validity audit
 * (`gemini-4-hydrogen-low`) over eligible Inbox proposals and watched-repo
 * backlog items. Fails closed cleanly without fabricating results.
 */
export async function evaluateBacklogValidity(context = {}, options = {}) {
  const ideatorConfig = options.ideatorConfig || {};
  const env = options.env || process.env;

  if (ideatorConfig.enabled === false) {
    return {
      ok: true,
      status: 'disabled',
      invalidItems: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const proposals = Array.isArray(context.proposals) ? context.proposals : [];
  const backlogItems = Array.isArray(context.backlogItems) ? context.backlogItems : [];
  if (proposals.length === 0 && backlogItems.length === 0) {
    return {
      ok: true,
      status: 'empty_context',
      invalidItems: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const model = String(
    env.SPECULATIVE_DEV_IDEATOR_MODEL || ideatorConfig.model || DEFAULT_IDEATOR_MODEL,
  ).trim();
  const timeoutMs = Number(options.timeoutMs ?? ideatorConfig.timeoutMs) || DEFAULT_IDEATOR_TIMEOUT_MS;
  const thinkingLevel = options.thinkingLevel ?? 'low';

  const payload = buildValidityCheckRequest(context, {
    model,
    thinkingLevel,
  });
  const estimatedInputTokens = estimateTokensFromText(
    buildAgyPromptText(payload.system_instruction, payload.input),
  );
  if (typeof options.onProgress === 'function') {
    try {
      options.onProgress({ phase: 'validity_check', approxTokens: estimatedInputTokens });
    } catch {
      // ignore callback error
    }
  }

  const runRes = await runAgyStructuredPrompt({
    label: 'Backlog validity check',
    model,
    thinkingLevel,
    systemInstruction: payload.system_instruction,
    input: payload.input,
    schema: VALIDITY_CHECK_SCHEMA,
    timeoutMs,
    ideatorConfig,
    env,
    options,
  });
  if (!runRes.ok) {
    return {
      ok: false,
      status: runRes.status,
      error: runRes.error,
      invalidItems: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  try {
    const decoded = parseValidityCheckResponse(runRes.envelope, { defaultModel: runRes.modelSlug });
    const invalidItems = groundValidityCheckResults(decoded, proposals, backlogItems, {
      now: options.now,
    });
    const usage =
      decoded.usage.inputTokens > 0 || decoded.usage.outputTokens > 0
        ? decoded.usage
        : {
            inputTokens: runRes.estimatedInputTokens || estimatedInputTokens,
            outputTokens: estimateTokensFromText(decoded.rawText),
            estimated: true,
          };
    return {
      ok: true,
      status: 'ok',
      model: decoded.model,
      latencyMs: runRes.latencyMs,
      invalidItems,
      usage,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'cli_error',
      error: `Backlog validity check parse failed: ${scrubSecrets(err?.message || String(err)).slice(0, 240)}`,
      invalidItems: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
}

export const REFINE_PROPOSAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    title: {
      type: 'string',
      description: 'Concise updated proposal title (6-12 words) reflecting the user modification.',
    },
    impactSummary: {
      type: 'string',
      description:
        'Plain-English 25-70 word impact summary explaining what the modified idea does and why it matters.',
    },
    why: {
      type: 'string',
      description: 'Updated 2-3 sentence explanation of why this feature/task matters.',
    },
    whatItDoes: {
      type: 'array',
      maxItems: 6,
      items: { type: 'string' },
      description: 'Updated 2-5 user-facing capability bullets describing what the refined task does.',
    },
    checklist: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          phase: { type: 'string' },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
        required: ['title'],
      },
      description: 'Updated detailed implementation checklist/phases reflecting the user modification.',
    },
    nonGoals: {
      type: 'array',
      maxItems: 4,
      items: { type: 'string' },
      description: 'Optional updated guardrails or out-of-scope rules.',
    },
    verification: {
      type: 'array',
      maxItems: 4,
      items: { type: 'string' },
      description: 'Updated verification & test checks.',
    },
    technicalNotes: {
      type: 'string',
      description:
        'Concrete technical notes describing the updated net-new implementation plan, files, and tradeoffs.',
    },
    challengeNote: {
      type: 'string',
      description:
        'Optional concise 1-sentence engineering tradeoff or risk for the modified approach (empty string if none).',
    },
    ideaSize: {
      type: 'string',
      enum: ['XS', 'S', 'M', 'L', 'XL'],
      description: 'Updated rough implementation size tier after applying the modification.',
    },
    files: {
      type: 'array',
      maxItems: 8,
      items: { type: 'string' },
      description: 'Repo-relative file paths expected to be touched by the modified proposal.',
    },
    testHint: {
      type: 'string',
      description: 'Optional targeted test file or test command hint for the updated scope (empty string if unchanged).',
    },
    changeSummary: {
      type: 'string',
      description: 'One concise plain-English sentence summarizing how the proposal was updated.',
    },
  },
  required: ['title', 'impactSummary', 'technicalNotes', 'ideaSize', 'files', 'changeSummary'],
};

export function buildRefineProposalPrompt(proposal = {}, instructions = '') {
  const cleanInstructions = scrubSecrets(String(instructions || '').trim()).slice(0, 2000);
  const existingFiles = Array.isArray(proposal.files)
    ? proposal.files.map((f) => scrubSecrets(String(f || ''))).filter(Boolean).slice(0, 8)
    : [];
  const sections = [
    '## Original Speculative Proposal',
    `- Title: ${scrubSecrets(String(proposal.title || '')).slice(0, 160)}`,
    `- Repository: ${scrubSecrets(String(proposal.repoName || 'unknown'))}`,
    proposal.branchContext ? `- Branch context: ${scrubSecrets(String(proposal.branchContext))}` : '',
    `- Current size: ${normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal)}`,
    proposal.impactSummary || proposal.rationale
      ? `- Impact summary: ${scrubSecrets(String(proposal.impactSummary || proposal.rationale)).slice(0, 600)}`
      : '',
    proposal.challengeNote
      ? `- Challenge note: ${scrubSecrets(String(proposal.challengeNote)).slice(0, 300)}`
      : '',
    proposal.technicalNotes || proposal.implementationSketch
      ? `- Technical notes: ${scrubSecrets(String(proposal.technicalNotes || proposal.implementationSketch)).slice(0, 1200)}`
      : '',
    existingFiles.length > 0 ? `- Referenced files: ${existingFiles.join(', ')}` : '',
    proposal.testHint ? `- Test hint: ${scrubSecrets(String(proposal.testHint)).slice(0, 240)}` : '',
    proposal.userInstructions
      ? `- Previous user instructions: ${scrubSecrets(String(proposal.userInstructions)).slice(0, 800)}`
      : '',
    '',
    '## Requested User Modification (HIGHEST PRIORITY)',
    cleanInstructions,
    '',
    '## Task (1-Shot Spec Refinement)',
    'Rewrite this proposal so it cleanly incorporates the requested user modification while staying grounded in the repository.',
    '- Follow the user modification strictly wherever it narrows, expands, or redirects the original proposal.',
    '- Recalculate `ideaSize` (`XS` <=150 lines, `S` <=300, `M` <=700, `L` <=1500, `XL` >1500) to match the modified scope.',
    '- Keep `impactSummary` and `why` clear and plain-English (~30-65 words, no internal jargon).',
    '- Update `whatItDoes` (2-5 concrete behavior bullets), `checklist` (detailed ordered steps/phases), and `verification` to faithfully reflect the user modification.',
    '- Keep `technicalNotes` concrete and actionable (naming real paths/symbols from the original proposal or user note).',
    '- Keep `files` to <=8 repo-relative paths (no `.ast-graph/`, `.worktrees/`, or ephemeral paths).',
    '- Set `changeSummary` to one short plain-English sentence explaining what changed.',
  ];
  return sections.filter((line) => line !== '').join('\n');
}

export function buildRefineProposalRequest(proposal = {}, instructions = '', options = {}) {
  const model = options.model || DEFAULT_IDEATOR_MODEL;
  const thinkingLevel = String(options.thinkingLevel || 'low').trim().toLowerCase();
  const input = buildRefineProposalPrompt(proposal, instructions);
  return {
    runtime: DEFAULT_IDEATOR_RUNTIME,
    model,
    modelSlug: resolveAgyModelSlug(model, thinkingLevel),
    system_instruction:
      'You are a pragmatic staff engineer refining a speculative coding proposal based on explicit developer instructions. Incorporate the developer modifications faithfully, keep the plan concrete and scoped, update the size tier accurately, and return strictly valid JSON matching the schema.',
    input,
    ...(thinkingLevel ? { generation_config: { thinking_level: thinkingLevel } } : {}),
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: REFINE_PROPOSAL_SCHEMA,
    },
  };
}

export function parseRefineProposalResponse(body, proposal = {}, options = {}) {
  const { parsed, rawText } = extractStructuredPayload(body, 'Proposal Refine');
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Malformed Proposal Refine response: expected JSON object');
  }
  const title = truncateAtWord(scrubSecrets(String(parsed.title || '').trim()), 140);
  const impactSummary = truncateAtWord(scrubSecrets(String(parsed.impactSummary || '').trim()), 560);
  const technicalNotes = truncateAtWord(scrubSecrets(String(parsed.technicalNotes || '').trim()), 1800);
  if (!title || title.length < 4) {
    throw new Error('Malformed Proposal Refine response: missing valid title');
  }
  if (!impactSummary || impactSummary.length < 15) {
    throw new Error('Malformed Proposal Refine response: missing valid impactSummary');
  }
  if (!technicalNotes || technicalNotes.length < 15) {
    throw new Error('Malformed Proposal Refine response: missing valid technicalNotes');
  }
  const challengeNote = truncateAtWord(scrubSecrets(String(parsed.challengeNote || '').trim()), 320);
  const changeSummary = truncateAtWord(
    scrubSecrets(String(parsed.changeSummary || '').trim()),
    220,
  );
  const ideaSize =
    normalizeIdeaSize(parsed.ideaSize) ||
    normalizeIdeaSize(proposal.ideaSize) ||
    inferIdeaSize({ ...proposal, title, impactSummary, technicalNotes });
  const rawFiles = Array.isArray(parsed.files) ? parsed.files : [];
  const cleanedFiles = Array.from(
    new Set(
      rawFiles
        .map((f) => normalizeRepoFilePath(String(f || ''), proposal.repoPath || ''))
        .filter((f) => f && !isEphemeralRepoFile(f)),
    ),
  ).slice(0, 8);
  const testHint = truncateAtWord(scrubSecrets(String(parsed.testHint || '').trim()), 260);
  const effectiveFiles =
    cleanedFiles.length > 0 ? cleanedFiles : Array.isArray(proposal.files) ? proposal.files : [];
  const refinedTaskSpec = normalizeTaskSpec(
    {
      kind: proposal.taskSpec?.kind,
      why: parsed.why || impactSummary,
      whatItDoes: parsed.whatItDoes || proposal.taskSpec?.whatItDoes,
      checklist: parsed.checklist || proposal.taskSpec?.checklist,
      nonGoals: parsed.nonGoals || proposal.taskSpec?.nonGoals,
      verification: parsed.verification || proposal.taskSpec?.verification,
      specPath: proposal.specPath || proposal.taskSpec?.specPath,
      savedAt: proposal.specSavedAt || proposal.taskSpec?.savedAt,
    },
    {
      ...proposal,
      title,
      impactSummary,
      technicalNotes,
      files: effectiveFiles,
      testHint,
    },
    { synthesize: true },
  );
  return {
    model: body.model || options.defaultModel || DEFAULT_IDEATOR_MODEL,
    refined: {
      title,
      impactSummary,
      technicalNotes,
      challengeNote,
      ideaSize,
      files: effectiveFiles,
      testHint,
      ...(refinedTaskSpec ? { taskSpec: refinedTaskSpec } : {}),
      changeSummary: changeSummary || 'Updated proposal to incorporate your instructions.',
    },
    rawText,
    usage: normalizeTokenUsage(body.usage),
  };
}

/**
 * Runs a fast 1-shot headless `agy --print` (`gemini-4-hydrogen-low`) refinement
 * on a single proposal using explicit user modification instructions.
 * Fails closed without fabricating changes if disabled or if `agy` fails.
 */
export async function refineProposalWithIdeator(proposal, instructions, options = {}) {
  const ideatorConfig = options.ideatorConfig || {};
  const env = options.env || process.env;
  const cleanInstructions = scrubSecrets(String(instructions || '').trim()).slice(0, 2000);
  if (!cleanInstructions) {
    return {
      ok: false,
      status: 'empty_instructions',
      error: 'Modification instructions are required to refine a proposal.',
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
  if (ideatorConfig.enabled === false) {
    return {
      ok: false,
      status: 'disabled',
      error: 'Proposal refinement is unavailable while the headless ideator is disabled.',
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const model = String(
    env.SPECULATIVE_DEV_IDEATOR_MODEL || ideatorConfig.model || DEFAULT_IDEATOR_MODEL,
  ).trim();
  const timeoutMs = Number(options.timeoutMs ?? ideatorConfig.timeoutMs) || DEFAULT_IDEATOR_TIMEOUT_MS;
  const thinkingLevel = options.thinkingLevel ?? 'low';
  const payload = buildRefineProposalRequest(proposal, cleanInstructions, { model, thinkingLevel });
  const estimatedInputTokens = estimateTokensFromText(
    buildAgyPromptText(payload.system_instruction, payload.input),
  );

  const runRes = await runAgyStructuredPrompt({
    label: 'Proposal refine',
    model,
    thinkingLevel,
    systemInstruction: payload.system_instruction,
    input: payload.input,
    schema: REFINE_PROPOSAL_SCHEMA,
    timeoutMs,
    ideatorConfig,
    env,
    options,
  });
  if (!runRes.ok) {
    return {
      ok: false,
      status: runRes.status,
      error: runRes.error,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  try {
    const decoded = parseRefineProposalResponse(runRes.envelope, proposal, {
      defaultModel: runRes.modelSlug,
    });
    const usage =
      decoded.usage.inputTokens > 0 || decoded.usage.outputTokens > 0
        ? decoded.usage
        : {
            inputTokens: runRes.estimatedInputTokens || estimatedInputTokens,
            outputTokens: estimateTokensFromText(decoded.rawText),
            estimated: true,
          };
    return {
      ok: true,
      status: 'ok',
      model: decoded.model,
      latencyMs: runRes.latencyMs,
      refined: decoded.refined,
      usage,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'cli_error',
      error: `Proposal refine parse failed: ${scrubSecrets(err?.message || String(err)).slice(0, 240)}`,
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
}

export const BACKLOG_IDEATION_SCHEMA = {
  type: 'object',
  properties: {
    ideas: {
      type: 'array',
      maxItems: 4,
      items: {
        type: 'object',
        properties: {
          originKind: {
            type: 'string',
            enum: ['backlog_promotion', 'backlog_gap'],
            description:
              'backlog_promotion = promotes an existing high-value unblocked item from the repo backlog/checklists/roadmap; backlog_gap = proposes a net-new high-value capability or missing track NOT yet captured in the backlog or shipped features.',
          },
          backlogKey: {
            type: 'string',
            description:
              'For backlog_promotion: matching key from Tracked Backlog Items if applicable; empty string otherwise.',
          },
          sourceDoc: {
            type: 'string',
            description:
              'Relative doc path grounding this idea (e.g. docs/BACKLOG.md, docs/FEATURES.md, .speculative/backlog.json).',
          },
          title: {
            type: 'string',
            description: 'Concrete, crisp deliverable title (<= 110 chars).',
          },
          ideaSize: {
            type: 'string',
            enum: ['XS', 'S', 'M', 'L', 'XL'],
            description: 'Rough scope rating from XS (<50 lines) to XL (multi-branch epic).',
          },
          impactSummary: {
            type: 'string',
            description:
              'Plain-English 45-65 word value statement (2-3 sentences) explaining what opportunity or gap this closes, why it matters now, and how it upgrades the product.',
          },
          why: {
            type: 'string',
            description: 'Concrete 2-3 sentence explanation of the user or engineering gap and why solving it matters.',
          },
          whatItDoes: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 5,
            description: '2-5 crisp user-facing behaviors, capabilities, or contracts added.',
          },
          checklist: {
            type: 'array',
            maxItems: 6,
            items: {
              type: 'object',
              properties: {
                phase: { type: 'string' },
                title: { type: 'string' },
                detail: { type: 'string' },
              },
              required: ['title'],
            },
            description: '2-6 concrete actionable implementation steps or phases.',
          },
          nonGoals: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 3,
            description: 'Optional 1-3 clear out-of-scope boundaries.',
          },
          verification: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 3,
            description: '1-3 automated test or live verification checks proving completion.',
          },
          challengeNote: {
            type: 'string',
            description:
              'One sharp sentence (<= 200 chars) highlighting why this track is easy to overlook during day-to-day session focus or what blind spot it exposes.',
          },
          technicalNotes: {
            type: 'string',
            description:
              "Lead with What's new: concrete net-new code/behavior delta vs existing repo state, target files/modules, tradeoffs, and first verification milestone.",
          },
          files: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
          },
          branchContext: {
            type: 'string',
            description:
              'Optional exact live branch name from the repo context if continuing an active branch; leave empty to target the default branch.',
          },
        },
        required: [
          'originKind',
          'title',
          'ideaSize',
          'impactSummary',
          'why',
          'whatItDoes',
          'checklist',
          'technicalNotes',
        ],
      },
    },
  },
  required: ['ideas'],
};

const BACKLOG_IDEATION_SYSTEM_INSTRUCTION = `You are a Principal Product Strategist & Staff Engineer running a scheduled Backlog & Gap Sweep for a single repository.

Your mission is to break session tunnel vision: during daily coding sessions a developer often focuses intensely on one track (for example hardware bringup or one bug), causing high-value non-session backlog items and unrecorded strategic gaps to sit untouched.

Generate a small, high-signal set of Inbox proposals combining TWO modes:
1. \`backlog_promotion\` (Promote existing high-value backlog work):
   - Select the highest-leverage, unblocked item from the repo's open backlog (\`docs/BACKLOG.md\`, \`.speculative/backlog.json\`, open markdown checklists, Tracked Backlog Items, or roadmap docs) that is NOT already in the Inbox and NOT already shipped.
   - Actively prefer high-value tracks ORTHOGONAL to today's recent session focus so neglected product tracks keep moving alongside active work.
   - Preserve the item's concrete scope and upgrade it into a crisp, builder-ready spec (\`why\`, \`whatItDoes\`, \`checklist\`, \`verification\`, \`technicalNotes\`).
2. \`backlog_gap\` (Ideate what's MISSING from the backlog):
   - Audit the repo's domain, shipped features (\`docs/FEATURES.md\` / \`docs/STATUS.md\`), open backlog, recent commits, Project Laws, review debt, and AST signals to spot a genuinely high-value feature, user workflow, reliability safeguard, or architectural capability that is COMPLETELY MISSING from the backlog and Inbox.
   - Do NOT repeat items already in the backlog, Inbox, or recent commits. Push past incremental test-padding chores to identify real missing product or system value.

Strict rules:
- Never propose already-shipped/completed \`[x]\` items, git/ops commands (push/commit/PR/deploy), UI navigation links, or manual human-only operations (like submitting to App Store Connect or ordering physical hardware).
- Never duplicate anything listed under Avoid Repeating or Already Active in Inbox.
- Respect Developer Preferences, Learned Taste Memory rules, and recent thumbs-up/down feedback.
- Every idea must include concrete net-new code/product work in \`technicalNotes\` (leading with "What's new:") and realistic relative \`files\`.
- Return strictly valid JSON matching the schema. If there are no strong grounded candidates, return fewer ideas (or \`{"ideas":[]}\`).`;

export function buildBacklogIdeationRequest(context = {}, options = {}) {
  const model = options.model || DEFAULT_IDEATOR_MODEL;
  const thinkingLevel = options.thinkingLevel ?? 'medium';
  const maxIdeas = Math.max(1, Math.min(4, Number(options.maxIdeas ?? 2)));
  const repo = context.repoContext || {};
  const docs = context.roadmapDocs || {};
  const sections = [];

  sections.push(
    [
      `## Target Repository: ${repo.repoName || docs.repoName || 'unknown'}`,
      `- Current branch: ${repo.currentBranch || 'unknown'} (default: ${repo.defaultBranch || 'main'}, tests: ${repo.testHint || 'none detected'})`,
      Array.isArray(repo.recentCommits) && repo.recentCommits.length > 0
        ? `- Recent commits:\n${repo.recentCommits.slice(0, 10).map((c) => `  - ${scrubSecrets(c)}`).join('\n')}`
        : '',
      Array.isArray(repo.activeBranches) && repo.activeBranches.length > 0
        ? `- Live branches: ${repo.activeBranches.slice(0, 6).map((b) => `${b.name} (${scrubSecrets(b.subject || '')})`).join('; ')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );

  if (Array.isArray(context.recentSessionThemes) && context.recentSessionThemes.length > 0) {
    sections.push(
      `## Today's Recent Session Focus in This Repo (look BEYOND these topics to surface neglected high-value tracks)\n${context.recentSessionThemes
        .slice(0, 5)
        .map((s) => `- ${scrubSecrets(s)}`)
        .join('\n')}`,
    );
  }

  const trackedOpen = Array.isArray(context.trackedBacklogItems)
    ? context.trackedBacklogItems.filter((it) => it && (it.status === 'todo' || it.status === 'in_progress'))
    : [];
  if (trackedOpen.length > 0) {
    const lines = trackedOpen.slice(0, 18).map((it) => {
      const deps = Array.isArray(it.dependsOn) && it.dependsOn.length > 0 ? ` deps=[${it.dependsOn.join(',')}]` : ' unblocked';
      const src = it.sourceDoc ? ` (${it.sourceDoc})` : '';
      const sum = it.summary ? ` — ${scrubSecrets(it.summary).slice(0, 160)}` : '';
      return `- [${it.status}, P${it.priority || 2}${deps}] key=${it.key}: ${scrubSecrets(it.title)}${src}${sum}`;
    });
    sections.push(`## Tracked Backlog Items (state.backlog)\n${lines.join('\n')}`);
  }

  if (Array.isArray(docs.manifestItems) && docs.manifestItems.length > 0) {
    const openManifest = docs.manifestItems.filter((m) => m && m.status !== 'done' && m.status !== 'dismissed');
    if (openManifest.length > 0) {
      sections.push(
        `## Repo Backlog Manifest (.speculative/backlog.json)\n${openManifest
          .slice(0, 18)
          .map(
            (m) =>
              `- [${m.status}, P${m.priority || 2}] key=${m.key || m.title}: ${scrubSecrets(m.title)}${m.summary ? ` — ${scrubSecrets(m.summary).slice(0, 160)}` : ''}`,
          )
          .join('\n')}`,
      );
    }
  }

  if (Array.isArray(docs.openChecklists) && docs.openChecklists.length > 0) {
    sections.push(
      `## Open Markdown Checklist Items (unchecked - [ ] across repo docs)\n${docs.openChecklists
        .slice(0, 32)
        .map((c) => `- [ ] (${c.relPath}#L${c.line}${c.section ? ` · ${scrubSecrets(c.section)}` : ''}) ${scrubSecrets(c.text)}`)
        .join('\n')}`,
    );
  }

  if (Array.isArray(docs.files) && docs.files.length > 0) {
    const docBlocks = docs.files
      .slice(0, 8)
      .map((f) => `### File: ${f.relPath}\n${scrubSecrets(f.excerpt)}`);
    sections.push(`## Canonical Backlog, Feature & Roadmap Docs\n${docBlocks.join('\n\n')}`);
  }

  if (context.projectLaws?.digest) {
    sections.push(
      `## Project Laws & Constraints (${(context.projectLaws.files || []).join(', ')})\n${scrubSecrets(context.projectLaws.digest).slice(0, 1400)}`,
    );
  }

  if (Array.isArray(context.reviewDebt?.items) && context.reviewDebt.items.length > 0) {
    sections.push(
      `## Unresolved Cross-Review Debt\n${context.reviewDebt.items
        .slice(0, 6)
        .map((d) => `- [${d.section}] ${scrubSecrets(d.text)}`)
        .join('\n')}`,
    );
  }

  if (context.astInsights?.available) {
    const astLines = [];
    for (const h of (context.astInsights.untestedHighFanInHubs || []).slice(0, 4)) {
      astLines.push(`- Untested high fan-in hub: ${h.name} (${h.filePath}#L${h.startLine}, risk=${h.riskScore})`);
    }
    for (const d of (context.astInsights.driftFindings || []).slice(0, 4)) {
      astLines.push(`- Intent drift [${d.kind}]: ${d.feature}: ${scrubSecrets(d.behavior)}`);
    }
    if (astLines.length > 0) {
      sections.push(`## AST & Intent Signals (use only when revealing a real structural gap)\n${astLines.join('\n')}`);
    }
  }

  const prefs = context.historySummary?.preferences || {};
  const tasteRules = Array.isArray(context.historySummary?.tasteRules)
    ? context.historySummary.tasteRules.slice(0, 8)
    : [];
  const prefLines = [];
  if (Array.isArray(prefs.impactFocus) && prefs.impactFocus.length > 0) {
    prefLines.push(
      `Impact focus: ${prefs.impactFocus.map((id) => IMPACT_LABEL_BY_ID.get(id) || id).join(', ')}`,
    );
  }
  if (Array.isArray(prefs.avoidWork) && prefs.avoidWork.length > 0) {
    prefLines.push(
      `Avoid work: ${prefs.avoidWork.map((id) => AVOID_LABEL_BY_ID.get(id) || id).join(', ')}`,
    );
  }
  if (typeof prefs.customGuidance === 'string' && prefs.customGuidance.trim()) {
    prefLines.push(`Guidance: ${scrubSecrets(prefs.customGuidance.trim())}`);
  }
  for (const r of tasteRules) {
    prefLines.push(`- (${r.kind === 'avoid' ? 'avoid' : 'prefer'}${r.repo ? ` [${r.repo}]` : ''}) ${scrubSecrets(r.text)}`);
  }
  if (prefLines.length > 0) {
    sections.push(`## Developer Preferences & Learned Taste Memory\n${prefLines.join('\n')}`);
  }

  const avoidLines = [];
  if (Array.isArray(context.existingTitles) && context.existingTitles.length > 0) {
    avoidLines.push(`Already active in Inbox / recent history: ${context.existingTitles.slice(0, 25).join('; ')}`);
  }
  if (Array.isArray(context.droppedTitles) && context.droppedTitles.length > 0) {
    avoidLines.push(`Previously discarded / filtered out: ${context.droppedTitles.slice(0, 15).join('; ')}`);
  }
  if (Array.isArray(context.historySummary?.recentDiscardReasons) && context.historySummary.recentDiscardReasons.length > 0) {
    avoidLines.push(
      `Recent discard patterns: ${context.historySummary.recentDiscardReasons
        .slice(0, 6)
        .map((d) => `${d.title}${d.reason ? ` (${d.reason})` : ''}`)
        .join('; ')}`,
    );
  }
  if (avoidLines.length > 0) {
    sections.push(`## Avoid Repeating\n${avoidLines.join('\n')}`);
  }

  const mixInstruction =
    maxIdeas >= 2
      ? `Return up to ${maxIdeas} proposals with a deliberate balance: include at least 1 \`backlog_promotion\` (if an unblocked high-value backlog item exists that is not already in the Inbox) AND at least 1 \`backlog_gap\` (a compelling, net-new missing capability or track that does NOT appear in the backlog yet).`
      : `Return 1 highest-leverage proposal (either \`backlog_promotion\` for an unblocked backlog item outside today's session focus, or \`backlog_gap\` for a high-value capability missing from the backlog).`;

  sections.push(
    [
      '## Task (Scheduled Backlog & Gap Sweep)',
      mixInstruction,
      'Ensure each proposal has a concrete `why`, `whatItDoes` bullets, ordered `checklist`, `verification` commands, and `technicalNotes` starting with "What\'s new:".',
    ].join('\n'),
  );

  return {
    runtime: DEFAULT_IDEATOR_RUNTIME,
    model,
    modelSlug: resolveAgyModelSlug(model, thinkingLevel),
    system_instruction: BACKLOG_IDEATION_SYSTEM_INSTRUCTION,
    input: sections.join('\n\n'),
    generation_config: {
      thinking_level: thinkingLevel,
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: BACKLOG_IDEATION_SCHEMA,
    },
  };
}

export function parseBacklogIdeationResponse(body, options = {}) {
  const { parsed, rawText } = extractStructuredPayload(body, 'Backlog ideation');
  const rawIdeas = Array.isArray(parsed?.ideas) ? parsed.ideas : [];
  const usage = normalizeTokenUsage(body?.usage);
  return {
    ideas: rawIdeas,
    rawText,
    model: body?.model || options.defaultModel || DEFAULT_IDEATOR_MODEL,
    usage,
  };
}

export function groundBacklogIdeationCandidates(rawIdeas, context = {}, options = {}) {
  if (!Array.isArray(rawIdeas) || rawIdeas.length === 0) return [];
  const repoCtx = context.repoContext || {};
  if (!repoCtx.repoPath || !repoCtx.repoName) return [];

  const maxIdeas = Math.max(1, Math.min(4, Number(options.maxIdeas ?? 2)));
  const excludeFingerprints = new Set(
    options.excludeFingerprints instanceof Set
      ? options.excludeFingerprints
      : Array.isArray(options.excludeFingerprints)
        ? options.excludeFingerprints
        : [],
  );

  const trackedByKey = new Map();
  for (const it of Array.isArray(context.trackedBacklogItems) ? context.trackedBacklogItems : []) {
    if (it && it.key) trackedByKey.set(String(it.key).trim().toLowerCase(), it);
  }

  const validBranches = new Set();
  if (repoCtx.currentBranch && repoCtx.currentBranch !== 'HEAD') validBranches.add(repoCtx.currentBranch);
  for (const b of repoCtx.activeBranches || []) {
    if (b?.name) validBranches.add(b.name);
  }
  for (const w of repoCtx.worktrees || []) {
    if (w?.branch && w.branch !== '(detached)') validBranches.add(w.branch);
  }

  const grounded = [];
  const seenFingerprints = new Set();

  for (const raw of rawIdeas) {
    if (!raw || typeof raw !== 'object') continue;
    if (isNonBuildableRawItem(raw.title)) continue;
    const title = cleanIdeaTitle(raw.title);
    if (title.length < 12 || isNonBuildableGitAction(title)) continue;

    const originKind = raw.originKind === 'backlog_promotion' ? 'backlog_promotion' : 'backlog_gap';
    const impactSummary = truncateAtWord(
      String(raw.impactSummary || raw.why || '').replace(/\s*[—–]\s*/g, ', '),
      520,
    );
    const technicalNotes = truncateAtWord(
      String(raw.technicalNotes || '').replace(/\s*[—–]\s*/g, ', '),
      900,
    );
    if (!impactSummary || !hasSubstantiveTechnicalNotes(technicalNotes)) continue;

    const challengeNote = truncateAtWord(
      scrubSecrets(String(raw.challengeNote || '').replace(/\s*[—–]\s*/g, ', ')),
      240,
    );
    const rawBranch = String(raw.branchContext || '').trim().replace(/^refs\/heads\//, '').slice(0, 80);
    const branchContext = rawBranch && validBranches.has(rawBranch) ? rawBranch : '';
    const files = Array.isArray(raw.files)
      ? raw.files
          .map((f) => String(f || '').trim())
          .filter((f) => f && !f.startsWith('/') && !f.includes('..') && !isEphemeralRepoFile(f) && f.length <= 160)
          .slice(0, 6)
      : [];

    const matchedKey = String(raw.backlogKey || '').trim().toLowerCase();
    const matchedBacklogItem = originKind === 'backlog_promotion' && matchedKey ? trackedByKey.get(matchedKey) : null;
    const sourceDoc = String(raw.sourceDoc || matchedBacklogItem?.sourceDoc || '').trim().slice(0, 120);
    const angle = originKind === 'backlog_promotion' ? 'backlog_promotion' : 'backlog_gap';
    const sourceKind = originKind === 'backlog_promotion' ? 'backlog' : 'backlog_gap';
    const category = originKind === 'backlog_promotion' ? 'roadmap' : 'bold_feature';
    const ideaSize =
      normalizeIdeaSize(raw.ideaSize || raw.size) ||
      normalizeIdeaSize(matchedBacklogItem?.ideaSize) ||
      inferIdeaSize({ angle, files });

    const taskSpec = normalizeTaskSpec(
      {
        why: raw.why || impactSummary,
        whatItDoes: raw.whatItDoes,
        checklist: raw.checklist,
        nonGoals: raw.nonGoals,
        verification: raw.verification,
      },
      {
        title,
        angle,
        impactSummary,
        technicalNotes,
        files,
        testHint: repoCtx.testHint || '',
      },
      { synthesize: true },
    );

    const evidenceParts = [
      originKind === 'backlog_promotion'
        ? `Backlog sweep: promoted from ${sourceDoc || `${repoCtx.repoName} backlog`}${matchedBacklogItem?.key ? ` (${matchedBacklogItem.key})` : ''}`
        : `Backlog gap sweep: missing capability identified in ${repoCtx.repoName}${sourceDoc ? ` (audited against ${sourceDoc})` : ''}`,
      `Impact: ${impactSummary}`,
      `Size: ${ideaSize}`,
    ];
    if (challengeNote) evidenceParts.push(`Challenge: ${challengeNote}`);
    if (taskSpec?.whatItDoes?.length) {
      evidenceParts.push(`What it does:\n${taskSpec.whatItDoes.map((b) => `- ${b}`).join('\n')}`);
    }
    evidenceParts.push(`Technical notes: ${technicalNotes}`);

    const candidate = makeCandidate({
      title,
      category,
      sourceKind,
      conversationId: '',
      repoPath: repoCtx.repoPath,
      repoName: repoCtx.repoName,
      files,
      evidence: evidenceParts.join('\n'),
      testHint: repoCtx.testHint || '',
      recentCommits: repoCtx.recentCommits || [],
      angle,
      ideaSize,
      ...(challengeNote ? { challengeNote } : {}),
      impactSummary,
      technicalNotes,
      rationale: impactSummary,
      implementationSketch: technicalNotes,
      ...(taskSpec ? { taskSpec } : {}),
      linkedSessionIds: [],
      linkedConversationIds: [],
      linkedSessions: [],
      branchContext,
      activeBranches: (repoCtx.activeBranches || []).map((b) => b.name),
      ...(matchedBacklogItem?.id ? { backlogItemId: matchedBacklogItem.id } : {}),
      ...(matchedBacklogItem?.key ? { backlogKey: matchedBacklogItem.key } : matchedKey ? { backlogKey: matchedKey } : {}),
      ...(sourceDoc ? { sourceDoc } : {}),
    });

    if (seenFingerprints.has(candidate.fingerprint) || excludeFingerprints.has(candidate.fingerprint)) {
      continue;
    }
    seenFingerprints.add(candidate.fingerprint);
    grounded.push(candidate);
    if (grounded.length >= maxIdeas) break;
  }

  return grounded;
}

/**
 * Generates Inbox proposals from a watched repository's backlog (promoting neglected
 * high-value items outside today's session focus AND ideating net-new missing gaps)
 * via headless `agy --print`.
 */
export async function generateBacklogIdeationCandidates(context = {}, options = {}) {
  const ideatorConfig = options.ideatorConfig || {};
  const env = options.env || process.env;
  const docs = context.roadmapDocs || {};
  const trackedOpen = Array.isArray(context.trackedBacklogItems)
    ? context.trackedBacklogItems.filter((it) => it && (it.status === 'todo' || it.status === 'in_progress'))
    : [];
  const hasSignals =
    (Array.isArray(docs.files) && docs.files.length > 0) ||
    (Array.isArray(docs.manifestItems) && docs.manifestItems.length > 0) ||
    (Array.isArray(docs.openChecklists) && docs.openChecklists.length > 0) ||
    trackedOpen.length > 0 ||
    Boolean(context.repoContext?.recentCommits?.length);

  if (!hasSignals) {
    return {
      ok: true,
      status: 'empty_context',
      ideas: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  if (ideatorConfig.enabled === false) {
    return {
      ok: false,
      status: 'disabled',
      error: 'Ideation engine is disabled in config.',
      ideas: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  const model = String(env.SPECULATIVE_DEV_IDEATOR_MODEL || ideatorConfig.model || DEFAULT_IDEATOR_MODEL).trim();
  const timeoutMs = Number(options.timeoutMs ?? ideatorConfig.timeoutMs) || DEFAULT_IDEATOR_TIMEOUT_MS;
  const thinkingLevel = options.thinkingLevel ?? ideatorConfig.thinkingLevel ?? 'medium';
  const maxIdeas = Math.max(1, Math.min(4, Number(options.maxIdeas ?? 2)));
  const payload = buildBacklogIdeationRequest(context, {
    model,
    thinkingLevel,
    maxIdeas,
  });
  const estimatedInputTokens = estimateTokensFromText(
    buildAgyPromptText(payload.system_instruction, payload.input),
  );
  if (typeof options.onProgress === 'function') {
    try {
      options.onProgress({ phase: 'backlog_ideating', approxTokens: estimatedInputTokens });
    } catch {
      // ignore
    }
  }

  const runRes = await runAgyStructuredPrompt({
    label: 'Backlog ideation',
    model,
    thinkingLevel,
    systemInstruction: payload.system_instruction,
    input: payload.input,
    schema: BACKLOG_IDEATION_SCHEMA,
    timeoutMs,
    ideatorConfig,
    env,
    options,
  });
  if (!runRes.ok) {
    return {
      ok: false,
      status: runRes.status,
      error: runRes.error,
      ideas: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  try {
    const decoded = parseBacklogIdeationResponse(runRes.envelope, {
      defaultModel: runRes.modelSlug,
    });
    const ideas = groundBacklogIdeationCandidates(decoded.ideas, context, {
      maxIdeas,
      excludeFingerprints: options.excludeFingerprints,
    });
    const usage =
      decoded.usage.inputTokens > 0 || decoded.usage.outputTokens > 0
        ? decoded.usage
        : {
            inputTokens: runRes.estimatedInputTokens || estimatedInputTokens,
            outputTokens: estimateTokensFromText(decoded.rawText),
            estimated: true,
          };
    return {
      ok: true,
      status: 'ok',
      model: decoded.model,
      latencyMs: runRes.latencyMs,
      ideas,
      usage,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'cli_error',
      error: `Backlog ideation parse failed: ${scrubSecrets(err?.message || String(err)).slice(0, 240)}`,
      ideas: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }
}
