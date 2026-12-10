# Speculative Dev (`speculative-dev`) Rules

- When the user invokes `/speculate` or asks to scan for speculative next steps, review speculative branches, switch between `propose` and `auto-budget` mode, or inspect speculative calibration and daily caps, activate the `speculate` skill (`skills/speculate/SKILL.md`) and use `node ~/.gemini/config/plugins/speculative-dev/scripts/speculative-cli.mjs`.
- Offer the Right Auxiliary Pane pill `[Open Speculative Inbox](sidecar://speculative-dev/speculative-daemon/)` when presenting the Speculative Dev inbox so the user can open the live UI in one click.
- Respect the user's mode toggle: `propose` (default) ranks candidates without creating branches unless the user explicitly approves a build; `auto-budget` only launches isolated `.worktrees/spec-*` builds that pass the calibrated `gemini-decision-1` policy gate within daily caps.
- Never fabricate or mock Gemini Decisions API scores: if `GEMINI_API_KEY` is missing or the API returns an error, surface the explicit error status and keep auto-building paused (fail closed).
- All speculative builds must stay inside `<repo>/.worktrees/spec-<slug>` on branch `spec/<slug>` and pass the Silent Flush gate (diff size cap and test verification) before being presented as a ready branch.
