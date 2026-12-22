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

const {
  handlePreCommand,
  handlePreRead,
  handlePreSwarm,
  handlePostEdit,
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
  const scriptSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "guardrails.mjs");
  const spacedDir = path.join(tmpRoot, "My Repos", "agent-guardrails");
  fs.mkdirSync(spacedDir, { recursive: true });
  const copied = path.join(spacedDir, "guardrails.mjs");
  fs.copyFileSync(scriptSrc, copied);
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

  const allowed = handlePreSwarm({
    toolCall: {
      name: "invoke_subagent",
      args: { TypeName: "research", Role: "Log Triager", Model: "flash", Prompt: "Summarize log" },
    },
  });
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.overwrite, undefined);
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
  // 1. Monitor names (monitor, monitor-2, monitor-r3) & positive role assignment -> gemini-4-hydrogen-low + monitor hygiene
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
    assert.equal(mon.overwrite?.model, "gemini-4-hydrogen-low");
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
  assert.equal(monDashboard.overwrite?.model, "gemini-4-neon-high");
  assert.match(monDashboard.overwrite?.brief || "", /\[SWARM WORKER HYGIENE\]/);
  assert.match(monDashboard.overwrite?.brief || "", /ast-graph\/dist\/cli\.js/);
  assert.doesNotMatch(monDashboard.overwrite?.brief || "", /\[SWARM MONITOR HYGIENE\]/);

  // Idempotent when monitor hygiene already present & model is cheap ("flash")
  const monClean = handlePreSwarm({
    toolCall: {
      name: "swarm",
      args: {
        action: "add",
        name: "monitor-1",
        model: "flash",
        brief: "Role: Swarm Monitor\n\n[SWARM MONITOR HYGIENE] Schedule at most ONE cron job (check manage_task list first; never stack duplicate crons) and cancel/exit cleanly once active workers finish.",
      },
    },
  });
  assert.equal(monClean.decision, "allow");
  assert.equal(monClean.overwrite, undefined);

  // 2. Non-monitor builder with omitted model -> defaults to gemini-4-neon-high + [SWARM WORKER HYGIENE] including ast-graph CLI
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
  assert.equal(builderDefault.overwrite?.model, "gemini-4-neon-high");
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
  assert.deepEqual(monitorUpgradeAttempt.overwrite, { model: "gemini-4-hydrogen-low" });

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
