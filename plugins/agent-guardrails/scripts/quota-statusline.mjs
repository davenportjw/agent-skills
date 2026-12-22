#!/usr/bin/env node
/**
 * Compact 1-line CLI statusline reader for the Antigravity quota governor.
 * Displays raw remaining quota percentages (lowest active bucket per group)
 * without hysteresis health tags, so it never disagrees with per-conversation
 * deadband routing state.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { formatDurationShort, readQuotaSnapshot } from "./quota-governor.mjs";

function shortLabel(groupName) {
  const words = String(groupName || "")
    .replace(/[^a-zA-Z0-9\s]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w && w.toLowerCase() !== "models" && w.toLowerCase() !== "gemini");
  if (words.length === 0) {
    return String(groupName || "Q").trim().slice(0, 6);
  }
  if (words.length === 1) {
    return words[0].slice(0, 4);
  }
  return words.map((w) => w[0].toUpperCase()).join("").slice(0, 4);
}

export function formatStatusline(snapshot, nowMs = Date.now()) {
  if (!snapshot || !Array.isArray(snapshot.groups) || snapshot.groups.length === 0) return "";
  const parts = [];
  for (const g of snapshot.groups) {
    let lowest = null;
    for (const b of g.buckets || []) {
      if (!Number.isFinite(b.remainingFraction)) continue;
      const resetMs = b.resetTime ? Date.parse(b.resetTime) : NaN;
      if (Number.isFinite(resetMs) && nowMs >= resetMs) continue; // skip expired stale bucket
      const remainingMs = Number.isFinite(resetMs) ? resetMs - nowMs : null;
      if (!lowest || b.remainingFraction < lowest.rem) {
        lowest = { rem: b.remainingFraction, remainingMs };
      }
    }
    if (!lowest) continue;
    const pct = Math.round(lowest.rem * 100);
    const label = shortLabel(g.name);
    const reset =
      lowest.rem < 0.35 && lowest.remainingMs != null
        ? `(${formatDurationShort(lowest.remainingMs)})`
        : "";
    parts.push(`${label} ${pct}%${reset}`);
  }
  return parts.join(" · ");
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
  const snap = readQuotaSnapshot();
  const line = formatStatusline(snap);
  if (line) process.stdout.write(`${line}\n`);
}
