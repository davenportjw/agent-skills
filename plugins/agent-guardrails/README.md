# Agent Guardrails Plugin

Zero-dependency Google Antigravity lifecycle hooks (`hooks.json`) that enforce coding-agent hygiene in runtime where prose-only rules drift.

## What It Enforces

| Hook Event | Matcher | Behavior |
| :--- | :--- | :--- |
| `PreToolUse` | `run_command` | Blocks missing `rg` / `rtk rg` (detected dynamically via `PATH`), blocks `sed -n` line-slicing on code files, blocks structural declaration regex `grep`/`rg` on code targets (nudge to `ast-graph`), and auto-quarantines verbose commands skipped by `rtk` (`flutter test/analyze/build`, `swift test/build`, `xcodebuild`, untailed `docker compose logs` / `kubectl logs`) to a scratch log while preserving exit codes. |
| `PreToolUse` | `read_file\|view_file` | Denies **once** per file on a 3rd `<=260`-line read slice that is contiguous with (within 40 lines of) an earlier slice to stop micro-slicing loops while allowing targeted reads of distant symbols; allows immediate retry so it never deadlocks. Flags `>=4` unedited reads of the same file. |
| `PostToolUse` | edit/write tools | Resets per-file read counters after edits. |
| `PreInvocation` | *(all turns)* | Tail-reads the active transcript to inject `[GUARDRAIL: CONTEXT]` alerts at **150K** and **185K** tokens (resetting cleanly after every compaction `CHECKPOINT` or `<100K` context drop, plus follow-up nudges every **+60K** if left uncompacted), a `[GUARDRAIL: LOG QUARANTINE]` alert after truncated tool output, and a `[GUARDRAIL: SWARM POLLING]` alert after consecutive bare `read_board`/`swarm_wait` turns. |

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
  "ctxSoftLimit": 150000,
  "ctxHardLimit": 185000,
  "ctxRepeatStep": 60000,
  "smallSliceMaxLines": 260,
  "quarantineTailLines": 120,
  "disableChecks": [],
  "blockedExecutables": [],
  "extraVerbosePrefixes": ["bazel test"]
}
```

Valid `disableChecks` values: `missing-rg`, `sed-code`, `structural-grep`, `log-quarantine`, `micro-loop`, `context`, `swarm-poll`.

## Tests

```bash
node --test plugins/agent-guardrails/scripts/guardrails.test.mjs
```
