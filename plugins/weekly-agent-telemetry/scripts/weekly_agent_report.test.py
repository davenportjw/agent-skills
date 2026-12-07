import importlib.util
import json
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone


SCRIPT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "weekly_agent_report.py")


def load_module(data_dir, ledger_path):
    os.environ["AGY_DATA_DIR"] = data_dir
    os.environ["AGY_TELEMETRY_LEDGER"] = ledger_path
    os.environ["AGY_TELEMETRY_TZ"] = "UTC"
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
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = self.tmp.name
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


if __name__ == "__main__":
    unittest.main()
