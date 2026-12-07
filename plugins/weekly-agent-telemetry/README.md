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

To regenerate `sidecar.json` with a specific timezone or cron schedule:

```bash
./plugins/weekly-agent-telemetry/scripts/install-sidecar.sh --tz UTC --cron '30 8 * * 1' --force-sidecar-json
```

## Usage

```bash
# Run the 7-day grading + change-lineage report
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh

# Capture a 14-day JSON baseline snapshot when logging a new spec/hook change
~/.gemini/config/sidecars/weekly-agent-telemetry/weekly_agent_report.sh --snapshot-14d
```

See [`spec_changes.example.jsonl`](spec_changes.example.jsonl) for the ledger entry schema.

## Tests

```bash
python3 plugins/weekly-agent-telemetry/scripts/weekly_agent_report.test.py
```
