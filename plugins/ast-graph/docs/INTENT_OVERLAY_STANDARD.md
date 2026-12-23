# Intent & Feature Overlay Standard (`v1.0`)

A lightweight, git-tracked micro-convention for capturing **why code exists**, **what user features it serves**, and **what ideas were already tried and rejected**—without writing waterfall specs upfront.

Think of it like `AGENTS.md` or `.editorconfig` for product memory: one small JSON file at a predictable path that any coding agent (`ast-graph`, Antigravity, Claude Code, Codex, CI drift checks, or visual graph viewers) can read and update.

---

## 1. Storage Split (Committed vs. Derived)

| Data | Location | Git-tracked? | Lifecycle |
| --- | --- | --- | --- |
| **Product Memory (Machine-Readable)** (User Features, Rules, Rejected Decisions, Causal `how`, Symbol Anchors) | `<repo>/.intent-graph/overlay.json` | **Yes** | Small, human-diffable, travels with branches and teammates. |
| **Human-Browsable Feature Catalog & Specs** (Shipped Features + Planned Feature Specs + Backlog) | `<repo>/docs/FEATURES.md`, `<repo>/docs/features/<slug>.md`, `<repo>/docs/BACKLOG.md` | **Yes** | Public-facing repo memory synced via `ast-graph sync-features` (shipped) and `speculative-dev` (planned/shipped specs). |
| **Code & Test Graph** (AST symbols, call edges, `TESTS_SYMBOL`, file mtimes) | `<repo>/.ast-graph/ast.db` | **No** (excluded) | Derived & rebuilt automatically from source code. |
| **Raw Session Transcripts** | `~/.gemini/antigravity/brain/` (or harness logs) | **No** | Append-only audit trail; distilled into `overlay.json` via `capture`. |

---

## 2. The 4-Part Micro-Convention

1. **One predictable path**: `<repo>/.intent-graph/overlay.json` validated against [intent-overlay.v1.schema.json](../schemas/intent-overlay.v1.schema.json).
2. **Two-tier product hierarchy (`features[]` → `rules[]`)**:
   - **User Features** (5–12 per product): Plain-English Jobs-to-be-Done from the user's perspective (*"Track & Catch Up"*, *"Keep Moniker & Rank"*), not filenames or backend subsystems.
   - **Rules & Decisions** (living *inside* each feature): Granular behaviors (*"Uncompleted past days and today stay neutral gray"*) and **Rejected/Superseded** decisions (`status: "superseded"`, `supersededBy: "..."`). Keeping granular rules inside a feature prevents micro-spec sprawl while stopping agents from re-introducing rejected UX or reverting bugfixes.
3. **First-class causal rationale (`how`)**:
   - Every rule and distilled session carries an optional short `how` phrase explaining *how* the user intent yielded the code (e.g., `"added 302 host redirect + VACUUM INTO /data"`).
   - Both CLI guardrails (`blast` / `symbol`) and interactive graph edges surface `how` directly instead of generic schema verbs (`implemented_by`).
4. **Live symbol anchors (never line numbers) + `updatedAt`**:
   - Anchor rules with `filePath#SymbolName` (preferred) or exact symbol names (`symbols[]`), repo-relative files/globs (`files[]`), and test files (`tests[]`).
   - Any AST indexer can resolve anchors live, flag renames/deletes as **orphaned**, detect **unprotected** rules with no covering tests, and compute **freshness drift** when code changes after `updatedAt`.

---

## 3. Passive Workflow (Zero Upfront Spec Tax)

1. Build normally in coding-agent sessions.
2. Run `/ast-graph:capture` (or `ast-graph capture --writes-only --workspace <repo>`) to harvest sessions that actually edited files in the repo and distill atomic behaviors (1 testable sentence per behavior; capability, not deliverable).
3. When you change your mind about how a feature works, stack `v2` over `v1` (`status: "superseded"`, `supersededBy`) instead of deleting history.
4. Let `ast-graph` pay it back automatically:
   - `blast` and `symbol` inject active behaviors and replaced decisions before an agent edits code.
   - `/ast-graph:drift` catches broken anchors, missing tests, and stale behaviors.
   - `/ast-graph:view` opens the live interactive **Cards / Atom + Freshness + Version Stack** graph directly from `.intent-graph/overlay.json` + `.ast-graph/ast.db`.
