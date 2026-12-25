import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-guardrails-test-"));
process.env.AGY_GUARDRAILS_STATE_DIR = path.join(tmpRoot, "state");
process.env.AGY_GUARDRAILS_LOG_DIR = path.join(tmpRoot, "logs");
process.env.AGY_QUOTA_STATE_PATH = path.join(tmpRoot, "quota-state.json");
process.env.AGY_QUOTA_SKIP_REFRESH = "1";

const {
  handlePreCommand,
  handlePreRead,
  handlePreEdit,
  handlePreSwarm,
  handlePostSwarm,
  handlePostEdit,
  handleSessionStart,
  handlePreInvocation,
  loadConfig,
} = await import("./guardrails.mjs");

test("blocks bare rg and rtk rg when rg is not installed, allows literal rg when installed", () => {
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "rg foo src/" } } }, { rgInstalled: false }).decision, "deny");
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "rtk rg foo src/" } } }, { rgInstalled: false }).decision, "deny");
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "cd repo && rg -n bar ." } } }, { rgInstalled: false }).decision, "deny");
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "echo 'never use rg'" } } }, { rgInstalled: false }).decision, "allow");
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "cat <<'EOF'\nrg foo\nEOF" } } }, { rgInstalled: false }).decision,
    "allow"
  );

  // On machines where rg IS installed, string-literal rg is allowed while structural regex rg is still blocked
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "rg 'Save fixture' src/" } } }, { rgInstalled: true }).decision, "allow");
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "rg 'function|class|interface' src/" } } }, { rgInstalled: true }).decision, "deny");
});

test("blocks sed -n on code files (including Godot .gd/.gdshader/.gdshaderinc), allows sed -n on non-code files", () => {
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '1,50p' src/renderer.ts" } } }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '10,40p' scripts/flight_controller.gd" } } }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '1,30p' shaders/sky.gdshader" } } }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '1,30p' shaders/noise.gdshaderinc" } } }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '1,20p' README.md" } } }).decision,
    "allow"
  );
});

test("blocks structural regex grep on code (including GDScript declarations), allows string literal grep and non-code grep", () => {
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rnE 'function|class|interface' src/" } },
    }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn 'export function ' src/app.ts" } },
    }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn 'static func ' scripts/flight.gd" } },
    }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn 'class_name ' scripts/" } },
    }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn '^signal ' --include='*.gd' scripts/" } },
    }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn '^signal altitude_changed(' scripts/hud.gd" } },
    }).decision,
    "deny"
  );
  // Regression guard: string-literal grep for "signal " (e.g., JS AbortSignal) must NOT be blocked
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn 'signal ' src/fetch.ts || true" } },
    }).decision,
    "allow"
  );
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn --include='*.ts' 'Save test fixture' src/ || true" } },
    }).decision,
    "allow"
  );
  assert.equal(
    handlePreCommand({
      toolCall: { args: { CommandLine: "grep -rn 'class ' docs/notes.md || true" } },
    }).decision,
    "allow"
  );
});

test("auto-quarantines un-redirected flutter/godot commands (including after cd &&), blocks chained ast-graph outlines, skips rtk-covered and redirected commands", () => {
  const res = handlePreCommand({ toolCall: { args: { CommandLine: "flutter test" } } });
  assert.equal(res.decision, "allow");
  assert.match(res.overwrite?.CommandLine || "", /tail -n 120/);

  const cdGodot = handlePreCommand({
    toolCall: { args: { CommandLine: "cd /repo/.worktrees/foo && node tools/run-godot-bounded.mjs --timeout 60 -- --headless -s test.gd" } },
  });
  assert.equal(cdGodot.decision, "allow");
  assert.match(cdGodot.overwrite?.CommandLine || "", /tail -n 120/);

  const multilineComment = handlePreCommand({
    toolCall: { args: { CommandLine: "cd /repo\ngodot --headless --quit # smoke check" } },
  });
  assert.equal(multilineComment.decision, "allow");
  assert.match(multilineComment.overwrite?.CommandLine || "", /# smoke check\n\}/);

  // Backgrounded `&` commands must NOT be wrapped (would break bash syntax or trap background job)
  const bgGodot = handlePreCommand({
    toolCall: { args: { CommandLine: "cd /repo && godot --headless --path . &" } },
  });
  assert.equal(bgGodot.decision, "allow");
  assert.equal(bgGodot.overwrite, undefined);

  const pipedGodot = handlePreCommand({
    toolCall: { args: { CommandLine: "cd /repo && node tools/run-godot-bounded.mjs --timeout 60 -- -s test.gd | tail -n 40" } },
  });
  assert.equal(pipedGodot.decision, "allow");
  assert.equal(pipedGodot.overwrite, undefined);

  const chainedOutlines = handlePreCommand({
    toolCall: {
      args: {
        CommandLine:
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline a.gd --workspace /repo && " +
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline b.gd --workspace /repo",
      },
    },
  });
  assert.equal(chainedOutlines.decision, "deny");
  assert.match(chainedOutlines.reason, /Batch targets in ONE call/);

  // Different ast-graph subcommands (symbol && refs && tests) and `||` CLI path fallbacks must be allowed
  const distinctSubcmds = handlePreCommand({
    toolCall: {
      args: {
        CommandLine:
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js symbol foo --workspace /repo && " +
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js refs foo --workspace /repo && " +
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js tests foo --workspace /repo",
      },
    },
  });
  assert.equal(distinctSubcmds.decision, "allow");

  const fallbackOr = handlePreCommand({
    toolCall: {
      args: {
        CommandLine:
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline a.gd --workspace /repo || " +
          "node ./plugins/ast-graph/dist/cli.js outline a.gd --workspace /repo",
      },
    },
  });
  assert.equal(fallbackOr.decision, "allow");

  const disabledChained = handlePreCommand(
    {
      toolCall: {
        args: {
          CommandLine:
            "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline a.gd --workspace /repo && " +
            "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline b.gd --workspace /repo",
        },
      },
    },
    { config: { ...loadConfig(), disableChecks: ["chained-ast"] } }
  );
  assert.equal(disabledChained.decision, "allow");

  // Disabling log-quarantine alone must NOT disable chained-ast
  const logQuarantineOffOnly = handlePreCommand(
    {
      toolCall: {
        args: {
          CommandLine:
            "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline a.gd --workspace /repo && " +
            "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline b.gd --workspace /repo",
        },
      },
    },
    { config: { ...loadConfig(), disableChecks: ["log-quarantine"] } }
  );
  assert.equal(logQuarantineOffOnly.decision, "deny");

  const batchedOutline = handlePreCommand({
    toolCall: {
      args: {
        CommandLine: "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline a.gd b.gd --workspace /repo",
      },
    },
  });
  assert.equal(batchedOutline.decision, "allow");

  const distinctFilterOutlines = handlePreCommand({
    toolCall: {
      args: {
        CommandLine:
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline a.gd --filter foo --workspace /repo && " +
          "node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline b.gd --filter bar --workspace /repo",
      },
    },
  });
  assert.equal(distinctFilterOutlines.decision, "allow");

  const redir = handlePreCommand({ toolCall: { args: { CommandLine: "flutter test > /tmp/ft.log 2>&1" } } });
  assert.equal(redir.decision, "allow");
  assert.equal(redir.overwrite, undefined);

  const vitest = handlePreCommand({ toolCall: { args: { CommandLine: "npx vitest run" } } });
  assert.equal(vitest.decision, "allow");
  assert.equal(vitest.overwrite, undefined);
});

test("read_file micro-loop allows 2 nearby slices untouched, auto-expands 3rd nearby slice capped at EOF, leaves distant reads unexpanded, and denies when autoExpandMicroLoop=false", () => {
  // (a) Real 450-line file on disk: slices #1 and #2 untouched, slice #3 auto-expands capped to 450
  const cid = "conv-micro-loop-eof";
  const fp = path.join(tmpRoot, "sceneRenderer.ts");
  fs.writeFileSync(
    fp,
    Array.from({ length: 450 }, (_, idx) => `export const line_${idx + 1} = ${idx + 1};`).join("\n") + "\n",
    "utf8"
  );

  const first = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 100 } } });
  assert.equal(first.decision, "allow");
  assert.equal(first.overwrite, undefined);

  const second = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 101, EndLine: 200 } } });
  assert.equal(second.decision, "allow");
  assert.equal(second.overwrite, undefined);

  const third = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 201, EndLine: 300 } } });
  assert.equal(third.decision, "allow");
  assert.deepEqual(third.overwrite, { StartLine: 201, EndLine: 450 });
  assert.match(third.reason, /Auto-expanded adjacent small read slice to 250 contiguous lines/);

  // Reading up to EOF already (EndLine === totalLines) omits redundant overwrite
  const atEof = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 301, EndLine: 450 } } });
  assert.equal(atEof.decision, "allow");
  assert.equal(atEof.overwrite, undefined);

  handlePostEdit({ conversationId: cid, toolCall: { args: { Path: fp } } });
  const afterEdit = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 100 } } });
  assert.equal(afterEdit.decision, "allow");
  assert.equal(afterEdit.overwrite, undefined);

  // (b) Recording original requested span ensures a distant read L300-320 after L1-20 + L21-40 + L41-60 is NOT expanded
  const cidDistantAfterExpand = "conv-distant-after-expand";
  const virtualLongFile = "/tmp/fake/nonexistent-2000-line-monolith.ts";
  assert.equal(handlePreRead({ conversationId: cidDistantAfterExpand, toolCall: { args: { Path: virtualLongFile, StartLine: 1, EndLine: 20 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidDistantAfterExpand, toolCall: { args: { Path: virtualLongFile, StartLine: 21, EndLine: 40 } } }).overwrite, undefined);
  const expandedThird = handlePreRead({ conversationId: cidDistantAfterExpand, toolCall: { args: { Path: virtualLongFile, StartLine: 41, EndLine: 60 } } });
  assert.deepEqual(expandedThird.overwrite, { StartLine: 41, EndLine: 740 });
  const distantFourth = handlePreRead({ conversationId: cidDistantAfterExpand, toolCall: { args: { Path: virtualLongFile, StartLine: 300, EndLine: 320 } } });
  assert.equal(distantFourth.decision, "allow");
  assert.equal(distantFourth.overwrite, undefined);

  // (c) Jumping 4th small read on an unedited code monolith auto-expands to 700 lines, and repeated reads of already-covered spans emit DUPLICATE READ notice
  const cidJump = "conv-jumping-code-monolith";
  const gdFile = "/tmp/fake/monolith_stage.gd";
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 1, EndLine: 100 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 300, EndLine: 400 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 600, EndLine: 700 } } }).overwrite, undefined);
  const jumpFourth = handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 900, EndLine: 1000 } } });
  assert.deepEqual(jumpFourth.overwrite, { StartLine: 900, EndLine: 1599 });
  // Two duplicate reads of already-covered spans (L10-50 and L950-990) trigger DUPLICATE READ advisory on PreInvocation
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 10, EndLine: 50 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 950, EndLine: 990 } } }).overwrite, undefined);
  const dupNotice = handlePreInvocation({ conversationId: cidJump, invocationNum: 5, transcriptPath: "" });
  assert.match(dupNotice.injectSteps?.[0]?.systemMessage?.systemMessage || "", /DUPLICATE READ/);

  // (d) 46KB byte-cap awareness: reading lines past the 46KB truncation point of an earlier read must NOT trigger DUPLICATE READ
  const cidCap = "conv-byte-cap";
  const bigLineFile = path.join(tmpRoot, "wide_lines.ts");
  fs.writeFileSync(bigLineFile, Array.from({ length: 120 }, (_, i) => `const l${i} = "${"x".repeat(900)}";`).join("\n") + "\n", "utf8");
  assert.equal(handlePreRead({ conversationId: cidCap, toolCall: { args: { Path: bigLineFile, StartLine: 1, EndLine: 120 } } }).overwrite, undefined);
  // Lines 80-100 were past the 46KB cutoff (~50 lines), so reading them twice must NOT fire DUPLICATE READ on the 1st read
  assert.equal(handlePreRead({ conversationId: cidCap, toolCall: { args: { Path: bigLineFile, StartLine: 80, EndLine: 100 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidCap, toolCall: { args: { Path: bigLineFile, StartLine: 101, EndLine: 120 } } }).overwrite, undefined);
  const capNotice = handlePreInvocation({ conversationId: cidCap, invocationNum: 3, transcriptPath: "" });
  assert.doesNotMatch(capNotice.injectSteps?.[0]?.systemMessage?.systemMessage || "", /DUPLICATE READ/);

  // (e) 4 genuinely distant symbol lookups (>400 lines apart) remain untouched
  const cidFar4 = "conv-far-4-symbols";
  const farFile = "/tmp/fake/far_symbols.gd";
  assert.equal(handlePreRead({ conversationId: cidFar4, toolCall: { args: { Path: farFile, StartLine: 10, EndLine: 40 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidFar4, toolCall: { args: { Path: farFile, StartLine: 600, EndLine: 630 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidFar4, toolCall: { args: { Path: farFile, StartLine: 1200, EndLine: 1230 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidFar4, toolCall: { args: { Path: farFile, StartLine: 1800, EndLine: 1830 } } }).overwrite, undefined);

  // Legacy deny mode remains available when autoExpandMicroLoop: false
  const denyCfg = { ...loadConfig(), autoExpandMicroLoop: false };
  const cidDeny = "conv-micro-loop-deny";
  assert.equal(handlePreRead({ conversationId: cidDeny, toolCall: { args: { Path: virtualLongFile, StartLine: 1, EndLine: 200 } } }, { config: denyCfg }).decision, "allow");
  assert.equal(handlePreRead({ conversationId: cidDeny, toolCall: { args: { Path: virtualLongFile, StartLine: 201, EndLine: 400 } } }, { config: denyCfg }).decision, "allow");
  const denied = handlePreRead({ conversationId: cidDeny, toolCall: { args: { Path: virtualLongFile, StartLine: 401, EndLine: 600 } } }, { config: denyCfg });
  assert.equal(denied.decision, "deny");
  assert.match(denied.reason, /StartLine=401, EndLine=1200/);
  assert.equal(handlePreRead({ conversationId: cidDeny, toolCall: { args: { Path: virtualLongFile, StartLine: 401, EndLine: 600 } } }, { config: denyCfg }).decision, "allow");
});

test("PreInvocation stays silent at 150K-379K, fires non-blocking 380K/420K boundary advisories once per threshold, and keeps log-quarantine & swarm-polling alerts", () => {
  const cid = "conv-pre-inv";
  const txPath = path.join(tmpRoot, "transcript.jsonl");

  // 220K turn alone must NOT fire any context halt or alert
  fs.writeFileSync(
    txPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 215000, tool_calls: [{ name: "edit_file" }] }) + "\n",
    "utf8"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 8, transcriptPath: txPath }).injectSteps, undefined);

  const lines = [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 380000, tool_calls: [{ name: "read_board" }] }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 381000, tool_calls: [{ name: "read_board" }] }),
    JSON.stringify({ type: "TOOL_RESPONSE", content: "... The tool's output was truncated ..." }),
  ];
  fs.writeFileSync(txPath, lines.join("\n") + "\n", "utf8");

  const first = handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath });
  const msg1 = first.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(msg1, /CONTEXT 386K >= 380K/);
  assert.match(msg1, /Boundary advisory only — do NOT stop or interrupt active work/);
  assert.doesNotMatch(msg1, /STOP launching/);
  assert.match(msg1, /LOG QUARANTINE/);
  assert.match(msg1, /SWARM POLLING/);

  const second = handlePreInvocation({ conversationId: cid, invocationNum: 11, transcriptPath: txPath });
  assert.equal(second.injectSteps, undefined);

  fs.appendFileSync(
    txPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 6000, cache_read_tokens: 420000, tool_calls: [{ name: "edit_file" }] }) + "\n"
  );
  const third = handlePreInvocation({ conversationId: cid, invocationNum: 12, transcriptPath: txPath });
  const msg3 = third.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(msg3, /CONTEXT 426K >= 420K/);
  assert.match(msg3, /High-context boundary advisory — do NOT halt or pause active work mid-task/);
  assert.doesNotMatch(msg3, /STOP launching/);

  // Default ctxRepeatStep is 0 (no repeat nagging on continuous runs to native auto-compaction)
  fs.appendFileSync(
    txPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 6000, cache_read_tokens: 480000, tool_calls: [{ name: "edit_file" }] }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 13, transcriptPath: txPath }).injectSteps, undefined);
});

test("local override config file customizes thresholds and blocked executables without repo edits", () => {
  const cfgPath = path.join(tmpRoot, "agent-guardrails.local.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      ctxSoftLimit: 120000,
      blockedExecutables: ["danger-cli"],
      extraVerbosePrefixes: ["bazel test"],
      disableChecks: ["sed-code"],
    }),
    "utf8"
  );
  process.env.AGY_GUARDRAILS_CONFIG = cfgPath;
  const cfg = loadConfig();
  assert.equal(cfg.ctxSoftLimit, 120000);

  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "danger-cli --apply" } } }, { config: cfg }).decision, "deny");
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '1,10p' src/app.ts" } } }, { config: cfg }).decision, "allow");
  assert.equal(handlePreCommand({ toolCall: { args: { CommandLine: "bazel test //..." } } }, { config: cfg }).overwrite?.CommandLine.includes("tail -n 120"), true);
  delete process.env.AGY_GUARDRAILS_CONFIG;
});

test("distant symbol reads are allowed while contiguous micro-slicing is denied, and chained node -e && rg is blocked", () => {
  const cid = "conv-distant-symbols";
  const fp = "/tmp/fake/symbols.ts";
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 10, EndLine: 40 } } }).decision, "allow");
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 300, EndLine: 330 } } }).decision, "allow");
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 900, EndLine: 960 } } }).decision, "allow");

  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "node -e '1+1' && rg foo src/" } } }, { rgInstalled: false }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sudo rg foo src/" } } }, { rgInstalled: false }).decision,
    "deny"
  );
});

test("CLI entry point works from paths with spaces and via symlinks", () => {
  const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
  const scriptSrc = path.join(scriptsDir, "guardrails.mjs");
  const quotaSrc = path.join(scriptsDir, "quota-governor.mjs");
  const spacedDir = path.join(tmpRoot, "My Repos", "agent-guardrails");
  fs.mkdirSync(spacedDir, { recursive: true });
  const copied = path.join(spacedDir, "guardrails.mjs");
  fs.copyFileSync(scriptSrc, copied);
  fs.copyFileSync(quotaSrc, path.join(spacedDir, "quota-governor.mjs"));
  const linkPath = path.join(tmpRoot, "linked-guardrails.mjs");
  fs.symlinkSync(copied, linkPath);

  const payload = JSON.stringify({ toolCall: { args: { CommandLine: "sed -n '1,10p' src/app.ts" } } });
  for (const target of [copied, linkPath]) {
    const out = execFileSync(process.execPath, ["--no-warnings", target, "pre-command"], {
      input: payload,
      encoding: "utf8",
    });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.decision, "deny");
  }
});

test("PreInvocation resets context and read-file latches after CHECKPOINT without false-alerting on CHECKPOINT's pre-compaction tokens", () => {
  const cid = "conv-compact-reset";
  const txPath = path.join(tmpRoot, "transcript-compact-reset.jsonl");
  const fp = "/tmp/fake/postCompact.ts";

  // Build up 3 pre-compaction reads (including micro-slices) + 380K/420K advisories
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 200 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 201, EndLine: 400 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 401, EndLine: 500 } } }).overwrite?.EndLine, 1100);

  fs.writeFileSync(
    txPath,
    [
      JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 381000 }),
      JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 421000 }),
    ].join("\n") + "\n",
    "utf8"
  );
  const w1 = handlePreInvocation({ conversationId: cid, invocationNum: 15, transcriptPath: txPath });
  assert.match(w1.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 426K >= 420K/);

  // Real Antigravity CHECKPOINT carries the *pre-compaction* token counts used to write the summary
  fs.appendFileSync(
    txPath,
    [
      JSON.stringify({ step_index: 16, type: "USER_INPUT", content: "<USER_REQUEST>/compact</USER_REQUEST>" }),
      JSON.stringify({
        step_index: 17,
        type: "CHECKPOINT",
        created_at: "2026-12-12T04:07:35Z",
        input_tokens: 2077,
        cache_read_tokens: 508590,
        output_tokens: 5082,
        content: "# Resuming from a compaction\n...",
      }),
      JSON.stringify({ step_index: 18, type: "USER_INPUT", content: "<USER_REQUEST>continue</USER_REQUEST>" }),
    ].join("\n") + "\n"
  );

  // Turn 1 right after CHECKPOINT (no post-checkpoint PLANNER_RESPONSE yet): must NOT fire on CHECKPOINT's 511K tokens
  const afterCkpt1 = handlePreInvocation({ conversationId: cid, invocationNum: 18, transcriptPath: txPath });
  assert.equal(afterCkpt1.injectSteps, undefined);

  // Pre-compaction smallSlices/nudgedMicroLoop cleared after CHECKPOINT, WHILE totalReads (3 -> 4) survives compaction!
  const postCkptRead = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 401, EndLine: 600 } } });
  assert.equal(postCkptRead.decision, "allow");
  assert.equal(postCkptRead.overwrite, undefined);

  // Turn 2 after compaction sits at 31K -> flushes the HOT FILE RE-READ notice (4th unedited read across compaction), no false context warning
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 19, type: "PLANNER_RESPONSE", input_tokens: 31500, cache_read_tokens: 0 }) + "\n"
  );
  const turn2 = handlePreInvocation({ conversationId: cid, invocationNum: 19, transcriptPath: txPath });
  const turn2Msg = turn2.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(turn2Msg, /HOT FILE RE-READ.*postCompact\.ts 4 times/);
  assert.doesNotMatch(turn2Msg, /CONTEXT/);

  // Re-climbing past 380K in the new cycle MUST advise again
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 45, type: "PLANNER_RESPONSE", input_tokens: 3500, cache_read_tokens: 380500 }) + "\n"
  );
  const w2 = handlePreInvocation({ conversationId: cid, invocationNum: 45, transcriptPath: txPath });
  assert.match(w2.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 384K >= 380K/);

  // Same cycle stays one-shot until 420K
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 46, transcriptPath: txPath }).injectSteps, undefined);

  // Re-climbing past 420K in the new cycle MUST advise again
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 55, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 421000 }) + "\n"
  );
  const w3 = handlePreInvocation({ conversationId: cid, invocationNum: 55, transcriptPath: txPath });
  assert.match(w3.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 425K >= 420K/);

  // A second compaction resets cleanly again
  fs.appendFileSync(
    txPath,
    JSON.stringify({
      step_index: 56,
      type: "CHECKPOINT",
      created_at: "2026-12-12T05:00:00Z",
      input_tokens: 2000,
      cache_read_tokens: 432000,
      output_tokens: 4900,
      content: "# Resuming from a compaction\n...",
    }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 57, transcriptPath: txPath }).injectSteps, undefined);
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 80, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 382000 }) + "\n"
  );
  const w4 = handlePreInvocation({ conversationId: cid, invocationNum: 80, transcriptPath: txPath });
  assert.match(w4.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 386K >= 380K/);
});

test("PreInvocation resets latches on genuine <100K drop even if CHECKPOINT scrolled past tail, without flapping on minor dips", () => {
  const cid = "conv-hysteresis-reset";
  const txPath = path.join(tmpRoot, "transcript-hysteresis.jsonl");

  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 382000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 386K >= 380K/
  );

  // Minor dip to 365K and back to 388K must NOT re-fire
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 11, type: "PLANNER_RESPONSE", input_tokens: 3000, cache_read_tokens: 362000 }) + "\n",
    "utf8"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 11, transcriptPath: txPath }).injectSteps, undefined);
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 12, type: "PLANNER_RESPONSE", input_tokens: 3000, cache_read_tokens: 385000 }) + "\n",
    "utf8"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 12, transcriptPath: txPath }).injectSteps, undefined);

  // Genuine drop to 32K (no CHECKPOINT present in tail) resets latches
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 25, type: "PLANNER_RESPONSE", input_tokens: 32000, cache_read_tokens: 0 }) + "\n",
    "utf8"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 25, transcriptPath: txPath }).injectSteps, undefined);

  // Subsequent re-climb to 385K fires again
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 40, type: "PLANNER_RESPONSE", input_tokens: 3000, cache_read_tokens: 382000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 40, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 385K >= 380K/
  );
});

test("PreInvocation defaults ctxRepeatStep to 0, supports opt-in repeat advisories without STOP directive, and ignores stale 150K/185K state latches", () => {
  const cid = "conv-escalate";
  const txPath = path.join(tmpRoot, "transcript-escalate.jsonl");
  assert.equal(loadConfig().ctxSoftLimit, 380000);
  assert.equal(loadConfig().ctxHardLimit, 420000);
  assert.equal(loadConfig().ctxRepeatStep, 0);

  const cfgRepeat = { ...loadConfig(), ctxRepeatStep: 35000 };

  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 421000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath }, { config: cfgRepeat }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 426K >= 420K.*High-context boundary advisory/
  );

  // 450K is below 426K + 35K (461K) -> silent
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 445000 }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 15, transcriptPath: txPath }, { config: cfgRepeat }).injectSteps, undefined);

  // 462K crosses 461K -> opt-in non-blocking follow-up advisory fires once
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 18, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 457000 }) + "\n"
  );
  const escMsg = handlePreInvocation({ conversationId: cid, invocationNum: 18, transcriptPath: txPath }, { config: cfgRepeat }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(escMsg, /CONTEXT 462K.*High-context advisory \(above 420K\)/);
  assert.doesNotMatch(escMsg, /STOP launching/);
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 19, transcriptPath: txPath }, { config: cfgRepeat }).injectSteps, undefined);

  // Stale old 150K/185K state file (ctx185Warned=true, nextCtxWarnAt=220000) must NOT fire a phantom nudge at 225K
  const cidStale185 = "conv-stale-185-state";
  fs.writeFileSync(
    path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cidStale185}.json`),
    JSON.stringify({ files: {}, pendingNotices: [], ctx150Warned: true, ctx185Warned: true, nextCtxWarnAt: 220000, lastTruncWarnInv: -10, lastPollWarnInv: -10 }),
    "utf8"
  );
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 20, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 220000 }) + "\n",
    "utf8"
  );
  assert.equal(handlePreInvocation({ conversationId: cidStale185, invocationNum: 20, transcriptPath: txPath }, { config: cfgRepeat }).injectSteps, undefined);

  // Partial new state file (ctxHardWarned=true without nextCtxWarnAt) escalates cleanly at ctxHardLimit + ctxRepeatStep (455K) when opt-in repeat is enabled
  const cidPartial = "conv-partial-state";
  fs.writeFileSync(
    path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cidPartial}.json`),
    JSON.stringify({ files: {}, pendingNotices: [], ctxSoftWarned: true, ctxHardWarned: true, lastTruncWarnInv: -10, lastPollWarnInv: -10 }),
    "utf8"
  );
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 21, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 452000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cidPartial, invocationNum: 21, transcriptPath: txPath }, { config: cfgRepeat }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 457K.*High-context advisory \(above 420K\)/
  );
});

test("CHECKPOINT isolates log-quarantine and swarm-polling scans from pre-compaction turns", () => {
  const cid = "conv-ckpt-isolation";
  const txPath = path.join(tmpRoot, "transcript-ckpt-iso.jsonl");

  fs.writeFileSync(
    txPath,
    [
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 1000, cache_read_tokens: 40000, tool_calls: [{ name: "read_board" }] }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", input_tokens: 1000, cache_read_tokens: 41000, tool_calls: [{ name: "read_board" }] }),
      JSON.stringify({ step_index: 3, type: "TOOL_RESPONSE", content: "... The tool's output was truncated ..." }),
      JSON.stringify({ step_index: 4, type: "CHECKPOINT", created_at: "2026-12-12T06:00:00Z", input_tokens: 2000, cache_read_tokens: 200000 }),
    ].join("\n") + "\n",
    "utf8"
  );

  const res = handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath });
  assert.equal(res.injectSteps, undefined);
});

test("pre-swarm rewrites invoke_subagent Model: 'pro' to 'inherit', injects [SUBAGENT HYGIENE] for self subagents, and leaves research untouched", () => {
  const rewritten = handlePreSwarm({
    toolCall: {
      name: "invoke_subagent",
      args: { TypeName: "self", Role: "Backend Fixer", Model: "Pro", Prompt: "Fix tests" },
    },
  });
  assert.equal(rewritten.decision, "allow");
  assert.match(rewritten.reason, /Rewrote Model: 'pro' to 'inherit'/);
  assert.equal(rewritten.overwrite?.Model, "inherit");
  assert.match(rewritten.overwrite?.Prompt || "", /\[SUBAGENT HYGIENE\]/);
  assert.match(rewritten.overwrite?.Prompt || "", /<=800 contiguous lines|800 contiguous lines/);

  // Idempotent when [SUBAGENT HYGIENE] already present
  const idempotent = handlePreSwarm({
    toolCall: {
      name: "invoke_subagent",
      args: { TypeName: "self", Role: "Backend Fixer", Model: "inherit", Prompt: rewritten.overwrite.Prompt },
    },
  });
  assert.equal(idempotent.decision, "allow");
  assert.equal(idempotent.overwrite, undefined);

  const allowedBrowser = handlePreSwarm({
    toolCall: {
      name: "invoke_subagent",
      args: { TypeName: "browser", Role: "UI Checker", Model: "flash", Prompt: "Open page" },
    },
  });
  assert.equal(allowedBrowser.decision, "allow");
  assert.equal(allowedBrowser.overwrite, undefined);

  const appTx = "/Users/example/.gemini/antigravity/brain/abc/transcript.jsonl";
  const pinnedResearch = handlePreSwarm({
    transcriptPath: appTx,
    toolCall: {
      name: "invoke_subagent",
      args: { TypeName: "research", Role: "Log Triager", Model: "flash", Prompt: "Summarize log" },
    },
  });
  assert.equal(pinnedResearch.decision, "allow");
  assert.deepEqual(pinnedResearch.overwrite, { Model: "Gemini Helium (Low)" });
});

test("pre-swarm validates swarm add worker names (chars, reserved names, 24-char & sharded length limits) with clean suggested slugs", () => {
  // Reserved names
  for (const bad of ["all", "coordinator", "coordinator-helper"]) {
    const r = handlePreSwarm({
      toolCall: { name: "swarm", args: { action: "add", name: bad, brief: "Do work" } },
    });
    assert.equal(r.decision, "deny");
    assert.match(r.reason, /reserved/);
  }

  // Invalid uppercase / trailing punctuation -> clean trimmed slug ("UI Builder!" -> "ui-builder")
  const upper = handlePreSwarm({
    toolCall: { name: "swarm", args: { action: "add", name: "UI Builder!", brief: "Do work" } },
  });
  assert.equal(upper.decision, "deny");
  assert.match(upper.reason, /"ui-builder"/);

  // Too long unsharded (>24)
  const longUnsharded = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: { action: "add", name: "frontend-architecture-reviewer", brief: "Review UI" },
    },
  });
  assert.equal(longUnsharded.decision, "deny");
  assert.match(longUnsharded.reason, /<=24-char slug such as "frontend-architecture-re"/);

  // Sharded via n: 4 -> suffix "-4" (len 2) -> max base len 22
  const exact24WithShards = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: { action: "add", name: "sharded-screenshot-rater", n: 4, brief: "Rate captures" },
    },
  });
  assert.equal(exact24WithShards.decision, "deny");
  assert.match(exact24WithShards.reason, /max 22 chars.*"-4".*"sharded-screenshot-rat"/);

  // Sharded via 12 tasks -> suffix "-12" (len 3) -> max base len 21
  const tasks12 = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: {
        action: "add",
        name: "sharded-module-auditor", // 22 chars > 21
        tasks: Array.from({ length: 12 }, (_, i) => `mod-${i}`),
        brief: "Audit slice",
      },
    },
  });
  assert.equal(tasks12.decision, "deny");
  assert.match(tasks12.reason, /max 21 chars.*"-12".*"sharded-module-audito"/);
});

test("pre-swarm normalizes known display models (with or without parens), distinguishes monitors vs builders, and composes ast-graph CLI into worker hygiene", () => {
  // 1. Monitor names (monitor, monitor-2, monitor-r3) & positive role assignment -> gemini-helium-low + monitor hygiene
  for (const monName of ["monitor", "monitor-2", "monitor-r3"]) {
    const mon = handlePreSwarm({
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: monName,
          model: "Gemini 4 Neon (XHigh)",
          brief: "You are the swarm monitor. Watch the board.",
        },
      },
    });
    assert.equal(mon.decision, "allow");
    assert.equal(mon.overwrite?.model, "gemini-helium-low");
    assert.match(mon.overwrite?.brief || "", /\[SWARM MONITOR HYGIENE\] Schedule at most ONE cron job/);
  }

  // False-positive guard: "monitor-dashboard" and "Do not load the swarm_monitor skill." are BUILDERS, not monitors!
  const monDashboard = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: {
        action: "add",
        name: "monitor-dashboard",
        brief: "Build UI. Do not load the swarm_monitor skill.",
      },
    },
  });
  assert.equal(monDashboard.decision, "allow");
  assert.equal(monDashboard.overwrite?.model, "gemini-helium-medium");
  assert.match(monDashboard.overwrite?.brief || "", /\[SWARM WORKER HYGIENE\]/);
  assert.match(monDashboard.overwrite?.brief || "", /ast-graph\/dist\/cli\.js/);
  assert.doesNotMatch(monDashboard.overwrite?.brief || "", /\[SWARM MONITOR HYGIENE\]/);

  // Idempotent when monitor hygiene already present & model is already gemini-helium-low
  const monClean = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: {
        action: "add",
        name: "monitor-1",
        model: "gemini-helium-low",
        brief: "Role: Swarm Monitor\n\n[SWARM MONITOR HYGIENE] Schedule at most ONE cron job (check manage_task list first; never stack duplicate crons) and cancel/exit cleanly once active workers finish.",
      },
    },
  });
  assert.equal(monClean.decision, "allow");
  assert.equal(monClean.overwrite, undefined);

  // Monitor using "flash" alias or GPT-6.2 Sol gets repinned to gemini-helium-low
  const monSol = handlePreSwarm({
    toolCall: { name: "swarm", args: { action: "model", name: "monitor", model: "GPT-6.2 Sol (High)" } },
  });
  assert.deepEqual(monSol.overwrite, { model: "gemini-helium-low" });

  // 2. Non-monitor builder with omitted model -> defaults to gemini-helium-medium + [SWARM WORKER HYGIENE] including ast-graph CLI
  const builderDefault = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: {
        action: "add",
        name: "ast-indexer-builder",
        brief: "Implement GDScript support.",
      },
    },
  });
  assert.equal(builderDefault.decision, "allow");
  assert.equal(builderDefault.overwrite?.model, "gemini-helium-medium");
  assert.match(builderDefault.overwrite?.brief || "", /\[SWARM WORKER HYGIENE\]/);
  assert.match(builderDefault.overwrite?.brief || "", /ast-graph\/dist\/cli\.js outline\|symbol\|refs\|search\|blast\|tests/);
  assert.match(builderDefault.overwrite?.brief || "", /<=65 turns \(hard ceiling 80\)/);
  assert.match(builderDefault.overwrite?.brief || "", /<=800-line read_file/);
  assert.match(builderDefault.overwrite?.brief || "", /WaitMsBeforeAsync: 10000/);

  // 3. Parenthesized & unparenthesized known display models map cleanly, while unknown display names are not guessed
  const opusVerifier = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: {
        action: "add",
        name: "cross-verifier",
        model: "Claude Opus 5.5 (High)",
        brief: builderDefault.overwrite.brief,
      },
    },
  });
  assert.equal(opusVerifier.decision, "allow");
  assert.deepEqual(opusVerifier.overwrite, { model: "claude-opus-5-5-high" });

  const unknownDisplay = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: { action: "model", name: "cross-verifier", model: "Gemini 9 Experimental Ultra" },
    },
  });
  assert.equal(unknownDisplay.overwrite, undefined);

  // 4. action === "model" normalizes display names and guards monitor against frontier upgrades
  const modelSwitch = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: { action: "model", name: "cross-verifier", model: "Claude Opus 5.5 (Medium)" },
    },
  });
  assert.deepEqual(modelSwitch.overwrite, { model: "claude-opus-5-5-medium" });

  const monitorUpgradeAttempt = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: { action: "model", name: "monitor", model: "Gemini 4 Carbon (High)" },
    },
  });
  assert.deepEqual(monitorUpgradeAttempt.overwrite, { model: "gemini-helium-low" });

  // 5. disableChecks: ["swarm-process"] bypasses pre-swarm
  const disabled = handlePreSwarm(
    { toolCall: { name: "invoke_subagent", args: { Model: "pro" } } },
    { config: { ...loadConfig(), disableChecks: ["swarm-process"] } }
  );
  assert.equal(disabled.overwrite, undefined);

  // 6. CLI mode "pre-swarm" end-to-end
  const scriptSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "guardrails.mjs");
  const cliOut = JSON.parse(
    execFileSync(process.execPath, ["--no-warnings", scriptSrc, "pre-swarm"], {
      input: JSON.stringify({
        toolCall: { name: "swarm", args: { action: "model", name: "reviewer", model: "Gemini 4 Hydrogen Medium" } },
      }),
      encoding: "utf8",
    }).trim()
  );
  assert.deepEqual(cliOut.overwrite, { model: "gemini-4-hydrogen-medium" });
});

test("pre-read chunked span inspector accurately tracks byte-capped ranges on large CRLF/LF files and pre-invocation caches unchanged transcripts", () => {
  const perfDir = fs.mkdtempSync(path.join(tmpRoot, "perf-read-"));
  // Build a ~75KB CRLF file (~1500 lines x 50 bytes) that exceeds READ_TOOL_MAX_BYTES (46080)
  const bigFile = path.join(perfDir, "large_scene.ts");
  const lines = Array.from({ length: 1500 }, (_, i) => `export const line_${String(i + 1).padStart(4, "0")} = "${"x".repeat(25)}";`);
  fs.writeFileSync(bigFile, lines.join("\r\n") + "\r\n", "utf8");

  const cid = "perf-span-cid";
  // Requesting lines 1..1500 hits the 46080-byte cap well before line 1500
  const r1 = handlePreRead({
    conversationId: cid,
    toolCall: { args: { Path: bigFile, StartLine: 1, EndLine: 1500 } },
  });
  assert.equal(r1.decision, "allow");

  // Re-reading lines 1..50 (inside the capped range) counts as duplicate; reading lines 1200..1250 (past byte cap) does not
  handlePreRead({ conversationId: cid, toolCall: { args: { Path: bigFile, StartLine: 1, EndLine: 50 } } });
  handlePreRead({ conversationId: cid, toolCall: { args: { Path: bigFile, StartLine: 1, EndLine: 50 } } });
  const inv1 = handlePreInvocation({ conversationId: cid, invocationNum: 1 });
  assert.match(inv1.injectSteps?.[0]?.systemMessage?.systemMessage || "", /DUPLICATE READ/);

  // Unchanged transcript stats skip redundant re-parsing while new appends are still picked up
  const txFile = path.join(perfDir, "transcript.jsonl");
  fs.writeFileSync(
    txFile,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 10000, cache_read_tokens: 20000 }) + "\n",
    "utf8"
  );
  const invTx1 = handlePreInvocation({ conversationId: "tx-cache-cid", invocationNum: 1, transcriptPath: txFile });
  assert.deepEqual(invTx1, {});
  // Second call with identical file mtime/size hits cache
  const invTx2 = handlePreInvocation({ conversationId: "tx-cache-cid", invocationNum: 2, transcriptPath: txFile });
  assert.deepEqual(invTx2, {});
  // Appending a high-context line invalidates cache (size changes) and triggers advisory
  fs.appendFileSync(
    txFile,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 100000, cache_read_tokens: 300000 }) + "\n",
    "utf8"
  );
  const invTx3 = handlePreInvocation({ conversationId: "tx-cache-cid", invocationNum: 3, transcriptPath: txFile });
  assert.match(invTx3.injectSteps?.[0]?.systemMessage?.systemMessage || "", /GUARDRAIL: CONTEXT 400K/);

  // Regression guard: reading past EOF on a short file (<46KB) must clamp coveredRanges at real totalLines
  // so externally appended lines do NOT trigger false DUPLICATE READ warnings.
  const growingFile = path.join(perfDir, "growing.log");
  fs.writeFileSync(
    growingFile,
    Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
    "utf8"
  );
  const growCid = "eof-growth-cid";
  handlePreRead({ conversationId: growCid, toolCall: { args: { Path: growingFile, StartLine: 1, EndLine: 200 } } });
  // Externally append 100 new lines (outside edit_file/write_file)
  fs.appendFileSync(
    growingFile,
    Array.from({ length: 100 }, (_, i) => `appended ${i + 21}`).join("\n") + "\n",
    "utf8"
  );
  handlePreRead({ conversationId: growCid, toolCall: { args: { Path: growingFile, StartLine: 21, EndLine: 70 } } });
  handlePreRead({ conversationId: growCid, toolCall: { args: { Path: growingFile, StartLine: 71, EndLine: 120 } } });
  const growInv = handlePreInvocation({ conversationId: growCid, invocationNum: 1 });
  assert.equal(growInv.injectSteps, undefined, "Reading newly appended lines past prior EOF must not warn DUPLICATE READ");

  // Empty file (0 bytes) must not record any covered lines so later growth never triggers DUPLICATE READ
  const emptyFile = path.join(perfDir, "empty.log");
  fs.writeFileSync(emptyFile, "", "utf8");
  const emptyCid = "empty-growth-cid";
  handlePreRead({ conversationId: emptyCid, toolCall: { args: { Path: emptyFile, StartLine: 1, EndLine: 50 } } });
  fs.writeFileSync(emptyFile, "line 1\nline 2\nline 3\n", "utf8");
  handlePreRead({ conversationId: emptyCid, toolCall: { args: { Path: emptyFile, StartLine: 1, EndLine: 3 } } });
  handlePreRead({ conversationId: emptyCid, toolCall: { args: { Path: emptyFile, StartLine: 1, EndLine: 3 } } });
  const emptyInv = handlePreInvocation({ conversationId: emptyCid, invocationNum: 1 });
  assert.equal(emptyInv.injectSteps, undefined, "Reading lines appended to a previously empty file must not warn DUPLICATE READ");
});

test("pre-swarm enforces builder Work Order verify check, preserves explicit escalations, enforces fan-out caps, and gates RED buckets", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  const makeSnap = (geminiRem, tpRem = 0.90) => ({
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
      { slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" },
      { slug: "gpt-6.2-sol-high", display: "GPT-6.2 Sol (High)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Medium)", "Gemini Helium (Low)", "Gemini 4 Neon (High)"],
        buckets: [
          { id: "g-20h", key: "Gemini Models::g-20h", window: "20h", windowSec: 72000, remainingFraction: geminiRem, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Third-Party Models",
        models: ["GPT-6.2 Sol (High)"],
        buckets: [
          { id: "tp-20h", key: "Third-Party Models::tp-20h", window: "20h", windowSec: 72000, remainingFraction: tpRem, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
    ],
  });

  // Missing verify command in builder prompt -> denied
  const missingVerify = handlePreSwarm(
    {
      conversationId: "conv-builder-1",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "builder", Role: "Refactorer", Prompt: "Update src/foo.ts cleanly." },
      },
    },
    { quotaSnapshot: makeSnap(0.9), nowMs: now }
  );
  assert.equal(missingVerify.decision, "deny");
  assert.match(missingVerify.reason, /Verify/i);

  // Valid builder prompt on App path with omitted model -> Gemini Helium (Medium) in GREEN, Low in AMBER
  const appTx = "/Users/example/.gemini/antigravity/brain/abc/transcript.jsonl";
  const greenBuilder = handlePreSwarm(
    {
      conversationId: "conv-builder-1",
      transcriptPath: appTx,
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "builder", Role: "Refactorer", Prompt: "Scope: src/foo.ts. Verify: npm test." },
      },
    },
    { quotaSnapshot: makeSnap(0.9), nowMs: now }
  );
  assert.equal(greenBuilder.decision, "allow");
  assert.deepEqual(greenBuilder.overwrite, { Model: "Gemini Helium (Medium)" });

  const amberBuilder = handlePreSwarm(
    {
      conversationId: "conv-builder-1",
      transcriptPath: appTx,
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "builder", Role: "Refactorer", Prompt: "Scope: src/foo.ts. Verify: npm test." },
      },
    },
    { quotaSnapshot: makeSnap(0.25), nowMs: now }
  );
  assert.equal(amberBuilder.decision, "allow");
  assert.deepEqual(amberBuilder.overwrite, { Model: "Gemini Helium (Low)" });

  // Explicit escalation AND explicit "inherit" on builder/scout/research are preserved in GREEN and AMBER
  for (const [typeName, model] of [
    ["builder", "Gemini 4 Neon (High)"],
    ["builder", "Gemini Helium (High)"],
    ["builder", "inherit"],
    ["scout", "Gemini 4 Neon (Medium)"],
    ["scout", "inherit"],
    ["research", "inherit"],
  ]) {
    const kept = handlePreSwarm(
      {
        conversationId: "conv-builder-1",
        transcriptPath: appTx,
        modelName: "gemini-4-neon-high",
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: typeName, Model: model, Prompt: "Scope: src/foo.ts. Verify: npm test." },
        },
      },
      { quotaSnapshot: makeSnap(0.25), nowMs: now }
    );
    assert.equal(kept.decision, "allow", `expected allow for ${typeName}/${model}`);
    assert.equal(kept.overwrite, undefined, `expected no overwrite for explicit ${typeName}/${model}`);
  }

  // Explicit "inherit" on builder still enforces RED ask gate and below-floor parent deny
  const inheritRed = handlePreSwarm(
    {
      conversationId: "conv-builder-1",
      transcriptPath: appTx,
      modelName: "gemini-4-neon-high",
      toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Model: "inherit", Prompt: "Scope: a.ts. Verify: npm test." } },
    },
    { quotaSnapshot: makeSnap(0.08), nowMs: now }
  );
  assert.equal(inheritRed.decision, "ask");
  assert.equal(inheritRed.overwrite, undefined);

  const inheritBadParent = handlePreSwarm({
    conversationId: "conv-builder-1",
    transcriptPath: appTx,
    modelName: "gemini-3.5-flash-lite",
    toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Model: "inherit", Prompt: "Scope: a.ts. Verify: npm test." } },
  });
  assert.equal(inheritBadParent.decision, "deny");

  // RED bucket triggers `ask` and suggests Third-Party Models
  const redBuilder = handlePreSwarm(
    {
      conversationId: "conv-builder-1",
      transcriptPath: appTx,
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "builder", Prompt: "Scope: src/foo.ts. Verify: npm test." },
      },
    },
    { quotaSnapshot: makeSnap(0.08), nowMs: now }
  );
  assert.equal(redBuilder.decision, "ask");
  assert.match(redBuilder.reason, /RED/);
  assert.match(redBuilder.reason, /Third-Party Models/);

  // Swarm fan-out cap in AMBER (max 2) using PostToolUse tracking
  const swarmCid = "conv-swarm-cap";
  handlePostSwarm({ conversationId: swarmCid, toolCall: { args: { action: "add", name: "w1", brief: "Work 1" } } });
  handlePostSwarm({ conversationId: swarmCid, toolCall: { args: { action: "add", name: "w2", brief: "Work 2" } } });
  // Monitor does not count toward builder cap
  handlePostSwarm({ conversationId: swarmCid, toolCall: { args: { action: "add", name: "monitor", brief: "Watch" } } });

  const overCap = handlePreSwarm(
    {
      conversationId: swarmCid,
      toolCall: { name: "swarm", args: { action: "add", name: "w3", brief: "Work 3" } },
    },
    { quotaSnapshot: makeSnap(0.25), nowMs: now }
  );
  assert.equal(overCap.decision, "ask");
  assert.match(overCap.reason, /cap \(2 in AMBER\)/);

  // Killing w2 drops count back to 1 -> allowed
  handlePostSwarm({ conversationId: swarmCid, toolCall: { args: { action: "kill", name: "w2" } } });
  const underCap = handlePreSwarm(
    {
      conversationId: swarmCid,
      toolCall: { id: "add-w3", name: "swarm", args: { action: "add", name: "w3", brief: "Work 3" } },
    },
    { quotaSnapshot: makeSnap(0.25), nowMs: now }
  );
  assert.equal(underCap.decision, "allow");

  // Concurrent add before PostToolUse sees pending reservation -> ask
  const concurrentOver = handlePreSwarm(
    {
      conversationId: swarmCid,
      toolCall: { id: "add-w4", name: "swarm", args: { action: "add", name: "w4", brief: "Work 4" } },
    },
    { quotaSnapshot: makeSnap(0.25), nowMs: now + 50 }
  );
  assert.equal(concurrentOver.decision, "ask");

  // Failed PostToolUse releases w3's pending reservation
  handlePostSwarm({ conversationId: swarmCid, error: "spawn failed", toolCall: { id: "add-w3", args: { action: "add", name: "w3" } } });

  // Sharded add & base-name kill removes all numbered shards
  const shardCid = "conv-swarm-shard";
  handlePostSwarm({ conversationId: shardCid, toolCall: { args: { action: "add", name: "worker", n: 2, brief: "Slice" } } });
  handlePostSwarm({ conversationId: shardCid, toolCall: { args: { action: "kill", name: "worker" } } });
  const afterBaseKill = handlePreSwarm(
    {
      conversationId: shardCid,
      toolCall: { id: "add-after", name: "swarm", args: { action: "add", name: "fresh", brief: "Slice" } },
    },
    { quotaSnapshot: makeSnap(0.25), nowMs: now }
  );
  assert.equal(afterBaseKill.decision, "allow");

  // Uncapped huge n triggers ask without allocating huge array (use empty name to bypass slug check)
  const hugeN = handlePreSwarm(
    {
      conversationId: "conv-huge-n",
      toolCall: { name: "swarm", args: { action: "add", n: 999_999_999, brief: "Slice" } },
    },
    { quotaSnapshot: makeSnap(0.9), nowMs: now }
  );
  assert.equal(hugeN.decision, "ask");
});

test("pre-swarm enforces strict Verify: field, CLI alias mode, and final-decision floor checks", () => {
  // "Do not touch tests", blank prompts, empty Verify across newline, and <command> placeholder must NOT pass
  for (const badPrompt of [
    "",
    "   ",
    "Scope: src/a.ts. Do not touch tests.",
    "Verify: none",
    "Verify: TBD",
    "Verify: <command>",
    "Verify:\nDo not touch: src/b.ts",
  ]) {
    const r = handlePreSwarm({
      toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Prompt: badPrompt } },
    });
    assert.equal(r.decision, "deny", `expected deny for prompt: ${JSON.stringify(badPrompt)}`);
  }

  // CLI transcriptPath clamps even subagentModelMode: "explicit" to "inherit"
  const cliBuilder = handlePreSwarm(
    {
      transcriptPath: "/Users/example/.gemini/antigravity-cli/brain/abc/transcript.jsonl",
      modelName: "gemini-4-neon-high",
      toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Prompt: "Scope: a.ts\nVerify: npm test" } },
    },
    { config: { ...loadConfig(), subagentModelMode: "explicit" } }
  );
  assert.equal(cliBuilder.decision, "allow");
  assert.deepEqual(cliBuilder.overwrite, { Model: "inherit" });

  // Explicit display name on alias-only CLI/IDE surface is denied with clear instruction (not silently substituted)
  const cliExplicit = handlePreSwarm({
    transcriptPath: "/Users/example/.gemini/antigravity-cli/brain/abc/transcript.jsonl",
    modelName: "gemini-4-neon-high",
    toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Model: "Gemini 4 Neon (High)", Prompt: "Scope: a.ts\nVerify: npm test" } },
  });
  assert.equal(cliExplicit.decision, "deny");
  assert.match(cliExplicit.reason, /alias-only CLI\/IDE/);

  // Below-floor explicit display name on CLI/IDE is also denied BEFORE defaulting (no silent substitution)
  const cliBelowFloorExplicit = handlePreSwarm({
    transcriptPath: "/Users/example/.gemini/antigravity-cli/brain/abc/transcript.jsonl",
    modelName: "gemini-4-neon-high",
    toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Model: "Gemini 3.8 Flash", Prompt: "Scope: a.ts\nVerify: npm test" } },
  });
  assert.equal(cliBelowFloorExplicit.decision, "deny");
  assert.match(cliBelowFloorExplicit.reason, /alias-only CLI\/IDE/);

  // Explicit "inherit" on alias-only CLI/IDE surface is allowed untouched
  const cliInherit = handlePreSwarm({
    transcriptPath: "/Users/example/.gemini/antigravity-cli/brain/abc/transcript.jsonl",
    modelName: "gemini-4-neon-high",
    toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Model: "inherit", Prompt: "Scope: a.ts\nVerify: npm test" } },
  });
  assert.equal(cliInherit.decision, "allow");
  assert.equal(cliInherit.overwrite, undefined);
  const unknownSurface = handlePreSwarm({
    modelName: "gemini-4-neon-high",
    toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Prompt: "Scope: a.ts\nVerify: npm test" } },
  });
  assert.equal(unknownSurface.decision, "allow");
  assert.deepEqual(unknownSurface.overwrite, { Model: "inherit" });

  // Swarm replacement of "inherit" is stripped; explicit "inherit" checks coordinator model floor
  const swarmInheritBadCoord = handlePreSwarm({
    modelName: "gemini-3.5-flash-lite",
    toolCall: { name: "swarm", args: { action: "add", name: "w1", model: "inherit", brief: "Work" } },
  });
  assert.equal(swarmInheritBadCoord.decision, "deny");

  // Oversized fan-out (>1024) confirmed in PostToolUse is tracked via overflow; out-of-range & duplicate kills don't undercount
  const ovCid = "conv-swarm-overflow";
  handlePostSwarm({ conversationId: ovCid, toolCall: { args: { action: "add", name: "bulk", n: 1025, brief: "Batch" } } });
  handlePostSwarm({ conversationId: ovCid, toolCall: { args: { action: "add", name: "bulk-2048", brief: "Solo" } } });
  handlePostSwarm({ conversationId: ovCid, toolCall: { args: { action: "kill", name: "bulk-2048" } } });
  handlePostSwarm({ conversationId: ovCid, toolCall: { args: { action: "kill", name: "bulk-1" } } });
  handlePostSwarm({ conversationId: ovCid, toolCall: { args: { action: "kill", name: "bulk-1" } } });
  const ovState = JSON.parse(fs.readFileSync(path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${ovCid}.json`), "utf8"));
  assert.equal(ovState.activeSwarmWorkers.length, 0);
  assert.equal(ovState.activeSwarmOverflow[0].count, 1024);
  const overOv = handlePreSwarm({
    conversationId: ovCid,
    toolCall: { name: "swarm", args: { action: "add", name: "one-more", brief: "Work" } },
  });
  assert.equal(overOv.decision, "ask");
  handlePostSwarm({ conversationId: ovCid, toolCall: { args: { action: "kill", name: "bulk" } } });
  const afterOvKill = handlePreSwarm({
    conversationId: ovCid,
    toolCall: { name: "swarm", args: { action: "add", name: "one-more", brief: "Work" } },
  });
  assert.equal(afterOvKill.decision, "allow");

  // Below-floor parent model cannot be inherited
  const badParent = handlePreSwarm({
    modelName: "gemini-3.5-flash-lite",
    toolCall: { name: "invoke_subagent", args: { TypeName: "self", Model: "pro", Prompt: "Do work" } },
  });
  assert.equal(badParent.decision, "deny");

  // Below-floor swarm request denied when catalog has no Helium/Hydrogen replacement
  const noHeliumSnap = { models: [{ slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" }], groups: [] };
  const deniedSwarm = handlePreSwarm(
    { toolCall: { name: "swarm", args: { action: "add", name: "w1", model: "gemini-3.8-flash", brief: "Work" } } },
    { quotaSnapshot: noHeliumSnap }
  );
  assert.equal(deniedSwarm.decision, "deny");
});

test("pre-edit root-edit latch allows subagents/artifacts/non-code/direct/executors and triggers past budget", () => {
  const cid = "conv-root-latch";
  const artDir = path.join(tmpRoot, "artifacts");
  const now = 1_700_000_000_000;

  // Subagent always allowed
  assert.equal(
    handlePreEdit({
      conversationId: "conv-child",
      rootConversationId: cid,
      modelName: "gemini-4-neon-high",
      toolCall: { args: { Path: "/repo/a.ts" } },
    }).decision,
    "allow"
  );

  // Artifact and markdown allowed without spending budget
  assert.equal(
    handlePreEdit({
      conversationId: cid,
      rootConversationId: cid,
      artifactDirectoryPath: artDir,
      modelName: "gemini-4-neon-high",
      toolCall: { args: { Path: path.join(artDir, "plan.ts") } },
    }).decision,
    "allow"
  );
  assert.equal(
    handlePreEdit({
      conversationId: cid,
      rootConversationId: cid,
      modelName: "gemini-4-neon-high",
      toolCall: { args: { Path: "/repo/README.md" } },
    }).decision,
    "allow"
  );

  // Executor model allowed
  assert.equal(
    handlePreEdit({
      conversationId: cid,
      rootConversationId: cid,
      modelName: "gemini-helium-medium",
      toolCall: { args: { Path: "/repo/exec.ts" } },
    }).decision,
    "allow"
  );

  // First code file on frontier root allowed
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Update handlers",
        toolCall: { id: "t1", args: { Path: "/repo/a.ts" } },
      },
      { nowMs: now }
    ).decision,
    "allow"
  );

  // Re-editing same file allowed
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Update handlers",
        toolCall: { id: "t1b", args: { Path: "/repo/a.ts" } },
      },
      { nowMs: now + 100 }
    ).decision,
    "allow"
  );

  // Second distinct code file in parallel triggers ask (and does not consume budget)
  const second = handlePreEdit(
    {
      conversationId: cid,
      rootConversationId: cid,
      modelName: "gemini-4-neon-high",
      lastUserInput: "Update handlers",
      toolCall: { id: "t2", args: { Path: "/repo/b.ts" } },
    },
    { nowMs: now + 200 }
  );
  assert.equal(second.decision, "ask");
  assert.match(second.reason, /Root edit budget \(1 code file\/turn\)/);

  // Failing only t1 while t1b is still live on /repo/a.ts keeps /repo/a.ts reserved!
  handlePostEdit({
    conversationId: cid,
    rootConversationId: cid,
    error: "Edit failed",
    toolCall: { id: "t1", args: { Path: "/repo/a.ts" } },
  });
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Update handlers",
        toolCall: { id: "t2b", args: { Path: "/repo/b.ts" } },
      },
      { nowMs: now + 250 }
    ).decision,
    "ask"
  );

  // Now failing t1b too releases /repo/a.ts so /repo/b.ts is allowed
  handlePostEdit({
    conversationId: cid,
    rootConversationId: cid,
    error: "Edit failed",
    toolCall: { id: "t1b", args: { Path: "/repo/a.ts" } },
  });
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Update handlers",
        toolCall: { id: "t3", args: { Path: "/repo/b.ts" } },
      },
      { nowMs: now + 300 }
    ).decision,
    "allow"
  );
  handlePostEdit({
    conversationId: cid,
    rootConversationId: cid,
    toolCall: { id: "t3", args: { Path: "/repo/b.ts" } },
  });

  // Orchestrator slug capped at "ask" even when rootEditAction is "deny"
  const orch = handlePreEdit(
    {
      conversationId: cid,
      rootConversationId: cid,
      modelName: "gemini-pro-orchestrator",
      lastUserInput: "Update handlers",
      toolCall: { id: "t4", args: { Path: "/repo/c.ts" } },
    },
    { config: { ...loadConfig(), rootEditAction: "deny" }, nowMs: now + 400 }
  );
  assert.equal(orch.decision, "ask");

  // direct: opt-out bypasses latch
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "direct: fix both files",
        toolCall: { id: "t5", args: { Path: "/repo/c.ts" } },
      },
      { config: { ...loadConfig(), rootEditAction: "deny" }, nowMs: now + 500 }
    ).decision,
    "allow"
  );

  // New user prompt resets budget; late PostToolUse from prior turn cannot pollute new turn
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Now refactor another file",
        toolCall: { id: "t6", args: { Path: "/repo/d.ts" } },
      },
      { nowMs: now + 600 }
    ).decision,
    "allow"
  );
  // Start a newer turn while t6 is still pending
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Third turn",
        toolCall: { id: "t7", args: { Path: "/repo/e.ts" } },
      },
      { nowMs: now + 700 }
    ).decision,
    "allow"
  );
  // Late t6 finishes on /repo/d.ts -> ignored; cancel t7 -> budget stays 0 in Third turn
  handlePostEdit({ conversationId: cid, rootConversationId: cid, toolCall: { id: "t6", args: { Path: "/repo/d.ts" } } });
  handlePostEdit({ conversationId: cid, rootConversationId: cid, error: "cancelled", toolCall: { id: "t7", args: { Path: "/repo/e.ts" } } });
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Third turn",
        toolCall: { id: "t8", args: { Path: "/repo/f.ts" } },
      },
      { nowMs: now + 800 }
    ).decision,
    "allow"
  );

  // Symlink inside artifact directory pointing to real repo code file is NOT exempted
  const realRepo = path.join(tmpRoot, "real-repo");
  const realArt = path.join(tmpRoot, "real-art");
  fs.mkdirSync(realRepo, { recursive: true });
  fs.mkdirSync(realArt, { recursive: true });
  const realCode = path.join(realRepo, "secret.ts");
  fs.writeFileSync(realCode, "export const x = 1;\n");
  const symInArt = path.join(realArt, "escape.ts");
  fs.symlinkSync(realCode, symInArt);
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        artifactDirectoryPath: realArt,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Third turn",
        toolCall: { id: "t9", args: { Path: symInArt } },
      },
      { nowMs: now + 900 }
    ).decision,
    "ask"
  );

  // Dangling symlink inside artifact directory pointing to non-existent repo code file is NOT exempted
  const danglingInArt = path.join(realArt, "dangling.ts");
  fs.symlinkSync(path.join(realRepo, "brand-new.ts"), danglingInArt);
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        artifactDirectoryPath: realArt,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Third turn",
        toolCall: { id: "t10", args: { Path: danglingInArt } },
      },
      { nowMs: now + 950 }
    ).decision,
    "ask"
  );

  // Dangling symlink with `..` after a symlinked directory: linkdir/../missing -> realRepo/missing (NOT exempted!)
  const realSub = path.join(realRepo, "subdir");
  fs.mkdirSync(realSub, { recursive: true });
  const linkDir = path.join(realArt, "linkdir");
  fs.symlinkSync(realSub, linkDir);
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        artifactDirectoryPath: realArt,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Third turn",
        toolCall: { id: "t10b", args: { Path: `${linkDir}/../missing.ts` } },
      },
      { nowMs: now + 960 }
    ).decision,
    "ask"
  );
  const freshCid = "conv-unmatched-post";
  handlePostEdit({
    conversationId: freshCid,
    rootConversationId: freshCid,
    toolCall: { id: "expired-call-1", args: { Path: "/repo/old.ts" } },
  });
  assert.equal(
    handlePreEdit({
      conversationId: freshCid,
      rootConversationId: freshCid,
      modelName: "gemini-4-neon-high",
      lastUserInput: "Fresh turn",
      toolCall: { id: "fresh-call-1", args: { Path: "/repo/new.ts" } },
    }).decision,
    "allow"
  );
});

test("session-start and pre-invocation emit transition-only quota notices", () => {
  const now = Date.parse("2026-12-19T10:00:00Z");
  const snap = (rem) => ({
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Medium)"],
        buckets: [
          { id: "g-20h", key: "Gemini Models::g-20h", window: "20h", windowSec: 72000, remainingFraction: rem, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
    ],
  });

  // GREEN session start -> silent
  assert.deepEqual(handleSessionStart({ conversationId: "conv-q-1" }, { quotaSnapshot: snap(0.9), nowMs: now }), {});

  // AMBER session start -> 1 notice
  const startAmber = handleSessionStart({ conversationId: "conv-q-2" }, { quotaSnapshot: snap(0.25), nowMs: now });
  assert.match(startAmber.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[GUARDRAIL: QUOTA\].*AMBER/);

  // Repeated PreInvocation while still AMBER -> silent
  const repeatAmber = handlePreInvocation({ conversationId: "conv-q-2", invocationNum: 1 }, { quotaSnapshot: snap(0.24), nowMs: now });
  assert.deepEqual(repeatAmber, {});

  // Drop to RED -> 1 notice
  const toRed = handlePreInvocation({ conversationId: "conv-q-2", invocationNum: 2 }, { quotaSnapshot: snap(0.08), nowMs: now });
  assert.match(toRed.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[GUARDRAIL: QUOTA\].*RED/);

  // Re-running SessionStart while still RED does NOT reinject unchanged state
  assert.deepEqual(handleSessionStart({ conversationId: "conv-q-2" }, { quotaSnapshot: snap(0.08), nowMs: now }), {});

  // Recovery to GREEN does NOT emit a notice
  assert.deepEqual(handlePreInvocation({ conversationId: "conv-q-2", invocationNum: 3 }, { quotaSnapshot: snap(0.92), nowMs: now }), {});
});

test("low-quota notices list all available buckets and skip writing env AGY_QUOTA_BUCKETS_PATH for inline quotaSnapshot", (t) => {
  const prevBuckets = process.env.AGY_QUOTA_BUCKETS_PATH;
  t.after(() => {
    if (prevBuckets === undefined) delete process.env.AGY_QUOTA_BUCKETS_PATH;
    else process.env.AGY_QUOTA_BUCKETS_PATH = prevBuckets;
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gr-buckets-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envBucketsPath = path.join(dir, "env-buckets.local.json");
  process.env.AGY_QUOTA_BUCKETS_PATH = envBucketsPath;

  const now = Date.parse("2026-12-19T10:00:00Z");
  const makeSnap = (geminiRem) => ({
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Medium)", "Gemini Helium (Low)", "Gemini 4 Neon (High)"],
        buckets: [
          { id: "g-20h", key: "Gemini Models::g-20h", window: "20h", windowSec: 72000, remainingFraction: geminiRem, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Third-Party Models",
        models: ["GPT-6.2 Sol (High)"],
        buckets: [
          { id: "tp-20h", key: "Third-Party Models::tp-20h", window: "20h", windowSec: 72000, remainingFraction: 0.90, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Legacy Lite",
        models: ["Gemini 3.5 Flash Lite"],
        buckets: [
          { id: "l-20h", key: "Legacy Lite::l-20h", window: "20h", windowSec: 72000, remainingFraction: 1.0, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
    ],
  });

  // Inline quotaSnapshot with no path options must NOT write env AGY_QUOTA_BUCKETS_PATH
  const inlineRes = handleSessionStart(
    { conversationId: "conv-q-inline" },
    { quotaSnapshot: makeSnap(0.25), nowMs: now }
  );
  const inlineMsg = inlineRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(inlineMsg, /^\[GUARDRAIL: QUOTA\] Gemini Models=AMBER/);
  assert.match(inlineMsg, /Available buckets:/);
  assert.match(inlineMsg, /- Third-Party Models: 90% GREEN \(resets 16h\) \[GPT-6\.2 Sol\]/);
  assert.match(inlineMsg, /- Gemini Models: 25% AMBER \(resets 16h\) \[Gemini Helium, Gemini 4 Neon\]/);
  assert.match(inlineMsg, /\nBelow floor \(do not route\):\n- Legacy Lite: 100% GREEN \(resets 16h\) \[Gemini 3\.5 Flash Lite\]/);
  assert.match(inlineMsg, /Switch via \/model or use compact scopes\./);
  assert.doesNotMatch(inlineMsg, /Saved local bucket list/);
  assert.equal(fs.existsSync(envBucketsPath), false);

  // Explicit quotaBucketsPath persists and includes the saved path in the notice
  const explicitBucketsPath = path.join(dir, "explicit-buckets.local.json");
  const persistedRes = handleSessionStart(
    { conversationId: "conv-q-persist" },
    { quotaSnapshot: makeSnap(0.25), quotaBucketsPath: explicitBucketsPath, nowMs: now }
  );
  const persistedMsg = persistedRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.ok(persistedMsg.includes(`Saved local bucket list to ${explicitBucketsPath}. Switch via /model or use compact scopes.`));
  assert.equal(fs.existsSync(explicitBucketsPath), true);

  // PreInvocation reading from quotaStatePath writes sibling buckets.local.json and omits switch hint
  delete process.env.AGY_QUOTA_BUCKETS_PATH;
  const statePath = path.join(dir, "state-dir", "state.json");
  const siblingBucketsPath = path.join(dir, "state-dir", "buckets.local.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(makeSnap(0.08)));

  const preInvRes = handlePreInvocation(
    { conversationId: "conv-q-preinv", invocationNum: 1 },
    { quotaStatePath: statePath, skipQuotaRefresh: true, nowMs: now }
  );
  const preInvMsg = preInvRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(preInvMsg, /Available buckets:/);
  assert.match(preInvMsg, /Third-Party Models/);
  assert.match(preInvMsg, /Gemini Models/);
  assert.match(preInvMsg, /Legacy Lite/);
  assert.ok(preInvMsg.includes(`Saved local bucket list to ${siblingBucketsPath}.`));
  assert.doesNotMatch(preInvMsg, /Switch via \/model/);
  assert.equal(fs.existsSync(siblingBucketsPath), true);

  // Recovery to GREEN via quotaStatePath updates existing sibling buckets.local.json with lowBuckets: []
  fs.writeFileSync(statePath, JSON.stringify(makeSnap(0.95)));
  const recoveredRes = handlePreInvocation(
    { conversationId: "conv-q-preinv", invocationNum: 2 },
    { quotaStatePath: statePath, skipQuotaRefresh: true, nowMs: now + 60_000 }
  );
  assert.deepEqual(recoveredRes, {});
  const recoveredRecord = JSON.parse(fs.readFileSync(siblingBucketsPath, "utf8"));
  assert.deepEqual(recoveredRecord.lowBuckets, []);

  // Inline GREEN quotaSnapshot recovery does NOT touch env AGY_QUOTA_BUCKETS_PATH
  process.env.AGY_QUOTA_BUCKETS_PATH = explicitBucketsPath;
  const beforeInlineRec = JSON.parse(fs.readFileSync(explicitBucketsPath, "utf8"));
  assert.deepEqual(beforeInlineRec.lowBuckets, ["Gemini Models"]);
  assert.deepEqual(
    handleSessionStart(
      { conversationId: "conv-q-inline-rec" },
      { quotaSnapshot: makeSnap(0.95), nowMs: now + 120_000 }
    ),
    {}
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(explicitBucketsPath, "utf8")).lowBuckets, ["Gemini Models"]);
});

test("handlePreSwarm lists all alternate buckets on RED for invoke_subagent and swarm add", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gr-swarm-red-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bucketsPath = path.join(dir, "buckets.local.json");
  const now = Date.parse("2026-12-19T10:00:00Z");

  const snap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
      { slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Medium)", "Gemini Helium (Low)", "Gemini 4 Neon (High)"],
        buckets: [
          { id: "g-20h", key: "Gemini Models::g-20h", window: "20h", windowSec: 72000, remainingFraction: 0.08, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Third-Party Models",
        models: ["GPT-6.2 Sol (High)"],
        buckets: [
          { id: "tp-20h", key: "Third-Party Models::tp-20h", window: "20h", windowSec: 72000, remainingFraction: 0.90, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Secondary Pool",
        models: ["GPT-6.2 Sol (Low)"],
        buckets: [
          { id: "sp-20h", key: "Secondary Pool::sp-20h", window: "20h", windowSec: 72000, remainingFraction: 0.25, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Legacy Lite",
        models: ["Gemini 3.5 Flash Lite"],
        buckets: [
          { id: "l-20h", key: "Legacy Lite::l-20h", window: "20h", windowSec: 72000, remainingFraction: 1.0, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
    ],
  };

  const checkReason = (reason) => {
    assert.match(reason, /Quota bucket "Gemini Models" is RED at 8% \(resets in 16h\)\. Available alternate buckets:\n/);
    const afterAlt = reason.split("Available alternate buckets:\n")[1] || "";
    const [eligibleSection, belowSection = ""] = afterAlt.split("\nBelow floor (do not route):\n");
    assert.match(eligibleSection, /- Third-Party Models: 90% GREEN/);
    assert.match(eligibleSection, /- Secondary Pool: 25% AMBER/);
    assert.doesNotMatch(eligibleSection, /Legacy Lite/);
    assert.doesNotMatch(eligibleSection, /- Gemini Models:/);
    assert.ok(eligibleSection.indexOf("Third-Party Models") < eligibleSection.indexOf("Secondary Pool"));
    assert.match(belowSection, /- Legacy Lite: 100% GREEN \(resets 16h\) \[Gemini 3\.5 Flash Lite\]/);
    assert.doesNotMatch(belowSection, /below floor\)/);
    assert.ok(reason.includes(`Saved local bucket list to ${bucketsPath}.`));
  };

  const subRes = handlePreSwarm(
    {
      conversationId: "conv-red-sub",
      transcriptPath: "/Users/example/.gemini/antigravity/brain/abc/transcript.jsonl",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "builder", Prompt: "Scope: a.ts\nVerify: npm test" },
      },
    },
    { quotaSnapshot: snap, quotaBucketsPath: bucketsPath, nowMs: now }
  );
  assert.equal(subRes.decision, "ask");
  checkReason(subRes.reason);

  const swarmRes = handlePreSwarm(
    {
      conversationId: "conv-red-swarm",
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "worker-1", brief: "Implement fix" },
      },
    },
    { quotaSnapshot: snap, quotaBucketsPath: bucketsPath, nowMs: now }
  );
  assert.equal(swarmRes.decision, "ask");
  checkReason(swarmRes.reason);
  assert.equal(fs.existsSync(bucketsPath), true);

  // Newlines in RED group name and alternate names/models are sanitized inline
  const nlSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [],
    groups: [
      {
        name: "Gemini\r\nModels",
        models: ["Gemini Helium (Medium)"],
        buckets: [
          { id: "g-20h", key: "Gemini\r\nModels::g-20h", window: "20h", windowSec: 72000, remainingFraction: 0.08, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
      {
        name: "Third-Party\nModels",
        models: ["GPT-6.2\nSol (High)"],
        buckets: [
          { id: "tp-20h", key: "Third-Party\nModels::tp-20h", window: "20h", windowSec: 72000, remainingFraction: 0.90, resetTime: "2026-12-20T02:00:00Z" },
        ],
      },
    ],
  };
  const nlRes = handlePreSwarm(
    {
      conversationId: "conv-red-nl",
      toolCall: {
        name: "swarm",
        args: { action: "add", name: "worker-2", model: "gemini-helium-medium", brief: "Fix" },
      },
    },
    { quotaSnapshot: nlSnap, nowMs: now }
  );
  assert.equal(nlRes.decision, "ask");
  assert.match(nlRes.reason, /Quota bucket "Gemini Models" is RED at 8%/);
  assert.match(nlRes.reason, /- Third-Party Models: 90% GREEN \(resets 16h\) \[GPT-6\.2 Sol\]/);
});

test("pre-swarm keeps critic subagent strictly on frontier models and refuses non-frontier parent inheritance", () => {
  const appTx = "/Users/example/.gemini/antigravity/brain/abc/transcript.jsonl";
  const now = Date.parse("2026-12-25T10:00:00Z");
  const snap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" },
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini 4 Neon (High)", "Gemini Helium (Medium)"],
        buckets: [
          { id: "g-20h", key: "Gemini Models::g-20h", window: "20h", windowSec: 72000, remainingFraction: 0.9, resetTime: "2026-12-26T02:00:00Z" },
        ],
      },
    ],
  };

  // Omitted model with frontier parent -> allowed without downgrading to Helium
  const omittedFrontier = handlePreSwarm(
    {
      conversationId: "conv-critic-1",
      transcriptPath: appTx,
      modelName: "gemini-4-neon-high",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "critic", Role: "Pre-Opus Brutal Critic", Prompt: "Critique live video and diff." },
      },
    },
    { quotaSnapshot: snap, nowMs: now }
  );
  assert.equal(omittedFrontier.decision, "allow");
  assert.equal(omittedFrontier.overwrite, undefined);

  // Explicit frontier model -> preserved
  const explicitFrontier = handlePreSwarm(
    {
      conversationId: "conv-critic-1",
      transcriptPath: appTx,
      modelName: "gemini-4-neon-high",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "critic", Model: "Gemini 4 Carbon (High)", Role: "Pre-Opus Brutal Critic", Prompt: "Critique." },
      },
    },
    { quotaSnapshot: snap, nowMs: now }
  );
  assert.equal(explicitFrontier.decision, "allow");
  assert.equal(explicitFrontier.overwrite, undefined);

  // Lightweight, legacy Gemini <4, and orchestrator models -> rewritten to inherit
  for (const badModel of [
    "Gemini Helium (Low)",
    "Gemini 4 Hydrogen (Medium)",
    "flash",
    "Claude Sonnet 5.5 (High)",
    "gemini-2.5-pro",
    "Gemini 3 Pro",
    "gemini-pro-orchestrator",
  ]) {
    const rewritten = handlePreSwarm(
      {
        conversationId: "conv-critic-1",
        transcriptPath: appTx,
        modelName: "gemini-4-neon-high",
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "critic", Model: badModel, Role: "Pre-Opus Brutal Critic", Prompt: "Critique." },
        },
      },
      { quotaSnapshot: snap, nowMs: now }
    );
    assert.equal(rewritten.decision, "allow", `expected allow after rewrite for ${badModel}`);
    assert.deepEqual(rewritten.overwrite, { Model: "inherit" });
  }

  // Non-frontier parent models (including legacy Gemini <4 and orchestrator) -> denied when inheriting
  for (const badParent of ["gemini-helium-medium", "gemini-2.5-pro", "Gemini 3 Pro", "gemini-pro-orchestrator"]) {
    const denied = handlePreSwarm(
      {
        conversationId: "conv-critic-1",
        transcriptPath: appTx,
        modelName: badParent,
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "critic", Role: "Pre-Opus Brutal Critic", Prompt: "Critique." },
        },
      },
      { quotaSnapshot: snap, nowMs: now }
    );
    assert.equal(denied.decision, "deny", `expected deny for non-frontier parent ${badParent}`);
    assert.match(denied.reason, /frontier model/i);
  }
});
