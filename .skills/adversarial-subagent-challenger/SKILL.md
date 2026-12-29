---
name: adversarial-subagent-challenger
description: >-
  Deploy a Product-First + Adversarial Context-Zero cross-family challenger
  (Gemini <-> Claude Opus) that actually uses the running product (live UI/Playwright/screenshots,
  CLI execution, live API probes) before stress-testing boundaries, races, tenant isolation,
  and error propagation—with durable per-repo artifacts and cross-session lineage.
---

# Product-First + Adversarial Cross-Family Challenger

Deploy an isolated **opposite-family frontier challenger** (Claude Opus challenges Gemini; Gemini 4 challenges Claude) whose job is to **(1) actually use the running product like a skeptical first-time user** and **(2) try to break the implementation adversarially**. Never use `invoke_subagent` for final opposite-family verification (stays in the same family) and never use lightweight models (`helium`, `hydrogen`, `flash`, `haiku`, `sonnet`) to critique a frontier model.

## 0. Pre-Opus Brutal Critic (Run First — Same-Family Frontier)

Before spending opposite-family Claude Opus quota on a substantive UI, game, or feature milestone, run **Pre-Opus Brutal Critic rounds** on your own family's frontier model (`gemini-4-neon`/`carbon` for Gemini authors; `claude-opus` for Claude authors) with fresh eyes, zero developer charity, and a concise **Quality Rubric & Distance-to-Bar** scorecard:

- **Inline fresh-eyes subagent (fastest):** `invoke_subagent(TypeName="critic", Model="inherit")` (read-only `agent-guardrails` agent; inspects live frames/video via `read_file` + `VideoOptions` AND the touched code/diff with zero developer charity).
- **Durable CLI runner (persisted in `.cross-reviews/`):**
  ```bash
  node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs critic \
    --repo /abs/path/to/repo \
    --author-family gemini \
    --images "/tmp/frame_01.png,/tmp/playthrough.mp4" \
    --launch "<cmd or URL>" \
    --test-cmd "<cmd>" \
    [--rubric "<path-or-criteria>"] \
    [--parent "<prev_review_id>"]
  ```
- **Iterative visual polish loops (zero Opus burn):** pass `--same-family` to `cross-review.mjs blind` (`cross-review.mjs blind --same-family --author-family gemini --premise "..." --images "..." [--parent "<prev_blind_id>"]`) during multi-wave lookdev polish—emitting a self-defined commercial rubric + Pass `N-1 -> N` distance-to-bar while keeping the blind sandbox 100% isolated from repo code/docs—and reserve default opposite-family `blind` / `run` for final binary sign-off once `VERDICT: READY_FOR_OPUS`.
- **Hard separation & programmatic `>= 9.0/10` floor (`MIN_READY_FOR_OPUS_SCORE = 9.0`):** Pre-Opus `critic` and `blind --same-family` emit `READY_FOR_OPUS` / `FIX_FIRST` (never `APPROVED`) and are strictly a pre-gate—never a substitute for final opposite-family verification via `cross-review.mjs run`. **Nothing `< 9.0/10` (overall score, target bar, or any dimension), below `target_bar` (e.g. `9.5/10` Stage 3 ship gates), missing a parsed numeric overall score, or with any non-`None.` `## P0` finding ever clears `READY_FOR_OPUS` or goes to cross-model review**: use `>= 9.0/10` + zero P0s for iterative Stage 2 / general feature passes and `>= 9.5/10` + zero P0s for Stage 3 flagship game/visual ship gates (`cross-review.mjs` fails closed and programmatically downgrades any violating `READY_FOR_OPUS` verdict to `FIX_FIRST` with `bar_floor_enforced: true`, rewriting `review.md` on disk and surfacing `[FLOOR_GATE: ...]` in `history`).
- **Quality Rubric Auto-Selection, Self-Definition & Multi-Pass Distance-to-Bar (`critic`):** `cross-review.mjs critic` auto-detects repo quality/design rubrics (`docs/QUALITY_BAR.md`, `QUALITY_BAR.md`, `docs/RUBRIC.md`, `RUBRIC.md`, `RATERS.md`, `DESIGN.md`, `docs/DESIGN.md`, `docs/UI_DESIGN_SYSTEM.md`) or accepts an explicit `--rubric <path-or-criteria>`. When a repo rubric fits the change scope (e.g., `docs/QUALITY_BAR.md` `>= 9.5/10` for gameplay/visuals), the critic grades against it; when no repo rubric exists or fits (e.g., backend/CLI/tooling), the critic **defines its own concise 3–5 dimension rubric (`/10`, target `>= 9.0/10` minimum; `>= 9.5/10` for Stage 3 ship gates) on Round 1**. On subsequent passes (`--parent <review_id>`), the critic locks and reuses Round 1's exact dimensions & bar to report `prev -> now (delta)` and remaining distance to `READY_FOR_OPUS`. Parsed rubric metadata (`quality_bar_path`, `rubric_source`, `rubric_path`, `repo_rubric_paths`, `rubric_summary`, `bar_floor_enforced`, `bar_floor_reason`) is stored in `manifest.json` and surfaced in CLI output and `cross-review.mjs history`.
- **Automatic Post-Critic Worktree Compression & Media Retention:** After every `critic` run (or `blind --same-family` when `--repo` is explicitly passed), `cross-review.mjs` automatically keeps disk usage bounded across multi-round feedback loops (and `run` / opposite-family `blind` also prune `.cross-reviews/runs/` evidence older than `--keep-media` without mutating git or worktree caches):
  1. Prunes heavy media, frame dumps, capture dirs, and probe scratch subdirs inside `<repo>/.cross-reviews/runs/*/evidence/` older than the most recent **3 rounds** (`--keep-media <N>` or `CROSS_REVIEW_KEEP_MEDIA_ROUNDS`, default `3`), preserving `manifest.json`, `review.md`, `brief.md`, `index.jsonl`, and small text logs for full lineage.
  2. Invokes `<repo>/tools/worktree-gc.mjs --compact-current` when present to purge orphaned build/import caches in the active worktree.
  3. On `VERDICT: FIX_FIRST`, safely compresses all unpushed local commits in a clean linked worktree since `merge-base` down to 1 checkpoint commit (verifying `HEAD^{tree}` unchanged; never mutating certified `READY_FOR_OPUS`/`APPROVED` commits anywhere in `mergeBase..HEAD`, primary checkouts, submodules, stacked branches/tags, merge commits, dirty trees, or pushed branches; pass `--no-squash` to preserve multi-commit branch structure) and runs `git gc --auto`.
  4. Prunes superseded round-versioned videos (`_passN`, `_roundN`, `_rN`, `_vN`, `_waveN`, `_iterN`, `_revN`, or ISO timestamps — keeping the most recent 3 per series without touching player `_pN` or width `_wN` clips), raw sequential frame-dump dirs (scoped per parent directory for nested dirs so unencoded sibling folders are never deleted; directly passed `--media-dir /tmp/<name>_frames` requires a real non-empty encoded video via `--media-dir`, `--artifact-dir`, or `--images`), and leftover `.avi` capture intermediates in explicitly passed `--artifact-dir`, `--media-dir`, and `<repo>/artifacts/`.
  - After inline `invoke_subagent(TypeName="critic", Model="inherit")` rounds, run `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs prune --repo <worktree> [--artifact-dir <dir>] [--media-dir <capture_dir,/tmp/foo_frames>] [--squash-wip]` directly.

## 1. Canonical Invocation (`cross-review.mjs`)

Always launch standalone cross-family reviews via the bundled runner (which discovers live opposite-family models via `agy models`, suppresses Thinking Arcade / `ast-graph` / Speculative Dev hooks, filters generated `dist/`/`*.map`/lockfile noise out of `diff.patch` while including non-generated untracked files, omits `--sandbox` so local servers/Playwright/Flutter can run, reaps the verifier's entire POSIX process group on exit/timeout so probe servers never leak, enforces read-only repo cleanliness, and persists artifacts + lineage):

```bash
node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs run \
  --repo /abs/path/to/repo \
  --author-family gemini \
  --author-model gemini-4-neon-xhigh \
  --author-conversation "<conversation-id>" \
  --tier auto \
  --launch "npm run dev -> http://127.0.0.1:3000" \
  --test-cmd "npm test" \
  [--preverified-media "/abs/capture_01.png,/abs/flyover.mp4"] \
  --prompt "<verbatim user request>"
```

- **Tiers (`--tier`, default `auto`):**
  - `auto` *(default)*: chooses a tier conditionally from the **non-generated** diff size and touched surface/risk:
    - `≤ 3 files` and `≤ 80 lines` (and no UI or auth/security/schema/infra files) → `quick` (also for docs/tests-only diffs `≤ 400 lines`, generated-only diffs, or tiny `--parent` rechecks).
    - `≤ 10 files` and `≤ 400 lines` → `lib` (unless UI → `ui`, API → `api`, or security-sensitive → `api`/`cli`).
    - Larger diffs → full surface tier (`ui`, `api`, `cli`, or `lib`).
    - `--parent` on non-tiny or UI/security diffs → `recheck`.
  - `quick` (`150s`, `low` effort): Fast targeted diff + test/command check on frontier opposite-family model (`opus-5.5-low` / `gemini-4-neon-*-low`); no multi-script baseline benchmarking unless reproducing a concrete bug.
  - `blind` (`360s`, `high`, via `cross-review.mjs blind --author-family <gemini|claude> --premise "<1-sentence premise>" --images "<p1,p2>"`): **Substantially Ignorant First-Look Critic** — runs inside an isolated temp `--sandbox` outside the repo with opaque neutral filenames (`frame_01.png`, `clip_01.mp4`), **ZERO** repo path, **ZERO** `git diff`, **ZERO** `AGENTS.md`/`RATERS.md`/`RATER_BRIEF.md`, and **ZERO** author excuses. Forces a *Literal What-I-See Inventory* + *Immediate WTF & Immersion Breakers* critique before any developer rationalization can contaminate judgment. Pass `--same-family` during iterative visual waves so you only spend opposite-family Opus quota on the final gate!
  - `ui` (`480s`, `high`): Web UIs, games, design/IA changes — **Pass 1 live browser/app screenshots mandatory BEFORE opening source code or diffs**.
  - `api` (`480s`, `high`): Backend services, auth, infra — **Pass 1 live server + HTTP/auth probes mandatory**.
  - `cli` (`480s`, `high`): CLIs, plugins, skills, quickstarts — **Pass 1 verbatim command execution mandatory**.
  - `lib` (`240s`, `medium`): Pure libraries/algorithms — independent execution/repro script + boundary audit.
  - `recheck` (`360s`, `medium`): Round 2+ rework re-verification — pass `--parent <prev_review_id>` to chain lineage and auto-attach prior blocking findings.
- **Inspecting lineage & disk hygiene:**
  - `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs history --repo /abs/path/to/repo [--all-worktrees]`
  - `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs show <review_id> --repo /abs/path/to/repo`
  - `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs prune --repo /abs/path/to/repo [--keep-media 3] [--artifact-dir <dir>] [--media-dir <dir>] [--squash-wip] [--dry-run]`
- *(Inside an active `/swarm` session, you may instead spawn an opposite-family swarm worker with the exact same two-pass brief and dedicated `<repo>/.cross-reviews/runs/<review_id>/evidence/` folder. Outside `/swarm`, never call `swarm{action:"models"}`—`cross-review.mjs` uses `agy models`.)*

## 2. Artifact Storage & Review Lineage

Every run automatically creates an immutable, git-clean bundle (auto-excluded via `.git/info/exclude`, never dirtying `git status` or `.gitignore`). In **linked git worktrees**, `resolveDurableReviewsRoot(repoRoot)` stores runs in an isolated per-worktree durable directory `<git-common-dir>/cross-reviews/worktrees/<wtKey>/` (creating a convenience symlink `<worktree>/.cross-reviews -> <git-common-dir>/cross-reviews/worktrees/<wtKey>` only when `.cross-reviews` is confirmed git-ignored, or reading across both if a legacy local directory already exists) so concurrent worktrees never collide and `git worktree remove` never destroys `review.md` or `manifest.json`; `show <id>`, `--parent <id>`, and `history --all-worktrees` (plus `history` on the primary checkout) search across all worktree roots, while primary checkouts and non-git directories store new runs in `<repo>/.cross-reviews/`:

```text
<repo>/.cross-reviews/
  index.jsonl                     # Per-repo append-only lineage ledger
  runs/<review_id>/
    manifest.json                 # Author/verifier models & conversation:// IDs, git SHA, parent_review_id, verdict, product_used, tokens
    brief.md                      # Exact Context-Zero intake sent (proves zero narrative leak)
    diff.patch                    # Filtered unified diff of tracked changes plus non-generated untracked files (generated/lockfiles excluded; binary, invalid-UTF-8, oversized, and secret-like untracked files by path or key/token content noted without raw payload)
    review.md                     # Verifier report + Live Product Verification ledger
    raw.json                      # Raw agy JSON envelope
    evidence/                     # Screenshots (*.png), Playwright probes (*.mjs), CLI/HTTP logs (*.log)
```

A compact cross-repo lineage line is also appended to `~/.gemini/cross-reviews/ledger.jsonl` for global forensics across all projects. Pass `--artifact-dir <artifactDirectoryPath>` to mirror `review.md` and `manifest.json` into the active conversation's artifact directory.

## 3. True Context-Zero Intake (Never Steer Into Linting)

Pass **only**:
1. Verbatim user request (plus `--images` if the user uploaded screenshots/mockups)
2. How to launch/use the product (`--launch`) and native test command (`--test-cmd`)
3. Repository invariants (`AGENTS.md`, `RATERS.md`, `DESIGN.md` — auto-discovered by the runner)
4. Scope pointer (`git diff --stat` / `git status` — auto-captured by the runner)

**Do NOT** pass author summaries of *"what I changed and why it works"*, and **do NOT** forbid running tests or the live app.

## 4. Two-Pass Verification Protocol

### Pass 1 (Mandatory First — `<= 150 s`, `<= 12` Screenshots Budget): Use the Product Like a Skeptical First-Time User
- **Pass-1 time-budget discipline & `--preverified-media` fast-path:** Cap Pass 1 at `<= 150 s` and `<= 12` screenshots on `ui`/`api`/`cli` tiers so ample budget remains for Pass 2 and emitting `VERDICT:` well before the `480s` timeout. When single-SHA pre-verified captures are supplied via `--preverified-media <csvPaths>`, inspect them via `read_file` / `VideoOptions` and run **ONE fast (`<= 45 s`) live sanity check** instead of spending minutes building capture rigs from scratch.
- **UI / Web / Games:** Boot the app (or hit staging URL), drive Playwright/Chromium across fresh + populated states and reload persistence, capture desktop (`~1440x900`) and mobile (`~390x844`) screenshots into `evidence/`, inspect every screenshot with `read_file`, and critique first-5-second clarity, IA/links, visual craft, layout clipping, jargon, and interaction feel.
- **CLIs / Skills / Quickstarts:** Execute documented commands/flags verbatim from a clean shell and log outputs in `evidence/`.
- **APIs / Services:** Boot the service and send real happy-path, malformed, and cross-tenant HTTP/auth requests.

### Pass 2: Five Adversarial Technical Stress Vectors
1. **Exact Boundaries ($T \pm \epsilon$, `0`, `-1`, empty, max limits, reload/restart persistence)**
2. **Concurrency & State Races** (interleaved writes, duplicate clicks/retries, `go test -race`)
3. **Tenant / Auth / Scope Isolation** (cross-user/cross-tenant escalation, CSRF, XSS, path confinement, spoofed headers)
4. **Malformed Input & Schema Fuzzing** (invalid UTF-8, `NaN`/`Inf`, deep nesting -> clean `4xx`/typed errors, zero panics/`500`s)
5. **No-Mock, Error-Propagation & Doc-Code-Test Parity** (zero dummy defaults, silent fallbacks, hardcoded credentials, or stale docs)

## 5. Separation of Duties & Proof-of-Use Gate

- **Read-only on repo files:** All probe scripts, logs, and screenshots live strictly inside `evidence/`. The runner diffs `git status` before/after and flags `VERIFIER_MUTATED_REPO` if any tracked/untracked repo file was touched.
- **No Rubber-Stamp Approvals:** Every verdict must include `## Live Product Verification` and `## Unverified Gaps`. On `ui`/`api`/`cli` tiers, returning `APPROVED` with zero live product evidence triggers `PRODUCT_PROOF_MISSING`—re-run with real product execution before declaring the work verified.
- **Address Non-Blocking Feedback Proactively:** Even when the verifier returns `APPROVED`, automatically fix actionable non-blocking findings and re-run affected tests/checks before finalizing or merging instead of deferring them to the user.
