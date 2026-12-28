# Weekly Agent Telemetry Plugin

Local session telemetry, 7-dimension A–F grading report (last 7 days vs prior 7 days), dedicated `SWARM_WORKER_METRICS` and `DELEGATION_METRICS`, and strict Before/After `FIX_LINEAGE_EVALUATION` attribution for Google Antigravity sessions.

## Privacy & Portability

All personal and machine-local state stays **outside** git:
- Antigravity transcripts are read locally from `~/.gemini/antigravity/` (app), `~/.gemini/antigravity-cli/` (cli), and `~/.gemini/antigravity-ide/` (ide), automatically deduplicated by conversation ID (preferring the surface holding `transcript.jsonl`, or strictly newer `last_modified_time`). Override with `AGY_DATA_DIR` to point at a single directory (cannot be combined with `--surface` other than `all`).
- Non-local sessions (e.g., `REMOTE` / `CLOUD` / `SSH` sources, non-`file://` workspace URIs such as `ssh://` or `vscode-remote://`, or `file://<remote-host>/...` URIs outside `localhost` / `127.0.0.1` / `::1` / `wsl.localhost` / this machine's hostname) are excluded automatically (malformed URIs and mixed local `file://` + remote URI lists are treated as local); the distinct in-window count (with local transcripts) is printed in the `SCOPE` header as `excluded_nonlocal`. Pass `--include-nonlocal` when exporting on a remote/SSH host whose DB tags its own sessions as `REMOTE` or `SSH`.
- Your change-attribution ledger (`spec_changes.jsonl`) stays strictly machine-local at `~/.gemini/config/sidecars/weekly-agent-telemetry/spec_changes.jsonl` (override with `AGY_TELEMETRY_LEDGER` or `--ledger`).
- Optional pseudonymous peer snapshots for `--scope global` live in `~/.gemini/config/sidecars/weekly-agent-telemetry/snapshots/` (override with `AGY_TELEMETRY_SNAPSHOTS_DIR` or `--snapshots-dir`). Newly created snapshot directories use mode `0700`, and snapshot files are written atomically (`fsync` + `os.replace`) with mode `0600`. They contain **only** additive counts, per-model totals, and per-surface totals — never conversation IDs, titles, previews, workspace names, file paths, or raw hostnames. Note that `by_model` keys pass through unchanged (including any internal/preview model IDs present in local transcripts). By default, each host generates and persists a random `host-<16-hex>` pseudonymous ID in `~/.gemini/config/sidecars/weekly-agent-telemetry/host_id` (mode `0600`) so DHCP hostname changes never cause self-double-counting (override with `--host-label` or `AGY_TELEMETRY_HOST`).
- Timezone auto-detects from the host OS (override with `AGY_TELEMETRY_TZ` or `--tz`).

## Install

```bash
# 1. Symlink the plugin (backs up any existing non-symlink directory first)
mkdir -p ~/.gemini/config/plugins
dst="$HOME/.gemini/config/plugins/weekly-agent-telemetry"
[ -d "$dst" ] && [ ! -L "$dst" ] && mv "$dst" "${dst}.bak.$(date +%s)"
ln -sfn "$(pwd)/plugins/weekly-agent-telemetry" "$dst"

# 2. Install/refresh the weekly scheduled sidecar (preserves existing local spec_changes.jsonl & sidecar.json)
./plugins/weekly-agent-telemetry/scripts/install-sidecar.sh
```

To regenerate `sidecar.json` with a specific timezone, cron schedule, default scope/surface, or updated report prompt on an existing install:

```bash
./plugins/weekly-agent-telemetry/scripts/install-sidecar.sh --tz UTC --cron '30 8 * * 1' --scope laptop --surface all --force-sidecar-json
```

`install-sidecar.sh` does not modify `~/.gemini/config/config.json`; newly installed sidecars start paused in Antigravity's **Automations** tab until you turn them on.

## Usage

```bash
# Run the 7-day grading + model/cost + change-lineage report
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh

# Run from a specific cutoff date or timestamp to now (or bounded by --until)
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --since 2026-12-04
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --since 2026-12-07T08:30
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --since 2026-12-04 --until 2026-12-06

# Capture a 14-day JSON baseline snapshot when logging a new spec/hook change (laptop scope only)
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --snapshot-14d

# Restrict to a single local surface (all | app | cli | ide)
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --surface cli

# Export a pseudonymous snapshot of this machine's local counts (writes <snapshots-dir>/<host_id>.json, mode 0600)
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --export-snapshot
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --host-label work-laptop --export-snapshot /path/to/snapshots/

# Cross-machine rollup combining this laptop + pseudonymous peer snapshots in --snapshots-dir
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --scope global --snapshots-dir /path/to/snapshots/ --snapshot-tolerance-hours 24
```

### Laptop vs. Global Scope

- **`--scope laptop` (default, or `AGY_TELEMETRY_SCOPE=laptop`):** Combines local App + CLI + IDE data directories on this machine, excludes non-local remote/SSH sessions, and performs zero network calls or peer-snapshot merges.
- **`--scope global` (or `AGY_TELEMETRY_SCOPE=global`):** Requires `--surface all` (as does `--export-snapshot`) so single-surface slices are never mixed into cross-machine rollups; peer snapshots with `surface_filter != "all"` are skipped as `skipped:surface_mismatch`. Starts from this machine's local windows and merges valid pseudonymous peer snapshots (`*.json`, `<=10 MB`, opened with `O_NOFOLLOW` + `fstat`, skipping symlinks, invalid JSON/schema, future-dated `generated_at` as `skipped:future_timestamp`, and windows skewing more than `--snapshot-tolerance-hours`, default `24.0`, max `87600`, on either `this_week` or `prior_week`). Your own host's snapshot is skipped as `skipped:local_host` (zero self-double-counting and excluded from `skipped_peers`), and duplicate peer `host_id` files keep the newest `generated_at`. All rate metrics, weighted AST averages, and grades are recomputed from summed additive counts (never naive averages of percentages).
- **What stays strictly local in `global` scope:** `BY_WORKSPACE_THIS_WEEK`, `BY_WORKSPACE_MODEL_THIS_WEEK`, `TOP_5_SESSIONS_THIS_WEEK`, `TOP_5_REREAD_FILES_THIS_WEEK`, and `FIX_LINEAGE_EVALUATION` always reflect only this laptop's sessions. Passing `--export-snapshot` while running `--scope global` always exports strictly local counts (never merged totals).
- **Remote Agents & SSH hosts:** Remote Agents and SSH transcripts live off-laptop and are not read over the network. To include them in a `--scope global` rollup, run the report with `--export-snapshot` (adding `--include-nonlocal` if the remote host's DB tags its own sessions as `REMOTE`/`SSH`) on each remote host and sync the snapshots folder using your preferred transport (`scp`, `rsync`, iCloud, or cloud storage).
- **Host label & surface flags:** `--host-label` (or `AGY_TELEMETRY_HOST`) overrides the persisted random `host-<16-hex>` identifier; `--surface` (or `AGY_TELEMETRY_SURFACE`) accepts `all`, `app`, `cli`, or `ide` (mutually exclusive with `AGY_DATA_DIR` unless `all`). `--snapshot-14d` cannot be combined with `--scope global` or `--export-snapshot`.
- **Change-lineage symmetric window & surface filter:** `evaluate_change_lineage` evaluates each active change over a symmetric **14-day pre-window (`[T-14d, T)`) vs. 14-day post-window (`[T, min(now, T+14d)]`)** (override per entry with `"post_window_days"` in `(0, 45]`) so older changes are not confounded by unrelated later workload shifts while staying visible for 45 days. Both `evaluate_change_lineage` and `--snapshot-14d` combine all discovered local surfaces (add `"surface_filter": "app"` to keep App-only ledger entries like-for-like). Ledger entries in `spec_changes.jsonl` accept optional `"surface_filter"` (`"app"`, `"cli"`, `"ide"`, or `"local"`), `"workspace_filter"`, and `"post_window_days"` fields; invalid values are reported as `INVALID_ENTRY`.

### Model Token & Estimated Cost Breakdown

The report filters turns by per-turn `created_at` timestamps and outputs `BY_MODEL_THIS_WEEK` and `BY_WORKSPACE_MODEL_THIS_WEEK` tables alongside per-workspace and overall `est_cost_usd` estimates (using standard API list pricing per 1M fresh input / cached input / output tokens; compaction `CHECKPOINT` records without an explicit `model` field inherit the session's active model). Re-read counts and micro-loops are keyed by normalized file path (disambiguating identically named files across directories such as `games/*/stage.gd`), `cross_family_reviewed_roots` detects both multi-family session trees and completed `cross-review.mjs run` executions, and `flash_quarantine_turns` counts lightweight subagent turns (`flash`, `hydrogen`, `haiku`, `mini`, `nano`) without miscounting root lightweight sessions. Note that Antigravity transcripts record `input_tokens`, `cache_read_tokens`, and `output_tokens` (not separate prompt-cache write surcharges), so Anthropic cache-creation premiums are not billed separately in these estimates.

To override rates, extend rates, or map short CLI aliases locally without modifying git, place a JSON map at `~/.gemini/config/sidecars/weekly-agent-telemetry/model_pricing.json` (or pass `--pricing <path>` / `AGY_TELEMETRY_PRICING`):

```json
{
  "gemini-4-neon": {"input": 3.0, "cache_read": 0.15, "output": 15.0},
  "claude-opus-5-5": {"input": 4.0, "cache_read": 0.2, "output": 20.0}
}
```

See [`spec_changes.example.jsonl`](spec_changes.example.jsonl) for the ledger entry schema.

### Supported Ledger Metrics

In addition to core metrics (`ast_graph_adoption_coding`, `ast_graph_avg_score`, `subagent_ast_propagation`, `cache_hit_rate`, `turns_over_400k_ctx`, `turns_over_200k_ctx`, `cache_bust_fresh_pct`, `scoped_read_rate`, `file_reread_rate`, `micro_loops_per_10_sessions`, `swarm_poll_token_pct`, `truncated_cmd_per_100_cmds`, `truncated_board_per_10_sessions`, `flash_quarantine_pct`, `ast_tests_per_10_code_sessions`, `edit_error_rate`, `cmd_error_rate`, `rg_not_found_per_100_cmds`, `cargo_path_errors_per_100_cmds`, `zsh_glob_errors_per_100_cmds`), `spec_changes.jsonl` also supports root-compaction and swarm-worker metrics (`Context & Cache Hygiene` and `Swarm Worker Discipline` grade `>=400K` planner turns — `turns_over_400k_ctx` and `swarm_worker_turns_over_400k`, excluding `CHECKPOINT` summary rows — while `*_over_200k*` metrics are retained for historical lineage continuity):

- `root_turns_over_400k`, `root_turns_over_200k`, `root_auto_compacts_per_10_roots`, `root_manual_compacts_per_10_roots`
- `swarm_worker_turns_over_400k`, `swarm_worker_turns_over_200k`, `swarm_worker_over_80_turns_pct`, `swarm_worker_auto_compacts_per_10_workers`
- `swarm_worker_truncated_per_100_cmds`, `swarm_worker_rtk_or_pipe_pct`, `swarm_worker_legacy_per_100_cmds`, `swarm_worker_reread_rate`, `swarm_worker_cost_per_turn`
- `swarm_monitor_frontier_pct`, `swarm_monitor_cost_usd`
- `cost_per_priced_turn`, `lightweight_turn_pct`, `helium_turn_pct`
- `root_code_edit_share_pct`, `delegated_per_10_code_roots` (counts delegated subagents under coding roots only), `delegated_cost_per_priced_turn`, `delegated_lightweight_pct`, `delegated_helium_pct`, `delegated_turns_over_200k`, `delegated_edit_error_rate`
- `quota_notices_per_10_roots` (the `DELEGATION_METRICS` table also reports raw `quota_notices`, `root_edit_latch_denies`, and `work_order_denies` counters; `quota_notices` counts `SYSTEM_MESSAGE`/`EPHEMERAL_MESSAGE` records containing `[GUARDRAIL: QUOTA]`, and `root_edit_latch_denies` only counts actual pre-tool hook denies, not approved `ask` prompts)

## Tests

```bash
python3 plugins/weekly-agent-telemetry/scripts/weekly_agent_report.test.py
```
