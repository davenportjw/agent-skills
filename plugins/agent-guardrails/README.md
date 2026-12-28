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
| `PreToolUse` | `read_file\|view_file` | Auto-expands (`autoExpandMicroLoop: true` default) a 3rd nearby `<=260`-line read slice (within 120 lines of an earlier slice) or clustered jumping monolith scan (4th+ small code read within 400 lines, or 5th+ small code read anywhere on the same unedited file) up to 700 contiguous lines (capped at actual file EOF) via `overwrite` while leaving 3–4 distant targeted symbol reads untouched (or denies once when `autoExpandMicroLoop: false`). Tracks 46 KB-aware `coveredRanges` to emit a `[GUARDRAIL: DUPLICATE READ]` advisory after repeated unedited overlapping reads and flags `>=4` unedited reads of the same file. |
| `PreToolUse` | `edit_file\|write_file` | **Root-edit delegation latch (`root-edit-latch`):** allows subagents, artifacts, non-code files, executor models (`helium`/`hydrogen`/`flash`), `direct:` / `no delegate` prompts, and up to `rootEditBudget` distinct code files per user turn (default `1`). Past budget, returns `rootEditAction` (`"ask"` default, or `"deny"`) redirecting remaining edits to `builder`. Capped at `"ask"` on `orchestrator`/`coordinator` slugs. |
| `PreToolUse` | `swarm\|invoke_subagent` | Pre-validates `swarm add` worker names; normalizes public display model names (`Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini Helium`, `Gemini 4 Hydrogen`, `Claude Opus/Sonnet 5.5`, `GPT-6.3 Astra`, `GPT-6.2 Sol`); pins `monitor` workers to `gemini-helium-low`; pins omitted swarm builders via dynamic quota state (`gemini-helium-medium` in `GREEN`, `gemini-helium-low` in `AMBER`); enforces active worker fan-out caps (`4` in `GREEN`, `2` in `AMBER`); gates `RED` buckets with `"ask"` listing **all** available alternate buckets (not just one) and referencing the saved local bucket list; defaults **omitted** (or disallowed-alias / below-floor) `builder` (`Gemini Helium (Medium)`/`Low`) and `scout`/`research` (`Gemini Helium (Low)`) subagent models on Antigravity App (or `"inherit"` on alias-only CLI/IDE), while **preserving explicit eligible choices—including `"inherit"`**—so the main agent can match tier to complexity and quota (leaving `browser` and `image-generator` untouched); keeps `critic` subagents strictly on frontier models (rewriting lightweight/below-floor models to `inherit` and denying non-frontier parent inheritance); rewrites `pro`/`flash`/`flash_lite` and below-floor aliases on other subagents to `inherit`; injects `[SUBAGENT HYGIENE]` into `invoke_subagent(TypeName="self")` prompts; and requires a `Verify` check on `builder` Work Orders (`builder-work-order`). |
| `PostToolUse` | `swarm` | Tracks confirmed active non-monitor swarm workers (`add`/`kill`/`kill_all`) for fan-out caps. |
| `PostToolUse` | edit/write tools | Resets per-file read counters after edits and records confirmed root code edits toward `rootEditBudget`. |
| `PreInvocation` | *(all turns)* | Tail-reads the active transcript (skipping redundant re-parses when unchanged) to inject non-blocking `[GUARDRAIL: CONTEXT]` advisories at **380K** and **420K** tokens (preserving per-file `totalReads`/`rereadWarned` hot-file memory across compaction `CHECKPOINT`s), transition-only `[GUARDRAIL: QUOTA]` notices listing **all** available buckets (and saving the local bucket list) when a bucket enters `AMBER`/`RED`, `[GUARDRAIL: LOG QUARANTINE]` alerts after truncated output, and `[GUARDRAIL: SWARM POLLING]` alerts after consecutive bare `read_board`/`swarm_wait` turns. |

## Bundled Custom Agents (`agents/`)

Auto-discovered by Antigravity once the plugin is linked:

- `builder.md` (`subagent: true`, `excludeDefaultComponents: true`): lean implementation worker executing a 4-field Work Order (`Scope`, `Do not touch`, `Verify`, stop after 2 identical failures) and returning a `<=150`-token receipt.
- `scout.md` (`subagent: true`, `excludeDefaultComponents: true`): inspection / entropy-sponge subagent (no edit/write tools; sandboxed `run_command` restricted by policy to read-only inspection) returning a `<=250`-token summary with `file://` links.
- `critic.md` (`subagent: true`, `excludeDefaultComponents: true`): lean read-only Pre-Opus Brutal Critic (frontier same-family `model: inherit`; no edit/write tools) that inspects live runs, videos/screenshots, and touched code with fresh eyes, applies the repo's quality rubric when appropriate (or defines its own concise rubric on Pass 1 and locks it across passes), and tracks distance-to-bar before opposite-family Opus verification.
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
  "amberSwarmBuilderModel": "gemini-helium-low",
  "defaultSubagentBuilderModel": "Gemini Helium (Medium)",
  "amberSubagentBuilderModel": "Gemini Helium (Low)",
  "defaultSubagentScoutModel": "Gemini Helium (Low)",
  "subagentModelMode": "auto",
  "maxSwarmWorkersGreen": 4,
  "maxSwarmWorkersAmber": 2,
  "quotaCacheTtlSec": 90,
  "rootEditBudget": 1,
  "rootEditAction": "ask",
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
