---
name: speculate
description: Scans recent coding sessions and repo TODOs for grounded next steps, scores adoptability with the Gemini Decisions API (gemini-decision-1), lets you review proposals with ask_question, toggle propose-only vs auto-budget mode, build and Silent-Flush verify isolated git worktrees, and open the Speculative Inbox side pane. Activate on /speculate or when managing speculative branches.
---

# Speculate (`speculative-dev`) Skill

**Speculative Dev** applies CPU branch prediction to coding agents: it harvests grounded next steps from recent sessions and repo TODOs, scores each candidate in a single zero-output-token forward pass with **`gemini-decision-1`**, and enforces strict worktree isolation plus a Silent Flush verification gate.

- **Default mode (`propose`)**: Ranks proposals and waits for human input before creating any branch.
- **Opt-in mode (`auto-budget`)**: Automatically builds high-confidence, low-review-tax branches inside isolated `<repo>/.worktrees/spec-<slug>` worktrees up to daily caps, and auto-throttles if empirical hit rate drops below the floor.

## 1. Quick Side-Pane Shortcut

Include this pill when presenting inbox results so the user can open the Right Auxiliary Pane in one click:

[Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)

## 2. Standard `/speculate` Workflow

1. **Inspect or scan**:
   ```bash
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs scan --workspace "$(pwd)" --json
   ```
   Or check current status without scanning:
   ```bash
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs status --json
   ```
   `speculative-dev` automatically resolves credentials from env (`SPECULATIVE_DEV_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`), config, or OS Keychain (`service="gemini-api"`, matching `gemini-api configure`) and reports `decisionsAuthSource` (`env` | `config` | `keychain` | `none`). If `decisionsConfigured` is `false`, tell the user plainly to store their key in macOS Keychain (`gemini-api configure` or `security add-generic-password -U -s gemini-api -a "$USER" -w`) or set `GEMINI_API_KEY`; candidates remain unscored and auto-build stays paused.

2. **Review active proposals with `ask_question`**:
   Present the top ranked candidates (showing `P(adopt)`, `execution_lane`, `review_tax`, and grounded evidence) using `ask_question` so the user can pick one of:
   - Build an isolated worktree branch (`build <id>`)
   - Adopt an existing ready branch (`adopt <id>`)
   - Discard noise with a short reason (`discard <id> --reason "..."`)
   - Toggle mode (`mode auto-budget` or `mode propose`)

3. **Build & Silent-Flush verify**:
   ```bash
   # Create isolated worktree (<repo>/.worktrees/spec-<slug>) + brief / dispatch
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs build <id> --force

   # Run diff-size cap + test verification (removes worktree & branch if red or oversized)
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs verify <id> --test-cmd "<cmd>"
   ```

4. **Resolve outcome (feeds Beta-Binomial calibration)**:
   ```bash
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs adopt <id>
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs discard <id> --reason "Already handled"
   ```

## 3. Mode, Budget & Calibration Commands

```bash
# Switch modes (persisted to ~/.config/agent-skills/speculative-dev.json and state)
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs mode propose
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs mode auto-budget

# Tune daily safety caps
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs budget --builds 2 --decisions 40 --tokens 150000 --max-diff 250

# View empirical hit rate, posterior prior, and token ROI
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs stats

# Start the local sidecar daemon manually on http://127.0.0.1:4778
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs serve
```
