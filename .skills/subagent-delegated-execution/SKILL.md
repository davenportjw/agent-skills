---
name: subagent-delegated-execution
description: >-
  Role-based, quota-aware subagent delegation (architect, builder, scout, verifier),
  high-entropy log/DOM quarantine, DAG slicing discipline, and Context-Zero
  cross-family diff validation across frontier (Gemini 4, Claude Opus, GPT-6) and
  Helium tiers.
---

# Role-Based Delegation & Cross-Family Validation

Every default (`self`) subagent spawn pays an `~8k–15k` token cold-start tax; lean custom agents (`builder`, `scout` with `excludeDefaultComponents: true`) sharply reduce that prefix. Treat **`Gemini Helium` (`gemini-helium`) as the generation and tier floor**—never route to `gemini-3.5-*`, `gemini-3.8-*`, or older models. If a requested Helium effort isn't available, step *up* to the next higher Helium effort (`low -> medium -> high`); never drop to a lower family.

## 1. Direct Root Execution vs. Automated Delegation (Outside `/swarm`)
- **Keep DIRECT in Root (frontier planner only):**
  - `ast-graph` lookups (`<500` tokens), `1` tiny bounded edit (`<=30` total changed lines in a single file), or freezing a shared contract/cut-set (types, schema, proto, interface).
- **Auto-Delegate Everything Else** (including single-file edits `>30` changed lines, edits across `2+` distinct files, tests, docs, boilerplate, and spec'd slices):
  - **Model selection latitude:** The main agent has full latitude to pick the right model (`>= gemini-helium`) for each subagent by balancing **task complexity, coupling, and live available quota** (assume `GREEN` unless `[GUARDRAIL: QUOTA]` reports `AMBER`/`RED`, or run `quota-statusline.mjs` before a large fan-out). Choose a stronger tier upfront when a slice is subtle or critical-path instead of waiting for 2 failures; omit `Model` to accept the quota-aware Helium default, or explicitly pass a tier / `"inherit"` (both are preserved by `agent-guardrails`).
  - **Bounded implementation (`builder` — default `Gemini Helium (Medium)` when omitted):** `2+` distinct files, `>30`-line single-file edits, tests, docs, boilerplate, or any spec'd slice with a deterministic verify command. Step up explicitly (e.g. `Gemini Helium (High)`, `Gemini 4 Neon (Medium/High)`, `Gemini 4 Carbon (High)`, or `"inherit"`) when complexity warrants it.
  - **Read-only entropy sponge (`scout` — default `Gemini Helium (Low)` when omitted):** high-entropy outputs (`>5k` tokens: verbose build/Cloud Run logs, full test-suite failures, Playwright DOM dumps, transcript forensics, repo sweeps). Return a `<=250`-token summary with `file://` line links. Step up explicitly for deep architectural analysis when quota allows.
  - **Fallback if `builder`/`scout` aren't loaded yet:** use `TypeName: "self"` (or `"research"` for read-only) with the same Helium `Model` rule below, noting the larger cold-start prefix.
  - **Homogeneous batches (`3+` items, fixed schema, no peer talk):** call the `run_workflow` tool (read the `run-workflow` skill first) with `agent(..., type_name="scout" | "builder")`.
  - **Coupled single-thread edits (no delegation needed):** select native **Orchestrator** in the model picker (planner: `Gemini 4 Neon`/`Carbon`, executor: `Gemini Helium`; `Gemini 4 Hydrogen` applies only where Enterprise fixes Orchestrator's executor).
  - **Explicit `Model: "inherit"` (plus alias-only fallback below):** keeps the frontier root's model when the main agent chooses it for a complex/ambiguous slice (preserved on `builder`/`scout`/`research` too, provided the parent model is `>= gemini-helium`).
  - **Coordinated parallel slices (`3+` independent files/packages needing a board):** user-invoked `/swarm` (never start unprompted).
- **`Model` Parameter Guardrail (prevents 3.5/3.8 drift):**
  - For coding/research/review subagents, **never pass `Model: "flash_lite"`, `"flash"`, or `"pro"`** (except built-in `browser`, which keeps its own tool default). Where explicit names are supported (Antigravity App), omit `Model` for the surface-specific quota-aware default, or explicitly choose any supported eligible tier (`>= gemini-helium`) or `"inherit"`. On alias-only surfaces (including `run_workflow` and CLI/IDE schemas lacking explicit model names), omit `Model` or use `Model: "inherit"` (if you cannot verify that an alias meets the `gemini-helium` floor, stay on `"inherit"` or stop and report).
- **4-Field Work Order (required on every `builder` dispatch):**
  1. `Scope`: exact goal + target files/spans (+ `ast-graph` CLI line with the active worktree).
  2. `Do not touch`: disjoint write-set boundary (single-writer per file).
  3. `Verify`: exact deterministic test/build command.
  4. `Stop rule`: stop after `2` identical failures on the same error and report back in `<=150` tokens (files touched, command + exit code, blocker).
- **3-Rung Escalation Ladder:** `Gemini Helium (Medium/High)` -> *2 identical failures* -> `Gemini 4 Neon (High)` -> *still stuck / architectural ambiguity* -> `Gemini 4 Carbon` / `Gemini 4 Neon (XHigh)` (re-run at root or user-invoked `/boost` on paid plans).
- **Graph Discipline:** Freeze high-fan-in articulation points first (Phase 1 frontier cut-set), partition remaining work by min-cut write sets, place frontier models on critical-path (`slack = 0`) nodes and `Gemini Helium` on leaves, and attach a fast local test oracle (`ast-graph tests`) to every slice.

## 2. Cross-Family Context-Zero Validation (`Gemini` $\leftrightarrow$ `Claude Opus` / optional `GPT-6`)
1. **Cross model families:** Verify Gemini-authored work with frontier Claude (Opus), and Claude-authored work with frontier Gemini (Gemini 4). Never use a lightweight model (`helium`, `hydrogen`, `flash`, `haiku`, `mini`, `nano`) to critique a frontier model, and never silently self-verify with the same family (`VERIFICATION_BLOCKED` if unavailable). For mixed-family diffs (e.g., Claude root + Helium builders), set `--author-family` to the family of the model that wrote most of the code diff.
2. **Cadence (once-only default, user override):** By default, run the third-party verifier **once** on the integrated, green-test diff—never per worker or on trivial edits—to preserve third-party quota. **An explicit user request for per-phase or per-slice verification overrides this default** and may use the requested reviewer/method (e.g., `Claude Opus` or `GPT-6.2 Sol` / `GPT-6.3 Astra` via headless `agy --print`, skipping Pass 1 for doc/config-only edits).
3. **Use the durable challenger runner (not `invoke_subagent`):** Launch via `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs run --repo <root> --author-family <gemini|claude> --tier <auto|quick|ui|api|cli|lib|recheck> --launch "<cmd|url>" --test-cmd "<cmd>" --prompt "<verbatim user request>"` (or an opposite-family worker inside an active `/swarm`). The runner auto-discovers live models via `agy models`, suppresses Thinking Arcade hooks, omits `--sandbox` so live apps/Playwright/tests can bind localhost, and stores immutable artifacts + lineage in `<repo>/.cross-reviews/runs/<review_id>/` (git-excluded) and `~/.gemini/cross-reviews/ledger.jsonl`.
4. **Product-First + Context-Zero Intake:** Strip author chain-of-thought. Pass **only** the verbatim user prompt (plus any user images), how to launch/use the product, repo invariants (`AGENTS.md`/`RATERS.md`/`DESIGN.md`), and the test command. **Pass 1 ("Use the Product" live walkthrough + evidence in `evidence/`)** is mandatory before **Pass 2 (adversarial code/test audit)** on `ui`, `api`, and `cli` tiers (and on `auto` when the diff touches user-facing surfaces); `quick`, `lib`, `recheck`, and doc/config-only changes run Pass 2 directly (**the doc/config-only exception takes precedence over the selected tier**, unless the user explicitly asks for Pass 1).
5. **Actionable verdicts & multi-round lineage:** Verifier returns `VERDICT: APPROVED | REWORK_REQUESTED | VERIFICATION_BLOCKED` with `## Live Product Verification` (when Pass 1 applies) and `file://path#Lstart-Lend` citations. Chain rework re-checks with `--parent <review_id>` and report `Author -> Verifier` + `review_id`.
