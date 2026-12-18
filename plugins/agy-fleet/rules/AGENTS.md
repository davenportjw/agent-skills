# AGY Fleet (`agy-fleet`) Rules

- When the user asks to delegate work to remote Tailscale `agy` workers, discover workers, inspect remote fleet jobs, bootstrap a Tailscale worker, or collect branches produced by remote workers, read and follow the `agy-fleet` skill (`skills/agy-fleet/SKILL.md`).
- Use the `agy-fleet` MCP tools (`fleet_workers`, `fleet_jobs`, `fleet_status`, `fleet_dispatch`, `fleet_continue`, `fleet_collect`, `fleet_cancel`, `fleet_cleanup`) for fast discovery, status inspection, and branch collection.
- For long-running remote jobs or parallel fan-out across multiple workers, run `~/.gemini/config/plugins/agy-fleet/bin/agy-fleet dispatch ... --wait` (or `agy-fleet wait <job_id>`) via `run_command` so Antigravity's background-task reactive wakeup resumes automatically on completion without polling loops or MCP timeouts.
- Never paste or log raw bearer tokens from `~/.agy-fleet/config.json` or `~/.agy-fleet/worker.json` in chat responses.
- Always review collected `fleet/<job_id>` branches locally before merging into `main`, and clean up remote worktrees (`fleet_cleanup`) once merged or discarded.
