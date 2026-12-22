<div align="center">
  <img src="https://davenporter.com/static/images/essays/ast-graph-stop-reading-every-file/hero-ast-graph-1456x816.png" alt="An engineer buried in printed code pages beside an engineer using a glowing graph to open one exact drawer." width="100%" />

  <h1><code>ast-graph</code></h1>

  <p>
    <strong>A local code graph so your coding agent reads less code.</strong><br />
    The agent asks the graph where to look, gets exact line ranges, callers, and the tests to run, then reads only those lines.
  </p>

  <p>
    <a href="https://davenporter.com/writings/ast-graph-stop-reading-every-file"><strong>Read the write-up: Your coding agent is reading too much code →</strong></a>
    &nbsp;·&nbsp;
    <a href="https://davenporter.com/builds/ast-graph">Builds page</a>
    &nbsp;·&nbsp;
    <a href="#installation">Install</a>
    &nbsp;·&nbsp;
    <a href="#core-mcp-tools">MCP Tools</a>
    &nbsp;·&nbsp;
    <a href="https://davenporter.com">Powered by Davenporter ↗</a>
  </p>
</div>

---

Coding agents waste time and money scanning thousands of lines of code just to find where a symbol lives, what mutates a field, or what breaks when you change a shared schema.

`ast-graph` indexes your repo into a local graph (`.ast-graph/ast.db`) so agents jump straight to exact line spans, upstream callers, and covering tests instead of paging through whole files.

I built it while working on [FreightFloor](https://github.com/davenportjw/freightfloor) (161 TypeScript files). One shared Zod schema change. `grep -rn` returned 32.6 MB. `ast_blast_radius` returned 3.7 KB. That covered 72 impacted symbols and the 6 test files to run. The full story and more examples are in the original post on [The Davenporter](https://davenporter.com/writings/ast-graph-stop-reading-every-file).

## Why It Matters

Every codebase and task is different, but in practice we see:

- ~70%–90% fewer context tokens: less budget spent on code search and file reading compared to raw `grep` and chunked file reads.
- 5x–15x fewer lines read per task: agents read surgical `startLine–endLine` ranges instead of 800-line file chunks.
- ~3.8 KB max tool responses: query outputs are summary-first and capped so tool results never blow up your context window.
- Faster verification loops: maps edits directly to the specific tests that cover those symbols (`vitest`, `pytest`, `go test`) instead of running the full suite on every turn.

## Language Support & Depth

Not every file type gets the same level of analysis. Here is what is supported and to what extent:

| Tier | Languages / Files | What Works | Limitations |
| :--- | :--- | :--- | :--- |
| Full AST + Call & Test Graph | TypeScript, JavaScript (`.ts`, `.tsx`, `.js`, `.mjs`), Python (`.py`), Go & Templ (`.go`, `.templ`), Rust (`.rs`) | Definitions, exact line spans, callers/callees, property reads vs. writes (`ast_refs`), upstream blast radius, and test mapping (`vitest`, `pytest`, `go test`, `cargo test`). | Python indexing requires `python3` on `PATH`. Go and Rust use fast source-level parsers rather than cross-crate compiler type resolution. |
| Polyglot Structural & Cross-Layer | Java (`.java`), Kotlin (`.kt`, `.kts`), C# (`.cs`), Ruby (`.rb`), Elixir (`.ex`, `.exs`), PHP (`.php`), C/C++ (`.c`, `.cc`, `.cpp`, `.h`, `.hpp`), Swift (`.swift`), Zig (`.zig`), WebAssembly/WIT (`.wat`, `.wit`), Godot GDScript & Shaders (`.gd`, `.gdshader`, `.gdshaderinc`) | Multi-line `startLine–endLine` spans for classes (`class_name` / inner `class`), structs, traits, interfaces, modules, enums, signals, uniforms/varyings/`#define`s, methods, functions, intra-file calls, and tests; links Spring Boot, ASP.NET, Rails, Phoenix, Laravel, and Symfony routes, ORM tables, and env vars. | Lexical/block-scoped analysis without full cross-file compiler symbol resolution. |
| API Contracts, SQL & Infra Lineage | Protobuf (`.proto`), GraphQL (`.graphql`, `.gql`), SQL (`.sql`, `.sqlx`), Terraform/HCL (`.tf`, `.hcl`, `.tfvars`), Dockerfile (`Dockerfile`, `Containerfile`) | Links frontend calls, RPC services, GraphQL operations, backend routes, schemas, SQL tables/views/FKs, Docker stages, Terraform resources, and environment variables (`CONFIGURES_ENV`) via `ast_lineage`. | Matches standard framework decorators and static route/table strings. Custom router wrappers or dynamically built URLs won't auto-link. |
| Composite Web & Styles | HTML, Jinja2, Vue, Svelte, Astro, CSS | Parses embedded `<script>` blocks via the TS compiler, maps DOM landmarks, and outlines CSS rules/sections. | Template control flow is mapped as structural landmarks, not a full dataflow graph. |
| Outline Only (On-Demand) | Markdown, YAML, JSON, TOML | `ast_outline` returns heading and top-level key line ranges so agents can read specific sections of large config/doc files. | Not stored in the symbol graph (`ast_search` and `ast_refs` do not query inside these files). |

### Other Practical Limits

- Static analysis only: runtime reflection, dynamic imports, and metaprogramming won't show up in the call graph.
- Symbols, not string literals: use `ast-graph` for code structure and identifiers. For UI copy, log messages, or raw text searches, standard `grep -rn` is still the right tool.
- Zero repo pollution: stores the index in `<repo>/.ast-graph/` and adds it to `.git/info/exclude` automatically so `git status` stays clean.

### One Index per Repository

- Each repository (and each git worktree) gets its own `<repo>/.ast-graph/ast.db`. One MCP server process serves any number of repos and opens their indexes lazily; pass `workspace` to target one explicitly.
- Nested checkouts and packaged/generated artifacts are never indexed into their parent: any subdirectory containing its own `.git` (worktrees under `.worktrees/`, submodules, vendored clones) is skipped, along with `node_modules`, `.git`, `.godot`, `.ast-graph`, `dist-release`, `artifacts`, `.cross-reviews`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `storybook-static`, `coverage`, and packaged macOS/iOS bundles (`*.app`, `*.xcarchive`, `*.framework`), plus minified/bundled assets (`*.min.{js,mjs,cjs,css}`, `*.bundle.*`, `*.chunk.*`, `static/assets/*.{js,mjs,cjs,css}`, `public/assets/*.{js,mjs,cjs,css}`, and minified JS/CSS ≥ 4 KB).
- Moved or renamed checkouts are rebound automatically: if `<repo>/.ast-graph/ast.db` was stamped for a different path, the derived graph is dropped and rebuilt instead of failing with `TAMPER_GUARD`. A database outside the repo's own `.ast-graph/` that belongs to another repository is still refused.
- Single writer per repo & swarm-safe SQLite concurrency: harnesses spawn one MCP process per session, plus hooks and CLI runs. `.ast-graph/sync.lock` records the owner's PID and a heartbeat; other processes skip syncing and answer from the last committed index (prefixed with `[index busy]`) rather than queueing or re-indexing concurrently. Every `DatabaseSync` handle configures a 15 s `busy_timeout` (`SQLITE_BUSY_TIMEOUT_MS = 15000`), avoids redundant write DDL/telemetry locks on read-only WAL opens, aligns `nodes_fts` via O(1) `rowid` deletes/upserts, and wraps CLI queries in bounded jittered `SQLITE_BUSY` retries (`withSqliteBusyRetry`). Locks whose owner has exited are taken over immediately; a live owner that has not heartbeated for 10 minutes is treated as hung. If no index exists yet while another process builds it, queries return `INDEX_BUILDING`.
- Disk footprint: the WAL is checkpointed and truncated after every sync (and capped at 64 MB), `sync_runs` / `query_telemetry` are capped, and SQLite free pages are automatically compacted (`VACUUM` + FTS5 `optimize`) once freelist churn exceeds 16 MB / 25%. `export.cypher` / `snapshot.jsonl` (tens of MB on large repos) are only written on request: the `export` CLI command, `sync --export`, `ast_sync` with `export: true`, or daemon `POST /sync {"export":true}`.
- Git repo, branch, and worktree lifecycle: `last_git_head` tracking catches branch switches, merges, rebases, and pulls even on single-file `ast_outline` calls; newly created `.worktrees/<slug>` seed their `ast.db` directly from the parent repo's index (~10 ms) instead of cold-parsing from scratch; `PreToolUse`/`PostToolUse` hooks clean `<worktree>/.ast-graph` before `git worktree remove` (preserving Git's dirty-file guard without `--force`), evict deleted MCP handles, and auto-prune `ast-graph-workspaces.json`.
- Hooks never stall the harness: the SessionStart/PostToolUse hook entrypoint runs a pure-Node freshness check (without importing `typescript` or `indexer.js`) and, when a repo is cold or dirty, spawns a detached `cli.js sync --background --no-export` with `--max-old-space-size=1024` (configurable via `AST_GRAPH_MAX_OLD_SPACE_MB`, clamped to 256–8192 MB) and returns immediately. Detached background syncs are serialized one at a time across repos/worktrees via `~/.gemini/config/ast-graph-global-sync.lock` (override with `AST_GRAPH_GLOBAL_SYNC_LOCK_PATH`; foreground `cli.js sync` is unaffected). Lock contention and `INDEX_BUILDING` are no-ops for hooks. Set `AST_GRAPH_DISABLE_HOOKS=1` to bypass hooks completely (draining stdin without buffering to avoid `EPIPE` on large payloads; used by headless verifier runners).
- The optional daemon (`dist/daemon.js`) watches the whole repo root recursively, ignoring build output, `node_modules`, `.git`, `.ast-graph`, `.worktrees`, nested repos, and files no adapter indexes.

### Repo-Specific Query Aliases (`ast-graph.config.json`)

The plugin ships no built-in, repo-specific aliases. To map stale names your team still uses onto current symbols, commit an `ast-graph.config.json` at the repo root:

```json
{
  "aliases": {
    "sanitizeDirective": ["sanitiseOutputText", "normaliseInput"],
    "SimEngine.step": ["tick", "stepHuman"]
  }
}
```

Aliased matches are only consulted when a query has no exact match, and results are labelled as alias suggestions rather than presented as the requested symbol.

## Intent & Feature Overlay (`.intent-graph/overlay.json`)

The code graph tells an agent *what* calls *what* and *which tests* to run. It cannot tell an agent **why** a quirky rule exists or **what UX choice you already tried and rejected** three sessions ago. Without that memory, a well-meaning refactor quietly breaks hard-won fixes or re-introduces designs you explicitly threw out.

The **Intent Overlay** solves this without asking anyone to write specs upfront:

- **One small committed file**: Save product memory in `<repo>/.intent-graph/overlay.json` (git-tracked so it travels with branches and teammates), while `.ast-graph/ast.db` stays git-ignored and rebuilt from code.
- **User Features, not file lists**: Group memory around 5–12 plain-English things a user actually does (for example, *Keep Moniker & Rank* or *Track & Catch Up*).
- **Rules & rejected ideas live inside each feature**: Granular behavior like *"uncompleted calendar days and today stay gray"* is stored as a **Rule** inside *Track & Catch Up*—not inflated into its own standalone spec—alongside any **Superseded / Rejected** decision it replaced.
- **Anchored to live code symbols, not line numbers**: Rules attach to symbol names (`src/server.ts#buildUidCookie`) or files. Because `ast-graph` resolves them live against `ast.db`, line shifts never rot your overlay and deleted symbols get flagged automatically.
- **Zero upfront spec writing**: Build normally in Antigravity sessions, then run `capture` to pull recent sessions that actually edited files in this repo (ignoring global hook noise from other repos) and distill new rules or pivots into `.intent-graph/overlay.json`.

### How It Pays Off Day-to-Day

- **Guardrails right inside `blast` and `symbol`**: Whenever `.intent-graph/overlay.json` exists, `blast` and `symbol` automatically append the affected **User Features**, **Active Rules**, and **Rejected/Superseded Decisions** in the summary block—before the agent edits a single line. (Repos without an overlay see zero overhead and zero output change.)
- **Catch drift automatically (`drift`)**: Checks every active rule against live `ast.db` to flag **orphaned anchors** (symbol or file was renamed/deleted), **unprotected rules** (no covering tests), and **freshness drift** (code changed significantly after the rule was last updated).
- **Instant repo orientation (`features`)**: Shows every User Feature ordered by freshness, its active rules, rejected decisions, resolved symbol count, and covering tests.

### Slash Commands (Antigravity & Claude Code)

Only the 3 human-facing overlay workflows are exposed as slash commands (low-level code lookups like `blast`, `symbol`, and `outline` stay automatic behind the scenes):

- `/ast-graph:view` — Generate and open the interactive **What You Asked → User Features → How It Works → Code** graph (Cards DAG + Atom view, freshness gradient, stacked version history) for the active repo.
- `/ast-graph:capture` — Harvest recent file-editing sessions and distill atomic behaviors or `v2` changes into `.intent-graph/overlay.json`.
- `/ast-graph:drift` — Audit `.intent-graph/overlay.json` against live `ast.db` for broken anchors, untested behaviors, and stale cards before a PR or release.

### CLI Equivalents

```bash
# List User Features sorted by freshness, with active rules and test locks
node ~/.gemini/config/plugins/ast-graph/dist/cli.js features --workspace /path/to/repo

# Check for orphaned symbol links, untested rules, or code modified after its rule
node ~/.gemini/config/plugins/ast-graph/dist/cli.js drift --workspace /path/to/repo

# Passively harvest Antigravity sessions that actually touched this repo (--writes-only skips read-only sessions)
node ~/.gemini/config/plugins/ast-graph/dist/cli.js capture --writes-only --workspace /path/to/repo

# Generate (and optionally open) the interactive Cards / Atom + Freshness graph HTML
node ~/.gemini/config/plugins/ast-graph/dist/cli.js ui --open --workspace /path/to/repo

# Blast radius now includes matching User Features, Active Rules & Superseded Decisions
node ~/.gemini/config/plugins/ast-graph/dist/cli.js blast <SymbolName> --workspace /path/to/repo
```

Minimal `.intent-graph/overlay.json` example (full micro-standard in [docs/INTENT_OVERLAY_STANDARD.md](docs/INTENT_OVERLAY_STANDARD.md) and JSON Schema in [schemas/intent-overlay.v1.schema.json](schemas/intent-overlay.v1.schema.json)):

```json
{
  "schemaVersion": "1.0",
  "product": "Daily Drill",
  "features": [
    {
      "id": "uf-history-calendar",
      "name": "Track & Catch Up",
      "summary": "Review 4 weeks of reps and click any past day to catch up.",
      "updatedAt": "2026-12-02",
      "rules": [
        {
          "id": "rule-gray-until-completed",
          "title": "Uncompleted past days and today stay neutral gray",
          "how": "made uncompleted past days & today render neutral gray until done",
          "detail": "Show performance colors only after a rep is completed.",
          "status": "active",
          "updatedAt": "2026-12-02",
          "supersedes": "rule-colored-unattempted-cells",
          "symbols": ["src/history.ts#buildPersonalHistoryResponse"],
          "files": ["ui/workbench.html"],
          "tests": ["test/history-calendar.test.ts"]
        }
      ]
    }
  ]
}
```

## Installation

### Claude Code

```bash
claude plugin marketplace add davenportjw/agent-skills
claude plugin install ast-graph@davenportjw-agent-skills
```

The MCP server and hooks install the one runtime dependency (`typescript`) into the plugin cache on first start. If you installed the old `ast-graph-traceability` plugin, run `claude plugin uninstall ast-graph-traceability@davenportjw-agent-skills` first.

### Google Antigravity

`dist/` is committed, so you only need the runtime dependency, then link the folder (the MCP config expects this exact path):

```bash
git clone https://github.com/davenportjw/agent-skills
cd agent-skills/plugins/ast-graph
npm install --omit=dev
ln -sfn "$(pwd)" ~/.gemini/config/plugins/ast-graph
```

Restart Antigravity after linking. If you have the old `~/.gemini/config/plugins/ast-graph-traceability` folder, remove it so the two don't both load.

### Subagents and swarm workers (required step)

Subagents and swarm workers don't load plugin rules or hooks; they only inherit your global agent file (`~/.gemini/GEMINI.md`, `~/.claude/CLAUDE.md`, or `~/.codex/AGENTS.md`). Add the "Code Navigation (ast-graph)" section from [CHANGELOG.md](CHANGELOG.md) to that file so workers use the CLI instead of grep.

### Building from source

```bash
npm install
npm run build
npm test
```

### Optional CLI usage

```bash
# Index a repository
node ~/.gemini/config/plugins/ast-graph/dist/cli.js sync --workspace /path/to/repo

# Look up a symbol, its blast radius, or covering tests
node ~/.gemini/config/plugins/ast-graph/dist/cli.js symbol <SymbolName> --workspace /path/to/repo
node ~/.gemini/config/plugins/ast-graph/dist/cli.js blast-radius <SymbolOrFile> --workspace /path/to/repo
node ~/.gemini/config/plugins/ast-graph/dist/cli.js tests-for <SymbolOrFile> --workspace /path/to/repo
```

## Core MCP Tools

- `ast_symbol` / `ast_search`: Find definitions, signatures, callers, and callees.
- `ast_outline`: Get exact line spans for every symbol in a file before reading it.
- `ast_refs`: See where a property or field is read vs. mutated.
- `ast_blast_radius`: Check what breaks upstream before refactoring.
- `ast_tests_for`: Get the exact test command for the code you just touched.
- `ast_lineage`: Trace a schema, SQL table, or route across frontend, backend, and Terraform.

## Read More

- Original post: [Your coding agent is reading too much code](https://davenporter.com/writings/ast-graph-stop-reading-every-file)
- More builds and essays: [davenporter.com](https://davenporter.com)
