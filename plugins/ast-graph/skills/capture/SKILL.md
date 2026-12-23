---
name: capture
description: Passively harvest recent coding-agent sessions that edited files in the current repo and distill atomic User Features, behaviors (with causal how rationales), and v2 version stacks into .intent-graph/overlay.json. Trigger when the user runs /ast-graph:capture or asks to capture/update intents from recent sessions.
---

# Capture Session Intents (`/ast-graph:capture`)

Harvests recent sessions that actually edited files in the active repository and updates `<root>/.intent-graph/overlay.json` with zero upfront spec writing.

## Steps

1. **Resolve the active repository or worktree root** (`<root>`). Never target `/`, `~`, or `/tmp`.

2. **Harvest verified repo sessions** (excluding read-only sessions and global hook noise from other repos):
   ```bash
   node ~/.gemini/config/plugins/ast-graph/dist/cli.js capture --writes-only --limit 15 --raw-json --workspace "<root>"
   ```
   - Read `<root>/.intent-graph/overlay.json` if it already exists, and identify sessions not yet recorded in `sessions[]` or `rules[].sessions[]`.
   - If there are no new file-editing sessions, report that the overlay is already caught up and stop.

3. **Distill each new session using the 3-Rule Hygiene Filter**:
   - **Capability, not deliverable ("Can a user do it?")**: Map work to plain-English **User Features** (e.g., *Track & Catch Up*, *Keep Moniker & Rank*). Never create a User Feature for content counts (*"100-Rep Bank"*) or infra/chore outputs (*"Terraform Setup"*).
   - **One testable sentence per behavior**: Each entry in `rules[]` should express **one** specific behavior you could write a failing test for—never a comma-list combining 3–4 unrelated concerns.
   - **Version-stack changes**: When a session changes how a feature works, keep the old behavior as `status: "superseded"` with `supersededBy: "<new-rule-id>"` and add the new behavior with `supersedes: "<old-rule-id>"` so the graph stacks `v2` over `v1` and prevents regressions.
   - **Include a short `how` phrase**: Write a concise causal rationale explaining *how* the prompt yielded the code (e.g., `"added 302 host redirect before minting dd_uid"`).
   - **Anchor by exact live symbol, never line numbers**: Run `ast-graph outline` on touched files to pick exact `filePath#SymbolName` anchors and real test file paths.

4. **Low-friction approval**:
   - If the proposed delta introduces a **brand-new User Feature** or **replaces (`supersedes`)** an existing active behavior, show the concise diff/summary first and ask the user to confirm before writing.
   - Otherwise, update `<root>/.intent-graph/overlay.json` cleanly and summarize what was added.

5. **Verify anchors, sync `docs/FEATURES.md` & refresh the live graph**:
   ```bash
   node ~/.gemini/config/plugins/ast-graph/dist/cli.js drift --workspace "<root>"
   node ~/.gemini/config/plugins/ast-graph/dist/cli.js sync-features --workspace "<root>"
   node ~/.gemini/config/plugins/ast-graph/dist/cli.js ui --workspace "<root>"
   ```
   Confirm zero orphaned anchors, confirm `docs/FEATURES.md` reflects the newly captured shipped features inside `<!-- ast-graph:shipped-features:start/end -->` (without touching hand-written prose or planned specs), and return the link to `<root>/.ast-graph/intent-overlay.html`.
