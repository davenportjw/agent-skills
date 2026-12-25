# Agent Skills & Plugins

Reusable plugins and skills for Google Antigravity, Claude Code, and OpenAI Codex.

- **Features & Capabilities:** See [`docs/FEATURES.md`](docs/FEATURES.md) for shipped capabilities and planned initiatives (detailed per-feature specs live in [`docs/features/`](docs/features/)).
- **Open Backlog & Roadmap:** See [`docs/BACKLOG.md`](docs/BACKLOG.md) for upcoming features, bugs, and polish items.

The flagship plugin in this repo is [`ast-graph`](plugins/ast-graph): a local code graph that stops coding agents from burning tokens scanning whole files and repositories by hand.

## Why Use `ast-graph`

Left on their own, coding agents run broad `grep` searches and read thousands of lines of code in chunks just to find a definition, check who calls it, or figure out which tests to run. That makes sessions slow and expensive.

`ast-graph` builds a fast local index (`.ast-graph/ast.db`) for each repository so the agent gets exact line numbers, callers, upstream blast radius, and covering tests in milliseconds.

Every codebase and prompt is different, but typical results look like:

- ~70%–90% reduction in discovery tokens vs. raw `grep` and full-file chunk reading.
- 5x–15x fewer lines read per task: the agent reads only the exact `startLine–endLine` span it needs.
- Compact ~3.8 KB tool responses: summary-first outputs keep your context window clean over long sessions.
- Targeted test runs: runs only the tests linked to the changed code (`vitest`, `pytest`, `go test`) instead of the entire test suite.

On [FreightFloor](https://github.com/davenportjw/freightfloor) (161 TypeScript files), changing one shared Zod schema: `grep -rn` returned 32.6 MB, `ast_blast_radius` returned 3.7 KB with 72 impacted symbols and the 6 test files to run. Write-up with more examples: [Your coding agent is reading too much code](https://davenporter.com/writings/ast-graph-stop-reading-every-file).

## Language Support & Limitations

- Full AST, call graph, property reads/writes, & test mapping: TypeScript/JavaScript (`.ts`, `.tsx`, `.js`, `.mjs`), Python (`.py`, requires `python3`), Go/Templ (`.go`, `.templ`), and Rust (`.rs`).
- Polyglot structural & cross-layer indexing: Java (`.java`), Kotlin (`.kt`, `.kts`), C# (`.cs`), Ruby (`.rb`), Elixir (`.ex`, `.exs`), PHP (`.php`), C/C++ (`.c`, `.cc`, `.cpp`, `.h`, `.hpp`), Swift (`.swift`), Zig (`.zig`), and WebAssembly/WIT (`.wat`, `.wit`).
- API contracts, SQL DDL, & infrastructure lineage: Protobuf (`.proto`), GraphQL (`.graphql`, `.gql`), SQL DDL (`.sql`, `.sqlx` — tables, columns, FKs, views, indexes), Terraform/HCL (`.tf`, `.hcl`, `.tfvars`), and Dockerfile (`Dockerfile`, `Containerfile`). Connects HTTP/RPC routes, schemas, SQL tables, container stages, and environment variables (`scip-env global env 1.0.0 <NAME>#`) across languages.
- Web & stylesheet structure: HTML, Jinja2, Vue, Svelte, Astro (delegates `<script>` blocks to the TS parser), and CSS.
- Section outlines only (`ast_outline`): Markdown, YAML, JSON, and TOML.

See [`plugins/ast-graph/README.md`](plugins/ast-graph/README.md) for the full support matrix and CLI usage.

## Quick Install

### `ast-graph` Plugin (Recommended)

For Claude Code:

```bash
claude plugin marketplace add davenportjw/agent-skills
claude plugin install ast-graph@davenportjw-agent-skills
```

For Google Antigravity (`dist/` is committed, so only the runtime dependency is needed):

```bash
git clone https://github.com/davenportjw/agent-skills.git
cd agent-skills/plugins/ast-graph
npm install --omit=dev
ln -sfn "$(pwd)" ~/.gemini/config/plugins/ast-graph
```

Restart your agent after installing. If you used the old `ast-graph-traceability` plugin, remove it first (`claude plugin uninstall ast-graph-traceability@davenportjw-agent-skills`, or delete `~/.gemini/config/plugins/ast-graph-traceability`).

### Standalone Skills

To install individual skills into your agent's global skills folder:

```bash
cp -R .skills/<skill_name> ~/.gemini/config/skills/<skill_name>
```

## Catalog

### Plugins

| Plugin | What it does | Use it when |
| :--- | :--- | :--- |
| [`ast-graph`](plugins/ast-graph) | Local code & cross-layer dependency graph (`outline`, `symbol`, `refs`, `blast`, `tests`, `lineage`) plus **Intent & Feature Overlay** (`.intent-graph/overlay.json`, `/ast-graph:view`, `/ast-graph:capture`, `/ast-graph:drift`, `blast`/`symbol` product guardrails). | You want agents to jump straight to exact line spans, blast radius, targeted tests, and product intent/rejected-decision guardrails without grepping or chunk-reading large files. |
| [`feature-flags`](plugins/feature-flags) | Reference plugin for runtime flags via `hooks.json` (`SessionStart`, `PreInvocation`, `PreToolUse`) backed by workspace/global JSON state. Ships **disabled**. | You're learning how to build hook-driven policy gates (read-only mode, release channels, tool argument rewriting) or need a template for your own. |
| [`thinking-arcade`](plugins/thinking-arcade) | "Model Invaders" sidecar game (`hooks.json` + `sidecar.json` on `127.0.0.1:4777`). Docked in the right pane, it plays while any agent conversation is working, pauses when one needs you, and lists those conversations with links back. | You run several long agent sessions at once and want a single place that tells you which one is waiting on you (Antigravity, Claude Code, Codex CLI). |
| [`adaptive-learning`](plugins/adaptive-learning) | Interactive mastery-based learning journeys that embed `<agent-embed>` micro-simulators, `diff` blocks, and Mermaid diagrams directly inside `ask_question`, validate answers via callback (`scripts/journey-engine.mjs`), and pivot modalities when you miss a concept. | You want to learn or practice architecture topics (`agentic-ui-architectures`, `token-economics-and-ast-graph`, `cloud-run-l4-and-vertex-inference`) with interactive visualizers and closed-loop remediation. |
| [`agent-guardrails`](plugins/agent-guardrails) | Lightweight Antigravity lifecycle hooks (`PreToolUse`, `PostToolUse`, `PreInvocation`) and lean custom agents (`builder`, `scout`, `critic`, `lead`) that block missing `rg`, `sed -n` on code, and structural regex `grep`, auto-quarantine noisy non-`rtk` commands, prevent `read_file` micro-slicing loops, govern swarm/subagent tiering (keeping `critic` frontier-only), and inject non-blocking 380K/420K context boundary advisories & swarm-polling alerts. | You want runtime hook enforcement where prose-only `GEMINI.md` rules drift, with machine-local overrides in `~/.gemini/config/agent-guardrails.local.json`. |
| [`weekly-agent-telemetry`](plugins/weekly-agent-telemetry) | Local Antigravity session telemetry, 7-dimension A–F weekly grading report (this week vs prior week), and strict before/after `FIX_LINEAGE_EVALUATION` attribution against a local `spec_changes.jsonl` ledger. | You want a scheduled weekly audit of token spend, AST adoption, context hygiene, swarm worker discipline, and whether recent spec/hook changes actually helped or regressed. |
| [`speculative-dev`](plugins/speculative-dev) | Speculative branch prediction & isolated worktree inbox powered by the Gemini Decisions API (`gemini-decision-2`). Defaults to propose-only with an `auto-budget` toggle, Beta-Binomial calibration throttling, Silent Flush verification gate, `/speculate` skill, and Right Auxiliary Pane sidecar (`127.0.0.1:4778`). | You want coding agents to rank grounded follow-ups from recent sessions and repo TODOs with zero-output-token scoring and safely pre-build high-confidence branches in isolated git worktrees. |

### Skills

| Skill | Purpose |
| :--- | :--- |
| [`adversarial-subagent-challenger`](.skills/adversarial-subagent-challenger) | Pre-Opus Brutal Critic (`critic` / `blind --same-family`) + Product-First Adversarial Context-Zero cross-family verifier (`Gemini` ↔ `Claude Opus`) via `scripts/cross-review.mjs` with live Pass 1 product execution, durable `.cross-reviews/` artifacts, and multi-round lineage. |
| [`subagent-delegated-execution`](.skills/subagent-delegated-execution) | Model-aware subagent delegation (frontier direct execution vs. `flash` high-entropy quarantine vs. `inherit` parallel fan-out) paired with cross-family verification. |
| [`apple_container`](.skills/apple_container) | Replaces Docker with Apple's native container CLI on macOS. |
| [`gcp_auth`](.skills/gcp_auth) | Google Cloud authentication patterns for Identity Platform, Firebase, and Cloud Run IAM. |
| [`llm_tutor`](.skills/llm_tutor) | Interactive curriculum-driven technical tutor skill. |
| [`session-journal`](.skills/session-journal) | Tracks and summarizes active coding sessions locally in `.local/sessions/`. |
| [`update_documentation`](.skills/update_documentation) | Keeps project docs and tests in sync after code changes. |

### Cross-Device Sync

See [`docs/DEVICE_CLEANUP.md`](docs/DEVICE_CLEANUP.md) for cross-machine sync instructions covering global `GEMINI.md` / `CLAUDE.md` / `AGENTS.md` rules, global skills, and plugin updates.

## License

Apache-2.0
