# Agent Skills & Plugins Backlog (`docs/BACKLOG.md`)

> Unified open work list across planned features (linked to detailed specs in [`docs/features/`](features/)), bugs, polish, and multi-harness roadmap items. See [docs/FEATURES.md](FEATURES.md) for the full catalog of shipped and planned capabilities.

## Planned Features & Tasks

- [x] **Rich AI Task Specs & Repo-Visible Feature Catalog ([docs/features/ai-task-specs-and-repo-feature-catalog.md](features/ai-task-specs-and-repo-feature-catalog.md)):** Ensure every AI-generated task carries a structured Why, What It Does, Detailed Checklist, and Verification spec, persisted cleanly to `docs/features/<slug>.md`, `docs/FEATURES.md`, and `docs/BACKLOG.md` with `ast-graph sync-features` integration.
  - **Phase 0:** `spec-store.mjs` canonical spec normalization, rendering, parsing, and atomic repo storage with dirty-file protection.
  - **Phase 1:** Ideator, backlog extraction, refinement, worktree briefs, HTTP API, CLI (`spec preview|save`, `backlog add --save-spec`), and Proposal Details UI drawer with 1-click **Save spec**.
  - **Phase 2:** `ast-graph sync-features`, universal plugin rules, and seeded `agent-skills` reference docs.

- [ ] **Bootstrap `.intent-graph/overlay.json` for `agent-skills` & Verify `ast-graph sync-features --check` in CI:** Capture behavioral rules for the core plugins (`ast-graph`, `speculative-dev`, `agent-guardrails`, `agy-fleet`) into `.intent-graph/overlay.json` so `ast-graph blast`/`symbol` guardrails protect key invariants and `docs/FEATURES.md` stays automatically verified in CI.
  - **Why:** Prevents regressions in core plugin contracts (fail-closed cross-review gates, AST-first hook rules, symlink-safe repo writes) while keeping `docs/FEATURES.md` continuously fresh from live code & tests.
  - **What it does:** Populates `.intent-graph/overlay.json` with symbol-anchored active rules and covering tests, then runs `ast-graph drift` and `ast-graph sync-features --check` cleanly.

- [ ] **Multi-Repo Feature Spec Migration Helper (`speculative-cli.mjs spec init <repo>`):** Scaffold `docs/FEATURES.md`, `docs/features/`, `docs/BACKLOG.md`, and README links cleanly for any watched repository in one command.
  - **Why:** Makes adopting the `docs/FEATURES.md` + `docs/features/<slug>.md` + `docs/BACKLOG.md` standard effortless across existing projects like `turflight` and `davenporter-site` without overwriting existing docs.
  - **What it does:** Detects existing `BACKLOG.md` / `ROADMAP.md` / `.intent-graph/overlay.json`, seeds missing managed markers in `docs/FEATURES.md`, and offers a non-destructive preview before writing.

## Bugs, Polish & Maintenance

- [ ] **Automated Cross-Plugin Test Runner Script at Repo Root:** Add a single top-level verification command (`npm test` or `scripts/test-all.sh`) that runs `ast-graph`, `speculative-dev`, `agent-guardrails`, `agy-fleet`, and `thinking-arcade` test suites in sequence with clean exit reporting.
  - **Why:** Currently each plugin has its own test runner (`node --test`, `vitest`, `go test`), making repo-wide verification manual when editing shared conventions.
  - **What it does:** Executes every plugin's unit test suite cleanly from the repository root and summarizes pass/fail counts per plugin.
