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


if __name__ == "__main__":
    unittest.main()
