import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyBucketState,
  evaluateSnapshot,
  findGroupForModel,
  formatDurationShort,
  isBelowFloorModel,
  normalizeModelKey,
  parseModelsOutput,
  parseUsageJson,
  parseWindowSeconds,
  pickHealthiestAlternateGroup,
  readQuotaSnapshot,
  resolveRoleModel,
} from "./quota-governor.mjs";
import { formatStatusline } from "./quota-statusline.mjs";

test("parseWindowSeconds, normalizeModelKey, and isBelowFloorModel handle valid and edge inputs", () => {
  assert.equal(parseWindowSeconds("5h"), 18000);
  assert.equal(parseWindowSeconds("20h"), 72000);
  assert.equal(parseWindowSeconds("7d"), 604800);
  assert.equal(parseWindowSeconds("30m"), 1800);
  assert.equal(parseWindowSeconds("unknown"), null);

  assert.equal(normalizeModelKey("Gemini Helium (Medium)"), "gemini helium medium");
  assert.equal(normalizeModelKey("models/gemini-helium-medium"), "gemini helium medium");
  assert.equal(normalizeModelKey("Claude Opus 5.5 (High)"), normalizeModelKey("claude-opus-5-5-high"));
  assert.equal(normalizeModelKey("GPT-6.2 Sol (High)"), normalizeModelKey("gpt-6.2-sol-high"));

  assert.equal(isBelowFloorModel("gemini-3.5-flash-lite"), true);
  assert.equal(isBelowFloorModel("Gemini 3.8 Flash"), true);
  assert.equal(isBelowFloorModel("flash_lite"), true);
  assert.equal(isBelowFloorModel("gemini-helium-low"), false);
  assert.equal(isBelowFloorModel("gemini-4-neon-medium"), false);
});

test("parseUsageJson and parseModelsOutput parse dynamic public payloads with leading noise", () => {
  const usageRaw =
    'Fetching...\n{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[' +
    '{"name":"Gemini Models","description":"Models within this group: Gemini 4 Neon (High), Gemini Helium (Medium), Gemini Helium (Low).","buckets":[' +
    '{"id":"g-5h","window":"5h","remaining_fraction":0.82,"reset_time":"2026-12-19T12:00:00Z"},' +
    '{"id":"g-7d","window":"7d","remaining_fraction":0.25,"reset_time":"2026-12-25T12:00:00Z"}' +
    ']},' +
    '{"name":"Third-Party Models","models":["Claude Opus 5.5 (High)","GPT-6.2 Sol (High)"],"buckets":[' +
    '{"id":"tp-20h","window":"20h","remaining_fraction":0.91,"reset_time":"2026-12-20T00:00:00Z"}' +
    ']}' +
    "]}}}\n";
  const groups = parseUsageJson(usageRaw);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].models, ["Gemini 4 Neon (High)", "Gemini Helium (Medium)", "Gemini Helium (Low)"]);
  assert.equal(groups[0].buckets.length, 2);
  assert.equal(groups[0].buckets[0].windowSec, 18000);
  assert.equal(groups[1].buckets[0].windowSec, 72000);

  const modelsRaw = [
    "Fetching available models...",
    "gemini-4-neon-high\tGemini 4 Neon (High)",
    "gemini-helium-medium\tGemini Helium (Medium)",
    "gemini-helium-low\tGemini Helium (Low)",
    "gpt-6.2-sol-high\tGPT-6.2 Sol (High)",
    "not a valid line",
  ].join("\n");
  const models = parseModelsOutput(modelsRaw);
  assert.equal(models.length, 4);
  assert.equal(models[1].slug, "gemini-helium-medium");
  assert.equal(models[1].display, "Gemini Helium (Medium)");

  assert.deepEqual(parseUsageJson("not json"), []);
  assert.deepEqual(parseModelsOutput(""), []);
});

test("classifyBucketState implements SRE pace hysteresis, near-reset stability, and reset_time auto-reset", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  const in16h = "2026-12-20T02:00:00Z"; // timeLeft = 16/20 = 0.80
  const in1h = "2026-12-19T11:00:00Z"; // timeLeft = 1/20 = 0.05

  // 30% left with 80% of window left -> pace = 0.375 -> AMBER
  const amber = classifyBucketState(
    { remainingFraction: 0.30, windowSec: 72000, resetTime: in16h },
    null,
    now
  );
  assert.equal(amber.state, "AMBER");

  // 20% left with only 5% of window left -> pace = 4.0 -> GREEN (no false alarm before reset!)
  const nearResetOk = classifyBucketState(
    { remainingFraction: 0.20, windowSec: 72000, resetTime: in1h },
    null,
    now
  );
  assert.equal(nearResetOk.state, "GREEN");

  // 37% left while already AMBER (pace = 0.37/0.8 = 0.46) -> stays AMBER (deadband < 0.40)
  const stayAmber = classifyBucketState(
    { remainingFraction: 0.37, windowSec: 72000, resetTime: in16h },
    { state: "AMBER", resetTime: in16h },
    now
  );
  assert.equal(stayAmber.state, "AMBER");

  // 42% left -> exits AMBER to GREEN
  const exitAmber = classifyBucketState(
    { remainingFraction: 0.42, windowSec: 72000, resetTime: in16h },
    { state: "AMBER", resetTime: in16h },
    now
  );
  assert.equal(exitAmber.state, "GREEN");

  // 4% left right before reset -> RED, and does NOT flap out of RED when pace = 0.04/0.05 = 0.80
  const redFloor = classifyBucketState(
    { remainingFraction: 0.04, windowSec: 72000, resetTime: in1h },
    { state: "RED", resetTime: in1h },
    now
  );
  assert.equal(redFloor.state, "RED");

  // 10% left with 5% window left (pace = 2.0, rem >= 0.08) -> exits RED to GREEN
  const exitRedNearReset = classifyBucketState(
    { remainingFraction: 0.10, windowSec: 72000, resetTime: in1h },
    { state: "RED", resetTime: in1h },
    now
  );
  assert.equal(exitRedNearReset.state, "GREEN");

  // New resetTime clears prior RED latch immediately
  const newWindow = classifyBucketState(
    { remainingFraction: 0.36, windowSec: 72000, resetTime: "2026-12-20T22:00:00Z" },
    { state: "RED", resetTime: in16h },
    now
  );
  assert.equal(newWindow.state, "GREEN");

  // Expired window fails open to GREEN
  const expired = classifyBucketState(
    { remainingFraction: 0.01, windowSec: 72000, resetTime: "2026-12-19T09:59:00Z" },
    { state: "RED", resetTime: "2026-12-19T09:59:00Z" },
    now
  );
  assert.equal(expired.state, "GREEN");
  assert.equal(expired.expired, true);

  // Unknown window falls back to static hysteresis
  const staticRed = classifyBucketState({ remainingFraction: 0.08, windowSec: null, resetTime: "" }, null, now);
  assert.equal(staticRed.state, "RED");
  const staticStay = classifyBucketState(
    { remainingFraction: 0.14, windowSec: null, resetTime: "" },
    { state: "RED", resetTime: "" },
    now
  );
  assert.equal(staticStay.state, "RED");
});

test("evaluateSnapshot selects worst bucket in multi-bucket group, tracks transitions, and skips below-floor alternates", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  const snapshot = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
      { slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" },
      { slug: "gpt-6.2-sol-high", display: "GPT-6.2 Sol (High)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini 4 Neon (High)", "Gemini Helium (Medium)", "Gemini Helium (Low)"],
        buckets: [
          { id: "5h", key: "Gemini Models::5h", window: "5h", windowSec: 18000, remainingFraction: 0.90, resetTime: "2026-12-19T14:00:00Z" },
          { id: "7d", key: "Gemini Models::7d", window: "7d", windowSec: 604800, remainingFraction: 0.08, resetTime: "2026-12-25T10:00:00Z" },
        ],
      },
      {
        name: "Legacy Lite",
        models: ["Gemini 3.5 Flash Lite"],
        buckets: [
          { id: "lite-20h", key: "Legacy Lite::lite-20h", window: "20h", windowSec: 72000, remainingFraction: 1.0, resetTime: "2026-12-20T06:00:00Z" },
        ],
      },
      {
        name: "Third-Party Models",
        models: ["GPT-6.2 Sol (High)"],
        buckets: [
          { id: "tp-20h", key: "Third-Party Models::tp-20h", window: "20h", windowSec: 72000, remainingFraction: 0.85, resetTime: "2026-12-20T04:00:00Z" },
        ],
      },
    ],
  };

  const ev1 = evaluateSnapshot(snapshot, {}, now, {});
  const gGroup = findGroupForModel(snapshot, ev1, "gemini-helium-medium");
  assert.equal(gGroup?.name, "Gemini Models");
  assert.equal(gGroup?.worst.state, "RED");
  assert.equal(ev1.announcements.length, 1);

  // Second call with saved state & announced state emits 0 announcements
  const ev2 = evaluateSnapshot(snapshot, ev1.nextBucketStates, now, ev1.nextAnnouncedStates);
  assert.equal(ev2.announcements.length, 0);

  // Healthiest alternate skips "Legacy Lite" (below floor) and picks "Third-Party Models"
  const alt = pickHealthiestAlternateGroup(ev1, "Gemini Models");
  assert.equal(alt?.name, "Third-Party Models");

  // Statusline formats raw percentages without mismatched health tags
  const line = formatStatusline(snapshot, now);
  assert.match(line, /8%\(/);
  assert.doesNotMatch(line, /8%!/);
  assert.match(line, /TP 85%/);
  assert.equal(formatDurationShort(90 * 60_000), "1h30m");
});

test("parseUsageJson rejects null/empty/boolean fractions; classifyBucketState handles durationless expiry and timestamp rollover", () => {
  const raw = JSON.stringify({
    groups: [
      {
        name: "Gemini Models",
        models: ["gemini-helium"],
        buckets: [
          { id: "bad-null", window: "5h", remaining_fraction: null },
          { id: "bad-empty", window: "5h", remaining_fraction: "" },
          { id: "bad-bool", window: "5h", remaining_fraction: false },
          { id: "good", window: "5h", remaining_fraction: 0.5 },
        ],
      },
    ],
  });
  const parsed = parseUsageJson(raw);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].buckets.length, 1);
  assert.equal(parsed[0].buckets[0].id, "good");

  const now = Date.parse("2026-12-19T10:00:00Z");
  // Unknown window duration with elapsed reset_time expires to GREEN (not stuck RED)
  const expNoWin = classifyBucketState(
    { remainingFraction: 0.01, windowSec: null, resetTime: "2026-12-19T09:59:00Z" },
    { state: "RED", resetTime: "2026-12-19T09:59:00Z" },
    now
  );
  assert.equal(expNoWin.state, "GREEN");
  assert.equal(expNoWin.expired, true);

  // Equivalent timestamp formatting (.000Z vs Z) does NOT clear hysteresis
  const sameInstant = classifyBucketState(
    { remainingFraction: 0.37, windowSec: 72000, resetTime: "2026-12-20T02:00:00.000Z" },
    { state: "AMBER", resetTime: "2026-12-20T02:00:00Z" },
    now
  );
  assert.equal(sameInstant.state, "AMBER");

  // Backward timestamp does NOT clear hysteresis
  const backward = classifyBucketState(
    { remainingFraction: 0.37, windowSec: 72000, resetTime: "2026-12-20T01:00:00Z" },
    { state: "AMBER", resetTime: "2026-12-20T02:00:00Z" },
    now
  );
  assert.equal(backward.state, "AMBER");

  // Forward rollover with same AMBER state suppresses duplicate announcement; GREEN recovery also suppressed
  const snap1 = {
    groups: [{
      name: "G",
      models: ["gemini-helium"],
      buckets: [{ id: "b", key: "G::b", window: "20h", windowSec: 72000, remainingFraction: 0.20, resetTime: "2026-12-20T02:00:00Z" }],
    }],
  };
  const r1 = evaluateSnapshot(snap1, {}, now, {});
  assert.equal(r1.announcements.length, 1);

  const snap2 = {
    groups: [{
      name: "G",
      models: ["gemini-helium"],
      buckets: [{ id: "b", key: "G::b", window: "20h", windowSec: 72000, remainingFraction: 0.20, resetTime: "2026-12-20T06:00:00Z" }],
    }],
  };
  const r2 = evaluateSnapshot(snap2, r1.nextBucketStates, now, r1.nextAnnouncedStates);
  assert.equal(r2.groups[0].worst.state, "AMBER");
  assert.equal(r2.announcements.length, 0);

  const snapGreen = {
    groups: [{
      name: "G",
      models: ["gemini-helium"],
      buckets: [{ id: "b", key: "G::b", window: "20h", windowSec: 72000, remainingFraction: 0.90, resetTime: "2026-12-20T06:00:00Z" }],
    }],
  };
  const r3 = evaluateSnapshot(snapGreen, r2.nextBucketStates, now, r2.nextAnnouncedStates);
  assert.equal(r3.groups[0].worst.state, "GREEN");
  assert.equal(r3.announcements.length, 0);
});

test("findGroupForModel matches base IDs across effort tiers and picks worst-case across multiple groups", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  const snap = {
    models: [{ slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" }],
    groups: [
      {
        name: "Primary Green",
        models: ["gemini-helium"],
        buckets: [{ id: "b1", key: "Primary Green::b1", window: "5h", windowSec: 18000, remainingFraction: 0.95, resetTime: "2026-12-19T14:00:00Z" }],
      },
      {
        name: "Secondary Red",
        models: ["Gemini Helium"],
        buckets: [{ id: "b2", key: "Secondary Red::b2", window: "7d", windowSec: 604800, remainingFraction: 0.04, resetTime: "2026-12-25T10:00:00Z" }],
      },
    ],
  };
  const ev = evaluateSnapshot(snap, {}, now, {});
  const worst = findGroupForModel(snap, ev, "gemini-helium-medium");
  assert.equal(worst?.name, "Secondary Red");
  assert.equal(worst?.worst.state, "RED");

  // Configured disallowed alias "flash" is ignored even when catalog is empty
  assert.equal(
    resolveRoleModel({ role: "monitor", surface: "swarm", cfg: { monitorModel: "flash" }, snapshot: null }),
    "gemini-helium-low"
  );
});

test("resolveRoleModel enforces Helium floor, steps up when effort missing, and handles absent catalog", () => {
  const snapshot = {
    models: [
      { slug: "gemini-helium-high", display: "Gemini Helium (High)" },
      { slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" },
    ],
  };

  // Medium missing -> steps up to High (never below floor)
  assert.equal(
    resolveRoleModel({ role: "builder", surface: "swarm", state: "GREEN", cfg: {}, snapshot }),
    "gemini-helium-high"
  );
  assert.equal(
    resolveRoleModel({ role: "builder", surface: "subagent", state: "GREEN", cfg: {}, snapshot }),
    "Gemini Helium (High)"
  );
  // Below-floor override ignored -> falls back to Helium High
  assert.equal(
    resolveRoleModel({
      role: "monitor",
      surface: "swarm",
      state: "GREEN",
      cfg: { monitorModel: "gemini-3.5-flash-lite" },
      snapshot,
    }),
    "gemini-helium-high"
  );

  // Catalog with zero Helium/Hydrogen models -> fail-open ("inherit" on subagent, "" on swarm)
  const noHelium = { models: [{ slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" }] };
  assert.equal(
    resolveRoleModel({ role: "builder", surface: "subagent", state: "GREEN", cfg: {}, snapshot: noHelium }),
    "inherit"
  );
  assert.equal(
    resolveRoleModel({ role: "builder", surface: "swarm", state: "GREEN", cfg: {}, snapshot: noHelium }),
    ""
  );

  // Missing cache fails open to null without spawning
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-test-"));
  const missing = readQuotaSnapshot({}, { statePath: path.join(tmpDir, "missing.json"), skipRefresh: true });
  assert.equal(missing, null);
});
