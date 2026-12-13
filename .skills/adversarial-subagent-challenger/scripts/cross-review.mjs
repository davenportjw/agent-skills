#!/usr/bin/env node
/**
 * cross-review.mjs — Durable Product-First + Adversarial Cross-Family Verifier Runner
 *
 * Enforces opposite-family Context-Zero verification (Gemini <-> Claude Opus) with:
 *   1. Pass 1 ("Use the Product" live walkthrough + evidence capture) before Pass 2 (Technical/Adversarial)
 *   2. Per-repo hidden storage (<repo>/.cross-reviews/runs/<review_id>/) auto-excluded via .git/info/exclude
 *   3. Global cross-repo lineage ledger (~/.gemini/cross-reviews/ledger.jsonl) linking author & verifier CIDs
 *   4. Multi-round rework chaining (--parent <review_id>) & automated Proof-of-Use + repo-cleanliness checks
 *   5. Headless-safe agy invocation (no --sandbox EPERM, auto opposite model discovery, Thinking Arcade suppressed)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_GLOBAL_DIR = path.join(os.homedir(), '.gemini', 'cross-reviews');
const DEFAULT_GLOBAL_LEDGER = path.join(DEFAULT_GLOBAL_DIR, 'ledger.jsonl');

export const TIER_DEFAULTS = {
  ui: { effort: 'high', timeout: '480s', requireProductUse: true },
  api: { effort: 'high', timeout: '480s', requireProductUse: true },
  cli: { effort: 'high', timeout: '480s', requireProductUse: true },
  lib: { effort: 'medium', timeout: '240s', requireProductUse: false },
  recheck: { effort: 'medium', timeout: '360s', requireProductUse: true },
  blind: { effort: 'high', timeout: '360s', requireProductUse: true },
};

export function normalizeFamily(raw = '') {
  const s = String(raw).trim().toLowerCase();
  if (s === 'gemini' || s === 'google' || s.startsWith('gemini-')) return 'gemini';
  if (s === 'claude' || s === 'anthropic' || s === 'opus' || s.startsWith('claude-')) return 'claude';
  return '';
}

export function inferFamilyFromModel(modelSlug = '') {
  const s = String(modelSlug).trim().toLowerCase();
  if (s.startsWith('claude-')) return 'claude';
  if (s.startsWith('gemini-')) return 'gemini';
  return '';
}

export function oppositeFamily(family) {
  const norm = normalizeFamily(family);
  if (norm === 'gemini') return 'claude';
  if (norm === 'claude') return 'gemini';
  return '';
}

/**
 * Parses `agy models` output into an array of model slugs.
 */
export function parseAgyModelsOutput(rawOutput = '') {
  const clean = String(rawOutput).replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
  const slugs = [];
  for (const line of clean.split('\n')) {
    const m = line.trim().match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,}).+$/i);
    if (m) slugs.push(m[1]);
  }
  return slugs;
}

/**
 * Selects the best live opposite-family frontier model slug from `agy models`.
 * Never selects flash, lite, sonnet, or legacy (<4) Gemini models.
 */
export function selectOppositeModel(availableSlugs = [], authorFamily = '', effort = 'high') {
  const target = oppositeFamily(authorFamily);
  if (!target) return null;

  if (target === 'claude') {
    const opus = availableSlugs.filter((s) => /^claude-opus-/i.test(s));
    if (opus.length === 0) return null;
    const preferredOrder =
      effort === 'medium'
        ? [/-medium$/i, /-high$/i, /-max$/i, /-low$/i]
        : [/-high$/i, /-max$/i, /-medium$/i];
    for (const rx of preferredOrder) {
      const hit = opus.find((s) => rx.test(s));
      if (hit) return hit;
    }
    return opus[0];
  }

  if (target === 'gemini') {
    // Frontier Gemini 4 models only (prefer neon/carbon over hydrogen/argon)
    const g4 = availableSlugs.filter((s) => /^gemini-4-(neon|carbon|argon|hydrogen)/i.test(s));
    if (g4.length === 0) return null;
    const tierOrder = ['neon', 'carbon', 'argon', 'hydrogen'];
    const effortOrder =
      effort === 'medium'
        ? ['-medium', '-high', '-low']
        : ['-high', '-xhigh', '-medium'];
    for (const eff of effortOrder) {
      for (const tier of tierOrder) {
        const hit = g4.find((s) => s.toLowerCase() === `gemini-4-${tier}${eff}`);
        if (hit) return hit;
      }
    }
    return g4[0];
  }

  return null;
}

export function ensureGitExclude(repoRoot) {
  try {
    const excludeRel = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!excludeRel) return false;
    const excludePath = path.isAbsolute(excludeRel) ? excludeRel : path.resolve(repoRoot, excludeRel);
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes('.cross-reviews/') && !lines.includes('.cross-reviews')) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}.cross-reviews/\n`, 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

function hashFileSafe(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) return 'symlink:' + fs.readlinkSync(absPath);
    if (!st.isFile()) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

export function getGitContext(repoRoot, diffBase = 'HEAD') {
  const runGit = (args) => {
    try {
      return execFileSync('git', ['-C', repoRoot, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 10 * 1024 * 1024,
      });
    } catch {
      return null;
    }
  };

  const isRepo = runGit(['rev-parse', '--is-inside-work-tree'])?.trim() === 'true';
  if (!isRepo) {
    return {
      isRepo: false,
      branch: null,
      head: null,
      statusPorcelain: '',
      fileFingerprints: {},
      diffStat: '',
      diffPatch: '',
    };
  }

  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() || null;
  const head = runGit(['rev-parse', '--short', 'HEAD'])?.trim() || null;
  // Use core.quotePath=false + -z -uall so spaces, renames, untracked dirs, and non-ASCII filenames hash cleanly
  const statusPorcelain = runGit(['-c', 'core.quotePath=false', 'status', '--porcelain', '-uall']) || '';
  const statusZ = runGit(['-c', 'core.quotePath=false', 'status', '--porcelain', '-z', '-uall']) || '';
  const fileFingerprints = {};
  const tokens = statusZ.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const statusCode = entry.slice(0, 2);
    const relPath = entry.slice(3);
    // In -z format, rename/copy entries are followed by an extra NUL-terminated original path token
    if (statusCode.includes('R') || statusCode.includes('C')) i += 1;
    const hash = hashFileSafe(path.join(repoRoot, relPath));
    fileFingerprints[relPath] = `${statusCode}:${hash || 'missing'}`;
  }
  const diffStat = head ? runGit(['diff', '--stat', diffBase]) || '' : '';
  const diffPatch = head ? runGit(['diff', diffBase]) || '' : '';
  return { isRepo: true, branch, head, statusPorcelain, fileFingerprints, diffStat, diffPatch };
}

export function detectRepoMutations(gitBefore, gitAfter) {
  const beforeMap = (gitBefore && gitBefore.fileFingerprints) || {};
  const afterMap = (gitAfter && gitAfter.fileFingerprints) || {};
  const allPaths = new Set([...Object.keys(beforeMap), ...Object.keys(afterMap)]);
  const mutated = [];
  for (const rel of allPaths) {
    if (beforeMap[rel] !== afterMap[rel]) {
      mutated.push(rel);
    }
  }
  return mutated.sort();
}

export function resolveAstGraphCli() {
  const candidates = [
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'ast-graph', 'dist', 'cli.js'),
    path.join(os.homedir(), 'GitHub', 'agent-skills', 'plugins', 'ast-graph', 'dist', 'cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function detectRepoInvariants(repoRoot) {
  const found = [];
  for (const name of ['AGENTS.md', 'RATERS.md', 'DESIGN.md']) {
    const p = path.join(repoRoot, name);
    if (fs.existsSync(p)) found.push(p);
  }
  return found;
}

export function buildReviewId(round = 1, gitHead = null) {
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const sha = (gitHead || 'nogit').slice(0, 7);
  const rand = crypto.randomBytes(4).toString('hex');
  return `${ts}-r${round}-${sha}-${rand}`;
}

/**
 * Stages screenshots/videos into an isolated sandbox directory using strictly neutral
 * filenames (`frame_01.png`, `clip_01.mp4`) so source filenames never leak author intent,
 * milestone labels, or internal code terminology to a blind rater.
 */
export function stageBlindMedia(mediaPaths = [], sandboxDir) {
  fs.mkdirSync(sandboxDir, { recursive: true });
  const staged = [];
  let frameIdx = 0;
  let clipIdx = 0;
  const videoExts = new Set(['.mp4', '.mov', '.webm', '.mkv', '.gif']);
  for (const rawPath of mediaPaths) {
    const abs = path.resolve(rawPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`Blind media file not found: ${rawPath}`);
    }
    const ext = (path.extname(abs) || '.png').toLowerCase();
    const isVideo = videoExts.has(ext);
    const neutralName = isVideo
      ? `clip_${String(++clipIdx).padStart(2, '0')}${ext}`
      : `frame_${String(++frameIdx).padStart(2, '0')}${ext}`;
    const dest = path.join(sandboxDir, neutralName);
    fs.copyFileSync(abs, dest);
    staged.push({ neutralName, sandboxPath: dest, originalExt: ext, isVideo });
  }
  return staged;
}

/**
 * Builds a STRICTLY SUBSTANTIALLY IGNORANT blind-user/critic prompt.
 * Structurally excludes repo paths, git diffs, code comments, design briefs, AGENTS/RATERS docs,
 * milestone disclaimers, and original filenames so the critic cannot rationalize glaring flaws.
 */
export function buildBlindIgnorantPrompt({
  verifierFamily,
  verifierModel,
  premise,
  stagedFiles = [],
}) {
  const fileList = stagedFiles
    .map((f) => `- \`${f.sandboxPath}\` (\`${f.neutralName}\`)`)
    .join('\n');

  return [
    `# ROLE BANNER (SUBSTANTIALLY IGNORANT FIRST-TIME USER & COMMERCIAL CRITIC)
You are an independent opposite-family critic (\`${verifierFamily}\` / \`${verifierModel}\`) acting as a **completely naive first-time user and blunt commercial product critic**.
- You are **intentionally given ZERO source code, ZERO engineering notes, ZERO design briefs, and ZERO developer explanations**.
- Do **NOT** search outside your current working directory or grade on a "prototype milestone" curve.
- Judge **strictly** what your own eyes see in the rendered frames below, held to the bar of real shipped commercial products in this genre.`,
    `# PRODUCT PREMISE (ALL YOU KNOW)
${premise.trim()}`,
    `# RENDERED ARTIFACTS TO INSPECT (CALL \`read_file\` ON EVERY ONE)
${fileList || '(none supplied)'}`,
    `# MANDATORY BLIND-EYES AUDIT PROTOCOL
Inspect EVERY artifact above with \`read_file\` before writing a single word of critique:
1. **Literal What-I-See Inventory (Dumb-Eyes Test):** Describe *literally* what every prominent foreground, midground, background, subject, prop, and UI element *actually looks like* to someone walking up cold. Call shapes and layouts by what they visually appear to be in plain English — do **NOT** generously re-interpret crude placeholder geometry, awkward framing props, or weird UI widgets into what you guess the developer "meant" them to be!
2. **Immediate WTF & Immersion Breakers:** List every baffling, amateur, awkward, or un-genre-like thing a normal player/user or harsh commercial critic would immediately call out in the first 5 seconds:
   - Unexplained foreground obstructions, bizarre staging, or camera framing errors
   - UI/HUD patterns that feel unnatural for the genre (layout clutter, awkward text presentation, duplicated info, clipping)
   - Weak silhouettes, sparse/empty composition, mismatched skies/lighting, placeholder shapes, or cheap visuals
3. **Commercial Bar Verdict:** Ask bluntly: *"If a paying customer or kid walked up to this expecting a real shipped commercial title, what would instantly feel wrong, confusing, cheap, or broken?"* Never approve with a "good for a prototype" pass.`,
    `# REQUIRED OUTPUT FORMAT (STRICT)
Your final response MUST start with one of these exact lines:
- \`VERDICT: APPROVED\`
- \`VERDICT: REWORK_REQUESTED\`

Followed by these exact markdown sections:
## Live Product Verification
- List every \`frame_XX\` / \`clip_XX\` file you inspected via \`read_file\`.

## Literal What-I-See Inventory
- Bullet list of literal, charitable-free visual descriptions (Foreground, Midground, Background, UI/HUD).

## Blocking Findings
### Immediate WTF & Immersion Breakers
- Blunt, specific visual/UX/framing defects referencing exact \`frame_XX\` files. Write \`None.\` only if genuinely commercial-grade.

## Non-Blocking Notes
- Secondary polish opportunities.

## Commercial Bar Comparison
- 2-3 sentences comparing directly against real commercial benchmarks in this genre.

End with: \`Blind Ignorant Critic: ${verifierFamily} (${verifierModel})\``,
  ].join('\n\n---\n\n') + '\n';
}

/**
 * Builds the strict Context-Zero, Product-First + Adversarial verification prompt.
 */
export function buildVerifierPrompt({
  repoRoot,
  authorFamily,
  verifierFamily,
  verifierModel,
  tier,
  userPrompt,
  launchInfo,
  testCmd,
  invariantFiles,
  evidenceDir,
  diffStat,
  statusPorcelain,
  astGraphCli,
  images,
  parentReview,
}) {
  const tierMeta = TIER_DEFAULTS[tier] || TIER_DEFAULTS.ui;
  const sections = [];

  sections.push(`# ROLE BANNER (READ FIRST)
You are the **INDEPENDENT OPPOSITE-FAMILY CONTEXT-ZERO VERIFIER** (\`${verifierFamily}\` / \`${verifierModel}\`) reviewing work authored by \`${authorFamily}\` in \`${repoRoot}\`.
- **DO NOT** edit, create, or delete any tracked or untracked files inside \`${repoRoot}\` (except inside the dedicated evidence folder below).
- **DO NOT** invoke another cross-family verifier or \`agy --model\` on your own review—you ARE the cross-family verifier.
- **DO NOT** trust assumptions or author claims; verify directly from the running product, live probes, and code.`);

  sections.push(`# VERBATIM USER REQUEST
${userPrompt.trim()}`);

  if (parentReview) {
    sections.push(`# PRIOR VERIFIER FINDINGS TO RE-CHECK (Parent Review: ${parentReview.review_id})
This is **Round ${parentReview.round + 1}** verifying whether the prior blocking findings were resolved without introducing regressions.
Re-verify EVERY blocking finding below (including live product re-probes where applicable), and do a quick smoke check of the surrounding user journey.

\`\`\`markdown
${parentReview.reviewText.slice(0, 8000)}
\`\`\``);
  }

  const intakeLines = [];
  intakeLines.push(`- **Repository:** \`${repoRoot}\``);
  intakeLines.push(`- **Review Tier:** \`${tier}\` (${tierMeta.requireProductUse ? 'Live Product-Use Gate REQUIRED' : 'Library/Algorithm Verification'})`);
  if (launchInfo) intakeLines.push(`- **How to Launch / Use the Product:** ${launchInfo}`);
  if (testCmd) intakeLines.push(`- **Project Test Command:** \`${testCmd}\``);
  if (invariantFiles.length > 0) {
    intakeLines.push(`- **Repository Invariants (read these first):** ${invariantFiles.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (images && images.length > 0) {
    intakeLines.push(`- **User Reference Images (inspect via \`read_file\`):** ${images.map((i) => `\`${i}\``).join(', ')}`);
  }
  intakeLines.push(`- **Dedicated Evidence Directory (write ALL temporary probe scripts, screenshots, and logs ONLY here—never in the repo root):** \`${evidenceDir}\``);
  if (astGraphCli) {
    intakeLines.push(`- **Code Navigation:** \`node ${astGraphCli} outline|symbol|refs|search|blast|tests <targets...> --workspace ${repoRoot}\``);
  }
  sections.push(`# CONTEXT-ZERO INTAKE\n${intakeLines.join('\n')}`);

  if (tier === 'ui') {
    sections.push(`# PASS 1 (MANDATORY FIRST): USE THE PRODUCT LIKE A SUBSTANTIALLY IGNORANT FIRST-TIME USER
**CRITICAL ANTI-BIAS RULE:** Do **NOT** read source files, code comments, diffs, or internal design briefs until **AFTER** you have booted the live product, captured screenshots, and written down your raw first-impression critique! Reading developer comments biases reviewers into rationalizing jarring visual or UX blunders.
1. Start the local app (or probe the provided live URL).
2. Capture live rendered screenshots into \`${evidenceDir}\` (desktop/mobile for web apps; live 16:9 + 4:3 gameplay frames for games) across fresh + active states and reload persistence.
3. **Visually inspect every captured screenshot using \`read_file\` BEFORE looking at any source file**.
4. Judge ruthlessly from an ignorant first-time user's eyes:
   - **Literal What-I-See Test:** Name literally what every prominent foreground/midground/background object and UI element looks like without charitable developer excuses. Flag any bizarre foreground blockers, placeholder shapes, mismatched skies/lighting, sparse staging, or awkward UI conventions.
   - **First-5-second clarity & IA:** Does the active view immediately make sense? Do links/buttons go where a user expects?
   - **Visual craft & layout:** Any clipping, overflow, awkward spacing, wrong colors/states, stale copy, jargon, or clutter?
   - **Interaction & feel:** Does every clickable control actually work, give clear feedback, and complete the user's goal with zero console/network errors?`);
  } else if (tier === 'cli') {
    sections.push(`# PASS 1 (MANDATORY FIRST): USE THE CLI / TOOL LIKE A REAL USER
Before auditing internal code, **run the actual CLI, plugin, or documented commands verbatim**:
1. Execute the real entrypoints, flags, \`--help\`, and any copyable quickstart commands from docs/UI in a clean shell (always pipe stdin or use \`< /dev/null\` / short timeouts so a command cannot hang).
2. Save real command transcripts/outputs to \`${evidenceDir}/cli-probe.log\`.
3. Verify exit codes, stdout/stderr clarity, error messages on bad input, and that every documented flag/route actually exists.`);
  } else if (tier === 'api') {
    sections.push(`# PASS 1 (MANDATORY FIRST): EXERCISE THE LIVE SERVICE
Before reading deep diffs, **start the real service (or hit the provided live URL)** and send real HTTP/RPC probes:
1. Exercise the happy path end-to-end and verify persistence across reads/restarts.
2. Send malformed payloads, auth/cross-tenant probes, and path-traversal checks; save probe logs to \`${evidenceDir}/api-probe.log\`.`);
  } else if (tier === 'recheck') {
    sections.push(`# PASS 1: LIVE RE-VERIFICATION OF PRIOR FIXES
Re-run live probes / Playwright screenshots (saved in \`${evidenceDir}\`) for every user-facing or runtime fix from the prior round. Do NOT approve runtime or UI fixes purely by reading source lines.`);
  } else {
    sections.push(`# PASS 1: REAL EXECUTION PROBE
Execute the touched library/algorithm via the native test runner and an independent adversarial repro script saved in \`${evidenceDir}\`.`);
  }

  if (diffStat || statusPorcelain) {
    sections.push(`# PASS 2 SCOPE POINTER (OPEN ONLY AFTER PASS 1 VISUAL INSPECTION)
${diffStat ? `**git diff --stat:**\n\`\`\`\n${diffStat.trim()}\n\`\`\`` : ''}
${statusPorcelain ? `**git status --short:**\n\`\`\`\n${statusPorcelain.trim().slice(0, 3000)}\n\`\`\`` : ''}`);
  }

  sections.push(`# PASS 2: ADVERSARIAL TECHNICAL AUDIT
Inspect the diff, callers, and run the project's automated test suite. Stress-test:
1. **Exact Boundaries:** off-by-one thresholds, empty/null/zero/max inputs, reload/restart persistence.
2. **Concurrency & State Races:** interleaved requests, duplicate clicks/retries, stale state, lock contention.
3. **Tenant / Auth / Scope Isolation:** cross-user, cross-tenant, CSRF, XSS, path confinement, spoofed headers.
4. **Malformed Inputs & Error Propagation:** invalid schemas/UTF-8, clean 4xx/typed errors, zero panics/500s.
5. **Zero-Mocks & Doc-Code-Test Parity:** no hardcoded fake data, silent fallbacks, dummy credentials, or stale docs/quickstarts.`);

  sections.push(`# REQUIRED OUTPUT FORMAT (STRICT)
Your final response MUST start with one of these exact lines:
- \`VERDICT: APPROVED\`
- \`VERDICT: REWORK_REQUESTED\`
- \`VERDICT: VERIFICATION_BLOCKED\`

Followed by these exact markdown sections:
## Live Product Verification
- List exact commands/URLs run, user flows walked, and every screenshot or probe log saved in \`${evidenceDir}\` and inspected.
- If you could not run the live product, state why explicitly (and do NOT emit \`APPROVED\` for a user-facing change without live proof).

## Blocking Findings
### Product & UX
- Concrete user-facing defects (visual, IA, interaction, copy, missing flow) with reproduction steps and screenshot/file citations. Write \`None.\` if clean.
### Technical & Security
- Concrete code, data, concurrency, or security defects with exact \`file:///abs/path#Lstart-Lend\` citations and reproduction commands. Write \`None.\` if clean.

## Non-Blocking Notes
- Optional polish items that do not block approval.

## Unverified Gaps
- Anything you could not verify live (e.g., prod env vars, Safari/WebKit, external APIs).

End with: \`Author -> Verifier: ${authorFamily} -> ${verifierFamily} (${verifierModel})\``);

  return sections.join('\n\n---\n\n') + '\n';
}

export function parseVerdictFromMarkdown(text = '') {
  const s = String(text || '');
  // Fail-closed for APPROVED: only an explicit VERDICT: line can grant APPROVED.
  const m = s.match(/^\s*(?:\*\*|#*\s*)?VERDICT:\s*(APPROVED|REWORK_REQUESTED|VERIFICATION_BLOCKED)\b/im);
  if (m) return m[1].toUpperCase();
  if (/\bREWORK_REQUESTED\b/i.test(s)) return 'REWORK_REQUESTED';
  if (/\bVERIFICATION_BLOCKED\b/i.test(s)) return 'VERIFICATION_BLOCKED';
  if (/\bnot\s+(?:yet\s+)?APPROVED\b|\bcannot\b.*\bAPPROVED\b|\bREWORK\b/i.test(s)) return 'REWORK_REQUESTED';
  return 'UNKNOWN';
}

export function checkProductProof({ tier, verdict, reviewText, evidenceFiles }) {
  const tierMeta = TIER_DEFAULTS[tier] || TIER_DEFAULTS.ui;
  const hasSection = /##\s+Live Product Verification/i.test(reviewText || '');
  const sectionBody = hasSection
    ? (reviewText.split(/##\s+Live Product Verification/i)[1] || '').split(/\n##\s+/)[0].trim()
    : '';
  const nonEmptyEvidenceFiles = (Array.isArray(evidenceFiles) ? evidenceFiles : []).filter((f) => {
    try {
      return fs.existsSync(f) ? fs.statSync(f).size > 0 : true;
    } catch {
      return false;
    }
  });
  const hasEvidenceFiles = nonEmptyEvidenceFiles.length > 0;
  // Require the ## Live Product Verification section in every case; stray evidence files alone never bypass it.
  const negationRx =
    /\b(did not|didn't|could not|couldn't|unable to|skipped|not run|not executed|never\b|was not|wasn't|weren't|no (?:live )?probe|without running)\b/i;
  const explicitlySkipped =
    !hasSection ||
    /^\s*(?:[-*]\s*)?(?:none\b|n\/a\b|did not (?:run|boot|probe|execute|test|verify)|could not (?:run|boot|probe|execute)|skipped\b|unable to run\b)/im.test(
      sectionBody,
    );
  const positiveEvidenceLine =
    hasSection &&
    sectionBody
      .split(/\r?\n/)
      .some(
        (line) =>
          !negationRx.test(line) &&
          /\b(playwright|chromium|screenshot|\.png|curl|http:\/\/127\.0\.0\.1|https:\/\/|probe|clicked|rendered|executed|booted|live server|cli-probe|exit=0|passed|ran\b|imported|verified live)\b/i.test(
            line,
          ),
      );
  // Evidence files count only alongside a real positive verification line inside ## Live Product Verification.
  const productUsed =
    !explicitlySkipped &&
    positiveEvidenceLine &&
    (hasEvidenceFiles || sectionBody.length >= 40);
  const missingProofWarning =
    Boolean(tierMeta.requireProductUse) && verdict === 'APPROVED' && !productUsed;
  return { productUsed, hasSection, hasEvidenceFiles, missingProofWarning };
}

export function parseCliArgs(argv) {
  const args = [...argv];
  const subcommand = args[0] && !args[0].startsWith('-') ? args.shift() : 'run';
  const opts = {
    repo: process.cwd(),
    authorFamily: '',
    authorModel: '',
    authorConversation: '',
    tier: 'ui',
    prompt: '',
    promptFile: '',
    premise: '',
    launch: '',
    testCmd: '',
    parent: '',
    diffBase: 'HEAD',
    model: '',
    timeout: '',
    images: [],
    artifactDir: process.env.AGY_ARTIFACT_DIR || '',
    globalLedger: DEFAULT_GLOBAL_LEDGER,
    dryRun: false,
    limit: 20,
    positional: [],
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw new Error(`Missing value for ${a}`);
      return args[++i];
    };
    if (a === '--repo') opts.repo = path.resolve(next());
    else if (a === '--author-family') opts.authorFamily = next();
    else if (a === '--author-model') opts.authorModel = next();
    else if (a === '--author-conversation') opts.authorConversation = next();
    else if (a === '--tier') opts.tier = next().toLowerCase();
    else if (a === '--prompt' || a === '-p') opts.prompt = next();
    else if (a === '--prompt-file') opts.promptFile = path.resolve(next());
    else if (a === '--premise') opts.premise = next();
    else if (a === '--launch') opts.launch = next();
    else if (a === '--test-cmd') opts.testCmd = next();
    else if (a === '--parent') opts.parent = next();
    else if (a === '--diff-base') opts.diffBase = next();
    else if (a === '--model') opts.model = next();
    else if (a === '--timeout') opts.timeout = next();
    else if (a === '--images') opts.images = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--artifact-dir') opts.artifactDir = path.resolve(next());
    else if (a === '--global-ledger') opts.globalLedger = path.resolve(next());
    else if (a === '--limit') opts.limit = Number(next()) || 20;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else opts.positional.push(a);
  }
  return { subcommand, opts };
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const rows = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      // skip corrupt line
    }
  }
  return rows;
}

function appendJsonl(filePath, record) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

function printUsage() {
  console.log(`Usage:
  node cross-review.mjs run --repo <dir> --author-family <gemini|claude> --prompt "<verbatim user request>" [options]
  node cross-review.mjs blind --author-family <gemini|claude> --premise "<1-sentence plain-English genre premise>" --images "<p1,p2>" [options]
  node cross-review.mjs history [--repo <dir>] [--limit 20]
  node cross-review.mjs show <review_id> [--repo <dir>]

Options (run / blind):
  --tier <ui|api|cli|lib|recheck|blind>  Review tier (default: ui; blind subcommand forces blind)
  --premise "<1-sentence premise>"       Plain-English user premise for structurally ignorant blind review (zero code/jargon)
  --launch "<cmd or URL>"                How the verifier boots or opens the product
  --test-cmd "<cmd>"                     Exact native test command
  --author-model "<slug>"                Author model name for lineage metadata
  --author-conversation "<cid>"          Author conversation ID for conversation:// lineage
  --parent "<review_id>"                 Parent review_id for Round 2+ rework re-verification
  --diff-base "<git-ref>"                Git base for diff snapshot (default: HEAD)
  --model "<opposite-slug>"              Explicit opposite-family model override
  --timeout "<duration>"                 Override timeout (e.g. 480s)
  --images "<p1,p2>"                     Comma-separated rendered screenshot/video paths
  --artifact-dir "<dir>"                 Optional conversation artifact dir to mirror review.md
  --dry-run                              Prepare run directory, brief, and manifest without calling agy`);
}

function runHistory(opts) {
  const repoLedger = path.join(opts.repo, '.cross-reviews', 'index.jsonl');
  const source = fs.existsSync(repoLedger) ? repoLedger : opts.globalLedger;
  const rows = readJsonl(source).slice(-opts.limit).reverse();
  if (rows.length === 0) {
    console.log(`No cross-review records found in ${source}.`);
    return 0;
  }
  console.log(`Cross-Review Lineage (${source}, showing ${rows.length}):`);
  for (const r of rows) {
    const parentTag = r.parent_review_id ? ` <- ${r.parent_review_id}` : '';
    const proof = r.product_used ? `prod=YES(${r.evidence_count || 0})` : `prod=NO`;
    const warn = r.product_proof_warning ? ' [MISSING_PRODUCT_PROOF]' : '';
    console.log(
      `${r.review_id}${parentTag} | tier=${r.tier} | ${r.author_family}->${r.verifier_model} | ${r.verdict} | ${proof}${warn} | ${r.review_md}`,
    );
  }
  return 0;
}

function runShow(opts) {
  const id = opts.positional[0];
  if (!id) {
    console.error('Error: specify <review_id>');
    return 2;
  }
  const repoRun = path.join(opts.repo, '.cross-reviews', 'runs', id);
  let runDir = fs.existsSync(repoRun) ? repoRun : '';
  if (!runDir) {
    const hit = readJsonl(opts.globalLedger).find((r) => r.review_id === id);
    if (hit?.run_dir && fs.existsSync(hit.run_dir)) runDir = hit.run_dir;
  }
  if (!runDir) {
    console.error(`Review not found: ${id}`);
    return 1;
  }
  const manifestPath = path.join(runDir, 'manifest.json');
  const reviewPath = path.join(runDir, 'review.md');
  if (fs.existsSync(manifestPath)) {
    console.log('=== MANIFEST ===');
    console.log(fs.readFileSync(manifestPath, 'utf8'));
  }
  if (fs.existsSync(reviewPath)) {
    console.log('=== REVIEW ===');
    console.log(fs.readFileSync(reviewPath, 'utf8'));
  }
  return 0;
}

function executeBlindReview(opts) {
  const authorFamily = normalizeFamily(opts.authorFamily || opts.authorModel);
  if (!authorFamily) {
    console.error('Error: --author-family <gemini|claude> is required.');
    return 2;
  }
  const premise = (opts.premise || opts.prompt || '').trim();
  if (!premise) {
    console.error('Error: --premise "<1-sentence plain-English product premise>" is required for blind mode.');
    return 2;
  }
  if (!Array.isArray(opts.images) || opts.images.length === 0) {
    console.error('Error: --images "<img1,img2,...>" is required for blind mode.');
    return 2;
  }

  const targetFamily = oppositeFamily(authorFamily);
  const tierCfg = TIER_DEFAULTS.blind;
  const timeout = opts.timeout || tierCfg.timeout;

  let verifierModel = opts.model.trim();
  if (verifierModel) {
    const explicitFam = inferFamilyFromModel(verifierModel);
    if (explicitFam && explicitFam !== targetFamily) {
      console.error(
        `Error: Cross-family violation! Author is "${authorFamily}" but requested verifier "${verifierModel}" is also "${explicitFam}".`,
      );
      return 2;
    }
  } else {
    const modelsRes = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30000 });
    const available = parseAgyModelsOutput((modelsRes.stdout || '') + '\n' + (modelsRes.stderr || ''));
    verifierModel = selectOppositeModel(available, authorFamily, tierCfg.effort) || '';
    if (!verifierModel) {
      console.error(
        `VERIFICATION_BLOCKED: No live opposite-family (${targetFamily}) frontier model found via \`agy models\`.`,
      );
      return 1;
    }
  }

  const repoRoot = opts.repo && fs.existsSync(opts.repo) ? path.resolve(opts.repo) : null;
  const gitBefore = repoRoot ? getGitContext(repoRoot, opts.diffBase) : { isRepo: false, head: null, branch: null };
  if (repoRoot && gitBefore.isRepo) ensureGitExclude(repoRoot);

  const reviewId = buildReviewId(1, gitBefore.head || 'blind');
  const runDir =
    repoRoot && gitBefore.isRepo
      ? path.join(repoRoot, '.cross-reviews', 'runs', reviewId)
      : path.join(DEFAULT_GLOBAL_DIR, 'blind-runs', reviewId);
  const evidenceDir = path.join(runDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });

  // Structurally isolated temp sandbox OUTSIDE any repository with neutral opaque filenames
  const blindSandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `cross-review-blind-${reviewId}-`));
  let stagedFiles = [];
  try {
    stagedFiles = stageBlindMedia(opts.images, blindSandboxDir);
    for (const s of stagedFiles) {
      fs.copyFileSync(s.sandboxPath, path.join(evidenceDir, s.neutralName));
    }

    const brief = buildBlindIgnorantPrompt({
      verifierFamily: targetFamily,
      verifierModel,
      premise,
      stagedFiles,
    });

    const briefPath = path.join(runDir, 'brief.md');
    const rawPath = path.join(runDir, 'raw.json');
    const reviewPath = path.join(runDir, 'review.md');
    const manifestPath = path.join(runDir, 'manifest.json');
    fs.writeFileSync(briefPath, brief, 'utf8');

    const agyArgs = [
      '--model', verifierModel,
      '--sandbox',
      '--dangerously-skip-permissions',
      '--disable-slash-commands',
      '--output-format', 'json',
      '--print-timeout', timeout,
      '--print', brief,
    ];

    if (opts.dryRun) {
      const manifest = {
        review_id: reviewId,
        root_review_id: reviewId,
        parent_review_id: opts.parent || null,
        round: 1,
        dry_run: true,
        blind_isolated: true,
        created_at: new Date().toISOString(),
        repo: repoRoot ? path.basename(repoRoot) : 'blind',
        repo_root: repoRoot,
        git_head: gitBefore.head,
        tier: 'blind',
        author_family: authorFamily,
        verifier_family: targetFamily,
        verifier_model: verifierModel,
        timeout,
        staged_media: stagedFiles.map((s) => s.neutralName),
        blind_sandbox_dir: blindSandboxDir,
        run_dir: runDir,
        brief_md: briefPath,
        evidence_dir: evidenceDir,
      };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      console.log(JSON.stringify({ status: 'DRY_RUN', manifest, agy_args_preview: agyArgs.slice(0, -1) }, null, 2));
      return 0;
    }

    const startedAt = Date.now();
    const childEnv = {
      ...process.env,
      THINKING_ARCADE_HEADLESS: '1',
      THINKING_ARCADE_DISABLE: '1',
      THINKING_ARCADE_DISPLAY_MODE: 'off',
      THINKING_ARCADE_FLAGS: 'display_mode=off',
      AGY_HEADLESS: '1',
    };

    const res = spawnSync('agy', agyArgs, {
      cwd: blindSandboxDir,
      env: childEnv,
      encoding: 'utf8',
      maxBuffer: 25 * 1024 * 1024,
    });

    const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    const rawStdout = res.stdout || '';
    const rawStderr = res.stderr || '';
    let envelope = null;
    const jsonCandidates = [rawStdout.trim()];
    const lines = rawStdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
    if (lines.length > 0) jsonCandidates.push(lines[lines.length - 1]);
    for (const cand of jsonCandidates) {
      if (!cand) continue;
      try {
        const parsed = JSON.parse(cand);
        if (parsed && typeof parsed === 'object') {
          envelope = parsed;
          break;
        }
      } catch {
        // try next
      }
    }

    fs.writeFileSync(
      rawPath,
      JSON.stringify(
        {
          exit_code: res.status,
          signal: res.signal,
          envelope,
          stdout_tail: envelope ? undefined : rawStdout.slice(-4000),
          stderr_tail: rawStderr.slice(-4000),
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const reviewText =
      (envelope && typeof envelope.response === 'string' && envelope.response) ||
      rawStdout ||
      rawStderr ||
      'VERDICT: VERIFICATION_BLOCKED\n\nNo output returned by blind critic.';
    fs.writeFileSync(reviewPath, reviewText + (reviewText.endsWith('\n') ? '' : '\n'), 'utf8');

    let verdict = parseVerdictFromMarkdown(reviewText);
    if (res.status !== 0 && verdict === 'UNKNOWN') verdict = 'VERIFICATION_BLOCKED';

    const manifest = {
      review_id: reviewId,
      root_review_id: reviewId,
      parent_review_id: opts.parent || null,
      round: 1,
      blind_isolated: true,
      created_at: new Date().toISOString(),
      repo: repoRoot ? path.basename(repoRoot) : 'blind',
      repo_root: repoRoot,
      git_branch: gitBefore.branch,
      git_head: gitBefore.head,
      tier: 'blind',
      author_family: authorFamily,
      verifier_family: targetFamily,
      verifier_model: verifierModel,
      verifier_conversation_id: envelope?.conversation_id || null,
      verdict,
      exit_code: res.status,
      duration_seconds: envelope?.duration_seconds ?? elapsedSec,
      evidence_count: stagedFiles.length,
      staged_media: stagedFiles.map((s) => s.neutralName),
      run_dir: runDir,
      brief_md: briefPath,
      review_md: reviewPath,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

    if (repoRoot && gitBefore.isRepo) {
      appendJsonl(path.join(repoRoot, '.cross-reviews', 'index.jsonl'), manifest);
    }
    appendJsonl(opts.globalLedger, manifest);

    console.log(`=== BLIND IGNORANT REVIEW COMPLETE ===`);
    console.log(`Review ID:   ${manifest.review_id}`);
    console.log(`Lineage:     ${manifest.author_family} -> ${manifest.verifier_family} (${manifest.verifier_model}) [BLIND SANDBOX]`);
    console.log(`Verdict:     ${manifest.verdict}`);
    console.log(`Artifacts:   ${manifest.review_md}`);
    console.log(`\n--- BLIND CRITIC REPORT ---\n`);
    console.log(reviewText);

    if (verdict === 'VERIFICATION_BLOCKED' || verdict === 'UNKNOWN') return 1;
    return 0;
  } finally {
    fs.rmSync(blindSandboxDir, { recursive: true, force: true });
  }
}

function executeReview(opts) {
  const authorFamily = normalizeFamily(opts.authorFamily || opts.authorModel);
  if (!authorFamily) {
    console.error('Error: --author-family <gemini|claude> is required.');
    return 2;
  }
  if (!TIER_DEFAULTS[opts.tier]) {
    console.error(`Error: unknown --tier "${opts.tier}". Expected one of: ${Object.keys(TIER_DEFAULTS).join(', ')}`);
    return 2;
  }

  const userPrompt = opts.promptFile ? fs.readFileSync(opts.promptFile, 'utf8') : opts.prompt;
  if (!userPrompt || !userPrompt.trim()) {
    console.error('Error: --prompt or --prompt-file is required.');
    return 2;
  }

  const repoRoot = path.resolve(opts.repo);
  if (!fs.existsSync(repoRoot)) {
    console.error(`Error: repo path does not exist: ${repoRoot}`);
    return 2;
  }

  const targetFamily = oppositeFamily(authorFamily);
  const tierCfg = TIER_DEFAULTS[opts.tier];
  const timeout = opts.timeout || tierCfg.timeout;

  // Discover live opposite-family model via `agy models` unless overridden
  let verifierModel = opts.model.trim();
  if (verifierModel) {
    const explicitFam = inferFamilyFromModel(verifierModel);
    if (explicitFam && explicitFam !== targetFamily) {
      console.error(
        `Error: Cross-family violation! Author is "${authorFamily}" but requested verifier "${verifierModel}" is also "${explicitFam}".`,
      );
      return 2;
    }
  } else {
    const modelsRes = spawnSync('agy', ['models'], { encoding: 'utf8', timeout: 30000 });
    const available = parseAgyModelsOutput((modelsRes.stdout || '') + '\n' + (modelsRes.stderr || ''));
    verifierModel = selectOppositeModel(available, authorFamily, tierCfg.effort) || '';
    if (!verifierModel) {
      console.error(
        `VERIFICATION_BLOCKED: No live opposite-family (${targetFamily}) frontier model found via \`agy models\`.`,
      );
      return 1;
    }
  }

  // Ensure .cross-reviews/ is git-excluded without touching committed .gitignore
  ensureGitExclude(repoRoot);
  const gitBefore = getGitContext(repoRoot, opts.diffBase);
  const repoReviewsDir = path.join(repoRoot, '.cross-reviews');
  const repoIndexPath = path.join(repoReviewsDir, 'index.jsonl');

  // Resolve parent review lineage if --parent provided
  let round = 1;
  let rootReviewId = null;
  let parentReview = null;
  if (opts.parent) {
    const existingRows = readJsonl(repoIndexPath);
    const parentRow = existingRows.find((r) => r.review_id === opts.parent);
    if (parentRow) {
      round = (Number(parentRow.round) || 1) + 1;
      rootReviewId = parentRow.root_review_id || parentRow.review_id;
      const prevMd = parentRow.review_md && fs.existsSync(parentRow.review_md)
        ? fs.readFileSync(parentRow.review_md, 'utf8')
        : '';
      parentReview = { review_id: parentRow.review_id, round: Number(parentRow.round) || 1, reviewText: prevMd };
    } else {
      round = 2;
      rootReviewId = opts.parent;
    }
  }

  const reviewId = buildReviewId(round, gitBefore.head);
  const runDir = path.join(repoReviewsDir, 'runs', reviewId);
  const evidenceDir = path.join(runDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });

  const invariantFiles = detectRepoInvariants(repoRoot);
  const astGraphCli = resolveAstGraphCli();

  const brief = buildVerifierPrompt({
    repoRoot,
    authorFamily,
    verifierFamily: targetFamily,
    verifierModel,
    tier: opts.tier,
    userPrompt,
    launchInfo: opts.launch,
    testCmd: opts.testCmd,
    invariantFiles,
    evidenceDir,
    diffStat: gitBefore.diffStat,
    statusPorcelain: gitBefore.statusPorcelain,
    astGraphCli,
    images: opts.images,
    parentReview,
  });

  const briefPath = path.join(runDir, 'brief.md');
  const diffPath = path.join(runDir, 'diff.patch');
  const rawPath = path.join(runDir, 'raw.json');
  const reviewPath = path.join(runDir, 'review.md');
  const manifestPath = path.join(runDir, 'manifest.json');

  fs.writeFileSync(briefPath, brief, 'utf8');
  if (gitBefore.diffPatch) fs.writeFileSync(diffPath, gitBefore.diffPatch, 'utf8');

  const agyArgs = [
    '--model', verifierModel,
    '--dangerously-skip-permissions',
    '--disable-slash-commands',
    '--output-format', 'json',
    '--print-timeout', timeout,
    '--print', brief,
  ];

  if (opts.dryRun) {
    const manifest = {
      review_id: reviewId,
      root_review_id: rootReviewId || reviewId,
      parent_review_id: opts.parent || null,
      round,
      dry_run: true,
      created_at: new Date().toISOString(),
      repo: path.basename(repoRoot),
      repo_root: repoRoot,
      git_branch: gitBefore.branch,
      git_head: gitBefore.head,
      tier: opts.tier,
      author_family: authorFamily,
      author_model: opts.authorModel || null,
      author_conversation_id: opts.authorConversation || null,
      verifier_family: targetFamily,
      verifier_model: verifierModel,
      timeout,
      run_dir: runDir,
      brief_md: briefPath,
      evidence_dir: evidenceDir,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ status: 'DRY_RUN', manifest, agy_args_preview: agyArgs.slice(0, -1) }, null, 2));
    return 0;
  }

  const startedAt = Date.now();
  const childEnv = {
    ...process.env,
    THINKING_ARCADE_HEADLESS: '1',
    THINKING_ARCADE_DISABLE: '1',
    THINKING_ARCADE_DISPLAY_MODE: 'off',
    THINKING_ARCADE_FLAGS: 'display_mode=off',
    AGY_HEADLESS: '1',
  };

  const res = spawnSync('agy', agyArgs, {
    cwd: repoRoot,
    env: childEnv,
    encoding: 'utf8',
    maxBuffer: 25 * 1024 * 1024,
  });

  const elapsedSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
  const rawStdout = res.stdout || '';
  const rawStderr = res.stderr || '';

  let envelope = null;
  // agy --output-format json may print progress/warnings before the JSON line; parse last JSON object
  const jsonCandidates = [rawStdout.trim()];
  const lines = rawStdout.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
  if (lines.length > 0) jsonCandidates.push(lines[lines.length - 1]);
  for (const cand of jsonCandidates) {
    if (!cand) continue;
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object') {
        envelope = parsed;
        break;
      }
    } catch {
      // try next candidate
    }
  }

  fs.writeFileSync(
    rawPath,
    JSON.stringify(
      {
        exit_code: res.status,
        signal: res.signal,
        envelope,
        stdout_tail: envelope ? undefined : rawStdout.slice(-4000),
        stderr_tail: rawStderr.slice(-4000),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  const reviewText =
    (envelope && typeof envelope.response === 'string' && envelope.response) ||
    rawStdout ||
    rawStderr ||
    'VERDICT: VERIFICATION_BLOCKED\n\nNo output returned by verifier.';
  fs.writeFileSync(reviewPath, reviewText + (reviewText.endsWith('\n') ? '' : '\n'), 'utf8');

  // Inspect evidence directory & git cleanliness
  const evidenceFiles = fs
    .readdirSync(evidenceDir)
    .filter((f) => !f.startsWith('.'))
    .map((f) => path.join(evidenceDir, f));

  const gitAfter = getGitContext(repoRoot, opts.diffBase);
  const mutatedEntries = detectRepoMutations(gitBefore, gitAfter);

  let verdict = parseVerdictFromMarkdown(reviewText);
  if (res.status !== 0 && verdict === 'UNKNOWN') verdict = 'VERIFICATION_BLOCKED';
  const proof = checkProductProof({ tier: opts.tier, verdict, reviewText, evidenceFiles });

  const manifest = {
    review_id: reviewId,
    root_review_id: rootReviewId || reviewId,
    parent_review_id: opts.parent || null,
    round,
    created_at: new Date().toISOString(),
    repo: path.basename(repoRoot),
    repo_root: repoRoot,
    git_branch: gitBefore.branch,
    git_head: gitBefore.head,
    tier: opts.tier,
    author_family: authorFamily,
    author_model: opts.authorModel || null,
    author_conversation_id: opts.authorConversation || null,
    verifier_family: targetFamily,
    verifier_model: verifierModel,
    verifier_conversation_id: envelope?.conversation_id || null,
    verdict,
    exit_code: res.status,
    duration_seconds: envelope?.duration_seconds ?? elapsedSec,
    num_turns: envelope?.num_turns ?? null,
    usage: envelope?.usage ?? null,
    product_used: proof.productUsed,
    product_proof_warning: proof.missingProofWarning,
    evidence_count: evidenceFiles.length,
    evidence_files: evidenceFiles,
    repo_mutated_by_verifier: mutatedEntries.length > 0,
    mutated_entries: mutatedEntries,
    run_dir: runDir,
    brief_md: briefPath,
    review_md: reviewPath,
    diff_patch: gitBefore.diffPatch ? diffPath : null,
  };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const ledgerRow = {
    review_id: manifest.review_id,
    root_review_id: manifest.root_review_id,
    parent_review_id: manifest.parent_review_id,
    round: manifest.round,
    created_at: manifest.created_at,
    repo: manifest.repo,
    repo_root: manifest.repo_root,
    git_head: manifest.git_head,
    tier: manifest.tier,
    author_family: manifest.author_family,
    author_model: manifest.author_model,
    author_conversation_id: manifest.author_conversation_id,
    verifier_family: manifest.verifier_family,
    verifier_model: manifest.verifier_model,
    verifier_conversation_id: manifest.verifier_conversation_id,
    verdict: manifest.verdict,
    product_used: manifest.product_used,
    product_proof_warning: manifest.product_proof_warning,
    evidence_count: manifest.evidence_count,
    duration_seconds: manifest.duration_seconds,
    run_dir: manifest.run_dir,
    review_md: manifest.review_md,
  };

  appendJsonl(repoIndexPath, ledgerRow);
  appendJsonl(opts.globalLedger, ledgerRow);

  // Mirror to conversation artifact directory if provided
  if (opts.artifactDir) {
    const mirrorDir = path.join(opts.artifactDir, 'cross-reviews', reviewId);
    fs.mkdirSync(mirrorDir, { recursive: true });
    fs.writeFileSync(path.join(mirrorDir, 'review.md'), reviewText, 'utf8');
    fs.writeFileSync(path.join(mirrorDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  // Emit crisp structured summary + full review text
  console.log(`=== CROSS-FAMILY REVIEW COMPLETE ===`);
  console.log(`Review ID:   ${manifest.review_id}${manifest.parent_review_id ? ` (parent: ${manifest.parent_review_id}, round ${manifest.round})` : ''}`);
  console.log(`Lineage:     ${manifest.author_family} (${manifest.author_model || 'unspecified'}) -> ${manifest.verifier_family} (${manifest.verifier_model})`);
  if (manifest.verifier_conversation_id) {
    console.log(`Verifier ID: conversation://${manifest.verifier_conversation_id}`);
  }
  console.log(`Verdict:     ${manifest.verdict}`);
  console.log(`Product Use: ${manifest.product_used ? `YES (${manifest.evidence_count} evidence files)` : 'NO'}`);
  if (manifest.product_proof_warning) {
    console.log(`WARNING:     PRODUCT_PROOF_MISSING — Verifier returned APPROVED on tier="${manifest.tier}" with no live product evidence!`);
  }
  if (manifest.repo_mutated_by_verifier) {
    console.log(`WARNING:     VERIFIER_MUTATED_REPO — Unexpected git status changes: ${mutatedEntries.join(', ')}`);
  }
  console.log(`Artifacts:   ${manifest.review_md}`);
  console.log(`Evidence:    ${evidenceDir}`);
  console.log(`Manifest:    ${manifestPath}`);
  console.log(`\n--- REVIEW REPORT ---\n`);
  console.log(reviewText);

  if (verdict === 'VERIFICATION_BLOCKED' || verdict === 'UNKNOWN') return 1;
  return 0;
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(__filename);

if (isMain) {
  try {
    const { subcommand, opts } = parseCliArgs(process.argv.slice(2));
    if (opts.help || subcommand === 'help') {
      printUsage();
      process.exit(0);
    }
    if (subcommand === 'history') process.exit(runHistory(opts));
    if (subcommand === 'show') process.exit(runShow(opts));
    if (subcommand === 'blind') process.exit(executeBlindReview(opts));
    if (subcommand === 'run') process.exit(executeReview(opts));
    console.error(`Unknown subcommand: ${subcommand}`);
    printUsage();
    process.exit(2);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }
}
