#!/usr/bin/env node
/**
 * Antigravity Agent Guardrails Hook Handler
 *
 * Portable, zero-dependency lifecycle hooks enforcing:
 *   - pre-command    (PreToolUse: run_command)
 *       1. Block missing ripgrep (`rg` / `rtk rg`) when `rg` is not on PATH
 *       2. Block `sed -n` line-slicing on source code files
 *       3. Block structural declaration regex `grep`/`egrep`/`rg`/`git grep` on code targets
 *       4. Auto-quarantine un-redirected verbose commands not compressed by rtk
 *   - pre-read       (PreToolUse: read_file|view_file)
 *       Auto-expand adjacent <=260-line micro-slicing loops to 700 lines (or deny when autoExpandMicroLoop=false), flag overlapping re-reads, and detect edit-reread monolith churn
 *   - session-start  (SessionStart)
 *       Emit a [GUARDRAIL: QUOTA] notice listing all available buckets (and save the local bucket list) only when a quota bucket is already AMBER/RED (silent when GREEN)
 *   - pre-edit       (PreToolUse: edit_file|write_file)
 *       Root-edit latch: redirect frontier root edits past rootEditBudget distinct code files or rootEditCallBudget code edit calls/turn to builder / run_workflow
 *   - pre-swarm      (PreToolUse: swarm|invoke_subagent)
 *       Validate swarm worker names, normalize display model names, enforce Helium floor + monitor pinning + single-cron hygiene,
 *       apply dynamic quota-governor defaults/fan-out caps/RED bucket ask gates, inject worker hygiene blocks (including rtk prefixing),
 *       default omitted/disallowed builder/scout invoke_subagent models while preserving explicit eligible choices (including inherit), cap Carbon/XHigh critic spawns to Neon (High), and check builder Work Order verification step
 *   - post-swarm     (PostToolUse: swarm)
 *       Track confirmed active non-monitor swarm workers for fan-out caps
 *   - post-edit      (PostToolUse: edit/write tools)
 *       Reset read slice counters for edited files, track monolith edit-reread churn cycles, and record confirmed root code edits
 *   - pre-invocation (PreInvocation)
 *       Inject non-blocking 220K fan-out advisory and 380K/420K context boundary advisories (preserving hot-file read counts across compaction,
 *       with optional repeat advisories via ctxRepeatStep), transition-only quota advisories listing all available buckets, truncated-log quarantine,
 *       and swarm-polling nudges
 *
 * Machine-local / private overrides (never committed to git):
 *   Place optional JSON at `~/.gemini/config/agent-guardrails.local.json` (or set `AGY_GUARDRAILS_CONFIG`):
 *   {
 *     "ctxFanoutLimit": 220000,       // Non-blocking root fan-out delegation pivot advisory (0 disables)
 *     "ctxSoftLimit": 380000,
 *     "ctxHardLimit": 420000,
 *     "ctxRepeatStep": 0,             // Optional follow-up advisory increment past ctxHardLimit (0 disables)
 *     "smallSliceMaxLines": 260,
 *     "autoExpandMicroLoop": true,    // Auto-expand adjacent small slices via overwrite instead of denying
 *     "microLoopTriggerCount": 2,
 *     "repeatReadWarnCount": 4,
 *     "quarantineTailLines": 120,
 *     "monitorModel": "gemini-helium-low",
 *     "defaultSwarmBuilderModel": "gemini-helium-medium",
 *     "amberSwarmBuilderModel": "gemini-helium-low",
 *     "defaultSubagentBuilderModel": "Gemini Helium (Medium)",
 *     "amberSubagentBuilderModel": "Gemini Helium (Low)",
 *     "defaultSubagentScoutModel": "Gemini Helium (Low)",
 *     "defaultSubagentCriticModel": "Gemini Neon (High)",
 *     "maxSwarmWorkersGreen": 4,
 *     "maxSwarmWorkersAmber": 2,
 *     "quotaCacheTtlSec": 90,
 *     "rootEditBudget": 1,
 *     "rootEditCallBudget": 3,
 *     "rootEditAction": "deny",
 *     "requireBuilderWorkOrder": true,
 *     "disableChecks": [],            // e.g. ["missing-rg", "sed-code", "structural-grep", "chained-ast", "log-quarantine", "micro-loop", "swarm-process", "quota-governor", "root-edit-latch", "builder-work-order", "context", "swarm-poll"]
 *     "blockedExecutables": [],       // extra machine-specific executables to deny
 *     "extraVerbosePrefixes": []      // extra command prefixes (e.g. ["bazel test"]) to auto-quarantine
 *   }
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateSnapshot,
  findGroupForModel,
  formatAvailableBucketsList,
  formatDurationShort,
  formatQuotaEntry,
  isBelowFloorModel,
  isDisallowedAlias,
  normalizeModelKey,
  readQuotaSnapshot,
  resolveRoleModel,
  sanitizeInline,
  saveLocalAvailableBuckets,
  SEVERITY,
} from "./quota-governor.mjs";

const STATE_DIR = process.env.AGY_GUARDRAILS_STATE_DIR || path.join(os.tmpdir(), "agy-guardrails");
const LOG_DIR = process.env.AGY_GUARDRAILS_LOG_DIR || path.join(STATE_DIR, "logs");
const DEFAULT_LOCAL_CONFIG = path.join(os.homedir(), ".gemini", "config", "agent-guardrails.local.json");

const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|ex|exs|php|c|cpp|cc|h|hpp|swift|zig|sql|tf|hcl|proto|graphql|dart|vue|svelte|templ|gd|gdshader|gdshaderinc)\b/i;
const NON_CODE_EXTS = [
  ".css", ".scss", ".html", ".md", ".txt", ".json", ".yml", ".yaml",
  ".toml", ".svg", ".xml", ".csv", ".env", ".log",
];

// Patterns that clearly search for AST declarations rather than UI copy / string literals
const STRUCTURAL_GREP_RE = /(?:function\s*\||class\s*\||interface\s*\||\\bfunction\b|\\bclass\b|\\binterface\b|\\bstruct\b|\\bimpl\b|\\bdef\s+|\\bfn\s+|\\bfunc\s+|\bstatic\s+func\s+|\bclass_name\s+|\\bstatic(?:\\s+|\s+)func(?:\\s+|\s+)|\\bclass_name(?:\\s+|\s+)|\^\s*signal\s+|\^?\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type)|async\s+function|pub\s+(?:async\s+)?(?:fn|struct|enum|trait)|def\s+\w|class\s+\w|func\s+\w|struct\s+\w|impl\s+\w))/;

const TRANSCRIPT_TAIL_BYTES = 192 * 1024;

export function loadConfig() {
  const defaults = {
    ctxFanoutLimit: 220_000,
    ctxSoftLimit: 380_000,
    ctxHardLimit: 420_000,
    ctxRepeatStep: 0,
    smallSliceMaxLines: 260,
    autoExpandMicroLoop: true,
    microLoopTriggerCount: 2, // Deny once on the 3rd small slice when autoExpandMicroLoop is false
    repeatReadWarnCount: 4,
    quarantineTailLines: 120,
    monitorModel: "gemini-helium-low",
    defaultSwarmBuilderModel: "gemini-helium-medium",
    defaultSwarmSpatialBuilderModel: "gemini-helium-high",
    amberSwarmBuilderModel: "gemini-helium-low",
    defaultSubagentBuilderModel: "Gemini Helium (Medium)",
    defaultSubagentSpatialBuilderModel: "Gemini Helium (High)",
    amberSubagentBuilderModel: "Gemini Helium (Low)",
    defaultSubagentScoutModel: "Gemini Helium (Low)",
    defaultSubagentCriticModel: "Gemini Neon (High)",
    subagentModelMode: "auto", // "auto" | "explicit" | "alias"
    maxSwarmWorkersGreen: 4,
    maxSwarmWorkersAmber: 2,
    quotaCacheTtlSec: 90,
    rootEditBudget: 3,
    rootEditCallBudget: 8,
    rootEditAction: "deny",
    requireBuilderWorkOrder: true,
    disableChecks: [],
    blockedExecutables: [],
    extraVerbosePrefixes: [],
  };
  const cfgPath = process.env.AGY_GUARDRAILS_CONFIG || DEFAULT_LOCAL_CONFIG;
  try {
    if (!fs.existsSync(cfgPath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const strOr = (val, fallback) => (typeof val === "string" && val.trim() ? val.trim() : fallback);
    const nonNegIntOr = (val, fallback) =>
      Number.isFinite(val) && val >= 0 ? Math.floor(val) : fallback;
    const rawAction = String(raw.rootEditAction || "").trim().toLowerCase();
    const rawSubMode = String(raw.subagentModelMode || "").trim().toLowerCase();
    return {
      ctxFanoutLimit: nonNegIntOr(raw.ctxFanoutLimit, defaults.ctxFanoutLimit),
      ctxSoftLimit: Number.isFinite(raw.ctxSoftLimit) ? raw.ctxSoftLimit : defaults.ctxSoftLimit,
      ctxHardLimit: Number.isFinite(raw.ctxHardLimit) ? raw.ctxHardLimit : defaults.ctxHardLimit,
      ctxRepeatStep:
        Number.isFinite(raw.ctxRepeatStep) && raw.ctxRepeatStep >= 0
          ? raw.ctxRepeatStep
          : defaults.ctxRepeatStep,
      smallSliceMaxLines: Number.isFinite(raw.smallSliceMaxLines) ? raw.smallSliceMaxLines : defaults.smallSliceMaxLines,
      autoExpandMicroLoop:
        typeof raw.autoExpandMicroLoop === "boolean" ? raw.autoExpandMicroLoop : defaults.autoExpandMicroLoop,
      microLoopTriggerCount: Number.isFinite(raw.microLoopTriggerCount) ? raw.microLoopTriggerCount : defaults.microLoopTriggerCount,
      repeatReadWarnCount: Number.isFinite(raw.repeatReadWarnCount) ? raw.repeatReadWarnCount : defaults.repeatReadWarnCount,
      quarantineTailLines: Number.isFinite(raw.quarantineTailLines) ? raw.quarantineTailLines : defaults.quarantineTailLines,
      monitorModel: strOr(raw.monitorModel, defaults.monitorModel),
      defaultSwarmBuilderModel: strOr(raw.defaultSwarmBuilderModel, defaults.defaultSwarmBuilderModel),
      defaultSwarmSpatialBuilderModel: strOr(
        raw.defaultSwarmSpatialBuilderModel,
        defaults.defaultSwarmSpatialBuilderModel
      ),
      amberSwarmBuilderModel: strOr(raw.amberSwarmBuilderModel, defaults.amberSwarmBuilderModel),
      defaultSubagentBuilderModel: strOr(raw.defaultSubagentBuilderModel, defaults.defaultSubagentBuilderModel),
      defaultSubagentSpatialBuilderModel: strOr(
        raw.defaultSubagentSpatialBuilderModel,
        defaults.defaultSubagentSpatialBuilderModel
      ),
      amberSubagentBuilderModel: strOr(raw.amberSubagentBuilderModel, defaults.amberSubagentBuilderModel),
      defaultSubagentScoutModel: strOr(raw.defaultSubagentScoutModel, defaults.defaultSubagentScoutModel),
      defaultSubagentCriticModel: strOr(raw.defaultSubagentCriticModel, defaults.defaultSubagentCriticModel),
      subagentModelMode:
        rawSubMode === "auto" || rawSubMode === "explicit" || rawSubMode === "alias"
          ? rawSubMode
          : defaults.subagentModelMode,
      maxSwarmWorkersGreen: nonNegIntOr(raw.maxSwarmWorkersGreen, defaults.maxSwarmWorkersGreen),
      maxSwarmWorkersAmber: nonNegIntOr(raw.maxSwarmWorkersAmber, defaults.maxSwarmWorkersAmber),
      quotaCacheTtlSec:
        Number.isFinite(raw.quotaCacheTtlSec) && raw.quotaCacheTtlSec > 0
          ? raw.quotaCacheTtlSec
          : defaults.quotaCacheTtlSec,
      rootEditBudget: nonNegIntOr(raw.rootEditBudget, defaults.rootEditBudget),
      rootEditCallBudget: nonNegIntOr(raw.rootEditCallBudget, defaults.rootEditCallBudget),
      rootEditAction: rawAction === "deny" || rawAction === "ask" ? rawAction : defaults.rootEditAction,
      requireBuilderWorkOrder:
        typeof raw.requireBuilderWorkOrder === "boolean"
          ? raw.requireBuilderWorkOrder
          : defaults.requireBuilderWorkOrder,
      disableChecks: Array.isArray(raw.disableChecks) ? raw.disableChecks.map(String) : [],
      blockedExecutables: Array.isArray(raw.blockedExecutables) ? raw.blockedExecutables.map(String) : [],
      extraVerbosePrefixes: Array.isArray(raw.extraVerbosePrefixes) ? raw.extraVerbosePrefixes.map(String) : [],
    };
  } catch {
    return defaults;
  }
}

function isDisabled(cfg, checkName) {
  return cfg.disableChecks.includes(checkName);
}

/**
 * Fast PATH check without spawning a subprocess.
 */
export function hasExecutableOnPath(exeName, pathEnv = process.env.PATH || "") {
  if (!exeName) return false;
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      const st = fs.statSync(candidate);
      if (st.isFile()) return true;
    } catch {
      // continue
    }
  }
  return false;
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // ignore
  }
}

function safeId(raw) {
  return String(raw || "default").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
}

function stateFilePath(conversationId) {
  return path.join(STATE_DIR, `${safeId(conversationId)}.json`);
}

function loadState(conversationId) {
  const fp = stateFilePath(conversationId);
  try {
    const raw = fs.readFileSync(fp, "utf8");
    const parsed = JSON.parse(raw);
    return {
      files: parsed.files || {},
      pendingNotices: Array.isArray(parsed.pendingNotices) ? parsed.pendingNotices : [],
      ctxFanoutWarned: Boolean(parsed.ctxFanoutWarned),
      ctxSoftWarned: Boolean(parsed.ctxSoftWarned),
      ctxHardWarned: Boolean(parsed.ctxHardWarned),
      nextCtxWarnAt:
        Boolean(parsed.ctxHardWarned) && Number.isFinite(parsed.nextCtxWarnAt)
          ? parsed.nextCtxWarnAt
          : 0,
      lastCheckpointKey: typeof parsed.lastCheckpointKey === "string" ? parsed.lastCheckpointKey : "",
      lastTruncWarnInv: Number.isFinite(parsed.lastTruncWarnInv) ? parsed.lastTruncWarnInv : -10,
      lastPollWarnInv: Number.isFinite(parsed.lastPollWarnInv) ? parsed.lastPollWarnInv : -10,
      lastTranscriptPath: typeof parsed.lastTranscriptPath === "string" ? parsed.lastTranscriptPath : "",
      lastTranscriptSize: Number.isFinite(parsed.lastTranscriptSize) ? parsed.lastTranscriptSize : -1,
      lastTranscriptMtimeMs: Number.isFinite(parsed.lastTranscriptMtimeMs) ? parsed.lastTranscriptMtimeMs : -1,
      quotaBucketStates:
        parsed.quotaBucketStates && typeof parsed.quotaBucketStates === "object"
          ? parsed.quotaBucketStates
          : {},
      quotaAnnouncedStates:
        parsed.quotaAnnouncedStates && typeof parsed.quotaAnnouncedStates === "object"
          ? parsed.quotaAnnouncedStates
          : {},
      lastUserInputHash: typeof parsed.lastUserInputHash === "string" ? parsed.lastUserInputHash : "",
      lastUserInputStepIdx: Number.isFinite(parsed.lastUserInputStepIdx) ? parsed.lastUserInputStepIdx : -1,
      editGeneration: Number.isFinite(parsed.editGeneration) ? parsed.editGeneration : 0,
      rootEditedFiles: Array.isArray(parsed.rootEditedFiles) ? parsed.rootEditedFiles.map(String) : [],
      rootEditCalls: Number.isFinite(parsed.rootEditCalls) ? Math.max(0, Math.floor(parsed.rootEditCalls)) : 0,
      pendingRootEdits: Array.isArray(parsed.pendingRootEdits) ? parsed.pendingRootEdits : [],
      activeSwarmWorkers: Array.isArray(parsed.activeSwarmWorkers)
        ? parsed.activeSwarmWorkers.map(String)
        : [],
      activeSwarmOverflow: Array.isArray(parsed.activeSwarmOverflow)
        ? parsed.activeSwarmOverflow
            .filter((e) => e && typeof e.base === "string" && Number.isFinite(e.count) && e.count > 0)
            .map((e) => ({
              base: e.base,
              maxIndex: Number.isFinite(e.maxIndex) && e.maxIndex >= e.count ? Math.floor(e.maxIndex) : Math.floor(e.count),
              count: Math.floor(e.count),
              killed: Array.isArray(e.killed) ? e.killed.filter((n) => Number.isInteger(n) && n >= 1) : [],
            }))
        : [],
      pendingSwarmAdds: Array.isArray(parsed.pendingSwarmAdds) ? parsed.pendingSwarmAdds : [],
    };
  } catch {
    return {
      files: {},
      pendingNotices: [],
      ctxFanoutWarned: false,
      ctxSoftWarned: false,
      ctxHardWarned: false,
      nextCtxWarnAt: 0,
      lastCheckpointKey: "",
      lastTruncWarnInv: -10,
      lastPollWarnInv: -10,
      lastTranscriptPath: "",
      lastTranscriptSize: -1,
      lastTranscriptMtimeMs: -1,
      quotaBucketStates: {},
      quotaAnnouncedStates: {},
      lastUserInputHash: "",
      lastUserInputStepIdx: -1,
      editGeneration: 0,
      rootEditedFiles: [],
      rootEditCalls: 0,
      pendingRootEdits: [],
      activeSwarmWorkers: [],
      activeSwarmOverflow: [],
      pendingSwarmAdds: [],
    };
  }
}

function saveState(conversationId, state) {
  ensureDir(STATE_DIR);
  const fp = stateFilePath(conversationId);
  const tmp = `${fp}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(state), "utf8");
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, fp);
}

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const STATE_LOCK_STALE_MS = 5_000;
const STATE_LOCK_WAIT_MS = 500;

function inspectStateLockOwner(lockPath) {
  try {
    const token = fs.readFileSync(lockPath, "utf8");
    const pid = Number(token.trim().split(":")[0]);
    if (!Number.isInteger(pid) || pid <= 0) return { status: "invalid", token };
    try {
      process.kill(pid, 0);
      return { status: "alive", token };
    } catch (err) {
      if (err?.code === "ESRCH") return { status: "dead", token };
      if (err?.code === "EPERM") return { status: "alive", token };
      return { status: "invalid", token };
    }
  } catch {
    return { status: "missing", token: "" };
  }
}

/**
 * Serialize read-modify-write state transitions across concurrent hooks.
 * Never runs `fn` unlocked on timeout and never reclaims a lock owned by a live PID.
 */
function withStateLock(conversationId, fn, onTimeout = () => null) {
  ensureDir(STATE_DIR);
  const lockPath = `${stateFilePath(conversationId)}.lock`;
  const token = `${process.pid}:${crypto.randomUUID()}`;
  let acquired = false;
  const deadline = Date.now() + STATE_LOCK_WAIT_MS;
  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, token, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") break;
      try {
        const st = fs.lstatSync(lockPath);
        const inspected = st.isFile() ? inspectStateLockOwner(lockPath) : { status: "nonfile", token: "" };
        if (inspected.status === "missing") continue;
        const canReclaim =
          inspected.status === "nonfile" ||
          inspected.status === "dead" ||
          (inspected.status === "invalid" && Date.now() - st.mtimeMs > STATE_LOCK_STALE_MS);
        if (canReclaim) {
          const prevToken = inspected.token;
          const stale = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`;
          try {
            fs.renameSync(lockPath, stale);
            if (st.isFile() && fs.readFileSync(stale, "utf8") !== prevToken) {
              try {
                fs.linkSync(stale, lockPath);
              } catch {
                // slot already reclaimed
              }
            }
            fs.unlinkSync(stale);
          } catch {
            // another contender reclaimed it
          }
          continue;
        }
      } catch {
        continue;
      }
      try {
        Atomics.wait(SLEEP_BUF, 0, 0, 5);
      } catch {
        break;
      }
    }
  }
  if (!acquired) {
    return onTimeout();
  }
  try {
    return fn();
  } finally {
    try {
      if (fs.lstatSync(lockPath).isFile() && fs.readFileSync(lockPath, "utf8") === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore
    }
  }
}

/**
 * Strip heredoc bodies so embedded text/code doesn't trigger shell command guards.
 */
export function stripHeredocs(cmd) {
  const lines = String(cmd || "").split(/\r?\n/);
  const out = [];
  let endMarker = null;
  for (const line of lines) {
    if (endMarker !== null) {
      if (line.trim() === endMarker) {
        endMarker = null;
      }
      continue;
    }
    out.push(line);
    const m = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?(?:\s|$)/);
    if (m) {
      endMarker = m[1];
    }
  }
  return out.join("\n");
}

/**
 * Split a shell command into pipeline stages/segments while respecting single & double quotes.
 */
export function splitShellStages(cmd) {
  const cleaned = stripHeredocs(cmd);
  const stages = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const two = cleaned.slice(i, i + 2);
      if (two === "&&" || two === "||") {
        if (cur.trim()) stages.push(cur.trim());
        cur = "";
        i++;
        continue;
      }
      if (ch === ";" || ch === "\n" || ch === "|") {
        if (cur.trim()) stages.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

/**
 * Tokenize a single shell stage (lightweight quote-aware splitter).
 */
export function tokenizeStage(stage) {
  const tokens = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function stripCommandPrefixes(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++;
      continue;
    }
    if (t === "env" || t === "command" || t === "time" || t === "nice" || t === "nohup" || t === "sudo") {
      i++;
      continue;
    }
    if (t === "rtk") {
      i++;
      if (tokens[i] === "bypass") i++;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function isOnlyNonCodeTargets(stage) {
  const fileTokens = stage.match(/[\w./~-]+\.[a-zA-Z0-9]+/g) || [];
  if (fileTokens.length === 0) {
    if (/\b(?:docs|templates|css|styles|content|posts)\//.test(stage) &&
        !/\b(?:src|crates|packages|lib|app|server|web\/src|scripts)\//.test(stage)) {
      return true;
    }
    return false;
  }
  if (fileTokens.some((t) => CODE_EXT_RE.test(t))) {
    return false;
  }
  return fileTokens.every((t) => {
    const low = t.toLowerCase();
    return NON_CODE_EXTS.some((ext) => low.endsWith(ext));
  });
}

function hasUnquotedOutputPipeOrRedirect(cmd) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === ">") {
        return true;
      }
      if (ch === "|") {
        if (cmd[i + 1] === "|") {
          i++; // skip logical OR `||`
          continue;
        }
        return true;
      }
    }
  }
  return false;
}

function hasUnquotedBackgroundOp(cmd) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === "&") {
      if (cmd[i + 1] === "&") {
        i++; // skip logical AND `&&`
        continue;
      }
      const prev = i > 0 ? cmd[i - 1] : "";
      const next = cmd[i + 1] || "";
      if (prev === ">" || prev === "<" || next === ">") {
        continue; // skip fd redirection `>&`, `<&`, `&>`
      }
      return true;
    }
  }
  return false;
}

/**
 * Split into sequential shell stages while keeping `||` fallback alternatives attached
 * to the stage so `cmdA || fallbackCmd` is NOT miscounted as two chained calls.
 */
function splitSequentialStages(cmd) {
  const cleaned = stripHeredocs(cmd);
  const stages = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const two = cleaned.slice(i, i + 2);
      if (two === "&&") {
        if (cur.trim()) stages.push(cur.trim());
        cur = "";
        i++;
        continue;
      }
      if (two === "||") {
        // Keep `||` inside current stage (only primary branch before `||` is inspected for chained-AST)
        cur += two;
        i++;
        continue;
      }
      if (ch === ";" || ch === "\n" || ch === "|") {
        if (cur.trim()) stages.push(cur.trim());
        cur = "";
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

function firstOrBranch(stage) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < stage.length; i++) {
    const ch = stage[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && stage.slice(i, i + 2) === "||") {
      return stage.slice(0, i).trim();
    }
  }
  return stage;
}

const BATCHABLE_AST_SUBCMDS = new Set(["outline", "symbol", "search", "refs", "references"]);

function extractFlagValue(tokens, flag) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === flag && i + 1 < tokens.length) return tokens[i + 1];
    if (tokens[i].startsWith(`${flag}=`)) return tokens[i].slice(flag.length + 1);
  }
  return "";
}

function isAstGraphCliStage(tokens) {
  if (tokens.length < 3) return null;
  const exe = path.basename(tokens[0]);
  if (exe !== "node" && exe !== "tsx") return null;
  for (let i = 1; i < tokens.length - 1; i++) {
    if (/(?:ast-graph|ast-sidecar)[\/\\](?:dist[\/\\]cli\.js|src[\/\\]cli\.ts)$/.test(tokens[i])) {
      return {
        sub: String(tokens[i + 1] || "").toLowerCase(),
        workspace: extractFlagValue(tokens, "--workspace"),
        filter: extractFlagValue(tokens, "--filter"),
        kind: extractFlagValue(tokens, "--kind"),
      };
    }
  }
  return null;
}

function isSetupStage(tokens) {
  if (tokens.length === 0) return true;
  const exe = path.basename(tokens[0]);
  return exe === "cd" || exe === "set" || exe === "export" || exe === "unset" || exe === "mkdir" || exe === "true";
}

/**
 * Evaluate PreToolUse for run_command.
 */
export function handlePreCommand(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  let rgInstalledCache = opts.rgInstalled;
  const isRgInstalled = () => {
    if (rgInstalledCache === undefined) {
      rgInstalledCache = hasExecutableOnPath("rg");
    }
    return rgInstalledCache;
  };

  const args = payload?.toolCall?.args || {};
  const cmd = String(args.CommandLine || "").trim();
  if (!cmd) return { decision: "allow" };

  const stages = splitShellStages(cmd);
  for (const stage of stages) {
    if (!stage || stage.startsWith("#")) continue;
    const rawTokens = tokenizeStage(stage);
    const tokens = stripCommandPrefixes(rawTokens);
    if (tokens.length === 0) continue;

    const exe = path.basename(tokens[0]);

    // Skip inline python/node one-liner stages only (not subsequent chained stages)
    if ((exe === "python" || exe === "python3" || exe === "node") && tokens.slice(1).some((t) => t === "-c" || t === "-e")) {
      continue;
    }

    // 0. Local user-configured blocked executables
    if (cfg.blockedExecutables.includes(exe)) {
      return {
        decision: "deny",
        reason: `Executable '${exe}' is blocked by local agent-guardrails config (~/.gemini/config/agent-guardrails.local.json).`,
      };
    }

    // 1. Hard-block missing ripgrep (rg) when rg is not installed on this machine
    if (exe === "rg" && !isRgInstalled() && !isDisabled(cfg, "missing-rg")) {
      return {
        decision: "deny",
        reason:
          "ripgrep (rg) is not installed on this machine. Use ast-graph CLI " +
          "(node ~/.gemini/config/plugins/ast-graph/dist/cli.js search|symbol|refs ... --workspace <root>) " +
          "for code symbols, or grep -rn (with quoted globs and || true) for string literals, UI copy, CSS, or docs.",
      };
    }

    // 2. Hard-block sed/gsed -n line-slicing on code files
    if ((exe === "sed" || exe === "gsed") && !isDisabled(cfg, "sed-code")) {
      const hasSuppressFlag = tokens.slice(1).some((t) => /^-[A-Za-z]*n[A-Za-z]*$/.test(t) || t === "--quiet" || t === "--silent");
      const targetsCode = tokens.slice(1).some((t) => !t.startsWith("-") && CODE_EXT_RE.test(t));
      if (hasSuppressFlag && targetsCode) {
        return {
          decision: "deny",
          reason:
            "Do not use `sed -n` to slice source files. Run ast-graph outline/symbol to find line spans, " +
            "then call read_file with StartLine/EndLine (up to 800 contiguous lines for coupled monoliths).",
        };
      }
    }

    // 3. Hard-block structural declaration regex grep/rg on code files/dirs
    const isGrep = exe === "grep" || exe === "egrep" || exe === "rg" || (exe === "git" && tokens[1] === "grep");
    if (isGrep && !isDisabled(cfg, "structural-grep") && !isOnlyNonCodeTargets(stage) && !stage.includes(".ast-graph/")) {
      const argStart = exe === "git" ? 2 : 1;
      const grepArgs = tokens.slice(argStart);
      const patterns = [];
      let skipNext = false;
      let positionalFound = false;
      for (let i = 0; i < grepArgs.length; i++) {
        const t = grepArgs[i];
        if (skipNext) {
          skipNext = false;
          continue;
        }
        if (t === "-e" || t === "--regexp") {
          if (grepArgs[i + 1]) patterns.push(grepArgs[i + 1]);
          skipNext = true;
          continue;
        }
        if (/^-(?:m|A|B|C|f|d|D|g|t|T)$/.test(t) || t === "--include" || t === "--exclude" || t === "--exclude-dir" || t === "--glob" || t === "--type") {
          skipNext = true;
          continue;
        }
        if (t.startsWith("-")) continue;
        if (!positionalFound) {
          patterns.push(t);
          positionalFound = true;
        }
      }
      if (patterns.some((p) => STRUCTURAL_GREP_RE.test(p))) {
        return {
          decision: "deny",
          reason:
            "Do not use regex grep to locate code declarations/structure. Use ast-graph CLI " +
            "(node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline|symbol|search|refs ... --workspace <root>) instead. " +
            "Reserve grep -rn strictly for string literals, UI copy, CSS values, and docs.",
        };
      }
    }
  }

  // 3b. Prevent chained duplicate batchable ast-graph CLI calls in one shell command (causes run_command truncation)
  if (!isDisabled(cfg, "chained-ast") && !hasUnquotedOutputPipeOrRedirect(cmd)) {
    const seqStages = splitSequentialStages(cmd);
    const batchableCounts = new Map();
    for (const st of seqStages) {
      const primary = firstOrBranch(st);
      if (!primary || primary.startsWith("#")) continue;
      const tks = stripCommandPrefixes(tokenizeStage(primary));
      const astInfo = isAstGraphCliStage(tks);
      if (astInfo && BATCHABLE_AST_SUBCMDS.has(astInfo.sub)) {
        const subNorm = astInfo.sub === "references" ? "refs" : astInfo.sub;
        const key = `${subNorm}\0${astInfo.workspace}\0${astInfo.filter}\0${astInfo.kind}`;
        batchableCounts.set(key, (batchableCounts.get(key) || 0) + 1);
      }
    }
    for (const [key, count] of batchableCounts.entries()) {
      if (count >= 2) {
        const subCmd = key.split("\0")[0];
        return {
          decision: "deny",
          reason:
            `Do not chain multiple ast-graph \`${subCmd}\` invocations in one run_command (causes tool-output truncation). ` +
            `Batch targets in ONE call instead: \`node ~/.gemini/config/plugins/ast-graph/dist/cli.js ${subCmd} target1 target2 ... --workspace <root>\`.`,
        };
      }
    }
  }

  // 4. Auto-quarantine verbose commands that rtk does NOT rewrite (when un-redirected, non-daemon, & non-backgrounded)
  if (!isDisabled(cfg, "log-quarantine") && !args.IsDaemon && !hasUnquotedOutputPipeOrRedirect(cmd) && !hasUnquotedBackgroundOp(cmd)) {
    let targetTokens = null;
    for (const stage of stages) {
      if (!stage || stage.startsWith("#")) continue;
      const tks = stripCommandPrefixes(tokenizeStage(stage));
      if (tks.length === 0 || isSetupStage(tks)) continue;
      if (targetTokens !== null) {
        // Multiple non-setup commands chained together; skip auto-wrap unless a stage explicitly matches godot/flutter/xcode/etc.
        const exeM = path.basename(tks[0]);
        const subM = tks[1] || "";
        const normM = tks.join(" ");
        const isHeavy =
          cfg.extraVerbosePrefixes.some((p) => p && (normM === p || normM.startsWith(`${p} `))) ||
          (exeM === "flutter" && (subM === "test" || subM === "analyze" || subM === "build")) ||
          (exeM === "swift" && (subM === "test" || subM === "build")) ||
          exeM === "xcodebuild" ||
          /^godot/i.test(exeM) ||
          (exeM === "node" && tks.slice(1).some((t) => /(?:run-godot-bounded|verify-capture)\.mjs$/i.test(t)));
        if (isHeavy) {
          targetTokens = tks;
          break;
        }
        continue;
      }
      targetTokens = tks;
    }

    const tokens = targetTokens || [];
    const exe = tokens[0] ? path.basename(tokens[0]) : "";
    const sub = tokens[1] || "";
    const normalized = tokens.join(" ");
    const matchesExtra = cfg.extraVerbosePrefixes.some((p) => p && (normalized === p || normalized.startsWith(`${p} `)));
    const isGodotTool =
      /^godot/i.test(exe) ||
      (exe === "node" && tokens.slice(1).some((t) => /(?:run-godot-bounded|verify-capture)\.mjs$/i.test(t)));
    const isUncompressedVerbose =
      matchesExtra ||
      isGodotTool ||
      exe === "blender" ||
      (exe === "flutter" && (sub === "test" || sub === "analyze" || sub === "build")) ||
      (exe === "swift" && (sub === "test" || sub === "build")) ||
      exe === "xcodebuild" ||
      ((exe === "docker" && sub === "compose" && tokens[2] === "logs" || exe === "docker-compose" && sub === "logs") &&
        !tokens.some((t) => t === "--tail" || t.startsWith("--tail="))) ||
      (exe === "kubectl" && sub === "logs" && !tokens.some((t) => t === "--tail" || t.startsWith("--tail=")));

    if (isUncompressedVerbose) {
      ensureDir(LOG_DIR);
      const logPath = path.join(LOG_DIR, `cmd-${Date.now()}-${process.pid}.log`);
      const tailN = Math.max(20, Math.floor(cfg.quarantineTailLines));
      const groupCmd = `{\n${cmd}\n}`;
      const wrapped =
        `${groupCmd} > "${logPath}" 2>&1; __ec=$?; tail -n ${tailN} "${logPath}"; ` +
        `printf '\\n[agy-guardrails: full log saved to %s | exit=%d]\\n' "${logPath}" "$__ec"; exit "$__ec"`;
      return {
        decision: "allow",
        reason: `Auto-quarantined verbose non-rtk command output to scratch log (last ${tailN} lines shown).`,
        overwrite: { CommandLine: wrapped },
      };
    }
  }

  return { decision: "allow" };
}

const READ_TOOL_MAX_BYTES = 46080;
const INSPECT_CHUNK_BYTES = 64 * 1024;

function inspectFileSpan(filePath, startLine, endLine, { needTotalLines = false } = {}) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size >= 4 * 1024 * 1024) return null;
    if (st.size === 0) return { totalLines: 0, loadedEnd: 0 };
    const hasRange = Number.isFinite(startLine) && Number.isFinite(endLine);
    const startLn = hasRange ? Math.max(1, startLine) : 1;
    // Fast path: when the whole file fits under READ_TOOL_MAX_BYTES, no byte truncation can occur.
    // Count newlines directly on the raw Buffer (no UTF-8 decode or .split()) so loadedEnd still
    // clamps accurately at EOF and never marks unwritten future lines past EOF as already read.
    if (hasRange && st.size <= READ_TOOL_MAX_BYTES) {
      const rawBuf = fs.readFileSync(filePath);
      let nlCount = 0;
      let pos = 0;
      while (pos < rawBuf.length) {
        const idx = rawBuf.indexOf(0x0a, pos);
        if (idx === -1) break;
        nlCount += 1;
        pos = idx + 1;
      }
      const totalLines = rawBuf[rawBuf.length - 1] === 0x0a ? nlCount : nlCount + 1;
      return { totalLines, loadedEnd: Math.max(startLn, Math.min(totalLines, endLine)) };
    }

    const targetEnd = hasRange ? endLine : 0;
    const buf = Buffer.allocUnsafe(Math.min(INSPECT_CHUNK_BYTES, st.size));
    const fd = fs.openSync(filePath, "r");
    let lineNum = 1;
    let curLineBytes = 0;
    let prevByteWasCR = false;
    let loadedBytes = 0;
    let loadedEnd = startLn - 1;
    let byteLimitHit = false;
    let totalLines = 0;
    let lastByte = -1;

    try {
      let offset = 0;
      while (offset < st.size) {
        const toRead = Math.min(buf.length, st.size - offset);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
        lastByte = buf[bytesRead - 1];

        let pos = 0;
        while (pos < bytesRead) {
          const nlIdx = buf.indexOf(0x0a, pos);
          if (nlIdx === -1 || nlIdx >= bytesRead) {
            const segLen = bytesRead - pos;
            curLineBytes += segLen;
            prevByteWasCR = buf[bytesRead - 1] === 0x0d;
            break;
          }
          const segLen = nlIdx - pos;
          let lineContentBytes = curLineBytes + segLen;
          if ((segLen > 0 && buf[nlIdx - 1] === 0x0d) || (segLen === 0 && prevByteWasCR)) {
            lineContentBytes -= 1;
          }
          totalLines = lineNum;
          if (hasRange && !byteLimitHit && lineNum >= startLn && lineNum <= targetEnd) {
            const nextBytes = loadedBytes + lineContentBytes + 1;
            if (nextBytes > READ_TOOL_MAX_BYTES) {
              byteLimitHit = true;
            } else {
              loadedBytes = nextBytes;
              loadedEnd = lineNum;
            }
          }
          lineNum += 1;
          curLineBytes = 0;
          prevByteWasCR = false;
          pos = nlIdx + 1;

          if (!needTotalLines && hasRange && (byteLimitHit || lineNum > targetEnd)) {
            return { totalLines: 0, loadedEnd: Math.max(startLn, loadedEnd) };
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }

    // Handle final line when the file does not end with '\n'
    if (lastByte !== 0x0a) {
      totalLines = lineNum;
      if (hasRange && !byteLimitHit && lineNum >= startLn && lineNum <= targetEnd) {
        if (loadedBytes + curLineBytes + 1 <= READ_TOOL_MAX_BYTES) {
          loadedEnd = lineNum;
        }
      }
    }

    if (totalLines === 0 || !hasRange) {
      return { totalLines, loadedEnd: endLine };
    }
    return { totalLines, loadedEnd: Math.max(startLn, loadedEnd) };
  } catch {
    return null;
  }
}

/**
 * Evaluate PreToolUse for read_file / view_file.
 */
export function handlePreRead(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  if (isDisabled(cfg, "micro-loop")) return { decision: "allow" };

  const args = payload?.toolCall?.args || {};
  const rawPath = String(args.Path || args.AbsolutePath || "").trim();
  if (!rawPath) return { decision: "allow" };

  const cid = String(payload?.conversationId || "default").trim() || "default";
  return withStateLock(
    cid,
    () => {
      const state = loadState(cid);
      const key = resolvePayloadPath(rawPath, payload?.cwd);
      const entry = state.files[key] || {
        totalReads: 0,
        overlappingReads: 0,
        seenBeforeCheckpoint: false,
        editRereadCycles: 0,
        churnWarned: false,
        smallSlices: [],
        coveredRanges: [],
        duplicateOverlaps: 0,
        duplicateWarned: false,
        nudgedMicroLoop: false,
        rereadWarned: false,
      };
      if (!Array.isArray(entry.coveredRanges)) entry.coveredRanges = [];
      if (!Number.isFinite(entry.duplicateOverlaps)) entry.duplicateOverlaps = 0;
      if (!Number.isFinite(entry.overlappingReads)) entry.overlappingReads = 0;
      if (!Number.isFinite(entry.editRereadCycles)) entry.editRereadCycles = 0;

      const hasStart = args.StartLine !== undefined && args.StartLine !== null;
      const hasEnd = args.EndLine !== undefined && args.EndLine !== null;
      const s = hasStart ? Number(args.StartLine) : null;
      const e = hasEnd ? Number(args.EndLine) : null;
      const validStart = hasStart && Number.isFinite(s) && s >= 1;
      const validEnd = hasEnd && Number.isFinite(e) && e >= 1;
      const byteOffset = Number(args.ByteOffset);
      const isByteContinuation = Number.isFinite(byteOffset) && byteOffset > 0;
      const isSmallSlice =
        !isByteContinuation &&
        validStart &&
        validEnd &&
        e >= s &&
        (e - s + 1) <= cfg.smallSliceMaxLines;

      // Compute effective [effStart, effEnd] and covered span for scoped, half-bounded, and unscoped reads.
      // ByteOffset > 0 continuations of 46KB-truncated reads are treated as non-overlapping.
      let effStart = null;
      let effEnd = null;
      let coveredSpan = null;
      if (!isByteContinuation) {
        if (validStart && validEnd && e >= s) {
          effStart = s;
          effEnd = e;
          const info = inspectFileSpan(key, s, e, { needTotalLines: false });
          const loadedEnd = info ? Math.min(e, info.loadedEnd) : e;
          if (loadedEnd >= s) {
            effEnd = loadedEnd;
            coveredSpan = { s, e: loadedEnd };
          }
        } else if (validStart && !hasEnd) {
          const targetEnd = s + 799;
          const info = inspectFileSpan(key, s, targetEnd, { needTotalLines: false });
          const loadedEnd = info ? Math.min(targetEnd, info.loadedEnd) : targetEnd;
          if (loadedEnd >= s) {
            effStart = s;
            effEnd = loadedEnd;
            coveredSpan = { s, e: loadedEnd };
          }
        } else if (!hasStart && validEnd) {
          const targetEnd = Math.min(800, e);
          const info = inspectFileSpan(key, 1, targetEnd, { needTotalLines: false });
          const loadedEnd = info ? Math.min(targetEnd, info.loadedEnd) : targetEnd;
          if (loadedEnd >= 1) {
            effStart = 1;
            effEnd = loadedEnd;
            coveredSpan = { s: 1, e: loadedEnd };
          }
        } else if (!hasStart && !hasEnd) {
          const info = inspectFileSpan(key, 1, 800, { needTotalLines: false });
          const loadedEnd = info ? Math.min(800, info.loadedEnd) : 800;
          if (loadedEnd >= 1) {
            effStart = 1;
            effEnd = loadedEnd;
            coveredSpan = { s: 1, e: loadedEnd };
          }
        }
      }

      const hasEffectiveRange = effStart !== null && effEnd !== null && effEnd >= effStart;
      const isAlreadyCovered =
        !isByteContinuation &&
        hasEffectiveRange &&
        entry.coveredRanges.some((prev) => effStart >= prev.s && effEnd <= prev.e);

      const hasRangeOverlap =
        !isByteContinuation &&
        (isAlreadyCovered ||
          (!hasStart && !hasEnd && entry.totalReads > 0) ||
          (hasEffectiveRange &&
            entry.coveredRanges.some((prev) => {
              const overlapLines = Math.min(effEnd, prev.e) - Math.max(effStart, prev.s) + 1;
              return overlapLines >= 5;
            })));

      // Count small slices that form a contiguous/nearby chunk scan (within 120 lines of another slice).
      // Intentionally leave distant / jumping symbol reads unexpanded so they don't bloat context or hit 46KB truncation.
      const isNearExistingSlice =
        isSmallSlice &&
        entry.smallSlices.some((prev) => s <= prev.e + 120 && e >= prev.s - 120);

      if (cfg.autoExpandMicroLoop !== false) {
        if (
          isSmallSlice &&
          !isAlreadyCovered &&
          isNearExistingSlice &&
          entry.smallSlices.length >= cfg.microLoopTriggerCount
        ) {
          const targetEnd = Math.max(e, s + 699);
          let expandedEnd = targetEnd;
          const spanInfo = inspectFileSpan(key, s, targetEnd, { needTotalLines: true });
          if (spanInfo && spanInfo.totalLines > 0) {
            expandedEnd = Math.min(spanInfo.totalLines, targetEnd);
          }
          const loadedCoveredEnd = spanInfo ? Math.min(expandedEnd, spanInfo.loadedEnd) : expandedEnd;

          entry.totalReads += 1;
          if (hasRangeOverlap) entry.overlappingReads += 1;
          // Record the originally requested narrow span so distant subsequent reads are not falsely adjacent,
          // and track the byte-capped loaded range in coveredRanges to detect duplicate unedited re-reads.
          entry.smallSlices.push({ s, e, span: e - s + 1 });
          if (loadedCoveredEnd >= s) {
            entry.coveredRanges.push({ s, e: loadedCoveredEnd });
          }
          entry.nudgedMicroLoop = true;
          if (
            entry.totalReads >= cfg.repeatReadWarnCount &&
            !entry.rereadWarned &&
            (entry.overlappingReads > 0 || entry.seenBeforeCheckpoint)
          ) {
            entry.rereadWarned = true;
            const bn = path.basename(rawPath);
            state.pendingNotices.push(
              `[GUARDRAIL: HOT FILE RE-READ] You have read ${bn} ${entry.totalReads} times in this session without editing it. ` +
              `Use ast-graph outline/symbol or one contiguous <=800-line read instead of re-reading.`
            );
          }
          state.files[key] = entry;
          saveState(cid, state);

          if (expandedEnd > e) {
            return {
              decision: "allow",
              reason: `Auto-expanded adjacent small read slice to ${expandedEnd - s + 1} contiguous lines to prevent micro-slicing loop.`,
              overwrite: { StartLine: s, EndLine: expandedEnd },
            };
          }
          return { decision: "allow" };
        }
      } else if (
        isSmallSlice &&
        isNearExistingSlice &&
        entry.smallSlices.length >= cfg.microLoopTriggerCount &&
        !entry.nudgedMicroLoop
      ) {
        entry.nudgedMicroLoop = true;
        state.files[key] = entry;
        saveState(cid, state);
        const bn = path.basename(rawPath);
        const suggestedEnd = s + 799;
        const n = entry.smallSlices.length + 1;
        return {
          decision: "deny",
          reason:
            `Micro-slicing loop prevented (slice #${n} of <=${cfg.smallSliceMaxLines} lines on ${bn} in this session). ` +
            `Read up to 800 contiguous lines in ONE read_file call (e.g., StartLine=${s}, EndLine=${suggestedEnd}) ` +
            `or run ast-graph outline first. (If you specifically need this narrow span, retry once to proceed.)`,
        };
      }

      entry.totalReads += 1;
      if (hasRangeOverlap) entry.overlappingReads += 1;
      if (isAlreadyCovered) {
        entry.duplicateOverlaps += 1;
        if (entry.duplicateOverlaps >= 2 && !entry.duplicateWarned) {
          entry.duplicateWarned = true;
          const bn = path.basename(rawPath);
          state.pendingNotices.push(
            `[GUARDRAIL: DUPLICATE READ] You re-read already-loaded lines of unedited ${bn} (${entry.duplicateOverlaps} times). ` +
            `Reuse the lines already in context instead of re-reading.`
          );
        }
      }
      if (coveredSpan) {
        entry.coveredRanges.push(coveredSpan);
      }
      if (isSmallSlice) {
        entry.smallSlices.push({ s, e, span: e - s + 1 });
      }
      if (
        entry.totalReads >= cfg.repeatReadWarnCount &&
        !entry.rereadWarned &&
        (entry.overlappingReads > 0 || entry.seenBeforeCheckpoint)
      ) {
        entry.rereadWarned = true;
        const bn = path.basename(rawPath);
        state.pendingNotices.push(
          `[GUARDRAIL: HOT FILE RE-READ] You have read ${bn} ${entry.totalReads} times in this session without editing it. ` +
          `Use ast-graph outline/symbol or one contiguous <=800-line read instead of re-reading.`
        );
      }
      state.files[key] = entry;
      saveState(cid, state);
      return { decision: "allow" };
    },
    () => ({ decision: "allow" })
  );
}

const SWARM_DISPLAY_MODELS = new Map([
  ["claude opus 5.5 high", "claude-opus-5-5-high"],
  ["claude opus 5.5 medium", "claude-opus-5-5-medium"],
  ["claude opus 5.5 low", "claude-opus-5-5-low"],
  ["claude opus 4.6 high", "claude-opus-4-6-high"],
  ["claude opus 4.6 medium", "claude-opus-4-6-medium"],
  ["claude sonnet 5.5 high", "claude-sonnet-5-5-high"],
  ["claude sonnet 5.5 medium", "claude-sonnet-5-5-medium"],
  ["claude sonnet 5.5 low", "claude-sonnet-5-5-low"],
  ["gemini 4 neon xhigh", "gemini-4-neon-xhigh"],
  ["gemini 4 neon high", "gemini-4-neon-high"],
  ["gemini 4 neon medium", "gemini-4-neon-medium"],
  ["gemini 4 neon low", "gemini-4-neon-low"],
  ["gemini 4 carbon xhigh", "gemini-4-carbon-xhigh"],
  ["gemini 4 carbon high", "gemini-4-carbon-high"],
  ["gemini 4 carbon medium", "gemini-4-carbon-medium"],
  ["gemini helium xhigh", "gemini-helium-xhigh"],
  ["gemini helium high", "gemini-helium-high"],
  ["gemini helium medium", "gemini-helium-medium"],
  ["gemini helium low", "gemini-helium-low"],
  ["gemini 4 hydrogen high", "gemini-4-hydrogen-high"],
  ["gemini 4 hydrogen medium", "gemini-4-hydrogen-medium"],
  ["gemini 4 hydrogen low", "gemini-4-hydrogen-low"],
  ["gpt 6.3 astra xhigh", "gpt-6.3-astra-xhigh"],
  ["gpt 6.3 astra high", "gpt-6.3-astra-high"],
  ["gpt 6.3 astra medium", "gpt-6.3-astra-medium"],
  ["gpt 6.3 astra low", "gpt-6.3-astra-low"],
  ["gpt 6.2 sol xhigh", "gpt-6.2-sol-xhigh"],
  ["gpt 6.2 sol high", "gpt-6.2-sol-high"],
  ["gpt 6.2 sol medium", "gpt-6.2-sol-medium"],
  ["gpt 6.2 sol low", "gpt-6.2-sol-low"],
]);

const SWARM_MONITOR_HYGIENE_BLOCK =
  "\n\n[SWARM MONITOR HYGIENE] Schedule at most ONE cron job (check manage_task list first; never stack duplicate crons) and cancel/exit cleanly once active workers finish.";

const AST_GRAPH_CLI_SNIPPET =
  "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline|symbol|refs|search|blast|tests <targets...> --workspace <your-worktree-cwd>";

function buildSwarmWorkerHygieneBlock(rawBrief) {
  const hasAstGraphCli = /ast-graph[\/\\]dist[\/\\]cli\.js/i.test(String(rawBrief || ""));
  const line2 = hasAstGraphCli
    ? "(2) Monolith reads & AST batching: batch multiple targets into ONE ast-graph outline call (never chain separate outline commands) and use a single <=800-line read_file on >250-line files (never <250-line slices, sed -n, or rg)."
    : `(2) Code nav & monolith reads: use \`${AST_GRAPH_CLI_SNIPPET}\` (batch targets in ONE call; never chain separate outline commands) instead of grep/sed/cat, then a single <=800-line read_file on >250-line files (never <250-line slices, sed -n, or rg).`;
  return (
    "\n\n[SWARM WORKER HYGIENE] (1) Scope budget: <=65 turns (hard ceiling 80) — finish your deliverable, run targeted tests, post a <=15-line summary, and stop.\n" +
    `${line2}\n` +
    "(3) Command & task hygiene: native swarm workers do not run plugin hooks — prefix git/npm/npx/cargo/vitest/pytest/go commands with `rtk` (e.g., `rtk git status`, `rtk cargo test`), pipe other verbose build/test/Godot logs (> /tmp/w.log 2>&1; __ec=$?; tail -n 60 /tmp/w.log; exit $__ec), and use WaitMsBeforeAsync: 10000 + NotificationTimeoutSeconds with reactive wakeup (no manage_task(status) polling loops).\n" +
    "(4) Isolated worktree: in an isolated share/branch workspace, work strictly inside your own `$PWD` checkout (running `node tools/worktree-bootstrap.mjs` if present and passing `--workspace \"$PWD\"` to `ast-graph`) rather than editing a parent `.worktrees/<slug>` path directly."
  );
}

function buildSelfSubagentHygieneBlock(rawPrompt) {
  const hasAstGraphCli = /ast-graph[\/\\]dist[\/\\]cli\.js/i.test(String(rawPrompt || ""));
  const navLine = hasAstGraphCli
    ? "(1) Batch multiple files in ONE ast-graph outline call (never chain separate outline commands) and read up to 800 contiguous lines in ONE read_file call on >250-line monoliths (never <250-line slicing loops or re-reading unedited ranges)."
    : `(1) Use \`${AST_GRAPH_CLI_SNIPPET}\` (batch targets in ONE call) and read up to 800 contiguous lines in ONE read_file call on >250-line monoliths (never <250-line slicing loops or re-reading unedited ranges).`;
  return (
    "\n\n[SUBAGENT HYGIENE] " +
    `${navLine} ` +
    "(2) Pipe verbose build/test/Godot logs (> /tmp/w.log 2>&1; __ec=$?; tail -n 60 /tmp/w.log; exit $__ec) and read exact current lines before multi-edit calls. " +
    "(3) Isolated worktree (`Workspace: \"share\"` / `\"branch\"`): operate strictly inside your own `$PWD` checkout (run `node tools/worktree-bootstrap.mjs` if present and pass `--workspace \"$PWD\"` to `ast-graph`) rather than mutating a parent `.worktrees/<slug>` directory via absolute paths."
  );
}

const VERIFY_LABEL_CORE =
  "(?:verify(?:[ \\t]+(?:command|cmd|step|check))?|verification(?:[ \\t]+(?:command|cmd|step|check))?|test(?:ing)?[ \\t]+(?:command|cmd|check|step)|check(?:[ \\t]+command)?)";
const MARKDOWN_HEADING_RE = /^#{1,6}(?:\s|$)/;
const DO_NOT_TOUCH_LABEL_CORE =
  "(?:do[ \\t-]+not[ \\t-]+touch|don['’]?t[ \\t-]+touch)(?:[ \\t]+(?:files?|paths?|modules?|dirs?|directories|list))?(?:[ \\t]*\\([^)\\r\\n]*\\))?";
const DO_NOT_TOUCH_HEADING_PREFIX_RE = new RegExp(
  `^[ \\t]*#{1,6}[ \\t]+(?:(?:[-*>]|\\d+[.)])[ \\t]+)?(?:\\*{1,2}|_{1,2}|\`)?${DO_NOT_TOUCH_LABEL_CORE}\\b(?:\\*{1,2}|_{1,2}|\`|[ \\t:])*`,
  "i"
);
const DO_NOT_TOUCH_STANDALONE_HEADER_RE = new RegExp(
  `^[ \\t]*(?:(?:[-*>]|\\d+[.)])[ \\t]+)?(?:\\*{1,2}|_{1,2}|\`)${DO_NOT_TOUCH_LABEL_CORE}(?:\\*{1,2}|_{1,2}|\`)[ \\t]*:?[ \\t]*$`,
  "i"
);
const DO_NOT_TOUCH_KIND_RE = /^(?:do[ \t-]+not[ \t-]+touch|don['’]?t[ \t-]+touch)\b/i;
const NEXT_WORK_ORDER_SECTION_CORE = `(?:scope|stop[ \\t-]+rule|goal|objective|tasks?|deliverables?|instructions?|execution(?:[ \\t]+rules)?|steps?|plan|acceptance[ \\t]+criteria|workspace|code[ \\t]+navigation|${VERIFY_LABEL_CORE})`;
const LINE_NEXT_SECTION_STANDALONE_RE = new RegExp(
  `^[ \\t]*(?:(?:[-*>]|\\d+[.)])[ \\t]+)?(?:\\*{1,2}|_{1,2}|\`)${NEXT_WORK_ORDER_SECTION_CORE}(?:\\*{1,2}|_{1,2}|\`)[ \\t]*$`,
  "i"
);
const LINE_STOP_RULE_SENTENCE_RE =
  /^[ \t]*(?:(?:[-*>]|\d+[.)])[ \t]+)?(?:\*{1,2}|_{1,2})?stop\s+(?:after|at|on|if)\b/i;
const INLINE_WORK_ORDER_SECTION_RE = new RegExp(
  `(?:^[ \\t]*|(?:[.!?;|][ \\t]+|[ \\t]+(?:—|--)[ \\t]+))(?:(?:[-*>]|\\d+[.)])[ \\t]*|#{1,6}[ \\t]+)?(?:\\*{1,2}|_{1,2}|\`)?(?<kind>${DO_NOT_TOUCH_LABEL_CORE}|${NEXT_WORK_ORDER_SECTION_CORE})(?:[ \\t]*:(?:\\*{1,2}|_{1,2}|\`)?|(?:\\*{1,2}|_{1,2}|\`)[ \\t]*:)[ \\t]*`,
  "gi"
);
const CODE_FENCE_LINE_RE = /^(?:`{3,}|~{3,})/;
const MARKDOWN_HR_LINE_RE = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const UNORDERED_LIST_ITEM_RE = /^[ \t]*[-*+•][ \t]+/;
const ORDERED_LIST_ITEM_RE = /^[ \t]*\d+[.)][ \t]+/;

function getLineIndentWidth(line) {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

function getListKind(line) {
  if (MARKDOWN_HR_LINE_RE.test(line.trim())) return "none";
  if (UNORDERED_LIST_ITEM_RE.test(line)) return "unordered";
  if (ORDERED_LIST_ITEM_RE.test(line)) return "ordered";
  return "none";
}

export function stripDoNotTouchSections(raw) {
  const text = String(raw || "");
  if (!text) return "";
  const lines = text.split(/\r?\n/);
  const kept = [];
  let inDoNotTouch = false;
  let dntInline = false;
  let dntBaseIndent = 0;
  let dntListKind = "none";
  let dntSawBody = false;
  let dntSawBlankAfterBody = false;
  let dntInFence = false;

  const resetDnt = () => {
    inDoNotTouch = false;
    dntInline = false;
    dntBaseIndent = 0;
    dntListKind = "none";
    dntSawBody = false;
    dntSawBlankAfterBody = false;
    dntInFence = false;
  };

  const enterDnt = ({ inline, baseIndent, listKind }) => {
    inDoNotTouch = true;
    dntInline = inline;
    dntBaseIndent = baseIndent;
    dntListKind = listKind;
    dntSawBody = inline;
    dntSawBlankAfterBody = false;
    dntInFence = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    let line = rawLine;
    const trimmed = line.trim();

    if (!trimmed) {
      if (inDoNotTouch) {
        if (!dntInFence) {
          if (dntInline) {
            resetDnt();
            kept.push(line);
          } else if (dntSawBody) {
            dntSawBlankAfterBody = true;
          }
        }
      } else {
        kept.push(line);
      }
      continue;
    }

    if (inDoNotTouch && CODE_FENCE_LINE_RE.test(trimmed)) {
      if (dntInFence) {
        dntInFence = false;
        dntSawBody = true;
        continue;
      }
      const isIndented = getLineIndentWidth(rawLine) > dntBaseIndent;
      if (dntInline && dntSawBody && !isIndented) {
        resetDnt();
      } else if (lines.slice(i + 1).some((l) => CODE_FENCE_LINE_RE.test(l.trim()))) {
        dntInFence = true;
        dntSawBody = true;
        continue;
      }
    }

    if (inDoNotTouch && dntInFence) {
      dntSawBody = true;
      continue;
    }

    let enteredOnThisLine = false;

    if (MARKDOWN_HEADING_RE.test(trimmed)) {
      if (DO_NOT_TOUCH_HEADING_PREFIX_RE.test(line)) {
        const remainder = line.replace(DO_NOT_TOUCH_HEADING_PREFIX_RE, "");
        if (!remainder.trim()) {
          enterDnt({
            inline: false,
            baseIndent: getLineIndentWidth(rawLine),
            listKind: "none",
          });
          continue;
        }
        enterDnt({
          inline: true,
          baseIndent: getLineIndentWidth(rawLine),
          listKind: "none",
        });
        enteredOnThisLine = true;
        line = remainder;
      } else {
        resetDnt();
      }
    } else if (DO_NOT_TOUCH_STANDALONE_HEADER_RE.test(line)) {
      enterDnt({
        inline: false,
        baseIndent: getLineIndentWidth(rawLine),
        listKind: getListKind(rawLine),
      });
      continue;
    } else if (inDoNotTouch) {
      if (
        LINE_NEXT_SECTION_STANDALONE_RE.test(line) ||
        LINE_STOP_RULE_SENTENCE_RE.test(line) ||
        (dntSawBody && MARKDOWN_HR_LINE_RE.test(trimmed))
      ) {
        resetDnt();
      } else {
        const indent = getLineIndentWidth(rawLine);
        const listKind = getListKind(rawLine);
        const isIndented = indent > dntBaseIndent;
        const isListItem = listKind !== "none";

        if (dntInline) {
          const isContinuation = isIndented || (isListItem && dntListKind === "none");
          if (!isContinuation) {
            resetDnt();
          }
        } else if (dntSawBlankAfterBody) {
          if (
            !isIndented &&
            (!isListItem || (dntListKind === "ordered" && listKind === "ordered"))
          ) {
            resetDnt();
          }
        } else if (!isIndented && dntListKind === "ordered" && listKind === "ordered") {
          resetDnt();
        }
      }
    }

    INLINE_WORK_ORDER_SECTION_RE.lastIndex = 0;
    const matches = Array.from(line.matchAll(INLINE_WORK_ORDER_SECTION_RE));
    if (matches.length === 0) {
      if (!inDoNotTouch) {
        kept.push(line);
      } else if (!enteredOnThisLine) {
        dntSawBody = true;
      }
      continue;
    }

    let cursor = 0;
    let out = "";
    for (let mIdx = 0; mIdx < matches.length; mIdx++) {
      const m = matches[mIdx];
      if (!inDoNotTouch && m.index > cursor) {
        out += line.slice(cursor, m.index);
      }
      const kind = m.groups?.kind || "";
      if (DO_NOT_TOUCH_KIND_RE.test(kind)) {
        const afterLabelIdx = m.index + m[0].length;
        const nextIdx = mIdx + 1 < matches.length ? matches[mIdx + 1].index : line.length;
        const inlineSegment = line.slice(afterLabelIdx, nextIdx).trim();
        if (!inDoNotTouch) {
          const startsAtLineBegin =
            !enteredOnThisLine && rawLine.slice(0, m.index).trim().length === 0;
          enterDnt({
            inline: inlineSegment.length > 0,
            baseIndent: getLineIndentWidth(rawLine),
            listKind: startsAtLineBegin ? getListKind(m[0]) : "none",
          });
        } else if (!dntInline) {
          if (inlineSegment.length > 0) {
            dntSawBody = true;
          }
        } else {
          dntInline = inlineSegment.length > 0;
          if (dntInline) {
            dntSawBody = true;
          }
        }
        cursor = afterLabelIdx;
      } else {
        resetDnt();
        cursor = m.index;
      }
    }
    if (!inDoNotTouch && cursor < line.length) {
      out += line.slice(cursor);
    }
    if (out) {
      kept.push(out);
    }
  }

  return kept.join("\n");
}

const SPATIAL_BUILDER_DOMAIN_RE =
  /(?:^|[^a-z0-9_])\.gdshader\b|\b(?:bmesh|blender|bpy|\.gdshader|gdshaderinc|quaternion|swept[-_ ]?obb|rig[-_ ]?kinematics|lightmap|3d[-_ ]?kinematic|uv2)\b/i;

function isSpatialBuilderWork(...parts) {
  for (const p of parts) {
    if (typeof p === "string" && p) {
      const stripped = stripDoNotTouchSections(p);
      if (stripped && SPATIAL_BUILDER_DOMAIN_RE.test(stripped)) {
        return true;
      }
    }
  }
  return false;
}

const FRONTIER_SWARM_MODEL_RE = /(?:^|[-_\s])(?:neon|opus|sonnet|carbon|argon|pro|astra|sol|gpt)(?:$|[-_\s0-9])/i;
const EXECUTOR_MODEL_RE = /(?:^|[-_\s./:])(?:helium|hydrogen|flash|haiku|mini|nano)(?:$|[-_\s./:\d])/i;
const NON_FRONTIER_CRITIC_MODEL_RE = /(?:^|[-_\s./:])(?:helium|hydrogen|flash|haiku|sonnet|mini|nano|lite)(?:$|[-_\s./:\d])/i;
const LEGACY_GEMINI_CRITIC_RE = /(?:^|[-_\s./:])gemini[-_.\s]?(?:1|2|3)(?:[-_.\s]|$)/i;
const ORCHESTRATOR_MODEL_RE = /(?:^|[-_\s./:])(?:orchestrator|coordinator)(?:$|[-_\s./:\d])/i;

function isNonFrontierCriticModel(model) {
  const s = String(model || "").trim();
  if (!s) return false;
  return (
    isDisallowedAlias(s) ||
    isBelowFloorModel(s) ||
    NON_FRONTIER_CRITIC_MODEL_RE.test(s) ||
    ORCHESTRATOR_MODEL_RE.test(s) ||
    LEGACY_GEMINI_CRITIC_RE.test(s)
  );
}
const INLINE_VERIFY_LABEL_RE = new RegExp(
  `(?:^[ \\t]*|[.!?;][ \\t]+)(?:(?:[-*>]|\\d+[.)])[ \\t]*|#{1,6}[ \\t]+)?(?:\\*{1,2}|_{1,2}|\`)?${VERIFY_LABEL_CORE}(?:[ \\t]*:(?:\\*{1,2}|_{1,2}|\`)?|(?:\\*{1,2}|_{1,2}|\`)?[ \\t]*:)[ \\t]*`,
  "gi"
);
const HEADING_VERIFY_RE = new RegExp(
  `^[ \\t]*#{1,6}[ \\t]+(?:\\*{1,2}|_{1,2}|\`)?${VERIFY_LABEL_CORE}(?:\\*{1,2}|_{1,2}|\`)?[ \\t]*$`,
  "i"
);
const WORK_ORDER_FIELD_HEADER_RE =
  /^(?:\*{1,2}|_{1,2}|`)?(?:scope|do[ \t]+not[ \t]+touch|stop[ \t]+rule|files?|goal|context|notes?|output|deliverable|verify(?:[ \t]+(?:command|cmd|step|check))?|verification(?:[ \t]+(?:command|cmd|step|check))?|test(?:ing)?[ \t]+(?:command|cmd|check|step)|check(?:[ \t]+command)?)(?:[ \t]*:(?:\*{1,2}|_{1,2}|`)?|(?:\*{1,2}|_{1,2}|`)?[ \t]*:)/i;
const PLACEHOLDER_VERIFY_RE =
  /^(?:none|n\/a|na|tbd|todo|null|skip|nothing|unknown|<[^>]+>|\[[^\]]+\]|\.{2,}|_+|-+)$/i;
const STOP_RULE_SENTENCE_RE = /^stop\s+(?:after|at|on|if)\b/i;
const OPENING_CODE_FENCE_RE = /^(?:`{3,}|~{3,})[ \t]*[A-Za-z0-9_.+-]*[ \t]*$/;
const ULTRA_EXPENSIVE_CRITIC_PARENT_RE = /\b(?:carbon|neon\s+xhigh)\b/i;
const PENDING_ROOT_EDIT_TTL_MS = 300_000;
const PENDING_SWARM_ADD_TTL_MS = 120_000;
const MONITOR_NAME_RE = /^monitor(?:[-_](?:r?\d+))?$/i;

function cleanVerifyValue(raw) {
  return String(raw || "")
    .replace(/^(?:\*{1,2}|_{1,2}|`|[ \t])+/, "")
    .replace(/(?:\*{1,2}|_{1,2}|`|[.,;]|[ \t])+$/, "")
    .trim();
}

function isValidVerifyValue(raw, { allowListPrefix = false } = {}) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  if (CODE_FENCE_LINE_RE.test(trimmed) || MARKDOWN_HEADING_RE.test(trimmed)) return false;
  const candidate = allowListPrefix
    ? trimmed.replace(/^(?:[-*>]|\d+[.)])[ \t]+/, "").trim()
    : trimmed;
  if (!candidate) return false;
  if (CODE_FENCE_LINE_RE.test(candidate) || MARKDOWN_HEADING_RE.test(candidate)) return false;
  if (WORK_ORDER_FIELD_HEADER_RE.test(candidate)) return false;
  const val = cleanVerifyValue(candidate);
  if (val.length < 2) return false;
  if (PLACEHOLDER_VERIFY_RE.test(val)) return false;
  if (WORK_ORDER_FIELD_HEADER_RE.test(val)) return false;
  if (STOP_RULE_SENTENCE_RE.test(val)) return false;
  return true;
}

function hasBuilderVerifyField(prompt) {
  const text = String(prompt || "");
  if (!text.trim()) return false;
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let isBlockLabel = false;

    const inlineMatches = Array.from(line.matchAll(INLINE_VERIFY_LABEL_RE));
    if (inlineMatches.length > 0) {
      for (let mIdx = 0; mIdx < inlineMatches.length; mIdx++) {
        const m = inlineMatches[mIdx];
        const start = m.index + m[0].length;
        const end = mIdx + 1 < inlineMatches.length ? inlineMatches[mIdx + 1].index : line.length;
        const rest = line.slice(start, end).trim();
        if (rest) {
          if (isValidVerifyValue(rest, { allowListPrefix: false })) {
            return true;
          }
        } else if (mIdx === inlineMatches.length - 1) {
          isBlockLabel = true;
        }
      }
    } else if (HEADING_VERIFY_RE.test(line)) {
      isBlockLabel = true;
    }

    if (!isBlockLabel) continue;

    let j = i + 1;
    while (j < lines.length && !lines[j].trim()) {
      j += 1;
    }
    if (j >= lines.length) continue;

    let inFence = false;
    if (OPENING_CODE_FENCE_RE.test(lines[j].trim())) {
      inFence = true;
      j += 1;
      while (j < lines.length && !lines[j].trim()) {
        j += 1;
      }
      if (j >= lines.length) continue;
    }

    if (isValidVerifyValue(lines[j], { allowListPrefix: !inFence })) {
      return true;
    }
  }
  return false;
}

function resolveCriticCapModel(cfg, snapshot) {
  const rawDesired = cfg.defaultSubagentCriticModel || "Gemini Neon (High)";
  const desired = isNonFrontierCriticModel(rawDesired) ? "Gemini Neon (High)" : rawDesired;
  const catalog = Array.isArray(snapshot?.models) ? snapshot.models : [];
  if (catalog.length === 0) return desired;
  const candidates = [desired, "Gemini Neon (High)", "Gemini 4 Neon (High)", "gemini-4-neon-high"];
  for (const cand of candidates) {
    const ck = normalizeModelKey(cand);
    const hit = catalog.find(
      (m) => normalizeModelKey(m.slug) === ck || normalizeModelKey(m.display) === ck
    );
    if (hit && hit.display && !isNonFrontierCriticModel(hit.slug) && !isNonFrontierCriticModel(hit.display)) {
      return hit.display;
    }
  }
  return null;
}

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isExplicitSubagentAllowed(cfg, payload) {
  const tx = String(payload?.transcriptPath || "");
  // Never emit explicit display names on known alias-only CLI/IDE surfaces, even if configured "explicit".
  if (/antigravity-(?:cli|ide)(?:[/\\]|$)/i.test(tx)) {
    return false;
  }
  const mode = cfg.subagentModelMode || "auto";
  if (mode === "alias") return false;
  if (mode === "explicit") return true;
  // In "auto", emit explicit display names only for recognized Antigravity App paths;
  // default safely to alias-only ("inherit") when transcriptPath is missing or unrecognized.
  return /(?:^|[/\\])\.gemini[/\\]antigravity(?:[/\\]|$)/i.test(tx);
}

function hashText(raw) {
  return crypto.createHash("sha256").update(String(raw || "")).digest("hex").slice(0, 16);
}

/**
 * POSIX left-to-right canonical path resolution (like `realpath -m`).
 * Resolves symlinks (including dangling targets) BEFORE collapsing `..`, so
 * `linkdir/../missing` (where `linkdir -> /other/subdir`) resolves to `/other/missing`.
 */
function resolveCanonicalPath(rawPath, cwd) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  const sepRe = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  const combined = path.isAbsolute(s) ? s : `${path.resolve(cwd || process.cwd())}${path.sep}${s}`;
  let root = path.parse(combined).root;
  let cur = root;
  const queue = combined.slice(root.length).split(sepRe);
  let hops = 0;
  const MAX_SYMLINK_HOPS = 40;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, seg);
    if (hops < MAX_SYMLINK_HOPS) {
      try {
        const lst = fs.lstatSync(next);
        if (lst.isSymbolicLink()) {
          const target = fs.readlinkSync(next);
          hops += 1;
          if (path.isAbsolute(target)) {
            root = path.parse(target).root;
            cur = root;
            queue.unshift(...target.slice(root.length).split(sepRe));
          } else {
            queue.unshift(...target.split(sepRe));
          }
          continue;
        }
      } catch {
        // segment does not exist; preserve lexical segment on top of canonical prefix
      }
    }
    cur = next;
  }
  return cur;
}

function resolvePayloadPath(rawPath, cwd) {
  return resolveCanonicalPath(rawPath, cwd);
}

function isInsideDir(targetPath, dirPath) {
  if (!targetPath || !dirPath) return false;
  const t = resolveCanonicalPath(targetPath);
  const d = resolveCanonicalPath(dirPath);
  return t === d || t.startsWith(`${d}${path.sep}`);
}

function isCodeFilePath(filePath) {
  if (!filePath) return false;
  const lower = filePath.toLowerCase();
  if (NON_CODE_EXTS.some((ext) => lower.endsWith(ext))) return false;
  return CODE_EXT_RE.test(lower);
}

function formatLowQuotaNotice(evaluated, opts = {}) {
  const summary = evaluated.announcements.map(formatQuotaEntry).join("; ");
  const lines = [`[GUARDRAIL: QUOTA] ${summary}.`];
  const eligible = formatAvailableBucketsList(evaluated, {
    includeBelowFloor: false,
    includeModels: true,
  });
  if (eligible) {
    lines.push(`Available buckets:\n${eligible}`);
  }
  const belowFloor = formatAvailableBucketsList(evaluated, {
    onlyBelowFloor: true,
    includeModels: true,
  });
  if (belowFloor) {
    lines.push(`Below floor (do not route):\n${belowFloor}`);
  }
  const footer = [
    opts.bucketsPath ? `Saved local bucket list to ${opts.bucketsPath}.` : "",
    opts.includeSwitchHint ? "Switch via /model or use compact scopes." : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (footer) {
    lines.push(footer);
  }
  return lines.join("\n");
}

function formatRedBucketAdvice(group, evaluated, opts = {}) {
  const pct = Math.round((group.worst.bucket.remainingFraction ?? 0) * 100);
  const reset =
    group.worst.remainingMs != null ? ` (resets in ${formatDurationShort(group.worst.remainingMs)})` : "";
  const eligible = formatAvailableBucketsList(evaluated, {
    excludeGroupName: group.name,
    includeBelowFloor: false,
    includeModels: true,
  });
  const belowFloor = formatAvailableBucketsList(evaluated, {
    excludeGroupName: group.name,
    onlyBelowFloor: true,
    includeModels: true,
  });
  let msg = `Quota bucket "${sanitizeInline(group.name)}" is RED at ${pct}%${reset}.`;
  if (eligible) {
    msg += ` Available alternate buckets:\n${eligible}`;
  }
  if (belowFloor) {
    msg += `\nBelow floor (do not route):\n${belowFloor}`;
  }
  if (opts.bucketsPath) {
    msg += `\nSaved local bucket list to ${opts.bucketsPath}.`;
  }
  return msg;
}

function loadEvaluatedQuota(cfg, state, opts = {}) {
  if (isDisabled(cfg, "quota-governor")) return { snapshot: null, evaluated: null, bucketsPath: null };
  const nowMs = opts.nowMs ?? Date.now();
  const snapshot =
    opts.quotaSnapshot !== undefined
      ? opts.quotaSnapshot
      : readQuotaSnapshot(cfg, {
          statePath: opts.quotaStatePath,
          skipRefresh: opts.skipQuotaRefresh,
          nowMs: opts.nowMs,
        });
  if (!snapshot) return { snapshot: null, evaluated: null, bucketsPath: null };
  const evaluated = evaluateSnapshot(
    snapshot,
    state.quotaBucketStates || {},
    nowMs,
    state.quotaAnnouncedStates || {}
  );
  const canPersistBuckets =
    opts.persistBuckets === true ||
    opts.quotaSnapshot === undefined ||
    opts.quotaStatePath !== undefined ||
    opts.quotaBucketsPath !== undefined;
  let bucketsPath = null;
  if (canPersistBuckets) {
    const savedPath = saveLocalAvailableBuckets(snapshot, evaluated, {
      statePath: opts.quotaStatePath,
      bucketsPath: opts.quotaBucketsPath,
      nowMs,
      force: false,
      updateIfExists: true,
    });
    if (evaluated.nonGreen.length > 0) {
      bucketsPath = savedPath;
    }
  }
  return { snapshot, evaluated, bucketsPath };
}

function isSwarmMonitorAssignment(rawName, rawBrief) {
  const cleanName = String(rawName || "").trim();
  if (MONITOR_NAME_RE.test(cleanName)) {
    return true;
  }
  const text = String(rawBrief || "");
  if (!text) return false;
  const roleRe =
    /\b(?:you\s+are\s+the\s+(?:swarm[-_\s]+)?monitor|your\s+role\s+is\s+(?:the\s+)?(?:swarm[-_\s]+)?monitor|role\s*:\s*(?:the\s+)?(?:swarm[-_\s]+)?monitor)\b/gi;
  let m;
  while ((m = roleRe.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, m.index - 32), m.index);
    if (
      !/\b(?:not|never|don't|dont|neither|nor)\s*$/i.test(prefix) &&
      !/\b(?:do\s+not|are\s+not|is\s+not)\b[^.\n]*$/i.test(prefix)
    ) {
      return true;
    }
  }
  return false;
}

function normalizeSwarmModelName(rawModel) {
  if (typeof rawModel !== "string") return "";
  const trimmed = rawModel.trim();
  if (!trimmed) return "";
  const lookupKey = trimmed.toLowerCase().replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
  if (SWARM_DISPLAY_MODELS.has(lookupKey)) {
    return SWARM_DISPLAY_MODELS.get(lookupKey);
  }
  return trimmed;
}

function suggestSwarmWorkerSlug(rawName, maxLen) {
  let slug = String(rawName || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-_]+$/, "");
  if (slug.startsWith("coordinator-")) {
    slug = slug.slice("coordinator-".length).replace(/^[^a-z0-9]+/, "").replace(/[-_]+$/, "");
  }
  if (!slug || slug === "all" || slug === "coordinator") {
    slug = "worker";
  }
  if (slug.length > maxLen) {
    slug = slug.slice(0, maxLen).replace(/[-_]+$/, "");
  }
  if (!slug || slug === "all" || slug === "coordinator" || slug.startsWith("coordinator-")) {
    slug = "worker".slice(0, maxLen).replace(/[-_]+$/, "");
  }
  return slug;
}

function getSwarmRequestedCount(args) {
  const tasksCount = Array.isArray(args?.tasks) && args.tasks.length > 0 ? args.tasks.length : 0;
  const rawN = Number(args?.n);
  const nCount = Number.isFinite(rawN) && rawN > 1 ? Math.floor(rawN) : 0;
  return Math.max(tasksCount, nCount, 1);
}

function expandSwarmWorkerNames(rawName, args, maxExpand = 128) {
  const clean = String(rawName || "").trim();
  if (!clean) return [];
  const tasksCount = Array.isArray(args?.tasks) && args.tasks.length > 0 ? args.tasks.length : 0;
  const rawN = Number(args?.n);
  const nCount = Number.isFinite(rawN) && rawN > 1 ? Math.floor(rawN) : 0;
  const shardCount = Math.max(tasksCount, nCount);
  if (shardCount > 0) {
    if (shardCount > maxExpand) return null; // caller uses requestedCount without huge allocation
    return Array.from({ length: shardCount }, (_, i) => `${clean}-${i + 1}`);
  }
  return [clean];
}

function getModelBucketState(snapshot, evaluated, modelRef) {
  if (!snapshot || !evaluated || !modelRef) {
    return { group: null, state: "UNKNOWN", label: "unresolved" };
  }
  const group = findGroupForModel(snapshot, evaluated, modelRef);
  if (!group) {
    return { group: null, state: "UNKNOWN", label: "unresolved" };
  }
  return { group, state: group.worst.state, label: group.worst.state };
}

function isFinalModelUnsafe(modelRef) {
  const s = String(modelRef || "").trim();
  if (!s || s.toLowerCase() === "inherit") return false;
  return isBelowFloorModel(s) || isDisallowedAlias(s);
}

function isModelAvailableInCatalog(snapshot, modelRef) {
  const s = String(modelRef || "").trim();
  if (!s || isBelowFloorModel(s) || isDisallowedAlias(s)) return false;
  const catalog = Array.isArray(snapshot?.models) ? snapshot.models : [];
  if (catalog.length === 0) return true;
  const ck = normalizeModelKey(s);
  if (!ck) return false;
  const hit = catalog.find(
    (m) => normalizeModelKey(m?.slug) === ck || normalizeModelKey(m?.display) === ck
  );
  return Boolean(hit && !isBelowFloorModel(hit.slug) && !isBelowFloorModel(hit.display));
}

function modelRefsMatch(a, b, snapshot) {
  const ka = normalizeModelKey(a);
  const kb = normalizeModelKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const catalog = Array.isArray(snapshot?.models) ? snapshot.models : [];
  return catalog.some((m) => {
    const ks = normalizeModelKey(m?.slug);
    const kd = normalizeModelKey(m?.display);
    return (ks === ka || kd === ka) && (ks === kb || kd === kb);
  });
}

function isResolvedSpatialBuilderModel(resolved, spatialTarget, nonSpatialResolved, snapshot) {
  const s = String(resolved || "").trim();
  if (!s || s.toLowerCase() === "inherit") return false;
  if (!modelRefsMatch(s, spatialTarget, snapshot)) return false;
  const differsFromNonSpatial =
    !nonSpatialResolved || !modelRefsMatch(s, nonSpatialResolved, snapshot);
  const isHighTier = /\b(?:high|xhigh)\b/i.test(normalizeModelKey(s));
  return differsFromNonSpatial || isHighTier;
}

/**
 * Evaluate PreToolUse for swarm and invoke_subagent.
 */
export function handlePreSwarm(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  if (isDisabled(cfg, "swarm-process")) return { decision: "allow" };

  const cid = String(payload?.conversationId || "default").trim() || "default";
  return withStateLock(
    cid,
    () => handlePreSwarmLocked(payload, opts, cfg, cid),
    () => ({ decision: "ask", reason: "Guardrails state lock busy; confirm swarm/subagent request." })
  );
}

function handlePreSwarmLocked(payload, opts, cfg, cid) {
  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || payload?.tool_name || "").trim();
  const args = toolCall.args || payload?.tool_input || {};
  const nowMs = opts.nowMs ?? Date.now();
  const state = loadState(cid);
  let stateDirty = false;
  const { snapshot, evaluated, bucketsPath } = loadEvaluatedQuota(cfg, state, opts);

  const isInvokeSubagent =
    toolName === "invoke_subagent" ||
    (!toolName && ("TypeName" in args || "Model" in args || "Prompt" in args));
  if (isInvokeSubagent) {
    const typeName = String(args.TypeName || "").trim().toLowerCase();
    // Preserve built-in browser and image-generator tool defaults.
    if (typeName === "browser" || typeName === "image-generator") {
      return { decision: "allow" };
    }

    const rawModel = typeof args.Model === "string" ? args.Model.trim() : "";
    const rawLower = rawModel.toLowerCase();
    const parentModel = String(payload?.modelName || "").trim();
    const explicitAllowed = isExplicitSubagentAllowed(cfg, payload);

    // On known alias-only CLI/IDE surfaces (or when subagentModelMode === "alias"), reject
    // any explicit non-alias display name BEFORE defaulting/rewriting (even if below floor)
    // so callers are told to use `inherit` instead of getting a silent substitution.
    const txPath = String(payload?.transcriptPath || "");
    const isKnownAliasOnlySurface =
      /antigravity-(?:cli|ide)(?:[/\\]|$)/i.test(txPath) || cfg.subagentModelMode === "alias";
    if (rawModel && rawLower !== "inherit" && !isDisallowedAlias(rawModel) && isKnownAliasOnlySurface) {
      return {
        decision: "deny",
        reason: `Explicit subagent model "${rawModel}" is not supported on alias-only CLI/IDE surfaces. Omit \`Model\` or pass \`Model: "inherit"\` instead (switch the session model to change tier).`,
      };
    }

    // Only supply a default when Model is omitted, a disallowed alias, or below floor.
    // Preserve explicit eligible choices—including `inherit`—so the main agent has full
    // latitude to match model tier to task complexity and available quota.
    const shouldDefaultModel =
      !rawLower ||
      isDisallowedAlias(rawModel) ||
      isBelowFloorModel(rawModel);

    const overwrite = {};
    const reasons = [];

    if (typeName === "builder") {
      const prompt = String(args.Prompt || "");
      if (
        cfg.requireBuilderWorkOrder &&
        !isDisabled(cfg, "builder-work-order") &&
        !hasBuilderVerifyField(prompt)
      ) {
        return {
          decision: "deny",
          reason:
            "Builder Work Order is missing a nonempty verification field (`Verify:`, `Verification:`, `Test command:`, or `Check:`). Include Scope, Do not touch, an explicit verification command, and the 2-failure stop rule.",
        };
      }
      if (shouldDefaultModel) {
        const isSpatialBuilder = !rawLower && isSpatialBuilderWork(args.Role, prompt);
        const spatialTarget = cfg.defaultSubagentSpatialBuilderModel || "Gemini Helium (High)";
        const spatialAvailable =
          isSpatialBuilder && isModelAvailableInCatalog(snapshot, spatialTarget);
        const spatialProbe = spatialAvailable
          ? getModelBucketState(snapshot, evaluated, spatialTarget)
          : null;
        const stdProbe = getModelBucketState(snapshot, evaluated, cfg.defaultSubagentBuilderModel);
        const useSpatial =
          spatialAvailable && (spatialProbe.state === "GREEN" || spatialProbe.state === "UNKNOWN");
        const activeProbe = useSpatial ? spatialProbe : stdProbe;
        const effectiveState = activeProbe.state === "UNKNOWN" ? "GREEN" : activeProbe.state;
        const effectiveCfg = useSpatial
          ? { ...cfg, defaultSubagentBuilderModel: spatialTarget }
          : cfg;
        const resolved = resolveRoleModel({
          role: "builder",
          surface: "subagent",
          state: effectiveState,
          cfg: effectiveCfg,
          snapshot,
          explicitSubagentAllowed: explicitAllowed,
        });
        if (resolved && resolved !== args.Model) {
          const nonSpatialResolved = useSpatial
            ? resolveRoleModel({
                role: "builder",
                surface: "subagent",
                state: stdProbe.state === "UNKNOWN" ? "GREEN" : stdProbe.state,
                cfg,
                snapshot,
                explicitSubagentAllowed: explicitAllowed,
              })
            : resolved;
          const pinnedSpatial =
            useSpatial &&
            isResolvedSpatialBuilderModel(resolved, spatialTarget, nonSpatialResolved, snapshot);
          const resolvedProbe =
            resolved.toLowerCase() !== "inherit"
              ? getModelBucketState(snapshot, evaluated, resolved)
              : activeProbe;
          const statusLabel =
            resolvedProbe.state !== "UNKNOWN" ? resolvedProbe.label : activeProbe.label;
          overwrite.Model = resolved;
          reasons.push(
            pinnedSpatial
              ? `Pinned spatial/3D/shader builder subagent model to "${resolved}" (${statusLabel}).`
              : `Pinned builder subagent model to "${resolved}" (${statusLabel}).`
          );
        }
      }
    } else if (typeName === "scout" || typeName === "research") {
      if (shouldDefaultModel) {
        const probe = getModelBucketState(snapshot, evaluated, cfg.defaultSubagentScoutModel);
        const resolved = resolveRoleModel({
          role: "scout",
          surface: "subagent",
          state: probe.state === "UNKNOWN" ? "GREEN" : probe.state,
          cfg,
          snapshot,
          explicitSubagentAllowed: explicitAllowed,
        });
        if (resolved && resolved !== args.Model) {
          overwrite.Model = resolved;
          reasons.push(`Pinned ${typeName} subagent model to "${resolved}" (${probe.label}).`);
        }
      }
    } else if (typeName === "critic") {
      const rewroteNonFrontier = Boolean(rawModel && rawLower !== "inherit" && isNonFrontierCriticModel(rawModel));
      const criticInheritsParent = !rawModel || rawLower === "inherit" || rewroteNonFrontier;
      let capped = null;
      if (
        criticInheritsParent &&
        explicitAllowed &&
        parentModel &&
        !isNonFrontierCriticModel(parentModel) &&
        ULTRA_EXPENSIVE_CRITIC_PARENT_RE.test(normalizeModelKey(parentModel))
      ) {
        const candidate = resolveCriticCapModel(cfg, snapshot);
        if (candidate) {
          const parentBucket = getModelBucketState(snapshot, evaluated, parentModel);
          const capBucket = getModelBucketState(snapshot, evaluated, candidate);
          const parentSev = SEVERITY[parentBucket.state];
          const capSev = SEVERITY[capBucket.state];
          const capBucketWorse =
            (capBucket.state === "RED" && parentBucket.state !== "RED") ||
            (capSev !== undefined && parentSev !== undefined && capSev > parentSev);
          if (!capBucketWorse) {
            capped = candidate;
          }
        }
      }

      if (rewroteNonFrontier && capped) {
        overwrite.Model = capped;
        reasons.push(
          `Rewrote critic subagent model "${rawModel}" to "${capped}" (critic requires a frontier model and is capped from "${parentModel}").`
        );
      } else if (rewroteNonFrontier) {
        overwrite.Model = "inherit";
        reasons.push(
          `Rewrote critic subagent model "${rawModel}" to "inherit" (critic requires a frontier model, never lightweight, legacy Gemini <4, or orchestrator models).`
        );
      } else if (capped && capped !== args.Model) {
        overwrite.Model = capped;
        reasons.push(
          `Capped critic subagent model from "${parentModel}" to "${capped}" to avoid Carbon/XHigh critic overspend.`
        );
      }
    } else if (rawLower === "pro") {
      overwrite.Model = "inherit";
      reasons.push("Rewrote Model: 'pro' to 'inherit' per delegation policy.");
    } else if (isDisallowedAlias(rawModel) || isBelowFloorModel(rawModel)) {
      overwrite.Model = "inherit";
      reasons.push(`Rewrote Model: '${rawModel}' to 'inherit' to enforce the gemini-helium floor.`);
    }

    const rawPrompt = typeof args.Prompt === "string" ? args.Prompt : "";
    if (
      typeName === "self" &&
      rawPrompt.trim() &&
      !rawPrompt.includes("[SUBAGENT HYGIENE]") &&
      !rawPrompt.includes("[SWARM WORKER HYGIENE]")
    ) {
      overwrite.Prompt = `${rawPrompt.trimEnd()}${buildSelfSubagentHygieneBlock(rawPrompt)}`;
      reasons.push("Injected [SUBAGENT HYGIENE] monolith-read, AST-batching, and log-quarantine rules.");
    }

    const effectiveModel = overwrite.Model !== undefined ? overwrite.Model : rawModel;
    const inheritsParent = !effectiveModel || effectiveModel.toLowerCase() === "inherit";
    const resolvedFinalModel = inheritsParent ? parentModel : effectiveModel;

    // Final-decision floor guard: refuse if inherited or explicit final model is below floor
    // (or non-frontier for `critic`, which must never critique a frontier author on a lightweight model).
    if (inheritsParent && parentModel && isBelowFloorModel(parentModel)) {
      return {
        decision: "deny",
        reason: `Parent model "${parentModel}" is below the gemini-helium floor; cannot inherit for subagent. Switch the session model or pass an explicit Gemini Helium+ model.`,
      };
    }
    if (typeName === "critic" && inheritsParent && parentModel && isNonFrontierCriticModel(parentModel)) {
      return {
        decision: "deny",
        reason: `Parent model "${parentModel}" is not a frontier model; critic requires a frontier model (switch the session model or pass an explicit frontier model).`,
      };
    }
    if (!inheritsParent && isFinalModelUnsafe(effectiveModel)) {
      return {
        decision: "deny",
        reason: `Subagent model "${effectiveModel}" violates the gemini-helium floor and no permitted replacement was available.`,
      };
    }

    const { group } = getModelBucketState(snapshot, evaluated, resolvedFinalModel);
    let decision = "allow";
    if (group && group.worst.state === "RED") {
      decision = "ask";
      reasons.push(formatRedBucketAdvice(group, evaluated, { bucketsPath }));
    }

    if (decision !== "allow" || Object.keys(overwrite).length > 0) {
      return {
        decision,
        ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
        ...(Object.keys(overwrite).length > 0 ? { overwrite } : {}),
      };
    }
    return { decision: "allow" };
  }

  const isSwarm = toolName === "swarm" || (!toolName && typeof args.action === "string");
  if (!isSwarm) return { decision: "allow" };

  const action = String(args.action || "").trim();
  if (action !== "add" && action !== "model") {
    return { decision: "allow" };
  }

  const hasNameArg = typeof args.name === "string";
  const rawName = hasNameArg ? args.name : "";
  const rawBrief = typeof args.brief === "string" ? args.brief : "";

  if (action === "add" && hasNameArg) {
    const tasksCount = Array.isArray(args.tasks) && args.tasks.length > 0 ? args.tasks.length : 0;
    const rawN = Number(args.n);
    const nCount = Number.isFinite(rawN) && rawN > 1 ? Math.floor(rawN) : 0;
    const shardCount = Math.max(tasksCount, nCount);
    const suffixLen = shardCount > 0 ? `-${shardCount}`.length : 0;
    const maxLen = 24 - suffixLen;

    const validChars = /^[a-z0-9][a-z0-9_-]*$/.test(rawName);
    const isReserved = rawName === "all" || rawName === "coordinator" || /^coordinator-/.test(rawName);
    const tooLong = maxLen < 1 || rawName.length > maxLen;

    if (!validChars || isReserved || tooLong) {
      const suggested = suggestSwarmWorkerSlug(rawName, Math.max(1, maxLen));
      let detail;
      if (isReserved) {
        detail = `Worker name "${rawName}" is reserved (cannot be "all", "coordinator", or "coordinator-*").`;
      } else if (!validChars) {
        detail = `Worker name "${rawName}" is invalid (must match ^[a-z0-9][a-z0-9_-]*$, lowercase starting with a letter or digit).`;
      } else if (shardCount > 0) {
        detail = `Worker base name "${rawName}" is ${rawName.length} chars, exceeding max ${Math.max(0, maxLen)} chars once shard suffix "-${shardCount}" is appended (24-char total limit).`;
      } else {
        detail = `Worker name "${rawName}" is ${rawName.length} chars, exceeding the 24-char limit.`;
      }
      return {
        decision: "deny",
        reason: `${detail} Use a <=${Math.max(1, maxLen)}-char slug such as "${suggested}".`,
      };
    }
  }

  const overwrite = {};
  const reasons = [];
  let decision = "allow";

  const hasModelString = typeof args.model === "string";
  const trimmedInputModel = hasModelString ? args.model.trim() : "";
  let effectiveModel = hasModelString ? normalizeSwarmModelName(args.model) : "";
  if (hasModelString && trimmedInputModel && effectiveModel !== args.model) {
    overwrite.model = effectiveModel;
    reasons.push(`Normalized display model "${args.model}" to "${effectiveModel}".`);
  }

  const isMonitor = isSwarmMonitorAssignment(rawName, rawBrief);
  const probeBuilder = getModelBucketState(snapshot, evaluated, cfg.defaultSwarmBuilderModel);
  const probeBuilderTier = probeBuilder.state === "UNKNOWN" ? "GREEN" : probeBuilder.state;

  if (isMonitor) {
    const targetMonitorModel = resolveRoleModel({
      role: "monitor",
      surface: "swarm",
      state: probeBuilderTier,
      cfg,
      snapshot,
    });
    const mustRepinMonitor =
      !effectiveModel ||
      FRONTIER_SWARM_MODEL_RE.test(effectiveModel) ||
      isBelowFloorModel(effectiveModel) ||
      isDisallowedAlias(effectiveModel);
    if (mustRepinMonitor) {
      if (targetMonitorModel) {
        if (args.model !== targetMonitorModel) {
          overwrite.model = targetMonitorModel;
          reasons.push(`Pinned swarm monitor model to "${targetMonitorModel}".`);
        }
        effectiveModel = targetMonitorModel;
      } else if (effectiveModel && (isBelowFloorModel(effectiveModel) || isDisallowedAlias(effectiveModel))) {
        return {
          decision: "deny",
          reason: `Swarm monitor model "${effectiveModel}" violates the gemini-helium floor and no permitted replacement was found in the cached catalog.`,
        };
      }
    }
    if (action === "add" && typeof args.brief === "string" && !rawBrief.includes("[SWARM MONITOR HYGIENE]")) {
      overwrite.brief = `${rawBrief.trimEnd()}${SWARM_MONITOR_HYGIENE_BLOCK}`;
      reasons.push("Injected [SWARM MONITOR HYGIENE] single-cron directive.");
    }
  } else {
    const shouldReplaceFloor =
      effectiveModel && (isBelowFloorModel(effectiveModel) || isDisallowedAlias(effectiveModel));
    if ((action === "add" && !effectiveModel) || shouldReplaceFloor) {
      const swarmTasks = Array.isArray(args.tasks)
        ? args.tasks.filter((t) => typeof t === "string")
        : [];
      const isSpatialSwarm =
        action === "add" &&
        !effectiveModel &&
        isSpatialBuilderWork(rawName, rawBrief, ...swarmTasks);
      const spatialSwarmTarget = cfg.defaultSwarmSpatialBuilderModel || "gemini-helium-high";
      const spatialSwarmAvailable =
        isSpatialSwarm && isModelAvailableInCatalog(snapshot, spatialSwarmTarget);
      const spatialSwarmProbe = spatialSwarmAvailable
        ? getModelBucketState(snapshot, evaluated, spatialSwarmTarget)
        : null;
      const useSpatialSwarm =
        spatialSwarmAvailable &&
        (spatialSwarmProbe.state === "GREEN" || spatialSwarmProbe.state === "UNKNOWN");
      const activeSwarmProbe = useSpatialSwarm ? spatialSwarmProbe : probeBuilder;
      const activeSwarmTier = activeSwarmProbe.state === "UNKNOWN" ? "GREEN" : activeSwarmProbe.state;
      const effectiveSwarmCfg = useSpatialSwarm
        ? { ...cfg, defaultSwarmBuilderModel: spatialSwarmTarget }
        : cfg;
      const resolvedBuilder = resolveRoleModel({
        role: "builder",
        surface: "swarm",
        state: activeSwarmTier,
        cfg: effectiveSwarmCfg,
        snapshot,
      });
      if (resolvedBuilder) {
        if (resolvedBuilder !== args.model) {
          const nonSpatialSwarmResolved = useSpatialSwarm
            ? resolveRoleModel({
                role: "builder",
                surface: "swarm",
                state: probeBuilderTier,
                cfg,
                snapshot,
              })
            : resolvedBuilder;
          const pinnedSpatialSwarm =
            useSpatialSwarm &&
            isResolvedSpatialBuilderModel(
              resolvedBuilder,
              spatialSwarmTarget,
              nonSpatialSwarmResolved,
              snapshot
            );
          const resolvedSwarmProbe = getModelBucketState(snapshot, evaluated, resolvedBuilder);
          const swarmStatusLabel =
            resolvedSwarmProbe.state !== "UNKNOWN"
              ? resolvedSwarmProbe.label
              : activeSwarmProbe.label;
          overwrite.model = resolvedBuilder;
          reasons.push(
            shouldReplaceFloor
              ? `Replaced below-floor/alias swarm model "${effectiveModel}" with "${resolvedBuilder}".`
              : pinnedSpatialSwarm
                ? `Pinned omitted spatial/3D/shader swarm worker model to "${resolvedBuilder}" (${swarmStatusLabel}).`
                : `Pinned omitted swarm worker model to "${resolvedBuilder}" (${swarmStatusLabel}).`
          );
        }
        effectiveModel = resolvedBuilder;
      } else if (shouldReplaceFloor) {
        return {
          decision: "deny",
          reason: `Swarm worker model "${effectiveModel}" violates the gemini-helium floor and no permitted replacement was found in the cached catalog.`,
        };
      }
    }
    if (action === "add" && typeof args.brief === "string" && !rawBrief.includes("[SWARM WORKER HYGIENE]")) {
      overwrite.brief = `${rawBrief.trimEnd()}${buildSwarmWorkerHygieneBlock(rawBrief)}`;
      reasons.push("Injected [SWARM WORKER HYGIENE] scope, monolith-read, and log-quarantine rules.");
    }
  }

  // Final-decision floor guard for swarm (including inherited/omitted coordinator model).
  const isSwarmInherit = effectiveModel.toLowerCase() === "inherit";
  const coordinatorModel = String(payload?.modelName || "").trim();
  const finalSwarmModel = !effectiveModel || isSwarmInherit ? coordinatorModel : effectiveModel;
  if (effectiveModel && !isSwarmInherit && isFinalModelUnsafe(effectiveModel)) {
    return {
      decision: "deny",
      reason: `Swarm model "${effectiveModel}" violates the gemini-helium floor and no permitted replacement was available.`,
    };
  }
  if ((!effectiveModel || isSwarmInherit) && coordinatorModel && isBelowFloorModel(coordinatorModel)) {
    return {
      decision: "deny",
      reason: `Coordinator model "${coordinatorModel}" is below the gemini-helium floor; specify a Gemini Helium+ worker model.`,
    };
  }

  // Prune stale swarm reservations (orphan recovery).
  const freshPendingAdds = (state.pendingSwarmAdds || []).filter(
    (e) => e && Number.isFinite(e.ts) && nowMs - e.ts <= PENDING_SWARM_ADD_TTL_MS
  );
  if (freshPendingAdds.length !== (state.pendingSwarmAdds || []).length) {
    state.pendingSwarmAdds = freshPendingAdds;
    stateDirty = true;
  }

  let pendingReservation = null;
  if (!isMonitor && action === "add" && !isDisabled(cfg, "quota-governor")) {
    const targetInfo = getModelBucketState(snapshot, evaluated, finalSwarmModel);
    const isConstrained = targetInfo.state === "AMBER" || targetInfo.state === "RED";
    const cap = isConstrained ? cfg.maxSwarmWorkersAmber : cfg.maxSwarmWorkersGreen;
    const requestedCount = getSwarmRequestedCount(args);

    if (cap > 0) {
      const occupiedNames = new Set(state.activeSwarmWorkers || []);
      let overflowCount = 0;
      for (const ov of state.activeSwarmOverflow || []) {
        if (ov && Number.isFinite(ov.count) && ov.count > 0) overflowCount += ov.count;
      }
      for (const p of freshPendingAdds) {
        if (Array.isArray(p.names)) {
          for (const n of p.names) occupiedNames.add(n);
        } else if (Number.isFinite(p.count) && p.count > 0) {
          overflowCount += p.count;
        }
      }
      const currentTotal = occupiedNames.size + overflowCount;
      // Check requestedCount before expanding to prevent allocating huge arrays on uncapped `n`.
      const expanded = requestedCount <= Math.max(cap, 128) ? expandSwarmWorkerNames(rawName, args, Math.max(cap, 128)) : null;
      const added = expanded
        ? expanded.length > 0
          ? expanded.filter((n) => !occupiedNames.has(n)).length
          : 1
        : requestedCount;
      if (currentTotal + added > cap) {
        decision = "ask";
        reasons.push(
          `Swarm worker cap (${cap} in ${targetInfo.label}) would be exceeded (${currentTotal} active/reserved + ${added} new). Confirm or kill idle workers first.`
        );
      } else {
        pendingReservation = {
          id: String(toolCall.id || crypto.randomUUID()),
          baseName: String(rawName || "").trim(),
          count: expanded ? expanded.length : requestedCount,
          names: expanded,
          ts: nowMs,
        };
      }
    }
  }

  // Gate non-monitor add/model with `ask` when the target bucket is RED.
  if (!isMonitor && !isDisabled(cfg, "quota-governor")) {
    const { group } = getModelBucketState(snapshot, evaluated, finalSwarmModel);
    if (group && group.worst.state === "RED") {
      decision = "ask";
      reasons.push(formatRedBucketAdvice(group, evaluated, { bucketsPath }));
    }
  }

  // Reserve capacity atomically only when allowing the add (rejected asks never consume slots).
  if (decision === "allow" && pendingReservation) {
    state.pendingSwarmAdds.push(pendingReservation);
    stateDirty = true;
  }

  if (stateDirty) {
    saveState(cid, state);
  }

  if (decision !== "allow" || Object.keys(overwrite).length > 0) {
    return {
      decision,
      ...(reasons.length > 0 ? { reason: reasons.join(" ") } : {}),
      ...(Object.keys(overwrite).length > 0 ? { overwrite } : {}),
    };
  }
  return { decision: "allow" };
}

/**
 * Evaluate PostToolUse for swarm (reconcile pending reservations & track confirmed workers).
 */
export function handlePostSwarm(payload) {
  const args = payload?.toolCall?.args || {};
  const action = String(args.action || "").trim();
  if (action !== "add" && action !== "kill" && action !== "kill_all") return {};

  const cid = String(payload?.conversationId || "default").trim() || "default";
  return withStateLock(
    cid,
    () => {
      const state = loadState(cid);
      const active = new Set(state.activeSwarmWorkers || []);
      const callId = String(payload?.toolCall?.id || "");
      const baseName = String(args.name || "").trim();
      let dirty = false;

      if (action === "add" && Array.isArray(state.pendingSwarmAdds) && state.pendingSwarmAdds.length > 0) {
        let matchIdx = callId ? state.pendingSwarmAdds.findIndex((p) => p && p.id === callId) : -1;
        if (matchIdx < 0 && !callId && baseName) {
          matchIdx = state.pendingSwarmAdds.findIndex((p) => p && p.baseName === baseName);
        }
        if (matchIdx >= 0) {
          state.pendingSwarmAdds.splice(matchIdx, 1);
          dirty = true;
        }
      }

      if (!payload?.error) {
        if (action === "add") {
          if (!isSwarmMonitorAssignment(args.name, args.brief)) {
            const names = expandSwarmWorkerNames(args.name, args, 1024);
            if (names) {
              for (const n of names) {
                if (!active.has(n)) {
                  active.add(n);
                  dirty = true;
                }
              }
            } else {
              // Track oversized fan-outs (>1024) by shard range [1..reqCount] + killed indices.
              const reqCount = getSwarmRequestedCount(args);
              state.activeSwarmOverflow = state.activeSwarmOverflow || [];
              state.activeSwarmOverflow.push({
                base: baseName || "worker",
                maxIndex: reqCount,
                count: reqCount,
                killed: [],
              });
              dirty = true;
            }
          }
        } else if (action === "kill") {
          const target = String(args.name || "").trim();
          if (target) {
            const shardRe = new RegExp(`^${escapeRegex(target)}-\\d+$`);
            for (const existing of Array.from(active)) {
              if (existing === target || shardRe.test(existing)) {
                active.delete(existing);
                dirty = true;
              }
            }
            if (Array.isArray(state.activeSwarmOverflow) && state.activeSwarmOverflow.length > 0) {
              const keptOv = [];
              for (const ov of state.activeSwarmOverflow) {
                if (ov.base === target) {
                  dirty = true;
                  continue;
                }
                const m = target.match(new RegExp(`^${escapeRegex(ov.base)}-(\\d+)$`));
                if (m) {
                  const idx = Number(m[1]);
                  const killed = Array.isArray(ov.killed) ? ov.killed : [];
                  if (Number.isInteger(idx) && idx >= 1 && idx <= ov.maxIndex && !killed.includes(idx)) {
                    dirty = true;
                    const nextCount = ov.count - 1;
                    if (nextCount > 0) {
                      keptOv.push({ ...ov, count: nextCount, killed: [...killed, idx] });
                    }
                    continue;
                  }
                }
                keptOv.push(ov);
              }
              state.activeSwarmOverflow = keptOv;
            }
          }
        } else if (action === "kill_all") {
          if (active.size > 0) {
            active.clear();
            dirty = true;
          }
          if ((state.activeSwarmOverflow || []).length > 0) {
            state.activeSwarmOverflow = [];
            dirty = true;
          }
          if (state.pendingSwarmAdds.length > 0) {
            state.pendingSwarmAdds = [];
            dirty = true;
          }
        }
      }

      if (dirty) {
        state.activeSwarmWorkers = Array.from(active);
        saveState(cid, state);
      }
      return {};
    },
    () => ({})
  );
}

/**
 * Evaluate PreToolUse for edit_file|write_file (Root-Edit Delegation Latch).
 * Note: PreToolUse runs prior to write execution (standard hook TOCTOU boundary).
 */
export function handlePreEdit(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  if (isDisabled(cfg, "root-edit-latch")) return { decision: "allow" };

  const cid = String(payload?.conversationId || "").trim();
  const rootCid = String(payload?.rootConversationId || "").trim();
  if (!cid || !rootCid || cid !== rootCid) {
    return { decision: "allow" };
  }

  const toolCall = payload?.toolCall || {};
  const args = toolCall.args || {};
  const rawPath = String(args.Path || args.TargetFile || "").trim();
  if (!rawPath) return { decision: "allow" };

  const resolvedPath = resolvePayloadPath(rawPath, payload?.cwd);
  if (isInsideDir(resolvedPath, payload?.artifactDirectoryPath)) {
    return { decision: "allow" };
  }
  if (!isCodeFilePath(resolvedPath)) {
    return { decision: "allow" };
  }

  const lastUserInput = String(payload?.lastUserInput || "");
  if (/^\s*direct\s*:/i.test(lastUserInput) || /\bno[\s-]+delegate\b/i.test(lastUserInput)) {
    return { decision: "allow" };
  }

  const modelName = String(payload?.modelName || "").trim();
  if (modelName && EXECUTOR_MODEL_RE.test(modelName)) {
    return { decision: "allow" };
  }

  const nowMs = opts.nowMs ?? Date.now();
  return withStateLock(cid, () => {
    const state = loadState(cid);
    let dirty = false;

    if (lastUserInput.trim()) {
      const inputHash = hashText(lastUserInput.trim());
      if (inputHash !== state.lastUserInputHash) {
        state.lastUserInputHash = inputHash;
        state.editGeneration = (state.editGeneration || 0) + 1;
        state.rootEditedFiles = [];
        state.rootEditCalls = 0;
        // Keep prior-generation pendingRootEdits solely so late PostToolUse calls match and drop them.
        dirty = true;
      }
    }

    // Prune orphaned reservations (5-minute recovery TTL) and keep prior-generation
    // entries only for late post-edit reconciliation without counting them in this turn.
    const freshPending = (state.pendingRootEdits || []).filter(
      (e) =>
        e &&
        typeof e.path === "string" &&
        Number.isFinite(e.ts) &&
        nowMs - e.ts <= PENDING_ROOT_EDIT_TTL_MS
    );
    if (freshPending.length !== (state.pendingRootEdits || []).length) {
      state.pendingRootEdits = freshPending;
      dirty = true;
    }

    const gen = state.editGeneration || 0;
    const currentGenPending = freshPending.filter((e) => (e.gen ?? gen) === gen);
    const usedPaths = new Set([...(state.rootEditedFiles || []), ...currentGenPending.map((e) => e.path)]);
    const totalEditCalls = (state.rootEditCalls || 0) + currentGenPending.length;
    const fileAllowed = usedPaths.has(resolvedPath) || usedPaths.size < cfg.rootEditBudget;
    const callAllowed = cfg.rootEditCallBudget <= 0 || totalEditCalls < cfg.rootEditCallBudget;

    if (fileAllowed && callAllowed) {
      // Reserve every allowed call individually (even same-path) so one failed call
      // cannot prematurely drop a concurrent live call's reservation.
      state.pendingRootEdits.push({
        id: String(toolCall.id || crypto.randomUUID()),
        path: resolvedPath,
        gen,
        ts: nowMs,
      });
      saveState(cid, state);
      return { decision: "allow" };
    }

    if (dirty) saveState(cid, state);

    const isOrchestrator = Boolean(modelName && ORCHESTRATOR_MODEL_RE.test(modelName));
    const decision = isOrchestrator ? "ask" : cfg.rootEditAction;
    const builderModel = cfg.defaultSubagentBuilderModel || "Gemini Helium (Medium)";
    const singleFileScope = usedPaths.size <= 1 && cfg.rootEditBudget <= 1;
    const limitDesc = !fileAllowed
      ? `${cfg.rootEditBudget} code file${cfg.rootEditBudget === 1 ? "" : "s"}/turn`
      : `${cfg.rootEditCallBudget} code edit${cfg.rootEditCallBudget === 1 ? "" : "s"}/turn${singleFileScope ? ` on ${path.basename(rawPath)}` : ""}`;
    return {
      decision,
      reason:
        `Root edit budget (${limitDesc}) reached. ` +
        `Delegate remaining edits to a \`builder\` subagent (omit \`Model\` for the quota-aware default \`${builderModel}\`, ` +
        `or pick an explicit eligible tier / \`inherit\` based on complexity and available quota) with a 4-field Work Order ` +
        `(Scope, Do not touch, \`Verify: <cmd>\`, stop after 2 identical failures), or use \`run_workflow\` for 3+ homogeneous items. ` +
        `(Prefix prompt with \`direct:\` to opt out.)`,
    };
  }, () => ({ decision: "ask", reason: "Guardrails state lock busy; confirm root edit." }));
}

/**
 * Evaluate PostToolUse for edit/write tools (reset micro-slice counter & reconcile root edit reservation).
 */
export function handlePostEdit(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  const args = payload?.toolCall?.args || {};
  const rawPath = String(args.Path || args.TargetFile || "").trim();
  if (!rawPath) return {};

  const cid = String(payload?.conversationId || "default").trim() || "default";
  const rootCid = String(payload?.rootConversationId || "").trim();
  const key = resolvePayloadPath(rawPath, payload?.cwd);
  const callId = String(payload?.toolCall?.id || "");

  return withStateLock(cid, () => {
    const state = loadState(cid);
    let dirty = false;

    if (!payload?.error && state.files[key]) {
      const hadReads = (state.files[key].totalReads || 0) > 0;
      const isChurnTrackedCode =
        isCodeFilePath(key) && !isInsideDir(key, payload?.artifactDirectoryPath);
      if (hadReads && isChurnTrackedCode && !isDisabled(cfg, "micro-loop")) {
        state.files[key].editRereadCycles = (state.files[key].editRereadCycles || 0) + 1;
        if (state.files[key].editRereadCycles >= cfg.repeatReadWarnCount && !state.files[key].churnWarned) {
          state.files[key].churnWarned = true;
          const bn = path.basename(rawPath);
          const isSubagent = Boolean(rootCid && cid && rootCid !== cid);
          const builderModel = cfg.defaultSubagentBuilderModel || "Gemini Helium (Medium)";
          const guidance = isSubagent
            ? "Batch remaining edits cleanly instead of alternating small reads and edits."
            : `Batch remaining edits cleanly or delegate this monolith slice to a fresh \`builder\` subagent (omit Model for ${builderModel}).`;
          state.pendingNotices.push(
            `[GUARDRAIL: HOT FILE CHURN] You have run ${state.files[key].editRereadCycles} read-then-edit cycles on ${bn} in this session. ${guidance}`
          );
        }
      }
      state.files[key].smallSlices = [];
      state.files[key].coveredRanges = [];
      state.files[key].duplicateOverlaps = 0;
      state.files[key].duplicateWarned = false;
      state.files[key].nudgedMicroLoop = false;
      state.files[key].totalReads = 0;
      state.files[key].overlappingReads = 0;
      state.files[key].seenBeforeCheckpoint = false;
      state.files[key].rereadWarned = false;
      dirty = true;
    }

    let matchedEntry = null;
    if (Array.isArray(state.pendingRootEdits) && state.pendingRootEdits.length > 0) {
      let idx = callId ? state.pendingRootEdits.findIndex((e) => e && e.id === callId) : -1;
      if (idx < 0 && !callId) {
        idx = state.pendingRootEdits.findIndex((e) => e && e.path === key);
      }
      if (idx >= 0) {
        matchedEntry = state.pendingRootEdits[idx];
        state.pendingRootEdits.splice(idx, 1);
        dirty = true;
      }
    }

    const gen = state.editGeneration || 0;
    // Unmatched PostToolUse with a callId (e.g. late completion after reservation TTL expired)
    // must NOT charge the current turn's budget.
    const isCurrentGen = matchedEntry
      ? (matchedEntry.gen ?? gen) === gen
      : !callId;

    if (
      !payload?.error &&
      isCurrentGen &&
      rootCid &&
      cid === rootCid &&
      !isInsideDir(key, payload?.artifactDirectoryPath) &&
      isCodeFilePath(key)
    ) {
      state.rootEditCalls = (state.rootEditCalls || 0) + 1;
      dirty = true;
      if (!state.rootEditedFiles.includes(key)) {
        state.rootEditedFiles.push(key);
      }
    }

    if (dirty) {
      saveState(cid, state);
    }
    return {};
  }, () => ({}));
}

function syncQuotaState(state, evaluated) {
  let changed = false;
  if (JSON.stringify(evaluated.nextBucketStates) !== JSON.stringify(state.quotaBucketStates || {})) {
    state.quotaBucketStates = evaluated.nextBucketStates;
    changed = true;
  }
  if (JSON.stringify(evaluated.nextAnnouncedStates) !== JSON.stringify(state.quotaAnnouncedStates || {})) {
    state.quotaAnnouncedStates = evaluated.nextAnnouncedStates;
    changed = true;
  }
  return changed;
}

/**
 * Evaluate SessionStart (silent when all buckets are GREEN; lists all available buckets and saves the local bucket list if any bucket is AMBER/RED).
 */
export function handleSessionStart(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  if (isDisabled(cfg, "quota-governor")) return {};
  const cid = String(payload?.conversationId || "default").trim() || "default";
  return withStateLock(cid, () => {
    const state = loadState(cid);
    const { evaluated, bucketsPath } = loadEvaluatedQuota(cfg, state, opts);
    if (!evaluated) return {};

    if (syncQuotaState(state, evaluated)) {
      saveState(cid, state);
    }

    if (evaluated.announcements.length === 0) {
      return {};
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: formatLowQuotaNotice(evaluated, {
              bucketsPath,
              includeSwitchHint: true,
            }),
          },
        },
      ],
    };
  }, () => ({}));
}

function readTranscriptTail(transcriptPath, statOverride = null) {
  if (!transcriptPath) return [];
  let stat = statOverride;
  if (!stat) {
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      return [];
    }
  }
  if (!stat || stat.size === 0) return [];

  const readLen = Math.min(stat.size, TRANSCRIPT_TAIL_BYTES);
  const offset = stat.size - readLen;
  const buf = Buffer.allocUnsafe(readLen);
  const fd = fs.openSync(transcriptPath, "r");
  try {
    fs.readSync(fd, buf, 0, readLen, offset);
  } finally {
    fs.closeSync(fd);
  }

  let text = buf.toString("utf8");
  if (offset > 0) {
    const nl = text.indexOf("\n");
    text = nl >= 0 ? text.slice(nl + 1) : "";
  }
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // ignore malformed trailing line
    }
  }
  return records;
}

function checkpointKey(record) {
  if (!record || typeof record !== "object") return "";
  if (record.step_index !== undefined && record.step_index !== null) {
    return `step:${record.step_index}:${record.created_at || ""}`;
  }
  if (record.created_at) {
    return `ts:${record.created_at}`;
  }
  return `tok:${record.input_tokens || 0}:${record.cache_read_tokens || 0}:${record.output_tokens || 0}:${String(record.content || "").slice(0, 64)}`;
}

/**
 * Evaluate PreInvocation: non-blocking context boundary advisories (380K/420K + compaction reset +
 * optional repeat follow-ups), truncated log quarantine, bare swarm polling guard, and pending read_file notices.
 */
export function handlePreInvocation(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  const cid = String(payload?.conversationId || "default").trim() || "default";
  return withStateLock(cid, () => handlePreInvocationLocked(payload, opts, cfg, cid), () => ({}));
}

function handlePreInvocationLocked(payload, opts, cfg, cid) {
  const invNum = Number(payload?.invocationNum || 0);
  const state = loadState(cid);
  const notices = [];
  let dirty = false;

  const txPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath : "";
  let txStat = null;
  if (txPath) {
    try {
      txStat = fs.statSync(txPath);
    } catch {
      txStat = null;
    }
  }
  const transcriptUnchanged =
    Boolean(txStat) &&
    state.lastTranscriptPath === txPath &&
    state.lastTranscriptSize === txStat.size &&
    state.lastTranscriptMtimeMs === txStat.mtimeMs;
  const records = txStat && !transcriptUnchanged ? readTranscriptTail(txPath, txStat) : [];
  if (txStat && !transcriptUnchanged) {
    state.lastTranscriptPath = txPath;
    state.lastTranscriptSize = txStat.size;
    state.lastTranscriptMtimeMs = txStat.mtimeMs;
    dirty = true;
  }
  // Locate the most recent compaction boundary (CHECKPOINT) in the transcript tail.
  // CHECKPOINT records carry the *pre-compaction* token counts used to generate the summary,
  // so anything at or before latestCkptIdx belongs to the prior compaction cycle.
  let latestCkptIdx = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.type === "CHECKPOINT") {
      latestCkptIdx = i;
      break;
    }
  }

  if (latestCkptIdx >= 0) {
    const ckKey = checkpointKey(records[latestCkptIdx]);
    if (ckKey !== state.lastCheckpointKey) {
      state.lastCheckpointKey = ckKey;
      state.ctxFanoutWarned = false;
      state.ctxSoftWarned = false;
      state.ctxHardWarned = false;
      state.nextCtxWarnAt = 0;
      state.editGeneration = (state.editGeneration || 0) + 1;
      state.rootEditedFiles = [];
      state.rootEditCalls = 0;
      const preservedFiles = {};
      for (const [fpKey, fEntry] of Object.entries(state.files || {})) {
        if (fEntry && typeof fEntry === "object") {
          preservedFiles[fpKey] = {
            totalReads: Number(fEntry.totalReads) || 0,
            overlappingReads: 0,
            seenBeforeCheckpoint: (Number(fEntry.totalReads) || 0) > 0,
            editRereadCycles: 0,
            churnWarned: false,
            rereadWarned: Boolean(fEntry.rereadWarned),
            smallSlices: [],
            coveredRanges: [],
            duplicateOverlaps: 0,
            duplicateWarned: false,
            nudgedMicroLoop: false,
          };
        }
      }
      state.files = preservedFiles;
      state.pendingNotices = [];
      dirty = true;
    }
  }

  // 1. Latest context size (input_tokens + cache_read_tokens) strictly after the latest CHECKPOINT
  if (!isDisabled(cfg, "context")) {
    let latestCtx = 0;
    let foundLatestCtx = false;
    for (let i = records.length - 1; i > latestCkptIdx; i--) {
      const r = records[i];
      if (r?.type === "CHECKPOINT") continue;
      if ("input_tokens" in r || "cache_read_tokens" in r) {
        latestCtx = Number(r.input_tokens || 0) + Number(r.cache_read_tokens || 0);
        foundLatestCtx = true;
        break;
      }
    }

    // Also clear latches when freshly compacted (no post-checkpoint turn yet) or if context
    // dropped well below the lowest active context threshold after the CHECKPOINT scrolled past the tail window.
    const minActiveLimit =
      cfg.ctxFanoutLimit > 0 && cfg.ctxFanoutLimit < cfg.ctxSoftLimit
        ? cfg.ctxFanoutLimit
        : cfg.ctxSoftLimit;
    const resetThreshold = Math.max(0, Math.min(100_000, Math.floor(minActiveLimit * 0.7)));
    const droppedBelowReset =
      (latestCkptIdx >= 0 && !foundLatestCtx) ||
      (foundLatestCtx && latestCtx > 0 && latestCtx < resetThreshold);
    if (droppedBelowReset && (state.ctxFanoutWarned || state.ctxSoftWarned || state.ctxHardWarned || state.nextCtxWarnAt > 0)) {
      state.ctxFanoutWarned = false;
      state.ctxSoftWarned = false;
      state.ctxHardWarned = false;
      state.nextCtxWarnAt = 0;
      state.editGeneration = (state.editGeneration || 0) + 1;
      state.rootEditedFiles = [];
      state.rootEditCalls = 0;
      dirty = true;
    }

    if (foundLatestCtx) {
      const hardK = Math.round(cfg.ctxHardLimit / 1000);
      const rootCid = String(payload?.rootConversationId || "").trim();
      const isSubagent = Boolean(rootCid && cid && rootCid !== cid);
      if (latestCtx >= cfg.ctxHardLimit && !state.ctxHardWarned) {
        state.ctxHardWarned = true;
        state.ctxSoftWarned = true;
        state.ctxFanoutWarned = true;
        state.nextCtxWarnAt = cfg.ctxRepeatStep > 0 ? latestCtx + cfg.ctxRepeatStep : 0;
        dirty = true;
        notices.push(
          `[GUARDRAIL: CONTEXT ${Math.round(latestCtx / 1000)}K >= ${hardK}K] ` +
          `High-context boundary advisory — do NOT halt or pause active work mid-task (native auto-compaction handles continuous runs automatically). ` +
          `Finish the current deliverable completely; delegate any remaining independent slices/fixes to fresh \`builder\` subagents, avoid starting a brand-new unrelated wave in this session, and mention /compact or a fresh session only when wrapping up.`
        );
      } else if (state.ctxHardWarned && cfg.ctxRepeatStep > 0 && latestCtx >= cfg.ctxHardLimit) {
        const escalateAt = state.nextCtxWarnAt > 0
          ? state.nextCtxWarnAt
          : cfg.ctxHardLimit + cfg.ctxRepeatStep;
        if (latestCtx >= escalateAt) {
          state.nextCtxWarnAt = latestCtx + cfg.ctxRepeatStep;
          dirty = true;
          notices.push(
            `[GUARDRAIL: CONTEXT ${Math.round(latestCtx / 1000)}K] High-context advisory (above ${hardK}K) — ` +
            `continue finishing the active deliverable without pausing mid-task; delegate remaining multi-part fixes to \`builder\` subagents and suggest /compact or a fresh session before starting unrelated work.`
          );
        }
      } else if (latestCtx >= cfg.ctxSoftLimit && !state.ctxSoftWarned) {
        state.ctxSoftWarned = true;
        state.ctxFanoutWarned = true;
        dirty = true;
        notices.push(
          `[GUARDRAIL: CONTEXT ${Math.round(latestCtx / 1000)}K >= ${Math.round(cfg.ctxSoftLimit / 1000)}K] ` +
          `Boundary advisory only — do NOT stop or interrupt active work (native auto-compaction handles continuous runs automatically). ` +
          `Delegate any remaining multi-file edits or Brutal Critic FIX_FIRST findings to fresh \`builder\` subagents and only suggest /compact at a clean topic switch or before a >5m idle break.`
        );
      } else if (
        !isSubagent &&
        cfg.ctxFanoutLimit > 0 &&
        cfg.ctxFanoutLimit < cfg.ctxSoftLimit &&
        latestCtx >= cfg.ctxFanoutLimit &&
        !state.ctxFanoutWarned
      ) {
        state.ctxFanoutWarned = true;
        dirty = true;
        const builderModel = cfg.defaultSubagentBuilderModel || "Gemini Helium (Medium)";
        notices.push(
          `[GUARDRAIL: FAN-OUT ADVISORY ${Math.round(latestCtx / 1000)}K >= ${Math.round(cfg.ctxFanoutLimit / 1000)}K] ` +
          `Non-blocking delegation nudge — do NOT halt mid-step, but delegate remaining multi-file edits, monolith refactors, or Brutal Critic FIX_FIRST findings to parallel \`builder\` subagents (omit Model for ${builderModel}) instead of grinding serially in one session.`
        );
      }
    }
  }

  // 2. Truncated tool output since the last PLANNER_RESPONSE (in current compaction cycle)
  if (!isDisabled(cfg, "log-quarantine")) {
    let lastPlannerIdx = -1;
    for (let i = records.length - 1; i > latestCkptIdx; i--) {
      if (records[i].type === "PLANNER_RESPONSE" || Array.isArray(records[i].tool_calls)) {
        lastPlannerIdx = i;
        break;
      }
    }
    if (lastPlannerIdx >= 0 && (invNum - state.lastTruncWarnInv) >= 5) {
      let sawTruncated = false;
      for (let i = lastPlannerIdx + 1; i < records.length; i++) {
        const content = String(records[i].content || "");
        if (content.includes("The tool's output was truncated")) {
          sawTruncated = true;
          break;
        }
      }
      if (sawTruncated) {
        state.lastTruncWarnInv = invNum;
        dirty = true;
        notices.push(
          `[GUARDRAIL: LOG QUARANTINE] The previous tool output was truncated. ` +
          `Pipe verbose test/build/log commands to a scratch file (> /tmp/cmd.log 2>&1) and inspect only the last 40 lines, ` +
          `or delegate log/DOM/transcript triage to a \`scout\` subagent (default \`Gemini Helium (Low)\`, or \`inherit\` on alias-only CLI/IDE).`
        );
      }
    }
  }

  // 3. Consecutive bare swarm polling turns (read_board / swarm_wait only)
  if (!isDisabled(cfg, "swarm-poll") && (invNum - state.lastPollWarnInv) >= 4) {
    let consecutivePolls = 0;
    for (let i = records.length - 1; i > latestCkptIdx; i--) {
      const r = records[i];
      if (!Array.isArray(r.tool_calls) || r.tool_calls.length === 0) continue;
      const allPoll = r.tool_calls.every((tc) => tc.name === "read_board" || tc.name === "swarm_wait");
      if (allPoll) {
        consecutivePolls++;
      } else {
        break;
      }
    }
    if (consecutivePolls >= 2) {
      state.lastPollWarnInv = invNum;
      dirty = true;
      notices.push(
        `[GUARDRAIL: SWARM POLLING] ${consecutivePolls} consecutive bare read_board/swarm_wait polling turns detected. ` +
        `Pair status checks with concrete work or stop calling tools so reactive wakeup resumes you at zero token cost.`
      );
    }
  }

  // Advance root-edit turn generation when a new USER_INPUT step index appears
  // (or on invocationNum === 0 with prior edits), handling identical consecutive prompts.
  let latestUserStepIdx = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.type === "USER_INPUT") {
      const idx = Number.isFinite(r.step_index) ? r.step_index : Number.isFinite(r.index) ? r.index : -1;
      latestUserStepIdx = idx;
      break;
    }
  }
  if (
    (latestUserStepIdx > (state.lastUserInputStepIdx ?? -1)) ||
    (invNum === 0 && (state.rootEditedFiles.length > 0 || (state.rootEditCalls || 0) > 0 || state.pendingRootEdits.length > 0))
  ) {
    if (latestUserStepIdx > (state.lastUserInputStepIdx ?? -1)) {
      state.lastUserInputStepIdx = latestUserStepIdx;
    }
    state.editGeneration = (state.editGeneration || 0) + 1;
    state.rootEditedFiles = [];
    state.rootEditCalls = 0;
    // Keep prior-generation pendingRootEdits solely so late PostToolUse calls match and drop them cleanly.
    dirty = true;
  }

  // 3b. Transition-only quota governor advisory (zero tokens when GREEN or unchanged)
  if (!isDisabled(cfg, "quota-governor")) {
    const { evaluated, bucketsPath } = loadEvaluatedQuota(cfg, state, opts);
    if (evaluated) {
      if (syncQuotaState(state, evaluated)) {
        dirty = true;
      }
      if (evaluated.announcements.length > 0) {
        notices.push(formatLowQuotaNotice(evaluated, { bucketsPath, includeSwitchHint: false }));
      }
    }
  }

  // 4. Flush any pending read_file notices
  if (state.pendingNotices.length > 0) {
    notices.push(...state.pendingNotices);
    state.pendingNotices = [];
    dirty = true;
  }

  if (dirty) {
    saveState(cid, state);
  }

  if (notices.length === 0) {
    return {};
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: notices.join("\n"),
        },
      },
    ],
  };
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main() {
  const mode = process.argv[2];
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    payload = {};
  }

  let out = {};
  try {
    if (mode === "session-start") {
      out = handleSessionStart(payload);
    } else if (mode === "pre-command") {
      out = handlePreCommand(payload);
    } else if (mode === "pre-read") {
      out = handlePreRead(payload);
    } else if (mode === "pre-edit") {
      out = handlePreEdit(payload);
    } else if (mode === "pre-swarm") {
      out = handlePreSwarm(payload);
    } else if (mode === "post-swarm") {
      out = handlePostSwarm(payload);
    } else if (mode === "post-edit") {
      out = handlePostEdit(payload);
    } else if (mode === "pre-invocation") {
      out = handlePreInvocation(payload);
    }
  } catch {
    out =
      mode === "pre-command" || mode === "pre-read" || mode === "pre-edit" || mode === "pre-swarm"
        ? { decision: "allow" }
        : {};
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main();
}
