---
name: speculate
description: Scans recent coding sessions and repo TODOs for grounded next steps, scores adoptability with the Gemini Decisions API (gemini-decision-2), lets you review proposals with ask_question, toggle propose-only vs auto-budget mode, build and Silent-Flush verify isolated git worktrees, and open the Speculative Inbox side pane. Activate on /speculate or when managing speculative branches.
---

# Speculate (`speculative-dev`) Skill

**Speculative Dev** applies CPU branch prediction to coding agents: it harvests recent IDE (`~/.gemini/antigravity/brain`) and CLI (`~/.gemini/antigravity-cli/brain`) sessions, active git branch/worktree diffs, and optional watched-project ambient knowledge (smart planning docs + open `- [ ]` checklists, `AGENTS.md`/`DESIGN.md`/`RATERS.md` project laws, `.cross-reviews` non-blocking debt, cross-repo shipped milestones, and read-only `.ast-graph/ast.db` blast radius, targeted tests, untested hubs & intent drift), runs ideation, taste distillation, backlog sync, and validity audits via headless **`agy --print`** (`gemini-4-hydrogen-medium` / `gemini-4-hydrogen-low` with `--json-schema`, `--disable-slash-commands`, and headless hook guards, using Antigravity auth rather than the Gemini API key), scores every candidate with **`gemini-decision-2`** (the sole caller using the Gemini API key), and enforces strict worktree isolation plus a Silent Flush verification gate.

- **Default mode (`propose`)**: Ranks proposals and waits for human input before creating any branch.
- **Opt-in mode (`auto-budget`) & two-stage autoship**: Automatically builds qualifying proposals up to `autoship.autoBuildMaxSize` (`off` | `XS` | `S` | `M`, default `S`; `L`/`XL` stay propose-only) inside isolated `<repo>/.worktrees/spec-<slug>` worktrees up to daily caps, and auto-throttles if empirical hit rate drops below the floor. Every speculative branch must pass an **opposite-family cross-model review** (`cross-review.mjs` via `scripts/cross-review-gate.mjs`, auto-run during verification if the builder didn't already obtain `APPROVED` for the final commit/diff) before becoming `ready_branch`, merging, or auto-merging. Opt-in Stage-2 auto-merge (`autoship.autoMergeMaxSize`: `off` | `XS` | `S`, default `off`) can automatically merge (`git merge --no-ff --no-edit`) verified green branches directly into the active target branch when all safety gates pass (size ceiling, confidence >= 85%, review tax <= 0.85, diff <= 100 lines, passing tests, `APPROVED` opposite-family cross-model review, low AST risk, clean primary checkout on the target branch, and zero merge conflicts; otherwise holds as `ready_branch` with an explicit reason and rolls back via `git merge --abort` on error). Speculation always runs while conversations are active (`PreInvocation` + live brain polling), while automatic pre-building holds ideas directly tied to an active, settling (`threadQuietMinutes`, default `5`m), or continuing thread (if the thread keeps going, earlier-turn ideas stay held for manual approval even across later scans, while unrelated ideas and manual `build` approvals proceed normally).

## 1. Quick Side-Pane Shortcut

Include this pill when presenting inbox results so the user can open the Right Auxiliary Pane in one click:

[Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)

## 2. Standard `/speculate` Workflow

1. **Check key & prompt user if missing**:
   Run status first:
   ```bash
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs status --json
   ```
   `speculative-dev` automatically resolves credentials from Google Cloud Vertex AI ADC (`SPECULATIVE_DEV_VERTEX_PROJECT` / `decisions.useVertex`, `source="vertex-adc"`), env (`SPECULATIVE_DEV_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`), config, or OS Keychain (`service="gemini-api"`, matching `gemini-api configure`) and reports `decisionsAuthSource` (`vertex-adc` | `env` | `config` | `keychain` | `none`).

   If `decisionsConfigured` is `false`, use `ask_question` before scanning to guide the user through setup with these options:
   - `(Recommended) Save my Gemini API key to OS Keychain now` — Give the user this private terminal command:
     ```bash
     node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth set --verify
     ```
     Explicitly remind the user **never to paste raw API keys into chat logs** or pass keys on CLI flags. Wait for them to confirm they ran it, then re-verify with `status --json` (or `auth status --json`).
   - `Get a Gemini API key from Google AI Studio first` — Share `https://aistudio.google.com/apikey`, explain that `gemini-decision-2` scores branch candidates in a single forward pass with **0 output tokens**, and then provide the private `auth set --verify` command above.
   - `Use Google Cloud Vertex AI Decisions API (ADC)` — Run `gcloud auth application-default login` (if needed) and configure your GCP project with `node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth vertex --project <gcp-project-id> --verify` (`POST https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/decisions`, zero API key needed).
   - `Use GEMINI_API_KEY in my shell environment` — Explain how to export `GEMINI_API_KEY` in their shell profile and re-check `status --json`.
   - `Scan unscored signals only (keep auto-build off)` — Proceed to scan in fail-closed mode where candidates stay unscored and auto-building remains paused.

   **Optional 3-question taste setup (first run only):** If `decisionsConfigured` is `true` and `preferences.configured === false && preferences.dismissedSetup === false`, offer one quick multi-question `ask_question` card (skippable!) to seed cold-start taste:
   1. *What speculative branches help you most?* (multi-select: `Regression & edge-case tests`, `Bug & reliability guards`, `Performance & frame-budget checks`, `UI, layout & accessibility polish`, `Small simplification & cleanup`)
   2. *What should Speculative Dev avoid proposing?* (multi-select: `Docs & copy tweaks`, `Cosmetic formatting or renames`, `Unrequested new features`, `Touching uncommitted WIP files`)
   3. *Focus on specific repos or all active repos?* (options: `(Recommended) All active repos`, `Prioritize current repo only`, `Skip setup for now`)
   Save answers via `speculative-cli.mjs prefs set --focus ... --avoid ... [--focus-repos ...] [--skip]`.

2. **Scan & inspect**:
   ```bash
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs scan --workspace "$(pwd)" --json
   ```

3. **Review active and stale proposals with `ask_question`**:
   Present the top ranked candidates (leading with each proposal's ~50-word plain-English `impactSummary`, then `technicalNotes`, `P(adopt)`, `execution_lane`, and `review_tax`, plus any `staleProposals` flagged by the reduce pass) using `ask_question` so the user can pick one of:
   - Build an isolated worktree branch (`build <id>`)
   - Merge a ready branch into its target branch, remove the temporary worktree/`spec/*` branch, and mark it complete (`merge <id>` / `adopt <id>`; pass `--no-merge` to record completion without running git merge)
   - Discard noise with a short reason (`discard <id> --reason "..."`)
   - Rate helpfulness with thumbs up/down (`rate <id> up|down|clear`) to train future ideation and `gemini-decision-2` scoring
   - Restore or clear stale proposals (`restore <id>` or `dismiss-stale`)
   - Run a quick validity check (`validity-check --force`) or answer/restore items in any grouped **Discarded · No longer valid** feedback block (`feedback list|submit|restore|dismiss`) so structured "why it wasn't implemented" reasons feed Taste Memory and `gemini-decision-2`
   - Toggle mode (`mode auto-budget` or `mode propose`)

4. **Build, Queue & Clean-to-Merge Checks (`check` / `verify`)**:
   `maxConcurrentBuilds` (default `2`) caps parallel worktree builds while two separate daily token limits isolate subscription burn from billed API spend: **AGY (subscription)** (`dailyTokenEstimateCap`, default `400000`, synced from headless ideation/checks + real uncached builder transcript `input_tokens + output_tokens`) gates AGY ideation, validity checks, and new builds, while **Decisions API (billed spend)** (`dailyDecisionTokenCap`, default `200000`, + `dailyDecisionCalls`, default `200`) independently gates `gemini-decision-2` scoring and background scan spawns. When the AGY daily token limit is hit, in-flight builds always finish and auto-check; overflow follows `tokenLimitOverflow` (`drop` default drops auto-queued overflow back to inbox while preserving manual queue items, or `queue_next_day` queues eligible auto-builds for tomorrow's reset; manual approvals can still explicitly queue for tomorrow). Checks restore test-only side-effects, cleanly commit scoped edits onto `spec/*` (never committing `.speculative-brief.md`), and confirm conflict-free merge readiness via `git merge-tree` (re-checked on `merge`/`adopt`, which refuses to merge with `CHECKS_STALE` if new commits landed after checks passed). The daemon checks builder transcripts and git locks before auto-checking so active background tasks are never flushed prematurely, then drains queued builds automatically as slots open or the local date rolls over.
   ```bash
   # Create isolated worktree (<repo>/.worktrees/spec-<slug>) or enqueue if slots are full
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs build <id>

   # Manage the speculative build queue (manual approvals run before auto-budget overflow)
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs queue list
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs queue add <id>
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs queue promote <id>
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs queue remove <id>
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs queue drain

   # Run diff-size cap + test, cross-model review & merge-readiness checks (`check` or `verify`; removes worktree & branch if red or oversized, preserves for cross-review rework/retry, then drains queue)
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs check <id> --test-cmd "<cmd>"

   # Explicitly run or re-run opposite-family cross-model review on a building or ready worktree
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs review <id> [--tier auto|quick|ui|api|cli|lib|recheck] [--parent <reviewId>]
   ```

5. **Merge or resolve outcome (feeds Beta-Binomial calibration)**:
   ```bash
   # Merge verified branch into target branch, remove worktree/spec/* branch, and mark complete (`merge` or `adopt`; add `--no-merge` to skip git merge)
   # Note: when the target branch is not checked out in any worktree, an atomic plumbing merge updates the ref without switching branches (skipping working-tree git hooks).
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs merge <id>
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs discard <id> --reason "Already handled"
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs rate <id> up
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs rate <id> down --note "Not relevant"
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs restore <id>
   node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs dismiss-stale
   ```

## 3. Auth, Mode, Executor, Budget & Calibration Commands

```bash
# Configure local vs hybrid/fleet execution (offload Linux-compatible builds to agy-fleet workers)
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs executor
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs executor hybrid --os linux
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs executor local

# Check Decisions API key status, save to OS Keychain (TTY prompt or piped stdin), or clear
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth status --json
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth set --verify
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs auth clear

# Switch modes or configure two-stage autoship ceilings & gates (persisted to ~/.config/agent-skills/speculative-dev.json and state)
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs mode propose
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs mode auto-budget
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs autoship XS --merge off
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs autoship S --merge XS --merge-confidence 0.85 --merge-tax 0.85 --merge-max-diff 100

# Tune concurrency, daily token limit, overflow policy (drop | queue_next_day), ambient scan timer, validity check cadence, rot/TTL windows & thread quiet window (set --ideator 0 or ideator.enabled=false in config to disable creative synthesis; --validity-interval 0 or --rot-interval 0 disables automatic checks)
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs budget --concurrent 2 --tokens 400000 --decision-tokens 200000 --overflow drop --decisions 200 --ideator 24 --interval 15 --validity-interval 10 --ttl 48 --stale-ttl 24 --discard-ttl 72 --rot-interval 5 --thread-quiet 5

# Periodic quick validity scan, zero-LLM proposal rot sweep & grouped auto-discarded feedback blocks
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs rot-sweep
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs validity-check --force
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs feedback list
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs feedback list --all
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs feedback submit <blockId> --item <itemId> --reason built_myself --note "Optional context"
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs feedback submit <blockId> --all --reason low_priority
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs feedback restore <blockId> <itemId>
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs feedback dismiss <blockId>

# Manage setup preferences and auto-distilled Taste Memory rules
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs prefs show
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs prefs set --focus edge_case_tests,reliability_guards --avoid docs_copy
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs memory list
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs memory distill
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs memory add "Prefer fast unit tests on active branches" --kind prefer
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs memory pin <ruleId>
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs memory forget <ruleId>

# Watch quiet projects and manage repo-backed dependency-ordered backlogs (defaults to writing checked-in .speculative/backlog.json)
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs projects discover
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs projects add ~/Github/turflight
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs projects sync turflight
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs backlog list turflight
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs backlog add turflight "Next deliverable" --write-repo manifest|markdown|both|local [--markdown-file docs/BACKLOG.md] [--why "Why it matters"] [--what "Behavior 1; Behavior 2"] [--step "Phase 1: Core; Phase 2: Tests"] [--save-spec] [--files a,b] --depends prereq-key --priority 1
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs backlog done turflight <itemId>

# Preview or save a proposal's rich Markdown spec (Why, What It Does, Detailed Checklist) to docs/features/<slug>.md + docs/FEATURES.md + docs/BACKLOG.md
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs spec preview <id>
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs spec save <id>

# Shared repo discovery: coding agents check `<repo>/docs/FEATURES.md` & `docs/features/<slug>.md` for features/specs, and `.speculative/backlog.json` / `docs/BACKLOG.md` for open backlog items.
# Federated Backlog across markdown checklists, .speculative/backlog.json, cross-review debt, AST hubs, intent drift & TODOs
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs work-graph list [--repo <name>] [--source doc|review|ast|intent|backlog|todo]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs work-graph add <repo> "Shared deliverable" [--write-repo manifest|markdown|both|local] [--markdown-file docs/BACKLOG.md] [--priority 1|2|3]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs work-graph promote <nodeId> [--build]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs work-graph close <nodeId> [--no-markdown]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs work-graph reopen <nodeId>
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs work-graph reconcile [--repo <dir>]

# Inspect AST-aware conflict-free parallel execution waves, launch Wave 1, pin executor target, or print a takeover brief
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs schedule show [--repo <name>] [--json]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs schedule launch-wave [--max N] [--repo <name>] [--dry-run]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs executor-pin <proposalId> <auto|local|fleet>
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs takeover <proposalId>

# Inspect the AST-ordered Self-Healing Merge Train, rebase & re-verify drifted branches, run sequential merges, or trigger a cross-family audit
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs merge-train show [--repo <name>] [--json]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs merge-train run [--repo <name>] [--max N] [--no-heal] [--dry-run]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs merge-train heal <proposalId> [--force]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs audit <proposalId> [--tier ui|api|cli|lib] [--force]

# Mobile & Chat Mission Control (live Human vs AI streams, guidance notes, chat handoff, and multi-screen inline <agent-embed> cards)
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs monitor [--repo <name>] [--live-only] [--json]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs note <proposalId> "<guidance note for next resume/revision>"
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs handoff "<title>" [--repo <dir>] [--branch <b>] [--files a,b] [--build]
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs chat-card [overview|inbox|board|train|backlog|settings] [--out <artifactDir>/speculative-<view>.html] [--repo <name>] --json

# View empirical hit rate, posterior prior, and token ROI
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs stats

# Start the local sidecar daemon manually on http://127.0.0.1:4778
node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs serve
```

## Chat & Mobile UI Across All Key Screens (`<agent-embed>` + `ask_question`)

When the user asks for `/speculate`, Mission Control, Inbox triage, Flow Board / active builds, Merge Train, Backlog & Waves, or Settings & Budget in chat — especially on **mobile** where the Right Auxiliary Pane sidecar is unavailable — render the interactive 6-tab `<agent-embed>` card directly inside a native `ask_question` flow (so users can tap all 6 tabs + filter by repo right inside the card AND tap action buttons below to run real CLI commands):

1. Pick the initial `--view` tab (all 6 tabs and the top-12 repo filter are clickable inside every rendered card for instant read-only browsing, while `--view` controls which tab opens first and which `askQuestionFlow` action buttons appear below):
   - `overview` (default) — Live `You · Human` vs `AI Agents` streams, `Needs you` alerts, and screen jump shortcuts.
   - `inbox` — Top proposed ideas with expandable `<details>` rationale/files + **multi-select** `ask_question` triage (`Build`, `Queue`, `Rate +1`, `Discard`, or `Other` for custom refine instructions).
   - `board` — Active/attention builds, ready & queued items + quick steering note presets (or `Other` for custom guidance).
   - `train` — AST-ordered Merge Train (`clean`, `needs rebase`, `needs audit`, `conflict`) + 1-tap merge/heal/audit actions.
   - `backlog` — `Wave 1` scheduler + Federated Backlog **multi-select** promotion (or `Other` to type a new backlog item).
   - `settings` — Mode, Stage-1/Stage-2 autoship, Executor, concurrency, and native `<progress>` daily token meters + **4-question form** in one `ask_question` card (or `Other` for custom token/slot caps).
2. Run `node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs chat-card --view <view> [--repo <name>] --json` to get `{ view, summary, suggestedActions, askQuestionFlow, html }`.
3. Save `html` to `<artifactDir>/speculative-<view>.html` using `write_file` with `ArtifactMetadata: { UserFacing: true, RequestFeedback: false, Summary: "Compact Speculative <view> chat card" }`.
4. Prepend `<agent-embed src="file:///<artifactDir>/speculative-<view>.html"></agent-embed>` to `askQuestionFlow.questions[0].question` and call `ask_question` with `askQuestionFlow.questions`.
5. When the user responds (tapping 1-tap actions, multi-selecting items, filling the Settings form, or typing free text via `Other`), map each selected option deterministically via `askQuestionFlow.optionMappings` (`items` maps selected option labels to exact proposal/work-node IDs; `actions` maps action labels to exact `command` or per-item `commandTemplate`; `fields` maps Settings answers to `mode`/`autoship`/`executor` commands), execute the corresponding `speculative-cli.mjs` command(s) immediately — or switch to the requested `--view` card seamlessly — and show the updated result. If an action has a placeholder without user text yet (such as `note <id> "<your guidance>"` from `overview`), ask for the text first before running it.
