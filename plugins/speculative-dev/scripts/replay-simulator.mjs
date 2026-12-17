import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readConversationTokenUsage } from './harvester.mjs';
import { handleHookEvent } from './hook-handler.mjs';
import { buildViewPayload, getBudgetSnapshot, loadConfig, readState, saveUserConfig } from './ledger.mjs';
import { pollActiveBuildsAndDrain, runSpeculativeScan } from './runner.mjs';

function makeSimRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-replay-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'sim@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Replay Sim'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const add = (a, b) => a + b;\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

/**
 * Deterministic offline replay harness over harvester, hook-handler, ledger, and runner
 * with a virtualized clock, synthetic transcript deltas, and stubbed Decisions/LS endpoints.
 */
export function createSpeculativeReplaySimulator(options = {}) {
  const ownedDirs = [];
  const repoRoot = options.repoRoot || (ownedDirs.push(makeSimRepo()), ownedDirs[ownedDirs.length - 1]);
  const brainDir = options.brainDir || (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-replay-brain-')); ownedDirs.push(d); return d; })();
  const cfgDir = options.cfgDir || (() => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-replay-cfg-')); ownedDirs.push(d); return d; })();
  const statePath = options.statePath || path.join(cfgDir, 'state.json');
  const userConfigPath = options.userConfigPath || path.join(cfgDir, 'config.json');
  const defaultsPath = options.defaultsPath || path.join(cfgDir, 'defaults.json');
  if (!fs.existsSync(defaultsPath)) fs.writeFileSync(defaultsPath, '{}\n', 'utf8');
  if (options.userConfig) saveUserConfig(options.userConfig, userConfigPath);

  let clockMs = options.startAt
    ? (options.startAt instanceof Date ? options.startAt.getTime() : Date.parse(options.startAt))
    : new Date(2026, 11, 16, 12, 0, 0, 0).getTime();
  const env = { GEMINI_API_KEY: 'sim-replay-key', ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:19999', ANTIGRAVITY_CSRF_TOKEN: 'sim-csrf', ...(options.env || {}) };
  const conversationStates = new Map();
  const spawns = [];
  let decisionCalls = 0;
  let builderSeq = 0;

  const now = () => new Date(clockMs);
  const advanceMs = (ms) => { clockMs += Number(ms || 0); return now(); };
  const advanceMinutes = (min) => advanceMs(Number(min || 0) * 60_000);
  const defaultFetchImpl = async (url, init = {}) => {
    const u = String(url || '');
    if (u.includes('/decisions')) {
      decisionCalls += 1;
      const d = typeof options.decisionReply === 'function' ? options.decisionReply(decisionCalls, init) : (options.decisionReply || {});
      const lane = d.lane || 'auto_build';
      const pAdopt = d.pAdopt ?? 0.91;
      const reviewTax = d.reviewTax ?? 0.5;
      const inTok = d.inputTokens ?? 80;
      const outTok = d.outputTokens ?? 20;
      const payload = { model: 'gemini-decision-2', answers: { worth_speculating: { type: 'noul', noul: pAdopt, confidence: 0.9 }, execution_lane: { type: 'choice', choice: lane, confidence: 0.9, probabilities: { auto_build: lane === 'auto_build' ? 0.85 : 0.2, propose_only: lane === 'propose_only' ? 0.8 : 0.1, skip: 0.05 } }, review_tax: { type: 'score', score: reviewTax, confidence: 0.85 } }, usage: { total_input_tokens: inTok, total_output_tokens: outTok } };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
    }
    if (u.includes('CreateConversation')) {
      builderSeq += 1;
      const id = `sim-builder-${builderSeq}`;
      conversationStates.set(id, { runState: 'RUN_STATE_RUNNING', updateTime: now().toISOString() });
      return { ok: true, status: 200, text: async () => JSON.stringify({ conversationId: id }) };
    }
    if (u.includes('GetConversation')) {
      const body = init.body ? JSON.parse(init.body) : {};
      const convState = conversationStates.get(body.conversationId) || { runState: 'RUN_STATE_IDLE', updateTime: now().toISOString() };
      return { ok: true, status: 200, text: async () => JSON.stringify(convState) };
    }
    throw new Error(`Unexpected simulator fetch URL: ${u}`);
  };
  const fetchImpl = options.fetchImpl || defaultFetchImpl;

  function appendTranscriptDelta(conversationId, entries = [], opts = {}) {
    const txPath = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txPath), { recursive: true });
    const t = opts.mtime instanceof Date ? opts.mtime : now();
    const lines = entries.map((e) => JSON.stringify({ created_at: t.toISOString(), ...(opts.includeWorkspace !== false ? { workspace_root: opts.workspaceRoot || repoRoot } : {}), ...e }));
    fs.appendFileSync(txPath, `${lines.join('\n')}\n`, 'utf8');
    fs.utimesSync(txPath, t, t);
    return { conversationId, transcriptPath: txPath, usage: readConversationTokenUsage(conversationId, { brainDir }) };
  }

  async function fireHook(eventArg, payload = {}, opts = {}) {
    const thisCallSpawns = [];
    const spawnFn = (_bin, args = []) => {
      const entry = { kind: args.includes('validity-check') ? 'validity-check' : 'scan', args, at: now().toISOString() };
      spawns.push(entry);
      thisCallSpawns.push(entry);
      return { on() {}, unref() {} };
    };
    const body = typeof payload === 'string' ? payload : JSON.stringify({ workspacePaths: [repoRoot], ...payload });
    const res = await handleHookEvent(eventArg, body, { statePath, userConfigPath, defaultsPath, now: now(), env, notify: false, inflightDebounceMs: opts.inflightDebounceMs ?? 90_000, spawnFn, ...opts });
    return { ...res, spawns: thisCallSpawns };
  }

  const runScan = (opts = {}) => runSpeculativeScan({ statePath, userConfigPath, defaultsPath, workspaceRoot: repoRoot, brainDir, env, fetchImpl, agyExecImpl: options.agyExecImpl, ideator: Boolean(options.agyExecImpl), backlog: false, dispatchConversation: opts.dispatchConversation ?? true, now: now(), ...opts });
  const pollBuilds = (opts = {}) => pollActiveBuildsAndDrain({ statePath, userConfigPath, defaultsPath, brainDir, env, fetchImpl, now: now(), minAgeMs: 0, idleSettleMs: 0, uncommittedSettleMs: 0, ...opts });
  const setConversationRunState = (conversationId, runState) => conversationStates.set(conversationId, { runState, updateTime: now().toISOString() });
  const snapshot = () => {
    const t = now();
    const state = readState(statePath, t);
    const config = loadConfig({ userConfigPath, defaultsPath });
    return { now: t, state, config, budget: getBudgetSnapshot(state, config, { now: t }), view: buildViewPayload(state, config, env, { now: t }), spawns: [...spawns], decisionCalls };
  };
  const cleanup = () => {
    for (const d of ownedDirs) fs.rmSync(d, { recursive: true, force: true });
  };

  return { repoRoot, brainDir, cfgDir, statePath, userConfigPath, defaultsPath, env, now, advanceMs, advanceMinutes, setClock: (v) => { clockMs = v instanceof Date ? v.getTime() : Date.parse(v); }, appendTranscriptDelta, fireHook, runScan, pollBuilds, setConversationRunState, snapshot, cleanup };
}
