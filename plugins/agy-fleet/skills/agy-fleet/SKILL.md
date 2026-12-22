---
name: agy-fleet
description: Delegate Antigravity (agy) tasks to remote macOS and Linux workers over Tailscale using the zero-dependency Go binary (`agy-fleet`), hybrid git origin/bundle repo sync, isolated worktrees, MCP tools, and reactive CLI background wakeups.
---

# AGY Fleet — Tailscale Worker Delegation

`agy-fleet` lets this `agy` instance discover online Tailscale worker machines, automatically clone/sync repositories into isolated worker worktrees (even when workers have no GitHub credentials or when delegating from unpushed local commits), execute headless `agy -p --output-format stream-json` jobs, and collect the resulting commits back as local `fleet/<job_id>` branches.

Binary path: `~/.gemini/config/plugins/agy-fleet/bin/agy-fleet`

## 1. Discover Workers First

Call the `fleet_workers` MCP tool (or run `agy-fleet workers`) before dispatching so you can route by capability, OS, GPU, cached repos, and available concurrency slots:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet workers
```

## 2. Dispatching Work (Async Reactive Wakeup Pattern)

For tasks taking longer than a few seconds—or when fanning out across multiple workers in parallel—use the CLI with `--wait` via `run_command` (set `WaitMsBeforeAsync: 5000` and `NotificationTimeoutSeconds: 600` or appropriate ceiling). Antigravity will background the command and wake you up automatically the moment the remote worker finishes:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet dispatch \
  --worker auto \
  --tags linux \
  --repo /abs/path/to/repo \
  --prompt "Implement X, run tests, and commit your changes cleanly." \
  --dangerously-skip-permissions \
  --wait \
  --collect
```

Alternatively, start asynchronously via MCP (`fleet_dispatch`) and then wait reactively via `run_command` using the returned `wait_command`.

### Automated Multi-Worker Fan-Out (`agy-fleet fanout` / `fleet_fanout`)

When a job splits into 2+ independent workstreams, use **`agy-fleet fanout`** instead of firing simultaneous `dispatch --worker auto` commands. `fanout` uses a centralized in-memory slot reservation pool (preventing thundering-herd races), routes by auto-probed OS/toolchain/GPU capabilities, queues overflow tasks with work-stealing as slots free up, fails over on transient dispatch errors, collects branches serially (`fleet/<batch>/<task>`), and runs a pairwise `git merge-tree` conflict matrix across all collected branches:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet fanout \
  --repo /abs/path/to/repo \
  --os linux \
  --dangerously-skip-permissions \
  --wait --collect --cleanup \
  --task "client-tests::Fix failing tests in internal/client and commit cleanly." \
  --task "worker-tests::Fix failing tests in internal/worker and commit cleanly."
```

Or pass a JSON task array/manifest via `--file tasks.json` (or `--file -` on stdin) with per-task `tags`, `os`, `gpu`, `min_memory_mb`, `repo_path`, `branch`, or `worker` pins. Pass `--fail-on-conflict` in scripts/CI to exit non-zero if the pairwise merge-tree check detects conflicts (re-using an explicit `--batch` name overwrites earlier `fleet/<batch>/*` branches; omit `--batch` for unique batch IDs). You can also call the `fleet_fanout` MCP tool (`wait: false` for immediate slot-balanced async launch, or `wait: true` for short batches).

### Hybrid Git Repo Sync (`--sync auto|origin|bundle`)

Workers do **not** need repositories pre-cloned:
- **`auto` (default):** If the worker reports `origin_git_auth: true` and your local `HEAD` is already on `origin`, the worker clones/fetches a bare mirror (`~/.agy-fleet/repos/<owner>/<repo>.git`) directly from `origin`. Otherwise (no GitHub creds on the worker, private/local-only repo, or unpushed local commits), the coordinator builds a tiny incremental `git bundle` and streams it over Tailscale to the worker.
- **`--include-dirty`:** Exports `git diff --binary HEAD` and applies it inside the worker's fresh isolated worktree.
- **Worktree isolation:** Every job runs in `~/.agy-fleet/worktrees/<job_id>` on branch `fleet/<job_id>`, so multiple concurrent jobs on one worker never collide.

### Writing High-Signal Worker Briefs

Every remote worker starts fresh in its worktree. Always include:
1. Exact goal and acceptance criteria.
2. Specific files/symbols or verification commands to run (`go test ./...`, `npm test`, etc.).
3. Instruction to leave the worktree clean with clear commits (the daemon also auto-commits dirty files by default unless `--no-auto-commit` is passed).

## 3. Multi-Turn Follow-Ups & Review Rework

Because each worker job persists its `conversation_id` and worktree, you can send follow-up turns in the same context without re-syncing:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet continue <job-id> \
  --prompt "Address the test failure in TestFoo and re-run go test ./..." \
  --wait --collect
```

Or use the `fleet_continue` MCP tool.

## 4. Collecting, Inspecting, and Cleaning Up

If you did not pass `--collect` on `dispatch`, pull the worker's delta bundle into your local repository with MCP `fleet_collect` or:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet collect <job-id> --repo /abs/path/to/repo
```

This creates/updates local branch `fleet/<job-id>` with zero GitHub credentials needed on the worker. Review `git log` / `git diff`, merge if satisfied, and remove the remote worktree:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet cleanup <job-id>
```

*(If a worker has `gh` auth and you want it to push directly to GitHub, run `agy-fleet push <job-id>`.)*

## 5. Bootstrapping a New Tailscale Worker

To cross-compile the zero-dependency Go binary and install it as a persistent `launchd` (macOS) or `systemd --user` (Linux) daemon on any Tailscale SSH host:

```bash
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet bootstrap <tailscale-ssh-host> \
  --tags linux,gpu \
  --max-jobs 2
```

Add `--serve` to bind `127.0.0.1` and expose HTTPS automatically via `tailscale serve --bg 7420`, and `--allow-setup-scripts` if you want jobs on that worker to run `.agents/environment.json` install hooks.

## 6. Declarative Environment Packs (`agy-fleet pack`)

Keep toolchains, bundle limits, env vars, and pre-seeded repo mirrors identical across devices (like a lightweight container image without Docker or `sudo`):

```bash
# List built-in packs (web-node, dev-standard, systems) and custom packs in ~/.agy-fleet/packs/
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet pack list

# Create an editable custom pack based on dev-standard
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet pack init my-fleet --from dev-standard --max-bundle-mb 4096

# Apply a pack across every online worker (syncs binary, installs pinned user-space tools into ~/.agy-fleet/pack-bin, restarts daemon, optionally pre-seeds large repos)
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet pack apply dev-standard --all --seed-repo ~/Github/turflight

# Verify digest consistency / detect drift across workers
~/.gemini/config/plugins/agy-fleet/bin/agy-fleet pack status dev-standard
```

Workers advertise `pack.name`, `pack.digest`, `max_bundle_mb`, and pack-installed `toolchains` in `/health`; target specific packs with `--pack dev-standard` (or `--tags pack:dev-standard`) on `dispatch` and `fanout`.

## 7. Remote Control Escape Hatch

Because workers invoke `agy -p` against the worker's shared CLI server, each job's `conversation_id` stays recorded on that host—if a long job needs manual inspection, open `https://antigravity.google.com` and select the worker in Remote Control.
