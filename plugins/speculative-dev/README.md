# Speculative Dev (`speculative-dev`)

Speculative branch prediction for coding agents using the **Gemini Decisions API (`gemini-decision-1`)**, isolated git worktrees, and a Right Auxiliary Pane inbox sidecar.

## Why This Exists

Most coding sessions leave obvious, small follow-ups behind ("next we should add tests for X", "TODO: handle retry backoff", unexecuted next-step bullets). Running a full generative model blindly on every hunch burns tokens and creates review fatigue.

`speculative-dev` separates **branch prediction** from **branch execution**:

1. **Harvest grounded signals** (`scripts/harvester.mjs`): reads recent Antigravity `transcript.jsonl` sessions (skipping subagent noise) and recent git commits/dirty WIP `TODO`/`FIXME` markers.
2. **Score with `gemini-decision-1`** (`scripts/decisions-client.mjs`): sends a single `POST /v1beta/decisions` forward pass (zero output tokens) asking three calibrated questions:
   - `worth_speculating` (`noul`): calibrated `P(adopt)` in `[0.01, 0.99]`
   - `execution_lane` (`choice`): probabilities over `auto_build`, `propose_only`, and `skip`
   - `review_tax` (`score`): expected human triage cost on a `0..3` rubric
3. **Apply Beta-Binomial calibration + EV policy gate**: blends `P(adopt)` with the developer's empirical adopt/discard ledger, computes expected value net of review tax, and auto-throttles auto-building if empirical hit rate drops below the configured floor (`0.35` after `5` resolved outcomes).
4. **Enforce Propose-only default + Auto-budget toggle**: starts in `propose` mode (human reviews before any code is written). Flipping **Auto-build** (`auto-budget`) enables isolated worktree builds up to strict daily caps (`2` builds/day, `40` decision calls/day, `150K` tokens/day).
5. **Isolate & Silent-Flush** (`scripts/runner.mjs`): builds live exclusively in `<repo>/.worktrees/spec-<slug>` on branch `spec/<slug>` (adding `.worktrees/` to `.git/info/exclude` without touching `.gitignore`). If total changed lines exceed `maxDiffLines` (`250`) or the verification test command fails, Silent Flush deletes the worktree and branch immediately so broken or bloated diffs never hit your inbox.

> **Fail-closed transparency:** If no Gemini API key is available (via env vars or OS Keychain `service="gemini-api"`), or if the Decisions API fails, `speculative-dev` never fabricates scores. Candidates appear explicitly marked unscored and auto-building stays paused.

## Install

### Google Antigravity

```bash
git clone https://github.com/davenportjw/agent-skills.git
ln -sfn "$(pwd)/agent-skills/plugins/speculative-dev" ~/.gemini/config/plugins/speculative-dev
```

Store your Gemini API key in OS Keychain (`service="gemini-api"`), which `speculative-dev` reads automatically (sharing the same Keychain entry as `gemini-api configure`):

```bash
# Preferred (via gemini-api CLI)
gemini-api configure --api-key "<YOUR_API_KEY>"

# Or directly in macOS Keychain
security add-generic-password -U -s gemini-api -a "$USER" -w "<YOUR_API_KEY>"
```

On Linux, `speculative-dev` uses `secret-tool lookup service gemini-api`. Credential precedence is: `SPECULATIVE_DEV_API_KEY` > `GEMINI_API_KEY` > `GOOGLE_API_KEY` > `decisions.apiKey` > OS Keychain (`service="gemini-api"`). To disable Keychain lookup, set `GEMINI_NO_KEYRING=1` (or `SPECULATIVE_DEV_NO_KEYCHAIN=1`) or `"decisions": { "useKeychain": false }` in `~/.config/agent-skills/speculative-dev.json`. Avoid storing raw keys in plaintext JSON files.

Restart Antigravity and run `/speculate` or open the **Speculative Inbox** sidecar pane (`http://127.0.0.1:4778`).

### Claude Code Marketplace

```bash
claude plugin marketplace add davenportjw/agent-skills
claude plugin install speculative-dev@davenportjw-agent-skills
```

## CLI Usage

```bash
# Check mode, budget, and active inbox
node plugins/speculative-dev/scripts/speculative-cli.mjs status

# Scan current repo + recent sessions
node plugins/speculative-dev/scripts/speculative-cli.mjs scan --workspace "$(pwd)"

# Toggle operating mode (propose | auto-budget)
node plugins/speculative-dev/scripts/speculative-cli.mjs mode propose
node plugins/speculative-dev/scripts/speculative-cli.mjs mode auto-budget

# Update daily caps
node plugins/speculative-dev/scripts/speculative-cli.mjs budget --builds 2 --decisions 40 --tokens 150000 --max-diff 250

# Build, verify (Silent Flush), adopt, or discard a proposal
node plugins/speculative-dev/scripts/speculative-cli.mjs build <id> --force
node plugins/speculative-dev/scripts/speculative-cli.mjs verify <id> --test-cmd "npm test"
node plugins/speculative-dev/scripts/speculative-cli.mjs adopt <id>
node plugins/speculative-dev/scripts/speculative-cli.mjs discard <id> --reason "Already handled"

# Inspect calibration stats & token ROI
node plugins/speculative-dev/scripts/speculative-cli.mjs stats

# Start the local sidecar UI on http://127.0.0.1:4778
node plugins/speculative-dev/scripts/speculative-cli.mjs serve
```

## HTTP & SSE API (`127.0.0.1:4778`)

- `GET /` — Right Auxiliary Pane Inbox UI
- `GET /healthz` — Service health & bound port
- `GET /api/state` — Full inbox, budget, and calibration view
- `GET /api/events` — Server-Sent Events stream synced with disk state
- `POST /api/mode` — `{ "mode": "propose" | "auto-budget" }`
- `POST /api/budget` — Update daily caps (`dailySpeculativeBuilds`, `dailyDecisionCalls`, `dailyTokenEstimateCap`, `maxDiffLines`)
- `POST /api/scan` — Run harvest + Decisions scoring
- `POST /api/notify` — Refresh from disk & broadcast SSE
- `POST /api/proposals/:id/build` — Create isolated worktree (+ dispatch Antigravity conversation when in an active Antigravity shell)
- `POST /api/proposals/:id/verify` — Run Silent Flush diff-size + test gate
- `POST /api/proposals/:id/adopt` — Mark adopted and record calibration win
- `POST /api/proposals/:id/discard` — Discard with optional `{ "reason": "..." }` and remove isolated worktree

## Development & Tests

Zero external runtime dependencies (Node.js built-ins only):

```bash
npm --prefix plugins/speculative-dev test
```
