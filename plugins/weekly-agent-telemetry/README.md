# Weekly Agent Telemetry Plugin

Local session telemetry, 7-dimension A–F grading report (last 7 days vs prior 7 days), dedicated `SWARM_WORKER_METRICS` and `DELEGATION_METRICS`, and strict Before/After `FIX_LINEAGE_EVALUATION` attribution for Google Antigravity sessions.

## Privacy & Portability

All personal and machine-local state stays **outside** git:
- Antigravity transcripts are read locally from `~/.gemini/antigravity/` (override with `AGY_DATA_DIR`, e.g. `AGY_DATA_DIR=~/.gemini/antigravity-cli` for Antigravity CLI sessions).
- Your change-attribution ledger (`spec_changes.jsonl`) stays strictly machine-local at `~/.gemini/config/sidecars/weekly-agent-telemetry/spec_changes.jsonl` (override with `AGY_TELEMETRY_LEDGER` or `--ledger`).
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

To regenerate `sidecar.json` with a specific timezone, cron schedule, or updated report prompt on an existing install:

```bash
./plugins/weekly-agent-telemetry/scripts/install-sidecar.sh --tz UTC --cron '30 8 * * 1' --force-sidecar-json
```

## Usage

```bash
# Run the 7-day grading + model/cost + change-lineage report
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh

# Run from a specific cutoff date or timestamp to now (or bounded by --until)
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --since 2026-12-04
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --since 2026-12-07T08:30
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --since 2026-12-04 --until 2026-12-06

# Capture a 14-day JSON baseline snapshot when logging a new spec/hook change
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --snapshot-14d
```

### Model Token & Estimated Cost Breakdown

The report filters turns by per-turn `created_at` timestamps and outputs `BY_MODEL_THIS_WEEK` and `BY_WORKSPACE_MODEL_THIS_WEEK` tables alongside per-workspace and overall `est_cost_usd` estimates (using standard API list pricing per 1M fresh input / cached input / output tokens). Note that Antigravity transcripts record `input_tokens`, `cache_read_tokens`, and `output_tokens` (not separate prompt-cache write surcharges), so Anthropic cache-creation premiums are not billed separately in these estimates.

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
