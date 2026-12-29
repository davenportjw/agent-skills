import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
  stripDoNotTouchSections,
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

  // (c) Jumping reads (>120 lines apart) on an unedited code monolith stay unexpanded (avoiding 46KB truncation bloat),
  // while repeated reads of already-covered spans still emit DUPLICATE READ notice
  const cidJump = "conv-jumping-code-monolith";
  const gdFile = "/tmp/fake/monolith_stage.gd";
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 1, EndLine: 100 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 300, EndLine: 400 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 600, EndLine: 700 } } }).overwrite, undefined);
  const jumpFourth = handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 900, EndLine: 1000 } } });
  assert.equal(jumpFourth.decision, "allow");
  assert.equal(jumpFourth.overwrite, undefined);
  // Sequential disjoint reads (zero overlap) must NOT fire HOT FILE RE-READ
  const disjointInv = handlePreInvocation({ conversationId: cidJump, invocationNum: 4, transcriptPath: "" });
  assert.equal(disjointInv.injectSteps, undefined);
  // Two duplicate reads of already-covered spans (L10-50 and L950-990) trigger DUPLICATE READ & HOT FILE RE-READ advisories
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 10, EndLine: 50 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cidJump, toolCall: { args: { Path: gdFile, StartLine: 950, EndLine: 990 } } }).overwrite, undefined);
  const dupNotice = handlePreInvocation({ conversationId: cidJump, invocationNum: 5, transcriptPath: "" });
  const dupMsg = dupNotice.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(dupMsg, /DUPLICATE READ/);
  assert.match(dupMsg, /HOT FILE RE-READ/);

  // (c2) Edit-reread churn across 4 read->edit cycles on the same code monolith emits HOT FILE CHURN;
  // non-code/artifact files stay silent, and subagents get batching guidance instead of delegating to another builder
  const cidChurn = "conv-monolith-churn";
  const churnFile = "/tmp/fake/chameleon_stage.gd";
  for (let i = 0; i < 4; i++) {
    handlePreRead({ conversationId: cidChurn, toolCall: { args: { Path: churnFile, StartLine: 1, EndLine: 100 } } });
    handlePostEdit({ conversationId: cidChurn, rootConversationId: cidChurn, toolCall: { args: { Path: churnFile } } });
  }
  const churnNotice = handlePreInvocation({ conversationId: cidChurn, invocationNum: 6, transcriptPath: "" });
  const churnMsg = churnNotice.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(churnMsg, /HOT FILE CHURN.*4 read-then-edit cycles/);
  assert.match(churnMsg, /delegate this monolith slice/);

  const cidSubChurn = "conv-subagent-churn";
  const artDirChurn = path.join(tmpRoot, "churn-artifacts");
  fs.mkdirSync(artDirChurn, { recursive: true });
  const artDoc = path.join(artDirChurn, "task.md");
  const artCode = path.join(artDirChurn, "scratch.ts");
  for (let i = 0; i < 4; i++) {
    handlePreRead({ conversationId: cidSubChurn, toolCall: { args: { Path: artDoc, StartLine: 1, EndLine: 50 } } });
    handlePostEdit({ conversationId: cidSubChurn, rootConversationId: "conv-root-parent", artifactDirectoryPath: artDirChurn, toolCall: { args: { Path: artDoc } } });
    handlePreRead({ conversationId: cidSubChurn, toolCall: { args: { Path: artCode, StartLine: 1, EndLine: 50 } } });
    handlePostEdit({ conversationId: cidSubChurn, rootConversationId: "conv-root-parent", artifactDirectoryPath: artDirChurn, toolCall: { args: { Path: artCode } } });
  }
  assert.equal(handlePreInvocation({ conversationId: cidSubChurn, invocationNum: 1, transcriptPath: "" }).injectSteps, undefined);
  for (let i = 0; i < 4; i++) {
    handlePreRead({ conversationId: cidSubChurn, toolCall: { args: { Path: churnFile, StartLine: 1, EndLine: 100 } } });
    handlePostEdit({ conversationId: cidSubChurn, rootConversationId: "conv-root-parent", toolCall: { args: { Path: churnFile } } });
  }
  const subChurnMsg = handlePreInvocation({ conversationId: cidSubChurn, invocationNum: 2, transcriptPath: "" }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(subChurnMsg, /HOT FILE CHURN.*4 read-then-edit cycles/);
  assert.doesNotMatch(subChurnMsg, /delegate this monolith slice/);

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

test("PreInvocation stays silent below 220K, fires non-blocking 220K fan-out advisory on roots, fires 380K/420K boundary advisories once per threshold, and keeps log-quarantine & swarm-polling alerts", () => {
  const cid = "conv-pre-inv";
  const txPath = path.join(tmpRoot, "transcript.jsonl");

  // 180K turn stays completely silent
  fs.writeFileSync(
    txPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 175000, tool_calls: [{ name: "edit_file" }] }) + "\n",
    "utf8"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, rootConversationId: cid, invocationNum: 7, transcriptPath: txPath }).injectSteps, undefined);

  // 220K turn fires non-blocking FAN-OUT ADVISORY once on root (silent on subagents)
  fs.writeFileSync(
    txPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 215000, tool_calls: [{ name: "edit_file" }] }) + "\n",
    "utf8"
  );
  assert.equal(
    handlePreInvocation({ conversationId: "conv-child-sub", rootConversationId: cid, invocationNum: 8, transcriptPath: txPath }).injectSteps,
    undefined
  );
  const fanout = handlePreInvocation({ conversationId: cid, rootConversationId: cid, invocationNum: 8, transcriptPath: txPath });
  const fanoutMsg = fanout.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(fanoutMsg, /FAN-OUT ADVISORY 220K >= 220K/);
  assert.doesNotMatch(fanoutMsg, /STOP launching/);
  assert.equal(handlePreInvocation({ conversationId: cid, rootConversationId: cid, invocationNum: 9, transcriptPath: txPath }).injectSteps, undefined);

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

  // Stale old 150K/185K state file (ctx185Warned=true, nextCtxWarnAt=200000) must NOT fire a phantom CONTEXT escalation at 205K
  const cidStale185 = "conv-stale-185-state";
  fs.writeFileSync(
    path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cidStale185}.json`),
    JSON.stringify({ files: {}, pendingNotices: [], ctx150Warned: true, ctx185Warned: true, nextCtxWarnAt: 200000, lastTruncWarnInv: -10, lastPollWarnInv: -10 }),
    "utf8"
  );
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 20, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 200000 }) + "\n",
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
  assert.match(rewritten.overwrite?.Prompt || "", /worktree-bootstrap\.mjs/);
  assert.match(rewritten.overwrite?.Prompt || "", /--workspace "\$PWD"/);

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
  assert.match(builderDefault.overwrite?.brief || "", /prefix git\/npm\/npx\/cargo\/vitest\/pytest\/go commands with `rtk`/);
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

  // Natural verification field variants (Verification:, Test command:, Check:, **Verify:** inline/multiline, ## Verify newline) are accepted
  for (const goodPrompt of [
    "Scope: src/a.ts\nVerification: npm test",
    "Scope: src/a.ts\nTest command: npx vitest run a.test.ts",
    "Scope: src/a.ts\nCheck: cargo test -p sim-core",
    "Scope: src/a.ts\n**Verify:** `npm test`",
    "Scope: src/a.ts\n## Verify\n`npm test`",
    "Scope: src/a.ts\n**Verify:**\n- `npm test`",
  ]) {
    const r = handlePreSwarm({
      modelName: "gemini-4-neon-high",
      toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Prompt: goodPrompt } },
    });
    assert.equal(r.decision, "allow", `expected allow for prompt: ${JSON.stringify(goodPrompt)}`);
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

test("pre-edit root-edit latch defaults to 3 files / 8 calls, allows subagents/artifacts/non-code/direct/executors, and honors explicit 1-file overrides", () => {
  const defaultCfg = loadConfig();
  assert.equal(defaultCfg.rootEditBudget, 3);
  assert.equal(defaultCfg.rootEditCallBudget, 8);
  assert.equal(defaultCfg.defaultSubagentSpatialBuilderModel, "Gemini Helium (High)");
  assert.equal(defaultCfg.defaultSwarmSpatialBuilderModel, "gemini-helium-high");

  // Default 3-file / 8-call root latch allows atomic 1-3 file cuts and denies 4th distinct file or 9th edit call
  const defaultCid = "conv-root-latch-default-3x8";
  const now = 1_700_000_000_000;
  for (const [idx, fp] of ["/repo/spine.ts", "/repo/water.gdshader", "/repo/contract.ts"].entries()) {
    assert.equal(
      handlePreEdit(
        {
          conversationId: defaultCid,
          rootConversationId: defaultCid,
          modelName: "gemini-4-neon-high",
          lastUserInput: "Atomic 3-file cut",
          toolCall: { id: `d-${idx}`, args: { Path: fp } },
        },
        { nowMs: now + idx * 10 }
      ).decision,
      "allow"
    );
    handlePostEdit({
      conversationId: defaultCid,
      rootConversationId: defaultCid,
      toolCall: { id: `d-${idx}`, args: { Path: fp } },
    });
  }
  const fourthDistinctFile = handlePreEdit(
    {
      conversationId: defaultCid,
      rootConversationId: defaultCid,
      modelName: "gemini-4-neon-high",
      lastUserInput: "Atomic 3-file cut",
      toolCall: { id: "d-4th-file", args: { Path: "/repo/fourth.ts" } },
    },
    { nowMs: now + 50 }
  );
  assert.equal(fourthDistinctFile.decision, "deny");
  assert.match(fourthDistinctFile.reason, /Root edit budget \(3 code files\/turn\) reached\./);

  // Additional edits on the already-opened 3 files are allowed up to 8 total calls, then 9th is denied
  for (let callNum = 4; callNum <= 8; callNum++) {
    const cidCall = `d-call-${callNum}`;
    assert.equal(
      handlePreEdit(
        {
          conversationId: defaultCid,
          rootConversationId: defaultCid,
          modelName: "gemini-4-neon-high",
          lastUserInput: "Atomic 3-file cut",
          toolCall: { id: cidCall, args: { Path: "/repo/spine.ts" } },
        },
        { nowMs: now + 50 + callNum }
      ).decision,
      "allow"
    );
    handlePostEdit({
      conversationId: defaultCid,
      rootConversationId: defaultCid,
      toolCall: { id: cidCall, args: { Path: "/repo/spine.ts" } },
    });
  }
  const ninthCall = handlePreEdit(
    {
      conversationId: defaultCid,
      rootConversationId: defaultCid,
      modelName: "gemini-4-neon-high",
      lastUserInput: "Atomic 3-file cut",
      toolCall: { id: "d-call-9", args: { Path: "/repo/spine.ts" } },
    },
    { nowMs: now + 90 }
  );
  assert.equal(ninthCall.decision, "deny");
  assert.match(ninthCall.reason, /Root edit budget \(8 code edits\/turn\) reached\./);

  const cid = "conv-root-latch";
  const artDir = path.join(tmpRoot, "artifacts");
  const singleFileCfg = { ...defaultCfg, rootEditBudget: 1, rootEditCallBudget: 3 };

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
      { config: singleFileCfg, nowMs: now }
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
      { config: singleFileCfg, nowMs: now + 100 }
    ).decision,
    "allow"
  );

  // Second distinct code file in parallel triggers deny when rootEditBudget=1 (and does not consume budget)
  const second = handlePreEdit(
    {
      conversationId: cid,
      rootConversationId: cid,
      modelName: "gemini-4-neon-high",
      lastUserInput: "Update handlers",
      toolCall: { id: "t2", args: { Path: "/repo/b.ts" } },
    },
    { config: singleFileCfg, nowMs: now + 200 }
  );
  assert.equal(second.decision, "deny");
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
      { config: singleFileCfg, nowMs: now + 250 }
    ).decision,
    "deny"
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
      { config: singleFileCfg, nowMs: now + 300 }
    ).decision,
    "allow"
  );
  handlePostEdit({
    conversationId: cid,
    rootConversationId: cid,
    toolCall: { id: "t3", args: { Path: "/repo/b.ts" } },
  });

  // Single-file monolith cap: 2nd and 3rd edits on /repo/b.ts allowed, 4th denied by rootEditCallBudget (3)
  for (const id of ["t3b", "t3c"]) {
    assert.equal(
      handlePreEdit(
        {
          conversationId: cid,
          rootConversationId: cid,
          modelName: "gemini-4-neon-high",
          lastUserInput: "Update handlers",
          toolCall: { id, args: { Path: "/repo/b.ts" } },
        },
        { config: singleFileCfg, nowMs: now + 310 }
      ).decision,
      "allow"
    );
    handlePostEdit({
      conversationId: cid,
      rootConversationId: cid,
      toolCall: { id, args: { Path: "/repo/b.ts" } },
    });
  }
  const fourthSameFile = handlePreEdit(
    {
      conversationId: cid,
      rootConversationId: cid,
      modelName: "gemini-4-neon-high",
      lastUserInput: "Update handlers",
      toolCall: { id: "t3d", args: { Path: "/repo/b.ts" } },
    },
    { config: singleFileCfg, nowMs: now + 320 }
  );
  assert.equal(fourthSameFile.decision, "deny");
  assert.match(fourthSameFile.reason, /Root edit budget \(3 code edits\/turn on b\.ts\)/);

  // Orchestrator slug capped at "ask" even when rootEditAction is "deny"
  const orch = handlePreEdit(
    {
      conversationId: cid,
      rootConversationId: cid,
      modelName: "gemini-pro-orchestrator",
      lastUserInput: "Update handlers",
      toolCall: { id: "t4", args: { Path: "/repo/c.ts" } },
    },
    { config: { ...singleFileCfg, rootEditAction: "deny" }, nowMs: now + 400 }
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
      { config: { ...singleFileCfg, rootEditAction: "deny" }, nowMs: now + 500 }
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
      { config: singleFileCfg, nowMs: now + 600 }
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
      { config: singleFileCfg, nowMs: now + 700 }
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
      { config: singleFileCfg, nowMs: now + 800 }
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
      { config: singleFileCfg, nowMs: now + 900 }
    ).decision,
    "deny"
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
      { config: singleFileCfg, nowMs: now + 950 }
    ).decision,
    "deny"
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
      { config: singleFileCfg, nowMs: now + 960 }
    ).decision,
    "deny"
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

  // Carbon or Neon XHigh parent with omitted or "inherit" critic -> capped to Neon (High) on App
  for (const expensiveParent of ["gemini-4-carbon-high", "gemini-4-neon-xhigh"]) {
    for (const modelArg of [undefined, "inherit"]) {
      const capped = handlePreSwarm(
        {
          conversationId: "conv-critic-cap",
          transcriptPath: appTx,
          modelName: expensiveParent,
          toolCall: {
            name: "invoke_subagent",
            args: {
              TypeName: "critic",
              ...(modelArg !== undefined ? { Model: modelArg } : {}),
              Role: "Pre-Opus Brutal Critic",
              Prompt: "Critique live video and diff.",
            },
          },
        },
        { quotaSnapshot: snap, nowMs: now }
      );
      assert.equal(capped.decision, "allow");
      assert.deepEqual(capped.overwrite, { Model: "Gemini 4 Neon (High)" });
      assert.match(capped.reason || "", /Capped critic subagent model/);
    }
  }

  // Non-frontier parent models (including legacy Gemini <4 and orchestrator) -> denied when inheriting
  for (const badParent of [
    "gemini-helium-medium",
    "gemini-2.5-pro",
    "Gemini 3 Pro",
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-carbon",
  ]) {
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

  // Display names like "Gemini Neon (XHigh)" and "Gemini 4 Neon (XHigh)" match ultra-expensive cap
  for (const displayParent of ["Gemini Neon (XHigh)", "Gemini 4 Neon (XHigh)"]) {
    const cappedDisplay = handlePreSwarm(
      {
        conversationId: "conv-critic-display-cap",
        transcriptPath: appTx,
        modelName: displayParent,
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "critic", Role: "Pre-Opus Brutal Critic", Prompt: "Critique." },
        },
      },
      { quotaSnapshot: snap, nowMs: now }
    );
    assert.equal(cappedDisplay.decision, "allow");
    assert.deepEqual(cappedDisplay.overwrite, { Model: "Gemini 4 Neon (High)" });
    assert.match(cappedDisplay.reason || "", /Capped critic subagent model/);
  }

  // Lightweight model passed under Carbon parent emits ONE non-contradictory reason matching overwrite.Model
  const singleReason = handlePreSwarm(
    {
      conversationId: "conv-critic-single-reason",
      transcriptPath: appTx,
      modelName: "Gemini 4 Carbon (High)",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "critic", Model: "Gemini Helium (Low)", Prompt: "Critique." },
      },
    },
    { quotaSnapshot: snap, nowMs: now }
  );
  assert.equal(singleReason.decision, "allow");
  assert.deepEqual(singleReason.overwrite, { Model: "Gemini 4 Neon (High)" });
  assert.match(singleReason.reason || "", /Rewrote critic subagent model "Gemini Helium \(Low\)" to "Gemini 4 Neon \(High\)"/);
  assert.doesNotMatch(singleReason.reason || "", /to "inherit"/);

  // Skip capping when Neon bucket is RED (or worse severity) while Carbon bucket is GREEN
  const splitBucketSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-4-carbon-high", display: "Gemini 4 Carbon (High)" },
      { slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" },
    ],
    groups: [
      {
        name: "Carbon Pool",
        models: ["Gemini 4 Carbon (High)"],
        buckets: [
          { id: "c-20h", key: "Carbon Pool::c-20h", window: "20h", windowSec: 72000, remainingFraction: 0.9, resetTime: "2026-12-26T02:00:00Z" },
        ],
      },
      {
        name: "Neon Pool",
        models: ["Gemini 4 Neon (High)"],
        buckets: [
          { id: "n-20h", key: "Neon Pool::n-20h", window: "20h", windowSec: 72000, remainingFraction: 0.08, resetTime: "2026-12-26T02:00:00Z" },
        ],
      },
    ],
  };
  const skipCapWhenNeonRed = handlePreSwarm(
    {
      conversationId: "conv-critic-red-cap",
      transcriptPath: appTx,
      modelName: "gemini-4-carbon-high",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "critic", Prompt: "Critique." },
      },
    },
    { quotaSnapshot: splitBucketSnap, nowMs: now }
  );
  assert.equal(skipCapWhenNeonRed.decision, "allow");
  assert.equal(skipCapWhenNeonRed.overwrite, undefined);

  // Populated catalog with no Neon entry returns no overwrite (never injects an unverified model)
  const noNeonCatalogSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-4-carbon-high", display: "Gemini 4 Carbon (High)" },
      { slug: "claude-opus-5-5-high", display: "Claude Opus 5.5 (High)" },
    ],
    groups: [
      {
        name: "Carbon Pool",
        models: ["Gemini 4 Carbon (High)"],
        buckets: [
          { id: "c-20h", key: "Carbon Pool::c-20h", window: "20h", windowSec: 72000, remainingFraction: 0.9, resetTime: "2026-12-26T02:00:00Z" },
        ],
      },
    ],
  };
  const noNeonOverwrite = handlePreSwarm(
    {
      conversationId: "conv-critic-no-neon",
      transcriptPath: appTx,
      modelName: "gemini-4-carbon-high",
      toolCall: {
        name: "invoke_subagent",
        args: { TypeName: "critic", Prompt: "Critique." },
      },
    },
    { quotaSnapshot: noNeonCatalogSnap, nowMs: now }
  );
  assert.equal(noNeonOverwrite.decision, "allow");
  assert.equal(noNeonOverwrite.overwrite, undefined);
});

test("pre-read handles ByteOffset continuations, unscoped/half-bounded reads, 1-line boundary touches, and preserves state on failed post-edit", () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, "pread-overlap-"));

  // 1. ByteOffset > 0 continuations must NOT trigger DUPLICATE READ or HOT FILE RE-READ
  const cidByte = "conv-byte-offset";
  const bigFile = path.join(dir, "huge.ts");
  fs.writeFileSync(bigFile, Array.from({ length: 1200 }, (_, i) => `export const x${i} = "${"a".repeat(80)}";`).join("\n") + "\n", "utf8");
  handlePreRead({ conversationId: cidByte, toolCall: { args: { Path: bigFile, StartLine: 1, EndLine: 800 } } });
  handlePreRead({ conversationId: cidByte, toolCall: { args: { Path: bigFile, StartLine: 1, EndLine: 800, ByteOffset: 46080 } } });
  handlePreRead({ conversationId: cidByte, toolCall: { args: { Path: bigFile, StartLine: 1, EndLine: 800, ByteOffset: 92160 } } });
  handlePreRead({ conversationId: cidByte, toolCall: { args: { Path: bigFile, StartLine: 1, EndLine: 800, ByteOffset: 138240 } } });
  const byteInv = handlePreInvocation({ conversationId: cidByte, invocationNum: 1 });
  assert.equal(byteInv.injectSteps, undefined);

  // 2. Unscoped full-file read records [1, loadedEnd] so subsequent scoped reads trigger DUPLICATE READ & HOT FILE RE-READ
  const cidUnscoped = "conv-unscoped-read";
  const medFile = path.join(dir, "medium.ts");
  fs.writeFileSync(medFile, Array.from({ length: 300 }, (_, i) => `export const l${i + 1} = ${i + 1};`).join("\n") + "\n", "utf8");
  handlePreRead({ conversationId: cidUnscoped, toolCall: { args: { Path: medFile } } });
  handlePreRead({ conversationId: cidUnscoped, toolCall: { args: { Path: medFile, StartLine: 10, EndLine: 50 } } });
  handlePreRead({ conversationId: cidUnscoped, toolCall: { args: { Path: medFile, StartLine: 60, EndLine: 100 } } });
  handlePreRead({ conversationId: cidUnscoped, toolCall: { args: { Path: medFile, StartLine: 110, EndLine: 150 } } });
  const unscopedMsg = handlePreInvocation({ conversationId: cidUnscoped, invocationNum: 1 }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(unscopedMsg, /DUPLICATE READ/);
  assert.match(unscopedMsg, /HOT FILE RE-READ/);

  // 3. Half-bounded reads ({ StartLine: 1 } and { EndLine: 200 }) detect subsequent scoped overlaps
  const cidHalfStart = "conv-half-start";
  handlePreRead({ conversationId: cidHalfStart, toolCall: { args: { Path: medFile, StartLine: 1 } } });
  handlePreRead({ conversationId: cidHalfStart, toolCall: { args: { Path: medFile, StartLine: 50, EndLine: 120 } } });
  handlePreRead({ conversationId: cidHalfStart, toolCall: { args: { Path: medFile, StartLine: 150, EndLine: 220 } } });
  handlePreRead({ conversationId: cidHalfStart, toolCall: { args: { Path: medFile, StartLine: 230, EndLine: 280 } } });
  const halfStartMsg = handlePreInvocation({ conversationId: cidHalfStart, invocationNum: 1 }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(halfStartMsg, /DUPLICATE READ/);
  assert.match(halfStartMsg, /HOT FILE RE-READ/);

  const cidHalfEnd = "conv-half-end";
  handlePreRead({ conversationId: cidHalfEnd, toolCall: { args: { Path: medFile, EndLine: 200 } } });
  handlePreRead({ conversationId: cidHalfEnd, toolCall: { args: { Path: medFile, StartLine: 20, EndLine: 80 } } });
  handlePreRead({ conversationId: cidHalfEnd, toolCall: { args: { Path: medFile, StartLine: 100, EndLine: 160 } } });
  handlePreRead({ conversationId: cidHalfEnd, toolCall: { args: { Path: medFile, StartLine: 180, EndLine: 250 } } });
  const halfEndMsg = handlePreInvocation({ conversationId: cidHalfEnd, invocationNum: 1 }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(halfEndMsg, /DUPLICATE READ/);
  assert.match(halfEndMsg, /HOT FILE RE-READ/);

  // 4. 1-line boundary fencepost touch (1-100 then 100-200, etc.) is NOT flagged as overlap
  const cidFence = "conv-fencepost";
  const virtualFile = "/tmp/fake/fencepost.ts";
  const noExpandCfg = { ...loadConfig(), autoExpandMicroLoop: false, microLoopTriggerCount: 10 };
  handlePreRead({ conversationId: cidFence, toolCall: { args: { Path: virtualFile, StartLine: 1, EndLine: 100 } } }, { config: noExpandCfg });
  handlePreRead({ conversationId: cidFence, toolCall: { args: { Path: virtualFile, StartLine: 100, EndLine: 200 } } }, { config: noExpandCfg });
  handlePreRead({ conversationId: cidFence, toolCall: { args: { Path: virtualFile, StartLine: 200, EndLine: 300 } } }, { config: noExpandCfg });
  handlePreRead({ conversationId: cidFence, toolCall: { args: { Path: virtualFile, StartLine: 300, EndLine: 400 } } }, { config: noExpandCfg });
  assert.equal(handlePreInvocation({ conversationId: cidFence, invocationNum: 1 }).injectSteps, undefined);
  const fenceState = JSON.parse(fs.readFileSync(path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cidFence}.json`), "utf8"));
  assert.equal(Object.values(fenceState.files)[0].overlappingReads, 0);

  // 5-line overlap (96-200 against 1-100) DOES count as overlap
  handlePreRead({ conversationId: cidFence, toolCall: { args: { Path: virtualFile, StartLine: 96, EndLine: 200 } } }, { config: noExpandCfg });
  const fenceOverlapMsg = handlePreInvocation({ conversationId: cidFence, invocationNum: 2 }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(fenceOverlapMsg, /HOT FILE RE-READ/);

  // 5. Failed post-edit preserves unedited read tracking (totalReads & coveredRanges remain intact)
  const cidFailEdit = "conv-failed-post-edit";
  const failFile = "/tmp/fake/unedited-on-error.ts";
  handlePreRead({ conversationId: cidFailEdit, toolCall: { args: { Path: failFile, StartLine: 1, EndLine: 100 } } });
  handlePreRead({ conversationId: cidFailEdit, toolCall: { args: { Path: failFile, StartLine: 1, EndLine: 100 } } });
  handlePreRead({ conversationId: cidFailEdit, toolCall: { args: { Path: failFile, StartLine: 1, EndLine: 100 } } });
  handlePostEdit({
    conversationId: cidFailEdit,
    rootConversationId: cidFailEdit,
    error: "Target not found",
    toolCall: { args: { Path: failFile } },
  });
  const afterFailState = JSON.parse(fs.readFileSync(path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cidFailEdit}.json`), "utf8"));
  const failEntry = Object.values(afterFailState.files)[0];
  assert.equal(failEntry.totalReads, 3);
  assert.equal(failEntry.coveredRanges.length, 3);
  assert.equal(failEntry.editRereadCycles, 0);
  // 4th read now crosses repeatReadWarnCount (4) because failed edit did not reset counters
  handlePreRead({ conversationId: cidFailEdit, toolCall: { args: { Path: failFile, StartLine: 1, EndLine: 100 } } });
  const afterFailMsg = handlePreInvocation({ conversationId: cidFailEdit, invocationNum: 1 }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(afterFailMsg, /HOT FILE RE-READ/);
});

test("concurrent CLI pre-read and post-edit hooks share state lock without losing rootEditCalls or editRereadCycles", async () => {
  const scriptSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "guardrails.mjs");
  const cid = "conv-cli-lock-race";
  const editFiles = [
    "/tmp/fake/race-edit-1.ts",
    "/tmp/fake/race-edit-2.ts",
    "/tmp/fake/race-edit-3.ts",
  ];
  const readFile = "/tmp/fake/race-reader.ts";

  // Seed 1 read on each edited file so each post-edit increments editRereadCycles 0 -> 1
  for (const fp of editFiles) {
    handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 50 } } });
  }

  const runHook = (mode, payload) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--no-warnings", scriptSrc, mode], {
        env: { ...process.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { err += d; });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`${mode} exited ${code}: ${err}`));
        else resolve(out.trim());
      });
      child.stdin.end(JSON.stringify(payload));
    });

  const tasks = [
    ...editFiles.map((fp) =>
      runHook("post-edit", {
        conversationId: cid,
        rootConversationId: cid,
        toolCall: { args: { Path: fp } },
      })
    ),
    ...[0, 1, 2, 3, 4].map((idx) =>
      runHook("pre-read", {
        conversationId: cid,
        toolCall: { args: { Path: readFile, StartLine: idx * 300 + 1, EndLine: idx * 300 + 50 } },
      })
    ),
  ];
  await Promise.all(tasks);

  const finalState = JSON.parse(fs.readFileSync(path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cid}.json`), "utf8"));
  assert.equal(finalState.rootEditCalls, editFiles.length);
  assert.equal(finalState.rootEditedFiles.length, editFiles.length);
  for (const fp of editFiles) {
    const entry = Object.entries(finalState.files).find(([k]) => k.endsWith(path.basename(fp)))?.[1];
    assert.equal(entry?.editRereadCycles, 1, `expected editRereadCycles === 1 for ${fp}`);
  }
  const readerEntry = Object.entries(finalState.files).find(([k]) => k.endsWith(path.basename(readFile)))?.[1];
  assert.equal(readerEntry?.totalReads, 5);
});

test("hasBuilderVerifyField line-by-line parser handles Critic edge cases (code fences, blank lines, headings, stop rules, earlier placeholders)", () => {
  for (const badPrompt of [
    "Scope: src/a.ts\nVerify:\nStop after 2 identical failures.",
    "Scope: src/a.ts\n## Verify\n## Do not touch\nsrc/b.ts",
    "Scope: src/a.ts\nVerify:\n```bash\n```",
    "Scope: src/a.ts\n## Verify\n```bash\n```",
    "Scope: src/a.ts\nVerify:\n```bash",
  ]) {
    const r = handlePreSwarm({
      modelName: "gemini-4-neon-high",
      toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Prompt: badPrompt } },
    });
    assert.equal(r.decision, "deny", `expected deny for prompt: ${JSON.stringify(badPrompt)}`);
  }

  for (const goodPrompt of [
    "Scope: src/a.ts\n## Verify\n\nnpm test",
    "Scope: src/a.ts\n**Verify:**\n\n- `npm test`",
    "Scope: src/a.ts\nVerify:\n```\nnpm test\n```",
    "Scope: src/a.ts\n## Verify\n```bash\nnpm test\n```",
    "Scope: src/a.ts\n**Check:**\n- npm test",
    "Scope: src/a.ts\nCheck: N/A\nVerify: npm test",
  ]) {
    const r = handlePreSwarm({
      modelName: "gemini-4-neon-high",
      toolCall: { name: "invoke_subagent", args: { TypeName: "builder", Prompt: goodPrompt } },
    });
    assert.equal(r.decision, "allow", `expected allow for prompt: ${JSON.stringify(goodPrompt)}`);
  }
});

test("ctxFanoutLimit < 100K does not reset rootEditCalls or infinitely re-fire at 90K, and multi-file rootEditCallBudget omits single-file suffix", () => {
  const cid = "conv-low-fanout-limit";
  const txPath = path.join(tmpRoot, "transcript-low-fanout.jsonl");
  const lowFanoutCfg = {
    ...loadConfig(),
    ctxFanoutLimit: 80_000,
    defaultSubagentBuilderModel: "Custom Builder (Fast)",
  };

  // Spend the 1-file root edit budget
  assert.equal(
    handlePreEdit(
      {
        conversationId: cid,
        rootConversationId: cid,
        modelName: "gemini-4-neon-high",
        lastUserInput: "Refactor module",
        toolCall: { id: "lf-1", args: { Path: "/repo/a.ts" } },
      },
      { config: lowFanoutCfg }
    ).decision,
    "allow"
  );
  handlePostEdit(
    {
      conversationId: cid,
      rootConversationId: cid,
      toolCall: { id: "lf-1", args: { Path: "/repo/a.ts" } },
    },
    { config: lowFanoutCfg }
  );

  // At 85K: fan-out advisory fires once using configured defaultSubagentBuilderModel
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 80000 }) + "\n",
    "utf8"
  );
  const firstFanout = handlePreInvocation(
    { conversationId: cid, rootConversationId: cid, invocationNum: 5, transcriptPath: txPath },
    { config: lowFanoutCfg }
  );
  const firstMsg = firstFanout.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(firstMsg, /FAN-OUT ADVISORY 85K >= 80K/);
  assert.match(firstMsg, /omit Model for Custom Builder \(Fast\)/);

  // At 90K: must NOT reset rootEditCalls or re-fire FAN-OUT ADVISORY (resetThreshold is floor(80K * 0.7) = 56K)
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 85000 }) + "\n",
    "utf8"
  );
  const secondFanout = handlePreInvocation(
    { conversationId: cid, rootConversationId: cid, invocationNum: 6, transcriptPath: txPath },
    { config: lowFanoutCfg }
  );
  assert.equal(secondFanout.injectSteps, undefined);
  const stateAt90K = JSON.parse(fs.readFileSync(path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cid}.json`), "utf8"));
  assert.equal(stateAt90K.rootEditCalls, 1);
  assert.equal(stateAt90K.rootEditedFiles.length, 1);

  // Multi-file rootEditCallBudget message omits "on <file>" when rootEditBudget > 1
  const multiCid = "conv-multi-call-budget";
  const multiCfg = { ...loadConfig(), rootEditBudget: 2, rootEditCallBudget: 3 };
  for (const [id, fp] of [["m1", "/repo/a.ts"], ["m2", "/repo/a.ts"], ["m3", "/repo/b.ts"]]) {
    assert.equal(
      handlePreEdit(
        {
          conversationId: multiCid,
          rootConversationId: multiCid,
          modelName: "gemini-4-neon-high",
          lastUserInput: "Edit two files",
          toolCall: { id, args: { Path: fp } },
        },
        { config: multiCfg }
      ).decision,
      "allow"
    );
    handlePostEdit(
      {
        conversationId: multiCid,
        rootConversationId: multiCid,
        toolCall: { id, args: { Path: fp } },
      },
      { config: multiCfg }
    );
  }
  const fourthMulti = handlePreEdit(
    {
      conversationId: multiCid,
      rootConversationId: multiCid,
      modelName: "gemini-4-neon-high",
      lastUserInput: "Edit two files",
      toolCall: { id: "m4", args: { Path: "/repo/b.ts" } },
    },
    { config: multiCfg }
  );
  assert.equal(fourthMulti.decision, "deny");
  assert.match(fourthMulti.reason, /Root edit budget \(3 code edits\/turn\) reached\./);
  assert.doesNotMatch(fourthMulti.reason, /on b\.ts/);

  // invNum === 0 resets rootEditCalls even if rootEditedFiles was empty
  const inv0Cid = "conv-inv0-calls-reset";
  fs.writeFileSync(
    path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${inv0Cid}.json`),
    JSON.stringify({ rootEditedFiles: [], rootEditCalls: 3, pendingRootEdits: [] }),
    "utf8"
  );
  handlePreInvocation({ conversationId: inv0Cid, invocationNum: 0 });
  const afterInv0 = JSON.parse(fs.readFileSync(path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${inv0Cid}.json`), "utf8"));
  assert.equal(afterInv0.rootEditCalls, 0);
});

test("domain-tiered spatial/3D/Blender/shader builder routing upgrades omitted Model/model to Helium High in GREEN and falls back in AMBER or alias mode", () => {
  const now = Date.parse("2026-12-28T10:00:00Z");
  const appTx = "/Users/example/.gemini/antigravity/brain/abc/transcript.jsonl";
  const cliTx = "/Users/example/.gemini/antigravity-cli/brain/abc/transcript.jsonl";
  const makeSpatialSnap = (geminiRem) => ({
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-high", display: "Gemini Helium (High)" },
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
      { slug: "gemini-4-neon-high", display: "Gemini 4 Neon (High)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: [
          "Gemini Helium (High)",
          "Gemini Helium (Medium)",
          "Gemini Helium (Low)",
          "Gemini 4 Neon (High)",
        ],
        buckets: [
          {
            id: "g-20h",
            key: "Gemini Models::g-20h",
            window: "20h",
            windowSec: 72000,
            remainingFraction: geminiRem,
            resetTime: "2026-12-29T02:00:00Z",
          },
        ],
      },
    ],
  });

  // 1. All spatial/3D/Blender/shader keywords route omitted builder subagent to Gemini Helium (High) in GREEN
  for (const [role, prompt] of [
    ["Blender Prop Artist", "Scope: scripts/prop.py\nDo not touch: ui/\nVerify: pytest"],
    ["Shader Author", "Scope: shaders/water.gdshader\nDo not touch: src/\nVerify: npm test"],
    ["Builder", "Scope: shaders/common.gdshaderinc\nDo not touch: src/\nVerify: npm test"],
    ["Builder", "Scope: scripts/bevel.py using bmesh and bpy\nDo not touch: ui/\nVerify: pytest"],
    ["Builder", "Scope: physics/collision.ts swept-obb and quaternion slerp\nDo not touch: ui/\nVerify: npm test"],
    ["Builder", "Scope: anim/ik.ts rig_kinematics & 3d-kinematic solver\nDo not touch: ui/\nVerify: npm test"],
    ["Builder", "Scope: baking/bake.ts uv2 lightmap unwrap\nDo not touch: ui/\nVerify: npm test"],
  ]) {
    const res = handlePreSwarm(
      {
        conversationId: "conv-spatial-sub-green",
        transcriptPath: appTx,
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "builder", Role: role, Prompt: prompt },
        },
      },
      { quotaSnapshot: makeSpatialSnap(0.9), nowMs: now }
    );
    assert.equal(res.decision, "allow", `expected allow for ${role} / ${prompt}`);
    assert.deepEqual(res.overwrite, { Model: "Gemini Helium (High)" });
  }

  // 2. Swarm add worker with omitted model & spatial brief routes to gemini-helium-high in GREEN
  const swarmGreen = handlePreSwarm(
    {
      conversationId: "conv-spatial-swarm-green",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "shader-worker",
          brief: "Tune water.gdshader and uv2 lightmap reflections.",
        },
      },
    },
    { quotaSnapshot: makeSpatialSnap(0.9), nowMs: now }
  );
  assert.equal(swarmGreen.decision, "allow");
  assert.equal(swarmGreen.overwrite?.model, "gemini-helium-high");

  // 3. AMBER quota falls back cleanly to Low (or Medium when High alone is AMBER / absent from catalog)
  const subAmber = handlePreSwarm(
    {
      conversationId: "conv-spatial-sub-amber",
      transcriptPath: appTx,
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "builder",
          Role: "Blender Rigging Builder",
          Prompt: "Scope: rig.py bpy quaternion\nDo not touch: app/\nVerify: pytest",
        },
      },
    },
    { quotaSnapshot: makeSpatialSnap(0.25), nowMs: now }
  );
  assert.equal(subAmber.decision, "allow");
  assert.deepEqual(subAmber.overwrite, { Model: "Gemini Helium (Low)" });

  const swarmAmber = handlePreSwarm(
    {
      conversationId: "conv-spatial-swarm-amber",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "blender-worker",
          brief: "Generate bmesh hull with swept_obb bounds.",
        },
      },
    },
    { quotaSnapshot: makeSpatialSnap(0.25), nowMs: now }
  );
  assert.equal(swarmAmber.decision, "allow");
  assert.equal(swarmAmber.overwrite?.model, "gemini-helium-low");

  // Split-effort pools where Helium High is AMBER while Helium Medium is GREEN fall back cleanly to Medium
  const splitEffortSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-high", display: "Gemini Helium (High)" },
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
    ],
    groups: [
      {
        name: "Helium High Pool",
        models: ["Gemini Helium (High)"],
        buckets: [
          { id: "hh", key: "Helium High Pool::hh", window: "20h", windowSec: 72000, remainingFraction: 0.25, resetTime: "2026-12-29T02:00:00Z" },
        ],
      },
      {
        name: "Helium Standard Pool",
        models: ["Gemini Helium (Medium)", "Gemini Helium (Low)"],
        buckets: [
          { id: "hs", key: "Helium Standard Pool::hs", window: "20h", windowSec: 72000, remainingFraction: 0.9, resetTime: "2026-12-29T02:00:00Z" },
        ],
      },
    ],
  };
  const splitFallback = handlePreSwarm(
    {
      conversationId: "conv-spatial-split",
      transcriptPath: appTx,
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "builder",
          Prompt: "Scope: shaders/sky.gdshader\nDo not touch: src/\nVerify: npm test",
        },
      },
    },
    { quotaSnapshot: splitEffortSnap, nowMs: now }
  );
  assert.equal(splitFallback.decision, "allow");
  assert.deepEqual(splitFallback.overwrite, { Model: "Gemini Helium (Medium)" });

  // 4. Alias-only CLI/IDE surface or subagentModelMode: "alias" falls back cleanly to "inherit"
  const aliasCli = handlePreSwarm(
    {
      conversationId: "conv-spatial-cli",
      transcriptPath: cliTx,
      modelName: "gemini-4-neon-high",
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "builder",
          Prompt: "Scope: shaders/sky.gdshader\nDo not touch: src/\nVerify: npm test",
        },
      },
    },
    { quotaSnapshot: makeSpatialSnap(0.9), nowMs: now }
  );
  assert.equal(aliasCli.decision, "allow");
  assert.deepEqual(aliasCli.overwrite, { Model: "inherit" });

  // 5. Explicit Model on spatial builder work is preserved untouched
  const explicitKept = handlePreSwarm(
    {
      conversationId: "conv-spatial-explicit",
      transcriptPath: appTx,
      modelName: "gemini-4-neon-high",
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "builder",
          Model: "Gemini 4 Neon (High)",
          Prompt: "Scope: shaders/sky.gdshader\nDo not touch: src/\nVerify: npm test",
        },
      },
    },
    { quotaSnapshot: makeSpatialSnap(0.9), nowMs: now }
  );
  assert.equal(explicitKept.decision, "allow");
  assert.equal(explicitKept.overwrite, undefined);
});

test("Round 1 Critic probes: swarm isolated-worktree $PWD hygiene, tasks-aware isSpatialSwarm (3A), Do-not-touch spatial stripping (3B), and High-absent fallback status accuracy (3C)", () => {
  const now = Date.parse("2026-12-29T10:00:00Z");
  const appTx = "/Users/example/.gemini/antigravity/brain/abc/transcript.jsonl";

  const fullSpatialSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-high", display: "Gemini Helium (High)" },
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (High)", "Gemini Helium (Medium)", "Gemini Helium (Low)"],
        buckets: [
          {
            id: "g-20h",
            key: "Gemini Models::g-20h",
            window: "20h",
            windowSec: 72000,
            remainingFraction: 0.9,
            resetTime: "2026-12-30T02:00:00Z",
          },
        ],
      },
    ],
  };

  // 1. Swarm worker hygiene block includes the $PWD isolated-worktree rule matching self subagents
  for (const brief of [
    "Implement UI widget.",
    "Use node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline src/a.ts --workspace \"$PWD\".",
  ]) {
    const hygieneRes = handlePreSwarm(
      {
        conversationId: "conv-r1-swarm-hygiene",
        toolCall: {
          name: "swarm",
          args: { action: "add", name: "ui-worker", model: "gemini-helium-medium", brief },
        },
      },
      { quotaSnapshot: fullSpatialSnap, nowMs: now }
    );
    assert.equal(hygieneRes.decision, "allow");
    const injectedBrief = hygieneRes.overwrite?.brief || "";
    assert.match(injectedBrief, /\[SWARM WORKER HYGIENE\]/);
    assert.match(injectedBrief, /isolated share\/branch workspace/i);
    assert.match(injectedBrief, /\$PWD/);
    assert.match(injectedBrief, /node tools\/worktree-bootstrap\.mjs/);
    assert.match(injectedBrief, /--workspace "\$PWD"/);
    assert.match(injectedBrief, /\.worktrees\/<slug>/);
  }

  // 2. Probe 3A: sharded `swarm add` with spatial targets in `args.tasks` routes to gemini-helium-high,
  // while nonexistent `args.role` is ignored
  const shardedShaderSwarm = handlePreSwarm(
    {
      conversationId: "conv-r1-3a-shader",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "shard-worker",
          tasks: [null, "shaders/water.gdshader", "shaders/foam.gdshader"],
          brief: "Implement assigned shard cleanly and run tests.",
        },
      },
    },
    { quotaSnapshot: fullSpatialSnap, nowMs: now }
  );
  assert.equal(shardedShaderSwarm.decision, "allow");
  assert.equal(shardedShaderSwarm.overwrite?.model, "gemini-helium-high");
  assert.match(
    shardedShaderSwarm.reason || "",
    /Pinned omitted spatial\/3D\/shader swarm worker model to "gemini-helium-high" \(GREEN\)\./
  );

  const shardedBlenderSwarm = handlePreSwarm(
    {
      conversationId: "conv-r1-3a-blender",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "prop-shard",
          tasks: ["tools/prop_a.py (bpy + bmesh)", "tools/prop_b.py (uv2 lightmap)"],
          brief: "Complete your assigned asset script.",
        },
      },
    },
    { quotaSnapshot: fullSpatialSnap, nowMs: now }
  );
  assert.equal(shardedBlenderSwarm.decision, "allow");
  assert.equal(shardedBlenderSwarm.overwrite?.model, "gemini-helium-high");

  const bogusRoleSwarm = handlePreSwarm(
    {
      conversationId: "conv-r1-3a-bogus-role",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          role: "Blender Shader Author",
          name: "docs-worker",
          tasks: ["docs/README.md", "src/ui/button.tsx"],
          brief: "Update button docs.",
        },
      },
    },
    { quotaSnapshot: fullSpatialSnap, nowMs: now }
  );
  assert.equal(bogusRoleSwarm.decision, "allow");
  assert.equal(bogusRoleSwarm.overwrite?.model, "gemini-helium-medium");
  assert.doesNotMatch(bogusRoleSwarm.reason || "", /spatial\/3D\/shader/i);

  // 3. Probe 3B: `Do not touch:` / `### Do not touch` spatial mentions do NOT false-upgrade plain UI/docs builders
  for (const plainPrompt of [
    "### Scope\nUpdate `src/ui/hud.ts` and `docs/guide.md`.\n\n### Do not touch\n- `shaders/water.gdshader`\n- `shaders/common.gdshaderinc`\n- `scripts/blender_export.py` (bmesh, bpy, uv2, lightmap)\n\n### Verify\n`npm test`\n\n### Stop rule\nStop after 2 identical failures.",
    "Scope: docs/README.md\nDo not touch: shaders/water.gdshader, physics/swept-obb.ts, quaternion.ts\nVerify: npm test\nStop rule: stop after 2 identical failures",
    "Scope: src/theme.css\nDo not touch:\n- shaders/water.gdshader\n- anim/rig_kinematics.ts (3d-kinematic)\n\nVerify: npm test",
    "1. **Scope:** Edit `src/panel.tsx`\n2. **Do not touch:**\n   - `shaders/water.gdshader`\n   - `tools/blender_rig.py`\n3. **Verify:** `npm test`\n4. **Stop rule:** Stop after 2 identical failures.",
    "Scope: src/ui.ts. Do not touch: shaders/water.gdshader. Verify: npm test.",
    "Scope: src/ui.ts\nVerify: npm test\n### Do not touch\n- shaders/water.gdshader",
  ]) {
    const plainSub = handlePreSwarm(
      {
        conversationId: "conv-r1-3b-sub",
        transcriptPath: appTx,
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "builder", Role: "UI Docs Builder", Prompt: plainPrompt },
        },
      },
      { quotaSnapshot: fullSpatialSnap, nowMs: now }
    );
    assert.equal(plainSub.decision, "allow");
    assert.deepEqual(plainSub.overwrite, { Model: "Gemini Helium (Medium)" });
    assert.doesNotMatch(plainSub.reason || "", /spatial\/3D\/shader/i);
  }

  // Sharded swarm tasks: task 1 mentions .gdshader only under Do not touch while task 2 is plain UI -> Medium;
  // when task 2 has real spatial Scope -> High
  const dntTasksPlain = handlePreSwarm(
    {
      conversationId: "conv-r1-3b-tasks-plain",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "ui-shards",
          tasks: [
            "Scope: src/a.ts\n### Do not touch\n- shaders/water.gdshader",
            "Scope: src/b.ts",
          ],
          brief: "Update UI components.\nDo not touch: shaders/sky.gdshader",
        },
      },
    },
    { quotaSnapshot: fullSpatialSnap, nowMs: now }
  );
  assert.equal(dntTasksPlain.overwrite?.model, "gemini-helium-medium");
  assert.doesNotMatch(dntTasksPlain.reason || "", /spatial\/3D\/shader/i);

  const dntTasksMixedSpatial = handlePreSwarm(
    {
      conversationId: "conv-r1-3b-tasks-spatial",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "mixed-shards",
          tasks: [
            "Scope: src/a.ts\n### Do not touch\n- shaders/water.gdshader",
            "Scope: shaders/sky.gdshader",
          ],
          brief: "Complete your shard.",
        },
      },
    },
    { quotaSnapshot: fullSpatialSnap, nowMs: now }
  );
  assert.equal(dntTasksMixedSpatial.overwrite?.model, "gemini-helium-high");

  // Real spatial Scope placed AFTER a Do not touch section still upgrades to Helium High
  for (const spatialAfterDntPrompt of [
    "Do not touch: src/ui.ts\nScope: shaders/water.gdshader\nVerify: npm test",
    "### Do not touch\n- `shaders/water.gdshader`\n\n### Scope\nUpdate `shaders/sky.gdshader`.\n\n### Verify\n`npm test`",
  ]) {
    const spatialSub = handlePreSwarm(
      {
        conversationId: "conv-r1-3b-after-dnt",
        transcriptPath: appTx,
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "builder", Role: "Builder", Prompt: spatialAfterDntPrompt },
        },
      },
      { quotaSnapshot: fullSpatialSnap, nowMs: now }
    );
    assert.equal(spatialSub.decision, "allow");
    assert.deepEqual(spatialSub.overwrite, { Model: "Gemini Helium (High)" });
    assert.match(
      spatialSub.reason || "",
      /Pinned spatial\/3D\/shader builder subagent model to "Gemini Helium \(High\)" \(GREEN\)\./
    );
  }

  // 4. Probe 3C: When Helium High is absent from catalog, fallback to Medium/Low uses accurate standard builder status message
  const noHighCatalogSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Medium)", "Gemini Helium (Low)"],
        buckets: [
          {
            id: "g-20h",
            key: "Gemini Models::g-20h",
            window: "20h",
            windowSec: 72000,
            remainingFraction: 0.9,
            resetTime: "2026-12-30T02:00:00Z",
          },
        ],
      },
    ],
  };

  const fallbackSubMedium = handlePreSwarm(
    {
      conversationId: "conv-r1-3c-sub-med",
      transcriptPath: appTx,
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "builder",
          Role: "Shader Builder",
          Prompt: "Scope: shaders/water.gdshader\nDo not touch: src/ui.ts\nVerify: npm test",
        },
      },
    },
    { quotaSnapshot: noHighCatalogSnap, nowMs: now }
  );
  assert.equal(fallbackSubMedium.decision, "allow");
  assert.deepEqual(fallbackSubMedium.overwrite, { Model: "Gemini Helium (Medium)" });
  assert.match(
    fallbackSubMedium.reason || "",
    /Pinned builder subagent model to "Gemini Helium \(Medium\)" \(GREEN\)\./
  );
  assert.doesNotMatch(fallbackSubMedium.reason || "", /spatial\/3D\/shader/i);

  const fallbackSwarmMedium = handlePreSwarm(
    {
      conversationId: "conv-r1-3c-swarm-med",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "shader-worker",
          brief: "Tune shaders/water.gdshader reflections.",
        },
      },
    },
    { quotaSnapshot: noHighCatalogSnap, nowMs: now }
  );
  assert.equal(fallbackSwarmMedium.decision, "allow");
  assert.equal(fallbackSwarmMedium.overwrite?.model, "gemini-helium-medium");
  assert.match(
    fallbackSwarmMedium.reason || "",
    /Pinned omitted swarm worker model to "gemini-helium-medium" \(GREEN\)\./
  );
  assert.doesNotMatch(fallbackSwarmMedium.reason || "", /spatial\/3D\/shader/i);

  // Catalog with ONLY Helium Low (both High and Medium absent) also labels Low accurately without spatial claim
  const onlyLowCatalogSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [{ slug: "gemini-helium-low", display: "Gemini Helium (Low)" }],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (Low)"],
        buckets: [
          {
            id: "g-20h",
            key: "Gemini Models::g-20h",
            window: "20h",
            windowSec: 72000,
            remainingFraction: 0.9,
            resetTime: "2026-12-30T02:00:00Z",
          },
        ],
      },
    ],
  };

  const fallbackSubLow = handlePreSwarm(
    {
      conversationId: "conv-r1-3c-sub-low",
      transcriptPath: appTx,
      toolCall: {
        name: "invoke_subagent",
        args: {
          TypeName: "builder",
          Prompt: "Scope: shaders/water.gdshader\nVerify: npm test",
        },
      },
    },
    { quotaSnapshot: onlyLowCatalogSnap, nowMs: now }
  );
  assert.deepEqual(fallbackSubLow.overwrite, { Model: "Gemini Helium (Low)" });
  assert.match(
    fallbackSubLow.reason || "",
    /Pinned builder subagent model to "Gemini Helium \(Low\)" \(GREEN\)\./
  );
  assert.doesNotMatch(fallbackSubLow.reason || "", /spatial\/3D\/shader/i);

  const fallbackSwarmLow = handlePreSwarm(
    {
      conversationId: "conv-r1-3c-swarm-low",
      toolCall: {
        name: "swarm",
        args: {
          action: "add",
          name: "blender-worker",
          tasks: ["scripts/prop.py (bmesh)"],
          brief: "Build prop.",
        },
      },
    },
    { quotaSnapshot: onlyLowCatalogSnap, nowMs: now }
  );
  assert.equal(fallbackSwarmLow.overwrite?.model, "gemini-helium-low");
  assert.match(
    fallbackSwarmLow.reason || "",
    /Pinned omitted swarm worker model to "gemini-helium-low" \(GREEN\)\./
  );
  assert.doesNotMatch(fallbackSwarmLow.reason || "", /spatial\/3D\/shader/i);
});

test("Round 2 Critic PROBE_F_DNT_BLANK_LINE: inline and heading Do-not-touch sections exit on blank-line / plain-paragraph prose while stripping inline values and indented continuation bullets", () => {
  const now = Date.parse("2026-12-29T22:30:00Z");
  const appTx = "/Users/example/.gemini/antigravity/brain/abc/transcript.jsonl";

  const fullSpatialSnap = {
    version: 1,
    fetchedAt: new Date(now).toISOString(),
    models: [
      { slug: "gemini-helium-high", display: "Gemini Helium (High)" },
      { slug: "gemini-helium-medium", display: "Gemini Helium (Medium)" },
      { slug: "gemini-helium-low", display: "Gemini Helium (Low)" },
    ],
    groups: [
      {
        name: "Gemini Models",
        models: ["Gemini Helium (High)", "Gemini Helium (Medium)", "Gemini Helium (Low)"],
        buckets: [
          {
            id: "g-20h",
            key: "Gemini Models::g-20h",
            window: "20h",
            windowSec: 72000,
            remainingFraction: 0.9,
            resetTime: "2026-12-30T18:00:00Z",
          },
        ],
      },
    ],
  };

  // Direct unit checks on stripDoNotTouchSections
  assert.match(
    stripDoNotTouchSections(
      "Do not touch: ui/hud.tsx\n\nUpdate shaders/water.gdshader to add shoreline foam.\nVerify: npm test"
    ),
    /shaders\/water\.gdshader/
  );
  assert.match(
    stripDoNotTouchSections(
      "### Do not touch\n- ui/hud.tsx\n- ui/theme.ts\n\nUpdate shaders/water.gdshader to add shoreline foam.\nVerify: npm test"
    ),
    /shaders\/water\.gdshader/
  );
  assert.doesNotMatch(
    stripDoNotTouchSections("Do not touch: shaders/water.gdshader\nVerify: npm test"),
    /shaders\/water\.gdshader/
  );
  const unseparatedFenceStripped = stripDoNotTouchSections(
    "Do not touch: ui/hud.tsx\n```gdshader\n// shaders/water.gdshader\nshader_type spatial;\n```\nVerify: npm test"
  );
  assert.doesNotMatch(unseparatedFenceStripped, /ui\/hud\.tsx/);
  assert.match(unseparatedFenceStripped, /shaders\/water\.gdshader/);

  // 1. Prompts where real spatial prose follows inline or heading Do-not-touch without a `Scope:` header
  for (const spatialPrompt of [
    "Do not touch: ui/hud.tsx\n\nUpdate shaders/water.gdshader to fix shoreline foam.\nVerify: npm test",
    "Do not touch: ui/hud.tsx\nUpdate shaders/water.gdshader to fix shoreline foam.\nVerify: npm test",
    "Do not touch: ui/hud.tsx\n\n- Update shaders/water.gdshader uniform bindings\nVerify: npm test",
    "- **Do not touch:** foo.ts\n  - ui/hud.tsx\nUpdate shaders/water.gdshader to add caustics.\nVerify: npm test",
    "- **Do not touch:** ui/hud.tsx\n- Update shaders/water.gdshader to add caustics.\n- **Verify:** npm test",
    "1. **Do not touch:** ui/hud.tsx\n2. Update shaders/water.gdshader to add caustics.\n3. **Verify:** npm test",
    "### Do not touch\n- ui/hud.tsx\n\nUpdate shaders/water.gdshader to fix shoreline foam.\nVerify: npm test",
    "### Do not touch\n- foo.ts\n- bar.ts\n\nUpdate shaders/water.gdshader to add caustics. Verify: npm test",
    "### Do not touch\n\n- foo.ts\n\n**Update** `shaders/water.gdshader` to add caustics.\nVerify: npm test",
    "### Do not touch: ui/hud.tsx\n\nUpdate shaders/water.gdshader to add caustics.\nVerify: npm test",
    "Do not touch: ui/hud.tsx\n```gdshader\n// shaders/water.gdshader\nshader_type spatial;\n```\nVerify: npm test",
    "### Do not touch: ui/hud.tsx\n```python\nimport bmesh\n```\nVerify: npm test",
  ]) {
    const subRes = handlePreSwarm(
      {
        conversationId: "conv-r2-probe-f-spatial",
        transcriptPath: appTx,
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "builder", Role: "Builder", Prompt: spatialPrompt },
        },
      },
      { quotaSnapshot: fullSpatialSnap, nowMs: now }
    );
    assert.equal(subRes.decision, "allow", `expected allow for:\n${spatialPrompt}`);
    assert.deepEqual(
      subRes.overwrite,
      { Model: "Gemini Helium (High)" },
      `expected Gemini Helium (High) for:\n${spatialPrompt}`
    );

    const swarmRes = handlePreSwarm(
      {
        conversationId: "conv-r2-probe-f-swarm",
        toolCall: {
          name: "swarm",
          args: { action: "add", name: "worker-f", brief: spatialPrompt },
        },
      },
      { quotaSnapshot: fullSpatialSnap, nowMs: now }
    );
    assert.equal(swarmRes.decision, "allow");
    assert.equal(
      swarmRes.overwrite?.model,
      "gemini-helium-high",
      `expected gemini-helium-high for:\n${spatialPrompt}`
    );
  }

  // 2. Spatial mentions strictly inside inline `Do not touch:`, indented continuation bullets,
  // or loose heading bullet lists still strip cleanly and stay on Gemini Helium (Medium)
  for (const nonSpatialPrompt of [
    "Scope: ui/hud.tsx\nDo not touch: shaders/water.gdshader\n\nUpdate ui/hud.tsx layout.\nVerify: npm test",
    "- **Do not touch:** foo.ts\n  - shaders/water.gdshader\n  - scripts/prop.py (bmesh)\nUpdate ui/hud.tsx layout.\nVerify: npm test",
    "Do not touch: foo.ts\n  - shaders/water.gdshader\n\nUpdate ui/hud.tsx layout.\nVerify: npm test",
    "### Do not touch\n\n- shaders/water.gdshader\n\n- scripts/prop.py (bmesh)\n\nUpdate ui/hud.tsx layout.\nVerify: npm test",
    "### Do not touch\n```text\nshaders/water.gdshader\n\nscripts/prop.py (bmesh)\n```\n\nUpdate ui/hud.tsx layout.\nVerify: npm test",
    "- **Do not touch:** legacy files:\n  ```text\n  shaders/water.gdshader\n  ```\nUpdate ui/hud.tsx layout.\nVerify: npm test",
  ]) {
    const plainRes = handlePreSwarm(
      {
        conversationId: "conv-r2-probe-f-plain",
        transcriptPath: appTx,
        toolCall: {
          name: "invoke_subagent",
          args: { TypeName: "builder", Role: "UI Builder", Prompt: nonSpatialPrompt },
        },
      },
      { quotaSnapshot: fullSpatialSnap, nowMs: now }
    );
    assert.equal(plainRes.decision, "allow", `expected allow for:\n${nonSpatialPrompt}`);
    assert.deepEqual(
      plainRes.overwrite,
      { Model: "Gemini Helium (Medium)" },
      `expected Gemini Helium (Medium) for:\n${nonSpatialPrompt}`
    );
    assert.doesNotMatch(plainRes.reason || "", /spatial\/3D\/shader/i);
  }
});
