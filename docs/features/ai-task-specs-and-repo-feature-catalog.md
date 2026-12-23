# Rich AI Task Specs & Repo-Visible Feature Catalog

**Status:** Shipped  
**Kind:** Feature | **Size:** `L`  
**Tracked In:** [docs/FEATURES.md](../FEATURES.md) | [docs/BACKLOG.md](../BACKLOG.md)  
**Last Updated:** 2026-12-23  

---

## 1. Why

Previously, AI-generated proposals in `speculative-dev` only carried a short 2-sentence summary and a truncated technical blurb stored inside a machine-local JSON file (`~/.gemini/config/sidecars/speculative-dev/state.json`), while shipped behavioral memory in `ast-graph` lived inside `.intent-graph/overlay.json`. Anyone discovering a repository on GitHub could not easily see what features exist, why each feature was built, what it does, or what detailed plans and backlog items are coming next.

Modelled after Turflight's `docs/GETTING_STARTED_EXPERIENCE_PLAN.md` and `docs/BACKLOG.md`, this feature brings the same **Why + What It Does + Detailed Phased Checklist + Verification** discipline to every AI-generated task and establishes one clean, human-browsable storage layout inside every repository.

## 2. What It Does

- Generates a structured `taskSpec` (`why`, `whatItDoes[]`, phased/ordered `checklist[]`, optional `nonGoals[]`, `verification[]`, and `kind`) on every AI-generated proposal, refined proposal, synced backlog item, and promoted federated work node.
- Renders structured Why, What It Does, Detailed Checklist, Verification, and Non-Goals sections inside the Speculative Inbox proposal details drawer with a 1-click **Save spec** / **Update spec** button, plus `spec preview <id>` and `spec save <id>` CLI commands and `GET/POST /api/proposals/:id/spec|save-spec` HTTP endpoints.
- Persists accepted/saved task specs to `<repo>/docs/features/<slug>.md`, refreshes the managed planned-features index inside `<repo>/docs/FEATURES.md`, and appends or updates a linked checklist with sub-bullets in `<repo>/docs/BACKLOG.md` while skipping uncommitted dirty files safely.
- Embeds the structured task specification directly into `.speculative-brief.md` and builder prompts, and marks existing repo specs `Shipped` in `docs/features/<slug>.md`, `docs/FEATURES.md`, and `docs/BACKLOG.md` when merged via `adoptProposal`.
- Adds `ast-graph sync-features` (`features --sync-md`) to sync shipped user features, active behaviors, causal `how` rationales, covering test counts, and shipped `docs/features/*.md` specs into the managed `<!-- ast-graph:shipped-features:start/end -->` block of `<repo>/docs/FEATURES.md` without overwriting human-authored prose or `speculative-dev` planned specs.

## 3. Non-Goals & Guardrails

- Never auto-writes raw, unvetted speculative scan ideas to the primary git checkout; specs enter the repository only on explicit backlog save, 1-click **Save spec**, branch build commits, or ship updates.
- Never overwrites human-authored Markdown outside HTML comment markers or clobbers uncommitted dirty edits unless explicitly forced (`--allow-dirty`).
- Rejects path traversal, symlink escapes, and protected dot-directories across both `speculative-dev` and `ast-graph` writers.

## 4. Detailed Checklist

### Phase 0: Canonical Task Spec Model & Repo Markdown Writer
- [x] **Create `plugins/speculative-dev/scripts/spec-store.mjs`**: Implement `normalizeTaskSpec`, `mergeTaskSpecs`, `renderFeatureSpecMarkdown`, `parseFeatureSpecMarkdown`, `formatTaskSpecForPrompt`, `saveTaskSpecToRepo`, `markRepoSpecShipped`, and `inspectRepoFeatureDocs`.

### Phase 1: Speculative Dev Pipeline, API, CLI & UI Integration
- [x] **Upgrade ideator & backlog extraction (`ideator.mjs`, `harvester.mjs`, `ledger.mjs`, `federated-backlog.mjs`)**: Require `why`, `whatItDoes`, `checklist`, and `verification` in ideation/refinement/backlog schemas, preserve `taskSpec` and `specPath` across rescans, and hydrate specs when promoting federated work nodes.
- [x] **Wire briefs, repo persistence, HTTP API, CLI & SessionStart (`runner.mjs`, `speculative-server.mjs`, `speculative-cli.mjs`, `hook-handler.mjs`)**: Include structured specs in builder prompts and `.speculative-brief.md`, add `GET /api/proposals/:id/spec`, `POST /api/proposals/:id/save-spec`, `spec preview|save`, `backlog add --save-spec`, post-merge `markRepoSpecShipped`, and `SessionStart` repo doc discovery.
- [x] **Render structured task specs in Sidecar UI (`ui/index.html`)**: Display Why, What it does, Detailed checklist, Verification, Non-goals, saved path indicator, and 1-click **Save spec** action in the Proposal Details drawer.

### Phase 2: `ast-graph` Sync Bridge, Universal Rules & Reference Repo Docs
- [x] **Add `ast-graph sync-features` (`plugins/ast-graph/src/intent-overlay.ts`, `cli.ts`)**: Sync `.intent-graph/overlay.json` shipped behaviors and shipped `docs/features/*.md` into `docs/FEATURES.md` with `--check` CI mode and rebuild `dist/`.
- [x] **Update universal rules & seed `agent-skills` (`docs/FEATURES.md`, `docs/BACKLOG.md`, `README.md`, `AGENTS.md`)**: Document the repo convention across plugins and seed `agent-skills` as the live reference repo.

## 5. Technical Notes & Target Scope

- **Target Files:** `plugins/speculative-dev/scripts/spec-store.mjs`, `plugins/speculative-dev/scripts/ideator.mjs`, `plugins/speculative-dev/scripts/harvester.mjs`, `plugins/speculative-dev/scripts/ledger.mjs`, `plugins/speculative-dev/scripts/federated-backlog.mjs`, `plugins/speculative-dev/scripts/runner.mjs`, `plugins/speculative-dev/scripts/speculative-server.mjs`, `plugins/speculative-dev/scripts/speculative-cli.mjs`, `plugins/speculative-dev/scripts/hook-handler.mjs`, `plugins/speculative-dev/ui/index.html`, `plugins/ast-graph/src/intent-overlay.ts`, `plugins/ast-graph/src/cli.ts`.

## 6. Verification & Acceptance Criteria

- [x] `node --test plugins/speculative-dev/test/spec-store.test.mjs plugins/speculative-dev/test/ideator.test.mjs plugins/speculative-dev/test/server-hooks.test.mjs` passes with zero regressions.
- [x] `cd plugins/ast-graph && npm run build && npm test` passes including `sync-features` unit & CLI `--check` tests.
- [x] Live Speculative Dev UI drawer renders Why, What It Does, Detailed Checklist, Verification, and 1-click **Save spec** cleanly with opposite-family Claude Opus cross-review `APPROVED`.
