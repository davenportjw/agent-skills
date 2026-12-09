# Weekly Agent Telemetry Plugin

Local session telemetry, 6-dimension A–F grading report (last 7 days vs prior 7 days), and strict Before/After `FIX_LINEAGE_EVALUATION` attribution for Google Antigravity sessions.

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

To override or extend rates locally without modifying git, place a JSON map at `~/.gemini/config/sidecars/weekly-agent-telemetry/model_pricing.json` (or pass `--pricing <path>` / `AGY_TELEMETRY_PRICING`):

```json
{
  "gemini-4-neon": {"input": 3.0, "cache_read": 0.15, "output": 15.0},
  "claude-opus-5-5": {"input": 4.0, "cache_read": 0.2, "output": 20.0}
}
```

See [`spec_changes.example.jsonl`](spec_changes.example.jsonl) for the ledger entry schema.

## Tests

```bash
python3 plugins/weekly-agent-telemetry/scripts/weekly_agent_report.test.py
```
