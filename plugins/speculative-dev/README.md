# Speculative Dev (`speculative-dev`)

Speculative branch prediction for coding agents using the **Gemini Decisions API (`gemini-decision-2`)**, isolated git worktrees, and a Right Auxiliary Pane inbox sidecar.

## Why This Exists

Most coding sessions leave obvious, small follow-ups behind ("next we should add tests for X", "TODO: handle retry backoff", unexecuted next-step bullets). Running a full generative model blindly on every hunch burns tokens and creates review fatigue.

`speculative-dev` separates **branch ideation & prediction** from **branch execution**:

1. **Harvest grounded signals & branch topology** (`scripts/harvester.mjs`): scans recent IDE (`~/.gemini/antigravity/brain`) and CLI (`~/.gemini/antigravity-cli/brain`) session transcripts (override with `SPECULATIVE_DEV_BRAIN_DIRS`, skipping subagents, self-referential verifier/build sessions, non-buildable UI deep links like `sidecar://` / `Open Speculative Inbox`, and ephemeral cache paths like `.ast-graph/`), inspects active git branches, linked worktrees, per-branch diffs, untested changed files, and `TODO`/`FIXME` markers, and attaches concrete **What's new** `technicalNotes` plus cross-session file continuity.
2. **Adversarial fan-out & reduce across sessions and branches** (`scripts/ideator.mjs`, optional): when Antigravity CLI (`agy`) is available and session/branch context has changed (or on manual **Scan now**), sends a compact, secret-scrubbed digest of up to 8 recent sessions, active branch/worktree diffs across up to 5 repos, and current `proposed` inbox items to headless **`agy --print`** (`gemini-4-hydrogen-medium` for ideation; `gemini-4-hydrogen-low` for taste distillation, backlog sync, and validity checks, with `--json-schema`, `--disable-slash-commands`, and headless hook guards — using Antigravity auth rather than the Gemini API key, up to `4` ideas/scan):
   - **Fan-out (5 lenses + rough `XS`/`S`/`M`/`L`/`XL` size rating)**: adopts a constructively adversarial Principal Engineer / Product Strategist stance to push past small test-only chores and surface **`bold_feature`** (`L`/`XL` net-new or orthogonal capabilities) and **`adversarial_challenge`** (`M`/`L`/`XL` blind-spot or architectural pushback) alongside **`creative_leverage`**, **`cross_session_pattern`**, and selective **`branch_momentum`** slices. Every idea carries a rough `ideaSize` rating (`XS` <50 lines / 1 file tiny win, `S` ~50–150 lines quick win, `M` ~150–400 lines focused slice, `L` ~400–1k+ lines feature/subsystem, `XL` multi-branch big bet/epic), an optional 1-sentence **`challengeNote`** naming the assumption being challenged, a ~50-word plain-English **`impactSummary`**, and structured **`technicalNotes`** validated against live repos and live git branches (`refs/heads/*`). Only `XS`/`S` ideas are constrained to the small auto-build caps (`XS` ≤ 150, `S` ≤ 300 lines); `M` (≤ 700) and `L`/`XL` (≤ 2500) scale automatically by size tier.
   - **Reduce**: flags existing `proposed` items that are now shipped, superseded, targeting deleted branches, or repetitive low-leverage busywork as `stale` (`staleReason`, optional `supersededByTitle`) inside a reviewable **Stale ideas to review** section (with **Restore** and **Dismiss** / **Dismiss all** actions; restored items get a 24-hour grace period).
   - **Periodic quick validity scan & grouped feedback block**: every `10` minutes during active development (`validityCheckMinutes`, configurable under **Settings → Budget & calibration** or `0` for manual-only, plus the Inbox **Check validity** button), audits all active Inbox proposals and watched-project backlog items against live commits, branches, and recent sessions. Ideas that are already built, superseded, targeting removed branches, or obsolete are auto-discarded into a grouped **Discarded · No longer valid** feedback block (never blocking popups) with **Restore** (24h grace), **Skip feedback** (skipped blocks remain restorable from **Settings → Recent outcomes** or `feedback list --all` + `feedback restore`), and structured "why it wasn't implemented" reason chips + optional note (per-item or **Apply to all**) that feed directly into Taste Memory and `gemini-decision-2`.
   - **Validity-centric Proposal Rot & Staleness Tracker (`rot-sweep` / `POST /api/rot-sweep`)**: runs on a zero-LLM cadence (`rotSweepMinutes`, default `5`m) even when daily token caps pause scans. Tracks `lastValidatedAt` whenever a validity check confirms an idea is still valid (prioritizing least-recently-validated items first in chunked checks and applying gentle freshness decay to ranking without penalizing target file moves), archives deleted-branch proposals, audits `ready_branch` mergeability via read-only `git merge-tree` + `commitsBehind` (keeping clean moves valid while flagging real merge conflicts), expires `stale` items on a shorter `staleTtlHours` (`24`h default) grace window, and auto-cleans old unanswered feedback blocks after `discardBlockTtlHours` (`72`h default) without affecting calibration stats.
   - **Size filter & UI/CLI badges**: the Inbox displays an `XS`/`S`/`M`/`L`/`XL` badge and optional `Challenge:` callout on every card, provides an `All / XS / S / M / L / XL` size filter bar, and prints `[XS]`–`[XL]` tags in `speculative-cli.mjs status`.
   - Disable anytime via `"ideator": { "enabled": false }` in `~/.config/agent-skills/speculative-dev.json` or cap via `dailyIdeatorCalls` (`24`/day default). Env overrides: `SPECULATIVE_DEV_AGY_BIN` (or `AGY_BIN`), `SPECULATIVE_DEV_IDEATOR_MODEL`.
3. **Score with `gemini-decision-2`** (`scripts/decisions-client.mjs` — the **only** caller using the Gemini API key): every literal and synthesized candidate passes through a single `POST /v1beta/decisions` forward pass (zero output tokens) asking three calibrated questions:
   - `worth_speculating` (`noul`): calibrated `P(adopt)` in `[0, 1]`
   - `execution_lane` (`choice`): probabilities over `auto_build`, `propose_only`, and `skip`
   - `review_tax` (`score`): expected human triage cost on a `0..3` rubric
4. **Apply Beta-Binomial calibration + EV policy gate + preferences & Taste Memory**: lets you optionally answer 3 quick setup questions (highest-impact work, hard avoids, priority/ignored repos — with `ignoreRepos` actively excluded from harvesting, inbox display, and auto-build; proposals that already have a live `building` or `ready_branch` worktree remain visible so active worktrees are never orphaned) and automatically distills your thumbs up/down ratings and adopt/discard outcomes into up to `8` visible, plain-English **Taste Memory** rules every `5` new signals (with **Pin**, **Forget**, **Add rule**, and on-demand **Refresh memory** controls). Both preferences and Taste Memory feed into `gemini-4-hydrogen` and `gemini-decision-2` (secret-scrubbed), unsettled thumbs ratings gently nudge the Beta-Binomial prior (`weight=0.25`, never double-counted), downvoted ideas never auto-build, and low hit rates auto-throttle (`0.35` after `5` resolved outcomes).
5. **Proactive Watched Projects, Ambient Knowledge & Optional `ast-graph` Bridge**: register local git repos (with quick-add discovery from `~/Github`) so projects without recent chats still get proactive next-step proposals. Five hash/mtime-cached ambient sources feed ideation, dependency registers, scoring, and worktree briefs (all individually toggleable under `ambientContext` in `~/.config/agent-skills/speculative-dev.json`):
   - **Smart Doc Discovery + Open Checklists**: recursively ranks planning/status/handoff/gap-analysis/parity/spike/design docs across root + `docs/**` (blocking symlinks outside the repo) plus open `- [ ]` checklists and optional `.speculative/backlog.json`.
   - **Project Laws Digest**: extracts concise guardrails from `AGENTS.md`, `DESIGN.md`, `RATERS.md`, and `docs/UI_DESIGN_SYSTEM.md` into ideation, scoring, and `.speculative-brief.md`.
   - **Cross-Review Debt**: harvests unresolved `Non-Blocking Notes` and `Unverified Gaps` from recent `.cross-reviews/runs/*/review.md` artifacts.
   - **Read-Only `ast-graph` Bridge (`scripts/ast-graph-bridge.mjs`)**: opens existing `<repo>/.ast-graph/ast.db` directly via built-in read-only `node:sqlite` (`{ readOnly: true }`, never triggering re-indexing) for sub-20ms upstream blast radius (`gemini-decision-2` `review_tax`), validated targeted test commands (Silent Flush & briefs), `untestedHighFanInHubs`, and optional `.intent-graph/overlay.json` drift.
   - **Cross-Repo Synergy**: summarizes recent 14-day shipped milestones across watched/active sibling repos so content plans or companion installers stay aligned.
6. **Enforce Propose-only default + Auto-budget toggle + active-conversation speculation & active-thread pre-build guard**: starts in `propose` mode (human reviews before any code is written). Speculation (harvesting, ideation, Decisions API scoring, and stale reduction) runs continuously while conversations are actively going via the `PreInvocation` hook and immediate transcript polling (`autoScanWhileActive: true`, `ambientSettleMs: 0`) on a calm `15`-minute timer (configurable via **Scan interval (min)**). In `auto-budget` mode, proposals directly related to an active, settling (`threadQuietMinutes`, default `5`m), or continuing conversation thread (by linked session ID, non-default feature branch, or overlapping concrete files) are held as `proposed` rather than automatically pre-built, while unrelated ideas still pre-build normally and manual **Build branch** clicks are never blocked. Once a thread settles quietly without continuing, the daemon promotes eligible deferred proposals automatically; if the thread kept going (`turnSeq` / transcript growth), earlier-turn ideas stay held for manual approval across future scans while newly generated ideas from the new turn or unrelated threads still pre-build once settled. Manual **Scan now** reuses existing valid scores and automatically backfills any previously unscored proposals. Daily token limits are split cleanly into two independent rails: **AGY (subscription)** (`dailyTokenEstimateCap`, default `400K`, configurable up to `50M`, gating ideation, taste memory, backlog sync, validity checks, and speculative builds alongside `maxConcurrentBuilds: 2` and `dailyIdeatorCalls: 24`) and **Decisions API (billed spend)** (`dailyDecisionTokenCap`, default `200K`, alongside `dailyDecisionCalls: 200`, gating `gemini-decision-2` scoring and background scan spawns). When the AGY daily token limit is reached, any in-flight builder sessions always finish and auto-verify (accounting real uncached `input_tokens + output_tokens` from builder transcripts while excluding cached prompt reads), and new overflow follows your `tokenLimitOverflow` setting (`drop` default leaves proposals in the inbox and drops auto-queued overflow; `queue_next_day` queues eligible auto-builds for tomorrow's reset; manual clicks can still queue for tomorrow). The inbox header and Budget panel display separate live meters for AGY (Ideation, Builds, Lifetime) and Decisions API (billed tokens, calls, Lifetime).
7. **Isolate, Clean-to-Merge, Silent-Flush & Two-Stage Autoship** (`scripts/runner.mjs`): builds live exclusively in `<repo>/.worktrees/spec-<slug>` on branch `spec/<slug>` (branching from the proposal's validated active branch when present, otherwise `HEAD`, and adding `.worktrees/` and `.speculative-brief.md` to `.git/info/exclude` without touching `.gitignore`). Two-stage autoship controls (Inbox sliders + **Settings → Autoship & gates** + `speculative-cli.mjs autoship`) let you graduate autonomy safely:
   - **Stage 1 — Auto-build size ceiling (`autoship.autoBuildMaxSize`: `off` | `XS` | `S` | `M`, default `S`)**: gates which idea sizes qualify for automatic isolated worktree builds in `auto-budget` mode alongside `decisions.minAutoConfidence` (`0.78`) and `decisions.maxAutoReviewTax` (`1.25`). **`L` and `XL` ideas never auto-build**—they always stay in propose-only review so big features and architectural bets require human sign-off.
   - **Stage 2 — Opt-in Auto-merge ceiling (`autoship.autoMergeMaxSize`: `off` | `XS` | `S`, default `off`)**: disabled by default so verified branches wait as `ready_branch` for 1-click **Adopt**. When opted in (`XS` or `S`) in `auto-budget` mode, a branch that passes Silent Flush only auto-merges (`git merge --no-ff --no-edit` in the primary checkout, cleaning up the worktree and `spec/*` branch and logging `adopted` + `stats.autoMerged`) if **every** fail-closed gate passes: size `<= autoMergeMaxSize`, not a tournament variant, not downvoted, hit rate above throttle floor, calibrated `P(adopt) >= autoMergeMinConfidence` (`0.85`), `reviewTax <= autoMergeMaxReviewTax` (`0.85`), committed diff `<= autoMergeMaxDiffLines` (`100`), at least one automated test command ran and passed (`requireTestsPassed: true`), no high/critical AST risk, clean `git merge-tree` dry-run, no in-progress git op, primary checkout on the exact target branch (not detached HEAD or another branch), and clean primary working tree (`requireCleanPrimaryTree: true`, or zero overlapping dirty files). Any failed check holds the branch as `ready_branch` with an explicit `autoMergeReason`, and any unexpected git merge failure immediately runs `git merge --abort`.
   - Before promoting a branch to `ready_branch` (and again before `adopt`), Silent Flush restores test-only side-effects, cleanly commits scoped work onto `spec/*`, and runs `git merge-tree` dry-run verification against the live base branch (rejecting dirty trees, 0-commit branches, conflict markers, or merge conflicts). Auto-verification also checks builder transcripts and git locks so running background tasks or settling edits are never flushed prematurely.

> **Outbound context & fail-closed transparency:** Ambient scans and **Scan now** without `--workspace` synthesize across up to 8 recent IDE/CLI sessions and 5 active repos (scrubbing common API keys/tokens before invoking headless `agy --print` on `gemini-4-hydrogen-*`, stripping `GEMINI_API_KEY`/`GOOGLE_API_KEY`/`SPECULATIVE_DEV_API_KEY` from the child env, and cleaning up the ephemeral CLI conversation afterwards). Set `"ideator": { "enabled": false }` in `~/.config/agent-skills/speculative-dev.json` to run literal harvesting + `gemini-decision-2` only. Your Gemini API key (env vars or OS Keychain `service="gemini-api"`) is used **exclusively** for `gemini-decision-2` Decisions calls; if missing or if either runtime fails, `speculative-dev` fails closed without fabricating ideas or scores and keeps auto-building paused.

## Install & Key Setup

### 1. Install the Plugin (Google Antigravity)

```bash
git clone https://github.com/davenportjw/agent-skills.git
ln -sfn "$(pwd)/agent-skills/plugins/speculative-dev" ~/.gemini/config/plugins/speculative-dev
```

### 2. Connect Decisions API (OS Keychain API Key OR Google Cloud Vertex AI ADC)

1. **Option A — Gemini API Key in OS Keychain**: Create or copy a Gemini API key from **Google AI Studio**: https://aistudio.google.com/apikey (`gemini-decision-2` scores each candidate in a single forward pass with **0 output tokens**).
2. Save and verify the key privately in your OS Keychain (`service="gemini-api"`, compatible with `gemini-api configure`):

```bash
# Prompts cleanly without echoing characters, saves to OS Keychain, and verifies gemini-decision-2
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth set --verify

# Or pipe from stdin in scripts (never pass keys via CLI flags)
printf '%s' "$GEMINI_API_KEY" | node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth set --verify
```

3. **Option B — Google Cloud Vertex AI Decisions API (ADC, Zero API Key)**: `gemini-decision-2` is also natively available on Google Cloud Vertex AI (`POST https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/decisions`). Authenticate with `gcloud auth application-default login` (or `GOOGLE_APPLICATION_CREDENTIALS`) and configure your GCP project:

```bash
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth vertex --project <gcp-project-id> --verify

# Or via environment variable (overrides Keychain for that shell):
SPECULATIVE_DEV_VERTEX_PROJECT=<gcp-project-id> node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs status

# Revert from Vertex AI back to OS Keychain / API key anytime:
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth vertex --clear
```

> **Security:** Never paste raw API keys into chat logs, pass them on CLI flags (such as `--key`), or save them in plaintext JSON files. `auth set` stores the secret directly in macOS Keychain (`security add-generic-password -U`) or Linux Secret Service (`secret-tool store` via stdin).

Credential precedence is: `SPECULATIVE_DEV_VERTEX_PROJECT` / `SPECULATIVE_DEV_USE_VERTEX=1` > `SPECULATIVE_DEV_API_KEY` > `GEMINI_API_KEY` > `GOOGLE_API_KEY` > `decisions.useVertex: true` (`auth vertex`) > `decisions.apiKey` > OS Keychain (`service="gemini-api"`) > `decisions.vertexProject` (fallback when `useVertex` is not `false`). Note that Vertex AI currently serves `gemini-decision-2` on the `global` endpoint (`vertexLocation: "global"`). If `SPECULATIVE_DEV_VERTEX_PROJECT` is malformed or Vertex AI is configured with a regional location (such as `us-central1` instead of `global`), auth fails closed and surfaces the variable/location instead of silently falling back (malformed `SPECULATIVE_DEV_VERTEX_LOCATION` values fall back to `global` with a warning, and `auth vertex` rejects both). To disable Keychain lookup, set `GEMINI_NO_KEYRING=1` (or `SPECULATIVE_DEV_NO_KEYCHAIN=1`) or `"decisions": { "useKeychain": false }` in `~/.config/agent-skills/speculative-dev.json`.

Restart Antigravity and run `/speculate` or open the **Speculative Inbox** sidecar pane (`http://127.0.0.1:4778`). If no key is configured yet, the inbox displays a one-click setup card with the AI Studio link, a copyable `auth set --verify` command, and a **Check key** refresh button.

### Claude Code Marketplace

```bash
claude plugin marketplace add davenportjw/agent-skills
claude plugin install speculative-dev@davenportjw-agent-skills
```

## CLI Usage

```bash
# Check mode, budget, and active inbox
node plugins/speculative-dev/scripts/speculative-cli.mjs status

# Manage Gemini API key in OS Keychain
node plugins/speculative-dev/scripts/speculative-cli.mjs auth status --json
node plugins/speculative-dev/scripts/speculative-cli.mjs auth set --verify
node plugins/speculative-dev/scripts/speculative-cli.mjs auth clear

# Scan current repo + recent sessions
node plugins/speculative-dev/scripts/speculative-cli.mjs scan --workspace "$(pwd)"

# Toggle operating mode (propose | auto-budget) or configure two-stage autoship ceilings & gates
node plugins/speculative-dev/scripts/speculative-cli.mjs mode propose
node plugins/speculative-dev/scripts/speculative-cli.mjs mode auto-budget
node plugins/speculative-dev/scripts/speculative-cli.mjs autoship XS --merge off
node plugins/speculative-dev/scripts/speculative-cli.mjs autoship S --merge XS --merge-confidence 0.85 --merge-tax 0.85 --merge-max-diff 100

# Update daily token limit, overflow policy (drop | queue_next_day), concurrency, scan/validity/rot cadences & TTLs
node plugins/speculative-dev/scripts/speculative-cli.mjs budget --tokens 400000 --decision-tokens 200000 --overflow drop --concurrent 2 --decisions 200 --ideator 24 --interval 15 --validity-interval 10 --ttl 48 --stale-ttl 24 --discard-ttl 72 --rot-interval 5 --thread-quiet 5

# Run a zero-LLM staleness & proposal-rot sweep (TTL expiry, stale cleanup, feedback TTL, deleted-branch archive, ready-branch merge check)
node plugins/speculative-dev/scripts/speculative-cli.mjs rot-sweep

# Run a quick backlog validity scan & handle grouped auto-discarded feedback blocks
node plugins/speculative-dev/scripts/speculative-cli.mjs validity-check --force
node plugins/speculative-dev/scripts/speculative-cli.mjs feedback list
node plugins/speculative-dev/scripts/speculative-cli.mjs feedback list --all
node plugins/speculative-dev/scripts/speculative-cli.mjs feedback submit <blockId> --item <itemId> --reason built_myself --note "Merged yesterday"
node plugins/speculative-dev/scripts/speculative-cli.mjs feedback submit <blockId> --all --reason low_priority
node plugins/speculative-dev/scripts/speculative-cli.mjs feedback restore <blockId> <itemId>
node plugins/speculative-dev/scripts/speculative-cli.mjs feedback dismiss <blockId>

# Build, run checks (`check` / `verify`), merge & complete (`merge` / `adopt`), discard, or manage stale proposals
node plugins/speculative-dev/scripts/speculative-cli.mjs build <id> --force
node plugins/speculative-dev/scripts/speculative-cli.mjs check <id> --test-cmd "npm test"
node plugins/speculative-dev/scripts/speculative-cli.mjs merge <id>          # merges into target branch, removes worktree & spec/* branch, marks complete (use --no-merge to skip git merge)
node plugins/speculative-dev/scripts/speculative-cli.mjs discard <id> --reason "Already handled"
node plugins/speculative-dev/scripts/speculative-cli.mjs rate <id> up
node plugins/speculative-dev/scripts/speculative-cli.mjs rate <id> down --note "Too minor"
node plugins/speculative-dev/scripts/speculative-cli.mjs rate <id> clear
node plugins/speculative-dev/scripts/speculative-cli.mjs prefs set --focus edge_case_tests,reliability_guards --avoid docs_copy --focus-repos agent-skills
node plugins/speculative-dev/scripts/speculative-cli.mjs memory list
node plugins/speculative-dev/scripts/speculative-cli.mjs memory distill
node plugins/speculative-dev/scripts/speculative-cli.mjs memory add "Prefer fast unit tests over doc edits" --kind prefer
node plugins/speculative-dev/scripts/speculative-cli.mjs memory pin <ruleId>
node plugins/speculative-dev/scripts/speculative-cli.mjs memory forget <ruleId>
node plugins/speculative-dev/scripts/speculative-cli.mjs projects discover
node plugins/speculative-dev/scripts/speculative-cli.mjs projects add ~/Github/turflight
node plugins/speculative-dev/scripts/speculative-cli.mjs projects sync turflight
node plugins/speculative-dev/scripts/speculative-cli.mjs backlog list turflight
node plugins/speculative-dev/scripts/speculative-cli.mjs backlog add turflight "Ship Wave 3 Dual Opus sign-off" --priority 1 --notes "Run dual-rater checks on practice_throwing and lock pass verdict."
node plugins/speculative-dev/scripts/speculative-cli.mjs backlog done turflight <itemId>
node plugins/speculative-dev/scripts/speculative-cli.mjs restore <id>
node plugins/speculative-dev/scripts/speculative-cli.mjs dismiss-stale

# Inspect calibration stats & token ROI
node plugins/speculative-dev/scripts/speculative-cli.mjs stats

# Start the local sidecar UI on http://127.0.0.1:4778
node plugins/speculative-dev/scripts/speculative-cli.mjs serve
```

## HTTP & SSE API (`127.0.0.1:4778`)

- `GET /` — Right Auxiliary Pane Inbox UI (includes `data-ui-hash` / `data-server-boot` and strong anti-cache headers so the mounted sidecar auto-reloads on `ui/index.html` edits or restarts, deferring while any form has unsaved edits)
- `GET /how-it-works` — Opens the visual **How it works** HTML pane directly (live ingest, fan-out, judging/consolidation, tiering, and feedback loop)
- `GET /healthz` — Service health & bound port
- `GET /api/state` — Full inbox, budget, calibration, and `ambient` (`uiHash`, `serverBootId`) view with ETag invalidation on UI edits or restarts
- `GET /api/events` — Server-Sent Events stream synced with disk state and live `ui/index.html` changes
- `POST /api/mode` — `{ "mode": "propose" | "auto-budget" }`
- `POST /api/autoship` — Update two-stage autoship ceilings (`autoBuildMaxSize`: `"off"|"XS"|"S"|"M"`, `autoMergeMaxSize`: `"off"|"XS"|"S"`) and gate thresholds (`minAutoConfidence`, `maxAutoReviewTax`, `autoMergeMinConfidence`, `autoMergeMaxReviewTax`, `autoMergeMaxDiffLines`, `requireCleanPrimaryTree`, `requireTestsPassed`)
- `POST /api/budget` — Update AGY and Decisions API token limits, overflow policy, concurrency, timers, and risk gate (`dailyTokenEstimateCap`, `dailyDecisionTokenCap`, `tokenLimitOverflow`, `maxConcurrentBuilds`, `dailyDecisionCalls`, `dailyIdeatorCalls`, `scanCooldownMinutes`, `validityCheckMinutes`, `astRiskGate`; build diff caps are derived automatically from each proposal's size tier: `XS` ≤ 150, `S` ≤ 300, `M` ≤ 700, `L`/`XL` ≤ 2500 lines)
- `POST /api/preferences` — Save or skip 3-question setup preferences (`impactFocus`, `avoidWork`, `focusRepos`, `ignoreRepos`, `customGuidance`)
- `POST /api/memory/distill` — Run on-demand Taste Memory distillation (preserves pinned rules)
- `POST /api/memory/rules` — Add a manual pinned Taste Memory rule (`{ "text": "...", "kind": "prefer" | "avoid", "repo"?: "..." }`)
- `POST /api/memory/rules/:id/pin` — Pin or unpin a Taste Memory rule (`{ "pinned": true | false }`)
- `POST /api/memory/rules/:id/forget` — Forget (delete) a Taste Memory rule
- `GET /api/projects/discover` — List local git repos under configured `scanRoots` (default `~/Github`) for quick-add
- `POST /api/projects/register` — Add a local git repo to the watched Projects & backlog register (`{ "repoPath": "..." }`)
- `POST /api/projects/unregister` — Remove a watched repo (`{ "repoPath": "..." }`)
- `POST /api/projects/sync` — Sync repo planning docs (`STATUS.md`, `ROADMAP`, `docs/planning`, `docs/cards`, `.speculative/backlog.json`) into the dependency register (`{ "repoPath": "...", "force"?: true }`)
- `POST /api/projects/items` — Add a manual pinned backlog item (`{ "repoPath": "...", "title": "...", "technicalNotes"?: "...", "dependsOn"?: [...], "priority"?: 1|2|3 }`)
- `POST /api/projects/items/:id` — Update a backlog item (`status`, `priority`, `dependsOn`, `title`, `summary`, `technicalNotes`, `pinned`)
- `POST /api/projects/items/:id/remove` — Remove a backlog item and clean dangling dependency references
- `POST /api/scan` — Run harvest + creative cross-session/branch ideation (headless `agy --print` with `gemini-4-hydrogen-medium`, if enabled) + idle backlog backfill + Decisions scoring (`gemini-decision-2`, the only step using the Gemini API key)
- `POST /api/validity-check` — Run quick periodic validity scan across all active Inbox proposals and watched-project backlog items (`{ "force"?: true }`)
- `POST /api/discard-blocks/:blockId/feedback` — Submit structured "why it wasn't implemented" feedback for one item (`{ "itemId", "reasonId", "note"?: "..." }`) or all remaining (`{ "applyToAll": true, "reasonId", "note"?: "..." }`)
- `POST /api/discard-blocks/:blockId/items/:itemId/restore` — Restore an auto-discarded proposal or backlog item back to active status (24h grace)
- `POST /api/discard-blocks/:blockId/dismiss` — Skip/dismiss remaining feedback prompts for a discard block (skipped items remain restorable from **Settings → Recent outcomes** or `feedback list --all` + `feedback restore`)
- `POST /api/auth/refresh` — Clear Keychain cache, re-check auth, and broadcast SSE
- `POST /api/notify` — Refresh from disk & broadcast SSE
- `POST /api/proposals/:id/build` — Create isolated worktree (+ dispatch Antigravity conversation when in an active Antigravity shell)
- `POST /api/proposals/:id/verify` — Run checks (AST blast-radius / risk-weighted diff-size cap + tests + clean-to-merge check)
- `POST /api/proposals/:id/adopt` — Merge verified branch into its target branch (uses `git merge --no-ff` when target is checked out, or atomic `merge-tree` + `commit-tree` + `update-ref` without git hooks when target is not checked out), remove temporary worktree & `spec/*` branch, mark proposal complete & linked backlog item done, and record calibration win (fails closed with `409 CHECKS_STALE` / `MERGE_BLOCKED` if commits changed after checks or primary has conflicting edits; pass `{ "merge": false }` to skip git merge)
- `POST /api/proposals/:id/discard` — Discard with optional `{ "reason": "..." }` and remove isolated worktree
- `POST /api/proposals/:id/rate` — Record or clear thumbs rating (`{ "rating": "up" | "down" | null, "note"?: "..." }`) to tune ideation, Decisions scoring, and calibration
- `POST /api/proposals/:id/restore` — Restore a `stale` proposal back to active `proposed` status (24h grace period)
- `POST /api/proposals/stale/dismiss-all` — Batch-dismiss all `stale` proposals awaiting review

## Development & Tests

Zero external runtime dependencies (Node.js built-ins only):

```bash
npm --prefix plugins/speculative-dev test
```
