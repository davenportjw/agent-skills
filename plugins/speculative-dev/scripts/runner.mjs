/**
 * Speculative Dev Orchestrator, Worktree Isolation & Silent Flush Gate
 * ====================================================================
 *
 * Drives end-to-end speculative scanning, Gemini Decisions API scoring,
 * isolated git worktree creation (`<repo>/.worktrees/spec-<slug>` on
 * `spec/<slug>`), diff-size + test verification (Silent Flush), and
 * adopt/discard calibration updates.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildTargetedTestCommand,
  buildTargetedTestCommandsBatched,
  evaluateBuildStructuralRisk,
  getAstGraphStatus,
  getFileLanguageFamily,
  isSafeTargetedTestCommand,
  isTestFilePath,
  queryAstBlastAndTests,
  queryAstRepoInsights,
  verifyTargetedTestCommandForRepo,
} from './ast-graph-bridge.mjs';
import {
  evaluateAuditGate,
  readWorktreeAuditStatus,
} from './audit-state.mjs';
import {
  VALID_CROSS_REVIEW_TIERS,
  buildCrossReviewBuilderInstruction,
  buildCrossReviewReworkInstructions,
  inferBuildAuthorFamily,
  inferBuildAuthorModel,
  inspectWorktreeCrossReview,
  isCrossReviewHoldKind,
  normalizeCrossReviewConfig,
  runWorktreeCrossReviewAsync,
  shouldEnforceCrossReviewGate,
} from './cross-review-gate.mjs';
import {
  IDEA_SIZE_RANK,
  SIZE_TIER_MAX_DIFF_LINES,
  evaluateAutoMergeEligibility,
  evaluateBranchPrediction,
  formatUnconfiguredDecisionsError,
  getIdeaSizeMeta,
  inferIdeaSize,
  isAdcReauthError,
  normalizeAutoshipConfig,
  normalizeIdeaSize,
  resolveDecisionsAuth,
  resolveMaxDiffLinesForSize,
  resolveVertexAdcToken,
  scoreCandidateWithDecisions,
} from './decisions-client.mjs';
import {
  VALID_EXECUTOR_MODES,
  VALID_PACK_NAME_RE,
  classifyProposalForFleet,
  cleanupFleetBuild,
  collectFleetBuildIntoWorktree,
  continueFleetBuild,
  dispatchFleetBuild,
  normalizeExecutorConfig,
  normalizeStringList,
  pollFleetBuildStatus,
} from './fleet-executor.mjs';
import {
  CANONICAL_MANIFEST_REL_PATH,
  appendRepoMarkdownBacklogItem,
  buildFederatedWorkGraph,
  normalizeFederatedClosureState,
  normalizeRepoWriteTarget,
  promoteWorkNodeToProposalInState,
  reconcileFederatedClosure,
  removeRepoBacklogManifestItem,
  toggleMarkdownChecklistLine,
  updateRepoBacklogManifestItem,
  upsertRepoBacklogManifestItem,
  validateRepoRelativeMarkdownPath,
} from './federated-backlog.mjs';
import {
  VALID_EXECUTOR_PREFERENCES,
  buildDagSchedule,
  normalizeExecutorPreference,
  selectNextWorkStealingQueueItem,
} from './dag-scheduler.mjs';
import { buildMonitorSnapshot, resolveRepoCanonicalKey } from './swarm-monitor.mjs';
import {
  formatTaskSpecForPrompt,
  markRepoSpecShipped,
  mergeTaskSpecs,
  normalizeSpecRelPath,
  normalizeTaskSpec,
  renderFeatureSpecMarkdown,
  resolveFeatureSpecRelPath,
  saveTaskSpecToRepo,
} from './spec-store.mjs';
import {
  buildCrossRepoContext,
  buildCrossSessionSnapshot,
  collectRepoProjectLaws,
  collectRepoReviewDebt,
  collectRepoRoadmapDocs,
  computeLegacyTruncatedFingerprints,
  detectTestCommand,
  detectTestCommands,
  discoverLocalRepos,
  discoverRecentTranscripts,
  expandTildePath,
  findGitRootFast,
  harvestCandidates,
  hasUserTurnFast,
  inspectRepoContext,
  isEphemeralRepoFile,
  isLegacyTruncatedFingerprintMatch,
  isNonBuildableUiShortcut,
  listLiveGitBranches,
  makeCandidate,
  parseTranscriptFile,
  readConversationTokenUsage,
  readNonDefaultGitBranchFast,
  resolveBrainDirs,
  resolvePrimaryRepoRoot,
  scanBrainActivity,
  slugify,
} from './harvester.mjs';
import {
  IDEATOR_PROMPT_VERSION,
  distillTasteMemory,
  estimateTokensFromText,
  evaluateBacklogValidity,
  extractRepoBacklog,
  generateBacklogIdeationCandidates,
  generateCreativeCandidates,
  refineProposalWithIdeator,
  scrubSecrets,
} from './ideator.mjs';
import {
  DEFAULT_STATE_PATH,
  DEFAULT_USER_CONFIG_PATH,
  addBacklogItemInState,
  addTasteMemoryRule,
  applyDistilledTasteRules,
  applySyncedBacklogItems,
  applyValidityDiscardBlock,
  archiveDeletedBranchProposals,
  buildFeedbackSummary,
  buildViewPayload,
  clearProposalsInState,
  clearStaleProposalAuthError,
  dismissDiscardBlockInState,
  dropAutoQueuedBuildsForTokenLimit,
  evaluateBacklogGraph,
  expireOldDiscardBlocks,
  expireStaleProposals,
  forgetTasteMemoryRule,
  getBudgetSnapshot,
  getOrderedBuildQueue,
  isRepoIgnored,
  loadConfig,
  markProposalsStale,
  nextDayKey,
  normalizeBacklogConfig,
  normalizeBacklogState,
  normalizeDaemonState,
  normalizePreferences,
  normalizeTasteMemory,
  normalizeTokenLimitOverflow,
  pruneOrphanedReadyBranchesInState,
  rateProposalInState,
  readJsonSafe,
  readState,
  recordDiscardBlockFeedbackInState,
  recordProposalValidations,
  recordSessionObservation,
  removeBacklogItemInState,
  resolveProposalOutcome,
  restoreDiscardBlockItemInState,
  restoreStaleProposal,
  saveUserConfig,
  sessionIdsMatch,
  setProposalPinned,
  setTasteMemoryRulePinned,
  updateBacklogItemInState,
  updateReadyBranchMergeRotInState,
  upsertProposals,
  validatePreferencesPatch,
  withStateFileLock,
  writeState,
} from './ledger.mjs';

const BRIEF_FILENAME = '.speculative-brief.md';
const TERMINAL_STATUSES = new Set(['adopted', 'steered', 'discarded', 'flushed_red', 'expired']);
const STATE_MUTATION_LOCKS = new Map();
const QUEUE_DRAIN_LOCKS = new Map();
const ACTIVE_VALIDITY_CHECKS = new Map();
const ACTIVE_BACKLOG_IDEATION = new Map();
const ACTIVE_RESUME_PROPOSALS = new Set();

async function withKeyedMutex(lockMap, key, fn) {
  const normalizedKey = path.resolve(String(key || DEFAULT_STATE_PATH));
  const prev = lockMap.get(normalizedKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  lockMap.set(normalizedKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (lockMap.get(normalizedKey) === tail) {
      lockMap.delete(normalizedKey);
    }
  }
}

export function withStateMutationLock(statePath, fn) {
  return withKeyedMutex(STATE_MUTATION_LOCKS, statePath, fn);
}

function withQueueDrainLock(statePath, fn) {
  return withKeyedMutex(QUEUE_DRAIN_LOCKS, statePath, fn);
}
const SAFE_HTTP_TEST_COMMANDS = new Set([
  'npm test',
  'uv run pytest -q',
  'go test ./...',
  'cargo test',
]);

function extractMentionedTestFiles(text, repoPath = '', existingFiles = []) {
  if (typeof text !== 'string' || !text) return [];
  const existing = Array.isArray(existingFiles) ? existingFiles : [];
  const subPrefixes = Array.from(
    new Set(
      existing
        .map((f) => {
          const segs = String(f || '').split('/');
          return segs.length >= 3 ? `${segs[0]}/${segs[1]}/` : '';
        })
        .filter(Boolean),
    ),
  );
  const out = [];
  const seen = new Set();
  const re = /(?:^|[\s`'"(])([a-zA-Z0-9._/-]*(?:test|spec)[a-zA-Z0-9._/-]*\.(?:py|[cm]?[jt]sx?|go|rs))\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const clean = String(m[1] || '').trim().replace(/^\.\//, '');
    if (!clean || clean.startsWith('/') || clean.includes('..') || !isTestFilePath(clean)) continue;
    // Skip shorthand paths already covered by a full repo-relative path in candidate.files
    if (existing.some((f) => f === clean || f.endsWith(`/${clean}`))) continue;
    let resolved = clean;
    if (repoPath && !fs.existsSync(path.join(repoPath, clean))) {
      const subHit = subPrefixes.find((p) => fs.existsSync(path.join(repoPath, `${p}${clean}`)));
      if (subHit) {
        resolved = `${subHit}${clean}`;
      } else {
        const parentDir = path.dirname(clean);
        const parentExists =
          (parentDir !== '.' && fs.existsSync(path.join(repoPath, parentDir))) ||
          subPrefixes.some((p) => parentDir !== '.' && fs.existsSync(path.join(repoPath, p, parentDir)));
        if (!parentExists) continue;
      }
    }
    if (seen.has(resolved) || existing.includes(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
    if (out.length >= 6) break;
  }
  return out;
}

function listWorktreeChangedFiles(worktreePath, baseCommit = '', options = {}) {
  if (!worktreePath || !fs.existsSync(worktreePath)) return [];
  const includeOldRenames = options.includeOldRenames === true;
  const out = new Set();
  const addPath = (raw) => {
    const trimmed = String(raw || '').trim();
    if (includeOldRenames && trimmed.includes(' -> ')) {
      const [oldP, newP] = trimmed.split(' -> ');
      addPath(oldP); addPath(newP);
      return;
    }
    const clean = trimmed
      .replace(/^.* -> /, '')
      .replace(/^"|"$/g, '');
    if (!clean || clean === BRIEF_FILENAME) return;
    if (clean.endsWith('/')) {
      // Defensive expansion if git ever reports a directory entry
      try {
        const absDir = path.join(worktreePath, clean);
        const stack = [clean.replace(/\/+$/, '')];
        while (stack.length > 0 && out.size < 200) {
          const relDir = stack.pop();
          const dirFull = path.join(worktreePath, relDir);
          if (!fs.existsSync(dirFull) || !fs.statSync(dirFull).isDirectory()) continue;
          for (const ent of fs.readdirSync(dirFull, { withFileTypes: true })) {
            const childRel = `${relDir}/${ent.name}`;
            if (ent.isDirectory()) stack.push(childRel);
            else if (ent.isFile() && childRel !== BRIEF_FILENAME) out.add(childRel);
          }
        }
      } catch {
        // ignore
      }
      return;
    }
    out.add(clean);
  };
  try {
    const diffArgs = includeOldRenames ? ['diff', '--no-renames', '--name-only', baseCommit || 'HEAD'] : ['diff', '--name-only', baseCommit || 'HEAD'];
    const diffOut = runGit(worktreePath, diffArgs);
    for (const line of diffOut.split(/\r?\n/)) addPath(line);
  } catch {
    // ignore
  }
  try {
    const statusOut = runGit(worktreePath, ['status', '--porcelain', '-uall']);
    for (const line of statusOut.split(/\r?\n/)) {
      const m = line.match(/^..\s+(.+)$/);
      if (m) addPath(m[1]);
    }
  } catch {
    // ignore
  }
  try {
    const untrackedOut = runGit(worktreePath, ['ls-files', '--others', '--exclude-standard']);
    for (const line of untrackedOut.split(/\r?\n/)) addPath(line);
  } catch {
    // ignore
  }
  return Array.from(out);
}

function extractTestFilesFromCommand(cmd) {
  if (!isSafeTargetedTestCommand(cmd)) return [];
  const trimmed = cmd.trim();
  const tokens = trimmed.split(/\s+/);
  const found = tokens.filter((t) => !t.startsWith('-') && isTestFilePath(t));
  let godotPath = '';
  let godotScript = '';
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === '--path' && tokens[i + 1]) godotPath = tokens[i + 1];
    if ((tokens[i] === '-s' || tokens[i] === '--script') && tokens[i + 1]) godotScript = tokens[i + 1];
  }
  if (godotPath && godotScript.startsWith('res://')) {
    const relFromProj = godotScript.slice('res://'.length);
    const relRepo = godotPath === '.' ? relFromProj : `${godotPath.replace(/\/+$/, '')}/${relFromProj}`;
    if (isTestFilePath(relRepo) && !found.includes(relRepo)) found.push(relRepo);
  }
  return found;
}

export function resolveSafeTestCommand(
  repoRoot,
  proposalTestHint = '',
  targetedTestCommand = '',
  targetFiles = [],
) {
  if (targetedTestCommand && verifyTargetedTestCommandForRepo(repoRoot, targetedTestCommand, targetFiles)) {
    return targetedTestCommand.trim();
  }
  if (repoRoot && Array.isArray(targetFiles) && targetFiles.length > 0) {
    const targetTestFiles = Array.from(
      new Set(
        targetFiles
          .map((f) => String(f || '').trim().replace(/^\.\//, ''))
          .filter((f) => f && isTestFilePath(f)),
      ),
    );
    if (
      targetTestFiles.length > 0 &&
      targetTestFiles.every((f) => fs.existsSync(path.join(repoRoot, f)))
    ) {
      const batched = buildTargetedTestCommandsBatched(repoRoot, targetTestFiles);
      if (
        batched.commands.length === 1 &&
        targetTestFiles.every((f) => batched.coveredFiles.has(f))
      ) {
        return batched.commands[0];
      }
    }
  }
  const detected = repoRoot ? detectTestCommand(repoRoot) : '';
  if (detected && SAFE_HTTP_TEST_COMMANDS.has(detected)) return detected;
  if (proposalTestHint && SAFE_HTTP_TEST_COMMANDS.has(proposalTestHint.trim())) {
    return proposalTestHint.trim();
  }
  return '';
}

function doesFullSuiteCoverTestFile(effectiveRoot, fullSuiteCmd, relTestFile) {
  if (!fullSuiteCmd || !relTestFile) return false;
  const lang = getFileLanguageFamily(relTestFile);
  if (fullSuiteCmd === 'npm test') {
    if (lang !== 'js_ts') return false;
    // Root `npm test` only covers test files owned by the root package.json (not nested subpackages)
    if (!effectiveRoot || !fs.existsSync(effectiveRoot)) return true;
    try {
      const rootReal = fs.realpathSync(effectiveRoot);
      let dir = path.dirname(path.resolve(rootReal, relTestFile));
      for (let d = 0; d < 12; d += 1) {
        if (!dir.startsWith(rootReal)) break;
        if (fs.existsSync(path.join(dir, 'package.json'))) {
          return dir === rootReal;
        }
        if (dir === rootReal) break;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch {
      return false;
    }
    return false;
  }
  if (fullSuiteCmd === 'uv run pytest -q') return lang === 'python';
  if (fullSuiteCmd === 'go test ./...') return lang === 'go';
  if (fullSuiteCmd === 'cargo test') return lang === 'rust';
  return false;
}

/**
 * Resolves the full Silent Flush verification plan for a worktree:
 *   1. Validated targeted command(s), batching >6 test files and mixed runners so
 *      every executable changed/created test file runs even when no root suite exists.
 *   2. Repo's full safe test suite (`detectTestCommand` or safe `proposalTestHint`), when
 *      present and distinct from the targeted commands.
 *   3. `uncoveredTestFiles`: any changed/created test file in the worktree that could NOT
 *      be executed by any verified command or full suite, so Silent Flush fails closed
 *      instead of returning a false-green `ready_branch`.
 */
export function resolveVerificationPlan(
  repoRoot,
  proposalTestHint = '',
  targetedTestCommand = '',
  targetFiles = [],
  worktreePath = '',
  changedWorktreeFiles = null,
) {
  const effectiveRoot = worktreePath && fs.existsSync(worktreePath) ? worktreePath : repoRoot;
  const commands = [];
  const seen = new Set();
  const coveredFiles = new Set();
  const pushCmd = (cmd) => {
    const clean = typeof cmd === 'string' ? cmd.trim() : '';
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    commands.push(clean);
  };

  if (targetedTestCommand && verifyTargetedTestCommandForRepo(effectiveRoot, targetedTestCommand, targetFiles)) {
    pushCmd(targetedTestCommand);
    for (const f of extractTestFilesFromCommand(targetedTestCommand)) {
      coveredFiles.add(f);
    }
  } else if (effectiveRoot && Array.isArray(targetFiles) && targetFiles.length > 0) {
    // Synthesize batched verified commands covering every existing changed/created test file
    // (including >6 files and mixed runners) plus any prior covering tests.
    const existingChangedTests = targetFiles.filter(
      (f) => isTestFilePath(f) && fs.existsSync(path.join(effectiveRoot, f)),
    );
    if (existingChangedTests.length > 0) {
      const priorCmdTests = extractTestFilesFromCommand(targetedTestCommand);
      const combinedTests = Array.from(new Set([...existingChangedTests, ...priorCmdTests]));
      const batched = buildTargetedTestCommandsBatched(effectiveRoot, combinedTests);
      for (const cmd of batched.commands) pushCmd(cmd);
      for (const f of batched.coveredFiles) coveredFiles.add(f);
    }
  }

  const fullSuiteCmds = [];
  const detectedSuites = effectiveRoot
    ? detectTestCommands(effectiveRoot).filter((c) => SAFE_HTTP_TEST_COMMANDS.has(c))
    : [];
  const auditSource = Array.isArray(changedWorktreeFiles) ? changedWorktreeFiles : [];
  const changedLangs = new Set(
    auditSource.map((f) => getFileLanguageFamily(f)).filter((l) => l !== 'other'),
  );
  const suiteMatchesLang = (cmd, lang) => {
    if (cmd === 'npm test') return lang === 'js_ts';
    if (cmd === 'uv run pytest -q') return lang === 'python';
    if (cmd === 'go test ./...') return lang === 'go';
    if (cmd === 'cargo test') return lang === 'rust';
    return false;
  };
  if (detectedSuites.length > 1 && changedLangs.size > 0) {
    // Polyglot repo (e.g. package.json + Cargo.toml): run every matching root suite for changed
    // languages instead of only the first manifest (and skip unrelated suites when targeted tests ran).
    for (const suite of detectedSuites) {
      const relevant = Array.from(changedLangs).some((lang) => suiteMatchesLang(suite, lang));
      if (!relevant) continue;
      // If targeted cargo test commands already cover every changed Rust test file, still run
      // cargo test only when Rust source changed outside targeted integration tests or uncovered.
      if (suite === 'cargo test' && commands.some((c) => c.startsWith('cargo test '))) {
        const hasUncoveredRsTest = auditSource.some(
          (f) =>
            f &&
            f.endsWith('.rs') &&
            isTestFilePath(f) &&
            !coveredFiles.has(String(f).trim().replace(/^\.\//, '')),
        );
        if (!hasUncoveredRsTest) continue;
      }
      fullSuiteCmds.push(suite);
      pushCmd(suite);
    }
    if (commands.length === 0 && detectedSuites.length > 0) {
      const hasAnyUncoveredForeignLang = Array.from(changedLangs).some(
        (lang) => !detectedSuites.some((suite) => suiteMatchesLang(suite, lang)),
      );
      if (!hasAnyUncoveredForeignLang) {
        fullSuiteCmds.push(detectedSuites[0]);
        pushCmd(detectedSuites[0]);
      }
    }
  } else if (detectedSuites.length > 0) {
    fullSuiteCmds.push(detectedSuites[0]);
    pushCmd(detectedSuites[0]);
  } else if (proposalTestHint && SAFE_HTTP_TEST_COMMANDS.has(proposalTestHint.trim())) {
    const hint = proposalTestHint.trim();
    fullSuiteCmds.push(hint);
    pushCmd(hint);
  }
  const fullSuiteCmd = fullSuiteCmds[0] || '';

  // Audit: every existing changed/created test file in the worktree MUST be covered
  // by either a validated targeted batch command or a matching full suite command.
  const uncoveredTestFiles = [];
  for (const raw of auditSource) {
    const clean = String(raw || '').trim().replace(/^\.\//, '');
    if (!clean || !isTestFilePath(clean)) continue;
    // Deleted test files don't exist to run
    if (effectiveRoot && !fs.existsSync(path.join(effectiveRoot, clean))) continue;
    if (coveredFiles.has(clean)) continue;
    if (fullSuiteCmds.some((suite) => doesFullSuiteCoverTestFile(effectiveRoot, suite, clean))) continue;
    uncoveredTestFiles.push(clean);
  }

  return { commands, uncoveredTestFiles, fullSuiteCmd, fullSuiteCmds };
}

/**
 * Resolves the ordered Silent Flush verification commands for a worktree.
 */
export function resolveVerificationCommands(
  repoRoot,
  proposalTestHint = '',
  targetedTestCommand = '',
  targetFiles = [],
  worktreePath = '',
) {
  return resolveVerificationPlan(
    repoRoot,
    proposalTestHint,
    targetedTestCommand,
    targetFiles,
    worktreePath,
  ).commands;
}

function resolvePaths(options = {}) {
  return {
    statePath: options.statePath || DEFAULT_STATE_PATH,
    userConfigPath: options.userConfigPath || DEFAULT_USER_CONFIG_PATH,
    defaultsPath: options.defaultsPath,
  };
}

function authOpts(options = {}) {
  if (!options || typeof options !== 'object') return undefined;
  const out = {};
  if (typeof options.readKeychainImpl === 'function') out.readKeychainImpl = options.readKeychainImpl;
  if (typeof options.resolveAdcTokenImpl === 'function') out.resolveAdcTokenImpl = options.resolveAdcTokenImpl;
  return Object.keys(out).length > 0 ? out : undefined;
}

function scheduleFleetCleanupAndPersist(proposalId, build, config, options = {}) {
  const jobId = String(build?.fleetJobId || '').trim();
  if (!jobId) return Promise.resolve({ ok: false, skipped: true });
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  return (async () => {
    let cleanRes;
    try {
      cleanRes = await cleanupFleetBuild(build, config?.executor, options);
    } catch (err) {
      cleanRes = { ok: false, error: err?.message || 'cleanup failed' };
    }
    if (!cleanRes?.ok) {
      return cleanRes || { ok: false };
    }
    const cleanedAt = (options.now instanceof Date ? options.now : new Date()).toISOString();
    try {
      await withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now: options.now });
        const idx = fresh.state.proposals.findIndex((p) => p && p.id === proposalId);
        if (idx === -1) return;
        const curB = fresh.state.proposals[idx].build || {};
        if (curB.fleetJobId !== jobId) return;
        if (curB.fleetRemoteRetained === false && curB.fleetRemoteCleanedAt) return;
        const nextProposals = [...fresh.state.proposals];
        nextProposals[idx] = {
          ...nextProposals[idx],
          build: {
            ...curB,
            fleetRemoteRetained: false,
            fleetRemoteCleanedAt: cleanedAt,
          },
        };
        writeState({ ...fresh.state, proposals: nextProposals }, statePath);
      });
    } catch {
      // non-fatal persistence failure after remote cleanup succeeded
    }
    return { ...cleanRes, cleanedAt };
  })();
}

function schedulePendingRemoteCleanupAndPersist(proposalId, entry, config, options = {}) {
  const jobId = String(entry?.jobId || '').trim();
  if (!jobId) return Promise.resolve({ ok: false, skipped: true });
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  return (async () => {
    let cleanRes;
    try {
      cleanRes = await cleanupFleetBuild(
        { fleetJobId: jobId, fleetWorker: entry.worker || '' },
        config?.executor,
        options,
      );
    } catch (err) {
      cleanRes = { ok: false, error: err?.message || 'cleanup failed' };
    }
    if (!cleanRes?.ok) {
      return cleanRes || { ok: false };
    }
    try {
      await withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now: options.now });
        const idx = fresh.state.proposals.findIndex((p) => p && p.id === proposalId);
        if (idx === -1) return;
        const curB = fresh.state.proposals[idx].build || {};
        const prev = Array.isArray(curB.pendingRemoteCleanups) ? curB.pendingRemoteCleanups : [];
        if (!prev.some((e) => e && e.jobId === jobId)) return;
        const remaining = prev.filter((e) => e && e.jobId && e.jobId !== jobId);
        const nextProposals = [...fresh.state.proposals];
        nextProposals[idx] = {
          ...nextProposals[idx],
          build: {
            ...curB,
            pendingRemoteCleanups: remaining,
          },
        };
        writeState({ ...fresh.state, proposals: nextProposals }, statePath);
      });
    } catch {
      // non-fatal persistence update after remote cleanup succeeded
    }
    return cleanRes;
  })();
}

function loadSyncedStateAndConfig(options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const config = loadConfig({ userConfigPath, defaultsPath });
  const state = readState(statePath, options.now || new Date());
  const userRaw = readJsonSafe(userConfigPath);
  if (userRaw && (userRaw.mode === 'propose' || userRaw.mode === 'auto-budget')) {
    state.mode = userRaw.mode;
  } else if (state.mode) {
    config.mode = state.mode;
  }
  return { state, config, statePath, userConfigPath };
}

function shellQuote(value) {
  return `'${String(value || '').replace(/'/g, `'\\''`)}'`;
}

function runGit(cwd, args, timeout = 15000) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  }).trim();
}

function runGitSpawn(cwd, args, options = {}) {
  const timeout = Number(options.timeout ?? 15000);
  const maxBuffer = Number(options.maxBuffer ?? 10 * 1024 * 1024);
  const baseEnv = options.env || process.env;
  const env = {
    ...baseEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS:
      options.env && options.env.GIT_OPTIONAL_LOCKS !== undefined
        ? options.env.GIT_OPTIONAL_LOCKS
        : '0',
  };
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer,
    env,
  });
}

function isSpeculativeWorktreePath(worktreePath) {
  if (!worktreePath || typeof worktreePath !== 'string') return false;
  const resolved = path.resolve(worktreePath);
  const base = path.basename(resolved);
  const parentBase = path.basename(path.dirname(resolved));
  return parentBase === '.worktrees' && base.startsWith('spec-');
}

function resolveGitCommonDir(repoPath) {
  const raw = runGit(repoPath, ['rev-parse', '--git-common-dir']);
  return path.isAbsolute(raw) ? raw : path.resolve(repoPath, raw);
}

function resolveGitDir(repoPath) {
  const raw = runGit(repoPath, ['rev-parse', '--git-dir']);
  return path.isAbsolute(raw) ? raw : path.resolve(repoPath, raw);
}

function ensureWorktreesExcluded(gitCommonDir) {
  const infoDir = path.join(gitCommonDir, 'info');
  const excludePath = path.join(infoDir, 'exclude');
  fs.mkdirSync(infoDir, { recursive: true });
  const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const hasWorktreesRule = lines.some((line) => /^\s*\/?\.worktrees\/?\s*$/.test(line));
  const hasBriefRule = lines.some((line) => /^\s*\/?\.speculative-brief\.md\s*$/.test(line));
  const hasCrossReviewsRule = lines.some((line) => /^\s*\/?\.cross-reviews\/?\s*$/.test(line));
  const missingRules = [];
  if (!hasWorktreesRule) missingRules.push('.worktrees/');
  if (!hasBriefRule) missingRules.push(BRIEF_FILENAME);
  if (!hasCrossReviewsRule) missingRules.push('.cross-reviews/');
  if (missingRules.length > 0) {
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    fs.writeFileSync(excludePath, `${existing}${prefix}${missingRules.join('\n')}\n`, 'utf8');
  }
  return excludePath;
}

function normalizeRelRepoPath(filePath) {
  return String(filePath || '')
    .trim()
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

const GENERATED_SIDECAR_FILE_RE =
  /(?:\.import|\.tsbuildinfo|\.pyc|\.pyo)$/i;

const SECRET_FILE_BASENAME_RE =
  /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.htpasswd|\.secrets(?:\..+)?|credentials\.json|service[-_]?account[^/]*\.json|secrets\.(?:ya?ml|json|toml)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?)$/i;

const SECRET_FILE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|schema|defaults?)$/i;

const SAFE_REPO_DOTFILE_RE =
  /^(?:\.gitignore|\.gitattributes|\.gitmodules|\.editorconfig|\.nvmrc|\.node-version|\.python-version|\.tool-versions|\.eslintrc(?:\..+)?|\.prettierrc(?:\..+)?|\.prettierignore|\.eslintignore|\.stylelintrc(?:\..+)?|\.browserslistrc|\.dockerignore|\.npmignore|\.github\/.+|\.vscode\/.+)$/i;

const INLINE_SECRET_CONTENT_RE =
  /(?:-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----|\b(?:sk|rk)[-_](?:live|proj|test)[-_][A-Za-z0-9_-]{12,}|\bnpm_[A-Za-z0-9]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|[a-z][a-z0-9+.-]*:\/\/[^/\s:'"`]+:[^@\s'"`]+@|(?::_authToken|_auth|_password)\s*=\s*(?!\$\{?[A-Za-z0-9_]+\}?\s*$)\S{4,}|(?:^|\n)\s*(?:export\s+)?[A-Z0-9_.-]*(?:API_TOKEN|API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|AUTH_TOKEN|NPM_TOKEN|DB_PASSWORD|DATABASE_PASSWORD|AWS_SECRET_ACCESS_KEY|GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY)\s*=\s*(?!\$\{?[A-Za-z0-9_]+\}?["']?\s*$)['"]?[A-Za-z0-9_/+=-]{8,})/i;

const SENSITIVE_FILE_LINE_SECRET_RE =
  /(?:(?::_authToken|_auth|_password)\s*=\s*(?!\$\{?[A-Za-z0-9_]+\}?\s*$)\S+|[a-z][a-z0-9+.-]*:\/\/[^/\s:'"`]+:[^@\s'"`]+@|^\s*(?:export\s+)?[A-Z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH|CREDENTIAL|PRIVATE)[A-Z0-9_.-]*\s*=\s*(?!\$\{?[A-Za-z0-9_]+\}?["']?\s*$)(?!["']?(?:true|false|null|none|changeme|placeholder|example|your[_-][a-z0-9_-]+|xxx+)["']?\s*$)['"]?[^\s'"#]{4,})/i;

function isGeneratedSidecarFile(filePath) {
  const rel = normalizeRelRepoPath(filePath);
  if (!rel) return false;
  return GENERATED_SIDECAR_FILE_RE.test(rel);
}

function isSecretOrSensitiveFile(filePath) {
  const rel = normalizeRelRepoPath(filePath);
  if (!rel) return false;
  const base = path.basename(rel);
  if (SAFE_ENV_TEMPLATE_RE.test(base)) return false;
  if (SECRET_FILE_BASENAME_RE.test(base)) return true;
  if (SECRET_FILE_EXT_RE.test(base)) return true;
  return false;
}

function isUnexpectedUntrackedDotfile(filePath) {
  const rel = normalizeRelRepoPath(filePath);
  if (!rel || rel === BRIEF_FILENAME) return false;
  if (SAFE_REPO_DOTFILE_RE.test(rel)) return false;
  return rel.split('/').some((seg) => seg.startsWith('.') && seg.length > 1);
}

function fileContainsLikelySecret(worktreePath, relPath) {
  if (!isPathStrictlyInside(worktreePath, relPath)) return false;
  const abs = path.resolve(worktreePath, relPath);
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size === 0 || stat.size > 512 * 1024) return false;
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return false;
    return INLINE_SECRET_CONTENT_RE.test(buf.toString('utf8'));
  } catch {
    return false;
  }
}

function isDisallowedSpecFile(filePath) {
  const rel = normalizeRelRepoPath(filePath);
  if (!rel) return false;
  if (rel === BRIEF_FILENAME || rel.endsWith(`/${BRIEF_FILENAME}`)) return true;
  if (rel === '.worktrees' || rel.startsWith('.worktrees/')) return true;
  return isEphemeralRepoFile(rel);
}

function fileExistsInGitRef(worktreePath, ref, relPath) {
  const cleanRef = String(ref || '').trim();
  const cleanPath = normalizeRelRepoPath(relPath);
  if (!cleanRef || !cleanPath) return false;
  const res = runGitSpawn(worktreePath, ['cat-file', '-e', `${cleanRef}:${cleanPath}`]);
  return res.status === 0;
}

function findAddedSecretFilesInUnifiedDiff(diffText) {
  if (!diffText) return [];
  const hits = new Set();
  let currentFile = '';
  for (const line of String(diffText).split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      currentFile = m ? normalizeRelRepoPath(m[2]) : '';
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const body = line.slice(1);
    const isSensitive = Boolean(currentFile && isSecretOrSensitiveFile(currentFile));
    if (
      currentFile &&
      (INLINE_SECRET_CONTENT_RE.test(body) || (isSensitive && SENSITIVE_FILE_LINE_SECRET_RE.test(body)))
    ) {
      hits.add(currentFile);
    }
  }
  return Array.from(hits);
}

function restoreOutOfScopeGeneratedSidecars(worktreePath, targetFiles = []) {
  const targetSet = new Set(
    (Array.isArray(targetFiles) ? targetFiles : []).map((f) => normalizeRelRepoPath(f)).filter(Boolean),
  );
  const snap = snapshotWorktreeDirtyState(worktreePath);
  if (!snap.ok || snap.trackedPaths.size === 0) return [];
  const toRestore = [];
  for (const rel of snap.trackedPaths) {
    const norm = normalizeRelRepoPath(rel);
    if (!norm || targetSet.has(norm)) continue;
    if (isGeneratedSidecarFile(norm)) {
      toRestore.push(rel);
    }
  }
  const restored = [];
  for (let i = 0; i < toRestore.length; i += 50) {
    const chunk = toRestore.slice(i, i + 50);
    const res = runGitSpawn(worktreePath, ['checkout', 'HEAD', '--', ...chunk]);
    if (res.status === 0) {
      restored.push(...chunk);
    } else {
      const fb = runGitSpawn(worktreePath, ['checkout', '--', ...chunk]);
      if (fb.status === 0) restored.push(...chunk);
    }
  }
  return restored;
}

function detectInProgressGitOp(worktreePath) {
  let gitDir = '';
  try {
    gitDir = resolveGitDir(worktreePath);
  } catch {
    return '';
  }
  if (gitDir) {
    if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) return 'merge';
    if (
      fs.existsSync(path.join(gitDir, 'REBASE_HEAD')) ||
      fs.existsSync(path.join(gitDir, 'rebase-merge')) ||
      fs.existsSync(path.join(gitDir, 'rebase-apply'))
    ) {
      return 'rebase';
    }
    if (fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
    if (fs.existsSync(path.join(gitDir, 'BISECT_LOG'))) return 'bisect';
  }
  const unmerged = runGitSpawn(worktreePath, ['ls-files', '-u']);
  if (unmerged.status === 0 && String(unmerged.stdout || '').trim().length > 0) {
    return 'unmerged_conflicts';
  }
  return '';
}

function parsePorcelainZ(stdout) {
  const trackedPaths = new Set();
  const untrackedPaths = new Set();
  const unmergedPaths = new Set();
  const allEntries = [];
  if (!stdout) return { trackedPaths, untrackedPaths, unmergedPaths, allEntries };
  const tokens = String(stdout).split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const rec = tokens[i];
    if (!rec || rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    const filePath = rec.slice(3);
    const isRenameOrCopy = x === 'R' || x === 'C' || y === 'R' || y === 'C';
    const origPath = isRenameOrCopy && i + 1 < tokens.length ? tokens[++i] : '';
    allEntries.push({ status: `${x}${y}`, path: filePath, origPath });
    if (x === '?' && y === '?') {
      if (filePath && filePath !== BRIEF_FILENAME) untrackedPaths.add(filePath);
    } else if (
      x === 'U' ||
      y === 'U' ||
      (x === 'A' && y === 'A') ||
      (x === 'D' && y === 'D')
    ) {
      if (filePath) unmergedPaths.add(filePath);
    } else {
      if (filePath && filePath !== BRIEF_FILENAME) trackedPaths.add(filePath);
      if (origPath && origPath !== BRIEF_FILENAME) trackedPaths.add(origPath);
    }
  }
  return { trackedPaths, untrackedPaths, unmergedPaths, allEntries };
}

function snapshotWorktreeDirtyState(worktreePath) {
  const res = runGitSpawn(worktreePath, ['status', '--porcelain=v1', '-z', '-uall']);
  if (res.status !== 0) {
    return {
      ok: false,
      trackedPaths: new Set(),
      untrackedPaths: new Set(),
      unmergedPaths: new Set(),
      allEntries: [],
    };
  }
  const parsed = parsePorcelainZ(res.stdout || '');
  return { ok: true, ...parsed };
}

function isPathStrictlyInside(rootDir, relPath) {
  if (!rootDir || !relPath) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  if (resolvedTarget === resolvedRoot) return false;
  return resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

function safeRemoveWorktreeRelPath(worktreePath, relPath) {
  if (!relPath || relPath === BRIEF_FILENAME) return false;
  if (!isPathStrictlyInside(worktreePath, relPath)) return false;
  const abs = path.resolve(worktreePath, relPath);
  try {
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { recursive: true, force: true });
      return true;
    }
  } catch {
    // ignore best-effort cleanup failures
  }
  return false;
}

function cleanupTestSideEffects(worktreePath, preSnapshot) {
  if (!preSnapshot || !preSnapshot.ok) return { restoredTracked: [], removedUntracked: [] };
  const post = snapshotWorktreeDirtyState(worktreePath);
  if (!post.ok) return { restoredTracked: [], removedUntracked: [] };

  const toRestoreTracked = [];
  for (const rel of post.trackedPaths) {
    if (!preSnapshot.trackedPaths.has(rel) && !preSnapshot.untrackedPaths.has(rel)) {
      toRestoreTracked.push(rel);
    }
  }

  const restoredTracked = [];
  if (toRestoreTracked.length > 0) {
    for (let i = 0; i < toRestoreTracked.length; i += 50) {
      const chunk = toRestoreTracked.slice(i, i + 50);
      const checkout = runGitSpawn(worktreePath, ['checkout', 'HEAD', '--', ...chunk]);
      if (checkout.status === 0) {
        restoredTracked.push(...chunk);
      } else {
        const fallback = runGitSpawn(worktreePath, ['checkout', '--', ...chunk]);
        if (fallback.status === 0) restoredTracked.push(...chunk);
      }
    }
  }

  const removedUntracked = [];
  for (const rel of post.untrackedPaths) {
    if (
      rel !== BRIEF_FILENAME &&
      !preSnapshot.untrackedPaths.has(rel) &&
      !preSnapshot.trackedPaths.has(rel)
    ) {
      if (safeRemoveWorktreeRelPath(worktreePath, rel)) {
        removedUntracked.push(rel);
      }
    }
  }

  return { restoredTracked, removedUntracked };
}

function hasAddedConflictMarkersInUnifiedDiff(diffText) {
  if (!diffText) return false;
  for (const line of String(diffText).split(/\r?\n/)) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const body = line.slice(1);
    if (/^<{7}(?:\s|$)/.test(body) || /^>{7}(?:\s|$)/.test(body)) {
      return true;
    }
  }
  return false;
}

function countCommittedDiffLines(worktreePath, diffRange) {
  const res = runGitSpawn(worktreePath, ['diff', '--numstat', diffRange]);
  if (res.status !== 0) return 0;
  let total = 0;
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const filePath = normalizeRelRepoPath(parts[2]);
    if (filePath === BRIEF_FILENAME) continue;
    const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
    const deleted = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
    total += added + deleted;
  }
  return total;
}

function checkDryRunMergeability(cwd, targetRef, headCommit) {
  if (!targetRef || !headCommit) {
    return { mergeable: null, conflictFiles: [] };
  }
  const res = runGitSpawn(cwd, ['merge-tree', '--write-tree', '--name-only', targetRef, headCommit]);
  if (res.status === 0) {
    return { mergeable: true, conflictFiles: [] };
  }
  if (res.status === 1) {
    const lines = String(res.stdout || '').split(/\r?\n/);
    const conflictFiles = [];
    const seen = new Set();
    let idx = 0;
    if (lines.length > 0 && /^[0-9a-f]{40,64}$/i.test(lines[0].trim())) {
      idx = 1;
    }
    for (; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (line.trim() === '') break;
      const clean = line.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        conflictFiles.push(clean);
      }
    }
    if (conflictFiles.length === 0) {
      for (const line of lines) {
        const m = line.match(/Merge conflict in (.+)$/);
        if (m && m[1] && !seen.has(m[1].trim())) {
          seen.add(m[1].trim());
          conflictFiles.push(m[1].trim());
        }
      }
    }
    return { mergeable: false, conflictFiles };
  }
  // Safe fallback for Git < 2.38 where `--write-tree` is not supported
  const errText = `${res.stderr || ''}\n${res.stdout || ''}`;
  if (/unknown option|usage:\s*git merge-tree/i.test(errText)) {
    const mb = runGitSpawn(cwd, ['merge-base', targetRef, headCommit]);
    if (mb.status === 0 && String(mb.stdout || '').trim()) {
      const mergeBase = String(mb.stdout || '').trim();
      const legacy = runGitSpawn(cwd, ['merge-tree', mergeBase, targetRef, headCommit]);
      if (legacy.status === 0) {
        const out = String(legacy.stdout || '');
        const hasConflict = /^(?:changed in both|added in both|\+<{7}\s)/m.test(out);
        if (!hasConflict) return { mergeable: true, conflictFiles: [] };
        const conflictFiles = [];
        const seen = new Set();
        for (const m of out.matchAll(/^\s*(?:base|our|their)\s+\d+\s+[0-9a-f]+\s+(.+)$/gm)) {
          const f = m[1].trim();
          if (f && !seen.has(f)) {
            seen.add(f);
            conflictFiles.push(f);
          }
        }
        return { mergeable: false, conflictFiles };
      }
    }
  }
  return { mergeable: null, conflictFiles: [] };
}

function hasGitConfigValue(cwd, key) {
  const res = runGitSpawn(cwd, ['config', '--get', key]);
  return res.status === 0 && String(res.stdout || '').trim().length > 0;
}

/**
 * Performs a read-only clean-to-merge readiness inspection on a speculative git worktree.
 */
export function inspectWorktreeMergeReadiness(worktreePath, options = {}) {
  const baseResult = {
    clean: false,
    workingTreeClean: false,
    commitsAhead: 0,
    headCommit: '',
    branch: String(options.branch || '').trim(),
    baseBranch: String(options.baseBranch || '').trim().replace(/^refs\/heads\//, ''),
    baseTip: '',
    committedDiffLines: 0,
    mergeable: null,
    conflictFiles: [],
    disallowedFiles: [],
    sensitiveFiles: [],
    hasConflictMarkers: false,
    inProgressGitOp: '',
    reason: '',
  };

  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      ...baseResult,
      reason: `Worktree does not exist on disk: ${worktreePath || '(empty)'}`,
    };
  }

  let repoRoot = String(options.repoRoot || '').trim();
  let headBranch = '';
  let headCommit = '';
  try {
    headBranch = runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    headCommit = runGit(worktreePath, ['rev-parse', 'HEAD']);
    if (!repoRoot) {
      const commonDir = resolveGitCommonDir(worktreePath);
      repoRoot = path.dirname(commonDir);
    }
  } catch (err) {
    return {
      ...baseResult,
      reason: `Unable to inspect git worktree: ${err?.message || err}`,
    };
  }

  const expectedBranch = String(options.branch || '').trim();
  const branch = headBranch && headBranch !== 'HEAD' ? headBranch : expectedBranch;
  const baseBranch = baseResult.baseBranch;
  const baseCommit = String(options.baseCommit || '').trim();
  const inProgressGitOp = detectInProgressGitOp(worktreePath);

  const statusSnap = snapshotWorktreeDirtyState(worktreePath);
  const workingTreeClean = statusSnap.ok && statusSnap.allEntries.length === 0;

  let targetRef = '';
  let baseTip = '';
  if (baseBranch && repoRoot && branchExists(repoRoot, baseBranch)) {
    targetRef = `refs/heads/${baseBranch}`;
    try {
      baseTip = runGit(repoRoot, ['rev-parse', targetRef]);
    } catch {
      baseTip = '';
    }
  } else if (baseCommit) {
    targetRef = baseCommit;
    baseTip = baseCommit;
  }

  const diffBase = baseCommit || targetRef;
  let commitsAhead = 0;
  if (diffBase) {
    const revRes = runGitSpawn(worktreePath, ['rev-list', '--count', `${diffBase}..HEAD`]);
    if (revRes.status === 0) {
      commitsAhead = Number(String(revRes.stdout || '').trim()) || 0;
    }
  }

  const disallowedSet = new Set();
  const newlyAddedSensitiveSet = new Set();
  const inlineSecretSet = new Set();
  const lsBrief = runGitSpawn(worktreePath, ['ls-files', '--', BRIEF_FILENAME]);
  if (lsBrief.status === 0 && String(lsBrief.stdout || '').trim()) {
    disallowedSet.add(BRIEF_FILENAME);
  }
  let hasChangedFileEntries = false;
  if (diffBase && commitsAhead > 0) {
    const nameOnly = runGitSpawn(worktreePath, ['diff', '--no-renames', '--name-only', '-z', `${diffBase}..HEAD`]);
    if (nameOnly.status === 0 && nameOnly.stdout) {
      for (const rawPath of String(nameOnly.stdout).split('\0')) {
        const cleanPath = normalizeRelRepoPath(rawPath);
        if (cleanPath) {
          if (cleanPath !== BRIEF_FILENAME) hasChangedFileEntries = true;
          if (isDisallowedSpecFile(cleanPath)) {
            disallowedSet.add(cleanPath);
          }
        }
      }
    }
    // Only treat sensitive filenames (e.g. .env, .npmrc, *.key) as sensitive when newly added
    // (including via rename, thanks to `--no-renames`) relative to baseCommit; edits to
    // already-tracked repo dotfiles are scanned for inline secrets below.
    const addedOnly = runGitSpawn(worktreePath, [
      'diff',
      '--no-renames',
      '--diff-filter=A',
      '--name-only',
      '-z',
      `${diffBase}..HEAD`,
    ]);
    if (addedOnly.status === 0 && addedOnly.stdout) {
      for (const rawPath of String(addedOnly.stdout).split('\0')) {
        const cleanPath = normalizeRelRepoPath(rawPath);
        if (cleanPath && isSecretOrSensitiveFile(cleanPath)) {
          newlyAddedSensitiveSet.add(cleanPath);
        }
      }
    }
  }
  const disallowedFiles = Array.from(disallowedSet);

  let hasConflictMarkers = false;
  let committedDiffLines = 0;
  if (diffBase && commitsAhead > 0) {
    committedDiffLines = countCommittedDiffLines(worktreePath, `${diffBase}..HEAD`);
    const unified = runGitSpawn(worktreePath, ['diff', '--no-color', '--unified=0', `${diffBase}..HEAD`]);
    if (unified.status === 0 && unified.stdout) {
      hasConflictMarkers = hasAddedConflictMarkersInUnifiedDiff(unified.stdout);
      for (const secretFile of findAddedSecretFilesInUnifiedDiff(unified.stdout)) {
        inlineSecretSet.add(secretFile);
      }
    }
  }
  const sensitiveFiles = Array.from(new Set([...newlyAddedSensitiveSet, ...inlineSecretSet]));

  const mergeCheck =
    targetRef && headCommit
      ? checkDryRunMergeability(repoRoot || worktreePath, targetRef, headCommit)
      : { mergeable: null, conflictFiles: [] };

  const hasMaxDiffCap =
    options.maxDiffLines !== undefined &&
    options.maxDiffLines !== null &&
    Number.isFinite(Number(options.maxDiffLines)) &&
    Number(options.maxDiffLines) >= 1;
  const maxDiffLines = hasMaxDiffCap ? Math.round(Number(options.maxDiffLines)) : null;

  let reason = '';
  let diffCapExceeded = false;
  if (inProgressGitOp) {
    reason = `Worktree has an in-progress git ${inProgressGitOp}`;
  } else if (headBranch === 'HEAD' || !headBranch) {
    reason = 'Worktree is in detached HEAD state and cannot merge cleanly as a branch';
  } else if (expectedBranch && headBranch !== expectedBranch) {
    reason = `Worktree checked out "${headBranch}" instead of expected branch "${expectedBranch}"`;
  } else if (!workingTreeClean) {
    const sample = statusSnap.allEntries
      .slice(0, 4)
      .map((e) => e.path)
      .filter(Boolean)
      .join(', ');
    reason = `Working tree is not clean (${statusSnap.allEntries.length} uncommitted item${statusSnap.allEntries.length === 1 ? '' : 's'}${sample ? `: ${sample}` : ''})`;
  } else if (commitsAhead < 1) {
    reason = `Branch "${branch}" has 0 commits ahead of ${baseBranch || 'base commit'}`;
  } else if (disallowedFiles.length > 0) {
    reason = `Branch commits disallowed or ephemeral file(s): ${disallowedFiles.slice(0, 4).join(', ')}`;
  } else if (sensitiveFiles.length > 0) {
    const parts = [];
    if (newlyAddedSensitiveSet.size > 0) {
      parts.push(`newly added sensitive file(s): ${Array.from(newlyAddedSensitiveSet).slice(0, 4).join(', ')}`);
    }
    if (inlineSecretSet.size > 0) {
      parts.push(`added inline secrets in: ${Array.from(inlineSecretSet).slice(0, 4).join(', ')}`);
    }
    reason = `Branch contains ${parts.join('; ')}`;
  } else if (hasConflictMarkers) {
    reason = 'Committed diff contains unresolved git conflict markers';
  } else if (committedDiffLines === 0 && !hasChangedFileEntries && options.allowEmptyDiff !== true) {
    reason = 'Committed diff is empty (0 changed lines)';
  } else if (mergeCheck.mergeable === false) {
    const targetName = baseBranch || 'base';
    const sample = mergeCheck.conflictFiles.slice(0, 4).join(', ');
    reason = `Branch conflicts when merging into ${targetName}${sample ? ` (${sample})` : ''}`;
  } else if (maxDiffLines !== null && committedDiffLines > maxDiffLines) {
    diffCapExceeded = true;
    reason = `Committed diff size (${committedDiffLines} lines) exceeded maxDiffLines cap (${maxDiffLines})`;
  }

  const clean = !reason;
  const targetLabel = baseBranch || 'base';
  return {
    clean,
    workingTreeClean,
    commitsAhead,
    headCommit,
    branch,
    baseBranch,
    baseTip,
    committedDiffLines,
    diffCapExceeded,
    mergeable: mergeCheck.mergeable,
    conflictFiles: mergeCheck.conflictFiles,
    disallowedFiles,
    sensitiveFiles,
    hasConflictMarkers,
    inProgressGitOp,
    reason: clean
      ? `Clean to merge into ${targetLabel} (${commitsAhead} commit${commitsAhead === 1 ? '' : 's'}, ${headCommit.slice(0, 7)})`
      : reason,
  };
}

function branchExists(repoRoot, branch) {
  const res = spawnSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: repoRoot,
    stdio: 'ignore',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return res.status === 0;
}

function isAccessibleGitRepo(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string' || !fs.existsSync(repoRoot)) return false;
  const res = spawnSync('git', ['rev-parse', '--git-dir'], {
    cwd: repoRoot,
    stdio: 'ignore',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return res.status === 0;
}

function isCommitMergedIntoTarget(repoRoot, sha, baseBranch = '') {
  const cleanSha = String(sha || '').trim();
  if (!repoRoot || !cleanSha || !/^[0-9a-f]{7,40}$/i.test(cleanSha)) {
    return { merged: false, targetLabel: '' };
  }
  const baseRefName = String(baseBranch || '').trim().replace(/^refs\/heads\//, '');
  const targets = [];
  if (baseRefName && branchExists(repoRoot, baseRefName)) {
    targets.push({ ref: `refs/heads/${baseRefName}`, label: baseRefName });
  }
  targets.push({ ref: 'HEAD', label: baseRefName || 'current branch' });
  for (const target of targets) {
    const res = spawnSync('git', ['merge-base', '--is-ancestor', cleanSha, target.ref], {
      cwd: repoRoot,
      stdio: 'ignore',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    if (res.status === 0) {
      return { merged: true, targetLabel: target.label };
    }
  }
  return { merged: false, targetLabel: '' };
}

/**
 * Detects `ready_branch` proposals whose local git branch AND worktree directory
 * are both gone from an accessible repository. When the branch commit is already
 * merged into its base branch or HEAD, credits it as `adopted`; otherwise expires it.
 * Never touches proposals lacking `build.branch` or whose repository root is inaccessible.
 */
export function pruneOrphanedReadyBranches(state, options = {}) {
  const proposals = Array.isArray(state?.proposals) ? state.proposals : [];
  const repoAccessibleCache = new Map();
  const orphanedEntries = [];
  for (const p of proposals) {
    if (!p || p.status !== 'ready_branch') continue;
    const branch = typeof p.build?.branch === 'string' ? p.build.branch.trim() : '';
    if (!branch) continue;
    const repoRoot = String(p.build?.repoRoot || p.repoPath || '').trim();
    if (!repoRoot) continue;
    const resolvedRepo = path.resolve(repoRoot);
    if (!repoAccessibleCache.has(resolvedRepo)) {
      repoAccessibleCache.set(resolvedRepo, isAccessibleGitRepo(resolvedRepo));
    }
    if (!repoAccessibleCache.get(resolvedRepo)) continue;
    const hasBranch = branchExists(resolvedRepo, branch);
    const worktreePath =
      typeof p.build?.worktreePath === 'string' ? p.build.worktreePath.trim() : '';
    const hasWorktree = Boolean(worktreePath && fs.existsSync(worktreePath));
    if (hasBranch || hasWorktree) continue;
    const headSha = p.build?.mergeReadiness?.headCommit || p.build?.headCommit || '';
    const mergeInfo = isCommitMergedIntoTarget(resolvedRepo, headSha, p.build?.baseBranch || '');
    orphanedEntries.push({
      id: p.id,
      outcome: mergeInfo.merged ? 'adopted' : 'expired',
      reason: mergeInfo.merged
        ? `Ready branch "${branch}" was already merged into ${mergeInfo.targetLabel} and removed locally.`
        : `Ready branch "${branch}" and its worktree no longer exist in repository.`,
    });
  }
  if (orphanedEntries.length === 0) {
    return {
      state,
      prunedIds: [],
      prunedCount: 0,
      adoptedIds: [],
      adoptedCount: 0,
      expiredIds: [],
      expiredCount: 0,
    };
  }
  return pruneOrphanedReadyBranchesInState(state, orphanedEntries, { now: options.now });
}

/**
 * Deterministic zero-LLM git merge-rot audit for `ready_branch` proposals.
 * Runs read-only `git merge-tree` against the live base branch and counts `commitsBehind`.
 * Clean branches whose base moved (`commitsBehind > 0`, `mergeable === true`) stay valid;
 * only real merge conflicts or already-merged branches are flagged.
 */
export function auditReadyBranchMergeRot(state, options = {}) {
  const proposals = Array.isArray(state?.proposals) ? state.proposals : [];
  const repoAccessibleCache = new Map();
  const rotEntries = [];
  let cleanCount = 0;
  let conflictedCount = 0;
  let alreadyMergedCount = 0;

  for (const p of proposals) {
    if (!p || p.status !== 'ready_branch') continue;
    const branch = typeof p.build?.branch === 'string' ? p.build.branch.trim() : '';
    if (!branch) continue;
    const repoRoot = String(p.build?.repoRoot || p.repoPath || '').trim();
    if (!repoRoot) continue;
    const resolvedRepo = path.resolve(repoRoot);
    if (!repoAccessibleCache.has(resolvedRepo)) {
      repoAccessibleCache.set(resolvedRepo, isAccessibleGitRepo(resolvedRepo));
    }
    if (!repoAccessibleCache.get(resolvedRepo)) continue;
    if (!branchExists(resolvedRepo, branch)) continue;

    const headRes = runGitSpawn(resolvedRepo, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    const headCommit =
      headRes.status === 0
        ? String(headRes.stdout || '').trim()
        : String(p.build?.mergeReadiness?.headCommit || p.build?.headCommit || '').trim();
    if (!headCommit) continue;

    const rawBase = String(p.build?.baseBranch || p.build?.mergeReadiness?.baseBranch || '').trim().replace(/^refs\/heads\//, '');
    let targetBranch = rawBase;
    let targetRef = rawBase && branchExists(resolvedRepo, rawBase) ? `refs/heads/${rawBase}` : '';
    if (!targetRef) {
      for (const fallback of ['main', 'master']) {
        if (branchExists(resolvedRepo, fallback)) {
          targetBranch = fallback;
          targetRef = `refs/heads/${fallback}`;
          break;
        }
      }
    }
    if (!targetRef) {
      targetRef = 'HEAD';
      targetBranch = rawBase || 'HEAD';
    }
    const baseTipRes = runGitSpawn(resolvedRepo, ['rev-parse', '--verify', targetRef]);
    const baseTip = baseTipRes.status === 0 ? String(baseTipRes.stdout || '').trim() : '';
    if (!baseTip) continue;

    let commitsBehind = 0;
    const behindRes = runGitSpawn(resolvedRepo, ['rev-list', '--count', `${headCommit}..${baseTip}`]);
    if (behindRes.status === 0) {
      const parsedBehind = Number(String(behindRes.stdout || '').trim());
      if (Number.isFinite(parsedBehind) && parsedBehind >= 0) {
        commitsBehind = Math.round(parsedBehind);
      }
    }

    const mergeInfo = isCommitMergedIntoTarget(resolvedRepo, headCommit, targetBranch);
    if (mergeInfo.merged) {
      alreadyMergedCount += 1;
      rotEntries.push({
        id: p.id,
        status: 'already_merged',
        commitsBehind,
        conflictFiles: [],
        baseBranch: targetBranch,
        baseTip,
      });
      continue;
    }

    const dry = checkDryRunMergeability(resolvedRepo, baseTip, headCommit);
    const rotStatus =
      dry.mergeable === true ? 'clean' : dry.mergeable === false ? 'conflicted' : 'unknown';
    if (rotStatus === 'clean') cleanCount += 1;
    else if (rotStatus === 'conflicted') conflictedCount += 1;
    rotEntries.push({
      id: p.id,
      status: rotStatus,
      commitsBehind,
      conflictFiles: dry.conflictFiles || [],
      baseBranch: targetBranch,
      baseTip,
    });
  }

  if (rotEntries.length === 0) {
    return {
      state,
      checkedCount: 0,
      cleanCount: 0,
      conflictedCount: 0,
      alreadyMergedCount: 0,
      updatedCount: 0,
      changed: false,
    };
  }
  const applied = updateReadyBranchMergeRotInState(state, rotEntries, { now: options.now });
  return {
    state: applied.state,
    checkedCount: rotEntries.length,
    cleanCount,
    conflictedCount,
    alreadyMergedCount,
    updatedCount: applied.updatedCount,
    changed: applied.changed,
  };
}

function formatRotSweepSummary({
  expiredProposedCount = 0,
  expiredStaleCount = 0,
  archivedBranchCount = 0,
  prunedReadyCount = 0,
  expiredDiscardBlocksCount = 0,
  readyCheckedCount = 0,
  conflictedReadyCount = 0,
  alreadyMergedReadyCount = 0,
} = {}) {
  const parts = [];
  if (expiredProposedCount > 0 || expiredStaleCount > 0) {
    const expBits = [];
    if (expiredProposedCount > 0) {
      expBits.push(`${expiredProposedCount} proposal${expiredProposedCount === 1 ? '' : 's'}`);
    }
    if (expiredStaleCount > 0) {
      expBits.push(`${expiredStaleCount} stale item${expiredStaleCount === 1 ? '' : 's'}`);
    }
    parts.push(`Expired ${expBits.join(' and ')}`);
  }
  if (archivedBranchCount > 0) {
    parts.push(`Archived ${archivedBranchCount} deleted-branch idea${archivedBranchCount === 1 ? '' : 's'}`);
  }
  if (prunedReadyCount > 0) {
    parts.push(`Pruned ${prunedReadyCount} missing ready branch${prunedReadyCount === 1 ? '' : 'es'}`);
  }
  if (expiredDiscardBlocksCount > 0) {
    parts.push(`Cleared ${expiredDiscardBlocksCount} old feedback block${expiredDiscardBlocksCount === 1 ? '' : 's'}`);
  }
  if (conflictedReadyCount > 0) {
    parts.push(`${conflictedReadyCount} ready branch${conflictedReadyCount === 1 ? ' has' : 'es have'} merge conflicts`);
  }
  if (alreadyMergedReadyCount > 0) {
    parts.push(`${alreadyMergedReadyCount} ready branch${alreadyMergedReadyCount === 1 ? '' : 'es'} already merged`);
  }
  if (parts.length === 0) {
    if (readyCheckedCount > 0) {
      return `Checked ${readyCheckedCount} ready branch${readyCheckedCount === 1 ? '' : 'es'} (all clean)`;
    }
    return 'All clear — nothing to clean';
  }
  return parts.join(' · ');
}

function applyRotSweepToState(curState, config, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  let nextState = curState;
  let changed = false;

  let archivedBranchCount = 0;
  if (options.checkDeletedBranches !== false) {
    const liveBranchesByRepo = new Map();
    const repoPaths = new Set();
    for (const p of nextState.proposals || []) {
      if (p && p.status === 'proposed' && p.branchContext && p.repoPath) {
        repoPaths.add(path.resolve(p.repoPath));
      }
    }
    for (const repoPath of repoPaths) {
      if (!isAccessibleGitRepo(repoPath)) continue;
      const branches = listLiveGitBranches(repoPath);
      if (branches && branches.size > 0) {
        liveBranchesByRepo.set(repoPath, branches);
      }
    }
    if (liveBranchesByRepo.size > 0) {
      const archived = archiveDeletedBranchProposals(nextState, liveBranchesByRepo, { now });
      if (archived.archivedIds.length > 0) {
        nextState = archived.state;
        archivedBranchCount = archived.archivedIds.length;
        changed = true;
      }
    }
  }

  let prunedReadyCount = 0;
  if (options.checkDeletedBranches !== false) {
    const orphanRes = pruneOrphanedReadyBranches(nextState, { now });
    if (orphanRes.prunedCount > 0) {
      nextState = orphanRes.state;
      prunedReadyCount = orphanRes.prunedCount;
      changed = true;
    }
  }

  let readyCheckedCount = 0;
  let conflictedReadyCount = 0;
  let alreadyMergedReadyCount = 0;
  if (options.checkMergeRot !== false) {
    const rotRes = auditReadyBranchMergeRot(nextState, { now });
    readyCheckedCount = rotRes.checkedCount;
    conflictedReadyCount = rotRes.conflictedCount;
    alreadyMergedReadyCount = rotRes.alreadyMergedCount;
    if (rotRes.changed) {
      nextState = rotRes.state;
      changed = true;
    } else if (rotRes.checkedCount > 0) {
      nextState = rotRes.state;
    }
  }

  const proposalTtlHours = config.harvester?.proposalTtlHours ?? 48;
  const staleTtlHours = config.harvester?.staleTtlHours ?? 24;
  const ttlRes = expireStaleProposals(nextState, {
    ttlHours: proposalTtlHours,
    staleTtlHours,
    now,
  });
  const expiredProposedCount = ttlRes.expiredProposedCount || 0;
  const expiredStaleCount = ttlRes.expiredStaleCount || 0;
  const expiredCount = ttlRes.expiredCount || 0;
  if (expiredCount > 0) {
    nextState = ttlRes.state;
    changed = true;
  }

  const discardBlockTtlHours = config.harvester?.discardBlockTtlHours ?? 72;
  const blockRes = expireOldDiscardBlocks(nextState, {
    ttlHours: discardBlockTtlHours,
    now,
  });
  const expiredDiscardBlocksCount = blockRes.expiredBlockCount || 0;
  const expiredDiscardItemsCount = blockRes.expiredItemCount || 0;
  if (expiredDiscardBlocksCount > 0) {
    nextState = blockRes.state;
    changed = true;
  }

  const summary = formatRotSweepSummary({
    expiredProposedCount,
    expiredStaleCount,
    archivedBranchCount,
    prunedReadyCount,
    expiredDiscardBlocksCount,
    readyCheckedCount,
    conflictedReadyCount,
    alreadyMergedReadyCount,
  });

  return {
    state: nextState,
    changed,
    archivedBranchCount,
    prunedReadyCount,
    readyCheckedCount,
    conflictedReadyCount,
    alreadyMergedReadyCount,
    expiredProposedCount,
    expiredStaleCount,
    expiredCount,
    expiredDiscardBlocksCount,
    expiredDiscardItemsCount,
    summary,
  };
}

/**
 * Deterministic zero-LLM proposal rot & staleness sweep:
 *  1. Archives `proposed` items whose target `branchContext` was deleted/merged.
 *  2. Prunes orphaned `ready_branch` entries and audits remaining ready branches for merge conflicts.
 *  3. Expires unpinned `proposed` items past `proposalTtlHours` (anchored on latest validity check)
 *     and `stale` items past `staleTtlHours`.
 *  4. Auto-dismisses unanswered `discardBlocks` older than `discardBlockTtlHours` (non-destructively).
 * Never consumes AGY quota or Gemini API calls, and never discards valid ideas merely because files moved.
 */
export async function runProposalRotSweep(options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const force = options.force !== false;

  const res = await withStateMutationLock(statePath, () =>
    withStateFileLock(statePath, () => {
      const latest = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    if (!force) {
      const rotRaw = Number(latest.config.harvester?.rotSweepMinutes ?? 5);
      const rotIntervalMin = Number.isFinite(rotRaw) ? Math.max(0, Math.min(180, Math.round(rotRaw))) : 5;
      const lastRotMs = latest.state.lastRotSweepAt ? Date.parse(latest.state.lastRotSweepAt) : 0;
      const notDue =
        rotIntervalMin <= 0 ||
        (Number.isFinite(lastRotMs) && lastRotMs > 0 && nowMs - lastRotMs < rotIntervalMin * 60_000);
      if (notDue) {
        return {
          skipped: true,
          saved: latest.state,
          config: latest.config,
          changed: false,
          archivedBranchCount: 0,
          prunedReadyCount: 0,
          readyCheckedCount: 0,
          conflictedReadyCount: 0,
          alreadyMergedReadyCount: 0,
          expiredProposedCount: 0,
          expiredStaleCount: 0,
          expiredCount: 0,
          expiredDiscardBlocksCount: 0,
          expiredDiscardItemsCount: 0,
          summary: latest.state.lastRotSweepSummary || 'All clear — nothing to clean',
        };
      }
    }
    const sweep = applyRotSweepToState(latest.state, latest.config, {
      now,
      checkDeletedBranches: options.checkDeletedBranches,
      checkMergeRot: options.checkMergeRot,
    });
    let sweptState = sweep.state;
    let sweptChanged = Boolean(sweep.changed);
    let sweptSummary = sweep.summary;
    let federatedClosureRes = null;
    if (options.reconcileFederated !== false) {
      try {
        federatedClosureRes = reconcileFederatedClosure({
          state: sweptState,
          config: latest.config,
          now,
          writeBackMarkdown: options.writeBackMarkdown,
        });
        if (federatedClosureRes?.ok && federatedClosureRes.state) {
          sweptState = federatedClosureRes.state;
          if (federatedClosureRes.changed) sweptChanged = true;
          if (federatedClosureRes.closedCount > 0) {
            sweptSummary = sweptSummary
              ? `${sweptSummary} · ${federatedClosureRes.summary}`
              : federatedClosureRes.summary;
          }
        }
      } catch {
        // non-fatal during background rot sweep
      }
    }
    const shouldPersist = sweptChanged || options.persistTimestamp !== false;
    let saved = sweptState;
    if (shouldPersist) {
      saved = writeState(
        {
          ...sweptState,
          lastRotSweepAt: nowIso,
          lastRotSweepSummary: sweptSummary,
        },
        statePath,
      );
    }

    return {
      skipped: false,
      saved,
      config: latest.config,
      ...sweep,
      changed: sweptChanged,
      summary: sweptSummary,
      federatedClosedCount: federatedClosureRes?.closedCount || 0,
    };
    }),
  );

  return {
    ok: true,
    skipped: Boolean(res.skipped),
    changed: res.changed,
    archivedBranchCount: res.archivedBranchCount,
    prunedReadyCount: res.prunedReadyCount,
    readyCheckedCount: res.readyCheckedCount,
    conflictedReadyCount: res.conflictedReadyCount,
    alreadyMergedReadyCount: res.alreadyMergedReadyCount,
    expiredProposedCount: res.expiredProposedCount,
    expiredStaleCount: res.expiredStaleCount,
    expiredCount: res.expiredCount,
    expiredDiscardBlocksCount: res.expiredDiscardBlocksCount,
    expiredDiscardItemsCount: res.expiredDiscardItemsCount,
    summary: res.summary,
    state: res.saved,
    config: res.config,
    view: buildViewPayload(res.saved, res.config, options.env, { ...authOpts(options), now }),
  };
}

/**
 * Removes an isolated `.worktrees/spec-*` worktree and its `spec/*` branch.
 * Refuses to touch anything outside `.worktrees/spec-*`.
 */
export function removeSpeculativeWorktree(repoRoot, worktreePath, branch = '') {
  if (!isSpeculativeWorktreePath(worktreePath)) {
    return { removed: false, reason: 'Refused: path is not an isolated .worktrees/spec-* directory.' };
  }
  const resolvedWorktree = path.resolve(worktreePath);
  let targetRepo = repoRoot;
  if (!targetRepo && fs.existsSync(resolvedWorktree)) {
    try {
      const commonDir = resolveGitCommonDir(resolvedWorktree);
      targetRepo = path.dirname(commonDir);
    } catch {
      targetRepo = path.dirname(path.dirname(resolvedWorktree));
    }
  }

  let removedWorktree = false;
  if (targetRepo && fs.existsSync(targetRepo)) {
    if (fs.existsSync(resolvedWorktree)) {
      const rm = spawnSync('git', ['worktree', 'remove', '--force', resolvedWorktree], {
        cwd: targetRepo,
        encoding: 'utf8',
        timeout: 15000,
      });
      removedWorktree = rm.status === 0;
    }
    if (fs.existsSync(resolvedWorktree)) {
      fs.rmSync(resolvedWorktree, { recursive: true, force: true });
      removedWorktree = true;
    }
    spawnSync('git', ['worktree', 'prune'], { cwd: targetRepo, stdio: 'ignore', timeout: 10000 });
    if (branch && branch.startsWith('spec/')) {
      spawnSync('git', ['branch', '-D', branch], { cwd: targetRepo, stdio: 'ignore', timeout: 10000 });
    }
  } else if (fs.existsSync(resolvedWorktree)) {
    fs.rmSync(resolvedWorktree, { recursive: true, force: true });
    removedWorktree = true;
  }

  return { removed: removedWorktree };
}

/**
 * Creates an isolated git worktree at `<repo>/.worktrees/spec-<slug>` on branch `spec/<slug>`.
 * Ensures `.worktrees/` is in `<gitCommonDir>/info/exclude` without touching `.gitignore`.
 * Never mutates the primary checkout.
 */
export function createSpeculativeWorktree(repoPath, slug, options = {}) {
  if (!repoPath || !fs.existsSync(repoPath)) {
    throw new Error(`Repository path does not exist: ${repoPath || '(empty)'}`);
  }
  let repoRoot;
  try {
    repoRoot = runGit(repoPath, ['rev-parse', '--show-toplevel']);
  } catch (err) {
    throw new Error(`Not a git repository: ${repoPath} (${err?.message || err})`);
  }

  const gitCommonDir = resolveGitCommonDir(repoRoot);
  ensureWorktreesExcluded(gitCommonDir);

  const requestedBase = typeof options.baseRef === 'string'
    ? options.baseRef.trim().replace(/^refs\/heads\//, '')
    : '';
  const hasValidBaseBranch =
    Boolean(requestedBase) &&
    !/[\s~^:?*[\]\\]/.test(requestedBase) &&
    branchExists(repoRoot, requestedBase);
  const startPoint = hasValidBaseBranch ? `refs/heads/${requestedBase}` : 'HEAD';
  const baseBranch = hasValidBaseBranch
    ? requestedBase
    : runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const baseCommit = runGit(repoRoot, ['rev-parse', startPoint]);
  const cleanSlug = slugify(slug || 'branch');
  const worktreesDir = path.join(repoRoot, '.worktrees');
  fs.mkdirSync(worktreesDir, { recursive: true });

  let suffix = '';
  let candidateSlug = cleanSlug;
  let worktreePath = path.join(worktreesDir, `spec-${candidateSlug}`);
  let branch = `spec/${candidateSlug}`;
  for (let i = 2; i <= 50; i += 1) {
    if (!fs.existsSync(worktreePath) && !branchExists(repoRoot, branch)) break;
    suffix = `-${i}`;
    candidateSlug = `${cleanSlug.slice(0, Math.max(8, 36 - suffix.length))}${suffix}`;
    worktreePath = path.join(worktreesDir, `spec-${candidateSlug}`);
    branch = `spec/${candidateSlug}`;
  }

  if (fs.existsSync(worktreePath) || branchExists(repoRoot, branch)) {
    throw new Error(`Unable to allocate unique speculative worktree for slug "${cleanSlug}"`);
  }

  runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, startPoint], 30000);
  return {
    repoRoot,
    worktreePath,
    branch,
    baseBranch,
    baseCommit,
  };
}

function countChangedLines(worktreePath, baseCommit = '') {
  const diffRef = baseCommit || 'HEAD';
  let trackedLines = 0;
  try {
    const numstat = runGit(worktreePath, ['diff', '--numstat', diffRef]);
    if (numstat) {
      for (const line of numstat.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        if (parts[2] === BRIEF_FILENAME) continue;
        const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
        const deleted = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
        trackedLines += added + deleted;
      }
    }
  } catch {
    // Fallback to HEAD if baseCommit is unreachable
    if (baseCommit) {
      return countChangedLines(worktreePath, '');
    }
  }

  let untrackedLines = 0;
  try {
    const untrackedRaw = runGit(worktreePath, ['ls-files', '--others', '--exclude-standard']);
    const untrackedFiles = untrackedRaw
      ? untrackedRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [];
    for (const rel of untrackedFiles) {
      if (rel === BRIEF_FILENAME) continue;
      const abs = path.join(worktreePath, rel);
      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size === 0) continue;
        if (stat.size > 2_000_000) {
          untrackedLines += 10000;
          continue;
        }
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue; // skip binary files
        const text = buf.toString('utf8');
        const lines = text.endsWith('\n')
          ? text.slice(0, -1).split(/\r?\n/).length
          : text.split(/\r?\n/).length;
        untrackedLines += lines;
      } catch {
        // ignore unreadable files
      }
    }
  } catch {
    // ignore
  }

  return trackedLines + untrackedLines;
}

function normalizeMaxDiffLines(value, fallback = SIZE_TIER_MAX_DIFF_LINES.S) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= 1) return Math.round(n);
  const fb = Number(fallback);
  return Number.isFinite(fb) && fb >= 1 ? Math.round(fb) : SIZE_TIER_MAX_DIFF_LINES.S;
}

function resolveProposalMaxDiffLines(proposal, options = {}) {
  const tierCap = resolveMaxDiffLinesForSize(proposal, SIZE_TIER_MAX_DIFF_LINES.S);
  if (options.maxDiffLines !== undefined) {
    return normalizeMaxDiffLines(options.maxDiffLines, tierCap);
  }
  return tierCap;
}

function flushWorktreeResult(repoRoot, worktreePath, branch, fields) {
  const cleanup = removeSpeculativeWorktree(repoRoot, worktreePath, branch);
  return {
    ok: false,
    outcome: 'flushed_red',
    ...fields,
    flushed: cleanup.removed,
  };
}

function collectWorktreeChangedLineRanges(worktreePath, baseCommit = '', side = 'old') {
  const ranges = new Map(), res = runGitSpawn(worktreePath, ['diff', '--no-renames', '--no-color', '--unified=0', baseCommit || 'HEAD']);
  if (res.status !== 0 || !res.stdout) return ranges;
  let oldF = '', curF = '';
  const re = side === 'new' ? /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/ : /^@@ -(\d+)(?:,(\d+))? \+/;
  for (const line of String(res.stdout).split(/\r?\n/)) {
    if (line.startsWith('--- ')) { const r = line.slice(4).trim(); oldF = r === '/dev/null' ? '' : normalizeRelRepoPath(r.replace(/^a\//, '')); }
    else if (line.startsWith('+++ ')) { const r = line.slice(4).trim(); curF = r === '/dev/null' ? oldF : normalizeRelRepoPath(r.replace(/^b\//, '')); }
    else if (curF && line.startsWith('@@ ')) {
      const m = line.match(re); if (!m) continue;
      const s = Number(m[1]), c = m[2] === undefined ? 1 : Number(m[2]);
      if (Number.isFinite(s) && s >= 0) (ranges.get(curF) || ranges.set(curF, []).get(curF)).push(c > 0 ? [s, s + c - 1] : [s + 0.5, s + 0.5]);
    }
  }
  return ranges;
}

const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

function execGitSafe(cwd, args, timeout = 5000) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    return { ok: true, stdout: String(stdout || '').trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

/**
 * Deterministically detects whether a speculative branch's commits have already been
 * merged externally into its base branch (e.g. via branch ancestor check, recorded
 * headCommit ancestor check, or merge commit log matching `--grep=<branch>`).
 */
export function detectAlreadyMergedSpecBranch(
  repoRoot,
  branch,
  baseBranch,
  baseCommit = '',
  proposalTitle = '',
  options = {},
) {
  const empty = { merged: false, method: '', baseBranch: '', mergeCommit: '', reason: '' };
  const cleanRepo = String(repoRoot || '').trim();
  if (!cleanRepo || !fs.existsSync(cleanRepo)) return empty;
  try {
    if (!fs.statSync(cleanRepo).isDirectory()) return empty;
  } catch {
    return empty;
  }

  const inside = execGitSafe(cleanRepo, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout !== 'true') return empty;

  const cleanBranch = String(branch || '').trim().replace(/^refs\/heads\//, '');
  if (cleanBranch.startsWith('-')) return empty;

  let targetBaseLabel = String(baseBranch || '').trim().replace(/^refs\/heads\//, '');
  if (targetBaseLabel.startsWith('-')) targetBaseLabel = '';
  let targetBaseRef = '';
  if (targetBaseLabel) {
    const verifyBase = execGitSafe(cleanRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${targetBaseLabel}`]);
    if (verifyBase.ok && verifyBase.stdout) {
      targetBaseRef = `refs/heads/${targetBaseLabel}`;
    } else {
      const verifyRaw = execGitSafe(cleanRepo, ['rev-parse', '--verify', '--quiet', `${targetBaseLabel}^{commit}`]);
      if (verifyRaw.ok && verifyRaw.stdout) {
        targetBaseRef = targetBaseLabel;
      }
    }
  }
  if (!targetBaseRef) {
    const curHead = execGitSafe(cleanRepo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (curHead.ok && curHead.stdout && curHead.stdout !== 'HEAD') {
      targetBaseLabel = curHead.stdout;
      targetBaseRef = `refs/heads/${curHead.stdout}`;
    } else {
      const headSha = execGitSafe(cleanRepo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      if (!headSha.ok || !headSha.stdout) return empty;
      targetBaseLabel = 'HEAD';
      targetBaseRef = 'HEAD';
    }
  }

  const rawBaseCommit = String(baseCommit || '').trim();
  let validBaseCommit = '';
  if (GIT_SHA_RE.test(rawBaseCommit)) {
    const verifyBaseCommit = execGitSafe(cleanRepo, ['rev-parse', '--verify', '--quiet', `${rawBaseCommit}^{commit}`]);
    if (verifyBaseCommit.ok && verifyBaseCommit.stdout) {
      validBaseCommit = verifyBaseCommit.stdout;
    }
  }

  const rawHeadCommit = String((typeof options === 'string' ? options : options?.headCommit) || '').trim();
  let validHeadCommit = '';
  if (GIT_SHA_RE.test(rawHeadCommit)) {
    const verifyHeadCommit = execGitSafe(cleanRepo, ['rev-parse', '--verify', '--quiet', `${rawHeadCommit}^{commit}`]);
    if (verifyHeadCommit.ok && verifyHeadCommit.stdout) {
      validHeadCommit = verifyHeadCommit.stdout;
    }
  }

  // (a) Branch ref still exists and is an ancestor of baseBranch with >= 1 commit beyond baseCommit
  if (cleanBranch) {
    const branchRefRes = execGitSafe(cleanRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${cleanBranch}`]);
    if (branchRefRes.ok && branchRefRes.stdout) {
      const branchSha = branchRefRes.stdout;
      const anc = execGitSafe(cleanRepo, ['merge-base', '--is-ancestor', branchSha, targetBaseRef]);
      if (anc.ok) {
        let commitsAhead = 0;
        if (validBaseCommit) {
          if (branchSha !== validBaseCommit) {
            const cnt = execGitSafe(cleanRepo, ['rev-list', '--count', `${validBaseCommit}..${branchSha}`]);
            commitsAhead = cnt.ok ? Number(cnt.stdout) || 0 : 0;
          }
        } else {
          const baseShaRes = execGitSafe(cleanRepo, ['rev-parse', '--verify', '--quiet', targetBaseRef]);
          if (baseShaRes.ok && baseShaRes.stdout && branchSha !== baseShaRes.stdout) {
            commitsAhead = 1;
          }
        }
        if (commitsAhead > 0) {
          return {
            merged: true,
            method: 'branch_ancestor',
            baseBranch: targetBaseLabel,
            mergeCommit: branchSha,
            reason: `Branch ${cleanBranch} is already merged into ${targetBaseLabel} (${commitsAhead} commit${commitsAhead === 1 ? '' : 's'}).`,
          };
        }
      }
    }
  }

  // (c) Recorded build.headCommit is an ancestor of baseBranch after baseCommit
  if (validHeadCommit) {
    const anc = execGitSafe(cleanRepo, ['merge-base', '--is-ancestor', validHeadCommit, targetBaseRef]);
    if (anc.ok) {
      let commitsAhead = 1;
      if (validBaseCommit) {
        if (validHeadCommit === validBaseCommit) {
          commitsAhead = 0;
        } else {
          const cnt = execGitSafe(cleanRepo, ['rev-list', '--count', `${validBaseCommit}..${validHeadCommit}`]);
          commitsAhead = cnt.ok ? Number(cnt.stdout) || 0 : 0;
        }
      }
      if (commitsAhead > 0) {
        return {
          merged: true,
          method: 'head_commit_ancestor',
          baseBranch: targetBaseLabel,
          mergeCommit: validHeadCommit,
          reason: `Recorded commit ${validHeadCommit.slice(0, 7)} is already merged into ${targetBaseLabel}.`,
        };
      }
    }
  }

  // (b) git log <baseCommit>..<baseBranch> --grep=<branch> --oneline -n 3
  if (cleanBranch) {
    const logArgs = validBaseCommit
      ? ['log', `${validBaseCommit}..${targetBaseRef}`, `--grep=${cleanBranch}`, '--fixed-strings', '--oneline', '-n', '3']
      : ['log', targetBaseRef, `--grep=${cleanBranch}`, '--fixed-strings', '--oneline', '-n', '3'];
    const logRes = execGitSafe(cleanRepo, logArgs);
    if (logRes.ok && logRes.stdout) {
      const firstLine = logRes.stdout.split(/\r?\n/).find((l) => l.trim());
      if (firstLine) {
        const sha = firstLine.trim().split(/\s+/)[0] || '';
        return {
          merged: true,
          method: 'merge_log_grep',
          baseBranch: targetBaseLabel,
          mergeCommit: sha,
          reason: `Merge commit for ${cleanBranch} found on ${targetBaseLabel} (${sha}).`,
        };
      }
    }
  }

  return empty;
}

function reconcileExternallyMergedProposalInState(state, proposalId, mergeInfo, now = new Date()) {
  const nowIso = (now instanceof Date ? now : new Date()).toISOString();
  const prop = state.proposals.find((p) => p.id === proposalId);
  if (!prop || TERMINAL_STATUSES.has(prop.status)) {
    return { state, proposal: prop || null, reconciled: false, verifyReason: '' };
  }
  const baseBranchLabel = String(mergeInfo?.baseBranch || prop.build?.baseBranch || 'main')
    .trim()
    .replace(/^refs\/heads\//, '');
  const verifyReason = `Branch commits already merged into ${baseBranchLabel}; reconciled as adopted.`;
  const resolved = resolveProposalOutcome(state, proposalId, 'adopted', {
    reason: verifyReason,
    now,
    merged: true,
    alreadyMergedExternally: true,
    mergedIntoBranch: baseBranchLabel,
    mergeCommit: mergeInfo?.mergeCommit || '',
  });
  const nextProposals = resolved.state.proposals.map((p) =>
    p.id === proposalId
      ? {
          ...p,
          build: {
            ...(p.build || {}),
            merged: true,
            alreadyMergedExternally: true,
            mergedAt: nowIso,
            mergedIntoBranch: baseBranchLabel,
            ...(mergeInfo?.mergeCommit ? { mergeCommit: mergeInfo.mergeCommit } : {}),
            verifyReason,
            recoveryState: '',
            reconcileSawRestart: false,
            holdKind: '',
            autoVerifyStatus: '',
            autoVerifyDeferredReason: '',
            lastVerifyOutcome: 'adopted',
            lastVerifyAt: nowIso,
          },
        }
      : p,
  );
  const nextState = { ...resolved.state, proposals: nextProposals };
  const updated = nextProposals.find((p) => p.id === proposalId) || null;
  return { state: nextState, proposal: updated, reconciled: true, verifyReason };
}

function prepareWorktreeVerification(worktreePath, options = {}) {
  const ideaSize = normalizeIdeaSize(options.ideaSize) || '';
  const defaultCap = ideaSize ? resolveMaxDiffLinesForSize(ideaSize) : SIZE_TIER_MAX_DIFF_LINES.S;
  const baseMaxDiffLines = normalizeMaxDiffLines(options.maxDiffLines, defaultCap);
  let maxDiffLines = baseMaxDiffLines;
  const rawCommands = Array.isArray(options.testCommands)
    ? options.testCommands
    : typeof options.testCommand === 'string' && options.testCommand.trim()
      ? [options.testCommand]
      : [];
  const testCommands = rawCommands
    .map((c) => (typeof c === 'string' ? c.trim() : ''))
    .filter(Boolean);
  const hasSlowPolyglotRunner = testCommands.some(
    (c) => c.startsWith('cargo test') || c.includes('run-godot-bounded') || c.startsWith('godot '),
  );
  const testTimeoutMs = Number(options.testTimeoutMs ?? (hasSlowPolyglotRunner ? 240000 : 120000));
  const preserveOnFailure = options.preserveOnFailure === true;

  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      earlyResult: {
        ok: false,
        outcome: 'flushed_red',
        reason: `Worktree does not exist: ${worktreePath || '(empty)'}`,
        diffLines: 0,
        maxDiffLines,
        flushed: false,
      },
    };
  }

  let repoRoot = options.repoRoot || '';
  let branch = options.branch || '';
  let headBranch = '';
  try {
    headBranch = runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!branch && headBranch && headBranch !== 'HEAD') {
      branch = headBranch;
    }
    const commonDir = resolveGitCommonDir(worktreePath);
    if (!repoRoot) {
      repoRoot = path.dirname(commonDir);
    }
    ensureWorktreesExcluded(commonDir);
  } catch {
    // best-effort discovery
  }

  const inProgressGitOp = detectInProgressGitOp(worktreePath);
  if (inProgressGitOp) {
    if (preserveOnFailure) {
      return {
        earlyResult: {
          ok: false,
          outcome: 'needs_attention',
          holdKind: 'merge_conflict',
          reason: `Worktree has an in-progress git ${inProgressGitOp} and needs review; worktree preserved.`,
          diffLines: 0,
          maxDiffLines,
          flushed: false,
        },
      };
    }
    return {
      earlyResult: flushWorktreeResult(repoRoot, worktreePath, branch, {
        reason: `Worktree has an in-progress git ${inProgressGitOp} and cannot merge cleanly; flushed worktree.`,
        diffLines: 0,
        maxDiffLines,
      }),
    };
  }

  if (headBranch === 'HEAD') {
    if (preserveOnFailure) {
      return {
        earlyResult: {
          ok: false,
          outcome: 'needs_attention',
          holdKind: 'verification_failed',
          reason: 'Worktree is in detached HEAD state and needs review; worktree preserved.',
          diffLines: 0,
          maxDiffLines,
          flushed: false,
        },
      };
    }
    return {
      earlyResult: flushWorktreeResult(repoRoot, worktreePath, branch, {
        reason: 'Worktree is in detached HEAD state and cannot merge cleanly; flushed worktree.',
        diffLines: 0,
        maxDiffLines,
      }),
    };
  }

  const baseCommit = String(options.baseCommit || '').trim();
  const baseBranch = String(options.baseBranch || '').trim().replace(/^refs\/heads\//, '');
  const targetFiles = Array.isArray(options.targetFiles) ? options.targetFiles : [];

  // Restore out-of-scope tracked generated sidecar files (e.g. Godot *.import dirtied by builder's
  // own test run) BEFORE measuring diffLines so a 1-line fix is never flushed by sidecar noise.
  restoreOutOfScopeGeneratedSidecars(worktreePath, targetFiles);

  const diffLines = countChangedLines(worktreePath, baseCommit);
  const changedFiles = listWorktreeChangedFiles(worktreePath, baseCommit, { includeOldRenames: true });
  const hasAnyFileChanges = diffLines > 0 || changedFiles.length > 0;
  if (!hasAnyFileChanges && options.allowEmptyDiff !== true) {
    return {
      earlyResult: {
        ok: false,
        outcome: 'empty_diff',
        reason:
          'No code changes in this branch yet (0 lines changed). Wait for the builder or make edits in the worktree before verifying.',
        diffLines: 0,
        maxDiffLines,
        flushed: false,
      },
    };
  }
  let structuralRisk = null;
  if (options.astRiskGate !== false) {
    const astRoot = getAstGraphStatus(worktreePath).available ? worktreePath : (repoRoot && getAstGraphStatus(repoRoot).available ? repoRoot : '');
    if (astRoot) {
      structuralRisk = evaluateBuildStructuralRisk(astRoot, changedFiles, { baseMaxDiffLines, worktreePath, changedLineRanges: collectWorktreeChangedLineRanges(worktreePath, baseCommit, astRoot === worktreePath ? 'new' : 'old'), noCache: true });
      if (structuralRisk) {
        maxDiffLines =
          options.ignoreAstRiskCap === true
            ? Math.max(baseMaxDiffLines, structuralRisk.effectiveMaxDiffLines)
            : structuralRisk.effectiveMaxDiffLines;
      }
    }
  }
  if (structuralRisk?.blocked) {
    if (preserveOnFailure) {
      return {
        earlyResult: {
          ok: false,
          outcome: 'needs_attention',
          holdKind: 'ast_risk_blocked',
          reason: `${structuralRisk.reason}; worktree preserved for review. Add covering tests before verifying.`,
          diffLines,
          maxDiffLines,
          baseMaxDiffLines,
          flushed: false,
          structuralRisk,
        },
      };
    }
    return { earlyResult: flushWorktreeResult(repoRoot, worktreePath, branch, { reason: `${structuralRisk.reason}; flushed worktree.`, diffLines, maxDiffLines, structuralRisk }) };
  }
  const ignoreDiffCap = options.ignoreDiffCap === true;
  if (ignoreDiffCap) {
    maxDiffLines = Math.max(maxDiffLines, baseMaxDiffLines, diffLines);
  }
  let diffCapHoldKind = '';
  if (diffLines > maxDiffLines) {
    diffCapHoldKind =
      structuralRisk && diffLines <= baseMaxDiffLines
        ? 'ast_risk_cap'
        : 'diff_cap';
  }
  if (
    diffCapHoldKind &&
    (options.flushOnDiffCap === true ||
      (diffCapHoldKind === 'ast_risk_cap' && options.flushOnRiskCap === true))
  ) {
    const capDesc = structuralRisk
      ? `risk-weighted cap (${maxDiffLines}, base=${baseMaxDiffLines}, risk=${structuralRisk.riskLevel})`
      : `maxDiffLines cap (${maxDiffLines})`;
    return {
      earlyResult: flushWorktreeResult(repoRoot, worktreePath, branch, {
        reason: `Diff size (${diffLines} lines) exceeded ${capDesc}; flushed worktree.`,
        diffLines,
        maxDiffLines,
        ...(structuralRisk ? { structuralRisk } : {}),
      }),
    };
  }

  const uncoveredTestFiles = Array.isArray(options.uncoveredTestFiles)
    ? options.uncoveredTestFiles.filter(Boolean)
    : [];
  if (uncoveredTestFiles.length > 0 && options.ignoreUncoveredTests !== true) {
    if (options.flushOnUncoveredTests === true) {
      return {
        earlyResult: flushWorktreeResult(repoRoot, worktreePath, branch, {
          reason: `Verification failed closed: changed test file(s) could not be safely executed (${uncoveredTestFiles.slice(0, 4).join(', ')}); flushed worktree.`,
          diffLines,
          maxDiffLines,
          testExitCode: 1,
          testOutput: '',
        }),
      };
    }
    return {
      earlyResult: {
        ok: false,
        outcome: 'needs_attention',
        holdKind: 'uncovered_tests',
        reason: `Changed test file(s) could not be automatically executed (${uncoveredTestFiles.slice(0, 4).join(', ')}); worktree preserved — run tests manually or click Verify anyway.`,
        uncoveredTestFiles,
        diffLines,
        maxDiffLines,
        baseMaxDiffLines,
        testExitCode: null,
        testOutput: '',
        flushed: false,
      },
    };
  }

  const preSnapshot = snapshotWorktreeDirtyState(worktreePath);
  return {
    earlyResult: null,
    ctx: {
      repoRoot,
      branch,
      baseBranch,
      baseCommit,
      baseMaxDiffLines,
      maxDiffLines,
      diffCapHoldKind,
      ideaSize,
      ignoreDiffCap,
      ignoredUncoveredTestsCount:
        options.ignoreUncoveredTests === true ? uncoveredTestFiles.length : 0,
      preserveOnFailure,
      testCommands,
      testTimeoutMs,
      diffLines,
      preSnapshot,
      targetFiles,
      structuralRisk,
    },
  };
}

function finalizeWorktreeAfterTests(worktreePath, ctx, options, testMeta) {
  const {
    repoRoot,
    branch,
    baseBranch,
    baseCommit,
    baseMaxDiffLines,
    maxDiffLines,
    diffCapHoldKind,
    ideaSize,
    ignoreDiffCap,
    ignoredUncoveredTestsCount,
    preserveOnFailure,
    testCommands,
    diffLines,
    preSnapshot,
    targetFiles,
    structuralRisk,
  } = ctx;
  const { testExitCode, testOutput } = testMeta;

  if (testCommands.length > 0) {
    cleanupTestSideEffects(worktreePath, preSnapshot);
  }
  restoreOutOfScopeGeneratedSidecars(worktreePath, targetFiles);

  let snap = snapshotWorktreeDirtyState(worktreePath);
  if (snap.unmergedPaths.size > 0) {
    if (preserveOnFailure) {
      return {
        ok: false,
        outcome: 'needs_attention',
        holdKind: 'merge_conflict',
        reason: `Worktree has unresolved merge conflicts (${Array.from(snap.unmergedPaths).slice(0, 4).join(', ')}); worktree preserved for review.`,
        diffLines,
        maxDiffLines,
        testExitCode,
        testOutput,
        flushed: false,
      };
    }
    return flushWorktreeResult(repoRoot, worktreePath, branch, {
      reason: `Worktree has unresolved merge conflicts (${Array.from(snap.unmergedPaths).slice(0, 4).join(', ')}); flushed worktree.`,
      diffLines,
      maxDiffLines,
      testExitCode,
      testOutput,
    });
  }

  let autoCommitted = false;
  const isDirty = snap.allEntries.length > 0;
  if (isDirty) {
    if (options.autoCommit === false) {
      const sample = snap.allEntries
        .slice(0, 4)
        .map((e) => e.path)
        .filter(Boolean)
        .join(', ');
      return flushWorktreeResult(repoRoot, worktreePath, branch, {
        reason: `Worktree has uncommitted changes (${snap.allEntries.length} item${snap.allEntries.length === 1 ? '' : 's'}${sample ? `: ${sample}` : ''}) and autoCommit is disabled; flushed worktree.`,
        diffLines,
        maxDiffLines,
        testExitCode,
        testOutput,
      });
    }

    // Remove untracked ephemeral junk (e.g. .DS_Store, .ast-graph/) safely inside the worktree
    // (preserve .cross-reviews/ audit bundles, which are excluded via .git/info/exclude and never staged).
    for (const rel of Array.from(snap.untrackedPaths)) {
      const normRel = normalizeRelRepoPath(rel);
      if (normRel === '.cross-reviews' || normRel.startsWith('.cross-reviews/')) continue;
      if (isEphemeralRepoFile(rel)) {
        safeRemoveWorktreeRelPath(worktreePath, rel);
      }
    }

    snap = snapshotWorktreeDirtyState(worktreePath);

    // Reject if any tracked/staged disallowed or ephemeral file is modified
    const disallowedTracked = [];
    for (const entry of snap.allEntries) {
      if (entry.status === '??') continue;
      if (isDisallowedSpecFile(entry.path)) disallowedTracked.push(entry.path);
    }
    const lsBrief = runGitSpawn(worktreePath, ['ls-files', '--', BRIEF_FILENAME]);
    if (lsBrief.status === 0 && String(lsBrief.stdout || '').trim() && !disallowedTracked.includes(BRIEF_FILENAME)) {
      disallowedTracked.push(BRIEF_FILENAME);
    }
    if (disallowedTracked.length > 0) {
      return flushWorktreeResult(repoRoot, worktreePath, branch, {
        reason: `Worktree tracks disallowed or ephemeral file(s) (${disallowedTracked.slice(0, 4).join(', ')}); flushed worktree.`,
        diffLines,
        maxDiffLines,
        testExitCode,
        testOutput,
      });
    }

    // Fail closed WITHOUT deleting the worktree if untracked/newly-added sensitive files,
    // unexpected dotfiles, or inline secrets in tracked diffs are present.
    const sensitiveSet = new Set();
    const baseRefForExistence = baseCommit || 'HEAD';
    for (const rel of snap.untrackedPaths) {
      if (
        isSecretOrSensitiveFile(rel) ||
        isUnexpectedUntrackedDotfile(rel) ||
        fileContainsLikelySecret(worktreePath, rel)
      ) {
        sensitiveSet.add(rel);
      }
    }
    for (const entry of snap.allEntries) {
      if (entry.status === '??') continue;
      const norm = normalizeRelRepoPath(entry.path);
      if (
        norm &&
        isSecretOrSensitiveFile(norm) &&
        !fileExistsInGitRef(worktreePath, baseRefForExistence, norm)
      ) {
        sensitiveSet.add(norm);
      }
    }
    const dirtyDiff = runGitSpawn(worktreePath, ['diff', '--no-color', '--unified=0', 'HEAD']);
    if (dirtyDiff.status === 0 && dirtyDiff.stdout) {
      for (const secretFile of findAddedSecretFilesInUnifiedDiff(dirtyDiff.stdout)) {
        sensitiveSet.add(secretFile);
      }
    }
    const sensitiveFiles = Array.from(sensitiveSet);
    if (sensitiveFiles.length > 0) {
      const sample = sensitiveFiles.slice(0, 4).join(', ');
      const reason = `Refused to auto-commit sensitive file(s) or inline secrets (${sample}); worktree preserved for review.`;
      return {
        ok: false,
        outcome: 'needs_attention',
        holdKind: 'sensitive',
        reason,
        diffLines,
        maxDiffLines,
        testExitCode,
        testOutput,
        flushed: false,
        mergeReadiness: {
          clean: false,
          workingTreeClean: false,
          commitsAhead: 0,
          headCommit: '',
          branch,
          baseBranch,
          baseTip: '',
          committedDiffLines: 0,
          mergeable: null,
          conflictFiles: [],
          disallowedFiles: [],
          sensitiveFiles,
          hasConflictMarkers: false,
          inProgressGitOp: '',
          autoCommitted: false,
          reason,
        },
      };
    }

    // If tests passed and there are no sensitive/disallowed files, hold oversized diffs for
    // review before auto-committing so the developer can trim or click Verify anyway.
    if (diffCapHoldKind) {
      const sizeLabel = ideaSize ? `${ideaSize} ` : 'base ';
      const testsRan = testCommands.length;
      const reason =
        diffCapHoldKind === 'ast_risk_cap'
          ? `${testsRan > 0 ? 'Tests passed, and diff' : 'Diff'} size (${diffLines} lines) is within ${sizeLabel}cap (${baseMaxDiffLines}) but exceeded AST risk-weighted cap (${maxDiffLines}, risk=${structuralRisk?.riskLevel || 'high'}); worktree preserved for review. Trim the diff or click Verify anyway.`
          : `${testsRan > 0 ? 'Tests passed, but diff' : 'Diff'} size (${diffLines} lines) exceeded ${sizeLabel}cap (${maxDiffLines}); worktree preserved for review. Trim the diff or click Verify anyway.`;
      return {
        ok: false,
        outcome: 'needs_attention',
        holdKind: diffCapHoldKind,
        reason,
        diffLines,
        maxDiffLines,
        baseMaxDiffLines,
        testExitCode,
        testOutput,
        testsRan,
        flushed: false,
        ...(structuralRisk ? { structuralRisk } : {}),
      };
    }

    // Stage only vetted paths (explicitly excluding .speculative-brief.md, ephemeral files,
    // sensitive files, and out-of-scope generated sidecars) instead of blind `git add -A`.
    const pathsToStage = [];
    const seenStage = new Set();
    for (const entry of snap.allEntries) {
      for (const p of [entry.path, entry.origPath]) {
        const cleanP = String(p || '').trim();
        if (!cleanP || seenStage.has(cleanP)) continue;
        if (cleanP === BRIEF_FILENAME || isDisallowedSpecFile(cleanP)) continue;
        seenStage.add(cleanP);
        pathsToStage.push(cleanP);
      }
    }

    if (pathsToStage.length > 0) {
      try {
        ensureWorktreesExcluded(resolveGitCommonDir(worktreePath));
      } catch {
        // best-effort
      }
      for (let i = 0; i < pathsToStage.length; i += 50) {
        const chunk = pathsToStage.slice(i, i + 50);
        const addRes = runGitSpawn(worktreePath, ['add', '-A', '--', ...chunk]);
        if (addRes.status !== 0) {
          const errText = `${addRes.stderr || ''}\n${addRes.stdout || ''}`.trim().slice(0, 200);
          if (preserveOnFailure && /index\.lock/i.test(errText)) {
            return {
              ok: false,
              outcome: 'needs_attention',
              holdKind: 'git_index_locked',
              reason: `Worktree git index was locked while staging changes${errText ? ` (${errText})` : ''}; worktree preserved — wait for the active git operation or click Clear lock.`,
              diffLines,
              maxDiffLines,
              testExitCode,
              testOutput,
              flushed: false,
            };
          }
          return flushWorktreeResult(repoRoot, worktreePath, branch, {
            reason: `Failed to stage speculative changes for clean commit${errText ? ` (${errText})` : ''}; flushed worktree.`,
            diffLines,
            maxDiffLines,
            testExitCode,
            testOutput,
          });
        }
      }
      // Defensive unstage of .speculative-brief.md even if already excluded
      runGitSpawn(worktreePath, ['reset', '-q', '--', BRIEF_FILENAME]);

      const stagedCheck = runGitSpawn(worktreePath, ['diff', '--cached', '--quiet']);
      if (stagedCheck.status === 1) {
        const commitArgs = ['-c', 'commit.gpgsign=false'];
        if (!hasGitConfigValue(worktreePath, 'user.name')) {
          commitArgs.push('-c', 'user.name=Speculative Dev');
        }
        if (!hasGitConfigValue(worktreePath, 'user.email')) {
          commitArgs.push('-c', 'user.email=speculative-dev@local');
        }
        const cleanTitle = String(options.commitTitle || branch || 'speculative changes')
          .replace(/[\r\n]+/g, ' ')
          .trim()
          .slice(0, 120);
        commitArgs.push('commit', '-m', `speculative: ${cleanTitle}`);
        const commitRes = runGitSpawn(worktreePath, commitArgs);
        if (commitRes.status !== 0) {
          const errText = `${commitRes.stderr || ''}\n${commitRes.stdout || ''}`.trim().slice(0, 240);
          return flushWorktreeResult(repoRoot, worktreePath, branch, {
            reason: `Auto-commit onto ${branch || 'spec branch'} failed${errText ? ` (${errText})` : ''}; flushed worktree.`,
            diffLines,
            maxDiffLines,
            testExitCode,
            testOutput,
          });
        }
        autoCommitted = true;
      }
    }
  }

  const readiness = inspectWorktreeMergeReadiness(worktreePath, {
    repoRoot,
    branch,
    baseBranch,
    baseCommit,
    maxDiffLines: ignoreDiffCap ? null : maxDiffLines,
    allowEmptyDiff: options.allowEmptyDiff,
  });
  const mergeReadiness = { ...readiness, autoCommitted };

  if (!readiness.clean) {
    if (
      Array.isArray(readiness.sensitiveFiles) &&
      readiness.sensitiveFiles.length > 0 &&
      readiness.disallowedFiles.length === 0 &&
      !readiness.hasConflictMarkers &&
      !readiness.inProgressGitOp &&
      readiness.mergeable !== false
    ) {
      return {
        ok: false,
        outcome: 'needs_attention',
        holdKind: 'sensitive',
        reason: `${readiness.reason}; worktree preserved for review.`,
        diffLines: readiness.committedDiffLines || diffLines,
        maxDiffLines,
        testExitCode,
        testOutput,
        flushed: false,
        mergeReadiness,
      };
    }
    if (
      readiness.diffCapExceeded === true &&
      readiness.disallowedFiles.length === 0 &&
      readiness.sensitiveFiles.length === 0 &&
      !readiness.hasConflictMarkers &&
      !readiness.inProgressGitOp &&
      readiness.mergeable !== false
    ) {
      const heldDiffLines = readiness.committedDiffLines || diffLines;
      const heldKind =
        diffCapHoldKind ||
        (structuralRisk && heldDiffLines <= baseMaxDiffLines ? 'ast_risk_cap' : 'diff_cap');
      const sizeLabel = ideaSize ? `${ideaSize} ` : 'base ';
      const testsRan = testCommands.length;
      const reason =
        heldKind === 'ast_risk_cap'
          ? `${testsRan > 0 ? 'Tests passed, and diff' : 'Diff'} size (${heldDiffLines} lines) is within ${sizeLabel}cap (${baseMaxDiffLines}) but exceeded AST risk-weighted cap (${maxDiffLines}, risk=${structuralRisk?.riskLevel || 'high'}); worktree preserved for review. Trim the diff or click Verify anyway.`
          : `${testsRan > 0 ? 'Tests passed, but diff' : 'Diff'} size (${heldDiffLines} lines) exceeded ${sizeLabel}cap (${maxDiffLines}); worktree preserved for review. Trim the diff or click Verify anyway.`;
      return {
        ok: false,
        outcome: 'needs_attention',
        holdKind: heldKind,
        reason,
        diffLines: heldDiffLines,
        maxDiffLines,
        baseMaxDiffLines,
        testExitCode,
        testOutput,
        testsRan,
        flushed: false,
        mergeReadiness,
        ...(structuralRisk ? { structuralRisk } : {}),
      };
    }
    if (preserveOnFailure) {
      const holdKind = readiness.mergeable === false || readiness.hasConflictMarkers ? 'merge_conflict' : 'verification_failed';
      return {
        ok: false,
        outcome: 'needs_attention',
        holdKind,
        reason: `${readiness.reason}; worktree preserved for review.`,
        diffLines: readiness.committedDiffLines || diffLines,
        maxDiffLines,
        testExitCode,
        testOutput,
        flushed: false,
        mergeReadiness,
        ...(structuralRisk ? { structuralRisk } : {}),
      };
    }
    return flushWorktreeResult(repoRoot, worktreePath, branch, {
      reason: `${readiness.reason}; flushed worktree.`,
      diffLines: readiness.committedDiffLines || diffLines,
      maxDiffLines,
      testExitCode,
      testOutput,
      mergeReadiness,
      ...(structuralRisk ? { structuralRisk } : {}),
    });
  }

  if (diffCapHoldKind) {
    const heldDiffLines = readiness.committedDiffLines || diffLines;
    const sizeLabel = ideaSize ? `${ideaSize} ` : 'base ';
    const testsRan = testCommands.length;
    const reason =
      diffCapHoldKind === 'ast_risk_cap'
        ? `${testsRan > 0 ? 'Tests passed, and diff' : 'Diff'} size (${heldDiffLines} lines) is within ${sizeLabel}cap (${baseMaxDiffLines}) but exceeded AST risk-weighted cap (${maxDiffLines}, risk=${structuralRisk?.riskLevel || 'high'}); worktree preserved for review. Trim the diff or click Verify anyway.`
        : `${testsRan > 0 ? 'Tests passed, but diff' : 'Diff'} size (${heldDiffLines} lines) exceeded ${sizeLabel}cap (${maxDiffLines}); worktree preserved for review. Trim the diff or click Verify anyway.`;
    return {
      ok: false,
      outcome: 'needs_attention',
      holdKind: diffCapHoldKind,
      reason,
      diffLines: heldDiffLines,
      maxDiffLines,
      baseMaxDiffLines,
      testExitCode,
      testOutput,
      testsRan,
      flushed: false,
      mergeReadiness,
      ...(structuralRisk ? { structuralRisk } : {}),
    };
  }

  const targetLabel = readiness.baseBranch || 'base';
  const commitLabel = `${readiness.commitsAhead} commit${readiness.commitsAhead === 1 ? '' : 's'}`;
  const diffSummary =
    ignoreDiffCap && readiness.committedDiffLines > baseMaxDiffLines
      ? `${readiness.committedDiffLines} lines (${ideaSize ? `${ideaSize} ` : ''}cap ${baseMaxDiffLines}, accepted)`
      : `${readiness.committedDiffLines}/${maxDiffLines} lines`;
  const manualAcceptSuffix =
    ignoredUncoveredTestsCount > 0 ? '; uncovered tests accepted manually' : '';
  const reason =
    testCommands.length > 0
      ? `Tests passed (${testCommands.length} command${testCommands.length === 1 ? '' : 's'}${manualAcceptSuffix}), clean to merge into ${targetLabel} (${commitLabel}, ${diffSummary}).`
      : ignoredUncoveredTestsCount > 0
        ? `Accepted manually (0 automated tests ran), clean to merge into ${targetLabel} (${commitLabel}, ${diffSummary}).`
        : `Clean to merge into ${targetLabel} (${commitLabel}, ${diffSummary}).`;

  return {
    ok: true,
    outcome: 'ready_branch',
    reason,
    diffLines: readiness.committedDiffLines,
    maxDiffLines,
    testExitCode,
    testOutput,
    testsRan: testCommands.length,
    flushed: false,
    mergeReadiness,
    ...(structuralRisk ? { structuralRisk } : {}),
  };
}

/**
 * Verifies a speculative worktree against `maxDiffLines`, optional `testCommand`,
 * post-test side-effect cleanup, clean commit on `spec/*`, and live merge readiness.
 * Silent Flush: if the diff exceeds `maxDiffLines`, tests fail, or the branch is not
 * clean to merge, immediately removes the isolated worktree and branch.
 */
function buildVerificationChildEnv(options = {}) {
  const childEnv = { ...(options.env || process.env) };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.ANTIGRAVITY_LS_ADDRESS;
  delete childEnv.ANTIGRAVITY_CSRF_TOKEN;
  delete childEnv.ANTIGRAVITY_CONVERSATION_ID;
  return childEnv;
}

function formatConciseCommandFailureDetail(res, tail) {
  if (res.error) return res.error.message;
  const lines = String(tail || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => Boolean(l) && !/^failures:?$/i.test(l));
  const signalLine =
    lines.find((l) => /\b(?:test result:\s*FAILED|panicked|AssertionError|error\[E\d+\]|Error:)/i.test(l)) ||
    lines.find((l) => /\b(?:FAILED|FAIL)\b/i.test(l)) ||
    lines[lines.length - 1] ||
    '';
  if (!signalLine) return `exit code ${res.status}`;
  const MAX = 160;
  let snippet = signalLine;
  if (snippet.length > MAX) {
    const cut = snippet.slice(0, MAX);
    const lastSpace = cut.lastIndexOf(' ');
    snippet = `${(lastSpace > 80 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
  }
  return `exit code ${res.status} — ${snippet}`;
}

export function verifyAndGateWorktree(worktreePath, options = {}) {
  const prep = prepareWorktreeVerification(worktreePath, options);
  if (prep.earlyResult) return prep.earlyResult;
  const { ctx } = prep;

  let testExitCode = null;
  let lastTail = '';
  if (ctx.testCommands.length > 0) {
    const childEnv = buildVerificationChildEnv(options);
    for (const cmd of ctx.testCommands) {
      const res = spawnSync('/bin/sh', ['-lc', cmd], {
        cwd: worktreePath,
        encoding: 'utf8',
        timeout: ctx.testTimeoutMs,
        env: childEnv,
      });
      const combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      const tail = combinedOutput.split(/\r?\n/).slice(-12).join('\n');
      lastTail = tail;
      if (res.error || res.status !== 0) {
        const errDetail = formatConciseCommandFailureDetail(res, tail);
        if (ctx.preserveOnFailure) {
          cleanupTestSideEffects(worktreePath, ctx.preSnapshot);
          restoreOutOfScopeGeneratedSidecars(worktreePath, ctx.targetFiles);
          return {
            ok: false,
            outcome: 'needs_attention',
            holdKind: 'test_failed',
            reason: `Verification command failed (${cmd}: ${errDetail}); worktree preserved for review.`,
            diffLines: ctx.diffLines,
            maxDiffLines: ctx.maxDiffLines,
            testExitCode: res.status ?? 1,
            testOutput: tail,
            flushed: false,
          };
        }
        return flushWorktreeResult(ctx.repoRoot, worktreePath, ctx.branch, {
          reason: `Verification command failed (${cmd}: ${errDetail}); flushed worktree.`,
          diffLines: ctx.diffLines,
          maxDiffLines: ctx.maxDiffLines,
          testExitCode: res.status ?? 1,
          testOutput: tail,
        });
      }
    }
    testExitCode = 0;
  }

  return finalizeWorktreeAfterTests(worktreePath, ctx, options, {
    testExitCode,
    testOutput: lastTail,
  });
}

function runCommandAsync(command, cwd, timeoutMs, env) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-lc', command], {
      cwd,
      env: env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (d) => {
      if (stdout.length < 32768) stdout += d.toString('utf8');
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < 32768) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr, error: err });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        status: timedOut ? 124 : code ?? 1,
        stdout,
        stderr,
        error: timedOut ? new Error(`Timed out after ${timeoutMs}ms`) : null,
      });
    });
  });
}

/**
 * Non-blocking async version of `verifyAndGateWorktree` so HTTP servers remain responsive
 * while tests run in the isolated worktree.
 */
export async function verifyAndGateWorktreeAsync(worktreePath, options = {}) {
  const prep = prepareWorktreeVerification(worktreePath, options);
  if (prep.earlyResult) return prep.earlyResult;
  const { ctx } = prep;

  let testExitCode = null;
  let lastTail = '';
  if (ctx.testCommands.length > 0) {
    const childEnv = buildVerificationChildEnv(options);
    for (const cmd of ctx.testCommands) {
      const res = await runCommandAsync(cmd, worktreePath, ctx.testTimeoutMs, childEnv);
      const combinedOutput = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      const tail = combinedOutput.split(/\r?\n/).slice(-12).join('\n');
      lastTail = tail;
      if (res.error || res.status !== 0) {
        const errDetail = formatConciseCommandFailureDetail(res, tail);
        if (ctx.preserveOnFailure) {
          cleanupTestSideEffects(worktreePath, ctx.preSnapshot);
          restoreOutOfScopeGeneratedSidecars(worktreePath, ctx.targetFiles);
          return {
            ok: false,
            outcome: 'needs_attention',
            holdKind: 'test_failed',
            reason: `Verification command failed (${cmd}: ${errDetail}); worktree preserved for review.`,
            diffLines: ctx.diffLines,
            maxDiffLines: ctx.maxDiffLines,
            testExitCode: res.status ?? 1,
            testOutput: tail,
            flushed: false,
          };
        }
        return flushWorktreeResult(ctx.repoRoot, worktreePath, ctx.branch, {
          reason: `Verification command failed (${cmd}: ${errDetail}); flushed worktree.`,
          diffLines: ctx.diffLines,
          maxDiffLines: ctx.maxDiffLines,
          testExitCode: res.status ?? 1,
          testOutput: tail,
        });
      }
    }
    testExitCode = 0;
  }

  return finalizeWorktreeAfterTests(worktreePath, ctx, options, {
    testExitCode,
    testOutput: lastTail,
  });
}

export const MAX_USER_INSTRUCTIONS_LEN = 2000;

/**
 * Normalizes and secret-scrubs user-supplied modification/build instructions
 * before persisting on a proposal or injecting into a builder/discussion prompt.
 */
export function sanitizeUserInstructions(raw) {
  if (typeof raw !== 'string') return '';
  const normalized = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized) return '';
  return scrubSecrets(normalized).slice(0, MAX_USER_INSTRUCTIONS_LEN).trim();
}

export function buildSpeculativePrompt(proposal, worktreeInfo, config) {
  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const maxDiff = resolveMaxDiffLinesForSize(ideaSize);
  const sizeMeta = getIdeaSizeMeta(ideaSize);
  const isLarge = ideaSize === 'L' || ideaSize === 'XL';
  const filesLine = proposal.files?.length ? `Referenced files: ${proposal.files.join(', ')}\n` : '';
  const verifyCmd = resolveSafeTestCommand(
    proposal.repoPath,
    proposal.testHint,
    proposal.targetedTestCommand,
    proposal.files || [],
  );
  const testLine = verifyCmd
    ? `Verification command: ${verifyCmd}\n`
    : 'Verification: run targeted tests for touched files.\n';
  const laws =
    config.ambientContext?.projectLaws !== false && proposal.repoPath
      ? collectRepoProjectLaws(proposal.repoPath)
      : null;
  const symbolLines = Array.isArray(proposal.astSymbols) && proposal.astSymbols.length > 0
    ? `Key AST symbols:\n${proposal.astSymbols.map((s) => `- ${s.kind} ${s.name} (${s.filePath}#L${s.startLine}-L${s.endLine})`).join('\n')}`
    : '';
  const userInstructions = sanitizeUserInstructions(proposal.userInstructions || '');
  const handoffCtx = proposal.handoffContext && typeof proposal.handoffContext === 'object'
    ? proposal.handoffContext
    : null;
  const handoffLines = [];
  if (handoffCtx) {
    if (handoffCtx.branch) handoffLines.push(`Origin branch: ${handoffCtx.branch}`);
    if (Array.isArray(handoffCtx.dirtyFiles) && handoffCtx.dirtyFiles.length > 0) {
      handoffLines.push(`Live uncommitted files in origin checkout: ${handoffCtx.dirtyFiles.join(', ')}`);
    }
    if (handoffCtx.diffStat) {
      handoffLines.push(`Origin diff summary:\n${scrubSecrets(String(handoffCtx.diffStat)).slice(0, 480)}`);
    }
    if (handoffCtx.notes) {
      handoffLines.push(`Handoff notes: ${scrubSecrets(String(handoffCtx.notes)).slice(0, 600)}`);
    }
  }
  const baseBranchLabel = worktreeInfo.baseBranch || 'the base branch';
  const crossReviewInstruction = buildCrossReviewBuilderInstruction(proposal, worktreeInfo, config);
  const formattedSpec = formatTaskSpecForPrompt(proposal);
  const specRelPath = resolveFeatureSpecRelPath(proposal);
  const repoSpecNote =
    proposal.specPath || isLarge || ideaSize === 'M'
      ? `Repo feature spec (${specRelPath}): keep \`${specRelPath}\` (Why, What It Does, Detailed Checklist, Verification) and \`docs/FEATURES.md\` up to date with what you implement on this branch.`
      : '';
  return [
    `Speculative task: ${proposal.title}`,
    `Worktree path: ${worktreeInfo.worktreePath} (branch: ${worktreeInfo.branch}${worktreeInfo.baseBranch ? `, based on: ${worktreeInfo.baseBranch}` : ''})`,
    `Strict isolation: edit files ONLY inside ${worktreeInfo.worktreePath}. Never modify the primary checkout.`,
    `Do NOT merge this branch into \`${baseBranchLabel}\` (or \`main\`), do NOT switch branches, and do NOT delete or recreate the worktree — this overrides any general git worktree auto-merge rule. Leave your clean commits on \`${worktreeInfo.branch}\` inside \`${worktreeInfo.worktreePath}\` so Speculative Dev can verify and present/merge them.`,
    sizeMeta ? `Estimated idea size: ${sizeMeta.id} (${sizeMeta.label} — ${sizeMeta.scope})` : '',
    isLarge
      ? `Scope note: this is a larger (${ideaSize}) initiative. Implement a clean, verifiable milestone within <= ${maxDiff} lines (passing diffs above the cap are held for manual review rather than discarded).`
      : `Diff cap (${ideaSize}): keep total changed lines <= ${maxDiff} (passing diffs above the cap are held for manual review; failing tests are flushed).`,
    userInstructions
      ? `User modifications (HIGHEST PRIORITY — override technical notes and original sketch wherever they conflict):\n${userInstructions}`
      : '',
    handoffLines.length > 0
      ? `Live handoff context (captured read-only from the human session; do not touch the primary checkout):\n${handoffLines.join('\n')}`
      : '',
    proposal.branchContext ? `Branch context: ${proposal.branchContext}` : '',
    proposal.linkedSessionIds?.length
      ? `Related sessions: ${proposal.linkedSessionIds.join(', ')}`
      : '',
    proposal.challengeNote ? `Adversarial challenge: ${proposal.challengeNote}` : '',
    proposal.impactSummary || proposal.rationale
      ? `Impact & value: ${proposal.impactSummary || proposal.rationale}`
      : '',
    formattedSpec,
    repoSpecNote,
    proposal.technicalNotes || proposal.implementationSketch
      ? `Technical notes (what's new): ${proposal.technicalNotes || proposal.implementationSketch}`
      : `Technical notes (what's new): implement "${proposal.title}" as a scoped net-new change (confirm it is not already implemented before editing).`,
    proposal.astBlastRadius?.summary ? `AST blast radius: ${proposal.astBlastRadius.summary}` : '',
    symbolLines,
    laws?.digest ? `Project laws & guardrails (${(laws.files || []).join(', ')}):\n${laws.digest.slice(0, 1200)}` : '',
    filesLine.trim(),
    testLine.trim(),
    'Test & hygiene rules: prefer targeted test commands for touched files over full repo suites that may mutate unrelated generated files (e.g. `.import`, build caches), and immediately revert any unrelated files dirtied by tests (`git checkout -- <file>`). Never commit `.speculative-brief.md` or ephemeral tool artifacts (`.ast-graph/`, `.cross-reviews/`, `.DS_Store`).',
    crossReviewInstruction,
    proposal.evidence ? `Grounded evidence:\n${proposal.evidence}` : '',
    `Deliverable (clean to merge): implement the scoped change cleanly in the isolated worktree, verify tests pass, commit your scoped changes onto \`${worktreeInfo.branch}\`, run the mandatory opposite-family cross-model review with \`--diff-base ${worktreeInfo.baseCommit || baseBranchLabel}\` and address all findings until APPROVED, verify \`git status --short\` is completely empty and \`${worktreeInfo.branch}\` merges cleanly into \`${baseBranchLabel}\`, and summarize the commit, diff, and cross-review verdict.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

function collectProposalGuidanceNotes(proposal = {}) {
  const seen = new Set();
  const lines = [];
  const addLine = (raw) => {
    const clean = sanitizeUserInstructions(raw || '');
    if (!clean) return;
    for (const part of clean.split(/\r?\n/)) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      lines.push(trimmed);
    }
  };
  if (Array.isArray(proposal?.build?.steeringNotes)) {
    for (const entry of proposal.build.steeringNotes) {
      addLine(typeof entry === 'string' ? entry : entry?.text || '');
    }
  }
  const cleanGuidance = sanitizeUserInstructions(proposal?.userGuidance || '');
  if (cleanGuidance) {
    for (const part of cleanGuidance.split(/\r?\n/)) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      // Skip legacy truncated fragments that are substrings of an existing full steering note.
      if (lines.some((existing) => existing.includes(trimmed))) continue;
      seen.add(trimmed);
      lines.push(trimmed);
    }
  }
  return lines;
}

function writeWorktreeBrief(proposal, worktreeInfo, config, prompt) {
  const briefPath = path.join(worktreeInfo.worktreePath, BRIEF_FILENAME);
  const verifyCmd = resolveSafeTestCommand(
    proposal.repoPath,
    proposal.testHint,
    proposal.targetedTestCommand,
    proposal.files || [],
  );
  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const sizeMeta = getIdeaSizeMeta(ideaSize);
  const baseBranchLabel = worktreeInfo.baseBranch || 'the base branch';
  const crossReviewInstruction = buildCrossReviewBuilderInstruction(proposal, worktreeInfo, config);
  const guidanceNotes = collectProposalGuidanceNotes(proposal);
  const formattedSpec = formatTaskSpecForPrompt(proposal);
  const content = [
    `# Speculative Branch Brief: ${proposal.title}`,
    '',
    `- **Proposal ID:** \`${proposal.id}\``,
    `- **Branch:** \`${worktreeInfo.branch}\`${worktreeInfo.baseBranch ? ` (based on \`${worktreeInfo.baseBranch}\`)` : ''}`,
    `- **Worktree:** \`${worktreeInfo.worktreePath}\``,
    proposal.specPath ? `- **Repo spec:** \`${proposal.specPath}\`` : '',
    sizeMeta ? `- **Estimated size:** \`${sizeMeta.id}\` (${sizeMeta.label}, ${sizeMeta.scope})` : '',
    `- **Diff cap (${ideaSize}):** ${resolveMaxDiffLinesForSize(ideaSize)} lines`,
    proposal.challengeNote ? `- **Challenge:** ${proposal.challengeNote}` : '',
    verifyCmd ? `- **Verification:** \`${verifyCmd}\`` : '',
    proposal.astBlastRadius?.summary ? `- **AST blast radius:** ${proposal.astBlastRadius.summary}` : '',
    proposal.decision
      ? `- **Decisions score:** P(adopt)=${proposal.decision.pAdopt}, lane=${proposal.decision.lane}, review_tax=${proposal.decision.reviewTax}`
      : '- **Decisions score:** unscored',
    '',
    '## Worktree Isolation Rules (Highest Priority)',
    `Do NOT merge this branch into \`${baseBranchLabel}\` (or \`main\`), do NOT switch branches, and do NOT delete or recreate the worktree — this overrides any general git worktree auto-merge rule. Leave your clean commits on \`${worktreeInfo.branch}\` inside \`${worktreeInfo.worktreePath}\` so Speculative Dev can verify and present/merge them.`,
    ...(crossReviewInstruction
      ? ['', '## Mandatory Cross-Model Review', crossReviewInstruction]
      : []),
    ...(sanitizeUserInstructions(proposal.userInstructions || '')
      ? [
          '',
          '## User Modifications (Highest Priority)',
          sanitizeUserInstructions(proposal.userInstructions || ''),
        ]
      : []),
    ...(guidanceNotes.length > 0
      ? [
          '',
          '## Guidance Notes',
          ...guidanceNotes.map((n) => `- ${n}`),
        ]
      : []),
    ...(formattedSpec
      ? [
          '',
          '## Task Specification (Why, What It Does & Detailed Checklist)',
          formattedSpec,
        ]
      : []),
    '',
    "## What's New & Technical Notes",
    proposal.technicalNotes || proposal.implementationSketch || 'No technical notes recorded.',
    '',
    '## Evidence',
    proposal.evidence || 'No excerpt recorded.',
    '',
    '## Scoped Prompt',
    '```text',
    prompt,
    '```',
    '',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
  fs.writeFileSync(briefPath, content, 'utf8');
  return briefPath;
}

function resolveAntigravityLsCredentials(options = {}, { allowExplicitFlag = false } = {}) {
  const env = options.env || process.env;
  if (allowExplicitFlag && options.dispatchConversation === false) {
    return { allowed: false, lsAddress: '', csrfToken: '', env };
  }
  const lsAddress = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrfToken = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddress || !csrfToken) {
    return { allowed: false, lsAddress: '', csrfToken: '', env };
  }
  const explicitDispatch = allowExplicitFlag && options.dispatchConversation === true;
  if (String(env.SPECULATIVE_DEV_DISABLE_DISPATCH || '').trim() === '1' && !explicitDispatch) {
    return { allowed: false, lsAddress: '', csrfToken: '', env };
  }
  const inTestRunner = Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.VITEST ||
      process.env.JEST_WORKER_ID ||
      env.NODE_TEST_CONTEXT,
  );
  if (inTestRunner) {
    const customFetch = typeof options.fetchImpl === 'function';
    const ambientLs = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const explicitIsolatedEnv =
      Boolean(options.env) &&
      options.env !== process.env &&
      (!ambientLs || lsAddress !== ambientLs);
    if (!explicitDispatch && !customFetch && !explicitIsolatedEnv) {
      return { allowed: false, lsAddress: '', csrfToken: '', env };
    }
  }
  return { allowed: true, lsAddress, csrfToken, env };
}

async function dispatchAntigravityConversation(proposal, prompt, worktreeInfo, config, options = {}) {
  const { allowed, lsAddress, csrfToken, env } = resolveAntigravityLsCredentials(options, {
    allowExplicitFlag: true,
  });
  if (!allowed) {
    return { dispatched: false, status: 'worktree_ready', conversationId: '', error: '' };
  }

  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return {
      dispatched: false,
      status: 'worktree_ready',
      conversationId: '',
      error: 'Automatic dispatch unavailable; use the worktree handoff below.',
    };
  }

  const url = `http://${lsAddress}/product.v1.ConversationService/CreateConversation`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(options.dispatchTimeoutMs || 10000));
  const titlePrefix = typeof options.titlePrefix === 'string' ? options.titlePrefix : 'Speculative';
  const tags = Array.isArray(options.tags) && options.tags.length > 0 ? options.tags : ['speculative-dev'];
  const model =
    options.model !== undefined
      ? String(options.model || '').trim()
      : String(config.budget?.builderModel || 'flash').trim();
  const errorLabel = typeof options.errorLabel === 'string' ? options.errorLabel : 'builder';
  const body = {
    title: `${titlePrefix}: ${String(proposal.title || 'branch').slice(0, 72)}`,
    ...(model ? { model } : {}),
    tags,
    prompt: [{ text: prompt }],
  };
  if (env.ANTIGRAVITY_PROJECT_ID) {
    body.projectId = String(env.ANTIGRAVITY_PROJECT_ID).trim();
  }
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      return {
        dispatched: false,
        status: 'worktree_ready',
        conversationId: '',
        error: `Could not auto-start Antigravity ${errorLabel} (HTTP ${res.status}).${errorLabel === 'builder' ? ' Use the worktree handoff below.' : ''}`,
      };
    }
    const conversationId =
      parsed?.conversation?.id || parsed?.conversationId || parsed?.id || '';
    return {
      dispatched: true,
      status: 'dispatched',
      conversationId,
      error: '',
    };
  } catch {
    return {
      dispatched: false,
      status: 'worktree_ready',
      conversationId: '',
      error: `Could not reach Antigravity ${errorLabel} service.${errorLabel === 'builder' ? ' Use the worktree handoff below.' : ''}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks a dispatched Antigravity builder conversation's current run state via
 * `ConversationService/GetConversation`. Fails closed when env/server is unavailable.
 */
export async function checkConversationRunState(conversationId, options = {}) {
  const id = String(conversationId || '').trim();
  if (!id) return { ok: false, status: 'invalid_id', runState: '', updateTime: '' };
  const { allowed, lsAddress, csrfToken } = resolveAntigravityLsCredentials(options);
  if (!allowed) {
    return { ok: false, status: 'unavailable', runState: '', updateTime: '' };
  }

  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, status: 'unavailable', runState: '', updateTime: '' };
  }

  const url = `http://${lsAddress}/product.v1.ConversationService/GetConversation`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(options.pollTimeoutMs || 6000));
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({ conversationId: id }),
      signal: controller.signal,
    });
    const raw = await res.text();
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok || !parsed || typeof parsed !== 'object') {
      return {
        ok: false,
        status: res.status === 404 ? 'not_found' : 'http_error',
        httpStatus: res.status,
        runState: '',
        updateTime: '',
      };
    }
    const conv = parsed.conversation && typeof parsed.conversation === 'object' ? parsed.conversation : parsed;
    const convState = conv.state && typeof conv.state === 'object' ? conv.state : {};
    const runState = String(convState.runState || conv.runState || '').trim();
    const updateTime = String(convState.updateTime || conv.updateTime || '').trim();
    return {
      ok: true,
      status: 'ok',
      runState,
      updateTime,
    };
  } catch {
    return { ok: false, status: 'network_error', runState: '', updateTime: '' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Persists operating mode (`propose` | `auto-budget`) to both user config and state.
 */
export function setSpeculativeMode(mode, options = {}) {
  if (mode !== 'propose' && mode !== 'auto-budget') {
    throw new Error(`Invalid mode "${mode}". Expected "propose" or "auto-budget".`);
  }
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const prevConfig = loadConfig({ userConfigPath, defaultsPath });
  const patch = { mode };
  if (mode === 'auto-budget' && prevConfig.autoship?.autoBuildMaxSize === 'off') {
    patch.autoship = { autoBuildMaxSize: 'S' };
  }
  saveUserConfig(patch, userConfigPath);
  const config = loadConfig({ userConfigPath, defaultsPath });
  const state = readState(statePath, options.now || new Date());
  state.mode = mode;
  const saved = writeState(state, statePath);
  return {
    ok: true,
    mode,
    autoship: config.autoship,
    state: saved,
    config,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Updates two-stage autoship settings (Auto-build max size Off/XS/S/M,
 * opt-in Auto-merge max size Off/XS/S, and confidence/review-tax/diff gates),
 * keeps operating mode synchronized, and re-evaluates active proposal gates.
 */
export function updateSpeculativeAutoship(patch = {}, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const prevConfig = loadConfig({ userConfigPath, defaultsPath });
  const prevState = readState(statePath, now);
  const prevAutoship = normalizeAutoshipConfig(prevConfig.autoship || {});
  const parseStrictNumeric = (raw) => {
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'string' && raw.trim() !== '') return Number(raw);
    return NaN;
  };
  const parseSizeInput = (raw, allowed, label) => {
    const cleaned = String(raw ?? '')
      .trim()
      .toUpperCase();
    const mapped =
      cleaned === 'OFF' || cleaned === 'NONE' || cleaned === '0' || cleaned === 'PROPOSE'
        ? 'off'
        : cleaned === 'TINY' || cleaned === 'EXTRA_SMALL' || cleaned === 'EXTRA-SMALL' || cleaned === 'XSMALL'
          ? 'XS'
          : cleaned === 'SMALL'
            ? 'S'
            : cleaned === 'MEDIUM' || cleaned === 'MED'
              ? 'M'
              : cleaned;
    if (!allowed.includes(mapped)) {
      throw new Error(`Invalid ${label} "${raw}" (expected ${allowed.join(', ')})`);
    }
    return mapped;
  };

  const hasAutoBuild = patch.autoBuildMaxSize !== undefined && patch.autoBuildMaxSize !== null && patch.autoBuildMaxSize !== '';
  const hasAutoMerge = patch.autoMergeMaxSize !== undefined && patch.autoMergeMaxSize !== null && patch.autoMergeMaxSize !== '';
  const requestedBuild = hasAutoBuild
    ? parseSizeInput(patch.autoBuildMaxSize, ['off', 'XS', 'S', 'M'], 'autoBuildMaxSize')
    : null;
  const requestedMerge = hasAutoMerge
    ? parseSizeInput(patch.autoMergeMaxSize, ['off', 'XS', 'S'], 'autoMergeMaxSize')
    : null;

  if (requestedBuild !== null && requestedMerge !== null && requestedMerge !== 'off') {
    if (requestedBuild === 'off') {
      throw new Error(
        `Contradictory autoship settings: autoMergeMaxSize ("${requestedMerge}") cannot be enabled when autoBuildMaxSize is "off".`,
      );
    }
    if ((IDEA_SIZE_RANK[requestedMerge] || 0) > (IDEA_SIZE_RANK[requestedBuild] || 0)) {
      throw new Error(
        `Contradictory autoship settings: autoMergeMaxSize ("${requestedMerge}") cannot exceed autoBuildMaxSize ("${requestedBuild}").`,
      );
    }
  }

  let nextMode = prevState.mode === 'auto-budget' || prevConfig.mode === 'auto-budget' ? 'auto-budget' : 'propose';
  let nextAutoBuild = prevAutoship.autoBuildMaxSize;
  let nextAutoMerge = prevAutoship.autoMergeMaxSize;

  if (requestedBuild !== null) {
    nextAutoBuild = requestedBuild;
    if (requestedBuild === 'off') {
      nextMode = 'propose';
      nextAutoMerge = 'off';
    } else {
      nextMode = 'auto-budget';
      if (
        nextAutoMerge !== 'off' &&
        (IDEA_SIZE_RANK[nextAutoMerge] || 0) > (IDEA_SIZE_RANK[nextAutoBuild] || 0)
      ) {
        nextAutoMerge = nextAutoBuild === 'XS' ? 'XS' : 'S';
      }
    }
  }

  if (requestedMerge !== null) {
    nextAutoMerge = requestedMerge;
    if (requestedMerge !== 'off') {
      nextMode = 'auto-budget';
      if (
        nextAutoBuild === 'off' ||
        (IDEA_SIZE_RANK[nextAutoBuild] || 0) < (IDEA_SIZE_RANK[requestedMerge] || 0)
      ) {
        nextAutoBuild = requestedMerge;
      }
    }
  }

  const autoshipPatch = {
    autoBuildMaxSize: nextAutoBuild,
    autoMergeMaxSize: nextAutoMerge,
  };
  const decisionsPatch = {};

  if (patch.minAutoConfidence !== undefined) {
    const v = parseStrictNumeric(patch.minAutoConfidence);
    if (!Number.isFinite(v) || v < 0.45 || v > 0.99) {
      throw new Error(`Invalid minAutoConfidence: ${patch.minAutoConfidence} (expected 0.45..0.99)`);
    }
    decisionsPatch.minAutoConfidence = Math.round(v * 100) / 100;
  }
  if (patch.maxAutoReviewTax !== undefined) {
    const v = parseStrictNumeric(patch.maxAutoReviewTax);
    if (!Number.isFinite(v) || v < 0 || v > 3) {
      throw new Error(`Invalid maxAutoReviewTax: ${patch.maxAutoReviewTax} (expected 0..3)`);
    }
    decisionsPatch.maxAutoReviewTax = Math.round(v * 100) / 100;
  }
  if (patch.autoMergeMinConfidence !== undefined) {
    const v = parseStrictNumeric(patch.autoMergeMinConfidence);
    if (!Number.isFinite(v) || v < 0.5 || v > 0.99) {
      throw new Error(
        `Invalid autoMergeMinConfidence: ${patch.autoMergeMinConfidence} (expected 0.5..0.99)`,
      );
    }
    autoshipPatch.autoMergeMinConfidence = Math.round(v * 100) / 100;
  }
  if (patch.autoMergeMaxReviewTax !== undefined) {
    const v = parseStrictNumeric(patch.autoMergeMaxReviewTax);
    if (!Number.isFinite(v) || v < 0 || v > 3) {
      throw new Error(
        `Invalid autoMergeMaxReviewTax: ${patch.autoMergeMaxReviewTax} (expected 0..3)`,
      );
    }
    autoshipPatch.autoMergeMaxReviewTax = Math.round(v * 100) / 100;
  }
  if (patch.autoMergeMaxDiffLines !== undefined) {
    const v = parseStrictNumeric(patch.autoMergeMaxDiffLines);
    if (!Number.isFinite(v) || v < 10 || v > 1000) {
      throw new Error(
        `Invalid autoMergeMaxDiffLines: ${patch.autoMergeMaxDiffLines} (expected 10..1000)`,
      );
    }
    autoshipPatch.autoMergeMaxDiffLines = Math.round(v);
  }
  if (patch.requireCleanPrimaryTree !== undefined) {
    if (typeof patch.requireCleanPrimaryTree !== 'boolean') {
      throw new Error(
        `Invalid requireCleanPrimaryTree: ${patch.requireCleanPrimaryTree} (expected boolean)`,
      );
    }
    autoshipPatch.requireCleanPrimaryTree = patch.requireCleanPrimaryTree;
  }
  if (patch.requireTestsPassed !== undefined) {
    if (typeof patch.requireTestsPassed !== 'boolean') {
      throw new Error(
        `Invalid requireTestsPassed: ${patch.requireTestsPassed} (expected boolean)`,
      );
    }
    autoshipPatch.requireTestsPassed = patch.requireTestsPassed;
  }
  if (patch.requireCrossReview !== undefined) {
    if (typeof patch.requireCrossReview !== 'boolean') {
      throw new Error(
        `Invalid requireCrossReview: ${patch.requireCrossReview} (expected boolean)`,
      );
    }
    autoshipPatch.requireCrossReview = patch.requireCrossReview;
  }

  saveUserConfig(
    {
      mode: nextMode,
      autoship: autoshipPatch,
      ...(Object.keys(decisionsPatch).length > 0 ? { decisions: decisionsPatch } : {}),
    },
    userConfigPath,
  );
  const config = loadConfig({ userConfigPath, defaultsPath });
  const loadedState = readState(statePath, now);
  const budgetSnap = getBudgetSnapshot(loadedState, config, { now });
  const nextProposals = (Array.isArray(loadedState.proposals) ? loadedState.proposals : []).map((p) => {
    if (!p || p.status !== 'proposed' || !p.decision) return p;
    const prevHold = p.gate?.heldByActiveThread
      ? {
          blocked: true,
          matched: true,
          threadContinued: Boolean(p.gate.threadContinued),
          matchType: p.gate.heldMatchType || 'session',
          threadIds: Array.isArray(p.gate.heldThreadIds) ? p.gate.heldThreadIds : [],
          reason: p.gate.reason,
        }
      : undefined;
    const gate = evaluateBranchPrediction(p.decision, {
      mode: nextMode,
      decisionsConfig: config.decisions,
      autoshipConfig: config.autoship,
      calibrationConfig: config.calibration,
      stats: loadedState.stats,
      userRating: p.rating || null,
      ideaSize: normalizeIdeaSize(p.ideaSize) || '',
      budgetRemaining: { tokens: budgetSnap.tokensRemaining },
      tokenLimitOverflow: budgetSnap.tokenLimitOverflow,
      activeThreadHold: prevHold,
    });
    return { ...p, gate };
  });
  const saved = writeState({ ...loadedState, mode: nextMode, proposals: nextProposals }, statePath);
  return {
    ok: true,
    mode: nextMode,
    autoship: config.autoship,
    decisions: config.decisions,
    state: saved,
    config,
    view: buildViewPayload(saved, config, options.env, { ...authOpts(options), now }),
  };
}

/**
 * Updates daily budget caps in user config and returns refreshed state view.
 */
export function updateSpeculativeBudget(patch = {}, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const sanitized = {};
  // Legacy `dailySpeculativeBuilds` and `maxDiffLines` are intentionally ignored
  // (daily build cap replaced by token limits; diff caps are derived per ideaSize tier).
  const numericFields = [
    ['dailyDecisionCalls', 0, 5000],
    ['dailyDecisionTokenCap', 0, 50_000_000],
    ['dailyIdeatorCalls', 0, 500],
    ['maxConcurrentBuilds', 1, 16],
    ['dailyTokenEstimateCap', 0, 50_000_000],
  ];
  const parseStrictNumeric = (raw) => {
    if (typeof raw === 'number') return raw;
    if (typeof raw === 'string' && raw.trim() !== '') return Number(raw);
    return NaN;
  };
  for (const [key, min, max] of numericFields) {
    if (patch[key] !== undefined) {
      const n = parseStrictNumeric(patch[key]);
      if (!Number.isFinite(n) || n < min || n > max) {
        throw new Error(`Invalid budget value for ${key}: ${patch[key]} (expected ${min}..${max})`);
      }
      sanitized[key] = Math.round(n);
    }
  }
  if (
    patch.tokenLimitOverflow !== undefined &&
    patch.tokenLimitOverflow !== null &&
    patch.tokenLimitOverflow !== ''
  ) {
    const rawOverflow = String(patch.tokenLimitOverflow).trim().toLowerCase();
    if (rawOverflow !== 'drop' && rawOverflow !== 'queue_next_day') {
      throw new Error(
        `Invalid budget value for tokenLimitOverflow: ${patch.tokenLimitOverflow} (expected "drop" or "queue_next_day")`,
      );
    }
    sanitized.tokenLimitOverflow = rawOverflow;
  }
  if (typeof patch.builderModel === 'string' && patch.builderModel.trim()) {
    sanitized.builderModel = patch.builderModel.trim();
  }
  if (patch.astRiskGate !== undefined) {
    if (typeof patch.astRiskGate !== 'boolean') {
      throw new Error(`Invalid budget value for astRiskGate: ${patch.astRiskGate} (expected boolean)`);
    }
    sanitized.astRiskGate = patch.astRiskGate;
  }
  if (patch.preserveOnVerificationFailure !== undefined) {
    if (typeof patch.preserveOnVerificationFailure !== 'boolean') {
      throw new Error(
        `Invalid budget value for preserveOnVerificationFailure: ${patch.preserveOnVerificationFailure} (expected boolean)`,
      );
    }
    sanitized.preserveOnVerificationFailure = patch.preserveOnVerificationFailure;
  }

  const executorPatch = {};
  const rawExecutorMode =
    patch.executorMode !== undefined
      ? patch.executorMode
      : patch.executor && typeof patch.executor === 'object'
        ? patch.executor.mode
        : undefined;
  if (rawExecutorMode !== undefined && rawExecutorMode !== null && rawExecutorMode !== '') {
    const modeNorm = String(rawExecutorMode).trim().toLowerCase();
    if (!VALID_EXECUTOR_MODES.has(modeNorm)) {
      throw new Error(
        `Invalid executorMode "${rawExecutorMode}" (expected "local", "hybrid", or "fleet")`,
      );
    }
    executorPatch.mode = modeNorm;
  }
  const rawFleetOS =
    patch.fleetOS !== undefined
      ? patch.fleetOS
      : patch.executor && typeof patch.executor === 'object'
        ? patch.executor.fleetOS
        : undefined;
  if (rawFleetOS !== undefined && rawFleetOS !== null) {
    const osNorm = String(rawFleetOS).trim().toLowerCase();
    if (osNorm !== '' && osNorm !== 'linux' && osNorm !== 'darwin') {
      throw new Error(`Invalid fleetOS "${rawFleetOS}" (expected "", "linux", or "darwin")`);
    }
    executorPatch.fleetOS = osNorm;
  }
  const rawFleetTags =
    patch.fleetTags !== undefined
      ? patch.fleetTags
      : patch.executor && typeof patch.executor === 'object'
        ? patch.executor.fleetTags
        : undefined;
  if (rawFleetTags !== undefined) {
    executorPatch.fleetTags = normalizeStringList(rawFleetTags);
  }
  const rawFleetPack =
    patch.fleetPack !== undefined
      ? patch.fleetPack
      : patch.executor && typeof patch.executor === 'object'
        ? patch.executor.fleetPack
        : undefined;
  if (typeof rawFleetPack === 'string') {
    const packNorm = rawFleetPack.trim().toLowerCase();
    if (packNorm !== '' && !VALID_PACK_NAME_RE.test(packNorm)) {
      throw new Error(
        `Invalid fleetPack "${rawFleetPack}" (must match ${VALID_PACK_NAME_RE})`,
      );
    }
    executorPatch.fleetPack = packNorm;
  }
  const rawFallback =
    patch.fleetFallbackToLocal !== undefined
      ? patch.fleetFallbackToLocal
      : patch.executor && typeof patch.executor === 'object'
        ? patch.executor.fallbackToLocal
        : undefined;
  if (rawFallback !== undefined) {
    if (typeof rawFallback !== 'boolean') {
      throw new Error(`Invalid fleetFallbackToLocal value: ${rawFallback} (expected boolean)`);
    }
    executorPatch.fallbackToLocal = rawFallback;
  }
  const rawFleetModel =
    patch.fleetModel !== undefined
      ? patch.fleetModel
      : patch.executor && typeof patch.executor === 'object'
        ? patch.executor.model
        : undefined;
  if (typeof rawFleetModel === 'string') {
    executorPatch.model = rawFleetModel.trim();
  }
  const rawFleetBin =
    patch.fleetBin !== undefined
      ? patch.fleetBin
      : patch.executor && typeof patch.executor === 'object'
        ? patch.executor.fleetBin
        : undefined;
  if (typeof rawFleetBin === 'string' && rawFleetBin.trim()) {
    executorPatch.fleetBin = rawFleetBin.trim();
  }

  const harvesterPatch = {};
  if (patch.scanCooldownMinutes !== undefined) {
    const mins = parseStrictNumeric(patch.scanCooldownMinutes);
    if (!Number.isFinite(mins) || mins < 0 || mins > 180) {
      throw new Error(
        `Invalid scan interval for scanCooldownMinutes: ${patch.scanCooldownMinutes} (expected 0..180 minutes)`,
      );
    }
    harvesterPatch.scanCooldownMinutes = Math.round(mins);
  }
  if (patch.threadQuietMinutes !== undefined) {
    const mins = parseStrictNumeric(patch.threadQuietMinutes);
    if (!Number.isFinite(mins) || mins < 0 || mins > 120) {
      throw new Error(
        `Invalid quiet window for threadQuietMinutes: ${patch.threadQuietMinutes} (expected 0..120 minutes)`,
      );
    }
    harvesterPatch.threadQuietMinutes = Math.round(mins);
  }
  if (patch.validityCheckMinutes !== undefined) {
    const mins = parseStrictNumeric(patch.validityCheckMinutes);
    if (!Number.isFinite(mins) || mins < 0 || mins > 180) {
      throw new Error(
        `Invalid validity check interval for validityCheckMinutes: ${patch.validityCheckMinutes} (expected 0..180 minutes)`,
      );
    }
    harvesterPatch.validityCheckMinutes = Math.round(mins);
  }
  if (patch.validityCheckEnabled !== undefined) {
    if (typeof patch.validityCheckEnabled !== 'boolean') {
      throw new Error(
        `Invalid validityCheckEnabled value: ${patch.validityCheckEnabled} (expected boolean)`,
      );
    }
    harvesterPatch.validityCheckEnabled = patch.validityCheckEnabled;
  }
  if (patch.proposalTtlHours !== undefined) {
    const hrs = parseStrictNumeric(patch.proposalTtlHours);
    if (!Number.isFinite(hrs) || hrs < 0 || hrs > 720) {
      throw new Error(`Invalid proposalTtlHours: ${patch.proposalTtlHours} (expected 0..720 hours)`);
    }
    harvesterPatch.proposalTtlHours = Math.round(hrs);
  }
  if (patch.staleTtlHours !== undefined) {
    const hrs = parseStrictNumeric(patch.staleTtlHours);
    if (!Number.isFinite(hrs) || hrs < 0 || hrs > 168) {
      throw new Error(`Invalid staleTtlHours: ${patch.staleTtlHours} (expected 0..168 hours)`);
    }
    harvesterPatch.staleTtlHours = Math.round(hrs);
  }
  if (patch.discardBlockTtlHours !== undefined) {
    const hrs = parseStrictNumeric(patch.discardBlockTtlHours);
    if (!Number.isFinite(hrs) || hrs < 0 || hrs > 720) {
      throw new Error(`Invalid discardBlockTtlHours: ${patch.discardBlockTtlHours} (expected 0..720 hours)`);
    }
    harvesterPatch.discardBlockTtlHours = Math.round(hrs);
  }
  if (patch.rotSweepMinutes !== undefined) {
    const mins = parseStrictNumeric(patch.rotSweepMinutes);
    if (!Number.isFinite(mins) || mins < 0 || mins > 180) {
      throw new Error(`Invalid rotSweepMinutes: ${patch.rotSweepMinutes} (expected 0..180 minutes)`);
    }
    harvesterPatch.rotSweepMinutes = Math.round(mins);
  }

  const backlogPatch = {};
  if (patch.backlogIdeationMinutes !== undefined) {
    const mins = parseStrictNumeric(patch.backlogIdeationMinutes);
    if (!Number.isFinite(mins) || mins < 0 || mins > 1440) {
      throw new Error(
        `Invalid backlog sweep interval for backlogIdeationMinutes: ${patch.backlogIdeationMinutes} (expected 0..1440 minutes)`,
      );
    }
    backlogPatch.ideationIntervalMinutes = Math.round(mins);
  }
  if (patch.backlogIdeationEnabled !== undefined) {
    if (typeof patch.backlogIdeationEnabled !== 'boolean') {
      throw new Error(
        `Invalid backlogIdeationEnabled value: ${patch.backlogIdeationEnabled} (expected boolean)`,
      );
    }
    backlogPatch.ideationEnabled = patch.backlogIdeationEnabled;
  }
  if (patch.backlogIdeationReposPerSweep !== undefined) {
    const count = parseStrictNumeric(patch.backlogIdeationReposPerSweep);
    if (!Number.isFinite(count) || count < 1 || count > 6) {
      throw new Error(
        `Invalid backlogIdeationReposPerSweep: ${patch.backlogIdeationReposPerSweep} (expected 1..6)`,
      );
    }
    backlogPatch.ideationReposPerSweep = Math.round(count);
  }
  if (patch.backlogIdeationMaxIdeasPerRepo !== undefined) {
    const count = parseStrictNumeric(patch.backlogIdeationMaxIdeasPerRepo);
    if (!Number.isFinite(count) || count < 1 || count > 4) {
      throw new Error(
        `Invalid backlogIdeationMaxIdeasPerRepo: ${patch.backlogIdeationMaxIdeasPerRepo} (expected 1..4)`,
      );
    }
    backlogPatch.ideationMaxIdeasPerRepo = Math.round(count);
  }

  const crossReviewPatch = {};
  if (patch.crossReview && typeof patch.crossReview === 'object' && !Array.isArray(patch.crossReview)) {
    const cr = patch.crossReview;
    if (cr.required !== undefined) {
      if (typeof cr.required !== 'boolean') {
        throw new Error(`Invalid crossReview.required: ${cr.required} (expected boolean)`);
      }
      crossReviewPatch.required = cr.required;
    }
    if (cr.autoRun !== undefined) {
      if (typeof cr.autoRun !== 'boolean') {
        throw new Error(`Invalid crossReview.autoRun: ${cr.autoRun} (expected boolean)`);
      }
      crossReviewPatch.autoRun = cr.autoRun;
    }
    if (cr.requireProductProof !== undefined) {
      if (typeof cr.requireProductProof !== 'boolean') {
        throw new Error(
          `Invalid crossReview.requireProductProof: ${cr.requireProductProof} (expected boolean)`,
        );
      }
      crossReviewPatch.requireProductProof = cr.requireProductProof;
    }
    if (cr.tier !== undefined) {
      const t = String(cr.tier || '').trim().toLowerCase();
      if (!VALID_CROSS_REVIEW_TIERS.includes(t)) {
        throw new Error(
          `Invalid crossReview.tier "${cr.tier}" (expected ${VALID_CROSS_REVIEW_TIERS.join(', ')})`,
        );
      }
      crossReviewPatch.tier = t;
    }
    if (cr.maxAutoReworkRounds !== undefined) {
      const n = parseStrictNumeric(cr.maxAutoReworkRounds);
      if (!Number.isFinite(n) || n < 0 || n > 3) {
        throw new Error(
          `Invalid crossReview.maxAutoReworkRounds: ${cr.maxAutoReworkRounds} (expected 0..3)`,
        );
      }
      crossReviewPatch.maxAutoReworkRounds = Math.round(n);
    }
    if (cr.timeoutSeconds !== undefined) {
      const n = parseStrictNumeric(cr.timeoutSeconds);
      if (!Number.isFinite(n) || n < 60 || n > 1800) {
        throw new Error(
          `Invalid crossReview.timeoutSeconds: ${cr.timeoutSeconds} (expected 60..1800)`,
        );
      }
      crossReviewPatch.timeoutSeconds = Math.round(n);
    }
    if (typeof cr.scriptPath === 'string' && cr.scriptPath.trim()) {
      crossReviewPatch.scriptPath = cr.scriptPath.trim();
    }
  }

  saveUserConfig(
    {
      budget: sanitized,
      ...(Object.keys(harvesterPatch).length > 0 ? { harvester: harvesterPatch } : {}),
      ...(Object.keys(backlogPatch).length > 0 ? { backlog: backlogPatch } : {}),
      ...(Object.keys(executorPatch).length > 0 ? { executor: executorPatch } : {}),
      ...(Object.keys(crossReviewPatch).length > 0 ? { crossReview: crossReviewPatch } : {}),
    },
    userConfigPath,
  );
  const loaded = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
  let nextState = loaded.state;
  const config = loaded.config;
  let droppedCount = 0;
  const curBudget = getBudgetSnapshot(nextState, config, { now });
  if (curBudget.tokenLimitReached && curBudget.tokenLimitOverflow === 'drop') {
    const dropRes = dropAutoQueuedBuildsForTokenLimit(
      nextState,
      'Daily token limit reached; overflow policy set to drop (auto-queued builds returned to inbox).',
      now,
    );
    nextState = dropRes.state;
    droppedCount = dropRes.droppedCount;
  }
  const saved = writeState(nextState, statePath);
  return {
    ok: true,
    droppedCount,
    budget: getBudgetSnapshot(saved, config, { now }),
    state: saved,
    config,
    view: buildViewPayload(saved, config, options.env, { ...authOpts(options), now }),
  };
}

/**
 * Updates developer setup preferences (impact focus, avoids, repo priorities,
 * custom guidance) and clears the ideator context hash so the next scan adapts immediately.
 */
export function updateSpeculativePreferences(patch = {}, options = {}) {
  const validation = validatePreferencesPatch(patch);
  if (!validation.ok) {
    return { ok: false, code: validation.code, error: validation.error };
  }
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const currentConfig = loadConfig({ userConfigPath, defaultsPath });
  const mergedRaw = {
    ...(currentConfig.preferences || {}),
    ...patch,
  };
  if (patch.configured === undefined && patch.dismissedSetup !== true) {
    mergedRaw.configured = true;
  }
  const normalized = normalizePreferences(mergedRaw);
  saveUserConfig({ preferences: normalized }, userConfigPath);
  const { state, config } = loadSyncedStateAndConfig({
    statePath,
    userConfigPath,
    defaultsPath,
    now: options.now,
  });
  const saved = writeState({ ...state, lastIdeatorContextHash: '' }, statePath);
  return {
    ok: true,
    preferences: config.preferences,
    state: saved,
    config,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Adds a manual (pinned by default) Taste Memory rule.
 */
export function addMemoryRule(input = {}, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const res = addTasteMemoryRule(state, input, {
    now: options.now,
    maxRules: config.memory?.maxRules ?? 8,
  });
  if (res.code !== 'OK' || !res.rule) {
    return { ok: false, code: res.code, error: res.error || 'Invalid rule.' };
  }
  const saved = writeState(res.state, statePath);
  return {
    ok: true,
    rule: res.rule,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Toggles or sets the pinned status on an existing Taste Memory rule.
 */
export function pinMemoryRule(ruleId, pinned, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const res = setTasteMemoryRulePinned(state, ruleId, pinned, { now: options.now });
  if (res.code !== 'OK' || !res.rule) {
    return { ok: false, code: res.code, error: `Taste memory rule "${ruleId}" not found.` };
  }
  const saved = writeState(res.state, statePath);
  return {
    ok: true,
    rule: res.rule,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Forgets (deletes) an existing Taste Memory rule.
 */
export function forgetMemoryRule(ruleId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const res = forgetTasteMemoryRule(state, ruleId);
  if (res.code !== 'OK') {
    return { ok: false, code: res.code, error: `Taste memory rule "${ruleId}" not found.` };
  }
  const saved = writeState(res.state, statePath);
  return {
    ok: true,
    removed: res.removed,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Runs an on-demand Taste Memory distillation pass from ratings, outcomes, and setup
 * preferences. Preserves user-pinned rules and records real token usage.
 */
export async function refreshTasteMemory(options = {}) {
  const { state: initialState, config, statePath } = loadSyncedStateAndConfig(options);
  const now = options.now || new Date();
  const budget = getBudgetSnapshot(initialState, config);
  if (budget.ideatorCallsRemaining <= 0) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      error: 'Daily ideation call cap reached; raise Ideation calls under Budget & calibration to refresh memory.',
    };
  }
  if (budget.agyTokensRemaining <= 0) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      error: 'Daily AGY token limit reached; raise AGY token limit under Budget & calibration to refresh memory.',
    };
  }
  const mem = normalizeTasteMemory(initialState.tasteMemory, 0);
  const pinnedRules = mem.rules.filter((r) => r.pinned);
  const maxRules = Math.max(2, Math.min(16, Number(config.memory?.maxRules ?? 8)));
  if (pinnedRules.length >= maxRules) {
    return {
      ok: false,
      code: 'SLOTS_FULL',
      error: `All ${maxRules} taste memory slots are pinned. Unpin or forget a rule to distill new ones.`,
      state: initialState,
      view: buildViewPayload(initialState, config, options.env, authOpts(options)),
    };
  }
  const maxNewRules = Math.max(1, maxRules - pinnedRules.length);

  const feedbackSummary = buildFeedbackSummary(initialState, config);
  const distillRes = await distillTasteMemory(
    {
      preferences: config.preferences,
      pinnedRules,
      ratings: initialState.ratings || [],
      history: initialState.history || [],
      validityFeedback: feedbackSummary.validityFeedback || [],
    },
    {
      ideatorConfig: config.ideator,
      env: options.env,
      agyExecImpl: options.agyExecImpl,
      existsSyncImpl: options.existsSyncImpl,
      maxNewRules,
      onProgress: options.onProgress,
    },
  );

  // Re-read fresh state to preserve concurrent changes while distillation ran
  const latest = loadSyncedStateAndConfig({ ...options, now });
  if (!distillRes.ok) {
    const failedMem = normalizeTasteMemory(latest.state.tasteMemory, 0);
    const saved = writeState(
      {
        ...latest.state,
        tasteMemory: {
          ...failedMem,
          lastStatus: distillRes.status || 'error',
          lastError: distillRes.error || 'Taste memory distillation failed.',
        },
      },
      statePath,
    );
    return {
      ok: false,
      code: distillRes.status === 'no_signals' ? 'NO_SIGNALS' : distillRes.status === 'unconfigured' ? 'UNCONFIGURED' : 'DISTILL_ERROR',
      status: distillRes.status,
      error: distillRes.error,
      state: saved,
      view: buildViewPayload(saved, latest.config, options.env, authOpts(options)),
    };
  }

  const distillTokens =
    Number(distillRes.usage?.inputTokens || 0) + Number(distillRes.usage?.outputTokens || 0);
  const applied = applyDistilledTasteRules(latest.state, distillRes.rules, {
    now,
    maxRules,
    signalCountSnapshot: mem.signalCounter,
    status: 'ok',
    error: '',
  });
  const merged = {
    ...applied.state,
    dailyUsage: {
      ...applied.state.dailyUsage,
      ideatorCalls: Number(applied.state.dailyUsage.ideatorCalls || 0) + 1,
      ideatorTokensUsed: Number(applied.state.dailyUsage.ideatorTokensUsed || 0) + distillTokens,
      tokensUsed: Number(applied.state.dailyUsage.tokensUsed || 0) + distillTokens,
    },
    stats: {
      ...applied.state.stats,
      ideatorCallsTotal: Number(applied.state.stats.ideatorCallsTotal || 0) + 1,
      lifetimeAgyTokensUsed: Number(applied.state.stats.lifetimeAgyTokensUsed || 0) + distillTokens,
      lifetimeTokensUsed: Number(applied.state.stats.lifetimeTokensUsed || 0) + distillTokens,
    },
  };
  const saved = writeState(merged, statePath);
  return {
    ok: true,
    status: 'ok',
    rules: applied.rules,
    usage: distillRes.usage,
    state: saved,
    view: buildViewPayload(saved, latest.config, options.env, authOpts(options)),
  };
}

function resolveRegisteredRepoTarget(rawRepoOrName, config) {
  if (typeof rawRepoOrName !== 'string' || !rawRepoOrName.trim() || rawRepoOrName.includes('\0')) {
    return null;
  }
  const trimmed = rawRepoOrName.trim();
  const regList = config.backlog?.registeredRepos || [];
  // Match by registered repo name (case-insensitive) first
  const byName = regList.find((r) => r.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) return byName;
  const abs = path.resolve(expandTildePath(trimmed));
  const byPath = regList.find((r) => path.resolve(r.path) === abs);
  if (byPath) return byPath;
  // Also match symlink/worktree paths resolving to the same registered primary git root
  if (fs.existsSync(abs)) {
    const gitRoot = findGitRootFast(abs);
    if (gitRoot) {
      const primary = resolvePrimaryRepoRoot(gitRoot);
      const byPrimary = regList.find((r) => path.resolve(r.path) === primary);
      if (byPrimary) return byPrimary;
    }
  }
  return null;
}

/**
 * Discovers local git repos under configured scanRoots (default ~/Github) for quick-add.
 */
export function discoverBacklogRepos(options = {}) {
  const { userConfigPath, defaultsPath } = resolvePaths(options);
  const config = loadConfig({ userConfigPath, defaultsPath });
  const scanRoots = Array.isArray(options.scanRoots) && options.scanRoots.length > 0
    ? options.scanRoots
    : config.backlog?.scanRoots || ['~/Github'];
  return discoverLocalRepos(scanRoots, {
    registeredRepos: config.backlog?.registeredRepos || [],
    ignoreRepos: config.preferences?.ignoreRepos || [],
    maxRepos: options.maxRepos ?? 24,
  });
}

/**
 * Registers a local git repository in the watched Projects & Backlog register.
 */
export function registerBacklogRepo(rawRepoPath, options = {}) {
  if (typeof rawRepoPath !== 'string' || !rawRepoPath.trim() || rawRepoPath.includes('\0')) {
    return { ok: false, code: 'INVALID_REPO', error: 'repoPath must be a valid local directory path.' };
  }
  const abs = path.resolve(expandTildePath(rawRepoPath));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { ok: false, code: 'NOT_FOUND', error: `Repository directory does not exist: ${abs}` };
  }
  const gitRoot = findGitRootFast(abs);
  if (!gitRoot) {
    return { ok: false, code: 'NOT_A_GIT_REPO', error: `Directory is not a git repository: ${abs}` };
  }
  const primary = resolvePrimaryRepoRoot(gitRoot);
  const repoName = path.basename(primary);
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const currentConfig = loadConfig({ userConfigPath, defaultsPath });
  const existingList = currentConfig.backlog?.registeredRepos || [];
  const already = existingList.find((r) => path.resolve(r.path) === primary);
  if (!already && existingList.length >= 20) {
    return { ok: false, code: 'LIMIT_REACHED', error: 'Maximum of 20 watched repositories reached.' };
  }
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const nextList = already
    ? existingList
    : [...existingList, { path: primary, name: repoName, addedAt: nowIso }];
  saveUserConfig({ backlog: { ...currentConfig.backlog, registeredRepos: nextList } }, userConfigPath);
  const { state, config } = loadSyncedStateAndConfig({
    statePath,
    userConfigPath,
    defaultsPath,
    now: options.now,
  });
  const saved = writeState({ ...state, lastIdeatorContextHash: '' }, statePath);
  return {
    ok: true,
    repo: already || { path: primary, name: repoName, addedAt: nowIso },
    alreadyRegistered: Boolean(already),
    state: saved,
    config,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Removes a repository from the watched Projects & Backlog register.
 */
export function unregisterBacklogRepo(rawRepoOrName, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const currentConfig = loadConfig({ userConfigPath, defaultsPath });
  const existingList = currentConfig.backlog?.registeredRepos || [];
  const target = resolveRegisteredRepoTarget(rawRepoOrName, currentConfig);
  if (!target) {
    return { ok: false, code: 'NOT_FOUND', error: `Watched repository "${rawRepoOrName}" not found.` };
  }
  const nextList = existingList.filter((r) => path.resolve(r.path) !== path.resolve(target.path));
  if (nextList.length === existingList.length) {
    return { ok: false, code: 'NOT_FOUND', error: `Watched repository "${rawRepoOrName}" is not registered.` };
  }
  saveUserConfig({ backlog: { ...currentConfig.backlog, registeredRepos: nextList } }, userConfigPath);
  const { state, config } = loadSyncedStateAndConfig({
    statePath,
    userConfigPath,
    defaultsPath,
    now: options.now,
  });
  const saved = writeState({ ...state, lastIdeatorContextHash: '' }, statePath);
  return {
    ok: true,
    removed: target,
    state: saved,
    config,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

function collectRepoAmbientBundle(repoPath, config, state, crossRepoContext = null, options = {}) {
  const amb = config.ambientContext || {};
  const repoCtx = inspectRepoContext(repoPath);
  const roadmapDocs = collectRepoRoadmapDocs(repoPath, { smartDocs: amb.smartDocs !== false });
  const projectLaws = amb.projectLaws !== false ? collectRepoProjectLaws(repoPath) : { files: [], digest: '', lawsHash: '' };
  const reviewDebt = amb.reviewDebt !== false ? collectRepoReviewDebt(repoPath, { now: options.now }) : { items: [], reviewDebtHash: '' };
  const astInsights = amb.astGraph !== false ? queryAstRepoInsights(repoPath) : null;
  const xrHash = amb.crossRepo !== false && crossRepoContext?.crossRepoHash ? crossRepoContext.crossRepoHash : '';
  const sourceHash = crypto
    .createHash('sha1')
    .update(
      [
        repoCtx.headSha || '',
        roadmapDocs.docHash || '',
        projectLaws.lawsHash || '',
        reviewDebt.reviewDebtHash || '',
        astInsights?.astHash || '',
        xrHash,
      ].join('|'),
    )
    .digest('hex')
    .slice(0, 16);
  const ambientSummary = {
    docsCount: roadmapDocs.files.length,
    manifestCount: roadmapDocs.manifestItems.length,
    openChecklistsCount: roadmapDocs.openChecklists?.length || 0,
    hasProjectLaws: Boolean(projectLaws.files.length > 0),
    reviewDebtCount: reviewDebt.items.length,
    hasAstGraph: Boolean(astInsights?.available),
    untestedHubsCount: astInsights?.untestedHighFanInHubs?.length || 0,
    driftCount: astInsights?.driftFindings?.length || 0,
    crossRepoLinked: Boolean(xrHash),
  };
  return {
    repoCtx,
    roadmapDocs,
    projectLaws,
    reviewDebt,
    astInsights,
    crossRepoContext: amb.crossRepo !== false ? crossRepoContext : null,
    sourceHash,
    ambientSummary,
  };
}

/**
 * Syncs a repository's dependency register from its roadmap/status planning docs,
 * open checklists, project laws, cross-review debt, AST structural insights, and
 * optional `.speculative/backlog.json`. Uses combined sourceHash caching unless
 * `options.force === true`.
 */
export async function syncRepoBacklog(rawRepoOrName, options = {}) {
  const { state: initialState, config, statePath } = loadSyncedStateAndConfig(options);
  const target = resolveRegisteredRepoTarget(rawRepoOrName, config);
  if (!target || !fs.existsSync(target.path)) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: `Repository "${rawRepoOrName}" is not watched yet; watch it in Settings or run "projects add <repo>" first.`,
    };
  }
  const now = options.now || new Date();
  const regPaths = (config.backlog?.registeredRepos || [])
    .filter((r) => !isRepoIgnored({ repoPath: r.path, repoName: r.name }, config.preferences?.ignoreRepos))
    .map((r) => r.path);
  const crossRepoContext =
    config.ambientContext?.crossRepo !== false
      ? buildCrossRepoContext(regPaths, { backlogRepos: initialState.backlog?.repos })
      : null;
  const bundle = collectRepoAmbientBundle(target.path, config, initialState, crossRepoContext, { now });
  const { repoCtx, roadmapDocs, projectLaws, reviewDebt, astInsights, sourceHash, ambientSummary } = bundle;

  const backlogState = normalizeBacklogState(initialState.backlog);
  const existingEntry = backlogState.repos[target.path];
  if (
    !options.force &&
    existingEntry &&
    existingEntry.sourceHash === sourceHash &&
    existingEntry.lastStatus === 'ok'
  ) {
    return {
      ok: true,
      cached: true,
      repo: target,
      items: evaluateBacklogGraph(existingEntry.items).items,
      usage: { inputTokens: 0, outputTokens: 0 },
      state: initialState,
      view: buildViewPayload(initialState, config, options.env, authOpts(options)),
    };
  }

  const needsLlm =
    roadmapDocs.files.length > 0 ||
    (roadmapDocs.openChecklists?.length || 0) > 0 ||
    reviewDebt.items.length > 0 ||
    Boolean(
      astInsights?.available &&
        ((astInsights.untestedHighFanInHubs || []).length > 0 || (astInsights.driftFindings || []).length > 0),
    );
  const budget = getBudgetSnapshot(initialState, config);
  if (needsLlm && budget.ideatorCallsRemaining <= 0) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      error: 'Daily ideation call cap reached; raise Ideation calls under Budget & calibration to sync docs.',
    };
  }
  if (needsLlm && budget.agyTokensRemaining <= 0) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      error: 'Daily AGY token limit reached; raise AGY token limit under Budget & calibration to sync docs.',
    };
  }

  const feedbackSummary = buildFeedbackSummary(initialState, config);
  const extractRes = await extractRepoBacklog(
    {
      repoContext: repoCtx,
      roadmapDocs,
      projectLaws,
      reviewDebt,
      astInsights,
      crossRepoContext: bundle.crossRepoContext,
      existingItems: existingEntry?.items || [],
      preferences: feedbackSummary.preferences,
      tasteRules: feedbackSummary.tasteRules,
    },
    {
      ideatorConfig: config.ideator,
      env: options.env,
      agyExecImpl: options.agyExecImpl,
      existsSyncImpl: options.existsSyncImpl,
      maxItems: Math.min(12, Number(config.backlog?.maxItemsPerRepo ?? 18)),
      onProgress: options.onProgress,
    },
  );

  // Re-read fresh state before merging to preserve concurrent edits
  const latest = loadSyncedStateAndConfig({ ...options, now });
  if (!extractRes.ok) {
    const latestBacklog = normalizeBacklogState(latest.state.backlog);
    const prevEntry = latestBacklog.repos[target.path] || {
      repoPath: target.path,
      repoName: target.name,
      lastSyncedAt: null,
      lastAttemptAt: null,
      sourceHash: '',
      lastStatus: 'idle',
      lastError: '',
      items: [],
    };
    const saved = writeState(
      {
        ...latest.state,
        backlog: {
          repos: {
            ...latestBacklog.repos,
            [target.path]: {
              ...prevEntry,
              lastAttemptAt: now.toISOString(),
              lastStatus: extractRes.status || 'error',
              lastError: extractRes.error || 'Backlog sync failed.',
              ambientSummary,
            },
          },
        },
      },
      statePath,
    );
    return {
      ok: false,
      code:
        extractRes.status === 'no_docs'
          ? 'NO_DOCS'
          : extractRes.status === 'unconfigured'
            ? 'UNCONFIGURED'
            : 'SYNC_ERROR',
      status: extractRes.status,
      error: extractRes.error,
      state: saved,
      view: buildViewPayload(saved, latest.config, options.env, authOpts(options)),
    };
  }

  const isPartialFallback = extractRes.model === 'manifest_fallback';
  const applied = applySyncedBacklogItems(latest.state, target.path, target.name, extractRes.items, {
    now,
    maxItemsPerRepo: latest.config.backlog?.maxItemsPerRepo ?? 18,
    sourceHash: isPartialFallback ? existingEntry?.sourceHash || '' : sourceHash,
    status: isPartialFallback ? 'partial' : 'ok',
    error: isPartialFallback ? extractRes.warning || 'Loaded manifest fallback; markdown doc scan failed.' : '',
    ambientSummary,
  });
  const usedLlm = extractRes.model !== 'manifest' && !isPartialFallback;
  const tokens = Number(extractRes.usage?.inputTokens || 0) + Number(extractRes.usage?.outputTokens || 0);
  const merged = usedLlm
    ? {
        ...applied.state,
        dailyUsage: {
          ...applied.state.dailyUsage,
          ideatorCalls: Number(applied.state.dailyUsage.ideatorCalls || 0) + 1,
          ideatorTokensUsed: Number(applied.state.dailyUsage.ideatorTokensUsed || 0) + tokens,
          tokensUsed: Number(applied.state.dailyUsage.tokensUsed || 0) + tokens,
        },
        stats: {
          ...applied.state.stats,
          ideatorCallsTotal: Number(applied.state.stats.ideatorCallsTotal || 0) + 1,
          lifetimeAgyTokensUsed: Number(applied.state.stats.lifetimeAgyTokensUsed || 0) + tokens,
          lifetimeTokensUsed: Number(applied.state.stats.lifetimeTokensUsed || 0) + tokens,
        },
      }
    : applied.state;
  const saved = writeState(merged, statePath);
  return {
    ok: true,
    cached: false,
    partial: isPartialFallback,
    warning: isPartialFallback ? extractRes.warning || '' : '',
    repo: target,
    items: evaluateBacklogGraph(applied.entry.items).items,
    ambientSummary,
    usage: extractRes.usage,
    state: saved,
    view: buildViewPayload(saved, latest.config, options.env, authOpts(options)),
  };
}

/**
 * Adds a manual (pinned by default) item to a watched repo's dependency register,
 * optionally persisting it into the repository itself (`.speculative/backlog.json`
 * and/or a repo markdown backlog checklist like `docs/BACKLOG.md` or `ROADMAP.md`).
 */
export function addBacklogItem(rawRepoOrName, input = {}, options = {}) {
  const writeTarget = normalizeRepoWriteTarget(
    input?.writeToRepo ?? options?.writeToRepo,
    'local',
  );
  if (!writeTarget) {
    return {
      ok: false,
      code: 'INVALID_WRITE_TARGET',
      error: 'writeToRepo must be one of: manifest, markdown, both, or local.',
    };
  }
  const markdownFile =
    typeof (input?.markdownFile ?? options?.markdownFile) === 'string'
      ? String(input?.markdownFile ?? options?.markdownFile).trim()
      : '';
  const autoWatch = Boolean(input?.autoWatch || options?.autoWatch);

  let { state, config, statePath } = loadSyncedStateAndConfig(options);
  let target = resolveRegisteredRepoTarget(rawRepoOrName, config);
  let autoWatched = false;
  if (!target && autoWatch) {
    const reg = registerBacklogRepo(rawRepoOrName, options);
    if (!reg.ok) return reg;
    autoWatched = !reg.alreadyRegistered;
    ({ state, config, statePath } = loadSyncedStateAndConfig(options));
    target = resolveRegisteredRepoTarget(reg.repo?.path || rawRepoOrName, config);
  }
  if (!target) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: `Repository "${rawRepoOrName}" is not watched yet; watch it in Settings or run "projects add <repo>" first.`,
    };
  }
  // Validate any explicit markdown path before mutating state or writing manifest
  if ((writeTarget === 'markdown' || writeTarget === 'both') && markdownFile) {
    const mdCheck = validateRepoRelativeMarkdownPath(target.path, markdownFile);
    if (!mdCheck.ok) return mdCheck;
  }

  const shouldSaveSpec = Boolean(input.saveSpec === true || options.saveSpec === true);
  const normalizedInputSpec = normalizeTaskSpec(
    input.taskSpec || {
      kind: input.kind,
      why: input.why,
      whatItDoes: input.whatItDoes,
      checklist: input.checklist,
      nonGoals: input.nonGoals,
      verification: input.verification,
      specPath: input.specPath,
    },
    input,
    { synthesize: shouldSaveSpec },
  );
  const enrichedInput = {
    ...input,
    ...(normalizedInputSpec ? { taskSpec: normalizedInputSpec } : {}),
    ...(!input.summary && normalizedInputSpec?.why ? { summary: normalizedInputSpec.why } : {}),
  };

  let specWrite = null;
  if (shouldSaveSpec) {
    specWrite = saveTaskSpecToRepo(
      target.path,
      {
        ...enrichedInput,
        status: enrichedInput.status || 'planned',
      },
      {
        backlogPath: markdownFile || undefined,
        writeFeaturesIndex: options.writeFeaturesIndex !== false,
        writeBacklog: options.writeBacklog !== false,
        allowDirty: Boolean(options.allowDirty),
        now: options.now,
      },
    );
    if (specWrite?.ok && specWrite.specPath) {
      enrichedInput.specPath = specWrite.specPath;
      enrichedInput.sourceDoc = enrichedInput.sourceDoc || specWrite.specPath;
      enrichedInput.taskSpec = specWrite.taskSpec;
    }
  }

  const res = addBacklogItemInState(state, target.path, target.name, enrichedInput, {
    now: options.now,
    maxItemsPerRepo: config.backlog?.maxItemsPerRepo ?? 18,
  });
  if (res.code !== 'OK' || !res.item) {
    return { ok: false, code: res.code, error: res.error || 'Invalid backlog item.' };
  }

  const canonicalRepo = resolveRepoCanonicalKey(target.path) || target.path;
  const closure = normalizeFederatedClosureState(res.state?.federatedClosure);
  const repoWrites = [];
  let sourceDoc = res.item.sourceDoc || '';
  let finalKey = res.item.key;

  if (writeTarget === 'manifest' || writeTarget === 'both') {
    const mRes = upsertRepoBacklogManifestItem(canonicalRepo, res.item, { now: options.now });
    if (!mRes.ok) return mRes;
    if (mRes.fileHash) {
      closure.selfWrittenFileHashes[`${canonicalRepo}:${CANONICAL_MANIFEST_REL_PATH}`] = mRes.fileHash;
    }
    sourceDoc = CANONICAL_MANIFEST_REL_PATH;
    if (mRes.item?.key) finalKey = mRes.item.key;
    repoWrites.push({
      kind: 'manifest',
      relPath: mRes.relPath,
      created: Boolean(mRes.created),
      updated: Boolean(mRes.updated),
      tracked: Boolean(mRes.tracked),
      ignored: Boolean(mRes.ignored),
    });
  }

  if (specWrite?.ok) {
    for (const [relPath, hash] of Object.entries(specWrite.fileHashes || {})) {
      closure.selfWrittenFileHashes[`${canonicalRepo}:${relPath}`] = hash;
    }
    if (specWrite.specWritten) {
      repoWrites.push({
        kind: 'spec',
        relPath: specWrite.specPath,
        created: Boolean(specWrite.specCreated),
        updated: Boolean(specWrite.specUpdated),
      });
    }
    if (specWrite.featuresUpdated && specWrite.featuresPath) {
      repoWrites.push({
        kind: 'features',
        relPath: specWrite.featuresPath,
        updated: true,
      });
    }
    if (specWrite.backlogUpdated && specWrite.backlogPath) {
      repoWrites.push({
        kind: 'markdown',
        relPath: specWrite.backlogPath,
        updated: true,
      });
    }
  }

  // Avoid double-writing docs/BACKLOG.md when saveTaskSpecToRepo already wrote the rich linked entry
  const specAlreadyWroteBacklog = Boolean(specWrite?.ok && specWrite.backlogPath);
  if ((writeTarget === 'markdown' || writeTarget === 'both') && !specAlreadyWroteBacklog) {
    const mdRes = appendRepoMarkdownBacklogItem(canonicalRepo, markdownFile, res.item);
    if (!mdRes.ok) return mdRes;
    if (mdRes.fileHash) {
      closure.selfWrittenFileHashes[`${canonicalRepo}:${mdRes.relPath}`] = mdRes.fileHash;
    }
    if (!sourceDoc) sourceDoc = mdRes.relPath;
    repoWrites.push({
      kind: 'markdown',
      relPath: mdRes.relPath,
      line: Number(mdRes.line || 0),
      created: Boolean(mdRes.created),
      deduplicated: Boolean(mdRes.deduplicated),
      tracked: Boolean(mdRes.tracked),
      ignored: Boolean(mdRes.ignored),
    });
  }

  // Persist updated sourceDoc/key and selfWrittenFileHashes into state
  let nextState = res.state;
  let finalItem = res.item;
  if (sourceDoc !== res.item.sourceDoc || finalKey !== res.item.key || repoWrites.length > 0) {
    const repoKey = path.resolve(target.path);
    const repoEntry = nextState.backlog?.repos?.[repoKey];
    if (repoEntry && Array.isArray(repoEntry.items)) {
      const nextItems = repoEntry.items.map((it) => {
        if (!it || it.id !== res.item.id) return it;
        finalItem = {
          ...it,
          ...(sourceDoc ? { sourceDoc } : {}),
          ...(finalKey ? { key: finalKey } : {}),
        };
        return finalItem;
      });
      nextState = {
        ...nextState,
        backlog: {
          ...nextState.backlog,
          repos: {
            ...nextState.backlog.repos,
            [repoKey]: { ...repoEntry, items: nextItems },
          },
        },
        federatedClosure: closure,
      };
    } else if (repoWrites.length > 0) {
      nextState = { ...nextState, federatedClosure: closure };
    }
  }

  const saved = writeState(nextState, statePath);
  return {
    ok: true,
    repo: target,
    item: finalItem,
    updated: Boolean(res.updated),
    autoWatched,
    writeToRepo: writeTarget,
    repoWrites,
    ...(specWrite ? { specWrite } : {}),
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Renders a Markdown spec preview for a proposal (`Why`, `What It Does`, `Detailed Checklist`).
 */
export function getProposalSpecPreview(proposalId, options = {}) {
  const { state } = loadSyncedStateAndConfig(options);
  const proposal = state.proposals.find((p) => p.id === proposalId);
  if (!proposal) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  const specPath = resolveFeatureSpecRelPath(proposal);
  const taskSpec = normalizeTaskSpec(proposal.taskSpec || proposal, proposal, { synthesize: true });
  const markdown = renderFeatureSpecMarkdown(
    { ...proposal, specPath, taskSpec },
    { status: proposal.status, now: options.now },
  );
  return {
    ok: true,
    proposal,
    specPath,
    taskSpec,
    markdown,
  };
}

/**
 * Persists a proposal's rich task spec to `<repo>/docs/features/<slug>.md`,
 * updates `<repo>/docs/FEATURES.md`, and links it in `<repo>/docs/BACKLOG.md`.
 */
export async function saveProposalSpecToRepo(proposalId, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  return withStateMutationLock(statePath, () => {
    const { state, config } = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now: options.now });
    const idx = state.proposals.findIndex((p) => p.id === proposalId);
    if (idx === -1) {
      return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
    }
    const proposal = state.proposals[idx];
    const targetRepo = options.repoPath || proposal.build?.repoRoot || proposal.repoPath;
    if (!targetRepo || !fs.existsSync(targetRepo)) {
      return { ok: false, code: 'NO_REPO', error: `Proposal "${proposalId}" has no valid git repository path.` };
    }
    const writeRes = saveTaskSpecToRepo(targetRepo, proposal, {
      specPath: options.specPath || proposal.specPath,
      status: options.status || proposal.status,
      writeFeaturesIndex: options.writeFeaturesIndex !== false,
      writeBacklog: options.writeBacklog !== false,
      allowDirty: Boolean(options.allowDirty),
      now: options.now,
    });
    if (!writeRes.ok) {
      return writeRes;
    }
    const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
    const updatedProposal = {
      ...proposal,
      specPath: writeRes.specPath,
      specSavedAt: nowIso,
      taskSpec: writeRes.taskSpec,
      updatedAt: nowIso,
    };
    const closure = normalizeFederatedClosureState(state.federatedClosure);
    const canonicalRepo = resolveRepoCanonicalKey(targetRepo) || targetRepo;
    for (const [relPath, hash] of Object.entries(writeRes.fileHashes || {})) {
      closure.selfWrittenFileHashes[`${canonicalRepo}:${relPath}`] = hash;
    }
    const nextProposals = [...state.proposals];
    nextProposals[idx] = updatedProposal;
    const saved = writeState({ ...state, proposals: nextProposals, federatedClosure: closure }, statePath);
    return {
      ok: true,
      ...writeRes,
      proposal: updatedProposal,
      state: saved,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  });
}

/**
 * Updates a backlog item (e.g. marking `done` to unblock downstream dependents)
 * and syncs changes back to `.speculative/backlog.json` or repo markdown when backed by a repo file.
 */
export function updateBacklogItem(rawRepoOrName, itemId, patch = {}, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const target = resolveRegisteredRepoTarget(rawRepoOrName, config);
  if (!target) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: `Repository "${rawRepoOrName}" is not watched yet; watch it in Settings or run "projects add <repo>" first.`,
    };
  }
  const res = updateBacklogItemInState(state, target.path, itemId, patch, { now: options.now });
  if (res.code !== 'OK' || !res.item) {
    return { ok: false, code: res.code, error: res.error || 'Failed to update backlog item.' };
  }
  let nextState = res.state;
  const repoSync = [];
  if (options.syncRepo !== false) {
    const canonicalRepo = resolveRepoCanonicalKey(target.path) || target.path;
    const closure = normalizeFederatedClosureState(nextState?.federatedClosure);
    let closureChanged = false;
    if (res.item.sourceDoc === CANONICAL_MANIFEST_REL_PATH) {
      const hashKey = `${canonicalRepo}:${CANONICAL_MANIFEST_REL_PATH}`;
      const mRes = updateRepoBacklogManifestItem(
        canonicalRepo,
        { key: res.item.key, title: res.item.title },
        patch,
        {
          allowDirty: options.allowDirtyRepo !== false,
          expectedSelfHash: closure.selfWrittenFileHashes[hashKey] || '',
          now: options.now,
        },
      );
      if (mRes.ok) {
        if (mRes.fileHash) {
          closure.selfWrittenFileHashes[hashKey] = mRes.fileHash;
          closureChanged = true;
        }
        repoSync.push({ kind: 'manifest', relPath: mRes.relPath, status: mRes.status });
      }
    } else if (
      typeof res.item.sourceDoc === 'string' &&
      /\.md$/i.test(res.item.sourceDoc) &&
      (patch.status === 'done' || patch.status === 'todo')
    ) {
      const hashKey = `${canonicalRepo}:${res.item.sourceDoc}`;
      const mdRes = toggleMarkdownChecklistLine(canonicalRepo, res.item.sourceDoc, res.item.title, {
        checked: patch.status === 'done',
        allowDirty: false,
        expectedSelfHash: closure.selfWrittenFileHashes[hashKey] || '',
      });
      if (mdRes.ok) {
        if (mdRes.fileHash) {
          closure.selfWrittenFileHashes[hashKey] = mdRes.fileHash;
          closureChanged = true;
        }
        repoSync.push({ kind: 'markdown', relPath: mdRes.relPath, line: mdRes.line, checked: mdRes.checked });
      }
    }
    if (closureChanged) {
      nextState = { ...nextState, federatedClosure: closure };
    }
  }

  // If marked done or dismissed, mark any matching proposed inbox card stale cleanly
  if (res.item.status === 'done' || res.item.status === 'dismissed') {
    const linked = nextState.proposals.filter(
      (p) => p.status === 'proposed' && p.backlogItemId === res.item.id,
    );
    if (linked.length > 0) {
      nextState = markProposalsStale(
        nextState,
        linked.map((p) => ({
          proposalId: p.id,
          reason: `Backlog item was marked ${res.item.status} in Projects & backlog.`,
        })),
        { now: options.now },
      ).state;
    }
  }
  const saved = writeState(nextState, statePath);
  return {
    ok: true,
    repo: target,
    item: res.item,
    repoSync,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Removes a backlog item from a watched repository's dependency register
 * and removes its corresponding entry from `.speculative/backlog.json` if backed by the repo manifest.
 */
export function removeBacklogItem(rawRepoOrName, itemId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const target = resolveRegisteredRepoTarget(rawRepoOrName, config);
  if (!target) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      error: `Repository "${rawRepoOrName}" is not watched yet; watch it in Settings or run "projects add <repo>" first.`,
    };
  }
  const res = removeBacklogItemInState(state, target.path, itemId);
  if (res.code !== 'OK' || !res.removed) {
    return { ok: false, code: res.code, error: res.error || 'Backlog item not found.' };
  }
  let nextState = res.state;
  const repoSync = [];
  if (options.syncRepo !== false && res.removed.sourceDoc === CANONICAL_MANIFEST_REL_PATH) {
    const canonicalRepo = resolveRepoCanonicalKey(target.path) || target.path;
    const closure = normalizeFederatedClosureState(nextState?.federatedClosure);
    const hashKey = `${canonicalRepo}:${CANONICAL_MANIFEST_REL_PATH}`;
    const mRes = removeRepoBacklogManifestItem(
      canonicalRepo,
      { key: res.removed.key, title: res.removed.title },
      {
        allowDirty: options.allowDirtyRepo !== false,
        expectedSelfHash: closure.selfWrittenFileHashes[hashKey] || '',
        now: options.now,
      },
    );
    if (mRes.ok) {
      if (mRes.fileHash) {
        closure.selfWrittenFileHashes[hashKey] = mRes.fileHash;
        nextState = { ...nextState, federatedClosure: closure };
      }
      repoSync.push({ kind: 'manifest', relPath: mRes.relPath, removed: true });
    }
  }
  const saved = writeState(nextState, statePath);
  return {
    ok: true,
    repo: target,
    removed: res.removed,
    repoSync,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

const MAX_AUTO_QUEUED_BUILDS = 6;

function nextQueueOrder(proposals = []) {
  let maxOrder = 0;
  for (const p of proposals) {
    if (p?.status !== 'queued') continue;
    const ord = Number(p.queue?.order);
    if (Number.isFinite(ord) && ord > maxOrder) maxOrder = ord;
  }
  return maxOrder + 1;
}

function minQueueOrder(proposals = []) {
  let minOrder = Infinity;
  for (const p of proposals) {
    if (p?.status !== 'queued') continue;
    const ord = Number(p.queue?.order);
    if (Number.isFinite(ord) && ord < minOrder) minOrder = ord;
  }
  return Number.isFinite(minOrder) ? minOrder : 1;
}

/**
 * Adds a `proposed` idea to the build queue (or upgrades an auto-queued item to manual priority).
 * Manual approvals always run ahead of `auto-budget` overflow in FIFO order.
 */
export function enqueueSpeculativeBuild(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }

  const proposal = state.proposals[idx];
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  if (proposal.status === 'building' || proposal.status === 'ready_branch') {
    return {
      ok: false,
      code: 'ALREADY_BUILDING',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  if (proposal.status !== 'proposed' && proposal.status !== 'queued') {
    return {
      ok: false,
      code: 'NOT_ELIGIBLE',
      error: `Proposal "${proposalId}" cannot be queued from status "${proposal.status}".`,
    };
  }

  const targetRepo = options.repoPath || proposal.repoPath;
  if (!targetRepo || !fs.existsSync(targetRepo)) {
    return {
      ok: false,
      code: 'NO_REPO',
      error: `Proposal "${proposalId}" has no valid git repository path.`,
    };
  }

  const priority = options.priority === 'auto' ? 'auto' : 'manual';
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const budget = getBudgetSnapshot(state, config, { now });

  if (priority === 'auto' && budget.tokenLimitReached && budget.tokenLimitOverflow === 'drop') {
    return {
      ok: false,
      code: 'TOKEN_LIMIT_DROPPED',
      dropped: true,
      error:
        'Daily token limit reached and overflow policy is set to drop; auto-build skipped (proposal kept in inbox).',
    };
  }

  const forNextDay = Boolean(
    options.forNextDay || proposal.queue?.forNextDay || budget.tokenLimitReached,
  );
  const defaultReason = budget.tokenLimitReached
    ? `Daily token limit reached; queued to start automatically tomorrow (${nextDayKey(now)}).`
    : budget.concurrentSlotsRemaining <= 0
      ? `All ${budget.maxConcurrentBuilds} concurrent build slots in use; queued to start next.`
      : 'Queued for speculative build.';
  const reason = (
    typeof options.reason === 'string' && options.reason.trim() ? options.reason.trim() : defaultReason
  ).slice(0, 200);

  const hasInstructionsOpt = typeof options.instructions === 'string';
  const cleanInstructions = hasInstructionsOpt ? sanitizeUserInstructions(options.instructions) : null;

  if (proposal.status === 'queued') {
    const prevPriority = proposal.queue?.priority === 'auto' ? 'auto' : 'manual';
    const instructionsChanged =
      hasInstructionsOpt && cleanInstructions !== sanitizeUserInstructions(proposal.userInstructions || '');
    if ((prevPriority === 'manual' || priority === 'auto') && !instructionsChanged) {
      const ordered = getOrderedBuildQueue(state.proposals);
      const pos = Math.max(1, ordered.findIndex((p) => p.id === proposal.id) + 1);
      return {
        ok: true,
        queued: true,
        alreadyQueued: true,
        forNextDay: Boolean(proposal.queue?.forNextDay),
        queuePosition: pos,
        queueReason: proposal.queue?.reason || reason,
        proposal,
        state,
        view: buildViewPayload(state, config, options.env, { ...authOpts(options), now }),
      };
    }
  }

  const nextGate = proposal.gate ? { ...proposal.gate } : undefined;
  if (nextGate && priority === 'manual') {
    delete nextGate.droppedByTokenLimit;
  }
  const updatedProposal = {
    ...proposal,
    ...(nextGate ? { gate: nextGate } : {}),
    status: 'queued',
    updatedAt: nowIso,
    queue: {
      ...(proposal.status === 'queued' && proposal.queue ? proposal.queue : {}),
      priority: proposal.status === 'queued' && proposal.queue?.priority === 'manual' ? 'manual' : priority,
      queuedAt: proposal.status === 'queued' && proposal.queue?.queuedAt ? proposal.queue.queuedAt : nowIso,
      order: proposal.status === 'queued' && Number.isFinite(proposal.queue?.order) ? proposal.queue.order : nextQueueOrder(state.proposals),
      reason: proposal.status === 'queued' && proposal.queue?.reason ? proposal.queue.reason : reason,
      forNextDay: proposal.status === 'queued' ? Boolean(proposal.queue?.forNextDay || forNextDay) : forNextDay,
    },
  };
  if (hasInstructionsOpt) {
    if (cleanInstructions) {
      updatedProposal.userInstructions = cleanInstructions;
      updatedProposal.userInstructionsUpdatedAt = nowIso;
    } else {
      delete updatedProposal.userInstructions;
      delete updatedProposal.userInstructionsUpdatedAt;
    }
  }
  const nextProposals = [...state.proposals];
  nextProposals[idx] = updatedProposal;
  const saved = writeState({ ...state, proposals: nextProposals }, statePath);
  const ordered = getOrderedBuildQueue(saved.proposals);
  const queuePosition = Math.max(1, ordered.findIndex((p) => p.id === proposal.id) + 1);
  return {
    ok: true,
    queued: true,
    alreadyQueued: false,
    forNextDay,
    queuePosition,
    queueReason: reason,
    proposal: updatedProposal,
    state: saved,
    view: buildViewPayload(saved, config, options.env, { ...authOpts(options), now }),
  };
}

/**
 * Removes a `queued` proposal from the build queue and returns it to `proposed`.
 */
export function unqueueSpeculativeBuild(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  const proposal = state.proposals[idx];
  if (proposal.status !== 'queued') {
    return {
      ok: false,
      code: 'NOT_QUEUED',
      error: `Proposal "${proposalId}" is not queued (status: ${proposal.status}).`,
    };
  }
  const nowIso = (options.now || new Date()).toISOString();
  const rawUpdatedProposal = { ...proposal, status: 'proposed', updatedAt: nowIso };
  delete rawUpdatedProposal.queue;
  const updatedProposal = clearStaleProposalAuthError(rawUpdatedProposal);
  const nextProposals = [...state.proposals];
  nextProposals[idx] = updatedProposal;
  const saved = writeState({ ...state, proposals: nextProposals }, statePath);
  return {
    ok: true,
    proposal: updatedProposal,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Moves a `queued` proposal to the front of the build queue (position #1, manual priority).
 */
export function promoteQueuedBuild(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  const proposal = state.proposals[idx];
  if (proposal.status !== 'queued') {
    return {
      ok: false,
      code: 'NOT_QUEUED',
      error: `Proposal "${proposalId}" is not queued (status: ${proposal.status}).`,
    };
  }
  const nowIso = (options.now || new Date()).toISOString();
  const frontOrder = minQueueOrder(state.proposals) - 1;
  const updatedProposal = {
    ...proposal,
    updatedAt: nowIso,
    queue: {
      ...(proposal.queue || {}),
      priority: 'manual',
      queuedAt: proposal.queue?.queuedAt || nowIso,
      order: frontOrder,
      promotedAt: nowIso,
    },
  };
  delete updatedProposal.queue.lastError;
  const nextProposals = [...state.proposals];
  nextProposals[idx] = updatedProposal;
  const saved = writeState({ ...state, proposals: nextProposals }, statePath);
  const ordered = getOrderedBuildQueue(saved.proposals);
  const queuePosition = Math.max(1, ordered.findIndex((p) => p.id === proposal.id) + 1);
  return {
    ok: true,
    queuePosition,
    proposal: updatedProposal,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Launches an isolated speculative worktree build for one proposal.
 * Enforces both concurrent build slots (`maxConcurrentBuilds`) and daily build/token caps
 * unless `options.force === true`. When `options.enqueueIfBusy === true`, proposals that
 * cannot start right away are cleanly placed in the build queue instead of failing.
 */
export async function launchSpeculativeBuild(proposalId, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);

  // Phase 1: Atomically check capacity, create the isolated worktree, and reserve the slot
  // on disk BEFORE awaiting any network dispatch so concurrent build/queue/drain callers
  // observe the reserved slot immediately and never overwrite each other's state.
  const phase1 = await withStateMutationLock(statePath, () => {
    const { state, config } = loadSyncedStateAndConfig(options);
    const idx = state.proposals.findIndex((p) => p.id === proposalId);
    if (idx === -1) {
      return { early: { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` } };
    }

    const proposal = state.proposals[idx];
    if (
      !options.recreate &&
      (proposal.status === 'building' || proposal.status === 'ready_branch') &&
      proposal.build?.worktreePath &&
      fs.existsSync(proposal.build.worktreePath)
    ) {
      return {
        early: {
          ok: true,
          alreadyBuilt: true,
          proposal,
          repoRoot: proposal.build.repoRoot || proposal.repoPath,
          worktreePath: proposal.build.worktreePath,
          branch: proposal.build.branch,
          baseCommit: proposal.build.baseCommit,
          briefPath: proposal.build.briefPath,
          dispatchStatus: proposal.build.dispatchStatus || 'worktree_ready',
          dispatchError: proposal.build.dispatchError || '',
          conversationId: proposal.build.conversationId || '',
          handoffCommand: proposal.build.handoffCommand || '',
          state,
          view: buildViewPayload(state, config, options.env, authOpts(options)),
        },
      };
    }

    const now = options.now instanceof Date ? options.now : new Date();
    const budget = getBudgetSnapshot(state, config, { now });
    const queuePriority = options.queuePriority === 'auto' ? 'auto' : 'manual';
    if (!options.force && budget.tokenLimitReached) {
      if (queuePriority === 'auto' && budget.tokenLimitOverflow === 'drop') {
        return {
          early: {
            ok: false,
            code: 'TOKEN_LIMIT_DROPPED',
            dropped: true,
            error: `Daily token limit reached (${budget.tokensUsed}/${budget.tokensCap}); overflow policy is drop (proposal kept in inbox).`,
          },
        };
      }
      const reason =
        budget.runningBuilds > 0
          ? `Daily token limit reached; finishing ${budget.runningBuilds} in-flight build${budget.runningBuilds === 1 ? '' : 's'} — queued for tomorrow (${nextDayKey(now)}).`
          : `Daily token limit reached; queued to start automatically tomorrow (${nextDayKey(now)}).`;
      if (options.enqueueIfBusy === true) {
        return {
          early: enqueueSpeculativeBuild(proposalId, {
            ...options,
            priority: queuePriority,
            forNextDay: true,
            reason,
          }),
        };
      }
      return {
        early: {
          ok: false,
          code: 'BUDGET_EXHAUSTED',
          tokenLimitReached: true,
          error: `Daily token limit reached (${budget.tokensUsed}/${budget.tokensCap}).`,
        },
      };
    }
    if (!options.force && budget.concurrentSlotsRemaining <= 0) {
      const reason = `All ${budget.maxConcurrentBuilds} concurrent build slots in use (${budget.runningBuilds}/${budget.maxConcurrentBuilds} running).`;
      if (options.enqueueIfBusy === true) {
        return {
          early: enqueueSpeculativeBuild(proposalId, {
            ...options,
            priority: queuePriority,
            reason,
          }),
        };
      }
      return {
        early: {
          ok: false,
          code: 'CONCURRENCY_LIMIT',
          error: `${reason} Queue the idea or verify/discard an active build first.`,
        },
      };
    }

    const targetRepo = options.repoPath || proposal.repoPath;
    if (!targetRepo || !fs.existsSync(targetRepo)) {
      return {
        early: {
          ok: false,
          code: 'NO_REPO',
          error: `Proposal "${proposalId}" has no valid git repository path.`,
        },
      };
    }

    let worktreeInfo;
    try {
      worktreeInfo = createSpeculativeWorktree(targetRepo, proposal.slug || proposal.title, {
        baseRef: options.baseRef || proposal.branchContext || '',
      });
    } catch (err) {
      return {
        early: {
          ok: false,
          code: 'WORKTREE_ERROR',
          error: err?.message || String(err),
        },
      };
    }

    const nowIso = (options.now || new Date()).toISOString();
    const effectiveProposal = { ...proposal };
    if (typeof options.instructions === 'string') {
      const cleanInstructions = sanitizeUserInstructions(options.instructions);
      if (cleanInstructions) {
        effectiveProposal.userInstructions = cleanInstructions;
        effectiveProposal.userInstructionsUpdatedAt = nowIso;
      } else {
        delete effectiveProposal.userInstructions;
        delete effectiveProposal.userInstructionsUpdatedAt;
      }
    }

    const prompt = buildSpeculativePrompt(effectiveProposal, worktreeInfo, config);
    const briefPath = writeWorktreeBrief(effectiveProposal, worktreeInfo, config, prompt);
    const approxBuildPromptTokens = estimateTokensFromText(prompt);
    const handoffCommand = `cd ${shellQuote(worktreeInfo.worktreePath)} && cat ${BRIEF_FILENAME}`;

    const nextGate = effectiveProposal.gate ? { ...effectiveProposal.gate } : undefined;
    if (nextGate) {
      delete nextGate.droppedByTokenLimit;
      delete nextGate.deferredByTokenLimit;
    }
    const authorModel = inferBuildAuthorModel(effectiveProposal, null, config);
    const authorFamily = inferBuildAuthorFamily(effectiveProposal, { authorModel }, config);
    const reservedProposal = {
      ...effectiveProposal,
      ...(nextGate ? { gate: nextGate } : {}),
      status: 'building',
      updatedAt: nowIso,
      build: {
        repoRoot: worktreeInfo.repoRoot,
        worktreePath: worktreeInfo.worktreePath,
        branch: worktreeInfo.branch,
        baseBranch: worktreeInfo.baseBranch,
        baseCommit: worktreeInfo.baseCommit,
        briefPath,
        authorModel,
        authorFamily,
        dispatchStatus: 'dispatching',
        dispatchError: '',
        conversationId: '',
        handoffCommand,
        launchedAt: nowIso,
        promptTokensEstimate: approxBuildPromptTokens,
        sessionTokensUsed: approxBuildPromptTokens,
        tokensUsed: Number(effectiveProposal.build?.tokensUsed || 0) + approxBuildPromptTokens,
      },
    };
    delete reservedProposal.queue;

    const nextProposals = [...state.proposals];
    nextProposals[idx] = reservedProposal;
    const nextState = {
      ...state,
      proposals: nextProposals,
      dailyUsage: {
        ...state.dailyUsage,
        speculativeBuilds: Number(state.dailyUsage.speculativeBuilds || 0) + 1,
        buildTokensUsed: Number(state.dailyUsage.buildTokensUsed || 0) + approxBuildPromptTokens,
        tokensUsed: Number(state.dailyUsage.tokensUsed || 0) + approxBuildPromptTokens,
      },
      stats: {
        ...state.stats,
        lifetimeAgyTokensUsed: Number(state.stats?.lifetimeAgyTokensUsed || 0) + approxBuildPromptTokens,
        lifetimeTokensUsed: Number(state.stats?.lifetimeTokensUsed || 0) + approxBuildPromptTokens,
      },
    };
    writeState(nextState, statePath);

    return {
      reserved: {
        proposal: reservedProposal,
        worktreeInfo,
        prompt,
        briefPath,
        handoffCommand,
        config,
      },
    };
  });

  if (phase1.early) return phase1.early;

  const { proposal: reservedProposal, worktreeInfo, prompt, briefPath, handoffCommand, config } =
    phase1.reserved;

  // Network dispatch runs outside the mutation lock so concurrent UI/queue requests are not blocked.
  const executorCfg = normalizeExecutorConfig(config.executor);
  const executorPref = normalizeExecutorPreference(
    options.executorPreference ?? reservedProposal.executorPreference,
  );
  const effectiveExecutorMode =
    executorPref === 'local'
      ? 'local'
      : executorPref === 'fleet'
        ? 'fleet'
        : executorCfg.mode;
  const effectiveConfigForDispatch =
    effectiveExecutorMode !== executorCfg.mode
      ? { ...config, executor: { ...executorCfg, mode: effectiveExecutorMode } }
      : config;
  let dispatch;
  let executorMeta = { executor: 'local', executorPreference: executorPref };

  if (effectiveExecutorMode === 'hybrid' || effectiveExecutorMode === 'fleet') {
    const fleetRes = await dispatchFleetBuild(
      reservedProposal,
      prompt,
      worktreeInfo,
      effectiveConfigForDispatch,
      options,
    );
    if (fleetRes.dispatched) {
      dispatch = {
        dispatched: true,
        status: 'dispatched',
        conversationId: fleetRes.conversationId || '',
        error: '',
      };
      executorMeta = {
        executor: 'fleet',
        executorPreference: executorPref,
        ...(executorCfg.model
          ? {
              authorModel: executorCfg.model,
              authorFamily: inferBuildAuthorFamily(reservedProposal, { authorModel: executorCfg.model }, config),
            }
          : {}),
        fleetJobId: fleetRes.fleetJobId,
        fleetWorker: fleetRes.fleetWorker,
        fleetSyncMode: fleetRes.fleetSyncMode,
        fleetBranch: fleetRes.fleetBranch,
        fleetTurnCount: fleetRes.turnCount || 1,
        fleetRemoteRetained: fleetRes.fleetRemoteRetained !== false,
        fleetRemoteCleanedAt: '',
        conversationLocal: false,
        fleetRoutingReason: fleetRes.fleetRoutingReason || '',
      };
    } else if (fleetRes.fallbackToLocal) {
      dispatch = await dispatchAntigravityConversation(
        reservedProposal,
        prompt,
        worktreeInfo,
        config,
        options,
      );
      executorMeta = {
        executor: 'local',
        executorPreference: executorPref,
        fleetRoutingReason: fleetRes.routingReason || '',
      };
    } else {
      dispatch = {
        dispatched: false,
        status: 'worktree_ready',
        conversationId: '',
        error: fleetRes.error || fleetRes.routingReason || 'No matching agy-fleet worker available.',
      };
      executorMeta = {
        executor: 'fleet',
        executorPreference: executorPref,
        fleetRoutingReason: fleetRes.routingReason || '',
      };
    }
  } else {
    dispatch = await dispatchAntigravityConversation(
      reservedProposal,
      prompt,
      worktreeInfo,
      config,
      options,
    );
    if (executorPref === 'local' && executorCfg.mode !== 'local') {
      executorMeta = {
        executor: 'local',
        executorPreference: 'local',
        fleetRoutingReason: 'Pinned to local worktree.',
      };
    }
  }

  // Phase 2: Re-read fresh state from disk under lock and merge ONLY this proposal's dispatch metadata
  // so concurrent queue/discard/build writes that happened during dispatch are never clobbered.
  return withStateMutationLock(statePath, () => {
    const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now: options.now });
    const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
    let saved = fresh.state;
    let finalProposal = reservedProposal;

    if (
      curIdx !== -1 &&
      fresh.state.proposals[curIdx].status === 'building' &&
      fresh.state.proposals[curIdx].build?.worktreePath === worktreeInfo.worktreePath
    ) {
      const nowIso = (options.now || new Date()).toISOString();
      finalProposal = {
        ...fresh.state.proposals[curIdx],
        updatedAt: nowIso,
        build: {
          ...fresh.state.proposals[curIdx].build,
          ...executorMeta,
          dispatchStatus: dispatch.status,
          dispatchError: dispatch.error,
          conversationId: dispatch.conversationId,
        },
      };
      const nextProposals = [...fresh.state.proposals];
      nextProposals[curIdx] = finalProposal;
      saved = writeState({ ...fresh.state, proposals: nextProposals }, statePath);
    } else if (curIdx !== -1) {
      finalProposal = fresh.state.proposals[curIdx];
    }

    const refreshedConfig = loadConfig({ userConfigPath, defaultsPath });
    return {
      ok: true,
      queued: false,
      proposal: finalProposal,
      repoRoot: worktreeInfo.repoRoot,
      worktreePath: worktreeInfo.worktreePath,
      branch: worktreeInfo.branch,
      baseCommit: worktreeInfo.baseCommit,
      briefPath,
      executor: executorMeta.executor,
      ...(executorMeta.fleetJobId ? { fleetJobId: executorMeta.fleetJobId } : {}),
      ...(executorMeta.fleetWorker ? { fleetWorker: executorMeta.fleetWorker } : {}),
      ...(executorMeta.fleetRoutingReason ? { fleetRoutingReason: executorMeta.fleetRoutingReason } : {}),
      dispatchStatus: dispatch.status,
      dispatchError: dispatch.error,
      conversationId: dispatch.conversationId,
      handoffCommand,
      handoffPrompt: prompt,
      state: saved,
      view: buildViewPayload(saved, refreshedConfig, options.env, authOpts(options)),
    };
  });
}

const DEFAULT_BRANCH_NAMES = new Set(['main', 'master', 'head']);
const GENERIC_REPO_META_FILES = new Set([
  'readme.md',
  'agents.md',
  'claude.md',
  'package.json',
  'status.md',
  'roadmap.md',
  'changelog.md',
  'license',
  'license.md',
  '.gitignore',
]);

function parseTimeMsSafe(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function safeRealpathStr(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return '';
  const resolved = path.resolve(targetPath.trim());
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizeRepoPathForThread(rawPath) {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const resolved = path.resolve(rawPath.trim());
  const gitRoot = findGitRootFast(resolved) || resolved;
  const primary = resolvePrimaryRepoRoot(gitRoot) || gitRoot;
  return safeRealpathStr(primary);
}

function isDefaultBranchName(branch) {
  const b = String(branch || '').trim().toLowerCase();
  return !b || DEFAULT_BRANCH_NAMES.has(b);
}

function normalizeConcreteFilesForThread(files, repoPath = '') {
  if (!Array.isArray(files) || files.length === 0) return [];
  const normRepo = repoPath ? safeRealpathStr(repoPath) : '';
  const out = [];
  const seen = new Set();
  for (const raw of files) {
    let s = String(raw || '').trim().replace(/\\/g, '/');
    if (!s) continue;
    if (path.isAbsolute(s)) {
      if (!normRepo) continue;
      const rel = path.relative(normRepo, safeRealpathStr(s)).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      s = rel;
    }
    s = s.replace(/^\.\//, '').replace(/\/+/g, '/');
    if (!s || s.startsWith('../') || s === '..') continue;
    if (!s.includes('/') && GENERIC_REPO_META_FILES.has(s.toLowerCase())) continue;
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/**
 * Collects known conversation threads (active, settling within quiet window, and
 * settled with turn/mtime cursors) from ledger sessions, snapshot sessions, and
 * optional brain activity.
 */
export function collectActiveThreads(state = {}, config = {}, options = {}) {
  const nowDate = options.now instanceof Date ? options.now : new Date();
  const nowMs = nowDate.getTime();
  const threadQuietMinutes = Math.max(0, Number(config?.harvester?.threadQuietMinutes ?? 5));
  const quietWindowMs = threadQuietMinutes * 60_000;
  const activeThreadStaleMinutes = Math.max(
    1,
    Number(config?.harvester?.activeThreadStaleMinutes ?? 10),
  );
  const activeStaleMs = activeThreadStaleMinutes * 60_000;

  const ownBuilderConvIds = new Set();
  for (const p of Array.isArray(state?.proposals) ? state.proposals : []) {
    if (p?.build?.conversationId) ownBuilderConvIds.add(String(p.build.conversationId).trim());
  }

  const byId = new Map();
  const upsert = (convIdRaw, patch = {}) => {
    const convId = String(convIdRaw || '').trim();
    if (!convId || ownBuilderConvIds.has(convId)) return;
    const prev = byId.get(convId) || {
      conversationId: convId,
      shortId: convId.slice(0, 8),
      status: 'idle',
      isActive: false,
      inQuietWindow: false,
      hasHookTracking: false,
      turnSeq: 0,
      lastActivityMs: 0,
      stoppedAtMs: 0,
      transcriptPath: '',
      transcriptMtimeMs: 0,
      repoPath: '',
      branch: '',
      files: [],
    };
    const nextFiles = new Set([...(prev.files || []), ...(Array.isArray(patch.files) ? patch.files : [])]);
    const nextBranch =
      patch.branch && !isDefaultBranchName(patch.branch)
        ? String(patch.branch).trim()
        : prev.branch;
    byId.set(convId, {
      ...prev,
      status: patch.status || prev.status,
      hasHookTracking: Boolean(prev.hasHookTracking || patch.hasHookTracking),
      turnSeq: Math.max(prev.turnSeq || 0, Number(patch.turnSeq || 0)),
      lastActivityMs: Math.max(prev.lastActivityMs || 0, Number(patch.lastActivityMs || 0)),
      stoppedAtMs:
        patch.status === 'active'
          ? 0
          : Math.max(prev.stoppedAtMs || 0, Number(patch.stoppedAtMs || 0)),
      transcriptPath: patch.transcriptPath || prev.transcriptPath,
      transcriptMtimeMs: Math.max(prev.transcriptMtimeMs || 0, Number(patch.transcriptMtimeMs || 0)),
      repoPath: prev.repoPath || patch.repoPath || '',
      branch: nextBranch,
      files: Array.from(nextFiles),
    });
  };

  // 1. Persisted session observations from PreInvocation / Stop hooks
  for (const s of Array.isArray(state?.sessions) ? state.sessions : []) {
    if (!s || !s.conversationId) continue;
    let liveMtimeMs = Number(s.transcriptMtimeMs || 0);
    if (s.transcriptPath) {
      try {
        const st = fs.statSync(s.transcriptPath);
        if (st.isFile() && Number.isFinite(st.mtimeMs)) {
          liveMtimeMs = Math.max(liveMtimeMs, st.mtimeMs);
        }
      } catch {
        // ignore missing transcript
      }
    }
    const status = s.status === 'active' ? 'active' : 'idle';
    const lastActivityMs = parseTimeMsSafe(
      s.lastActivityAt || s.observedAt || s.stoppedAt || s.startedAt,
    );
    const stoppedAtMs =
      status === 'active'
        ? 0
        : parseTimeMsSafe(s.stoppedAt || s.observedAt || s.lastActivityAt);
    const rawBranch =
      typeof s.branch === 'string' && !isDefaultBranchName(s.branch)
        ? s.branch.trim()
        : s.workspaceRoot
          ? readNonDefaultGitBranchFast(s.workspaceRoot)
          : '';
    upsert(s.conversationId, {
      status,
      hasHookTracking: true,
      turnSeq: Number.isInteger(s.turnSeq) && s.turnSeq > 0 ? s.turnSeq : 1,
      lastActivityMs,
      stoppedAtMs,
      transcriptPath: s.transcriptPath || '',
      transcriptMtimeMs: liveMtimeMs,
      repoPath: normalizeRepoPathForThread(s.workspaceRoot),
      branch: rawBranch,
      files: Array.isArray(s.files) ? s.files : [],
    });
  }

  // 2. Snapshot sessions (provides parsed files, repoPath, mtimeMs)
  for (const ss of Array.isArray(options.snapshot?.sessions) ? options.snapshot.sessions : []) {
    if (!ss || !ss.conversationId) continue;
    const mtimeMs = Number(ss.mtimeMs || 0);
    upsert(ss.conversationId, {
      repoPath: normalizeRepoPathForThread(ss.repoPath),
      transcriptMtimeMs: mtimeMs,
      lastActivityMs: parseTimeMsSafe(ss.latestAt) || mtimeMs,
      files: Array.isArray(ss.files) ? ss.files : [],
    });
  }

  // 3. Optional brainActivity / transcripts scan (only scan disk when caller provided brainDir/dirs or scanBrain: true)
  const shouldScanBrain =
    options.scanBrain !== false &&
    (options.scanBrain === true ||
      options.brainDir !== undefined ||
      options.brainDirs !== undefined);
  const rawActivity = Array.isArray(options.brainActivity)
    ? options.brainActivity
    : Array.isArray(options.transcripts)
      ? options.transcripts
      : shouldScanBrain
        ? scanBrainActivity({
            brainDir: options.brainDir,
            brainDirs: options.brainDirs,
            trackedSessions: state?.sessions,
            lookbackHours: config?.harvester?.lookbackHours,
            nowMs,
          })
        : [];

  for (const item of rawActivity) {
    if (!item || !item.conversationId) continue;
    if (ownBuilderConvIds.has(String(item.conversationId).trim())) continue;
    const alreadyKnown = byId.has(String(item.conversationId).trim());
    if (!alreadyKnown && item.transcriptPath && !hasUserTurnFast(item.transcriptPath)) {
      continue;
    }
    let mtimeMs = Number(item.mtimeMs || 0);
    if (!mtimeMs && item.transcriptPath) {
      try {
        const st = fs.statSync(item.transcriptPath);
        if (st.isFile() && Number.isFinite(st.mtimeMs)) mtimeMs = st.mtimeMs;
      } catch {
        // ignore
      }
    }
    upsert(item.conversationId, {
      transcriptPath: item.transcriptPath || '',
      transcriptMtimeMs: mtimeMs,
      repoPath: normalizeRepoPathForThread(item.workspaceRoot),
      branch: item.workspaceRoot ? readNonDefaultGitBranchFast(item.workspaceRoot) : '',
    });
  }

  // 4. Finalize liveness flags and lazy-parse files for active/settling threads missing files
  const threads = [];
  for (const t of byId.values()) {
    const isActive =
      t.status === 'active' &&
      t.lastActivityMs > 0 &&
      nowMs - t.lastActivityMs <= activeStaleMs &&
      nowMs - t.lastActivityMs >= -60_000;
    const usableMtimeMs =
      t.transcriptMtimeMs > 0 && t.transcriptMtimeMs <= nowMs + 5000 ? t.transcriptMtimeMs : 0;
    const effectiveActivityMs = Math.max(t.lastActivityMs || 0, t.stoppedAtMs || 0, usableMtimeMs);
    const inQuietWindow =
      !isActive &&
      quietWindowMs > 0 &&
      effectiveActivityMs > 0 &&
      nowMs - effectiveActivityMs >= -5000 &&
      nowMs - effectiveActivityMs < quietWindowMs;

    let repoPath = t.repoPath;
    let files = t.files;
    if ((isActive || inQuietWindow) && files.length === 0 && t.transcriptPath && fs.existsSync(t.transcriptPath)) {
      try {
        const parsed = parseTranscriptFile(t.transcriptPath);
        if (parsed) {
          if (!repoPath && Array.isArray(parsed.workspaceHints) && parsed.workspaceHints[0]) {
            repoPath = normalizeRepoPathForThread(parsed.workspaceHints[0]);
          }
          if (Array.isArray(parsed.referencedFiles) && parsed.referencedFiles.length > 0) {
            files = parsed.referencedFiles;
          }
        }
      } catch {
        // ignore parse errors
      }
    }

    threads.push({
      ...t,
      repoPath,
      files: normalizeConcreteFilesForThread(files, repoPath),
      isActive,
      inQuietWindow,
      effectiveActivityMs,
      threadQuietMinutes,
    });
  }

  return threads;
}

/**
 * Matches a proposal against known threads by:
 *   1. Session ID link (`conversationId`, `sourceSessionId`, `linkedSessionIds`, `linkedConversationIds`)
 *   2. Same resolved repo + non-default `branchContext`
 *   3. Same resolved repo + concrete non-meta file overlap
 *
 * Blocks automatic pre-building when any matched thread is active, within the quiet
 * window, or continued after the proposal was evaluated.
 */
export function matchProposalToActiveThread(proposal, threads = [], options = {}) {
  const empty = {
    blocked: false,
    matched: false,
    threadContinued: false,
    matchType: '',
    threadIds: [],
    matchedThreads: [],
    reason: '',
  };
  if (!proposal) return empty;

  // If the idea was harvested from an earlier transcript turn that already had subsequent
  // user turns after it (e.g. scan cooldown suppressed scanning during Turn 1 and the thread
  // moved on to Turn 2 before first harvest), immediately mark it as threadContinued so it
  // stays held for manual approval instead of pre-building after Turn 2 settles.
  const turnAlreadySuperseded =
    proposal.sourceTurnSuperseded === true ||
    (Number(proposal.sourceTurnNumber) > 0 &&
      Number(proposal.sourceTranscriptUserTurns) > 0 &&
      Number(proposal.sourceTurnNumber) < Number(proposal.sourceTranscriptUserTurns));
  if (turnAlreadySuperseded) {
    const cid = String(
      proposal.conversationId ||
        proposal.sourceSessionId ||
        (Array.isArray(proposal.linkedConversationIds) ? proposal.linkedConversationIds[0] : '') ||
        (Array.isArray(proposal.linkedSessionIds) ? proposal.linkedSessionIds[0] : '') ||
        '',
    ).trim();
    const shortId = cid ? cid.slice(0, 8) : 'source';
    return {
      blocked: true,
      matched: true,
      threadContinued: true,
      matchType: 'session',
      threadIds: cid ? [cid] : [],
      matchedThreads: [],
      reason: `Held: thread ${shortId} continued in a later turn after this idea was raised; requires manual approval.`,
    };
  }

  if (!Array.isArray(threads) || threads.length === 0) return empty;

  const propIds = [];
  if (proposal.conversationId) propIds.push(proposal.conversationId);
  if (proposal.sourceSessionId) propIds.push(proposal.sourceSessionId);
  if (Array.isArray(proposal.linkedConversationIds)) {
    for (const id of proposal.linkedConversationIds) if (id) propIds.push(id);
  }
  if (Array.isArray(proposal.linkedSessionIds)) {
    for (const id of proposal.linkedSessionIds) if (id) propIds.push(id);
  }

  const propRepo = normalizeRepoPathForThread(proposal.repoPath);
  const propBranch = String(proposal.branchContext || '').trim();
  const propHasFeatureBranch = !isDefaultBranchName(propBranch);
  const propFiles = new Set(normalizeConcreteFilesForThread(proposal.files || [], propRepo));

  const matchedThreads = [];
  for (const t of threads) {
    if (!t || !t.conversationId) continue;
    let matchType = '';
    for (const pid of propIds) {
      if (sessionIdsMatch(pid, t.conversationId)) {
        matchType = 'session';
        break;
      }
    }
    if (
      !matchType &&
      propRepo &&
      t.repoPath &&
      propRepo === t.repoPath &&
      propHasFeatureBranch &&
      t.branch &&
      !isDefaultBranchName(t.branch) &&
      propBranch === t.branch
    ) {
      matchType = 'branch';
    }
    if (!matchType && propRepo && t.repoPath && propRepo === t.repoPath && propFiles.size > 0) {
      for (const tf of t.files || []) {
        if (propFiles.has(tf)) {
          matchType = 'files';
          break;
        }
      }
    }
    if (matchType) {
      matchedThreads.push({ thread: t, matchType });
    }
  }

  if (matchedThreads.length === 0) return empty;

  const cursors =
    proposal.sourceThreadCursors && typeof proposal.sourceThreadCursors === 'object'
      ? proposal.sourceThreadCursors
      : null;
  const evaluatedAtMs = parseTimeMsSafe(proposal.sourceThreadEvaluatedAt);
  const quietMin = Math.max(
    0,
    Number(
      options.config?.harvester?.threadQuietMinutes ??
        matchedThreads[0].thread.threadQuietMinutes ??
        5,
    ),
  );

  const blocking = [];
  for (const entry of matchedThreads) {
    const { thread: t, matchType } = entry;
    const cursor = cursors?.[t.conversationId] || null;
    const canCompareScalar =
      !cursor && (matchType === 'session' || propIds.length === 0);
    const refTurnSeq = cursor
      ? Number(cursor.turnSeq || 0)
      : canCompareScalar
        ? Number(proposal.sourceThreadTurnSeq || 0)
        : 0;
    const refMtimeMs = cursor
      ? Number(cursor.transcriptMtimeMs || 0)
      : canCompareScalar
        ? Number(proposal.sourceThreadMtimeMs || 0)
        : 0;

    const seqContinued = refTurnSeq > 0 && t.turnSeq > 0 && t.turnSeq > refTurnSeq;
    let mtimeContinued = false;
    if (refMtimeMs > 0 && t.transcriptMtimeMs > refMtimeMs + 1000) {
      if (refTurnSeq > 0 && t.turnSeq > 0 && t.turnSeq === refTurnSeq && t.hasHookTracking) {
        // Same turn finishing its final assistant write before Stop is NOT a continuation;
        // transcript growth AFTER Stop (without a hook bumping turnSeq) IS a continuation.
        if (t.status === 'idle' && t.stoppedAtMs > 0 && t.transcriptMtimeMs > t.stoppedAtMs + 2000) {
          mtimeContinued = true;
        }
      } else {
        mtimeContinued = true;
      }
    }
    const branchOrFileContinued =
      !cursor &&
      matchType !== 'session' &&
      evaluatedAtMs > 0 &&
      t.effectiveActivityMs > evaluatedAtMs + 1000 &&
      (t.isActive || t.inQuietWindow);
    const isContinued = Boolean(seqContinued || mtimeContinued || branchOrFileContinued);

    if (isContinued || t.isActive || t.inQuietWindow) {
      blocking.push({
        thread: t,
        matchType,
        isContinued,
        isActive: t.isActive,
        inQuietWindow: t.inQuietWindow,
      });
    }
  }

  if (blocking.length === 0) {
    const primaryMatch =
      matchedThreads.find((m) => m.matchType === 'session') || matchedThreads[0];
    return {
      blocked: false,
      matched: true,
      threadContinued: false,
      matchType: primaryMatch.matchType,
      threadIds: [],
      matchedThreads,
      reason: '',
    };
  }

  const matchRank = (mt) => (mt === 'session' ? 3 : mt === 'branch' ? 2 : 1);
  const blockRank = (b) => (b.isContinued ? 3 : b.isActive ? 2 : 1);
  blocking.sort((a, b) => {
    const bd = blockRank(b) - blockRank(a);
    if (bd !== 0) return bd;
    return matchRank(b.matchType) - matchRank(a.matchType);
  });

  const top = blocking[0];
  const shortId = top.thread.shortId || top.thread.conversationId.slice(0, 8);
  const threadContinued = blocking.some((b) => b.isContinued);
  let reason;
  if (top.isContinued) {
    reason = `Held: thread ${shortId} continued after this idea was generated; requires manual approval.`;
  } else if (top.isActive) {
    reason = `Held: conversation thread ${shortId} is currently active.`;
  } else {
    reason = `Held: waiting for thread ${shortId} to settle (${quietMin}m quiet window) in case it keeps going.`;
  }

  return {
    blocked: true,
    matched: true,
    threadContinued,
    matchType: top.matchType,
    threadIds: Array.from(new Set(blocking.map((b) => b.thread.conversationId))),
    matchedThreads,
    reason,
  };
}

/**
 * Live Antigravity RPC backup: if `ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN`
 * are present, checks `ConversationService/GetConversation` for linked conversation IDs
 * and blocks auto-build if any linked thread is not `RUN_STATE_IDLE`.
 */
export async function checkProposalThreadsLiveRunState(proposal, threads = [], options = {}) {
  const empty = {
    blocked: false,
    threadContinued: false,
    matchType: '',
    threadIds: [],
    reason: '',
  };
  if (!proposal) return empty;
  const { allowed } = resolveAntigravityLsCredentials(options);
  if (!allowed) {
    return empty;
  }

  const candidateIds = new Set();
  const addIfResolved = (rawId) => {
    const id = String(rawId || '').trim();
    if (!id) return;
    if (id.length === 8 && Array.isArray(threads)) {
      const full = threads.find((t) => sessionIdsMatch(id, t.conversationId));
      if (full?.conversationId) {
        candidateIds.add(full.conversationId);
        return;
      }
    }
    candidateIds.add(id);
  };
  if (proposal.conversationId) addIfResolved(proposal.conversationId);
  if (proposal.sourceSessionId) addIfResolved(proposal.sourceSessionId);
  if (Array.isArray(proposal.linkedConversationIds)) {
    for (const id of proposal.linkedConversationIds) addIfResolved(id);
  }
  if (candidateIds.size === 0 && Array.isArray(proposal.linkedSessionIds)) {
    for (const id of proposal.linkedSessionIds) addIfResolved(id);
  }

  let checked = 0;
  for (const cid of candidateIds) {
    if (checked >= 3) break;
    checked += 1;
    const res = await checkConversationRunState(cid, options);
    if (res.ok && res.runState && res.runState !== 'RUN_STATE_IDLE') {
      return {
        blocked: true,
        threadContinued: false,
        matchType: 'session',
        threadIds: [cid],
        reason: `Held: conversation thread ${cid.slice(0, 8)} is currently running (${res.runState}).`,
      };
    }
  }
  return empty;
}

function stampProposalThreadCursors(candidate, threads = [], now = new Date()) {
  if (!candidate || !Array.isArray(threads) || threads.length === 0) return candidate;
  if (Number(candidate.sourceThreadTurnSeq) > 0 || Number(candidate.sourceThreadMtimeMs) > 0) {
    return candidate.sourceThreadEvaluatedAt
      ? candidate
      : { ...candidate, sourceThreadEvaluatedAt: now.toISOString() };
  }
  const match = matchProposalToActiveThread(candidate, threads, { now });
  if (!match.matchedThreads || match.matchedThreads.length === 0) return candidate;

  const primary =
    match.matchedThreads.find((m) => m.matchType === 'session')?.thread ||
    match.matchedThreads[0].thread;
  const sourceThreadCursors = {};
  for (const { thread: t } of match.matchedThreads) {
    sourceThreadCursors[t.conversationId] = {
      turnSeq: t.turnSeq || 0,
      transcriptMtimeMs: t.transcriptMtimeMs || 0,
    };
  }
  const hasExplicitSeq = Number(candidate.sourceThreadTurnSeq) > 0;
  const hasExplicitMtime = Number(candidate.sourceThreadMtimeMs) > 0;
  return {
    ...candidate,
    ...(!hasExplicitSeq && primary.turnSeq > 0 ? { sourceThreadTurnSeq: primary.turnSeq } : {}),
    sourceThreadEvaluatedAt: candidate.sourceThreadEvaluatedAt || now.toISOString(),
    ...(!hasExplicitMtime && primary.transcriptMtimeMs > 0
      ? { sourceThreadMtimeMs: primary.transcriptMtimeMs }
      : {}),
    ...(!hasExplicitSeq && !hasExplicitMtime ? { sourceThreadCursors } : {}),
  };
}

/**
 * Monotonically synchronizes real uncached builder transcript tokens (`input_tokens + output_tokens`)
 * onto a proposal's `build` record and adds ONLY the positive delta to `dailyUsage.buildTokensUsed`,
 * `dailyUsage.tokensUsed`, and `stats.lifetimeTokensUsed`.
 */
export function syncBuildTranscriptTokens(state, proposalId, options = {}) {
  const idx = Array.isArray(state?.proposals)
    ? state.proposals.findIndex((p) => p.id === proposalId)
    : -1;
  if (idx === -1) return { state, changed: false, delta: 0, proposal: null };
  const proposal = state.proposals[idx];
  const build = proposal?.build;
  const convId = build?.conversationId;
  if (!build || !convId) return { state, changed: false, delta: 0, proposal };

  const usage = readConversationTokenUsage(convId, options);
  if (!usage) return { state, changed: false, delta: 0, proposal };

  const prevAccounted = Math.max(0, Math.round(Number(build.tokensUsed || 0)));
  const prevSessionAccounted = Math.max(
    0,
    Math.round(Number(build.sessionTokensUsed ?? build.tokensUsed ?? 0)),
  );
  const promptBaseline = Math.max(0, Math.round(Number(build.promptTokensEstimate || 0)));
  const nextSessionTokens = Math.max(prevSessionAccounted, promptBaseline, usage.totalTokens);
  const delta = Math.max(0, nextSessionTokens - prevSessionAccounted);
  const nextBuildTokens = prevAccounted + delta;

  const prevInput = Number(build.transcriptInputTokens ?? -1);
  const prevOutput = Number(build.transcriptOutputTokens ?? -1);
  const prevCache = Number(build.transcriptCacheReadTokens ?? -1);
  const metaChanged =
    delta > 0 ||
    prevInput !== usage.inputTokens ||
    prevOutput !== usage.outputTokens ||
    prevCache !== usage.cacheReadTokens;
  if (!metaChanged) {
    return { state, changed: false, delta: 0, proposal };
  }

  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const updatedProposal = {
    ...proposal,
    build: {
      ...build,
      sessionTokensUsed: nextSessionTokens,
      tokensUsed: nextBuildTokens,
      transcriptInputTokens: usage.inputTokens,
      transcriptOutputTokens: usage.outputTokens,
      transcriptCacheReadTokens: usage.cacheReadTokens,
      tokensSyncedAt: nowIso,
    },
  };
  const nextProposals = [...state.proposals];
  nextProposals[idx] = updatedProposal;
  const nextState = {
    ...state,
    proposals: nextProposals,
    ...(delta > 0
      ? {
          dailyUsage: {
            ...state.dailyUsage,
            buildTokensUsed: Number(state.dailyUsage.buildTokensUsed || 0) + delta,
            tokensUsed: Number(state.dailyUsage.tokensUsed || 0) + delta,
          },
          stats: {
            ...state.stats,
            lifetimeAgyTokensUsed: Number(state.stats?.lifetimeAgyTokensUsed || 0) + delta,
            lifetimeTokensUsed: Number(state.stats?.lifetimeTokensUsed || 0) + delta,
          },
        }
      : {}),
  };
  return { state: nextState, changed: true, delta, proposal: updatedProposal };
}

/**
 * Launches queued proposals in priority order (manual FIFO first, then auto-budget overflow)
 * while both concurrent build slots and the daily token limit allow.
 * Serialized per `statePath` so concurrent drains (HTTP, auto-verify poll, scan) never double-launch.
 */
export async function drainBuildQueue(options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  return withQueueDrainLock(statePath, async () => {
    const launched = [];
    const skipped = [];
    const attempted = new Set();
    let droppedCount = 0;

    while (true) {
      const now = options.now instanceof Date ? options.now : new Date();
      const { state, config } = loadSyncedStateAndConfig({
        statePath,
        userConfigPath,
        defaultsPath,
        now,
      });
      const budget = getBudgetSnapshot(state, config, { now });
      if (budget.tokenLimitReached) {
        if (budget.tokenLimitOverflow === 'drop') {
          await withStateMutationLock(statePath, () => {
            const latest = loadSyncedStateAndConfig({
              statePath,
              userConfigPath,
              defaultsPath,
              now,
            });
            const dropRes = dropAutoQueuedBuildsForTokenLimit(
              latest.state,
              'Daily token limit reached; auto-queued build dropped back to inbox.',
              now,
            );
            if (dropRes.droppedCount > 0) {
              writeState(dropRes.state, statePath);
              droppedCount += dropRes.droppedCount;
              for (const id of dropRes.droppedIds) {
                skipped.push({
                  id,
                  reason: 'Daily token limit reached; auto-queued build dropped back to inbox.',
                  droppedByTokenLimit: true,
                });
              }
            }
          });
        }
        break;
      }
      if (budget.concurrentSlotsRemaining <= 0) {
        break;
      }

      const ignoreRepos = config.preferences?.ignoreRepos || [];
      const ordered = getOrderedBuildQueue(state.proposals).filter((p) => !attempted.has(p.id));
      if (ordered.length === 0) break;

      // Collision-aware work-stealing: skip queued items that overlap currently building
      // worktrees or active live streams and promote the next conflict-free slice!
      const selection = selectNextWorkStealingQueueItem({
        orderedQueue: ordered,
        state,
        monitor: options.monitor || null,
        astFootprintImpl: options.astFootprintImpl,
        force: options.ignoreCollisions === true,
      });

      if (selection.deferred.length > 0 || (selection.selected && selection.selected.queue?.deferredReason)) {
        const deferredById = new Map(selection.deferred.map((d) => [d.proposalId, d]));
        await withStateMutationLock(statePath, () =>
          withStateFileLock(statePath, () => {
            const latest = loadSyncedStateAndConfig({
              statePath,
              userConfigPath,
              defaultsPath,
              now,
            });
            let changed = false;
            const nowIso = now.toISOString();
            const nextProposals = latest.state.proposals.map((p) => {
              if (!p || p.status !== 'queued') return p;
              const def = deferredById.get(p.id);
              if (def) {
                if (
                  p.queue?.deferredReason === def.reason &&
                  p.queue?.deferredByStreamId === def.streamId
                ) {
                  return p;
                }
                changed = true;
                return {
                  ...p,
                  updatedAt: nowIso,
                  queue: {
                    ...(p.queue || {}),
                    deferredReason: def.reason,
                    deferredByStreamId: def.streamId,
                    deferredAt: nowIso,
                  },
                };
              }
              if (selection.selected && p.id === selection.selected.id && p.queue?.deferredReason) {
                changed = true;
                const cleanQueue = { ...(p.queue || {}) };
                delete cleanQueue.deferredReason;
                delete cleanQueue.deferredByStreamId;
                delete cleanQueue.deferredAt;
                return { ...p, updatedAt: nowIso, queue: cleanQueue };
              }
              return p;
            });
            if (changed) {
              writeState({ ...latest.state, proposals: nextProposals }, statePath);
            }
          }),
        );
      }

      if (!selection.selected) {
        for (const def of selection.deferred) {
          skipped.push({
            id: def.proposalId,
            reason: def.reason,
            deferredByCollision: true,
            streamId: def.streamId,
            overlapFiles: def.overlapFiles,
          });
        }
        break;
      }

      const next = selection.selected;
      const workStolen = Boolean(selection.workStolen);
      attempted.add(next.id);

      // Drop auto-queued items whose rating turned negative or repo became ignored.
      if (next.queue?.priority === 'auto' && (next.rating === 'down' || isRepoIgnored(next, ignoreRepos))) {
        unqueueSpeculativeBuild(next.id, { statePath, userConfigPath, defaultsPath, now, env: options.env });
        skipped.push({ id: next.id, reason: 'Unqueued auto-build candidate (rating or ignored repo).' });
        continue;
      }

      // Hold auto-queued items linked to an active, settling, or continuing conversation thread.
      // Manual queue approvals (`priority !== 'auto'`) are NEVER blocked.
      if (next.queue?.priority === 'auto') {
        const threads = collectActiveThreads(state, config, {
          now,
          snapshot: options.snapshot,
          transcripts: options.transcripts,
          brainActivity: options.brainActivity,
          brainDir: options.brainDir,
          brainDirs: options.brainDirs,
          scanBrain: options.scanBrain,
        });
        const match = matchProposalToActiveThread(next, threads, { config, now });
        const hold = match.blocked
          ? match
          : await checkProposalThreadsLiveRunState(next, threads, options);
        if (hold.blocked) {
          await withStateMutationLock(statePath, () => {
            const latest = loadSyncedStateAndConfig({
              statePath,
              userConfigPath,
              defaultsPath,
              now,
            });
            const idx = latest.state.proposals.findIndex(
              (p) => p.id === next.id && p.status === 'queued',
            );
            if (idx !== -1) {
              const nowIso = now.toISOString();
              const nextProposals = [...latest.state.proposals];
              const updated = {
                ...nextProposals[idx],
                status: 'proposed',
                updatedAt: nowIso,
                gate: {
                  ...(nextProposals[idx].gate || {}),
                  action: 'propose',
                  autoEligible: true,
                  heldByActiveThread: true,
                  threadContinued: Boolean(hold.threadContinued),
                  heldThreadIds: hold.threadIds || [],
                  heldMatchType: hold.matchType || 'session',
                  reason: hold.reason,
                },
              };
              delete updated.queue;
              nextProposals[idx] = clearStaleProposalAuthError(updated);
              writeState({ ...latest.state, proposals: nextProposals }, statePath);
            }
          });
          skipped.push({ id: next.id, reason: hold.reason, heldByActiveThread: true });
          continue;
        }
      }

      const res = await launchSpeculativeBuild(next.id, {
        ...options,
        statePath,
        userConfigPath,
        defaultsPath,
        force: false,
        enqueueIfBusy: false,
        queuePriority: next.queue?.priority === 'auto' ? 'auto' : 'manual',
        now,
      });
      if (res.ok) {
        launched.push(workStolen ? { ...res, workStolen: true } : res);
        continue;
      }
      if (res.code === 'TOKEN_LIMIT_DROPPED') {
        // Loop once so the top-of-loop tokenLimitReached handler cleans up auto-queued items and breaks.
        continue;
      }
      if (res.code === 'BUDGET_EXHAUSTED' || res.code === 'CONCURRENCY_LIMIT') {
        break;
      }

      // Persist launch error on the stuck queued item so subsequent queued items can proceed.
      await withStateMutationLock(statePath, () => {
        const latest = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const stuckIdx = latest.state.proposals.findIndex((p) => p.id === next.id && p.status === 'queued');
        if (stuckIdx !== -1) {
          const updated = [...latest.state.proposals];
          updated[stuckIdx] = {
            ...updated[stuckIdx],
            queue: {
              ...(updated[stuckIdx].queue || {}),
              lastError: res.error || res.code || 'Launch failed',
            },
          };
          writeState({ ...latest.state, proposals: updated }, statePath);
        }
      });
      skipped.push({ id: next.id, code: res.code, error: res.error || 'Launch failed' });
    }

    const finalNow = options.now instanceof Date ? options.now : new Date();
    const final = loadSyncedStateAndConfig({
      statePath,
      userConfigPath,
      defaultsPath,
      now: finalNow,
    });
    return {
      ok: true,
      launchedCount: launched.length,
      droppedCount,
      launched,
      skipped,
      state: final.state,
      config: final.config,
      view: buildViewPayload(final.state, final.config, options.env, { ...authOpts(options), now: finalNow }),
    };
  });
}

/**
 * Sets or clears a proposal's per-card executor routing preference (`auto|local|fleet`).
 */
export async function setProposalExecutorPreference(proposalId, preference, options = {}) {
  const cleanPref = String(preference || '').trim().toLowerCase();
  if (!VALID_EXECUTOR_PREFERENCES.has(cleanPref)) {
    return {
      ok: false,
      code: 'INVALID_EXECUTOR_PREFERENCE',
      error: `Executor preference must be one of: auto, local, fleet (got "${preference}").`,
    };
  }
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  return withStateMutationLock(statePath, () =>
    withStateFileLock(statePath, () => {
      const now = options.now instanceof Date ? options.now : new Date();
      const { state, config } = loadSyncedStateAndConfig({
        statePath,
        userConfigPath,
        defaultsPath,
        now,
      });
      const idx = state.proposals.findIndex((p) => p && p.id === proposalId);
      if (idx === -1) {
        return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
      }
      const proposal = state.proposals[idx];
      if (proposal.status !== 'proposed' && proposal.status !== 'queued') {
        return {
          ok: false,
          code: 'NOT_ELIGIBLE',
          error: `Executor target can only be changed for proposed or queued ideas (current status: ${proposal.status}).`,
        };
      }
      const nowIso = now.toISOString();
      const updatedProposal = {
        ...proposal,
        executorPreference: cleanPref,
        updatedAt: nowIso,
      };
      const nextProposals = [...state.proposals];
      nextProposals[idx] = updatedProposal;
      const saved = writeState({ ...state, proposals: nextProposals, updatedAt: nowIso }, statePath);
      return {
        ok: true,
        proposal: updatedProposal,
        executorPreference: cleanPref,
        state: saved,
        config,
        view: buildViewPayload(saved, config, options.env, { ...authOpts(options), now }),
      };
    }),
  );
}

/**
 * Promotes and launches Wave 1 (mutually conflict-free, live-stream-clear, unblocked)
 * items from the Predictive DAG Scheduler up to available concurrency slots.
 */
export async function launchExecutionWave(options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const initial = loadSyncedStateAndConfig({
    statePath,
    userConfigPath,
    defaultsPath,
    now,
  });

  const monitor =
    options.monitor ||
    buildMonitorSnapshot({
      state: initial.state,
      config: initial.config,
      now,
      includeAstFootprints: true,
      astFootprintImpl: options.astFootprintImpl,
    });
  const workGraph =
    options.workGraph ||
    buildFederatedWorkGraph({
      state: initial.state,
      config: initial.config,
      now,
    });

  const scheduler = buildDagSchedule({
    state: initial.state,
    config: initial.config,
    monitor,
    workGraph,
    now,
    astFootprintImpl: options.astFootprintImpl,
  });

  const wave1 = scheduler.waves.find((w) => w.index === 1) || null;
  let candidates = wave1 ? [...wave1.items] : [];
  if (options.includeWorkNodes === false) {
    candidates = candidates.filter((it) => it.kind === 'proposal');
  }
  const repoFilter = String(options.repo || options.repoPath || '').trim();
  if (repoFilter) {
    const filterLower = repoFilter.toLowerCase();
    const filterCanon = fs.existsSync(repoFilter) ? resolveRepoCanonicalKey(repoFilter) : '';
    candidates = candidates.filter(
      (it) =>
        String(it.repoName || '').toLowerCase() === filterLower ||
        String(it.repoPath || '').toLowerCase() === filterLower ||
        (filterCanon && resolveRepoCanonicalKey(it.repoPath) === filterCanon),
    );
  }

  const slots = Math.max(0, Number(scheduler.slotsAvailable || 0));
  const requestedMax = Number(options.maxItems || 0);
  const effectiveCap =
    requestedMax > 0
      ? Math.min(requestedMax, options.enqueueOverflow ? candidates.length : Math.max(slots, 0))
      : options.enqueueOverflow
        ? candidates.length
        : slots;

  const planned = effectiveCap > 0 ? candidates.slice(0, effectiveCap) : [];

  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      planned,
      launchedCount: 0,
      queuedCount: 0,
      launched: [],
      queued: [],
      skipped: [],
      reason:
        scheduler.availabilityReason ||
        (planned.length === 0 ? 'No conflict-free Wave 1 items are runnable right now.' : ''),
      scheduler,
      state: initial.state,
      config: initial.config,
      view: buildViewPayload(initial.state, initial.config, options.env, { ...authOpts(options), now }),
    };
  }

  if (scheduler.tokenLimitReached) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      error: 'Daily AGY token limit reached; cannot launch a new wave today.',
      scheduler,
      launched: [],
      queued: [],
      skipped: [],
    };
  }

  if (planned.length === 0) {
    return {
      ok: true,
      launchedCount: 0,
      queuedCount: 0,
      launched: [],
      queued: [],
      skipped: [],
      reason:
        !wave1 || wave1.items.length === 0
          ? 'No conflict-free Wave 1 items are runnable right now.'
          : slots <= 0
            ? `All ${scheduler.maxConcurrentBuilds} concurrent build slots are currently in use.`
            : 'No matching Wave 1 items to launch.',
      scheduler,
      state: initial.state,
      config: initial.config,
      view: buildViewPayload(initial.state, initial.config, options.env, { ...authOpts(options), now }),
    };
  }

  const launched = [];
  const queued = [];
  const skipped = [];

  for (const item of planned) {
    let targetProposalId = item.proposalId || '';
    if (!targetProposalId && item.kind === 'work_node' && item.workNodeId) {
      const promoted = await withStateMutationLock(statePath, () =>
        withStateFileLock(statePath, () => {
          const cur = loadSyncedStateAndConfig({
            statePath,
            userConfigPath,
            defaultsPath,
            now,
          });
          const res = promoteWorkNodeToProposalInState({
            state: cur.state,
            config: cur.config,
            nodeId: item.workNodeId,
            now,
          });
          if (res.ok && res.state && !res.deduplicated) {
            writeState(res.state, statePath);
          }
          return res;
        }),
      );
      if (!promoted.ok || !promoted.proposal?.id) {
        skipped.push({
          scheduleId: item.scheduleId,
          title: item.title,
          error: promoted.error || 'Failed to promote work node',
        });
        continue;
      }
      targetProposalId = promoted.proposal.id;
    }

    if (!targetProposalId) {
      skipped.push({ scheduleId: item.scheduleId, title: item.title, error: 'Missing proposal ID' });
      continue;
    }

    const res = await launchSpeculativeBuild(targetProposalId, {
      ...options,
      statePath,
      userConfigPath,
      defaultsPath,
      force: false,
      enqueueIfBusy: Boolean(options.enqueueOverflow),
      queuePriority: 'manual',
      now,
    });
    if (res.ok && res.queued) {
      queued.push({
        scheduleId: item.scheduleId,
        proposalId: targetProposalId,
        title: item.title,
        queuePosition: res.queuePosition,
      });
    } else if (res.ok) {
      launched.push({
        scheduleId: item.scheduleId,
        proposalId: targetProposalId,
        title: item.title,
        branch: res.branch || '',
        worktreePath: res.worktreePath || '',
        executor: res.executor || 'local',
        dispatchStatus: res.dispatchStatus || '',
      });
    } else {
      skipped.push({
        scheduleId: item.scheduleId,
        proposalId: targetProposalId,
        title: item.title,
        code: res.code || 'LAUNCH_FAILED',
        error: res.error || 'Launch failed',
      });
    }
  }

  const finalNow = options.now instanceof Date ? options.now : new Date();
  const final = loadSyncedStateAndConfig({
    statePath,
    userConfigPath,
    defaultsPath,
    now: finalNow,
  });
  const updatedMonitor = buildMonitorSnapshot({
    state: final.state,
    config: final.config,
    now: finalNow,
    includeAstFootprints: true,
    astFootprintImpl: options.astFootprintImpl,
  });
  const updatedWorkGraph = buildFederatedWorkGraph({
    state: final.state,
    config: final.config,
    now: finalNow,
  });
  const updatedScheduler = buildDagSchedule({
    state: final.state,
    config: final.config,
    monitor: updatedMonitor,
    workGraph: updatedWorkGraph,
    now: finalNow,
    astFootprintImpl: options.astFootprintImpl,
  });

  return {
    ok: true,
    launchedCount: launched.length,
    queuedCount: queued.length,
    launched,
    queued,
    skipped,
    scheduler: updatedScheduler,
    state: final.state,
    config: final.config,
    view: buildViewPayload(final.state, final.config, options.env, { ...authOpts(options), now: finalNow }),
  };
}

function parseTranscriptStepTimestampMs(step, rawLine = '') {
  if (step && typeof step === 'object') {
    for (const key of ['timestamp', 'ts', 'createdAt', 'created_at', 'updatedAt', 'time']) {
      const val = step[key];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return val > 1e12 ? val : val * 1000;
      }
      if (typeof val === 'string' && val.trim()) {
        const parsed = Date.parse(val.trim());
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
    }
  }
  const msgTs = String(rawLine || '').match(/timestamp=([0-9T:.-]+Z)/);
  if (msgTs) {
    const parsed = Date.parse(msgTs[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

const TRANSCRIPT_ACTIVITY_CACHE = new Map();

function normalizeCapturedTaskId(rawId) {
  return String(rawId || '')
    .trim()
    .replace(/[.,;:!?)\]"'`]+$/g, '');
}

function taskIdLeaf(taskId) {
  const clean = normalizeCapturedTaskId(taskId);
  const slashIdx = clean.lastIndexOf('/');
  return slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
}

function findMatchingTaskLogMtimeMs(tasksDir, taskId) {
  if (!tasksDir || !taskId || !fs.existsSync(tasksDir)) return 0;
  try {
    const leaf = path.basename(taskIdLeaf(taskId));
    if (!leaf || leaf === '.' || leaf === '..') return 0;
    const direct = path.join(tasksDir, `${leaf}.log`);
    if (fs.existsSync(direct)) {
      return fs.statSync(direct).mtimeMs || 0;
    }
    let maxMtime = 0;
    for (const name of fs.readdirSync(tasksDir)) {
      if (!name.endsWith('.log')) continue;
      const stem = name.slice(0, -4);
      if (stem === leaf || stem.startsWith(`${leaf}-`) || stem.endsWith(`_${leaf}`)) {
        const st = fs.statSync(path.join(tasksDir, name));
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      }
    }
    return maxMtime;
  } catch {
    return 0;
  }
}

const RUNNING_STEP_STATUSES = new Set(['RUNNING', 'CORTEX_STEP_STATUS_RUNNING', 'IN_PROGRESS']);
const TERMINAL_STEP_STATUSES = new Set([
  'DONE',
  'COMPLETED',
  'CORTEX_STEP_STATUS_DONE',
  'ERROR',
  'FAILED',
  'CANCELLED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELLED',
]);
const MID_WORK_STEP_TYPES = new Set([
  'RUN_COMMAND',
  'TOOL_CALL',
  'TOOL_RESULT',
  'EDIT_FILE',
  'WRITE_FILE',
  'VIEW_FILE',
  'COMMAND_STATUS',
]);

function parseTranscriptBackgroundTasksCached(transcriptPath) {
  const stat = fs.statSync(transcriptPath);
  const cacheKey = `${transcriptPath}:${stat.mtimeMs}:${stat.size}`;
  const cached = TRANSCRIPT_ACTIVITY_CACHE.get(cacheKey);
  if (cached) return cached;

  const transcriptMtimeMs = stat.mtimeMs || Date.now();
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const startedTasks = new Map();
  const completedTasks = new Set();
  const completedStepIndices = new Set();
  const tailSteps = [];
  let lastStep = null;

  const markCompleted = (rawId) => {
    const clean = normalizeCapturedTaskId(rawId);
    if (!clean) return;
    completedTasks.add(clean);
    const leaf = taskIdLeaf(clean);
    if (leaf && leaf !== clean) {
      // Only mark leaf when the completion matches an existing started task's exact leaf
      for (const startedId of startedTasks.keys()) {
        if (taskIdLeaf(startedId) === leaf && (startedId === clean || clean === leaf)) {
          completedTasks.add(startedId);
        }
      }
    }
  };

  for (const line of raw.split(/\r?\n/)) {
    if (!line || !line.trim()) continue;
    let step = null;
    try {
      step = JSON.parse(line);
    } catch {
      // still scan raw line text for task lifecycle markers
    }
    const text = step ? JSON.stringify(step) : line;
    const stepMs = parseTranscriptStepTimestampMs(step, line) || transcriptMtimeMs;
    const lineStartedTaskIds = [];

    for (const m of text.matchAll(/Tool is running as a background task with task id:\s*([a-zA-Z0-9._/-]+)/gi)) {
      const taskId = normalizeCapturedTaskId(m[1]);
      if (taskId) {
        startedTasks.set(taskId, { startedMs: stepMs });
        lineStartedTaskIds.push(taskId);
      }
    }

    // Sender notifications mean the background task finished unless it's explicitly a "still running" alert
    const isStillRunningAlert =
      /\bstill running\b/i.test(text) && !/\b(?:finished|completed|exited|terminated|killed)\b/i.test(text);
    if (!isStillRunningAlert) {
      for (const m of text.matchAll(/\bsender=([a-zA-Z0-9._/-]+)/gi)) {
        const senderId = normalizeCapturedTaskId(m[1]);
        if (senderId && startedTasks.has(senderId)) {
          completedTasks.add(senderId);
        }
      }
    }

    for (const m of text.matchAll(
      /Task id \\?["']?([a-zA-Z0-9._/-]+)\\?["']?\s+(?:finished|completed|exited|terminated|killed|failed)/gi,
    )) {
      markCompleted(m[1]);
    }
    for (const m of text.matchAll(
      /(?:Killed|Terminated)\s+(?:background\s+)?task(?:\s+id)?\s*\\?["']?([a-zA-Z0-9._/-]+)\\?["']?/gi,
    )) {
      markCompleted(m[1]);
    }

    if (step && typeof step === 'object') {
      const rawStatus = String(step.status || step.state || '').trim().toUpperCase();
      const rawType = String(step.type || step.role || '').trim().toUpperCase();
      const stepIndex = step.step_index ?? step.stepIndex ?? null;
      if (stepIndex !== null && TERMINAL_STEP_STATUSES.has(rawStatus)) {
        completedStepIndices.add(stepIndex);
      }
      const summary = {
        stepIndex,
        type: rawType,
        status: rawStatus,
        stepMs,
        startedTaskIds: lineStartedTaskIds,
      };
      lastStep = summary;
      tailSteps.push(summary);
      if (tailSteps.length > 24) tailSteps.shift();
    }
  }

  const parsed = {
    startedTasks,
    completedTasks,
    completedStepIndices,
    tailSteps,
    lastStep,
    transcriptMtimeMs,
  };
  if (TRANSCRIPT_ACTIVITY_CACHE.size >= 64) {
    const oldestKey = TRANSCRIPT_ACTIVITY_CACHE.keys().next().value;
    if (oldestKey) TRANSCRIPT_ACTIVITY_CACHE.delete(oldestKey);
  }
  TRANSCRIPT_ACTIVITY_CACHE.set(cacheKey, parsed);
  return parsed;
}

function findConversationTranscriptPaths(conversationId, options = {}) {
  const id = String(conversationId || '').trim();
  if (
    !id ||
    id.length > 160 ||
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('..') ||
    id.includes('\0') ||
    /\s/.test(id)
  ) {
    return { convDir: '', transcriptPath: '' };
  }
  const brainDirs = resolveBrainDirs(options);
  for (const brainDir of brainDirs) {
    const candidateDir = path.join(brainDir, id);
    const primary = path.join(candidateDir, '.system_generated', 'logs', 'transcript.jsonl');
    const fallback = path.join(candidateDir, '.system_generated', 'logs', 'transcript_full.jsonl');
    const tasksDir = path.join(candidateDir, '.system_generated', 'tasks');
    if (fs.existsSync(primary)) {
      return { convDir: candidateDir, transcriptPath: primary };
    }
    if (fs.existsSync(fallback)) {
      return { convDir: candidateDir, transcriptPath: fallback };
    }
    if (fs.existsSync(tasksDir)) {
      return { convDir: candidateDir, transcriptPath: '' };
    }
  }
  return { convDir: '', transcriptPath: '' };
}

export const DEFAULT_STALE_GIT_INDEX_LOCK_MS = 10 * 60_000;

function findActiveGitProcessPids() {
  if (process.platform === 'win32') {
    return { checked: false, pids: [] };
  }
  const res = spawnSync('pgrep', ['-x', 'git'], {
    encoding: 'utf8',
    timeout: 2000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (!res.error) {
    if (res.status === 0) {
      const pids = String(res.stdout || '')
        .split(/\r?\n/)
        .map((l) => Number.parseInt(l.trim(), 10))
        .filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid);
      return { checked: true, pids };
    }
    if (res.status === 1) {
      return { checked: true, pids: [] };
    }
    return { checked: false, pids: [] };
  }
  if (res.error.code === 'ENOENT' && process.platform === 'linux') {
    try {
      const entries = fs.readdirSync('/proc');
      const pids = [];
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number.parseInt(name, 10);
        if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) continue;
        try {
          const comm = fs.readFileSync(`/proc/${name}/comm`, 'utf8').trim();
          if (comm === 'git' || comm.startsWith('git-')) pids.push(pid);
        } catch {
          // ignore exited/unreadable proc entries
        }
      }
      return { checked: true, pids };
    } catch {
      return { checked: false, pids: [] };
    }
  }
  return { checked: false, pids: [] };
}

/**
 * Checks whether any live `git` process is currently executing inside `worktreePath` or
 * targeting `gitDir` (e.g. `git commit -a` running a pre-commit hook after closing `index.lock`).
 */
function isActiveGitProcessInWorktree(worktreePath, gitDir, options = {}) {
  if (typeof options.isGitProcessActiveImpl === 'function') {
    try {
      const active = Boolean(options.isGitProcessActiveImpl(worktreePath, gitDir));
      return { checked: true, active, pids: active ? [process.pid] : [] };
    } catch {
      return { checked: false, active: true, pids: [] };
    }
  }
  if (process.platform === 'win32') {
    return { checked: false, active: false, pids: [] };
  }
  let realWorktree = '';
  let realGitDir = '';
  try {
    realWorktree = fs.realpathSync(worktreePath);
  } catch {
    realWorktree = path.resolve(worktreePath);
  }
  try {
    realGitDir = gitDir ? fs.realpathSync(gitDir) : '';
  } catch {
    realGitDir = gitDir ? path.resolve(gitDir) : '';
  }
  const pathTargets = Array.from(
    new Set([worktreePath, path.resolve(worktreePath), realWorktree, gitDir, realGitDir].filter(Boolean)),
  );
  const isPathInsideTarget = (candidate) => {
    const clean = String(candidate || '').trim();
    if (!clean) return false;
    let realCand = clean;
    try {
      realCand = fs.realpathSync(clean);
    } catch {
      // keep raw path if transient
    }
    return (
      realCand === realWorktree ||
      realCand.startsWith(`${realWorktree}${path.sep}`) ||
      (Boolean(realGitDir) && (realCand === realGitDir || realCand.startsWith(`${realGitDir}${path.sep}`)))
    );
  };

  const gitProcs = findActiveGitProcessPids();
  if (!gitProcs.checked) {
    return { checked: false, active: true, pids: [] };
  }
  if (gitProcs.pids.length === 0) {
    return { checked: true, active: false, pids: [] };
  }
  const pidCsv = gitProcs.pids.slice(0, 64).join(',');

  const argsContainPathOnBoundary = (argsStr, target) => {
    const hay = String(argsStr || '');
    const needle = String(target || '');
    if (!hay || !needle) return false;
    let idx = hay.indexOf(needle);
    while (idx !== -1) {
      const prev = idx === 0 ? '' : hay[idx - 1];
      const next = idx + needle.length >= hay.length ? '' : hay[idx + needle.length];
      const leftOk = !prev || /[\s'"=:(\[]/.test(prev);
      const rightOk = !next || /[\s'"/=:),\]]/.test(next);
      if (leftOk && rightOk) return true;
      idx = hay.indexOf(needle, idx + 1);
    }
    return false;
  };

  // 1. Check argv of running git processes (catches `git -C <worktreePath>` or `--git-dir=<gitDir>`)
  const psRes = spawnSync('ps', ['-o', 'pid=,args=', '-p', pidCsv], {
    encoding: 'utf8',
    timeout: 2000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (!psRes.error && psRes.status === 0) {
    for (const line of String(psRes.stdout || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const spIdx = trimmed.search(/\s/);
      if (spIdx === -1) continue;
      const pid = Number.parseInt(trimmed.slice(0, spIdx), 10);
      const argsStr = trimmed.slice(spIdx + 1);
      if (pathTargets.some((t) => argsContainPathOnBoundary(argsStr, t))) {
        return { checked: true, active: true, pids: Number.isFinite(pid) ? [pid] : gitProcs.pids };
      }
    }
  } else if (process.platform === 'linux') {
    for (const pid of gitProcs.pids.slice(0, 64)) {
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
        if (pathTargets.some((t) => argsContainPathOnBoundary(cmdline, t))) {
          return { checked: true, active: true, pids: [pid] };
        }
      } catch {
        // ignore exited process
      }
    }
  }

  // 2. Check cwd of running git processes (catches `git commit -a` running pre-commit hooks in worktreePath)
  if (process.platform === 'linux') {
    let anyChecked = false;
    for (const pid of gitProcs.pids.slice(0, 64)) {
      try {
        const cwdTarget = fs.readlinkSync(`/proc/${pid}/cwd`);
        anyChecked = true;
        if (isPathInsideTarget(cwdTarget)) {
          return { checked: true, active: true, pids: [pid] };
        }
      } catch {
        // ignore exited/permission-denied process
      }
    }
    return { checked: anyChecked || gitProcs.pids.length === 0, active: false, pids: [] };
  }

  const lsofCwd = spawnSync('lsof', ['-a', '-p', pidCsv, '-d', 'cwd', '-Fn'], {
    encoding: 'utf8',
    timeout: 2500,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (lsofCwd.error) {
    if (lsofCwd.error.code === 'ENOENT') {
      return { checked: false, active: false, pids: [] };
    }
    return { checked: false, active: true, pids: [] };
  }
  if (lsofCwd.status === 0) {
    let curPid = 0;
    for (const line of String(lsofCwd.stdout || '').split(/\r?\n/)) {
      if (line.startsWith('p')) {
        curPid = Number.parseInt(line.slice(1), 10) || 0;
      } else if (line.startsWith('n')) {
        const cwdPath = line.slice(1);
        if (isPathInsideTarget(cwdPath)) {
          return { checked: true, active: true, pids: curPid ? [curPid] : gitProcs.pids };
        }
      }
    }
    return { checked: true, active: false, pids: [] };
  }
  if (lsofCwd.status === 1) {
    return { checked: true, active: false, pids: [] };
  }
  return { checked: false, active: true, pids: [] };
}

function scanLinuxProcFdHolders(filePath) {
  if (process.platform !== 'linux') {
    return { checked: false, held: false, pids: [] };
  }
  let realTarget = '';
  try {
    realTarget = fs.realpathSync(filePath);
  } catch {
    return { checked: false, held: false, pids: [] };
  }
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return { checked: false, held: false, pids: [] };
  }
  const pids = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const fdDir = `/proc/${name}/fd`;
    let fds;
    try {
      fds = fs.readdirSync(fdDir);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const target = fs.readlinkSync(`${fdDir}/${fd}`);
        if (target === realTarget || target === `${realTarget} (deleted)`) {
          const pid = Number.parseInt(name, 10);
          if (Number.isFinite(pid) && pid > 0) pids.push(pid);
          break;
        }
      } catch {
        // ignore transient or permission-denied fd entries
      }
    }
  }
  return { checked: true, held: pids.length > 0, pids };
}

function isFileHeldByLiveProcess(filePath, options = {}) {
  if (!filePath || typeof filePath !== 'string') {
    return { checked: false, held: false, pids: [] };
  }
  if (typeof options.isLockHeldImpl === 'function') {
    try {
      const held = Boolean(options.isLockHeldImpl(filePath));
      return { checked: true, held, pids: held ? [process.pid] : [] };
    } catch {
      return { checked: false, held: true, pids: [] };
    }
  }
  if (process.platform === 'win32') {
    return { checked: false, held: false, pids: [] };
  }
  try {
    const res = spawnSync('lsof', ['-t', '--', filePath], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (res.error) {
      if (res.error.code === 'ENOENT') {
        // Fallback for minimal Linux hosts without lsof: try fuser, then /proc/<pid>/fd
        const fuser = spawnSync('fuser', ['--', filePath], {
          encoding: 'utf8',
          timeout: 2500,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (!fuser.error) {
          if (fuser.status === 0) {
            const pids = String(fuser.stdout || '')
              .trim()
              .split(/\s+/)
              .map((tok) => Number.parseInt(tok.replace(/\D/g, ''), 10))
              .filter((pid) => Number.isFinite(pid) && pid > 0);
            return { checked: true, held: true, pids };
          }
          if (fuser.status === 1) {
            return { checked: true, held: false, pids: [] };
          }
          return { checked: false, held: true, pids: [] };
        }
        if (fuser.error.code === 'ENOENT') {
          return scanLinuxProcFdHolders(filePath);
        }
        return { checked: false, held: true, pids: [] };
      }
      return { checked: false, held: true, pids: [] };
    }
    if (res.status === 0) {
      const pids = String(res.stdout || '')
        .split(/\r?\n/)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isFinite(pid) && pid > 0);
      return { checked: true, held: pids.length > 0, pids };
    }
    if (res.status === 1) {
      return { checked: true, held: false, pids: [] };
    }
    return { checked: false, held: true, pids: [] };
  } catch {
    return { checked: false, held: true, pids: [] };
  }
}

/**
 * Resolves a linked speculative worktree's real `<commonDir>/worktrees/<name>` gitdir
 * with strict confinement:
 *  - `worktreePath` must be a real directory (not a symlink).
 *  - `<worktreePath>/.git` must be a regular file (never missing, never a symlink, never a `.git` dir).
 *  - Resolved `gitDir` must reside strictly inside `<gitCommonDir>/worktrees/` and never equal `gitCommonDir`.
 */
function resolveConfinedLinkedWorktreeGitDir(worktreePath) {
  if (!worktreePath || typeof worktreePath !== 'string') {
    return { ok: false, gitDir: '', reason: 'Worktree path is empty.' };
  }
  let wtStat;
  try {
    wtStat = fs.lstatSync(worktreePath);
  } catch {
    return { ok: false, gitDir: '', reason: 'Worktree directory does not exist.' };
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    return { ok: false, gitDir: '', reason: 'Refused: worktree path is not a regular directory.' };
  }
  const dotGitPath = path.join(worktreePath, '.git');
  let dotGitStat;
  try {
    dotGitStat = fs.lstatSync(dotGitPath);
  } catch {
    return { ok: false, gitDir: '', reason: 'Worktree has no linked .git file; refusing parent gitdir lookup.' };
  }
  if (dotGitStat.isSymbolicLink() || !dotGitStat.isFile()) {
    return { ok: false, gitDir: '', reason: 'Refused: worktree .git must be a regular linked-worktree pointer file.' };
  }
  let gitDir = '';
  let gitCommonDir = '';
  try {
    gitDir = resolveGitDir(worktreePath);
    gitCommonDir = resolveGitCommonDir(worktreePath);
  } catch {
    return { ok: false, gitDir: '', reason: 'Unable to resolve linked worktree gitdir.' };
  }
  if (!gitDir || !gitCommonDir) {
    return { ok: false, gitDir: '', reason: 'Unable to resolve linked worktree gitdir.' };
  }
  let realGitDir = '';
  let realCommonDir = '';
  let realWorktreesMetaDir = '';
  try {
    realGitDir = fs.realpathSync(gitDir);
    realCommonDir = fs.realpathSync(gitCommonDir);
    realWorktreesMetaDir = fs.realpathSync(path.join(realCommonDir, 'worktrees'));
  } catch {
    return { ok: false, gitDir: '', reason: 'Linked worktree metadata directory does not exist.' };
  }
  if (
    realGitDir === realCommonDir ||
    !realGitDir.startsWith(`${realWorktreesMetaDir}${path.sep}`) ||
    path.dirname(realGitDir) !== realWorktreesMetaDir
  ) {
    return {
      ok: false,
      gitDir: '',
      reason: 'Refused: resolved gitdir escapes <git-common-dir>/worktrees/.',
    };
  }
  // Defense-in-depth: confirm `<realGitDir>/gitdir` points back to this exact worktree's `.git` file
  // so a crafted `.git` pointer cannot target a sibling worktree's metadata directory.
  try {
    const backlinkRaw = fs.readFileSync(path.join(realGitDir, 'gitdir'), 'utf8').trim();
    if (!backlinkRaw) {
      return { ok: false, gitDir: '', reason: 'Linked worktree metadata is missing gitdir backlink.' };
    }
    const backlinkAbs = path.isAbsolute(backlinkRaw)
      ? backlinkRaw
      : path.resolve(realGitDir, backlinkRaw);
    const realBacklink = fs.realpathSync(backlinkAbs);
    const expectedDotGit = path.join(fs.realpathSync(worktreePath), '.git');
    if (realBacklink !== expectedDotGit) {
      return {
        ok: false,
        gitDir: '',
        reason: 'Refused: linked worktree gitdir backlink does not match this worktree.',
      };
    }
  } catch {
    return { ok: false, gitDir: '', reason: 'Unable to verify linked worktree gitdir backlink.' };
  }
  return { ok: true, gitDir: realGitDir, reason: '' };
}

/**
 * Read-only inspection of a worktree's `<gitdir>/index.lock` file.
 * Uses `lstatSync` (never following symlinks), enforces strict linked-worktree gitdir
 * confinement for `.worktrees/spec-*` paths so a broken worktree can never inspect or
 * target the primary checkout's `.git/index.lock`, and classifies locks older than
 * `staleGitIndexLockMs` (default 10m) with no live holder as `stale: true`.
 */
export function inspectWorktreeGitIndexLock(worktreePath, options = {}) {
  const empty = {
    exists: false,
    locked: false,
    stale: false,
    lockPath: '',
    gitDir: '',
    ageMs: 0,
    sizeBytes: 0,
    heldByProcess: false,
    holderChecked: false,
    isRegularFile: false,
  };
  if (!worktreePath || !fs.existsSync(worktreePath)) return empty;
  let gitDir = '';
  if (isSpeculativeWorktreePath(worktreePath)) {
    const confined = resolveConfinedLinkedWorktreeGitDir(worktreePath);
    if (!confined.ok) return empty;
    gitDir = confined.gitDir;
  } else {
    // Non-speculative read-only check still requires a local .git entry instead of walking up parents
    try {
      fs.lstatSync(path.join(worktreePath, '.git'));
      gitDir = resolveGitDir(worktreePath);
    } catch {
      return empty;
    }
  }
  if (!gitDir) return empty;
  const lockPath = path.join(gitDir, 'index.lock');
  let stat;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return empty;
  }
  if (!stat.isFile()) {
    return {
      exists: true,
      locked: true,
      stale: false,
      lockPath,
      gitDir,
      ageMs: 0,
      sizeBytes: 0,
      heldByProcess: false,
      holderChecked: false,
      isRegularFile: false,
    };
  }
  const nowMs = (options.now instanceof Date ? options.now : new Date()).getTime();
  const staleThresholdMs = Math.max(
    0,
    Number(options.staleGitIndexLockMs ?? DEFAULT_STALE_GIT_INDEX_LOCK_MS),
  );
  const futureSkew = stat.mtimeMs > nowMs + 60_000;
  const ageMs = futureSkew ? 0 : Math.max(0, nowMs - stat.mtimeMs);
  const pastThreshold = !futureSkew && ageMs >= staleThresholdMs;
  let heldByProcess = false;
  let holderChecked = false;
  if (options.checkProcess === true || pastThreshold) {
    const procRes = isFileHeldByLiveProcess(lockPath, options);
    const shouldCheckGitProc =
      typeof options.isGitProcessActiveImpl === 'function' ||
      typeof options.isLockHeldImpl !== 'function';
    const gitProcRes = shouldCheckGitProc
      ? isActiveGitProcessInWorktree(worktreePath, gitDir, options)
      : { checked: true, active: false, pids: [] };
    heldByProcess = procRes.held || gitProcRes.active;
    holderChecked = procRes.checked && gitProcRes.checked;
  }
  return {
    exists: true,
    locked: true,
    stale: pastThreshold && !heldByProcess,
    lockPath,
    gitDir,
    ageMs,
    sizeBytes: Number(stat.size || 0),
    heldByProcess,
    holderChecked,
    isRegularFile: true,
  };
}

/**
 * Safely removes an orphaned `<gitdir>/index.lock` inside an isolated `.worktrees/spec-*`
 * worktree when no live process holds it open and no live `git` process is executing inside
 * the worktree (covering pre-commit hooks where `git` closes `index.lock` before invoking hooks).
 * - Never touches paths outside `.worktrees/spec-*` or primary `<repo>/.git/index.lock`.
 * - Requires `<worktree>/.git` to be a regular linked-worktree file whose real gitdir is
 *   directly under `<git-common-dir>/worktrees/` with a verified `gitdir` backlink.
 * - Never follows or removes symlinks / non-regular files.
 * - Never removes a lock held by an active fd holder or active worktree `git` process.
 * - By default (`forceClearUnheld: false`), only removes locks older than `staleGitIndexLockMs`.
 */
export function clearStaleWorktreeGitIndexLock(worktreePath, options = {}) {
  if (!isSpeculativeWorktreePath(worktreePath)) {
    return {
      cleared: false,
      existed: false,
      heldByProcess: false,
      stale: false,
      lockAgeMs: 0,
      reason: 'Refused: path is not an isolated .worktrees/spec-* worktree.',
    };
  }
  const confined = resolveConfinedLinkedWorktreeGitDir(worktreePath);
  if (!confined.ok) {
    return {
      cleared: false,
      existed: false,
      heldByProcess: false,
      stale: false,
      lockAgeMs: 0,
      reason: confined.reason,
    };
  }
  const info = inspectWorktreeGitIndexLock(worktreePath, {
    ...options,
    checkProcess: options.forceClearUnheld === true || options.checkProcess === true,
  });
  if (!info.exists) {
    return { cleared: false, existed: false, heldByProcess: false, stale: false, lockAgeMs: 0, reason: '' };
  }
  if (!info.isRegularFile) {
    return {
      cleared: false,
      existed: true,
      heldByProcess: false,
      stale: false,
      lockAgeMs: info.ageMs,
      reason: 'Worktree git index.lock is not a regular file; refusing to remove it automatically.',
    };
  }
  if (info.heldByProcess) {
    return {
      cleared: false,
      existed: true,
      heldByProcess: true,
      stale: false,
      lockAgeMs: info.ageMs,
      reason: 'Worktree git index is actively held open by a running git process; wait for it to finish.',
    };
  }
  if (!info.stale && options.forceClearUnheld !== true) {
    return {
      cleared: false,
      existed: true,
      heldByProcess: false,
      stale: false,
      lockAgeMs: info.ageMs,
      reason: 'Worktree git index.lock is recent; wait for it to finish or click Clear lock.',
    };
  }
  if (!info.stale && options.forceClearUnheld === true && !info.holderChecked && options.force !== true) {
    return {
      cleared: false,
      existed: true,
      heldByProcess: false,
      stale: false,
      lockAgeMs: info.ageMs,
      reason: 'Unable to verify whether a live git process holds this recent index.lock; wait until it expires or pass --force.',
    };
  }
  // Re-verify regular file and exact basename inside the confined linked-worktree gitdir right before unlink.
  try {
    if (path.basename(info.lockPath) !== 'index.lock' || path.dirname(info.lockPath) !== confined.gitDir) {
      return {
        cleared: false,
        existed: true,
        heldByProcess: false,
        stale: info.stale,
        lockAgeMs: info.ageMs,
        reason: 'Refused to remove unexpected lock path.',
      };
    }
    const reStat = fs.lstatSync(info.lockPath);
    if (!reStat.isFile()) {
      return {
        cleared: false,
        existed: true,
        heldByProcess: false,
        stale: false,
        lockAgeMs: info.ageMs,
        reason: 'Worktree git index.lock is not a regular file; refusing to remove it.',
      };
    }
    fs.unlinkSync(info.lockPath);
    return {
      cleared: true,
      existed: true,
      heldByProcess: false,
      stale: info.stale,
      lockPath: info.lockPath,
      lockAgeMs: info.ageMs,
      reason: '',
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        cleared: true,
        existed: true,
        heldByProcess: false,
        stale: info.stale,
        lockPath: info.lockPath,
        lockAgeMs: info.ageMs,
        reason: '',
      };
    }
    return {
      cleared: false,
      existed: true,
      heldByProcess: false,
      stale: info.stale,
      lockAgeMs: info.ageMs,
      reason: `Failed to remove stale git index.lock: ${err?.message || err}`,
    };
  }
}

/**
 * Inspects a builder worktree and conversation transcript to detect active git locks,
 * unfinished background tasks, or active running transcript steps before auto-verification
 * triggers Silent Flush.
 */
export function inspectBuilderTranscriptActivity(conversationId, worktreePath, options = {}) {
  if (options.skipGitIndexLock !== true && worktreePath && fs.existsSync(worktreePath)) {
    const lockInfo = inspectWorktreeGitIndexLock(worktreePath, options);
    if (lockInfo.locked) {
      return {
        busy: true,
        reason: 'git_index_locked',
        staleLock: lockInfo.stale,
        lockAgeMs: lockInfo.ageMs,
        heldByProcess: lockInfo.heldByProcess,
        activeTaskIds: [],
      };
    }
  }

  const nowMs = (options.now instanceof Date ? options.now : new Date()).getTime();
  const activeTaskMaxAgeMs = Math.max(0, Number(options.activeTaskMaxAgeMs ?? 15 * 60_000));
  const idleSettleMs = Math.max(0, Number(options.idleSettleMs ?? 45_000));
  const transcriptSettleMs =
    options.transcriptSettleMs !== undefined
      ? Math.max(0, Number(options.transcriptSettleMs))
      : idleSettleMs;

  const { convDir, transcriptPath } = findConversationTranscriptPaths(conversationId, options);
  if (!convDir) {
    return { busy: false, reason: '', activeTaskIds: [] };
  }

  const tasksDir = path.join(convDir, '.system_generated', 'tasks');
  if (transcriptPath) {
    try {
      const {
        startedTasks,
        completedTasks,
        completedStepIndices,
        tailSteps,
        transcriptMtimeMs,
      } = parseTranscriptBackgroundTasksCached(transcriptPath);
      const activeTaskIds = [];
      for (const [taskId, info] of startedTasks.entries()) {
        if (completedTasks.has(taskId)) continue;
        const logMtimeMs = findMatchingTaskLogMtimeMs(tasksDir, taskId);
        const lastActivityMs = Math.max(info.startedMs || 0, logMtimeMs || 0);
        if (lastActivityMs > 0 && nowMs - lastActivityMs <= activeTaskMaxAgeMs && lastActivityMs <= nowMs + 60_000) {
          activeTaskIds.push(taskId);
        }
      }
      if (activeTaskIds.length > 0) {
        return { busy: true, reason: 'background_task_running', activeTaskIds };
      }

      // Detect active running transcript steps in the recent tail (e.g. detached subprocesses / cross-review / tests)
      for (let i = tailSteps.length - 1; i >= 0; i -= 1) {
        const st = tailSteps[i];
        if (!RUNNING_STEP_STATUSES.has(st.status)) continue;
        if (st.stepIndex !== null && completedStepIndices.has(st.stepIndex)) continue;
        if (
          st.startedTaskIds.length > 0 &&
          st.startedTaskIds.every((tid) => completedTasks.has(tid))
        ) {
          continue;
        }
        if (st.stepMs > 0 && nowMs - st.stepMs <= activeTaskMaxAgeMs && st.stepMs <= nowMs + 60_000) {
          return { busy: true, reason: 'transcript_step_running', activeTaskIds: [] };
        }
      }

      if (
        transcriptSettleMs > 0 &&
        transcriptMtimeMs > 0 &&
        nowMs - transcriptMtimeMs < transcriptSettleMs &&
        transcriptMtimeMs <= nowMs + 60_000
      ) {
        return { busy: true, reason: 'transcript_step_running', activeTaskIds: [] };
      }
    } catch {
      // ignore unreadable transcript
    }
  }

  if (idleSettleMs > 0 && fs.existsSync(tasksDir)) {
    try {
      for (const name of fs.readdirSync(tasksDir)) {
        if (!name.endsWith('.log')) continue;
        const st = fs.statSync(path.join(tasksDir, name));
        if (st.isFile() && nowMs - st.mtimeMs < idleSettleMs && st.mtimeMs <= nowMs + 60_000) {
          return { busy: true, reason: 'background_task_active', activeTaskIds: [] };
        }
      }
    } catch {
      // ignore unreadable tasks dir
    }
  }

  return { busy: false, reason: '', activeTaskIds: [] };
}

function inspectWorktreeRecoveryState(worktreePath, baseCommit = '', conversationId = '', options = {}) {
  let hasUncommittedChanges = false;
  let commitsAhead = 0;
  let headCommit = '';
  if (worktreePath && fs.existsSync(worktreePath)) {
    const snap = snapshotWorktreeDirtyState(worktreePath);
    hasUncommittedChanges = Boolean(snap.ok && snap.allEntries.length > 0);
    const headRes = runGitSpawn(worktreePath, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    if (headRes.status === 0 && headRes.stdout) {
      headCommit = String(headRes.stdout).trim();
    }
    if (baseCommit && GIT_SHA_RE.test(String(baseCommit).trim())) {
      const cntRes = runGitSpawn(worktreePath, ['rev-list', '--count', `${String(baseCommit).trim()}..HEAD`]);
      if (cntRes.status === 0) {
        commitsAhead = Math.max(0, Number(String(cntRes.stdout || '').trim()) || 0);
      }
    }
  }

  let incompleteTranscript = false;
  if (conversationId) {
    const { transcriptPath } = findConversationTranscriptPaths(conversationId, options);
    if (transcriptPath) {
      try {
        const parsed = parseTranscriptBackgroundTasksCached(transcriptPath);
        const hasUnfinishedBg = Array.from(parsed.startedTasks.keys()).some(
          (tid) => !parsed.completedTasks.has(tid),
        );
        const last = parsed.lastStep;
        if (hasUnfinishedBg) {
          incompleteTranscript = true;
        } else if (last) {
          if (RUNNING_STEP_STATUSES.has(last.status) || MID_WORK_STEP_TYPES.has(last.type)) {
            incompleteTranscript = true;
          }
        }
      } catch {
        // ignore unreadable transcript
      }
    }
  }

  return { hasUncommittedChanges, commitsAhead, headCommit, incompleteTranscript };
}

const INTERRUPTED_RESTART_VERIFY_REASON =
  'Builder paused when Antigravity restarted. Worktree preserved — click Resume to continue or Run checks to verify.';

/**
 * Reconciles in-flight speculative builds on daemon startup before the first build poll runs.
 * - Leaves remote `fleet` builds untouched for normal fleet polling.
 * - Reconciles missing local worktrees whose commits already landed on `baseBranch` as `adopted`.
 * - Preserves worktrees and marks `interrupted_on_restart` (`needs_attention`) when a local
 *   builder became idle across a daemon restart or left uncommitted/incomplete work.
 * - Marks `awaiting_ls` when Antigravity LS is not ready yet during boot so boot races never flush builds.
 */
export async function reconcileBuildsOnStartup(options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const serverBootId = typeof options.serverBootId === 'string' ? options.serverBootId.trim() : '';

  const initial = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
  const prevDaemon = normalizeDaemonState(initial.state.daemon);
  const isRestart = Boolean(prevDaemon.lastBootId && serverBootId && prevDaemon.lastBootId !== serverBootId);
  const buildingProps = initial.state.proposals.filter((p) => p && p.status === 'building');

  const decisions = new Map();
  let recoveredCount = 0;
  let interruptedCount = 0;
  let awaitingLsCount = 0;
  let missingCount = 0;

  for (const prop of buildingProps) {
    const build = prop.build || {};
    // Leave remote fleet builds intact for normal fleet polling
    if (build.executor === 'fleet') continue;

    const wtPath = String(build.worktreePath || '').trim();
    if (!wtPath || !fs.existsSync(wtPath)) {
      const mergedCheck = detectAlreadyMergedSpecBranch(
        build.repoRoot || prop.repoPath,
        build.branch,
        build.baseBranch,
        build.baseCommit,
        prop.title,
        { headCommit: build.headCommit },
      );
      if (mergedCheck.merged) {
        decisions.set(prop.id, { action: 'reconcile_adopted', mergeInfo: mergedCheck });
        recoveredCount += 1;
      } else {
        decisions.set(prop.id, { action: 'worktree_missing' });
        missingCount += 1;
      }
      continue;
    }

    // Preserve already-interrupted builds across repeated restarts
    if (build.recoveryState === 'interrupted_on_restart') {
      decisions.set(prop.id, { action: 'preserve_interrupted' });
      interruptedCount += 1;
      continue;
    }

    const worktreeInfo = inspectWorktreeRecoveryState(wtPath, build.baseCommit || '', build.conversationId || '', {
      ...options,
      now,
    });
    const convId = String(build.conversationId || '').trim();
    const convStatus = convId ? await checkConversationRunState(convId, options) : null;
    const nonLockActivity = inspectBuilderTranscriptActivity(convId, wtPath, {
      ...options,
      now,
      idleSettleMs: options.idleSettleMs ?? 45_000,
      skipGitIndexLock: true,
    });
    let clearedStaleLockOnStartup = false;
    if (
      options.autoClearStaleLock !== false &&
      isSpeculativeWorktreePath(wtPath) &&
      convStatus?.runState !== 'RUN_STATE_RUNNING' &&
      !nonLockActivity.busy
    ) {
      const lockRes = clearStaleWorktreeGitIndexLock(wtPath, { ...options, now, forceClearUnheld: false });
      clearedStaleLockOnStartup = Boolean(lockRes.cleared);
    }
    const activity = nonLockActivity.busy
      ? nonLockActivity
      : inspectBuilderTranscriptActivity(convId, wtPath, {
          ...options,
          now,
          idleSettleMs: options.idleSettleMs ?? 45_000,
        });
    const shouldClearLockMarker =
      build.autoVerifyDeferredReason === 'git_index_locked' &&
      (clearedStaleLockOnStartup || activity.reason !== 'git_index_locked');

    if (convId && convStatus && !convStatus.ok) {
      decisions.set(prop.id, {
        action: 'awaiting_ls',
        headCommit: worktreeInfo.headCommit,
        reconcileSawRestart: Boolean(isRestart || build.reconcileSawRestart),
        clearGitLockMarker: shouldClearLockMarker,
      });
      awaitingLsCount += 1;
      continue;
    }

    if (convStatus?.runState === 'RUN_STATE_RUNNING' || activity.busy) {
      decisions.set(prop.id, {
        action: 'keep_running',
        runState: convStatus?.runState || build.builderRunState || '',
        headCommit: worktreeInfo.headCommit,
        clearGitLockMarker: shouldClearLockMarker,
      });
      continue;
    }

    if (convStatus?.runState === 'RUN_STATE_IDLE') {
      if (isRestart || worktreeInfo.hasUncommittedChanges || worktreeInfo.incompleteTranscript) {
        decisions.set(prop.id, {
          action: 'interrupted_on_restart',
          headCommit: worktreeInfo.headCommit,
          runState: convStatus.runState,
          clearGitLockMarker: shouldClearLockMarker,
        });
        interruptedCount += 1;
      } else if (worktreeInfo.headCommit && worktreeInfo.headCommit !== build.headCommit) {
        decisions.set(prop.id, {
          action: 'record_head_commit',
          headCommit: worktreeInfo.headCommit,
          clearGitLockMarker: shouldClearLockMarker,
        });
      } else if (shouldClearLockMarker) {
        decisions.set(prop.id, {
          action: 'clear_git_lock_marker',
          clearGitLockMarker: true,
        });
      }
    } else if (shouldClearLockMarker) {
      decisions.set(prop.id, {
        action: 'clear_git_lock_marker',
        clearGitLockMarker: true,
      });
    }
  }

  const summaryParts = [];
  if (recoveredCount > 0) summaryParts.push(`recovered=${recoveredCount}`);
  if (interruptedCount > 0) summaryParts.push(`interrupted=${interruptedCount}`);
  if (awaitingLsCount > 0) summaryParts.push(`awaiting_ls=${awaitingLsCount}`);
  if (missingCount > 0) summaryParts.push(`worktree_missing=${missingCount}`);
  const lastReconcileSummary =
    summaryParts.length > 0
      ? summaryParts.join(' ')
      : buildingProps.length > 0
        ? `checked=${buildingProps.length} active`
        : 'clean';

  return withStateMutationLock(statePath, () => {
    const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    let curState = fresh.state;
    let changed = false;

    for (const [proposalId, decision] of decisions.entries()) {
      const idx = curState.proposals.findIndex((p) => p.id === proposalId && p.status === 'building');
      if (idx === -1) continue;
      const curProp = curState.proposals[idx];
      const curBuild = curProp.build || {};

      if (decision.action === 'reconcile_adopted') {
        const rec = reconcileExternallyMergedProposalInState(curState, proposalId, decision.mergeInfo, now);
        if (rec.reconciled) {
          curState = rec.state;
          changed = true;
        }
        continue;
      }

      const nextProposals = [...curState.proposals];
      if (decision.action === 'worktree_missing') {
        nextProposals[idx] = {
          ...curProp,
          updatedAt: nowIso,
          build: {
            ...curBuild,
            recoveryState: 'worktree_missing',
            holdKind: 'restart_interrupted',
            autoVerifyStatus: 'needs_attention',
            verifyReason: 'Worktree missing after restart; verify or discard.',
          },
        };
        curState = { ...curState, proposals: nextProposals };
        changed = true;
      } else if (decision.action === 'awaiting_ls') {
        nextProposals[idx] = {
          ...curProp,
          build: {
            ...curBuild,
            ...(decision.headCommit ? { headCommit: decision.headCommit } : {}),
            ...(decision.clearGitLockMarker ? { autoVerifyDeferredReason: '' } : {}),
            recoveryState: 'awaiting_ls',
            reconcileSawRestart: Boolean(decision.reconcileSawRestart),
          },
        };
        curState = { ...curState, proposals: nextProposals };
        changed = true;
      } else if (decision.action === 'keep_running') {
        const hadRecovery = Boolean(curBuild.recoveryState || curBuild.reconcileSawRestart);
        const runStateChanged = Boolean(decision.runState && decision.runState !== curBuild.builderRunState);
        const headChanged = Boolean(decision.headCommit && decision.headCommit !== curBuild.headCommit);
        const lockMarkerCleared = Boolean(
          decision.clearGitLockMarker && curBuild.autoVerifyDeferredReason === 'git_index_locked',
        );
        if (hadRecovery || runStateChanged || headChanged || lockMarkerCleared) {
          nextProposals[idx] = {
            ...curProp,
            build: {
              ...curBuild,
              ...(decision.headCommit ? { headCommit: decision.headCommit } : {}),
              ...(decision.runState ? { builderRunState: decision.runState } : {}),
              ...(lockMarkerCleared ? { autoVerifyDeferredReason: '' } : {}),
              recoveryState: '',
              reconcileSawRestart: false,
            },
          };
          curState = { ...curState, proposals: nextProposals };
          changed = true;
        }
      } else if (decision.action === 'interrupted_on_restart' || decision.action === 'preserve_interrupted') {
        nextProposals[idx] = {
          ...curProp,
          updatedAt: nowIso,
          build: {
            ...curBuild,
            ...(decision.headCommit ? { headCommit: decision.headCommit } : {}),
            ...(decision.runState ? { builderRunState: decision.runState } : {}),
            ...(decision.clearGitLockMarker ? { autoVerifyDeferredReason: '' } : {}),
            recoveryState: 'interrupted_on_restart',
            interruptedAt: curBuild.interruptedAt || nowIso,
            autoVerifyStatus: 'needs_attention',
            holdKind: 'restart_interrupted',
            verifyReason: INTERRUPTED_RESTART_VERIFY_REASON,
            reconcileSawRestart: false,
          },
        };
        curState = { ...curState, proposals: nextProposals };
        changed = true;
      } else if (decision.action === 'record_head_commit' && decision.headCommit) {
        nextProposals[idx] = {
          ...curProp,
          build: {
            ...curBuild,
            ...(decision.clearGitLockMarker ? { autoVerifyDeferredReason: '' } : {}),
            headCommit: decision.headCommit,
          },
        };
        curState = { ...curState, proposals: nextProposals };
        changed = true;
      } else if (
        decision.action === 'clear_git_lock_marker' &&
        curBuild.autoVerifyDeferredReason === 'git_index_locked'
      ) {
        nextProposals[idx] = {
          ...curProp,
          build: {
            ...curBuild,
            autoVerifyDeferredReason: '',
          },
        };
        curState = { ...curState, proposals: nextProposals };
        changed = true;
      }
    }

    const nextDaemon = normalizeDaemonState({
      lastBootId: serverBootId || prevDaemon.lastBootId,
      lastStartedAt: nowIso,
      lastReconcileAt: nowIso,
      lastReconcileSummary,
      recoveredCount,
      interruptedCount,
    });
    curState = { ...curState, daemon: nextDaemon };
    const saved = writeState(curState, statePath);
    return {
      ok: true,
      isRestart,
      recoveredCount,
      interruptedCount,
      awaitingLsCount,
      missingCount,
      changed,
      daemon: nextDaemon,
      state: saved,
      view:
        options.includeView === false
          ? null
          : buildViewPayload(saved, fresh.config, options.env, { ...authOpts(options), now }),
    };
  });
}

export function buildResumeSpeculativePrompt(proposal, worktreeInfo, config, gitContext = {}) {
  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const maxDiff = resolveMaxDiffLinesForSize(ideaSize);
  const verifyCmd = resolveSafeTestCommand(
    proposal.repoPath,
    proposal.testHint,
    proposal.targetedTestCommand,
    proposal.files || [],
  );
  const baseBranchLabel = worktreeInfo.baseBranch || 'the base branch';
  const revisionInstructions = sanitizeUserInstructions(gitContext.instructions || '');
  const priorInstructions = sanitizeUserInstructions(proposal.userInstructions || '');
  const guidanceNotes = collectProposalGuidanceNotes(proposal);
  const isRevision = Boolean(revisionInstructions);
  const isRemoteFleet = gitContext.isRemoteFleet === true;
  const statusBlock = gitContext.statusShort
    ? `Current uncommitted changes (\`git status --short\`):\n\`\`\`text\n${gitContext.statusShort}\n\`\`\``
    : 'Current uncommitted changes (`git status --short`): (clean working tree)';
  const commitsBlock = gitContext.commitsLog
    ? `Commits already on \`${worktreeInfo.branch}\` (\`git log ${worktreeInfo.baseCommit ? `${worktreeInfo.baseCommit}..HEAD` : '-n 5'} --oneline\`):\n\`\`\`text\n${gitContext.commitsLog}\n\`\`\``
    : `Commits already on \`${worktreeInfo.branch}\`: (no commits ahead of base yet)`;
  const worktreeLine = isRemoteFleet
    ? `Execution workspace: remote agy-fleet worktree (target branch: ${worktreeInfo.branch}${worktreeInfo.baseBranch ? `, based on: ${worktreeInfo.baseBranch}` : ''})`
    : `Worktree path: ${worktreeInfo.worktreePath} (branch: ${worktreeInfo.branch}${worktreeInfo.baseBranch ? `, based on: ${worktreeInfo.baseBranch}` : ''})`;
  const isolationLine = isRemoteFleet
    ? 'Strict isolation: edit files ONLY inside the current repository worktree. Do not clone elsewhere or push to remote.'
    : `Strict isolation: edit files ONLY inside ${worktreeInfo.worktreePath}. Never modify the primary checkout.`;
  const deliverableScope = isRemoteFleet
    ? 'inside the current repository worktree, verify targeted tests pass, commit your scoped changes onto the current branch'
    : `inside \`${worktreeInfo.worktreePath}\`, verify targeted tests pass, commit your scoped changes onto \`${worktreeInfo.branch}\``;

  return [
    isRevision
      ? `Revise speculative branch: ${proposal.title}`
      : `Resume speculative task: ${proposal.title}`,
    worktreeLine,
    isolationLine,
    `Do NOT merge this branch into \`${baseBranchLabel}\` (or \`main\`), do NOT switch branches, and do NOT delete or recreate the worktree — this overrides any general git worktree auto-merge rule. Leave your clean commits on the branch so Speculative Dev can verify and present/merge them.`,
    isRevision
      ? `Requested user modifications (HIGHEST PRIORITY — apply these changes on top of the existing branch commits inside the worktree, overriding earlier assumptions where they conflict):\n${revisionInstructions}`
      : 'Continuation context: the previous builder turn was paused/interrupted before finishing. Inspect the existing work in the worktree and continue from where it left off without discarding valid progress.',
    priorInstructions && priorInstructions !== revisionInstructions
      ? `Original user build instructions:\n${priorInstructions}`
      : '',
    guidanceNotes.length > 0
      ? `Saved user guidance notes (apply on this ${isRevision ? 'revision' : 'resume'}):\n${guidanceNotes.map((n) => `- ${n}`).join('\n')}`
      : '',
    statusBlock,
    commitsBlock,
    `Diff cap (${ideaSize}): keep total changed lines <= ${maxDiff} (passing diffs above the cap are held for manual review; failing tests are flushed).`,
    proposal.technicalNotes || proposal.implementationSketch
      ? `Technical notes: ${proposal.technicalNotes || proposal.implementationSketch}`
      : '',
    proposal.files?.length ? `Referenced files: ${proposal.files.join(', ')}` : '',
    verifyCmd
      ? `Verification command: ${verifyCmd}`
      : 'Verification: run targeted tests for touched files.',
    buildCrossReviewBuilderInstruction(
      proposal,
      isRemoteFleet ? { ...worktreeInfo, worktreePath: '.' } : worktreeInfo,
      config,
    ),
    `Deliverable (clean to merge): ${isRevision ? 'apply the requested modifications cleanly' : 'finish the scoped implementation'} ${deliverableScope}, run the mandatory opposite-family cross-model review with \`--diff-base ${worktreeInfo.baseCommit || baseBranchLabel}\` until APPROVED, ensure \`git status --short\` is empty (excluding \`.speculative-brief.md\`), and do NOT merge into \`${baseBranchLabel}\`.`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Resumes an interrupted/paused speculative build OR applies follow-up user
 * modifications (`options.instructions`) to an existing `building` or
 * `ready_branch` worktree.
 */
export async function resumeSpeculativeBuild(proposalId, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const cleanInstructions = sanitizeUserInstructions(options.instructions || '');
  if (options.requireInstructions && !cleanInstructions) {
    return {
      ok: false,
      code: 'EMPTY_INSTRUCTIONS',
      error: 'Change instructions are required to revise a branch.',
    };
  }
  const resumeLockKey = `${path.resolve(statePath)}::${proposalId}`;
  if (ACTIVE_RESUME_PROPOSALS.has(resumeLockKey)) {
    return {
      ok: false,
      code: 'RESUME_IN_PROGRESS',
      error: `Resume is already in progress for proposal "${proposalId}".`,
    };
  }
  ACTIVE_RESUME_PROPOSALS.add(resumeLockKey);
  try {
  const { state, config } = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }

  const proposal = state.proposals[idx];
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  const isReadyBranchRevision = proposal.status === 'ready_branch' && Boolean(cleanInstructions);
  if (proposal.status !== 'building' && !isReadyBranchRevision) {
    return {
      ok: false,
      code: 'NOT_BUILDING',
      error:
        proposal.status === 'ready_branch'
          ? `Proposal "${proposalId}" is already ready to merge. Provide change instructions to revise it.`
          : `Proposal "${proposalId}" has status "${proposal.status}" and cannot be resumed.`,
    };
  }

  if (isReadyBranchRevision && options.force !== true) {
    const budget = getBudgetSnapshot(state, config, { now });
    if (budget.tokenLimitReached) {
      return {
        ok: false,
        code: 'BUDGET_EXHAUSTED',
        tokenLimitReached: true,
        error: `Daily token limit reached (${budget.tokensUsed}/${budget.tokensCap}).`,
      };
    }
    if (budget.concurrentSlotsRemaining <= 0) {
      return {
        ok: false,
        code: 'CONCURRENCY_LIMIT',
        error: `All ${budget.maxConcurrentBuilds} concurrent build slots in use (${budget.runningBuilds}/${budget.maxConcurrentBuilds} running). Wait for an active build or verify/discard one first.`,
      };
    }
  }

  const build = proposal.build || {};
  if (
    cleanInstructions &&
    options.force !== true &&
    build.lastRevisionInstructions &&
    build.lastRevisionInstructions === cleanInstructions &&
    build.lastRevisedAt
  ) {
    const prevMs = Date.parse(build.lastRevisedAt);
    if (Number.isFinite(prevMs) && Math.abs(now.getTime() - prevMs) < 15_000) {
      return {
        ok: false,
        code: 'DUPLICATE_REVISION',
        error:
          'Those exact change instructions were just submitted. Wait a moment or update your instructions before applying again.',
      };
    }
  }
  const worktreePath = String(build.worktreePath || '').trim();
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    const mergedCheck = detectAlreadyMergedSpecBranch(
      build.repoRoot || proposal.repoPath,
      build.branch,
      build.baseBranch,
      build.baseCommit,
      proposal.title,
      { headCommit: build.headCommit },
    );
    if (mergedCheck.merged) {
      return withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const rec = reconcileExternallyMergedProposalInState(fresh.state, proposalId, mergedCheck, now);
        const saved = rec.reconciled ? writeState(rec.state, statePath) : fresh.state;
        const updatedProp = saved.proposals.find((p) => p.id === proposalId) || proposal;
        return {
          ok: true,
          resumed: false,
          reconciledAsAdopted: true,
          alreadyMergedExternally: true,
          outcome: 'adopted',
          proposal: updatedProp,
          state: saved,
          view: buildViewPayload(saved, fresh.config, options.env, { ...authOpts(options), now }),
        };
      });
    }
    return {
      ok: false,
      code: 'NO_WORKTREE',
      error: `Worktree does not exist for proposal "${proposalId}": ${worktreePath || '(empty)'}.`,
    };
  }

  const persistResumeActiveGuard = (guardCheck) =>
    withStateMutationLock(statePath, () => {
      const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
      return buildActiveBuilderGuardResponse(
        fresh.state,
        fresh.config,
        fresh.statePath,
        proposalId,
        guardCheck,
        options,
      );
    });

  // 1. Check non-lock builder/fleet/task activity FIRST so `clearStaleLock: true` can never
  //    unlink `index.lock` while the builder conversation, background task, or fleet job is running.
  if (options.force !== true && proposal.status === 'building') {
    if (build.executor === 'fleet' && build.fleetJobId && !build.fleetCollectedAt) {
      const fleetSync = checkBuilderActiveForVerifySync(proposal, {
        ...options,
        skipGitIndexLock: true,
      });
      if (fleetSync.active) {
        return persistResumeActiveGuard({
          ...fleetSync,
          message: fleetSync.message || 'Remote fleet build is still running.',
        });
      }
    }
    const nonLockActiveCheck = await checkBuilderActiveForVerifyAsync(proposal, {
      ...options,
      skipGitIndexLock: true,
    });
    if (nonLockActiveCheck.active) {
      return persistResumeActiveGuard({
        ...nonLockActiveCheck,
        message: nonLockActiveCheck.message || 'Builder conversation is still actively running.',
      });
    }
  }

  // 2. Now safely attempt stale/explicit lock recovery (still refuses live fd holders & active git processes).
  if (proposal.status === 'building' && isSpeculativeWorktreePath(worktreePath)) {
    const wantForceLockClear = options.clearStaleLock === true || options.force === true;
    if (wantForceLockClear || options.autoClearStaleLock !== false) {
      const lockRes = clearStaleWorktreeGitIndexLock(worktreePath, {
        ...options,
        now,
        forceClearUnheld: wantForceLockClear,
      });
      if (wantForceLockClear && lockRes.existed && !lockRes.cleared) {
        return persistResumeActiveGuard({
          active: true,
          reason: 'git_index_locked',
          staleLock: false,
          lockAgeMs: lockRes.lockAgeMs || 0,
          heldByProcess: Boolean(lockRes.heldByProcess),
          activeTaskIds: [],
          message:
            lockRes.reason ||
            formatActiveBuilderGuardMessage('git_index_locked', build, {
              heldByProcess: Boolean(lockRes.heldByProcess),
            }),
        });
      }
    }
  }

  // 3. Re-check remaining recent/held `index.lock` when not forced.
  if (options.force !== true && proposal.status === 'building') {
    const activeCheck = await checkBuilderActiveForVerifyAsync(proposal, options);
    if (activeCheck.active) {
      return persistResumeActiveGuard({
        ...activeCheck,
        message: activeCheck.message || 'Builder conversation is still actively running.',
      });
    }
  }

  const branchRes = runGitSpawn(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const liveBranch =
    branchRes.status === 0 && branchRes.stdout && String(branchRes.stdout).trim() !== 'HEAD'
      ? String(branchRes.stdout).trim()
      : build.branch || '';
  const worktreeInfo = {
    repoRoot: build.repoRoot || proposal.repoPath,
    worktreePath,
    branch: build.branch || liveBranch,
    baseBranch: build.baseBranch || '',
    baseCommit: build.baseCommit || '',
  };

  const statusRes = runGitSpawn(worktreePath, ['status', '--short']);
  const statusLines =
    statusRes.status === 0
      ? String(statusRes.stdout || '')
          .split(/\r?\n/)
          .filter((line) => line.trim() && !line.trim().endsWith(BRIEF_FILENAME))
          .slice(0, 30)
      : [];
  const logRange =
    worktreeInfo.baseCommit && GIT_SHA_RE.test(worktreeInfo.baseCommit)
      ? `${worktreeInfo.baseCommit}..HEAD`
      : '';
  const logArgs = logRange
    ? ['log', logRange, '--oneline', '-n', '15']
    : ['log', '--oneline', '-n', '5'];
  const logRes = runGitSpawn(worktreePath, logArgs);
  const commitsLog = logRes.status === 0 ? String(logRes.stdout || '').trim() : '';
  const localHeadRes = runGitSpawn(worktreePath, ['rev-parse', 'HEAD']);
  const localHeadSha = localHeadRes.status === 0 ? String(localHeadRes.stdout || '').trim() : '';

  const proposalForPrompt = cleanInstructions
    ? { ...proposal, userInstructions: cleanInstructions }
    : proposal;
  const executorCfg = normalizeExecutorConfig(config.executor);
  const rawExplicitTarget = options.executorTarget ?? options.executorPreference ?? '';
  const explicitTarget =
    typeof rawExplicitTarget === 'string' && rawExplicitTarget.trim()
      ? normalizeExecutorPreference(rawExplicitTarget)
      : '';
  const proposalPref = normalizeExecutorPreference(proposal.executorPreference);

  let wantFleet = false;
  let effectiveFleetMode = executorCfg.mode;
  let allowLocalFallback = executorCfg.fallbackToLocal;
  let preRoutingReason = '';

  if (explicitTarget === 'local') {
    wantFleet = false;
    preRoutingReason = 'Explicitly targeted local worktree.';
  } else if (explicitTarget === 'fleet') {
    wantFleet = true;
    effectiveFleetMode = 'fleet';
    allowLocalFallback = options.allowLocalFallback === true;
  } else if (proposalPref === 'local') {
    wantFleet = false;
  } else if (proposalPref === 'fleet' || executorCfg.mode === 'fleet') {
    wantFleet = true;
    effectiveFleetMode = 'fleet';
  } else if (executorCfg.mode === 'hybrid') {
    const cls = classifyProposalForFleet(proposalForPrompt, worktreeInfo.repoRoot, executorCfg);
    if (cls.eligible) {
      wantFleet = true;
      effectiveFleetMode = 'hybrid';
    } else {
      wantFleet = false;
      preRoutingReason = cls.reason;
    }
  }

  const resumePrompt = buildResumeSpeculativePrompt(proposal, worktreeInfo, config, {
    statusShort: statusLines.join('\n'),
    commitsLog,
    instructions: cleanInstructions,
    isRemoteFleet: wantFleet,
  });
  const approxPromptTokens = estimateTokensFromText(resumePrompt);
  const briefPath = writeWorktreeBrief(proposalForPrompt, worktreeInfo, config, resumePrompt);
  const handoffCommand =
    build.handoffCommand || `cd ${shellQuote(worktreeInfo.worktreePath)} && cat ${BRIEF_FILENAME}`;

  let dispatch;
  let resumeExecutorMeta = {
    executor: 'local',
    fleetMode: '',
    fleetRoutingReason: preRoutingReason,
  };
  let supersededFleetBuild = null;

  if (wantFleet) {
    const effectiveConfigForFleet = {
      ...config,
      executor: {
        ...executorCfg,
        mode: effectiveFleetMode,
        fallbackToLocal: allowLocalFallback,
      },
    };
    const canWarmContinue = Boolean(
      build.fleetJobId &&
        build.fleetRemoteRetained !== false &&
        !build.fleetRemoteCleanedAt &&
        statusLines.length === 0 &&
        build.fleetHeadSha &&
        localHeadSha &&
        localHeadSha === build.fleetHeadSha,
    );

    let fleetDispatched = false;
    let continueFallbackReason = '';
    if (canWarmContinue) {
      const contRes = await continueFleetBuild(
        build,
        resumePrompt,
        effectiveConfigForFleet.executor,
        options,
      );
      if (contRes.ok) {
        fleetDispatched = true;
        dispatch = {
          dispatched: true,
          status: 'dispatched',
          conversationId: contRes.conversationId || build.conversationId || '',
          error: '',
        };
        resumeExecutorMeta = {
          executor: 'fleet',
          fleetMode: 'continued',
          fleetJobId: contRes.fleetJobId,
          fleetWorker: contRes.fleetWorker,
          fleetBranch: contRes.fleetBranch,
          fleetTurnCount: contRes.turnCount,
          fleetRemoteRetained: true,
          fleetRemoteCleanedAt: '',
          conversationLocal: false,
          fleetRoutingReason: `Continued remote fleet job ${contRes.fleetJobId} on "${contRes.fleetWorker || 'worker'}" (turn ${contRes.turnCount}).`,
        };
      } else if (contRes.alreadyRunning) {
        return {
          ok: false,
          code: 'BUILDER_ACTIVE',
          reason: 'fleet_build_running',
          error: contRes.error || `Remote fleet job ${build.fleetJobId} is already running.`,
        };
      } else {
        continueFallbackReason = contRes.error || 'remote job unavailable';
      }
    }

    if (!fleetDispatched) {
      const fleetRes = await dispatchFleetBuild(
        proposalForPrompt,
        resumePrompt,
        worktreeInfo,
        effectiveConfigForFleet,
        {
          ...options,
          includeDirty: statusLines.length > 0,
        },
      );
      if (fleetRes.dispatched) {
        fleetDispatched = true;
        if (
          build.fleetJobId &&
          build.fleetJobId !== fleetRes.fleetJobId &&
          build.fleetRemoteRetained !== false &&
          !build.fleetRemoteCleanedAt
        ) {
          supersededFleetBuild = build;
        }
        dispatch = {
          dispatched: true,
          status: 'dispatched',
          conversationId: fleetRes.conversationId || '',
          error: '',
        };
        const reasonPrefix = continueFallbackReason
          ? `Remote job ${build.fleetJobId} could not be continued (${continueFallbackReason}); re-dispatched from local worktree. `
          : '';
        resumeExecutorMeta = {
          executor: 'fleet',
          fleetMode: 'dispatched',
          ...(executorCfg.model
            ? {
                authorModel: executorCfg.model,
                authorFamily: inferBuildAuthorFamily(
                  proposal,
                  { authorModel: executorCfg.model },
                  config,
                ),
              }
            : {}),
          fleetJobId: fleetRes.fleetJobId,
          fleetWorker: fleetRes.fleetWorker,
          fleetSyncMode: fleetRes.fleetSyncMode,
          fleetBranch: fleetRes.fleetBranch,
          fleetTurnCount: fleetRes.turnCount || 1,
          fleetRemoteRetained: fleetRes.fleetRemoteRetained !== false,
          fleetRemoteCleanedAt: '',
          conversationLocal: false,
          fleetRoutingReason: `${reasonPrefix}${fleetRes.fleetRoutingReason || ''}`.trim(),
        };
      } else if (fleetRes.fallbackToLocal && allowLocalFallback) {
        const localPrompt = buildResumeSpeculativePrompt(proposal, worktreeInfo, config, {
          statusShort: statusLines.join('\n'),
          commitsLog,
          instructions: cleanInstructions,
          isRemoteFleet: false,
        });
        writeWorktreeBrief(proposalForPrompt, worktreeInfo, config, localPrompt);
        dispatch = await dispatchAntigravityConversation(
          proposal,
          localPrompt,
          worktreeInfo,
          config,
          options,
        );
        resumeExecutorMeta = {
          executor: 'local',
          fleetMode: '',
          conversationLocal: Boolean(dispatch.dispatched && dispatch.conversationId),
          fleetRoutingReason: fleetRes.routingReason || fleetRes.error || 'Fell back to local worktree.',
        };
      } else {
        dispatch = {
          dispatched: false,
          status: 'worktree_ready',
          conversationId: '',
          error:
            fleetRes.error ||
            fleetRes.routingReason ||
            'No healthy trusted agy-fleet worker available for follow-up.',
        };
        resumeExecutorMeta = {
          executor: 'fleet',
          fleetMode: '',
          fleetRoutingReason: fleetRes.routingReason || fleetRes.error || '',
        };
      }
    }
  } else {
    dispatch = await dispatchAntigravityConversation(
      proposal,
      resumePrompt,
      worktreeInfo,
      config,
      options,
    );
    resumeExecutorMeta = {
      executor: 'local',
      fleetMode: '',
      conversationLocal: Boolean(dispatch.dispatched && dispatch.conversationId),
      ...(preRoutingReason ? { fleetRoutingReason: preRoutingReason } : {}),
    };
  }

  const supersededCleanupEntry =
    supersededFleetBuild && supersededFleetBuild.fleetJobId
      ? {
          jobId: supersededFleetBuild.fleetJobId,
          worker: supersededFleetBuild.fleetWorker || '',
          queuedAt: nowIso,
        }
      : null;

  return withStateMutationLock(statePath, () => {
    const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
    if (curIdx === -1) {
      return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
    }
    const curProp = fresh.state.proposals[curIdx];
    if (TERMINAL_STATUSES.has(curProp.status)) {
      return {
        ok: false,
        code: 'ALREADY_RESOLVED',
        error: `Proposal "${proposalId}" is already ${curProp.status}.`,
      };
    }
    const curBuild = curProp.build || {};
    const prevConvIds = Array.isArray(curBuild.previousConversationIds)
      ? [...curBuild.previousConversationIds]
      : [];
    if (
      dispatch.dispatched &&
      dispatch.conversationId &&
      curBuild.conversationId &&
      curBuild.conversationId !== dispatch.conversationId &&
      !prevConvIds.includes(curBuild.conversationId)
    ) {
      prevConvIds.push(curBuild.conversationId);
    }

    const dispatchFailed = !dispatch.dispatched && Boolean(String(dispatch.error || '').trim());
    if (dispatchFailed) {
      const updatedProposal = {
        ...curProp,
        updatedAt: nowIso,
        build: {
          ...curBuild,
          briefPath,
          handoffCommand,
          dispatchError: dispatch.error,
        },
      };
      const nextProposals = [...fresh.state.proposals];
      nextProposals[curIdx] = updatedProposal;
      const saved = writeState({ ...fresh.state, proposals: nextProposals }, statePath);
      const refreshedConfig = loadConfig({ userConfigPath, defaultsPath });
      return {
        ok: false,
        code: 'DISPATCH_FAILED',
        resumed: false,
        dispatched: false,
        dispatchStatus: dispatch.status,
        dispatchError: dispatch.error,
        error: dispatch.error,
        conversationId: updatedProposal.build.conversationId || '',
        worktreePath: worktreeInfo.worktreePath,
        branch: worktreeInfo.branch,
        handoffCommand,
        proposal: updatedProposal,
        state: saved,
        view: buildViewPayload(saved, refreshedConfig, options.env, { ...authOpts(options), now }),
      };
    }

    const prevFleetJobIds = Array.isArray(curBuild.previousFleetJobIds)
      ? [...curBuild.previousFleetJobIds]
      : [];
    if (
      resumeExecutorMeta.executor === 'fleet' &&
      resumeExecutorMeta.fleetJobId &&
      curBuild.fleetJobId &&
      curBuild.fleetJobId !== resumeExecutorMeta.fleetJobId &&
      !prevFleetJobIds.includes(curBuild.fleetJobId)
    ) {
      prevFleetJobIds.push(curBuild.fleetJobId);
    }

    const prevPendingCleanups = Array.isArray(curBuild.pendingRemoteCleanups)
      ? [...curBuild.pendingRemoteCleanups]
      : [];
    if (
      supersededCleanupEntry &&
      !prevPendingCleanups.some((c) => c && c.jobId === supersededCleanupEntry.jobId)
    ) {
      prevPendingCleanups.push(supersededCleanupEntry);
    }

    const isFleetResume = resumeExecutorMeta.executor === 'fleet' && dispatch.dispatched;
    const nextBuild = {
      ...curBuild,
      briefPath,
      handoffCommand,
      executor: resumeExecutorMeta.executor,
      ...(prevPendingCleanups.length > 0
        ? { pendingRemoteCleanups: prevPendingCleanups.slice(-10) }
        : {}),
      ...(resumeExecutorMeta.authorModel ? { authorModel: resumeExecutorMeta.authorModel } : {}),
      ...(resumeExecutorMeta.authorFamily ? { authorFamily: resumeExecutorMeta.authorFamily } : {}),
      ...(resumeExecutorMeta.fleetRoutingReason
        ? { fleetRoutingReason: resumeExecutorMeta.fleetRoutingReason }
        : {}),
      ...(isFleetResume
        ? {
            fleetJobId: resumeExecutorMeta.fleetJobId,
            fleetWorker: resumeExecutorMeta.fleetWorker,
            ...(resumeExecutorMeta.fleetSyncMode ? { fleetSyncMode: resumeExecutorMeta.fleetSyncMode } : {}),
            fleetBranch: resumeExecutorMeta.fleetBranch,
            fleetTurnCount: resumeExecutorMeta.fleetTurnCount || 1,
            fleetRemoteRetained: resumeExecutorMeta.fleetRemoteRetained !== false,
            fleetRemoteCleanedAt: '',
            fleetCollectedAt: '',
            fleetCollectAttempts: 0,
            ...(resumeExecutorMeta.fleetMode === 'dispatched' ? { fleetRecentSteps: [] } : {}),
            conversationLocal: false,
          }
        : {
            ...(resumeExecutorMeta.conversationLocal !== undefined
              ? { conversationLocal: resumeExecutorMeta.conversationLocal }
              : {}),
          }),
      ...(prevFleetJobIds.length > 0 ? { previousFleetJobIds: prevFleetJobIds.slice(-10) } : {}),
      dispatchStatus: dispatch.status,
      dispatchError: dispatch.error,
      conversationId:
        dispatch.dispatched && dispatch.conversationId
          ? dispatch.conversationId
          : isFleetResume
            ? resumeExecutorMeta.fleetMode === 'continued'
              ? curBuild.conversationId || ''
              : ''
            : curBuild.executor === 'fleet' && curBuild.conversationLocal !== true
              ? ''
              : curBuild.conversationId || '',
      ...(prevConvIds.length > 0 ? { previousConversationIds: prevConvIds.slice(-10) } : {}),
      recoveryState: '',
      interruptedAt: null,
      reconcileSawRestart: false,
      holdKind: '',
      autoVerifyStatus: '',
      autoVerifyDeferredReason: '',
      verifyReason: '',
      resumedAt: nowIso,
      resumeCount: Math.max(0, Number(curBuild.resumeCount || 0)) + 1,
      builderRunState: dispatch.dispatched
        ? isFleetResume
          ? 'FLEET_RUNNING'
          : 'RUN_STATE_RUNNING'
        : curBuild.builderRunState || '',
    };
    if (isReadyBranchRevision || cleanInstructions) {
      if (curBuild.crossReview?.reviewId) {
        nextBuild.lastCrossReviewId = curBuild.crossReview.reviewId;
      }
      delete nextBuild.mergeReadiness;
      delete nextBuild.mergeRot;
      delete nextBuild.verifiedAt;
      delete nextBuild.headCommit;
      delete nextBuild.verification;
      if (isReadyBranchRevision || !options._isCrossReviewRework) {
        delete nextBuild.crossReview;
      }
      if (cleanInstructions) {
        nextBuild.lastRevisionInstructions = cleanInstructions;
        nextBuild.lastRevisedAt = nowIso;
        nextBuild.revisionCount = Math.max(0, Number(curBuild.revisionCount || 0)) + 1;
        nextBuild.tokensUsed = Number(curBuild.tokensUsed || 0) + approxPromptTokens;
      }
    }

    const updatedProposal = {
      ...curProp,
      status: 'building',
      updatedAt: nowIso,
      ...(cleanInstructions
        ? {
            userInstructions: cleanInstructions,
            userInstructionsUpdatedAt: nowIso,
          }
        : {}),
      build: nextBuild,
    };
    const nextProposals = [...fresh.state.proposals];
    nextProposals[curIdx] = updatedProposal;
    const nextState = {
      ...fresh.state,
      proposals: nextProposals,
      ...(cleanInstructions
        ? {
            dailyUsage: {
              ...fresh.state.dailyUsage,
              buildTokensUsed: Number(fresh.state.dailyUsage?.buildTokensUsed || 0) + approxPromptTokens,
              tokensUsed: Number(fresh.state.dailyUsage?.tokensUsed || 0) + approxPromptTokens,
            },
            stats: {
              ...fresh.state.stats,
              lifetimeAgyTokensUsed:
                Number(fresh.state.stats?.lifetimeAgyTokensUsed || 0) + approxPromptTokens,
              lifetimeTokensUsed:
                Number(fresh.state.stats?.lifetimeTokensUsed || 0) + approxPromptTokens,
            },
          }
        : {}),
    };
    const saved = writeState(nextState, statePath);
    const fleetCleanupPromise = supersededCleanupEntry
      ? schedulePendingRemoteCleanupAndPersist(proposalId, supersededCleanupEntry, config, options)
      : null;
    const refreshedConfig = loadConfig({ userConfigPath, defaultsPath });
    return {
      ok: true,
      resumed: true,
      revised: Boolean(cleanInstructions),
      reopenedFromReady: isReadyBranchRevision,
      ...(fleetCleanupPromise ? { fleetCleanupPromise } : {}),
      dispatched: Boolean(dispatch.dispatched),
      dispatchStatus: dispatch.status,
      dispatchError: dispatch.error,
      executor: updatedProposal.build.executor || 'local',
      ...(resumeExecutorMeta.fleetMode ? { fleetMode: resumeExecutorMeta.fleetMode } : {}),
      ...(updatedProposal.build.fleetJobId ? { fleetJobId: updatedProposal.build.fleetJobId } : {}),
      ...(updatedProposal.build.fleetWorker ? { fleetWorker: updatedProposal.build.fleetWorker } : {}),
      ...(updatedProposal.build.fleetTurnCount ? { fleetTurnCount: updatedProposal.build.fleetTurnCount } : {}),
      ...(updatedProposal.build.fleetRoutingReason
        ? { fleetRoutingReason: updatedProposal.build.fleetRoutingReason }
        : {}),
      conversationId: updatedProposal.build.conversationId || '',
      worktreePath: worktreeInfo.worktreePath,
      branch: worktreeInfo.branch,
      handoffCommand,
      handoffPrompt: resumePrompt,
      proposal: updatedProposal,
      state: saved,
      view: buildViewPayload(saved, refreshedConfig, options.env, { ...authOpts(options), now }),
    };
  });
  } finally {
    ACTIVE_RESUME_PROPOSALS.delete(resumeLockKey);
  }
}

/**
 * Tier 1b: Runs a fast 1-shot headless `agy --print` refinement on a `proposed`
 * or `queued` proposal to rewrite its title, impact summary, technical notes,
 * files, and size tier according to explicit user modification instructions.
 */
export async function refineSpeculativeProposal(proposalId, instructions, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const cleanInstructions = sanitizeUserInstructions(instructions);
  if (!cleanInstructions) {
    return {
      ok: false,
      code: 'EMPTY_INSTRUCTIONS',
      error: 'Modification instructions are required to refine a proposal.',
    };
  }

  const { state, config } = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  const proposal = state.proposals[idx];
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  if (proposal.status !== 'proposed' && proposal.status !== 'queued') {
    return {
      ok: false,
      code: 'NOT_ELIGIBLE',
      error: `Proposal "${proposalId}" is currently ${proposal.status}. Use "Request changes" to modify an active or ready branch.`,
    };
  }

  const budget = getBudgetSnapshot(state, config, { now });
  if (!options.force && budget.tokenLimitReached) {
    return {
      ok: false,
      code: 'BUDGET_EXHAUSTED',
      tokenLimitReached: true,
      error: `Daily token limit reached (${budget.tokensUsed}/${budget.tokensCap}).`,
    };
  }

  const refineFn =
    typeof options.refineImpl === 'function' ? options.refineImpl : refineProposalWithIdeator;
  const refineRes = await refineFn(proposal, cleanInstructions, {
    ideatorConfig: config.ideator || {},
    env: options.env || process.env,
    agyExecImpl: options.agyExecImpl,
    timeoutMs: options.timeoutMs,
    thinkingLevel: options.thinkingLevel || 'low',
  });
  if (!refineRes || !refineRes.ok || !refineRes.refined) {
    const status = refineRes?.status || 'cli_error';
    const userError =
      status === 'disabled'
        ? 'Proposal refinement is unavailable while the headless ideator is disabled.'
        : status === 'timeout'
          ? 'Proposal refinement timed out. Try again or build directly with your instructions.'
          : 'Could not refine proposal right now. Try again or build directly with your instructions.';
    return {
      ok: false,
      code: status === 'disabled' ? 'IDEATOR_DISABLED' : 'REFINE_FAILED',
      status,
      error: userError,
    };
  }

  const usage = refineRes.usage || { inputTokens: 0, outputTokens: 0 };
  const addedTokens = Math.max(
    0,
    Math.round(Number(usage.inputTokens || 0) + Number(usage.outputTokens || 0)),
  );

  return withStateMutationLock(statePath, () => {
    const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
    if (curIdx === -1) {
      return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
    }
    const curProp = fresh.state.proposals[curIdx];
    if (curProp.status !== 'proposed' && curProp.status !== 'queued') {
      return {
        ok: false,
        code: 'NOT_ELIGIBLE',
        error: `Proposal "${proposalId}" changed to "${curProp.status}" while refining.`,
      };
    }

    const r = refineRes.refined;
    const prevSize = normalizeIdeaSize(curProp.ideaSize) || inferIdeaSize(curProp);
    const mergedRefinedSpec = mergeTaskSpecs(curProp.taskSpec, r.taskSpec);
    const updatedProposal = {
      ...curProp,
      title: r.title || curProp.title,
      impactSummary: r.impactSummary || curProp.impactSummary,
      rationale: r.impactSummary || curProp.rationale,
      technicalNotes: r.technicalNotes || curProp.technicalNotes,
      challengeNote: r.challengeNote !== undefined ? r.challengeNote : curProp.challengeNote,
      ideaSize: r.ideaSize || prevSize,
      files: Array.isArray(r.files) && r.files.length > 0 ? r.files : curProp.files,
      ...(mergedRefinedSpec ? { taskSpec: mergedRefinedSpec } : {}),
      ...(r.testHint ? { testHint: r.testHint } : {}),
      userInstructions: cleanInstructions,
      userInstructionsUpdatedAt: nowIso,
      updatedAt: nowIso,
      refinement: {
        count: Math.max(0, Number(curProp.refinement?.count || 0)) + 1,
        lastRefinedAt: nowIso,
        lastInstructions: cleanInstructions,
        changeSummary: r.changeSummary || 'Updated proposal to incorporate your instructions.',
        previousTitle: curProp.title || '',
        previousSize: prevSize,
      },
    };
    if (curProp.specPath && curProp.repoPath && fs.existsSync(curProp.repoPath)) {
      try {
        saveTaskSpecToRepo(curProp.repoPath, updatedProposal, {
          specPath: curProp.specPath,
          status: updatedProposal.status,
          now,
        });
      } catch {
        // non-fatal spec refresh
      }
    }
    const nextProposals = [...fresh.state.proposals];
    nextProposals[curIdx] = updatedProposal;
    const nextState = {
      ...fresh.state,
      proposals: nextProposals,
      dailyUsage: {
        ...fresh.state.dailyUsage,
        ideationTokensUsed: Number(fresh.state.dailyUsage?.ideationTokensUsed || 0) + addedTokens,
        tokensUsed: Number(fresh.state.dailyUsage?.tokensUsed || 0) + addedTokens,
      },
      stats: {
        ...fresh.state.stats,
        lifetimeAgyTokensUsed:
          Number(fresh.state.stats?.lifetimeAgyTokensUsed || 0) + addedTokens,
        lifetimeTokensUsed: Number(fresh.state.stats?.lifetimeTokensUsed || 0) + addedTokens,
      },
    };
    const saved = writeState(nextState, statePath);
    const refreshedConfig = loadConfig({ userConfigPath, defaultsPath });
    return {
      ok: true,
      proposal: updatedProposal,
      refinement: updatedProposal.refinement,
      usage,
      state: saved,
      view: buildViewPayload(saved, refreshedConfig, options.env, { ...authOpts(options), now }),
    };
  });
}

/**
 * Builds a plan/discuss-only prompt seeded with a proposal's full context for
 * Tier 2 ("Discuss in chat") handoff into a native Antigravity conversation.
 */
export function buildDiscussionPrompt(proposal, config = {}, options = {}) {
  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const sizeMeta = getIdeaSizeMeta(ideaSize);
  const filesLine = proposal.files?.length ? `Referenced files: ${proposal.files.join(', ')}` : '';
  const laws =
    config.ambientContext?.projectLaws !== false && proposal.repoPath
      ? collectRepoProjectLaws(proposal.repoPath)
      : null;
  const symbolLines = Array.isArray(proposal.astSymbols) && proposal.astSymbols.length > 0
    ? `Key AST symbols:\n${proposal.astSymbols.map((s) => `- ${s.kind} ${s.name} (${s.filePath}#L${s.startLine}-L${s.endLine})`).join('\n')}`
    : '';
  const existingInstructions = sanitizeUserInstructions(proposal.userInstructions || '');
  const openingNote = sanitizeUserInstructions(options.instructions || '');
  return [
    `Discuss speculative proposal: ${proposal.title}`,
    proposal.repoPath
      ? `Repository: ${proposal.repoName || path.basename(proposal.repoPath)} (${proposal.repoPath})`
      : proposal.repoName
        ? `Repository: ${proposal.repoName}`
        : '',
    proposal.branchContext ? `Branch context: ${proposal.branchContext}` : '',
    'Mode: Discussion & planning ONLY. Do NOT create a git worktree, switch branches, or edit files yet unless I explicitly ask you to start implementing.',
    sizeMeta ? `Estimated size: ${sizeMeta.id} (${sizeMeta.label} — ${sizeMeta.scope})` : '',
    proposal.impactSummary || proposal.rationale
      ? `Impact summary: ${proposal.impactSummary || proposal.rationale}`
      : '',
    proposal.challengeNote ? `Adversarial challenge: ${proposal.challengeNote}` : '',
    proposal.technicalNotes || proposal.implementationSketch
      ? `Technical notes:\n${proposal.technicalNotes || proposal.implementationSketch}`
      : '',
    proposal.astBlastRadius?.summary ? `AST blast radius: ${proposal.astBlastRadius.summary}` : '',
    symbolLines,
    filesLine,
    laws?.digest ? `Project laws & guardrails (${(laws.files || []).join(', ')}):\n${laws.digest.slice(0, 1000)}` : '',
    existingInstructions && existingInstructions !== openingNote
      ? `Saved modification notes:\n${existingInstructions}`
      : '',
    openingNote ? `My question / proposed modification:\n${openingNote}` : '',
    'Start by briefly reacting to this proposal (and my note if provided), call out key tradeoffs or scope alternatives, and ask what direction I want before writing any code.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * Tier 2: Opens (or reuses) a native Antigravity conversation pre-seeded with
 * the proposal's context for interactive design discussion without launching
 * a worktree build.
 */
export async function startProposalDiscussion(proposalId, options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const cleanInstructions = sanitizeUserInstructions(options.instructions || '');

  const { state, config } = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  const proposal = state.proposals[idx];
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }

  const existingConvId = String(proposal.discussion?.conversationId || '').trim();
  if (existingConvId && options.newSession !== true && !cleanInstructions) {
    return {
      ok: true,
      alreadyExists: true,
      conversationId: existingConvId,
      chatUrl: `conversation://${existingConvId}`,
      proposal,
      state,
      view: buildViewPayload(state, config, options.env, { ...authOpts(options), now }),
    };
  }

  const prompt = buildDiscussionPrompt(proposal, config, { instructions: cleanInstructions });
  const approxPromptTokens = estimateTokensFromText(prompt);
  const dispatch = await dispatchAntigravityConversation(
    proposal,
    prompt,
    { repoRoot: proposal.repoPath || '', worktreePath: '', branch: '', baseBranch: '' },
    config,
    {
      ...options,
      titlePrefix: 'Discuss',
      tags: ['speculative-dev', 'speculative-discussion'],
      model: String(config.budget?.discussionModel || '').trim(),
      errorLabel: 'chat',
    },
  );

  if (!dispatch.dispatched || !dispatch.conversationId) {
    const unavailable = !dispatch.error;
    return {
      ok: false,
      code: unavailable ? 'DISPATCH_UNAVAILABLE' : 'DISPATCH_FAILED',
      error:
        dispatch.error ||
        'Antigravity chat dispatch is unavailable in this environment. Copy the discussion prompt to start a chat manually.',
      handoffPrompt: prompt,
      proposal,
      view: buildViewPayload(state, config, options.env, { ...authOpts(options), now }),
    };
  }

  return withStateMutationLock(statePath, () => {
    const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
    if (curIdx === -1) {
      return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
    }
    const curProp = fresh.state.proposals[curIdx];
    const prevIds = Array.isArray(curProp.discussion?.previousConversationIds)
      ? [...curProp.discussion.previousConversationIds]
      : [];
    const curDiscId = String(curProp.discussion?.conversationId || '').trim();
    if (curDiscId && curDiscId !== dispatch.conversationId && !prevIds.includes(curDiscId)) {
      prevIds.push(curDiscId);
    }
    const updatedProposal = {
      ...curProp,
      updatedAt: nowIso,
      ...(cleanInstructions
        ? {
            userInstructions: cleanInstructions,
            userInstructionsUpdatedAt: nowIso,
          }
        : {}),
      discussion: {
        conversationId: dispatch.conversationId,
        launchedAt: nowIso,
        ...(cleanInstructions ? { instructions: cleanInstructions } : {}),
        promptTokensEstimate: approxPromptTokens,
        ...(prevIds.length > 0 ? { previousConversationIds: prevIds.slice(-10) } : {}),
      },
    };
    const nextProposals = [...fresh.state.proposals];
    nextProposals[curIdx] = updatedProposal;
    const nextState = {
      ...fresh.state,
      proposals: nextProposals,
      dailyUsage: {
        ...fresh.state.dailyUsage,
        tokensUsed: Number(fresh.state.dailyUsage?.tokensUsed || 0) + approxPromptTokens,
      },
      stats: {
        ...fresh.state.stats,
        lifetimeAgyTokensUsed:
          Number(fresh.state.stats?.lifetimeAgyTokensUsed || 0) + approxPromptTokens,
        lifetimeTokensUsed:
          Number(fresh.state.stats?.lifetimeTokensUsed || 0) + approxPromptTokens,
      },
    };
    const saved = writeState(nextState, statePath);
    const refreshedConfig = loadConfig({ userConfigPath, defaultsPath });
    return {
      ok: true,
      alreadyExists: false,
      conversationId: dispatch.conversationId,
      chatUrl: `conversation://${dispatch.conversationId}`,
      handoffPrompt: prompt,
      proposal: updatedProposal,
      state: saved,
      view: buildViewPayload(saved, refreshedConfig, options.env, { ...authOpts(options), now }),
    };
  });
}

function hasUncommittedChangesWithNoCommits(worktreePath, baseCommit = '') {
  if (!worktreePath || !fs.existsSync(worktreePath)) return false;
  const snap = snapshotWorktreeDirtyState(worktreePath);
  if (!snap.ok || snap.allEntries.length === 0) return false;
  if (!baseCommit) return true;
  const rev = runGitSpawn(worktreePath, ['rev-list', '--count', `${baseCommit}..HEAD`]);
  if (rev.status !== 0) return false;
  return (Number(String(rev.stdout || '').trim()) || 0) === 0;
}

/**
 * Checks dispatched Antigravity builder conversations for completion (`RUN_STATE_IDLE`),
 * runs Silent Flush verification automatically when finished, and drains the build queue
 * as slots or daily caps open up.
 */
export async function pollActiveBuildsAndDrain(options = {}) {
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const now = options.now instanceof Date ? options.now : new Date();
  let { state, config } = loadSyncedStateAndConfig({
    statePath,
    userConfigPath,
    defaultsPath,
    now,
  });
  const nowMs = now.getTime();
  const minAgeMs = Math.max(0, Number(options.minAgeMs ?? 15_000));
  const idleSettleMs =
    options.idleSettleMs !== undefined
      ? Math.max(0, Number(options.idleSettleMs))
      : minAgeMs === 0
        ? 0
        : 45_000;
  const uncommittedSettleMs =
    options.uncommittedSettleMs !== undefined
      ? Math.max(0, Number(options.uncommittedSettleMs))
      : minAgeMs === 0
        ? 0
        : 120_000;
  const activeVerifications = options.activeVerifications instanceof Set ? options.activeVerifications : null;
  const notifyVerificationChange =
    typeof options.onVerificationChange === 'function'
      ? () => {
          try {
            options.onVerificationChange();
          } catch {
            // best-effort observer notification
          }
        }
      : null;

  let checkedCount = 0;
  let changed = false;
  const verified = [];

  // 1. Live monotonic sync of builder transcript tokens for ALL local in-flight builds
  //    (BEFORE checking RUN_STATE_IDLE or draining queue).
  const buildingWithConv = state.proposals.filter(
    (p) => p.status === 'building' && p.build?.executor !== 'fleet' && p.build?.conversationId,
  );
  if (buildingWithConv.length > 0) {
    await withStateMutationLock(statePath, () => {
      const latest = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
      let curState = latest.state;
      let anySynced = false;
      for (const prop of buildingWithConv) {
        const syncRes = syncBuildTranscriptTokens(curState, prop.id, { ...options, now });
        if (syncRes.changed) {
          curState = syncRes.state;
          anySynced = true;
        }
      }
      if (anySynced) {
        writeState(curState, statePath);
        state = curState;
        changed = true;
      }
    });
  }

  // 1b. Poll remote agy-fleet builds, sync remote token usage monotonically, collect finished
  //     commits back into the local speculative worktree (with bounded retries + backoff), and run Silent Flush verification.
  const maxFleetCollectRetries = Math.max(1, Math.round(Number(options.maxFleetCollectRetries ?? 3)));
  const fleetCollectRetryDelayMs =
    options.fleetCollectRetryDelayMs !== undefined
      ? Math.max(0, Number(options.fleetCollectRetryDelayMs))
      : minAgeMs === 0
        ? 0
        : 30_000;
  const fleetBuilding = state.proposals.filter(
    (p) =>
      p.status === 'building' &&
      p.build?.executor === 'fleet' &&
      p.build?.fleetJobId &&
      p.build?.worktreePath &&
      !p.build?.fleetCollectedAt,
  );
  for (const prop of fleetBuilding) {
    if (activeVerifications?.has(prop.id)) continue;
    if (
      fleetCollectRetryDelayMs > 0 &&
      Number(prop.build.fleetCollectAttempts || 0) > 0 &&
      prop.build.fleetCollectLastAttemptAt
    ) {
      const lastAttemptMs = Date.parse(prop.build.fleetCollectLastAttemptAt);
      if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < fleetCollectRetryDelayMs) {
        continue;
      }
    }
    const fleetStatus = await pollFleetBuildStatus(prop.build, config.executor, options);
    if (!fleetStatus.ok) continue;
    checkedCount += 1;

    // Monotonically sync remote AGY uncached tokens (input + output) and live step telemetry into build & daily budget.
    const remoteUncached = Math.max(
      0,
      Math.round(Number(fleetStatus.usage?.inputTokens || 0) + Number(fleetStatus.usage?.outputTokens || 0)),
    );
    const liveSteps = Array.isArray(fleetStatus.recentSteps) ? fleetStatus.recentSteps.slice(-12) : [];
    const liveTurnCount = Math.max(0, Number(fleetStatus.turnCount || 0));
    const liveDiffStat = String(fleetStatus.diffStat || '').slice(0, 1500);
    if (
      remoteUncached > 0 ||
      fleetStatus.conversationId ||
      liveSteps.length > 0 ||
      liveTurnCount > 0 ||
      liveDiffStat ||
      fleetStatus.status
    ) {
      await withStateMutationLock(statePath, () => {
        const latest = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const idx = latest.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
        if (idx === -1) return;
        const curProp = latest.state.proposals[idx];
        const curBuild = curProp.build || {};
        const prevAccounted = Math.max(0, Math.round(Number(curBuild.tokensUsed || 0)));
        const prevSession = Math.max(
          0,
          Math.round(Number(curBuild.sessionTokensUsed ?? curBuild.tokensUsed ?? 0)),
        );
        const promptBase = Math.max(0, Math.round(Number(curBuild.promptTokensEstimate || 0)));
        const nextSession = Math.max(prevSession, promptBase, remoteUncached);
        const delta = Math.max(0, nextSession - prevSession);
        const nextConv = fleetStatus.conversationId || curBuild.conversationId || '';
        const runStateLabel = `FLEET_${String(fleetStatus.status || 'running').toUpperCase()}`;
        const prevStepsJson = JSON.stringify(curBuild.fleetRecentSteps || []);
        const nextSteps = liveSteps.length > 0 ? liveSteps : curBuild.fleetRecentSteps || [];
        const stepsChanged = JSON.stringify(nextSteps) !== prevStepsJson;
        const nextTurnCount = Math.max(Number(curBuild.fleetTurnCount || 0), liveTurnCount);
        const nextDiffStat = liveDiffStat || curBuild.fleetDiffStat || '';
        if (
          delta > 0 ||
          nextConv !== curBuild.conversationId ||
          runStateLabel !== curBuild.builderRunState ||
          stepsChanged ||
          nextTurnCount !== Number(curBuild.fleetTurnCount || 0) ||
          nextDiffStat !== String(curBuild.fleetDiffStat || '')
        ) {
          const nextProposals = [...latest.state.proposals];
          nextProposals[idx] = {
            ...curProp,
            build: {
              ...curBuild,
              conversationId: nextConv,
              builderRunState: runStateLabel,
              ...(nextTurnCount > 0 ? { fleetTurnCount: nextTurnCount } : {}),
              ...(nextSteps.length > 0 ? { fleetRecentSteps: nextSteps } : {}),
              ...(nextDiffStat ? { fleetDiffStat: nextDiffStat } : {}),
              fleetLastUpdatedAt: fleetStatus.updatedAt || now.toISOString(),
              sessionTokensUsed: nextSession,
              tokensUsed: prevAccounted + delta,
              transcriptInputTokens: Number(fleetStatus.usage?.inputTokens || 0),
              transcriptOutputTokens: Number(fleetStatus.usage?.outputTokens || 0),
              transcriptCacheReadTokens: Number(fleetStatus.usage?.cacheReadTokens || 0),
              tokensSyncedAt: now.toISOString(),
            },
          };
          const nextState = {
            ...latest.state,
            proposals: nextProposals,
            ...(delta > 0
              ? {
                  dailyUsage: {
                    ...latest.state.dailyUsage,
                    buildTokensUsed: Number(latest.state.dailyUsage.buildTokensUsed || 0) + delta,
                    tokensUsed: Number(latest.state.dailyUsage.tokensUsed || 0) + delta,
                  },
                  stats: {
                    ...latest.state.stats,
                    lifetimeAgyTokensUsed: Number(latest.state.stats?.lifetimeAgyTokensUsed || 0) + delta,
                    lifetimeTokensUsed: Number(latest.state.stats?.lifetimeTokensUsed || 0) + delta,
                  },
                }
              : {}),
          };
          writeState(nextState, statePath);
          state = nextState;
          changed = true;
        }
      });
    }

    if (fleetStatus.status === 'done') {
      activeVerifications?.add(prop.id);
      notifyVerificationChange?.();
      let verRes = null;
      let flushedReason = '';
      try {
        const colRes = await collectFleetBuildIntoWorktree(prop.build, config.executor, options);
        if (!colRes.ok) {
          const nextAttempts = Number(prop.build.fleetCollectAttempts || 0) + 1;
          const collectErr = colRes.error || 'Failed to collect remote fleet build.';
          if (nextAttempts < maxFleetCollectRetries) {
            await withStateMutationLock(statePath, () => {
              const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
              const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
              if (idx === -1) return;
              const nextProposals = [...fresh.state.proposals];
              nextProposals[idx] = {
                ...nextProposals[idx],
                build: {
                  ...(nextProposals[idx].build || {}),
                  fleetCollectAttempts: nextAttempts,
                  fleetCollectLastAttemptAt: now.toISOString(),
                  builderRunState: 'FLEET_COLLECT_RETRY',
                  verifyReason: `Collect attempt ${nextAttempts}/${maxFleetCollectRetries} failed: ${collectErr}`,
                },
              };
              writeState({ ...fresh.state, proposals: nextProposals }, statePath);
              changed = true;
            });
            continue;
          }
          // Retries exhausted: clean up remote + local worktree and flush red so the build slot is freed.
          await cleanupFleetBuild(prop.build, config.executor, options);
          flushedReason = `Failed to collect remote fleet build after ${nextAttempts} attempts: ${collectErr}`;
          await withStateMutationLock(statePath, () => {
            const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
            const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
            if (idx === -1) return;
            const { state: resolvedState } = resolveProposalOutcome(fresh.state, prop.id, 'flushed_red', {
              reason: flushedReason,
              now,
            });
            const updatedProposals = resolvedState.proposals.map((p) =>
              p.id === prop.id
                ? {
                    ...p,
                    build: {
                      ...(p.build || {}),
                      fleetCollectAttempts: nextAttempts,
                      fleetCollectLastAttemptAt: now.toISOString(),
                      builderRunState: 'FLEET_COLLECT_FAILED',
                      verifyReason: flushedReason,
                    },
                  }
                : p,
            );
            writeState({ ...resolvedState, proposals: updatedProposals }, statePath);
            changed = true;
          });
          if (isSpeculativeWorktreePath(prop.build.worktreePath)) {
            removeSpeculativeWorktree(
              prop.build.repoRoot || prop.repoPath,
              prop.build.worktreePath,
              prop.build.branch,
            );
          }
          verified.push({
            id: prop.id,
            outcome: 'flushed_red',
            diffLines: 0,
            reason: flushedReason,
          });
          continue;
        }
        await withStateMutationLock(statePath, () => {
          const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
          const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
          if (idx === -1) return;
          const nextProposals = [...fresh.state.proposals];
          nextProposals[idx] = {
            ...nextProposals[idx],
            build: {
              ...(nextProposals[idx].build || {}),
              fleetCollectedAt: now.toISOString(),
              fleetCollectAttempts: 0,
              ...(colRes.headSha ? { fleetHeadSha: colRes.headSha } : {}),
              fleetRemoteRetained: colRes.remoteRetained === true,
              ...(colRes.cleanedRemote ? { fleetRemoteCleanedAt: now.toISOString() } : {}),
              builderRunState: 'FLEET_DONE',
            },
          };
          writeState({ ...fresh.state, proposals: nextProposals }, statePath);
          changed = true;
        });
        verRes = await flushWorktreeForProposalAsync(prop.id, {
          ...options,
          statePath,
          userConfigPath,
          defaultsPath,
          guardActiveBuilder: false,
        });
        // Preserve collected local worktree when AST risk cap, size-tier diff cap, or sensitive
        // file guard triggers needs_attention (commits are already collected locally for review).
        const holdKind = verRes?.verification?.holdKind || verRes?.proposal?.build?.holdKind || '';
        const isPreservedReviewHold =
          verRes?.outcome === 'rework_dispatched' ||
          (verRes?.outcome === 'needs_attention' &&
            verRes.verification?.flushed === false &&
            (holdKind === 'ast_risk_cap' ||
              holdKind === 'ast_risk_blocked' ||
              holdKind === 'diff_cap' ||
              holdKind === 'sensitive' ||
              holdKind === 'uncovered_tests' ||
              holdKind === 'test_failed' ||
              holdKind === 'merge_conflict' ||
              holdKind === 'verification_failed' ||
              isCrossReviewHoldKind(holdKind) ||
              Boolean(verRes.verification?.structuralRisk)));
        if (isPreservedReviewHold) {
          changed = true;
          continue;
        }
        // An empty diff or unmergeable fleet result resolves as flushed_red to free the build slot
        // and clean up the retained remote worktree.
        if (verRes && (verRes.outcome === 'empty_diff' || verRes.outcome === 'needs_attention')) {
          flushedReason =
            verRes.verification?.reason ||
            `Remote fleet job ${prop.build.fleetJobId} finished with ${verRes.outcome.replace('_', ' ')}.`;
          let remoteCleanedOk = Boolean(colRes.cleanedRemote);
          if (colRes.remoteRetained) {
            const cleanRes = await cleanupFleetBuild(prop.build, config.executor, options);
            remoteCleanedOk = Boolean(cleanRes?.ok);
          }
          await withStateMutationLock(statePath, () => {
            const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
            const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
            if (idx === -1) return;
            const { state: resolvedState } = resolveProposalOutcome(fresh.state, prop.id, 'flushed_red', {
              reason: flushedReason,
              now,
            });
            const cleanedProposals = resolvedState.proposals.map((p) =>
              p.id === prop.id
                ? {
                    ...p,
                    build: {
                      ...(p.build || {}),
                      fleetRemoteRetained: !remoteCleanedOk,
                      ...(remoteCleanedOk ? { fleetRemoteCleanedAt: now.toISOString() } : { fleetRemoteCleanedAt: '' }),
                    },
                  }
                : p,
            );
            writeState({ ...resolvedState, proposals: cleanedProposals }, statePath);
            changed = true;
          });
          if (isSpeculativeWorktreePath(prop.build.worktreePath)) {
            removeSpeculativeWorktree(
              prop.build.repoRoot || prop.repoPath,
              prop.build.worktreePath,
              prop.build.branch,
            );
          }
          verified.push({
            id: prop.id,
            outcome: 'flushed_red',
            diffLines: verRes.verification?.diffLines ?? 0,
            reason: flushedReason,
          });
          continue;
        }
      } finally {
        activeVerifications?.delete(prop.id);
        notifyVerificationChange?.();
      }

      if (
        verRes &&
        (verRes.outcome === 'ready_branch' ||
          verRes.outcome === 'flushed_red' ||
          verRes.outcome === 'auto_merged')
      ) {
        changed = true;
        verified.push({
          id: prop.id,
          outcome: verRes.outcome,
          diffLines: verRes.verification?.diffLines ?? 0,
          reason: verRes.verification?.reason || '',
        });
      }
    } else if (fleetStatus.status === 'failed' || fleetStatus.status === 'cancelled') {
      activeVerifications?.add(prop.id);
      notifyVerificationChange?.();
      try {
        await cleanupFleetBuild(prop.build, config.executor, options);
        await withStateMutationLock(statePath, () => {
          const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
          const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
          if (idx === -1) return;
          const reason =
            fleetStatus.error || `Remote fleet job ${prop.build.fleetJobId} ended with status ${fleetStatus.status}.`;
          const { state: resolvedState } = resolveProposalOutcome(fresh.state, prop.id, 'flushed_red', {
            reason,
            now,
          });
          writeState(resolvedState, statePath);
          changed = true;
        });
        if (isSpeculativeWorktreePath(prop.build.worktreePath)) {
          removeSpeculativeWorktree(
            prop.build.repoRoot || prop.repoPath,
            prop.build.worktreePath,
            prop.build.branch,
          );
        }
        verified.push({
          id: prop.id,
          outcome: 'flushed_red',
          diffLines: 0,
          reason: fleetStatus.error || `Remote fleet job ${fleetStatus.status}.`,
        });
      } finally {
        activeVerifications?.delete(prop.id);
        notifyVerificationChange?.();
      }
    }
  }

  // 1b. Sweep retained remote fleet worktrees for terminal proposals, superseded jobs, or proposals past remoteCleanupTtlHours.
  const executorCfgForSweep = normalizeExecutorConfig(config.executor);
  const remoteCleanupTtlMs = Math.max(1, Number(executorCfgForSweep.remoteCleanupTtlHours || 12)) * 3600_000;
  const staleRemoteProps = (Array.isArray(state.proposals) ? state.proposals : []).filter((p) => {
    if (!p?.build?.fleetJobId || p.build.fleetRemoteRetained !== true || p.build.fleetRemoteCleanedAt) {
      return false;
    }
    if (TERMINAL_STATUSES.has(p.status)) return true;
    const collectedMs = p.build.fleetCollectedAt ? Date.parse(p.build.fleetCollectedAt) : NaN;
    return Number.isFinite(collectedMs) && nowMs - collectedMs >= remoteCleanupTtlMs;
  });
  for (const prop of staleRemoteProps) {
    const cleanRes = await cleanupFleetBuild(prop.build, config.executor, options);
    if (cleanRes.ok) {
      await withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id);
        if (idx === -1) return;
        const curB = fresh.state.proposals[idx].build || {};
        if (curB.fleetJobId !== prop.build.fleetJobId) return;
        const nextProposals = [...fresh.state.proposals];
        nextProposals[idx] = {
          ...nextProposals[idx],
          build: {
            ...curB,
            fleetRemoteRetained: false,
            fleetRemoteCleanedAt: now.toISOString(),
          },
        };
        writeState({ ...fresh.state, proposals: nextProposals }, statePath);
        state = { ...fresh.state, proposals: nextProposals };
        changed = true;
      });
    }
  }
  const propsWithPendingCleanups = (Array.isArray(state.proposals) ? state.proposals : []).filter(
    (p) => Array.isArray(p?.build?.pendingRemoteCleanups) && p.build.pendingRemoteCleanups.length > 0,
  );
  for (const prop of propsWithPendingCleanups) {
    const cleanedIds = new Set();
    for (const entry of prop.build.pendingRemoteCleanups) {
      if (!entry?.jobId) continue;
      const cleanRes = await cleanupFleetBuild(
        { fleetJobId: entry.jobId, fleetWorker: entry.worker || '' },
        config.executor,
        options,
      );
      if (cleanRes.ok) cleanedIds.add(entry.jobId);
    }
    if (cleanedIds.size > 0) {
      await withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id);
        if (idx === -1) return;
        const curB = fresh.state.proposals[idx].build || {};
        const remaining = (curB.pendingRemoteCleanups || []).filter(
          (e) => e && e.jobId && !cleanedIds.has(e.jobId),
        );
        const nextProposals = [...fresh.state.proposals];
        nextProposals[idx] = {
          ...nextProposals[idx],
          build: {
            ...curB,
            pendingRemoteCleanups: remaining,
          },
        };
        writeState({ ...fresh.state, proposals: nextProposals }, statePath);
        state = { ...fresh.state, proposals: nextProposals };
        changed = true;
      });
    }
  }

  // 1b. Self-heal stale or already-cleared `git_index_locked` markers on all building proposals
  // (including fleet and `needs_attention` builds) so cards never stay stuck after a dead lock clears.
  // Never clear a stale lock while its builder conversation, background task, or fleet job is actively running.
  const lockedMarkerProps = (Array.isArray(state.proposals) ? state.proposals : []).filter(
    (p) =>
      p &&
      p.status === 'building' &&
      p.build?.worktreePath &&
      p.build?.autoVerifyDeferredReason === 'git_index_locked',
  );
  for (const prop of lockedMarkerProps) {
    if (activeVerifications?.has(prop.id)) continue;
    const wtPath = prop.build.worktreePath;
    let shouldClearMarker = !fs.existsSync(wtPath);
    if (!shouldClearMarker) {
      const info = inspectWorktreeGitIndexLock(wtPath, { ...options, now });
      if (!info.exists) {
        shouldClearMarker = true;
      } else if (info.stale && options.autoClearStaleLock !== false && isSpeculativeWorktreePath(wtPath)) {
        const isUncollectedFleet = Boolean(
          prop.build.executor === 'fleet' && prop.build.fleetJobId && !prop.build.fleetCollectedAt,
        );
        const nonLockAct = inspectBuilderTranscriptActivity(prop.build.conversationId || '', wtPath, {
          ...options,
          now,
          idleSettleMs,
          skipGitIndexLock: true,
        });
        let builderStillRunning = isUncollectedFleet || nonLockAct.busy;
        if (!builderStillRunning && prop.build.executor !== 'fleet' && prop.build.conversationId) {
          const convSt = await checkConversationRunState(prop.build.conversationId, options);
          if (convSt.ok && convSt.runState && convSt.runState !== 'RUN_STATE_IDLE') {
            builderStillRunning = true;
          }
        }
        if (!builderStillRunning) {
          const cleared = clearStaleWorktreeGitIndexLock(wtPath, {
            ...options,
            now,
            forceClearUnheld: false,
          });
          if (!cleared.existed || cleared.cleared) {
            shouldClearMarker = true;
          }
        }
      }
    }
    if (shouldClearMarker) {
      await withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
        if (idx === -1) return;
        const curBuild = fresh.state.proposals[idx].build || {};
        if (curBuild.autoVerifyDeferredReason !== 'git_index_locked') return;
        const nextProposals = [...fresh.state.proposals];
        nextProposals[idx] = {
          ...fresh.state.proposals[idx],
          build: {
            ...curBuild,
            autoVerifyDeferredReason: '',
          },
        };
        writeState({ ...fresh.state, proposals: nextProposals }, statePath);
        state = { ...fresh.state, proposals: nextProposals };
        changed = true;
      });
    }
  }

  // 2. ALWAYS check and auto-verify idle in-flight local builds — even if daily token limit is reached.
  const dispatchedBuilding = state.proposals.filter(
    (p) =>
      p.status === 'building' &&
      p.build?.executor !== 'fleet' &&
      p.build?.dispatchStatus === 'dispatched' &&
      p.build?.conversationId &&
      p.build?.worktreePath,
  );

  const persistBuilderDeferredState = (proposalId, nextRunState, deferredReason) => {
    const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    const idx = fresh.state.proposals.findIndex((p) => p.id === proposalId && p.status === 'building');
    if (idx === -1) return;
    const curBuild = fresh.state.proposals[idx].build || {};
    if (
      curBuild.builderRunState === nextRunState &&
      curBuild.autoVerifyDeferredReason === deferredReason
    ) {
      return;
    }
    const nextProposals = [...fresh.state.proposals];
    nextProposals[idx] = {
      ...nextProposals[idx],
      build: {
        ...curBuild,
        builderRunState: nextRunState,
        autoVerifyDeferredReason: deferredReason,
      },
    };
    writeState({ ...fresh.state, proposals: nextProposals }, statePath);
    changed = true;
  };

  for (const prop of dispatchedBuilding) {
    if (activeVerifications?.has(prop.id)) continue;
    // Preserve restart-interrupted / worktree-missing builds until the user clicks Resume, Run checks, or Discard
    if (
      prop.build?.recoveryState === 'interrupted_on_restart' ||
      prop.build?.recoveryState === 'worktree_missing'
    ) {
      continue;
    }

    const convStatus = await checkConversationRunState(prop.build.conversationId, options);
    if (!convStatus.ok) continue;
    checkedCount += 1;

    const wasAwaitingLs = prop.build?.recoveryState === 'awaiting_ls';
    if (wasAwaitingLs) {
      if (convStatus.runState === 'RUN_STATE_RUNNING') {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
        if (idx !== -1) {
          const nextProposals = [...fresh.state.proposals];
          nextProposals[idx] = {
            ...nextProposals[idx],
            build: {
              ...(nextProposals[idx].build || {}),
              builderRunState: convStatus.runState,
              recoveryState: '',
              reconcileSawRestart: false,
              autoVerifyDeferredReason: '',
            },
          };
          writeState({ ...fresh.state, proposals: nextProposals }, statePath);
          changed = true;
        }
        continue;
      }
      if (convStatus.runState === 'RUN_STATE_IDLE') {
        if (!fs.existsSync(prop.build.worktreePath)) {
          const mergedCheck = detectAlreadyMergedSpecBranch(
            prop.build.repoRoot || prop.repoPath,
            prop.build.branch,
            prop.build.baseBranch,
            prop.build.baseCommit,
            prop.title,
            { headCommit: prop.build.headCommit },
          );
          const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
          if (mergedCheck.merged) {
            const rec = reconcileExternallyMergedProposalInState(fresh.state, prop.id, mergedCheck, now);
            if (rec.reconciled) {
              writeState(rec.state, statePath);
              changed = true;
              verified.push({ id: prop.id, outcome: 'adopted', diffLines: 0, reason: rec.verifyReason });
            }
          } else {
            const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
            if (idx !== -1) {
              const nextProposals = [...fresh.state.proposals];
              nextProposals[idx] = {
                ...nextProposals[idx],
                updatedAt: now.toISOString(),
                build: {
                  ...(nextProposals[idx].build || {}),
                  recoveryState: 'worktree_missing',
                  reconcileSawRestart: false,
                  holdKind: 'restart_interrupted',
                  autoVerifyStatus: 'needs_attention',
                  verifyReason: 'Worktree missing after restart; verify or discard.',
                },
              };
              writeState({ ...fresh.state, proposals: nextProposals }, statePath);
              changed = true;
            }
          }
          continue;
        }
        const nonLockWtActivity = inspectBuilderTranscriptActivity(
          prop.build.conversationId,
          prop.build.worktreePath,
          { ...options, now, idleSettleMs, skipGitIndexLock: true },
        );
        if (
          !nonLockWtActivity.busy &&
          options.autoClearStaleLock !== false &&
          isSpeculativeWorktreePath(prop.build.worktreePath)
        ) {
          clearStaleWorktreeGitIndexLock(prop.build.worktreePath, {
            ...options,
            now,
            forceClearUnheld: false,
          });
        }
        const wtActivity = nonLockWtActivity.busy
          ? nonLockWtActivity
          : inspectBuilderTranscriptActivity(
              prop.build.conversationId,
              prop.build.worktreePath,
              { ...options, now, idleSettleMs },
            );
        if (wtActivity.busy) {
          const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
          const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
          if (idx !== -1) {
            const nextProposals = [...fresh.state.proposals];
            nextProposals[idx] = {
              ...nextProposals[idx],
              build: {
                ...(nextProposals[idx].build || {}),
                builderRunState: convStatus.runState,
                recoveryState: '',
                reconcileSawRestart: false,
                autoVerifyDeferredReason: wtActivity.reason,
              },
            };
            writeState({ ...fresh.state, proposals: nextProposals }, statePath);
            changed = true;
          }
          continue;
        }
        const wtInfo = inspectWorktreeRecoveryState(
          prop.build.worktreePath,
          prop.build.baseCommit || '',
          prop.build.conversationId,
          { ...options, now },
        );
        if (prop.build.reconcileSawRestart || wtInfo.hasUncommittedChanges || wtInfo.incompleteTranscript) {
          const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
          const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
          if (idx !== -1) {
            const nextProposals = [...fresh.state.proposals];
            nextProposals[idx] = {
              ...nextProposals[idx],
              updatedAt: now.toISOString(),
              build: {
                ...(nextProposals[idx].build || {}),
                ...(wtInfo.headCommit ? { headCommit: wtInfo.headCommit } : {}),
                builderRunState: convStatus.runState,
                recoveryState: 'interrupted_on_restart',
                interruptedAt: nextProposals[idx].build?.interruptedAt || now.toISOString(),
                reconcileSawRestart: false,
                autoVerifyStatus: 'needs_attention',
                holdKind: 'restart_interrupted',
                verifyReason: INTERRUPTED_RESTART_VERIFY_REASON,
              },
            };
            writeState({ ...fresh.state, proposals: nextProposals }, statePath);
            changed = true;
          }
          continue;
        }
        // Cleanly finished after awaiting_ls without restart interruption: clear awaiting_ls and continue to normal verification
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
        if (idx !== -1) {
          const nextProposals = [...fresh.state.proposals];
          nextProposals[idx] = {
            ...nextProposals[idx],
            build: {
              ...(nextProposals[idx].build || {}),
              recoveryState: '',
              reconcileSawRestart: false,
            },
          };
          writeState({ ...fresh.state, proposals: nextProposals }, statePath);
          changed = true;
        }
      }
    }

    const launchedMs = prop.build.launchedAt ? Date.parse(prop.build.launchedAt) : 0;
    const updateMs = convStatus.updateTime ? Date.parse(convStatus.updateTime) : 0;
    const pastGrace =
      !Number.isFinite(launchedMs) ||
      launchedMs <= 0 ||
      nowMs - launchedMs >= minAgeMs ||
      (Number.isFinite(updateMs) && updateMs - launchedMs >= 2000);

    if (convStatus.runState === 'RUN_STATE_IDLE' && pastGrace) {
      const nonLockActivity = inspectBuilderTranscriptActivity(
        prop.build.conversationId,
        prop.build.worktreePath,
        { ...options, now, idleSettleMs, skipGitIndexLock: true },
      );
      if (
        !nonLockActivity.busy &&
        options.autoClearStaleLock !== false &&
        isSpeculativeWorktreePath(prop.build.worktreePath)
      ) {
        clearStaleWorktreeGitIndexLock(prop.build.worktreePath, {
          ...options,
          now,
          forceClearUnheld: false,
        });
      }
      const activity = nonLockActivity.busy
        ? nonLockActivity
        : inspectBuilderTranscriptActivity(
            prop.build.conversationId,
            prop.build.worktreePath,
            { ...options, now, idleSettleMs },
          );
      if (activity.busy) {
        persistBuilderDeferredState(prop.id, convStatus.runState, activity.reason);
        continue;
      }

      if (idleSettleMs > 0 && Number.isFinite(updateMs) && updateMs > 0 && nowMs - updateMs < idleSettleMs) {
        persistBuilderDeferredState(prop.id, convStatus.runState, 'idle_settle_grace');
        continue;
      }

      if (
        uncommittedSettleMs > 0 &&
        Number.isFinite(updateMs) &&
        updateMs > 0 &&
        nowMs - updateMs < uncommittedSettleMs &&
        hasUncommittedChangesWithNoCommits(prop.build.worktreePath, prop.build.baseCommit || '')
      ) {
        persistBuilderDeferredState(prop.id, convStatus.runState, 'uncommitted_settle_grace');
        continue;
      }

      if (
        (prop.build.autoVerifyStatus === 'empty_diff' || prop.build.autoVerifyStatus === 'needs_attention') &&
        convStatus.updateTime &&
        prop.build.autoVerifyEmptyUpdateTime === convStatus.updateTime
      ) {
        continue;
      }

      activeVerifications?.add(prop.id);
      notifyVerificationChange?.();
      let verRes;
      try {
        verRes = await flushWorktreeForProposalAsync(prop.id, {
          ...options,
          statePath,
          userConfigPath,
          defaultsPath,
          guardActiveBuilder: false,
        });
      } finally {
        activeVerifications?.delete(prop.id);
        notifyVerificationChange?.();
      }

      if (
        verRes.outcome === 'ready_branch' ||
        verRes.outcome === 'flushed_red' ||
        verRes.outcome === 'auto_merged' ||
        verRes.outcome === 'adopted' ||
        verRes.outcome === 'rework_dispatched'
      ) {
        changed = true;
        verified.push({
          id: prop.id,
          outcome: verRes.outcome,
          diffLines: verRes.verification?.diffLines ?? 0,
          reason: verRes.verification?.reason || '',
        });
      } else if (verRes.outcome === 'empty_diff' || verRes.outcome === 'needs_attention') {
        const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
        const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
        if (idx !== -1) {
          const nextProposals = [...fresh.state.proposals];
          nextProposals[idx] = {
            ...nextProposals[idx],
            build: {
              ...(nextProposals[idx].build || {}),
              builderRunState: convStatus.runState,
              autoVerifyDeferredReason: '',
              autoVerifyStatus: verRes.outcome,
              autoVerifyEmptyUpdateTime: convStatus.updateTime || now.toISOString(),
              ...(verRes.outcome === 'needs_attention'
                ? {
                    holdKind:
                      verRes.verification?.holdKind ||
                      (Array.isArray(verRes.verification?.mergeReadiness?.sensitiveFiles) &&
                      verRes.verification.mergeReadiness.sensitiveFiles.length > 0
                        ? 'sensitive'
                        : verRes.verification?.structuralRisk &&
                            !verRes.verification.structuralRisk.blocked &&
                            verRes.verification?.flushed === false
                          ? 'ast_risk_cap'
                          : 'other'),
                    diffLines:
                      typeof verRes.verification?.diffLines === 'number'
                        ? verRes.verification.diffLines
                        : null,
                    verifyReason: verRes.verification?.reason || '',
                    mergeReadiness: verRes.verification?.mergeReadiness || null,
                    structuralRisk: verRes.verification?.structuralRisk || null,
                    ...(verRes.verification?.crossReview
                      ? { crossReview: verRes.verification.crossReview }
                      : {}),
                  }
                : {
                    holdKind: '',
                    diffLines: 0,
                    mergeReadiness: null,
                    structuralRisk: null,
                  }),
            },
          };
          writeState({ ...fresh.state, proposals: nextProposals }, statePath);
          changed = true;
        }
      }
    } else if (convStatus.runState && convStatus.runState !== prop.build.builderRunState) {
      const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
      const idx = fresh.state.proposals.findIndex((p) => p.id === prop.id && p.status === 'building');
      if (idx !== -1) {
        const nextProposals = [...fresh.state.proposals];
        nextProposals[idx] = {
          ...nextProposals[idx],
          build: {
            ...(nextProposals[idx].build || {}),
            builderRunState: convStatus.runState,
            autoVerifyDeferredReason: '',
          },
        };
        writeState({ ...fresh.state, proposals: nextProposals }, statePath);
        changed = true;
      }
    }
  }

  let drained = [];
  let droppedAutoCount = 0;
  if (options.drain !== false) {
    const drainRes = await drainBuildQueue({
      ...options,
      statePath,
      userConfigPath,
      defaultsPath,
      now,
    });
    drained = drainRes.launched;
    droppedAutoCount = Number(drainRes.droppedCount || 0);
    if (
      drained.length > 0 ||
      droppedAutoCount > 0 ||
      (drainRes.skipped || []).some((s) => s.heldByActiveThread)
    ) {
      changed = true;
    }
  }

  // Promote deferred `auto-budget` proposals once their conversation thread settles quietly
  // (without continuing). If the thread continued instead, mark `threadContinued = true`.
  const promoted = [];
  if (options.promoteDeferred !== false) {
    const afterDrain = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    if (afterDrain.state.mode === 'auto-budget') {
      const ignoreRepos = afterDrain.config.preferences?.ignoreRepos || [];
      const deferred = afterDrain.state.proposals.filter(
        (p) =>
          p.status === 'proposed' &&
          p.gate?.heldByActiveThread === true &&
          !p.gate?.threadContinued &&
          p.rating !== 'down' &&
          !isRepoIgnored(p, ignoreRepos) &&
          p.repoPath,
      );
      if (deferred.length > 0) {
        const threads = collectActiveThreads(afterDrain.state, afterDrain.config, {
          now,
          snapshot: options.snapshot,
          transcripts: options.transcripts,
          brainActivity: options.brainActivity,
          brainDir: options.brainDir,
          brainDirs: options.brainDirs,
          scanBrain: options.scanBrain,
        });
        for (const prop of deferred) {
          const match = matchProposalToActiveThread(prop, threads, {
            config: afterDrain.config,
            now,
          });
          const hold = match.blocked
            ? match
            : await checkProposalThreadsLiveRunState(prop, threads, options);
          if (hold.blocked) {
            if (hold.threadContinued) {
              await withStateMutationLock(statePath, () => {
                const latest = loadSyncedStateAndConfig({
                  statePath,
                  userConfigPath,
                  defaultsPath,
                  now,
                });
                const idx = latest.state.proposals.findIndex(
                  (p) => p.id === prop.id && p.status === 'proposed',
                );
                if (idx !== -1 && !latest.state.proposals[idx].gate?.threadContinued) {
                  const nextProposals = [...latest.state.proposals];
                  nextProposals[idx] = {
                    ...nextProposals[idx],
                    updatedAt: now.toISOString(),
                    gate: {
                      ...(nextProposals[idx].gate || {}),
                      action: 'propose',
                      autoEligible: true,
                      heldByActiveThread: true,
                      threadContinued: true,
                      heldThreadIds: hold.threadIds || nextProposals[idx].gate?.heldThreadIds || [],
                      heldMatchType:
                        hold.matchType || nextProposals[idx].gate?.heldMatchType || 'session',
                      reason: hold.reason,
                    },
                  };
                  writeState({ ...latest.state, proposals: nextProposals }, statePath);
                  changed = true;
                }
              });
            }
            continue;
          }

          const latest = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
          const liveProp = latest.state.proposals.find(
            (p) => p.id === prop.id && p.status === 'proposed',
          );
          if (
            !liveProp ||
            liveProp.rating === 'down' ||
            isRepoIgnored(liveProp, latest.config.preferences?.ignoreRepos || [])
          ) {
            continue;
          }
          const curBudget = getBudgetSnapshot(latest.state, latest.config, { now });
          const reEval = liveProp.decision
            ? evaluateBranchPrediction(liveProp.decision, {
                mode: 'auto-budget',
                decisionsConfig: latest.config.decisions,
                autoshipConfig: latest.config.autoship,
                calibrationConfig: latest.config.calibration,
                stats: latest.state.stats,
                userRating: liveProp.rating || null,
                ideaSize: normalizeIdeaSize(liveProp.ideaSize) || '',
                budgetRemaining: {
                  tokens: curBudget.tokensRemaining,
                },
                tokenLimitOverflow: curBudget.tokenLimitOverflow,
              })
            : liveProp.gate?.autoEligible === true
              ? curBudget.tokensRemaining > 0
                ? {
                    ...(liveProp.gate || {}),
                    action: 'auto_build',
                    reason: 'Thread settled quietly; promoted to auto-build.',
                  }
                : {
                    ...(liveProp.gate || {}),
                    action: 'propose',
                    autoEligible: true,
                    deferredByTokenLimit: true,
                    reason:
                      curBudget.tokenLimitOverflow === 'queue_next_day'
                        ? 'Thread settled quietly, but daily token limit is reached; queued for next day.'
                        : 'Thread settled quietly, but daily token limit is reached; overflow dropped (kept in inbox).',
                  }
              : null;
          if (!reEval || (reEval.action !== 'auto_build' && !reEval.deferredByTokenLimit)) {
            continue;
          }

          await withStateMutationLock(statePath, () => {
            const fresh = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
            const idx = fresh.state.proposals.findIndex(
              (p) => p.id === prop.id && p.status === 'proposed',
            );
            if (idx !== -1) {
              const cleanedGate = { ...reEval };
              delete cleanedGate.heldByActiveThread;
              delete cleanedGate.threadContinued;
              delete cleanedGate.heldThreadIds;
              delete cleanedGate.heldMatchType;
              if (reEval.deferredByTokenLimit && curBudget.tokenLimitOverflow === 'drop') {
                cleanedGate.droppedByTokenLimit = true;
              }
              const nextProposals = [...fresh.state.proposals];
              nextProposals[idx] = {
                ...nextProposals[idx],
                updatedAt: now.toISOString(),
                gate: cleanedGate,
              };
              writeState({ ...fresh.state, proposals: nextProposals }, statePath);
            }
          });

          if (reEval.deferredByTokenLimit) {
            changed = true;
            if (curBudget.tokenLimitOverflow === 'queue_next_day') {
              const existingAutoQueued = latest.state.proposals.filter(
                (p) => p.status === 'queued' && p.queue?.priority === 'auto',
              ).length;
              if (existingAutoQueued < MAX_AUTO_QUEUED_BUILDS) {
                const enq = enqueueSpeculativeBuild(prop.id, {
                  statePath,
                  userConfigPath,
                  defaultsPath,
                  priority: 'auto',
                  forNextDay: true,
                  reason: `Thread settled quietly; daily token limit reached — queued for tomorrow (${nextDayKey(now)}).`,
                  env: options.env,
                  now,
                });
                if (enq.ok) {
                  promoted.push(enq);
                }
              }
            }
            continue;
          }

          if (curBudget.concurrentSlotsRemaining > 0) {
            const launch = await launchSpeculativeBuild(prop.id, {
              ...options,
              statePath,
              userConfigPath,
              defaultsPath,
              force: false,
              enqueueIfBusy: true,
              queuePriority: 'auto',
              now,
            });
            if (launch.ok) {
              promoted.push(launch);
              if (!launch.queued) drained.push(launch);
              changed = true;
            }
          } else {
            const existingAutoQueued = latest.state.proposals.filter(
              (p) => p.status === 'queued' && p.queue?.priority === 'auto',
            ).length;
            if (existingAutoQueued < MAX_AUTO_QUEUED_BUILDS) {
              const enq = enqueueSpeculativeBuild(prop.id, {
                statePath,
                userConfigPath,
                defaultsPath,
                priority: 'auto',
                reason: `Thread settled quietly; all ${curBudget.maxConcurrentBuilds} concurrent build slots in use.`,
                env: options.env,
                now,
              });
              if (enq.ok) {
                promoted.push(enq);
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  // 4. Maintain inbox hygiene on the configured `rotSweepMinutes` cadence (zero-LLM, runs
  //    even when daily token budget pauses ambient scans). Respects `rotSweepMinutes === 0`
  //    (manual-only) and records `lastRotSweepAt` + plain-English `lastRotSweepSummary`.
  let prunedReadyCount = 0;
  let expiredCount = 0;
  let expiredDiscardBlocksCount = 0;
  let conflictedReadyCount = 0;
  let rotSweepRan = false;
  let rotSweepSummary = '';
  await withStateMutationLock(statePath, () => {
    const latest = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
    const rotRaw = Number(latest.config.harvester?.rotSweepMinutes ?? 5);
    const rotIntervalMin = Number.isFinite(rotRaw) ? Math.max(0, Math.min(180, Math.round(rotRaw))) : 5;
    if (!options.forceRotSweep && rotIntervalMin <= 0) {
      return;
    }
    const lastRotMs = latest.state.lastRotSweepAt ? Date.parse(latest.state.lastRotSweepAt) : 0;
    const isDue =
      options.forceRotSweep === true ||
      !Number.isFinite(lastRotMs) ||
      lastRotMs <= 0 ||
      now.getTime() - lastRotMs >= rotIntervalMin * 60_000;
    if (!isDue) {
      return;
    }
    const sweep = applyRotSweepToState(latest.state, latest.config, {
      now,
      checkDeletedBranches: options.checkDeletedBranches,
      checkMergeRot: options.checkMergeRot,
    });
    rotSweepRan = true;
    rotSweepSummary = sweep.summary;
    prunedReadyCount = sweep.prunedReadyCount;
    expiredCount = sweep.expiredCount;
    expiredDiscardBlocksCount = sweep.expiredDiscardBlocksCount;
    conflictedReadyCount = sweep.conflictedReadyCount;
    writeState(
      {
        ...sweep.state,
        lastRotSweepAt: now.toISOString(),
        lastRotSweepSummary: sweep.summary,
      },
      statePath,
    );
    if (sweep.changed) changed = true;
  });

  const final = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now });
  return {
    ok: true,
    checkedCount,
    verified,
    drained,
    droppedCount: droppedAutoCount,
    promoted,
    prunedReadyCount,
    expiredCount,
    expiredDiscardBlocksCount,
    conflictedReadyCount,
    rotSweepRan,
    rotSweepSummary,
    changed,
    state: final.state,
    config: final.config,
    view: buildViewPayload(final.state, final.config, options.env, { ...authOpts(options), now }),
  };
}

function tryAutoMergeVerifiedBranch(
  state,
  config,
  statePath,
  proposalId,
  idx,
  proposal,
  build,
  verification,
  options,
) {
  const elig = evaluateAutoMergeEligibility(proposal, verification, {
    mode: state.mode,
    autoshipConfig: config.autoship,
    calibrationConfig: config.calibration,
    stats: state.stats,
  });
  if (!elig.enabled) {
    return null;
  }
  if (!elig.eligible) {
    return { merged: false, status: 'held', reason: elig.reason };
  }

  const ignoreRepos = config.preferences?.ignoreRepos || [];
  if (isRepoIgnored(proposal, ignoreRepos)) {
    return { merged: false, status: 'held', reason: 'Held: repository is in ignored repos list.' };
  }

  const readAuditFn =
    typeof options.readAuditImpl === 'function' ? options.readAuditImpl : readWorktreeAuditStatus;
  const verifiedHead = String(verification?.mergeReadiness?.headCommit || build.headCommit || '').trim();
  const auditSnap = readAuditFn(build.worktreePath || '', {
    expectedCommit: verifiedHead,
    proposalAudit: build.audit || null,
  });
  const auditGate = evaluateAuditGate(
    { ...proposal, build: { ...build, structuralRisk: verification?.structuralRisk || build.structuralRisk } },
    auditSnap,
    config.mergeTrain,
  );
  if (auditGate.required && auditGate.gateStatus !== 'passed') {
    return {
      merged: false,
      status: 'held',
      reason: `Held: ${auditGate.gateReason || 'Cross-family audit required before auto-merging.'}`,
    };
  }

  const repoRoot = build.repoRoot || proposal.repoPath || '';
  const branch = String(build.branch || '').trim();
  const targetBranch = String(
    verification?.mergeReadiness?.baseBranch || build.baseBranch || '',
  )
    .trim()
    .replace(/^refs\/heads\//, '');
  if (!repoRoot || !fs.existsSync(repoRoot) || !branch || !targetBranch) {
    return {
      merged: false,
      status: 'held',
      reason: 'Held: missing repository path or target branch metadata for auto-merge.',
    };
  }

  const inProgress = detectInProgressGitOp(repoRoot);
  if (inProgress) {
    return {
      merged: false,
      status: 'held',
      reason: `Held: primary checkout has an in-progress git ${inProgress}.`,
    };
  }

  const headRefRes = runGitSpawn(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const currentBranch = headRefRes.status === 0 ? String(headRefRes.stdout || '').trim() : '';
  if (!currentBranch) {
    return {
      merged: false,
      status: 'held',
      reason: 'Held: primary checkout is in detached HEAD state.',
    };
  }
  if (currentBranch !== targetBranch) {
    return {
      merged: false,
      status: 'held',
      reason: `Held: primary checkout is on "${currentBranch}", not "${targetBranch}".`,
    };
  }

  const autoship = normalizeAutoshipConfig(config.autoship || {});
  if (autoship.requireCrossReview) {
    const cr = verification?.crossReview || proposal?.build?.crossReview || null;
    const headCommit = String(verification?.mergeReadiness?.headCommit || '').trim();
    const crApproved = Boolean(
      cr &&
        cr.ok === true &&
        String(cr.verdict || '').toUpperCase() === 'APPROVED' &&
        cr.productProofWarning !== true &&
        cr.sameFamilyViolation !== true &&
        cr.repoMutated !== true &&
        (!headCommit || !cr.headCommit || cr.headCommit === headCommit),
    );
    if (!crApproved) {
      return {
        merged: false,
        status: 'held',
        reason: 'Held: auto-merge requires an APPROVED opposite-family cross-model review for the verified commit.',
      };
    }
  }
  const primarySnap = snapshotWorktreeDirtyState(repoRoot);
  if (!primarySnap.ok) {
    return {
      merged: false,
      status: 'held',
      reason: 'Held: could not inspect primary checkout working tree state.',
    };
  }
  if (autoship.requireCleanPrimaryTree && primarySnap.allEntries.length > 0) {
    return {
      merged: false,
      status: 'held',
      reason: `Held: primary checkout has ${primarySnap.allEntries.length} uncommitted change${primarySnap.allEntries.length === 1 ? '' : 's'}.`,
    };
  }
  if (primarySnap.allEntries.length > 0 && build.baseCommit && verification?.mergeReadiness?.headCommit) {
    const primaryDirty = new Set(
      primarySnap.allEntries.map((e) => normalizeRelRepoPath(e.path)).filter(Boolean),
    );
    const branchDiff = runGitSpawn(repoRoot, [
      'diff',
      '--name-only',
      '-z',
      `${build.baseCommit}..${verification.mergeReadiness.headCommit}`,
    ]);
    if (branchDiff.status === 0 && branchDiff.stdout) {
      const overlapping = String(branchDiff.stdout)
        .split('\0')
        .map((p) => normalizeRelRepoPath(p))
        .filter((p) => p && primaryDirty.has(p));
      if (overlapping.length > 0) {
        return {
          merged: false,
          status: 'held',
          reason: `Held: primary checkout has uncommitted edits overlapping ${overlapping.slice(0, 3).join(', ')}.`,
        };
      }
    }
  }

  // Re-verify dry-run mergeability against the live target branch right before merging.
  const dryRun = checkDryRunMergeability(repoRoot, targetBranch, branch);
  if (!dryRun.mergeable) {
    return {
      merged: false,
      status: 'held',
      reason: `Held: live merge check reported conflicts with ${targetBranch}.`,
    };
  }

  const mergeArgs = ['-c', 'commit.gpgsign=false'];
  if (!hasGitConfigValue(repoRoot, 'user.name')) {
    mergeArgs.push('-c', 'user.name=Speculative Dev');
  }
  if (!hasGitConfigValue(repoRoot, 'user.email')) {
    mergeArgs.push('-c', 'user.email=speculative-dev@local');
  }
  const cleanTitle = String(proposal.title || branch)
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);
  mergeArgs.push('merge', '--no-ff', '--no-edit', '-m', `speculative(auto-merge): ${cleanTitle}`, branch);
  const mergeRes = runGitSpawn(repoRoot, mergeArgs, { timeout: 20000 });
  if (mergeRes.status !== 0) {
    runGitSpawn(repoRoot, ['merge', '--abort']);
    const errSnippet = `${mergeRes.stderr || ''}\n${mergeRes.stdout || ''}`.trim().slice(0, 180);
    return {
      merged: false,
      status: 'failed',
      reason: `Auto-merge aborted${errSnippet ? `: ${errSnippet}` : '.'}`,
    };
  }

  const headRes = runGitSpawn(repoRoot, ['rev-parse', 'HEAD']);
  const mergeCommit = headRes.status === 0 ? String(headRes.stdout || '').trim() : '';

  if (build.worktreePath && isSpeculativeWorktreePath(build.worktreePath)) {
    try {
      removeSpeculativeWorktree(repoRoot, build.worktreePath, branch);
    } catch {
      // best-effort worktree cleanup
    }
  }
  if (branch && branchExists(repoRoot, branch)) {
    runGitSpawn(repoRoot, ['branch', '-d', branch]);
  }

  const nowDate = options.now instanceof Date ? options.now : new Date();
  const nowIso = nowDate.toISOString();
  const lMs = Date.parse(build.launchedAt || '');
  const latencyMs = Number.isFinite(lMs) ? Math.max(0, Date.parse(nowIso) - lMs) : null;
  const shouldCleanAutoMergedFleet = Boolean(
    build.fleetJobId && build.fleetRemoteRetained !== false && !build.fleetRemoteCleanedAt,
  );
  const enrichedBuild = {
    ...build,
    verifiedAt: nowIso,
    diffLines: verification.diffLines,
    testExitCode: verification.testExitCode,
    ...(latencyMs !== null ? { latencyMs } : {}),
    verifyReason: verification.reason,
    autoVerifyDeferredReason: '',
    merged: true,
    mergedAt: nowIso,
    mergedIntoBranch: targetBranch,
    mergeCommit,
    autoMerged: true,
    autoMergedAt: nowIso,
    autoMergedInto: targetBranch,
    autoMergedCommit: mergeCommit,
    autoMergeStatus: 'merged',
    autoMergeReason: elig.reason,
    ...(shouldCleanAutoMergedFleet ? { fleetRemoteRetained: true, fleetRemoteCleanedAt: '' } : {}),
    ...(verification.mergeReadiness ? { mergeReadiness: verification.mergeReadiness } : {}),
    ...(verification.structuralRisk ? { structuralRisk: verification.structuralRisk } : {}),
    ...(verification.crossReview ? { crossReview: verification.crossReview } : {}),
  };

  const preResolveProposals = [...state.proposals];
  preResolveProposals[idx] = { ...proposal, build: enrichedBuild };
  const resolved = resolveProposalOutcome(
    { ...state, proposals: preResolveProposals },
    proposalId,
    'adopted',
    {
      reason: `Auto-merged into ${targetBranch} (${verification.diffLines}L, size ${elig.ideaSize}, P=${Math.round(elig.effectivePAdopt * 100)}%)`,
      tokensUsed: options.tokensUsed,
      merged: true,
      autoMerged: true,
      mergedIntoBranch: targetBranch,
      mergeCommit,
      diffLines: verification.diffLines,
      now: nowDate,
    },
  );
  let nextState = resolved.state;
  if (resolved.proposal?.backlogItemId && resolved.proposal?.repoPath) {
    const upd = updateBacklogItemInState(nextState, resolved.proposal.repoPath, resolved.proposal.backlogItemId, {
      status: 'done',
    });
    if (upd.code === 'OK') nextState = upd.state;
  }
  let autoCloseRes = null;
  try {
    autoCloseRes = reconcileFederatedClosure({
      state: nextState,
      config,
      mergedProposal: resolved.proposal,
      mergeCommit,
      now: nowDate,
      writeBackMarkdown: options.writeBackMarkdown,
    });
    if (autoCloseRes?.ok && autoCloseRes.state) {
      nextState = autoCloseRes.state;
    }
  } catch {
    // non-fatal post-merge closure
  }
  const saved = writeState(nextState, statePath);
  const fleetCleanupPromise = shouldCleanAutoMergedFleet
    ? scheduleFleetCleanupAndPersist(proposalId, build, config, options)
    : null;
  const updated = saved.proposals.find((p) => p.id === proposalId) || resolved.proposal;
  return {
    merged: true,
    result: {
      ok: true,
      outcome: 'auto_merged',
      autoMerged: true,
      mergeCommit,
      targetBranch,
      verification,
      ...(fleetCleanupPromise ? { fleetCleanupPromise } : {}),
      proposal: updated,
      state: saved,
      view: buildViewPayload(saved, config, options.env, { ...authOpts(options), now: nowDate }),
    },
  };
}

function finalizeProposalVerification(state, config, statePath, proposalId, idx, proposal, build, verification, options) {
  if (verification.outcome === 'empty_diff') {
    const nowIso = (options.now || new Date()).toISOString();
    const updated = {
      ...proposal,
      status: 'building',
      updatedAt: nowIso,
      build: {
        ...build,
        autoVerifyStatus: '',
        autoVerifyDeferredReason: '',
        holdKind: '',
        acceptedMaxDiffLines: null,
        acceptedCapOverride: null,
        diffLines: 0,
        mergeReadiness: null,
        structuralRisk: null,
        lastVerifyOutcome: 'empty_diff',
        lastVerifyAt: nowIso,
        verifyReason: verification.reason || '',
      },
    };
    const nextProposals = [...state.proposals];
    nextProposals[idx] = updated;
    const saved = writeState({ ...state, proposals: nextProposals }, statePath);
    return {
      ok: false,
      outcome: 'empty_diff',
      verification,
      proposal: updated,
      state: saved,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  }
  if (verification.outcome === 'needs_attention') {
    const nowIso = (options.now || new Date()).toISOString();
    const resolvedHoldKind =
      verification.holdKind ||
      (Array.isArray(verification.mergeReadiness?.sensitiveFiles) &&
      verification.mergeReadiness.sensitiveFiles.length > 0
        ? 'sensitive'
        : verification.structuralRisk && !verification.structuralRisk.blocked && verification.flushed === false
          ? 'ast_risk_cap'
          : 'other');
    const verifiedHeadCommit = String(
      verification.mergeReadiness?.headCommit || build.mergeReadiness?.headCommit || '',
    ).trim();
    const prevCapOverride =
      build.acceptedCapOverride &&
      verifiedHeadCommit &&
      build.acceptedCapOverride.commit === verifiedHeadCommit
        ? build.acceptedCapOverride
        : null;
    const preserveCapOverride =
      isCrossReviewHoldKind(resolvedHoldKind) &&
      Boolean(verifiedHeadCommit) &&
      (options.ignoreAstRiskCap === true ||
        options.ignoreDiffCap === true ||
        options.ignoreUncoveredTests === true ||
        Boolean(
          prevCapOverride?.ignoreAstRiskCap ||
            prevCapOverride?.ignoreDiffCap ||
            prevCapOverride?.ignoreUncoveredTests,
        ));
    const nextIgnoreUncovered = Boolean(
      options.ignoreUncoveredTests === true || prevCapOverride?.ignoreUncoveredTests,
    );
    const nextCapOverride = preserveCapOverride
      ? {
          commit: verifiedHeadCommit,
          ignoreAstRiskCap: Boolean(
            options.ignoreAstRiskCap === true || prevCapOverride?.ignoreAstRiskCap,
          ),
          ignoreDiffCap: Boolean(
            options.ignoreDiffCap === true || prevCapOverride?.ignoreDiffCap,
          ),
          ...(nextIgnoreUncovered ? { ignoreUncoveredTests: true } : {}),
        }
      : null;
    const updated = {
      ...proposal,
      status: 'building',
      updatedAt: nowIso,
      build: {
        ...build,
        autoVerifyStatus: 'needs_attention',
        autoVerifyDeferredReason: resolvedHoldKind === 'git_index_locked' ? 'git_index_locked' : '',
        ...(resolvedHoldKind !== 'restart_interrupted'
          ? { recoveryState: '', reconcileSawRestart: false, interruptedAt: null }
          : {}),
        holdKind: resolvedHoldKind,
        acceptedMaxDiffLines: null,
        acceptedCapOverride: nextCapOverride,
        lastVerifyOutcome: 'needs_attention',
        lastVerifyAt: nowIso,
        diffLines: typeof verification.diffLines === 'number' ? verification.diffLines : null,
        ...(verification.testExitCode !== undefined ? { testExitCode: verification.testExitCode } : {}),
        ...(typeof verification.testsRan === 'number' ? { testsRan: verification.testsRan } : {}),
        verifyReason: verification.reason,
        mergeReadiness: verification.mergeReadiness || null,
        structuralRisk: verification.structuralRisk || null,
        ...(verification.crossReview ? { crossReview: verification.crossReview } : {}),
      },
    };
    const nextProposals = [...state.proposals];
    nextProposals[idx] = updated;
    const saved = writeState({ ...state, proposals: nextProposals }, statePath);
    return {
      ok: false,
      outcome: 'needs_attention',
      verification,
      ...(verification.crossReview ? { crossReview: verification.crossReview } : {}),
      proposal: updated,
      state: saved,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  }

  if (verification.ok) {
    let autoMergeAttempt = null;
    if (options.allowAutoMerge !== false) {
      autoMergeAttempt = tryAutoMergeVerifiedBranch(
        state,
        config,
        statePath,
        proposalId,
        idx,
        proposal,
        build,
        verification,
        options,
      );
      if (autoMergeAttempt?.merged && autoMergeAttempt.result) {
        return autoMergeAttempt.result;
      }
    }
    const nowIso = (options.now || new Date()).toISOString();
    const lMs = Date.parse(build.launchedAt || ''), latencyMs = Number.isFinite(lMs) ? Math.max(0, Date.parse(nowIso) - lMs) : null;
    const readyHeadCommit = String(
      verification.mergeReadiness?.headCommit || build.mergeReadiness?.headCommit || '',
    ).trim();
    const readyCapOverride =
      readyHeadCommit &&
      (options.ignoreAstRiskCap === true ||
        options.ignoreDiffCap === true ||
        options.ignoreUncoveredTests === true)
        ? {
            commit: readyHeadCommit,
            ignoreAstRiskCap: options.ignoreAstRiskCap === true,
            ignoreDiffCap: options.ignoreDiffCap === true,
            ...(options.ignoreUncoveredTests === true ? { ignoreUncoveredTests: true } : {}),
          }
        : null;
    const updated = {
      ...proposal,
      status: 'ready_branch',
      updatedAt: nowIso,
      build: {
        ...build,
        verifiedAt: nowIso,
        diffLines: verification.diffLines,
        acceptedMaxDiffLines:
          typeof verification.maxDiffLines === 'number' && Number.isFinite(verification.maxDiffLines)
            ? verification.maxDiffLines
            : null,
        acceptedCapOverride: readyCapOverride,
        testExitCode: verification.testExitCode,
        ...(latencyMs !== null ? { latencyMs } : {}),
        autoVerifyStatus: '',
        recoveryState: '',
        reconcileSawRestart: false,
        interruptedAt: null,
        holdKind: '',
        lastVerifyOutcome: 'ready_branch',
        lastVerifyAt: nowIso,
        verifyReason: verification.reason,
        autoVerifyDeferredReason: '',
        ...(autoMergeAttempt
          ? {
              autoMergeStatus: autoMergeAttempt.status,
              autoMergeReason: autoMergeAttempt.reason,
            }
          : {}),
        mergeReadiness: verification.mergeReadiness || null,
        structuralRisk: verification.structuralRisk || null,
        ...(verification.crossReview ? { crossReview: verification.crossReview } : {}),
      },
    };
    const nextProposals = [...state.proposals];
    nextProposals[idx] = updated;
    const saved = writeState({ ...state, proposals: nextProposals }, statePath);
    return {
      ok: true,
      outcome: 'ready_branch',
      autoMerged: false,
      ...(autoMergeAttempt ? { autoMergeReason: autoMergeAttempt.reason } : {}),
      ...(verification.crossReview ? { crossReview: verification.crossReview } : {}),
      verification,
      proposal: updated,
      state: saved,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  }

  const resolved = resolveProposalOutcome(state, proposalId, 'flushed_red', {
    reason: verification.reason,
    tokensUsed: options.tokensUsed,
    diffLines: verification.diffLines,
    now: options.now,
  });
  const nowFlushIso = (options.now || new Date()).toISOString();
  const shouldCleanFlushedFleet = Boolean(
    build?.fleetJobId && build.fleetRemoteRetained !== false && !build.fleetRemoteCleanedAt,
  );
  const flushedProposals = resolved.state.proposals.map((p) =>
    p.id === proposalId
      ? {
          ...p,
          build: {
            ...(p.build || {}),
            flushedAt: nowFlushIso,
            diffLines: verification.diffLines,
            lastVerifyOutcome: 'flushed_red',
            lastVerifyAt: nowFlushIso,
            verifyReason: verification.reason,
            autoVerifyDeferredReason: '',
            ...(shouldCleanFlushedFleet ? { fleetRemoteRetained: true, fleetRemoteCleanedAt: '' } : {}),
            ...(verification.mergeReadiness ? { mergeReadiness: verification.mergeReadiness } : {}),
            ...(verification.structuralRisk ? { structuralRisk: verification.structuralRisk } : {}),
            ...(verification.crossReview ? { crossReview: verification.crossReview } : {}),
          },
        }
      : p,
  );
  const saved = writeState({ ...resolved.state, proposals: flushedProposals }, statePath);
  const fleetCleanupPromise = shouldCleanFlushedFleet
    ? scheduleFleetCleanupAndPersist(proposalId, build, config, options)
    : null;
  const updated = saved.proposals.find((p) => p.id === proposalId);
  return {
    ok: false,
    outcome: 'flushed_red',
    ...(fleetCleanupPromise ? { fleetCleanupPromise } : {}),
    verification,
    proposal: updated,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

function formatActiveBuilderGuardMessage(reason, build = null, meta = null) {
  if (reason === 'git_index_locked') {
    if (meta?.heldByProcess) {
      return 'Worktree git index is locked by an active git process; wait for it to finish before verifying.';
    }
    if (meta?.staleLock) {
      return 'Worktree git index lock appears stale; click Clear lock or pass --clear-lock to remove it and verify.';
    }
    return 'Worktree git index is locked by an active operation; wait for it to finish, or click Clear lock if a git process exited early.';
  }
  if (reason === 'background_task_running') {
    return 'Builder has an active background task running (e.g. cross-review or tests); wait for it to finish before verifying.';
  }
  if (reason === 'background_task_active') {
    return 'Builder background task recently wrote output; wait a moment for it to finish before verifying.';
  }
  if (reason === 'transcript_step_running') {
    return 'Builder transcript still has an active running step; wait for it to finish before verifying.';
  }
  if (reason === 'fleet_build_running') {
    return `Remote fleet build (${build?.fleetJobId || 'job'}) is still running; wait for it to finish before verifying.`;
  }
  return 'Builder conversation is still running; wait for it to finish before verifying.';
}

/**
 * Synchronous check for active worktree locks, unfinished builder background tasks,
 * or in-flight remote fleet builds before manual verification runs Silent Flush.
 */
export function checkBuilderActiveForVerifySync(proposal, options = {}) {
  if (!proposal || proposal.status !== 'building' || !proposal.build) {
    return { active: false, reason: '', activeTaskIds: [], message: '' };
  }
  const build = proposal.build;

  // Always check worktree git index.lock first (covers both local builders and cross-process fleet collect),
  // unless caller explicitly passed `skipGitIndexLock: true` to verify non-lock builder activity first.
  if (options.skipGitIndexLock !== true && build.worktreePath && fs.existsSync(build.worktreePath)) {
    const lockCheck = inspectBuilderTranscriptActivity('', build.worktreePath, {
      ...options,
      idleSettleMs: 0,
    });
    if (lockCheck.busy) {
      return {
        active: true,
        reason: lockCheck.reason,
        ...(lockCheck.staleLock !== undefined ? { staleLock: Boolean(lockCheck.staleLock) } : {}),
        ...(typeof lockCheck.lockAgeMs === 'number' ? { lockAgeMs: lockCheck.lockAgeMs } : {}),
        ...(lockCheck.heldByProcess !== undefined
          ? { heldByProcess: Boolean(lockCheck.heldByProcess) }
          : {}),
        activeTaskIds: [],
        message: formatActiveBuilderGuardMessage(lockCheck.reason, build, lockCheck),
      };
    }
  }

  if (build.executor === 'fleet' && build.fleetJobId && !build.fleetCollectedAt) {
    const runState = String(build.builderRunState || '').trim().toUpperCase();
    // Treat any uncollected fleet build (queued, syncing, setup, running, done/collecting, etc.)
    // as active unless it has already reached a terminal failure/cancellation state.
    if (runState !== 'FLEET_FAILED' && runState !== 'FLEET_CANCELLED') {
      return {
        active: true,
        reason: 'fleet_build_running',
        runState: runState || 'FLEET_RUNNING',
        activeTaskIds: [],
        message: formatActiveBuilderGuardMessage('fleet_build_running', build),
      };
    }
    return { active: false, reason: '', activeTaskIds: [], message: '' };
  }

  const idleSettleMs = Math.max(0, Number(options.manualVerifyTaskSettleMs ?? 10_000));
  const activity = inspectBuilderTranscriptActivity(build.conversationId || '', build.worktreePath || '', {
    ...options,
    idleSettleMs,
    transcriptSettleMs:
      options.manualVerifyTranscriptSettleMs !== undefined
        ? Math.max(0, Number(options.manualVerifyTranscriptSettleMs))
        : 0,
  });
  if (activity.busy) {
    return {
      active: true,
      reason: activity.reason,
      ...(activity.staleLock !== undefined ? { staleLock: Boolean(activity.staleLock) } : {}),
      ...(typeof activity.lockAgeMs === 'number' ? { lockAgeMs: activity.lockAgeMs } : {}),
      ...(activity.heldByProcess !== undefined
        ? { heldByProcess: Boolean(activity.heldByProcess) }
        : {}),
      activeTaskIds: activity.activeTaskIds || [],
      message: formatActiveBuilderGuardMessage(activity.reason, build, activity),
    };
  }
  return { active: false, reason: '', activeTaskIds: [], message: '' };
}

/**
 * Async check for active local/fleet builders before manual verification runs Silent Flush.
 * Checks worktree git locks, unfinished transcript background tasks, and live conversation runState.
 * Note: uncollected fleet builds with live status polling are reconciled in `flushWorktreeForProposalAsync`.
 */
export async function checkBuilderActiveForVerifyAsync(proposal, options = {}) {
  const build = proposal?.build;
  if (!proposal || proposal.status !== 'building' || !build) {
    return { active: false, reason: '', activeTaskIds: [], message: '' };
  }

  // Always check git index.lock first (covers both local and fleet worktrees),
  // unless caller explicitly passed `skipGitIndexLock: true` to verify non-lock builder activity first.
  if (options.skipGitIndexLock !== true && build.worktreePath && fs.existsSync(build.worktreePath)) {
    const lockCheck = inspectBuilderTranscriptActivity('', build.worktreePath, {
      ...options,
      idleSettleMs: 0,
    });
    if (lockCheck.busy) {
      return {
        active: true,
        reason: lockCheck.reason,
        ...(lockCheck.staleLock !== undefined ? { staleLock: Boolean(lockCheck.staleLock) } : {}),
        ...(typeof lockCheck.lockAgeMs === 'number' ? { lockAgeMs: lockCheck.lockAgeMs } : {}),
        ...(lockCheck.heldByProcess !== undefined
          ? { heldByProcess: Boolean(lockCheck.heldByProcess) }
          : {}),
        activeTaskIds: [],
        message: formatActiveBuilderGuardMessage(lockCheck.reason, build, lockCheck),
      };
    }
  }

  if (build.executor === 'fleet') {
    return { active: false, reason: '', activeTaskIds: [], message: '' };
  }

  const syncCheck = checkBuilderActiveForVerifySync(proposal, options);
  if (syncCheck.active) return syncCheck;

  if (build.conversationId) {
    const convStatus = await checkConversationRunState(build.conversationId, options);
    if (convStatus.ok && convStatus.runState && convStatus.runState !== 'RUN_STATE_IDLE') {
      return {
        active: true,
        reason: 'builder_running',
        runState: convStatus.runState,
        activeTaskIds: [],
        message: formatActiveBuilderGuardMessage('builder_running', build),
      };
    }
  }
  return { active: false, reason: '', activeTaskIds: [], message: '' };
}

function maybeClearWorktreeIndexLockBeforeVerify(build, options = {}) {
  const worktreePath = build?.worktreePath || '';
  if (!worktreePath || !fs.existsSync(worktreePath) || !isSpeculativeWorktreePath(worktreePath)) {
    return { blocked: false, clearedStaleLock: false, activeCheck: null };
  }
  const explicitClear = options.clearStaleLock === true || options.force === true;
  if (!explicitClear && options.autoClearStaleLock === false) {
    return { blocked: false, clearedStaleLock: false, activeCheck: null };
  }
  const res = clearStaleWorktreeGitIndexLock(worktreePath, {
    ...options,
    forceClearUnheld: explicitClear,
  });
  if (explicitClear && res.existed && !res.cleared) {
    return {
      blocked: true,
      clearedStaleLock: false,
      activeCheck: {
        active: true,
        reason: 'git_index_locked',
        staleLock: false,
        lockAgeMs: res.lockAgeMs || 0,
        heldByProcess: Boolean(res.heldByProcess),
        activeTaskIds: [],
        message:
          res.reason ||
          formatActiveBuilderGuardMessage('git_index_locked', build, {
            heldByProcess: Boolean(res.heldByProcess),
          }),
      },
    };
  }
  return { blocked: false, clearedStaleLock: Boolean(res.cleared), activeCheck: null };
}

function buildActiveBuilderGuardResponse(state, config, statePath, proposalId, activeCheck, options) {
  let savedState = state;
  const idx = state.proposals.findIndex((p) => p.id === proposalId && p.status === 'building');
  let updatedProp = idx !== -1 ? state.proposals[idx] : state.proposals.find((p) => p.id === proposalId) || null;
  if (idx !== -1) {
    const curBuild = state.proposals[idx].build || {};
    const nextRunState = activeCheck.runState || curBuild.builderRunState || '';
    if (
      curBuild.autoVerifyDeferredReason !== activeCheck.reason ||
      (nextRunState && curBuild.builderRunState !== nextRunState)
    ) {
      const nextProposals = [...state.proposals];
      nextProposals[idx] = {
        ...state.proposals[idx],
        build: {
          ...curBuild,
          ...(nextRunState ? { builderRunState: nextRunState } : {}),
          autoVerifyDeferredReason: activeCheck.reason,
        },
      };
      savedState = writeState({ ...state, proposals: nextProposals }, statePath);
      updatedProp = savedState.proposals[idx];
    }
  }
  return {
    ok: false,
    code: 'BUILDER_ACTIVE',
    reason: activeCheck.reason,
    ...(activeCheck.staleLock !== undefined ? { staleLock: Boolean(activeCheck.staleLock) } : {}),
    ...(typeof activeCheck.lockAgeMs === 'number' ? { lockAgeMs: activeCheck.lockAgeMs } : {}),
    ...(activeCheck.heldByProcess !== undefined
      ? { heldByProcess: Boolean(activeCheck.heldByProcess) }
      : {}),
    activeTaskIds: activeCheck.activeTaskIds || [],
    ...(activeCheck.runState ? { runState: activeCheck.runState } : {}),
    error: activeCheck.message,
    proposal: updatedProp,
    state: savedState,
    view: buildViewPayload(savedState, config, options.env, authOpts(options)),
  };
}

function applyCrossReviewTokensToState(state, proposalId, tokensUsed, crossReview, nowIso) {
  const delta = Math.max(0, Math.round(Number(tokensUsed || 0)));
  const proposals = (state.proposals || []).map((p) => {
    if (!p || p.id !== proposalId) return p;
    const curBuild = p.build || {};
    return {
      ...p,
      build: {
        ...curBuild,
        ...(crossReview ? { crossReview } : {}),
        ...(delta > 0
          ? {
              crossReviewTokensUsed: Number(curBuild.crossReviewTokensUsed || 0) + delta,
              tokensUsed: Number(curBuild.tokensUsed || 0) + delta,
            }
          : {}),
      },
    };
  });
  return {
    ...state,
    updatedAt: nowIso || state.updatedAt,
    proposals,
    ...(delta > 0
      ? {
          dailyUsage: {
            ...state.dailyUsage,
            buildTokensUsed: Number(state.dailyUsage?.buildTokensUsed || 0) + delta,
            tokensUsed: Number(state.dailyUsage?.tokensUsed || 0) + delta,
          },
          stats: {
            ...state.stats,
            lifetimeAgyTokensUsed: Number(state.stats?.lifetimeAgyTokensUsed || 0) + delta,
            lifetimeTokensUsed: Number(state.stats?.lifetimeTokensUsed || 0) + delta,
          },
        }
      : {}),
  };
}

function applyCrossReviewGateSync(worktreePath, proposal, build, config, verification, options = {}) {
  if (!verification?.ok) return verification;
  const crCfg = normalizeCrossReviewConfig(config?.crossReview);
  const enforced = shouldEnforceCrossReviewGate(config, options, { worktreePath, proposal });
  const headCommit = String(verification.mergeReadiness?.headCommit || '').trim();
  const authorFamily = inferBuildAuthorFamily(proposal, build, config);
  const inspected = inspectWorktreeCrossReview(worktreePath, {
    headCommit,
    baseCommit: build?.baseCommit || '',
    authorFamily,
    launchedAt: build?.launchedAt,
    requireProductProof: crCfg.requireProductProof,
    globalLedgerPath: options.globalLedgerPath,
  });
  if (inspected.ok) {
    return {
      ...verification,
      crossReview: { ...inspected, source: inspected.source || 'builder' },
    };
  }
  if (!enforced) {
    return verification;
  }
  return {
    ...verification,
    ok: false,
    outcome: 'needs_attention',
    holdKind: inspected.holdKind || 'cross_review_required',
    reason: inspected.reason,
    flushed: false,
    crossReview: inspected,
  };
}

async function applyCrossReviewGateAsync(
  proposalId,
  worktreePath,
  proposal,
  build,
  config,
  verification,
  plan,
  options = {},
) {
  if (!verification?.ok) {
    return { verification, tokensUsed: 0 };
  }
  const crCfg = normalizeCrossReviewConfig(config?.crossReview);
  const enforced = shouldEnforceCrossReviewGate(config, options, { worktreePath, proposal });
  const headCommit = String(verification.mergeReadiness?.headCommit || '').trim();
  const authorFamily = inferBuildAuthorFamily(proposal, build, config);
  const authorModel = inferBuildAuthorModel(proposal, build, config);
  const inspected = inspectWorktreeCrossReview(worktreePath, {
    headCommit,
    baseCommit: build?.baseCommit || '',
    authorFamily,
    launchedAt: build?.launchedAt,
    requireProductProof: crCfg.requireProductProof,
    globalLedgerPath: options.globalLedgerPath,
  });

  if (inspected.ok && options.forceCrossReview !== true) {
    return {
      verification: {
        ...verification,
        crossReview: { ...inspected, source: inspected.source || 'builder' },
      },
      tokensUsed: 0,
    };
  }
  if (!enforced && options.forceCrossReview !== true) {
    return { verification, tokensUsed: 0 };
  }

  const shouldAutoRun =
    options.forceCrossReview === true ||
    (crCfg.autoRun !== false && options.autoRunCrossReview !== false);
  if (!shouldAutoRun) {
    return {
      verification: {
        ...verification,
        ok: false,
        outcome: 'needs_attention',
        holdKind: inspected.holdKind || 'cross_review_required',
        reason: inspected.reason,
        flushed: false,
        crossReview: inspected,
      },
      tokensUsed: 0,
    };
  }

  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const activeReviews = options.activeReviews instanceof Set ? options.activeReviews : null;
  const notifyReviewChange =
    typeof options.onReviewChange === 'function'
      ? () => {
          try {
            options.onReviewChange();
          } catch {
            // best-effort observer notification
          }
        }
      : null;

  const startedAt = (options.now instanceof Date ? options.now : new Date()).toISOString();
  activeReviews?.add(proposalId);
  await withStateMutationLock(statePath, () => {
    const cur = loadSyncedStateAndConfig({ statePath, userConfigPath, defaultsPath, now: options.now });
    const idx = cur.state.proposals.findIndex((p) => p.id === proposalId);
    if (idx === -1 || TERMINAL_STATUSES.has(cur.state.proposals[idx].status)) return;
    const nextProposals = [...cur.state.proposals];
    const prevBuild = nextProposals[idx].build || {};
    nextProposals[idx] = {
      ...nextProposals[idx],
      build: {
        ...prevBuild,
        crossReview: {
          ...(prevBuild.crossReview || {}),
          status: 'running',
          startedAt,
          authorFamily,
          authorModel,
          headCommit,
        },
      },
    };
    writeState({ ...cur.state, proposals: nextProposals }, statePath);
  });
  notifyReviewChange?.();

  const parentReviewId =
    options.parentReviewId ||
    ((inspected.status === 'rework_requested' || inspected.status === 'proof_missing') &&
    inspected.reviewId
      ? inspected.reviewId
      : build?.lastCrossReviewId || '');

  let runRes;
  try {
    runRes = await runWorktreeCrossReviewAsync(worktreePath, proposal, build, config, {
      ...options,
      authorFamily,
      authorModel,
      baseCommit: build?.baseCommit || '',
      headCommit,
      parentReviewId,
      testCmd: Array.isArray(plan?.commands) && plan.commands.length > 0 ? plan.commands[0] : '',
    });
  } finally {
    activeReviews?.delete(proposalId);
    notifyReviewChange?.();
  }

  const review = runRes.review || {
    ok: false,
    status: 'blocked',
    holdKind: 'cross_review_blocked',
    reason: runRes.error || 'Cross-model review failed.',
    authorFamily,
    authorModel,
    headCommit,
    source: 'runner',
  };

  if (runRes.ok && review.ok) {
    return {
      verification: {
        ...verification,
        crossReview: review,
      },
      tokensUsed: runRes.tokensUsed || 0,
    };
  }

  return {
    verification: {
      ...verification,
      ok: false,
      outcome: 'needs_attention',
      holdKind: review.holdKind || 'cross_review_blocked',
      reason: review.reason || runRes.error || 'Cross-model review did not approve this branch.',
      flushed: false,
      crossReview: review,
    },
    tokensUsed: runRes.tokensUsed || 0,
  };
}

/**
 * Verifies a proposal's isolated worktree via `verifyAndGateWorktree` (Silent Flush).
 * Updates proposal to `ready_branch` when green, keeps `building` on empty diff,
 * or marks `flushed_red` when failing/oversized.
 */
export function flushWorktreeForProposal(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }

  const proposal = state.proposals[idx];
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  const build = proposal.build;
  if (!build || !build.worktreePath) {
    return {
      ok: false,
      code: 'NO_WORKTREE',
      error: `Proposal "${proposalId}" has no isolated worktree to verify.`,
    };
  }

  // Check non-lock builder/task/fleet activity FIRST so `clearStaleLock` can never unlink
  // `index.lock` while a builder or background task is actively running.
  if (options.guardActiveBuilder === true && options.force !== true) {
    const nonLockCheck = checkBuilderActiveForVerifySync(proposal, {
      ...options,
      skipGitIndexLock: true,
    });
    if (nonLockCheck.active) {
      return buildActiveBuilderGuardResponse(state, config, statePath, proposalId, nonLockCheck, options);
    }
  }

  const lockAttempt = maybeClearWorktreeIndexLockBeforeVerify(build, options);
  if (lockAttempt.blocked) {
    return buildActiveBuilderGuardResponse(
      state,
      config,
      statePath,
      proposalId,
      lockAttempt.activeCheck,
      options,
    );
  }
  const clearedStaleLock = lockAttempt.clearedStaleLock;

  if (options.guardActiveBuilder === true && options.force !== true) {
    const activeCheck = checkBuilderActiveForVerifySync(proposal, options);
    if (activeCheck.active) {
      return buildActiveBuilderGuardResponse(state, config, statePath, proposalId, activeCheck, options);
    }
  }

  if (!fs.existsSync(build.worktreePath)) {
    const mergedCheck = detectAlreadyMergedSpecBranch(
      build.repoRoot || proposal.repoPath,
      build.branch,
      build.baseBranch,
      build.baseCommit,
      proposal.title,
      { headCommit: build.headCommit },
    );
    if (mergedCheck.merged) {
      const now = options.now instanceof Date ? options.now : new Date();
      const maxDiffLines = normalizeMaxDiffLines(options.maxDiffLines, config.budget?.maxDiffLines ?? 250);
      const synced = syncBuildTranscriptTokens(state, proposalId, options);
      const rec = reconcileExternallyMergedProposalInState(synced.state, proposalId, mergedCheck, now);
      const saved = rec.reconciled ? writeState(rec.state, statePath) : synced.state;
      const updated = saved.proposals.find((p) => p.id === proposalId) || proposal;
      return {
        ok: true,
        outcome: 'adopted',
        alreadyMergedExternally: true,
        verification: {
          ok: true,
          outcome: 'adopted',
          reason: rec.verifyReason,
          diffLines: 0,
          maxDiffLines,
          flushed: false,
        },
        proposal: updated,
        state: saved,
        view: buildViewPayload(saved, config, options.env, authOpts(options)),
      };
    }
  }

  const worktreeChangedFiles = listWorktreeChangedFiles(build.worktreePath, build.baseCommit || '');
  const effectiveTargetFiles = Array.from(
    new Set([...(Array.isArray(proposal.files) ? proposal.files : []), ...worktreeChangedFiles]),
  );
  const plan =
    options.testCommand !== undefined
      ? {
          commands: options.testCommand ? [options.testCommand] : [],
          uncoveredTestFiles: [],
        }
      : resolveVerificationPlan(
          build.repoRoot || proposal.repoPath,
          proposal.testHint,
          proposal.targetedTestCommand,
          effectiveTargetFiles,
          build.worktreePath,
          worktreeChangedFiles,
        );
  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const maxDiffLines = resolveProposalMaxDiffLines(proposal, options);
  const verification = verifyAndGateWorktree(build.worktreePath, {
    maxDiffLines,
    ideaSize,
    testCommands: plan.commands,
    uncoveredTestFiles: plan.uncoveredTestFiles,
    baseCommit: build.baseCommit,
    baseBranch: build.baseBranch,
    repoRoot: build.repoRoot || proposal.repoPath,
    branch: build.branch,
    commitTitle: proposal.title,
    targetFiles: Array.isArray(proposal.files) ? proposal.files : [],
    autoCommit: options.autoCommit,
    testTimeoutMs: options.testTimeoutMs,
    allowEmptyDiff: options.allowEmptyDiff,
    astRiskGate: options.astRiskGate ?? config.budget?.astRiskGate,
    ignoreAstRiskCap: options.ignoreAstRiskCap === true,
    ignoreDiffCap: options.ignoreDiffCap === true,
    ignoreUncoveredTests: options.ignoreUncoveredTests === true,
    preserveOnFailure:
      options.preserveOnFailure ?? (config.budget?.preserveOnVerificationFailure !== false),
    env: options.env,
  });

  const synced = syncBuildTranscriptTokens(state, proposalId, options);
  const syncedState = synced.state;
  const syncedProp = synced.proposal || proposal;
  const syncedBuild = syncedProp.build || build;
  const gatedVerification = applyCrossReviewGateSync(
    build.worktreePath,
    syncedProp,
    syncedBuild,
    config,
    verification,
    options,
  );
  if (gatedVerification.outcome === 'empty_diff' && synced.changed) {
    writeState(syncedState, statePath);
  }
  const finalized = finalizeProposalVerification(
    syncedState,
    config,
    statePath,
    proposalId,
    idx,
    syncedProp,
    syncedBuild,
    gatedVerification,
    options,
  );
  return clearedStaleLock ? { ...finalized, clearedStaleLock: true } : finalized;
}

/**
 * Non-blocking async version of `flushWorktreeForProposal` used by the HTTP sidecar server.
 */
export async function flushWorktreeForProposalAsync(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }

  const proposal = state.proposals[idx];
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  const build = proposal.build;
  if (!build || !build.worktreePath) {
    return {
      ok: false,
      code: 'NO_WORKTREE',
      error: `Proposal "${proposalId}" has no isolated worktree to verify.`,
    };
  }

  const guardActive = options.guardActiveBuilder === true && options.force !== true;
  // 1. Check non-lock builder/task activity FIRST so `clearStaleLock` never unlinks `index.lock`
  //    while a local builder conversation or background task is actively running.
  if (guardActive) {
    const nonLockCheck = await checkBuilderActiveForVerifyAsync(proposal, {
      ...options,
      skipGitIndexLock: true,
    });
    if (nonLockCheck.active) {
      return withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig(options);
        return buildActiveBuilderGuardResponse(
          fresh.state,
          fresh.config,
          fresh.statePath,
          proposalId,
          nonLockCheck,
          options,
        );
      });
    }
  }

  const isUncollectedFleet = Boolean(
    build.executor === 'fleet' && build.fleetJobId && !build.fleetCollectedAt,
  );
  let clearedStaleLock = false;
  if (!isUncollectedFleet) {
    const lockAttempt = maybeClearWorktreeIndexLockBeforeVerify(build, options);
    if (lockAttempt.blocked) {
      return withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig(options);
        return buildActiveBuilderGuardResponse(
          fresh.state,
          fresh.config,
          fresh.statePath,
          proposalId,
          lockAttempt.activeCheck,
          options,
        );
      });
    }
    clearedStaleLock = lockAttempt.clearedStaleLock;

    if (guardActive) {
      const activeCheck = await checkBuilderActiveForVerifyAsync(proposal, options);
      if (activeCheck.active) {
        return withStateMutationLock(statePath, () => {
          const fresh = loadSyncedStateAndConfig(options);
          return buildActiveBuilderGuardResponse(
            fresh.state,
            fresh.config,
            fresh.statePath,
            proposalId,
            activeCheck,
            options,
          );
        });
      }
    }
  }

  const ideaSize = normalizeIdeaSize(proposal.ideaSize) || inferIdeaSize(proposal);
  const maxDiffLines = resolveProposalMaxDiffLines(proposal, options);
  let activeBuild = build;
  let collectedRemoteNow = false;
  if (
    activeBuild.executor === 'fleet' &&
    activeBuild.fleetJobId &&
    !activeBuild.fleetCollectedAt
  ) {
    const now = options.now instanceof Date ? options.now : new Date();
    const fleetStatus = await pollFleetBuildStatus(activeBuild, config.executor, options);
    const workerSuffix = activeBuild.fleetWorker ? ` on ${activeBuild.fleetWorker}` : '';
    if (!fleetStatus.ok) {
      if (guardActive) {
        const storedRunState = String(activeBuild.builderRunState || '').trim().toUpperCase();
        if (storedRunState !== 'FLEET_FAILED' && storedRunState !== 'FLEET_CANCELLED') {
          const activeCheck = {
            active: true,
            reason: 'fleet_build_running',
            runState: storedRunState || 'FLEET_RUNNING',
            activeTaskIds: [],
            message: `Remote fleet build (${activeBuild.fleetJobId}${workerSuffix}) is still active or unreachable (${fleetStatus.error || 'status check failed'}); wait for it to finish before verifying.`,
          };
          return withStateMutationLock(statePath, () => {
            const fresh = loadSyncedStateAndConfig(options);
            return buildActiveBuilderGuardResponse(
              fresh.state,
              fresh.config,
              fresh.statePath,
              proposalId,
              activeCheck,
              options,
            );
          });
        }
      }
      return {
        ok: false,
        outcome: 'needs_attention',
        verification: {
          ok: false,
          outcome: 'needs_attention',
          reason: `Could not check remote fleet build ${activeBuild.fleetJobId}${workerSuffix}: ${fleetStatus.error || 'status check failed'}.`,
          diffLines: 0,
          maxDiffLines,
          flushed: false,
        },
        proposal,
        state,
        view: buildViewPayload(state, config, options.env, authOpts(options)),
      };
    }
    if (fleetStatus.status === 'failed' || fleetStatus.status === 'cancelled') {
      await cleanupFleetBuild(activeBuild, config.executor, options);
      const reason =
        fleetStatus.error ||
        `Remote fleet job ${activeBuild.fleetJobId} ended with status ${fleetStatus.status}.`;
      let savedState = state;
      await withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig(options);
        const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
        if (curIdx === -1 || TERMINAL_STATUSES.has(fresh.state.proposals[curIdx].status)) {
          savedState = fresh.state;
          return;
        }
        const resolved = resolveProposalOutcome(fresh.state, proposalId, 'flushed_red', {
          reason,
          now,
        });
        const flushedProposals = resolved.state.proposals.map((p) =>
          p.id === proposalId
            ? {
                ...p,
                build: {
                  ...(p.build || {}),
                  flushedAt: now.toISOString(),
                  builderRunState: `FLEET_${String(fleetStatus.status).toUpperCase()}`,
                  verifyReason: reason,
                  autoVerifyDeferredReason: '',
                },
              }
            : p,
        );
        savedState = writeState({ ...resolved.state, proposals: flushedProposals }, statePath);
      });
      if (isSpeculativeWorktreePath(activeBuild.worktreePath)) {
        removeSpeculativeWorktree(
          activeBuild.repoRoot || proposal.repoPath,
          activeBuild.worktreePath,
          activeBuild.branch,
        );
      }
      const updatedProp = savedState.proposals.find((p) => p.id === proposalId) || proposal;
      return {
        ok: false,
        outcome: 'flushed_red',
        verification: {
          ok: false,
          outcome: 'flushed_red',
          reason,
          diffLines: 0,
          maxDiffLines,
          flushed: true,
        },
        proposal: updatedProp,
        state: savedState,
        view: buildViewPayload(savedState, config, options.env, authOpts(options)),
      };
    }
    if (fleetStatus.status !== 'done') {
      const statusPhrase =
        fleetStatus.status === 'setup' ? 'setting up' : fleetStatus.status || 'running';
      if (guardActive) {
        const activeState = `FLEET_${String(fleetStatus.status || 'running').toUpperCase()}`;
        const activeCheck = {
          active: true,
          reason: 'fleet_build_running',
          runState: activeState,
          activeTaskIds: [],
          message: `Remote fleet build ${activeBuild.fleetJobId}${workerSuffix} is still ${statusPhrase}; wait for it to finish before verifying.`,
        };
        return withStateMutationLock(statePath, () => {
          const fresh = loadSyncedStateAndConfig(options);
          return buildActiveBuilderGuardResponse(
            fresh.state,
            fresh.config,
            fresh.statePath,
            proposalId,
            activeCheck,
            options,
          );
        });
      }
      return {
        ok: false,
        outcome: 'empty_diff',
        verification: {
          ok: false,
          outcome: 'empty_diff',
          reason: `Remote fleet build ${activeBuild.fleetJobId}${workerSuffix} is still ${statusPhrase}. Wait for it to finish before verifying.`,
          diffLines: 0,
          maxDiffLines,
          flushed: false,
        },
        proposal,
        state,
        view: buildViewPayload(state, config, options.env, authOpts(options)),
      };
    }
    // Fleet job is now `done`; run lock guard/recovery before collecting into the local worktree.
    const fleetLockAttempt = maybeClearWorktreeIndexLockBeforeVerify(activeBuild, options);
    if (fleetLockAttempt.blocked) {
      return withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig(options);
        return buildActiveBuilderGuardResponse(
          fresh.state,
          fresh.config,
          fresh.statePath,
          proposalId,
          fleetLockAttempt.activeCheck,
          options,
        );
      });
    }
    if (fleetLockAttempt.clearedStaleLock) clearedStaleLock = true;
    if (guardActive) {
      const fleetPostLockCheck = await checkBuilderActiveForVerifyAsync(proposal, options);
      if (fleetPostLockCheck.active) {
        return withStateMutationLock(statePath, () => {
          const fresh = loadSyncedStateAndConfig(options);
          return buildActiveBuilderGuardResponse(
            fresh.state,
            fresh.config,
            fresh.statePath,
            proposalId,
            fleetPostLockCheck,
            options,
          );
        });
      }
    }
    const colRes = await collectFleetBuildIntoWorktree(activeBuild, config.executor, options);
    if (!colRes.ok) {
      const reason = `Failed to collect remote fleet build ${activeBuild.fleetJobId}${workerSuffix}: ${colRes.error || 'collect failed'}.`;
      return {
        ok: false,
        outcome: 'needs_attention',
        verification: {
          ok: false,
          outcome: 'needs_attention',
          reason,
          diffLines: 0,
          maxDiffLines,
          flushed: false,
        },
        proposal,
        state,
        view: buildViewPayload(state, config, options.env, authOpts(options)),
      };
    }
    await withStateMutationLock(statePath, () => {
      const fresh = loadSyncedStateAndConfig(options);
      const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId && p.status === 'building');
      if (curIdx === -1) return;
      const nextProposals = [...fresh.state.proposals];
      nextProposals[curIdx] = {
        ...nextProposals[curIdx],
        build: {
          ...(nextProposals[curIdx].build || {}),
          fleetCollectedAt: now.toISOString(),
          fleetCollectAttempts: 0,
          ...(colRes.headSha ? { fleetHeadSha: colRes.headSha } : {}),
          fleetRemoteRetained: colRes.remoteRetained === true,
          ...(colRes.cleanedRemote ? { fleetRemoteCleanedAt: now.toISOString() } : {}),
          ...(fleetStatus.turnCount > 0 ? { fleetTurnCount: fleetStatus.turnCount } : {}),
          ...(Array.isArray(fleetStatus.recentSteps) && fleetStatus.recentSteps.length > 0
            ? { fleetRecentSteps: fleetStatus.recentSteps.slice(-12) }
            : {}),
          ...(fleetStatus.diffStat ? { fleetDiffStat: fleetStatus.diffStat.slice(0, 1500) } : {}),
          builderRunState: 'FLEET_DONE',
        },
      };
      writeState({ ...fresh.state, proposals: nextProposals }, statePath);
    });
    activeBuild = {
      ...activeBuild,
      fleetCollectedAt: now.toISOString(),
      ...(colRes.headSha ? { fleetHeadSha: colRes.headSha } : {}),
      fleetRemoteRetained: colRes.remoteRetained === true,
      ...(colRes.cleanedRemote ? { fleetRemoteCleanedAt: now.toISOString() } : {}),
      builderRunState: 'FLEET_DONE',
    };
    collectedRemoteNow = true;
  }

  if (!fs.existsSync(activeBuild.worktreePath)) {
    const mergedCheck = detectAlreadyMergedSpecBranch(
      activeBuild.repoRoot || proposal.repoPath,
      activeBuild.branch,
      activeBuild.baseBranch,
      activeBuild.baseCommit,
      proposal.title,
      { headCommit: activeBuild.headCommit },
    );
    if (mergedCheck.merged) {
      const now = options.now instanceof Date ? options.now : new Date();
      return withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig(options);
        const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
        if (curIdx === -1) {
          return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
        }
        const curProp = fresh.state.proposals[curIdx];
        if (TERMINAL_STATUSES.has(curProp.status)) {
          return {
            ok: false,
            code: 'ALREADY_RESOLVED',
            error: `Proposal "${proposalId}" is already ${curProp.status}.`,
          };
        }
        const synced = syncBuildTranscriptTokens(fresh.state, proposalId, options);
        const rec = reconcileExternallyMergedProposalInState(synced.state, proposalId, mergedCheck, now);
        const saved = rec.reconciled ? writeState(rec.state, fresh.statePath) : synced.state;
        const updated = saved.proposals.find((p) => p.id === proposalId) || curProp;
        return {
          ok: true,
          outcome: 'adopted',
          alreadyMergedExternally: true,
          verification: {
            ok: true,
            outcome: 'adopted',
            reason: rec.verifyReason,
            diffLines: 0,
            maxDiffLines,
            flushed: false,
          },
          proposal: updated,
          state: saved,
          view: buildViewPayload(saved, fresh.config, options.env, authOpts(options)),
        };
      });
    }
  }

  const worktreeChangedFiles = listWorktreeChangedFiles(activeBuild.worktreePath, activeBuild.baseCommit || '');
  const effectiveTargetFiles = Array.from(
    new Set([...(Array.isArray(proposal.files) ? proposal.files : []), ...worktreeChangedFiles]),
  );
  const plan =
    options.testCommand !== undefined
      ? {
          commands: options.testCommand ? [options.testCommand] : [],
          uncoveredTestFiles: [],
        }
      : resolveVerificationPlan(
          activeBuild.repoRoot || proposal.repoPath,
          proposal.testHint,
          proposal.targetedTestCommand,
          effectiveTargetFiles,
          activeBuild.worktreePath,
          worktreeChangedFiles,
        );
  const verification = await verifyAndGateWorktreeAsync(activeBuild.worktreePath, {
    maxDiffLines,
    ideaSize,
    testCommands: plan.commands,
    uncoveredTestFiles: plan.uncoveredTestFiles,
    baseCommit: activeBuild.baseCommit,
    baseBranch: activeBuild.baseBranch,
    repoRoot: activeBuild.repoRoot || proposal.repoPath,
    branch: activeBuild.branch,
    commitTitle: proposal.title,
    targetFiles: Array.isArray(proposal.files) ? proposal.files : [],
    autoCommit: options.autoCommit,
    testTimeoutMs: options.testTimeoutMs,
    allowEmptyDiff: options.allowEmptyDiff,
    astRiskGate: options.astRiskGate ?? config.budget?.astRiskGate,
    ignoreAstRiskCap: options.ignoreAstRiskCap === true,
    ignoreDiffCap: options.ignoreDiffCap === true,
    ignoreUncoveredTests: options.ignoreUncoveredTests === true,
    preserveOnFailure:
      options.preserveOnFailure ?? (config.budget?.preserveOnVerificationFailure !== false),
    env: options.env,
  });

  let crossReviewTokensUsed = 0;
  let postReviewVerification = verification;
  if (verification.ok) {
    const crGate = await applyCrossReviewGateAsync(
      proposalId,
      activeBuild.worktreePath,
      proposal,
      activeBuild,
      config,
      verification,
      plan,
      options,
    );
    postReviewVerification = crGate.verification;
    crossReviewTokensUsed = crGate.tokensUsed || 0;
  }

  // Re-read latest state in case concurrent actions happened while tests or cross-review ran
  const fresh = loadSyncedStateAndConfig(options);
  const freshIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
  if (freshIdx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  const freshProp = fresh.state.proposals[freshIdx];
  if (TERMINAL_STATUSES.has(freshProp.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${freshProp.status}.`,
    };
  }
  const synced = syncBuildTranscriptTokens(fresh.state, proposalId, options);
  const nowIsoForCr = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const stateWithCrTokens =
    crossReviewTokensUsed > 0 || postReviewVerification.crossReview
      ? applyCrossReviewTokensToState(
          synced.state,
          proposalId,
          crossReviewTokensUsed,
          postReviewVerification.crossReview,
          nowIsoForCr,
        )
      : synced.state;
  const syncedState = stateWithCrTokens;
  const syncedProp = syncedState.proposals.find((p) => p.id === proposalId) || synced.proposal || freshProp;
  const syncedBuild = syncedProp.build || activeBuild;
  let effectiveVerification = postReviewVerification;
  let syncedBuildForFinalize = syncedBuild;
  if (collectedRemoteNow && postReviewVerification.outcome === 'empty_diff') {
    const remoteEmptyReason = `Remote fleet job ${activeBuild.fleetJobId} finished with no code changes; flushed worktree.`;
    let remoteCleanedOk = Boolean(activeBuild.fleetRemoteCleanedAt);
    if (activeBuild.fleetRemoteRetained) {
      const cleanRes = await cleanupFleetBuild(activeBuild, config.executor, options);
      remoteCleanedOk = Boolean(cleanRes?.ok);
    }
    if (remoteCleanedOk) {
      syncedBuildForFinalize = {
        ...syncedBuild,
        fleetRemoteRetained: false,
        fleetRemoteCleanedAt: nowIsoForCr,
      };
    }
    if (isSpeculativeWorktreePath(activeBuild.worktreePath)) {
      removeSpeculativeWorktree(
        activeBuild.repoRoot || proposal.repoPath,
        activeBuild.worktreePath,
        activeBuild.branch,
      );
    }
    effectiveVerification = {
      ...postReviewVerification,
      ok: false,
      outcome: 'flushed_red',
      reason: remoteEmptyReason,
      flushed: true,
    };
  }
  if (effectiveVerification.outcome === 'empty_diff' && (synced.changed || crossReviewTokensUsed > 0)) {
    writeState(syncedState, fresh.statePath);
  }
  const finalized = finalizeProposalVerification(
    syncedState,
    fresh.config,
    fresh.statePath,
    proposalId,
    freshIdx,
    syncedProp,
    syncedBuildForFinalize,
    effectiveVerification,
    options,
  );

  // Bounded automatic rework dispatch when cross-model review returns REWORK_REQUESTED.
  const crCfg = normalizeCrossReviewConfig(fresh.config?.crossReview);
  const priorReworkAttempts = Math.max(0, Number(syncedBuild.crossReviewReworkAttempts || 0));
  const canDispatchFleetRework = Boolean(
    activeBuild.executor === 'fleet' &&
      normalizeExecutorConfig(fresh.config?.executor).mode !== 'local',
  );
  if (
    finalized.outcome === 'needs_attention' &&
    effectiveVerification.holdKind === 'cross_review_rework' &&
    options.autoRework !== false &&
    crCfg.maxAutoReworkRounds > 0 &&
    priorReworkAttempts < crCfg.maxAutoReworkRounds &&
    (resolveAntigravityLsCredentials(options, { allowExplicitFlag: true }).allowed || canDispatchFleetRework)
  ) {
    const curBudget = getBudgetSnapshot(finalized.state, fresh.config, {
      now: options.now || new Date(),
    });
    if (!curBudget.tokenLimitReached) {
      const reworkInstructions = buildCrossReviewReworkInstructions(
        effectiveVerification.crossReview,
        {
          worktreePath: activeBuild.worktreePath,
          branch: activeBuild.branch,
          baseCommit: activeBuild.baseCommit,
        },
        fresh.config,
      );
      const reworkRes = await resumeSpeculativeBuild(proposalId, {
        ...options,
        force: true,
        instructions: reworkInstructions,
        _isCrossReviewRework: true,
      });
      if (reworkRes.ok && reworkRes.dispatched) {
        const nextAttempts = priorReworkAttempts + 1;
        let savedReworkState = reworkRes.state;
        await withStateMutationLock(fresh.statePath, () => {
          const after = loadSyncedStateAndConfig(options);
          const idxAfter = after.state.proposals.findIndex((p) => p.id === proposalId);
          if (idxAfter === -1) return;
          const nextProposals = [...after.state.proposals];
          nextProposals[idxAfter] = {
            ...nextProposals[idxAfter],
            build: {
              ...(nextProposals[idxAfter].build || {}),
              crossReviewReworkAttempts: nextAttempts,
              lastCrossReviewId:
                effectiveVerification.crossReview?.reviewId ||
                nextProposals[idxAfter].build?.lastCrossReviewId ||
                '',
              crossReview: effectiveVerification.crossReview,
            },
          };
          savedReworkState = writeState({ ...after.state, proposals: nextProposals }, fresh.statePath);
        });
        const updatedProp =
          savedReworkState.proposals.find((p) => p.id === proposalId) || reworkRes.proposal;
        return {
          ok: false,
          outcome: 'rework_dispatched',
          reworkRound: nextAttempts,
          maxAutoReworkRounds: crCfg.maxAutoReworkRounds,
          conversationId: reworkRes.conversationId || '',
          crossReview: effectiveVerification.crossReview,
          verification: effectiveVerification,
          proposal: updatedProp,
          state: savedReworkState,
          view: buildViewPayload(savedReworkState, fresh.config, options.env, authOpts(options)),
        };
      }
    }
  }

  return clearedStaleLock ? { ...finalized, clearedStaleLock: true } : finalized;
}

/**
 * Explicitly runs (or re-runs) an opposite-family cross-model review on a `building`
 * or `ready_branch` speculative worktree. On `building` proposals with `verifyAfter !== false`,
 * delegates through `flushWorktreeForProposalAsync` so tests, clean commit, cross-review,
 * and promotion run atomically. On `ready_branch` proposals, runs `cross-review.mjs` directly
 * and demotes back to `building` (`needs_attention`) if the verdict is not APPROVED.
 */
export async function runCrossReviewForProposal(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const idx = state.proposals.findIndex((p) => p.id === proposalId);
  if (idx === -1) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  const proposal = state.proposals[idx];
  if (TERMINAL_STATUSES.has(proposal.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${proposal.status}.`,
    };
  }
  const build = proposal.build;
  if (!build || !build.worktreePath) {
    return {
      ok: false,
      code: 'NO_WORKTREE',
      error: `Proposal "${proposalId}" has no isolated worktree to review.`,
    };
  }
  if (!fs.existsSync(build.worktreePath)) {
    return {
      ok: false,
      code: 'NO_WORKTREE',
      error: `Worktree does not exist: ${build.worktreePath}`,
    };
  }

  if (proposal.status === 'building' && options.verifyAfter !== false) {
    let reuseIgnoreAstRiskCap = false;
    let reuseIgnoreDiffCap = false;
    let reuseIgnoreUncoveredTests = false;
    const savedOverride = build.acceptedCapOverride;
    if (
      isCrossReviewHoldKind(build.holdKind) &&
      savedOverride &&
      typeof savedOverride.commit === 'string' &&
      savedOverride.commit.trim()
    ) {
      const liveHeadRes = runGitSpawn(build.worktreePath, ['rev-parse', 'HEAD']);
      const liveHead = liveHeadRes.status === 0 ? String(liveHeadRes.stdout || '').trim() : '';
      const snap = snapshotWorktreeDirtyState(build.worktreePath);
      const hasDirtyCodeEdits =
        !snap.ok ||
        snap.allEntries.some((entry) => {
          const norm = normalizeRelRepoPath(entry.path);
          return (
            Boolean(norm) &&
            norm !== BRIEF_FILENAME &&
            norm !== '.cross-reviews' &&
            !norm.startsWith('.cross-reviews/')
          );
        });
      if (liveHead && liveHead === savedOverride.commit.trim() && !hasDirtyCodeEdits) {
        reuseIgnoreAstRiskCap = savedOverride.ignoreAstRiskCap === true;
        reuseIgnoreDiffCap = savedOverride.ignoreDiffCap === true;
        reuseIgnoreUncoveredTests = savedOverride.ignoreUncoveredTests === true;
      }
    }
    return flushWorktreeForProposalAsync(proposalId, {
      ...options,
      requireCrossReview: true,
      autoRunCrossReview: true,
      forceCrossReview: options.forceCrossReview !== false,
      autoRework: options.autoRework ?? false,
      ...(options.ignoreAstRiskCap === undefined && reuseIgnoreAstRiskCap
        ? { ignoreAstRiskCap: true }
        : {}),
      ...(options.ignoreDiffCap === undefined && reuseIgnoreDiffCap
        ? { ignoreDiffCap: true }
        : {}),
      ...(options.ignoreUncoveredTests === undefined && reuseIgnoreUncoveredTests
        ? { ignoreUncoveredTests: true }
        : {}),
    });
  }

  if (options.guardActiveBuilder === true && options.force !== true) {
    const nonLockReviewCheck = await checkBuilderActiveForVerifyAsync(proposal, {
      ...options,
      skipGitIndexLock: true,
    });
    if (nonLockReviewCheck.active) {
      return withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig(options);
        return buildActiveBuilderGuardResponse(
          fresh.state,
          fresh.config,
          fresh.statePath,
          proposalId,
          nonLockReviewCheck,
          options,
        );
      });
    }
  }

  const reviewLockAttempt = maybeClearWorktreeIndexLockBeforeVerify(build, options);
  if (reviewLockAttempt.blocked) {
    return withStateMutationLock(statePath, () => {
      const fresh = loadSyncedStateAndConfig(options);
      return buildActiveBuilderGuardResponse(
        fresh.state,
        fresh.config,
        fresh.statePath,
        proposalId,
        reviewLockAttempt.activeCheck,
        options,
      );
    });
  }

  if (options.guardActiveBuilder === true && options.force !== true) {
    const activeCheck = await checkBuilderActiveForVerifyAsync(proposal, options);
    if (activeCheck.active) {
      return withStateMutationLock(statePath, () => {
        const fresh = loadSyncedStateAndConfig(options);
        return buildActiveBuilderGuardResponse(
          fresh.state,
          fresh.config,
          fresh.statePath,
          proposalId,
          activeCheck,
          options,
        );
      });
    }
  }

  const headRes = runGitSpawn(build.worktreePath, ['rev-parse', 'HEAD']);
  const headCommit =
    headRes.status === 0
      ? String(headRes.stdout || '').trim()
      : String(build.mergeReadiness?.headCommit || '').trim();
  const worktreeChangedFiles = listWorktreeChangedFiles(build.worktreePath, build.baseCommit || '');
  const effectiveTargetFiles = Array.from(
    new Set([...(Array.isArray(proposal.files) ? proposal.files : []), ...worktreeChangedFiles]),
  );
  const plan = resolveVerificationPlan(
    build.repoRoot || proposal.repoPath,
    proposal.testHint,
    proposal.targetedTestCommand,
    effectiveTargetFiles,
    build.worktreePath,
    worktreeChangedFiles,
  );

  const syntheticVer = {
    ok: true,
    diffLines: Number(build.diffLines || 0),
    testExitCode: build.testExitCode ?? 0,
    mergeReadiness: {
      ...(build.mergeReadiness || {}),
      headCommit,
    },
  };
  const crGate = await applyCrossReviewGateAsync(
    proposalId,
    build.worktreePath,
    proposal,
    build,
    config,
    syntheticVer,
    plan,
    {
      ...options,
      requireCrossReview: true,
      autoRunCrossReview: true,
      forceCrossReview: true,
    },
  );
  const review = crGate.verification.crossReview;
  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();

  return withStateMutationLock(statePath, () => {
    const fresh = loadSyncedStateAndConfig(options);
    const curIdx = fresh.state.proposals.findIndex((p) => p.id === proposalId);
    if (curIdx === -1) {
      return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
    }
    const curProp = fresh.state.proposals[curIdx];
    if (TERMINAL_STATUSES.has(curProp.status)) {
      return {
        ok: false,
        code: 'ALREADY_RESOLVED',
        error: `Proposal "${proposalId}" is already ${curProp.status}.`,
      };
    }
    let nextState = applyCrossReviewTokensToState(
      fresh.state,
      proposalId,
      crGate.tokensUsed || 0,
      review,
      nowIso,
    );
    const nextProposals = nextState.proposals.map((p) => {
      if (p.id !== proposalId) return p;
      const prevBuild = p.build || {};
      if (review?.ok) {
        return {
          ...p,
          updatedAt: nowIso,
          build: {
            ...prevBuild,
            crossReview: review,
            ...(isCrossReviewHoldKind(prevBuild.holdKind)
              ? { holdKind: '', autoVerifyStatus: '', verifyReason: review.reason || '' }
              : {}),
          },
        };
      }
      return {
        ...p,
        status: 'building',
        updatedAt: nowIso,
        build: {
          ...prevBuild,
          crossReview: review,
          autoVerifyStatus: 'needs_attention',
          autoVerifyDeferredReason: '',
          holdKind: review?.holdKind || 'cross_review_blocked',
          lastVerifyOutcome: 'needs_attention',
          lastVerifyAt: nowIso,
          verifyReason: review?.reason || 'Cross-model review did not approve this branch.',
        },
      };
    });
    const saved = writeState({ ...nextState, proposals: nextProposals }, statePath);
    const updatedProp = saved.proposals.find((p) => p.id === proposalId) || curProp;
    return {
      ok: Boolean(review?.ok),
      outcome: review?.ok ? updatedProp.status : 'needs_attention',
      crossReview: review,
      tokensUsed: crGate.tokensUsed || 0,
      proposal: updatedProp,
      state: saved,
      view: buildViewPayload(saved, fresh.config, options.env, authOpts(options)),
    };
  });
}

function canonicalPath(targetPath) {
  if (!targetPath) return '';
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function findBranchWorktreePath(repoRoot, branchName) {
  const cleanBranch = String(branchName || '').trim().replace(/^refs\/heads\//, '');
  if (!repoRoot || !cleanBranch) return '';
  const wtRes = runGitSpawn(repoRoot, ['worktree', 'list', '--porcelain']);
  if (wtRes.status !== 0 || !wtRes.stdout) return '';
  const targetRef = `refs/heads/${cleanBranch}`;
  let currentPath = '';
  for (const rawLine of String(wtRes.stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      currentPath = '';
      continue;
    }
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length).trim();
    } else if (line.startsWith('branch ') && currentPath) {
      const ref = line.slice('branch '.length).trim();
      if (ref === targetRef) return currentPath;
    }
  }
  return '';
}

/**
 * Merges a verified `spec/*` branch into `targetBranch`.
 * - When `targetBranch` is checked out in `repoRoot`, runs a real `git merge --no-ff` after
 *   verifying no staged changes or overlapping dirty edits exist (aborting on failure).
 * - When `targetBranch` is not checked out in any worktree, performs an atomic plumbing merge
 *   (`git merge-tree --write-tree` + `commit-tree` + CAS `update-ref`) without disturbing the
 *   primary checkout (note: plumbing merges bypass working-tree git hooks).
 * - Refuses to merge if `expectedHead` no longer matches `refs/heads/<branch>` (`CHECKS_STALE`)
 *   or if `targetBranch` is missing/unknown (`MERGE_BLOCKED`).
 */
function mergeSpeculativeBranchIntoTarget(repoRoot, branch, targetBranch, options = {}) {
  const cleanBranch = String(branch || '').trim().replace(/^refs\/heads\//, '');
  if (!repoRoot || !fs.existsSync(repoRoot)) {
    return {
      ok: false,
      code: 'MERGE_BLOCKED',
      error: `Repository path does not exist: ${repoRoot || '(empty)'}`,
    };
  }
  const cleanTarget = String(targetBranch || '').trim().replace(/^refs\/heads\//, '');
  if (!cleanTarget || cleanTarget === 'HEAD') {
    return {
      ok: false,
      code: 'MERGE_BLOCKED',
      error: 'Cannot merge automatically: target branch is unknown. Re-run checks or merge manually.',
    };
  }
  if (!branchExists(repoRoot, cleanTarget)) {
    return {
      ok: false,
      code: 'MERGE_BLOCKED',
      error: `Target branch "${cleanTarget}" does not exist in this repository.`,
    };
  }

  const targetRef = `refs/heads/${cleanTarget}`;
  const hasSpecBranch = Boolean(cleanBranch) && branchExists(repoRoot, cleanBranch);
  const recordedHead = String(options.recordedHead || '').trim();
  const expectedHead = String(options.expectedHead || '').trim();
  if (!hasSpecBranch) {
    if (recordedHead) {
      const anc = runGitSpawn(repoRoot, ['merge-base', '--is-ancestor', recordedHead, targetRef]);
      if (anc.status === 0) {
        const tipRes = runGitSpawn(repoRoot, ['rev-parse', targetRef]);
        return {
          ok: true,
          merged: true,
          alreadyMerged: true,
          mergeMethod: 'already_merged',
          targetBranch: cleanTarget,
          mergeCommit: tipRes.status === 0 ? String(tipRes.stdout || '').trim() : recordedHead,
        };
      }
    }
    return {
      ok: false,
      code: 'MERGE_BLOCKED',
      error: `Speculative branch "${cleanBranch || '(missing)'}" no longer exists in this repository.`,
    };
  }

  const branchRef = `refs/heads/${cleanBranch}`;
  const liveBranchTipRes = runGitSpawn(repoRoot, ['rev-parse', branchRef]);
  const liveBranchTip = liveBranchTipRes.status === 0 ? String(liveBranchTipRes.stdout || '').trim() : '';
  if (expectedHead && liveBranchTip && liveBranchTip !== expectedHead) {
    return {
      ok: false,
      code: 'CHECKS_STALE',
      error: `Branch changed since checks passed (${expectedHead.slice(0, 7)} → ${liveBranchTip.slice(0, 7)}). Run checks again before merging.`,
    };
  }
  const alreadyAnc = runGitSpawn(repoRoot, ['merge-base', '--is-ancestor', branchRef, targetRef]);
  if (alreadyAnc.status === 0) {
    const tipRes = runGitSpawn(repoRoot, ['rev-parse', targetRef]);
    return {
      ok: true,
      merged: true,
      alreadyMerged: true,
      mergeMethod: 'already_merged',
      targetBranch: cleanTarget,
      mergeCommit: tipRes.status === 0 ? String(tipRes.stdout || '').trim() : '',
    };
  }

  const inProgress = detectInProgressGitOp(repoRoot);
  if (inProgress) {
    return {
      ok: false,
      code: 'MERGE_BLOCKED',
      error: `Cannot merge right now: repository has an in-progress git ${inProgress}.`,
    };
  }

  const cleanTitle = String(options.commitTitle || cleanBranch)
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);
  const mergeMessage = `Merge ${cleanBranch}: ${cleanTitle}`;
  const checkedOutAt = findBranchWorktreePath(repoRoot, cleanTarget);

  if (checkedOutAt && canonicalPath(checkedOutAt) === canonicalPath(repoRoot)) {
    const primarySnap = snapshotWorktreeDirtyState(repoRoot);
    if (!primarySnap.ok) {
      return {
        ok: false,
        code: 'MERGE_BLOCKED',
        error: 'Cannot merge automatically: unable to inspect primary repository status.',
      };
    }
    if (primarySnap.unmergedPaths.size > 0) {
      return {
        ok: false,
        code: 'MERGE_BLOCKED',
        error: 'Cannot merge right now: primary checkout has unresolved merge conflicts.',
      };
    }
    const stagedEntries = primarySnap.allEntries.filter(
      (e) => e.status !== '??' && e.status[0] && e.status[0] !== ' ',
    );
    if (stagedEntries.length > 0) {
      const sample = stagedEntries.slice(0, 4).map((e) => e.path).filter(Boolean).join(', ');
      return {
        ok: false,
        code: 'MERGE_BLOCKED',
        error: `Cannot merge right now: primary checkout has staged changes (${sample || stagedEntries.length}). Commit or unstage them, then try again.`,
      };
    }
    if (primarySnap.allEntries.length > 0) {
      const primaryDirty = new Set(
        primarySnap.allEntries.map((e) => normalizeRelRepoPath(e.path)).filter(Boolean),
      );
      const branchDiff = runGitSpawn(repoRoot, ['diff', '--name-only', '-z', `${targetRef}...${branchRef}`]);
      if (branchDiff.status === 0 && branchDiff.stdout) {
        const overlapping = String(branchDiff.stdout)
          .split('\0')
          .map((p) => normalizeRelRepoPath(p))
          .filter((p) => p && primaryDirty.has(p));
        if (overlapping.length > 0) {
          return {
            ok: false,
            code: 'MERGE_BLOCKED',
            error: `Cannot merge right now: primary checkout has uncommitted changes in overlapping file(s): ${overlapping.slice(0, 4).join(', ')}. Commit or stash them, then try again.`,
          };
        }
      }
    }

    const mergeArgs = ['-c', 'commit.gpgsign=false'];
    if (!hasGitConfigValue(repoRoot, 'user.name')) {
      mergeArgs.push('-c', 'user.name=Speculative Dev');
    }
    if (!hasGitConfigValue(repoRoot, 'user.email')) {
      mergeArgs.push('-c', 'user.email=speculative-dev@local');
    }
    const mergeRef = expectedHead || cleanBranch;
    mergeArgs.push('merge', '--no-ff', '-m', mergeMessage, mergeRef);
    const mergeRes = runGitSpawn(repoRoot, mergeArgs, { timeout: 30_000 });
    if (mergeRes.status !== 0) {
      const gitDir = resolveGitDir(repoRoot);
      if (gitDir && fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) {
        runGitSpawn(repoRoot, ['merge', '--abort']);
      }
      const errDetail = `${mergeRes.stderr || ''}\n${mergeRes.stdout || ''}`.trim().slice(0, 240);
      return {
        ok: false,
        code: 'MERGE_FAILED',
        error: `Merge into ${cleanTarget} failed${errDetail ? ` (${errDetail})` : ''}; working tree left unchanged.`,
      };
    }
    const headRes = runGitSpawn(repoRoot, ['rev-parse', 'HEAD']);
    return {
      ok: true,
      merged: true,
      alreadyMerged: false,
      mergeMethod: 'worktree_merge',
      targetBranch: cleanTarget,
      mergeCommit: headRes.status === 0 ? String(headRes.stdout || '').trim() : '',
    };
  }

  if (checkedOutAt) {
    return {
      ok: false,
      code: 'MERGE_BLOCKED',
      error: `Cannot merge automatically: branch "${cleanTarget}" is checked out in another worktree (${checkedOutAt}). Merge it there or switch branches first.`,
    };
  }

  // Target branch is not checked out in any worktree (e.g., user is working on another branch).
  // Merge directly into refs/heads/<target> via git merge-tree + commit-tree + atomic update-ref
  // without switching or disturbing the user's primary checkout.
  const targetTipRes = runGitSpawn(repoRoot, ['rev-parse', targetRef]);
  const branchTipRes = runGitSpawn(repoRoot, ['rev-parse', branchRef]);
  if (targetTipRes.status !== 0 || branchTipRes.status !== 0) {
    return {
      ok: false,
      code: 'MERGE_FAILED',
      error: `Unable to resolve commits for "${cleanTarget}" or "${cleanBranch}".`,
    };
  }
  const targetTip = String(targetTipRes.stdout || '').trim();
  const branchTip = expectedHead || String(branchTipRes.stdout || '').trim();
  const mt = runGitSpawn(repoRoot, ['merge-tree', '--write-tree', targetTip, branchTip], {
    timeout: 20_000,
  });
  if (mt.status !== 0) {
    const detail = `${mt.stdout || ''}\n${mt.stderr || ''}`.trim().slice(0, 200);
    return {
      ok: false,
      code: 'NOT_CLEAN_TO_MERGE',
      error: `Branch has merge conflicts with ${cleanTarget}${detail ? ` (${detail})` : ''}.`,
    };
  }
  const treeOid = String(mt.stdout || '').trim().split(/\r?\n/)[0].trim();
  if (!/^[0-9a-f]{40,64}$/i.test(treeOid)) {
    return {
      ok: false,
      code: 'MERGE_FAILED',
      error: `Unable to compute merge tree for "${cleanTarget}".`,
    };
  }
  const commitEnv = { ...(options.env || process.env) };
  if (!hasGitConfigValue(repoRoot, 'user.name')) {
    commitEnv.GIT_AUTHOR_NAME = commitEnv.GIT_AUTHOR_NAME || 'Speculative Dev';
    commitEnv.GIT_COMMITTER_NAME = commitEnv.GIT_COMMITTER_NAME || 'Speculative Dev';
  }
  if (!hasGitConfigValue(repoRoot, 'user.email')) {
    commitEnv.GIT_AUTHOR_EMAIL = commitEnv.GIT_AUTHOR_EMAIL || 'speculative-dev@local';
    commitEnv.GIT_COMMITTER_EMAIL = commitEnv.GIT_COMMITTER_EMAIL || 'speculative-dev@local';
  }
  const ct = runGitSpawn(
    repoRoot,
    ['-c', 'commit.gpgsign=false', 'commit-tree', treeOid, '-p', targetTip, '-p', branchTip, '-m', mergeMessage],
    { timeout: 15_000, env: commitEnv },
  );
  if (ct.status !== 0) {
    const detail = `${ct.stderr || ''}\n${ct.stdout || ''}`.trim().slice(0, 200);
    return {
      ok: false,
      code: 'MERGE_FAILED',
      error: `Failed to create merge commit on ${cleanTarget}${detail ? ` (${detail})` : ''}.`,
    };
  }
  const mergeCommit = String(ct.stdout || '').trim();
  const upd = runGitSpawn(repoRoot, [
    'update-ref',
    '-m',
    `speculative-dev: merge ${cleanBranch} into ${cleanTarget}`,
    targetRef,
    mergeCommit,
    targetTip,
  ]);
  if (upd.status !== 0) {
    const detail = `${upd.stderr || ''}\n${upd.stdout || ''}`.trim().slice(0, 200);
    return {
      ok: false,
      code: 'MERGE_FAILED',
      error: `Target branch "${cleanTarget}" changed while merging${detail ? ` (${detail})` : ''}; please try again.`,
    };
  }
  return {
    ok: true,
    merged: true,
    alreadyMerged: false,
    mergeMethod: 'plumbing_merge',
    targetBranch: cleanTarget,
    mergeCommit,
  };
}

/**
 * Merges a verified ready branch into its target branch (unless `options.merge === false`),
 * removes the temporary speculative worktree and `spec/*` branch, marks the proposal complete
 * (`adopted`) in the calibration ledger, and marks any linked backlog item `done`.
 * Refuses to merge unbuilt proposals (unless `options.force === true`), already-resolved proposals,
 * or branches whose live worktree or target repository is not clean to merge.
 */
export function adoptProposal(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const existing = state.proposals.find((p) => p.id === proposalId);
  if (!existing) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  if (TERMINAL_STATUSES.has(existing.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${existing.status}.`,
    };
  }
  if (existing.status !== 'ready_branch' && options.force !== true) {
    return {
      ok: false,
      code: 'NOT_READY',
      error: `Proposal "${proposalId}" must pass checks before merging.`,
    };
  }

  let liveMergeReadiness = existing.build?.mergeReadiness || null;
  let alreadyMerged = false;
  let merged = false;
  let mergeCommit = '';
  let mergedIntoBranch = String(
    existing.build?.mergeReadiness?.baseBranch || existing.build?.baseBranch || '',
  )
    .trim()
    .replace(/^refs\/heads\//, '');
  let mergeMethod = '';
  let mergeWarning = '';
  let cleanedWorktree = false;
  const adoptRepoRoot = existing.build?.repoRoot || existing.repoPath || '';
  const shouldAutoMerge =
    options.merge !== false &&
    options.force !== true &&
    Boolean(adoptRepoRoot && existing.build?.branch);
  const fallbackMergeCmd =
    adoptRepoRoot && existing.build?.branch
      ? `cd ${shellQuote(adoptRepoRoot)} && git merge --no-ff ${shellQuote(existing.build.branch)}`
      : '';

  const checkedHead = String(existing.build?.mergeReadiness?.headCommit || '').trim();
  const baseCap = resolveProposalMaxDiffLines(existing, options);
  const riskCap =
    existing.build?.structuralRisk?.effectiveMaxDiffLines !== undefined
      ? normalizeMaxDiffLines(existing.build.structuralRisk.effectiveMaxDiffLines, baseCap)
      : baseCap;
  const acceptedCap =
    typeof existing.build?.acceptedMaxDiffLines === 'number' && Number.isFinite(existing.build.acceptedMaxDiffLines)
      ? normalizeMaxDiffLines(existing.build.acceptedMaxDiffLines, baseCap)
      : null;
  const effectiveMaxDiffLines =
    acceptedCap !== null ? Math.max(riskCap, acceptedCap) : riskCap;
  const demoteStaleChecks = (reason, readiness) => {
    const nowDemote = (options.now instanceof Date ? options.now : new Date()).toISOString();
    const demotedProposals = state.proposals.map((p) =>
      p.id === proposalId
        ? {
            ...p,
            status: 'building',
            updatedAt: nowDemote,
            build: {
              ...(p.build || {}),
              autoVerifyStatus: 'needs_attention',
              autoVerifyDeferredReason: '',
              holdKind: 'stale_checks',
              acceptedMaxDiffLines: null,
              acceptedCapOverride: null,
              lastVerifyOutcome: 'needs_attention',
              lastVerifyAt: nowDemote,
              verifyReason: reason,
              ...(readiness ? { mergeReadiness: readiness } : {}),
            },
          }
        : p,
    );
    const savedDemoted = writeState({ ...state, proposals: demotedProposals }, statePath);
    const updatedProp = savedDemoted.proposals.find((p) => p.id === proposalId) || existing;
    return {
      ok: false,
      code: 'CHECKS_STALE',
      error: reason,
      mergeReadiness: readiness || liveMergeReadiness,
      proposal: updatedProp,
      state: savedDemoted,
      view: buildViewPayload(savedDemoted, config, options.env, authOpts(options)),
    };
  };

  if (
    options.force !== true &&
    existing.build?.worktreePath &&
    isSpeculativeWorktreePath(existing.build.worktreePath)
  ) {
    const recordedHead = checkedHead;
    const baseRefName = String(existing.build?.baseBranch || '').trim().replace(/^refs\/heads\//, '');
    const targetRef =
      baseRefName && adoptRepoRoot && branchExists(adoptRepoRoot, baseRefName)
        ? `refs/heads/${baseRefName}`
        : 'HEAD';
    const candidateRef =
      (existing.build?.branch && adoptRepoRoot && branchExists(adoptRepoRoot, existing.build.branch)
        ? `refs/heads/${existing.build.branch}`
        : '') || recordedHead;

    if (!fs.existsSync(existing.build.worktreePath)) {
      // If the user already merged the branch and deleted the worktree, treat the commit
      // being an ancestor of the base branch in repoRoot as cleanly merged rather than blocking.
      if (adoptRepoRoot && fs.existsSync(adoptRepoRoot) && candidateRef) {
        const anc = runGitSpawn(adoptRepoRoot, ['merge-base', '--is-ancestor', candidateRef, targetRef]);
        if (anc.status === 0) {
          alreadyMerged = true;
          merged = true;
          mergeMethod = 'already_merged';
          if (baseRefName) mergedIntoBranch = baseRefName;
          const tipRes = runGitSpawn(adoptRepoRoot, ['rev-parse', targetRef]);
          if (tipRes.status === 0) mergeCommit = String(tipRes.stdout || '').trim();
          liveMergeReadiness = {
            ...(liveMergeReadiness || {}),
            clean: true,
            alreadyMerged: true,
            merged: true,
            workingTreeClean: true,
            mergeable: true,
            reason: `Already merged into ${baseRefName || 'current branch'}`,
          };
        }
      }
    }
    if (!alreadyMerged) {
      liveMergeReadiness = inspectWorktreeMergeReadiness(existing.build.worktreePath, {
        repoRoot: adoptRepoRoot,
        branch: existing.build.branch,
        baseBranch: existing.build.baseBranch,
        baseCommit: existing.build.baseCommit,
        maxDiffLines: effectiveMaxDiffLines,
      });
      if (
        checkedHead &&
        liveMergeReadiness.headCommit &&
        liveMergeReadiness.headCommit !== checkedHead
      ) {
        return demoteStaleChecks(
          `Branch changed since checks passed (${checkedHead.slice(0, 7)} → ${liveMergeReadiness.headCommit.slice(0, 7)}). Run checks again before merging.`,
          liveMergeReadiness,
        );
      }
      if (!liveMergeReadiness.clean) {
        return {
          ok: false,
          code: 'NOT_CLEAN_TO_MERGE',
          error: `Branch "${existing.build.branch || proposalId}" is not clean to merge: ${liveMergeReadiness.reason}`,
          mergeReadiness: liveMergeReadiness,
        };
      }
      if (!mergedIntoBranch && liveMergeReadiness.baseBranch) {
        mergedIntoBranch = String(liveMergeReadiness.baseBranch).trim().replace(/^refs\/heads\//, '');
      }
    }
  }

  // Single-source-of-truth cross-family audit gate (covers CLI merge, HTTP /adopt, and merge train).
  // Bypassed only when `options.force === true` or `options.merge === false` (record-only).
  if (shouldAutoMerge && !alreadyMerged && options.force !== true) {
    const readAuditFn =
      typeof options.readAuditImpl === 'function' ? options.readAuditImpl : readWorktreeAuditStatus;
    const liveHeadForAudit = String(
      liveMergeReadiness?.headCommit || checkedHead || existing.build?.headCommit || '',
    ).trim();
    const auditSnap = readAuditFn(existing.build?.worktreePath || '', {
      expectedCommit: liveHeadForAudit,
      proposalAudit: existing.build?.audit || null,
    });
    const auditGate = evaluateAuditGate(existing, auditSnap, config.mergeTrain);
    if (auditGate.required && auditGate.gateStatus !== 'passed') {
      return {
        ok: false,
        code: 'AUDIT_REQUIRED',
        error:
          auditGate.gateReason ||
          'Cross-family audit must pass APPROVED before merging this branch.',
        audit: auditSnap,
        mergeReadiness: liveMergeReadiness,
      };
    }
  }

  let verifiedCrossReview = existing.build?.crossReview || null;
  if (
    options.force !== true &&
    !alreadyMerged &&
    shouldEnforceCrossReviewGate(config, options, {
      worktreePath: existing.build?.worktreePath || '',
      proposal: existing,
    })
  ) {
    const crCfg = normalizeCrossReviewConfig(config?.crossReview);
    const liveHead = String(liveMergeReadiness?.headCommit || checkedHead || '').trim();
    const authorFamily = inferBuildAuthorFamily(existing, existing.build, config);
    const diskReview = existing.build?.worktreePath
      ? inspectWorktreeCrossReview(existing.build.worktreePath, {
          headCommit: liveHead,
          baseCommit: existing.build.baseCommit || '',
          authorFamily,
          launchedAt: existing.build.launchedAt,
          requireProductProof: crCfg.requireProductProof,
          globalLedgerPath: options.globalLedgerPath,
        })
      : null;

    // Require a live, verified disk bundle + global ledger corroboration covering the exact branch tip
    // (never allow a state.json-only crossReview record to bypass missing disk proof).
    if (diskReview?.ok) {
      verifiedCrossReview = diskReview;
    } else {
      const failureReview = diskReview || {
        ok: false,
        status: 'missing',
        holdKind: 'cross_review_required',
        reason: 'Cross-model review required: run an opposite-family review before merging.',
        headCommit: liveHead,
      };
      const nowDemote = (options.now instanceof Date ? options.now : new Date()).toISOString();
      const demotedProposals = state.proposals.map((p) =>
        p.id === proposalId
          ? {
              ...p,
              status: 'building',
              updatedAt: nowDemote,
              build: {
                ...(p.build || {}),
                autoVerifyStatus: 'needs_attention',
                autoVerifyDeferredReason: '',
                holdKind: failureReview.holdKind || 'cross_review_required',
                lastVerifyOutcome: 'needs_attention',
                lastVerifyAt: nowDemote,
                verifyReason: failureReview.reason,
                crossReview: failureReview,
                ...(liveMergeReadiness ? { mergeReadiness: liveMergeReadiness } : {}),
              },
            }
          : p,
      );
      const savedDemoted = writeState({ ...state, proposals: demotedProposals }, statePath);
      const updatedProp = savedDemoted.proposals.find((p) => p.id === proposalId) || existing;
      return {
        ok: false,
        code: 'CROSS_REVIEW_REQUIRED',
        error: failureReview.reason,
        crossReview: failureReview,
        mergeReadiness: liveMergeReadiness,
        proposal: updatedProp,
        state: savedDemoted,
        view: buildViewPayload(savedDemoted, config, options.env, authOpts(options)),
      };
    }
  }

  if (shouldAutoMerge && !alreadyMerged) {
    const mergeRes = mergeSpeculativeBranchIntoTarget(
      adoptRepoRoot,
      existing.build.branch,
      mergedIntoBranch || existing.build.baseBranch || '',
      {
        commitTitle: existing.title,
        recordedHead: checkedHead || liveMergeReadiness?.headCommit || '',
        expectedHead: checkedHead || liveMergeReadiness?.headCommit || '',
        env: options.env,
      },
    );
    if (!mergeRes.ok) {
      if (mergeRes.code === 'CHECKS_STALE') {
        return demoteStaleChecks(mergeRes.error, liveMergeReadiness);
      }
      return {
        ok: false,
        code: mergeRes.code || 'MERGE_FAILED',
        error: mergeRes.error || `Failed to merge branch "${existing.build.branch}".`,
        mergeCommand: fallbackMergeCmd,
        mergeReadiness: liveMergeReadiness,
      };
    }
    merged = true;
    alreadyMerged = Boolean(mergeRes.alreadyMerged);
    mergeCommit = mergeRes.mergeCommit || '';
    mergedIntoBranch = mergeRes.targetBranch || mergedIntoBranch;
    mergeMethod = mergeRes.mergeMethod || '';
    const shortSha = mergeCommit ? mergeCommit.slice(0, 7) : '';
    liveMergeReadiness = {
      ...(liveMergeReadiness || {}),
      clean: true,
      merged: true,
      alreadyMerged,
      mergeCommit,
      mergedIntoBranch,
      workingTreeClean: true,
      mergeable: true,
      reason: alreadyMerged
        ? `Already merged into ${mergedIntoBranch || 'base branch'}`
        : `Merged into ${mergedIntoBranch || 'base branch'}${shortSha ? ` (${shortSha})` : ''}`,
    };
  } else if (
    !alreadyMerged &&
    adoptRepoRoot &&
    fs.existsSync(adoptRepoRoot) &&
    existing.build?.baseCommit &&
    liveMergeReadiness?.headCommit
  ) {
    // Non-merge (`merge: false`) path: warn if primary checkout has overlapping dirty files.
    const primarySnap = snapshotWorktreeDirtyState(adoptRepoRoot);
    if (primarySnap.ok && primarySnap.allEntries.length > 0) {
      const primaryDirty = new Set(primarySnap.allEntries.map((e) => normalizeRelRepoPath(e.path)).filter(Boolean));
      const branchDiff = runGitSpawn(adoptRepoRoot, [
        'diff',
        '--name-only',
        '-z',
        `${existing.build.baseCommit}..${liveMergeReadiness.headCommit}`,
      ]);
      if (branchDiff.status === 0 && branchDiff.stdout) {
        const overlapping = String(branchDiff.stdout)
          .split('\0')
          .map((p) => normalizeRelRepoPath(p))
          .filter((p) => p && primaryDirty.has(p));
        if (overlapping.length > 0) {
          mergeWarning = `Primary checkout has uncommitted changes in overlapping file(s): ${overlapping.slice(0, 4).join(', ')}. Commit or stash them before running git merge.`;
        }
      }
    }
  }

  // After a confirmed merge (or already-merged branch), clean up the temporary speculative worktree + spec/* branch.
  if (
    (merged || alreadyMerged) &&
    existing.build?.worktreePath &&
    isSpeculativeWorktreePath(existing.build.worktreePath)
  ) {
    const rmRes = removeSpeculativeWorktree(
      adoptRepoRoot,
      existing.build.worktreePath,
      existing.build.branch,
    );
    cleanedWorktree = Boolean(rmRes.removed);
  }

  const nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString();
  const synced = syncBuildTranscriptTokens(state, proposalId, options);
  const shortMergeSha = mergeCommit ? mergeCommit.slice(0, 7) : '';
  const adoptReason =
    options.reason ||
    (alreadyMerged
      ? `Already merged into ${mergedIntoBranch || 'base branch'}${shortMergeSha ? ` (${shortMergeSha})` : ''}`
      : merged
        ? `Merged into ${mergedIntoBranch || 'base branch'}${shortMergeSha ? ` (${shortMergeSha})` : ''}`
        : '');
  let { state: nextState, proposal } = resolveProposalOutcome(synced.state, proposalId, 'adopted', {
    reason: adoptReason,
    tokensUsed: options.tokensUsed,
    merged: Boolean(merged || alreadyMerged),
    alreadyMergedExternally: Boolean(alreadyMerged),
    mergedIntoBranch,
    mergeCommit,
    diffLines: liveMergeReadiness?.committedDiffLines ?? existing.build?.diffLines,
    now: options.now,
  });
  const shouldCleanupAdoptedFleet = Boolean(
    existing.build?.fleetJobId &&
      existing.build.fleetRemoteRetained !== false &&
      !existing.build.fleetRemoteCleanedAt,
  );
  if (proposal?.build) {
    proposal = {
      ...proposal,
      build: {
        ...proposal.build,
        ...(shouldCleanupAdoptedFleet
          ? { fleetRemoteRetained: true, fleetRemoteCleanedAt: '' }
          : {}),
        ...(verifiedCrossReview ? { crossReview: verifiedCrossReview } : {}),
        ...(liveMergeReadiness ? { mergeReadiness: liveMergeReadiness } : {}),
        ...(merged || alreadyMerged
          ? {
              merged: true,
              mergedAt: nowIso,
              mergedIntoBranch,
              mergeCommit,
              mergeMethod,
              cleanedWorktree,
            }
          : {}),
      },
    };
    nextState = {
      ...nextState,
      proposals: nextState.proposals.map((p) => (p.id === proposalId ? proposal : p)),
    };
  }
  if (proposal?.backlogItemId && proposal?.repoPath) {
    const upd = updateBacklogItemInState(nextState, proposal.repoPath, proposal.backlogItemId, {
      status: merged || alreadyMerged ? 'done' : 'in_progress',
    });
    if (upd.code === 'OK') nextState = upd.state;
  }
  let specShipUpdate = null;
  if ((merged || alreadyMerged) && mergeMethod !== 'plumbing_merge' && adoptRepoRoot) {
    try {
      const shipRes = markRepoSpecShipped(adoptRepoRoot, proposal, {
        mergeCommit,
        now: options.now,
      });
      if (shipRes?.ok) {
        const writtenFiles = Array.isArray(shipRes.writtenFiles) ? shipRes.writtenFiles : [];
        let committed = false;
        let shipCommitSha = '';
        let rolledBack = false;
        if (writtenFiles.length > 0 && options.commitSpecShipUpdate !== false) {
          const addRes = runGitSpawn(adoptRepoRoot, ['add', '--', ...writtenFiles], { env: options.env });
          if (addRes.status === 0) {
            const hasName = runGitSpawn(adoptRepoRoot, ['config', '--get', 'user.name'], { env: options.env }).status === 0;
            const hasEmail = runGitSpawn(adoptRepoRoot, ['config', '--get', 'user.email'], { env: options.env }).status === 0;
            const commitArgs = [];
            if (!hasName) commitArgs.push('-c', 'user.name=Speculative Dev');
            if (!hasEmail) commitArgs.push('-c', 'user.email=speculative-dev@local');
            const titleShort = String(proposal.title || 'feature').replace(/\s+/g, ' ').trim().slice(0, 72);
            const commitMsg = shortMergeSha
              ? `docs(features): mark ${titleShort} shipped (${shortMergeSha})`
              : `docs(features): mark ${titleShort} shipped`;
            commitArgs.push('commit', '--no-verify', '-m', commitMsg, '--', ...writtenFiles);
            const commitRes = runGitSpawn(adoptRepoRoot, commitArgs, { env: options.env });
            if (commitRes.status === 0) {
              committed = true;
              const rev = runGitSpawn(adoptRepoRoot, ['rev-parse', 'HEAD'], { env: options.env });
              if (rev.status === 0) shipCommitSha = String(rev.stdout || '').trim();
            }
          }
          if (!committed) {
            // Fail closed: restore exact pre-write file contents so primary checkout never stays dirty
            runGitSpawn(adoptRepoRoot, ['reset', 'HEAD', '--', ...writtenFiles], { env: options.env });
            for (const rel of writtenFiles) {
              const abs = path.join(adoptRepoRoot, rel);
              const prevContent = shipRes.previousContents?.[rel];
              try {
                if (prevContent === null) {
                  if (fs.existsSync(abs)) fs.unlinkSync(abs);
                } else if (typeof prevContent === 'string') {
                  fs.writeFileSync(abs, prevContent, 'utf8');
                }
              } catch {
                // ignore restore error
              }
            }
            rolledBack = true;
          }
        }
        specShipUpdate = {
          specPath: shipRes.specPath,
          featuresUpdated: rolledBack ? false : shipRes.featuresUpdated,
          backlogUpdated: rolledBack ? false : shipRes.backlogUpdated,
          writtenFiles: rolledBack ? [] : writtenFiles,
          committed,
          ...(shipCommitSha ? { shipCommitSha } : {}),
          ...(rolledBack ? { rolledBack: true } : {}),
          skippedDirtyFiles: shipRes.skippedDirtyFiles,
        };
      }
    } catch {
      // non-fatal post-merge spec update
    }
  }
  let federatedClosure = null;
  if (merged || alreadyMerged) {
    try {
      const writeBackMd =
        options.writeBackMarkdown !== undefined
          ? options.writeBackMarkdown
          : mergeMethod === 'plumbing_merge'
            ? false
            : undefined;
      const rec = reconcileFederatedClosure({
        state: nextState,
        config,
        mergedProposal: proposal,
        mergeCommit,
        now: options.now,
        writeBackMarkdown: writeBackMd,
      });
      if (rec?.ok && rec.state) {
        nextState = rec.state;
        federatedClosure = {
          closedCount: rec.closedCount,
          markdownUpdatedCount: rec.markdownUpdatedCount,
          backlogMarkedDoneCount: rec.backlogMarkedDoneCount,
          staleProposalsCount: rec.staleProposalsCount,
          skippedDirtyFiles: rec.skippedDirtyFiles,
          summary: rec.summary,
        };
      }
    } catch {
      // non-fatal post-merge closure
    }
  }
  const saved = writeState(nextState, statePath);
  const fleetCleanupPromise = shouldCleanupAdoptedFleet
    ? scheduleFleetCleanupAndPersist(proposalId, existing.build, config, options)
    : null;
  const repoRoot = proposal.build?.repoRoot || proposal.repoPath || '';
  const branch = proposal.build?.branch || '';
  const worktreePath = proposal.build?.worktreePath || '';
  const mergeCommand =
    !merged && !alreadyMerged && repoRoot && branch
      ? `cd ${shellQuote(repoRoot)} && git merge --no-ff ${shellQuote(branch)}`
      : '';
  let nextCommand = '';
  if ((merged || alreadyMerged) && repoRoot) {
    nextCommand = `cd ${shellQuote(repoRoot)} && git status`;
  } else if (!alreadyMerged && worktreePath && branch) {
    nextCommand = `cd ${shellQuote(worktreePath)} && git status`;
  } else if (proposal.repoPath) {
    nextCommand = `cd ${shellQuote(proposal.repoPath)}`;
  }
  return {
    ok: true,
    proposal,
    branch,
    worktreePath,
    nextCommand,
    mergeCommand,
    merged,
    alreadyMerged,
    mergeCommit,
    mergedIntoBranch,
    mergeMethod,
    cleanedWorktree,
    ...(fleetCleanupPromise ? { fleetCleanupPromise } : {}),
    ...(federatedClosure ? { federatedClosure } : {}),
    ...(specShipUpdate ? { specShipUpdate } : {}),
    ...(mergeWarning ? { mergeWarning } : {}),
    mergeReadiness: liveMergeReadiness,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Discards a proposal, removes any isolated `.worktrees/spec-*` worktree + branch,
 * and records the optional reason so future Gemini Decisions prompts learn from it.
 */
export function discardProposal(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const existing = state.proposals.find((p) => p.id === proposalId);
  if (!existing) {
    return { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
  }
  if (TERMINAL_STATUSES.has(existing.status)) {
    return {
      ok: false,
      code: 'ALREADY_RESOLVED',
      error: `Proposal "${proposalId}" is already ${existing.status}.`,
    };
  }

  // Persist terminal `discarded` status BEFORE removing the worktree/branch so a concurrent
  // background orphan-prune poll can never observe a half-removed `ready_branch` and mark it expired.
  const synced = syncBuildTranscriptTokens(state, proposalId, options);
  const shouldCleanDiscardedFleet = Boolean(
    existing.build?.fleetJobId &&
      (existing.build.executor === 'fleet' || existing.build.fleetRemoteRetained === true) &&
      !existing.build.fleetRemoteCleanedAt,
  );
  const { state: resolvedDiscardState, proposal: resolvedDiscardProp } = resolveProposalOutcome(
    synced.state,
    proposalId,
    'discarded',
    {
      reason: options.reason || '',
      tokensUsed: options.tokensUsed,
      now: options.now,
    },
  );
  // Keep fleetRemoteRetained: true until cleanupFleetBuild actually confirms ok so
  // offline/failed cleanups are retried automatically by the terminal sweep.
  const proposal =
    shouldCleanDiscardedFleet && resolvedDiscardProp?.build
      ? {
          ...resolvedDiscardProp,
          build: {
            ...resolvedDiscardProp.build,
            fleetRemoteRetained: true,
            fleetRemoteCleanedAt: '',
          },
        }
      : resolvedDiscardProp;
  const nextState =
    shouldCleanDiscardedFleet && proposal
      ? {
          ...resolvedDiscardState,
          proposals: resolvedDiscardState.proposals.map((p) => (p.id === proposalId ? proposal : p)),
        }
      : resolvedDiscardState;
  const saved = writeState(nextState, statePath);

  let cleanedWorktree = false;
  if (existing.build?.worktreePath && isSpeculativeWorktreePath(existing.build.worktreePath)) {
    const res = removeSpeculativeWorktree(
      existing.build.repoRoot || existing.repoPath,
      existing.build.worktreePath,
      existing.build.branch,
    );
    cleanedWorktree = res.removed;
  }
  const fleetCleanupPromise = shouldCleanDiscardedFleet
    ? scheduleFleetCleanupAndPersist(proposalId, existing.build, config, options)
    : null;
  return {
    ok: true,
    proposal,
    cleanedWorktree,
    ...(fleetCleanupPromise ? { fleetCleanupPromise } : {}),
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Restores a `stale` proposal back to `proposed` so it stays active and protected from
 * immediate re-staling for 24h.
 */
export function restoreProposal(proposalId, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const res = restoreStaleProposal(state, proposalId, { now: options.now });
  if (res.code !== 'OK' || !res.proposal) {
    const errMsg =
      res.code === 'NOT_FOUND'
        ? `Proposal "${proposalId}" not found.`
        : res.code === 'ALREADY_RESOLVED'
          ? `Proposal "${proposalId}" is already ${res.previousStatus}.`
          : `Proposal "${proposalId}" is not marked stale (status: ${res.previousStatus}).`;
    return { ok: false, code: res.code, error: errMsg };
  }
  // Belt-and-suspenders: if the restored proposal still points at a deleted branch,
  // clear branchContext so the deterministic dead-branch sweep does not bounce it back
  // to stale on the very next scan.
  let nextState = res.state;
  let restoredProposal = res.proposal;
  if (
    restoredProposal.branchContext &&
    restoredProposal.repoPath &&
    fs.existsSync(restoredProposal.repoPath) &&
    !branchExists(restoredProposal.repoPath, restoredProposal.branchContext)
  ) {
    const cleaned = { ...restoredProposal };
    delete cleaned.branchContext;
    restoredProposal = cleaned;
    nextState = {
      ...nextState,
      proposals: nextState.proposals.map((p) => (p.id === cleaned.id ? cleaned : p)),
    };
  }
  const saved = writeState(nextState, statePath);
  return {
    ok: true,
    proposal: restoredProposal,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Records or clears a developer thumbs-up / thumbs-down rating on a proposal,
 * updating the taste ledger used by both the ideator and Gemini Decisions API.
 */
export function rateProposal(proposalId, rating, options = {}) {
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const res = rateProposalInState(state, proposalId, rating, {
    now: options.now,
    note: options.note,
  });
  if (res.code !== 'OK' || !res.proposal) {
    const errMsg =
      res.code === 'INVALID_RATING'
        ? 'Invalid rating. Expected "up", "down", or null.'
        : res.code === 'NOT_FOUND'
          ? `Proposal "${proposalId}" not found.`
          : `Proposal "${proposalId}" is already ${res.previousStatus}.`;
    return { ok: false, code: res.code, error: errMsg };
  }
  const saved = writeState(res.state, statePath);
  return {
    ok: true,
    proposal: res.proposal,
    rating: res.rating,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/** Pins or unpins a proposal to exempt it from TTL expiration. */
export function pinProposal(proposalId, pinned, options = {}) {
  if (pinned !== undefined && typeof pinned !== 'boolean') return { ok: false, code: 'INVALID_PINNED', error: 'Expected boolean pinned value.' };
  const { state, config, statePath } = loadSyncedStateAndConfig(options);
  const res = setProposalPinned(state, proposalId, pinned, { now: options.now });
  if (res.code !== 'OK' || !res.proposal) return { ok: false, code: res.code, error: res.code === 'ALREADY_RESOLVED' ? `Proposal "${proposalId}" is already ${res.previousStatus}.` : `Proposal "${proposalId}" not found.` };
  const saved = writeState(res.state, statePath);
  return { ok: true, proposal: res.proposal, pinned: Boolean(res.proposal.pinned), state: saved, view: buildViewPayload(saved, config, options.env, authOpts(options)) };
}

/** Splits a `proposed` idea into 2-3 competing tournament variants queued for parallel worktree slots. */
export async function launchSpeculativeTournament(proposalId, options = {}) {
  if (options.variants !== undefined && !Array.isArray(options.variants)) return { ok: false, code: 'INVALID_VARIANTS', error: 'Expected variants array.' };
  if (options.count !== undefined && options.count !== null && (!Number.isInteger(Number(options.count)) || Number(options.count) < 2 || Number(options.count) > 3)) {
    return { ok: false, code: 'INVALID_COUNT', error: 'Tournament count must be 2 or 3.' };
  }
  const { statePath, userConfigPath, defaultsPath } = resolvePaths(options);
  const prep = await withStateMutationLock(statePath, () => {
    const { state } = loadSyncedStateAndConfig(options);
    const idx = state.proposals.findIndex((p) => p && p.id === proposalId);
    if (idx === -1) return { error: { ok: false, code: 'NOT_FOUND', error: `Proposal "${proposalId}" not found.` } };
    const base = state.proposals[idx];
    if (base.status !== 'proposed' || base.tournament) return { error: { ok: false, code: 'NOT_ELIGIBLE', error: `Proposal "${proposalId}" cannot start a tournament (status "${base.status}").` } };
    const targetRepo = options.repoPath || base.repoPath;
    if (!targetRepo || !fs.existsSync(targetRepo)) return { error: { ok: false, code: 'NO_REPO', error: `Proposal "${proposalId}" has no valid git repository path.` } };
    const defaults = [{ label: 'Variant A · Minimal Patch', approach: 'Minimal localized patch with smallest diff footprint' }, { label: 'Variant B · Modular Helper', approach: 'Extract shared helper with clean boundary abstractions' }, { label: 'Variant C · Alternative Architecture', approach: 'Orthogonal design optimizing extensibility' }];
    const count = options.count !== undefined && options.count !== null ? Math.round(Number(options.count)) : Math.max(2, Math.min(3, Array.isArray(options.variants) ? options.variants.length : 2));
    const specs = (Array.isArray(options.variants) && options.variants.length >= 2 ? options.variants : defaults).slice(0, count);
    const tournamentId = `tourn_${crypto.randomBytes(4).toString('hex')}`, nowIso = (options.now instanceof Date ? options.now : new Date()).toISOString(), baseOrder = nextQueueOrder(state.proposals);
    const existingIds = new Set(state.proposals.map((p) => p?.id).filter(Boolean));
    const variants = specs.map((v, i) => {
      const label = String(v?.label || defaults[i]?.label || `Variant ${i + 1}`).trim().slice(0, 80), approach = String(v?.approach || defaults[i]?.approach || label).trim().slice(0, 240);
      const vid = i === 0 ? base.id : existingIds.has(`${base.id}_v${i + 1}`) ? `${base.id}_${tournamentId}_v${i + 1}` : `${base.id}_v${i + 1}`;
      return {
        ...base, id: vid, fingerprint: i === 0 ? base.fingerprint : `${base.fingerprint}:${tournamentId}:v${i + 1}`,
        slug: slugify(`${base.slug || base.title}-v${i + 1}`), title: `${base.title} [${label}]`,
        technicalNotes: [approach, v?.technicalNotes || base.technicalNotes || ''].filter(Boolean).join('\n'), status: 'queued', updatedAt: nowIso,
        tournament: { id: tournamentId, parentProposalId: base.id, title: base.title, variantLabel: label, approach, index: i },
        queue: { priority: 'manual', queuedAt: nowIso, order: baseOrder + i, reason: `Tournament ${tournamentId} (${label})` },
      };
    });
    const nextProposals = [...state.proposals];
    nextProposals[idx] = variants[0];
    nextProposals.push(...variants.slice(1));
    writeState({ ...state, proposals: nextProposals }, statePath);
    return { tournamentId, variants };
  });
  if (prep.error) return prep.error;
  const drain = await drainBuildQueue({ ...options, statePath, userConfigPath, defaultsPath });
  return { ok: true, tournamentId: prep.tournamentId, variants: prep.variants, launchedCount: drain.launchedCount, launched: drain.launched, skipped: drain.skipped, state: drain.state, view: drain.view };
}

/**
 * Dismisses all currently `stale` proposals in one batch so the developer can clear
 * stale reviews quickly.
 */
export function dismissAllStaleProposals(options = {}) {
  const { state: initialState, config, statePath } = loadSyncedStateAndConfig(options);
  const staleIds = initialState.proposals.filter((p) => p.status === 'stale').map((p) => p.id);
  let curState = initialState;
  const dismissedIds = [];
  for (const id of staleIds) {
    const res = resolveProposalOutcome(curState, id, 'discarded', {
      reason: options.reason || 'Dismissed stale proposal',
    });
    if (res.proposal) {
      curState = res.state;
      dismissedIds.push(id);
    }
  }
  const saved = dismissedIds.length > 0 ? writeState(curState, statePath) : initialState;
  return {
    ok: true,
    dismissedCount: dismissedIds.length,
    dismissedIds,
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Clears all proposals from the inbox ledger (active, stale, and resolved) plus
 * dropped-fingerprint and scan-cooldown caches so testing rescans start fresh.
 * Safely removes any active isolated `.worktrees/spec-*` worktrees first and keeps
 * preferences, Taste Memory, watched projects, and calibration stats intact.
 */
export function clearAllProposals(options = {}) {
  const { state: initialState, config, statePath } = loadSyncedStateAndConfig(options);
  let cleanedWorktrees = 0;
  const pendingFleetCleanups = [];
  for (const existing of initialState.proposals || []) {
    if (
      !TERMINAL_STATUSES.has(existing.status) &&
      existing.build?.worktreePath &&
      isSpeculativeWorktreePath(existing.build.worktreePath)
    ) {
      const res = removeSpeculativeWorktree(
        existing.build.repoRoot || existing.repoPath,
        existing.build.worktreePath,
        existing.build.branch,
      );
      if (res.removed) cleanedWorktrees += 1;
    }
    if (
      existing.build?.fleetJobId &&
      existing.build.fleetRemoteRetained !== false &&
      !existing.build.fleetRemoteCleanedAt
    ) {
      pendingFleetCleanups.push(
        cleanupFleetBuild(existing.build, config.executor, options).catch(() => ({ ok: false })),
      );
    }
  }
  const cleared = clearProposalsInState(initialState, { now: options.now });
  const saved = writeState(cleared.state, statePath);
  const fleetCleanupPromise =
    pendingFleetCleanups.length > 0 ? Promise.all(pendingFleetCleanups) : null;
  return {
    ok: true,
    clearedCount: cleared.clearedCount,
    activeCleared: cleared.activeCleared,
    staleCleared: cleared.staleCleared,
    resolvedCleared: cleared.resolvedCleared,
    droppedCleared: cleared.droppedCleared,
    cleanedWorktrees,
    ...(fleetCleanupPromise ? { fleetCleanupPromise } : {}),
    state: saved,
    view: buildViewPayload(saved, config, options.env, authOpts(options)),
  };
}

/**
 * Runs a full speculative harvest -> Decisions API scoring -> policy gate -> optional auto-build cycle.
 * Never fabricates or mocks scores: if credentials are missing or the API fails, records
 * `decisionStatus` + `decisionError` with `decision: null` so auto-build fails closed.
 */
export async function runSpeculativeScan(options = {}) {
  const { state: initialState, config, statePath, userConfigPath } = loadSyncedStateAndConfig(options);
  const now = options.now || new Date();
  const mode =
    options.mode === 'auto-budget' || options.mode === 'propose'
      ? options.mode
      : initialState.mode || config.mode || 'propose';

  let state = {
    ...initialState,
    mode,
    lastScanByWorkspace: { ...(initialState.lastScanByWorkspace || {}) },
    droppedFingerprints: { ...(initialState.droppedFingerprints || {}) },
    dailyUsage: { ...initialState.dailyUsage },
    stats: { ...initialState.stats },
  };

  const existingByFingerprint = new Map(state.proposals.map((p) => [p.fingerprint, p]));
  const excludeFingerprints = new Set();
  for (const p of state.proposals) {
    if (TERMINAL_STATUSES.has(p.status)) {
      excludeFingerprints.add(p.fingerprint);
    }
  }
  if (options.includeDropped !== true) {
    for (const fp of Object.keys(state.droppedFingerprints || {})) {
      if (!existingByFingerprint.has(fp)) {
        excludeFingerprints.add(fp);
      }
    }
  }

  let historySummary = buildFeedbackSummary(state, config);
  const initialBudget = getBudgetSnapshot(state, config, { now });
  let decisionCallsRemaining = initialBudget.decisionCallsRemaining;
  let decisionTokensRemaining = initialBudget.decisionTokensRemaining;
  let ideatorCallsRemaining = initialBudget.ideatorCallsRemaining;
  let tokensRemaining = initialBudget.agyTokensRemaining;
  const tokenLimitOverflow = initialBudget.tokenLimitOverflow;

  let deltaIdeatorCalls = 0;
  let deltaIdeatorTokens = 0;
  let deltaDecisionTokens = 0;
  let deltaAgyTokens = 0;
  let ideatorCount = 0;
  let reducerStaleReviews = [];
  let autoDistilledRules = null;
  let autoDistillStatus = '';
  let autoDistillError = '';
  const pendingBacklogSyncs = [];
  let backlogCandidatesCount = 0;
  let nextIdeatorAt = state.lastIdeatorAt || null;
  let nextIdeatorContextHash = state.lastIdeatorContextHash || '';
  let nextIdeatorStatus = state.lastIdeatorStatus || 'idle';
  let nextIdeatorError = state.lastIdeatorError || '';
  const reportProgress = (evt) => {
    if (typeof options.onProgress === 'function') {
      try {
        options.onProgress(evt);
      } catch {
        // ignore callback errors
      }
    }
  };

  const prefs = normalizePreferences(config.preferences || {});
  const ignoreRepoSet = new Set(prefs.ignoreRepos.map((r) => r.toLowerCase()));
  const ideatorAllowedByCaller =
    options.ideator === true ||
    typeof options.agyExecImpl === 'function' ||
    (options.ideator !== false && typeof options.fetchImpl !== 'function');
  const ideatorEnabled = config.ideator?.enabled !== false && ideatorAllowedByCaller;

  // Auto-distill Taste Memory once enough new rating/outcome signals accumulate.
  const curMem = normalizeTasteMemory(state.tasteMemory, 0);
  const autoDistillEvery = Math.max(1, Number(config.memory?.autoDistillEvery ?? 5));
  const maxMemoryRules = Math.max(2, Math.min(16, Number(config.memory?.maxRules ?? 8)));
  const signalsSinceDistill = Math.max(0, curMem.signalCounter - curMem.lastDistilledSignalCount);
  const curPinnedRules = curMem.rules.filter((r) => r.pinned);
  const distillErrorBackoffMs = 60 * 60 * 1000;
  const lastAttemptMs = curMem.lastDistillAttemptAt ? Date.parse(curMem.lastDistillAttemptAt) : 0;
  const inDistillErrorBackoff =
    curMem.lastStatus &&
    curMem.lastStatus !== 'ok' &&
    curMem.lastStatus !== 'idle' &&
    Number.isFinite(lastAttemptMs) &&
    lastAttemptMs > 0 &&
    now.getTime() - lastAttemptMs < distillErrorBackoffMs;
  if (
    !Array.isArray(options.candidates) &&
    config.memory?.enabled !== false &&
    ideatorEnabled &&
    signalsSinceDistill >= autoDistillEvery &&
    !inDistillErrorBackoff &&
    curPinnedRules.length < maxMemoryRules &&
    ideatorCallsRemaining > 0 &&
    tokensRemaining > 0
  ) {
    const pinnedRules = curPinnedRules;
    const distillRes = await distillTasteMemory(
      {
        preferences: prefs,
        pinnedRules,
        ratings: state.ratings || [],
        history: state.history || [],
        validityFeedback: historySummary.validityFeedback || [],
      },
      {
        ideatorConfig: config.ideator,
        env: options.env,
        agyExecImpl: options.agyExecImpl,
        existsSyncImpl: options.existsSyncImpl,
        maxNewRules: Math.max(1, maxMemoryRules - pinnedRules.length),
        onProgress: (evt) =>
          reportProgress({
            ...evt,
            approxAgyTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
            approxDecisionTokens: deltaDecisionTokens,
            approxTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
          }),
      },
    );
    if (
      distillRes.status !== 'unconfigured' &&
      distillRes.status !== 'disabled' &&
      distillRes.status !== 'no_signals'
    ) {
      deltaIdeatorCalls += 1;
      ideatorCallsRemaining = Math.max(0, ideatorCallsRemaining - 1);
      const dTok =
        Number(distillRes.usage?.inputTokens || 0) + Number(distillRes.usage?.outputTokens || 0);
      deltaIdeatorTokens += dTok;
      deltaAgyTokens += dTok;
      tokensRemaining = Math.max(0, tokensRemaining - dTok);
      reportProgress({
        phase: 'distilled',
        approxAgyTokens: deltaAgyTokens,
        approxDecisionTokens: deltaDecisionTokens,
        approxTokens: deltaAgyTokens,
      });
    }
    if (distillRes.ok) {
      autoDistilledRules = distillRes.rules;
      autoDistillStatus = 'ok';
      autoDistillError = '';
      const preview = applyDistilledTasteRules(state, distillRes.rules, {
        now,
        maxRules: maxMemoryRules,
        status: 'ok',
        error: '',
      });
      state = preview.state;
      historySummary = buildFeedbackSummary(state, config);
    } else if (distillRes.status && distillRes.status !== 'no_signals') {
      autoDistillStatus = distillRes.status;
      autoDistillError = distillRes.error || '';
    }
  }

  let candidates;
  let builtSnapshot = null;
  let discoveredTranscripts = null;
  const liveBranchesByRepo = new Map();
  const scanLookbackMs = Math.max(1, Number(config.harvester?.lookbackHours ?? 72)) * 3600_000;
  const scanNowMs = now.getTime();
  const scannedSessionIds = new Set(
    state.sessions
      .filter((s) => {
        if (!s?.conversationId) return false;
        const ts = Date.parse(s.lastActivityAt || s.observedAt || s.startedAt || '');
        if (!Number.isFinite(ts)) return true;
        return scanNowMs - ts <= scanLookbackMs;
      })
      .map((s) => s.conversationId),
  );
  const observedSessionsToPersist = new Map();
  const trackObservedSession = (sess) => {
    if (!sess || !sess.conversationId || String(sess.conversationId).trim().length < 12) return;
    const id = String(sess.conversationId).trim();
    const prev = observedSessionsToPersist.get(id);
    observedSessionsToPersist.set(id, {
      conversationId: id,
      workspaceRoot: sess.workspaceRoot || prev?.workspaceRoot || '',
      label: sess.label || prev?.label || '',
      observedAt: sess.observedAt || prev?.observedAt || '',
    });
  };
  if (Array.isArray(options.candidates)) {
    candidates = options.candidates;
    for (const c of candidates) {
      if (c?.sourceSessionId) scannedSessionIds.add(c.sourceSessionId);
      if (c?.conversationId) scannedSessionIds.add(c.conversationId);
      if (Array.isArray(c?.linkedSessionIds)) {
        for (const sid of c.linkedSessionIds) if (sid) scannedSessionIds.add(sid);
      }
    }
  } else {
    const maxCandidates = Number(config.harvester?.maxCandidatesPerScan ?? 8);
    const literalCandidates = harvestCandidates({
      workspaceRoot: options.workspaceRoot || '',
      preferredWorkspaceRoot: options.preferredWorkspaceRoot || '',
      brainDir: options.brainDir,
      brainDirs: options.brainDirs,
      trackedSessions: state.sessions,
      lookbackHours: config.harvester?.lookbackHours,
      maxSessions: config.harvester?.maxSessionsPerScan,
      maxCandidates,
      nowMs: now.getTime(),
      transcripts: options.transcripts,
      excludeFingerprints,
      ignoreRepos: prefs.ignoreRepos,
      proposals: state.proposals,
      liveBranchesByRepo,
    });
    for (const c of literalCandidates) {
      if (c?.sourceSessionId) scannedSessionIds.add(c.sourceSessionId);
      if (c?.conversationId) scannedSessionIds.add(c.conversationId);
      if (Array.isArray(c?.linkedSessions)) {
        for (const ls of c.linkedSessions) {
          if (ls?.hasFullId) {
            trackObservedSession({
              conversationId: ls.id,
              workspaceRoot: c.repoPath || '',
              label: ls.label || '',
              observedAt: ls.observedAt || '',
            });
          }
        }
      }
    }

    let snapshotBuilt = false;
    const snapshotSessionRepos = new Set();
    let creativeCandidates = [];

    if (ideatorEnabled && ideatorCallsRemaining > 0 && tokensRemaining > 0) {
      const snapshot = buildCrossSessionSnapshot({
        workspaceRoot: options.workspaceRoot || '',
        preferredWorkspaceRoot: options.preferredWorkspaceRoot || '',
        brainDir: options.brainDir,
        brainDirs: options.brainDirs,
        trackedSessions: state.sessions,
        lookbackHours: config.harvester?.lookbackHours,
        maxSessionsContext: config.ideator?.maxSessionsContext ?? 8,
        nowMs: now.getTime(),
        transcripts: options.transcripts,
        focusRepos: prefs.focusRepos,
        ignoreRepos: prefs.ignoreRepos,
      });
      builtSnapshot = snapshot;
      snapshotBuilt = true;
      for (const s of snapshot.sessions || []) {
        if (s?.conversationId) {
          scannedSessionIds.add(s.conversationId);
          trackObservedSession({
            conversationId: s.conversationId,
            workspaceRoot: s.repoPath || '',
            label: s.label || '',
            observedAt: s.latestAt || '',
          });
        }
        if (s?.repoPath) snapshotSessionRepos.add(path.resolve(s.repoPath));
      }
      // Enrich active snapshot repos with optional read-only Project Laws, Cross-Review Debt, AST insights & Cross-Repo context
      const ambCfg = config.ambientContext || {};
      const ambientHashParts = [];
      for (const r of snapshot.repos || []) {
        if (!r?.repoPath) continue;
        if (ambCfg.projectLaws !== false) {
          r.projectLaws = collectRepoProjectLaws(r.repoPath);
          if (r.projectLaws.lawsHash) ambientHashParts.push(`law:${r.repoName}:${r.projectLaws.lawsHash}`);
        }
        if (ambCfg.reviewDebt !== false) {
          r.reviewDebt = collectRepoReviewDebt(r.repoPath, { now });
          if (r.reviewDebt.reviewDebtHash) ambientHashParts.push(`debt:${r.repoName}:${r.reviewDebt.reviewDebtHash}`);
        }
        if (ambCfg.astGraph !== false) {
          r.astInsights = queryAstRepoInsights(r.repoPath);
          if (r.astInsights?.astHash) ambientHashParts.push(`ast:${r.repoName}:${r.astInsights.astHash}`);
        }
      }
      if (ambCfg.crossRepo !== false) {
        const xrRepoPaths = [
          ...(snapshot.repos || []).map((r) => r.repoPath),
          ...(config.backlog?.registeredRepos || [])
            .filter((r) => !isRepoIgnored({ repoPath: r.path, repoName: r.name }, prefs.ignoreRepos))
            .map((r) => r.path),
        ];
        snapshot.crossRepoContext = buildCrossRepoContext(xrRepoPaths, {
          backlogRepos: state.backlog?.repos,
        });
        if (snapshot.crossRepoContext.crossRepoHash) {
          ambientHashParts.push(`xr:${snapshot.crossRepoContext.crossRepoHash}`);
        }
      }
      const ratingsSig = (state.ratings || [])
        .slice(-20)
        .map((r) => `${r.id}:${r.rating}:${r.at || ''}`)
        .join('|');
      const tasteSig = [
        prefs.impactFocus.join(','),
        prefs.avoidWork.join(','),
        prefs.focusRepos.join(','),
        prefs.ignoreRepos.join(','),
        prefs.customGuidance,
        (state.tasteMemory?.rules || []).map((r) => `${r.id}:${r.pinned ? 1 : 0}:${r.text}`).join('|'),
        ...ambientHashParts,
      ]
        .filter(Boolean)
        .join('\n');
      const combinedSig = [IDEATOR_PROMPT_VERSION, ratingsSig, tasteSig].filter(Boolean).join('\n');
      const effectiveContextHash = crypto
        .createHash('sha1')
        .update(`${snapshot.contextHash}\n${combinedSig}`)
        .digest('hex')
        .slice(0, 16);
      const contextChanged =
        options.forceIdeate === true ||
        !state.lastIdeatorContextHash ||
        effectiveContextHash !== state.lastIdeatorContextHash;

      if (contextChanged && (snapshot.sessions.length > 0 || snapshot.repos.length > 0)) {
        const activeProposed = state.proposals.filter(
          (p) => p.status === 'proposed' && !isRepoIgnored(p, prefs.ignoreRepos),
        );
        const existingTitles = state.proposals.slice(0, 15).map((p) => p.title);
        const droppedTitles = Object.values(state.droppedFingerprints || {})
          .slice(0, 15)
          .map((d) => d.title)
          .filter(Boolean);
        const ideatorExclude = new Set([
          ...excludeFingerprints,
          ...state.proposals.map((p) => p.fingerprint),
          ...literalCandidates.map((c) => c.fingerprint),
        ]);
        const ideaRes = await generateCreativeCandidates(snapshot, {
          ideatorConfig: config.ideator,
          env: options.env,
          agyExecImpl: options.agyExecImpl,
          existsSyncImpl: options.existsSyncImpl,
          maxIdeas: config.ideator?.maxIdeasPerScan ?? 4,
          maxDiffLines: config.budget?.maxDiffLines ?? 250,
          existingTitles,
          activeProposals: activeProposed,
          droppedTitles,
          historySummary,
          excludeFingerprints: ideatorExclude,
          now,
          onProgress: (evt) =>
            reportProgress({
              ...evt,
              approxAgyTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
              approxDecisionTokens: deltaDecisionTokens,
              approxTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
            }),
        });
        nextIdeatorStatus = ideaRes.status || (ideaRes.ok ? 'ok' : 'error');
        nextIdeatorError = ideaRes.ok ? '' : ideaRes.error || '';
        if (
          ideaRes.status !== 'unconfigured' &&
          ideaRes.status !== 'disabled' &&
          ideaRes.status !== 'empty_context'
        ) {
          deltaIdeatorCalls += 1;
          ideatorCallsRemaining = Math.max(0, ideatorCallsRemaining - 1);
          const ideaTokens =
            Number(ideaRes.usage?.inputTokens || 0) + Number(ideaRes.usage?.outputTokens || 0);
          deltaIdeatorTokens += ideaTokens;
          deltaAgyTokens += ideaTokens;
          tokensRemaining = Math.max(0, tokensRemaining - ideaTokens);
          nextIdeatorAt = now.toISOString();
          reportProgress({
            phase: 'ideated',
            approxAgyTokens: deltaAgyTokens,
            approxDecisionTokens: deltaDecisionTokens,
            approxTokens: deltaAgyTokens,
          });
        }
        if (ideaRes.ok && ideaRes.status === 'ok') {
          creativeCandidates = ideaRes.ideas || [];
          reducerStaleReviews = ideaRes.staleReviews || [];
          ideatorCount = creativeCandidates.length;
          nextIdeatorContextHash = effectiveContextHash;
        }
      }
    }

      if (!snapshotBuilt) {
        if (Array.isArray(options.transcripts)) {
          discoveredTranscripts = options.transcripts;
          for (const t of options.transcripts) {
            if (t?.conversationId) scannedSessionIds.add(t.conversationId);
          }
        } else {
          const discovered = discoverRecentTranscripts({
            brainDir: options.brainDir,
            brainDirs: options.brainDirs,
            trackedSessions: state.sessions,
            lookbackHours: config.harvester?.lookbackHours,
            maxSessions: config.harvester?.maxSessionsPerScan,
            nowMs: now.getTime(),
          });
          discoveredTranscripts = discovered;
          for (const d of discovered) {
            if (d?.conversationId) scannedSessionIds.add(d.conversationId);
          }
        }
      }

      // Interleave creative + literal candidates so creative branch/cross-session ideas
    // aren't crowded out when literal TODOs or offers fill the scan cap.
    const merged = [];
    const seen = new Set();
    const maxLen = Math.max(creativeCandidates.length, literalCandidates.length);
    for (let i = 0; i < maxLen && merged.length < maxCandidates; i += 1) {
      for (const c of [creativeCandidates[i], literalCandidates[i]]) {
        if (!c || seen.has(c.fingerprint)) continue;
        seen.add(c.fingerprint);
        merged.push(c);
        if (merged.length >= maxCandidates) break;
      }
    }
    // Idle backfill from watched Projects & Backlog dependency graphs:
    // When a registered non-ignored repo has no recent chat, OR active inbox proposals
    // are below `idleBackfillThreshold`, sync changed planning docs (hash-cached) and
    // surface the top unblocked items so quiet repos keep moving without a prompt.
    const backlogCfg = normalizeBacklogConfig(config.backlog || {});
    if (backlogCfg.enabled && backlogCfg.registeredRepos.length > 0 && options.backlog !== false) {
      const activeChatRepos = new Set(snapshotSessionRepos);
      for (const c of [...literalCandidates, ...creativeCandidates]) {
        if (c?.repoPath) activeChatRepos.add(path.resolve(c.repoPath));
      }
      const cutoffMs = now.getTime() - Number(config.harvester?.lookbackHours ?? 72) * 3600 * 1000;
      for (const s of state.sessions || []) {
        if (!s?.workspaceRoot) continue;
        const ts = Date.parse(s.lastSeenAt || s.startedAt || '');
        if (!Number.isFinite(ts) || ts >= cutoffMs) {
          activeChatRepos.add(path.resolve(s.workspaceRoot));
        }
      }
      const activeVisibleCount =
        state.proposals.filter(
          (p) => p.status === 'proposed' && !isRepoIgnored(p, prefs.ignoreRepos),
        ).length + merged.length;
      const scopedWs = options.workspaceRoot
        ? resolvePrimaryRepoRoot(findGitRootFast(options.workspaceRoot) || options.workspaceRoot)
        : '';
      const backoffMs = Math.max(0, Number(backlogCfg.docRefreshCooldownMinutes ?? 60)) * 60 * 1000;
      const maxBacklogTotal = Math.max(2, Math.min(6, backlogCfg.maxUnblockedPerRepo * 2));
      const allActiveAndWatchedPaths = [
        ...Array.from(activeChatRepos),
        ...backlogCfg.registeredRepos
          .filter((r) => !isRepoIgnored({ repoPath: r.path, repoName: r.name }, prefs.ignoreRepos))
          .map((r) => r.path),
      ];
      const idleCrossRepoContext =
        config.ambientContext?.crossRepo !== false
          ? buildCrossRepoContext(allActiveAndWatchedPaths, { backlogRepos: state.backlog?.repos })
          : null;
      let addedFromBacklog = 0;

      for (const reg of backlogCfg.registeredRepos) {
        if (addedFromBacklog >= maxBacklogTotal) break;
        if (isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos)) continue;
        if (scopedWs && path.resolve(reg.path) !== path.resolve(scopedWs)) continue;
        if (!fs.existsSync(reg.path) || !fs.existsSync(path.join(reg.path, '.git'))) continue;

        const isQuietRepo = !activeChatRepos.has(path.resolve(reg.path));
        const needsBackfill =
          isQuietRepo || activeVisibleCount + addedFromBacklog < backlogCfg.idleBackfillThreshold;
        if (!needsBackfill) continue;

        const bundle = collectRepoAmbientBundle(reg.path, config, state, idleCrossRepoContext, { now });
        const { repoCtx, roadmapDocs, projectLaws, reviewDebt, astInsights, sourceHash, ambientSummary } = bundle;

        let curBacklogState = normalizeBacklogState(state.backlog);
        let entry = curBacklogState.repos[reg.path];
        const lastAttemptMs = entry?.lastAttemptAt ? Date.parse(entry.lastAttemptAt) : 0;
        const inBacklogBackoff =
          entry &&
          entry.lastStatus &&
          entry.lastStatus !== 'ok' &&
          entry.lastStatus !== 'idle' &&
          Number.isFinite(lastAttemptMs) &&
          lastAttemptMs > 0 &&
          now.getTime() - lastAttemptMs < backoffMs;

        const hasLlmSignals =
          roadmapDocs.files.length > 0 ||
          (roadmapDocs.openChecklists?.length || 0) > 0 ||
          reviewDebt.items.length > 0 ||
          Boolean(
            astInsights?.available &&
              ((astInsights.untestedHighFanInHubs || []).length > 0 || (astInsights.driftFindings || []).length > 0),
          );
        const hasPlanningSource = hasLlmSignals || roadmapDocs.manifestItems.length > 0;
        const hashChanged =
          !entry || !entry.sourceHash || entry.sourceHash !== sourceHash || entry.lastStatus === 'partial';
        const needsLlmExtract = hasLlmSignals;

        if (
          hasPlanningSource &&
          hashChanged &&
          !inBacklogBackoff &&
          (!needsLlmExtract || (ideatorEnabled && ideatorCallsRemaining > 0 && tokensRemaining > 0))
        ) {
          const extractRes = await extractRepoBacklog(
            {
              repoContext: repoCtx,
              roadmapDocs,
              projectLaws,
              reviewDebt,
              astInsights,
              crossRepoContext: bundle.crossRepoContext,
              existingItems: entry?.items || [],
              preferences: historySummary.preferences,
              tasteRules: historySummary.tasteRules,
            },
            {
              ideatorConfig: config.ideator,
              env: options.env,
              agyExecImpl: options.agyExecImpl,
              existsSyncImpl: options.existsSyncImpl,
              maxItems: Math.min(12, backlogCfg.maxItemsPerRepo),
              onProgress: (evt) =>
                reportProgress({
                  ...evt,
                  approxAgyTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
                  approxDecisionTokens: deltaDecisionTokens,
                  approxTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
                }),
            },
          );
          if (
            extractRes.model !== 'manifest' &&
            extractRes.model !== 'manifest_fallback' &&
            extractRes.status !== 'unconfigured' &&
            extractRes.status !== 'disabled' &&
            extractRes.status !== 'no_docs'
          ) {
            deltaIdeatorCalls += 1;
            ideatorCallsRemaining = Math.max(0, ideatorCallsRemaining - 1);
            const bTok =
              Number(extractRes.usage?.inputTokens || 0) + Number(extractRes.usage?.outputTokens || 0);
            deltaIdeatorTokens += bTok;
            deltaAgyTokens += bTok;
            tokensRemaining = Math.max(0, tokensRemaining - bTok);
            reportProgress({
              phase: 'synced_backlog',
              approxAgyTokens: deltaAgyTokens,
              approxDecisionTokens: deltaDecisionTokens,
              approxTokens: deltaAgyTokens,
            });
          }
          if (extractRes.ok) {
            const isPartial = extractRes.model === 'manifest_fallback';
            const nextStatus = isPartial ? 'partial' : 'ok';
            const nextHash = isPartial ? entry?.sourceHash || '' : sourceHash;
            const nextError = isPartial ? extractRes.warning || 'Loaded manifest fallback; markdown doc scan failed.' : '';
            pendingBacklogSyncs.push({
              repoPath: reg.path,
              repoName: reg.name,
              items: extractRes.items,
              sourceHash: nextHash,
              status: nextStatus,
              error: nextError,
              ambientSummary,
            });
            const preview = applySyncedBacklogItems(state, reg.path, reg.name, extractRes.items, {
              now,
              maxItemsPerRepo: backlogCfg.maxItemsPerRepo,
              sourceHash: nextHash,
              status: nextStatus,
              error: nextError,
              ambientSummary,
            });
            state = preview.state;
            entry = preview.entry;
          } else if (extractRes.status && extractRes.status !== 'no_docs') {
            pendingBacklogSyncs.push({
              repoPath: reg.path,
              repoName: reg.name,
              items: null,
              sourceHash: entry?.sourceHash || '',
              status: extractRes.status,
              error: extractRes.error || '',
              ambientSummary,
            });
          }
        }

        if (!entry || !Array.isArray(entry.items) || entry.items.length === 0) continue;
        const graph = evaluateBacklogGraph(entry.items);
        let pickedForRepo = 0;
        for (const item of graph.readyItems) {
          if (pickedForRepo >= backlogCfg.maxUnblockedPerRepo) break;
          if (addedFromBacklog >= maxBacklogTotal) break;
          const cand = makeCandidate({
            title: item.title,
            category: 'roadmap',
            sourceKind: 'backlog',
            angle: 'roadmap_unblocked',
            ...(item.ideaSize ? { ideaSize: item.ideaSize } : {}),
            repoPath: reg.path,
            repoName: reg.name,
            files: item.files,
            evidence: item.sourceDoc
              ? `Unblocked roadmap item from ${item.sourceDoc} (${item.key})`
              : `Unblocked backlog item in ${reg.name} (${item.key})`,
            impactSummary:
              item.summary ||
              `Next unblocked deliverable in ${reg.name}${item.unblocksCount > 0 ? `, unblocking ${item.unblocksCount} downstream item${item.unblocksCount === 1 ? '' : 's'}` : ''}.`,
            technicalNotes:
              item.technicalNotes ||
              [
                `What's new: implement unblocked backlog item "${item.title}" (${item.key})${item.summary ? ` - ${item.summary}` : ''}.`,
                item.sourceDoc ? `Source: ${item.sourceDoc}.` : '',
                Array.isArray(item.files) && item.files.length > 0 ? `Target files: ${item.files.slice(0, 4).join(', ')}.` : '',
                repoCtx.testHint ? `Verify with ${repoCtx.testHint}.` : '',
              ]
                .filter(Boolean)
                .join(' ')
                .slice(0, 420),
            testHint: repoCtx.testHint || '',
            recentCommits: repoCtx.recentCommits || [],
            branchContext: repoCtx.currentBranch || repoCtx.defaultBranch || 'main',
            backlogItemId: item.id,
            backlogKey: item.key,
            sourceDoc: item.sourceDoc || '',
            ...(item.taskSpec ? { taskSpec: item.taskSpec } : {}),
            ...(normalizeSpecRelPath(item.specPath) ? { specPath: normalizeSpecRelPath(item.specPath) } : {}),
            unblocksCount: item.unblocksCount || 0,
          });
          if (seen.has(cand.fingerprint)) continue;
          if (excludeFingerprints.has(cand.fingerprint)) continue;
          const existingProp = existingByFingerprint.get(cand.fingerprint);
          if (existingProp && TERMINAL_STATUSES.has(existingProp.status)) continue;
          seen.add(cand.fingerprint);
          merged.push(cand);
          pickedForRepo += 1;
          addedFromBacklog += 1;
          backlogCandidatesCount += 1;
        }
      }
    }

    // Backfill existing unscored `proposed` items once Decisions API budget is available so proposals
    // previously held due to a daily cap or auth error self-heal automatically.
    // Never backfill items that already have a valid decision or permanent api_error.
    if (decisionCallsRemaining > 0 && decisionTokensRemaining > 0) {
      const unscoredExisting = state.proposals.filter(
        (p) =>
          p.status === 'proposed' &&
          !p.decision &&
          p.decisionStatus !== 'api_error' &&
          !isRepoIgnored(p, prefs.ignoreRepos) &&
          !seen.has(p.fingerprint),
      );
      for (const p of unscoredExisting) {
        if (merged.length >= maxCandidates + 4) break;
        seen.add(p.fingerprint);
        merged.push(p);
      }
    }
    candidates = merged;
  }

  const scoredCandidates = [];
  let scoredCount = 0;
  let reusedScoreCount = 0;
  let unconfiguredCount = 0;
  let errorCount = 0;
  let firstError = '';
  let authAbortStatus = '';
  let authAbortError = '';
  let detectedNeedsReauth = false;
  let deltaDecisionCalls = 0;

  // When daily Decisions API budget is exhausted and Vertex ADC is active, run one cheap
  // local ADC check (zero Decisions API calls) so an expired ADC session is never masked
  // behind a misleading "raise Decision calls" cap error.
  if (candidates.length > 0 && (decisionCallsRemaining <= 0 || decisionTokensRemaining <= 0)) {
    const preAuth = resolveDecisionsAuth(
      config.decisions,
      options.env || process.env,
      authOpts(options),
    );
    if (preAuth.configured && preAuth.authType === 'vertex') {
      const resolveAdc =
        typeof options.resolveAdcTokenImpl === 'function'
          ? options.resolveAdcTokenImpl
          : resolveVertexAdcToken;
      const adcRes = await resolveAdc({
        env: options.env || process.env,
        fetchImpl: options.fetchImpl,
        execFileSyncImpl: options.execFileSyncImpl,
        platform: options.platform,
        nowMs: now.getTime(),
      });
      if (!adcRes?.ok || !adcRes.accessToken) {
        authAbortStatus = 'auth_error';
        authAbortError = adcRes?.error || 'Failed to resolve Google Cloud Vertex AI ADC access token.';
        detectedNeedsReauth = Boolean(adcRes?.needsReauth || isAdcReauthError(authAbortError));
        if (!firstError) firstError = authAbortError;
      }
    }
  }

  const lawsCacheByRepo = new Map();
  const astEnabled = config.ambientContext?.astGraph !== false;
  const lawsEnabled = config.ambientContext?.projectLaws !== false;
  const scanThreads = collectActiveThreads(state, config, {
    now,
    snapshot: builtSnapshot,
    transcripts: discoveredTranscripts,
    brainDir: options.brainDir,
    brainDirs: options.brainDirs,
    scanBrain: builtSnapshot ? false : undefined,
  });

  for (const rawCandidate of candidates) {
    const legacyFingerprints = computeLegacyTruncatedFingerprints(rawCandidate.repoPath, rawCandidate.title);
    let existing = existingByFingerprint.get(rawCandidate.fingerprint);
    let matchedLegacy = false;
    if (!existing && legacyFingerprints.length > 0) {
      for (const legacyFp of legacyFingerprints) {
        const legacyExisting = existingByFingerprint.get(legacyFp);
        if (legacyExisting && isLegacyTruncatedFingerprintMatch(legacyExisting, rawCandidate.title)) {
          existing = legacyExisting;
          matchedLegacy = true;
          break;
        }
      }
    }
    if (existing && TERMINAL_STATUSES.has(existing.status)) {
      continue;
    }
    if (
      !existing &&
      options.includeDropped !== true &&
      (state.droppedFingerprints?.[rawCandidate.fingerprint] ||
        legacyFingerprints.some((fp) => state.droppedFingerprints?.[fp]))
    ) {
      continue;
    }

    // Enrich candidate with fast read-only AST blast radius + targeted tests + compact Project Laws
    let candidate = matchedLegacy
      ? { ...rawCandidate, fingerprint: existing.fingerprint, id: existing.id }
      : rawCandidate;
    if (candidate.repoPath && fs.existsSync(candidate.repoPath)) {
      const enrich = {};
      if (astEnabled && Array.isArray(candidate.files) && candidate.files.length > 0 && !candidate.astBlastRadius) {
        const mentionedTests = extractMentionedTestFiles(
          `${candidate.title || ''}\n${candidate.technicalNotes || ''}\n${candidate.implementationSketch || ''}`,
          candidate.repoPath,
          candidate.files,
        );
        const filesForAst = Array.from(new Set([...candidate.files, ...mentionedTests]));
        const astInfo = queryAstBlastAndTests(candidate.repoPath, filesForAst);
        if (astInfo) {
          if (astInfo.blastRadius) enrich.astBlastRadius = astInfo.blastRadius;
          if (
            astInfo.targetedTestCommand &&
            verifyTargetedTestCommandForRepo(candidate.repoPath, astInfo.targetedTestCommand, filesForAst)
          ) {
            enrich.targetedTestCommand = astInfo.targetedTestCommand;
          }
          if (astInfo.symbols?.length) enrich.astSymbols = astInfo.symbols;
        }
      }
      if (lawsEnabled && !candidate.projectLawsDigest) {
        if (!lawsCacheByRepo.has(candidate.repoPath)) {
          lawsCacheByRepo.set(candidate.repoPath, collectRepoProjectLaws(candidate.repoPath));
        }
        const laws = lawsCacheByRepo.get(candidate.repoPath);
        if (laws?.digest) enrich.projectLawsDigest = laws.digest.slice(0, 400);
      }
      if (Object.keys(enrich).length > 0) {
        candidate = { ...candidate, ...enrich };
      }
    }

    let decision = null;
    let decisionStatus = 'unscored';
    let decisionError = '';

    if (
      options.reuseExistingScores === true &&
      existing &&
      existing.decision &&
      existing.decisionStatus === 'scored'
    ) {
      decision = existing.decision;
      decisionStatus = 'scored';
      reusedScoreCount += 1;
    } else if (authAbortStatus) {
      if (existing && existing.decision && existing.decisionStatus === 'scored') {
        decision = existing.decision;
        decisionStatus = 'scored';
        reusedScoreCount += 1;
      } else {
        decision = null;
        decisionStatus = authAbortStatus;
        decisionError = authAbortError;
        if (authAbortStatus === 'unconfigured') {
          unconfiguredCount += 1;
        } else {
          errorCount += 1;
        }
      }
    } else if (decisionTokensRemaining <= 0) {
      if (existing && existing.decision && existing.decisionStatus === 'scored') {
        decision = existing.decision;
        decisionStatus = 'scored';
        reusedScoreCount += 1;
      } else {
        decisionStatus = 'budget_exhausted';
        decisionError = `Daily Decisions API token cap reached (${initialBudget.decisionTokensUsed + deltaDecisionTokens}/${initialBudget.decisionTokensCap}); new candidate held as unscored proposal. Raise Decision token limit under Budget & calibration to score more today.`;
        if (!firstError) firstError = decisionError;
      }
    } else if (decisionCallsRemaining <= 0) {
      if (existing && existing.decision && existing.decisionStatus === 'scored') {
        decision = existing.decision;
        decisionStatus = 'scored';
        reusedScoreCount += 1;
      } else {
        decisionStatus = 'budget_exhausted';
        decisionError = `Daily Gemini Decisions API call cap reached (${initialBudget.decisionCallsUsed}/${initialBudget.decisionCallsCap}); new candidate held as unscored proposal. Raise Decision calls under Budget & calibration to score more today.`;
        if (!firstError) firstError = decisionError;
      }
    } else {
      const estDecisionTokens =
        estimateTokensFromText(`${candidate.title}\n${candidate.impactSummary || ''}\n${candidate.evidence || ''}`) + 220;
      reportProgress({
        phase: 'scoring',
        approxAgyTokens: deltaAgyTokens,
        approxDecisionTokens: deltaDecisionTokens + estDecisionTokens,
        approxTokens: deltaAgyTokens,
      });
      const res = await scoreCandidateWithDecisions(candidate, {
        config: config.decisions,
        historySummary,
        fetchImpl: options.fetchImpl,
        env: options.env,
        readKeychainImpl: options.readKeychainImpl,
        resolveAdcTokenImpl: options.resolveAdcTokenImpl,
      });
      if (res.ok && res.decision) {
        decision = res.decision;
        decisionStatus = 'scored';
        scoredCount += 1;
        decisionCallsRemaining = Math.max(0, decisionCallsRemaining - 1);
        deltaDecisionCalls += 1;
        const reportedTokens =
          Number(decision.usage?.inputTokens || 0) + Number(decision.usage?.outputTokens || 0);
        const callTokens = reportedTokens > 0 ? reportedTokens : estDecisionTokens;
        deltaDecisionTokens += callTokens;
        decisionTokensRemaining = Math.max(0, decisionTokensRemaining - callTokens);
        reportProgress({
          phase: 'scored',
          approxAgyTokens: deltaAgyTokens,
          approxDecisionTokens: deltaDecisionTokens,
          approxTokens: deltaAgyTokens,
        });
      } else {
        decision = null;
        decisionStatus = res.status || 'error';
        decisionError = res.error || 'Gemini Decisions API scoring failed.';
        if (!firstError) firstError = decisionError;
        if (decisionStatus === 'unconfigured') {
          unconfiguredCount += 1;
          authAbortStatus = 'unconfigured';
          authAbortError = decisionError;
        } else if (decisionStatus === 'auth_error') {
          // Unauthenticated/rejected requests (local ADC failure or HTTP 401/403) are not
          // billed scoring calls, so never charge dailyDecisionCalls and abort remaining batch.
          errorCount += 1;
          authAbortStatus = 'auth_error';
          authAbortError = decisionError;
          if (res.needsReauth || isAdcReauthError(decisionError)) {
            detectedNeedsReauth = true;
          }
        } else {
          errorCount += 1;
          if (res.apiCallAttempted !== false) {
            decisionCallsRemaining = Math.max(0, decisionCallsRemaining - 1);
            deltaDecisionCalls += 1;
          }
        }
      }
    }

    if (existing) {
      candidate = {
        ...candidate,
        ...(Number(existing.sourceThreadTurnSeq) > 0
          ? { sourceThreadTurnSeq: existing.sourceThreadTurnSeq }
          : {}),
        ...(existing.sourceThreadEvaluatedAt
          ? { sourceThreadEvaluatedAt: existing.sourceThreadEvaluatedAt }
          : {}),
        ...(Number(existing.sourceThreadMtimeMs) > 0
          ? { sourceThreadMtimeMs: existing.sourceThreadMtimeMs }
          : {}),
        ...(existing.sourceThreadCursors && typeof existing.sourceThreadCursors === 'object'
          ? { sourceThreadCursors: existing.sourceThreadCursors }
          : {}),
      };
    }
    candidate = stampProposalThreadCursors(candidate, scanThreads, now);
    let activeThreadHold;
    if (existing?.gate?.threadContinued === true) {
      activeThreadHold = {
        blocked: true,
        matched: true,
        threadContinued: true,
        matchType: existing.gate.heldMatchType || 'session',
        threadIds: Array.isArray(existing.gate.heldThreadIds) ? existing.gate.heldThreadIds : [],
        reason:
          existing.gate.reason ||
          'Held: source conversation thread continued after this idea was generated; requires manual approval.',
      };
    } else {
      const threadMatch = matchProposalToActiveThread(candidate, scanThreads, { config, now });
      activeThreadHold =
        threadMatch.blocked || mode !== 'auto-budget'
          ? threadMatch
          : await checkProposalThreadsLiveRunState(candidate, scanThreads, options);
    }

    const gate = evaluateBranchPrediction(decision, {
      mode,
      decisionsConfig: config.decisions,
      autoshipConfig: config.autoship,
      calibrationConfig: config.calibration,
      stats: state.stats,
      userRating: existing?.rating || null,
      ideaSize: normalizeIdeaSize(candidate.ideaSize) || normalizeIdeaSize(existing?.ideaSize) || '',
      budgetRemaining: { tokens: tokensRemaining },
      tokenLimitOverflow,
      activeThreadHold,
    });

    scoredCandidates.push({
      ...candidate,
      decision,
      decisionStatus,
      decisionError,
      gate,
    });
  }

  // Re-read the latest persisted state right before merging so concurrent mutations
  // (e.g., user discarding/adopting a proposal, toggling mode, or Stop hook recording
  // a session while Decisions API scoring was in flight) are never clobbered.
  const latest = loadSyncedStateAndConfig({ ...options, now });
  const effectiveMode =
    options.mode === 'auto-budget' || options.mode === 'propose'
      ? options.mode
      : latest.state.mode || latest.config.mode || mode;
  let mergedState = {
    ...latest.state,
    mode: effectiveMode,
    lastScanByWorkspace: { ...(latest.state.lastScanByWorkspace || {}) },
    droppedFingerprints: { ...(latest.state.droppedFingerprints || {}) },
    dailyUsage: {
      ...latest.state.dailyUsage,
      decisionCalls: Number(latest.state.dailyUsage.decisionCalls || 0) + deltaDecisionCalls,
      ...(deltaDecisionCalls > 0 || latest.state.dailyUsage.authErrorCallsReconciled === true
        ? { authErrorCallsReconciled: true }
        : {}),
      ideatorCalls: Number(latest.state.dailyUsage.ideatorCalls || 0) + deltaIdeatorCalls,
      ideatorTokensUsed: Number(latest.state.dailyUsage.ideatorTokensUsed || 0) + deltaIdeatorTokens,
      decisionTokensUsed: Number(latest.state.dailyUsage.decisionTokensUsed || 0) + deltaDecisionTokens,
      tokensUsed: Number(latest.state.dailyUsage.tokensUsed || 0) + deltaAgyTokens,
    },
    stats: {
      ...latest.state.stats,
      decisionCallsTotal: Number(latest.state.stats.decisionCallsTotal || 0) + deltaDecisionCalls,
      ideatorCallsTotal: Number(latest.state.stats.ideatorCallsTotal || 0) + deltaIdeatorCalls,
      lifetimeAgyTokensUsed: Number(latest.state.stats.lifetimeAgyTokensUsed || 0) + deltaAgyTokens,
      lifetimeDecisionTokensUsed:
        Number(latest.state.stats.lifetimeDecisionTokensUsed || 0) + deltaDecisionTokens,
      lifetimeTokensUsed:
        Number(latest.state.stats.lifetimeTokensUsed || 0) + deltaAgyTokens + deltaDecisionTokens,
    },
    lastIdeatorAt: nextIdeatorAt,
    lastIdeatorContextHash: nextIdeatorContextHash,
    lastIdeatorStatus: nextIdeatorStatus,
    lastIdeatorError: nextIdeatorError,
    lastScanSessionsCount: Array.isArray(options.candidates)
      ? Number(latest.state.lastScanSessionsCount || 0)
      : scannedSessionIds.size,
  };
  for (const obs of observedSessionsToPersist.values()) {
    mergedState = recordSessionObservation(mergedState, { ...obs, metadataOnly: true }, now);
  }
  if (autoDistilledRules) {
    mergedState = applyDistilledTasteRules(mergedState, autoDistilledRules, {
      now,
      maxRules: maxMemoryRules,
      signalCountSnapshot: curMem.signalCounter,
      status: autoDistillStatus || 'ok',
      error: autoDistillError || '',
    }).state;
    mergedState.lastIdeatorContextHash = nextIdeatorContextHash;
  } else if (autoDistillStatus) {
    const latestMem = normalizeTasteMemory(mergedState.tasteMemory, 0);
    mergedState.tasteMemory = {
      ...latestMem,
      lastDistillAttemptAt: now.toISOString(),
      lastStatus: autoDistillStatus,
      lastError: autoDistillError,
    };
  }
  for (const syncOp of pendingBacklogSyncs) {
    if (Array.isArray(syncOp.items)) {
      mergedState = applySyncedBacklogItems(
        mergedState,
        syncOp.repoPath,
        syncOp.repoName,
        syncOp.items,
        {
          now,
          maxItemsPerRepo: latest.config.backlog?.maxItemsPerRepo ?? 18,
          sourceHash: syncOp.sourceHash,
          status: syncOp.status || 'ok',
          error: syncOp.error || '',
          ambientSummary: syncOp.ambientSummary,
        },
      ).state;
    } else if (syncOp.status) {
      const latestBacklog = normalizeBacklogState(mergedState.backlog);
      const prevEntry = latestBacklog.repos[syncOp.repoPath] || {
        repoPath: syncOp.repoPath,
        repoName: syncOp.repoName,
        lastSyncedAt: null,
        lastAttemptAt: null,
        sourceHash: '',
        lastStatus: 'idle',
        lastError: '',
        items: [],
      };
      mergedState = {
        ...mergedState,
        backlog: {
          repos: {
            ...latestBacklog.repos,
            [syncOp.repoPath]: {
              ...prevEntry,
              lastAttemptAt: now.toISOString(),
              lastStatus: syncOp.status,
              lastError: syncOp.error || '',
              ...(syncOp.ambientSummary ? { ambientSummary: syncOp.ambientSummary } : {}),
            },
          },
        },
      };
    }
  }

  const clearedMidScan = Boolean(
    latest.state.proposalsClearedAt &&
      latest.state.proposalsClearedAt !== initialState.proposalsClearedAt,
  );
  const prevProposedIds = new Set(
    mergedState.proposals.filter((p) => p.status === 'proposed').map((p) => p.id),
  );
  let staleMarkedCount = 0;
  if (clearedMidScan) {
    state = {
      ...mergedState,
      lastIdeatorContextHash: '',
      droppedFingerprints: {},
    };
  } else {
    state = upsertProposals(mergedState, scoredCandidates, { now });

    // Deterministic staleness sweep:
    // 1. Flag harvested transcript `proposed` items that are non-buildable UI links/shortcuts
    //    (never sweeps backlog/manual/ideator items, and honors 24h restore grace).
    // 2. Cross-check `proposed` items with `branchContext` against live git branches.
    const HARVESTED_SWEEP_SOURCES = new Set(['assistant_next_step', 'assistant_offer', 'conversation']);
    const preStaleProposedIds = new Set(
      state.proposals.filter((p) => p.status === 'proposed').map((p) => p.id),
    );
    const staleEntries = [...reducerStaleReviews];
    if (!Array.isArray(options.candidates)) {
      for (const p of state.proposals) {
        if (p.status !== 'proposed') continue;
        if (HARVESTED_SWEEP_SOURCES.has(p.sourceKind) && isNonBuildableUiShortcut(p.title)) {
          staleEntries.push({
            proposalId: p.id,
            reason: 'Non-buildable UI navigation link or manual action (not a code task).',
          });
        }
      }
    }
    if (options.checkDeletedBranches !== false) {
      for (const p of state.proposals) {
        if (p.status !== 'proposed' || !p.branchContext || !p.repoPath) continue;
        const resolved = path.resolve(p.repoPath);
        if (!liveBranchesByRepo.has(resolved)) {
          liveBranchesByRepo.set(resolved, listLiveGitBranches(p.repoPath));
        }
      }
    }
    const staleRes = archiveDeletedBranchProposals(
      state,
      options.checkDeletedBranches === false ? null : liveBranchesByRepo,
      { now, extraEntries: staleEntries },
    );
    state = staleRes.state;
    if (options.checkDeletedBranches !== false) {
      const orphanReadyRes = pruneOrphanedReadyBranches(state, { now });
      state = orphanReadyRes.state;
    }
    const rotScanRaw = Number(latest.config.harvester?.rotSweepMinutes ?? 5);
    const rotScanEnabled = Number.isFinite(rotScanRaw) ? rotScanRaw > 0 : true;
    if (rotScanEnabled) {
      const ttlRes = expireStaleProposals(state, {
        ttlHours: latest.config.harvester?.proposalTtlHours ?? 48,
        staleTtlHours: latest.config.harvester?.staleTtlHours ?? 24,
        now,
      });
      state = ttlRes.state;
      const expiredBlocksRes = expireOldDiscardBlocks(state, {
        ttlHours: latest.config.harvester?.discardBlockTtlHours ?? 72,
        now,
      });
      state = expiredBlocksRes.state;
      if (ttlRes.expiredCount > 0 || expiredBlocksRes.expiredBlockCount > 0) {
        state = {
          ...state,
          lastRotSweepAt: now.toISOString(),
          lastRotSweepSummary: formatRotSweepSummary({
            expiredProposedCount: ttlRes.expiredProposedCount || 0,
            expiredStaleCount: ttlRes.expiredStaleCount || 0,
            expiredDiscardBlocksCount: expiredBlocksRes.expiredBlockCount || 0,
          }),
        };
      }
    }
    staleMarkedCount = state.proposals.filter(
      (p) => p.status === 'stale' && (prevProposedIds.has(p.id) || preStaleProposedIds.has(p.id)),
    ).length;
  }
  const nowIso = now.toISOString();
  state.lastScanAt = nowIso;
  if (options.workspaceRoot) {
    state.lastScanByWorkspace[path.resolve(options.workspaceRoot)] = nowIso;
  }
  for (const c of candidates) {
    if (c?.repoPath) {
      state.lastScanByWorkspace[path.resolve(c.repoPath)] = nowIso;
    }
  }
  const auth = resolveDecisionsAuth(
    latest.config.decisions,
    options.env || process.env,
    authOpts(options),
  );
  if (candidates.length === 0) {
    state.lastScanStatus = auth.configured ? 'ok' : 'unconfigured';
    state.lastScanError = auth.configured
      ? ''
      : auth.error || formatUnconfiguredDecisionsError(auth.keychainService);
  } else if (unconfiguredCount > 0 && scoredCount === 0 && reusedScoreCount === 0) {
    state.lastScanStatus = 'unconfigured';
    state.lastScanError = firstError;
  } else if (errorCount > 0 && scoredCount === 0 && reusedScoreCount === 0) {
    state.lastScanStatus = 'error';
    state.lastScanError = firstError;
  } else if (errorCount > 0 || unconfiguredCount > 0) {
    state.lastScanStatus = 'partial';
    state.lastScanError = firstError;
  } else {
    state.lastScanStatus = 'ok';
    state.lastScanError = firstError;
  }

  const ACTIVE_AUTH_STATUSES = new Set(['proposed', 'queued', 'building', 'ready_branch', 'stale']);
  const isAdcErrorText = (err) =>
    isAdcReauthError(err || '') || /ADC OAuth|Vertex AI ADC/i.test(String(err || ''));
  const clearStaleActiveAuthErrors = ({ onlyAdc = false } = {}) => {
    let changed = false;
    const nextProposals = (state.proposals || []).map((p) => {
      if (!p || !ACTIVE_AUTH_STATUSES.has(p.status)) return p;
      const cleaned = clearStaleProposalAuthError(p, { onlyAdc });
      if (cleaned !== p) changed = true;
      return cleaned;
    });
    if (changed) {
      state.proposals = nextProposals;
    }
  };

  if (scoredCount > 0 && !detectedNeedsReauth) {
    state.decisionsNeedsReauth = false;
    clearStaleActiveAuthErrors({ onlyAdc: false });
    if (isAdcErrorText(state.lastScanError)) {
      state.lastScanError = '';
      if (state.lastScanStatus === 'error') {
        state.lastScanStatus = 'ok';
      }
    }
  } else if (detectedNeedsReauth) {
    state.decisionsNeedsReauth = true;
  } else if (auth.source !== 'vertex-adc') {
    state.decisionsNeedsReauth = false;
    if (isAdcErrorText(state.lastScanError)) {
      state.lastScanError = '';
      if (state.lastScanStatus === 'error') {
        state.lastScanStatus = 'ok';
      }
    }
    clearStaleActiveAuthErrors({ onlyAdc: true });
  } else if (auth.configured && auth.authType === 'vertex' && authAbortStatus !== 'auth_error') {
    const hasStaleAdcProposal = (state.proposals || []).some(
      (p) =>
        p &&
        ACTIVE_AUTH_STATUSES.has(p.status) &&
        ((p.decisionStatus === 'auth_error' && !p.decision && isAdcErrorText(p.decisionError)) ||
          (p.decision && isAdcErrorText(p.decisionError))),
    );
    if (state.decisionsNeedsReauth || isAdcErrorText(state.lastScanError) || hasStaleAdcProposal) {
      const resolveAdc =
        typeof options.resolveAdcTokenImpl === 'function'
          ? options.resolveAdcTokenImpl
          : resolveVertexAdcToken;
      let adcCheck = null;
      try {
        adcCheck = await resolveAdc({
          env: options.env || process.env,
          fetchImpl: options.fetchImpl,
          execFileSyncImpl: options.execFileSyncImpl,
          platform: options.platform,
          nowMs: now.getTime(),
        });
      } catch {
        adcCheck = null;
      }
      if (adcCheck?.ok && adcCheck.accessToken) {
        state.decisionsNeedsReauth = false;
        if (isAdcErrorText(state.lastScanError)) {
          state.lastScanError = '';
          if (state.lastScanStatus === 'error') {
            state.lastScanStatus = 'ok';
          }
        }
        clearStaleActiveAuthErrors({ onlyAdc: true });
      }
    }
  }

  state = writeState(state, statePath);

  const autoBuilt = [];
  const autoQueued = [];
  let drainedCount = 0;

  const freshThreads = collectActiveThreads(state, latest.config, {
    now,
    snapshot: builtSnapshot,
    transcripts: discoveredTranscripts,
    brainDir: options.brainDir,
    brainDirs: options.brainDirs,
    scanBrain: builtSnapshot ? false : undefined,
  });

  // Always drain previously queued builds first (manual approvals ahead of auto-budget overflow)
  // whenever slots and daily budget allow, unless autoBuild is explicitly disabled.
  if (options.autoBuild !== false && options.drainQueue !== false) {
    const drainRes = await drainBuildQueue({
      statePath,
      userConfigPath,
      defaultsPath: options.defaultsPath,
      dispatchConversation: options.dispatchConversation,
      fetchImpl: options.fetchImpl,
      readKeychainImpl: options.readKeychainImpl,
      snapshot: builtSnapshot,
      transcripts: discoveredTranscripts,
      brainDir: options.brainDir,
      brainDirs: options.brainDirs,
      scanBrain: builtSnapshot ? false : undefined,
      env: options.env,
      now,
    });
    if (drainRes.launchedCount > 0 || (drainRes.skipped || []).some((s) => s.heldByActiveThread)) {
      drainedCount = drainRes.launchedCount;
      for (const item of drainRes.launched) autoBuilt.push(item);
      state = drainRes.state;
    }
  }

  if (effectiveMode === 'auto-budget' && options.autoBuild !== false) {
    const curBudget = getBudgetSnapshot(state, latest.config, { now });
    let remainingSlots = curBudget.concurrentSlotsRemaining;
    let remainingTokens = curBudget.tokensRemaining;
    const overflowPolicy = curBudget.tokenLimitOverflow;
    let existingAutoQueued = state.proposals.filter(
      (p) => p.status === 'queued' && p.queue?.priority === 'auto',
    ).length;
    const latestIgnoreRepos = latest.config.preferences?.ignoreRepos || [];
    const eligible = state.proposals.filter(
      (p) =>
        p.status === 'proposed' &&
        p.rating !== 'down' &&
        !isRepoIgnored(p, latestIgnoreRepos) &&
        (p.gate?.action === 'auto_build' ||
          (p.gate?.autoEligible === true &&
            p.gate?.deferredByTokenLimit === true &&
            !p.gate?.droppedByTokenLimit)) &&
        !p.gate?.heldByActiveThread &&
        !p.gate?.threadContinued &&
        p.repoPath,
    );
    let heldAnyInLoop = false;
    let droppedAutoMidScan = false;
    for (const proposal of eligible) {
      if (remainingTokens <= 0) {
        if (overflowPolicy !== 'queue_next_day') break;
        if (existingAutoQueued >= MAX_AUTO_QUEUED_BUILDS) break;
      }

      const threadMatch = matchProposalToActiveThread(proposal, freshThreads, {
        config: latest.config,
        now,
      });
      const hold = threadMatch.blocked
        ? threadMatch
        : await checkProposalThreadsLiveRunState(proposal, freshThreads, options);
      if (hold.blocked) {
        await withStateMutationLock(statePath, () => {
          const curLoaded = loadSyncedStateAndConfig({
            statePath,
            userConfigPath,
            defaultsPath: options.defaultsPath,
            now,
          });
          const idx = curLoaded.state.proposals.findIndex(
            (p) => p.id === proposal.id && p.status === 'proposed',
          );
          if (idx !== -1) {
            const nextProposals = [...curLoaded.state.proposals];
            nextProposals[idx] = {
              ...nextProposals[idx],
              updatedAt: now.toISOString(),
              gate: {
                ...(nextProposals[idx].gate || {}),
                action: 'propose',
                autoEligible: true,
                heldByActiveThread: true,
                threadContinued: Boolean(hold.threadContinued),
                heldThreadIds: hold.threadIds || [],
                heldMatchType: hold.matchType || 'session',
                reason: hold.reason,
              },
            };
            writeState({ ...curLoaded.state, proposals: nextProposals }, statePath);
          }
        });
        heldAnyInLoop = true;
        continue;
      }

      if (remainingTokens <= 0) {
        if (overflowPolicy === 'queue_next_day' && existingAutoQueued < MAX_AUTO_QUEUED_BUILDS) {
          const enq = enqueueSpeculativeBuild(proposal.id, {
            statePath,
            userConfigPath,
            defaultsPath: options.defaultsPath,
            priority: 'auto',
            forNextDay: true,
            reason: `Daily token limit reached; auto-queued to start tomorrow (${nextDayKey(now)}).`,
            env: options.env,
            now,
          });
          if (enq.ok) {
            autoQueued.push(enq);
            existingAutoQueued += 1;
          }
        }
        continue;
      }

      if (remainingSlots > 0) {
        const launch = await launchSpeculativeBuild(proposal.id, {
          statePath,
          userConfigPath,
          defaultsPath: options.defaultsPath,
          dispatchConversation: options.dispatchConversation,
          fetchImpl: options.fetchImpl,
          readKeychainImpl: options.readKeychainImpl,
          queuePriority: 'auto',
          env: options.env,
          now,
        });
        if (launch.ok) {
          autoBuilt.push(launch);
          remainingSlots -= 1;
          const nextBudget = getBudgetSnapshot(launch.state, latest.config, { now });
          remainingTokens = nextBudget.tokensRemaining;
        } else if (launch.code === 'BUDGET_EXHAUSTED' || launch.code === 'TOKEN_LIMIT_DROPPED') {
          remainingTokens = 0;
          if (overflowPolicy === 'queue_next_day' && existingAutoQueued < MAX_AUTO_QUEUED_BUILDS) {
            const enq = enqueueSpeculativeBuild(proposal.id, {
              statePath,
              userConfigPath,
              defaultsPath: options.defaultsPath,
              priority: 'auto',
              forNextDay: true,
              reason: `Daily token limit reached; auto-queued to start tomorrow (${nextDayKey(now)}).`,
              env: options.env,
              now,
            });
            if (enq.ok) {
              autoQueued.push(enq);
              existingAutoQueued += 1;
            }
          }
        }
      } else if (existingAutoQueued < MAX_AUTO_QUEUED_BUILDS) {
        const enq = enqueueSpeculativeBuild(proposal.id, {
          statePath,
          userConfigPath,
          defaultsPath: options.defaultsPath,
          priority: 'auto',
          reason: `All ${curBudget.maxConcurrentBuilds} concurrent build slots in use; queued behind manual approvals.`,
          env: options.env,
          now,
        });
        if (enq.ok) {
          autoQueued.push(enq);
          existingAutoQueued += 1;
        }
      }
    }
    if (remainingTokens <= 0 && overflowPolicy === 'drop') {
      await withStateMutationLock(statePath, () => {
        const curLoaded = loadSyncedStateAndConfig({
          statePath,
          userConfigPath,
          defaultsPath: options.defaultsPath,
          now,
        });
        const dropRes = dropAutoQueuedBuildsForTokenLimit(
          curLoaded.state,
          'Daily token limit reached; auto-queued build dropped back to inbox.',
          now,
        );
        if (dropRes.droppedCount > 0) {
          writeState(dropRes.state, statePath);
          droppedAutoMidScan = true;
        }
      });
    }
    if (autoBuilt.length > 0 || autoQueued.length > 0 || heldAnyInLoop || droppedAutoMidScan) {
      state = readState(statePath, now);
    }
  }

  return {
    ok: true,
    harvestedCount: candidates.length,
    ideatorCount,
    backlogCount: backlogCandidatesCount,
    staleMarkedCount,
    scoredCount,
    reusedScoreCount,
    autoBuiltCount: autoBuilt.length,
    autoQueuedCount: autoQueued.length,
    drainedCount,
    autoBuilt,
    autoQueued,
    state,
    config: latest.config,
    view: buildViewPayload(state, latest.config, options.env, { ...authOpts(options), now: options.now || new Date() }),
  };
}

const VALIDITY_RESTORE_GRACE_MS = 24 * 3600 * 1000;
const VALIDITY_HARVESTED_UI_SOURCES = new Set(['assistant_next_step', 'assistant_offer', 'conversation']);
const VALIDITY_CHUNK_SIZE = 40;
const VALIDITY_MAX_CHUNKS = 2;

function isWithinValidityRestoreGrace(item, nowMs) {
  if (!item || !item.restoredAt) return false;
  const restoredMs = Date.parse(item.restoredAt);
  return Number.isFinite(restoredMs) && nowMs - restoredMs < VALIDITY_RESTORE_GRACE_MS;
}

function runGitSafe(cwd, args, timeout = 4000) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    });
    return { ok: true, stdout: String(stdout || '') };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function collectLightweightRepoDevSnapshot(repoPath, repoNameHint = '') {
  const resolved = path.resolve(repoPath);
  const repoName = repoNameHint || path.basename(resolved);
  if (!fs.existsSync(resolved)) {
    return {
      repoPath: resolved,
      repoName,
      exists: false,
      headSha: '',
      currentBranch: '',
      liveBranches: [],
      dirtyFiles: [],
      recentCommits: [],
      digest: `${resolved}|missing`,
    };
  }

  const headRes = runGitSafe(resolved, ['rev-parse', 'HEAD'], 4000);
  const headSha = headRes.ok ? headRes.stdout.trim() : '';
  const brRes = runGitSafe(resolved, ['rev-parse', '--abbrev-ref', 'HEAD'], 4000);
  const currentBranch = brRes.ok ? brRes.stdout.trim() : '';
  const refsRes = runGitSafe(resolved, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], 4000);
  const liveBranches = refsRes.ok
    ? refsRes.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const statusRes = runGitSafe(resolved, ['status', '--porcelain'], 4000);
  const dirtyRaw = statusRes.ok ? statusRes.stdout.replace(/\r?\n$/, '') : '';
  const dirtyFiles = dirtyRaw
    ? dirtyRaw
        .split('\n')
        .filter((line) => line.length >= 4)
        .map((line) => {
          const trimmed = line.slice(3).trim();
          const arrow = trimmed.indexOf(' -> ');
          return arrow !== -1 ? trimmed.slice(arrow + 4).trim() : trimmed;
        })
        .filter(Boolean)
        .slice(0, 25)
    : [];

  const logRes = runGitSafe(
    resolved,
    ['log', '-n', '10', '--stat', '--no-color', '--format=__COMMIT__%H\t%s'],
    5000,
  );
  const recentCommits = [];
  if (logRes.ok && logRes.stdout) {
    let cur = null;
    for (const rawLine of logRes.stdout.split('\n')) {
      if (rawLine.startsWith('__COMMIT__')) {
        if (cur) recentCommits.push(cur);
        const rest = rawLine.slice('__COMMIT__'.length);
        const tab = rest.indexOf('\t');
        const sha = tab !== -1 ? rest.slice(0, tab).trim() : rest.trim();
        const subject = tab !== -1 ? rest.slice(tab + 1).trim() : '';
        cur = { sha: sha.slice(0, 10), subject: subject.slice(0, 140), files: [] };
        continue;
      }
      if (!cur) continue;
      const pipeIdx = rawLine.indexOf('|');
      if (pipeIdx !== -1) {
        const filePart = rawLine.slice(0, pipeIdx).trim();
        if (filePart && !filePart.includes('files changed') && cur.files.length < 10) {
          cur.files.push(filePart);
        }
      }
    }
    if (cur) recentCommits.push(cur);
  }

  const digest = [
    resolved,
    headSha,
    currentBranch,
    liveBranches.slice(0, 30).join(','),
    dirtyRaw,
  ].join('|');

  return {
    repoPath: resolved,
    repoName,
    exists: true,
    headSha,
    currentBranch,
    liveBranches,
    dirtyFiles,
    recentCommits,
    digest,
  };
}

function collectValiditySessionsForRepos(state, config, repoMap, options = {}) {
  if (Array.isArray(options.sessions)) {
    return options.sessions.slice(0, 12);
  }
  const repoPathSet = new Set(Array.from(repoMap.keys()));
  const repoNameSet = new Set(
    Array.from(repoMap.values())
      .map((r) => String(r.repoName || '').toLowerCase())
      .filter(Boolean),
  );
  const out = [];
  const seenIds = new Set();

  const matchesReferencedRepo = (wsPath, repoName) => {
    if (wsPath) {
      const resolved = path.resolve(wsPath);
      const gitRoot = findGitRootFast(resolved) || resolved;
      if (repoPathSet.has(gitRoot) || repoPathSet.has(resolved)) return true;
      const base = path.basename(gitRoot).toLowerCase();
      if (base && repoNameSet.has(base)) return true;
    }
    if (repoName && repoNameSet.has(String(repoName).toLowerCase())) return true;
    return false;
  };

  if (options.scanTranscripts !== false) {
    try {
      const transcripts = Array.isArray(options.transcripts)
        ? options.transcripts
        : discoverRecentTranscripts({
            brainDir: options.brainDir,
            brainDirs: options.brainDirs,
            trackedSessions: state.sessions,
            lookbackHours: config.harvester?.lookbackHours ?? 72,
            maxSessions: 8,
          });
      for (const t of transcripts.slice(0, 8)) {
        const parsed = parseTranscriptFile(t.transcriptPath, {
          conversationId: t.conversationId,
          workspaceRoot: t.workspaceRoot,
        });
        if (!parsed) continue;
        const ws = parsed.workspaceRoot || t.workspaceRoot || '';
        const repoRoot = ws ? findGitRootFast(ws) || path.resolve(ws) : '';
        const repoName = repoRoot ? path.basename(repoRoot) : '';
        if (!matchesReferencedRepo(repoRoot || ws, repoName)) continue;
        const cid = parsed.conversationId || t.conversationId || '';
        const shortId = String(cid).slice(0, 8);
        if (cid && seenIds.has(cid)) continue;
        if (cid) seenIds.add(cid);
        const userGoals = (parsed.userTurns || [])
          .slice(-3)
          .map((u) => String(u?.text || u || '').replace(/\s+/g, ' ').trim().slice(0, 140))
          .filter(Boolean);
        const lastAssistant =
          Array.isArray(parsed.assistantTurns) && parsed.assistantTurns.length > 0
            ? String(
                parsed.assistantTurns[parsed.assistantTurns.length - 1]?.text ||
                  parsed.assistantTurns[parsed.assistantTurns.length - 1] ||
                  '',
              )
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 220)
            : '';
        out.push({
          conversationId: cid,
          shortId,
          repoName,
          latestAt: parsed.latestTimestamp || t.mtimeIso || '',
          userGoals,
          assistantSummary: lastAssistant,
          files: Array.isArray(parsed.filesTouched) ? parsed.filesTouched.slice(0, 6) : [],
        });
        if (out.length >= 8) break;
      }
    } catch {
      // Non-fatal: fall back to state.sessions below
    }
  }

  for (const s of Array.isArray(state.sessions) ? [...state.sessions].reverse() : []) {
    if (!s || !s.conversationId || seenIds.has(s.conversationId)) continue;
    const ws = s.workspaceRoot || '';
    const repoRoot = ws ? findGitRootFast(ws) || path.resolve(ws) : '';
    const repoName = repoRoot ? path.basename(repoRoot) : '';
    if (!matchesReferencedRepo(repoRoot || ws, repoName)) continue;
    seenIds.add(s.conversationId);
    out.push({
      conversationId: s.conversationId,
      shortId: String(s.conversationId).slice(0, 8),
      repoName,
      latestAt: s.lastActivityAt || s.observedAt || '',
      userGoals: s.lastUserInput ? [String(s.lastUserInput).slice(0, 160)] : [],
      assistantSummary: '',
      files: [],
    });
    if (out.length >= 12) break;
  }

  return out;
}

/**
 * Runs a lightweight, high-precision validity audit over ALL active `proposed` Inbox
 * proposals and watched-repo `todo`/`in_progress` backlog items against live repository
 * git state (HEAD, live branches, last 10 commits + touched files, dirty WIP) and recent
 * coding sessions. Auto-discards invalidated items into ONE grouped discard block so the
 * developer can review and explain why they weren't implemented (or restore them).
 */
export async function runValidityCheck(options = {}) {
  const { statePath } = resolvePaths(options);
  const key = path.resolve(String(statePath || DEFAULT_STATE_PATH));
  const existing = ACTIVE_VALIDITY_CHECKS.get(key);
  if (existing) {
    const shared = await existing;
    return {
      ...shared,
      coalesced: true,
    };
  }
  const promise = runValidityCheckInner(options);
  ACTIVE_VALIDITY_CHECKS.set(key, promise);
  try {
    return await promise;
  } finally {
    if (ACTIVE_VALIDITY_CHECKS.get(key) === promise) {
      ACTIVE_VALIDITY_CHECKS.delete(key);
    }
  }
}

async function runValidityCheckInner(options = {}) {
  const { state: initialState, config, statePath } = loadSyncedStateAndConfig(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const trigger =
    typeof options.trigger === 'string' && options.trigger.trim()
      ? options.trigger.trim()
      : options.force
        ? 'manual'
        : 'cadence';

  const prefs = normalizePreferences(config.preferences || {});
  const allProposed = (Array.isArray(initialState.proposals) ? initialState.proposals : []).filter(
    (p) => p && p.status === 'proposed' && !isRepoIgnored(p, prefs.ignoreRepos),
  );
  const llmEligibleProposals = allProposed.filter((p) => !isWithinValidityRestoreGrace(p, nowMs));

  const backlogCfg = normalizeBacklogConfig(config.backlog || {});
  const backlogState = normalizeBacklogState(initialState.backlog);
  const eligibleBacklogItems = [];
  for (const reg of backlogCfg.registeredRepos) {
    if (isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos)) continue;
    const stored = backlogState.repos[reg.path];
    if (!stored || !Array.isArray(stored.items)) continue;
    for (const item of stored.items) {
      if (!item || (item.status !== 'todo' && item.status !== 'in_progress')) continue;
      if (isWithinValidityRestoreGrace(item, nowMs)) continue;
      eligibleBacklogItems.push({
        ...item,
        repoPath: reg.path,
        repoName: reg.name || stored.repoName || path.basename(reg.path),
      });
    }
  }

  const checkedProposals = allProposed.length;
  const checkedBacklogItems = eligibleBacklogItems.length;

  if (checkedProposals === 0 && checkedBacklogItems === 0) {
    const saved = await withStateMutationLock(statePath, () => {
      const latest = loadSyncedStateAndConfig({ ...options, now });
      let next = latest.state;
      if (options.checkDeletedBranches !== false) {
        next = pruneOrphanedReadyBranches(next, { now }).state;
      }
      return writeState(
        {
          ...next,
          lastValidityCheckAt: nowIso,
          lastValidityCheckStatus: 'idle',
          lastValidityCheckError: '',
        },
        statePath,
      );
    });
    return {
      ok: true,
      checkedProposals: 0,
      checkedBacklogItems: 0,
      discardedCount: 0,
      block: null,
      status: 'idle',
      skippedReason: 'no_items',
      error: '',
      usage: { ideatorCalls: 0, tokensUsed: 0 },
      state: saved,
      config,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  }

  const repoNameHints = new Map();
  for (const p of allProposed) {
    if (p.repoPath) {
      const resolved = path.resolve(p.repoPath);
      if (!repoNameHints.has(resolved)) repoNameHints.set(resolved, p.repoName || path.basename(resolved));
    }
  }
  for (const b of eligibleBacklogItems) {
    if (b.repoPath) {
      const resolved = path.resolve(b.repoPath);
      if (!repoNameHints.has(resolved)) repoNameHints.set(resolved, b.repoName || path.basename(resolved));
    }
  }

  const repoMap = new Map();
  for (const [repoPath, repoName] of repoNameHints.entries()) {
    repoMap.set(repoPath, collectLightweightRepoDevSnapshot(repoPath, repoName));
  }
  const repoSnapshots = Array.from(repoMap.values());
  const relevantSessions = collectValiditySessionsForRepos(initialState, config, repoMap, options);

  const hashParts = [
    ...repoSnapshots
      .map((r) => r.digest)
      .sort(),
    ...relevantSessions
      .map((s) => `${s.conversationId || s.shortId}:${s.latestAt || ''}`)
      .sort(),
    ...allProposed
      .map((p) => `p:${p.id}:${p.branchContext || ''}:${p.updatedAt || ''}`)
      .sort(),
    ...eligibleBacklogItems
      .map((b) => `b:${b.repoPath}:${b.id}:${b.status}:${b.updatedAt || ''}`)
      .sort(),
  ];
  const validityContextHash = crypto.createHash('sha1').update(hashParts.join('\n')).digest('hex');

  if (
    !options.force &&
    initialState.lastValidityCheckHash &&
    initialState.lastValidityCheckHash === validityContextHash
  ) {
    const saved = await withStateMutationLock(statePath, () => {
      const latest = loadSyncedStateAndConfig({ ...options, now });
      return writeState(
        {
          ...latest.state,
          lastValidityCheckAt: nowIso,
          lastValidityCheckStatus: 'unchanged',
          lastValidityCheckError: '',
        },
        statePath,
      );
    });
    return {
      ok: true,
      checkedProposals,
      checkedBacklogItems,
      discardedCount: 0,
      block: null,
      status: 'unchanged',
      skippedReason: 'unchanged',
      error: '',
      usage: { ideatorCalls: 0, tokensUsed: 0 },
      state: saved,
      config,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  }

  // Pass 1: Deterministic zero-cost validity checks (non-buildable UI shortcuts & deleted target branches)
  const deterministicInvalid = [];
  const deterministicProposalIds = new Set();
  for (const p of allProposed) {
    const isHarvested = !p.sourceKind || VALIDITY_HARVESTED_UI_SOURCES.has(p.sourceKind);
    if (!isWithinValidityRestoreGrace(p, nowMs) && isHarvested && isNonBuildableUiShortcut(p.title)) {
      deterministicInvalid.push({
        itemId: p.id,
        kind: 'proposal',
        category: 'non_buildable',
        reason: 'Non-buildable UI navigation link or manual action (not a code task).',
        evidence: String(p.title || '').slice(0, 140),
        repoPath: p.repoPath || '',
      });
      deterministicProposalIds.add(p.id);
      continue;
    }
    if (p.branchContext && p.repoPath) {
      const resolved = path.resolve(p.repoPath);
      const snap = repoMap.get(resolved);
      if (snap && snap.exists) {
        const branchStillLive =
          snap.liveBranches.includes(p.branchContext) ||
          snap.currentBranch === p.branchContext ||
          branchExists(resolved, p.branchContext);
        if (!branchStillLive) {
          deterministicInvalid.push({
            itemId: p.id,
            kind: 'proposal',
            category: 'branch_gone',
            reason: `Target branch "${p.branchContext}" was merged or deleted since this proposal was created.`,
            evidence: `Branch ${p.branchContext} no longer exists in ${snap.repoName}`,
            repoPath: resolved,
            clearBranch: true,
            forceBranchGone: true,
          });
          deterministicProposalIds.add(p.id);
        }
      }
    }
  }

  // Pass 2: Lightweight LLM validity check over remaining proposals + watched backlog items.
  // Prioritize unverified and least-recently-validated items first so chunked audits cycle fairly.
  const remainingProposals = [...llmEligibleProposals.filter((p) => !deterministicProposalIds.has(p.id))].sort(
    (a, b) => {
      const aVal = a.lastValidatedAt ? Date.parse(a.lastValidatedAt) : -Infinity;
      const bVal = b.lastValidatedAt ? Date.parse(b.lastValidatedAt) : -Infinity;
      if (aVal !== bVal) return aVal - bVal;
      const aAge = Date.parse(a.restoredAt || a.proposedAt || a.createdAt || a.updatedAt || '') || 0;
      const bAge = Date.parse(b.restoredAt || b.proposedAt || b.createdAt || b.updatedAt || '') || 0;
      return aAge - bAge;
    },
  );
  const remainingBacklog = eligibleBacklogItems;
  const combinedRemaining = [
    ...remainingProposals.map((item) => ({ kind: 'proposal', item })),
    ...remainingBacklog.map((item) => ({ kind: 'backlog', item })),
  ];

  const budget = getBudgetSnapshot(initialState, config);
  let ideatorCallsRemaining = budget.ideatorCallsRemaining;
  let tokensRemaining = budget.tokensRemaining;
  let deltaIdeatorCalls = 0;
  let deltaIdeatorTokens = 0;
  let deltaTokensUsed = 0;
  let llmStatus = 'ok';
  let llmError = '';
  let llmHadError = false;
  const llmInvalid = [];
  const auditedProposalIds = [];

  const validityLlmAllowed =
    (config.harvester?.validityCheckEnabled !== false || options.force === true) &&
    config.ideator?.enabled !== false &&
    options.ideator !== false;

  const reportProgress = (evt) => {
    if (typeof options.onProgress === 'function') {
      try {
        options.onProgress(evt);
      } catch {
        // ignore callback errors
      }
    }
  };

  if (combinedRemaining.length > 0 && validityLlmAllowed) {
    if (ideatorCallsRemaining <= 0 || tokensRemaining <= 0) {
      llmStatus = 'budget_exhausted';
      llmError =
        ideatorCallsRemaining <= 0
          ? 'Daily ideation call cap reached; skipping LLM validity audit.'
          : 'Daily token cap reached; skipping LLM validity audit.';
    } else {
      const totalChunks = Math.min(
        VALIDITY_MAX_CHUNKS,
        Math.ceil(combinedRemaining.length / VALIDITY_CHUNK_SIZE),
      );
      for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx += 1) {
        if (ideatorCallsRemaining <= 0 || tokensRemaining <= 0) break;
        const slice = combinedRemaining.slice(
          chunkIdx * VALIDITY_CHUNK_SIZE,
          (chunkIdx + 1) * VALIDITY_CHUNK_SIZE,
        );
        const chunkProposals = slice.filter((e) => e.kind === 'proposal').map((e) => e.item);
        const chunkBacklog = slice.filter((e) => e.kind === 'backlog').map((e) => e.item);
        const res = await evaluateBacklogValidity(
          {
            repos: repoSnapshots.filter((r) => r.exists),
            sessions: relevantSessions,
            proposals: chunkProposals,
            backlogItems: chunkBacklog,
          },
          {
            ideatorConfig: config.ideator,
            env: options.env,
            agyExecImpl: options.agyExecImpl,
            existsSyncImpl: options.existsSyncImpl,
            thinkingLevel: options.thinkingLevel ?? 'low',
            now,
            onProgress: ({ approxTokens } = {}) => {
              const approxAgy = deltaTokensUsed + Number(approxTokens || 0);
              reportProgress({
                phase: 'validity_check',
                approxAgyTokens: approxAgy,
                approxTokens: approxAgy,
              });
            },
          },
        );
        if (
          res.status !== 'unconfigured' &&
          res.status !== 'disabled' &&
          res.status !== 'empty_context'
        ) {
          deltaIdeatorCalls += 1;
          ideatorCallsRemaining = Math.max(0, ideatorCallsRemaining - 1);
          const tok =
            Number(res.usage?.inputTokens || 0) + Number(res.usage?.outputTokens || 0);
          deltaIdeatorTokens += tok;
          deltaTokensUsed += tok;
          tokensRemaining = Math.max(0, tokensRemaining - tok);
          reportProgress({
            phase: 'validity_checked',
            approxAgyTokens: deltaTokensUsed,
            approxTokens: deltaTokensUsed,
          });
        }
        if (!res.ok) {
          llmHadError = true;
          llmStatus = res.status || 'error';
          llmError = res.error || 'Backlog validity check failed.';
          break;
        }
        for (const cp of chunkProposals) {
          if (cp?.id) auditedProposalIds.push(cp.id);
        }
        if (Array.isArray(res.invalidItems) && res.invalidItems.length > 0) {
          llmInvalid.push(...res.invalidItems);
        }
      }
    }
  }

  const allInvalidEntries = [...deterministicInvalid, ...llmInvalid];
  const finalStatus = llmHadError
    ? allInvalidEntries.length > 0
      ? 'partial'
      : llmStatus
    : llmStatus === 'budget_exhausted'
      ? allInvalidEntries.length > 0
        ? 'partial'
        : 'budget_exhausted'
      : 'ok';

  const commitRes = await withStateMutationLock(statePath, () => {
    const latest = loadSyncedStateAndConfig({ ...options, now });
    let merged = {
      ...latest.state,
      dailyUsage: {
        ...latest.state.dailyUsage,
        ideatorCalls: Number(latest.state.dailyUsage.ideatorCalls || 0) + deltaIdeatorCalls,
        ideatorTokensUsed: Number(latest.state.dailyUsage.ideatorTokensUsed || 0) + deltaIdeatorTokens,
        tokensUsed: Number(latest.state.dailyUsage.tokensUsed || 0) + deltaTokensUsed,
      },
      stats: {
        ...latest.state.stats,
        ideatorCallsTotal: Number(latest.state.stats.ideatorCallsTotal || 0) + deltaIdeatorCalls,
        lifetimeAgyTokensUsed: Number(latest.state.stats.lifetimeAgyTokensUsed || 0) + deltaTokensUsed,
        lifetimeTokensUsed: Number(latest.state.stats.lifetimeTokensUsed || 0) + deltaTokensUsed,
      },
      lastValidityCheckAt: nowIso,
      lastValidityCheckStatus: finalStatus,
      lastValidityCheckError: llmError,
      ...(!llmHadError && llmStatus !== 'budget_exhausted'
        ? { lastValidityCheckHash: validityContextHash }
        : {}),
    };

    let block = null;
    let discardedCount = 0;
    if (allInvalidEntries.length > 0) {
      const applied = applyValidityDiscardBlock(merged, allInvalidEntries, {
        now,
        trigger,
        checkedProposals,
        checkedBacklogItems,
      });
      merged = applied.state;
      block = applied.block;
      discardedCount = applied.discardedCount;
      if (discardedCount > 0 && !llmHadError && llmStatus !== 'budget_exhausted') {
        const remainingPropsAfter = (Array.isArray(merged.proposals) ? merged.proposals : []).filter(
          (p) => p && p.status === 'proposed' && !isRepoIgnored(p, prefs.ignoreRepos),
        );
        const mergedBacklogState = normalizeBacklogState(merged.backlog);
        const remainingBacklogAfter = [];
        for (const reg of backlogCfg.registeredRepos) {
          if (isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos)) continue;
          const stored = mergedBacklogState.repos[reg.path];
          if (!stored || !Array.isArray(stored.items)) continue;
          for (const it of stored.items) {
            if (!it || (it.status !== 'todo' && it.status !== 'in_progress')) continue;
            if (isWithinValidityRestoreGrace(it, nowMs)) continue;
            remainingBacklogAfter.push({ ...it, repoPath: reg.path });
          }
        }
        const postHashParts = [
          ...repoSnapshots.map((r) => r.digest).sort(),
          ...relevantSessions.map((s) => `${s.conversationId || s.shortId}:${s.latestAt || ''}`).sort(),
          ...remainingPropsAfter
            .map((p) => `p:${p.id}:${p.branchContext || ''}:${p.updatedAt || ''}`)
            .sort(),
          ...remainingBacklogAfter
            .map((b) => `b:${b.repoPath}:${b.id}:${b.status}:${b.updatedAt || ''}`)
            .sort(),
        ];
        merged.lastValidityCheckHash = crypto
          .createHash('sha1')
          .update(postHashParts.join('\n'))
          .digest('hex');
      }
    }

    let validatedCount = 0;
    if (auditedProposalIds.length > 0) {
      const invalidPropIds = new Set(
        allInvalidEntries
          .filter((e) => e && e.kind === 'proposal' && e.itemId)
          .map((e) => String(e.itemId).trim()),
      );
      const confirmedValidIds = auditedProposalIds.filter((id) => !invalidPropIds.has(id));
      if (confirmedValidIds.length > 0) {
        const valRes = recordProposalValidations(merged, confirmedValidIds, { now });
        merged = valRes.state;
        validatedCount = valRes.validatedCount;
      }
    }

    if (options.checkDeletedBranches !== false) {
      merged = pruneOrphanedReadyBranches(merged, { now }).state;
    }

    const saved = writeState(merged, statePath);
    return {
      saved,
      latestConfig: latest.config,
      block,
      discardedCount,
      validatedCount,
    };
  });

  return {
    ok: !llmHadError || commitRes.discardedCount > 0,
    checkedProposals,
    checkedBacklogItems,
    discardedCount: commitRes.discardedCount,
    validatedCount: commitRes.validatedCount,
    block: commitRes.block,
    status: finalStatus,
    error: llmError,
    usage: {
      ideatorCalls: deltaIdeatorCalls,
      tokensUsed: deltaTokensUsed,
    },
    state: commitRes.saved,
    config: commitRes.latestConfig,
    view: buildViewPayload(commitRes.saved, commitRes.latestConfig, options.env, authOpts(options)),
  };
}

/**
 * Records developer feedback ("why wasn't this implemented?") on an auto-discarded
 * validity block under the per-state mutation lock.
 */
export async function submitDiscardBlockFeedback(blockId, payload = {}, options = {}) {
  const { statePath } = resolvePaths(options);
  return withStateMutationLock(statePath, () => {
    const { state, config } = loadSyncedStateAndConfig(options);
    const res = recordDiscardBlockFeedbackInState(state, blockId, payload, { now: options.now });
    if (res.code !== 'OK' || !res.block) {
      return {
        ok: false,
        code: res.code,
        error: res.error || 'Failed to save discard feedback.',
      };
    }
    const saved = writeState(res.state, statePath);
    return {
      ok: true,
      block: res.block,
      updatedItems: res.updatedItems,
      state: saved,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  });
}

/**
 * Restores a single auto-discarded proposal or backlog item from a validity discard block
 * under the per-state mutation lock, granting 24h restore grace and clearing any stale
 * deleted `branchContext` so the item won't immediately bounce back to discarded.
 */
export async function restoreDiscardBlockItem(blockId, itemId, options = {}) {
  const { statePath } = resolvePaths(options);
  return withStateMutationLock(statePath, () => {
    const { state, config } = loadSyncedStateAndConfig(options);
    const res = restoreDiscardBlockItemInState(state, blockId, itemId, { now: options.now });
    if (res.code !== 'OK') {
      return {
        ok: false,
        code: res.code,
        error: res.error || 'Failed to restore item.',
      };
    }
    let nextState = res.state;
    let restoredProposal = res.restoredProposal || null;
    if (
      restoredProposal &&
      restoredProposal.branchContext &&
      restoredProposal.repoPath &&
      fs.existsSync(restoredProposal.repoPath) &&
      !branchExists(restoredProposal.repoPath, restoredProposal.branchContext)
    ) {
      const cleaned = { ...restoredProposal };
      delete cleaned.branchContext;
      restoredProposal = cleaned;
      nextState = {
        ...nextState,
        proposals: nextState.proposals.map((p) => (p.id === cleaned.id ? cleaned : p)),
      };
    }
    const saved = writeState(nextState, statePath);
    return {
      ok: true,
      block: res.block,
      item: res.item,
      proposal: restoredProposal,
      backlogItem: res.restoredBacklogItem || null,
      state: saved,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  });
}

/**
 * Dismisses a validity discard block from the active Inbox view under the mutation lock.
 */
export async function dismissDiscardBlock(blockId, options = {}) {
  const { statePath } = resolvePaths(options);
  return withStateMutationLock(statePath, () => {
    const { state, config } = loadSyncedStateAndConfig(options);
    const res = dismissDiscardBlockInState(state, blockId, { now: options.now });
    if (res.code !== 'OK' || !res.block) {
      return {
        ok: false,
        code: res.code,
        error: res.error || `Discard block "${blockId}" not found.`,
      };
    }
    const saved = writeState(res.state, statePath);
    return {
      ok: true,
      block: res.block,
      state: saved,
      view: buildViewPayload(saved, config, options.env, authOpts(options)),
    };
  });
}

/**
 * Deterministically selects which watched repositories to include in the next
 * Backlog & Gap Ideation sweep using least-recently-swept rotation (with `focusRepos`
 * tie-breaking for never-swept repos).
 */
export function selectBacklogIdeationRepos(config = {}, state = {}, options = {}) {
  const backlogCfg = normalizeBacklogConfig(config.backlog || {});
  const prefs = normalizePreferences(config.preferences || {});
  const focusSet = new Set(prefs.focusRepos.map((r) => r.toLowerCase()));
  const cursors =
    state?.backlogIdeationCursorByRepo && typeof state.backlogIdeationCursorByRepo === 'object'
      ? state.backlogIdeationCursorByRepo
      : {};

  const eligible = backlogCfg.registeredRepos.filter((reg) => {
    if (!reg?.path) return false;
    if (isRepoIgnored({ repoPath: reg.path, repoName: reg.name }, prefs.ignoreRepos)) return false;
    if (options.skipDiskCheck !== true) {
      if (!fs.existsSync(reg.path) || !fs.existsSync(path.join(reg.path, '.git'))) return false;
    }
    return true;
  });

  if (options.repo) {
    const rawTarget = String(options.repo).trim();
    const lower = rawTarget.toLowerCase();
    const resolvedTarget = path.resolve(expandTildePath(rawTarget));
    const matched = eligible.find(
      (r) =>
        r.name.toLowerCase() === lower ||
        path.resolve(r.path) === resolvedTarget,
    );
    return matched ? [matched] : [];
  }

  const sorted = [...eligible].sort((a, b) => {
    const aIso = cursors[a.path] || cursors[path.resolve(a.path)] || '';
    const bIso = cursors[b.path] || cursors[path.resolve(b.path)] || '';
    const aMs = aIso ? Date.parse(aIso) : 0;
    const bMs = bIso ? Date.parse(bIso) : 0;
    const aValid = Number.isFinite(aMs) && aMs > 0 ? aMs : 0;
    const bValid = Number.isFinite(bMs) && bMs > 0 ? bMs : 0;
    if (aValid !== bValid) return aValid - bValid;
    const aFocus = focusSet.has(a.name.toLowerCase()) ? 1 : 0;
    const bFocus = focusSet.has(b.name.toLowerCase()) ? 1 : 0;
    if (aFocus !== bFocus) return bFocus - aFocus;
    return a.name.localeCompare(b.name);
  });

  if (options.allRepos === true) return sorted;
  const limit = Math.max(
    1,
    Math.min(6, Math.round(Number(options.reposPerSweep ?? backlogCfg.ideationReposPerSweep ?? 2))),
  );
  return sorted.slice(0, limit);
}

function collectRecentSessionThemesForRepo(state = {}, repoPath = '', now = new Date(), lookbackHours = 72) {
  if (!repoPath || !Array.isArray(state.sessions)) return [];
  const resolvedRepo = path.resolve(repoPath);
  const cutoffMs = now.getTime() - Math.max(1, Number(lookbackHours || 72)) * 3600_000;
  const themes = [];
  const seen = new Set();
  for (const s of [...state.sessions].reverse()) {
    if (!s?.workspaceRoot) continue;
    let wsResolved = '';
    try {
      wsResolved = resolvePrimaryRepoRoot(findGitRootFast(s.workspaceRoot) || s.workspaceRoot);
    } catch {
      wsResolved = path.resolve(s.workspaceRoot);
    }
    if (path.resolve(wsResolved) !== resolvedRepo) continue;
    const ts = Date.parse(s.lastActivityAt || s.observedAt || s.startedAt || '');
    if (Number.isFinite(ts) && ts < cutoffMs) continue;
    const label = String(s.label || s.lastUserInput || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const branch = String(s.branch || '').trim();
    if (!label && !branch) continue;
    const line = [branch ? `[branch ${branch}]` : '', label].filter(Boolean).join(' ');
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    themes.push(line);
    if (themes.length >= 5) break;
  }
  return themes;
}

/**
 * Runs a scheduled (or on-demand) Backlog & Gap Ideation sweep across watched
 * repositories, rotating across repos so high-value backlog items outside today's
 * active session focus AND net-new missing gaps surface into the Inbox on a
 * predictable cadence. Lands proposals in the Inbox only (never mutates repo backlogs).
 */
export async function runBacklogIdeationSweep(options = {}) {
  const { statePath } = resolvePaths(options);
  const key = path.resolve(String(statePath || DEFAULT_STATE_PATH));
  const existing = ACTIVE_BACKLOG_IDEATION.get(key);
  if (existing) {
    const shared = await existing;
    return {
      ...shared,
      coalesced: true,
    };
  }
  const promise = runBacklogIdeationSweepInner(options);
  ACTIVE_BACKLOG_IDEATION.set(key, promise);
  try {
    return await promise;
  } finally {
    if (ACTIVE_BACKLOG_IDEATION.get(key) === promise) {
      ACTIVE_BACKLOG_IDEATION.delete(key);
    }
  }
}

async function runBacklogIdeationSweepInner(options = {}) {
  const { state: initialState, config, statePath, userConfigPath } = loadSyncedStateAndConfig(options);
  const now = options.now instanceof Date ? options.now : new Date();
  const nowIso = now.toISOString();
  const mode =
    options.mode === 'auto-budget' || options.mode === 'propose'
      ? options.mode
      : initialState.mode || config.mode || 'propose';

  const backlogCfg = normalizeBacklogConfig(config.backlog || {});
  const prefs = normalizePreferences(config.preferences || {});
  const reportProgress = (evt) => {
    if (typeof options.onProgress === 'function') {
      try {
        options.onProgress(evt);
      } catch {
        // ignore
      }
    }
  };

  if (!options.force && (!backlogCfg.enabled || !backlogCfg.ideationEnabled)) {
    return {
      ok: true,
      skipped: true,
      skippedReason: 'disabled',
      sweptRepos: [],
      addedCount: 0,
      promotedCount: 0,
      gapCount: 0,
      scoredCount: 0,
      status: 'idle',
      error: '',
      state: initialState,
      config,
      view: buildViewPayload(initialState, config, options.env, { ...authOpts(options), now }),
    };
  }

  const selectedRepos = selectBacklogIdeationRepos(config, initialState, {
    repo: options.repo || '',
    allRepos: options.allRepos === true,
    reposPerSweep: options.reposPerSweep ?? backlogCfg.ideationReposPerSweep,
  });

  if (selectedRepos.length === 0) {
    const summary = options.repo
      ? `Watched repo "${options.repo}" not found or ignored.`
      : 'No watched repositories configured for backlog sweep.';
    if (options.repo) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: summary,
        sweptRepos: [],
        addedCount: 0,
        promotedCount: 0,
        gapCount: 0,
        scoredCount: 0,
        status: 'error',
        state: initialState,
        config,
        view: buildViewPayload(initialState, config, options.env, { ...authOpts(options), now }),
      };
    }
    const saved = await withStateMutationLock(statePath, () => {
      const latest = loadSyncedStateAndConfig({ ...options, now });
      return writeState(
        {
          ...latest.state,
          lastBacklogIdeationAt: nowIso,
          lastBacklogIdeationStatus: 'idle',
          lastBacklogIdeationError: '',
          lastBacklogIdeationSummary: summary,
        },
        statePath,
      );
    });
    return {
      ok: true,
      skipped: true,
      skippedReason: 'no_repos',
      sweptRepos: [],
      addedCount: 0,
      promotedCount: 0,
      gapCount: 0,
      scoredCount: 0,
      status: 'idle',
      summary,
      error: '',
      state: saved,
      config,
      view: buildViewPayload(saved, config, options.env, { ...authOpts(options), now }),
    };
  }

  const initialBudget = getBudgetSnapshot(initialState, config, { now });
  let decisionCallsRemaining = initialBudget.decisionCallsRemaining;
  let decisionTokensRemaining = initialBudget.decisionTokensRemaining;
  let ideatorCallsRemaining = initialBudget.ideatorCallsRemaining;
  let tokensRemaining = initialBudget.agyTokensRemaining;
  const tokenLimitOverflow = initialBudget.tokenLimitOverflow;

  const existingByFingerprint = new Map(initialState.proposals.map((p) => [p.fingerprint, p]));
  const excludeFingerprints = new Set();
  for (const p of initialState.proposals) {
    if (p?.fingerprint) excludeFingerprints.add(p.fingerprint);
  }
  if (options.includeDropped !== true) {
    for (const fp of Object.keys(initialState.droppedFingerprints || {})) {
      if (!existingByFingerprint.has(fp)) excludeFingerprints.add(fp);
    }
  }

  const historySummary = buildFeedbackSummary(initialState, config);
  const existingTitles = initialState.proposals
    .filter((p) => p && (p.status === 'proposed' || p.status === 'building' || p.status === 'queued' || p.status === 'ready_branch'))
    .slice(0, 30)
    .map((p) => p.title);
  const droppedTitles = Object.values(initialState.droppedFingerprints || {})
    .slice(0, 15)
    .map((d) => d.title)
    .filter(Boolean);

  const ideatorAllowedByCaller =
    options.ideator === true ||
    typeof options.agyExecImpl === 'function' ||
    (options.ideator !== false && typeof options.fetchImpl !== 'function');
  const ideatorEnabled = config.ideator?.enabled !== false && ideatorAllowedByCaller;
  const ideatorSkippedReason =
    typeof options.ideatorSkippedReason === 'string' ? options.ideatorSkippedReason.trim() : '';

  const backlogState = normalizeBacklogState(initialState.backlog);
  const maxIdeasPerRepo = Math.max(
    1,
    Math.min(4, Math.round(Number(options.maxIdeasPerRepo ?? backlogCfg.ideationMaxIdeasPerRepo ?? 2))),
  );
  // Protect active session proposals from eviction on automatic (non-forced) cadence sweeps
  // when the Inbox is already near the 40-proposal cap.
  const currentProposedCount = initialState.proposals.filter(
    (p) => p && p.status === 'proposed' && !isRepoIgnored(p, prefs.ignoreRepos),
  ).length;
  const cadenceHeadroom = options.force ? Infinity : Math.max(0, 38 - currentProposedCount);
  if (!options.force && cadenceHeadroom === 0) {
    const summary = `Skipped scheduled backlog sweep: Inbox already has ${currentProposedCount} proposed items (leaving session ideas intact).`;
    const saved = await withStateMutationLock(statePath, () => {
      const latest = loadSyncedStateAndConfig({ ...options, now });
      return writeState(
        {
          ...latest.state,
          lastBacklogIdeationAt: nowIso,
          lastBacklogIdeationStatus: 'ok',
          lastBacklogIdeationError: '',
          lastBacklogIdeationSummary: summary,
        },
        statePath,
      );
    });
    return {
      ok: true,
      skipped: true,
      skippedReason: 'inbox_full',
      sweptRepos: [],
      addedCount: 0,
      promotedCount: 0,
      gapCount: 0,
      scoredCount: 0,
      status: 'ok',
      summary,
      error: '',
      proposals: [],
      usage: { ideatorCalls: 0, decisionCalls: 0, agyTokens: 0, decisionTokens: 0 },
      state: saved,
      config,
      view: buildViewPayload(saved, config, options.env, { ...authOpts(options), now }),
    };
  }
  const allWatchedPaths = backlogCfg.registeredRepos
    .filter((r) => !isRepoIgnored({ repoPath: r.path, repoName: r.name }, prefs.ignoreRepos))
    .map((r) => r.path);
  const crossRepoContext =
    config.ambientContext?.crossRepo !== false
      ? buildCrossRepoContext(allWatchedPaths, { backlogRepos: initialState.backlog?.repos })
      : null;

  let deltaIdeatorCalls = 0;
  let deltaIdeatorTokens = 0;
  let deltaAgyTokens = 0;
  let deltaDecisionCalls = 0;
  let deltaDecisionTokens = 0;

  const rawCandidates = [];
  const seenCandidateFingerprints = new Set();
  const sweptRepos = [];
  const succeededRepoPaths = [];
  let ideatorErrors = [];
  if (ideatorSkippedReason) {
    ideatorErrors.push(ideatorSkippedReason);
  }

  const IN_PROGRESS_CHECKLIST_RE =
    /(?:\bin\s+progress\b|\bactive\s+worktree\b|\.worktrees\/|\bwip\b|\bcurrently\s+building\b)/i;
  const MANUAL_OPS_CHECKLIST_RE =
    /(?:\bapp\s+store\s+connect\b|\btestflight\b|\bsubmit\s+for\s+review\b|\bcompliance\s*&\s*legal\b)/i;

  for (const reg of selectedRepos) {
    const remainingHeadroom = Number.isFinite(cadenceHeadroom)
      ? Math.max(0, cadenceHeadroom - rawCandidates.length)
      : maxIdeasPerRepo;
    const repoCap = Math.min(maxIdeasPerRepo, remainingHeadroom);
    if (repoCap <= 0) break;

    const bundle = collectRepoAmbientBundle(reg.path, config, initialState, crossRepoContext, { now });
    const { repoCtx, roadmapDocs, projectLaws, reviewDebt, astInsights } = bundle;
    const storedEntry = backlogState.repos[reg.path];
    const trackedBacklogItems = Array.isArray(storedEntry?.items) ? storedEntry.items : [];
    const recentSessionThemes = collectRecentSessionThemesForRepo(
      initialState,
      reg.path,
      now,
      config.harvester?.lookbackHours ?? 72,
    );

    sweptRepos.push({ repoPath: reg.path, repoName: reg.name });

    let runDeterministicFallback = false;
    if (ideatorEnabled && ideatorCallsRemaining > 0 && tokensRemaining > 0) {
      const ideaRes = await generateBacklogIdeationCandidates(
        {
          repoContext: repoCtx,
          roadmapDocs,
          trackedBacklogItems,
          recentSessionThemes,
          projectLaws,
          reviewDebt,
          astInsights,
          crossRepoContext: bundle.crossRepoContext,
          existingTitles,
          droppedTitles,
          historySummary,
        },
        {
          ideatorConfig: config.ideator,
          env: options.env,
          agyExecImpl: options.agyExecImpl,
          existsSyncImpl: options.existsSyncImpl,
          maxIdeas: repoCap,
          excludeFingerprints: new Set([...excludeFingerprints, ...seenCandidateFingerprints]),
          onProgress: (evt) =>
            reportProgress({
              ...evt,
              approxAgyTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
              approxDecisionTokens: deltaDecisionTokens,
              approxTokens: deltaAgyTokens + Number(evt?.approxTokens || 0),
            }),
        },
      );
      if (
        ideaRes.status !== 'unconfigured' &&
        ideaRes.status !== 'disabled' &&
        ideaRes.status !== 'empty_context'
      ) {
        deltaIdeatorCalls += 1;
        ideatorCallsRemaining = Math.max(0, ideatorCallsRemaining - 1);
        const ideaTokens =
          Number(ideaRes.usage?.inputTokens || 0) + Number(ideaRes.usage?.outputTokens || 0);
        deltaIdeatorTokens += ideaTokens;
        deltaAgyTokens += ideaTokens;
        tokensRemaining = Math.max(0, tokensRemaining - ideaTokens);
        reportProgress({
          phase: 'backlog_ideated',
          approxAgyTokens: deltaAgyTokens,
          approxDecisionTokens: deltaDecisionTokens,
          approxTokens: deltaAgyTokens,
        });
      }
      if (ideaRes.ok) {
        succeededRepoPaths.push(reg.path);
        for (const cand of ideaRes.ideas || []) {
          if (!cand || seenCandidateFingerprints.has(cand.fingerprint)) continue;
          seenCandidateFingerprints.add(cand.fingerprint);
          rawCandidates.push(cand);
          existingTitles.push(cand.title);
        }
      } else {
        if (ideaRes.error) ideatorErrors.push(`${reg.name}: ${ideaRes.error}`);
        // Advance cursor & fall back to deterministic promotion so a failing repo never hogs a slot
        runDeterministicFallback = true;
      }
    } else {
      runDeterministicFallback = true;
      if (ideatorEnabled) {
        const capReason =
          ideatorCallsRemaining <= 0
            ? 'Daily ideation call cap reached (gap ideation skipped; promoted existing backlog items).'
            : 'Daily AGY token limit reached (gap ideation skipped; promoted existing backlog items).';
        if (!ideatorErrors.includes(capReason)) ideatorErrors.push(capReason);
      }
    }

    if (runDeterministicFallback) {
      const titleTokensOf = (t) =>
        new Set(
          String(t || '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ')
            .trim()
            .split(/\s+/)
            .filter((w) => w.length >= 3),
        );
      const existingRepoTitleSets = initialState.proposals
        .filter(
          (p) =>
            p &&
            p.repoPath &&
            path.resolve(p.repoPath) === path.resolve(reg.path) &&
            ['proposed', 'queued', 'building', 'ready_branch'].includes(p.status),
        )
        .map((p) => titleTokensOf(p.title));
      const isNearDuplicateTitle = (title) => {
        const toks = titleTokensOf(title);
        if (toks.size < 3) return false;
        for (const other of existingRepoTitleSets) {
          if (other.size < 3) continue;
          let inter = 0;
          for (const w of toks) if (other.has(w)) inter += 1;
          const union = toks.size + other.size - inter;
          if (union > 0 && inter / union >= 0.72) return true;
        }
        return false;
      };
      const graph = evaluateBacklogGraph(trackedBacklogItems);
      let picked = 0;
      for (const item of graph.readyItems) {
        if (picked >= repoCap) break;
        if (IN_PROGRESS_CHECKLIST_RE.test(`${item.title} ${item.summary || ''}`)) continue;
        if (MANUAL_OPS_CHECKLIST_RE.test(item.title)) continue;
        const cand = makeCandidate({
          title: item.title,
          category: 'roadmap',
          sourceKind: 'backlog',
          angle: 'backlog_promotion',
          ...(item.ideaSize ? { ideaSize: item.ideaSize } : {}),
          repoPath: reg.path,
          repoName: reg.name,
          files: item.files,
          evidence: item.sourceDoc
            ? `Backlog sweep: promoted from ${item.sourceDoc} (${item.key})`
            : `Backlog sweep: unblocked backlog item in ${reg.name} (${item.key})`,
          impactSummary:
            item.summary ||
            `Next unblocked backlog deliverable in ${reg.name}${item.unblocksCount > 0 ? `, unblocking ${item.unblocksCount} downstream item${item.unblocksCount === 1 ? '' : 's'}` : ''}.`,
          technicalNotes:
            item.technicalNotes ||
            [
              `What's new: implement unblocked backlog item "${item.title}" (${item.key})${item.summary ? ` - ${item.summary}` : ''}.`,
              item.sourceDoc ? `Source: ${item.sourceDoc}.` : '',
              Array.isArray(item.files) && item.files.length > 0
                ? `Target files: ${item.files.slice(0, 4).join(', ')}.`
                : '',
              repoCtx.testHint ? `Verify with ${repoCtx.testHint}.` : '',
            ]
              .filter(Boolean)
              .join(' ')
              .slice(0, 420),
          testHint: repoCtx.testHint || '',
          recentCommits: repoCtx.recentCommits || [],
          branchContext: repoCtx.currentBranch || repoCtx.defaultBranch || 'main',
          backlogItemId: item.id,
          backlogKey: item.key,
          sourceDoc: item.sourceDoc || '',
          ...(item.taskSpec ? { taskSpec: item.taskSpec } : {}),
          ...(normalizeSpecRelPath(item.specPath) ? { specPath: normalizeSpecRelPath(item.specPath) } : {}),
          unblocksCount: item.unblocksCount || 0,
        });
        if (
          seenCandidateFingerprints.has(cand.fingerprint) ||
          excludeFingerprints.has(cand.fingerprint) ||
          isNearDuplicateTitle(cand.title)
        ) {
          continue;
        }
        seenCandidateFingerprints.add(cand.fingerprint);
        existingRepoTitleSets.push(titleTokensOf(cand.title));
        rawCandidates.push(cand);
        existingTitles.push(cand.title);
        picked += 1;
      }
      // Also promote open markdown checklist items from docs/BACKLOG.md if tracked backlog had room left
      if (picked < repoCap && Array.isArray(roadmapDocs.openChecklists)) {
        for (const chk of roadmapDocs.openChecklists) {
          if (picked >= repoCap) break;
          if (!chk?.text || chk.text.length < 16) continue;
          if (IN_PROGRESS_CHECKLIST_RE.test(chk.text) || MANUAL_OPS_CHECKLIST_RE.test(chk.text)) continue;
          const stripped = chk.text.replace(/\*\*/g, '').replace(/`+/g, '').trim();
          // Skip bare section/category headings with no colon/detail or verb phrase (<= 4 words without detail)
          const colonIdx = stripped.indexOf(':');
          const cleanTitle = (colonIdx > 0 ? stripped.slice(0, colonIdx) : stripped).trim().slice(0, 110);
          if (cleanTitle.length < 12) continue;
          if (colonIdx === -1 && cleanTitle.split(/\s+/).length <= 4 && !/^(?:add|build|fix|implement|wire|create|support|replace|refactor|upgrade|migrate)\b/i.test(cleanTitle)) {
            continue;
          }
          if (isNonBuildableUiShortcut(cleanTitle)) continue;
          const cand = makeCandidate({
            title: cleanTitle,
            category: 'roadmap',
            sourceKind: 'backlog',
            angle: 'backlog_promotion',
            repoPath: reg.path,
            repoName: reg.name,
            files: [],
            evidence: `Backlog sweep: open checklist item from ${chk.relPath}#L${chk.line}${chk.section ? ` (${chk.section})` : ''}`,
            impactSummary: `${chk.text.slice(0, 260)} (from ${chk.relPath}${chk.section ? ` · ${chk.section}` : ''}).`,
            technicalNotes: `What's new: implement open backlog checklist item "${chk.text.slice(0, 260)}" tracked at ${chk.relPath}#L${chk.line}.${repoCtx.testHint ? ` Verify with ${repoCtx.testHint}.` : ''}`,
            testHint: repoCtx.testHint || '',
            recentCommits: repoCtx.recentCommits || [],
            branchContext: repoCtx.currentBranch || repoCtx.defaultBranch || 'main',
            sourceDoc: chk.relPath,
          });
          if (
            seenCandidateFingerprints.has(cand.fingerprint) ||
            excludeFingerprints.has(cand.fingerprint) ||
            isNearDuplicateTitle(cand.title)
          ) {
            continue;
          }
          seenCandidateFingerprints.add(cand.fingerprint);
          existingRepoTitleSets.push(titleTokensOf(cand.title));
          rawCandidates.push(cand);
          existingTitles.push(cand.title);
          picked += 1;
        }
      }
      // Always advance the repo cursor after evaluating it so empty/exhausted/failing repos
      // rotate cleanly to the back instead of hogging a slot on every sweep.
      succeededRepoPaths.push(reg.path);
    }
  }

  // Enrich + score candidates through Decisions API (gemini-decision-2)
  const astEnabled = config.ambientContext?.astGraph !== false;
  const lawsEnabled = config.ambientContext?.projectLaws !== false;
  const lawsCacheByRepo = new Map();
  const scanThreads = collectActiveThreads(initialState, config, {
    now,
    brainDir: options.brainDir,
    brainDirs: options.brainDirs,
    scanBrain: false,
  });

  const scoredCandidates = [];
  let scoredCount = 0;
  let errorCount = 0;
  let unconfiguredCount = 0;
  let firstError = ideatorErrors[0] || '';
  let authAbortStatus = '';
  let authAbortError = '';
  let detectedNeedsReauth = false;

  if (rawCandidates.length > 0 && (decisionCallsRemaining <= 0 || decisionTokensRemaining <= 0)) {
    const preAuth = resolveDecisionsAuth(
      config.decisions,
      options.env || process.env,
      authOpts(options),
    );
    if (preAuth.configured && preAuth.authType === 'vertex') {
      const resolveAdc =
        typeof options.resolveAdcTokenImpl === 'function'
          ? options.resolveAdcTokenImpl
          : resolveVertexAdcToken;
      const adcRes = await resolveAdc({
        env: options.env || process.env,
        fetchImpl: options.fetchImpl,
        execFileSyncImpl: options.execFileSyncImpl,
        platform: options.platform,
        nowMs: now.getTime(),
      });
      if (!adcRes?.ok || !adcRes.accessToken) {
        authAbortStatus = 'auth_error';
        authAbortError = adcRes?.error || 'Failed to resolve Google Cloud Vertex AI ADC access token.';
        detectedNeedsReauth = Boolean(adcRes?.needsReauth || isAdcReauthError(authAbortError));
        if (!firstError) firstError = authAbortError;
      }
    }
  }

  for (const rawCandidate of rawCandidates) {
    let candidate = rawCandidate;
    if (candidate.repoPath && fs.existsSync(candidate.repoPath)) {
      const enrich = {};
      if (astEnabled && Array.isArray(candidate.files) && candidate.files.length > 0 && !candidate.astBlastRadius) {
        const mentionedTests = extractMentionedTestFiles(
          `${candidate.title || ''}\n${candidate.technicalNotes || ''}`,
          candidate.repoPath,
          candidate.files,
        );
        const filesForAst = Array.from(new Set([...candidate.files, ...mentionedTests]));
        const astInfo = queryAstBlastAndTests(candidate.repoPath, filesForAst);
        if (astInfo) {
          if (astInfo.blastRadius) enrich.astBlastRadius = astInfo.blastRadius;
          if (
            astInfo.targetedTestCommand &&
            verifyTargetedTestCommandForRepo(candidate.repoPath, astInfo.targetedTestCommand, filesForAst)
          ) {
            enrich.targetedTestCommand = astInfo.targetedTestCommand;
          }
          if (astInfo.symbols?.length) enrich.astSymbols = astInfo.symbols;
        }
      }
      if (lawsEnabled && !candidate.projectLawsDigest) {
        if (!lawsCacheByRepo.has(candidate.repoPath)) {
          lawsCacheByRepo.set(candidate.repoPath, collectRepoProjectLaws(candidate.repoPath));
        }
        const laws = lawsCacheByRepo.get(candidate.repoPath);
        if (laws?.digest) enrich.projectLawsDigest = laws.digest.slice(0, 400);
      }
      if (Object.keys(enrich).length > 0) {
        candidate = { ...candidate, ...enrich };
      }
    }

    let decision = null;
    let decisionStatus = 'unscored';
    let decisionError = '';

    if (authAbortStatus) {
      decisionStatus = authAbortStatus;
      decisionError = authAbortError;
      if (authAbortStatus === 'unconfigured') unconfiguredCount += 1;
      else errorCount += 1;
    } else if (decisionTokensRemaining <= 0) {
      decisionStatus = 'budget_exhausted';
      decisionError = `Daily Decisions API token cap reached (${initialBudget.decisionTokensUsed + deltaDecisionTokens}/${initialBudget.decisionTokensCap}); candidate held as unscored proposal.`;
      if (!firstError) firstError = decisionError;
    } else if (decisionCallsRemaining <= 0) {
      decisionStatus = 'budget_exhausted';
      decisionError = `Daily Gemini Decisions API call cap reached (${initialBudget.decisionCallsUsed}/${initialBudget.decisionCallsCap}); candidate held as unscored proposal.`;
      if (!firstError) firstError = decisionError;
    } else {
      const estDecisionTokens =
        estimateTokensFromText(`${candidate.title}\n${candidate.impactSummary || ''}\n${candidate.evidence || ''}`) + 220;
      reportProgress({
        phase: 'scoring',
        approxAgyTokens: deltaAgyTokens,
        approxDecisionTokens: deltaDecisionTokens + estDecisionTokens,
        approxTokens: deltaAgyTokens,
      });
      const res = await scoreCandidateWithDecisions(candidate, {
        config: config.decisions,
        historySummary,
        fetchImpl: options.fetchImpl,
        env: options.env,
        readKeychainImpl: options.readKeychainImpl,
        resolveAdcTokenImpl: options.resolveAdcTokenImpl,
      });
      if (res.ok && res.decision) {
        decision = res.decision;
        decisionStatus = 'scored';
        scoredCount += 1;
        decisionCallsRemaining = Math.max(0, decisionCallsRemaining - 1);
        deltaDecisionCalls += 1;
        const reportedTokens =
          Number(decision.usage?.inputTokens || 0) + Number(decision.usage?.outputTokens || 0);
        const callTokens = reportedTokens > 0 ? reportedTokens : estDecisionTokens;
        deltaDecisionTokens += callTokens;
        decisionTokensRemaining = Math.max(0, decisionTokensRemaining - callTokens);
        reportProgress({
          phase: 'scored',
          approxAgyTokens: deltaAgyTokens,
          approxDecisionTokens: deltaDecisionTokens,
          approxTokens: deltaAgyTokens,
        });
      } else {
        decision = null;
        decisionStatus = res.status || 'error';
        decisionError = res.error || 'Gemini Decisions API scoring failed.';
        if (!firstError) firstError = decisionError;
        if (decisionStatus === 'unconfigured') {
          unconfiguredCount += 1;
          authAbortStatus = 'unconfigured';
          authAbortError = decisionError;
        } else if (decisionStatus === 'auth_error') {
          errorCount += 1;
          authAbortStatus = 'auth_error';
          authAbortError = decisionError;
          if (res.needsReauth || isAdcReauthError(decisionError)) detectedNeedsReauth = true;
        } else {
          errorCount += 1;
          if (res.apiCallAttempted !== false) {
            decisionCallsRemaining = Math.max(0, decisionCallsRemaining - 1);
            deltaDecisionCalls += 1;
          }
        }
      }
    }

    const threadMatch = matchProposalToActiveThread(candidate, scanThreads, { config, now });
    const gate = evaluateBranchPrediction(decision, {
      mode,
      decisionsConfig: config.decisions,
      autoshipConfig: config.autoship,
      calibrationConfig: config.calibration,
      stats: initialState.stats,
      userRating: null,
      ideaSize: normalizeIdeaSize(candidate.ideaSize) || '',
      budgetRemaining: { tokens: tokensRemaining },
      tokenLimitOverflow,
      activeThreadHold: threadMatch,
    });

    scoredCandidates.push({
      ...candidate,
      decision,
      decisionStatus,
      decisionError,
      gate,
    });
  }

  const promotedCount = scoredCandidates.filter((c) => c.angle === 'backlog_promotion').length;
  const gapCount = scoredCandidates.filter((c) => c.angle === 'backlog_gap').length;
  const finalStatus =
    ideatorErrors.length > 0 && succeededRepoPaths.length === 0
      ? 'error'
      : unconfiguredCount > 0 && scoredCount === 0
        ? 'unconfigured'
        : errorCount > 0 || ideatorErrors.length > 0
          ? 'partial'
          : 'ok';
  const repoListLabel = sweptRepos.map((r) => r.repoName).join(', ');
  const gapCapNote = ideatorErrors.some((e) => /cap reached|limit reached/i.test(e))
    ? ' · gap skipped: daily cap'
    : '';
  const summary =
    scoredCandidates.length > 0
      ? `Swept ${sweptRepos.length} repo${sweptRepos.length === 1 ? '' : 's'} (${repoListLabel}): +${scoredCandidates.length} Inbox proposal${scoredCandidates.length === 1 ? '' : 's'} (${promotedCount} backlog, ${gapCount} gap${gapCapNote})`
      : finalStatus === 'error' && firstError
        ? `Backlog sweep blocked (${repoListLabel}): ${firstError}`
        : `Swept ${sweptRepos.length} repo${sweptRepos.length === 1 ? '' : 's'} (${repoListLabel}): no net-new proposals${gapCapNote ? ` (${gapCapNote.slice(3)})` : ''}`;

  const commitRes = await withStateMutationLock(statePath, () => {
    const latest = loadSyncedStateAndConfig({ ...options, now });
    const auth = resolveDecisionsAuth(
      latest.config.decisions,
      options.env || process.env,
      authOpts(options),
    );
    const RECONCILABLE_STATUSES = new Set([
      'proposed',
      'queued',
      'building',
      'ready_branch',
      'stale',
    ]);
    const isAdcErrorText = (err) =>
      isAdcReauthError(err || '') || /ADC OAuth|Vertex AI ADC/i.test(String(err || ''));
    const nextCursors = { ...(latest.state.backlogIdeationCursorByRepo || {}) };
    // Stagger timestamps by 1ms per position in sweep order so round-robin ties never
    // bias back to whichever repo sorts first alphabetically.
    const baseMs = now.getTime();
    for (let i = 0; i < succeededRepoPaths.length; i += 1) {
      nextCursors[succeededRepoPaths[i]] = new Date(baseMs + i).toISOString();
    }
    const shouldReconcileAfterScore = scoredCount > 0 && !detectedNeedsReauth;
    const shouldReconcileNonAdc = !detectedNeedsReauth && auth.source !== 'vertex-adc';
    const shouldClearAdcScanError =
      (shouldReconcileAfterScore || shouldReconcileNonAdc) &&
      isAdcErrorText(latest.state.lastScanError);
    let nextProposals = latest.state.proposals;
    if (shouldReconcileAfterScore || shouldReconcileNonAdc) {
      const onlyAdc = !shouldReconcileAfterScore;
      let cleanedAny = false;
      const mapped = (latest.state.proposals || []).map((p) => {
        if (!p || !RECONCILABLE_STATUSES.has(p.status)) return p;
        const cleaned = clearStaleProposalAuthError(p, { onlyAdc });
        if (cleaned !== p) cleanedAny = true;
        return cleaned;
      });
      if (cleanedAny) {
        nextProposals = mapped;
      }
    }
    let nextState = {
      ...latest.state,
      proposals: nextProposals,
      lastBacklogIdeationAt: nowIso,
      lastBacklogIdeationStatus: finalStatus,
      lastBacklogIdeationError: firstError,
      lastBacklogIdeationSummary: summary,
      backlogIdeationCursorByRepo: nextCursors,
      dailyUsage: {
        ...latest.state.dailyUsage,
        decisionCalls: Number(latest.state.dailyUsage.decisionCalls || 0) + deltaDecisionCalls,
        ideatorCalls: Number(latest.state.dailyUsage.ideatorCalls || 0) + deltaIdeatorCalls,
        ideatorTokensUsed: Number(latest.state.dailyUsage.ideatorTokensUsed || 0) + deltaIdeatorTokens,
        decisionTokensUsed: Number(latest.state.dailyUsage.decisionTokensUsed || 0) + deltaDecisionTokens,
        tokensUsed: Number(latest.state.dailyUsage.tokensUsed || 0) + deltaAgyTokens,
      },
      stats: {
        ...latest.state.stats,
        decisionCallsTotal: Number(latest.state.stats.decisionCallsTotal || 0) + deltaDecisionCalls,
        ideatorCallsTotal: Number(latest.state.stats.ideatorCallsTotal || 0) + deltaIdeatorCalls,
        lifetimeAgyTokensUsed: Number(latest.state.stats.lifetimeAgyTokensUsed || 0) + deltaAgyTokens,
        lifetimeDecisionTokensUsed:
          Number(latest.state.stats.lifetimeDecisionTokensUsed || 0) + deltaDecisionTokens,
        lifetimeTokensUsed:
          Number(latest.state.stats.lifetimeTokensUsed || 0) + deltaAgyTokens + deltaDecisionTokens,
      },
      ...(detectedNeedsReauth
        ? { decisionsNeedsReauth: true }
        : shouldReconcileAfterScore || shouldReconcileNonAdc
          ? { decisionsNeedsReauth: false }
          : {}),
      ...(shouldClearAdcScanError
        ? {
            lastScanError: '',
            lastScanStatus:
              latest.state.lastScanStatus === 'error' ? 'ok' : latest.state.lastScanStatus,
          }
        : {}),
    };
    const clearedMidSweep = Boolean(
      latest.state.proposalsClearedAt &&
        latest.state.proposalsClearedAt !== initialState.proposalsClearedAt,
    );
    if (!clearedMidSweep && scoredCandidates.length > 0) {
      nextState = upsertProposals(nextState, scoredCandidates, { now });
    }
    const saved = writeState(nextState, statePath);
    return { saved, latestConfig: latest.config };
  });

  return {
    ok: finalStatus === 'ok' || finalStatus === 'partial',
    sweptRepos,
    addedCount: scoredCandidates.length,
    promotedCount,
    gapCount,
    scoredCount,
    status: finalStatus,
    summary,
    error: firstError,
    proposals: scoredCandidates,
    usage: {
      ideatorCalls: deltaIdeatorCalls,
      decisionCalls: deltaDecisionCalls,
      agyTokens: deltaAgyTokens,
      decisionTokens: deltaDecisionTokens,
    },
    state: commitRes.saved,
    config: commitRes.latestConfig,
    view: buildViewPayload(commitRes.saved, commitRes.latestConfig, options.env, {
      ...authOpts(options),
      now,
    }),
  };
}
