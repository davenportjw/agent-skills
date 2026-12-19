import importlib.util
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone


SCRIPT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "weekly_agent_report.py")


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
            for k in ("HOME", "AGY_DATA_DIR", "AGY_TELEMETRY_LEDGER", "AGY_TELEMETRY_TZ", "AGY_TELEMETRY_PRICING")
        }
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = self.tmp.name
        self.home_dir = os.path.join(self.tmp.name, "fake_home")
        os.makedirs(self.home_dir, exist_ok=True)
        os.environ["HOME"] = self.home_dir
        os.environ.pop("AGY_TELEMETRY_PRICING", None)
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


if __name__ == "__main__":
    unittest.main()
