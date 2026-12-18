---
name: adversarial-subagent-challenger
description: >-
  Deploy a Product-First + Adversarial Context-Zero cross-family challenger
  (Gemini <-> Claude Opus) that actually uses the running product (live UI/Playwright/screenshots,
  CLI execution, live API probes) before stress-testing boundaries, races, tenant isolation,
  and error propagation—with durable per-repo artifacts and cross-session lineage.
---

# Product-First + Adversarial Cross-Family Challenger

Deploy an isolated **opposite-family frontier challenger** (Claude Opus challenges Gemini; Gemini 4 challenges Claude) whose job is to **(1) actually use the running product like a skeptical first-time user** and **(2) try to break the implementation adversarially**. Never use `invoke_subagent` (stays in the same family) and never use `flash` to critique a frontier model.

## 1. Canonical Invocation (`cross-review.mjs`)

Always launch standalone cross-family reviews via the bundled runner (which discovers live opposite-family models via `agy models`, suppresses Thinking Arcade hooks, omits `--sandbox` so local servers/Playwright/Flutter can run, enforces read-only repo cleanliness, and persists artifacts + lineage):

```bash
node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs run \
  --repo /abs/path/to/repo \
  --author-family gemini \
  --author-model gemini-4-neon-high \
  --author-conversation "<conversation-id>" \
  --tier ui \
  --launch "npm run dev -> http://127.0.0.1:3000" \
  --test-cmd "npm test" \
  --prompt "<verbatim user request>"
```

- **Tiers (`--tier`):**
  - `blind` (`360s`, `high`, via `cross-review.mjs blind --author-family <gemini|claude> --premise "<1-sentence premise>" --images "<p1,p2>"`): **Substantially Ignorant First-Look Critic** — runs inside an isolated temp `--sandbox` outside the repo with opaque neutral filenames (`frame_01.png`, `clip_01.mp4`), **ZERO** repo path, **ZERO** `git diff`, **ZERO** `AGENTS.md`/`RATERS.md`/`RATER_BRIEF.md`, and **ZERO** author excuses. Forces a *Literal What-I-See Inventory* + *Immediate WTF & Immersion Breakers* critique before any developer rationalization can contaminate judgment. Use this on visual/game/UI milestones before or alongside `--tier ui`!
  - `ui` (`480s`, `high`): Web UIs, games, design/IA changes — **Pass 1 live browser/app screenshots mandatory BEFORE opening source code or diffs**.
  - `api` (`480s`, `high`): Backend services, auth, infra — **Pass 1 live server + HTTP/auth probes mandatory**.
  - `cli` (`480s`, `high`): CLIs, plugins, skills, quickstarts — **Pass 1 verbatim command execution mandatory**.
  - `lib` (`240s`, `medium`): Pure libraries/algorithms — independent execution/repro script + boundary audit.
  - `recheck` (`360s`, `medium`): Round 2+ rework re-verification — pass `--parent <prev_review_id>` to chain lineage and auto-attach prior blocking findings.
- **Inspecting lineage:**
  - `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs history --repo /abs/path/to/repo`
  - `node ~/.gemini/config/skills/adversarial-subagent-challenger/scripts/cross-review.mjs show <review_id> --repo /abs/path/to/repo`
- *(Inside an active `/swarm` session, you may instead spawn an opposite-family swarm worker with the exact same two-pass brief and dedicated `<repo>/.cross-reviews/runs/<review_id>/evidence/` folder. Outside `/swarm`, never call `swarm{action:"models"}`—`cross-review.mjs` uses `agy models`.)*
- *(`windlass rate` is a fast diff-only pre-check, not a substitute for a live Product-First + Adversarial review.)*

## 2. Artifact Storage & Review Lineage

Every run automatically creates an immutable, git-clean bundle (auto-excluded via `.git/info/exclude`, never dirtying `git status` or `.gitignore`):

```text
<repo>/.cross-reviews/
  index.jsonl                     # Per-repo append-only lineage ledger
  runs/<review_id>/
    manifest.json                 # Author/verifier models & conversation:// IDs, git SHA, parent_review_id, verdict, product_used, tokens
    brief.md                      # Exact Context-Zero intake sent (proves zero narrative leak)
    diff.patch                    # Exact git diff snapshot reviewed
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

### Pass 1 (Mandatory First): Use the Product Like a Skeptical First-Time User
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
