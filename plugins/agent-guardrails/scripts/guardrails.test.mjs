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

test("blocks sed -n on code files, allows sed -n on non-code files", () => {
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '1,50p' src/renderer.ts" } } }).decision,
    "deny"
  );
  assert.equal(
    handlePreCommand({ toolCall: { args: { CommandLine: "sed -n '1,20p' README.md" } } }).decision,
    "allow"
  );
});

test("blocks structural regex grep on code, allows string literal grep and non-code grep", () => {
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

test("read_file micro-loop denies once on 3rd small slice, allows retry and resets after edit", () => {
  const cid = "conv-micro-loop";
  const fp = "/tmp/fake/sceneRenderer.ts";

  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 200 } } }).decision, "allow");
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 201, EndLine: 400 } } }).decision, "allow");

  const third = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 401, EndLine: 600 } } });
  assert.equal(third.decision, "deny");
  assert.match(third.reason, /StartLine=401, EndLine=1200/);

  const retry = handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 401, EndLine: 600 } } });
  assert.equal(retry.decision, "allow");

  handlePostEdit({ conversationId: cid, toolCall: { args: { Path: fp } } });
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 150 } } }).decision, "allow");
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

  // Build up pre-compaction read_file micro-slices + 150K/185K warnings
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 1, EndLine: 200 } } }).decision, "allow");
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 201, EndLine: 400 } } }).decision, "allow");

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

  // Pre-compaction read_file micro-loop state should also have reset after CHECKPOINT
  assert.equal(handlePreRead({ conversationId: cid, toolCall: { args: { Path: fp, StartLine: 401, EndLine: 600 } } }).decision, "allow");

  // Turn 2 after compaction sits at 31K -> still silent
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 19, type: "PLANNER_RESPONSE", input_tokens: 31500, cache_read_tokens: 0 }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 19, transcriptPath: txPath }).injectSteps, undefined);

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

test("PreInvocation fires configurable +60K follow-up nudges past hard limit and supports legacy state files", () => {
  const cid = "conv-escalate";
  const txPath = path.join(tmpRoot, "transcript-escalate.jsonl");

  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 186000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 10, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 191K >= 185K/
  );

  // 240K is below 191K + 60K (251K) -> silent
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 15, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 235000 }) + "\n"
  );
  assert.equal(handlePreInvocation({ conversationId: cid, invocationNum: 15, transcriptPath: txPath }).injectSteps, undefined);

  // 252K crosses 251K -> follow-up nudge fires once
  fs.appendFileSync(
    txPath,
    JSON.stringify({ step_index: 18, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 247000 }) + "\n"
  );
  assert.match(
    handlePreInvocation({ conversationId: cid, invocationNum: 18, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 252K.*Still uncompacted above 185K/
  );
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

  // Legacy state file (ctx185Warned=true without nextCtxWarnAt) escalates cleanly at ctxHardLimit + ctxRepeatStep
  const cidLegacy = "conv-legacy-state";
  fs.writeFileSync(
    path.join(process.env.AGY_GUARDRAILS_STATE_DIR, `${cidLegacy}.json`),
    JSON.stringify({ files: {}, pendingNotices: [], ctx150Warned: true, ctx185Warned: true, lastTruncWarnInv: -10, lastPollWarnInv: -10 }),
    "utf8"
  );
  fs.writeFileSync(
    txPath,
    JSON.stringify({ step_index: 20, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 245000 }) + "\n",
    "utf8"
  );
  assert.match(
    handlePreInvocation({ conversationId: cidLegacy, invocationNum: 20, transcriptPath: txPath }).injectSteps?.[0]?.systemMessage?.systemMessage || "",
    /CONTEXT 250K.*Still uncompacted above 185K/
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
