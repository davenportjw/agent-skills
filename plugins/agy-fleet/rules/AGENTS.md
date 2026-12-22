# AGY Fleet (`agy-fleet`) Rules

- When the user asks to delegate work to remote Tailscale `agy` workers, discover workers, fan out a batch of tasks, inspect remote fleet jobs, bootstrap a Tailscale worker, or collect branches produced by remote workers, read and follow the `agy-fleet` skill (`skills/agy-fleet/SKILL.md`).
- Use the `agy-fleet` MCP tools (`fleet_workers`, `fleet_jobs`, `fleet_status`, `fleet_dispatch`, `fleet_fanout`, `fleet_continue`, `fleet_collect`, `fleet_cancel`, `fleet_cleanup`) for fast discovery, status inspection, async dispatch, and branch collection.
- For long-running remote jobs or multi-task fan-out across workers, run `~/.gemini/config/plugins/agy-fleet/bin/agy-fleet fanout ... --wait --collect` (or `agy-fleet dispatch ... --wait` / `agy-fleet wait <job_id>`) via `run_command` so Antigravity's background-task reactive wakeup resumes automatically on completion without polling loops or MCP timeouts.
- When a task splits into 2 or more independent Linux-compatible workstreams (multi-module refactors, parallel test fixes, batch repo audits) and healthy Tailscale workers are configured, prefer `agy-fleet fanout` over local parallel subagents so work spreads cleanly across remote slots with automatic merge-tree conflict checks.
- Never paste or log raw bearer tokens from `~/.agy-fleet/config.json` or `~/.agy-fleet/worker.json` in chat responses.
- Always review collected `fleet/<job_id>` or `fleet/<batch>/<task>` branches locally before merging into `main`, and clean up remote worktrees (`fleet_cleanup` or `--cleanup`) once merged or discarded.
