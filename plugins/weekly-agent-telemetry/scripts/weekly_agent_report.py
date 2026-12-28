#!/usr/bin/env python3
"""
Weekly Antigravity Session Telemetry, Agent Spec Grading Report,
and Change Lineage / Fix-Quality Attribution Evaluator.

Compares the last 7 days (this_week) vs the prior 7 days (prior_week),
and evaluates every logged change in spec_changes.jsonl on strict
Before (< change_ts) vs After (>= change_ts) rate-normalized metrics
with guardrail checks and estimated weekly benefit/drawback.
"""
import argparse
import errno
import functools
import json
import math
import os
import re
import secrets
import socket
import sqlite3
import stat
import statistics
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urlparse

def resolve_tz(tz_name=None, strict=False):
    name = tz_name or os.environ.get("AGY_TELEMETRY_TZ")
    if name:
        try:
            from zoneinfo import ZoneInfo
            return ZoneInfo(name)
        except Exception as exc:
            if strict:
                raise ValueError(f"Invalid timezone: {name}") from exc
    return datetime.now().astimezone().tzinfo or timezone.utc


TZ = resolve_tz()

BASE = os.path.expanduser(os.environ.get("AGY_DATA_DIR", "~/.gemini/antigravity"))
# Kept for module-level compatibility; build_sessions uses resolve_data_dirs().
DB_PATH = os.path.join(BASE, "conversation_summaries.db")
BRAIN_DIR = os.path.join(BASE, "brain")
SIDECAR_DIR = os.path.dirname(os.path.abspath(__file__))


def resolve_ledger_path(explicit=None):
    if explicit:
        return os.path.expanduser(explicit)
    if os.environ.get("AGY_TELEMETRY_LEDGER"):
        return os.path.expanduser(os.environ["AGY_TELEMETRY_LEDGER"])
    default_local = os.path.expanduser("~/.gemini/config/sidecars/weekly-agent-telemetry/spec_changes.jsonl")
    if os.path.exists(default_local):
        return default_local
    return os.path.join(SIDECAR_DIR, "spec_changes.jsonl")


LEDGER_PATH = resolve_ledger_path()

# Default estimated standard API list pricing (USD per 1M tokens).
# Override or extend locally via --pricing, AGY_TELEMETRY_PRICING, or
# ~/.gemini/config/sidecars/weekly-agent-telemetry/model_pricing.json.
DEFAULT_MODEL_PRICING = {
    "gemini-4-neon": {"input": 3.00, "cache_read": 0.15, "output": 15.00},
    "gemini-helium": {"input": 1.50, "cache_read": 0.075, "output": 7.50},
    "gemini-4-hydrogen": {"input": 1.50, "cache_read": 0.075, "output": 7.50},
    "gemini-4-carbon": {"input": 4.00, "cache_read": 0.20, "output": 20.00},
    "gemini-4-argon": {"input": 4.00, "cache_read": 0.20, "output": 20.00},
    "gemini-3.8-flash": {"input": 0.75, "cache_read": 0.075, "output": 3.75},
    "gemini-3.5-flash-lite": {"input": 0.30, "cache_read": 0.03, "output": 2.50},
    "gemini-3.1-flash-lite": {"input": 0.30, "cache_read": 0.03, "output": 2.50},
    "gemini-3.1-pro": {
        "input": 2.00, "cache_read": 0.20, "output": 12.00,
        "gt200k": {"input": 4.00, "cache_read": 0.40, "output": 18.00},
    },
    "gemini-3-pro": {
        "input": 2.00, "cache_read": 0.20, "output": 12.00,
        "gt200k": {"input": 4.00, "cache_read": 0.40, "output": 18.00},
    },
    "gemini-2.5-pro": {
        "input": 1.25, "cache_read": 0.125, "output": 10.00,
        "gt200k": {"input": 2.50, "cache_read": 0.25, "output": 15.00},
    },
    "gemini-2.5-flash-lite": {"input": 0.10, "cache_read": 0.01, "output": 0.40},
    "gemini-2.5-flash": {"input": 0.30, "cache_read": 0.03, "output": 2.50},
    "claude-opus-5-5": {"input": 4.00, "cache_read": 0.20, "output": 20.00},
    "claude-opus-5": {"input": 4.00, "cache_read": 0.20, "output": 20.00},
    "claude-opus-4-6": {"input": 5.00, "cache_read": 0.50, "output": 25.00},
    "claude-opus-4-5": {"input": 5.00, "cache_read": 0.50, "output": 25.00},
    "claude-opus-4": {"input": 15.00, "cache_read": 1.50, "output": 75.00},
    "claude-sonnet-5-5": {"input": 2.00, "cache_read": 0.10, "output": 10.00},
    "claude-sonnet-5": {"input": 2.00, "cache_read": 0.10, "output": 10.00},
    "claude-sonnet-4": {"input": 3.00, "cache_read": 0.30, "output": 15.00},
    "claude-haiku-5-5": {
        "input": 0.10, "cache_read": 0.01, "output": 0.50,
        "gt100k": {"input": 0.50, "cache_read": 0.05, "output": 2.50},
    },
    "claude-haiku-4": {"input": 0.80, "cache_read": 0.08, "output": 4.00},
    "gpt-6.3-astra": {
        "input": 8.00, "cache_read": 0.40, "output": 40.00,
        "gt272k": {"input": 16.00, "cache_read": 0.80, "output": 60.00},
    },
    "gpt-6.2-sol": {
        "input": 2.00, "cache_read": 0.10, "output": 10.00,
        "gt272k": {"input": 4.00, "cache_read": 0.20, "output": 15.00},
    },
}


def _valid_rate_entry(entry, allow_tiers=True):
    if not isinstance(entry, dict):
        return None
    out = {}
    for k in ("input", "cache_read", "output"):
        v = entry.get(k)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0:
            return None
        out[k] = float(v)
    if allow_tiers:
        for tier in ("gt100k", "gt200k", "gt272k"):
            if tier in entry:
                sub = _valid_rate_entry(entry[tier], allow_tiers=False)
                if sub is None:
                    return None
                out[tier] = sub
    return out


def load_pricing_table(explicit=None, strict=False, warn_stderr=False):
    table = {k: dict(v) for k, v in DEFAULT_MODEL_PRICING.items()}
    path = None
    if explicit:
        path = os.path.expanduser(explicit)
    elif os.environ.get("AGY_TELEMETRY_PRICING"):
        path = os.path.expanduser(os.environ["AGY_TELEMETRY_PRICING"])
    else:
        default_local = os.path.expanduser("~/.gemini/config/sidecars/weekly-agent-telemetry/model_pricing.json")
        if os.path.isfile(default_local):
            path = default_local
    if not path:
        return table
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except Exception as exc:
        msg = f"Failed to load pricing file {path}: {exc}"
        if strict:
            raise ValueError(msg) from exc
        if warn_stderr:
            print(f"Warning: {msg}; falling back to built-in pricing.", file=sys.stderr)
        return table
    if not isinstance(raw, dict):
        msg = f"Pricing file {path} must be a JSON object mapping model prefixes to rate dicts"
        if strict:
            raise ValueError(msg)
        if warn_stderr:
            print(f"Warning: {msg}; falling back to built-in pricing.", file=sys.stderr)
        return table
    for k, v in raw.items():
        if not isinstance(k, str) or not k.strip():
            msg = f"Invalid empty model key in pricing file {path}"
            if strict:
                raise ValueError(msg)
            if warn_stderr:
                print(f"Warning: {msg}; skipping entry.", file=sys.stderr)
            continue
        parsed = _valid_rate_entry(v)
        if parsed is None:
            msg = f"Invalid pricing entry for '{k}' in {path}"
            if strict:
                raise ValueError(msg)
            if warn_stderr:
                print(f"Warning: {msg}; keeping built-in rate.", file=sys.stderr)
            continue
        table[k.strip().lower()] = parsed
    return table


MODEL_PRICING = load_pricing_table(strict=False, warn_stderr=False)


def lookup_model_rate(model_name, pricing_table=None):
    table = MODEL_PRICING if pricing_table is None else pricing_table
    norm = (model_name or "").strip().lower()
    if norm.startswith("models/"):
        norm = norm[len("models/"):]
    if not norm or norm == "unknown":
        return None, None
    best_key = None
    best_rate = None
    for key, rate in table.items():
        if norm == key or any(norm.startswith(key + sep) for sep in ("-", ".", ":", "@", "_")):
            if best_key is None or len(key) > len(best_key):
                best_key = key
                best_rate = rate
    return best_key, best_rate


def estimate_turn_cost(model_name, fresh_in, cache_in, out_tok, pricing_table=None):
    _, rate = lookup_model_rate(model_name, pricing_table)
    if rate is None:
        return 0.0, False
    ctx = fresh_in + cache_in
    active = rate
    if ctx > 272_000 and "gt272k" in rate:
        active = rate["gt272k"]
    elif ctx > 200_000 and "gt200k" in rate:
        active = rate["gt200k"]
    elif ctx > 100_000 and "gt100k" in rate:
        active = rate["gt100k"]
    cost = (
        (fresh_in * active["input"])
        + (cache_in * active["cache_read"])
        + (out_tok * active["output"])
    ) / 1_000_000.0
    return cost, True


def _fmt_rate_num(v):
    s = f"{v:.3f}".rstrip("0").rstrip(".")
    return f"${s}"


def format_rate_note(model_name, pricing_table=None):
    _, rate = lookup_model_rate(model_name, pricing_table)
    if rate is None:
        return "unpriced"
    base = f"{_fmt_rate_num(rate['input'])}/{_fmt_rate_num(rate['cache_read'])}/{_fmt_rate_num(rate['output'])}"
    tiers = []
    for tier_key, label in (("gt100k", ">100k"), ("gt200k", ">200k"), ("gt272k", ">272k")):
        if tier_key in rate:
            r2 = rate[tier_key]
            tiers.append(f"{label}:{_fmt_rate_num(r2['input'])}/{_fmt_rate_num(r2['cache_read'])}/{_fmt_rate_num(r2['output'])}")
    if tiers:
        base += f" ({', '.join(tiers)})"
    return f"{base}/1M"


def fmt_usd(val, signed=False):
    if val is None:
        return "N/A"
    if abs(val) < 0.005:
        return "+$0.00" if signed else "$0.00"
    if signed:
        sign = "+" if val >= 0 else "-"
        return f"{sign}${abs(val):,.2f}"
    sign = "-" if val < 0 else ""
    return f"{sign}${abs(val):,.2f}"


def sanitize_tsv(val):
    return re.sub(r"[\t\r\n]+", " ", str(val)).strip()


VALID_SCOPES = ("laptop", "global")
VALID_SURFACES = ("all", "app", "cli", "ide")
VALID_SURFACE_FILTERS = frozenset({"app", "cli", "ide", "local"})
CANONICAL_SURFACE_DIRS = (
    ("app", "~/.gemini/antigravity"),
    ("cli", "~/.gemini/antigravity-cli"),
    ("ide", "~/.gemini/antigravity-ide"),
)
MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024
MAX_SNAPSHOT_INT = 10**15
MAX_SNAPSHOT_FLOAT = 1e12
MAX_SNAPSHOT_TOLERANCE_HOURS = 87600.0
DEFAULT_EXPORT_SENTINEL = object()
HOST_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
NONLOCAL_SOURCE_RE = re.compile(r"(?:^|_)(?:REMOTE|CLOUD|SSH)(?:_|$)")
URI_FALLBACK_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^\s,\"\]]+")
LOCAL_FILE_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "wsl.localhost"})


def _ensure_private_dir(parent_dir):
    created_dir = not os.path.exists(parent_dir)
    os.makedirs(parent_dir, mode=0o700, exist_ok=True)
    if created_dir:
        os.chmod(parent_dir, 0o700)


def resolve_host_id_path():
    return os.path.expanduser("~/.gemini/config/sidecars/weekly-agent-telemetry/host_id")


@functools.lru_cache(maxsize=1)
def _local_hostname():
    return socket.gethostname().strip().lower()


def _fsync_dir(dir_path):
    dfd = None
    try:
        dfd = os.open(dir_path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        os.fsync(dfd)
    except OSError:
        pass
    finally:
        if dfd is not None:
            try:
                os.close(dfd)
            except OSError:
                pass


def _read_host_id_status(p):
    """Return (host_id_or_None, status) where status is 'ok', 'missing', 'invalid', or 'error'."""
    try:
        fd = os.open(p, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except FileNotFoundError:
        return None, "missing"
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return None, "invalid"
        return None, "error"
    fd_owned = True
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 256:
            os.close(fd)
            fd_owned = False
            return None, "invalid"
        f = os.fdopen(fd, "r", encoding="utf-8")
        fd_owned = False
    except Exception:
        if fd_owned:
            try:
                os.close(fd)
            except OSError:
                pass
        return None, "error"
    try:
        with f:
            line = f.read(257).strip()
    except UnicodeDecodeError:
        return None, "invalid"
    except OSError:
        return None, "error"
    if HOST_ID_RE.fullmatch(line):
        return line, "ok"
    return None, "invalid"


def default_host_id(explicit=None, host_id_path=None, require_persistent=False):
    candidate = explicit or os.environ.get("AGY_TELEMETRY_HOST") or ""
    cleaned = sanitize_tsv(str(candidate).strip())
    if cleaned:
        return cleaned
    p = os.path.expanduser(host_id_path) if host_id_path else resolve_host_id_path()
    existing, status = _read_host_id_status(p)
    if status == "ok":
        return existing
    hid = f"host-{secrets.token_hex(8)}"
    if status == "error":
        err = OSError(errno.EIO, f"Unable to read existing host ID at {p}")
        if require_persistent:
            raise err
        print(f"Warning: Could not read host ID at {p}; using ephemeral ID without overwriting.", file=sys.stderr)
        return hid
    parent_dir = os.path.dirname(os.path.abspath(p))
    tmp_name = None
    no_link_errnos = (errno.EPERM, getattr(errno, "ENOTSUP", -1), getattr(errno, "EOPNOTSUPP", -1), errno.EXDEV)
    try:
        _ensure_private_dir(parent_dir)
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=parent_dir, prefix=".host-id-", suffix=".tmp", delete=False
        ) as tf:
            tmp_name = tf.name
            tf.write(hid + "\n")
            tf.flush()
            os.fsync(tf.fileno())
        os.chmod(tmp_name, 0o600)
        try:
            os.link(tmp_name, p)
            _fsync_dir(parent_dir)
            return hid
        except FileExistsError:
            raced, r_status = _read_host_id_status(p)
            if r_status == "ok":
                return raced
            if r_status == "error":
                raise OSError(errno.EIO, f"Unable to read existing host ID at {p}")
            os.replace(tmp_name, p)
            tmp_name = None
            _fsync_dir(parent_dir)
            settled, _ = _read_host_id_status(p)
            return settled or hid
        except OSError as exc:
            if exc.errno not in no_link_errnos:
                raise
            # Filesystems without hard links: re-check, then atomic replace (avoids partial-write window).
            raced, r_status = _read_host_id_status(p)
            if r_status == "ok":
                return raced
            if r_status == "error":
                raise OSError(errno.EIO, f"Unable to read existing host ID at {p}") from exc
            os.replace(tmp_name, p)
            tmp_name = None
            _fsync_dir(parent_dir)
            settled, _ = _read_host_id_status(p)
            return settled or hid
    except OSError as exc:
        if require_persistent:
            raise
        print(f"Warning: Could not persist host ID to {p}: {exc}; using ephemeral ID.", file=sys.stderr)
    finally:
        if tmp_name and os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    return hid


def _safe_filename_stem(label):
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", str(label or "").strip()).strip(".-") or "host"
    if stem in (".", ".."):
        return "host"
    return stem


def _infer_surface_from_dir(p):
    bn = os.path.basename(os.path.normpath(p)).lower()
    if bn == "antigravity-cli":
        return "cli"
    if bn == "antigravity-ide":
        return "ide"
    if bn == "antigravity":
        return "app"
    return "local"


def _candidate_surface_dirs(surface="all"):
    return [
        (name, os.path.expanduser(raw_path))
        for name, raw_path in CANONICAL_SURFACE_DIRS
        if surface == "all" or name == surface
    ]


def resolve_data_dirs(surface="all", explicit_data_dir=None):
    if surface not in VALID_SURFACES:
        raise ValueError(f"Invalid surface '{surface}' (expected one of: {', '.join(VALID_SURFACES)})")
    if explicit_data_dir and str(explicit_data_dir).strip():
        if surface != "all":
            raise ValueError("Cannot combine --surface with AGY_DATA_DIR; unset AGY_DATA_DIR or use --surface all.")
        expanded = os.path.expanduser(str(explicit_data_dir).strip())
        return [(_infer_surface_from_dir(expanded), expanded)]
    return [
        (name, path)
        for name, path in _candidate_surface_dirs(surface)
        if os.path.isfile(os.path.join(path, "conversation_summaries.db"))
    ]


def resolve_snapshots_dir(explicit=None):
    raw = (
        explicit
        or os.environ.get("AGY_TELEMETRY_SNAPSHOTS_DIR")
        or "~/.gemini/config/sidecars/weekly-agent-telemetry/snapshots"
    )
    return os.path.expanduser(raw)


def _is_nonlocal_session(m):
    if NONLOCAL_SOURCE_RE.search(str(m.get("source") or "").upper()):
        return True
    ws_raw = m.get("ws_raw")
    uris = []
    if isinstance(ws_raw, list):
        uris = [u.strip() for u in ws_raw if isinstance(u, str) and u.strip()]
    elif isinstance(ws_raw, str) and ws_raw.strip():
        parsed = None
        try:
            cand = json.loads(ws_raw)
            if isinstance(cand, list) and all(isinstance(u, str) for u in cand):
                parsed = [u.strip() for u in cand if u.strip()]
        except Exception:
            parsed = None
        if parsed is not None:
            uris = parsed
        else:
            uris = URI_FALLBACK_RE.findall(ws_raw)
    if not uris:
        return False
    parsed_entries = []
    try:
        for u in uris:
            p = urlparse(u)
            parsed_entries.append((p.scheme.lower(), p.hostname))
    except ValueError:
        return False
    schemes = [s for s, _ in parsed_entries]
    if any(schemes) and all(s and s != "file" for s in schemes):
        return True
    local_hosts = set(LOCAL_FILE_HOSTS)
    own_host = _local_hostname()
    if own_host:
        local_hosts.add(own_host)
    for s, host in parsed_entries:
        if s == "file" and host and host.lower() not in local_hosts:
            return True
    return False


def parse_cutoff_dt(val, tz, end_of_day_if_date=False):
    s = (val or "").strip()
    if not s:
        raise ValueError("Empty cutoff datetime")
    date_only = bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", s))
    date_with_tz = re.fullmatch(r"(\d{4}-\d{2}-\d{2})(Z|[+-]\d{2}:?\d{2})", s, re.IGNORECASE)
    if date_with_tz:
        s = f"{date_with_tz.group(1)}T00:00:00{date_with_tz.group(2).upper()}"
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError as exc:
        raise ValueError(f"Invalid ISO date/datetime: {val}") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=tz)
    else:
        dt = dt.astimezone(tz)
    if date_only and end_of_day_if_date:
        dt = dt + timedelta(days=1)
    return dt, date_only

AST_SUBCMDS = {
    "outline": "outline", "ast_outline": "outline",
    "symbol": "symbol", "ast_symbol": "symbol",
    "search": "search", "ast_search": "search",
    "refs": "refs", "ast_refs": "refs",
    "blast": "blast", "blast-radius": "blast", "ast_blast_radius": "blast",
    "tests": "tests", "tests-for": "tests", "ast_tests_for": "tests",
    "lineage": "lineage", "ast_lineage": "lineage",
    "shortest-path": "shortest_path", "ast_shortest_path": "shortest_path",
    "assess": "assess", "ast_assess": "assess",
    "sync": "sync", "ast_sync": "sync",
    "analyze": "analyze", "ast_analyze": "analyze",
    "benchmark": "benchmark", "ast_benchmark": "benchmark",
    "export": "export",
}
NAV_SUBCMDS = {"outline", "symbol", "search", "refs", "blast", "tests", "lineage", "shortest_path"}
NON_CODE_EXTS = (".css", ".scss", ".html", ".md", ".txt", ".json", ".yml", ".yaml", ".toml", ".svg", ".xml", ".csv", ".env", ".log")
CODE_EXT_RE = re.compile(r"\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|ex|exs|php|c|cpp|cc|h|hpp|swift|zig|sql|tf|hcl|proto|graphql|dart|vue|svelte|templ|gd|gdshader|gdshaderinc)\b", re.I)
CROSS_REVIEW_CMD_RE = re.compile(r"\bcross-review\.mjs\b\s+run\b")
CROSS_REVIEW_VERDICT_RE = re.compile(r"\b(?:VERDICT|Verdict):\s*(?:APPROVED|REWORK_REQUESTED)\b")


GENERIC_PARENT_DIRS = frozenset({"src", "scripts", "lib", "app", "tests", "test", "dist", "last"})


def hot_file_label(fp):
    norm = os.path.normpath(fp).replace("\\", "/")
    parts = [p for p in norm.split("/") if p and p != "."]
    if len(parts) >= 3 and parts[-2].lower() in GENERIC_PARENT_DIRS:
        return f"{parts[-3]}/{parts[-2]}/{parts[-1]}"
    if len(parts) >= 2:
        return f"{parts[-2]}/{parts[-1]}"
    return parts[-1] if parts else fp


def unquote(val):
    if val is None:
        return ""
    s = str(val)
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            return json.loads(s)
        except Exception:
            return s[1:-1]
    return s


def parse_ts(s):
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception:
        return None


def fmt_short(n):
    sign = "-" if n < 0 else ""
    n = abs(n)
    if n >= 1_000_000_000:
        return f"{sign}{n/1e9:.2f}B"
    if n >= 1_000_000:
        return f"{sign}{n/1e6:.1f}M"
    if n >= 1_000:
        return f"{sign}{n/1e3:.1f}K"
    return f"{sign}{int(n)}"


def letter_grade(score):
    if score is None:
        return "N/A"
    if score >= 93: return "A"
    if score >= 88: return "A-"
    if score >= 83: return "B+"
    if score >= 78: return "B"
    if score >= 73: return "B-"
    if score >= 68: return "C+"
    if score >= 62: return "C"
    if score >= 55: return "C-"
    if score >= 45: return "D"
    return "F"


def is_only_noncode_targets(seg):
    tokens = re.findall(r'[\w./~-]+\.[a-zA-Z0-9]+', seg)
    if not tokens:
        if re.search(r"\b(?:docs|templates|css|styles|content|posts)/", seg) and not re.search(r"\b(?:src|crates|packages|lib|app|server|web/src|scripts)/", seg):
            return True
        return False
    if any(CODE_EXT_RE.search(t) for t in tokens):
        return False
    return all(t.lower().endswith(NON_CODE_EXTS) for t in tokens)


def parse_ast_cli(cmd):
    hits = []
    if cmd.strip().startswith(("python3 -c", "python -c", "node -e")):
        return hits
    alias_vars = re.findall(
        r'([A-Za-z_][A-Za-z0-9_]*)\s*=\s*["\'(]*[^;\n]*(?:ast-graph|ast-sidecar)/(?:dist/cli\.js|src/cli\.ts)',
        cmd,
    )
    for seg in re.split(r"&&|\|\||;|\n", cmd):
        seg = seg.strip()
        if not seg or seg.startswith("#"):
            continue
        if re.match(r"^(?:git|cp|mv|rm|ls|cat|head|tail|grep|rg|find|cd|echo|printf|test|\[)\b", seg):
            continue
        m = re.search(r"(?:node(?:\s+--[a-z-]+)*|tsx|npx\s+tsx)\s+\S*(?:ast-graph|ast-sidecar)/(?:dist/cli\.js|src/cli\.ts)\s+([a-z0-9_-]+)", seg)
        if m and m.group(1) in AST_SUBCMDS:
            hits.append(AST_SUBCMDS[m.group(1)])
            continue
        m2 = re.search(r"npm\s+run\s+ast:(query|sync|analyze|benchmark|export|assess)\b(.*)", seg)
        if m2:
            sc, rest = m2.group(1), m2.group(2)
            if sc == "query":
                m3 = re.search(r"(?:--\s+)?([a-z0-9_-]+)", rest.strip())
                if m3 and m3.group(1) in AST_SUBCMDS:
                    hits.append(AST_SUBCMDS[m3.group(1)])
            else:
                hits.append(AST_SUBCMDS.get(sc, sc))
            continue
        if alias_vars:
            vp = "|".join(re.escape(v) for v in alias_vars)
            m4 = re.search(rf'(?:"?\$\{{?(?:{vp})(?:\[@\])?\}}?"?)\s+([a-z0-9_-]+)', seg)
            if m4 and m4.group(1) in AST_SUBCMDS:
                hits.append(AST_SUBCMDS[m4.group(1)])
    return hits


# Built-in invoke_subagent types are excluded so custom roster names count as native swarm workers;
# custom define_subagent names share the agent_name column and would also match this heuristic.
NON_SWARM_SUBAGENTS = frozenset({"self", "research", "browser", "image-generator", "builder", "scout"})
DELEGATED_SUBAGENTS = frozenset({"builder", "scout"})
HELIUM_MODEL_RE = re.compile(r"(?:^|[-_./:])helium(?:$|[-_./:\d])", re.I)
HOOK_DENY_ERR_RE = re.compile(r"^tool call denied by pre-tool hook:\s*(.*)$", re.S)
HOOK_DENY_CONTENT_RE = re.compile(
    r"^(?:(?:Created|Completed) At:[^\n]*\n)*Encountered error in step execution:\s*tool call denied by pre-tool hook:\s*(.*)$",
    re.S,
)
LIGHTWEIGHT_MODEL_RE = re.compile(r"(?:^|[-_./:])(?:flash|helium|hydrogen|haiku|mini|nano)(?:$|[-_./:\d])", re.I)
RTK_CMD_RE = re.compile(r"(?:^|[;&|\n])\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*rtk(?!\s+bypass\b)\s+")
LOG_PIPE_RE = re.compile(r"(?:>\s*[^\s;&|]+[\s\S]*?(?:[;&\n]\s*)(?:tail|head)\b|\|\s*(?:tail|head|tee)\b)")


def is_swarm_worker_agent(agent_name):
    norm = (agent_name or "").strip().lower()
    return bool(norm) and norm not in NON_SWARM_SUBAGENTS


def is_lightweight_model(model_name):
    norm = (model_name or "").strip().lower()
    return bool(norm) and bool(LIGHTWEIGHT_MODEL_RE.search(norm))


def is_frontier_model(model_name):
    norm = (model_name or "").strip().lower()
    return bool(norm) and norm not in ("unknown", "auto") and not is_lightweight_model(norm)


def is_compact_user_input(rec):
    if not isinstance(rec, dict) or rec.get("type") != "USER_INPUT":
        return False
    content = str(rec.get("content") or "")
    m = re.search(r"<USER_REQUEST>(.*?)</USER_REQUEST>", content, re.S)
    body = (m.group(1) if m else content).strip()
    return bool(re.match(r"^/compact(?:\s|$)", body, re.I))


def is_rtk_or_log_piped(cmd):
    if not cmd:
        return False
    return bool(RTK_CMD_RE.search(cmd) or LOG_PIPE_RE.search(cmd))


def analyze_tx(tx_path, start_utc=None, end_utc=None, fallback_dt_utc=None):
    r = {
        "in": 0, "fresh": 0, "cache": 0, "out": 0, "turns": 0,
        "planner_turns": 0, "planner_turns_gt200k": 0, "planner_turns_gt400k": 0,
        "cost_usd": 0.0, "unpriced_turns": 0,
        "turns_gt200k": 0, "turns_gt400k": 0, "cache_busts": 0, "cache_bust_fresh": 0,
        "swarm_poll_turns": 0, "swarm_poll_in": 0,
        "flash_turns": 0, "helium_turns": 0, "frontier_turns": 0, "lightweight_turns": 0,
        "models": Counter(), "model_usage": {},
        "ast_cli": 0, "ast_mcp": 0, "ast_nav": 0, "ast_tests": 0, "ast_subcmds": Counter(),
        "ast_errs": 0, "hook_kills": 0,
        "code_legacy": 0, "read_scoped": 0, "read_unscoped": 0,
        "code_reads": 0, "code_edits": 0, "rereads": 0,
        "micro_loops": [], "file_reads": Counter(), "file_rereads": Counter(),
        "edits": 0, "edit_fails": 0, "cmds": 0, "cmd_fails": 0, "rtk_or_pipe_cmds": 0,
        "rg_not_found": 0, "cargo_path_errs": 0, "zsh_glob_errs": 0,
        "truncated_cmd": 0, "truncated_board": 0,
        "cross_review_runs": 0,
        "auto_compacts": 0, "manual_compacts": 0,
        "quota_notices": 0, "root_edit_latch_denies": 0, "work_order_denies": 0,
        "last_in_window_utc": None,
    }
    if not os.path.exists(tx_path):
        return r
    if start_utc is not None:
        start_utc = start_utc.astimezone(timezone.utc)
    if end_utc is not None:
        end_utc = end_utc.astimezone(timezone.utc)
    if fallback_dt_utc is not None:
        fallback_dt_utc = fallback_dt_utc.astimezone(timezone.utc)

    lines = []
    with open(tx_path, encoding="utf-8", errors="replace") as f:
        first_ts_checked = False
        for l in f:
            if not l.strip():
                continue
            try:
                obj = json.loads(l)
            except Exception:
                continue
            if not first_ts_checked and end_utc is not None:
                ts_first = parse_ts(obj.get("created_at"))
                if ts_first is not None:
                    first_ts_checked = True
                    if ts_first.astimezone(timezone.utc) >= end_utc:
                        return r
            lines.append(obj)

    prev_ctx = 0
    file_ranges = defaultdict(list)
    seen_file_paths = Counter()
    last_seen_dt = None
    first_known_model = None
    for rec_scan in lines:
        if rec_scan.get("type") != "CHECKPOINT":
            m_scan = sanitize_tsv(rec_scan.get("model") or "")
            if m_scan and m_scan.lower() != "unknown":
                first_known_model = m_scan
                break
    last_known_model = None

    for i, d in enumerate(lines):
        ts_raw = parse_ts(d.get("created_at"))
        if ts_raw is not None:
            line_dt = ts_raw.astimezone(timezone.utc)
            last_seen_dt = line_dt
        else:
            line_dt = last_seen_dt if last_seen_dt is not None else fallback_dt_utc

        if start_utc is None and end_utc is None:
            in_window = True
        elif line_dt is None:
            in_window = True
        else:
            in_window = (start_utc is None or line_dt >= start_utc) and (end_utc is None or line_dt < end_utc)

        if in_window and d.get("type") == "CHECKPOINT" and str(d.get("content") or "").startswith("# Resuming from a compaction"):
            is_man = any(is_compact_user_input(lines[b]) for b in range(max(0, i - 4), i))
            if is_man:
                r["manual_compacts"] += 1
            else:
                r["auto_compacts"] += 1
        if in_window and d.get("type") in ("SYSTEM_MESSAGE", "EPHEMERAL_MESSAGE"):
            if "[GUARDRAIL: QUOTA]" in str(d.get("content") or ""):
                r["quota_notices"] += 1

        if "input_tokens" in d or "output_tokens" in d:
            try:
                fi = max(0, int(d.get("input_tokens") or 0))
                ci = max(0, int(d.get("cache_read_tokens") or 0))
                ot = max(0, int(d.get("output_tokens") or 0))
            except (TypeError, ValueError):
                fi, ci, ot = 0, 0, 0
            ctx = fi + ci
            raw_mdl = sanitize_tsv(d.get("model") or "")
            if d.get("type") != "CHECKPOINT" and raw_mdl and raw_mdl.lower() != "unknown":
                last_known_model = raw_mdl
            if in_window:
                if line_dt is not None and (r["last_in_window_utc"] is None or line_dt > r["last_in_window_utc"]):
                    r["last_in_window_utc"] = line_dt
                r["in"] += ctx
                r["fresh"] += fi
                r["cache"] += ci
                r["out"] += ot
                r["turns"] += 1
                if ctx >= 200_000:
                    r["turns_gt200k"] += 1
                if d.get("type") != "CHECKPOINT":
                    r["planner_turns"] += 1
                    if ctx >= 200_000:
                        r["planner_turns_gt200k"] += 1
                    if ctx >= 400_000:
                        r["turns_gt400k"] += 1
                        r["planner_turns_gt400k"] += 1
                if d.get("type") == "CHECKPOINT" and not raw_mdl:
                    mdl = last_known_model or first_known_model or "unknown"
                else:
                    mdl = raw_mdl or "unknown"
                r["models"][mdl] += 1
                turn_cost, priced = estimate_turn_cost(mdl, fi, ci, ot)
                r["cost_usd"] += turn_cost
                if not priced:
                    r["unpriced_turns"] += 1
                mu = r["model_usage"].get(mdl)
                if mu is None:
                    mu = {"turns": 0, "in": 0, "fresh": 0, "cache": 0, "out": 0, "cost_usd": 0.0, "priced": priced}
                    r["model_usage"][mdl] = mu
                mu["turns"] += 1
                mu["in"] += ctx
                mu["fresh"] += fi
                mu["cache"] += ci
                mu["out"] += ot
                mu["cost_usd"] += turn_cost
                if "flash" in mdl.lower():
                    r["flash_turns"] += 1
                if d.get("type") != "CHECKPOINT":
                    if is_lightweight_model(mdl):
                        r["lightweight_turns"] += 1
                    elif is_frontier_model(mdl):
                        r["frontier_turns"] += 1
                    if HELIUM_MODEL_RE.search(mdl):
                        r["helium_turns"] += 1
                if prev_ctx >= 40_000 and fi >= 35_000 and ci < 0.3 * prev_ctx:
                    r["cache_busts"] += 1
                    r["cache_bust_fresh"] += fi

                tcs_tok = d.get("tool_calls") or []
                if isinstance(tcs_tok, list) and tcs_tok and all(tc.get("name") in ("read_board", "swarm_wait") for tc in tcs_tok):
                    r["swarm_poll_turns"] += 1
                    r["swarm_poll_in"] += ctx
            prev_ctx = ctx

        if not in_window:
            continue

        tcs = d.get("tool_calls") or []
        if not isinstance(tcs, list):
            continue
        next_steps = []
        j = i + 1
        while j < len(lines) and lines[j].get("type") not in ("PLANNER_RESPONSE", "USER_INPUT"):
            if lines[j].get("type") not in ("SYSTEM_MESSAGE", "EPHEMERAL_MESSAGE", "CHECKPOINT"):
                next_steps.append(lines[j])
            j += 1

        for tc_i, tc in enumerate(tcs):
            name = tc.get("name", "")
            args = tc.get("args", {}) or {}
            rs = next_steps[tc_i] if tc_i < len(next_steps) else {}
            rc = str(rs.get("content", "") or "")
            err = str(rs.get("error", "") or "")
            ec = rs.get("exit_code")
            failed = bool(err) or (ec is not None and ec != 0) or bool(re.search(r"Command exited with code [1-9]\d*", rc))
            err_deny = HOOK_DENY_ERR_RE.match(err.lstrip())
            rc_deny = (
                HOOK_DENY_CONTENT_RE.match(rc.lstrip())
                if (not err.strip() and rs.get("status") in ("ERROR", "REJECTED", "CANCELED"))
                else None
            )
            is_hook_denied = bool(err_deny or rc_deny)
            if is_hook_denied:
                deny_reason = (err_deny.group(1).strip() if err_deny else "") or (
                    rc_deny.group(1).strip() if rc_deny else ""
                )
                if not deny_reason and err_deny and rs.get("status") in ("ERROR", "REJECTED", "CANCELED"):
                    deny_reason = rc.strip()
                if name in ("edit_file", "write_file") and deny_reason.startswith("Root edit budget ("):
                    r["root_edit_latch_denies"] += 1
                elif name == "invoke_subagent" and deny_reason.startswith("Builder Work Order is missing"):
                    r["work_order_denies"] += 1

            if "The tool's output was truncated" in rc:
                if name == "run_command":
                    r["truncated_cmd"] += 1
                elif name == "read_board":
                    r["truncated_board"] += 1
            if "jsonhook__ast-graph-sync" in rc and "signal: killed" in rc:
                r["hook_kills"] += 1
            if "command not found: rg" in rc:
                r["rg_not_found"] += 1
            if "command not found: cargo" in rc or "command not found: rustc" in rc:
                r["cargo_path_errs"] += 1
            if "no matches found:" in rc and "zsh:" in rc:
                r["zsh_glob_errs"] += 1

            if name == "call_mcp_tool":
                srv = unquote(args.get("ServerName", ""))
                tn = unquote(args.get("ToolName", ""))
                if "ast" in srv.lower() or tn.startswith("ast_"):
                    r["ast_mcp"] += 1
                    sub = AST_SUBCMDS.get(tn, tn)
                    r["ast_subcmds"][sub] += 1
                    if sub in NAV_SUBCMDS:
                        r["ast_nav"] += 1
                    if sub == "tests":
                        r["ast_tests"] += 1
                    if failed:
                        r["ast_errs"] += 1
            elif name.startswith("ast_") or name.startswith("mcp_ast"):
                r["ast_mcp"] += 1
                sub = AST_SUBCMDS.get(name, name)
                r["ast_subcmds"][sub] += 1
                if sub in NAV_SUBCMDS:
                    r["ast_nav"] += 1
                if sub == "tests":
                    r["ast_tests"] += 1
            elif name == "run_command":
                r["cmds"] += 1
                if failed:
                    r["cmd_fails"] += 1
                cmd = unquote(args.get("CommandLine", ""))
                if CROSS_REVIEW_CMD_RE.search(cmd):
                    m_tid = re.search(r"task id:\s*(\S+)", rc, re.I)
                    if m_tid:
                        tid = m_tid.group(1).rstrip(".,;:")
                        tid_re = re.compile(rf"(?<![A-Za-z0-9_/-]){re.escape(tid)}(?![A-Za-z0-9_/-])")
                        for later in lines[i + 1:]:
                            if later.get("type") == "SYSTEM_MESSAGE":
                                lc = str(later.get("content") or "")
                                if tid_re.search(lc) and "VERIFICATION_BLOCKED" not in lc and (
                                    CROSS_REVIEW_VERDICT_RE.search(lc)
                                    or "=== CROSS-FAMILY REVIEW COMPLETE ===" in lc
                                ):
                                    r["cross_review_runs"] += 1
                                    break
                    elif "VERIFICATION_BLOCKED" not in rc and (
                        CROSS_REVIEW_VERDICT_RE.search(rc)
                        or "=== CROSS-FAMILY REVIEW COMPLETE ===" in rc
                        or (not failed and "review_id" in rc)
                    ):
                        r["cross_review_runs"] += 1
                if is_rtk_or_log_piped(cmd):
                    r["rtk_or_pipe_cmds"] += 1
                hits = parse_ast_cli(cmd)
                if hits:
                    for sub in hits:
                        r["ast_cli"] += 1
                        r["ast_subcmds"][sub] += 1
                        if sub in NAV_SUBCMDS:
                            r["ast_nav"] += 1
                        if sub == "tests":
                            r["ast_tests"] += 1
                    if failed:
                        r["ast_errs"] += 1
                else:
                    if not cmd.strip().startswith(("python3 -c", "python -c")):
                        for seg in re.split(r"&&|\|\||;|\n", cmd):
                            hc = re.sub(r"^(?:rtk\s+bypass\s+|rtk\s+)", "", seg.split("|")[0].strip())
                            if ".ast-graph/" in hc:
                                continue
                            if re.match(r"^(?:grep|egrep|fgrep|rg|git\s+grep)\b", hc) and not is_only_noncode_targets(hc):
                                r["code_legacy"] += 1
                            elif re.match(r"^sed\s+-n\b", hc) and not is_only_noncode_targets(hc):
                                r["code_legacy"] += 1
                            elif re.match(r"^(?:cat|head|tail)\b", hc) and CODE_EXT_RE.search(hc):
                                r["code_legacy"] += 1
            elif name == "grep_search":
                r["code_legacy"] += 1
            elif name in ("read_file", "view_file"):
                fp = unquote(args.get("Path") or args.get("AbsolutePath") or "")
                if CODE_EXT_RE.search(fp):
                    r["code_reads"] += 1
                if fp:
                    norm_fp = os.path.normpath(fp)
                    label = hot_file_label(norm_fp)
                    r["file_reads"][label] += 1
                    seen_file_paths[norm_fp] += 1
                    if seen_file_paths[norm_fp] > 1:
                        r["rereads"] += 1
                        r["file_rereads"][label] += 1
                    if args.get("StartLine") is not None and args.get("EndLine") is not None:
                        try:
                            file_ranges[norm_fp].append((int(args["StartLine"]), int(args["EndLine"])))
                        except Exception:
                            pass
                if "StartLine" in args or "EndLine" in args:
                    r["read_scoped"] += 1
                else:
                    r["read_unscoped"] += 1
            elif name in ("edit_file", "replace_file_content", "multi_replace_file_content", "write_file", "write_to_file"):
                if not is_hook_denied:
                    fp = unquote(args.get("Path") or args.get("TargetFile") or "")
                    if CODE_EXT_RE.search(fp):
                        r["code_edits"] += 1
                    if name in ("edit_file", "replace_file_content", "multi_replace_file_content"):
                        r["edits"] += 1
                        if failed:
                            r["edit_fails"] += 1

    for fn, ranges in file_ranges.items():
        if len(ranges) >= 4:
            sizes = [e - s + 1 for s, e in ranges if e >= s]
            if sizes and statistics.median(sizes) <= 260:
                r["micro_loops"].append((fn, len(ranges)))
    return r


def _merge_model_usage(dst, src, add_session=False, sum_sessions=False):
    for mdl, mu in (src or {}).items():
        cur = dst.get(mdl)
        if cur is None:
            cur = {
                "sessions": 0, "turns": 0, "in": 0, "fresh": 0,
                "cache": 0, "out": 0, "cost_usd": 0.0, "priced": bool(mu["priced"]),
            }
            dst[mdl] = cur
        elif sum_sessions:
            cur["priced"] = bool(cur["priced"]) and bool(mu["priced"])
        if add_session:
            cur["sessions"] += 1
        elif sum_sessions:
            cur["sessions"] += mu["sessions"]
        cur["turns"] += mu["turns"]
        cur["in"] += mu["in"]
        cur["fresh"] += mu["fresh"]
        cur["cache"] += mu["cache"]
        cur["out"] += mu["out"]
        cur["cost_usd"] += float(mu["cost_usd"])


ADDITIVE_INT_KEYS = (
    "roots", "code_roots", "ast_roots", "ast_score_count", "children",
    "in", "fresh", "cache", "out", "turns", "planner_turns",
    "turns_gt200k", "turns_gt400k", "unpriced_turns",
    "cache_busts", "cache_bust_fresh", "swarm_poll_turns", "swarm_poll_in",
    "flash_turns", "helium_turns", "lightweight_turns", "frontier_turns",
    "ast_cli", "ast_mcp", "ast_nav", "ast_tests", "ast_errs",
    "hook_kills", "rg_not_found", "cargo_path_errs", "zsh_glob_errs",
    "code_legacy", "code_edits", "read_scoped", "read_unscoped", "rereads", "micro_loops",
    "edits", "edit_fails", "cmds", "cmd_fails",
    "truncated_cmd", "truncated_board",
    "quota_notices", "root_edit_latch_denies", "work_order_denies",
    "kids_code", "kids_ast", "cross_family_roots",
    "root_turns", "root_turns_gt200k", "root_turns_gt400k", "root_auto_compacts", "root_manual_compacts",
    "root_code_edits",
    "sw_count", "sw_over_80_turns", "sw_turns", "sw_turns_gt200k", "sw_turns_gt400k",
    "sw_in", "sw_poll_turns", "sw_poll_in",
    "sw_cmds", "sw_rtk_or_pipe_cmds", "sw_truncated_cmd", "sw_code_legacy",
    "sw_reads", "sw_rereads", "sw_auto_compacts",
    "sw_mon_count", "sw_mon_turns", "sw_mon_known_turns", "sw_mon_frontier_turns",
    "del_count", "del_count_code_roots", "del_builder_count", "del_scout_count",
    "del_turns", "del_priced_turns", "del_known_turns", "del_lightweight_turns", "del_helium_turns",
    "del_turns_gt200k", "del_edits", "del_edit_fails",
)

ADDITIVE_FLOAT_KEYS = (
    "cost_usd", "sw_cost_usd", "sw_mon_cost_usd", "del_cost_usd", "ast_score_sum",
)

SPECIAL_ADDITIVE_KEYS = frozenset({
    "roots", "code_roots", "ast_roots", "ast_score_count",
    "children", "cross_family_roots", "del_count_code_roots", "ast_score_sum",
})
SESSION_SUM_KEYS = tuple(
    k for k in ADDITIVE_INT_KEYS + ADDITIVE_FLOAT_KEYS if k not in SPECIAL_ADDITIVE_KEYS
)


def _compute_window_metrics_and_grades(w):
    reads = w["read_scoped"] + w["read_unscoped"]
    cmds = max(1, w["cmds"])
    turns = max(1, w["turns"])
    roots = max(1, w["roots"])
    code_roots = max(1, w["code_roots"])

    ast_adopt = (100.0 * w["ast_roots"] / w["code_roots"]) if w["code_roots"] else 100.0
    ast_avg_sc = (w["ast_score_sum"] / w["ast_score_count"]) if w["ast_score_count"] else 0.0
    g_ast = round(0.45 * ast_adopt + 0.55 * ast_avg_sc) if w["code_roots"] else None
    g_prop = round(100.0 * w["kids_ast"] / w["kids_code"]) if w["kids_code"] else None

    cache_pct = (100.0 * w["cache"] / w["in"]) if w["in"] else 0.0
    gt200_pct = (100.0 * w["turns_gt200k"] / w["turns"]) if w["turns"] else 0.0
    planner_denom = w["planner_turns"] if w["planner_turns"] > 0 else w["turns"]
    gt400_pct = (100.0 * w["turns_gt400k"] / planner_denom) if planner_denom else 0.0
    bust_fresh_pct = (100.0 * w["cache_bust_fresh"] / w["fresh"]) if w["fresh"] else 0.0
    g_ctx = round(max(0, min(100, 0.50 * cache_pct + 0.35 * max(0, 100 - bust_fresh_pct) + 0.15 * max(0, 100 - gt400_pct * 2.0)))) if w["turns"] else None

    scoped_pct = (100.0 * w["read_scoped"] / reads) if reads else 100.0
    reread_pct = (100.0 * w["rereads"] / reads) if reads else 0.0
    g_reads = round(max(0, min(100, 0.55 * scoped_pct + 0.45 * max(0, 100 - reread_pct * 1.4)))) if reads else None

    poll_pct = (100.0 * w["swarm_poll_in"] / w["in"]) if w["in"] else 0.0
    trunc_cmd_rate = (100.0 * w["truncated_cmd"] / cmds) if w["cmds"] else 0.0
    trunc_board_per_root = (w["truncated_board"] / roots) if w["roots"] else 0.0
    trunc_pen = min(40.0, trunc_cmd_rate * 8.0 + trunc_board_per_root * 12.0)
    g_hygiene = round(max(0, min(100, 100 - poll_pct * 3.5 - trunc_pen))) if w["turns"] else None

    edit_err_pct = (100.0 * w["edit_fails"] / w["edits"]) if w["edits"] else 0.0
    cmd_err_pct = (100.0 * w["cmd_fails"] / w["cmds"]) if w["cmds"] else 0.0
    hook_pen = min(20.0, (100.0 * w["hook_kills"] / cmds) * 8.0)
    g_exec = round(max(0, min(100, 100 - edit_err_pct * 8.0 - cmd_err_pct * 2.5 - hook_pen))) if (w["edits"] or w["cmds"]) else None

    sw_gt200_pct = (100.0 * w["sw_turns_gt200k"] / w["sw_turns"]) if w["sw_turns"] else None
    sw_gt400_pct = (100.0 * w["sw_turns_gt400k"] / w["sw_turns"]) if w["sw_turns"] else None
    sw_over80_pct = (100.0 * w["sw_over_80_turns"] / w["sw_count"]) if w["sw_count"] else None
    sw_trunc_rate = (100.0 * w["sw_truncated_cmd"] / w["sw_cmds"]) if w["sw_cmds"] else None
    sw_mon_frontier_pct = (100.0 * w["sw_mon_frontier_turns"] / w["sw_mon_known_turns"]) if w["sw_mon_known_turns"] else None

    if w["sw_count"] and w["sw_turns"]:
        sw_ctx_pts = max(0.0, 100.0 - sw_gt400_pct * 1.8)
        sw_len_pts = max(0.0, 100.0 - sw_over80_pct * 2.0)
        sw_trunc_pts = max(0.0, 100.0 - (sw_trunc_rate or 0.0) * 8.0)
        if sw_mon_frontier_pct is not None:
            sw_mon_pts = max(0.0, 100.0 - sw_mon_frontier_pct)
            g_swarm = round(max(0, min(100, 0.35 * sw_ctx_pts + 0.25 * sw_len_pts + 0.20 * sw_trunc_pts + 0.20 * sw_mon_pts)))
        else:
            g_swarm = round(max(0, min(100, 0.45 * sw_ctx_pts + 0.30 * sw_len_pts + 0.25 * sw_trunc_pts)))
    else:
        g_swarm = None

    dims = [x for x in (g_ast, g_prop, g_ctx, g_reads, g_hygiene, g_swarm, g_exec) if x is not None]
    gpa = round(sum(dims) / len(dims)) if dims else None

    priced_turns = max(0, w["turns"] - w["unpriced_turns"])
    known_model_turns = w["lightweight_turns"] + w["frontier_turns"]

    # Rate-normalized metrics dictionary (used for both weekly summary AND fix-quality attribution)
    w["metrics"] = {
        "ast_graph_adoption_coding": round(ast_adopt, 2),
        "ast_graph_avg_score": round(ast_avg_sc, 2),
        "subagent_ast_propagation": round(100.0 * w["kids_ast"] / w["kids_code"], 2) if w["kids_code"] else None,
        "cache_hit_rate": round(cache_pct, 2),
        "turns_over_200k_ctx": round(gt200_pct, 2),
        "turns_over_400k_ctx": round(gt400_pct, 2),
        "cache_bust_fresh_pct": round(bust_fresh_pct, 2),
        "scoped_read_rate": round(scoped_pct, 2),
        "file_reread_rate": round(reread_pct, 2),
        "micro_loops_per_10_sessions": round(10.0 * w["micro_loops"] / roots, 2) if w["roots"] else 0.0,
        "swarm_poll_token_pct": round(poll_pct, 2),
        "truncated_cmd_per_100_cmds": round(100.0 * w["truncated_cmd"] / cmds, 2) if w["cmds"] else 0.0,
        "truncated_board_per_10_sessions": round(10.0 * w["truncated_board"] / roots, 2) if w["roots"] else 0.0,
        "flash_quarantine_pct": round(100.0 * w["flash_turns"] / turns, 2) if w["turns"] else 0.0,
        "ast_tests_per_10_code_sessions": round(10.0 * w["ast_tests"] / code_roots, 2) if w["code_roots"] else 0.0,
        "edit_error_rate": round(edit_err_pct, 2),
        "cmd_error_rate": round(cmd_err_pct, 2),
        "ast_sync_hook_kills_per_100_cmds": round(100.0 * w["hook_kills"] / cmds, 2) if w["cmds"] else 0.0,
        "rg_not_found_per_100_cmds": round(100.0 * w["rg_not_found"] / cmds, 2) if w["cmds"] else 0.0,
        "cargo_path_errors_per_100_cmds": round(100.0 * w["cargo_path_errs"] / cmds, 2) if w["cmds"] else 0.0,
        "zsh_glob_errors_per_100_cmds": round(100.0 * w["zsh_glob_errs"] / cmds, 2) if w["cmds"] else 0.0,
        "est_cost_usd": round(w["cost_usd"], 2),
        "root_turns_over_200k": round(100.0 * w["root_turns_gt200k"] / w["root_turns"], 2) if w["root_turns"] else 0.0,
        "root_turns_over_400k": round(100.0 * w["root_turns_gt400k"] / w["root_turns"], 2) if w["root_turns"] else 0.0,
        "root_auto_compacts_per_10_roots": round(10.0 * w["root_auto_compacts"] / roots, 2) if w["roots"] else 0.0,
        "root_manual_compacts_per_10_roots": round(10.0 * w["root_manual_compacts"] / roots, 2) if w["roots"] else 0.0,
        "swarm_worker_turns_over_200k": round(sw_gt200_pct, 2) if sw_gt200_pct is not None else None,
        "swarm_worker_turns_over_400k": round(sw_gt400_pct, 2) if sw_gt400_pct is not None else None,
        "swarm_worker_over_80_turns_pct": round(sw_over80_pct, 2) if sw_over80_pct is not None else None,
        "swarm_worker_truncated_per_100_cmds": round(sw_trunc_rate, 2) if sw_trunc_rate is not None else None,
        "swarm_worker_rtk_or_pipe_pct": round(100.0 * w["sw_rtk_or_pipe_cmds"] / w["sw_cmds"], 2) if w["sw_cmds"] else None,
        "swarm_worker_legacy_per_100_cmds": round(100.0 * w["sw_code_legacy"] / w["sw_cmds"], 2) if w["sw_cmds"] else None,
        "swarm_worker_reread_rate": round(100.0 * w["sw_rereads"] / w["sw_reads"], 2) if w["sw_reads"] else None,
        "swarm_worker_cost_per_turn": round(w["sw_cost_usd"] / w["sw_turns"], 4) if w["sw_turns"] else None,
        "swarm_worker_auto_compacts_per_10_workers": round(10.0 * w["sw_auto_compacts"] / w["sw_count"], 2) if w["sw_count"] else None,
        "swarm_monitor_frontier_pct": round(sw_mon_frontier_pct, 2) if sw_mon_frontier_pct is not None else None,
        "swarm_monitor_cost_usd": round(w["sw_mon_cost_usd"], 2),
        "cost_per_priced_turn": round(w["cost_usd"] / priced_turns, 4) if priced_turns > 0 else None,
        "lightweight_turn_pct": round(100.0 * w["lightweight_turns"] / known_model_turns, 2) if known_model_turns > 0 else None,
        "helium_turn_pct": round(100.0 * w["helium_turns"] / known_model_turns, 2) if known_model_turns > 0 else None,
        "root_code_edit_share_pct": round(100.0 * w["root_code_edits"] / w["code_edits"], 2) if w["code_edits"] > 0 else None,
        "delegated_per_10_code_roots": round(10.0 * w["del_count_code_roots"] / w["code_roots"], 2) if w["code_roots"] > 0 else None,
        "delegated_cost_per_priced_turn": round(w["del_cost_usd"] / w["del_priced_turns"], 4) if w["del_priced_turns"] > 0 else None,
        "delegated_lightweight_pct": round(100.0 * w["del_lightweight_turns"] / w["del_known_turns"], 2) if w["del_known_turns"] > 0 else None,
        "delegated_helium_pct": round(100.0 * w["del_helium_turns"] / w["del_known_turns"], 2) if w["del_known_turns"] > 0 else None,
        "delegated_turns_over_200k": round(100.0 * w["del_turns_gt200k"] / w["del_turns"], 2) if w["del_turns"] > 0 else None,
        "delegated_edit_error_rate": round(100.0 * w["del_edit_fails"] / w["del_edits"], 2) if w["del_edits"] > 0 else None,
        "quota_notices_per_10_roots": round(10.0 * w["quota_notices"] / w["roots"], 2) if w["roots"] > 0 else None,
    }
    w["grades"] = {
        "ast": g_ast, "prop": g_prop, "ctx": g_ctx,
        "reads": g_reads, "hygiene": g_hygiene, "swarm": g_swarm, "exec": g_exec, "overall": gpa,
    }
    return w


def aggregate_window(sessions):
    w = {k: 0 for k in ADDITIVE_INT_KEYS}
    for k in ADDITIVE_FLOAT_KEYS:
        w[k] = 0.0
    w["roots"] = len(sessions)
    w["ast_scores"] = []
    w["hot_files"] = Counter()
    w["by_ws"] = defaultdict(list)
    w["by_model"] = {}
    w["by_ws_model"] = defaultdict(dict)
    w["by_surface"] = {}
    for s in sessions:
        w["by_ws"][s["ws"]].append(s)
        surf = s.get("surface") or "local"
        bs = w["by_surface"].get(surf)
        if bs is None:
            bs = {"sessions": 0, "children": 0, "turns": 0, "in": 0, "out": 0, "cost_usd": 0.0}
            w["by_surface"][surf] = bs
        bs["sessions"] += 1
        bs["children"] += s.get("children", 0)
        bs["turns"] += s.get("turns", 0)
        bs["in"] += s.get("in", 0)
        bs["out"] += s.get("out", 0)
        bs["cost_usd"] += s.get("cost_usd", 0.0)
        w["children"] += s["children"]
        if s["is_code"]:
            w["code_roots"] += 1
            w["del_count_code_roots"] += s.get("del_count", 0)
        if s["ast_total"] > 0:
            w["ast_roots"] += 1
            w["ast_scores"].append(s["ast_score"])
        if s["cross_family"]:
            w["cross_family_roots"] += 1
        for k in SESSION_SUM_KEYS:
            w[k] += s.get(k, 0)
        w["hot_files"].update(s["file_rereads"] if "file_rereads" in s else s["file_reads"])
        _merge_model_usage(w["by_model"], s["model_usage"], add_session=True)
        _merge_model_usage(w["by_ws_model"][s["ws"]], s["model_usage"], add_session=True)

    w["ast_score_sum"] = float(sum(w["ast_scores"]))
    w["ast_score_count"] = len(w["ast_scores"])
    return _compute_window_metrics_and_grades(w)


def _to_utc(dt):
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _parse_iso_utc(val):
    if not isinstance(val, str) or not val.strip():
        return None
    dt = parse_ts(val.strip())
    if dt is None:
        return None
    return _to_utc(dt)


def _is_nonneg_int(val):
    return not isinstance(val, bool) and isinstance(val, int) and 0 <= val <= MAX_SNAPSHOT_INT


def _is_valid_snapshot_float(val):
    return (
        not isinstance(val, bool)
        and isinstance(val, (int, float))
        and math.isfinite(val)
        and 0 <= val <= MAX_SNAPSHOT_FLOAT
    )


def build_host_snapshot(host_id, surfaces, tw, pw, start_this, end_this, start_prior, end_prior, generated_at=None, surface_filter="all"):
    """Build a pseudonymous host snapshot containing only additive counts and model/surface totals."""
    if generated_at is None:
        gen_str = datetime.now(timezone.utc).isoformat()
    elif isinstance(generated_at, datetime):
        gen_str = _to_utc(generated_at).isoformat()
    else:
        gen_str = str(generated_at)

    def _pack_window(w, s_dt, e_dt):
        counts = {k: int(w.get(k, 0)) for k in ADDITIVE_INT_KEYS}
        for k in ADDITIVE_FLOAT_KEYS:
            counts[k] = float(w.get(k, 0.0))
        by_model = {
            sanitize_tsv(mdl): {
                "sessions": int(mu["sessions"]),
                "turns": int(mu["turns"]),
                "in": int(mu["in"]),
                "fresh": int(mu["fresh"]),
                "cache": int(mu["cache"]),
                "out": int(mu["out"]),
                "cost_usd": float(mu["cost_usd"]),
                "priced": bool(mu["priced"]),
            }
            for mdl, mu in (w.get("by_model") or {}).items()
        }
        by_surface = {
            sanitize_tsv(surf): {
                "sessions": int(bs["sessions"]),
                "children": int(bs["children"]),
                "turns": int(bs["turns"]),
                "in": int(bs["in"]),
                "out": int(bs["out"]),
                "cost_usd": float(bs["cost_usd"]),
            }
            for surf, bs in (w.get("by_surface") or {}).items()
        }
        return {
            "start_utc": _to_utc(s_dt).isoformat(),
            "end_utc": _to_utc(e_dt).isoformat(),
            "counts": counts,
            "by_model": by_model,
            "by_surface": by_surface,
        }

    return {
        "schema_version": 1,
        "host_id": sanitize_tsv(host_id),
        "generated_at": gen_str,
        "surface_filter": str(surface_filter),
        "surfaces": sorted({sanitize_tsv(s) for s in (surfaces or []) if sanitize_tsv(s)}),
        "this_week": _pack_window(tw, start_this, end_this),
        "prior_week": _pack_window(pw, start_prior, end_prior),
    }


def write_host_snapshot(snapshot, target_path, snapshots_dir):
    fname = f"{_safe_filename_stem(snapshot['host_id'])}.json"
    if target_path is DEFAULT_EXPORT_SENTINEL:
        out_path = os.path.join(os.path.expanduser(snapshots_dir), fname)
    else:
        expanded = os.path.expanduser(str(target_path))
        is_dir_target = (
            os.path.isdir(expanded)
            or expanded.endswith(os.sep)
            or (bool(os.altsep) and expanded.endswith(os.altsep))
            or not expanded.lower().endswith(".json")
        )
        out_path = os.path.join(expanded, fname) if is_dir_target else expanded
    parent_dir = os.path.dirname(os.path.abspath(out_path))
    _ensure_private_dir(parent_dir)
    tmp_name = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=parent_dir, prefix=".snapshot-", suffix=".tmp", delete=False
        ) as tf:
            tmp_name = tf.name
            json.dump(snapshot, tf, indent=2)
            tf.write("\n")
            tf.flush()
            os.fsync(tf.fileno())
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, out_path)
        tmp_name = None
    finally:
        if tmp_name and os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
    return out_path


def _validate_snapshot_window(wd):
    if not isinstance(wd, dict):
        return None
    s_dt = _parse_iso_utc(wd.get("start_utc"))
    e_dt = _parse_iso_utc(wd.get("end_utc"))
    if s_dt is None or e_dt is None or s_dt >= e_dt:
        return None
    counts = wd.get("counts")
    by_model = wd.get("by_model")
    by_surface = wd.get("by_surface")
    if not isinstance(counts, dict) or not isinstance(by_model, dict) or not isinstance(by_surface, dict):
        return None
    norm_counts = {}
    for k in ADDITIVE_INT_KEYS:
        if k in counts:
            v = counts[k]
            if not _is_nonneg_int(v):
                return None
            norm_counts[k] = v
        else:
            norm_counts[k] = 0
    for k in ADDITIVE_FLOAT_KEYS:
        if k in counts:
            v = counts[k]
            if not _is_valid_snapshot_float(v):
                return None
            norm_counts[k] = float(v)
        else:
            norm_counts[k] = 0.0
    norm_models = {}
    for mdl, mu in by_model.items():
        if not isinstance(mdl, str) or not isinstance(mu, dict):
            return None
        clean_mdl = sanitize_tsv(mdl)
        if not clean_mdl or clean_mdl in norm_models:
            return None
        if not all(_is_nonneg_int(mu.get(k)) for k in ("sessions", "turns", "in", "fresh", "cache", "out")):
            return None
        if not _is_valid_snapshot_float(mu.get("cost_usd")):
            return None
        if not isinstance(mu.get("priced"), bool):
            return None
        norm_models[clean_mdl] = {
            "sessions": mu["sessions"],
            "turns": mu["turns"],
            "in": mu["in"],
            "fresh": mu["fresh"],
            "cache": mu["cache"],
            "out": mu["out"],
            "cost_usd": float(mu["cost_usd"]),
            "priced": mu["priced"],
        }
    norm_surfaces = {}
    for surf, bs in by_surface.items():
        if not isinstance(surf, str) or not isinstance(bs, dict):
            return None
        clean_surf = sanitize_tsv(surf)
        if not clean_surf or clean_surf in norm_surfaces:
            return None
        if not all(_is_nonneg_int(bs.get(k)) for k in ("sessions", "children", "turns", "in", "out")):
            return None
        if not _is_valid_snapshot_float(bs.get("cost_usd")):
            return None
        norm_surfaces[clean_surf] = {
            "sessions": bs["sessions"],
            "children": bs["children"],
            "turns": bs["turns"],
            "in": bs["in"],
            "out": bs["out"],
            "cost_usd": float(bs["cost_usd"]),
        }
    clean = {
        "start_utc": s_dt.isoformat(),
        "end_utc": e_dt.isoformat(),
        "counts": norm_counts,
        "by_model": norm_models,
        "by_surface": norm_surfaces,
    }
    return clean, s_dt, e_dt


def _make_peer_row(host, status, surfaces=None, tw_counts=None, snapshot_at="-"):
    surf_str = ",".join(sorted({sanitize_tsv(s) for s in (surfaces or []) if sanitize_tsv(s)})) or "-"
    if tw_counts is None:
        return {
            "host": sanitize_tsv(host),
            "status": status,
            "surfaces": surf_str,
            "sessions": 0,
            "turns": 0,
            "cost_usd": 0.0,
            "cost_per_priced_turn": None,
            "helium_turn_pct": None,
            "snapshot_at": sanitize_tsv(snapshot_at) or "-",
        }
    turns = tw_counts["turns"]
    priced_turns = max(0, turns - tw_counts["unpriced_turns"])
    known_turns = tw_counts["lightweight_turns"] + tw_counts["frontier_turns"]
    cpt = (tw_counts["cost_usd"] / priced_turns) if priced_turns > 0 else None
    hel_pct = (100.0 * tw_counts["helium_turns"] / known_turns) if known_turns > 0 else None
    return {
        "host": sanitize_tsv(host),
        "status": status,
        "surfaces": surf_str,
        "sessions": tw_counts["roots"],
        "turns": turns,
        "cost_usd": tw_counts["cost_usd"],
        "cost_per_priced_turn": round(cpt, 4) if cpt is not None else None,
        "helium_turn_pct": round(hel_pct, 2) if hel_pct is not None else None,
        "snapshot_at": sanitize_tsv(snapshot_at) or "-",
    }


def _reject_duplicate_json_keys(pairs):
    out = {}
    for k, v in pairs:
        if k in out:
            raise ValueError(f"duplicate key: {k}")
        out[k] = v
    return out


def load_peer_snapshots(snapshots_dir, local_host_id, start_this, end_this, start_prior, end_prior, tolerance_hours=24.0, now_utc=None):
    snapshots_dir = os.path.expanduser(snapshots_dir)
    if not os.path.isdir(snapshots_dir):
        return ([], [])
    local_host_clean = sanitize_tsv(local_host_id)
    tol = timedelta(hours=tolerance_hours)
    now_ref = _to_utc(now_utc) if now_utc is not None else datetime.now(timezone.utc)
    es_this = _to_utc(start_this)
    ee_this = _to_utc(end_this)
    es_prior = _to_utc(start_prior)
    ee_prior = _to_utc(end_prior)

    peer_rows = []
    candidates_by_host = defaultdict(list)

    try:
        entries = sorted(os.listdir(snapshots_dir))
    except OSError:
        return ([], [])

    open_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    for fname in entries:
        if not fname.endswith(".json"):
            continue
        fp = os.path.join(snapshots_dir, fname)
        try:
            fd = os.open(fp, open_flags)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                peer_rows.append(_make_peer_row(fname, "skipped:symlink"))
            elif exc.errno == errno.EISDIR:
                continue
            else:
                peer_rows.append(_make_peer_row(fname, "skipped:unreadable"))
            continue
        fd_owned = True
        try:
            st = os.fstat(fd)
            if stat.S_ISDIR(st.st_mode):
                os.close(fd)
                fd_owned = False
                continue
            if not stat.S_ISREG(st.st_mode):
                os.close(fd)
                fd_owned = False
                peer_rows.append(_make_peer_row(fname, "skipped:unreadable"))
                continue
            if st.st_size > MAX_SNAPSHOT_BYTES:
                os.close(fd)
                fd_owned = False
                peer_rows.append(_make_peer_row(fname, "skipped:too_large"))
                continue
            f = os.fdopen(fd, "rb")
            fd_owned = False
        except Exception:
            if fd_owned:
                try:
                    os.close(fd)
                except OSError:
                    pass
            peer_rows.append(_make_peer_row(fname, "skipped:unreadable"))
            continue
        try:
            with f:
                data = f.read(MAX_SNAPSHOT_BYTES + 1)
                if len(data) > MAX_SNAPSHOT_BYTES:
                    peer_rows.append(_make_peer_row(fname, "skipped:too_large"))
                    continue
        except OSError:
            peer_rows.append(_make_peer_row(fname, "skipped:unreadable"))
            continue
        try:
            raw = json.loads(data.decode("utf-8"), object_pairs_hook=_reject_duplicate_json_keys)
        except (UnicodeDecodeError, ValueError, RecursionError):
            peer_rows.append(_make_peer_row(fname, "skipped:invalid_json"))
            continue

        if not isinstance(raw, dict):
            peer_rows.append(_make_peer_row(fname, "skipped:invalid_schema"))
            continue
        sv = raw.get("schema_version")
        if isinstance(sv, bool) or sv != 1:
            peer_rows.append(_make_peer_row(fname, "skipped:invalid_schema"))
            continue
        raw_hid = raw.get("host_id")
        if not isinstance(raw_hid, str) or not sanitize_tsv(raw_hid):
            peer_rows.append(_make_peer_row(fname, "skipped:invalid_schema"))
            continue
        hid = sanitize_tsv(raw_hid)
        gen_dt = _parse_iso_utc(raw.get("generated_at"))
        if gen_dt is None:
            peer_rows.append(_make_peer_row(hid, "skipped:invalid_schema"))
            continue
        gen_iso = gen_dt.isoformat()
        sf = raw.get("surface_filter", "all")
        if not isinstance(sf, str):
            peer_rows.append(_make_peer_row(hid, "skipped:invalid_schema", snapshot_at=gen_iso))
            continue
        raw_surfaces = raw.get("surfaces", [])
        if not isinstance(raw_surfaces, list) or not all(isinstance(s, str) for s in raw_surfaces):
            peer_rows.append(_make_peer_row(hid, "skipped:invalid_schema", snapshot_at=gen_iso))
            continue
        surfaces = sorted({sanitize_tsv(s) for s in raw_surfaces if sanitize_tsv(s)})
        tw_parsed = _validate_snapshot_window(raw.get("this_week"))
        pw_parsed = _validate_snapshot_window(raw.get("prior_week"))
        if tw_parsed is None or pw_parsed is None:
            peer_rows.append(_make_peer_row(hid, "skipped:invalid_schema", surfaces=surfaces, snapshot_at=gen_iso))
            continue

        tw_clean, tw_s, tw_e = tw_parsed
        pw_clean, pw_s, pw_e = pw_parsed

        if hid == local_host_clean:
            peer_rows.append(_make_peer_row(hid, "skipped:local_host", surfaces=surfaces, tw_counts=tw_clean["counts"], snapshot_at=gen_iso))
            continue

        if sf != "all":
            peer_rows.append(_make_peer_row(hid, "skipped:surface_mismatch", surfaces=surfaces, tw_counts=tw_clean["counts"], snapshot_at=gen_iso))
            continue

        if gen_dt > now_ref + tol:
            peer_rows.append(_make_peer_row(hid, "skipped:future_timestamp", surfaces=surfaces, tw_counts=tw_clean["counts"], snapshot_at=gen_iso))
            continue

        if (
            abs(tw_s - es_this) > tol
            or abs(tw_e - ee_this) > tol
            or abs(pw_s - es_prior) > tol
            or abs(pw_e - ee_prior) > tol
        ):
            peer_rows.append(_make_peer_row(hid, "skipped:window_mismatch", surfaces=surfaces, tw_counts=tw_clean["counts"], snapshot_at=gen_iso))
            continue

        clean_snap = {
            "schema_version": 1,
            "host_id": hid,
            "generated_at": gen_iso,
            "surface_filter": sf,
            "surfaces": surfaces,
            "this_week": tw_clean,
            "prior_week": pw_clean,
        }
        row_idx = len(peer_rows)
        peer_rows.append(None)
        candidates_by_host[hid].append((gen_dt, fname, row_idx, clean_snap))

    merged_snaps = []
    for hid in sorted(candidates_by_host):
        ranked = sorted(candidates_by_host[hid], key=lambda item: (item[0], item[1]), reverse=True)
        for rank, (_, _, row_idx, snap) in enumerate(ranked):
            status = "merged" if rank == 0 else "skipped:duplicate_host"
            peer_rows[row_idx] = _make_peer_row(
                hid, status, surfaces=snap["surfaces"],
                tw_counts=snap["this_week"]["counts"], snapshot_at=snap["generated_at"],
            )
            if rank == 0:
                merged_snaps.append(snap)

    return (merged_snaps, peer_rows)


def merge_windows(local_w, peer_window_dicts):
    merged = {k: int(local_w.get(k, 0)) for k in ADDITIVE_INT_KEYS}
    for k in ADDITIVE_FLOAT_KEYS:
        merged[k] = float(local_w.get(k, 0.0))
    merged["ast_scores"] = list(local_w.get("ast_scores", []))
    merged["hot_files"] = Counter(local_w.get("hot_files", {}))
    merged["by_ws"] = defaultdict(list, {ws: list(items) for ws, items in (local_w.get("by_ws") or {}).items()})
    merged["by_ws_model"] = defaultdict(
        dict,
        {ws: {m: dict(mu) for m, mu in mmap.items()} for ws, mmap in (local_w.get("by_ws_model") or {}).items()},
    )
    merged["by_model"] = {m: dict(mu) for m, mu in (local_w.get("by_model") or {}).items()}
    merged["by_surface"] = {s: dict(bs) for s, bs in (local_w.get("by_surface") or {}).items()}

    for pw in (peer_window_dicts or []):
        if not isinstance(pw, dict):
            continue
        counts = pw.get("counts") or {}
        for k in ADDITIVE_INT_KEYS:
            merged[k] += int(counts.get(k, 0))
        for k in ADDITIVE_FLOAT_KEYS:
            merged[k] += float(counts.get(k, 0.0))
        _merge_model_usage(merged["by_model"], pw.get("by_model"), sum_sessions=True)
        for surf, bs in (pw.get("by_surface") or {}).items():
            cur = merged["by_surface"].get(surf)
            if cur is None:
                merged["by_surface"][surf] = {
                    "sessions": bs["sessions"], "children": bs["children"],
                    "turns": bs["turns"], "in": bs["in"], "out": bs["out"],
                    "cost_usd": float(bs["cost_usd"]),
                }
            else:
                cur["sessions"] += bs["sessions"]
                cur["children"] += bs["children"]
                cur["turns"] += bs["turns"]
                cur["in"] += bs["in"]
                cur["out"] += bs["out"]
                cur["cost_usd"] += float(bs["cost_usd"])

    return _compute_window_metrics_and_grades(merged)


def _tx_starts_before(tx_path, end_utc, fallback_dt_utc):
    try:
        with open(tx_path, encoding="utf-8", errors="replace") as f:
            for line in f:
                if not line.strip():
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                ts = parse_ts(obj.get("created_at"))
                if ts is not None:
                    return _to_utc(ts) < end_utc
    except OSError:
        return False
    return fallback_dt_utc < end_utc


def build_sessions(start_dt, end_dt, exclude_ids=None, filter_turns=True, data_dirs=None, exclude_nonlocal=True, stats_out=None):
    exclude_ids = set(exclude_ids or [])
    if data_dirs is None:
        data_dirs = [(_infer_surface_from_dir(BASE), BASE)]
    meta = {}
    for surface, ddir in data_dirs:
        db_path = os.path.join(ddir, "conversation_summaries.db")
        if not os.path.isfile(db_path):
            continue
        try:
            conn = sqlite3.connect(f"file:{quote(db_path)}?mode=ro", uri=True)
        except sqlite3.Error:
            continue
        try:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(conversation_summaries)")}
            has_agent_name = "agent_name" in cols
            has_source = "source" in cols
            sel_cols = [
                "conversation_id", "title", "preview", "last_modified_time",
                "workspace_uris", "parent_conversation_id",
            ]
            if has_agent_name:
                sel_cols.append("agent_name")
            if has_source:
                sel_cols.append("source")
            sql = f"SELECT {', '.join(sel_cols)} FROM conversation_summaries"
            for row in conn.execute(sql):
                cid = row[0]
                if not cid:
                    continue
                cid_str = str(cid)
                if "/" in cid_str or "\\" in cid_str or cid_str in (".", ".."):
                    continue
                idx = 6
                agent_name = (row[idx] or "") if has_agent_name else ""
                if has_agent_name:
                    idx += 1
                source = (row[idx] or "") if has_source else ""
                tx_path = os.path.join(ddir, "brain", cid_str, ".system_generated", "logs", "transcript.jsonl")
                has_tx = os.path.isfile(tx_path)
                entry = {
                    "id": cid, "title": row[1], "preview": row[2], "lmt": row[3],
                    "ws_raw": row[4], "parent": row[5],
                    "agent_name": agent_name, "source": source,
                    "tx_path": tx_path, "has_tx": has_tx, "surface": surface,
                }
                prev = meta.get(cid)
                if prev is None:
                    meta[cid] = entry
                elif has_tx and not prev["has_tx"]:
                    meta[cid] = entry
                elif has_tx and prev["has_tx"]:
                    new_dt = parse_ts(row[3])
                    old_dt = parse_ts(prev["lmt"])
                    if new_dt is not None:
                        if old_dt is None or _to_utc(new_dt) > _to_utc(old_dt):
                            meta[cid] = entry
        except sqlite3.Error:
            continue
        finally:
            conn.close()

    def find_root(cid):
        seen, curr = set(), cid
        while curr in meta and meta[curr]["parent"] and curr not in seen:
            seen.add(curr)
            p = meta[curr]["parent"]
            if p in meta:
                curr = p
            else:
                break
        return curr

    kids_by_root = defaultdict(list)
    for cid in meta:
        r = find_root(cid)
        if cid != r:
            kids_by_root[r].append(cid)

    start_utc = start_dt.astimezone(timezone.utc)
    end_utc = end_dt.astimezone(timezone.utc)

    excluded_nonlocal_ids = set()
    results = []
    for cid, m in meta.items():
        if m["parent"] or cid in exclude_ids:
            continue
        dt = parse_ts(m["lmt"])
        if not dt or dt.year < 2000:
            continue
        dt_utc = _to_utc(dt)
        dt_local = dt_utc.astimezone(TZ)
        tx_path = m["tx_path"]
        if not m["has_tx"]:
            continue

        all_tx_kids = [k for k in kids_by_root[cid] if meta[k]["has_tx"]]
        if exclude_nonlocal and _is_nonlocal_session(m):
            if filter_turns:
                max_lmt = dt_utc
                for k in all_tx_kids:
                    k_dt = parse_ts(meta[k]["lmt"])
                    k_utc = _to_utc(k_dt) if (k_dt and k_dt.year >= 2000) else dt_utc
                    if k_utc > max_lmt:
                        max_lmt = k_utc
                if max_lmt >= start_utc and _tx_starts_before(tx_path, end_utc, dt_utc):
                    excluded_nonlocal_ids.add(cid)
            elif start_dt <= dt_local < end_dt:
                excluded_nonlocal_ids.add(cid)
            continue

        all_kid_ids = []
        nonlocal_kid_ids = []
        for k in all_tx_kids:
            if exclude_nonlocal and _is_nonlocal_session(meta[k]):
                nonlocal_kid_ids.append(k)
            else:
                all_kid_ids.append(k)

        pending_excluded_kids = []
        if filter_turns:
            max_lmt = dt_utc
            active_kid_entries = []
            for k in all_kid_ids:
                k_dt = parse_ts(meta[k]["lmt"])
                k_utc = _to_utc(k_dt) if (k_dt and k_dt.year >= 2000) else dt_utc
                if k_utc > max_lmt:
                    max_lmt = k_utc
                if k_utc >= start_utc:
                    active_kid_entries.append((k, k_utc))
            if max_lmt < start_utc:
                continue
            # Non-local children are excluded from max_lmt and recorded only once their root is retained in results.
            for k in nonlocal_kid_ids:
                k_dt = parse_ts(meta[k]["lmt"])
                k_utc = _to_utc(k_dt) if (k_dt and k_dt.year >= 2000) else dt_utc
                if k_utc >= start_utc and _tx_starts_before(meta[k]["tx_path"], end_utc, k_utc):
                    pending_excluded_kids.append(k)
            direct = analyze_tx(tx_path, start_utc=start_utc, end_utc=end_utc, fallback_dt_utc=dt_utc)
            kid_pairs = []
            for k, k_utc in active_kid_entries:
                ks = analyze_tx(
                    meta[k]["tx_path"],
                    start_utc=start_utc,
                    end_utc=end_utc,
                    fallback_dt_utc=k_utc,
                )
                if ks["in"] > 0 or ks["out"] > 0 or ks["turns"] > 0:
                    kid_pairs.append((k, ks))
        else:
            if not (start_dt <= dt_local < end_dt):
                continue
            for k in nonlocal_kid_ids:
                k_dt = parse_ts(meta[k]["lmt"])
                k_utc = _to_utc(k_dt) if (k_dt and k_dt.year >= 2000) else dt_utc
                if start_dt <= k_utc.astimezone(TZ) < end_dt:
                    pending_excluded_kids.append(k)
            direct = analyze_tx(tx_path)
            kid_pairs = [
                (k, analyze_tx(meta[k]["tx_path"]))
                for k in all_kid_ids
            ]

        kid_stats = [ks for _, ks in kid_pairs]
        last_active_utc = direct["last_in_window_utc"]
        for ks in kid_stats:
            if ks["last_in_window_utc"] is not None and (last_active_utc is None or ks["last_in_window_utc"] > last_active_utc):
                last_active_utc = ks["last_in_window_utc"]
        disp_dt_local = last_active_utc.astimezone(TZ) if last_active_utc is not None else dt_local

        agg = {
            "id": cid, "title": re.sub(r"\s+", " ", (m["title"] or m["preview"] or "(untitled)")).strip(),
            "surface": m["surface"],
            "dt_utc": dt_utc,
            "date": disp_dt_local.strftime("%Y-%m-%d"),
            "ws": sanitize_tsv(", ".join(dict.fromkeys(os.path.basename(u.rstrip("/")) for u in re.findall(r"file://([^,\"\]]+)", m["ws_raw"] or "")))) or "-",
            "children": len(kid_stats), "kids_code": 0, "kids_ast": 0,
            "in": 0, "fresh": 0, "cache": 0, "out": 0, "turns": 0, "planner_turns": 0,
            "turns_gt200k": 0, "turns_gt400k": 0,
            "cost_usd": 0.0, "unpriced_turns": 0,
            "cache_busts": 0, "cache_bust_fresh": 0, "swarm_poll_turns": 0, "swarm_poll_in": 0,
            "flash_turns": 0, "helium_turns": 0, "lightweight_turns": 0, "frontier_turns": 0,
            "ast_cli": 0, "ast_mcp": 0, "ast_nav": 0, "ast_tests": 0, "ast_errs": 0,
            "hook_kills": 0, "rg_not_found": 0, "cargo_path_errs": 0, "zsh_glob_errs": 0,
            "code_legacy": 0, "read_scoped": 0, "read_unscoped": 0, "code_reads": 0, "code_edits": 0,
            "rereads": 0, "micro_loops": 0, "edits": 0, "edit_fails": 0,
            "cmds": 0, "cmd_fails": 0, "truncated_cmd": 0, "truncated_board": 0,
            "cross_review_runs": 0,
            "quota_notices": 0, "root_edit_latch_denies": 0, "work_order_denies": 0,
            "root_turns": direct["planner_turns"], "root_turns_gt200k": direct["planner_turns_gt200k"],
            "root_turns_gt400k": direct["planner_turns_gt400k"],
            "root_auto_compacts": direct["auto_compacts"], "root_manual_compacts": direct["manual_compacts"],
            "root_code_edits": direct["code_edits"],
            "sw_count": 0, "sw_over_80_turns": 0, "sw_turns": 0, "sw_turns_gt200k": 0, "sw_turns_gt400k": 0,
            "sw_cost_usd": 0.0, "sw_in": 0, "sw_poll_turns": 0, "sw_poll_in": 0,
            "sw_cmds": 0, "sw_rtk_or_pipe_cmds": 0, "sw_truncated_cmd": 0, "sw_code_legacy": 0,
            "sw_reads": 0, "sw_rereads": 0, "sw_auto_compacts": 0,
            "sw_mon_count": 0, "sw_mon_turns": 0, "sw_mon_known_turns": 0, "sw_mon_frontier_turns": 0, "sw_mon_cost_usd": 0.0,
            "del_count": 0, "del_builder_count": 0, "del_scout_count": 0,
            "del_turns": 0, "del_priced_turns": 0, "del_cost_usd": 0.0,
            "del_known_turns": 0, "del_lightweight_turns": 0, "del_helium_turns": 0,
            "del_turns_gt200k": 0, "del_edits": 0, "del_edit_fails": 0,
            "ast_subcmds": Counter(), "models": Counter(), "model_usage": {}, "file_reads": Counter(), "file_rereads": Counter(),
        }
        for idx_p, (src_cid, p) in enumerate([(cid, direct)] + kid_pairs):
            for k in ("in", "fresh", "cache", "out", "turns", "planner_turns", "turns_gt200k", "turns_gt400k",
                      "cost_usd", "unpriced_turns",
                      "cache_busts", "cache_bust_fresh", "swarm_poll_turns", "swarm_poll_in",
                      "helium_turns", "lightweight_turns", "frontier_turns",
                      "ast_cli", "ast_mcp", "ast_nav", "ast_tests", "ast_errs",
                      "hook_kills", "rg_not_found", "cargo_path_errs", "zsh_glob_errs",
                      "code_legacy", "read_scoped", "read_unscoped", "code_reads", "code_edits",
                      "rereads", "edits", "edit_fails", "cmds", "cmd_fails",
                      "truncated_cmd", "truncated_board", "cross_review_runs",
                      "quota_notices", "root_edit_latch_denies", "work_order_denies"):
                agg[k] += p[k]
            agg["flash_turns"] += p["lightweight_turns"] if idx_p > 0 else p["flash_turns"]
            agg["micro_loops"] += len(p["micro_loops"])
            agg["ast_subcmds"].update(p["ast_subcmds"])
            agg["models"].update(p["models"])
            _merge_model_usage(agg["model_usage"], p["model_usage"], add_session=False)
            agg["file_reads"].update(p["file_reads"])
            agg["file_rereads"].update(p["file_rereads"])
            if idx_p > 0:
                k_ast = p["ast_cli"] + p["ast_mcp"]
                k_code = p["code_reads"] + p["code_edits"] + p["code_legacy"] + k_ast
                if k_code >= 3:
                    agg["kids_code"] += 1
                    if k_ast > 0:
                        agg["kids_ast"] += 1
                k_agent = meta.get(src_cid, {}).get("agent_name", "")
                k_norm = (k_agent or "").strip().lower()
                if is_swarm_worker_agent(k_agent) and (p["in"] > 0 or p["out"] > 0 or p["turns"] > 0):
                    agg["sw_count"] += 1
                    if p["planner_turns"] > 80:
                        agg["sw_over_80_turns"] += 1
                    agg["sw_turns"] += p["planner_turns"]
                    agg["sw_turns_gt200k"] += p["planner_turns_gt200k"]
                    agg["sw_turns_gt400k"] += p["planner_turns_gt400k"]
                    agg["sw_cost_usd"] += p["cost_usd"]
                    agg["sw_in"] += p["in"]
                    agg["sw_poll_turns"] += p["swarm_poll_turns"]
                    agg["sw_poll_in"] += p["swarm_poll_in"]
                    agg["sw_cmds"] += p["cmds"]
                    agg["sw_rtk_or_pipe_cmds"] += p["rtk_or_pipe_cmds"]
                    agg["sw_truncated_cmd"] += p["truncated_cmd"]
                    agg["sw_code_legacy"] += p["code_legacy"]
                    agg["sw_reads"] += p["read_scoped"] + p["read_unscoped"]
                    agg["sw_rereads"] += p["rereads"]
                    agg["sw_auto_compacts"] += p["auto_compacts"]
                    if "monitor" in k_norm:
                        agg["sw_mon_count"] += 1
                        agg["sw_mon_turns"] += p["planner_turns"]
                        agg["sw_mon_known_turns"] += p["frontier_turns"] + p["lightweight_turns"]
                        agg["sw_mon_frontier_turns"] += p["frontier_turns"]
                        agg["sw_mon_cost_usd"] += p["cost_usd"]
                elif k_norm in DELEGATED_SUBAGENTS and (p["in"] > 0 or p["out"] > 0 or p["turns"] > 0):
                    agg["del_count"] += 1
                    if k_norm == "builder":
                        agg["del_builder_count"] += 1
                    elif k_norm == "scout":
                        agg["del_scout_count"] += 1
                    agg["del_turns"] += p["planner_turns"]
                    agg["del_priced_turns"] += max(0, p["turns"] - p["unpriced_turns"])
                    agg["del_cost_usd"] += p["cost_usd"]
                    agg["del_known_turns"] += p["lightweight_turns"] + p["frontier_turns"]
                    agg["del_lightweight_turns"] += p["lightweight_turns"]
                    agg["del_helium_turns"] += p["helium_turns"]
                    agg["del_turns_gt200k"] += p["planner_turns_gt200k"]
                    agg["del_edits"] += p["edits"]
                    agg["del_edit_fails"] += p["edit_fails"]

        if agg["in"] == 0 and agg["out"] == 0:
            continue

        agg["ast_total"] = agg["ast_cli"] + agg["ast_mcp"]
        agg["is_code"] = (agg["ast_total"] > 0) or (agg["code_edits"] > 0) or (agg["code_reads"] >= 2) or (agg["code_legacy"] >= 2)
        fams = {("claude" if "claude" in m else "gemini") for m in agg["models"] if "claude" in m or "gemini" in m}
        agg["cross_family"] = ("claude" in fams and "gemini" in fams) or (agg["cross_review_runs"] > 0)

        reads = agg["read_scoped"] + agg["read_unscoped"]
        if agg["ast_total"] == 0:
            agg["ast_score"] = None
        else:
            share_pts = 8.0 if agg["ast_nav"] == 0 else 40.0 * (agg["ast_nav"] / (agg["ast_nav"] + agg["code_legacy"]))
            read_pts = 14.0 if reads == 0 else 20.0 * (agg["read_scoped"] / reads)
            distinct_nav = len([s for s in NAV_SUBCMDS if agg["ast_subcmds"][s] > 0])
            vol_pts = 8.0 if agg["ast_nav"] >= 12 else (6.5 if agg["ast_nav"] >= 6 else (5.0 if agg["ast_nav"] >= 3 else 3.0))
            depth_pts = min(12.0, distinct_nav * 3.0) + vol_pts
            err_rate = agg["ast_errs"] / agg["ast_total"]
            exec_pts = 5.0 + max(0.0, 10.0 * (1.0 - min(1.0, err_rate * 2.0)))
            if agg["kids_code"] > 0:
                prop_pts = 5.0 * (agg["kids_ast"] / agg["kids_code"])
                agg["ast_score"] = max(0, min(100, round(share_pts + read_pts + depth_pts + exec_pts + prop_pts)))
            else:
                agg["ast_score"] = max(0, min(100, round((share_pts + read_pts + depth_pts + exec_pts) * (100.0 / 95.0))))
        excluded_nonlocal_ids.update(pending_excluded_kids)
        results.append(agg)
    if isinstance(stats_out, dict):
        stats_out["excluded_nonlocal_ids"] = set(excluded_nonlocal_ids)
        stats_out["excluded_nonlocal"] = len(excluded_nonlocal_ids)
    return results


def _raw_cost_rate(w, mk):
    if mk == "cost_per_priced_turn":
        denom = max(0, w["turns"] - w["unpriced_turns"])
        return (w["cost_usd"] / denom) if denom > 0 else None
    if mk == "delegated_cost_per_priced_turn":
        return (w["del_cost_usd"] / w["del_priced_turns"]) if w["del_priced_turns"] > 0 else None
    if mk == "swarm_worker_cost_per_turn":
        return (w["sw_cost_usd"] / w["sw_turns"]) if w["sw_turns"] > 0 else None
    return None


def evaluate_change_lineage(now_local, data_dirs=None, exclude_nonlocal=True):
    """Evaluate every spec/env/hook change in spec_changes.jsonl using strict Before vs After sessions."""
    if not os.path.exists(LEDGER_PATH):
        return []
    changes = []
    try:
        with open(LEDGER_PATH, encoding="utf-8", errors="replace") as f:
            for line in f:
                if line.strip():
                    try:
                        changes.append(json.loads(line))
                    except Exception:
                        continue
    except OSError:
        return []
    if not changes:
        return []

    # Pull all sessions in the last 60 days once (session-level attribution for change lineage)
    all_sessions = build_sessions(
        now_local - timedelta(days=60), now_local + timedelta(seconds=1),
        filter_turns=False, data_dirs=data_dirs, exclude_nonlocal=exclude_nonlocal,
    )
    now_utc = now_local.astimezone(timezone.utc)
    evals = []

    for ch in changes:
        if not isinstance(ch, dict):
            continue
        change_id = ch.get("change_id")
        ts_raw = ch.get("timestamp")
        ch_ts = parse_ts(ts_raw)
        if not isinstance(change_id, str) or not change_id or not ch_ts:
            continue
        title = re.sub(r"[\t\r\n]+", " ", str(ch.get("title") or ch.get("summary") or "(untitled)")).strip() or "(untitled)"
        try:
            ch_utc = ch_ts.astimezone(timezone.utc)
            age_days = (now_utc - ch_utc).total_seconds() / 86400.0
            if age_days > 45:
                continue
            raw_exclude = ch.get("exclude_session_ids")
            exclude = {x for x in raw_exclude if isinstance(x, str)} if isinstance(raw_exclude, list) else set()
            ws_filter = ch.get("workspace_filter")
            if not isinstance(ws_filter, str):
                ws_filter = None
            raw_sf = ch.get("surface_filter")
            surface_filter = None
            if isinstance(raw_sf, str) and raw_sf.strip():
                sf_val = raw_sf.strip()
                if sf_val not in VALID_SURFACE_FILTERS:
                    evals.append({
                        "change_id": change_id,
                        "date": str(ts_raw)[:10],
                        "title": title,
                        "pre_n": 0,
                        "post_n": 0,
                        "verdict": "INVALID_ENTRY",
                        "details": f"invalid surface_filter {sanitize_tsv(sf_val)!r} (expected one of: {', '.join(sorted(VALID_SURFACE_FILTERS))})",
                        "impact_est": "N/A",
                    })
                    continue
                surface_filter = sf_val

            raw_post_days = ch.get("post_window_days", 14)
            if raw_post_days is None:
                post_window_days = 14.0
            elif isinstance(raw_post_days, bool) or not isinstance(raw_post_days, (int, float)) or not math.isfinite(raw_post_days) or raw_post_days <= 0 or raw_post_days > 45:
                evals.append({
                    "change_id": change_id,
                    "date": str(ts_raw)[:10],
                    "title": title,
                    "pre_n": 0,
                    "post_n": 0,
                    "verdict": "INVALID_ENTRY",
                    "details": f"invalid post_window_days {sanitize_tsv(repr(raw_post_days))[:60]} (expected number in (0, 45])",
                    "impact_est": "N/A",
                })
                continue
            else:
                post_window_days = float(raw_post_days)

            post_end_utc = min(now_utc, ch_utc + timedelta(days=post_window_days))
            pre_s = [
                s for s in all_sessions
                if s["id"] not in exclude
                and (ch_utc - timedelta(days=14)) <= s["dt_utc"] < ch_utc
                and (not ws_filter or ws_filter in s["ws"])
                and (not surface_filter or s.get("surface") == surface_filter)
            ]
            post_s = [
                s for s in all_sessions
                if s["id"] not in exclude
                and ch_utc <= s["dt_utc"] <= post_end_utc
                and (not ws_filter or ws_filter in s["ws"])
                and (not surface_filter or s.get("surface") == surface_filter)
            ]

            pre_w = aggregate_window(pre_s)
            post_w = aggregate_window(post_s)
            # Fallback to recorded baseline_14d_snapshot if pre_s is empty
            snap = ch.get("baseline_14d_snapshot")
            pre_m = pre_w["metrics"] if pre_s else (snap if isinstance(snap, dict) else {})
            post_m = post_w["metrics"] if post_s else {}

            try:
                raw_mp = ch.get("min_post_sessions", 3)
                if isinstance(raw_mp, bool):
                    min_post = 3
                else:
                    min_post = max(0, int(raw_mp))
            except (TypeError, ValueError, OverflowError):
                min_post = 3

            raw_primary = ch.get("primary_metrics")
            primary_metrics = raw_primary if isinstance(raw_primary, list) else []
            raw_guardrails = ch.get("guardrail_metrics")
            guardrail_metrics = raw_guardrails if isinstance(raw_guardrails, list) else []

            if len(post_s) < min_post:
                verdict = f"INSUFFICIENT_DATA ({len(post_s)}/{min_post} post sessions)"
                metric_notes = []
                for pm in primary_metrics:
                    mk = pm.get("metric") if isinstance(pm, dict) else None
                    if not isinstance(mk, str) or not mk:
                        continue
                    bv = pre_m.get(mk)
                    av = post_m.get(mk) if post_s else None
                    metric_notes.append(f"{mk}: {bv} -> {av if av is not None else 'pending'}")
                evals.append({
                    "change_id": change_id,
                    "date": str(ts_raw)[:10],
                    "title": title,
                    "pre_n": len(pre_s),
                    "post_n": len(post_s),
                    "verdict": verdict,
                    "details": "; ".join(metric_notes),
                    "impact_est": "Awaiting post-change sessions",
                })
                continue

            # Score primary metrics & guardrails
            improved, worsened, neutral = 0, 0, 0
            guardrail_trips = []
            metric_notes = []
            est_parts = []

            for pm in primary_metrics:
                mk = pm.get("metric") if isinstance(pm, dict) else None
                if not isinstance(mk, str) or not mk:
                    continue
                direction = pm.get("direction", "down")
                if direction not in ("up", "down"):
                    continue
                try:
                    min_eff = float(pm.get("min_effect", 0.5))
                    if not math.isfinite(min_eff):
                        min_eff = 0.5
                except (TypeError, ValueError, OverflowError):
                    min_eff = 0.5
                bv = pre_m.get(mk)
                av = post_m.get(mk)
                if not isinstance(bv, (int, float)) or isinstance(bv, bool) or not math.isfinite(bv):
                    continue
                if not isinstance(av, (int, float)) or isinstance(av, bool) or not math.isfinite(av):
                    continue
                raw_bv_opt = _raw_cost_rate(pre_w, mk) if pre_s else None
                raw_av_opt = _raw_cost_rate(post_w, mk)
                raw_bv = raw_bv_opt if raw_bv_opt is not None else bv
                raw_av = raw_av_opt if raw_av_opt is not None else av
                raw_delta = raw_av - raw_bv
                good = (raw_delta <= -min_eff) if direction == "down" else (raw_delta >= min_eff)
                bad = (raw_delta >= min_eff) if direction == "down" else (raw_delta <= -min_eff)
                # Special case: if baseline was >0 and post hit 0.0 on a "down" error metric, that's a full elimination
                if direction == "down" and raw_bv > 0 and raw_av == 0:
                    good = True
                    bad = False
                if good:
                    improved += 1
                elif bad:
                    worsened += 1
                else:
                    neutral += 1
                prec = 4 if (mk.endswith("_per_turn") or mk.endswith("_per_priced_turn")) else 2
                delta = raw_delta
                metric_notes.append(f"{mk}: {bv:.{prec}f} -> {av:.{prec}f} ({delta:+.{prec}f})")

                # Concrete weekly impact estimates
                if mk.endswith("_per_100_cmds"):
                    cmd_denom = post_w["sw_cmds"] if mk.startswith("swarm_worker_") else post_w["cmds"]
                    if cmd_denom > 0:
                        delta_cmds = (bv - av) / 100.0 * cmd_denom
                        if abs(delta_cmds) >= 1:
                            est_parts.append(f"{delta_cmds:+.0f} cmds saved")
                elif mk == "cache_bust_fresh_pct" and post_w["fresh"] > 0:
                    saved_tok = (bv - av) / 100.0 * post_w["fresh"]
                    if abs(saved_tok) >= 100_000:
                        est_parts.append(f"{fmt_short(saved_tok)} fresh tok saved")
                elif mk == "swarm_poll_token_pct" and post_w["in"] > 0:
                    saved_tok = (bv - av) / 100.0 * post_w["in"]
                    if abs(saved_tok) >= 500_000:
                        est_parts.append(f"{fmt_short(saved_tok)} poll tok saved")
                elif mk == "cost_per_priced_turn":
                    post_priced = max(0, post_w["turns"] - post_w["unpriced_turns"])
                    if post_priced > 0:
                        saved_usd = (raw_bv - raw_av) * post_priced
                        if abs(saved_usd) >= 1.0:
                            est_parts.append(f"{fmt_usd(saved_usd)} est. saved" if saved_usd > 0 else f"{fmt_usd(-saved_usd)} est. more")

            for gm in guardrail_metrics:
                mk = gm.get("metric") if isinstance(gm, dict) else None
                if not isinstance(mk, str) or not mk:
                    continue
                direction = gm.get("direction", "down")
                if direction not in ("up", "down"):
                    continue
                try:
                    max_reg = float(gm.get("max_regression", 2.0))
                    if not math.isfinite(max_reg):
                        max_reg = 2.0
                except (TypeError, ValueError, OverflowError):
                    max_reg = 2.0
                bv = pre_m.get(mk)
                av = post_m.get(mk)
                if not isinstance(bv, (int, float)) or isinstance(bv, bool) or not math.isfinite(bv):
                    continue
                if not isinstance(av, (int, float)) or isinstance(av, bool) or not math.isfinite(av):
                    continue
                raw_bv_opt = _raw_cost_rate(pre_w, mk) if pre_s else None
                raw_av_opt = _raw_cost_rate(post_w, mk)
                raw_bv = raw_bv_opt if raw_bv_opt is not None else bv
                raw_av = raw_av_opt if raw_av_opt is not None else av
                raw_delta = raw_av - raw_bv
                regressed = (raw_delta >= max_reg) if direction == "down" else (raw_delta <= -max_reg)
                if regressed:
                    prec = 4 if (mk.endswith("_per_turn") or mk.endswith("_per_priced_turn")) else 2
                    delta = raw_delta
                    guardrail_trips.append(f"GUARDRAIL {mk}: {bv:.{prec}f} -> {av:.{prec}f} ({delta:+.{prec}f})")

            if guardrail_trips:
                verdict = "DRAWBACK (guardrail regressed)"
                metric_notes.extend(guardrail_trips)
            elif worsened > improved:
                verdict = "DRAWBACK"
            elif improved > 0 and worsened == 0:
                verdict = "BENEFIT"
            elif improved > 0 and worsened > 0:
                verdict = "MIXED"
            else:
                verdict = "NEUTRAL"

            evals.append({
                "change_id": change_id,
                "date": str(ts_raw)[:10],
                "title": title,
                "pre_n": len(pre_s),
                "post_n": len(post_s),
                "verdict": verdict,
                "details": "; ".join(metric_notes),
                "impact_est": ", ".join(est_parts) if est_parts else "Directional rate shift",
            })
        except Exception as exc:
            evals.append({
                "change_id": change_id,
                "date": str(ts_raw)[:10],
                "title": title,
                "pre_n": 0,
                "post_n": 0,
                "verdict": "INVALID_ENTRY",
                "details": f"skipped due to malformed entry ({type(exc).__name__})",
                "impact_est": "N/A",
            })
    return evals


def main():
    global TZ, LEDGER_PATH, MODEL_PRICING
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=7, help="Lookback days when --since is not set (default: 7)")
    ap.add_argument("--since", default=None, help="Explicit window start ISO date (YYYY-MM-DD) or datetime (YYYY-MM-DDTHH:MM:SS[±HH:MM|Z])")
    ap.add_argument("--until", default=None, help="Explicit window end ISO date (inclusive day) or datetime (exclusive, default: now)")
    ap.add_argument("--pricing", default=None, help="Path to JSON model pricing overrides (USD per 1M input/cache_read/output tokens)")
    ap.add_argument("--snapshot-14d", action="store_true", help="Print JSON 14-day baseline metrics snapshot and exit")
    ap.add_argument("--ledger", default=None, help="Path to spec_changes.jsonl ledger (default: local sidecar ledger)")
    ap.add_argument("--tz", default=None, help="IANA timezone name (default: host local timezone)")
    ap.add_argument("--scope", default=None, choices=VALID_SCOPES, help="Telemetry scope: laptop (default, local only) or global (merge peer snapshots)")
    ap.add_argument("--surface", default=None, choices=VALID_SURFACES, help="Local surface filter: all (default), app, cli, or ide")
    ap.add_argument("--snapshots-dir", default=None, help="Directory holding pseudonymous peer host snapshots")
    ap.add_argument("--host-label", default=None, help="Explicit host label for this machine (overrides AGY_TELEMETRY_HOST and persisted pseudonymous ID)")
    ap.add_argument("--export-snapshot", nargs="?", const=DEFAULT_EXPORT_SENTINEL, default=None, help="Export a pseudonymous local host snapshot JSON (optional .json path or directory)")
    ap.add_argument("--snapshot-tolerance-hours", type=float, default=24.0, help="Max UTC window-boundary skew (hours) when merging peer snapshots (default: 24.0)")
    ap.add_argument("--include-nonlocal", action="store_true", default=False, help="Include sessions tagged REMOTE/CLOUD/SSH or with remote workspace URIs")
    args = ap.parse_args()

    scope = args.scope if args.scope is not None else (os.environ.get("AGY_TELEMETRY_SCOPE", "").strip() or "laptop")
    if scope not in VALID_SCOPES:
        ap.error(f"Invalid scope '{scope}' (expected one of: {', '.join(VALID_SCOPES)})")
    surface = args.surface if args.surface is not None else (os.environ.get("AGY_TELEMETRY_SURFACE", "").strip() or "all")
    if surface not in VALID_SURFACES:
        ap.error(f"Invalid surface '{surface}' (expected one of: {', '.join(VALID_SURFACES)})")
    if scope == "global" and surface != "all":
        ap.error("--scope global requires --surface all.")
    if args.export_snapshot is not None and surface != "all":
        ap.error("--export-snapshot requires --surface all.")
    if args.export_snapshot is not None and args.export_snapshot is not DEFAULT_EXPORT_SENTINEL:
        expanded_export = os.path.expanduser(str(args.export_snapshot))
        if (
            os.path.exists(expanded_export)
            and not os.path.isdir(expanded_export)
            and not expanded_export.lower().endswith(".json")
        ):
            ap.error(
                f"Export target '{expanded_export}' exists and is a file without a .json suffix; "
                "pass a .json file path or a directory."
            )
    if (
        not math.isfinite(args.snapshot_tolerance_hours)
        or args.snapshot_tolerance_hours < 0
        or args.snapshot_tolerance_hours > MAX_SNAPSHOT_TOLERANCE_HOURS
    ):
        ap.error(f"--snapshot-tolerance-hours must be a finite number between 0 and {int(MAX_SNAPSHOT_TOLERANCE_HOURS)}")

    if args.days < 1:
        ap.error("--days must be >= 1")
    if args.snapshot_14d and (args.since or args.until):
        ap.error("--snapshot-14d cannot be combined with --since or --until")
    if args.snapshot_14d and scope == "global":
        ap.error("--snapshot-14d cannot be combined with --scope global")
    if args.snapshot_14d and args.export_snapshot is not None:
        ap.error("--snapshot-14d cannot be combined with --export-snapshot")
    if args.tz:
        try:
            TZ = resolve_tz(args.tz, strict=True)
        except ValueError as exc:
            ap.error(str(exc))
    if args.ledger:
        LEDGER_PATH = resolve_ledger_path(args.ledger)
    if args.pricing or os.environ.get("AGY_TELEMETRY_PRICING"):
        try:
            MODEL_PRICING = load_pricing_table(args.pricing, strict=True)
        except ValueError as exc:
            ap.error(str(exc))
    else:
        MODEL_PRICING = load_pricing_table(strict=False, warn_stderr=True)

    try:
        host_id = default_host_id(args.host_label, require_persistent=(args.export_snapshot is not None))
    except OSError as exc:
        ap.error(
            f"Cannot export snapshot without a persisted host ID ({exc}); "
            "pass --host-label or AGY_TELEMETRY_HOST explicitly."
        )
    snapshots_dir = resolve_snapshots_dir(args.snapshots_dir)
    explicit_data_dir = os.environ.get("AGY_DATA_DIR", "").strip() or None
    try:
        data_dirs = resolve_data_dirs(surface=surface, explicit_data_dir=explicit_data_dir)
    except ValueError as exc:
        ap.error(str(exc))

    if not data_dirs:
        checked = [os.path.join(p, "conversation_summaries.db") for _, p in _candidate_surface_dirs(surface)]
        print(
            f"Note: No Antigravity database found (checked: {', '.join(checked)}; set --surface or AGY_DATA_DIR to override).",
            file=sys.stderr,
        )
    elif explicit_data_dir and not any(os.path.isfile(os.path.join(p, "conversation_summaries.db")) for _, p in data_dirs):
        checked = [os.path.join(p, "conversation_summaries.db") for _, p in data_dirs]
        print(
            f"Note: Antigravity database not found at {', '.join(checked)} (set --surface or AGY_DATA_DIR to override).",
            file=sys.stderr,
        )

    exclude_nonlocal = not args.include_nonlocal
    now = datetime.now(TZ)
    if args.snapshot_14d:
        s14 = build_sessions(
            now - timedelta(days=14), now + timedelta(seconds=1),
            data_dirs=data_dirs, exclude_nonlocal=exclude_nonlocal,
        )
        w14 = aggregate_window(s14)
        print(json.dumps({
            "captured_at": now.astimezone(timezone.utc).isoformat(),
            "host_id": host_id,
            "scope": "laptop",
            "surfaces": [n for n, _ in data_dirs],
            "sessions_14d": w14["roots"],
            "metrics": w14["metrics"],
        }, indent=2))
        return

    if args.until:
        try:
            end_this, until_date_only = parse_cutoff_dt(args.until, TZ, end_of_day_if_date=True)
        except ValueError as exc:
            ap.error(str(exc))
    else:
        end_this = now + timedelta(seconds=1)
        until_date_only = False

    def _fmt_dt(dt):
        return dt.strftime("%Y-%m-%d") if (dt.hour == 0 and dt.minute == 0 and dt.second == 0) else dt.strftime("%Y-%m-%dT%H:%M")

    if args.since:
        try:
            start_this, since_date_only = parse_cutoff_dt(args.since, TZ, end_of_day_if_date=False)
        except ValueError as exc:
            ap.error(str(exc))
        if start_this >= end_this:
            ap.error("--since must be strictly earlier than --until / now")
        span = end_this - start_this
        end_prior = start_this
        start_prior = start_this - span
        disp_end_this = (end_this - timedelta(days=1)) if until_date_only else (now if not args.until else end_this)
        if since_date_only and until_date_only:
            disp_end_prior = end_prior - timedelta(days=1)
        else:
            disp_end_prior = end_prior
        win_this_str = f"{_fmt_dt(start_this)}..{_fmt_dt(disp_end_this)}"
        win_prior_str = f"{_fmt_dt(start_prior)}..{_fmt_dt(disp_end_prior)}"
    else:
        base_end = (end_this - timedelta(days=1)) if until_date_only else (now if not args.until else end_this)
        start_this = (base_end - timedelta(days=args.days)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_prior = start_this
        start_prior = start_this - timedelta(days=args.days)
        win_this_str = f"{start_this.strftime('%Y-%m-%d')}..{base_end.strftime('%Y-%m-%d')}"
        win_prior_str = f"{start_prior.strftime('%Y-%m-%d')}..{(end_prior - timedelta(days=1)).strftime('%Y-%m-%d')}"

    this_stats = {}
    prior_stats = {}
    this_s = build_sessions(
        start_this, end_this, data_dirs=data_dirs, exclude_nonlocal=exclude_nonlocal, stats_out=this_stats,
    )
    prior_s = build_sessions(
        start_prior, end_prior, data_dirs=data_dirs, exclude_nonlocal=exclude_nonlocal, stats_out=prior_stats,
    )
    local_tw = aggregate_window(this_s)
    local_pw = aggregate_window(prior_s)
    discovered_surfaces = sorted({n for n, _ in data_dirs})
    excluded_nonlocal = len(
        this_stats.get("excluded_nonlocal_ids", set()) | prior_stats.get("excluded_nonlocal_ids", set())
    )

    if args.export_snapshot is not None:
        snap = build_host_snapshot(
            host_id, discovered_surfaces, local_tw, local_pw,
            start_this, end_this, start_prior, end_prior,
            generated_at=now.astimezone(timezone.utc),
            surface_filter=surface,
        )
        written_path = write_host_snapshot(snap, args.export_snapshot, snapshots_dir)
        print(f"Exported pseudonymous host snapshot to {written_path}", file=sys.stderr)

    merged_peers = []
    peer_rows = []
    if scope == "global":
        if not os.path.isdir(snapshots_dir):
            print(
                f"Note: Snapshots directory not found at {snapshots_dir}; showing local host only.",
                file=sys.stderr,
            )
        merged_peers, peer_rows = load_peer_snapshots(
            snapshots_dir, host_id, start_this, end_this, start_prior, end_prior,
            tolerance_hours=args.snapshot_tolerance_hours,
            now_utc=now.astimezone(timezone.utc),
        )
        tw = merge_windows(local_tw, [p["this_week"] for p in merged_peers])
        pw = merge_windows(local_pw, [p["prior_week"] for p in merged_peers])
    else:
        tw, pw = local_tw, local_pw

    skipped_count = sum(
        1 for pr in peer_rows
        if pr["status"].startswith("skipped:") and pr["status"] != "skipped:local_host"
    )

    print(f"WINDOW\tthis_week={win_this_str}\tprior_week={win_prior_str}")
    print(
        f"SCOPE\tmode={scope}\thost={host_id}\tsurfaces={','.join(discovered_surfaces) or 'none'}"
        f"\tpeer_hosts={len(merged_peers)}\tskipped_peers={skipped_count}\texcluded_nonlocal={excluded_nonlocal}"
    )
    print("\n=== SUMMARY_METRICS ===")
    print("metric\tthis_week\tprior_week\tdelta")
    def row(name, a, b, fmt="int"):
        if fmt == "int":
            print(f"{name}\t{a:,}\t{b:,}\t{a-b:+,}")
        elif fmt == "usd":
            print(f"{name}\t{fmt_usd(a)}\t{fmt_usd(b)}\t{fmt_usd(a - b, signed=True)}")
        elif fmt == "pct":
            if a is None or b is None:
                sa = f"{a:.1f}%" if a is not None else "N/A"
                sb = f"{b:.1f}%" if b is not None else "N/A"
                print(f"{name}\t{sa}\t{sb}\t—")
            else:
                print(f"{name}\t{a:.1f}%\t{b:.1f}%\t{a-b:+.1f}pp")
        elif fmt == "rate":
            if a is None or b is None:
                sa = f"{a:.2f}" if a is not None else "N/A"
                sb = f"{b:.2f}" if b is not None else "N/A"
                print(f"{name}\t{sa}\t{sb}\t—")
            else:
                print(f"{name}\t{a:.2f}\t{b:.2f}\t{a-b:+.2f}")
        elif fmt == "usd4":
            if a is None or b is None:
                sa = f"${a:.4f}" if a is not None else "N/A"
                sb = f"${b:.4f}" if b is not None else "N/A"
                print(f"{name}\t{sa}\t{sb}\t—")
            else:
                diff = a - b
                sign = "+" if diff >= 0 else "-"
                print(f"{name}\t${a:.4f}\t${b:.4f}\t{sign}${abs(diff):.4f}")
        elif fmt == "score":
            sa = f"{a} ({letter_grade(a)})" if a is not None else "N/A"
            sb = f"{b} ({letter_grade(b)})" if b is not None else "N/A"
            sd = f"{a-b:+d}" if (a is not None and b is not None) else "—"
            print(f"{name}\t{sa}\t{sb}\t{sd}")

    tm, pm = tw["metrics"], pw["metrics"]
    row("top_level_sessions", tw["roots"], pw["roots"])
    row("subagent_swarm_children", tw["children"], pw["children"])
    row("tokens_in_total", tw["in"], pw["in"])
    row("tokens_in_fresh", tw["fresh"], pw["fresh"])
    row("tokens_out_total", tw["out"], pw["out"])
    row("est_cost_usd", tw["cost_usd"], pw["cost_usd"], "usd")
    row("unpriced_turns", tw["unpriced_turns"], pw["unpriced_turns"])
    row("cost_per_priced_turn", tm["cost_per_priced_turn"], pm["cost_per_priced_turn"], "usd4")
    row("cache_hit_rate", tm["cache_hit_rate"], pm["cache_hit_rate"], "pct")
    row("turns_over_200k_ctx", tm["turns_over_200k_ctx"], pm["turns_over_200k_ctx"], "pct")
    row("turns_over_400k_ctx", tm["turns_over_400k_ctx"], pm["turns_over_400k_ctx"], "pct")
    row("cache_bust_fresh_pct", tm["cache_bust_fresh_pct"], pm["cache_bust_fresh_pct"], "pct")
    row("ast_graph_adoption_coding", tm["ast_graph_adoption_coding"], pm["ast_graph_adoption_coding"], "pct")
    row("ast_graph_avg_score", tm["ast_graph_avg_score"], pm["ast_graph_avg_score"], "pct")
    row("subagent_ast_propagation", tm["subagent_ast_propagation"] or 0.0, pm["subagent_ast_propagation"] or 0.0, "pct")
    row("ast_tests_per_10_code_sessions", tm["ast_tests_per_10_code_sessions"], pm["ast_tests_per_10_code_sessions"], "rate")
    row("swarm_poll_token_pct", tm["swarm_poll_token_pct"], pm["swarm_poll_token_pct"], "pct")
    row("scoped_read_rate", tm["scoped_read_rate"], pm["scoped_read_rate"], "pct")
    row("file_reread_rate", tm["file_reread_rate"], pm["file_reread_rate"], "pct")
    row("micro_loops_per_10_sessions", tm["micro_loops_per_10_sessions"], pm["micro_loops_per_10_sessions"], "rate")
    row("flash_quarantine_turns", tw["flash_turns"], pw["flash_turns"])
    row("lightweight_turn_pct", tm["lightweight_turn_pct"], pm["lightweight_turn_pct"], "pct")
    row("helium_turn_pct", tm["helium_turn_pct"], pm["helium_turn_pct"], "pct")
    row("truncated_cmd_per_100_cmds", tm["truncated_cmd_per_100_cmds"], pm["truncated_cmd_per_100_cmds"], "rate")
    row("truncated_board_reads", tw["truncated_board"], pw["truncated_board"])
    row("edit_error_rate", tm["edit_error_rate"], pm["edit_error_rate"], "pct")
    row("cmd_error_rate", tm["cmd_error_rate"], pm["cmd_error_rate"], "pct")
    row("ast_sync_hook_kills", tw["hook_kills"], pw["hook_kills"])
    row("rg_not_found_errors", tw["rg_not_found"], pw["rg_not_found"])
    row("cargo_path_errors", tw["cargo_path_errs"], pw["cargo_path_errs"])
    row("zsh_glob_errors", tw["zsh_glob_errs"], pw["zsh_glob_errs"])
    row("cross_family_reviewed_roots", tw["cross_family_roots"], pw["cross_family_roots"])
    row("root_turns_over_200k", tm["root_turns_over_200k"], pm["root_turns_over_200k"], "pct")
    row("root_turns_over_400k", tm["root_turns_over_400k"], pm["root_turns_over_400k"], "pct")
    row("root_auto_compacts_per_10_roots", tm["root_auto_compacts_per_10_roots"], pm["root_auto_compacts_per_10_roots"], "rate")
    row("root_manual_compacts_per_10_roots", tm["root_manual_compacts_per_10_roots"], pm["root_manual_compacts_per_10_roots"], "rate")

    print("\n=== SWARM_WORKER_METRICS ===")
    print("metric\tthis_week\tprior_week\tdelta")
    row("swarm_workers", tw["sw_count"], pw["sw_count"])
    row("swarm_worker_est_cost_usd", tw["sw_cost_usd"], pw["sw_cost_usd"], "usd")
    row("swarm_worker_cost_per_turn", tm["swarm_worker_cost_per_turn"], pm["swarm_worker_cost_per_turn"], "usd4")
    row("swarm_worker_turns_over_200k", tm["swarm_worker_turns_over_200k"], pm["swarm_worker_turns_over_200k"], "pct")
    row("swarm_worker_turns_over_400k", tm["swarm_worker_turns_over_400k"], pm["swarm_worker_turns_over_400k"], "pct")
    row("swarm_worker_over_80_turns_pct", tm["swarm_worker_over_80_turns_pct"], pm["swarm_worker_over_80_turns_pct"], "pct")
    row("swarm_worker_auto_compacts_per_10_workers", tm["swarm_worker_auto_compacts_per_10_workers"], pm["swarm_worker_auto_compacts_per_10_workers"], "rate")
    row("swarm_worker_truncated_per_100_cmds", tm["swarm_worker_truncated_per_100_cmds"], pm["swarm_worker_truncated_per_100_cmds"], "rate")
    row("swarm_worker_rtk_or_pipe_pct", tm["swarm_worker_rtk_or_pipe_pct"], pm["swarm_worker_rtk_or_pipe_pct"], "pct")
    row("swarm_worker_legacy_per_100_cmds", tm["swarm_worker_legacy_per_100_cmds"], pm["swarm_worker_legacy_per_100_cmds"], "rate")
    row("swarm_worker_reread_rate", tm["swarm_worker_reread_rate"], pm["swarm_worker_reread_rate"], "pct")
    row("swarm_monitor_frontier_pct", tm["swarm_monitor_frontier_pct"], pm["swarm_monitor_frontier_pct"], "pct")
    row("swarm_monitor_cost_usd", tw["sw_mon_cost_usd"], pw["sw_mon_cost_usd"], "usd")

    print("\n=== DELEGATION_METRICS ===")
    print("metric\tthis_week\tprior_week\tdelta")
    row("builder_subagents", tw["del_builder_count"], pw["del_builder_count"])
    row("scout_subagents", tw["del_scout_count"], pw["del_scout_count"])
    row("delegated_per_10_code_roots", tm["delegated_per_10_code_roots"], pm["delegated_per_10_code_roots"], "rate")
    row("root_code_edit_share_pct", tm["root_code_edit_share_pct"], pm["root_code_edit_share_pct"], "pct")
    row("delegated_est_cost_usd", tw["del_cost_usd"], pw["del_cost_usd"], "usd")
    row("delegated_cost_per_priced_turn", tm["delegated_cost_per_priced_turn"], pm["delegated_cost_per_priced_turn"], "usd4")
    row("delegated_lightweight_pct", tm["delegated_lightweight_pct"], pm["delegated_lightweight_pct"], "pct")
    row("delegated_helium_pct", tm["delegated_helium_pct"], pm["delegated_helium_pct"], "pct")
    row("delegated_turns_over_200k", tm["delegated_turns_over_200k"], pm["delegated_turns_over_200k"], "pct")
    row("delegated_edit_error_rate", tm["delegated_edit_error_rate"], pm["delegated_edit_error_rate"], "pct")
    row("quota_notices", tw["quota_notices"], pw["quota_notices"])
    row("root_edit_latch_denies", tw["root_edit_latch_denies"], pw["root_edit_latch_denies"])
    row("work_order_denies", tw["work_order_denies"], pw["work_order_denies"])

    print("\n=== GRADING_REPORT ===")
    print("dimension\tthis_week\tprior_week\tdelta")
    for k, label in [
        ("overall", "OVERALL_GPA"),
        ("ast", "AST-Graph Adoption & Discipline"),
        ("prop", "Subagent AST Propagation"),
        ("ctx", "Context & Cache Hygiene"),
        ("reads", "File Read & Monolith Discipline"),
        ("hygiene", "Swarm & Log Quarantine Hygiene"),
        ("swarm", "Swarm Worker Discipline"),
        ("exec", "Execution Cleanliness"),
    ]:
        row(label, tw["grades"][k], pw["grades"][k], "score")

    print("\n=== FIX_LINEAGE_EVALUATION ===")
    print("change_id\tdate\ttitle\tpre_n\tpost_n\tverdict\timpact_est\tmetrics_before_vs_after")
    evals = evaluate_change_lineage(now, data_dirs=data_dirs, exclude_nonlocal=exclude_nonlocal)
    if not evals:
        print("(no active changes in spec_changes.jsonl)")
    else:
        for ev in evals:
            print(f"{ev['change_id']}\t{ev['date']}\t{ev['title']}\t{ev['pre_n']}\t{ev['post_n']}\t{ev['verdict']}\t{ev['impact_est']}\t{ev['details']}")

    print("\n=== BY_SURFACE_THIS_WEEK ===")
    print("surface\tsessions\tchildren\tturns\ttokens_in\ttokens_out\test_cost_usd")
    for surf, bs in sorted(tw["by_surface"].items(), key=lambda kv: (-kv[1]["cost_usd"], -kv[1]["in"], kv[0])):
        print(
            f"{sanitize_tsv(surf)}\t{bs['sessions']}\t{bs['children']}\t{bs['turns']:,}\t"
            f"{bs['in']:,}\t{bs['out']:,}\t{fmt_usd(bs['cost_usd'])}"
        )

    if scope == "global":
        print("\n=== BY_HOST_THIS_WEEK ===")
        print("host\tstatus\tsurfaces\tsessions\tturns\test_cost_usd\tcost_per_priced_turn\thelium_turn_pct\tsnapshot_at")
        local_tm = local_tw["metrics"]
        local_row = {
            "host": host_id,
            "status": "local",
            "surfaces": ",".join(discovered_surfaces) or "none",
            "sessions": local_tw["roots"],
            "turns": local_tw["turns"],
            "cost_usd": local_tw["cost_usd"],
            "cost_per_priced_turn": local_tm["cost_per_priced_turn"],
            "helium_turn_pct": local_tm["helium_turn_pct"],
            "snapshot_at": now.astimezone(timezone.utc).isoformat(),
        }
        for hr in [local_row] + peer_rows:
            cpt_s = f"${hr['cost_per_priced_turn']:.4f}" if hr["cost_per_priced_turn"] is not None else "N/A"
            hel_s = f"{hr['helium_turn_pct']:.1f}%" if hr["helium_turn_pct"] is not None else "N/A"
            print(
                f"{sanitize_tsv(hr['host'])}\t{hr['status']}\t{hr['surfaces']}\t"
                f"{hr['sessions']}\t{hr['turns']:,}\t{fmt_usd(hr['cost_usd'])}\t"
                f"{cpt_s}\t{hel_s}\t{hr['snapshot_at']}"
            )

    print("\n=== BY_WORKSPACE_THIS_WEEK ===")
    print("workspace\tsessions\tast_used\tavg_ast\ttokens_in\ttokens_out\treread_pct\tcmd_err_pct\tfresh_in\tcache_in\test_cost_usd")
    ws_sorted = sorted(tw["by_ws"].items(), key=lambda kv: (-sum(x["cost_usd"] for x in kv[1]), -sum(x["in"] for x in kv[1])))
    for ws, items in ws_sorted:
        used = [x for x in items if x["ast_total"] > 0]
        avg_a = f"{sum(x['ast_score'] for x in used)/len(used):.0f}" if used else "—"
        rds = sum(x["read_scoped"] + x["read_unscoped"] for x in items)
        rr = (100 * sum(x["rereads"] for x in items) / rds) if rds else 0
        cmds_w = sum(x["cmds"] for x in items)
        ce = (100 * sum(x["cmd_fails"] for x in items) / cmds_w) if cmds_w else 0
        ws_in = sum(x["in"] for x in items)
        ws_out = sum(x["out"] for x in items)
        ws_fresh = sum(x["fresh"] for x in items)
        ws_cache = sum(x["cache"] for x in items)
        ws_cost = sum(x["cost_usd"] for x in items)
        print(f"{ws}\t{len(items)}\t{len(used)}/{len(items)}\t{avg_a}\t{ws_in:,}\t{ws_out:,}\t{rr:.1f}%\t{ce:.1f}%\t{ws_fresh:,}\t{ws_cache:,}\t{fmt_usd(ws_cost)}")

    print("\n=== BY_MODEL_THIS_WEEK ===")
    print("model\tsessions\tturns\tfresh_in\tcache_in\ttokens_in\ttokens_out\test_cost_usd\trate_card")
    for mdl, mu in sorted(tw["by_model"].items(), key=lambda kv: (-kv[1]["cost_usd"], -kv[1]["in"])):
        print(
            f"{mdl}\t{mu['sessions']}\t{mu['turns']:,}\t{mu['fresh']:,}\t{mu['cache']:,}\t"
            f"{mu['in']:,}\t{mu['out']:,}\t{fmt_usd(mu['cost_usd'])}\t{format_rate_note(mdl)}"
        )

    print("\n=== BY_WORKSPACE_MODEL_THIS_WEEK ===")
    print("workspace\tmodel\tsessions\tturns\tfresh_in\tcache_in\ttokens_in\ttokens_out\test_cost_usd")
    for ws, _ in ws_sorted:
        models_map = tw["by_ws_model"].get(ws, {})
        for mdl, mu in sorted(models_map.items(), key=lambda kv: (-kv[1]["cost_usd"], -kv[1]["in"])):
            print(
                f"{ws}\t{mdl}\t{mu['sessions']}\t{mu['turns']:,}\t{mu['fresh']:,}\t{mu['cache']:,}\t"
                f"{mu['in']:,}\t{mu['out']:,}\t{fmt_usd(mu['cost_usd'])}"
            )

    print("\n=== TOP_5_SESSIONS_THIS_WEEK ===")
    print("date\tid\tworkspace\ttokens_in\ttokens_out\test_cost_usd\tast_calls\tgrep_sed\tast_score\ttitle")
    for s in sorted(this_s, key=lambda x: (-x["cost_usd"], -x["in"]))[:5]:
        sc = str(s["ast_score"]) if s["ast_score"] is not None else ("Missed" if s["is_code"] else "N/A")
        print(f"{s['date']}\t{s['id'][:8]}\t{s['ws']}\t{s['in']:,}\t{s['out']:,}\t{fmt_usd(s['cost_usd'])}\t{s['ast_total']}\t{s['code_legacy']}\t{sc}\t{sanitize_tsv(s['title'])[:50]}")

    print("\n=== TOP_5_REREAD_FILES_THIS_WEEK ===")
    for fn, cnt in tw["hot_files"].most_common(5):
        print(f"{fn}\t{cnt}")


if __name__ == "__main__":
    main()
