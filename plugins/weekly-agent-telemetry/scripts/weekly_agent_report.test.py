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


if __name__ == "__main__":
    unittest.main()
