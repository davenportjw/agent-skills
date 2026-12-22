# Agent Guardrails Plugin

Zero-dependency Google Antigravity lifecycle hooks (`hooks.json`) that enforce coding-agent hygiene in runtime where prose-only rules drift.

## What It Enforces

| Hook Event | Matcher | Behavior |
| :--- | :--- | :--- |
| `PreToolUse` | `run_command` | Blocks missing `rg` / `rtk rg` (detected dynamically via `PATH`), blocks `sed -n` line-slicing on code files (including Godot `.gd`, `.gdshader`, `.gdshaderinc`), blocks structural declaration regex `grep`/`rg` on code targets (nudge to `ast-graph`), denies chained duplicate batchable `ast-graph` calls (`outline`/`symbol`/`search`/`refs`, toggleable via `chained-ast`) in favor of single-call batching, and auto-quarantines un-redirected non-backgrounded verbose commands skipped by `rtk` (including `cd ... &&` prefixes, `godot`/`run-godot-bounded.mjs`/`verify-capture.mjs`, `blender`, `flutter test/analyze/build`, `swift test/build`, `xcodebuild`, untailed `docker compose logs` / `kubectl logs`) to a scratch log while preserving exit codes. |
| `PreToolUse` | `read_file\|view_file` | Auto-expands (`autoExpandMicroLoop: true` default) a 3rd nearby `<=260`-line read slice (within 120 lines of an earlier slice) or clustered jumping monolith scan (4th+ small code read within 400 lines, or 5th+ small code read anywhere on the same unedited file) up to 700 contiguous lines (capped at actual file EOF) via `overwrite` while leaving 3–4 distant targeted symbol reads untouched (or denies once when `autoExpandMicroLoop: false`). Tracks 46 KB-aware `coveredRanges` to emit a `[GUARDRAIL: DUPLICATE READ]` advisory after repeated unedited overlapping reads and flags `>=4` unedited reads of the same file. |
| `PreToolUse` | `swarm\|invoke_subagent` | `pre-swarm` (`swarm-process`): pre-validates `swarm` `add` worker names (`^[a-z0-9][a-z0-9_-]*$`, reserved `"all"`/`"coordinator"`/`"coordinator-*"`, 24-char & sharded suffix limits) with a suggested slug; normalizes known display model names (`"Claude Opus 5.5 (High)"` -> `"claude-opus-5-5-high"`, etc.); pins `monitor` workers to `monitorModel` (`gemini-4-hydrogen-low`) with `[SWARM MONITOR HYGIENE]` single-cron rules; pins omitted builder models to `defaultSwarmBuilderModel` (`gemini-4-neon-high`) and injects `[SWARM WORKER HYGIENE]` (with `ast-graph` CLI single-call batching); rewrites `invoke_subagent` `Model: "pro"` -> `"inherit"`; and injects `[SUBAGENT HYGIENE]` into `invoke_subagent(TypeName="self")` prompts. |
| `PostToolUse` | edit/write tools | Resets per-file read counters after edits. |
| `PreInvocation` | *(all turns)* | Tail-reads the active transcript to inject non-blocking `[GUARDRAIL: CONTEXT]` boundary advisories at **380K** and **420K** tokens (letting continuous runs proceed uninterrupted to native auto-compaction while preserving per-file `totalReads`/`rereadWarned` hot-file memory across compaction `CHECKPOINT`s; optional repeat advisories via `ctxRepeatStep`), a `[GUARDRAIL: LOG QUARANTINE]` alert after truncated tool output, and a `[GUARDRAIL: SWARM POLLING]` alert after consecutive bare `read_board`/`swarm_wait` turns. |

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
  "quarantineTailLines": 120,
  "monitorModel": "gemini-4-hydrogen-low",
  "defaultSwarmBuilderModel": "gemini-4-neon-high",
  "disableChecks": [],
  "blockedExecutables": [],
  "extraVerbosePrefixes": ["bazel test"]
}
```

Valid `disableChecks` values: `missing-rg`, `sed-code`, `structural-grep`, `chained-ast`, `log-quarantine`, `micro-loop`, `swarm-process`, `context`, `swarm-poll`.

## Tests

```bash
node --test plugins/agent-guardrails/scripts/guardrails.test.mjs
```
