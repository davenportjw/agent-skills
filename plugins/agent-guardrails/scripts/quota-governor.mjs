#!/usr/bin/env node
/**
 * Antigravity Dynamic Quota Governor
 *
 * Zero-dependency, fail-open SRE burn-rate quota tracker for Google Antigravity.
 * - Discovers live bucket and model definitions dynamically from `agy usage --json`
 *   and `agy models` into a local cache (no hardcoded bucket or private model names).
 * - Hooks read cached JSON in <1ms and spawn an ownership-locked, detached
 *   `--refresh` worker when stale (> quotaCacheTtlSec).
 * - Classifies each bucket into GREEN / AMBER / RED using pace headroom with
 *   hysteresis, duration-independent expiry, and forward-only reset rollover.
 * - Enforces `gemini-helium` as the routing floor (never routes to Gemini 3.5/3.8
 *   or unverified tier aliases such as `flash` / `flash_lite` / `pro`).
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_QUOTA_STATE_PATH = path.join(
  os.homedir(),
  ".cache",
  "agy-quota-governor",
  "state.json"
);

const LOCK_STALE_MS = 120_000; // 4x worst-case two 15s CLI calls; avoids reclaiming live locks
const ERROR_BACKOFF_MS = 30_000;
const AGY_TIMEOUT_MS = 15_000;
export const SEVERITY = { GREEN: 0, AMBER: 1, RED: 2 };

export const BELOW_FLOOR_MODEL_RE =
  /(?:^|[-_.\s/:])(?:gemini[-_.\s]?3\.[58]|flash[-_.\s]?lite)(?:$|[-_.\s/:])/i;
const EFFORT_SUFFIX_RE = /\s+(?:xhigh|high|medium|low|max|none|minimal|extra)$/;

export function getQuotaStatePath(opts = {}) {
  if (typeof opts.statePath === "string" && opts.statePath.trim()) {
    return opts.statePath.trim();
  }
  if (typeof process.env.AGY_QUOTA_STATE_PATH === "string" && process.env.AGY_QUOTA_STATE_PATH.trim()) {
    return process.env.AGY_QUOTA_STATE_PATH.trim();
  }
  return DEFAULT_QUOTA_STATE_PATH;
}

/**
 * Canonicalize a model ID or display name so "Gemini Helium (Medium)",
 * "gemini-helium-medium", and "models/gemini-helium-medium" match cleanly,
 * and "Claude Opus 5.5 (High)" matches "claude-opus-5-5-high".
 */
export function normalizeModelKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^models\//, "")
    .replace(/[()_.\-/:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripEffortSuffix(normalizedKey) {
  return String(normalizedKey || "").replace(EFFORT_SUFFIX_RE, "").trim();
}

export function isDisallowedAlias(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return s === "flash" || s === "flash_lite" || s === "flash-lite" || s === "pro";
}

export function isBelowFloorModel(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return false;
  return BELOW_FLOOR_MODEL_RE.test(s) || s === "flash_lite" || s === "flash-lite";
}

export function parseWindowSeconds(rawWindow) {
  const m = String(rawWindow || "")
    .trim()
    .toLowerCase()
    .match(/^(\d+(?:\.\d+)?)\s*([smhdw])$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2];
  const mult =
    unit === "s" ? 1 :
    unit === "m" ? 60 :
    unit === "h" ? 3600 :
    unit === "d" ? 86400 :
    604800;
  return Math.round(val * mult);
}

/**
 * Parse `agy usage --json` output into normalized group/bucket records.
 * Rejects null/empty/boolean remaining_fraction so they never coerce to 0.
 */
export function parseUsageJson(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return [];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  const groups = parsed?.command?.data?.groups || parsed?.groups;
  if (!Array.isArray(groups)) return [];

  const out = [];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    const name = String(g.name || "").trim();
    if (!name) continue;

    const modelSet = new Set();
    if (Array.isArray(g.models)) {
      for (const m of g.models) {
        const s = String(m || "").trim();
        if (s) modelSet.add(s);
      }
    }
    const desc = String(g.description || "");
    const descMatch = desc.match(/models within this group:\s*([^\n]+)/i);
    if (descMatch) {
      for (const part of descMatch[1].split(",")) {
        const s = part.trim().replace(/\.$/, "");
        if (s) modelSet.add(s);
      }
    }

    const buckets = [];
    if (Array.isArray(g.buckets)) {
      for (let i = 0; i < g.buckets.length; i++) {
        const b = g.buckets[i];
        if (!b || typeof b !== "object") continue;
        const rawRem = b.remaining_fraction;
        if (typeof rawRem !== "number" || !Number.isFinite(rawRem) || rawRem < 0 || rawRem > 1) {
          continue;
        }
        const id = String(b.id || b.window || `b${i}`).trim();
        const windowStr = String(b.window || "").trim();
        const resetTime = typeof b.reset_time === "string" ? b.reset_time.trim() : "";
        buckets.push({
          id,
          key: `${name}::${id}`,
          window: windowStr,
          windowSec: parseWindowSeconds(windowStr),
          remainingFraction: rawRem,
          resetTime,
        });
      }
    }
    if (buckets.length === 0) continue;
    out.push({
      name,
      models: Array.from(modelSet),
      buckets,
    });
  }
  return out;
}

/**
 * Parse `agy models` tab-separated output (`<slug>\t<displayName>`).
 */
export function parseModelsOutput(rawText) {
  const models = [];
  const seen = new Set();
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const clean = line.replace(/\r/g, "").trim();
    if (!clean || !clean.includes("\t")) continue;
    const [rawSlug, ...rest] = clean.split("\t");
    const slug = rawSlug.trim();
    const display = rest.join("\t").trim();
    if (!slug || /\s/.test(slug) || !display) continue;
    const key = normalizeModelKey(slug);
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({ slug, display });
  }
  return models;
}

export function computePaceHeadroom(bucket, nowMs = Date.now()) {
  if (!bucket || !Number.isFinite(bucket.remainingFraction)) return null;
  if (!bucket.windowSec || bucket.windowSec <= 0 || !bucket.resetTime) return null;
  const resetMs = Date.parse(bucket.resetTime);
  if (!Number.isFinite(resetMs)) return null;
  const remainingMs = Math.max(0, resetMs - nowMs);
  const timeLeftFraction = Math.min(1, remainingMs / (bucket.windowSec * 1000));
  return {
    timeLeftFraction,
    paceHeadroom: bucket.remainingFraction / Math.max(timeLeftFraction, 0.05),
    expired: remainingMs === 0,
    remainingMs,
  };
}

/**
 * Classify a single bucket into GREEN / AMBER / RED with hysteresis.
 * - Expiry is evaluated independently of window duration.
 * - Hysteresis resets to GREEN only on a genuine forward rollover of parsed reset_time.
 */
export function classifyBucketState(bucket, prevEntry = null, nowMs = Date.now()) {
  const rem = bucket?.remainingFraction;
  if (!Number.isFinite(rem)) {
    return { state: "GREEN", paceHeadroom: null, expired: false, remainingMs: null };
  }

  const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : NaN;
  const hasValidReset = Number.isFinite(resetMs);
  const remainingMs = hasValidReset ? Math.max(0, resetMs - nowMs) : null;

  // Evaluate window expiry even when windowSec is unknown so stale caches fail open.
  if (hasValidReset && remainingMs === 0) {
    const paceInfo = computePaceHeadroom(bucket, nowMs);
    return {
      state: "GREEN",
      paceHeadroom: paceInfo ? paceInfo.paceHeadroom : null,
      expired: true,
      remainingMs: 0,
    };
  }

  let prevState =
    prevEntry && (prevEntry.state === "AMBER" || prevEntry.state === "RED")
      ? prevEntry.state
      : "GREEN";

  // Reset hysteresis only when the parsed reset instant moves strictly forward.
  const prevResetMs = prevEntry?.resetTime ? Date.parse(prevEntry.resetTime) : NaN;
  if (Number.isFinite(prevResetMs) && hasValidReset && resetMs > prevResetMs) {
    prevState = "GREEN";
  }

  const paceInfo = computePaceHeadroom(bucket, nowMs);
  const pace = paceInfo ? paceInfo.paceHeadroom : null;

  if (pace === null) {
    let next = prevState;
    if (prevState === "RED") {
      if (rem > 0.36) next = "GREEN";
      else if (rem > 0.16) next = "AMBER";
    } else if (prevState === "AMBER") {
      if (rem < 0.10) next = "RED";
      else if (rem > 0.36) next = "GREEN";
    } else {
      if (rem < 0.10) next = "RED";
      else if (rem < 0.30) next = "AMBER";
    }
    return { state: next, paceHeadroom: null, expired: false, remainingMs };
  }

  let next = prevState;
  if (prevState === "RED") {
    // Require rem >= 0.08 alongside pace > 0.75 so a <5% bucket cannot flap right before reset.
    const canExitRed = rem > 0.18 || (rem >= 0.08 && pace > 0.75);
    if (canExitRed) {
      next = rem > 0.40 || pace > 0.95 ? "GREEN" : "AMBER";
    }
  } else if (prevState === "AMBER") {
    if (rem < 0.05 || (rem < 0.12 && pace < 0.60)) {
      next = "RED";
    } else if (rem > 0.40 || pace > 0.95) {
      next = "GREEN";
    }
  } else {
    if (rem < 0.05 || (rem < 0.12 && pace < 0.60)) {
      next = "RED";
    } else if (rem < 0.35 && pace < 0.80) {
      next = "AMBER";
    }
  }

  return { state: next, paceHeadroom: pace, expired: false, remainingMs };
}

/**
 * Evaluate a snapshot, separating classification history (`prevBucketStates`)
 * from last announced state (`prevAnnouncedStates`).
 * `announcements` contains only non-GREEN buckets whose state changed since last announced.
 */
export function evaluateSnapshot(
  snapshot,
  prevBucketStates = {},
  nowMs = Date.now(),
  prevAnnouncedStates = {}
) {
  if (!snapshot || !Array.isArray(snapshot.groups)) {
    return {
      groups: [],
      nextBucketStates: { ...prevBucketStates },
      nextAnnouncedStates: { ...prevAnnouncedStates },
      announcements: [],
      nonGreen: [],
    };
  }
  const nextBucketStates = { ...prevBucketStates };
  const nextAnnouncedStates = { ...prevAnnouncedStates };
  const evaluatedGroups = [];
  const announcements = [];
  const nonGreen = [];

  for (const g of snapshot.groups) {
    let worst = null;
    for (const b of g.buckets || []) {
      const prev = prevBucketStates[b.key] || null;
      const cls = classifyBucketState(b, prev, nowMs);
      const entry = {
        groupName: g.name,
        bucket: b,
        state: cls.state,
        paceHeadroom: cls.paceHeadroom,
        expired: cls.expired,
        remainingMs: cls.remainingMs,
      };
      nextBucketStates[b.key] = { state: cls.state, resetTime: b.resetTime || "" };

      const lastAnnounced =
        prevAnnouncedStates[b.key] === "AMBER" || prevAnnouncedStates[b.key] === "RED"
          ? prevAnnouncedStates[b.key]
          : "GREEN";
      if (cls.state !== "GREEN" && cls.state !== lastAnnounced) {
        announcements.push({ ...entry, prevAnnounced: lastAnnounced });
      }
      nextAnnouncedStates[b.key] = cls.state;

      if (cls.state !== "GREEN") {
        nonGreen.push(entry);
      }

      if (
        !worst ||
        SEVERITY[cls.state] > SEVERITY[worst.state] ||
        (SEVERITY[cls.state] === SEVERITY[worst.state] &&
          b.remainingFraction < worst.bucket.remainingFraction)
      ) {
        worst = entry;
      }
    }
    if (worst) {
      evaluatedGroups.push({
        name: g.name,
        models: g.models || [],
        worst,
      });
    }
  }

  return {
    groups: evaluatedGroups,
    nextBucketStates,
    nextAnnouncedStates,
    announcements,
    nonGreen,
  };
}

/**
 * Find the most constrained (worst-case) quota group matching `modelRef`.
 * Matches exact normalized keys AND base keys with a single trailing effort
 * token stripped (e.g. `gemini-helium-medium` matches a group listing `gemini-helium`),
 * while never confusing distinct model revisions (e.g. `claude opus 4 6` vs `claude opus 5 5`).
 * Checks ALL groups so an earlier GREEN match never masks a later RED match.
 */
export function findGroupForModel(snapshot, evaluated, modelRef) {
  if (!snapshot || !evaluated || !modelRef) return null;
  const reqKey = normalizeModelKey(modelRef);
  const reqEffort = reqKey.match(EFFORT_SUFFIX_RE)?.[0]?.trim() || "";
  const exactKeys = new Set();
  const baseKeys = new Set();
  const addRef = (ref, allowExact = true) => {
    const k = normalizeModelKey(ref);
    if (!k) return;
    const b = stripEffortSuffix(k);
    if (b) baseKeys.add(b);
    if (allowExact) {
      const eff = k.match(EFFORT_SUFFIX_RE)?.[0]?.trim() || "";
      if (eff === reqEffort) {
        exactKeys.add(k);
      }
    }
  };
  addRef(modelRef, true);

  if (Array.isArray(snapshot.models)) {
    for (const m of snapshot.models) {
      const sk = normalizeModelKey(m.slug);
      const dk = normalizeModelKey(m.display);
      const sb = stripEffortSuffix(sk);
      const db = stripEffortSuffix(dk);
      if (exactKeys.has(sk) || exactKeys.has(dk)) {
        addRef(m.slug, true);
        addRef(m.display, true);
      } else if ((sb && baseKeys.has(sb)) || (db && baseKeys.has(db))) {
        addRef(m.slug, false);
        addRef(m.display, false);
      }
    }
  }

  const exactGroups = [];
  const baseGroups = [];
  for (const g of evaluated.groups || []) {
    let isExact = false;
    let isBase = false;
    for (const gm of g.models || []) {
      const gk = normalizeModelKey(gm);
      if (!gk) continue;
      if (exactKeys.has(gk)) {
        isExact = true;
        break;
      }
      const gb = stripEffortSuffix(gk);
      if (gb && baseKeys.has(gb)) {
        isBase = true;
      }
    }
    if (isExact) exactGroups.push(g);
    else if (isBase) baseGroups.push(g);
  }

  // Prefer exact-effort matches when present; fall back to base-model groups only if none matched exactly.
  const matchedGroups = exactGroups.length > 0 ? exactGroups : baseGroups;
  let worstGroup = null;
  for (const g of matchedGroups) {
    if (
      !worstGroup ||
      SEVERITY[g.worst.state] > SEVERITY[worstGroup.worst.state] ||
      (SEVERITY[g.worst.state] === SEVERITY[worstGroup.worst.state] &&
        g.worst.bucket.remainingFraction < worstGroup.worst.bucket.remainingFraction)
    ) {
      worstGroup = g;
    }
  }
  return worstGroup;
}

export function pickHealthiestAlternateGroup(evaluated, excludeGroupName = "") {
  if (!evaluated || !Array.isArray(evaluated.groups)) return null;
  const candidates = evaluated.groups.filter((g) => {
    if (g.name === excludeGroupName) return false;
    if (g.models.length > 0 && g.models.every((m) => isBelowFloorModel(m))) return false;
    return true;
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => {
    if (SEVERITY[a.worst.state] !== SEVERITY[b.worst.state]) {
      return SEVERITY[a.worst.state] - SEVERITY[b.worst.state];
    }
    const pa = a.worst.paceHeadroom ?? a.worst.bucket.remainingFraction;
    const pb = b.worst.paceHeadroom ?? b.worst.bucket.remainingFraction;
    if (pb !== pa) return pb - pa;
    return b.worst.bucket.remainingFraction - a.worst.bucket.remainingFraction;
  });
  return candidates[0];
}

export function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "now";
  const totalMin = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days}d${remH}h` : `${days}d`;
  }
  if (hours > 0) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  return `${mins}m`;
}

export function formatQuotaEntry(entry) {
  const pct = Math.round((entry.bucket.remainingFraction ?? 0) * 100);
  const reset = entry.remainingMs != null ? ` resets ${formatDurationShort(entry.remainingMs)}` : "";
  return `${entry.groupName}=${entry.state} (${pct}%${reset})`;
}

/**
 * Pick the best available model for a role ("builder" | "monitor" | "scout")
 * on a surface ("swarm" | "subagent"), strictly honoring the gemini-helium floor
 * and rejecting unverified aliases (`flash`, `flash_lite`, `pro`).
 */
export function resolveRoleModel({
  role,
  surface,
  state = "GREEN",
  cfg = {},
  snapshot = null,
  explicitSubagentAllowed = true,
}) {
  const isConstrained = state === "AMBER" || state === "RED";
  if (surface === "subagent" && !explicitSubagentAllowed) {
    return "inherit";
  }

  let candidates;
  if (surface === "subagent") {
    if (role === "scout") {
      candidates = [
        cfg.defaultSubagentScoutModel || "Gemini Helium (Low)",
        "Gemini Helium (Low)",
        "Gemini Helium (Medium)",
        "Gemini Helium (High)",
        "inherit",
      ];
    } else {
      const primary = isConstrained
        ? cfg.amberSubagentBuilderModel || "Gemini Helium (Low)"
        : cfg.defaultSubagentBuilderModel || "Gemini Helium (Medium)";
      candidates = [
        primary,
        "Gemini Helium (Medium)",
        "Gemini Helium (High)",
        "Gemini Helium (Low)",
        "inherit",
      ];
    }
  } else {
    if (role === "monitor") {
      candidates = [
        cfg.monitorModel || "gemini-helium-low",
        "gemini-helium-low",
        "gemini-helium-medium",
        "gemini-helium-high",
        "gemini-4-hydrogen-low",
      ];
    } else {
      const primary = isConstrained
        ? cfg.amberSwarmBuilderModel || "gemini-helium-low"
        : cfg.defaultSwarmBuilderModel || "gemini-helium-medium";
      candidates = [
        primary,
        "gemini-helium-medium",
        "gemini-helium-high",
        "gemini-helium-low",
        "gemini-4-hydrogen-medium",
      ];
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const c of candidates) {
    const s = String(c || "").trim();
    if (!s || isBelowFloorModel(s) || isDisallowedAlias(s)) continue;
    if (surface === "swarm" && s.toLowerCase() === "inherit") continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(s);
  }

  const catalog = Array.isArray(snapshot?.models) ? snapshot.models : [];
  if (catalog.length === 0) {
    return deduped[0] || (surface === "subagent" ? "inherit" : "");
  }

  for (const cand of deduped) {
    if (cand === "inherit") return "inherit";
    const ck = normalizeModelKey(cand);
    const hit = catalog.find(
      (m) => normalizeModelKey(m.slug) === ck || normalizeModelKey(m.display) === ck
    );
    if (hit && !isBelowFloorModel(hit.slug) && !isBelowFloorModel(hit.display)) {
      return surface === "subagent" ? hit.display : hit.slug;
    }
  }
  return surface === "subagent" ? "inherit" : "";
}

function shouldSkipRefresh(opts = {}) {
  if (opts.skipRefresh === true) return true;
  if (process.env.AGY_QUOTA_SKIP_REFRESH === "1") return true;
  if (process.env.AGY_HEADLESS_HOOK_GUARD === "1") return true;
  return false;
}

function hasRecentErrorBackoff(statePath, nowMs) {
  try {
    const st = fs.lstatSync(`${statePath}.err`);
    if (!st.isFile()) return false;
    return nowMs - st.mtimeMs < ERROR_BACKOFF_MS;
  } catch {
    return false;
  }
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dirPath);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`Cache directory is not a regular directory: ${dirPath}`);
  }
  try {
    if (typeof process.getuid === "function" && st.uid === process.getuid() && (st.mode & 0o077) !== 0) {
      fs.chmodSync(dirPath, 0o700);
    }
  } catch {
    // ignore permission adjustments on platforms without POSIX chmod/getuid
  }
}

function atomicWritePrivateFile(targetPath, content) {
  const tmp = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function inspectLockOwner(lockPath) {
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

function acquireOwnedLock(lockPath, nowMs = Date.now(), staleMs = LOCK_STALE_MS) {
  const token = `${process.pid}:${crypto.randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, token, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return token;
    } catch (err) {
      if (err?.code !== "EEXIST") return null;
      try {
        const st = fs.lstatSync(lockPath);
        const ageMs = nowMs - st.mtimeMs;
        const inspected = st.isFile() ? inspectLockOwner(lockPath) : { status: "nonfile", token: "" };
        if (inspected.status === "missing") continue;
        // Never reclaim a lock whose owner PID is still alive (even if paused past staleMs).
        const canReclaim =
          inspected.status === "nonfile" ||
          inspected.status === "dead" ||
          (inspected.status === "invalid" && ageMs > staleMs);
        if (canReclaim) {
          const prevToken = inspected.token;
          const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`;
          try {
            fs.renameSync(lockPath, stalePath);
            // If another live process replaced lockPath between lstat and rename, its token will differ;
            // restore it only via linkSync when the slot is still empty.
            if (st.isFile()) {
              const movedToken = fs.readFileSync(stalePath, "utf8");
              if (movedToken !== prevToken) {
                try {
                  fs.linkSync(stalePath, lockPath);
                } catch {
                  // slot already reclaimed
                }
              }
            }
            fs.unlinkSync(stalePath);
          } catch {
            // another process already reclaimed it
          }
          continue;
        }
      } catch {
        continue;
      }
      return null;
    }
  }
  return null;
}

function releaseOwnedLock(lockPath, token) {
  if (!token) return;
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isFile()) return;
    const current = fs.readFileSync(lockPath, "utf8");
    if (current === token) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore
  }
}

export function triggerBackgroundRefresh(statePath, opts = {}) {
  if (shouldSkipRefresh(opts)) return false;
  const nowMs = opts.nowMs ?? Date.now();
  if (hasRecentErrorBackoff(statePath, nowMs)) return false;
  try {
    ensurePrivateDir(path.dirname(statePath));
    const lockPath = `${statePath}.lock`;
    try {
      const st = fs.lstatSync(lockPath);
      if (st.isFile() && nowMs - st.mtimeMs <= LOCK_STALE_MS) return false;
    } catch {
      // no lock
    }
    const selfPath = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, ["--no-warnings", selfPath, "--refresh"], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        AGY_QUOTA_STATE_PATH: statePath,
        AGY_QUOTA_TTL_SEC: String(opts.ttlSec || 90),
        THINKING_ARCADE_DISABLED: "1",
        AGY_HEADLESS_HOOK_GUARD: "1",
        AGY_QUOTA_SKIP_REFRESH: "1",
      },
    });
    child.on("error", () => {
      // Fail open on async ENOENT/EACCES spawn failures.
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function readSnapshotFile(statePath, ttlSec, nowMs) {
  try {
    const st = fs.lstatSync(statePath);
    if (!st.isFile()) return { snapshot: null, stale: true };
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.groups)) {
      return { snapshot: null, stale: true };
    }
    const fetchedMs = Date.parse(parsed.fetchedAt || "");
    const stale = !(Number.isFinite(fetchedMs) && nowMs - fetchedMs <= ttlSec * 1000);
    return { snapshot: parsed, stale };
  } catch {
    return { snapshot: null, stale: true };
  }
}

export function readQuotaSnapshot(cfg = {}, opts = {}) {
  const statePath = getQuotaStatePath(opts);
  const ttlSec =
    Number.isFinite(cfg.quotaCacheTtlSec) && cfg.quotaCacheTtlSec > 0 ? cfg.quotaCacheTtlSec : 90;
  const nowMs = opts.nowMs ?? Date.now();
  const { snapshot, stale } = readSnapshotFile(statePath, ttlSec, nowMs);
  if (stale && !shouldSkipRefresh(opts)) {
    triggerBackgroundRefresh(statePath, { ...opts, ttlSec, nowMs });
  }
  return snapshot;
}

export function refreshQuotaSnapshot(opts = {}) {
  const statePath = getQuotaStatePath(opts);
  const lockPath = `${statePath}.lock`;
  const errPath = `${statePath}.err`;
  const agyBin = opts.agyBin || "agy";
  const ttlSec =
    Number.isFinite(opts.ttlSec) && opts.ttlSec > 0
      ? opts.ttlSec
      : Number(process.env.AGY_QUOTA_TTL_SEC) > 0
        ? Number(process.env.AGY_QUOTA_TTL_SEC)
        : 90;
  const nowMs = opts.nowMs ?? Date.now();

  try {
    ensurePrivateDir(path.dirname(statePath));
  } catch {
    return null;
  }
  const lockToken = acquireOwnedLock(lockPath, nowMs, LOCK_STALE_MS);
  if (!lockToken) return null;

  try {
    // Recheck freshness and error backoff under the lock so concurrent refreshers stay single-flight.
    if (!opts.force) {
      const existing = readSnapshotFile(statePath, ttlSec, nowMs);
      if (existing.snapshot && !existing.stale) {
        return existing.snapshot;
      }
      if (hasRecentErrorBackoff(statePath, nowMs)) {
        return null;
      }
    }

    const childEnv = {
      ...process.env,
      THINKING_ARCADE_DISABLED: "1",
      AGY_HEADLESS_HOOK_GUARD: "1",
      AGY_QUOTA_SKIP_REFRESH: "1",
    };
    const usageRes = spawnSync(agyBin, ["usage", "--json"], {
      encoding: "utf8",
      timeout: AGY_TIMEOUT_MS,
      env: childEnv,
    });
    if (usageRes.status !== 0) {
      atomicWritePrivateFile(errPath, `${new Date(nowMs).toISOString()}\n`);
      return null;
    }
    const groups = parseUsageJson(usageRes.stdout || "");
    if (groups.length === 0) {
      atomicWritePrivateFile(errPath, `${new Date(nowMs).toISOString()}\n`);
      return null;
    }

    let models = [];
    const modelsRes = spawnSync(agyBin, ["models"], {
      encoding: "utf8",
      timeout: AGY_TIMEOUT_MS,
      env: childEnv,
    });
    if (modelsRes.status === 0) {
      models = parseModelsOutput(modelsRes.stdout || "");
    }
    if (models.length === 0) {
      // Preserve previously cached models whenever `agy models` fails OR returns an empty catalog.
      const prev = readSnapshotFile(statePath, ttlSec, nowMs).snapshot;
      if (Array.isArray(prev?.models) && prev.models.length > 0) {
        models = prev.models;
      }
    }

    const snapshot = {
      version: 1,
      fetchedAt: new Date(nowMs).toISOString(),
      groups,
      models,
    };
    atomicWritePrivateFile(statePath, `${JSON.stringify(snapshot)}\n`);
    try {
      fs.unlinkSync(errPath);
    } catch {
      // ignore
    }
    return snapshot;
  } catch {
    try {
      atomicWritePrivateFile(errPath, `${new Date(nowMs).toISOString()}\n`);
    } catch {
      // ignore
    }
    return null;
  } finally {
    releaseOwnedLock(lockPath, lockToken);
  }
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
  if (process.argv.includes("--refresh")) {
    const force = process.argv.includes("--force");
    const snap = refreshQuotaSnapshot({ force });
    if (process.argv.includes("--print") && snap) {
      process.stdout.write(`${JSON.stringify(snap, null, 2)}\n`);
    }
    process.exit(snap ? 0 : 1);
  } else {
    const snap = readQuotaSnapshot();
    process.stdout.write(`${JSON.stringify(snap || {}, null, 2)}\n`);
  }
}
