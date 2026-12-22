import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_QUOTA_BUCKETS_PATH,
  classifyBucketState,
  evaluateSnapshot,
  findGroupForModel,
  formatAvailableBucketsList,
  formatDurationShort,
  formatQuotaEntry,
  getQuotaBucketsPath,
  isBelowFloorModel,
  isGroupBelowFloor,
  listAvailableGroups,
  normalizeModelKey,
  parseModelsOutput,
  parseUsageJson,
  parseWindowSeconds,
  pickHealthiestAlternateGroup,
  readLocalAvailableBuckets,
  readQuotaSnapshot,
  refreshQuotaSnapshot,
  resolveRoleModel,
  sanitizeInline,
  saveLocalAvailableBuckets,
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
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("getQuotaBucketsPath follows precedence order and ignores blank values", (t) => {
  const prevBuckets = process.env.AGY_QUOTA_BUCKETS_PATH;
  const prevState = process.env.AGY_QUOTA_STATE_PATH;
  t.after(() => {
    if (prevBuckets === undefined) delete process.env.AGY_QUOTA_BUCKETS_PATH;
    else process.env.AGY_QUOTA_BUCKETS_PATH = prevBuckets;
    if (prevState === undefined) delete process.env.AGY_QUOTA_STATE_PATH;
    else process.env.AGY_QUOTA_STATE_PATH = prevState;
  });

  process.env.AGY_QUOTA_BUCKETS_PATH = "/env/buckets/custom.json";
  process.env.AGY_QUOTA_STATE_PATH = "/env/state/state.json";

  assert.equal(
    getQuotaBucketsPath({ bucketsPath: " /opt/buckets.json ", statePath: "/opt/state/state.json" }),
    "/opt/buckets.json"
  );
  assert.equal(
    getQuotaBucketsPath({ bucketsPath: "   ", statePath: "/opt/state/state.json" }),
    "/env/buckets/custom.json"
  );

  process.env.AGY_QUOTA_BUCKETS_PATH = "  ";
  assert.equal(
    getQuotaBucketsPath({ statePath: "/opt/state/state.json" }),
    path.join("/opt/state", "buckets.local.json")
  );

  assert.equal(
    getQuotaBucketsPath({ statePath: "" }),
    path.join("/env/state", "buckets.local.json")
  );

  delete process.env.AGY_QUOTA_BUCKETS_PATH;
  delete process.env.AGY_QUOTA_STATE_PATH;
  assert.equal(getQuotaBucketsPath(), DEFAULT_QUOTA_BUCKETS_PATH);
});

test("listAvailableGroups ranks and filters groups, and formatAvailableBucketsList compresses models and tags metadata", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  const snapshot = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [],
    groups: [
      {
        name: "Legacy Lite",
        models: ["Gemini 3.5 Flash Lite", "gemini-3.8-flash"],
        buckets: [
          { id: "l-20h", key: "Legacy Lite::l-20h", window: "20h", windowSec: 72000, remainingFraction: 1.0, resetTime: "2026-12-20T06:00:00Z" },
        ],
      },
      {
        name: "Gemini Models",
        models: [
          "Gemini Helium (Medium)",
          "gemini-helium-low",
          "Gemini Helium (High)",
          "GEMINI-HELIUM-XHIGH",
          "Gemini 4 Neon (High)",
        ],
        buckets: [
          { id: "g-5h", key: "Gemini Models::g-5h", window: "5h", windowSec: 18000, remainingFraction: 0.90, resetTime: "2026-12-19T14:00:00Z" },
          { id: "g-7d", key: "Gemini Models::g-7d", window: "7d", windowSec: 604800, remainingFraction: 0.08, resetTime: "2026-12-25T10:00:00Z" },
        ],
      },
      {
        name: "Beta Pool",
        models: ["GPT-6.2 Sol (High)"],
        buckets: [
          // pace = 0.80 / 0.80 = 1.0
          { id: "b-20h", key: "Beta Pool::b-20h", window: "20h", windowSec: 72000, remainingFraction: 0.80, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Alpha Pool",
        models: ["GPT-6.2 Sol (Medium)"],
        buckets: [
          // Same pace (1.0) and remainingFraction (0.80) -> beats Beta Pool alphabetically
          { id: "a-20h", key: "Alpha Pool::a-20h", window: "20h", windowSec: 72000, remainingFraction: 0.80, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Same Pace Lower Rem",
        models: ["GPT-6.2 Sol (Low)"],
        buckets: [
          // pace = 0.50 / 0.50 = 1.0, lower remainingFraction than Alpha/Beta
          { id: "s-20h", key: "Same Pace Lower Rem::s-20h", window: "20h", windowSec: 72000, remainingFraction: 0.50, resetTime: "2026-12-19T20:00:00Z" },
        ],
      },
      {
        name: "Amber Pool",
        models: [],
        buckets: [
          { id: "am-20h", key: "Amber Pool::am-20h", window: "20h", windowSec: 72000, remainingFraction: 0.25, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Static No Meta",
        models: [
          "Model A (High)",
          "Model B (Low)",
          "Model C (Medium)",
          "Model D-high",
          "Model E-low",
          "Model F (Max)",
          "Model G (None)",
          "Model H (Extra)",
        ],
        buckets: [
          // paceHeadroom null -> fallback remainingFraction = 0.60
          { id: "st", key: "Static No Meta::st", window: "", windowSec: null, remainingFraction: 0.60, resetTime: "" },
        ],
      },
    ],
  };

  assert.equal(isGroupBelowFloor(snapshot.groups[0]), true);
  assert.equal(isGroupBelowFloor({ models: ["Gemini 3.5 Flash Lite", "Gemini Helium (Low)"] }), false);
  assert.equal(isGroupBelowFloor({ models: [] }), false);
  assert.equal(isGroupBelowFloor(null), false);

  const ev = evaluateSnapshot(snapshot, {}, now, {});
  const geminiEv = ev.groups.find((g) => g.name === "Gemini Models");
  assert.equal(geminiEv?.buckets.length, 2);

  const ranked = listAvailableGroups(ev);
  assert.deepEqual(
    ranked.map((g) => g.name),
    [
      "Alpha Pool",
      "Beta Pool",
      "Same Pace Lower Rem",
      "Static No Meta",
      "Amber Pool",
      "Gemini Models",
      "Legacy Lite",
    ]
  );
  assert.equal(ranked.at(-1).belowFloor, true);

  const filtered = listAvailableGroups(ev, {
    excludeGroupName: "Alpha Pool",
    excludeGroupNames: new Set(["Beta Pool"]),
    includeBelowFloor: false,
  });
  assert.deepEqual(
    filtered.map((g) => g.name),
    ["Same Pace Lower Rem", "Static No Meta", "Amber Pool", "Gemini Models"]
  );
  assert.equal(pickHealthiestAlternateGroup(ev, "Alpha Pool")?.name, "Beta Pool");

  const formatted = formatAvailableBucketsList(ev, {
    excludeGroupNames: ["Alpha Pool", "Beta Pool", "Same Pace Lower Rem"],
  });
  const lines = formatted.split("\n");
  assert.deepEqual(lines, [
    "- Static No Meta: 60% GREEN [Model A, Model B, Model C, Model D, Model E, Model F, +2 more]",
    "- Amber Pool: 25% AMBER (resets 16h)",
    "- Gemini Models: 8% RED (resets 6d) [Gemini Helium, Gemini 4 Neon]",
    "- Legacy Lite: 100% GREEN (resets 20h, below floor) [Gemini 3.5 Flash Lite, gemini-3.8-flash]",
  ]);

  // includeModels: false omits bracketed model list
  assert.equal(
    formatAvailableBucketsList(ev, {
      excludeGroupNames: [
        "Alpha Pool",
        "Beta Pool",
        "Same Pace Lower Rem",
        "Static No Meta",
        "Amber Pool",
        "Legacy Lite",
      ],
      includeModels: false,
    }),
    "- Gemini Models: 8% RED (resets 6d)"
  );

  // string excludeGroupNames excludes the whole group name (not individual characters)
  assert.deepEqual(
    listAvailableGroups(ev, { excludeGroupNames: "Alpha Pool", includeBelowFloor: false }).map((g) => g.name),
    ["Beta Pool", "Same Pace Lower Rem", "Static No Meta", "Amber Pool", "Gemini Models"]
  );

  // onlyBelowFloor overrides includeBelowFloor: false and suppresses duplicate tag by default
  assert.equal(
    formatAvailableBucketsList(ev, { includeBelowFloor: false, onlyBelowFloor: true }),
    "- Legacy Lite: 100% GREEN (resets 20h) [Gemini 3.5 Flash Lite, gemini-3.8-flash]"
  );
  assert.equal(
    formatAvailableBucketsList(ev, { onlyBelowFloor: true, includeBelowFloorTag: true }),
    "- Legacy Lite: 100% GREEN (resets 20h, below floor) [Gemini 3.5 Flash Lite, gemini-3.8-flash]"
  );

  // Expired + below-floor group shows "reset pending, below floor"
  const expEv = evaluateSnapshot(
    {
      groups: [
        {
          name: "Legacy Lite",
          models: ["Gemini 3.5 Flash Lite"],
          buckets: [
            { id: "e", key: "Legacy Lite::e", window: "20h", windowSec: 72000, remainingFraction: 0.02, resetTime: "2026-12-19T09:00:00Z" },
          ],
        },
      ],
    },
    {},
    now,
    {}
  );
  assert.equal(
    formatAvailableBucketsList(expEv),
    "- Legacy Lite: 2% GREEN (reset pending, below floor) [Gemini 3.5 Flash Lite]"
  );
  assert.equal(formatAvailableBucketsList(expEv, { includeBelowFloor: false }), "");
});

test("saveLocalAvailableBuckets and readLocalAvailableBuckets gate on low quota, set 0o600, dedupe writes, and fail open", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-buckets-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const bucketsPath = path.join(tmpDir, "nested", "buckets.local.json");
  const now = Date.parse("2026-12-19T10:00:00Z");

  const makeSnap = (geminiRem, fetchedAt = "2026-12-19T10:00:00.000Z") => ({
    version: 1,
    fetchedAt,
    models: [],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Medium)"],
        buckets: [
          { id: "g-5h", key: "Gemini Models::g-5h", window: "5h", windowSec: 18000, remainingFraction: geminiRem, resetTime: "2026-12-19T14:00:00Z" },
          { id: "g-7d", key: "Gemini Models::g-7d", window: "7d", windowSec: 604800, remainingFraction: geminiRem, resetTime: "2026-12-25T10:00:00Z" },
        ],
      },
      {
        name: "Third-Party Models",
        models: ["GPT-6.2 Sol (High)"],
        buckets: [
          { id: "tp-exp", key: "Third-Party Models::tp-exp", window: "20h", windowSec: 72000, remainingFraction: 0.01, resetTime: "2026-12-19T09:00:00Z" },
        ],
      },
      {
        name: "No Reset Pool",
        models: [],
        buckets: [
          { id: "nr", key: "No Reset Pool::nr", window: "", windowSec: null, remainingFraction: 0.75, resetTime: "" },
        ],
      },
    ],
  });

  // GREEN snapshot does not create file when force=false, even when updateIfExists=true
  const greenSnap = makeSnap(0.95);
  const greenEv = evaluateSnapshot(greenSnap, {}, now, {});
  assert.equal(saveLocalAvailableBuckets(greenSnap, greenEv, { bucketsPath, nowMs: now }), null);
  assert.equal(
    saveLocalAvailableBuckets(greenSnap, greenEv, { bucketsPath, nowMs: now, updateIfExists: true }),
    null
  );
  assert.equal(fs.existsSync(bucketsPath), false);

  // Empty groups returns null
  assert.equal(saveLocalAvailableBuckets({ groups: [] }, evaluateSnapshot({ groups: [] }, {}, now, {}), { bucketsPath, force: true }), null);

  // Low snapshot writes 0o600 file with expected structure and deduplicated lowBuckets
  const lowSnap = makeSnap(0.08);
  const lowEv = evaluateSnapshot(lowSnap, {}, now, {});
  assert.equal(saveLocalAvailableBuckets(lowSnap, lowEv, { bucketsPath, nowMs: now }), bucketsPath);
  const st1 = fs.lstatSync(bucketsPath);
  if (process.platform !== "win32") {
    assert.equal(st1.mode & 0o777, 0o600);
  }
  const saved = readLocalAvailableBuckets({ bucketsPath });
  assert.equal(saved.version, 1);
  assert.equal(saved.fetchedAt, "2026-12-19T10:00:00.000Z");
  assert.deepEqual(saved.lowBuckets, ["Gemini Models"]);
  assert.equal(saved.groups.length, 3);
  const geminiRec = saved.groups.find((g) => g.name === "Gemini Models");
  assert.equal(geminiRec.remainingPct, 8);
  assert.equal(geminiRec.buckets.length, 2);
  assert.equal(saved.groups.find((g) => g.name === "Third-Party Models").resetsIn, "now");
  assert.equal(saved.groups.find((g) => g.name === "No Reset Pool").resetsIn, null);

  // Unchanged write with later nowMs is deduped (same inode & mtimeMs)
  assert.equal(saveLocalAvailableBuckets(lowSnap, lowEv, { bucketsPath, nowMs: now + 60_000 }), bucketsPath);
  const st2 = fs.lstatSync(bucketsPath);
  assert.equal(st2.ino, st1.ino);
  assert.equal(st2.mtimeMs, st1.mtimeMs);
  assert.equal(readLocalAvailableBuckets({ bucketsPath }).updatedAt, saved.updatedAt);

  // Changed remainingPct rewrites file (new updatedAt & remainingPct)
  const changedSnap = makeSnap(0.05);
  const changedEv = evaluateSnapshot(changedSnap, {}, now + 120_000, {});
  assert.equal(saveLocalAvailableBuckets(changedSnap, changedEv, { bucketsPath, nowMs: now + 120_000 }), bucketsPath);
  const updated = readLocalAvailableBuckets({ bucketsPath });
  assert.equal(updated.groups.find((g) => g.name === "Gemini Models").remainingPct, 5);
  assert.equal(updated.updatedAt, new Date(now + 120_000).toISOString());

  // Sub-bucket change (worst bucket unchanged, same fetchedAt) still triggers rewrite
  const subChangedSnap = {
    ...changedSnap,
    groups: changedSnap.groups.map((g) =>
      g.name === "Gemini Models"
        ? {
            ...g,
            buckets: g.buckets.map((b) => (b.id === "g-5h" ? { ...b, remainingFraction: 0.65 } : b)),
          }
        : g
    ),
  };
  const subChangedEv = evaluateSnapshot(subChangedSnap, {}, now + 180_000, {});
  assert.equal(
    saveLocalAvailableBuckets(subChangedSnap, subChangedEv, { bucketsPath, nowMs: now + 180_000 }),
    bucketsPath
  );
  const subUpdated = readLocalAvailableBuckets({ bucketsPath });
  assert.equal(
    subUpdated.groups.find((g) => g.name === "Gemini Models").buckets.find((b) => b.id === "g-5h").remainingPct,
    65
  );

  // Recovery to GREEN updates existing file when updateIfExists=true and dedupes subsequent unchanged GREEN writes
  assert.equal(
    saveLocalAvailableBuckets(greenSnap, greenEv, { bucketsPath, nowMs: now + 240_000, updateIfExists: true }),
    bucketsPath
  );
  const recovered = readLocalAvailableBuckets({ bucketsPath });
  assert.deepEqual(recovered.lowBuckets, []);
  assert.equal(recovered.groups.find((g) => g.name === "Gemini Models").state, "GREEN");
  const stRec1 = fs.lstatSync(bucketsPath);
  assert.equal(
    saveLocalAvailableBuckets(greenSnap, greenEv, { bucketsPath, nowMs: now + 300_000, updateIfExists: true }),
    bucketsPath
  );
  const stRec2 = fs.lstatSync(bucketsPath);
  assert.equal(stRec2.ino, stRec1.ino);
  assert.equal(stRec2.mtimeMs, stRec1.mtimeMs);

  // Invalid nowMs fails open inside try/catch without throwing
  assert.equal(
    saveLocalAvailableBuckets(lowSnap, lowEv, { bucketsPath, nowMs: Number.NaN, force: true }),
    null
  );

  // Fail-open on missing, symlink, invalid JSON, and invalid schema
  assert.equal(readLocalAvailableBuckets({ bucketsPath: path.join(tmpDir, "missing.json") }), null);
  const linkPath = path.join(tmpDir, "link.json");
  fs.symlinkSync(bucketsPath, linkPath);
  assert.equal(readLocalAvailableBuckets({ bucketsPath: linkPath }), null);
  const badJson = path.join(tmpDir, "bad.json");
  fs.writeFileSync(badJson, "{not-json");
  assert.equal(readLocalAvailableBuckets({ bucketsPath: badJson }), null);
  const badSchema = path.join(tmpDir, "bad-schema.json");
  fs.writeFileSync(badSchema, JSON.stringify({ version: 1 }));
  assert.equal(readLocalAvailableBuckets({ bucketsPath: badSchema }), null);
});

test("refreshQuotaSnapshot writes sibling buckets.local.json only when at least one bucket is low", (t) => {
  const prevBuckets = process.env.AGY_QUOTA_BUCKETS_PATH;
  t.after(() => {
    if (prevBuckets === undefined) delete process.env.AGY_QUOTA_BUCKETS_PATH;
    else process.env.AGY_QUOTA_BUCKETS_PATH = prevBuckets;
  });
  delete process.env.AGY_QUOTA_BUCKETS_PATH;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-refresh-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-19T10:00:00Z");

  const makeFakeAgy = (name, geminiRem) => {
    const payload = JSON.stringify({
      groups: [
        {
          name: "Gemini Models",
          models: ["Gemini Helium (Medium)"],
          buckets: [
            { id: "g-20h", window: "20h", remaining_fraction: geminiRem, reset_time: "2026-12-20T02:00:00Z" },
          ],
        },
        {
          name: "Third-Party Models",
          models: ["GPT-6.2 Sol (High)"],
          buckets: [
            { id: "tp-20h", window: "20h", remaining_fraction: 0.90, reset_time: "2026-12-20T02:00:00Z" },
          ],
        },
      ],
    });
    const scriptPath = path.join(tmpDir, name);
    fs.writeFileSync(
      scriptPath,
      `#!/bin/sh\nif [ "$1" = "usage" ]; then\n  printf '%s\\n' '${payload}'\nelse\n  printf 'gemini-helium-medium\\tGemini Helium (Medium)\\n'\nfi\n`,
      { mode: 0o755 }
    );
    return scriptPath;
  };

  const stateDir = path.join(tmpDir, "cache");
  const statePath = path.join(stateDir, "state.json");
  const siblingBuckets = path.join(stateDir, "buckets.local.json");

  const greenBin = makeFakeAgy("agy-green", 0.92);
  assert.ok(refreshQuotaSnapshot({ statePath, agyBin: greenBin, nowMs: now, force: true }));
  assert.equal(fs.existsSync(statePath), true);
  assert.equal(fs.existsSync(siblingBuckets), false);

  const lowBin = makeFakeAgy("agy-low", 0.20);
  assert.ok(refreshQuotaSnapshot({ statePath, agyBin: lowBin, nowMs: now + 1000, force: true }));
  assert.equal(fs.existsSync(siblingBuckets), true);
  const saved = readLocalAvailableBuckets({ statePath });
  assert.deepEqual(saved?.lowBuckets, ["Gemini Models"]);
  assert.deepEqual(saved?.groups.map((g) => g.name), ["Third-Party Models", "Gemini Models"]);

  // Recovery refresh to GREEN updates existing sibling buckets.local.json with lowBuckets: []
  assert.ok(refreshQuotaSnapshot({ statePath, agyBin: greenBin, nowMs: now + 2000, force: true }));
  const recovered = readLocalAvailableBuckets({ statePath });
  assert.deepEqual(recovered?.lowBuckets, []);
  assert.equal(recovered?.groups.find((g) => g.name === "Gemini Models")?.state, "GREEN");
});

test("sanitizeInline strips newlines in formatted output while preserving raw names in saved records", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-sanitize-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const bucketsPath = path.join(tmpDir, "buckets.local.json");
  const now = Date.parse("2026-12-19T10:00:00Z");

  assert.equal(sanitizeInline("  Gemini\r\n  Models\nPool  "), "Gemini Models Pool");

  const snap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [],
    groups: [
      {
        name: "Gemini\nModels\r\nPool",
        models: ["Gemini Helium\n(Medium)", "Gemini 4\r\nNeon (High)"],
        buckets: [
          { id: "g-20h", key: "Gemini\nModels\r\nPool::g-20h", window: "20h", windowSec: 72000, remainingFraction: 0.25, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
    ],
  };
  const ev = evaluateSnapshot(snap, {}, now, {});
  assert.equal(
    formatAvailableBucketsList(ev),
    "- Gemini Models Pool: 25% AMBER (resets 16h) [Gemini Helium, Gemini 4 Neon]"
  );
  assert.equal(formatQuotaEntry(ev.nonGreen[0]), "Gemini Models Pool=AMBER (25% resets 16h)");

  assert.equal(saveLocalAvailableBuckets(snap, ev, { bucketsPath, nowMs: now }), bucketsPath);
  const saved = readLocalAvailableBuckets({ bucketsPath });
  assert.equal(saved.groups[0].name, "Gemini\nModels\r\nPool");
});

test("CLI --buckets prints live snapshot, falls back to saved buckets.local.json, supports --json, and exits 0 silently when absent", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-cli-buckets-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "quota-governor.mjs");
  const statePath = path.join(tmpDir, "state.json");
  const bucketsPath = path.join(tmpDir, "buckets.local.json");
  const env = {
    ...process.env,
    AGY_QUOTA_STATE_PATH: statePath,
    AGY_QUOTA_BUCKETS_PATH: bucketsPath,
    AGY_QUOTA_SKIP_REFRESH: "1",
  };
  const runCli = (...args) =>
    execFileSync(process.execPath, ["--no-warnings", scriptPath, ...args], { env, encoding: "utf8" });

  // Neither file exists -> silent exit 0
  assert.equal(runCli("--buckets"), "");
  assert.equal(runCli("--buckets", "--json"), "");

  // Live snapshot with eligible + below-floor group
  const futureReset = new Date(Date.now() + 16 * 3600_000).toISOString();
  const snap = {
    version: 1,
    fetchedAt: new Date().toISOString(),
    models: [],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Medium)"],
        buckets: [
          { id: "g-20h", key: "Gemini Models::g-20h", window: "20h", windowSec: 72000, remainingFraction: 0.25, resetTime: futureReset },
        ],
      },
      {
        name: "Third-Party Models",
        models: ["GPT-6.2 Sol (High)"],
        buckets: [
          { id: "tp-20h", key: "Third-Party Models::tp-20h", window: "20h", windowSec: 72000, remainingFraction: 0.90, resetTime: futureReset },
        ],
      },
      {
        name: "Legacy Lite",
        models: ["Gemini 3.5 Flash Lite"],
        buckets: [
          { id: "l-20h", key: "Legacy Lite::l-20h", window: "20h", windowSec: 72000, remainingFraction: 1.0, resetTime: futureReset },
        ],
      },
    ],
  };
  fs.writeFileSync(statePath, JSON.stringify(snap));

  const liveText = runCli("--buckets");
  assert.match(liveText, /- Third-Party Models: 90% GREEN/);
  assert.match(liveText, /- Gemini Models: 25% AMBER/);
  assert.match(liveText, /\nBelow floor \(do not route\):\n- Legacy Lite: 100% GREEN/);
  const liveJson = JSON.parse(runCli("--buckets", "--json"));
  assert.equal(liveJson.version, 1);
  assert.deepEqual(liveJson.lowBuckets, ["Gemini Models"]);
  assert.equal(liveJson.groups.length, 3);

  // Remove live state, persist saved buckets.local.json -> CLI falls back cleanly
  fs.unlinkSync(statePath);
  fs.writeFileSync(bucketsPath, JSON.stringify(liveJson));
  const fallbackText = runCli("--buckets");
  assert.match(fallbackText, /- Third-Party Models: 90% GREEN/);
  assert.match(fallbackText, /- Gemini Models: 25% AMBER/);
  assert.match(fallbackText, /\nBelow floor \(do not route\):\n- Legacy Lite: 100% GREEN/);
  const fallbackJson = JSON.parse(runCli("--buckets", "--json"));
  assert.deepEqual(fallbackJson.lowBuckets, ["Gemini Models"]);
});
