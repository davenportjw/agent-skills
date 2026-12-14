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

test("auto-quarantines un-redirected flutter test, skips rtk-covered commands and redirected commands", () => {
  const res = handlePreCommand({ toolCall: { args: { CommandLine: "flutter test" } } });
  assert.equal(res.decision, "allow");
  assert.match(res.overwrite?.CommandLine || "", /tail -n 120/);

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

test("PreInvocation fires 150K/185K context, truncated log, and swarm polling alerts once per threshold", () => {
  const cid = "conv-pre-inv";
  const txPath = path.join(tmpRoot, "transcript.jsonl");
  const lines = [
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 150000, tool_calls: [{ name: "read_board" }] }),
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 151000, tool_calls: [{ name: "read_board" }] }),
    JSON.stringify({ type: "TOOL_RESPONSE", content: "... The tool's output was truncated ..." }),
  ];
  fs.writeFileSync(txPath, lines.join("\n") + "\n", "utf8");

  const first = handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath });
  const msg1 = first.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(msg1, /CONTEXT 156K >= 150K/);
  assert.match(msg1, /LOG QUARANTINE/);
  assert.match(msg1, /SWARM POLLING/);

  const second = handlePreInvocation({ conversationId: cid, invocationNum: 11, transcriptPath: txPath });
  assert.equal(second.injectSteps, undefined);

  fs.appendFileSync(
    txPath,
    JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 6000, cache_read_tokens: 185000, tool_calls: [{ name: "edit_file" }] }) + "\n"
  );
  const third = handlePreInvocation({ conversationId: cid, invocationNum: 12, transcriptPath: txPath });
  const msg3 = third.injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(msg3, /CONTEXT 191K >= 185K/);
  assert.match(msg3, /STOP launching new waves or multi-file edits above 185K/);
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

  // Build up 3 pre-compaction reads (including micro-slices) + 150K/185K warnings
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 200 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 201, EndLine: 400 } } }).overwrite, undefined);
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 401, EndLine: 500 } } }).overwrite?.EndLine, 1100);

  fs.writeFileSync(
    txPath,
    [
      JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 151000 }),
      JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 186000 }),
    ].join("\n") + "\n",
    "utf8"
  );
  const w1 = handlePreInvocation({ conversationId: cid, invocationNum: 15, transcriptPath: txPath });
  assert.match(w1.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 191K >= 185K/);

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
        cache_read_tokens: 301590,
        output_tokens: 5082,
        content: "# Resuming from a compaction\n...",
      }),
      JSON.stringify({ step_index: 18, type: "USER_INPUT", content: "<USER_REQUEST>continue</USER_REQUEST>" }),
    ].join("\n") + "\n"
  );

  // Turn 1 right after CHECKPOINT (no post-checkpoint PLANNER_RESPONSE yet): must NOT fire on CHECKPOINT's 304K tokens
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

  // Re-climbing past 150K in the new cycle MUST warn again
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 45, type: "PLANNER_RESPONSE", input_tokens: 3500, cache_read_tokens: 150500 }) + "\n"
  );
  const w2 = handlePreInvocation({ conversationId: cid, invocationNum: 45, transcriptPath: txPath });
  assert.match(w2.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 154K >= 150K/);

  // Same cycle stays one-shot until 185K
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 46, transcriptPath: txPath }).injectSteps, undefined);

  // Re-climbing past 185K in the new cycle MUST warn again
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 55, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 186000 }) + "\n"
  );
  const w3 = handlePreInvocation({ conversationId: cid, invocationNum: 55, transcriptPath: txPath });
  assert.match(w3.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 190K >= 185K/);

  // A second compaction resets cleanly again
  fs.appendFileSync(
    txPath,
    JSON.stringify({
      step_index: 56,
      type: "CHECKPOINT",
      created_at: "2026-12-12T05:00:00Z",
      input_tokens: 2000,
      cache_read_tokens: 192000,
      output_tokens: 4900,
      content: "# Resuming from a compaction\n...",
    }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 57, transcriptPath: txPath }).injectSteps, undefined);
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 80, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 152000 }) + "\n"
  );
  const w4 = handlePreInvocation({ conversationId: cid, invocationNum: 80, transcriptPath: txPath });
  assert.match(w4.injectSteps?.[0]?.systemMessage?.systemMessage || "", /CONTEXT 156K >= 150K/);
});

test("PreInvocation resets latches on genuine <100K drop even if CHECKPOINT scrolled past tail, without flapping on minor dips", () => {
  const cid = "conv-hysteresis-reset";
  const txPath = path.join(tmpRoot, "transcript-hysteresis.jsonl");

  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 152000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 156K >= 150K/
  );

  // Minor dip to 145K and back to 158K must NOT re-fire
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 11, type: "PLANNER_RESPONSE", input_tokens: 3000, cache_read_tokens: 142000 }) + "\n",
    "utf8"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 11, transcriptPath: txPath }).injectSteps, undefined);
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 12, type: "PLANNER_RESPONSE", input_tokens: 3000, cache_read_tokens: 155000 }) + "\n",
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

  // Subsequent re-climb to 155K fires again
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 40, type: "PLANNER_RESPONSE", input_tokens: 3000, cache_read_tokens: 152000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 40, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 155K >= 150K/
  );
});

test("PreInvocation fires configurable +35K follow-up nudges past hard limit with stop-wave directive and supports legacy state files", () => {
  const cid = "conv-escalate";
  const txPath = path.join(tmpRoot, "transcript-escalate.jsonl");
  assert.equal(loadConfig().ctxRepeatStep, 35000);

  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 186000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 191K >= 185K.*STOP launching new waves or multi-file edits above 185K/
  );

  // 220K is below 191K + 35K (226K) -> silent
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 215000 }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 15, transcriptPath: txPath }).injectSteps, undefined);

  // 227K crosses 226K -> follow-up nudge fires once with stop-wave directive
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 18, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 222000 }) + "\n"
  );
  const escMsg = handlePreInvocation({ conversationId: cid, invocationNum: 18, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "";
  assert.match(escMsg, /CONTEXT 227K.*Still uncompacted above 185K/);
  assert.match(escMsg, /STOP launching new waves or multi-file edits above 185K/);
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 19, transcriptPath: txPath }).injectSteps, undefined);

  // ctxRepeatStep: 0 disables follow-ups
  const cidNoRep = "conv-no-repeat";
  const cfgNoRep = { ...loadConfig(), ctxRepeatStep: 0 };
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 186000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cidNoRep, invocationNum: 1, transcriptPath: txPath }, { config: cfgNoRep }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 191K >= 185K/
  );
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 300000 }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cidNoRep, invocationNum: 5, transcriptPath: txPath }, { config: cfgNoRep }).injectSteps, undefined);

  // Legacy state file (ctx185Warned=true without nextCtxWarnAt) escalates cleanly at ctxHardLimit + ctxRepeatStep (220K)
  const cidLegacy = "conv-legacy-state";
  fs.writeFileSync(
    path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cidLegacy}.json`),
    JSON.stringify({ files: {}, pendingNotices: [], ctx150Warned: true, ctx185Warned: true, lastTruncWarnInv: -10, lastPollWarnInv: -10 }),
    "utf8"
  );
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 20, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 217000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cidLegacy, invocationNum: 20, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 222K.*Still uncompacted above 185K/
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

test("pre-swarm rewrites invoke_subagent Model: 'pro' to 'inherit' and passes valid models", () => {
  const rewritten = handlePreSwarm({
    toolCall: {
      name: "invoke_subagent",
      args: { TypeName: "self", Role: "Backend Fixer", Model: "Pro", Prompt: "Fix tests" },
    },
  });
  assert.equal(rewritten.decision, "allow");
  assert.equal(rewritten.reason, "Rewrote Model: 'pro' to 'inherit' per delegation policy.");
  assert.deepEqual(rewritten.overwrite, { Model: "inherit" });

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
