/**
 * Gemini Decisions API (`gemini-decision-1`) Branch-Prediction Client
 * ===================================================================
 *
 * Uses a single forward-pass POST /v1beta/decisions call (zero output tokens)
 * to score each speculative branch candidate across three typed questions:
 *   1. `worth_speculating` (noul)   -> calibrated P(adopt) in [0.01, 0.99]
 *   2. `execution_lane`    (choice) -> probabilities over auto_build | propose_only | skip
 *   3. `review_tax`        (score)  -> expected human review cost on a 0..3 rubric
 *
 * Combines calibrated Decisions probabilities with an empirical Beta-Binomial
 * prior from the user's real adopt/discard ledger to gate propose vs auto-build.
 *
 * Never fabricates or mocks API scores: if credentials are missing or the API
 * fails, returns an explicit error status and fails closed for auto-building.
 */

export const DEFAULT_DECISIONS_MODEL = 'gemini-decision-1';
export const DEFAULT_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';

export const REVIEW_TAX_RUBRIC = [
  'Trivial triage under 1 minute: isolated fix or test with deterministic pass/fail proof.',
  'Light review of 2 to 5 minutes: focused single-module diff under 120 lines.',
  'Moderate review of 5 to 15 minutes: multi-file logic change with meaningful design choices.',
  'Heavy review over 15 minutes: cross-cutting refactor, risky behavior change, or high merge conflict chance.',
];

export const EXECUTION_LANE_CRITERIA = {
  auto_build:
    'Small, self-contained next step (under 250 lines) with explicit user intent in recent conversation or TODOs and a clear automated test or verification gate.',
  propose_only:
    'Plausible next step worth showing to the developer, but involves product/design choices, multi-file tradeoffs, or medium ambiguity where human input should come before writing code.',
  skip:
    'Noise, already completed, speculative guesswork with weak evidence, or high review tax with low expected value.',
};

/**
 * Resolves API credentials from env or explicit config without leaking secrets.
 */
export function resolveDecisionsAuth(config = {}, env = process.env) {
  const apiKey =
    env.SPECULATIVE_DEV_API_KEY ||
    config.apiKey ||
    env.GEMINI_API_KEY ||
    env.GOOGLE_API_KEY ||
    '';
  const baseUrl =
    env.SPECULATIVE_DEV_DECISIONS_URL ||
    config.baseUrl ||
    DEFAULT_DECISIONS_URL;
  const model =
    env.SPECULATIVE_DEV_DECISIONS_MODEL ||
    config.model ||
    DEFAULT_DECISIONS_MODEL;
  return { apiKey: String(apiKey).trim(), baseUrl, model };
}

/**
 * Builds the exact `/v1beta/decisions` request payload for one candidate branch.
 */
export function buildDecisionRequest(candidate, historySummary = {}, model = DEFAULT_DECISIONS_MODEL) {
  const repoContext = [
    `Repository: ${candidate.repoName || candidate.repoPath || 'unknown'}`,
    `Candidate title: ${candidate.title}`,
    `Category: ${candidate.category || 'follow_up'}`,
    `Source signal: ${candidate.sourceKind || 'conversation'}`,
    candidate.evidence ? `Evidence excerpt:\n${candidate.evidence}` : '',
    candidate.files?.length ? `Referenced files: ${candidate.files.join(', ')}` : '',
    candidate.testHint ? `Detected verification command: ${candidate.testHint}` : 'Detected verification command: none',
    candidate.recentCommits?.length
      ? `Recent commits:\n${candidate.recentCommits.slice(0, 5).map((c) => `- ${c}`).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  const feedbackContext = buildFeedbackBlock(historySummary);

  return {
    model,
    input: [
      { type: 'text', text: repoContext },
      ...(feedbackContext ? [{ type: 'text', text: feedbackContext }] : []),
    ],
    questions: {
      worth_speculating: {
        type: 'noul',
        instructions:
          'Is this candidate branch a genuine, high-signal next step that the developer is likely to adopt rather than discard?',
        criteria: {
          true_description:
            'Directly grounded in an unresolved request, deferred task, failing check, or clear follow-up from the developer.',
          false_description:
            'Already done, vague brainstorm, low-priority busywork, or likely to annoy the developer as review noise.',
        },
      },
      execution_lane: {
        type: 'choice',
        instructions:
          'Considering scope clarity, blast radius, and whether automated tests can verify it, which lane should the speculative plugin use?',
        criteria: EXECUTION_LANE_CRITERIA,
      },
      review_tax: {
        type: 'score',
        instructions:
          'How expensive will this speculative branch be for a human developer to verify and triage?',
        criteria: REVIEW_TAX_RUBRIC,
      },
    },
  };
}

function buildFeedbackBlock(historySummary = {}) {
  const adopted = Number(historySummary.adopted) || 0;
  const discarded = Number(historySummary.discarded) || 0;
  const recentRejects = Array.isArray(historySummary.recentDiscardReasons)
    ? historySummary.recentDiscardReasons.slice(0, 5)
    : [];
  if (adopted === 0 && discarded === 0 && recentRejects.length === 0) return '';
  const lines = [
    `Developer calibration history: adopted=${adopted}, discarded=${discarded}.`,
  ];
  if (recentRejects.length > 0) {
    lines.push('Recently discarded proposals (avoid repeating similar noise):');
    for (const r of recentRejects) {
      lines.push(`- ${r.title}${r.reason ? ` (reason: ${r.reason})` : ''}`);
    }
  }
  return lines.join('\n');
}

/**
 * Parses and validates the `/v1beta/decisions` response into a normalized score record.
 */
export function parseDecisionResponse(body, latencyMs = 0) {
  const answers = body?.answers;
  if (!answers || typeof answers !== 'object') {
    throw new Error('Malformed Gemini Decisions response: missing answers object');
  }
  const worth = answers.worth_speculating;
  const lane = answers.execution_lane;
  const tax = answers.review_tax;

  if (!worth || typeof worth.noul !== 'number') {
    throw new Error('Malformed Gemini Decisions response: missing worth_speculating.noul');
  }
  if (!lane || typeof lane.choice !== 'string') {
    throw new Error('Malformed Gemini Decisions response: missing execution_lane.choice');
  }
  if (!tax || typeof tax.score !== 'number') {
    throw new Error('Malformed Gemini Decisions response: missing review_tax.score');
  }

  return {
    model: body.model || DEFAULT_DECISIONS_MODEL,
    latencyMs: Math.round(latencyMs),
    pAdopt: clamp01(worth.noul),
    worthConfidence: clamp01(worth.confidence ?? Math.max(worth.noul, 1 - worth.noul)),
    lane: lane.choice,
    laneConfidence: clamp01(lane.confidence ?? lane.probabilities?.[lane.choice] ?? 0),
    laneProbabilities: lane.probabilities && typeof lane.probabilities === 'object' ? lane.probabilities : {},
    reviewTax: Math.max(0, Math.min(3, tax.score)),
    reviewTaxConfidence: clamp01(tax.confidence ?? 0),
    reviewTaxProbabilities: tax.probabilities && typeof tax.probabilities === 'object' ? tax.probabilities : {},
    usage: {
      inputTokens: Number(body.usage?.total_input_tokens ?? body.usage?.totalInputTokens ?? 0),
      outputTokens: Number(body.usage?.total_output_tokens ?? body.usage?.totalOutputTokens ?? 0),
    },
    scoredAt: new Date().toISOString(),
  };
}

/**
 * Calls the live Gemini Decisions API (`POST /v1beta/decisions`).
 * Returns `{ ok: true, decision }` or `{ ok: false, status, error }`.
 */
export async function scoreCandidateWithDecisions(candidate, options = {}) {
  const { apiKey, baseUrl, model } = resolveDecisionsAuth(options.config || {}, options.env || process.env);
  if (!apiKey) {
    return {
      ok: false,
      status: 'unconfigured',
      error:
        'GEMINI_API_KEY is not set. Set GEMINI_API_KEY (or configure decisions.apiKey) to score branches with gemini-decision-1.',
    };
  }

  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, status: 'error', error: 'Global fetch is unavailable in this Node runtime.' };
  }

  const payload = buildDecisionRequest(candidate, options.historySummary, model);
  const timeoutMs = Number(options.config?.timeoutMs) || 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const res = await fetchFn(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const msg = parsed?.error?.message || text.slice(0, 240) || `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status === 401 || res.status === 403 ? 'auth_error' : 'api_error',
        httpStatus: res.status,
        error: `Gemini Decisions API failed (${res.status}): ${msg}`,
      };
    }
    const decision = parseDecisionResponse(parsed, Date.now() - started);
    return { ok: true, status: 'scored', decision };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: isAbort ? 'timeout' : 'network_error',
      error: isAbort
        ? `Gemini Decisions API timed out after ${timeoutMs}ms`
        : `Gemini Decisions API request failed: ${err?.message || String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Computes empirical Beta-Binomial posterior mean and observed hit rate from ledger outcomes.
 */
export function computeEmpiricalPrior(stats = {}, calibration = {}) {
  const alpha0 = Number(calibration.priorAlpha ?? 2);
  const beta0 = Number(calibration.priorBeta ?? 2);
  const adopted = Number(stats.adopted ?? 0) + Number(stats.steered ?? 0) * 0.5;
  const rejected = Number(stats.discarded ?? 0) + Number(stats.flushedRed ?? 0);
  const resolved = Number(stats.adopted ?? 0) + Number(stats.steered ?? 0) + rejected;
  const posteriorMean = (alpha0 + adopted) / (alpha0 + beta0 + adopted + rejected);
  const observedHitRate = resolved > 0 ? adopted / resolved : null;
  return {
    resolved,
    adopted,
    rejected,
    posteriorMean: round3(posteriorMean),
    observedHitRate: observedHitRate === null ? null : round3(observedHitRate),
  };
}

/**
 * Branch-prediction policy gate combining:
 *   - calibrated Gemini Decisions output (`pAdopt`, `lane`, `reviewTax`)
 *   - developer empirical Beta-Binomial prior (shrinkage + low-hit-rate auto-throttle)
 *   - expected value net of review tax
 *   - user mode toggle (`propose` vs `auto-budget`) and remaining daily budget
 */
export function evaluateBranchPrediction(decision, context = {}) {
  const mode = context.mode === 'auto-budget' ? 'auto-budget' : 'propose';
  const decCfg = context.decisionsConfig || {};
  const calCfg = context.calibrationConfig || {};
  const budgetRemaining = context.budgetRemaining || { builds: 0, tokens: 0 };

  if (!decision) {
    return {
      action: 'propose',
      effectivePAdopt: null,
      expectedValue: null,
      throttled: false,
      reason: 'Unscored (awaiting Gemini Decisions API); auto-build fails closed.',
    };
  }

  const prior = computeEmpiricalPrior(context.stats, calCfg);
  // Blend model probability with empirical posterior as evidence grows (caps weight at 0.35).
  const priorWeight = Math.min(0.35, prior.resolved / (prior.resolved + 12));
  const effectivePAdopt = round3((1 - priorWeight) * decision.pAdopt + priorWeight * prior.posteriorMean);

  // Expected value: gain of an adopted branch (+1.0) minus review tax penalty if discarded.
  const reviewPenalty = 0.25 + (decision.reviewTax / 3) * 0.75;
  const expectedValue = round3(effectivePAdopt * 1.0 - (1 - effectivePAdopt) * reviewPenalty);

  const minPropose = Number(decCfg.minProposeConfidence ?? 0.45);
  const minAuto = Number(decCfg.minAutoConfidence ?? 0.78);
  const maxAutoTax = Number(decCfg.maxAutoReviewTax ?? 1.25);
  const minResolved = Number(calCfg.minResolvedForThrottle ?? 5);
  const minHitRate = Number(calCfg.minHitRateForAuto ?? 0.35);

  const throttled =
    prior.resolved >= minResolved &&
    prior.observedHitRate !== null &&
    prior.observedHitRate < minHitRate;

  if (decision.lane === 'skip' || effectivePAdopt < minPropose) {
    return {
      action: 'drop',
      effectivePAdopt,
      expectedValue,
      throttled,
      prior,
      reason:
        decision.lane === 'skip'
          ? `Decisions lane=skip (P(adopt)=${effectivePAdopt})`
          : `Below propose floor (${effectivePAdopt} < ${minPropose})`,
    };
  }

  const autoEligible =
    decision.lane === 'auto_build' &&
    effectivePAdopt >= minAuto &&
    decision.reviewTax <= maxAutoTax &&
    expectedValue > 0.25;

  if (mode === 'auto-budget') {
    if (throttled) {
      return {
        action: 'propose',
        effectivePAdopt,
        expectedValue,
        throttled: true,
        prior,
        reason: `Auto-build throttled: hit rate ${Math.round((prior.observedHitRate || 0) * 100)}% < ${Math.round(minHitRate * 100)}% floor.`,
      };
    }
    if (autoEligible && Number(budgetRemaining.builds) > 0 && Number(budgetRemaining.tokens) > 0) {
      return {
        action: 'auto_build',
        effectivePAdopt,
        expectedValue,
        throttled: false,
        prior,
        reason: `Calibrated P(adopt)=${effectivePAdopt}, lane=auto_build, review_tax=${decision.reviewTax.toFixed(2)}, EV=+${expectedValue}.`,
      };
    }
    if (autoEligible && (Number(budgetRemaining.builds) <= 0 || Number(budgetRemaining.tokens) <= 0)) {
      return {
        action: 'propose',
        effectivePAdopt,
        expectedValue,
        throttled: false,
        prior,
        reason: 'Qualified for auto-build, but daily speculative budget is exhausted; queued as proposal.',
      };
    }
  }

  return {
    action: 'propose',
    effectivePAdopt,
    expectedValue,
    throttled,
    prior,
    reason:
      mode === 'propose' && autoEligible
        ? `Ready for auto-build (P=${effectivePAdopt}), held in propose-only mode.`
        : `Queued for human input (lane=${decision.lane}, P=${effectivePAdopt}, tax=${decision.reviewTax.toFixed(2)}).`,
  };
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, round3(n)));
}

function round3(v) {
  return Math.round(Number(v) * 1000) / 1000;
}
