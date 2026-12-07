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
