---
name: view
description: Generate and open the interactive Intent & Feature Overlay graph (Cards DAG + Atom view, freshness gradient, stacked version history, and causal links to live AST code) for the current project. Trigger when the user runs /ast-graph:view or asks to view the intent/feature/code graph for the current repo.
---

# View Project Intent & Feature Graph (`/ast-graph:view`)

Opens the live interactive **What You Asked → User Features → How It Works → Code** graph for the active repository.

## Steps

1. **Resolve the active repository or worktree root** (`<root>`). Use the current linked worktree path if inside `.worktrees/<slug>`; never target `/`, `~`, or `/tmp`.

2. **Check whether `<root>/.intent-graph/overlay.json` exists**:
   - **If it exists**:
     Run:
     ```bash
     node ~/.gemini/config/plugins/ast-graph/dist/cli.js ui --open --workspace "<root>"
     ```
     This regenerates `<root>/.ast-graph/intent-overlay.html` directly from live `.intent-graph/overlay.json` + `.ast-graph/ast.db` and opens it in the browser. Also give the user a clickable `file://` link to `<root>/.ast-graph/intent-overlay.html` plus a 2-line summary of the stats (sessions, features, active/replaced behaviors, code nodes).
   - **If it does NOT exist yet** (first time running `/ast-graph:view` in this repo):
     Run passive session capture first (no upfront spec writing required):
     ```bash
     node ~/.gemini/config/plugins/ast-graph/dist/cli.js capture --writes-only --limit 15 --workspace "<root>"
     ```
     Present the discovered sessions (plain-English summaries, dates, touched files) and ask the user if they want you to bootstrap `<root>/.intent-graph/overlay.json` from those sessions right now, then run `ui --open`.

3. **Feature & Behavior Hygiene (when bootstrapping or updating `overlay.json`)**:
   - **Capability, not deliverable**: Name User Features as plain-English things a user can do (*"Switch Programming Language"*, *"Track & Catch Up"*), never content counts or file dumps (*"100-Rep Bank"*).
   - **One testable behavior per rule**: Never smush 3–4 unrelated concerns into a comma list. Each rule in `rules[]` should map to one testable behavior (and link to exact `filePath#Symbol` anchors + covering test files).
   - **Stack changes instead of deleting history**: When a new session changes how a feature works, mark the older rule `status: "superseded"` with `supersededBy` so the graph stacks `v2` over `v1` and prevents future regressions.
