#!/usr/bin/env node
/**
 * Speculative Dev CLI (`speculative-cli.mjs`)
 * ===========================================
 *
 * Commands:
 *   status                                         Show inbox, mode, and daily budget
 *   scan [--workspace <dir>] [--quiet]             Harvest + score with gemini-decision-1
 *   mode [propose|auto-budget]                     Show or change operating mode
 *   budget [--builds N] [--decisions N]            Show or update daily safety caps
 *          [--tokens N] [--max-diff N]
 *   build <id> [--force] [--no-dispatch]           Create isolated worktree + build handoff
 *   verify <id> [--test-cmd "..."] [--max-diff N]  Run Silent Flush gate (diff cap + tests)
 *   adopt <id> [--reason "..."]                    Adopt proposal and update calibration
 *   discard <id> [--reason "..."]                  Discard proposal + remove isolated worktree
 *   stats                                          Show empirical calibration & token ROI
 *   serve [--port N]                               Start local sidecar HTTP/SSE server
 *
 * Global flags: --json, --state <path>, --config <path>
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_STATE_PATH,
  DEFAULT_USER_CONFIG_PATH,
  buildViewPayload,
  loadConfig,
  readJsonSafe,
  readState,
} from './ledger.mjs';
import {
  adoptProposal,
  discardProposal,
  flushWorktreeForProposal,
  launchSpeculativeBuild,
  runSpeculativeScan,
  setSpeculativeMode,
  updateSpeculativeBudget,
} from './runner.mjs';
import { createSpeculativeServer } from './speculative-server.mjs';

export function parseArgs(argv = []) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (['json', 'quiet', 'force', 'no-dispatch', 'no-auto-build', 'help'].includes(key)) {
      flags[key] = true;
      continue;
    }
    const eq = key.indexOf('=');
    if (eq !== -1) {
      flags[key.slice(0, eq)] = key.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { command: positional[0] || 'status', args: positional.slice(1), flags };
}

function notifyDaemonBestEffort(port) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/notify',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
        timeout: 150,
      },
      (res) => {
        res.resume();
        resolve();
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.on('error', () => resolve());
    req.end('{}');
  });
}

function formatPct(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'n/a';
  return `${Math.round(Number(value) * 100)}%`;
}

function printStatus(view) {
  const sourceLabel =
    view.decisionsAuthSource && view.decisionsAuthSource !== 'none'
      ? ` (${view.decisionsAuthSource})`
      : '';
  const serviceName = view.decisionsKeychainService || 'gemini-api';
  const lines = [
    `Speculative Dev (${view.mode})`,
    `Decisions API: ${view.decisionsConfigured ? `${view.decisionsModel}${sourceLabel}` : `not configured (store in Keychain service "${serviceName}" or set GEMINI_API_KEY)`}`,
    `Daily budget: builds ${view.budget.buildsUsed}/${view.budget.buildsCap}, decisions ${view.budget.decisionCallsUsed}/${view.budget.decisionCallsCap}, tokens ${view.budget.tokensUsed}/${view.budget.tokensCap}, max diff ${view.budget.maxDiffLines} lines`,
    `Inbox: ${view.counts.readyBranches} ready, ${view.counts.building} building, ${view.counts.proposed} proposed`,
  ];
  if (view.lastScanAt) {
    lines.push(`Last scan: ${view.lastScanAt} (${view.lastScanStatus})`);
  }
  if (view.lastScanError) {
    lines.push(`Notice: ${view.lastScanError}`);
  }
  if (view.activeProposals.length > 0) {
    lines.push('');
    lines.push('Active proposals:');
    for (const p of view.activeProposals) {
      const pAdopt = p.gate?.effectivePAdopt ?? p.decision?.pAdopt ?? null;
      const lane = p.decision?.lane || p.decisionStatus || 'unscored';
      const tax = p.decision ? ` tax=${p.decision.reviewTax.toFixed(2)}` : '';
      const branch = p.build?.branch ? ` [${p.build.branch}]` : '';
      lines.push(
        `  ${p.id}  [${p.status}]  P=${formatPct(pAdopt)} lane=${lane}${tax}${branch}  ${p.title}`,
      );
    }
  }
  return lines.join('\n');
}

function printStats(view) {
  const c = view.calibration || {};
  const s = view.stats || {};
  const b = view.budget || {};
  return [
    'Speculative Dev Calibration & ROI',
    `  Adopted: ${s.adopted || 0}  Steered: ${s.steered || 0}  Discarded: ${s.discarded || 0}  Flushed red: ${s.flushedRed || 0}  Dropped: ${s.dropped || 0}`,
    `  Empirical prior: ${formatPct(c.posteriorMean)} (hit rate: ${formatPct(c.observedHitRate)}, resolved: ${c.resolved || 0})`,
    `  Decisions calls total: ${s.decisionCallsTotal || 0}`,
    `  Today tokens: used=${b.tokensUsed || 0}, adopted=${b.tokensAdopted || 0}, wasted=${b.tokensWasted || 0}`,
  ].join('\n');
}

function usageText() {
  return [
    'Usage: speculative-cli.mjs <command> [options]',
    '',
    'Commands:',
    '  status                                         Show mode, budget, and active proposals',
    '  scan [--workspace <dir>] [--quiet]             Harvest candidates and score via gemini-decision-1',
    '  mode [propose|auto-budget]                     Show or switch operating mode',
    '  budget [--builds N] [--decisions N]            Show or update daily caps',
    '         [--tokens N] [--max-diff N]',
    '  build <id> [--force] [--no-dispatch]           Create isolated worktree and build handoff',
    '  verify <id> [--test-cmd "..."] [--max-diff N]  Run Silent Flush verification gate',
    '  adopt <id> [--reason "..."]                    Adopt proposal and log calibration win',
    '  discard <id> [--reason "..."]                  Discard proposal and clean up worktree',
    '  stats                                          Show empirical hit rate and token ROI',
    '  serve [--port N]                               Run local HTTP + SSE sidecar daemon',
    '',
    'Options: --json, --state <path>, --config <path>',
  ].join('\n');
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const { command, args, flags } = parseArgs(argv);
  const out = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const errOut = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const env = io.env || process.env;
  const statePath = flags.state || env.SPECULATIVE_DEV_STATE_PATH || DEFAULT_STATE_PATH;
  const userConfigPath = flags.config || env.SPECULATIVE_DEV_CONFIG_PATH || DEFAULT_USER_CONFIG_PATH;
  const authOpts =
    typeof io.readKeychainImpl === 'function'
      ? { readKeychainImpl: io.readKeychainImpl }
      : undefined;
  const runnerOpts = {
    statePath,
    userConfigPath,
    env,
    fetchImpl: io.fetchImpl,
    readKeychainImpl: io.readKeychainImpl,
  };

  if (flags.help || command === 'help' || command === '-h') {
    out(usageText());
    return 0;
  }

  const getView = () => {
    const config = loadConfig({ userConfigPath });
    const state = readState(statePath);
    const userRaw = readJsonSafe(userConfigPath);
    if (userRaw && (userRaw.mode === 'propose' || userRaw.mode === 'auto-budget')) {
      state.mode = userRaw.mode;
    }
    return { view: buildViewPayload(state, config, env, authOpts), config, state };
  };

  if (command === 'status') {
    const { view } = getView();
    if (!flags.quiet) out(flags.json ? JSON.stringify(view, null, 2) : printStatus(view));
    return 0;
  }

  if (command === 'stats') {
    const { view } = getView();
    const payload = {
      calibration: view.calibration,
      stats: view.stats,
      budget: view.budget,
    };
    if (!flags.quiet) out(flags.json ? JSON.stringify(payload, null, 2) : printStats(view));
    return 0;
  }

  if (command === 'mode') {
    const target = args[0];
    if (!target) {
      const { view } = getView();
      if (!flags.quiet) out(flags.json ? JSON.stringify({ mode: view.mode }) : view.mode);
      return 0;
    }
    try {
      const res = setSpeculativeMode(target, runnerOpts);
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, mode: res.mode, view: res.view }, null, 2)
            : `Mode set to ${res.mode}.`,
        );
      }
      return 0;
    } catch (err) {
      errOut(err?.message || String(err));
      return 1;
    }
  }

  if (command === 'budget') {
    const patch = {};
    if (flags.builds !== undefined) patch.dailySpeculativeBuilds = flags.builds;
    if (flags.decisions !== undefined) patch.dailyDecisionCalls = flags.decisions;
    if (flags.tokens !== undefined) patch.dailyTokenEstimateCap = flags.tokens;
    if (flags['max-diff'] !== undefined) patch.maxDiffLines = flags['max-diff'];
    if (flags.model !== undefined) patch.builderModel = flags.model;

    if (Object.keys(patch).length === 0) {
      const { view } = getView();
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify(view.budget, null, 2)
            : `Builds: ${view.budget.buildsUsed}/${view.budget.buildsCap} | Decisions: ${view.budget.decisionCallsUsed}/${view.budget.decisionCallsCap} | Tokens: ${view.budget.tokensUsed}/${view.budget.tokensCap} | Max diff: ${view.budget.maxDiffLines} lines`,
        );
      }
      return 0;
    }
    try {
      const res = updateSpeculativeBudget(patch, runnerOpts);
      if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
      if (!flags.quiet) {
        out(
          flags.json
            ? JSON.stringify({ ok: true, budget: res.budget }, null, 2)
            : `Updated budget: builds=${res.budget.buildsCap}, decisions=${res.budget.decisionCallsCap}, tokens=${res.budget.tokensCap}, maxDiffLines=${res.budget.maxDiffLines}`,
        );
      }
      return 0;
    } catch (err) {
      errOut(err?.message || String(err));
      return 1;
    }
  }

  if (command === 'scan') {
    const res = await runSpeculativeScan({
      ...runnerOpts,
      workspaceRoot: flags.workspace || '',
      autoBuild: flags['no-auto-build'] ? false : true,
      dispatchConversation: flags['no-dispatch'] ? false : undefined,
    });
    if (io.notify !== false) await notifyDaemonBestEffort(res.config.port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                harvestedCount: res.harvestedCount,
                scoredCount: res.scoredCount,
                autoBuiltCount: res.autoBuiltCount,
                view: res.view,
              },
              null,
              2,
            )
          : `Scan complete: harvested=${res.harvestedCount}, scored=${res.scoredCount}, autoBuilt=${res.autoBuiltCount}\n${printStatus(res.view)}`,
      );
    }
    return 0;
  }

  if (command === 'build') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs build <id>');
      return 1;
    }
    const res = await launchSpeculativeBuild(id, {
      ...runnerOpts,
      force: Boolean(flags.force),
      dispatchConversation: flags['no-dispatch'] ? false : undefined,
    });
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                proposalId: res.proposal.id,
                branch: res.branch,
                worktreePath: res.worktreePath,
                dispatchStatus: res.dispatchStatus,
                handoffCommand: res.handoffCommand,
              },
              null,
              2,
            )
          : `Worktree ready: ${res.worktreePath} (branch: ${res.branch}, dispatch: ${res.dispatchStatus})\nNext: ${res.handoffCommand}`,
      );
    }
    return 0;
  }

  if (command === 'verify') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs verify <id>');
      return 1;
    }
    const res = flushWorktreeForProposal(id, {
      ...runnerOpts,
      testCommand: flags['test-cmd'] !== undefined ? String(flags['test-cmd']) : undefined,
      maxDiffLines: flags['max-diff'] !== undefined ? Number(flags['max-diff']) : undefined,
    });
    if (res.code === 'NOT_FOUND' || res.code === 'NO_WORKTREE') {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              { ok: res.ok, outcome: res.outcome, verification: res.verification },
              null,
              2,
            )
          : `${res.outcome}: ${res.verification.reason}`,
      );
    }
    return res.ok ? 0 : 1;
  }

  if (command === 'adopt') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs adopt <id>');
      return 1;
    }
    const res = adoptProposal(id, {
      ...runnerOpts,
      reason: flags.reason || '',
      force: Boolean(flags.force),
    });
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              {
                ok: true,
                proposalId: res.proposal.id,
                branch: res.branch,
                worktreePath: res.worktreePath,
                nextCommand: res.nextCommand,
              },
              null,
              2,
            )
          : `Adopted ${res.proposal.id}: ${res.proposal.title}${res.nextCommand ? `\nNext: ${res.nextCommand}` : ''}`,
      );
    }
    return 0;
  }

  if (command === 'discard') {
    const id = args[0];
    if (!id) {
      errOut('Missing proposal id. Usage: speculative-cli.mjs discard <id>');
      return 1;
    }
    const res = discardProposal(id, { ...runnerOpts, reason: flags.reason || '' });
    if (!res.ok) {
      errOut(flags.json ? JSON.stringify(res, null, 2) : res.error);
      return 1;
    }
    if (io.notify !== false) await notifyDaemonBestEffort(loadConfig({ userConfigPath }).port);
    if (!flags.quiet) {
      out(
        flags.json
          ? JSON.stringify(
              { ok: true, proposalId: res.proposal.id, cleanedWorktree: res.cleanedWorktree },
              null,
              2,
            )
          : `Discarded ${res.proposal.id}${res.cleanedWorktree ? ' (removed isolated worktree)' : ''}.`,
      );
    }
    return 0;
  }

  if (command === 'serve') {
    const config = loadConfig({ userConfigPath });
    const port = Number(flags.port || env.SPECULATIVE_DEV_PORT || config.port || 4778);
    const host = env.SPECULATIVE_DEV_HOST || '127.0.0.1';
    const { server } = createSpeculativeServer({ ...runnerOpts, port });
    await new Promise((resolve, reject) => {
      server.on('error', reject);
      server.listen(port, host, () => {
        out(`[speculative-dev] Listening on http://${host}:${server.address().port}`);
        resolve();
      });
    });
    return 0;
  }

  errOut(`Unknown command "${command}".\n\n${usageText()}`);
  return 1;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const { command } = parseArgs(argv);
  const code = await runCli(argv);
  if (command !== 'serve') {
    process.exit(code);
  }
}
