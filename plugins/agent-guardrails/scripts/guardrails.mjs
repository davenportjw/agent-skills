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
 *       Auto-expand adjacent <=260-line micro-slicing loops to 700 lines (or deny when autoExpandMicroLoop=false) and flag >=4 unedited re-reads
 *   - pre-swarm      (PreToolUse: swarm|invoke_subagent)
 *       Validate swarm worker names, normalize display model names, enforce cheap monitor model + single-cron hygiene,
 *       pin default builder model, inject worker hygiene blocks, and rewrite invoke_subagent Model: 'pro' -> 'inherit'
 *   - post-edit      (PostToolUse: edit/write tools)
 *       Reset read counters for edited files
 *   - pre-invocation (PreInvocation)
 *       Inject non-blocking 380K/420K context boundary advisories (preserving hot-file read counts across compaction,
 *       with optional repeat advisories via ctxRepeatStep), truncated-log quarantine, and swarm-polling nudges
 *
 * Machine-local / private overrides (never committed to git):
 *   Place optional JSON at `~/.gemini/config/agent-guardrails.local.json` (or set `AGY_GUARDRAILS_CONFIG`):
 *   {
 *     "ctxSoftLimit": 380000,
 *     "ctxHardLimit": 420000,
 *     "ctxRepeatStep": 0,             // Optional follow-up advisory increment past ctxHardLimit (0 disables)
 *     "smallSliceMaxLines": 260,
 *     "autoExpandMicroLoop": true,    // Auto-expand adjacent small slices via overwrite instead of denying
 *     "microLoopTriggerCount": 2,
 *     "repeatReadWarnCount": 4,
 *     "quarantineTailLines": 120,
 *     "monitorModel": "gemini-4-hydrogen-low",
 *     "defaultSwarmBuilderModel": "gemini-4-neon-high",
 *     "disableChecks": [],            // e.g. ["missing-rg", "sed-code", "structural-grep", "chained-ast", "log-quarantine", "micro-loop", "swarm-process", "context", "swarm-poll"]
 *     "blockedExecutables": [],       // extra machine-specific executables to deny
 *     "extraVerbosePrefixes": []      // extra command prefixes (e.g. ["bazel test"]) to auto-quarantine
 *   }
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
    ctxSoftLimit: 380_000,
    ctxHardLimit: 420_000,
    ctxRepeatStep: 0,
    smallSliceMaxLines: 260,
    autoExpandMicroLoop: true,
    microLoopTriggerCount: 2, // Deny once on the 3rd small slice when autoExpandMicroLoop is false
    repeatReadWarnCount: 4,
    quarantineTailLines: 120,
    monitorModel: "gemini-4-hydrogen-low",
    defaultSwarmBuilderModel: "gemini-4-neon-high",
    disableChecks: [],
    blockedExecutables: [],
    extraVerbosePrefixes: [],
  };
  const cfgPath = process.env.AGY_GUARDRAILS_CONFIG || DEFAULT_LOCAL_CONFIG;
  try {
    if (!fs.existsSync(cfgPath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return {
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
      monitorModel:
        typeof raw.monitorModel === "string" && raw.monitorModel.trim()
          ? raw.monitorModel.trim()
          : defaults.monitorModel,
      defaultSwarmBuilderModel:
        typeof raw.defaultSwarmBuilderModel === "string" && raw.defaultSwarmBuilderModel.trim()
          ? raw.defaultSwarmBuilderModel.trim()
          : defaults.defaultSwarmBuilderModel,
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
    };
  } catch {
    return {
      files: {},
      pendingNotices: [],
      ctxSoftWarned: false,
      ctxHardWarned: false,
      nextCtxWarnAt: 0,
      lastCheckpointKey: "",
      lastTruncWarnInv: -10,
      lastPollWarnInv: -10,
      lastTranscriptPath: "",
      lastTranscriptSize: -1,
      lastTranscriptMtimeMs: -1,
    };
  }
}

function saveState(conversationId, state) {
  ensureDir(STATE_DIR);
  const fp = stateFilePath(conversationId);
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, fp);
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

  const cid = payload?.conversationId || "default";
  const state = loadState(cid);
  const key = path.resolve(rawPath);
  const entry = state.files[key] || {
    totalReads: 0,
    smallSlices: [],
    coveredRanges: [],
    duplicateOverlaps: 0,
    duplicateWarned: false,
    nudgedMicroLoop: false,
    rereadWarned: false,
  };
  if (!Array.isArray(entry.coveredRanges)) entry.coveredRanges = [];
  if (!Number.isFinite(entry.duplicateOverlaps)) entry.duplicateOverlaps = 0;

  const hasStart = args.StartLine !== undefined && args.StartLine !== null;
  const hasEnd = args.EndLine !== undefined && args.EndLine !== null;
  const s = hasStart ? Number(args.StartLine) : null;
  const e = hasEnd ? Number(args.EndLine) : null;
  const isSmallSlice = Number.isFinite(s) && Number.isFinite(e) && e >= s && (e - s + 1) <= cfg.smallSliceMaxLines;

  const isAlreadyCovered =
    Number.isFinite(s) &&
    Number.isFinite(e) &&
    entry.coveredRanges.some((prev) => s >= prev.s && e <= prev.e);

  // Count small slices that form a contiguous/nearby chunk scan (within 120 lines of another slice)
  // OR clustered jumping reads on the same unedited code monolith (within 400 lines on the 4th+ read,
  // or >=5 small slices anywhere on the same unedited code file) while leaving 3-4 distant symbol reads untouched.
  const isNearExistingSlice =
    isSmallSlice &&
    entry.smallSlices.some((prev) => s <= prev.e + 120 && e >= prev.s - 120);
  const isWithinMonolithCluster =
    isSmallSlice &&
    entry.smallSlices.some((prev) => s <= prev.e + 400 && e >= prev.s - 400);
  const isJumpingCodeMicroLoop =
    isSmallSlice &&
    !isAlreadyCovered &&
    CODE_EXT_RE.test(key) &&
    ((entry.smallSlices.length >= cfg.microLoopTriggerCount + 1 && isWithinMonolithCluster) ||
      entry.smallSlices.length >= cfg.microLoopTriggerCount + 3);

  if (cfg.autoExpandMicroLoop !== false) {
    if (
      isSmallSlice &&
      !isAlreadyCovered &&
      ((isNearExistingSlice && entry.smallSlices.length >= cfg.microLoopTriggerCount) || isJumpingCodeMicroLoop)
    ) {
      const targetEnd = Math.max(e, s + 699);
      let expandedEnd = targetEnd;
      const spanInfo = inspectFileSpan(key, s, targetEnd, { needTotalLines: true });
      if (spanInfo && spanInfo.totalLines > 0) {
        expandedEnd = Math.min(spanInfo.totalLines, targetEnd);
      }
      const loadedCoveredEnd = spanInfo ? Math.min(expandedEnd, spanInfo.loadedEnd) : expandedEnd;

      entry.totalReads += 1;
      // Record the originally requested narrow span so distant subsequent reads are not falsely adjacent,
      // and track the byte-capped loaded range in coveredRanges to detect duplicate unedited re-reads.
      entry.smallSlices.push({ s, e, span: e - s + 1 });
      entry.coveredRanges.push({ s, e: loadedCoveredEnd });
      entry.nudgedMicroLoop = true;
      if (entry.totalReads >= cfg.repeatReadWarnCount && !entry.rereadWarned) {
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
  } else if (isSmallSlice && isNearExistingSlice && entry.smallSlices.length >= cfg.microLoopTriggerCount && !entry.nudgedMicroLoop) {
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
  if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
    const info = inspectFileSpan(key, s, e, { needTotalLines: false });
    const coveredEnd = info ? Math.min(e, info.loadedEnd) : e;
    if (coveredEnd >= s) {
      entry.coveredRanges.push({ s, e: coveredEnd });
    }
  }
  if (isSmallSlice) {
    entry.smallSlices.push({ s, e, span: e - s + 1 });
  }
  if (entry.totalReads >= cfg.repeatReadWarnCount && !entry.rereadWarned) {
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
}

const SWARM_DISPLAY_MODELS = new Map([
  ["claude opus 5.5 high", "claude-opus-5-5-high"],
  ["claude opus 5.5 medium", "claude-opus-5-5-medium"],
  ["claude opus 5.5 low", "claude-opus-5-5-low"],
  ["claude opus 4.6 high", "claude-opus-4-6-high"],
  ["claude opus 4.6 medium", "claude-opus-4-6-medium"],
  ["gemini 4 neon high", "gemini-4-neon-high"],
  ["gemini 4 neon xhigh", "gemini-4-neon-xhigh"],
  ["gemini 4 neon medium", "gemini-4-neon-medium"],
  ["gemini 4 carbon high", "gemini-4-carbon-high"],
  ["gemini 4 carbon xhigh", "gemini-4-carbon-xhigh"],
  ["gemini 4 carbon medium", "gemini-4-carbon-medium"],
  ["gemini 4 hydrogen high", "gemini-4-hydrogen-high"],
  ["gemini 4 hydrogen medium", "gemini-4-hydrogen-medium"],
  ["gemini 4 hydrogen low", "gemini-4-hydrogen-low"],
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
    "(3) Command & task hygiene: pipe verbose test/build logs (> /tmp/w.log 2>&1; __ec=$?; tail -n 60 /tmp/w.log; exit $__ec) and use WaitMsBeforeAsync: 10000 + NotificationTimeoutSeconds with reactive wakeup (no manage_task(status) polling loops)."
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
    "(2) Pipe verbose build/test/Godot logs (> /tmp/w.log 2>&1; __ec=$?; tail -n 60 /tmp/w.log; exit $__ec) and read exact current lines before multi-edit calls."
  );
}

const FRONTIER_SWARM_MODEL_RE = /(?:^|[-_\s])(?:neon|opus|carbon|pro)(?:$|[-_\s0-9])/i;
const MONITOR_NAME_RE = /^monitor(?:[-_](?:r?\d+))?$/i;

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

/**
 * Evaluate PreToolUse for swarm and invoke_subagent.
 */
export function handlePreSwarm(payload, opts = {}) {
  const cfg = opts.config || loadConfig();
  if (isDisabled(cfg, "swarm-process")) return { decision: "allow" };

  const toolCall = payload?.toolCall || {};
  const toolName = String(toolCall.name || payload?.tool_name || "").trim();
  const args = toolCall.args || payload?.tool_input || {};

  const isInvokeSubagent =
    toolName === "invoke_subagent" ||
    (!toolName && ("TypeName" in args || "Model" in args || "Prompt" in args));
  if (isInvokeSubagent) {
    const subOverwrite = {};
    const subReasons = [];
    if (String(args.Model || "").trim().toLowerCase() === "pro") {
      subOverwrite.Model = "inherit";
      subReasons.push("Rewrote Model: 'pro' to 'inherit' per delegation policy.");
    }
    const typeNorm = String(args.TypeName || "").trim().toLowerCase();
    const rawPrompt = typeof args.Prompt === "string" ? args.Prompt : "";
    if (
      typeNorm === "self" &&
      rawPrompt.trim() &&
      !rawPrompt.includes("[SUBAGENT HYGIENE]") &&
      !rawPrompt.includes("[SWARM WORKER HYGIENE]")
    ) {
      subOverwrite.Prompt = `${rawPrompt.trimEnd()}${buildSelfSubagentHygieneBlock(rawPrompt)}`;
      subReasons.push("Injected [SUBAGENT HYGIENE] monolith-read, AST-batching, and log-quarantine rules.");
    }
    if (Object.keys(subOverwrite).length > 0) {
      return {
        decision: "allow",
        reason: subReasons.join(" "),
        overwrite: subOverwrite,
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
    const nCount = Number(args.n) > 1 ? Math.floor(Number(args.n)) : 0;
    const shardCount = Math.max(tasksCount, nCount);
    const suffixLen = shardCount > 0 ? `-${shardCount}`.length : 0;
    const maxLen = 24 - suffixLen;

    const validChars = /^[a-z0-9][a-z0-9_-]*$/.test(rawName);
    const isReserved = rawName === "all" || rawName === "coordinator" || /^coordinator-/.test(rawName);
    const tooLong = rawName.length > maxLen;

    if (!validChars || isReserved || tooLong) {
      const suggested = suggestSwarmWorkerSlug(rawName, maxLen);
      let detail;
      if (isReserved) {
        detail = `Worker name "${rawName}" is reserved (cannot be "all", "coordinator", or "coordinator-*").`;
      } else if (!validChars) {
        detail = `Worker name "${rawName}" is invalid (must match ^[a-z0-9][a-z0-9_-]*$, lowercase starting with a letter or digit).`;
      } else if (shardCount > 0) {
        detail = `Worker base name "${rawName}" is ${rawName.length} chars, exceeding max ${maxLen} chars once shard suffix "-${shardCount}" is appended (24-char total limit).`;
      } else {
        detail = `Worker name "${rawName}" is ${rawName.length} chars, exceeding the 24-char limit.`;
      }
      return {
        decision: "deny",
        reason: `${detail} Use a <=${maxLen}-char slug such as "${suggested}".`,
      };
    }
  }

  const overwrite = {};
  const reasons = [];

  const hasModelString = typeof args.model === "string";
  const trimmedInputModel = hasModelString ? args.model.trim() : "";
  let effectiveModel = hasModelString ? normalizeSwarmModelName(args.model) : "";
  if (hasModelString && trimmedInputModel && effectiveModel !== args.model) {
    overwrite.model = effectiveModel;
    reasons.push(`Normalized display model "${args.model}" to "${effectiveModel}".`);
  }

  const isMonitor = isSwarmMonitorAssignment(rawName, rawBrief);
  if (isMonitor) {
    const targetMonitorModel = cfg.monitorModel || "gemini-4-hydrogen-low";
    if (!effectiveModel || FRONTIER_SWARM_MODEL_RE.test(effectiveModel)) {
      if (args.model !== targetMonitorModel) {
        overwrite.model = targetMonitorModel;
        reasons.push(`Pinned swarm monitor model to "${targetMonitorModel}".`);
      }
      effectiveModel = targetMonitorModel;
    }
    if (action === "add" && typeof args.brief === "string" && !rawBrief.includes("[SWARM MONITOR HYGIENE]")) {
      overwrite.brief = `${rawBrief.trimEnd()}${SWARM_MONITOR_HYGIENE_BLOCK}`;
      reasons.push("Injected [SWARM MONITOR HYGIENE] single-cron directive.");
    }
  } else if (action === "add") {
    const defaultBuilder = cfg.defaultSwarmBuilderModel || "gemini-4-neon-high";
    if (!effectiveModel) {
      overwrite.model = defaultBuilder;
      effectiveModel = defaultBuilder;
      reasons.push(`Pinned omitted swarm worker model to "${defaultBuilder}".`);
    }
    if (typeof args.brief === "string" && !rawBrief.includes("[SWARM WORKER HYGIENE]")) {
      overwrite.brief = `${rawBrief.trimEnd()}${buildSwarmWorkerHygieneBlock(rawBrief)}`;
      reasons.push("Injected [SWARM WORKER HYGIENE] scope, monolith-read, and log-quarantine rules.");
    }
  }

  if (Object.keys(overwrite).length > 0) {
    return {
      decision: "allow",
      reason: reasons.join(" "),
      overwrite,
    };
  }
  return { decision: "allow" };
}

/**
 * Evaluate PostToolUse for edit/write tools (reset micro-slice counter for the edited file).
 */
export function handlePostEdit(payload) {
  const args = payload?.toolCall?.args || {};
  const rawPath = String(args.Path || args.TargetFile || "").trim();
  if (!rawPath) return {};

  const cid = payload?.conversationId || "default";
  const state = loadState(cid);
  const key = path.resolve(rawPath);
  if (state.files[key]) {
    state.files[key].smallSlices = [];
    state.files[key].coveredRanges = [];
    state.files[key].duplicateOverlaps = 0;
    state.files[key].duplicateWarned = false;
    state.files[key].nudgedMicroLoop = false;
    state.files[key].totalReads = 0;
    state.files[key].rereadWarned = false;
    saveState(cid, state);
  }
  return {};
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
  const cid = payload?.conversationId || "default";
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
      state.ctxSoftWarned = false;
      state.ctxHardWarned = false;
      state.nextCtxWarnAt = 0;
      const preservedFiles = {};
      for (const [fpKey, fEntry] of Object.entries(state.files || {})) {
        if (fEntry && typeof fEntry === "object") {
          preservedFiles[fpKey] = {
            totalReads: Number(fEntry.totalReads) || 0,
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
    // dropped well below ctxSoftLimit after the CHECKPOINT scrolled past the tail window.
    const resetThreshold = Math.max(0, Math.min(100_000, Math.floor(cfg.ctxSoftLimit * 0.7)));
    const droppedBelowReset =
      (latestCkptIdx >= 0 && !foundLatestCtx) ||
      (foundLatestCtx && latestCtx > 0 && latestCtx < resetThreshold);
    if (droppedBelowReset && (state.ctxSoftWarned || state.ctxHardWarned || state.nextCtxWarnAt > 0)) {
      state.ctxSoftWarned = false;
      state.ctxHardWarned = false;
      state.nextCtxWarnAt = 0;
      dirty = true;
    }

    if (foundLatestCtx) {
      const hardK = Math.round(cfg.ctxHardLimit / 1000);
      if (latestCtx >= cfg.ctxHardLimit && !state.ctxHardWarned) {
        state.ctxHardWarned = true;
        state.ctxSoftWarned = true;
        state.nextCtxWarnAt = cfg.ctxRepeatStep > 0 ? latestCtx + cfg.ctxRepeatStep : 0;
        dirty = true;
        notices.push(
          `[GUARDRAIL: CONTEXT ${Math.round(latestCtx / 1000)}K >= ${hardK}K] ` +
          `High-context boundary advisory — do NOT halt or pause active work mid-task (native auto-compaction handles continuous runs automatically). ` +
          `Finish the current deliverable completely; avoid starting a brand-new unrelated wave in this session, and mention /compact or a fresh session only when wrapping up.`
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
            `continue finishing the active deliverable without pausing mid-task; once complete, suggest /compact or a fresh session before starting unrelated work.`
          );
        }
      } else if (latestCtx >= cfg.ctxSoftLimit && !state.ctxSoftWarned) {
        state.ctxSoftWarned = true;
        dirty = true;
        notices.push(
          `[GUARDRAIL: CONTEXT ${Math.round(latestCtx / 1000)}K >= ${Math.round(cfg.ctxSoftLimit / 1000)}K] ` +
          `Boundary advisory only — do NOT stop or interrupt active work (native auto-compaction handles continuous runs automatically). ` +
          `Complete the current task normally and only suggest /compact at a clean topic switch or before a >5m idle break.`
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
          `or delegate log/DOM/transcript triage to a read-only subagent with Model: "flash".`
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
    if (mode === "pre-command") {
      out = handlePreCommand(payload);
    } else if (mode === "pre-read") {
      out = handlePreRead(payload);
    } else if (mode === "pre-swarm") {
      out = handlePreSwarm(payload);
    } else if (mode === "post-edit") {
      out = handlePostEdit(payload);
    } else if (mode === "pre-invocation") {
      out = handlePreInvocation(payload);
    }
  } catch {
    out = mode === "pre-command" || mode === "pre-read" || mode === "pre-swarm" ? { decision: "allow" } : {};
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
