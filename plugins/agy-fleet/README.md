# AGY Fleet (`agy-fleet`)

A zero-dependency Go binary and Antigravity plugin for delegating `agy` coding, testing, and build tasks to macOS and Linux worker nodes across your Tailscale tailnet.

## Features

- **Single Zero-Dependency Go Binary (`CGO_ENABLED=0`):** Pure Go standard library. Cross-compiles cleanly to `darwin/arm64`, `darwin/amd64`, `linux/amd64`, and `linux/arm64`.
- **Automatic Repo Cloning & Hybrid Git Sync:**
  - **Origin Fast Path:** Workers with `gh`/SSH auth clone/fetch a persistent bare mirror at `~/.agy-fleet/repos/<owner>/<repo>.git`.
  - **Zero-Creds / Unpushed-Commits Fallback:** Coordinator queries worker refs and uploads an incremental `git bundle` directly over Tailscale—no GitHub credentials required on workers, and works with private repos, local-only repos, and unpushed local commits (`--include-dirty` exports tracked uncommitted diffs via `git diff --binary HEAD` into a separate snapshot commit; stage new untracked files first if you want them included).
  - **Delta Bundle Collection:** `agy-fleet collect <job-id>` downloads only the worker's new commits (`baseSha..HEAD`) and imports them as a real local branch `fleet/<job-id>`.
- **Per-Job Worktree Isolation:** Concurrent jobs on the same worker run in separate worktrees (`~/.agy-fleet/worktrees/<job-id>` on branch `fleet/<job-id>`).
- **Dual Control Plane (MCP + Reactive CLI):**
  - **MCP Server (`agy-fleet mcp`):** Fast discovery, job listing, status, async dispatch, slot-balanced `fleet_fanout`, continue, collect, cancel, and cleanup.
  - **CLI (`agy-fleet dispatch ... --wait` & `agy-fleet fanout ... --wait --collect`):** Streams SSE progress, coordinates work-stealing multi-worker fan-out with capability routing + pairwise `git merge-tree` conflict checks, and integrates with Antigravity's background task reactive wakeups without polling.
- **Tailscale-First Security:**
  - Refuses to start unauthenticated and refuses wildcard `0.0.0.0` binds unless explicitly overridden.
  - Supports per-worker or shared bearer tokens (`~/.agy-fleet/config.json` / `worker.json`, mode `0600`) and `tailscale serve` loopback `Tailscale-User-Login` verification.
  - Discovery defaults to **explicitly trusted workers** (registered via `bootstrap`/`config add-worker` with isolated per-worker tokens, or matched by an ACL-controlled `tailscale_tag` in `~/.agy-fleet/config.json`). In `tailscale_tag` mode, any node carrying that tag is trusted with the global fleet token, repo bundles, and prompts—restrict `tagOwners` in your Tailscale ACLs, or prefer `bootstrap` static entries for per-worker token isolation. Opt-in `discover_all_peers: true` only lists other tailnet peers as untrusted and never sends them bearer tokens or routes `--worker auto` to them.
  - Rejects setup scripts unless explicitly enabled (`--allow-setup-scripts`).

## Quick Start

### 1. Build locally & install plugin

```bash
cd plugins/agy-fleet
./scripts/build.sh
ln -sfn "$(pwd)" ~/.gemini/config/plugins/agy-fleet
```

### 2. Initialize coordinator fleet token

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet config init
```

### 3. Bootstrap a Tailscale worker (macOS or Linux)

Ensure `agy` is installed and signed in on the worker (`agy login`), then run from your coordinator machine:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet bootstrap my-linux-box \
  --tags linux,docker \
  --max-jobs 2
```

Add `--serve` to bind `127.0.0.1` and expose TLS via `tailscale serve --bg 7420`.

### 4. Verify workers & dispatch a job

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet workers

~/.gemini/config/plugins/agy-fleet/bin/agy-fleet dispatch \
  --worker auto \
  --repo /path/to/repo \
  --prompt "Run the full test suite, fix any failures, and commit your fixes." \
  --dangerously-skip-permissions \
  --wait \
  --collect

# Or fan out multiple independent tasks with work-stealing & merge-tree conflict checks:
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet fanout \
  --repo /path/to/repo --os linux --dangerously-skip-permissions --wait --collect --cleanup --fail-on-conflict \
  --task "lint::Fix lint warnings in pkg/a and commit." \
  --task "tests::Add regression tests in pkg/b and commit."
```

## Architecture

- `cmd/agy-fleet/main.go` — Unified CLI entrypoint (`worker`, `mcp`, `workers`, `dispatch`, `fanout`, `pack`, `continue`, `wait`, `status`, `jobs`, `logs`, `cancel`, `collect`, `cleanup`, `push`, `bootstrap`, `config`).
- `internal/pack/` — Declarative container-image-like environment packs (`list|show|init|status|apply`, SHA-256 digest drift tracking, zero-`sudo` user-space toolchains in `~/.agy-fleet/pack-bin`, and SSH repo mirror pre-seeding).
- `internal/worker/` — HTTP + SSE daemon, auth middleware, per-repo locks, concurrency semaphore, detached process-group `agy -p --output-format stream-json` runner, worktree TTL GC, and `launchd`/`systemd` service installer.
- `internal/gitops/` — Bare repo mirror sync, incremental delta git bundles, worktree lifecycle, auto-commit finalization, local branch collection, and `git merge-tree` conflict checking.
- `internal/tailscale/` — `tailscale status --json` peer discovery and Tailscale IP/MagicDNS URL resolution.
- `internal/client/` — Coordinator HTTP/SSE client, capability-aware selector, and work-stealing `Fanout` scheduler.
- `internal/mcp/` — Pure stdlib JSON-RPC 2.0 stdio MCP server.

## Running Tests

```bash
go test -race -v ./...
```
