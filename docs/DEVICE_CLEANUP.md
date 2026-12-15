# Cross-Device Global Config Cleanup & Sync Notes

Apply these steps on other machines after pulling `agent-skills` so global agent rules, skills, and plugins stay in sync.

> **Fast path for an agent on another machine:** Ask your coding agent to *"pull `~/GitHub/agent-skills` and apply the `2026-12-07` section of `docs/DEVICE_CLEANUP.md`."*

---

## 2026-12-07 — `agent-guardrails` Hooks, `weekly-agent-telemetry`, `rtk`, and `~/.zshenv` Hygiene

Incremental upgrade on top of `2026-12-04` below. Adds runtime hook enforcement where prose-only rules drifted (`>200K` turns, micro-slicing loops, truncated logs, missing `rg`, zsh glob errors) and packages the weekly telemetry sidecar portably.

### 1. Pull `agent-skills` and symlink new plugins

```bash
cd ~/GitHub/agent-skills
git pull --ff-only

mkdir -p ~/.gemini/config/plugins
for p in agent-guardrails weekly-agent-telemetry; do
  dst="$HOME/.gemini/config/plugins/$p"
  [ -d "$dst" ] && [ ! -L "$dst" ] && mv "$dst" "${dst}.bak.$(date +%s)"
  ln -sfn "$(pwd)/plugins/$p" "$dst"
done

# Install/refresh the weekly telemetry sidecar (preserves any existing local spec_changes.jsonl & sidecar.json)
# Note: defaults to ~/.gemini/antigravity; set AGY_DATA_DIR=~/.gemini/antigravity-cli for CLI-only machines.
./plugins/weekly-agent-telemetry/scripts/install-sidecar.sh
```

*(Optional machine-local / private overrides for `agent-guardrails` go in `~/.gemini/config/agent-guardrails.local.json`, never in git.)*

### 2. Ensure `rtk` and `~/.zshenv` shell hygiene are active

```bash
# Verify rtk (install via Homebrew if missing on this machine)
which rtk || brew install rtk
```

Ensure `~/.zshenv` sets PATH for non-interactive agent subshells and prevents unmatched zsh globs (such as unquoted `--include=*.ts`) from aborting commands:

```bash
# Ensure non-interactive agent subshells have Rust/Cargo and user local bins on PATH
[ -d "$HOME/.cargo/bin" ] && case ":$PATH:" in *":$HOME/.cargo/bin:"*) ;; *) export PATH="$HOME/.cargo/bin:$PATH" ;; esac
[ -d "$HOME/.local/bin" ] && case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac

# Prevent unmatched globs (e.g. unquoted --include=*.ts) from aborting zsh commands
if [ -n "${ZSH_VERSION:-}" ]; then
  setopt nonomatch
fi
```

### 3. Add `## Context & Swarm Hygiene` to `~/.gemini/GEMINI.md`

```markdown
## Context & Swarm Hygiene

- **High-Entropy Quarantine (`Model: "flash"`)**: `rtk` automatically condenses standard test/build/git commands; for oversized or unfiltered outputs (>150 lines, Playwright DOM dumps, long transcripts, or any `[GUARDRAIL: LOG QUARANTINE]` alert), pipe commands to a scratch file (`> /tmp/cmd.log 2>&1`) and inspect only the last 40 lines or delegate triage to a read-only `Model: "flash"` subagent.
- **Context & Cache-TTL Budget**: Let active continuous tasks run uninterrupted (native auto-compaction handles continuous runs automatically, and Gemini 4 / Claude Opus 5.5 have flat pricing past 200K with a 95% KV-cache discount). Treat `[GUARDRAIL: CONTEXT]` notices at 380K/420K strictly as non-blocking boundary advisories — never halt mid-task to ask for `/compact`; only suggest `/compact` or a fresh session at a clean topic switch or before a >5m idle break that risks KV cache TTL expiry. *(Note: if you previously created `~/.gemini/config/agent-guardrails.local.json` with custom `150000`/`185000` thresholds, remove or update those keys so the `380000`/`420000` defaults take effect.)*
- **Swarm Board Efficiency**: Keep board posts concise (≤15 lines: status, files touched, test result, blocker) and link long diffs/logs in artifacts so `read_board` never truncates. Avoid bare `read_board` polling turns — pair status checks with concrete work or stop calling tools and let reactive wakeup resume you.
```

### 4. Verify on the destination machine

```bash
node --test ~/.gemini/config/plugins/agent-guardrails/scripts/guardrails.test.mjs
python3 ~/.gemini/config/plugins/weekly-agent-telemetry/scripts/weekly_agent_report.test.py
zsh -c 'echo --include=*.nonexistent_glob_check'
```

---

## 2026-12-04 — Cross-Family Challenger Runner, Worktree Isolation, Upgraded Skills & `ast-graph` Intent Overlay

Supersedes the `2026-11-23` section below. Brings over all environment, global instruction (`GEMINI.md` / `CLAUDE.md` / `AGENTS.md`), skill, and plugin upgrades from `2026-11-25` – `2026-12-04`.

### 1. Pull `agent-skills` and refresh plugins (`ast-graph` + `thinking-arcade`)

```bash
cd ~/GitHub/agent-skills
git pull --ff-only

# Ensure ast-graph runtime dependency (typescript) is present (dist/ is committed)
npm --prefix plugins/ast-graph install --omit=dev

# Verify Antigravity plugin symlinks point at this checkout
mkdir -p ~/.gemini/config/plugins
ln -sfn "$(pwd)/plugins/ast-graph" ~/.gemini/config/plugins/ast-graph
ln -sfn "$(pwd)/plugins/thinking-arcade" ~/.gemini/config/plugins/thinking-arcade
ln -sfn "$(pwd)/plugins/adaptive-learning" ~/.gemini/config/plugins/adaptive-learning
```

*(For Claude Code: `claude plugin update ast-graph@davenportjw-agent-skills` and `thinking-arcade@davenportjw-agent-skills`. For Codex CLI: ensure `~/.codex/config.toml` points to `plugins/ast-graph/dist/mcp.js`.)*

#### What's new in `ast-graph` & `thinking-arcade` this week

- **`ast-graph` Intent & Feature Overlay (`v1.0`, Dec 3):**
  - Git-tracked product memory in `<repo>/.intent-graph/overlay.json` (plain-English **User Features** → atomic **Rules** with causal `how` rationales, `v2`-over-`v1` `supersedes`/`supersededBy` stacks, anchored to live `filePath#Symbol` names instead of line numbers). Spec: `plugins/ast-graph/docs/INTENT_OVERLAY_STANDARD.md`; Schema: `plugins/ast-graph/schemas/intent-overlay.v1.schema.json`.
  - **Automatic guardrails in `blast` and `symbol`** (CLI & MCP): appends matching User Features, Active Rules, and Superseded/Rejected Decisions before an agent edits code (zero overhead when no overlay exists).
  - **New CLI subcommands**: `features`, `drift`, `capture [--writes-only]`, and `ui [--open]` (generates interactive Cards/Atom + Freshness HTML at `<repo>/.ast-graph/intent-overlay.html`).
  - **New slash-command skills** (exposed in `plugin.json`): `/ast-graph:view`, `/ast-graph:capture`, `/ast-graph:drift`.
- **`ast-graph` hook & startup hardening (`caf8208` Dec 3, `30d411d` Dec 1, `04f3257` Nov 21):**
  - `PreToolUse` lazy-loads `indexer.js` so missing `node_modules` never blocks `Bash`/`run_command`, and auto-injects the `ast-graph` CLI line into subagent/swarm briefs.
  - System/root dirs (`/`, `~`, `/tmp`, `/etc`, `/usr`, `/System`) return `INVALID_WORKSPACE` (exit `2`) and never crash MCP startup when launched with `cwd=/`; missing worktree paths exit `2` with `WORKSPACE_NOT_FOUND`.
- **`thinking-arcade` headless suppression (`caf8208`, Dec 3):**
  - Automatically suppresses Thinking Arcade hooks in headless/non-interactive runs (`agy --print`, `cross-review.mjs`, CI) so verifier subprocesses never trigger game pills or daemon churn.

### 2. Install / symlink the upgraded global skills

Both skills were rebuilt from scratch on `2026-12-03` (superseding the `2026-11-23` removal note) and now live in `agent-skills/.skills/`:

- **`.skills/adversarial-subagent-challenger`**: Product-First Pass 1 ("Use the Product" via live browser/Playwright/screenshots, CLI execution, or HTTP/auth probes) + Adversarial Pass 2 (5 stress vectors), backed by bundled `scripts/cross-review.mjs` (auto-discovers live opposite-family frontier models via `agy models`, suppresses Thinking Arcade hooks, omits `--sandbox` for localhost/Playwright, enforces read-only repo cleanliness via `VERIFIER_MUTATED_REPO`, enforces Pass 1 proof via `PRODUCT_PROOF_MISSING`, and persists immutable bundles in `<repo>/.cross-reviews/runs/<review_id>/` + `~/.gemini/cross-reviews/ledger.jsonl`).
- **`.skills/subagent-delegated-execution`**: Model-aware delegation rules (keep `ast-graph` lookups, 1–4 file edits, and fast tests direct on frontier roots; offload high-entropy logs/DOM/transcripts to `flash`; fan out disjoint edits with `Model: "inherit"`; pair with `cross-review.mjs`).

Link them into `~/.gemini/config/skills/` (symlinks keep them auto-updated on every `git pull`; use `cp -R` instead if you prefer copies):

```bash
cd ~/GitHub/agent-skills
mkdir -p ~/.gemini/config/skills
rm -rf ~/.gemini/config/skills/adversarial-subagent-challenger \
       ~/.gemini/config/skills/subagent-delegated-execution
ln -sfn "$(pwd)/.skills/adversarial-subagent-challenger" ~/.gemini/config/skills/adversarial-subagent-challenger
ln -sfn "$(pwd)/.skills/subagent-delegated-execution" ~/.gemini/config/skills/subagent-delegated-execution
```

### 3. Update global agent instructions (`~/.gemini/GEMINI.md`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`)

Add or replace these rules in your global instruction file (remove any older `## Cross-Family Review` swarm-only block from `2026-11-23`):

```markdown
- GIT WORKTREE ISOLATION: For any file-editing task in a git-enabled repo, work inside a dedicated linked git worktree at `<repo>/.worktrees/<short-slug>` on a task branch (`git worktree add -b <branch> <repo>/.worktrees/<short-slug> HEAD`, ensuring `.worktrees/` is in `<repo>/.git/info/exclude` without touching `.gitignore`) instead of editing the primary checkout directly, so concurrent sessions never collide. Pass the worktree path as `--workspace` to `ast-graph` and `--repo` to `cross-review.mjs`. After merging/landing verified changes, remove the worktree (`git worktree remove <repo>/.worktrees/<short-slug>`). Pure read-only research or explicit primary-checkout git ops (`push`, `merge`, `worktree prune`) may run directly in the primary checkout.
- SUBAGENT DELEGATION (`subagent-delegated-execution`): On frontier models (`gemini-4-*`, `claude-opus-*`), keep `ast-graph` lookups, bounded 1–4 file edits, and fast targeted tests direct in the root session; delegate read-only high-entropy log/DOM/transcript quarantine to `flash` and parallel disjoint same-family fan-out to `Model: "inherit"` (never `Model: "pro"`). Never use `flash` to critique a frontier model.
- CROSS-FAMILY VERIFICATION (`GEMINI` <-> `CLAUDE OPUS`): Substantive work authored by Gemini must be verified by frontier Claude (Opus), and work authored by Claude must be verified by frontier Gemini (Gemini 4). Run a Context-Zero opposite-family reviewer via `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs run --repo <root> --author-family <gemini|claude> --tier <ui|api|cli|lib|recheck> --launch "<cmd|url>" --test-cmd "<cmd>" --prompt "<verbatim user request>"` (or an opposite-family worker inside an active `/swarm`; never `invoke_subagent`, and never `swarm{action:"models"}` outside `/swarm`). Pass 1 ("Use the Product": boot the app/CLI/API, walk real user flows, inspect screenshots/logs in `<repo>/.cross-reviews/runs/<review_id>/evidence/`) is mandatory before Pass 2 (adversarial technical audit) on user-facing changes, and `APPROVED` requires a `Live Product Verification` ledger. Chain rework rounds with `--parent <review_id>`, resolve blocking findings, and report `Author -> Verifier` + `review_id` (or `VERIFICATION_BLOCKED` if unavailable).

## Code Navigation (ast-graph)

- In any git repo, navigate code with the ast-graph CLI via `run_command` before grep/sed/cat:
  `node ~/.gemini/config/plugins/ast-graph/dist/cli.js outline|symbol|refs|search|blast|tests <targets...> --workspace <root>`
- In a worktree, `<root>` is the worktree path (`<repo>/.worktrees/<item>`), never the parent repo. `WORKSPACE_NOT_FOUND` (exit 2) means the path doesn't exist; check `git worktree list`.
- Batch targets in one call. Read only the line spans the CLI reports. Use grep/rg only for string literals, UI copy, CSS values, and log text.
- Briefs for subagents and swarm workers must include this CLI line with the worker's worktree path.
```

*(For Claude Code `~/.claude/CLAUDE.md` or Codex `~/.codex/AGENTS.md`, adjust the `plugins/ast-graph/dist/cli.js` and `cross-review.mjs` paths if installed outside `~/.gemini/config/`.)*

### 4. Verify on the destination machine

```bash
# 1. Verify cross-review runner & unit tests (7 tests)
node --test ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.test.mjs

# 2. Verify ast-graph CLI + Intent Overlay commands
node ~/.gemini/config/plugins/ast-graph/dist/cli.js --help

# 3. Verify symlinks
ls -la ~/.gemini/config/plugins/ast-graph ~/.gemini/config/skills/adversarial-subagent-challenger ~/.gemini/config/skills/subagent-delegated-execution

# 4. Restart Antigravity / Claude Code so updated global rules, skills, and /ast-graph:* slash commands load
```

---

## 2026-11-23 — Simplify Cross-Family Review & Remove Redundant Skills *(Superseded by 2026-12-04 above)*

### 1. Remove retired global skills

The two standalone cross-family/delegation skills duplicated `~/.gemini/GEMINI.md` and enforced a rigid 6-stress-vector checklist that verifiers largely ignored in practice. Remove them:

```bash
rm -rf ~/.gemini/config/skills/adversarial-subagent-challenger \
       ~/.gemini/config/skills/subagent-delegated-execution
```

### 2. Replace `## Cross-Family Verification` in `~/.gemini/GEMINI.md`

Replace the `## Cross-Family Verification (Gemini <-> Claude Opus)` section in `~/.gemini/GEMINI.md` with:

```markdown
## Cross-Family Review (Gemini <-> Claude Opus)

For **big pieces of work or large plans** (multi-module features, architectural/implementation plans, high-risk refactors), get a blind review from an opposite-family frontier model:

- **Pairing**: **Gemini-authored** work is reviewed by frontier **Claude (Opus)**; **Claude-authored** work is reviewed by frontier **Gemini**. Discover live model IDs via `swarm{action:"models"}` (never hardcode version strings, and never use `invoke_subagent`, which stays in the same family).
- **How to run**: Spawn a fresh, read-only swarm worker via `swarm{action:"add", name:"reviewer", model:"<opposite-family-id>", workspace:"inherit", brief:"..."}` (no `fork`).
- **Blind intake & self-directed review**: Pass only the user's request, relevant repo rules, and the plan or `git diff` (plus test results or live URL/screenshots if UI). Omit author reasoning and rationalizations. Ask the reviewer to **read the request, build its own review plan for what matters most here, and evaluate against it** — do not force a rigid checklist.
- **Verdict & cap**: Ask for `APPROVED` or `REWORK_REQUESTED` with concrete findings, and report **`Author -> Reviewer`** in the final handoff (or **`VERIFICATION_BLOCKED`** with the exact error if the opposite family cannot run; never silently downgrade to same-family or `flash`). Cap at 1 review + 1 follow-up re-check per milestone so work does not loop indefinitely.
- **Skip for small work**: Skip cross-family review for read-only questions, routine small edits (1–3 files), copy/config tweaks, or intermediate prototypes/greyboxes meant for quick user feedback.
```

### 3. Pull repo-level workflow updates

- **`turflight`** (`main`, commit `7272a88`): `git pull` to pick up the streamlined 3-stage iterative 3D workflow in `AGENTS.md`, `docs/GAMEPLAY_RUBRIC.md`, and `docs/GAME_PRODUCTION_PLAYBOOK.md`.
