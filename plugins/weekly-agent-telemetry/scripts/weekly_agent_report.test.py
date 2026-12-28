import copy
import importlib.util
import json
import os
import re
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone


SCRIPT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "weekly_agent_report.py")
INSTALL_SCRIPT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "install-sidecar.sh")


def load_module(data_dir, ledger_path, home_dir=None):
    os.environ["AGY_DATA_DIR"] = data_dir
    os.environ["AGY_TELEMETRY_LEDGER"] = ledger_path
    os.environ["AGY_TELEMETRY_TZ"] = "UTC"
    os.environ.pop("AGY_TELEMETRY_PRICING", None)
    if home_dir is not None:
        os.environ["HOME"] = home_dir
    spec = importlib.util.spec_from_file_location("weekly_agent_report_test_mod", SCRIPT_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write_session(data_dir, conn, cid, dt_utc, ws, transcript_lines, parent=None, title="Test session"):
    conn.execute(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
        (cid, title, title, dt_utc.isoformat().replace("+00:00", "Z"), f'["file:///tmp/{ws}"]', parent),
    )
    tx_dir = os.path.join(data_dir, "brain", cid, ".system_generated", "logs")
    os.makedirs(tx_dir, exist_ok=True)
    with open(os.path.join(tx_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
        for obj in transcript_lines:
            f.write(json.dumps(obj) + "\n")


class WeeklyAgentReportTests(unittest.TestCase):
    def setUp(self):
        self._orig_env = {
            k: os.environ.get(k)
            for k in (
                "HOME", "AGY_DATA_DIR", "AGY_TELEMETRY_LEDGER", "AGY_TELEMETRY_TZ",
                "AGY_TELEMETRY_PRICING", "AGY_TELEMETRY_SCOPE", "AGY_TELEMETRY_SURFACE",
                "AGY_TELEMETRY_HOST", "AGY_TELEMETRY_SNAPSHOTS_DIR",
            )
        }
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = self.tmp.name
        self.home_dir = os.path.join(self.tmp.name, "fake_home")
        os.makedirs(self.home_dir, exist_ok=True)
        os.environ["HOME"] = self.home_dir
        for k in (
            "AGY_TELEMETRY_PRICING", "AGY_TELEMETRY_SCOPE", "AGY_TELEMETRY_SURFACE",
            "AGY_TELEMETRY_HOST", "AGY_TELEMETRY_SNAPSHOTS_DIR",
        ):
            os.environ.pop(k, None)
        self.ledger_path = os.path.join(self.data_dir, "spec_changes.jsonl")
        self.db_path = os.path.join(self.data_dir, "conversation_summaries.db")
        self.conn = sqlite3.connect(self.db_path)
        self.conn.execute(
            "CREATE TABLE conversation_summaries ("
            "conversation_id TEXT, title TEXT, preview TEXT, "
            "last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT)"
        )
        self.conn.commit()

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()
        for k, v in self._orig_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_analyze_and_lineage_benefit_verdict(self):
        now = datetime(2026, 12, 7, 12, 0, 0, tzinfo=timezone.utc)
        change_ts = now - timedelta(days=2)

        # 3 pre-change sessions with zsh glob errors
        for i in range(3):
            write_session(
                self.data_dir,
                self.conn,
                f"pre-{i}",
                change_ts - timedelta(days=1, hours=i),
                "demo-app",
                [
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4",
                        "input_tokens": 5000,
                        "cache_read_tokens": 50000,
                        "output_tokens": 1000,
                        "tool_calls": [
                            {"name": "run_command", "args": {"CommandLine": "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline src/app.ts --workspace /tmp/demo-app"}},
                            {"name": "run_command", "args": {"CommandLine": "ls *.missing"}},
                        ],
                    },
                    {"type": "TOOL_RESPONSE", "content": "OK", "exit_code": 0},
                    {"type": "TOOL_RESPONSE", "content": "zsh: no matches found: *.missing", "exit_code": 1},
                ],
            )

        # 3 post-change sessions with zero zsh glob errors
        for i in range(3):
            write_session(
                self.data_dir,
                self.conn,
                f"post-{i}",
                change_ts + timedelta(hours=i + 1),
                "demo-app",
                [
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4",
                        "input_tokens": 4000,
                        "cache_read_tokens": 60000,
                        "output_tokens": 900,
                        "tool_calls": [
                            {"name": "run_command", "args": {"CommandLine": "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline src/app.ts --workspace /tmp/demo-app"}},
                            {"name": "read_file", "args": {"Path": "/tmp/demo-app/src/app.ts", "StartLine": 1, "EndLine": 120}},
                        ],
                    },
                    {"type": "TOOL_RESPONSE", "content": "OK", "exit_code": 0},
                    {"type": "TOOL_RESPONSE", "content": "file lines", "exit_code": 0},
                ],
            )
        self.conn.commit()

        with open(self.ledger_path, "w", encoding="utf-8") as f:
            f.write(
                json.dumps(
                    {
                        "change_id": "chg-test-01",
                        "timestamp": change_ts.isoformat().replace("+00:00", "Z"),
                        "category": "shell_env",
                        "title": "Enable zsh nonomatch",
                        "min_post_sessions": 3,
                        "primary_metrics": [
                            {"metric": "zsh_glob_errors_per_100_cmds", "direction": "down", "min_effect": 0.3},
                            {"metric": "cmd_error_rate", "direction": "down", "min_effect": 1.0},
                        ],
                        "guardrail_metrics": [
                            {"metric": "ast_graph_adoption_coding", "direction": "up", "max_regression": 5.0},
                        ],
                    }
                )
                + "\n"
            )

        mod = load_module(self.data_dir, self.ledger_path)
        sessions = mod.build_sessions(now - timedelta(days=7), now + timedelta(seconds=1))
        self.assertEqual(len(sessions), 6)

        agg = mod.aggregate_window(sessions)
        self.assertEqual(agg["metrics"]["ast_graph_adoption_coding"], 100.0)
        self.assertGreater(agg["grades"]["overall"], 80)

        evals = mod.evaluate_change_lineage(now)
        self.assertEqual(len(evals), 1)
        self.assertEqual(evals[0]["change_id"], "chg-test-01")
        self.assertEqual(evals[0]["pre_n"], 3)
        self.assertEqual(evals[0]["post_n"], 3)
        self.assertEqual(evals[0]["verdict"], "BENEFIT")

    def test_missing_db_and_partial_ledger_do_not_crash(self):
        with tempfile.TemporaryDirectory() as empty_dir:
            ledger = os.path.join(empty_dir, "spec_changes.jsonl")
            with open(ledger, "w", encoding="utf-8") as f:
                f.write('{"change_id": "chg-no-title", "timestamp": "2026-12-01T00:00:00Z"}\n')
                f.write('{"change_id": "chg-bad-nested", "timestamp": "2026-12-05T00:00:00Z", "min_post_sessions": 0, "primary_metrics": [{"direction": "down"}, "not-a-dict", {"metric": "cmd_error_rate", "min_effect": "bad"}], "guardrail_metrics": [{"direction": "down"}]}\n')
                f.write('{"change_id": "chg-bad-types", "timestamp": "2026-12-05T00:00:00Z", "min_post_sessions": "three", "primary_metrics": "oops", "guardrail_metrics": "oops", "exclude_session_ids": "bad", "baseline_14d_snapshot": "bad"}\n')
                f.write('{"change_id": "chg-inf-unhashable", "timestamp": "2026-12-05T00:00:00Z", "min_post_sessions": 1e400, "exclude_session_ids": [{"a": 1}, ["b"], "ok-id"]}\n')
                f.write('{"change_id": {"bad": 1}, "timestamp": "2026-12-05T00:00:00Z"}\n')
                f.write('{"timestamp": "2026-12-01T00:00:00Z"}\n')
                f.write("not json\n")
            with open(ledger, "ab") as fb:
                fb.write(b'{"change_id": "chg-bad-utf8", "title": "\xff\xfe bad\\tline", "timestamp": "2026-12-05T00:00:00Z"}\n')
            mod = load_module(empty_dir, ledger)
            now = datetime(2026, 12, 7, 12, 0, 0, tzinfo=timezone.utc)
            sessions = mod.build_sessions(now - timedelta(days=7), now)
            self.assertEqual(sessions, [])
            # Must not create an empty database file in missing/empty data dir
            self.assertFalse(os.path.exists(os.path.join(empty_dir, "conversation_summaries.db")))
            evals = mod.evaluate_change_lineage(now)
            self.assertEqual(len(evals), 5)
            self.assertEqual(evals[0]["title"], "(untitled)")
            self.assertEqual(evals[1]["verdict"], "NEUTRAL")
            self.assertTrue(evals[2]["verdict"].startswith("INSUFFICIENT_DATA"))
            self.assertTrue(evals[3]["verdict"].startswith("INSUFFICIENT_DATA"))
            self.assertNotIn("\t", evals[4]["title"])

    def test_model_tokens_workspace_breakdown_and_cost_estimation(self):
        t0 = datetime(2026, 12, 8, 10, 0, 0, tzinfo=timezone.utc)
        # Root session in proj-a using gemini-4-neon-high + a child using claude-opus-5-5-high
        write_session(
            self.data_dir,
            self.conn,
            "root-a",
            t0,
            "proj-a",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-neon-high",
                    "input_tokens": 1_000_000,
                    "cache_read_tokens": 2_000_000,
                    "output_tokens": 100_000,
                },
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "unknown",
                    "input_tokens": 500,
                    "cache_read_tokens": 0,
                    "output_tokens": 100,
                },
            ],
        )
        write_session(
            self.data_dir,
            self.conn,
            "child-a",
            t0 + timedelta(minutes=5),
            "proj-a",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "claude-opus-5-5-high",
                    "input_tokens": 500_000,
                    "cache_read_tokens": 1_000_000,
                    "output_tokens": 50_000,
                },
            ],
            parent="root-a",
        )
        # Session in proj-b using tiered gemini-3.1-pro (1 turn <=200k, 1 turn >200k)
        write_session(
            self.data_dir,
            self.conn,
            "root-b",
            t0 + timedelta(hours=2),
            "proj-b",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-3.1-pro-preview",
                    "input_tokens": 100_000,
                    "cache_read_tokens": 50_000,
                    "output_tokens": 10_000,
                },
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-3.1-pro-preview",
                    "input_tokens": 150_000,
                    "cache_read_tokens": 100_000,
                    "output_tokens": 20_000,
                },
            ],
        )
        self.conn.commit()

        mod = load_module(self.data_dir, self.ledger_path)
        sessions = mod.build_sessions(t0 - timedelta(hours=1), t0 + timedelta(hours=4))
        self.assertEqual(len(sessions), 2)
        agg = mod.aggregate_window(sessions)

        # Expected costs:
        # gemini-4-neon-high: (1M*3.00 + 2M*0.15 + 0.1M*15.00) = 3.00 + 0.30 + 1.50 = 4.80
        # claude-opus-5-5-high: (0.5M*4.00 + 1M*0.20 + 0.05M*20.00) = 2.00 + 0.20 + 1.00 = 3.20
        # gemini-3.1-pro turn 1 (ctx=150k <=200k): (0.1*2 + 0.05*0.2 + 0.01*12) = 0.20 + 0.01 + 0.12 = 0.33
        # gemini-3.1-pro turn 2 (ctx=250k >200k): (0.15*4 + 0.10*0.4 + 0.02*18) = 0.60 + 0.04 + 0.36 = 1.00
        # unknown: 0.00 (1 unpriced turn)
        self.assertAlmostEqual(agg["by_model"]["gemini-4-neon-high"]["cost_usd"], 4.80, places=4)
        self.assertAlmostEqual(agg["by_model"]["claude-opus-5-5-high"]["cost_usd"], 3.20, places=4)
        self.assertAlmostEqual(agg["by_model"]["gemini-3.1-pro-preview"]["cost_usd"], 1.33, places=4)
        self.assertAlmostEqual(agg["by_model"]["unknown"]["cost_usd"], 0.0, places=4)
        self.assertEqual(agg["unpriced_turns"], 1)
        self.assertAlmostEqual(agg["cost_usd"], 9.33, places=4)

        # Per-workspace x model checks
        self.assertAlmostEqual(agg["by_ws_model"]["proj-a"]["gemini-4-neon-high"]["cost_usd"], 4.80, places=4)
        self.assertAlmostEqual(agg["by_ws_model"]["proj-a"]["claude-opus-5-5-high"]["cost_usd"], 3.20, places=4)
        self.assertEqual(agg["by_ws_model"]["proj-a"]["claude-opus-5-5-high"]["fresh"], 500_000)
        self.assertAlmostEqual(agg["by_ws_model"]["proj-b"]["gemini-3.1-pro-preview"]["cost_usd"], 1.33, places=4)

        # Prefix boundary check: gemini-4-neon must not match gemini-4-neon2
        self.assertEqual(mod.lookup_model_rate("gemini-4-neon2"), (None, None))
        # Longest prefix check: claude-opus-4-5 beats claude-opus-4
        self.assertEqual(mod.lookup_model_rate("claude-opus-4-5-2026")[0], "claude-opus-4-5")

    def test_cli_since_until_and_custom_pricing(self):
        # Earlier session before cutoff, plus session inside cutoff
        write_session(
            self.data_dir,
            self.conn,
            "old-s",
            datetime(2026, 12, 3, 18, 0, 0, tzinfo=timezone.utc),
            "alpha",
            [{"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0}],
        )
        write_session(
            self.data_dir,
            self.conn,
            "new-s",
            datetime(2026, 12, 6, 12, 0, 0, tzinfo=timezone.utc),
            "beta",
            [{"type": "PLANNER_RESPONSE", "model": "custom-model-v1", "input_tokens": 1_000_000, "cache_read_tokens": 1_000_000, "output_tokens": 1_000_000}],
        )
        self.conn.commit()

        pricing_path = os.path.join(self.data_dir, "pricing.json")
        with open(pricing_path, "w", encoding="utf-8") as f:
            json.dump({"custom-model": {"input": 10.0, "cache_read": 1.0, "output": 20.0}}, f)

        env = os.environ.copy()
        env["HOME"] = self.home_dir
        env["AGY_DATA_DIR"] = self.data_dir
        env["AGY_TELEMETRY_LEDGER"] = self.ledger_path
        env["AGY_TELEMETRY_TZ"] = "UTC"
        env.pop("AGY_TELEMETRY_PRICING", None)

        proc = subprocess.run(
            [
                sys.executable, SCRIPT_PATH,
                "--since", "2026-12-04",
                "--until", "2026-12-08",
                "--pricing", pricing_path,
                "--tz", "UTC",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        out = proc.stdout
        self.assertIn("WINDOW\tthis_week=2026-12-04..2026-12-08", out)
        self.assertIn("est_cost_usd\t$31.00\t$3.00\t+$28.00", out)
        self.assertIn("=== BY_MODEL_THIS_WEEK ===", out)
        self.assertIn("custom-model-v1\t1\t1\t1,000,000\t1,000,000\t2,000,000\t1,000,000\t$31.00\t$10/$1/$20/1M", out)
        self.assertIn("=== BY_WORKSPACE_MODEL_THIS_WEEK ===", out)
        self.assertIn("beta\tcustom-model-v1\t1\t1\t1,000,000\t1,000,000\t2,000,000\t1,000,000\t$31.00", out)

        # Invalid --since >= --until exits non-zero
        bad = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", "2026-12-08", "--until", "2026-12-04", "--tz", "UTC"],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(bad.returncode, 0)

        # Malformed pricing file in strict mode exits non-zero
        bad_pricing = os.path.join(self.data_dir, "bad_pricing.json")
        with open(bad_pricing, "w", encoding="utf-8") as f:
            json.dump({"x": {"input": -1, "cache_read": 0, "output": 1}}, f)
        bad2 = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--pricing", bad_pricing, "--tz", "UTC"],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(bad2.returncode, 0)

        # Bad AGY_TELEMETRY_PRICING env var also fails strictly (no silent fallback)
        env_bad = env.copy()
        env_bad["AGY_TELEMETRY_PRICING"] = bad_pricing
        bad3 = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", "2026-12-04", "--until", "2026-12-08", "--tz", "UTC"],
            env=env_bad,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(bad3.returncode, 0)

        # Bad auto-discovered local model_pricing.json warns on stderr (never silent)
        local_sidecar_dir = os.path.join(self.home_dir, ".gemini", "config", "sidecars", "weekly-agent-telemetry")
        os.makedirs(local_sidecar_dir, exist_ok=True)
        with open(os.path.join(local_sidecar_dir, "model_pricing.json"), "w", encoding="utf-8") as f:
            f.write("{not valid json")
        warn_proc = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", "2026-12-04", "--until", "2026-12-08", "--tz", "UTC"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("Warning: Failed to load pricing file", warn_proc.stderr)
        os.remove(os.path.join(local_sidecar_dir, "model_pricing.json"))

        # --snapshot-14d combined with --since exits non-zero
        bad4 = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--snapshot-14d", "--since", "2026-12-04", "--tz", "UTC"],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(bad4.returncode, 0)

    def test_turn_level_cutoff_filtering_and_date_tz(self):
        # Session 1: spans across --since (2026-12-04T00:00Z), last modified Dec 5
        write_session(
            self.data_dir,
            self.conn,
            "span-since",
            datetime(2026, 12, 5, 10, 0, 0, tzinfo=timezone.utc),
            "proj-x",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-03T23:00:00Z",
                    "model": "gemini-4-neon-high",
                    "input_tokens": 1_000_000,
                    "cache_read_tokens": 0,
                    "output_tokens": 0,
                },
                {
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-05T10:00:00Z",
                    "model": "gemini-4-neon-high",
                    "input_tokens": 2_000_000,
                    "cache_read_tokens": 0,
                    "output_tokens": 0,
                },
            ],
        )
        # Session 2: last modified AFTER --until (Dec 9), but has a turn inside [Dec 4, Dec 7)
        write_session(
            self.data_dir,
            self.conn,
            "long-running",
            datetime(2026, 12, 9, 15, 0, 0, tzinfo=timezone.utc),
            "proj-y",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-06T12:00:00Z",
                    "model": "claude-opus-5-5-high",
                    "input_tokens": 1_000_000,
                    "cache_read_tokens": 0,
                    "output_tokens": 0,
                },
                {
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-09T15:00:00Z",
                    "model": "claude-opus-5-5-high",
                    "input_tokens": 5_000_000,
                    "cache_read_tokens": 0,
                    "output_tokens": 0,
                },
            ],
        )
        # Session 3: last modified Dec 9, turns only before Dec 4 and on Dec 9 (none in [Dec 4, Dec 7))
        write_session(
            self.data_dir,
            self.conn,
            "straddle-empty",
            datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc),
            "proj-z",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-02T12:00:00Z",
                    "model": "gemini-4-neon-high",
                    "input_tokens": 1_000_000,
                    "cache_read_tokens": 0,
                    "output_tokens": 0,
                },
                {
                    "type": "PLANNER_RESPONSE",
                    "created_at": "2026-12-09T12:00:00Z",
                    "model": "gemini-4-neon-high",
                    "input_tokens": 1_000_000,
                    "cache_read_tokens": 0,
                    "output_tokens": 0,
                },
            ],
        )
        self.conn.commit()

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        # Query [2026-12-04 00:00Z, 2026-12-07 00:00Z)
        sessions = mod.build_sessions(
            datetime(2026, 12, 4, 0, 0, 0, tzinfo=timezone.utc),
            datetime(2026, 12, 7, 0, 0, 0, tzinfo=timezone.utc),
        )
        ids = {s["id"]: s for s in sessions}
        self.assertEqual(set(ids.keys()), {"span-since", "long-running"})
        # span-since: only 2M fresh ($6.00), NOT the 1M pre-cutoff turn
        self.assertEqual(ids["span-since"]["fresh"], 2_000_000)
        self.assertAlmostEqual(ids["span-since"]["cost_usd"], 6.00, places=4)
        # long-running: only 1M fresh ($4.00) from Dec 6, NOT the 5M Dec 9 turn; date reflects Dec 6
        self.assertEqual(ids["long-running"]["fresh"], 1_000_000)
        self.assertAlmostEqual(ids["long-running"]["cost_usd"], 4.00, places=4)
        self.assertEqual(ids["long-running"]["date"], "2026-12-06")

        # Date-only with trailing Z preserves UTC midnight instead of local midnight
        denver = mod.resolve_tz("America/Denver", strict=True)
        dt_z, is_date_only = mod.parse_cutoff_dt("2026-12-04Z", denver)
        self.assertFalse(is_date_only)
        self.assertEqual(dt_z.astimezone(timezone.utc), datetime(2026, 12, 4, 0, 0, 0, tzinfo=timezone.utc))

    def test_swarm_worker_and_root_compaction_metrics_and_lineage(self):
        # Add optional agent_name column (matching real Antigravity DB schema)
        self.conn.execute("ALTER TABLE conversation_summaries ADD COLUMN agent_name TEXT DEFAULT ''")
        self.conn.commit()

        def write_with_agent(cid, dt_utc, ws, lines, parent=None, agent_name="", title="Swarm test"):
            self.conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)",
                (cid, title, title, dt_utc.isoformat().replace("+00:00", "Z"), f'["file:///tmp/{ws}"]', parent, agent_name),
            )
            tx_dir = os.path.join(self.data_dir, "brain", cid, ".system_generated", "logs")
            os.makedirs(tx_dir, exist_ok=True)
            with open(os.path.join(tx_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
                for obj in lines:
                    f.write(json.dumps(obj) + "\n")

        now = datetime(2026, 12, 13, 12, 0, 0, tzinfo=timezone.utc)
        change_ts = now - timedelta(days=1)

        # Pre-change: 3 swarm roots with root >200K + auto-compact, frontier monitor, bloated unpiped builder, and non-swarm 'self' child
        for i in range(3):
            t_pre = change_ts - timedelta(hours=12 + i)
            write_with_agent(
                f"sw-pre-root-{i}", t_pre, "game",
                [
                    {"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-xhigh", "input_tokens": 5000, "cache_read_tokens": 220000, "output_tokens": 500},
                    {"type": "CHECKPOINT", "content": "# Resuming from a compaction\nsummary", "input_tokens": 2000, "cache_read_tokens": 500000, "output_tokens": 5000},
                ],
            )
            write_with_agent(
                f"sw-pre-mon-{i}", t_pre + timedelta(minutes=1), "game",
                [
                    {"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 3000, "cache_read_tokens": 100000, "output_tokens": 200, "tool_calls": [{"name": "read_board", "args": {}}]},
                ],
                parent=f"sw-pre-root-{i}", agent_name="monitor",
            )
            builder_lines = [
                {
                    "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-xhigh",
                    "input_tokens": 5000, "cache_read_tokens": 210000, "output_tokens": 300,
                    "tool_calls": [
                        {"name": "run_command", "args": {"CommandLine": "sed -n '1,80p' src/main.ts"}},
                        {"name": "run_command", "args": {"CommandLine": "npx vitest run"}},
                        {"name": "read_file", "args": {"Path": "/tmp/game/src/main.ts", "StartLine": 1, "EndLine": 100}},
                        {"name": "read_file", "args": {"Path": "/tmp/game/src/main.ts", "StartLine": 1, "EndLine": 100}},
                    ],
                },
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "The tool's output was truncated", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "code", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "code", "exit_code": 0},
            ] + [
                {"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-xhigh", "input_tokens": 2000, "cache_read_tokens": 415000, "output_tokens": 100}
                for _ in range(85)
            ]
            write_with_agent(
                f"sw-pre-bld-{i}", t_pre + timedelta(minutes=2), "game",
                builder_lines,
                parent=f"sw-pre-root-{i}", agent_name=f"builder-{i}",
            )
            # Non-swarm 'self' subagent must NOT be counted as a swarm worker
            write_with_agent(
                f"sw-pre-self-{i}", t_pre + timedelta(minutes=3), "game",
                [{"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 4000, "cache_read_tokens": 50000, "output_tokens": 100}],
                parent=f"sw-pre-root-{i}", agent_name="self",
            )

        # Post-change: 3 swarm roots with manual /compact (no auto-compact), flash monitor, concise rtk-using builder under 100 turns
        for i in range(3):
            t_post = change_ts + timedelta(hours=i + 1)
            write_with_agent(
                f"sw-post-root-{i}", t_post, "game",
                [
                    {"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "input_tokens": 4000, "cache_read_tokens": 140000, "output_tokens": 400},
                    {"type": "USER_INPUT", "content": "<USER_REQUEST>\n/compact\n</USER_REQUEST>"},
                    # CHECKPOINT with >=200K pre-compaction tokens must NOT inflate root_turns_over_200k
                    {"type": "CHECKPOINT", "content": "# Resuming from a compaction\nsummary", "input_tokens": 2000, "cache_read_tokens": 210000, "output_tokens": 4000},
                ],
            )
            write_with_agent(
                f"sw-post-mon-{i}", t_post + timedelta(minutes=1), "game",
                [
                    {"type": "PLANNER_RESPONSE", "model": "gemini-3.8-flash", "input_tokens": 2000, "cache_read_tokens": 30000, "output_tokens": 100, "tool_calls": [{"name": "read_board", "args": {}}]},
                    {"type": "PLANNER_RESPONSE", "model": "unknown", "input_tokens": 500, "cache_read_tokens": 0, "output_tokens": 50},
                ],
                parent=f"sw-post-root-{i}", agent_name="monitor",
            )
            write_with_agent(
                f"sw-post-bld-{i}", t_post + timedelta(minutes=2), "game",
                [
                    {
                        "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
                        "input_tokens": 4000, "cache_read_tokens": 220000, "output_tokens": 300,
                        "tool_calls": [
                            {"name": "run_command", "args": {"CommandLine": "rtk npx vitest run"}},
                            {"name": "run_command", "args": {"CommandLine": "godot --headless > /tmp/w.log 2>&1; tail -n 60 /tmp/w.log"}},
                            {"name": "read_file", "args": {"Path": "/tmp/game/src/main.ts", "StartLine": 1, "EndLine": 400}},
                        ],
                    },
                    {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                    {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                    {"type": "TOOL_RESPONSE", "content": "code", "exit_code": 0},
                ],
                parent=f"sw-post-root-{i}", agent_name=f"builder-{i}",
            )
        self.conn.commit()

        with open(self.ledger_path, "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "change_id": "chg-swarm-test",
                "timestamp": change_ts.isoformat().replace("+00:00", "Z"),
                "category": "global_rules",
                "title": "Swarm worker tiering and rtk briefs",
                "min_post_sessions": 3,
                "primary_metrics": [
                    {"metric": "swarm_monitor_frontier_pct", "direction": "down", "min_effect": 10.0},
                    {"metric": "swarm_worker_turns_over_400k", "direction": "down", "min_effect": 5.0},
                    {"metric": "swarm_worker_over_80_turns_pct", "direction": "down", "min_effect": 5.0},
                    {"metric": "swarm_worker_truncated_per_100_cmds", "direction": "down", "min_effect": 2.0},
                    {"metric": "swarm_worker_rtk_or_pipe_pct", "direction": "up", "min_effect": 10.0},
                    {"metric": "root_turns_over_200k", "direction": "down", "min_effect": 5.0},
                    {"metric": "root_auto_compacts_per_10_roots", "direction": "down", "min_effect": 1.0},
                ],
                "guardrail_metrics": [
                    {"metric": "cmd_error_rate", "direction": "down", "max_regression": 2.0},
                ],
            }) + "\n")

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        # Helper edge checks
        self.assertTrue(mod.is_rtk_or_log_piped("rtk git diff"))
        self.assertTrue(mod.is_rtk_or_log_piped("FOO=1 rtk npm test"))
        self.assertTrue(mod.is_rtk_or_log_piped("cd /repo && rtk cargo test"))
        self.assertTrue(mod.is_rtk_or_log_piped("pytest > /tmp/w.log 2>&1; tail -n 60 /tmp/w.log"))
        self.assertTrue(mod.is_rtk_or_log_piped("npm test | tee /tmp/w.log"))
        self.assertFalse(mod.is_rtk_or_log_piped("rtk bypass git status"))
        self.assertFalse(mod.is_rtk_or_log_piped("echo hi > out.txt && cat README.head.md"))
        self.assertFalse(mod.is_swarm_worker_agent("self"))
        self.assertTrue(mod.is_swarm_worker_agent("monitor"))
        self.assertTrue(mod.is_frontier_model("gemini-4-neon-high"))
        self.assertFalse(mod.is_lightweight_model("gemini-4-neon-high"))
        self.assertTrue(mod.is_lightweight_model("gemini-3.8-flash"))
        self.assertTrue(mod.is_lightweight_model("gemini-4-hydrogen-low"))
        self.assertTrue(mod.is_lightweight_model("gpt-4o-mini"))

        pre_s = mod.build_sessions(change_ts - timedelta(days=2), change_ts, filter_turns=False)
        post_s = mod.build_sessions(change_ts, now + timedelta(seconds=1), filter_turns=False)
        pre_w = mod.aggregate_window(pre_s)
        post_w = mod.aggregate_window(post_s)

        # 'self' subagent excluded -> 6 swarm workers (3 monitors + 3 builders) in each window
        self.assertEqual(pre_w["sw_count"], 6)
        self.assertEqual(post_w["sw_count"], 6)
        self.assertEqual(pre_w["metrics"]["swarm_monitor_frontier_pct"], 100.0)
        self.assertEqual(post_w["metrics"]["swarm_monitor_frontier_pct"], 0.0)
        self.assertEqual(pre_w["metrics"]["swarm_worker_rtk_or_pipe_pct"], 0.0)
        self.assertEqual(post_w["metrics"]["swarm_worker_rtk_or_pipe_pct"], 100.0)
        self.assertEqual(pre_w["metrics"]["swarm_worker_over_80_turns_pct"], 50.0)
        self.assertEqual(post_w["metrics"]["swarm_worker_over_80_turns_pct"], 0.0)
        self.assertEqual(pre_w["metrics"]["root_turns_over_200k"], 100.0)
        self.assertEqual(post_w["metrics"]["root_turns_over_200k"], 0.0)
        # Pre-change root CHECKPOINT at 502K must NOT inflate root_turns_over_400k,
        # and warm 224K post-change Gemini 4 turns must NOT tank Context & Cache Hygiene (g_ctx >= 90)
        self.assertEqual(pre_w["metrics"]["root_turns_over_400k"], 0.0)
        self.assertEqual(post_w["metrics"]["turns_over_400k_ctx"], 0.0)
        self.assertGreaterEqual(post_w["grades"]["ctx"], 90)
        self.assertEqual(pre_w["root_auto_compacts"], 3)
        self.assertEqual(post_w["root_manual_compacts"], 3)
        self.assertEqual(pre_w["metrics"]["root_auto_compacts_per_10_roots"], 10.0)
        self.assertEqual(post_w["metrics"]["root_auto_compacts_per_10_roots"], 0.0)
        self.assertEqual(pre_w["metrics"]["root_manual_compacts_per_10_roots"], 0.0)
        self.assertEqual(post_w["metrics"]["root_manual_compacts_per_10_roots"], 10.0)
        # Swarm Worker Discipline feeds GRADING_REPORT directly and grades >=400K (not >=200K):
        # post-change builder sits at 224K (>200K, <400K) with <=80 turns, rtk piping, and flash monitor -> perfect 100!
        self.assertIsNotNone(pre_w["grades"]["swarm"])
        self.assertIsNotNone(post_w["grades"]["swarm"])
        self.assertGreater(pre_w["metrics"]["swarm_worker_turns_over_400k"], 90.0)
        self.assertEqual(post_w["metrics"]["swarm_worker_turns_over_400k"], 0.0)
        self.assertGreater(post_w["metrics"]["swarm_worker_turns_over_200k"], 0.0)
        self.assertEqual(post_w["grades"]["swarm"], 100)
        self.assertGreater(post_w["grades"]["swarm"], pre_w["grades"]["swarm"])

        evals = mod.evaluate_change_lineage(now)
        self.assertEqual(len(evals), 1)
        self.assertEqual(evals[0]["verdict"], "BENEFIT")
        # Impact estimate uses sw_cmds (6) instead of all cmds
        self.assertIn("+3 cmds saved", evals[0]["impact_est"])

        # Verify CLI emits SWARM_WORKER_METRICS table and Swarm Worker Discipline grade cleanly
        env = os.environ.copy()
        env["HOME"] = self.home_dir
        env["AGY_DATA_DIR"] = self.data_dir
        env["AGY_TELEMETRY_LEDGER"] = self.ledger_path
        env["AGY_TELEMETRY_TZ"] = "UTC"
        proc = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", change_ts.isoformat().replace("+00:00", "Z"), "--until", now.isoformat().replace("+00:00", "Z"), "--tz", "UTC"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("=== SWARM_WORKER_METRICS ===", proc.stdout)
        self.assertIn("Swarm Worker Discipline\t", proc.stdout)
        self.assertIn("swarm_monitor_frontier_pct\t0.0%\t100.0%\t-100.0pp", proc.stdout)
        self.assertIn("swarm_worker_rtk_or_pipe_pct\t100.0%\t0.0%\t+100.0pp", proc.stdout)

    def test_path_keyed_rereads_checkpoint_model_inheritance_hydrogen_flash_and_cross_review(self):
        t0 = datetime(2026, 12, 20, 12, 0, 0, tzinfo=timezone.utc)
        # Session with 4 distinct games/*/stage.gd files (must NOT be counted as rereads or micro-loops),
        # plus 4 narrow reads on the SAME file (must be counted as 3 rereads + 1 micro-loop),
        # plus CHECKPOINT inheriting gemini-4-carbon-high, hydrogen lightweight turns, and cross-review.mjs run.
        write_session(
            self.data_dir,
            self.conn,
            "godot-root",
            t0,
            "turflight",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-carbon-high",
                    "input_tokens": 100_000,
                    "cache_read_tokens": 500_000,
                    "output_tokens": 10_000,
                    "tool_calls": [
                        {"name": "read_file", "args": {"Path": "/tmp/turflight/games/alpha/stage.gd", "StartLine": 1, "EndLine": 90}},
                        {"name": "read_file", "args": {"Path": "/tmp/turflight/games/beta/stage.gd", "StartLine": 1, "EndLine": 90}},
                        {"name": "read_file", "args": {"Path": "/tmp/turflight/games/gamma/stage.gd", "StartLine": 1, "EndLine": 90}},
                        {"name": "read_file", "args": {"Path": "/tmp/turflight/games/delta/stage.gd", "StartLine": 1, "EndLine": 90}},
                        # True micro-loop on alpha/stage.gd (3 extra reads = 4 total)
                        {"name": "read_file", "args": {"Path": "/tmp/turflight/games/alpha/stage.gd", "StartLine": 91, "EndLine": 180}},
                        {"name": "read_file", "args": {"Path": "/tmp/turflight/games/alpha/stage.gd", "StartLine": 181, "EndLine": 270}},
                        {"name": "read_file", "args": {"Path": "/tmp/turflight/games/alpha/stage.gd", "StartLine": 271, "EndLine": 360}},
                        {"name": "run_command", "args": {"CommandLine": "node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs run --repo /tmp/turflight --author-family gemini --tier cli"}},
                    ],
                },
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "VERDICT: APPROVED\nreview_id: rev-123", "exit_code": 0},
                # CHECKPOINT without model key should inherit gemini-4-carbon-high
                {
                    "type": "CHECKPOINT",
                    "content": "# Resuming from a compaction\nsummary",
                    "input_tokens": 50_000,
                    "cache_read_tokens": 500_000,
                    "output_tokens": 5_000,
                },
            ],
        )
        write_session(
            self.data_dir,
            self.conn,
            "godot-child",
            t0 + timedelta(minutes=2),
            "turflight",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-hydrogen-tiered-high",
                    "input_tokens": 10_000,
                    "cache_read_tokens": 20_000,
                    "output_tokens": 500,
                }
            ],
            parent="godot-root",
        )
        self.conn.commit()

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        sessions = mod.build_sessions(t0 - timedelta(hours=1), t0 + timedelta(hours=1))
        self.assertEqual(len(sessions), 1)
        s = sessions[0]
        # 7 total reads across 4 distinct stage.gd files -> only 3 true rereads (alpha/stage.gd) and 1 micro-loop
        self.assertEqual(s["code_reads"], 7)
        self.assertEqual(s["rereads"], 3)
        self.assertEqual(s["micro_loops"], 1)
        self.assertEqual(s["file_rereads"]["alpha/stage.gd"], 3)
        self.assertNotIn("beta/stage.gd", s["file_rereads"])
        # CHECKPOINT inherited gemini-4-carbon-high -> 0 unpriced turns
        self.assertEqual(s["unpriced_turns"], 0)
        self.assertIn("gemini-4-carbon-high", s["model_usage"])
        self.assertEqual(s["model_usage"]["gemini-4-carbon-high"]["turns"], 2)
        # Hydrogen child turn counted as lightweight/flash quarantine turn
        self.assertEqual(s["flash_turns"], 1)
        # cross-review.mjs run recognized as cross-family verification
        self.assertTrue(s["cross_family"])
        agg = mod.aggregate_window(sessions)
        self.assertEqual(agg["cross_family_roots"], 1)
        self.assertEqual(agg["hot_files"].most_common(1), [("alpha/stage.gd", 3)])

    def test_hot_files_excludes_never_reread_and_async_cross_review_and_root_hydrogen(self):
        t0 = datetime(2026, 12, 20, 14, 0, 0, tzinfo=timezone.utc)
        # 3 sessions reading x/never_reread.ts once each -> MUST NOT appear in hot_files (empty file_rereads must not fall back to file_reads)
        for idx in range(3):
            write_session(
                self.data_dir,
                self.conn,
                f"once-{idx}",
                t0 + timedelta(minutes=idx),
                "proj",
                [
                    {
                        "type": "PLANNER_RESPONSE",
                        "model": "gemini-4-hydrogen-tiered-high",
                        "input_tokens": 5000,
                        "cache_read_tokens": 10000,
                        "output_tokens": 200,
                        "tool_calls": [
                            {"name": "read_file", "args": {"Path": "/tmp/proj-a/src/never_reread.ts", "StartLine": 1, "EndLine": 50}},
                            # Backgrounded cross-review with task-7 must NOT falsely match completion for task-70, and VERIFICATION_BLOCKED must NOT count
                            {"name": "run_command", "args": {"CommandLine": "node cross-review.mjs run --repo /tmp/proj --author-family gemini"}},
                            {"name": "run_command", "args": {"CommandLine": "node cross-review.mjs run --repo /tmp/proj --author-family gemini"}},
                        ],
                    },
                    {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                    {"type": "TOOL_RESPONSE", "content": "Tool is running as a background task with task id: conv/task-7", "exit_code": 0},
                    {"type": "TOOL_RESPONSE", "content": "VERDICT: VERIFICATION_BLOCKED\nreview_id: rev-blocked", "exit_code": 1},
                    {"type": "SYSTEM_MESSAGE", "content": "Task id \"conv/task-70\" finished with result:\n=== CROSS-FAMILY REVIEW COMPLETE ===\nVerdict: APPROVED"},
                ],
            )
        # 1 session with 2 rereads of repo-b/src/index.ts AND a completed async cross-review
        write_session(
            self.data_dir,
            self.conn,
            "hot-and-async",
            t0 + timedelta(minutes=10),
            "proj",
            [
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "gemini-4-neon-high",
                    "input_tokens": 5000,
                    "cache_read_tokens": 10000,
                    "output_tokens": 200,
                    "tool_calls": [
                        {"name": "read_file", "args": {"Path": "/tmp/repo-b/src/index.ts", "StartLine": 1, "EndLine": 50}},
                        {"name": "read_file", "args": {"Path": "/tmp/repo-b/src/index.ts", "StartLine": 51, "EndLine": 100}},
                        {"name": "read_file", "args": {"Path": "/tmp/repo-b/src/index.ts", "StartLine": 101, "EndLine": 150}},
                        {"name": "run_command", "args": {"CommandLine": "node cross-review.mjs run --repo /tmp/proj --author-family gemini"}},
                    ],
                },
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "Tool is running as a background task with task id: conv/task-ok", "exit_code": 0},
                {"type": "SYSTEM_MESSAGE", "content": "Task id \"conv/task-ok\" finished with result:\n=== CROSS-FAMILY REVIEW COMPLETE ===\nVerdict: APPROVED"},
            ],
        )
        self.conn.commit()
        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        sessions = mod.build_sessions(t0 - timedelta(hours=1), t0 + timedelta(hours=1))
        agg = mod.aggregate_window(sessions)
        # Never-reread file must NOT appear; generic 'src' parent keeps repo segment
        self.assertEqual(agg["hot_files"].most_common(), [("repo-b/src/index.ts", 2)])
        # Root hydrogen sessions must NOT inflate flash_quarantine_turns
        self.assertEqual(agg["flash_turns"], 0)
        # Only the completed async cross-review counts (not the crashed background task)
        self.assertEqual(agg["cross_family_roots"], 1)

    def test_helium_and_gpt6_pricing_and_classification(self):
        mod = load_module(self.data_dir, self.ledger_path, self.home_dir)

        # Gemini Helium pricing & lightweight classification
        key, rate = mod.lookup_model_rate("gemini-helium-medium")
        self.assertEqual(key, "gemini-helium")
        self.assertEqual(rate["input"], 1.50)
        self.assertEqual(rate["cache_read"], 0.075)
        self.assertEqual(rate["output"], 7.50)
        self.assertTrue(mod.is_lightweight_model("gemini-helium-low"))
        self.assertTrue(mod.is_lightweight_model("gemini-helium-high"))
        self.assertFalse(mod.is_frontier_model("gemini-helium-medium"))

        # Custom lean subagents excluded from native swarm worker metrics
        self.assertFalse(mod.is_swarm_worker_agent("builder"))
        self.assertFalse(mod.is_swarm_worker_agent("scout"))
        self.assertTrue(mod.is_swarm_worker_agent("backend-worker"))

        # GPT-6.3 Astra & GPT-6.2 Sol short (<=272k) and long (>272k) context tiers
        cost_astra_short, ok = mod.estimate_turn_cost("gpt-6.3-astra-high", 200_000, 72_000, 10_000)
        self.assertTrue(ok)
        self.assertAlmostEqual(cost_astra_short, (200_000 * 8.0 + 72_000 * 0.40 + 10_000 * 40.0) / 1e6, places=6)

        cost_astra_long, ok = mod.estimate_turn_cost("gpt-6.3-astra-high", 200_001, 72_000, 10_000)
        self.assertTrue(ok)
        self.assertAlmostEqual(cost_astra_long, (200_001 * 16.0 + 72_000 * 0.80 + 10_000 * 60.0) / 1e6, places=6)
        self.assertIn(">272k:$16/$0.8/$60", mod.format_rate_note("gpt-6.3-astra-high"))

        cost_sol_short, ok = mod.estimate_turn_cost("gpt-6.2-sol-high", 100_000, 0, 100_000)
        self.assertTrue(ok)
        self.assertAlmostEqual(cost_sol_short, (100_000 * 2.0 + 100_000 * 10.0) / 1e6, places=6)

        cost_sol_long, ok = mod.estimate_turn_cost("gpt-6.2-sol-high", 300_000, 0, 100_000)
        self.assertTrue(ok)
        self.assertAlmostEqual(cost_sol_long, (300_000 * 4.0 + 100_000 * 15.0) / 1e6, places=6)
        self.assertIn(">272k:$4/$0.2/$15", mod.format_rate_note("gpt-6.2-sol-high"))

        # Mixed-tier custom table shows ALL configured tiers in format_rate_note
        mixed_table = {
            "custom-tier": {
                "input": 1.0, "cache_read": 0.1, "output": 5.0,
                "gt100k": {"input": 2.0, "cache_read": 0.2, "output": 10.0},
                "gt200k": {"input": 3.0, "cache_read": 0.3, "output": 15.0},
                "gt272k": {"input": 4.0, "cache_read": 0.4, "output": 20.0},
            }
        }
        note = mod.format_rate_note("custom-tier", mixed_table)
        self.assertIn(">100k:$2/$0.2/$10", note)
        self.assertIn(">200k:$3/$0.3/$15", note)
        self.assertIn(">272k:$4/$0.4/$20", note)

        # Custom pricing JSON validates gt272k tier cleanly
        self.assertIsNotNone(mod._valid_rate_entry({
            "input": 2.0, "cache_read": 0.1, "output": 10.0,
            "gt272k": {"input": 4.0, "cache_read": 0.2, "output": 15.0},
        }))
        self.assertIsNone(mod._valid_rate_entry({
            "input": 2.0, "cache_read": 0.1, "output": 10.0,
            "gt272k": {"input": -1.0, "cache_read": 0.2, "output": 15.0},
        }))

    def test_delegation_helium_unit_cost_and_guardrail_metrics(self):
        self.conn.execute("ALTER TABLE conversation_summaries ADD COLUMN agent_name TEXT DEFAULT ''")
        self.conn.commit()

        def write_with_agent(cid, dt_utc, ws, lines, parent=None, agent_name="", title="Delegation test"):
            self.conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)",
                (cid, title, title, dt_utc.isoformat().replace("+00:00", "Z"), f'["file:///tmp/{ws}"]', parent, agent_name),
            )
            tx_dir = os.path.join(self.data_dir, "brain", cid, ".system_generated", "logs")
            os.makedirs(tx_dir, exist_ok=True)
            tx_path = os.path.join(tx_dir, "transcript.jsonl")
            with open(tx_path, "w", encoding="utf-8") as f:
                for obj in lines:
                    f.write(json.dumps(obj) + "\n")
            return tx_path

        now = datetime(2026, 12, 19, 12, 0, 0, tzinfo=timezone.utc)
        change_ts = now - timedelta(days=1)

        # Pre-change: 1 claude-opus-5-5-high priced turn ($4.00) + 1 unpriced 'auto' turn (excluded from frontier & priced-turn denom)
        t_pre = change_ts - timedelta(hours=12)
        write_with_agent(
            "pre-del-root", t_pre, "app",
            [
                {"type": "PLANNER_RESPONSE", "model": "claude-opus-5-5-high", "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0},
                {"type": "PLANNER_RESPONSE", "model": "auto", "input_tokens": 500, "cache_read_tokens": 0, "output_tokens": 100},
            ],
        )

        # Post-change coding root: 1 claude-opus-5-5 priced turn ($4.00) + 1 'auto' turn, quota notices, and hook denies
        t_post = change_ts + timedelta(hours=2)
        write_with_agent(
            "post-del-root", t_post, "app",
            [
                {"type": "SYSTEM_MESSAGE", "content": "Notice [GUARDRAIL: QUOTA] repeated [GUARDRAIL: QUOTA]"},
                {"type": "EPHEMERAL_MESSAGE", "content": "[GUARDRAIL: QUOTA] soft limit"},
                {"type": "GENERIC", "content": "read_file dump containing [GUARDRAIL: QUOTA]"},
                {
                    "type": "PLANNER_RESPONSE",
                    "model": "claude-opus-5-5",
                    "content": "Discussing [GUARDRAIL: QUOTA] in prose only",
                    "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0,
                    "tool_calls": [
                        {"name": "edit_file", "args": {"Path": "/tmp/app/src/a.py"}},
                        {"name": "edit_file", "args": {"Path": "/tmp/app/src/b.py"}},
                        {"name": "write_file", "args": {"Path": "/tmp/app/src/c.py"}},
                        {"name": "write_file", "args": {"Path": "/tmp/app/README.md"}},
                        {"name": "invoke_subagent", "args": {"AgentName": "builder"}},
                        {"name": "run_command", "args": {"CommandLine": "echo hi"}},
                        {"name": "invoke_subagent", "args": {"AgentName": "builder"}},
                    ],
                },
                {"type": "TOOL_RESPONSE", "content": "ok", "status": "SUCCESS", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "error": "tool call denied by pre-tool hook: Root edit budget (2) exceeded", "content": "ignored", "status": "ERROR"},
                {"type": "TOOL_RESPONSE", "content": "Encountered error in step execution: tool call denied by pre-tool hook: Root edit budget (2) exceeded", "status": "REJECTED"},
                {"type": "TOOL_RESPONSE", "content": "Encountered error in step execution: tool call denied by pre-tool hook: Root edit budget (2) exceeded", "status": "SUCCESS"},
                {"type": "TOOL_RESPONSE", "error": "tool call denied by pre-tool hook:", "content": "Builder Work Order is missing Scope", "status": "CANCELED"},
                {"type": "TOOL_RESPONSE", "error": "tool call denied by pre-tool hook: Root edit budget (2) exceeded Builder Work Order is missing", "status": "ERROR"},
                {"type": "TOOL_RESPONSE", "error": "tool call denied by pre-tool hook: Root edit budget (2) exceeded", "status": "ERROR"},
                {"type": "PLANNER_RESPONSE", "model": "auto", "input_tokens": 1000, "cache_read_tokens": 0, "output_tokens": 100},
            ],
        )

        # Delegated builder: 1 helium >=200k turn ($0.30) + 1 claude-opus-5-5 turn ($0.40);
        # 2 executed edits (1 code ok, 1 non-code fail) + 2 hook-denied edits (error-form & content-only REJECTED, both excluded)
        write_with_agent(
            "post-del-builder", t_post + timedelta(minutes=1), "app",
            [
                {
                    "type": "PLANNER_RESPONSE", "model": "gemini-helium-low",
                    "input_tokens": 200_000, "cache_read_tokens": 0, "output_tokens": 0,
                    "tool_calls": [
                        {"name": "edit_file", "args": {"Path": "/tmp/app/src/d.py"}},
                        {"name": "edit_file", "args": {"Path": "/tmp/app/README.md"}},
                        {"name": "edit_file", "args": {"Path": "/tmp/app/src/e.py"}},
                        {"name": "edit_file", "args": {"Path": "/tmp/app/src/f.py"}},
                    ],
                },
                {"type": "TOOL_RESPONSE", "content": "ok", "status": "SUCCESS", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "error": "target not found", "status": "ERROR"},
                {"type": "TOOL_RESPONSE", "error": "tool call denied by pre-tool hook: blocked by policy", "status": "ERROR"},
                {"type": "TOOL_RESPONSE", "content": "Encountered error in step execution: tool call denied by pre-tool hook: blocked by policy", "status": "REJECTED"},
                {"type": "PLANNER_RESPONSE", "model": "claude-opus-5-5", "input_tokens": 100_000, "cache_read_tokens": 0, "output_tokens": 0},
            ],
            parent="post-del-root", agent_name="builder",
        )

        # Delegated scout: 1 helium ($0.15) + 1 hydrogen ($0.15) + 1 unpriced auto ($0.00)
        write_with_agent(
            "post-del-scout", t_post + timedelta(minutes=2), "app",
            [
                {"type": "PLANNER_RESPONSE", "model": "gemini-helium-low", "input_tokens": 100_000, "cache_read_tokens": 0, "output_tokens": 0},
                {"type": "PLANNER_RESPONSE", "model": "gemini-4-hydrogen-medium", "input_tokens": 100_000, "cache_read_tokens": 0, "output_tokens": 0},
                {"type": "PLANNER_RESPONSE", "model": "auto", "input_tokens": 1000, "cache_read_tokens": 0, "output_tokens": 100},
            ],
            parent="post-del-root", agent_name="scout",
        )

        # Swarm worker 'builder-0': must count under swarm metrics, NOT delegated metrics ($1.00)
        write_with_agent(
            "post-swarm-b0", t_post + timedelta(minutes=3), "app",
            [
                {"type": "PLANNER_RESPONSE", "model": "claude-opus-5-5", "input_tokens": 250_000, "cache_read_tokens": 0, "output_tokens": 0},
            ],
            parent="post-del-root", agent_name="builder-0",
        )

        # Non-coding root ($1.85) with a scout child ($0.15): counts in scout_subagents, NOT delegated_per_10_code_roots
        write_with_agent(
            "post-noncode-root", t_post + timedelta(minutes=10), "docs",
            [
                {"type": "PLANNER_RESPONSE", "model": "claude-opus-5-5", "input_tokens": 200_000, "cache_read_tokens": 0, "output_tokens": 52_500},
            ],
        )
        write_with_agent(
            "post-noncode-scout", t_post + timedelta(minutes=11), "docs",
            [
                {"type": "PLANNER_RESPONSE", "model": "gemini-helium-low", "input_tokens": 100_000, "cache_read_tokens": 0, "output_tokens": 0},
            ],
            parent="post-noncode-root", agent_name="scout",
        )
        self.conn.commit()

        # Ledger entries: (1) cost_per_priced_turn drop -> BENEFIT + est. saved; (2) snapshot regression -> DRAWBACK + est. more + 4dp guardrail
        with open(self.ledger_path, "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "change_id": "chg-del-save",
                "timestamp": change_ts.isoformat().replace("+00:00", "Z"),
                "title": "Delegate builder and scout to helium",
                "min_post_sessions": 1,
                "primary_metrics": [
                    {"metric": "cost_per_priced_turn", "direction": "down", "min_effect": 0.05},
                ],
                "guardrail_metrics": [
                    {"metric": "delegated_edit_error_rate", "direction": "down", "max_regression": 5.0},
                ],
            }) + "\n")
            f.write(json.dumps({
                "change_id": "chg-del-reg",
                "timestamp": change_ts.isoformat().replace("+00:00", "Z"),
                "title": "Snapshot regression check",
                "min_post_sessions": 1,
                "exclude_session_ids": ["pre-del-root"],
                "baseline_14d_snapshot": {"cost_per_priced_turn": 0.5, "swarm_worker_cost_per_turn": 0.25},
                "primary_metrics": [
                    {"metric": "cost_per_priced_turn", "direction": "down", "min_effect": 0.05},
                ],
                "guardrail_metrics": [
                    {"metric": "swarm_worker_cost_per_turn", "direction": "down", "max_regression": 0.1},
                ],
            }) + "\n")

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)

        # Canonical public pricing, auto exclusion, and HELIUM_MODEL_RE checks
        self.assertEqual(mod.lookup_model_rate("claude-opus-5-5"), ("claude-opus-5-5", {"input": 4.00, "cache_read": 0.20, "output": 20.00}))
        self.assertEqual(mod.lookup_model_rate("claude-opus-5-5-high")[0], "claude-opus-5-5")
        self.assertTrue(mod.is_frontier_model("claude-opus-5-5"))
        self.assertFalse(mod.is_frontier_model("auto"))
        self.assertFalse(mod.is_lightweight_model("auto"))
        self.assertEqual(mod.lookup_model_rate("auto"), (None, None))
        self.assertIsNotNone(mod.HELIUM_MODEL_RE.search("gemini-helium-low"))
        self.assertIsNone(mod.HELIUM_MODEL_RE.search("gemini-4-hydrogen-medium"))
        self.assertIsNone(mod.HELIUM_MODEL_RE.search("nonhelium"))

        # Mixed PLANNER_RESPONSE + CHECKPOINT transcript: each priced token record counted once; helium/lightweight exclude CHECKPOINT
        cp_path = os.path.join(self.data_dir, "cp_mixed.jsonl")
        with open(cp_path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"type": "PLANNER_RESPONSE", "model": "gemini-helium-low", "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0}) + "\n")
            f.write(json.dumps({"type": "CHECKPOINT", "model": "gemini-helium-low", "input_tokens": 200_000, "cache_read_tokens": 0, "output_tokens": 0}) + "\n")
            f.write(json.dumps({"type": "CHECKPOINT", "model": "unknown", "input_tokens": 50_000, "cache_read_tokens": 0, "output_tokens": 0}) + "\n")
        cp_res = mod.analyze_tx(cp_path)
        self.assertEqual(cp_res["turns"], 3)
        self.assertEqual(cp_res["unpriced_turns"], 1)
        self.assertEqual(cp_res["planner_turns"], 1)
        self.assertAlmostEqual(cp_res["cost_usd"], 1.80, places=4)
        self.assertEqual(cp_res["helium_turns"], 1)
        self.assertEqual(cp_res["lightweight_turns"], 1)

        # Verify empty window and all-unpriced window + mixed checkpoint via aggregate_window
        empty_w = mod.aggregate_window([])
        self.assertIsNone(empty_w["metrics"]["quota_notices_per_10_roots"])
        self.assertIsNone(empty_w["metrics"]["cost_per_priced_turn"])
        with tempfile.TemporaryDirectory() as iso_dir:
            iso_db = os.path.join(iso_dir, "conversation_summaries.db")
            iso_conn = sqlite3.connect(iso_db)
            iso_conn.execute(
                "CREATE TABLE conversation_summaries ("
                "conversation_id TEXT, title TEXT, preview TEXT, "
                "last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT)"
            )
            t_iso = datetime(2026, 12, 19, 10, 0, 0, tzinfo=timezone.utc)
            write_session(iso_dir, iso_conn, "unpriced-only", t_iso, "iso", [
                {"type": "PLANNER_RESPONSE", "model": "auto", "input_tokens": 1000, "output_tokens": 100},
                {"type": "PLANNER_RESPONSE", "model": "unknown", "input_tokens": 500, "output_tokens": 50},
            ])
            write_session(iso_dir, iso_conn, "cp-mixed-s", t_iso + timedelta(hours=2), "iso", [
                {"type": "PLANNER_RESPONSE", "model": "gemini-helium-low", "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0},
                {"type": "CHECKPOINT", "model": "gemini-helium-low", "input_tokens": 200_000, "cache_read_tokens": 0, "output_tokens": 0},
                {"type": "CHECKPOINT", "model": "unknown", "input_tokens": 50_000, "cache_read_tokens": 0, "output_tokens": 0},
            ])
            iso_conn.commit()
            iso_conn.close()
            iso_mod = load_module(iso_dir, os.path.join(iso_dir, "ledger.jsonl"), home_dir=self.home_dir)
            unp_w = iso_mod.aggregate_window(iso_mod.build_sessions(t_iso - timedelta(minutes=1), t_iso + timedelta(minutes=1), filter_turns=False))
            self.assertIsNone(unp_w["metrics"]["cost_per_priced_turn"])
            self.assertIsNone(unp_w["metrics"]["lightweight_turn_pct"])
            self.assertIsNone(unp_w["metrics"]["helium_turn_pct"])
            cp_w = iso_mod.aggregate_window(iso_mod.build_sessions(t_iso + timedelta(hours=1), t_iso + timedelta(hours=3), filter_turns=False))
            self.assertEqual(cp_w["turns"], 3)
            self.assertEqual(cp_w["unpriced_turns"], 1)
            self.assertAlmostEqual(cp_w["cost_usd"], 1.80, places=4)
            self.assertEqual(cp_w["metrics"]["cost_per_priced_turn"], 0.9)
            self.assertEqual(cp_w["helium_turns"], 1)
            self.assertEqual(cp_w["lightweight_turns"], 1)
        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)

        pre_s = mod.build_sessions(change_ts - timedelta(days=1), change_ts, filter_turns=False)
        post_s = mod.build_sessions(change_ts, now + timedelta(seconds=1), filter_turns=False)
        pre_w = mod.aggregate_window(pre_s)
        post_w = mod.aggregate_window(post_s)

        # Pre-change: 1 priced turn ($4.00), 1 unpriced auto turn
        self.assertEqual(pre_w["turns"], 2)
        self.assertEqual(pre_w["unpriced_turns"], 1)
        self.assertAlmostEqual(pre_w["cost_usd"], 4.00, places=4)
        self.assertEqual(pre_w["metrics"]["cost_per_priced_turn"], 4.0)
        self.assertEqual(pre_w["metrics"]["lightweight_turn_pct"], 0.0)
        self.assertEqual(pre_w["metrics"]["helium_turn_pct"], 0.0)
        self.assertIsNone(pre_w["metrics"]["delegated_per_10_code_roots"])

        # Post-change: 10 total turns, 2 unpriced auto -> 8 priced turns; total cost $8.00
        self.assertEqual(post_w["roots"], 2)
        self.assertEqual(post_w["code_roots"], 1)
        self.assertEqual(post_w["turns"], 10)
        self.assertEqual(post_w["unpriced_turns"], 2)
        self.assertAlmostEqual(post_w["cost_usd"], 8.00, places=4)
        self.assertEqual(post_w["sw_count"], 1)
        self.assertEqual(post_w["del_count"], 3)
        self.assertEqual(post_w["del_count_code_roots"], 2)
        self.assertEqual(post_w["del_builder_count"], 1)
        self.assertEqual(post_w["del_scout_count"], 2)
        # Hook-denied edits excluded from code_edits, root_code_edits, edits, edit_fails, del_edits, del_edit_fails
        self.assertEqual(post_w["root_code_edits"], 1)
        self.assertEqual(post_w["code_edits"], 2)
        self.assertEqual(post_w["edits"], 3)
        self.assertEqual(post_w["edit_fails"], 1)
        self.assertEqual(post_w["del_edits"], 2)
        self.assertEqual(post_w["del_edit_fails"], 1)
        # quota_notices counts message records (1 SYSTEM_MESSAGE with 2 markers + 1 EPHEMERAL_MESSAGE = 2)
        self.assertEqual(post_w["quota_notices"], 2)
        self.assertEqual(post_w["root_edit_latch_denies"], 2)
        self.assertEqual(post_w["work_order_denies"], 1)

        pm = post_w["metrics"]
        self.assertEqual(pm["cost_per_priced_turn"], 1.0)
        self.assertEqual(pm["lightweight_turn_pct"], 50.0)
        self.assertEqual(pm["helium_turn_pct"], 37.5)
        self.assertEqual(pm["root_code_edit_share_pct"], 50.0)
        self.assertEqual(pm["edit_error_rate"], 33.33)
        self.assertEqual(pm["delegated_per_10_code_roots"], 20.0)
        self.assertEqual(pm["delegated_cost_per_priced_turn"], 0.23)
        self.assertEqual(pm["delegated_lightweight_pct"], 80.0)
        self.assertEqual(pm["delegated_helium_pct"], 60.0)
        self.assertEqual(pm["delegated_turns_over_200k"], 16.67)
        self.assertEqual(pm["delegated_edit_error_rate"], 50.0)
        self.assertEqual(pm["quota_notices_per_10_roots"], 10.0)

        # Lineage formatting (4 decimals) and est. saved / est. more
        evals = {ev["change_id"]: ev for ev in mod.evaluate_change_lineage(now)}
        self.assertEqual(evals["chg-del-save"]["verdict"], "BENEFIT")
        self.assertIn("cost_per_priced_turn: 4.0000 -> 1.0000 (-3.0000)", evals["chg-del-save"]["details"])
        self.assertIn("$24.00 est. saved", evals["chg-del-save"]["impact_est"])
        self.assertEqual(evals["chg-del-reg"]["verdict"], "DRAWBACK (guardrail regressed)")
        self.assertIn("GUARDRAIL swarm_worker_cost_per_turn: 0.2500 -> 1.0000 (+0.7500)", evals["chg-del-reg"]["details"])
        self.assertIn("$4.00 est. more", evals["chg-del-reg"]["impact_est"])

        # CLI output checks
        env = os.environ.copy()
        env["HOME"] = self.home_dir
        env["AGY_DATA_DIR"] = self.data_dir
        env["AGY_TELEMETRY_LEDGER"] = self.ledger_path
        env["AGY_TELEMETRY_TZ"] = "UTC"
        proc = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", change_ts.isoformat().replace("+00:00", "Z"), "--until", now.isoformat().replace("+00:00", "Z"), "--tz", "UTC"],
            env=env, capture_output=True, text=True, check=True,
        )
        out = proc.stdout
        self.assertIn("cost_per_priced_turn\t$1.0000\t$4.0000\t-$3.0000", out)
        self.assertIn("lightweight_turn_pct\t50.0%\t0.0%\t+50.0pp", out)
        self.assertIn("helium_turn_pct\t37.5%\t0.0%\t+37.5pp", out)
        self.assertIn("=== DELEGATION_METRICS ===", out)
        self.assertIn("builder_subagents\t1\t0\t+1", out)
        self.assertIn("scout_subagents\t2\t0\t+2", out)
        self.assertIn("delegated_per_10_code_roots\t20.00\tN/A\t—", out)
        self.assertIn("root_code_edit_share_pct\t50.0%\tN/A\t—", out)
        self.assertIn("delegated_est_cost_usd\t$1.15\t$0.00\t+$1.15", out)
        self.assertIn("delegated_cost_per_priced_turn\t$0.2300\tN/A\t—", out)
        self.assertIn("delegated_lightweight_pct\t80.0%\tN/A\t—", out)
        self.assertIn("delegated_helium_pct\t60.0%\tN/A\t—", out)
        self.assertIn("delegated_turns_over_200k\t16.7%\tN/A\t—", out)
        self.assertIn("delegated_edit_error_rate\t50.0%\tN/A\t—", out)
        self.assertIn("quota_notices\t2\t0\t+2", out)
        self.assertIn("root_edit_latch_denies\t2\t0\t+2", out)
        self.assertIn("work_order_denies\t1\t0\t+1", out)

    def test_unrounded_cost_rate_lineage_verdict_and_impact(self):
        # Pre: $0.010049/turn (rounds to 0.0100); Post: $0.010051/turn (rounds to 0.0101) over 10,001 turns.
        # Raw diff is +$0.000002 (< 0.00005 min_effect & max_regression) and total shift is ~$0.02 (< $1.00),
        # whereas 4dp-rounded diff would be +$0.0001 (>= 0.00005) and >$1.00 (10,001 avoids IEEE-754 0.9999999999999999).
        self.assertGreaterEqual((0.0101 - 0.0100) * 10_001, 1.0)
        now = datetime(2026, 12, 19, 12, 0, 0, tzinfo=timezone.utc)
        change_ts = now - timedelta(days=1)

        write_session(
            self.data_dir, self.conn, "pre-round", change_ts - timedelta(hours=2), "app",
            [{"type": "PLANNER_RESPONSE", "model": "claude-opus-5-5", "input_tokens": 2512, "cache_read_tokens": 5, "output_tokens": 0}],
        )
        post_line = json.dumps({"type": "PLANNER_RESPONSE", "model": "claude-opus-5-5", "input_tokens": 2512, "cache_read_tokens": 15, "output_tokens": 0}) + "\n"
        self.conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
            ("post-round", "Post", "Post", (change_ts + timedelta(hours=2)).isoformat().replace("+00:00", "Z"), '["file:///tmp/app"]', None),
        )
        tx_dir = os.path.join(self.data_dir, "brain", "post-round", ".system_generated", "logs")
        os.makedirs(tx_dir, exist_ok=True)
        with open(os.path.join(tx_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
            f.write(post_line * 10_001)
        self.conn.commit()

        with open(self.ledger_path, "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "change_id": "chg-unrounded",
                "timestamp": change_ts.isoformat().replace("+00:00", "Z"),
                "title": "Boundary rounding test",
                "min_post_sessions": 1,
                "primary_metrics": [
                    {"metric": "cost_per_priced_turn", "direction": "down", "min_effect": 0.00005},
                ],
                "guardrail_metrics": [
                    {"metric": "cost_per_priced_turn", "direction": "down", "max_regression": 0.00005},
                ],
            }) + "\n")

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        evals = mod.evaluate_change_lineage(now)
        self.assertEqual(len(evals), 1)
        ev = evals[0]
        self.assertEqual(ev["verdict"], "NEUTRAL")
        self.assertIn("cost_per_priced_turn: 0.0100 -> 0.0101 (+0.0000)", ev["details"])
        self.assertNotIn("GUARDRAIL", ev["details"])
        self.assertNotIn("est. more", ev["impact_est"])
        self.assertEqual(ev["impact_est"], "Directional rate shift")

    def test_hook_denial_envelope_matching(self):
        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        tx_path = os.path.join(self.data_dir, "hook_env.jsonl")
        records = [
            {
                "type": "PLANNER_RESPONSE",
                "model": "claude-opus-5-5",
                "input_tokens": 1000,
                "output_tokens": 100,
                "tool_calls": [
                    {"name": "edit_file", "args": {"Path": "/tmp/app/src/a.py"}},
                    {"name": "invoke_subagent", "args": {"AgentName": "builder"}},
                    {"name": "edit_file", "args": {"Path": "/tmp/app/src/b.py"}},
                    {"name": "edit_file", "args": {"Path": "/tmp/app/src/c.py"}},
                ],
            },
            # Real step-execution envelope on ERROR -> hook denied, excluded from edits/code_edits
            {
                "type": "TOOL_RESPONSE",
                "status": "ERROR",
                "content": (
                    "Created At: 2026-12-19T05:00:00Z\n"
                    "Completed At: 2026-12-19T05:00:01Z\n"
                    "Encountered error in step execution: tool call denied by pre-tool hook: Root edit budget (2) exceeded"
                ),
            },
            # Real step-execution envelope on REJECTED -> work_order_denies += 1
            {
                "type": "TOOL_RESPONSE",
                "status": "REJECTED",
                "content": (
                    "Created At: 2026-12-19T05:00:02Z\n"
                    "Encountered error in step execution: tool call denied by pre-tool hook: Builder Work Order is missing Scope"
                ),
            },
            # Negative: real edit_file failure quoting marker mid-string -> counted in edits, edit_fails, code_edits
            {
                "type": "TOOL_RESPONSE",
                "status": "ERROR",
                "error": 'target not found: "tool call denied by pre-tool hook: Root edit budget (1)"',
            },
            # Negative: REJECTED content-only quoting marker mid-string -> NOT hook denied, counted in edits, code_edits
            {
                "type": "TOOL_RESPONSE",
                "status": "REJECTED",
                "content": "mismatch: tool call denied by pre-tool hook: Root edit budget (1)",
            },
        ]
        with open(tx_path, "w", encoding="utf-8") as f:
            for rec in records:
                f.write(json.dumps(rec) + "\n")

        res = mod.analyze_tx(tx_path)
        self.assertEqual(res["root_edit_latch_denies"], 1)
        self.assertEqual(res["work_order_denies"], 1)
        self.assertEqual(res["edits"], 2)
        self.assertEqual(res["edit_fails"], 1)
        self.assertEqual(res["code_edits"], 2)

        # Real non-hook error must not be overridden by content (bare or wrapped), and bare REJECTED content must not match
        neg_path = os.path.join(self.data_dir, "hook_env_neg.jsonl")
        neg_records = [
            {
                "type": "PLANNER_RESPONSE",
                "model": "claude-opus-5-5",
                "input_tokens": 1000,
                "output_tokens": 100,
                "tool_calls": [
                    {"name": "edit_file", "args": {"Path": "/tmp/app/src/d.py"}},
                    {"name": "edit_file", "args": {"Path": "/tmp/app/src/e.py"}},
                    {"name": "edit_file", "args": {"Path": "/tmp/app/src/f.py"}},
                ],
            },
            {
                "type": "TOOL_RESPONSE",
                "status": "ERROR",
                "error": "target not found",
                "content": "tool call denied by pre-tool hook: Root edit budget (2) exceeded",
            },
            {
                "type": "TOOL_RESPONSE",
                "status": "ERROR",
                "error": "target not found",
                "content": "Encountered error in step execution: tool call denied by pre-tool hook: Root edit budget (2) exceeded",
            },
            {
                "type": "TOOL_RESPONSE",
                "status": "REJECTED",
                "error": "",
                "content": "tool call denied by pre-tool hook: Root edit budget (2) exceeded",
            },
        ]
        with open(neg_path, "w", encoding="utf-8") as f:
            for rec in neg_records:
                f.write(json.dumps(rec) + "\n")

        neg_res = mod.analyze_tx(neg_path)
        self.assertEqual(neg_res["root_edit_latch_denies"], 0)
        self.assertEqual(neg_res["edits"], 3)
        self.assertEqual(neg_res["edit_fails"], 2)
        self.assertEqual(neg_res["code_edits"], 3)

    def _clean_cli_env(self, home_dir=None, data_dir=None, ledger_path=None):
        env = os.environ.copy()
        for k in (
            "AGY_DATA_DIR", "AGY_TELEMETRY_PRICING", "AGY_TELEMETRY_SCOPE",
            "AGY_TELEMETRY_SURFACE", "AGY_TELEMETRY_HOST", "AGY_TELEMETRY_SNAPSHOTS_DIR",
        ):
            env.pop(k, None)
        env["HOME"] = home_dir or self.home_dir
        if data_dir is not None:
            env["AGY_DATA_DIR"] = data_dir
        env["AGY_TELEMETRY_LEDGER"] = ledger_path or self.ledger_path
        env["AGY_TELEMETRY_TZ"] = "UTC"
        return env

    def _init_surface_db(self, surface_dir, with_source=False):
        os.makedirs(surface_dir, exist_ok=True)
        conn = sqlite3.connect(os.path.join(surface_dir, "conversation_summaries.db"))
        cols = (
            "conversation_id TEXT, title TEXT, preview TEXT, "
            "last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT"
        )
        if with_source:
            cols += ", source TEXT DEFAULT ''"
        conn.execute(f"CREATE TABLE conversation_summaries ({cols})")
        conn.commit()
        return conn

    def test_multi_surface_dedup_cross_surface_parent_and_surface_cli(self):
        fake_home = os.path.join(self.tmp.name, "multi_home")
        app_dir = os.path.join(fake_home, ".gemini", "antigravity")
        cli_dir = os.path.join(fake_home, ".gemini", "antigravity-cli")
        ide_dir = os.path.join(fake_home, ".gemini", "antigravity-ide")
        app_conn = self._init_surface_db(app_dir)
        cli_conn = self._init_surface_db(cli_dir)
        ide_conn = self._init_surface_db(ide_dir)
        t0 = datetime(2026, 12, 10, 12, 0, 0, tzinfo=timezone.utc)
        try:
            # shared-cid: app lists metadata only (no transcript), cli owns transcript -> counted once under cli
            app_conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
                ("shared-cid", "CLI task", "CLI task", t0.isoformat().replace("+00:00", "Z"), '["file:///tmp/repo"]', None),
            )
            write_session(
                cli_dir, cli_conn, "shared-cid", t0, "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": t0.isoformat().replace("+00:00", "Z"),
                  "model": "gemini-4-neon-high", "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0}],
            )
            # newer-cid: both have transcripts; cli strictly newer -> cli wins
            write_session(
                app_dir, app_conn, "newer-cid", t0, "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": t0.isoformat().replace("+00:00", "Z"),
                  "model": "gemini-4-neon-high", "input_tokens": 100_000, "cache_read_tokens": 0, "output_tokens": 0}],
            )
            write_session(
                cli_dir, cli_conn, "newer-cid", t0 + timedelta(minutes=5), "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": (t0 + timedelta(minutes=5)).isoformat().replace("+00:00", "Z"),
                  "model": "gemini-4-neon-high", "input_tokens": 500_000, "cache_read_tokens": 0, "output_tokens": 0}],
            )
            # tie-cid: both have transcripts with identical lmt -> canonical app > cli order wins
            write_session(
                app_dir, app_conn, "tie-cid", t0, "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": t0.isoformat().replace("+00:00", "Z"),
                  "model": "gemini-helium-medium", "input_tokens": 200_000, "cache_read_tokens": 0, "output_tokens": 0}],
            )
            write_session(
                cli_dir, cli_conn, "tie-cid", t0, "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": t0.isoformat().replace("+00:00", "Z"),
                  "model": "gemini-helium-medium", "input_tokens": 900_000, "cache_read_tokens": 0, "output_tokens": 0}],
            )
            # Cross-surface parent (app) + child (cli) -> linked
            write_session(
                app_dir, app_conn, "x-root", t0, "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": t0.isoformat().replace("+00:00", "Z"),
                  "model": "gemini-4-neon-high", "input_tokens": 300_000, "cache_read_tokens": 0, "output_tokens": 0}],
            )
            write_session(
                cli_dir, cli_conn, "x-child", t0 + timedelta(minutes=1), "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": (t0 + timedelta(minutes=1)).isoformat().replace("+00:00", "Z"),
                  "model": "gemini-helium-medium", "input_tokens": 100_000, "cache_read_tokens": 0, "output_tokens": 0}],
                parent="x-root",
            )
            # IDE surface session + path-traversal cid (must be ignored)
            write_session(
                ide_dir, ide_conn, "ide-cid", t0, "repo",
                [{"type": "PLANNER_RESPONSE", "created_at": t0.isoformat().replace("+00:00", "Z"),
                  "model": "gemini-helium-medium", "input_tokens": 50_000, "cache_read_tokens": 0, "output_tokens": 0}],
            )
            ide_conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
                ("../escape", "bad", "bad", t0.isoformat().replace("+00:00", "Z"), '["file:///tmp/repo"]', None),
            )
            app_conn.commit()
            cli_conn.commit()
            ide_conn.commit()
        finally:
            app_conn.close()
            cli_conn.close()
            ide_conn.close()

        mod = load_module(app_dir, self.ledger_path, home_dir=fake_home)
        discovered = mod.resolve_data_dirs(surface="all")
        self.assertEqual([n for n, _ in discovered], ["app", "cli", "ide"])
        self.assertEqual([n for n, _ in mod.resolve_data_dirs(surface="ide")], ["ide"])
        sessions = {s["id"]: s for s in mod.build_sessions(t0 - timedelta(hours=1), t0 + timedelta(hours=1), data_dirs=discovered)}
        self.assertEqual(set(sessions.keys()), {"shared-cid", "newer-cid", "tie-cid", "x-root", "ide-cid"})
        self.assertEqual(sessions["ide-cid"]["surface"], "ide")
        self.assertEqual(sessions["shared-cid"]["surface"], "cli")
        self.assertEqual(sessions["newer-cid"]["surface"], "cli")
        self.assertEqual(sessions["newer-cid"]["fresh"], 500_000)
        self.assertEqual(sessions["tie-cid"]["surface"], "app")
        self.assertEqual(sessions["tie-cid"]["fresh"], 200_000)
        self.assertEqual(sessions["x-root"]["surface"], "app")
        self.assertEqual(sessions["x-root"]["children"], 1)
        self.assertEqual(sessions["x-root"]["fresh"], 400_000)

        # CLI without AGY_DATA_DIR discovers all 3 surfaces and prints BY_SURFACE_THIS_WEEK
        env = self._clean_cli_env(home_dir=fake_home)
        proc = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", "2026-12-09", "--until", "2026-12-12", "--tz", "UTC"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("SCOPE\tmode=laptop\t", proc.stdout)
        self.assertIn("\tsurfaces=app,cli,ide\t", proc.stdout)
        self.assertIn("=== BY_SURFACE_THIS_WEEK ===", proc.stdout)
        self.assertIn("\ncli\t2\t0\t2\t", proc.stdout)
        self.assertIn("\napp\t2\t1\t3\t", proc.stdout)
        self.assertIn("\nide\t1\t0\t1\t", proc.stdout)

        # --surface cli filters to cli only
        cli_only = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", "2026-12-09", "--until", "2026-12-12", "--tz", "UTC", "--surface", "cli"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("\tsurfaces=cli\t", cli_only.stdout)

        # AGY_DATA_DIR + --surface cli exits non-zero
        bad_env = self._clean_cli_env(home_dir=fake_home, data_dir=app_dir)
        bad = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--surface", "cli", "--tz", "UTC"],
            env=bad_env, capture_output=True, text=True,
        )
        self.assertNotEqual(bad.returncode, 0)

    def test_local_only_session_filtering(self):
        self.conn.execute("ALTER TABLE conversation_summaries ADD COLUMN source TEXT DEFAULT ''")
        t0 = datetime(2026, 12, 11, 10, 0, 0, tzinfo=timezone.utc)
        t_old = datetime(2026, 11, 1, 10, 0, 0, tzinfo=timezone.utc)
        t_future = datetime(2026, 12, 20, 10, 0, 0, tzinfo=timezone.utc)

        def add(cid, ws_raw, source="", parent=None, write_tx=True, dt=t0):
            ts = dt.isoformat().replace("+00:00", "Z")
            self.conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)",
                (cid, cid, cid, ts, ws_raw, parent, source),
            )
            if write_tx:
                tx_dir = os.path.join(self.data_dir, "brain", cid, ".system_generated", "logs")
                os.makedirs(tx_dir, exist_ok=True)
                with open(os.path.join(tx_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
                    f.write(json.dumps({
                        "type": "PLANNER_RESPONSE", "created_at": ts,
                        "model": "gemini-4-neon-high", "input_tokens": 1000, "output_tokens": 100,
                    }) + "\n")

        # Excluded roots in window with transcript -> counted
        add("rem-src", '["file:///tmp/ok"]', source="CORTEX_TRAJECTORY_SOURCE_REMOTE")
        add("rem-ssh-ws", '["ssh://devbox.example/srv/app"]')
        add("rem-file-host", '["file://remotehost/share/repo"]')
        # Excluded roots NOT counted (missing transcript or outside window)
        add("rem-no-tx", "[]", source="CLOUD_WORKER", write_tx=False)
        add("rem-old", '["file:///tmp/ok"]', source="CORTEX_TRAJECTORY_SOURCE_REMOTE", dt=t_old)
        add("rem-future", '["file:///tmp/ok"]', source="CORTEX_TRAJECTORY_SOURCE_REMOTE", dt=t_future)
        # Kept roots (including wsl.localhost, mixed file+ssh, malformed URI)
        add("loc-empty", "[]")
        add("loc-file", '["file:///tmp/local-proj"]')
        add("loc-localhost", '["file://localhost/tmp/lh-proj"]')
        add("loc-wsl", '["file://wsl.localhost/Ubuntu/repo"]')
        add("loc-mixed", '["file:///tmp/local-proj", "ssh://devbox.example/srv/app"]')
        add("loc-malformed", '["file://[foo/bar"]')
        # Excluded non-local child in window with transcript -> counted
        add("rem-child", '["file:///tmp/local-proj"]', source="SSH_SUBAGENT", parent="loc-empty")
        # Root with 0 in-window turns (only pre-window turn) + non-local child -> dropped, must NOT inflate excluded_nonlocal
        self.conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("loc-zero-inwin", "zero", "zero", t0.isoformat().replace("+00:00", "Z"), '["file:///tmp/local-proj"]', None, ""),
        )
        z_dir = os.path.join(self.data_dir, "brain", "loc-zero-inwin", ".system_generated", "logs")
        os.makedirs(z_dir, exist_ok=True)
        with open(os.path.join(z_dir, "transcript.jsonl"), "w", encoding="utf-8") as f:
            f.write(json.dumps({
                "type": "PLANNER_RESPONSE",
                "created_at": (t0 - timedelta(days=5)).isoformat().replace("+00:00", "Z"),
                "model": "gemini-4-neon-high", "input_tokens": 1000, "output_tokens": 100,
            }) + "\n")
        add("rem-child-zero", '["file:///tmp/local-proj"]', source="SSH_SUBAGENT", parent="loc-zero-inwin")
        self.conn.commit()

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        self.assertFalse(mod._is_nonlocal_session({"ws_raw": '["file://wsl.localhost/Ubuntu/repo"]'}))
        self.assertFalse(mod._is_nonlocal_session({"ws_raw": '["file:///tmp/a", "ssh://box/b"]'}))
        self.assertFalse(mod._is_nonlocal_session({"ws_raw": '["file://[foo/bar"]'}))
        stats = {}
        sessions = {s["id"]: s for s in mod.build_sessions(t0 - timedelta(hours=1), t0 + timedelta(hours=1), stats_out=stats)}
        self.assertEqual(
            set(sessions.keys()),
            {"loc-empty", "loc-file", "loc-localhost", "loc-wsl", "loc-mixed", "loc-malformed"},
        )
        self.assertEqual(sessions["loc-empty"]["children"], 0)
        self.assertEqual(stats["excluded_nonlocal"], 4)
        self.assertEqual(stats["excluded_nonlocal_ids"], {"rem-src", "rem-ssh-ws", "rem-file-host", "rem-child"})

        env = self._clean_cli_env(data_dir=self.data_dir)
        proc = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", "2026-12-10", "--until", "2026-12-12", "--tz", "UTC"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("excluded_nonlocal=4", proc.stdout)

        # --include-nonlocal includes the 3 in-window nonlocal roots and 1 nonlocal child (plus loc-zero-inwin via its child)
        inc = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--since", "2026-12-10", "--until", "2026-12-12", "--tz", "UTC", "--include-nonlocal"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("excluded_nonlocal=0", inc.stdout)
        self.assertIn("top_level_sessions\t10\t0\t+10", inc.stdout)
        self.assertIn("subagent_swarm_children\t2\t0\t+2", inc.stdout)

    def test_snapshot_export_privacy_and_laptop_scope_ignores_peers(self):
        t0 = datetime(2026, 12, 12, 12, 0, 0, tzinfo=timezone.utc)
        ts = t0.isoformat().replace("+00:00", "Z")
        secret_cid = "cid-secret-9f8e7d6c"
        secret_title = "TopSecret Roadmap Alpha"
        secret_ws = "private-client-vault"
        secret_file = "secret_key_handler.py"
        write_session(
            self.data_dir, self.conn, secret_cid, t0, secret_ws,
            [
                {
                    "type": "PLANNER_RESPONSE", "created_at": ts, "model": "gemini-4-neon-high",
                    "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0,
                    "tool_calls": [{"name": "read_file", "args": {"Path": f"/tmp/{secret_ws}/src/{secret_file}"}}],
                },
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
            ],
            title=secret_title,
        )
        self.conn.commit()

        snaps_dir = os.path.join(self.tmp.name, "snapshots")
        os.makedirs(snaps_dir, exist_ok=True)
        # Seed a valid peer snapshot matching the exact same window
        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        s_this = datetime(2026, 12, 11, 0, 0, 0, tzinfo=timezone.utc)
        e_this = datetime(2026, 12, 14, 0, 0, 0, tzinfo=timezone.utc)
        s_prior = datetime(2026, 12, 8, 0, 0, 0, tzinfo=timezone.utc)
        e_prior = s_this
        local_w = mod.aggregate_window(mod.build_sessions(s_this, e_this))
        empty_w = mod.aggregate_window([])
        peer_snap = mod.build_host_snapshot("peer-box", ["app"], local_w, empty_w, s_this, e_this, s_prior, e_prior, generated_at=t0)
        mod.write_host_snapshot(peer_snap, os.path.join(snaps_dir, "peer-box.json"), snaps_dir)

        env = self._clean_cli_env(data_dir=self.data_dir)
        proc = subprocess.run(
            [
                sys.executable, SCRIPT_PATH,
                "--since", "2026-12-11", "--until", "2026-12-13", "--tz", "UTC",
                "--snapshots-dir", snaps_dir, "--export-snapshot",
            ],
            env=env, capture_output=True, text=True, check=True,
        )
        # Laptop scope ignores peer snapshots and omits BY_HOST_THIS_WEEK
        self.assertIn("peer_hosts=0\tskipped_peers=0", proc.stdout)
        self.assertIn("top_level_sessions\t1\t0\t+1", proc.stdout)
        self.assertNotIn("=== BY_HOST_THIS_WEEK ===", proc.stdout)
        m = re.search(r"host=(host-[0-9a-f]{16})\t", proc.stdout)
        self.assertIsNotNone(m, proc.stdout)
        default_hid = m.group(1)

        # Persisted host_id file is 0600 and reused stably on repeated calls
        hid_path = os.path.join(self.home_dir, ".gemini", "config", "sidecars", "weekly-agent-telemetry", "host_id")
        self.assertTrue(os.path.isfile(hid_path))
        self.assertEqual(stat.S_IMODE(os.stat(hid_path).st_mode), 0o600)
        with open(hid_path, encoding="utf-8") as f:
            self.assertEqual(f.read().strip(), default_hid)
        self.assertEqual(mod.default_host_id(), default_hid)

        exported_path = os.path.join(snaps_dir, f"{default_hid}.json")
        self.assertTrue(os.path.isfile(exported_path))
        self.assertEqual(stat.S_IMODE(os.stat(exported_path).st_mode), 0o600)
        with open(exported_path, encoding="utf-8") as f:
            raw_text = f.read()
        for forbidden in (secret_cid, secret_title, secret_ws, secret_file):
            self.assertNotIn(forbidden, raw_text)
        raw_hostname = socket.gethostname().strip()
        if len(raw_hostname) >= 6 and raw_hostname != default_hid:
            self.assertNotIn(raw_hostname, raw_text)
        parsed = json.loads(raw_text)
        self.assertEqual(parsed["schema_version"], 1)
        self.assertEqual(parsed["host_id"], default_hid)
        self.assertEqual(parsed["surface_filter"], "all")
        self.assertNotIn("by_ws", parsed["this_week"])
        self.assertNotIn("hot_files", parsed["this_week"])

        # Trailing-slash target creates a new 0700 directory and writes <host_id>.json inside it
        new_dir = os.path.join(self.tmp.name, "fresh_export_dir")
        subprocess.run(
            [
                sys.executable, SCRIPT_PATH,
                "--since", "2026-12-11", "--until", "2026-12-13", "--tz", "UTC",
                "--export-snapshot", new_dir + os.sep,
            ],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertEqual(stat.S_IMODE(os.stat(new_dir).st_mode), 0o700)
        self.assertTrue(os.path.isfile(os.path.join(new_dir, f"{default_hid}.json")))

        # Existing non-.json file as --export-snapshot target exits cleanly via argparse error (no traceback)
        plain_file = os.path.join(self.tmp.name, "existing_plain_file")
        with open(plain_file, "w", encoding="utf-8") as f:
            f.write("keep me")
        bad_exp = subprocess.run(
            [
                sys.executable, SCRIPT_PATH,
                "--since", "2026-12-11", "--until", "2026-12-13", "--tz", "UTC",
                "--export-snapshot", plain_file,
            ],
            env=env, capture_output=True, text=True,
        )
        self.assertNotEqual(bad_exp.returncode, 0)
        self.assertNotIn("Traceback", bad_exp.stderr)
        self.assertIn("without a .json suffix", bad_exp.stderr)

    def test_global_merge_weighted_rates_ast_avg_and_peer_guards(self):
        s_this = datetime(2026, 12, 10, 0, 0, 0, tzinfo=timezone.utc)
        e_this = datetime(2026, 12, 14, 0, 0, 0, tzinfo=timezone.utc)
        s_prior = datetime(2026, 12, 6, 0, 0, 0, tzinfo=timezone.utc)
        e_prior = s_this
        t0 = datetime(2026, 12, 12, 10, 0, 0, tzinfo=timezone.utc)
        ts = t0.isoformat().replace("+00:00", "Z")

        # Local host: 1 coding session, 1 frontier turn ($3.00), strong AST score (S_local)
        write_session(
            self.data_dir, self.conn, "loc-1", t0, "local-ws",
            [
                {
                    "type": "PLANNER_RESPONSE", "created_at": ts, "model": "gemini-4-neon-high",
                    "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0,
                    "tool_calls": [
                        {"name": "run_command", "args": {"CommandLine": "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline src/a.ts --workspace /tmp/local-ws"}},
                        {"name": "run_command", "args": {"CommandLine": "node ~/.gemini/config/plugins/ast-graph/dist/cli.js symbol Foo --workspace /tmp/local-ws"}},
                        {"name": "run_command", "args": {"CommandLine": "node ~/.gemini/config/plugins/ast-graph/dist/cli.js refs Foo --workspace /tmp/local-ws"}},
                    ],
                },
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
            ],
        )
        self.conn.commit()

        # Peer host: 3 coding sessions, 3 helium turns ($4.50 total), lower AST score (S_peer)
        peer_dir = os.path.join(self.tmp.name, "peer_data")
        peer_conn = self._init_surface_db(peer_dir)
        try:
            for i in range(3):
                write_session(
                    peer_dir, peer_conn, f"peer-s-{i}", t0 + timedelta(minutes=i), "peer-only-ws",
                    [
                        {
                            "type": "PLANNER_RESPONSE", "created_at": ts, "model": "gemini-helium-medium",
                            "input_tokens": 1_000_000, "cache_read_tokens": 0, "output_tokens": 0,
                            "tool_calls": [
                                {"name": "run_command", "args": {"CommandLine": "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline src/b.ts --workspace /tmp/peer-only-ws"}},
                                {"name": "grep_search", "args": {}},
                                {"name": "grep_search", "args": {}},
                                {"name": "grep_search", "args": {}},
                            ],
                        },
                        {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                        {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                        {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                        {"type": "TOOL_RESPONSE", "content": "ok", "exit_code": 0},
                    ],
                )
            peer_conn.commit()
        finally:
            peer_conn.close()

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        local_w = mod.aggregate_window(mod.build_sessions(s_this, e_this))
        peer_w = mod.aggregate_window(mod.build_sessions(s_this, e_this, data_dirs=[("cli", peer_dir)]))
        empty_w = mod.aggregate_window([])
        s_local = local_w["ast_score_sum"] / local_w["ast_score_count"]
        s_peer = peer_w["ast_score_sum"] / peer_w["ast_score_count"]
        self.assertNotEqual(round(s_local, 1), round(s_peer, 1))
        expected_ast_avg = (s_local + 3 * s_peer) / 4.0

        snaps_dir = os.path.join(self.tmp.name, "global_snaps")
        os.makedirs(snaps_dir, exist_ok=True)
        # 1. Self-host snapshot -> skipped:local_host (not counted in skipped_peers, not double-counted)
        self_snap = mod.build_host_snapshot("host-local", ["local"], local_w, empty_w, s_this, e_this, s_prior, e_prior, generated_at=t0)
        mod.write_host_snapshot(self_snap, os.path.join(snaps_dir, "host-local.json"), snaps_dir)
        # 2. Duplicate peer-a: older (wrong counts) vs newer (real peer_w)
        old_snap = mod.build_host_snapshot("peer-a", ["cli"], empty_w, empty_w, s_this, e_this, s_prior, e_prior, generated_at=t0 - timedelta(hours=2))
        mod.write_host_snapshot(old_snap, os.path.join(snaps_dir, "peer-a-old.json"), snaps_dir)
        new_snap = mod.build_host_snapshot("peer-a", ["cli"], peer_w, empty_w, s_this, e_this, s_prior, e_prior, generated_at=t0)
        new_path = mod.write_host_snapshot(new_snap, os.path.join(snaps_dir, "peer-a-new.json"), snaps_dir)
        # 3. Window mismatch (shifted 48h > 24h)
        skew_snap = mod.build_host_snapshot(
            "peer-skew", ["app"], peer_w, empty_w,
            s_this - timedelta(hours=48), e_this - timedelta(hours=48),
            s_prior - timedelta(hours=48), e_prior - timedelta(hours=48),
            generated_at=t0,
        )
        mod.write_host_snapshot(skew_snap, os.path.join(snaps_dir, "peer-skew.json"), snaps_dir)
        # 4. Invalid JSON
        with open(os.path.join(snaps_dir, "broken.json"), "w", encoding="utf-8") as f:
            f.write("{not valid")
        # 5. Invalid schema
        with open(os.path.join(snaps_dir, "bad-schema.json"), "w", encoding="utf-8") as f:
            json.dump({"schema_version": 2, "host_id": "x"}, f)
        # 6. Symlink
        os.symlink(new_path, os.path.join(snaps_dir, "link.json"))

        # Direct merge_windows check for exact weighted AST average, rates, and non-mutation of local_w
        local_models_before = copy.deepcopy(local_w["by_model"])
        local_surfaces_before = copy.deepcopy(local_w["by_surface"])
        local_cost_before = local_w["cost_usd"]
        merged = mod.merge_windows(local_w, [new_snap["this_week"]])
        self.assertEqual(local_w["by_model"], local_models_before)
        self.assertEqual(local_w["by_surface"], local_surfaces_before)
        self.assertEqual(local_w["cost_usd"], local_cost_before)
        self.assertEqual(merged["metrics"]["helium_turn_pct"], 75.0)
        self.assertEqual(merged["metrics"]["cost_per_priced_turn"], 1.875)
        self.assertEqual(merged["metrics"]["ast_graph_avg_score"], round(expected_ast_avg, 2))
        self.assertNotIn("peer-only-ws", merged["by_ws"])

        # CLI global run + --export-snapshot writes strictly LOCAL counts
        export_out = os.path.join(self.tmp.name, "exported_local.json")
        env = self._clean_cli_env(data_dir=self.data_dir)
        proc = subprocess.run(
            [
                sys.executable, SCRIPT_PATH,
                "--scope", "global", "--host-label", "host-local",
                "--since", "2026-12-10", "--until", "2026-12-13", "--tz", "UTC",
                "--snapshots-dir", snaps_dir, "--export-snapshot", export_out,
            ],
            env=env, capture_output=True, text=True, check=True,
        )
        out = proc.stdout
        self.assertIn("SCOPE\tmode=global\thost=host-local\t", out)
        self.assertIn("\tpeer_hosts=1\tskipped_peers=5\texcluded_nonlocal=0", out)
        self.assertIn("top_level_sessions\t4\t0\t+4", out)
        self.assertIn("est_cost_usd\t$7.50\t$0.00\t+$7.50", out)
        self.assertIn("cost_per_priced_turn\t$1.8750\tN/A\t—", out)
        self.assertIn("helium_turn_pct\t75.0%\tN/A\t—", out)
        self.assertIn(f"ast_graph_avg_score\t{expected_ast_avg:.1f}%\t", out)
        self.assertIn("=== BY_HOST_THIS_WEEK ===", out)
        for marker in (
            "host-local\tlocal\t",
            "host-local\tskipped:local_host\t",
            "peer-a\tmerged\tcli\t3\t3\t$4.50\t$1.5000\t100.0%\t",
            "peer-a\tskipped:duplicate_host\t",
            "peer-skew\tskipped:window_mismatch\t",
            "broken.json\tskipped:invalid_json\t",
            "bad-schema.json\tskipped:invalid_schema\t",
            "link.json\tskipped:symlink\t",
        ):
            self.assertIn(marker, out)
        self.assertNotIn("peer-only-ws", out)

        with open(export_out, encoding="utf-8") as f:
            exported = json.load(f)
        self.assertEqual(exported["this_week"]["counts"]["roots"], 1)
        self.assertEqual(exported["this_week"]["counts"]["turns"], 1)
        self.assertAlmostEqual(exported["this_week"]["counts"]["cost_usd"], 3.0, places=4)

        # --snapshot-14d combined with --scope global or --export-snapshot exits non-zero
        bad_g = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--snapshot-14d", "--scope", "global", "--tz", "UTC"],
            env=env, capture_output=True, text=True,
        )
        self.assertNotEqual(bad_g.returncode, 0)
        bad_e = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--snapshot-14d", "--export-snapshot", "--tz", "UTC"],
            env=env, capture_output=True, text=True,
        )
        self.assertNotEqual(bad_e.returncode, 0)

        # --scope global / --export-snapshot require --surface all; huge tolerance rejected
        no_data_env = self._clean_cli_env()
        for bad_args in (
            ["--scope", "global", "--surface", "cli", "--tz", "UTC"],
            ["--export-snapshot", "--surface", "cli", "--tz", "UTC"],
            ["--scope", "global", "--snapshot-tolerance-hours", "1e9", "--tz", "UTC"],
        ):
            r_bad = subprocess.run([sys.executable, SCRIPT_PATH] + bad_args, env=no_data_env, capture_output=True, text=True)
            self.assertNotEqual(r_bad.returncode, 0, bad_args)

        # Missing --snapshots-dir in global scope prints stderr note and shows local host only
        missing_snaps = os.path.join(self.tmp.name, "does_not_exist_snaps")
        miss_proc = subprocess.run(
            [
                sys.executable, SCRIPT_PATH,
                "--scope", "global", "--host-label", "host-local",
                "--since", "2026-12-10", "--until", "2026-12-13", "--tz", "UTC",
                "--snapshots-dir", missing_snaps,
            ],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("Snapshots directory not found", miss_proc.stderr)
        self.assertIn("top_level_sessions\t1\t0\t+1", miss_proc.stdout)

        # --snapshot-14d in laptop scope includes host_id, scope, surfaces
        ok_14 = subprocess.run(
            [sys.executable, SCRIPT_PATH, "--snapshot-14d", "--host-label", "host-local", "--tz", "UTC"],
            env=env, capture_output=True, text=True, check=True,
        )
        s14 = json.loads(ok_14.stdout)
        self.assertEqual(s14["host_id"], "host-local")
        self.assertEqual(s14["scope"], "laptop")
        self.assertIsInstance(s14["surfaces"], list)
        self.assertIn("metrics", s14)

    def test_snapshot_validation_edge_cases_and_tolerance_boundaries(self):
        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        now_utc = datetime(2026, 12, 14, 12, 0, 0, tzinfo=timezone.utc)
        s_this = datetime(2026, 12, 7, 0, 0, 0, tzinfo=timezone.utc)
        e_this = datetime(2026, 12, 14, 0, 0, 0, tzinfo=timezone.utc)
        s_prior = datetime(2026, 11, 30, 0, 0, 0, tzinfo=timezone.utc)
        e_prior = s_this
        empty_w = mod.aggregate_window([])

        def base_snap(hid, gen=now_utc, shift=timedelta(0), sf="all"):
            return mod.build_host_snapshot(
                hid, ["app"], empty_w, empty_w,
                s_this + shift, e_this + shift, s_prior + shift, e_prior + shift,
                generated_at=gen, surface_filter=sf,
            )

        snaps_dir = os.path.join(self.tmp.name, "val_snaps")
        os.makedirs(snaps_dir, exist_ok=True)

        def write_raw(fname, text):
            with open(os.path.join(snaps_dir, fname), "w", encoding="utf-8") as f:
                f.write(text)

        def write_obj(fname, obj):
            write_raw(fname, json.dumps(obj))

        # Invalid schema cases (NaN, Infinity, bool, negative, fractional, >1e12, start>=end, bad surface_filter)
        write_raw("nan.json", json.dumps(base_snap("h-nan")).replace('"cost_usd": 0.0', '"cost_usd": NaN', 1))
        write_raw("inf.json", json.dumps(base_snap("h-inf")).replace('"cost_usd": 0.0', '"cost_usd": Infinity', 1))
        s = base_snap("h-bool-int"); s["this_week"]["counts"]["roots"] = True; write_obj("bool-int.json", s)
        s = base_snap("h-bool-flt"); s["this_week"]["counts"]["cost_usd"] = True; write_obj("bool-flt.json", s)
        s = base_snap("h-neg"); s["this_week"]["counts"]["turns"] = -1; write_obj("neg.json", s)
        s = base_snap("h-frac-m")
        s["this_week"]["by_model"]["gemini-4-neon"] = {
            "sessions": 1, "turns": 1.5, "in": 1, "fresh": 1, "cache": 0, "out": 0, "cost_usd": 0.0, "priced": True,
        }
        write_obj("frac-m.json", s)
        s = base_snap("h-frac-s")
        s["this_week"]["by_surface"]["cli"] = {"sessions": 1.5, "children": 0, "turns": 1, "in": 1, "out": 0, "cost_usd": 0.0}
        write_obj("frac-s.json", s)
        s = base_snap("h-huge"); s["this_week"]["counts"]["cost_usd"] = 1e13; write_obj("huge.json", s)
        s = base_snap("h-range"); s["this_week"]["end_utc"] = s["this_week"]["start_utc"]; write_obj("range.json", s)
        s = base_snap("h-badsf"); s["surface_filter"] = 123; write_obj("badsf.json", s)

        # Surface mismatch
        write_obj("slice.json", base_snap("h-slice", sf="cli"))

        # Future timestamp (must not beat valid snapshot for same host_id)
        write_obj("dup-a-future.json", base_snap("dup-host", gen=now_utc + timedelta(hours=25)))
        write_obj("dup-b-valid.json", base_snap("dup-host", gen=now_utc))

        # Tolerance boundaries: exact 24h accepted, 24h + 1s rejected
        write_obj("tol-exact.json", base_snap("tol-exact", shift=timedelta(hours=24)))
        write_obj("tol-over.json", base_snap("tol-over", shift=timedelta(hours=24, seconds=1)))

        # Integer cap (> 10**15) -> invalid_schema
        s = base_snap("h-huge-int"); s["this_week"]["counts"]["turns"] = 10**16; write_obj("huge-int.json", s)

        # sanitize_tsv key collisions in by_model and by_surface -> invalid_schema
        s = base_snap("h-col-m")
        s["this_week"]["by_model"] = {
            "model\ta": {"sessions": 1, "turns": 1, "in": 1, "fresh": 1, "cache": 0, "out": 0, "cost_usd": 0.0, "priced": True},
            "model a": {"sessions": 1, "turns": 1, "in": 1, "fresh": 1, "cache": 0, "out": 0, "cost_usd": 0.0, "priced": True},
        }
        write_obj("col-m.json", s)
        s = base_snap("h-col-s")
        s["this_week"]["by_surface"] = {
            "cli\t1": {"sessions": 1, "children": 0, "turns": 1, "in": 1, "out": 0, "cost_usd": 0.0},
            "cli 1": {"sessions": 1, "children": 0, "turns": 1, "in": 1, "out": 0, "cost_usd": 0.0},
        }
        write_obj("col-s.json", s)

        # Duplicate raw JSON key inside by_model -> skipped:invalid_json
        dup_base = json.dumps(base_snap("h-dup-key"))
        dup_entry = '{"sessions":1,"turns":1,"in":1,"fresh":1,"cache":0,"out":0,"cost_usd":0.0,"priced":true}'
        write_raw("dup-key.json", dup_base.replace('"by_model": {}', f'"by_model": {{"m": {dup_entry}, "m": {dup_entry}}}', 1))

        # Deeply nested JSON -> RecursionError caught as invalid_json
        write_raw("deep.json", "[" * 100000)

        # Directory ending in .json -> silently skipped (not in peer_rows)
        os.makedirs(os.path.join(snaps_dir, "dir.json"))

        # FIFO named pipe -> skipped:unreadable without hanging
        has_fifo = hasattr(os, "mkfifo")
        if has_fifo:
            os.mkfifo(os.path.join(snaps_dir, "pipe.json"))

        # Too large (> 10 MB sparse file)
        with open(os.path.join(snaps_dir, "too-large.json"), "wb") as f:
            f.seek(10 * 1024 * 1024 + 1)
            f.write(b"\0")

        merged, rows = mod.load_peer_snapshots(
            snaps_dir, "local-host", s_this, e_this, s_prior, e_prior, tolerance_hours=24.0, now_utc=now_utc,
        )
        self.assertEqual({m["host_id"] for m in merged}, {"dup-host", "tol-exact"})
        statuses = [(r["host"], r["status"]) for r in rows]
        for expected in (
            ("h-nan", "skipped:invalid_schema"),
            ("h-inf", "skipped:invalid_schema"),
            ("h-bool-int", "skipped:invalid_schema"),
            ("h-bool-flt", "skipped:invalid_schema"),
            ("h-neg", "skipped:invalid_schema"),
            ("h-frac-m", "skipped:invalid_schema"),
            ("h-frac-s", "skipped:invalid_schema"),
            ("h-huge", "skipped:invalid_schema"),
            ("h-huge-int", "skipped:invalid_schema"),
            ("h-col-m", "skipped:invalid_schema"),
            ("h-col-s", "skipped:invalid_schema"),
            ("h-range", "skipped:invalid_schema"),
            ("h-badsf", "skipped:invalid_schema"),
            ("h-slice", "skipped:surface_mismatch"),
            ("dup-host", "skipped:future_timestamp"),
            ("dup-host", "merged"),
            ("tol-exact", "merged"),
            ("tol-over", "skipped:window_mismatch"),
            ("dup-key.json", "skipped:invalid_json"),
            ("deep.json", "skipped:invalid_json"),
            ("too-large.json", "skipped:too_large"),
        ):
            self.assertIn(expected, statuses)
        self.assertFalse(any(r["host"] == "dir.json" for r in rows))
        if has_fifo:
            self.assertIn(("pipe.json", "skipped:unreadable"), statuses)

    def test_install_sidecar_scope_and_surface_validation(self):
        fake_home = os.path.join(self.tmp.name, "inst_home")
        sidecar_dir = os.path.join(self.tmp.name, "inst_sidecar")
        os.makedirs(fake_home, exist_ok=True)
        env = self._clean_cli_env(home_dir=fake_home)

        proc = subprocess.run(
            [
                "bash", INSTALL_SCRIPT_PATH,
                "--sidecar-dir", sidecar_dir, "--tz", "UTC",
                "--scope", "global", "--surface", "all", "--force-sidecar-json",
            ],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("SCOPE=global, SURFACE=all", proc.stdout)
        sc_path = os.path.join(sidecar_dir, "sidecar.json")
        with open(sc_path, encoding="utf-8") as f:
            raw = f.read()
        sc = json.loads(raw)
        self.assertEqual(
            [(a["key"], a["string_arg"]["default_value"]) for a in sc["arguments"]],
            [("scope", "global"), ("surface", "all")],
        )
        for a in sc["arguments"]:
            self.assertNotIn("default", a["description"].lower())
        self.assertNotIn("{{", raw)
        self.assertIn('weekly_agent_report.sh" --scope ${scope} --surface ${surface}', sc["args"][-1])
        self.assertIn("Before running the command, verify that scope is strictly", sc["args"][-1])
        self.assertFalse(os.path.exists(os.path.join(fake_home, ".gemini", "config", "config.json")))

        # Passing --scope without --force-sidecar-json warns on stderr and keeps existing file
        warn_proc = subprocess.run(
            ["bash", INSTALL_SCRIPT_PATH, "--sidecar-dir", sidecar_dir, "--scope", "laptop"],
            env=env, capture_output=True, text=True, check=True,
        )
        self.assertIn("ignored without --force-sidecar-json", warn_proc.stderr)
        with open(sc_path, encoding="utf-8") as f:
            self.assertEqual(json.load(f)["arguments"][0]["string_arg"]["default_value"], "global")

        # Invalid --scope, --surface, and --scope global + --surface cli exit non-zero
        for bad_args in (
            ["--scope", "global", "--surface", "cli", "--force-sidecar-json"],
            ["--scope", "cloud", "--force-sidecar-json"],
            ["--surface", "web", "--force-sidecar-json"],
        ):
            r_bad = subprocess.run(
                ["bash", INSTALL_SCRIPT_PATH, "--sidecar-dir", sidecar_dir] + bad_args,
                env=env, capture_output=True, text=True,
            )
            self.assertNotEqual(r_bad.returncode, 0, bad_args)

    def test_lineage_surface_filter(self):
        fake_home = os.path.join(self.tmp.name, "lin_home")
        app_dir = os.path.join(fake_home, ".gemini", "antigravity")
        cli_dir = os.path.join(fake_home, ".gemini", "antigravity-cli")
        app_conn = self._init_surface_db(app_dir)
        cli_conn = self._init_surface_db(cli_dir)
        now = datetime(2026, 12, 15, 12, 0, 0, tzinfo=timezone.utc)
        change_ts = now - timedelta(days=2)

        def glob_tx(has_err):
            return [
                {
                    "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
                    "input_tokens": 5000, "cache_read_tokens": 0, "output_tokens": 500,
                    "tool_calls": [{"name": "run_command", "args": {"CommandLine": "ls *.missing"}}],
                },
                {"type": "TOOL_RESPONSE", "content": "zsh: no matches found: *.missing" if has_err else "ok", "exit_code": 1 if has_err else 0},
            ]

        try:
            for i in range(2):
                # cli improves: errors before, clean after
                write_session(cli_dir, cli_conn, f"cli-pre-{i}", change_ts - timedelta(hours=2 + i), "repo", glob_tx(True))
                write_session(cli_dir, cli_conn, f"cli-post-{i}", change_ts + timedelta(hours=2 + i), "repo", glob_tx(False))
                # app unchanged: errors before and after
                write_session(app_dir, app_conn, f"app-pre-{i}", change_ts - timedelta(hours=2 + i), "repo", glob_tx(True))
                write_session(app_dir, app_conn, f"app-post-{i}", change_ts + timedelta(hours=2 + i), "repo", glob_tx(True))
            app_conn.commit()
            cli_conn.commit()
        finally:
            app_conn.close()
            cli_conn.close()

        with open(self.ledger_path, "w", encoding="utf-8") as f:
            for surf in ("cli", "app", "web"):
                f.write(json.dumps({
                    "change_id": f"chg-{surf}",
                    "timestamp": change_ts.isoformat().replace("+00:00", "Z"),
                    "title": f"Glob fix on {surf}",
                    "surface_filter": surf,
                    "min_post_sessions": 2,
                    "primary_metrics": [{"metric": "zsh_glob_errors_per_100_cmds", "direction": "down", "min_effect": 10.0}],
                }) + "\n")

        mod = load_module(app_dir, self.ledger_path, home_dir=fake_home)
        evals = {ev["change_id"]: ev for ev in mod.evaluate_change_lineage(now, data_dirs=[("app", app_dir), ("cli", cli_dir)])}
        self.assertEqual(evals["chg-cli"]["pre_n"], 2)
        self.assertEqual(evals["chg-cli"]["post_n"], 2)
        self.assertEqual(evals["chg-cli"]["verdict"], "BENEFIT")
        self.assertEqual(evals["chg-app"]["pre_n"], 2)
        self.assertEqual(evals["chg-app"]["post_n"], 2)
        self.assertEqual(evals["chg-app"]["verdict"], "NEUTRAL")
        self.assertEqual(evals["chg-web"]["verdict"], "INVALID_ENTRY")
        self.assertIn("invalid surface_filter", evals["chg-web"]["details"])

    def test_lineage_symmetric_14d_post_window_excludes_later_drift(self):
        now = datetime(2026, 12, 28, 12, 0, 0, tzinfo=timezone.utc)
        change_ts = now - timedelta(days=20)

        def glob_tx(has_err):
            return [
                {
                    "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
                    "input_tokens": 5000, "cache_read_tokens": 0, "output_tokens": 500,
                    "tool_calls": [{"name": "run_command", "args": {"CommandLine": "ls *.missing"}}],
                },
                {"type": "TOOL_RESPONSE", "content": "zsh: no matches found: *.missing" if has_err else "ok", "exit_code": 1 if has_err else 0},
            ]

        # 2 pre-change sessions with errors, 3 post sessions inside +14d clean,
        # plus 5 unrelated sessions at +18d with errors (must be excluded by default 14d post-window)
        for i in range(2):
            write_session(self.data_dir, self.conn, f"sym-pre-{i}", change_ts - timedelta(days=2, hours=i), "repo", glob_tx(True))
        for i in range(3):
            write_session(self.data_dir, self.conn, f"sym-post-in-{i}", change_ts + timedelta(days=3, hours=i), "repo", glob_tx(False))
        for i in range(5):
            write_session(self.data_dir, self.conn, f"sym-post-late-{i}", change_ts + timedelta(days=18, hours=i), "repo", glob_tx(True))
        self.conn.commit()

        malformed_str = "bad\t\n" + ("x" * 90)
        with open(self.ledger_path, "w", encoding="utf-8") as f:
            for cid, extra in (
                ("chg-default-14d", {}),
                ("chg-custom-21d", {"post_window_days": 21}),
                ("chg-bad-days", {"post_window_days": -5}),
                ("chg-bool-days", {"post_window_days": True}),
                ("chg-malformed-str-days", {"post_window_days": malformed_str}),
            ):
                entry = {
                    "change_id": cid,
                    "timestamp": change_ts.isoformat().replace("+00:00", "Z"),
                    "title": f"Test {cid}",
                    "min_post_sessions": 3,
                    "primary_metrics": [{"metric": "zsh_glob_errors_per_100_cmds", "direction": "down", "min_effect": 10.0}],
                }
                entry.update(extra)
                f.write(json.dumps(entry) + "\n")

        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        evals = {ev["change_id"]: ev for ev in mod.evaluate_change_lineage(now)}
        self.assertEqual(evals["chg-default-14d"]["pre_n"], 2)
        self.assertEqual(evals["chg-default-14d"]["post_n"], 3)
        self.assertEqual(evals["chg-default-14d"]["verdict"], "BENEFIT")
        self.assertEqual(evals["chg-custom-21d"]["post_n"], 8)
        self.assertEqual(evals["chg-bad-days"]["verdict"], "INVALID_ENTRY")
        self.assertIn("invalid post_window_days", evals["chg-bad-days"]["details"])
        self.assertEqual(evals["chg-bool-days"]["verdict"], "INVALID_ENTRY")
        self.assertEqual(evals["chg-malformed-str-days"]["verdict"], "INVALID_ENTRY")
        malformed_details = evals["chg-malformed-str-days"]["details"]
        self.assertIn("invalid post_window_days", malformed_details)
        self.assertNotIn("\t", malformed_details)
        self.assertNotIn("\n", malformed_details)
        self.assertNotIn("\r", malformed_details)
        self.assertLessEqual(len(malformed_details), 120)
        self.assertNotIn("x" * 60, malformed_details)

    def test_host_id_recovery_concurrency_and_require_persistent(self):
        mod = load_module(self.data_dir, self.ledger_path, home_dir=self.home_dir)
        hid_re = re.compile(r"^host-[0-9a-f]{16}$")

        # Corrupt host_id file is atomically replaced and reused
        corrupt_p = os.path.join(self.tmp.name, "corrupt_dir", "host_id")
        os.makedirs(os.path.dirname(corrupt_p), exist_ok=True)
        with open(corrupt_p, "w", encoding="utf-8") as f:
            f.write("bad id!\n")
        recovered = mod.default_host_id(host_id_path=corrupt_p)
        self.assertRegex(recovered, hid_re)
        self.assertEqual(mod.default_host_id(host_id_path=corrupt_p), recovered)

        # Symlink at host_id is atomically replaced without modifying target
        victim = os.path.join(self.tmp.name, "victim.txt")
        with open(victim, "w", encoding="utf-8") as f:
            f.write("do-not-touch")
        sym_p = os.path.join(self.tmp.name, "sym_dir", "host_id")
        os.makedirs(os.path.dirname(sym_p), exist_ok=True)
        os.symlink(victim, sym_p)
        replaced = mod.default_host_id(host_id_path=sym_p)
        self.assertRegex(replaced, hid_re)
        self.assertFalse(os.path.islink(sym_p))
        self.assertEqual(mod.default_host_id(host_id_path=sym_p), replaced)
        with open(victim, encoding="utf-8") as f:
            self.assertEqual(f.read(), "do-not-touch")

        # Concurrent first-time creation yields a single persisted ID across all threads
        conc_p = os.path.join(self.tmp.name, "conc_dir", "host_id")
        with ThreadPoolExecutor(max_workers=8) as pool:
            ids = list(pool.map(lambda _: mod.default_host_id(host_id_path=conc_p), range(8)))
        self.assertEqual(len(set(ids)), 1)
        self.assertRegex(ids[0], hid_re)
        self.assertEqual(stat.S_IMODE(os.stat(conc_p).st_mode), 0o600)

        # require_persistent=True raises OSError when parent path is blocked by a regular file
        blocker = os.path.join(self.tmp.name, "blocker_file")
        with open(blocker, "w", encoding="utf-8") as f:
            f.write("x")
        blocked_p = os.path.join(blocker, "host_id")
        with self.assertRaises(OSError):
            mod.default_host_id(host_id_path=blocked_p, require_persistent=True)

        # CLI --export-snapshot exits non-zero cleanly (no traceback) when host_id cannot be persisted
        bad_home = os.path.join(self.tmp.name, "blocked_home")
        os.makedirs(bad_home, exist_ok=True)
        with open(os.path.join(bad_home, ".gemini"), "w", encoding="utf-8") as f:
            f.write("not a dir")
        env = self._clean_cli_env(home_dir=bad_home, data_dir=self.data_dir)
        bad = subprocess.run(
            [
                sys.executable, SCRIPT_PATH,
                "--since", "2026-12-10", "--until", "2026-12-12", "--tz", "UTC",
                "--export-snapshot", os.path.join(self.tmp.name, "out.json"),
            ],
            env=env, capture_output=True, text=True,
        )
        self.assertNotEqual(bad.returncode, 0)
        self.assertNotIn("Traceback", bad.stderr)
        self.assertIn("Cannot export snapshot without a persisted host ID", bad.stderr)


if __name__ == "__main__":
    unittest.main()
