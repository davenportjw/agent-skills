#!/usr/bin/env bash
# Install or refresh the local weekly-agent-telemetry Antigravity sidecar.
# Symlinks the portable report scripts while keeping spec_changes.jsonl and
# sidecar.json strictly machine-local (never committed to git).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SIDECAR_DIR="${AGY_TELEMETRY_SIDECAR_DIR:-$HOME/.gemini/config/sidecars/weekly-agent-telemetry}"
CRON_EXPR="30 8 * * 1"
TZ_NAME=""
DEFAULT_SCOPE="laptop"
DEFAULT_SURFACE="all"
SCOPE_SET=0
SURFACE_SET=0
FORCE_SIDECAR_JSON=0

require_arg() {
  if [ "$1" -lt 2 ]; then
    echo "Missing value for $2" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tz) require_arg "$#" "$1"; TZ_NAME="$2"; shift 2 ;;
    --cron) require_arg "$#" "$1"; CRON_EXPR="$2"; shift 2 ;;
    --sidecar-dir) require_arg "$#" "$1"; SIDECAR_DIR="$2"; shift 2 ;;
    --scope) require_arg "$#" "$1"; DEFAULT_SCOPE="$2"; SCOPE_SET=1; shift 2 ;;
    --surface) require_arg "$#" "$1"; DEFAULT_SURFACE="$2"; SURFACE_SET=1; shift 2 ;;
    --force-sidecar-json) FORCE_SIDECAR_JSON=1; shift ;;
    -h|--help)
      echo "Usage: $0 [--tz IANA_TZ] [--cron '30 8 * * 1'] [--sidecar-dir DIR] [--scope laptop|global] [--surface all|app|cli|ide] [--force-sidecar-json]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

case "$DEFAULT_SCOPE" in
  laptop|global) ;;
  *) echo "Invalid --scope: $DEFAULT_SCOPE (expected laptop or global)" >&2; exit 2 ;;
esac

case "$DEFAULT_SURFACE" in
  all|app|cli|ide) ;;
  *) echo "Invalid --surface: $DEFAULT_SURFACE (expected all, app, cli, or ide)" >&2; exit 2 ;;
esac

if [ "$DEFAULT_SCOPE" = "global" ] && [ "$DEFAULT_SURFACE" != "all" ]; then
  echo "Invalid combination: --scope global requires --surface all" >&2
  exit 2
fi

if [ -z "$TZ_NAME" ]; then
  if [ -n "${TZ:-}" ]; then
    TZ_NAME="$TZ"
  elif [ -L /etc/localtime ]; then
    TZ_NAME="$(readlink /etc/localtime | sed -E 's|^.*/zoneinfo/||')"
  else
    TZ_NAME="UTC"
  fi
fi

mkdir -p "$SIDECAR_DIR"

for script in weekly_agent_report.py weekly_agent_report.sh; do
  dst="$SIDECAR_DIR/$script"
  if [ -e "$dst" ] && [ ! -L "$dst" ]; then
    mv "$dst" "${dst}.bak"
    echo "Backed up existing $dst -> ${dst}.bak"
  fi
  ln -sfn "$PLUGIN_DIR/scripts/$script" "$dst"
done

if [ ! -f "$SIDECAR_DIR/spec_changes.jsonl" ]; then
  touch "$SIDECAR_DIR/spec_changes.jsonl"
fi

if [ ! -f "$SIDECAR_DIR/sidecar.json" ] || [ "$FORCE_SIDECAR_JSON" -eq 1 ]; then
  python3 - "$PLUGIN_DIR/sidecar.template.json" "$SIDECAR_DIR/sidecar.json" "$SIDECAR_DIR" "$TZ_NAME" "$CRON_EXPR" "$DEFAULT_SCOPE" "$DEFAULT_SURFACE" <<'PY'
import json
import sys

tmpl_path, out_path, sidecar_dir, tz_name, cron_expr, default_scope, default_surface = sys.argv[1:8]
with open(tmpl_path, "r", encoding="utf-8") as f:
    data = json.load(f)

def subst(obj):
    if isinstance(obj, str):
        return (
            obj.replace("{{SIDECAR_DIR}}", sidecar_dir)
               .replace("{{TZ}}", tz_name)
               .replace("{{CRON}}", cron_expr)
               .replace("{{DEFAULT_SCOPE}}", default_scope)
               .replace("{{DEFAULT_SURFACE}}", default_surface)
        )
    if isinstance(obj, list):
        return [subst(v) for v in obj]
    if isinstance(obj, dict):
        return {k: subst(v) for k, v in obj.items()}
    return obj

with open(out_path, "w", encoding="utf-8") as f:
    json.dump(subst(data), f, indent=2)
    f.write("\n")
PY
  echo "Wrote $SIDECAR_DIR/sidecar.json (TZ=$TZ_NAME, CRON=$CRON_EXPR, SCOPE=$DEFAULT_SCOPE, SURFACE=$DEFAULT_SURFACE)"
else
  echo "Kept existing $SIDECAR_DIR/sidecar.json (pass --force-sidecar-json to regenerate)"
  if [ "$SCOPE_SET" -eq 1 ] || [ "$SURFACE_SET" -eq 1 ]; then
    echo "Warning: --scope/--surface were ignored without --force-sidecar-json." >&2
  fi
fi

echo "Linked report scripts into $SIDECAR_DIR (local ledger: $SIDECAR_DIR/spec_changes.jsonl)"
