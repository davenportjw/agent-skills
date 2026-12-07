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
import json
import math
import os
import re
import sqlite3
import statistics
import sys
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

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
CODE_EXT_RE = re.compile(r"\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|ex|exs|php|c|cpp|cc|h|hpp|swift|zig|sql|tf|hcl|proto|graphql|dart|vue|svelte|templ)\b")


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


def analyze_tx(tx_path):
    r = {
        "in": 0, "fresh": 0, "cache": 0, "out": 0, "turns": 0,
        "turns_gt200k": 0, "cache_busts": 0, "cache_bust_fresh": 0,
        "swarm_poll_turns": 0, "swarm_poll_in": 0,
        "flash_turns": 0, "models": Counter(),
        "ast_cli": 0, "ast_mcp": 0, "ast_nav": 0, "ast_tests": 0, "ast_subcmds": Counter(),
        "ast_errs": 0, "hook_kills": 0,
        "code_legacy": 0, "read_scoped": 0, "read_unscoped": 0,
        "code_reads": 0, "code_edits": 0, "rereads": 0,
        "micro_loops": [], "file_reads": Counter(),
        "edits": 0, "edit_fails": 0, "cmds": 0, "cmd_fails": 0,
        "rg_not_found": 0, "cargo_path_errs": 0, "zsh_glob_errs": 0,
        "truncated_cmd": 0, "truncated_board": 0,
    }
    if not os.path.exists(tx_path):
        return r
    with open(tx_path, encoding="utf-8", errors="replace") as f:
        lines = []
        for l in f:
            if not l.strip():
                continue
            try:
                lines.append(json.loads(l))
            except Exception:
                continue

    prev_ctx = 0
    file_ranges = defaultdict(list)

    for i, d in enumerate(lines):
        if "input_tokens" in d or "output_tokens" in d:
            fi = int(d.get("input_tokens") or 0)
            ci = int(d.get("cache_read_tokens") or 0)
            ot = int(d.get("output_tokens") or 0)
            ctx = fi + ci
            r["in"] += ctx
            r["fresh"] += fi
            r["cache"] += ci
            r["out"] += ot
            r["turns"] += 1
            if ctx >= 200_000:
                r["turns_gt200k"] += 1
            mdl = d.get("model") or "unknown"
            r["models"][mdl] += 1
            if "flash" in mdl.lower():
                r["flash_turns"] += 1
            if prev_ctx >= 40_000 and fi >= 35_000 and ci < 0.3 * prev_ctx:
                r["cache_busts"] += 1
                r["cache_bust_fresh"] += fi
            prev_ctx = ctx

            tcs = d.get("tool_calls") or []
            if isinstance(tcs, list) and tcs and all(tc.get("name") in ("read_board", "swarm_wait") for tc in tcs):
                r["swarm_poll_turns"] += 1
                r["swarm_poll_in"] += ctx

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
                    bn = os.path.basename(fp)
                    r["file_reads"][bn] += 1
                    if r["file_reads"][bn] > 1:
                        r["rereads"] += 1
                    if args.get("StartLine") is not None and args.get("EndLine") is not None:
                        try:
                            file_ranges[bn].append((int(args["StartLine"]), int(args["EndLine"])))
                        except Exception:
                            pass
                if "StartLine" in args or "EndLine" in args:
                    r["read_scoped"] += 1
                else:
                    r["read_unscoped"] += 1
            elif name in ("edit_file", "replace_file_content", "multi_replace_file_content", "write_file", "write_to_file"):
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


def aggregate_window(sessions):
    w = {
        "roots": len(sessions), "code_roots": 0, "ast_roots": 0, "children": 0,
        "in": 0, "fresh": 0, "cache": 0, "out": 0, "turns": 0, "turns_gt200k": 0,
        "cache_busts": 0, "cache_bust_fresh": 0, "swarm_poll_turns": 0, "swarm_poll_in": 0,
        "flash_turns": 0, "ast_cli": 0, "ast_mcp": 0, "ast_nav": 0, "ast_tests": 0, "ast_errs": 0,
        "hook_kills": 0, "rg_not_found": 0, "cargo_path_errs": 0, "zsh_glob_errs": 0,
        "code_legacy": 0, "read_scoped": 0, "read_unscoped": 0, "rereads": 0, "micro_loops": 0,
        "edits": 0, "edit_fails": 0, "cmds": 0, "cmd_fails": 0,
        "truncated_cmd": 0, "truncated_board": 0,
        "kids_code": 0, "kids_ast": 0, "cross_family_roots": 0,
        "ast_scores": [], "hot_files": Counter(), "by_ws": defaultdict(list),
    }
    for s in sessions:
        w["by_ws"][s["ws"]].append(s)
        w["children"] += s["children"]
        if s["is_code"]:
            w["code_roots"] += 1
        if s["ast_total"] > 0:
            w["ast_roots"] += 1
            w["ast_scores"].append(s["ast_score"])
        if s["cross_family"]:
            w["cross_family_roots"] += 1
        for k in ("in", "fresh", "cache", "out", "turns", "turns_gt200k",
                  "cache_busts", "cache_bust_fresh", "swarm_poll_turns", "swarm_poll_in",
                  "flash_turns", "ast_cli", "ast_mcp", "ast_nav", "ast_tests", "ast_errs",
                  "hook_kills", "rg_not_found", "cargo_path_errs", "zsh_glob_errs",
                  "code_legacy", "read_scoped", "read_unscoped", "rereads", "micro_loops",
                  "edits", "edit_fails", "cmds", "cmd_fails",
                  "truncated_cmd", "truncated_board", "kids_code", "kids_ast"):
            w[k] += s[k]
        w["hot_files"].update(s["file_reads"])

    reads = w["read_scoped"] + w["read_unscoped"]
    cmds = max(1, w["cmds"])
    turns = max(1, w["turns"])
    roots = max(1, w["roots"])
    code_roots = max(1, w["code_roots"])

    ast_adopt = (100.0 * w["ast_roots"] / w["code_roots"]) if w["code_roots"] else 100.0
    ast_avg_sc = (sum(w["ast_scores"]) / len(w["ast_scores"])) if w["ast_scores"] else 0.0
    g_ast = round(0.45 * ast_adopt + 0.55 * ast_avg_sc) if w["code_roots"] else None
    g_prop = round(100.0 * w["kids_ast"] / w["kids_code"]) if w["kids_code"] else None

    cache_pct = (100.0 * w["cache"] / w["in"]) if w["in"] else 0.0
    gt200_pct = (100.0 * w["turns_gt200k"] / w["turns"]) if w["turns"] else 0.0
    bust_fresh_pct = (100.0 * w["cache_bust_fresh"] / w["fresh"]) if w["fresh"] else 0.0
    g_ctx = round(max(0, min(100, 0.4 * cache_pct + 0.35 * max(0, 100 - gt200_pct * 2.0) + 0.25 * max(0, 100 - bust_fresh_pct)))) if w["turns"] else None

    scoped_pct = (100.0 * w["read_scoped"] / reads) if reads else 100.0
    reread_pct = (100.0 * w["rereads"] / reads) if reads else 0.0
    g_reads = round(max(0, min(100, 0.55 * scoped_pct + 0.45 * max(0, 100 - reread_pct * 1.4)))) if reads else None

    poll_pct = (100.0 * w["swarm_poll_in"] / w["in"]) if w["in"] else 0.0
    trunc_pen = min(40, (w["truncated_cmd"] + w["truncated_board"]) * 1.5)
    g_hygiene = round(max(0, min(100, 100 - poll_pct * 3.5 - trunc_pen))) if w["turns"] else None

    edit_err_pct = (100.0 * w["edit_fails"] / w["edits"]) if w["edits"] else 0.0
    cmd_err_pct = (100.0 * w["cmd_fails"] / w["cmds"]) if w["cmds"] else 0.0
    hook_pen = min(20.0, (100.0 * w["hook_kills"] / cmds) * 8.0)
    g_exec = round(max(0, min(100, 100 - edit_err_pct * 8.0 - cmd_err_pct * 2.5 - hook_pen))) if (w["edits"] or w["cmds"]) else None

    dims = [x for x in (g_ast, g_prop, g_ctx, g_reads, g_hygiene, g_exec) if x is not None]
    gpa = round(sum(dims) / len(dims)) if dims else None

    # Rate-normalized metrics dictionary (used for both weekly summary AND fix-quality attribution)
    w["metrics"] = {
        "ast_graph_adoption_coding": round(ast_adopt, 2),
        "ast_graph_avg_score": round(ast_avg_sc, 2),
        "subagent_ast_propagation": round(100.0 * w["kids_ast"] / w["kids_code"], 2) if w["kids_code"] else None,
        "cache_hit_rate": round(cache_pct, 2),
        "turns_over_200k_ctx": round(gt200_pct, 2),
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
    }
    w["grades"] = {
        "ast": g_ast, "prop": g_prop, "ctx": g_ctx,
        "reads": g_reads, "hygiene": g_hygiene, "exec": g_exec, "overall": gpa,
    }
    return w


def build_sessions(start_dt, end_dt, exclude_ids=None):
    exclude_ids = set(exclude_ids or [])
    if not os.path.isfile(DB_PATH):
        return []
    try:
        conn = sqlite3.connect(f"file:{quote(DB_PATH)}?mode=ro", uri=True)
    except sqlite3.Error:
        return []
    meta = {}
    try:
        for row in conn.execute(
            "SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id FROM conversation_summaries"
        ):
            meta[row[0]] = {"id": row[0], "title": row[1], "preview": row[2], "lmt": row[3], "ws_raw": row[4], "parent": row[5]}
    except sqlite3.Error:
        return []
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

    results = []
    for cid, m in meta.items():
        if m["parent"] or cid in exclude_ids:
            continue
        dt = parse_ts(m["lmt"])
        if not dt or dt.year < 2000:
            continue
        dt_local = dt.astimezone(TZ)
        if not (start_dt <= dt_local < end_dt):
            continue
        tx_path = os.path.join(BRAIN_DIR, cid, ".system_generated", "logs", "transcript.jsonl")
        if not os.path.exists(tx_path):
            continue

        direct = analyze_tx(tx_path)
        kid_ids = [k for k in kids_by_root[cid] if os.path.exists(os.path.join(BRAIN_DIR, k, ".system_generated", "logs", "transcript.jsonl"))]
        kid_stats = [analyze_tx(os.path.join(BRAIN_DIR, k, ".system_generated", "logs", "transcript.jsonl")) for k in kid_ids]

        agg = {
            "id": cid, "title": re.sub(r"\s+", " ", (m["title"] or m["preview"] or "(untitled)")).strip(),
            "dt_utc": dt.astimezone(timezone.utc),
            "date": dt_local.strftime("%Y-%m-%d"),
            "ws": ", ".join(dict.fromkeys(os.path.basename(u.rstrip("/")) for u in re.findall(r"file://([^,\"\]]+)", m["ws_raw"] or ""))) or "-",
            "children": len(kid_ids), "kids_code": 0, "kids_ast": 0,
            "in": 0, "fresh": 0, "cache": 0, "out": 0, "turns": 0, "turns_gt200k": 0,
            "cache_busts": 0, "cache_bust_fresh": 0, "swarm_poll_turns": 0, "swarm_poll_in": 0,
            "flash_turns": 0, "ast_cli": 0, "ast_mcp": 0, "ast_nav": 0, "ast_tests": 0, "ast_errs": 0,
            "hook_kills": 0, "rg_not_found": 0, "cargo_path_errs": 0, "zsh_glob_errs": 0,
            "code_legacy": 0, "read_scoped": 0, "read_unscoped": 0, "code_reads": 0, "code_edits": 0,
            "rereads": 0, "micro_loops": 0, "edits": 0, "edit_fails": 0,
            "cmds": 0, "cmd_fails": 0, "truncated_cmd": 0, "truncated_board": 0,
            "ast_subcmds": Counter(), "models": Counter(), "file_reads": Counter(),
        }
        for idx_p, p in enumerate([direct] + kid_stats):
            for k in ("in", "fresh", "cache", "out", "turns", "turns_gt200k",
                      "cache_busts", "cache_bust_fresh", "swarm_poll_turns", "swarm_poll_in",
                      "flash_turns", "ast_cli", "ast_mcp", "ast_nav", "ast_tests", "ast_errs",
                      "hook_kills", "rg_not_found", "cargo_path_errs", "zsh_glob_errs",
                      "code_legacy", "read_scoped", "read_unscoped", "code_reads", "code_edits",
                      "rereads", "edits", "edit_fails", "cmds", "cmd_fails",
                      "truncated_cmd", "truncated_board"):
                agg[k] += p[k]
            agg["micro_loops"] += len(p["micro_loops"])
            agg["ast_subcmds"].update(p["ast_subcmds"])
            agg["models"].update(p["models"])
            agg["file_reads"].update(p["file_reads"])
            if idx_p > 0:
                k_ast = p["ast_cli"] + p["ast_mcp"]
                k_code = p["code_reads"] + p["code_edits"] + p["code_legacy"] + k_ast
                if k_code >= 3:
                    agg["kids_code"] += 1
                    if k_ast > 0:
                        agg["kids_ast"] += 1

        if agg["in"] == 0 and agg["out"] == 0:
            continue

        agg["ast_total"] = agg["ast_cli"] + agg["ast_mcp"]
        agg["is_code"] = (agg["ast_total"] > 0) or (agg["code_edits"] > 0) or (agg["code_reads"] >= 2) or (agg["code_legacy"] >= 2)
        fams = {("claude" if "claude" in m else "gemini") for m in agg["models"] if "claude" in m or "gemini" in m}
        agg["cross_family"] = ("claude" in fams and "gemini" in fams)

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
        results.append(agg)
    return results


def evaluate_change_lineage(now_local):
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

    # Pull all sessions in the last 60 days once
    all_sessions = build_sessions(now_local - timedelta(days=60), now_local + timedelta(seconds=1))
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
        title = re.sub(r"[\t\r\n]+", " ", str(ch.get("title") or "(untitled)")).strip() or "(untitled)"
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

            pre_s = [
                s for s in all_sessions
                if s["id"] not in exclude
                and (ch_utc - timedelta(days=14)) <= s["dt_utc"] < ch_utc
                and (not ws_filter or ws_filter in s["ws"])
            ]
            post_s = [
                s for s in all_sessions
                if s["id"] not in exclude
                and ch_utc <= s["dt_utc"] <= now_utc
                and (not ws_filter or ws_filter in s["ws"])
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
                delta = av - bv
                good = (delta <= -min_eff) if direction == "down" else (delta >= min_eff)
                bad = (delta >= min_eff) if direction == "down" else (delta <= -min_eff)
                # Special case: if baseline was >0 and post hit 0.0 on a "down" error metric, that's a full elimination
                if direction == "down" and bv > 0 and av == 0:
                    good = True
                    bad = False
                if good:
                    improved += 1
                elif bad:
                    worsened += 1
                else:
                    neutral += 1
                metric_notes.append(f"{mk}: {bv:.2f} -> {av:.2f} ({delta:+.2f})")

                # Concrete weekly impact estimates
                if mk.endswith("_per_100_cmds") and post_w["cmds"] > 0:
                    delta_cmds = (bv - av) / 100.0 * post_w["cmds"]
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
                delta = av - bv
                regressed = (delta >= max_reg) if direction == "down" else (delta <= -max_reg)
                if regressed:
                    guardrail_trips.append(f"GUARDRAIL {mk}: {bv:.2f} -> {av:.2f} ({delta:+.2f})")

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
    global TZ, LEDGER_PATH
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=7)
    ap.add_argument("--snapshot-14d", action="store_true", help="Print JSON 14-day baseline metrics snapshot and exit")
    ap.add_argument("--ledger", default=None, help="Path to spec_changes.jsonl ledger (default: local sidecar ledger)")
    ap.add_argument("--tz", default=None, help="IANA timezone name (default: host local timezone)")
    args = ap.parse_args()

    if args.days < 1:
        ap.error("--days must be >= 1")
    if args.tz:
        try:
            TZ = resolve_tz(args.tz, strict=True)
        except ValueError as exc:
            ap.error(str(exc))
    if args.ledger:
        LEDGER_PATH = resolve_ledger_path(args.ledger)

    if not os.path.isfile(DB_PATH):
        print(
            f"Note: Antigravity database not found at {DB_PATH} (set AGY_DATA_DIR to ~/.gemini/antigravity or ~/.gemini/antigravity-cli).",
            file=sys.stderr,
        )

    now = datetime.now(TZ)
    if args.snapshot_14d:
        s14 = build_sessions(now - timedelta(days=14), now + timedelta(seconds=1))
        w14 = aggregate_window(s14)
        print(json.dumps({"captured_at": now.astimezone(timezone.utc).isoformat(), "sessions_14d": w14["roots"], "metrics": w14["metrics"]}, indent=2))
        return

    end_this = now + timedelta(seconds=1)
    start_this = (now - timedelta(days=args.days)).replace(hour=0, minute=0, second=0, microsecond=0)
    end_prior = start_this
    start_prior = start_this - timedelta(days=args.days)

    this_s = build_sessions(start_this, end_this)
    prior_s = build_sessions(start_prior, end_prior)
    tw = aggregate_window(this_s)
    pw = aggregate_window(prior_s)

    print(f"WINDOW\tthis_week={start_this.strftime('%Y-%m-%d')}..{now.strftime('%Y-%m-%d')}\tprior_week={start_prior.strftime('%Y-%m-%d')}..{(end_prior - timedelta(days=1)).strftime('%Y-%m-%d')}")
    print("\n=== SUMMARY_METRICS ===")
    print("metric\tthis_week\tprior_week\tdelta")
    def row(name, a, b, fmt="int"):
        if fmt == "int":
            print(f"{name}\t{a:,}\t{b:,}\t{a-b:+,}")
        elif fmt == "pct":
            if a is None or b is None:
                print(f"{name}\t{a if a is not None else 'N/A'}\t{b if b is not None else 'N/A'}\t—")
            else:
                print(f"{name}\t{a:.1f}%\t{b:.1f}%\t{a-b:+.1f}pp")
        elif fmt == "rate":
            print(f"{name}\t{a:.2f}\t{b:.2f}\t{a-b:+.2f}")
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
    row("cache_hit_rate", tm["cache_hit_rate"], pm["cache_hit_rate"], "pct")
    row("turns_over_200k_ctx", tm["turns_over_200k_ctx"], pm["turns_over_200k_ctx"], "pct")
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
    row("truncated_cmd_per_100_cmds", tm["truncated_cmd_per_100_cmds"], pm["truncated_cmd_per_100_cmds"], "rate")
    row("truncated_board_reads", tw["truncated_board"], pw["truncated_board"])
    row("edit_error_rate", tm["edit_error_rate"], pm["edit_error_rate"], "pct")
    row("cmd_error_rate", tm["cmd_error_rate"], pm["cmd_error_rate"], "pct")
    row("ast_sync_hook_kills", tw["hook_kills"], pw["hook_kills"])
    row("rg_not_found_errors", tw["rg_not_found"], pw["rg_not_found"])
    row("cargo_path_errors", tw["cargo_path_errs"], pw["cargo_path_errs"])
    row("zsh_glob_errors", tw["zsh_glob_errs"], pw["zsh_glob_errs"])
    row("cross_family_reviewed_roots", tw["cross_family_roots"], pw["cross_family_roots"])

    print("\n=== GRADING_REPORT ===")
    print("dimension\tthis_week\tprior_week\tdelta")
    for k, label in [
        ("overall", "OVERALL_GPA"),
        ("ast", "AST-Graph Adoption & Discipline"),
        ("prop", "Subagent AST Propagation"),
        ("ctx", "Context & Cache Hygiene"),
        ("reads", "File Read & Monolith Discipline"),
        ("hygiene", "Swarm & Log Quarantine Hygiene"),
        ("exec", "Execution Cleanliness"),
    ]:
        row(label, tw["grades"][k], pw["grades"][k], "score")

    print("\n=== FIX_LINEAGE_EVALUATION ===")
    print("change_id\tdate\ttitle\tpre_n\tpost_n\tverdict\timpact_est\tmetrics_before_vs_after")
    evals = evaluate_change_lineage(now)
    if not evals:
        print("(no active changes in spec_changes.jsonl)")
    else:
        for ev in evals:
            print(f"{ev['change_id']}\t{ev['date']}\t{ev['title']}\t{ev['pre_n']}\t{ev['post_n']}\t{ev['verdict']}\t{ev['impact_est']}\t{ev['details']}")

    print("\n=== BY_WORKSPACE_THIS_WEEK ===")
    print("workspace\tsessions\tast_used\tavg_ast\ttokens_in\ttokens_out\treread_pct\tcmd_err_pct")
    for ws, items in sorted(tw["by_ws"].items(), key=lambda kv: -sum(x["in"] for x in kv[1])):
        used = [x for x in items if x["ast_total"] > 0]
        avg_a = f"{sum(x['ast_score'] for x in used)/len(used):.0f}" if used else "—"
        rds = sum(x["read_scoped"] + x["read_unscoped"] for x in items)
        rr = (100 * sum(x["rereads"] for x in items) / rds) if rds else 0
        cmds_w = sum(x["cmds"] for x in items)
        ce = (100 * sum(x["cmd_fails"] for x in items) / cmds_w) if cmds_w else 0
        print(f"{ws}\t{len(items)}\t{len(used)}/{len(items)}\t{avg_a}\t{sum(x['in'] for x in items):,}\t{sum(x['out'] for x in items):,}\t{rr:.1f}%\t{ce:.1f}%")

    print("\n=== TOP_5_SESSIONS_THIS_WEEK ===")
    print("date\tid\tworkspace\ttokens_in\ttokens_out\tast_calls\tgrep_sed\tast_score\ttitle")
    for s in sorted(this_s, key=lambda x: -x["in"])[:5]:
        sc = str(s["ast_score"]) if s["ast_score"] is not None else ("Missed" if s["is_code"] else "N/A")
        print(f"{s['date']}\t{s['id'][:8]}\t{s['ws']}\t{s['in']:,}\t{s['out']:,}\t{s['ast_total']}\t{s['code_legacy']}\t{sc}\t{s['title'][:50]}")

    print("\n=== TOP_5_REREAD_FILES_THIS_WEEK ===")
    for fn, cnt in tw["hot_files"].most_common(5):
        print(f"{fn}\t{cnt}")


if __name__ == "__main__":
    main()
