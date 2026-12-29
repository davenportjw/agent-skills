# Agent Guardrails Plugin

Zero-dependency Google Antigravity lifecycle hooks (`hooks.json`) and lean custom agents (`agents/`) that enforce coding-agent hygiene, automated delegation, and dynamic SRE-style quota pacing at runtime where prose-only rules drift.

- **Model floor:** `gemini-helium` is the lowest routed model (never routes to Gemini 3.5/3.8).
- **Dynamic bucket discovery:** Reads live quota groups and available models from `agy usage --json` and `agy models` into `~/.cache/agy-quota-governor/state.json` (no hardcoded bucket names or private model IDs). Hooks read the cached JSON in `<1ms`, refresh asynchronously when stale, and fail open if absent.
- **Local-only low-quota bucket list:** Whenever at least one bucket is `AMBER` or `RED`, all discovered buckets (ranked by health, below-floor groups last) are written to `~/.cache/agy-quota-governor/buckets.local.json` (override via `AGY_QUOTA_BUCKETS_PATH`) with mode `0o600`; if the file already exists, it is refreshed with `lowBuckets: []` when quota recovers to `GREEN`. This file stays strictly machine-local and is never committed because available buckets vary by team.

## What It Enforces

| Hook Event | Matcher | Behavior |
| :--- | :--- | :--- |
| `SessionStart` | *(all sessions)* | Triggers async refresh if stale; emits a `[GUARDRAIL: QUOTA]` notice listing **all** available buckets (and saves `~/.cache/agy-quota-governor/buckets.local.json`) **only** if a quota bucket is already `AMBER`/`RED` (silent when `GREEN`). |
| `PreToolUse` | `run_command` | Blocks missing `rg` / `rtk rg` (detected dynamically via `PATH`), blocks `sed -n` line-slicing on code files (including Godot `.gd`, `.gdshader`, `.gdshaderinc`), blocks structural declaration regex `grep`/`rg` on code targets (nudge to `ast-graph`), denies chained duplicate batchable `ast-graph` calls (`outline`/`symbol`/`search`/`refs`, toggleable via `chained-ast`) in favor of single-call batching, and auto-quarantines un-redirected non-backgrounded verbose commands skipped by `rtk` (including `cd ... &&` prefixes, `godot`/`run-godot-bounded.mjs`/`verify-capture.mjs`, `blender`, `flutter test/analyze/build`, `swift test/build`, `xcodebuild`, untailed `docker compose logs` / `kubectl logs`) to a scratch log while preserving exit codes. |
| `PreToolUse` | `read_file\|view_file` | Auto-expands (`autoExpandMicroLoop: true` default) a 3rd nearby `<=260`-line read slice (within 120 lines of an earlier slice) up to 700 contiguous lines (capped at actual file EOF) via `overwrite` while leaving distant/jumping symbol reads untouched so they do not bloat context or hit the 46 KB cap (or denies once when `autoExpandMicroLoop: false`). Tracks 46 KB-aware `coveredRanges` to emit a `[GUARDRAIL: DUPLICATE READ]` advisory after repeated unedited overlapping reads and flags `>=4` reads of the same file only when ranges overlap (or across compaction), avoiding false alarms on sequential non-overlapping chunk reads. |
| `PreToolUse` | `edit_file\|write_file` | **Root-edit delegation latch (`root-edit-latch`):** allows subagents, artifacts, non-code files, executor models (`helium`/`hydrogen`/`flash`), `direct:` / `no delegate` prompts, and up to `rootEditBudget` distinct code files (default `3`) and `rootEditCallBudget` code edit calls per user turn (default `8`, `0` disables the call cap; keeps atomic 1–3 file spine/shader/contract cuts warm in the frontier root while catching monolith grinding and `>=4`-file waves). Past budget, returns `rootEditAction` (`"deny"` default, or `"ask"`) redirecting remaining edits to `builder`. Capped at `"ask"` on `orchestrator`/`coordinator` slugs. |
| `PreToolUse` | `swarm\|invoke_subagent` | Pre-validates `swarm add` worker names; normalizes public display model names (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini Helium`, `Gemini 4 Hydrogen`, `Claude Opus/Sonnet 5.5`, `GPT-6.3 Astra`, `GPT-6.2 Sol`); pins `monitor` workers to `gemini-helium-low`; pins omitted swarm builders via dynamic quota state (`gemini-helium-medium` in `GREEN`, auto-stepping up to `gemini-helium-high` for spatial/3D/Blender/`.gdshader` work when quota health is `GREEN` (or `UNKNOWN` before cache initialization), and falling back to `gemini-helium-low` in `AMBER`); enforces active worker fan-out caps (`4` in `GREEN`, `2` in `AMBER`); gates `RED` buckets with `"ask"` listing **all** available alternate buckets (not just one) and referencing the saved local bucket list; injects `[SWARM WORKER HYGIENE]` including explicit `rtk` command prefixing for hookless swarm workers; defaults **omitted** (or disallowed-alias / below-floor) `builder` (`Gemini Helium (Medium)` in `GREEN`, upgrading omitted `Model` to `Gemini Helium (High)` for spatial/3D/Blender/shader work when quota health is `GREEN` (or `UNKNOWN` before cache initialization), and `Gemini Helium (Low)` in `AMBER`) and `scout`/`research` (`Gemini Helium (Low)`) subagent models on Antigravity App (or `"inherit"` on alias-only CLI/IDE), while **preserving explicit eligible choices—including `"inherit"`**—so the main agent can match tier to complexity and quota (leaving `browser` and `image-generator` untouched); keeps `critic` subagents strictly on frontier models (rewriting lightweight/below-floor models to `inherit`, denying non-frontier parent inheritance, and capping omitted/`inherit` `critic` spawns on `Carbon`/`XHigh` roots to `defaultSubagentCriticModel`, default `Gemini Neon (High)`); rewrites `pro`/`flash`/`flash_lite` and below-floor aliases on other subagents to `inherit`; injects `[SUBAGENT HYGIENE]` (including isolated `$PWD` worktree hygiene) into `invoke_subagent(TypeName="self")` prompts; and requires a verification command (`Verify:`/`Verification:`/`Test command:`/`Check:`) on `builder` Work Orders (`builder-work-order`). |
| `PostToolUse` | `swarm` | Tracks confirmed active non-monitor swarm workers (`add`/`kill`/`kill_all`) for fan-out caps. |
| `PostToolUse` | edit/write tools | Resets per-file read slice counters after edits, tracks monolith read-then-edit churn cycles (`[GUARDRAIL: HOT FILE CHURN]` at `repeatReadWarnCount`), and records confirmed root code edits toward `rootEditBudget` and `rootEditCallBudget`. |
| `PreInvocation` | *(all turns)* | Tail-reads the active transcript (skipping redundant re-parses when unchanged) to inject a non-blocking `[GUARDRAIL: FAN-OUT ADVISORY]` at **220K** (`ctxFanoutLimit`, root sessions only) and `[GUARDRAIL: CONTEXT]` advisories at **380K** and **420K** tokens (preserving per-file `totalReads`/`rereadWarned` hot-file memory across compaction `CHECKPOINT`s while resetting `editRereadCycles`), transition-only `[GUARDRAIL: QUOTA]` notices listing **all** available buckets (and saving the local bucket list) when a bucket enters `AMBER`/`RED`, `[GUARDRAIL: LOG QUARANTINE]` alerts after truncated output, and `[GUARDRAIL: SWARM POLLING]` alerts after consecutive bare `read_board`/`swarm_wait` turns. |

## Bundled Custom Agents (`agents/`)

Auto-discovered by Antigravity once the plugin is linked:

- `builder.md` (`subagent: true`, `excludeDefaultComponents: true`): lean implementation worker executing a 4-field Work Order (`Scope`, `Do not touch`, `Verify`, stop after 2 identical failures) and returning a `<=150`-token receipt.
- `scout.md` (`subagent: true`, `excludeDefaultComponents: true`): inspection / entropy-sponge subagent (no edit/write tools; sandboxed `run_command` restricted by policy to read-only inspection) returning a `<=250`-token summary with `file://` links.
- `critic.md` (`subagent: true`, `excludeDefaultComponents: true`): lean read-only Pre-Opus Brutal Critic (frontier same-family `model: inherit`, capped at `defaultSubagentCriticModel` / `Gemini Neon (High)` on Carbon/XHigh roots when bucket health permits; no edit/write tools) that inspects live runs, videos/screenshots, and touched code with fresh eyes, enforces a hard `>= 9.0/10` minimum floor (`>= 9.0/10` iterative Stage 2, `>= 9.5/10` Stage 3 ship gate; nothing `< 9.0/10` or with any P0 clears `READY_FOR_OPUS`) that locks both Pass 1 dimensions and P0 scope across passes, and partitions `FIX_FIRST` findings by disjoint file/subsystem ownership for parallel `builder` fan-out before opposite-family Opus verification.
- `lead.md` (`mainAgent: true`, `excludeDefaultComponents: true`): strict planner-only main agent omitting `edit_file`, `write_file`, and `run_command`.

## CLI Statusline Helper

`scripts/quota-statusline.mjs` prints a compact 1-line summary of **raw remaining quota percentages** (lowest unexpired bucket per group, e.g. `Pro 97% · TP 66%`, appending reset countdown when `<35%`) without hysteresis health tags so it never disagrees with per-conversation deadband routing state:

```bash
node --no-warnings ~/.gemini/config/plugins/agent-guardrails/scripts/quota-statusline.mjs
```

Refresh manually at any time with:

```bash
node --no-warnings ~/.gemini/config/plugins/agent-guardrails/scripts/quota-governor.mjs --refresh --print
```

Inspect ranked available buckets (from the live cache, or the saved local bucket list as a fallback; add `--json` for structured output):

```bash
node --no-warnings ~/.gemini/config/plugins/agent-guardrails/scripts/quota-governor.mjs --buckets
```

## Install (Google Antigravity)

```bash
mkdir -p ~/.gemini/config/plugins
dst="$HOME/.gemini/config/plugins/agent-guardrails"
[ -d "$dst" ] && [ ! -L "$dst" ] && mv "$dst" "${dst}.bak.$(date +%s)"
ln -sfn "$(pwd)/plugins/agent-guardrails" "$dst"
```

## Machine-Local / Private Overrides

Keep private rules or custom thresholds out of git by creating `~/.gemini/config/agent-guardrails.local.json` (or setting `AGY_GUARDRAILS_CONFIG`):

```json
{
  "ctxFanoutLimit": 220000,
  "ctxSoftLimit": 380000,
  "ctxHardLimit": 420000,
  "ctxRepeatStep": 0,
  "smallSliceMaxLines": 260,
  "autoExpandMicroLoop": true,
  "microLoopTriggerCount": 2,
  "repeatReadWarnCount": 4,
  "quarantineTailLines": 120,
  "monitorModel": "gemini-helium-low",
  "defaultSwarmBuilderModel": "gemini-helium-medium",
  "defaultSwarmSpatialBuilderModel": "gemini-helium-high",
  "amberSwarmBuilderModel": "gemini-helium-low",
  "defaultSubagentBuilderModel": "Gemini Helium (Medium)",
  "defaultSubagentSpatialBuilderModel": "Gemini Helium (High)",
  "amberSubagentBuilderModel": "Gemini Helium (Low)",
  "defaultSubagentScoutModel": "Gemini Helium (Low)",
  "defaultSubagentCriticModel": "Gemini Neon (High)",
  "subagentModelMode": "auto",
  "maxSwarmWorkersGreen": 4,
  "maxSwarmWorkersAmber": 2,
  "quotaCacheTtlSec": 90,
  "rootEditBudget": 3,
  "rootEditCallBudget": 8,
  "rootEditAction": "deny",
  "requireBuilderWorkOrder": true,
  "disableChecks": [],
  "blockedExecutables": [],
  "extraVerbosePrefixes": ["bazel test"]
}
```

Valid `disableChecks` values: `missing-rg`, `sed-code`, `structural-grep`, `chained-ast`, `log-quarantine`, `micro-loop`, `swarm-process`, `quota-governor`, `root-edit-latch`, `builder-work-order`, `context`, `swarm-poll`.

## Tests

```bash
node --test plugins/agent-guardrails/scripts/quota-governor.test.mjs plugins/agent-guardrails/scripts/guardrails.test.mjs
```
