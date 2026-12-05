---
name: subagent-delegated-execution
description: >-
  Model-aware subagent delegation, high-entropy log/DOM quarantine, and Context-Zero
  cross-family diff validation across frontier (Gemini 4, Claude Opus), workhorse (Sonnet),
  and Flash tiers.
---

# Model-Aware Delegation & Cross-Family Validation

Every subagent spawn pays an `~8k–15k` token cold-start tax. Match delegation strictly to the active model tier and output entropy.

## 1. Direct Root Execution vs. Subagent Offloading
- **Keep DIRECT in Root (`gemini-4-*`, `claude-opus-*`):**
  - All `ast-graph` lookups (`<500` tokens), bounded `1–4` file AST-guided edits, and fast targeted unit tests (`<50` lines).
  - *(On `claude-sonnet-*`, keep `1–2` file edits direct and delegate `3+` subsystem refactors. On `flash` roots, decompose into narrow single-objective workers.)*
- **Delegate to `Model: "flash"` (Read-Only Entropy Sponge):**
  - High-entropy outputs (`>5k` tokens): verbose build/Cloud Run logs, full test-suite failures, Playwright DOM dumps, or transcript forensics. Return a `<400`-token root-cause summary with `file://` line links.
- **Delegate to `Model: "inherit"` (Same-Family Parallel Fan-Out):**
  - Editing disjoint packages concurrently (`Workspace: "branch"` or `"share"`). Never pass `Model: "pro"` from a frontier root.

## 2. Cross-Family Context-Zero Validation (`Gemini` $\leftrightarrow$ `Claude Opus`)
1. **Cross model families:** Verify Gemini-authored work with frontier Claude (Opus), and Claude-authored work with frontier Gemini (Gemini 4). Never use `flash` to critique a frontier model, and never silently self-verify with the same family (`VERIFICATION_BLOCKED` if unavailable).
2. **Use the durable challenger runner (not `invoke_subagent`):** Launch via `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs run --repo <root> --author-family <gemini|claude> --tier <ui|api|cli|lib|recheck> --launch "<cmd|url>" --test-cmd "<cmd>" --prompt "<verbatim user request>"` (or an opposite-family worker inside an active `/swarm`). The runner auto-discovers live models via `agy models`, suppresses Thinking Arcade hooks, omits `--sandbox` so live apps/Playwright/tests can bind localhost, and stores immutable artifacts + lineage in `<repo>/.cross-reviews/runs/<review_id>/` (git-excluded) and `~/.gemini/cross-reviews/ledger.jsonl`.
3. **Product-First + Context-Zero Intake:** Strip author chain-of-thought. Pass **only** the verbatim user prompt (plus any user images), how to launch/use the product, repo invariants (`AGENTS.md`/`RATERS.md`/`DESIGN.md`), and the test command. For `ui`/`api`/`cli` tiers, **Pass 1 ("Use the Product" live walkthrough + evidence in `evidence/`)** is mandatory before **Pass 2 (adversarial code/test audit)**.
4. **Actionable verdicts & multi-round lineage:** Verifier returns `VERDICT: APPROVED | REWORK_REQUESTED | VERIFICATION_BLOCKED` with `## Live Product Verification` and `file://path#Lstart-Lend` citations. Chain rework re-checks with `--parent <review_id>` and report `Author -> Verifier` + `review_id`.
