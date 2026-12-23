# Agent Skills & Plugins — Features & Capabilities

> Human-browsable catalog of shipped capabilities, planned feature specs, and repo memory across Google Antigravity (`agy`), Claude Code (`claude`), and OpenAI Codex CLI (`codex`). Every feature spec in [`docs/features/`](features/) captures **Why**, **What It Does**, **Detailed Checklist**, and **Verification**. For all open work including bugs, polish, and roadmap items, see [docs/BACKLOG.md](BACKLOG.md).

## Core Plugins & Capabilities

### `ast-graph` — Local Code, Lineage & Intent Graph (`plugins/ast-graph`)
- **Why:** Coding agents waste huge context budgets running raw `grep` searches and reading full files just to find a definition, trace callers, or pick tests, and frequently regress past product decisions because behavioral intent only lived in chat transcripts.
- **What it does:** Maintains an isolated SQLite AST + cross-layer lineage graph (`.ast-graph/ast.db`) for exact `outline`, `symbol`, `refs`, `blast`, `tests`, and `lineage` lookups across 20+ languages; layers an Intent & Feature Overlay (`.intent-graph/overlay.json`, `/ast-graph:capture`, `/ast-graph:drift`, `/ast-graph:view`) that injects active behaviors and rejected v1 decisions directly into `blast`/`symbol`; and syncs shipped features into `docs/FEATURES.md` via `ast-graph sync-features`.

### `speculative-dev` — Speculative Branch Prediction, Federated Backlog & Mission Control (`plugins/speculative-dev`)
- **Why:** High-leverage follow-ups, architectural blind spots, and open checklist items scatter across IDE/CLI sessions, active worktrees, cross-reviews, and markdown docs — and raw AI ideas often lack clear product rationale or a permanent repo home.
- **What it does:** Harvests recent sessions, branches, docs, review debt, and AST insights; generates structured AI task specs (**Why**, **What It Does**, **Detailed Checklist**, **Verification**); calibrates adoptability via `gemini-decision-2`; persists accepted specs to `docs/features/<slug>.md`, `docs/FEATURES.md`, and `docs/BACKLOG.md`; executes isolated `.worktrees/spec-*` builds locally or via `agy-fleet` with Silent Flush + mandatory opposite-family cross-model review; and exposes a Right Auxiliary Pane sidecar, CLI, and mobile chat cards.

### `agy-fleet` — Remote Tailscale Worker Fleet (`plugins/agy-fleet`)
- **Why:** Running multiple heavy build or test workstreams on a single laptop saturates CPU/memory and blocks interactive development.
- **What it does:** Ships a zero-dependency Go binary and Antigravity plugin (`agy-fleet`) for capability-routed remote `agy` dispatch and parallel `fanout` across macOS and Linux Tailscale workers with declarative environment packs, hybrid git origin/bundle sync, isolated worktrees, pairwise `git merge-tree` conflict checks, and branch collection.

### `agent-guardrails` — Deterministic Lifecycle Enforcement (`plugins/agent-guardrails`)
- **Why:** Prose-only rules in `AGENTS.md` drift over long sessions, allowing missing tools (`rg`), raw `sed -n` code slicing, unbounded test logs, and expensive swarm monitors to creep back in.
- **What it does:** Enforces AST-first code navigation, EOF-capped `read_file` micro-loop expansion, noisy log quarantine, swarm worker/monitor tiering, and non-blocking context-window advisories deterministically via `PreToolUse`, `PostToolUse`, and `PreInvocation` hooks.

### `adaptive-learning` — Interactive Mastery Journeys (`plugins/adaptive-learning`)
- **Why:** Reading static technical docs rarely builds durable mental models of complex architectures.
- **What it does:** Drives state-machine learning journeys that embed interactive `<agent-embed>` micro-simulators, code diffs, and Mermaid diagrams directly inside `ask_question`, validates answers via callback, and pivots teaching modalities when a learner misses a concept.

### `thinking-arcade` — Session-Gated Model Invaders Sidecar (`plugins/thinking-arcade`)
- **Why:** Juggling multiple concurrent agent conversations makes it easy to miss when a thread pauses waiting for user input.
- **What it does:** Runs a Space Invaders sidecar that only unpauses while at least one agent session is actively thinking or running tools and surfaces a "Needs you" conversation list with direct links back to waiting chats.

### `weekly-agent-telemetry` — Transcript Telemetry & Fix-Lineage Grader (`plugins/weekly-agent-telemetry`)
- **Why:** Without longitudinal measurement, it is impossible to know whether new hooks, skills, or prompt rules actually cut token waste and improved quality.
- **What it does:** Computes 7-dimension A–F weekly grades across local Antigravity transcripts, week-over-week deltas, and before/after `FIX_LINEAGE_EVALUATION` against a local change ledger.

### `feature-flags` & Standalone Skills (`plugins/feature-flags`, `.skills/*`)
- **Why:** Teams need reusable cross-harness building blocks for runtime hook gating, independent cross-family code review, subagent delegation, local containers, auth, tutoring, journaling, and doc sync.
- **What it does:** Provides the reference 4-tier hook-driven feature-flags plugin plus standalone skills including `adversarial-subagent-challenger` (`cross-review.mjs` Gemini <-> Claude Opus verification), `subagent-delegated-execution`, `apple_container`, `gcp_auth`, `llm_tutor`, `session-journal`, and `update_documentation`.

## Shipped Features

<!-- ast-graph:shipped-features:start -->
- **[Rich AI Task Specs & Repo-Visible Feature Catalog](features/ai-task-specs-and-repo-feature-catalog.md)**
  - **Why:** Previously, AI-generated proposals in `speculative-dev` only carried a short 2-sentence summary and a truncated technical blurb stored inside a machine-local JSON file (`~/.gemini/config/sidecars/speculative-dev/state.json`), while shipped behavioral memory...
  - **What it does:** Generates a structured `taskSpec` (`why`, `whatItDoes[]`, phased/ordered `checklist[]`, optional `nonGoals[]`, `verification[]`, and `kind`) on every AI-generated proposal, refined proposal, synced backlog item, and promoted federated work node; Renders structured Why, What It...
<!-- ast-graph:shipped-features:end -->

## In-Progress & Planned Features

<!-- speculative-dev:planned-features:start -->
_No planned feature specs recorded in `docs/features/` yet. Save an AI task spec or add one via Speculative Dev._
<!-- speculative-dev:planned-features:end -->

## Other Work (Bugs, Polish & Roadmap)

- Open bugs, polish, infrastructure, and roadmap items are tracked in [docs/BACKLOG.md](BACKLOG.md).
- Individual feature & task specs live in [`docs/features/`](features/).
