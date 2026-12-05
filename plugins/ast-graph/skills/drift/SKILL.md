---
name: drift
description: Audit .intent-graph/overlay.json against live .ast-graph/ast.db to find broken symbol/file/test links, untested active behaviors, and code modified after its recorded behavior, then offer targeted fixes. Trigger when the user runs /ast-graph:drift or asks to check intent/spec drift before a PR or release.
---

# Check Intent & Code Drift (`/ast-graph:drift`)

Audits `<root>/.intent-graph/overlay.json` live against `<root>/.ast-graph/ast.db` so product memory never silently rots.

## Steps

1. **Resolve the active repository or worktree root** (`<root>`). Never target `/`, `~`, or `/tmp`.

2. **Run the deterministic drift check**:
   ```bash
   node ~/.gemini/config/plugins/ast-graph/dist/cli.js drift --workspace "<root>"
   ```
   - If no overlay exists yet, tell the user and suggest running `/ast-graph:capture` to bootstrap one.
   - If `Drift Status: CLEAN`, report the count of verified active behaviors and stop.

3. **Triage findings into 3 actionable groups**:
   - **Broken Links (`orphanedAnchors`)**: A symbol was renamed/deleted, or a linked file/test no longer exists. Use `ast-graph search` / `outline` to find the replacement symbol or file and propose the exact anchor update.
   - **Untested Behaviors (`unprotectedRules`)**: An active behavior has no valid test anchor and no `TESTS_SYMBOL` edge in `ast.db`. Suggest either linking an existing test file or adding a targeted test case.
   - **Freshness Drift (`staleRules`)**: Linked code was modified more than 24 hours after the behavior's `updatedAt`. Run `capture --writes-only --limit 5 --workspace "<root>"` (or check recent git diff) to see whether:
     - The behavior intentionally changed → add a `v2` replacement rule stacked over `v1` (`supersedes`), or
     - The code change was an internal refactor that preserved the behavior → bump `updatedAt` after verifying.

4. **Apply user-approved fixes & re-verify**:
   After updating `.intent-graph/overlay.json` (or adding tests), re-run:
   ```bash
   node ~/.gemini/config/plugins/ast-graph/dist/cli.js drift --workspace "<root>"
   node ~/.gemini/config/plugins/ast-graph/dist/cli.js ui --workspace "<root>"
   ```
   Report the clean drift status and the refreshed graph link.
