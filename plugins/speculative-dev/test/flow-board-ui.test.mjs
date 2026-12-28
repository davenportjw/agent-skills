import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_INDEX_PATH = path.resolve(__dirname, '..', 'ui', 'index.html');
const html = fs.readFileSync(UI_INDEX_PATH, 'utf8');

function extractInlineScript(docHtml) {
  const scripts = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(docHtml)) !== null) {
    if (match[1].trim()) scripts.push(match[1]);
  }
  return scripts.join('\n');
}

function extractFunctionSource(source, fnName) {
  const marker = `function ${fnName}(`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `Expected function ${fnName} in ui/index.html`);
  let parenDepth = 0;
  let paramsEnd = -1;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let escaped = false;
  let braceStart = -1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '`') inTemplate = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (paramsEnd < 0) {
      if (ch === '(') parenDepth += 1;
      else if (ch === ')') {
        parenDepth -= 1;
        if (parenDepth === 0) paramsEnd = i;
      }
      continue;
    }
    if (ch === '{') {
      if (braceStart < 0) braceStart = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (braceStart >= 0 && depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`Could not find closing brace for ${fnName}`);
}

function createFakeDom() {
  class FakeClassList {
    constructor(node) {
      this._node = node;
      this._set = new Set();
    }
    _syncFromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
    add(...cls) { for (const c of cls) if (c) this._set.add(c); }
    remove(...cls) { for (const c of cls) this._set.delete(c); }
    toggle(c, force) {
      if (force === undefined) {
        if (this._set.has(c)) this._set.delete(c);
        else this._set.add(c);
      } else if (force) this._set.add(c);
      else this._set.delete(c);
    }
    contains(c) { return this._set.has(c); }
    toString() { return Array.from(this._set).join(' '); }
  }

  class FakeNode {
    constructor(tag, text = null) {
      this.tagName = tag ? String(tag).toUpperCase() : '#TEXT';
      this._text = text;
      this.children = [];
      this.childNodes = [];
      this.attrs = new Map();
      this.dataset = {};
      this.style = {
        _props: new Map(),
        setProperty(k, v) { this._props.set(k, v); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
      };
      this.listeners = new Map();
      this.classList = new FakeClassList(this);
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.scrollTop = 0;
      this.parentNode = null;
    }
    get className() { return this.classList.toString(); }
    set className(val) { this.classList._syncFromString(val); }
    get textContent() {
      if (this._text !== null) return this._text;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this._text = String(val ?? '');
      this.childNodes = [];
      this.children = [];
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) {
      if (k === 'id' && this.id) return this.id;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) { this.attrs.delete(k); }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        const node = typeof n === 'string' ? new FakeNode(null, n) : n;
        node.parentNode = this;
        this.childNodes.push(node);
        if (node.tagName !== '#TEXT') this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      this.childNodes = [];
      this.children = [];
      this._text = null;
      this.append(...nodes);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    querySelectorAll(selector) {
      const results = [];
      const matchNode = (node) => {
        if (node.tagName === '#TEXT') return false;
        if (selector.startsWith('.')) {
          return node.classList.contains(selector.slice(1));
        }
        const attrMatch = selector.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
        if (attrMatch) {
          const [, name, expected] = attrMatch;
          const actual = node.getAttribute(name);
          return expected === undefined ? actual !== null : actual === expected;
        }
        return node.tagName.toLowerCase() === selector.toLowerCase();
      };
      const walk = (n) => {
        for (const child of n.children) {
          if (matchNode(child)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  return {
    FakeNode,
    document: {
      createElement: (tag) => new FakeNode(tag),
      createElementNS: (_ns, tag) => new FakeNode(tag),
      createTextNode: (text) => new FakeNode(null, String(text)),
    },
  };
}

test('ui/index.html inline script parses cleanly and obeys safety & Modern Web Guidance invariants', () => {
  const script = extractInlineScript(html);
  assert.ok(script.length > 5000, 'Expected substantial inline script');
  assert.doesNotThrow(() => new Function(script), 'Inline <script> must parse with zero syntax errors');

  // Strict security and CSS hygiene invariants
  assert.doesNotMatch(html, /\.innerHTML\b/, 'Must never use .innerHTML');
  assert.equal(html.includes('--ui-surface'), false, 'Must never use undefined --ui-surface CSS var');
  assert.doesNotMatch(html, /https?:\/\/(?:cdn|unpkg|gstatic|googleapis)/i, 'Must stay offline with zero CDN links');
  assert.doesNotMatch(html, /role="dialog"/, 'Native <dialog> must not carry redundant role="dialog"');
  assert.doesNotMatch(html, /aria-modal=/, 'Native modal <dialog> must not set aria-modal');
  assert.doesNotMatch(html, /role="menu"/, 'Plain popover button groups must not use role="menu"');
  assert.doesNotMatch(html, /aria-haspopup=/, 'Plain popover triggers must not set aria-haspopup');
  assert.doesNotMatch(html, /body\s*\{[^}]*overflow\s*:\s*hidden/i, 'Must never set overflow: hidden on body');
});

test('Responsive Flow Board CSS container queries, popovers, and native modal drawer contracts exist', () => {
  // Container query + @media fallback
  assert.match(html, /\.flow-container\s*\{[^}]*container-type:\s*inline-size;[^}]*container-name:\s*flow;/);
  assert.match(html, /@container\s+flow\s+\(min-width:\s*1040px\)/);
  assert.match(html, /@container\s+flow\s+\(max-width:\s*719px\)/);
  assert.match(html, /@media\s+\(min-width:\s*1080px\)/);
  assert.match(html, /grid-template-columns:\s*repeat\(5,\s*minmax\((?:215|220|230|235)px,\s*1fr\)\)/);
  assert.match(html, /\.flow-column\[data-column="done"\]/);

  // Two-bar top chrome & interactive controls
  assert.match(html, /id="btn-autoship-trigger"[^>]*popovertarget="autoship-popover"/);
  assert.match(html, /id="autoship-popover"[^>]*popover="auto"/);
  assert.match(html, /id="btn-more-actions"[^>]*popovertarget="more-actions-popover"/);
  assert.match(html, /id="more-actions-popover"[^>]*popover="auto"/);
  assert.match(html, /@supports\s*\(position-area:\s*block-end\)\s*\{[\s\S]*?inset:\s*auto;[\s\S]*?margin:\s*0;[\s\S]*?position-area:\s*block-end\s+span-inline-start;[\s\S]*?position-try-fallbacks:\s*flip-block,\s*flip-inline,\s*flip-block\s+flip-inline;/);

  // Flow stage strip + layout toggle + daemon reconciliation chip
  assert.match(html, /id="flow-stage-bar"/);
  for (const stage of ['all', 'ready', 'building', 'queued', 'proposed', 'done']) {
    assert.match(html, new RegExp(`data-stage="${stage}"`), `Expected flow stage pill for ${stage}`);
  }
  assert.match(html, /id="flow-layout-toggle"/);
  for (const layout of ['auto', 'board', 'list']) {
    assert.match(html, new RegExp(`data-layout="${layout}"`), `Expected layout toggle button for ${layout}`);
  }
  assert.match(html, /id="daemon-reconcile-chip"/);

  // Native <dialog> Slide-Over Detail Drawer with light-dismiss & overscroll containment
  assert.match(html, /<dialog\s+id="proposal-drawer"\s+class="detail-drawer"\s+closedby="any"\s+aria-labelledby="drawer-title">/);
  assert.match(html, /dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain;/);
  assert.match(html, /dialog::backdrop\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*contain;/);
  assert.match(html, /if\s*\(!\('closedBy'\s+in\s+HTMLDialogElement\.prototype\)\)/);

  // Keyboard triage hooks
  assert.match(html, /ev\.key\s*>=\s*'1'\s*&&\s*ev\.key\s*<=\s*'6'/);
  assert.match(html, /ev\.key\s*===\s*'j'\s*\|\|\s*ev\.key\s*===\s*'k'/);
});

test('localStorage persistence migrates legacy sessionStorage keys cleanly without throwing', () => {
  const script = extractInlineScript(html);
  const readFn = extractFunctionSource(script, 'readUiPref');
  const writeFn = extractFunctionSource(script, 'writeUiPref');

  // Ensure all 7 UI state keys use localStorage via readUiPref/writeUiPref
  for (const key of [
    'speculative_active_tab',
    'speculative_flow_stage',
    'speculative_flow_layout',
    'speculative_size_filter',
    'speculative_repo_filter',
    'speculative_repo_group',
    'speculative_open_details',
  ]) {
    assert.ok(script.includes(`'${key}'`), `Expected persistent key ${key}`);
  }

  const localStore = new Map();
  const sessionStore = new Map([['speculative_size_filter', 'XS']]);
  const makeStorage = (map) => ({
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  });

  let fleetLogFetchCount = 0;
  let lastFleetLogFetchOpts = null;
  const sandbox = {
    window: {
      localStorage: makeStorage(localStore),
      sessionStorage: makeStorage(sessionStore),
    },
  };
  vm.runInNewContext(`${readFn}\n${writeFn}`, sandbox);

  // Migrates from sessionStorage into localStorage
  assert.equal(sandbox.readUiPref('speculative_size_filter', 'ALL'), 'XS');
  assert.equal(localStore.get('speculative_size_filter'), 'XS');

  // Subsequent writes go to localStorage and removals clear cleanly
  sandbox.writeUiPref('speculative_flow_stage', 'building');
  assert.equal(localStore.get('speculative_flow_stage'), 'building');
  assert.equal(sandbox.readUiPref('speculative_flow_stage', 'all'), 'building');

  sandbox.writeUiPref('speculative_repo_filter', '');
  assert.equal(localStore.has('speculative_repo_filter'), false);
});

test('Live Building helpers format elapsed time, review time, chat URL, restart recovery, and risk-cap parity', () => {
  const script = extractInlineScript(html);
  const fns = [
    'formatReviewTimeShort',
    'formatElapsedDuration',
    'getRepoColorHue',
    'isBuildInterruptedOnRestart',
    'isRemoteBuilderConversation',
    'resolveBuilderChatUrl',
    'resolveDiscussionChatUrl',
    'persistGuidanceDrafts',
    'hydrateGuidanceDraft',
    'getProposalGuidanceDraft',
    'ensureProposalGuidanceDraft',
    'buildProposalGuidanceSection',
    'isRiskCapNeedsAttention',
    'isDiffCapNeedsAttention',
    'isUncoveredTestsNeedsAttention',
    'isAstRiskBlockedNeedsAttention',
    'isTestFailedNeedsAttention',
    'isSensitiveNeedsAttention',
    'isGitIndexLockedNeedsAttention',
  ].map((name) => extractFunctionSource(script, name));

  let fleetLogFetchCount = 0;
  let lastFleetLogFetchOpts = null;
  const sandbox = {
    SAFE_UI_CONVERSATION_ID_RE: /^[a-zA-Z0-9][a-zA-Z0-9_-]{11,80}$/,
  };
  vm.runInNewContext(fns.join('\n'), sandbox);

  assert.equal(sandbox.formatReviewTimeShort(0.2), '<1m review');
  assert.equal(sandbox.formatReviewTimeShort(1.1), '~3m review');
  assert.equal(sandbox.formatReviewTimeShort(2.0), '~10m review');
  assert.equal(sandbox.formatReviewTimeShort(2.8), '15m+ review');

  const baseNow = Date.parse('2026-12-22T22:30:00Z');
  assert.equal(sandbox.formatElapsedDuration('2026-12-22T22:29:42Z', baseNow), '18s');
  assert.equal(sandbox.formatElapsedDuration('2026-12-22T22:27:46Z', baseNow), '2m 14s');
  assert.equal(sandbox.formatElapsedDuration('2026-12-22T21:25:00Z', baseNow), '1h 05m');
  assert.equal(sandbox.formatElapsedDuration('2026-12-22T23:00:00Z', baseNow), '0s');

  assert.equal(
    sandbox.isBuildInterruptedOnRestart({ status: 'building', build: { recoveryState: 'interrupted_on_restart' } }),
    true,
  );
  assert.equal(
    sandbox.isBuildInterruptedOnRestart({ status: 'building', build: { holdKind: 'restart_interrupted' } }),
    true,
  );
  assert.equal(
    sandbox.isBuildInterruptedOnRestart({ status: 'building', build: { recoveryState: '' } }),
    false,
  );
  assert.equal(
    sandbox.isBuildInterruptedOnRestart({ status: 'proposed', build: { recoveryState: 'interrupted_on_restart' } }),
    false,
  );

  assert.equal(
    sandbox.resolveBuilderChatUrl({ build: { conversationId: 'conv-1234567890ab' } }),
    'conversation://conv-1234567890ab',
  );
  assert.equal(
    sandbox.resolveBuilderChatUrl({
      build: { executor: 'fleet', fleetWorker: 'mini-pc', conversationId: 'conv-remote-1234567890' },
    }),
    '',
    'Remote fleet conversationId must not produce a dead local conversation:// link',
  );
  assert.equal(
    sandbox.resolveBuilderChatUrl({
      build: {
        executor: 'fleet',
        fleetWorker: 'mini-pc',
        conversationId: 'conv-local-1234567890',
        conversationLocal: true,
      },
    }),
    'conversation://conv-local-1234567890',
    'Locally resumed/taken-over fleet build must produce a local conversation:// link',
  );
  assert.equal(
    sandbox.resolveBuilderChatUrl({ build: { conversationId: 'javascript:alert(1)' } }),
    '',
  );

  assert.equal(
    sandbox.isRiskCapNeedsAttention({
      status: 'building',
      build: { autoVerifyStatus: 'needs_attention', holdKind: 'ast_risk_cap' },
    }),
    true,
  );
  assert.equal(
    sandbox.isRiskCapNeedsAttention({
      status: 'building',
      build: { autoVerifyStatus: 'needs_attention', holdKind: 'sensitive' },
    }),
    false,
  );
});

test('Flow Board card, live building strip, compact queued row, and Detail Drawer render clean DOM structures', () => {
  const script = extractInlineScript(html);
  const { document, FakeNode } = createFakeDom();

  const fns = [
    'el',
    'safeDomId',
    'formatPct',
    'formatTokensCompact',
    'formatReviewTaxBucket',
    'formatReviewTimeShort',
    'formatElapsedDuration',
    'getRepoColorHue',
    'isBuildInterruptedOnRestart',
    'isRemoteBuilderConversation',
    'resolveBuilderChatUrl',
    'resolveDiscussionChatUrl',
    'persistGuidanceDrafts',
    'hydrateGuidanceDraft',
    'getProposalGuidanceDraft',
    'ensureProposalGuidanceDraft',
    'buildProposalGuidanceSection',
    'isRiskCapNeedsAttention',
    'isDiffCapNeedsAttention',
    'isUncoveredTestsNeedsAttention',
    'isAstRiskBlockedNeedsAttention',
    'isTestFailedNeedsAttention',
    'isSensitiveNeedsAttention',
    'isGitIndexLockedNeedsAttention',
    'isProposalReviewing',
    'isCrossReviewNeedsAttention',
    'isCrossReviewReworkNeedsAttention',
    'needsCrossReviewBeforeMerge',
    'formatShortVerifierName',
    'resolveIdeaSize',
    'resolveProposalRepo',
    'formatOriginLabel',
    'statusMeta',
    'describeDoneProposalMeta',
    'collectDoneItems',
    'renderCompletedCard',
    'buildLiveBuildStrip',
    'buildProposalActions',
    'buildProposalStatusNotices',
    'ensureProposalFleetLogsState',
    'formatFleetStepTime',
    'buildDrawerFleetSection',
    'renderQueuedRow',
    'renderProposalCard',
    'renderProposalDrawer',
  ].map((name) => extractFunctionSource(script, name));

  const actionCalls = [];
  let openedDrawerId = '';

  const drawerHeaderMeta = new FakeNode('div');
  const drawerTitle = new FakeNode('h2');
  const drawerBody = new FakeNode('div');
  const drawerFooter = new FakeNode('div');
  const proposalDrawer = new FakeNode('dialog');

  let fleetLogFetchCount = 0;
  let lastFleetLogFetchOpts = null;
  const sandbox = {
    document,
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Object,
    Set,
    Map,
    SAFE_UI_CONVERSATION_ID_RE: /^[a-zA-Z0-9][a-zA-Z0-9_-]{11,80}$/,
    IDEA_SIZE_META: {
      XS: { id: 'XS', label: 'Tiny win', scope: '<50 lines · 1 file', cls: 'pill size-pill size-xs' },
      S: { id: 'S', label: 'Quick win', scope: '~50–150 lines · 1–2 files', cls: 'pill size-pill size-s' },
      M: { id: 'M', label: 'Focused slice', scope: '~150–400 lines · multi-file', cls: 'pill size-pill size-m' },
      L: { id: 'L', label: 'Feature / subsystem', scope: '~400–1k+ lines · new capability', cls: 'pill size-pill size-l' },
      XL: { id: 'XL', label: 'Big bet / epic', scope: 'Multi-branch', cls: 'pill size-pill size-xl' },
    },
    currentView: { budget: { maxConcurrentBuilds: 2, runningBuilds: 1, tokensRemaining: 100000 } },
    proposalInlineNotices: new Map(),
    PROPOSAL_GUIDANCE_MAX_LEN: 2000,
    GUIDANCE_DRAFTS_STORAGE_KEY: 'speculative_dev_guidance_drafts_v1',
    proposalGuidanceState: new Map(),
    proposalReviseTargetState: new Map(),
    proposalFleetLogsState: new Map(),
    syncFleetLogsPollTimer: () => {},
    fetchProposalFleetLogs: (_id, opts) => {
      fleetLogFetchCount += 1;
      lastFleetLogFetchOpts = opts || null;
      return Promise.resolve(null);
    },
    proposalDrawer,
    drawerHeaderMeta,
    drawerTitle,
    drawerBody,
    drawerFooter,
    hasInFlightProposalAction: () => false,
    isProposalVerifying: () => false,
    createInlineSpinner: () => new FakeNode('progress'),
    buildExpandableTitle: (tag, text) => {
      const h = new FakeNode(tag);
      h.className = 'card-title';
      h.textContent = text;
      return h;
    },
    buildRatingControls: () => {
      const g = new FakeNode('div');
      g.className = 'rating-group';
      return g;
    },
    buildRatingFeedbackSection: () => null,
    buildCardProvenanceRow: () => null,
    buildDecisionBreakdown: (p) => {
      const d = new FakeNode('div');
      d.textContent = `Tech breakdown for ${p.id}`;
      return d;
    },
    openProposalDrawer: (id) => { openedDrawerId = id; },
    closeProposalDrawer: () => {},
    openDiscardDialog: () => {},
    formatRelativeTime: () => '5m ago',
    runProposalAction: (id, action, _btn, payload) => { actionCalls.push({ id, action, payload }); },
  };

  vm.runInNewContext(fns.join('\n'), sandbox);

  // 1. Compact Queued Row
  const queuedNode = sandbox.renderProposalCard({
    id: 'spec_q2',
    status: 'queued',
    queuePosition: 2,
    title: 'Add retry jitter to fleet sync',
    repoName: 'agent-skills',
    ideaSize: 'S',
    decision: { pAdopt: 0.72, reviewTax: 0.8, lane: 'propose_only' },
  });
  assert.equal(queuedNode.classList.contains('queued-row'), true);
  assert.match(queuedNode.textContent, /#2/);
  assert.match(queuedNode.textContent, /Add retry jitter to fleet sync/);
  assert.match(queuedNode.textContent, /↑/);
  assert.match(queuedNode.textContent, /✕/);
  assert.equal(queuedNode.textContent.includes('propose_only'), false, 'No raw lane jargon on compact row');

  // 2. Scannable Proposed Card (no raw propose_only / tax X/3 / challenge note clutter on card face)
  const proposedCard = sandbox.renderProposalCard({
    id: 'spec_p1',
    status: 'proposed',
    title: 'Tighten schema validation for CLI flags',
    repoName: 'agent-skills',
    ideaSize: 'XS',
    impactSummary: 'Prevents silent flag typos from falling back to defaults.',
    challengeNote: 'Verify legacy flag aliases remain supported.',
    decision: { pAdopt: 0.81, reviewTax: 0.4, lane: 'propose_only' },
  });
  assert.equal(proposedCard.classList.contains('flow-card'), true);
  assert.match(proposedCard.textContent, /81% likely/);
  assert.match(proposedCard.textContent, /<1m review/);
  assert.equal(proposedCard.textContent.includes('propose_only'), false);
  assert.equal(proposedCard.textContent.includes('tax 0.4/3'), false);
  assert.equal(proposedCard.textContent.includes('Verify legacy flag aliases'), false, 'Challenge belongs in drawer');

  // 3. Running Building Card with Live Build Strip, elapsed timer, tokens, and Open chat CTA
  const runningCard = sandbox.renderProposalCard({
    id: 'spec_b1',
    status: 'building',
    title: 'Implement worktree restart recovery',
    repoName: 'agent-skills',
    ideaSize: 'M',
    build: {
      conversationId: 'conv-live-1234567890',
      launchedAt: new Date(Date.now() - 134_000).toISOString(),
      sessionTokensUsed: 273400,
      executor: 'local',
      branch: 'spec/restart-recovery',
      worktreePath: '/tmp/wt/spec-restart-recovery',
    },
  });
  assert.equal(runningCard.classList.contains('card-building'), true);
  const liveStrip = runningCard.querySelector('.build-live-strip');
  assert.ok(liveStrip, 'Building card must render .build-live-strip');
  assert.match(liveStrip.textContent, /Running · Local/);
  assert.match(liveStrip.textContent, /273k tokens/);
  assert.ok(liveStrip.querySelector('[data-elapsed-since]'), 'Must include live elapsed timer attribute');
  const openChatLink = runningCard.querySelector('a');
  assert.ok(openChatLink, 'Running building card with conversationId must show Open chat link');
  assert.equal(openChatLink.href, 'conversation://conv-live-1234567890');
  assert.equal(openChatLink.textContent, 'Open chat');

  // 4. Restart-Interrupted Building Card with amber status & Resume primary CTA
  const interruptedCard = sandbox.renderProposalCard({
    id: 'spec_b2',
    status: 'building',
    title: 'Resume preserved build after restart',
    repoName: 'agent-skills',
    ideaSize: 'S',
    build: {
      conversationId: 'conv-prev-1234567890',
      recoveryState: 'interrupted_on_restart',
      holdKind: 'restart_interrupted',
      branch: 'spec/resume-test',
      worktreePath: '/tmp/wt/spec-resume-test',
    },
  });
  assert.equal(interruptedCard.classList.contains('card-interrupted'), true);
  assert.match(interruptedCard.textContent, /Paused on restart · worktree preserved/);
  const resumeBtn = interruptedCard.querySelector('[data-action="resume-build"]');
  assert.ok(resumeBtn, 'Interrupted card must render Resume button');
  assert.equal(resumeBtn.textContent, 'Resume');
  resumeBtn.listeners.get('click')[0]();
  assert.deepEqual(actionCalls.at(-1), { id: 'spec_b2', action: 'resume', payload: undefined });

  // 5. Ready to Merge Hero Card (with approved cross-model review)
  const readyCard = sandbox.renderProposalCard({
    id: 'spec_r1',
    status: 'ready_branch',
    title: 'Add fast diff-cap unit tests',
    repoName: 'agent-skills',
    ideaSize: 'XS',
    build: {
      diffLines: 42,
      branch: 'spec/diff-cap-tests',
      baseBranch: 'main',
      mergeReadiness: { clean: true, baseBranch: 'main', commitsAhead: 1, headCommit: 'abc1234def' },
      crossReview: {
        ok: true,
        status: 'approved',
        verdict: 'APPROVED',
        authorFamily: 'gemini',
        verifierFamily: 'claude',
        verifierModel: 'claude-opus-5-5-medium',
        round: 1,
        productUsed: true,
      },
    },
  });
  assert.equal(readyCard.classList.contains('card-ready'), true);
  assert.match(readyCard.textContent, /Clean to merge into main · 1 commit · Opus approved/);
  assert.match(readyCard.textContent, /\+42 lines/);
  assert.match(readyCard.textContent, /Merge/);

  // 5b. Building card held for cross-review rework shows Run review + Fix findings CTAs
  const reworkCard = sandbox.renderProposalCard({
    id: 'spec_cr_hold',
    status: 'building',
    title: 'Fix auth token rotation race',
    repoName: 'agent-skills',
    ideaSize: 'S',
    build: {
      autoVerifyStatus: 'needs_attention',
      holdKind: 'cross_review_rework',
      verifyReason: 'Cross-model review (claude-opus-5-5-medium, r1) requested rework.',
      crossReview: {
        ok: false,
        status: 'rework_requested',
        verdict: 'REWORK_REQUESTED',
        reviewId: '20261223T020000Z-r1-abc1234-99999999',
        authorFamily: 'gemini',
        verifierFamily: 'claude',
        verifierModel: 'claude-opus-5-5-medium',
        blockingFindings: '- Guard concurrent refresh mutex.',
      },
    },
  });
  const btnRunReview = reworkCard.querySelector('[data-action="run-cross-review"]');
  const btnFixFindings = reworkCard.querySelector('[data-action="fix-cross-review"]');
  assert.ok(btnRunReview, 'Cross-review rework card must render Run review button');
  assert.ok(btnFixFindings, 'Cross-review rework card must render Fix findings button');
  btnRunReview.listeners.get('click')[0]();
  assert.deepEqual(actionCalls.at(-1), { id: 'spec_cr_hold', action: 'review', payload: undefined });
  btnFixFindings.listeners.get('click')[0]();
  assert.equal(actionCalls.at(-1).action, 'revise');
  assert.match(actionCalls.at(-1).payload.instructions, /Guard concurrent refresh mutex/);
  assert.match(reworkCard.textContent, /Needs cross-model review · worktree preserved/);
  assert.match(reworkCard.textContent, /Opus requested changes/);
  assert.equal(
    sandbox.statusMeta({
      id: 'spec_cr_hold',
      status: 'building',
      build: { autoVerifyStatus: 'needs_attention', holdKind: 'cross_review_rework' },
    }).label,
    'Cross-review needed',
  );

  // 5c. Legacy unreviewed ready_branch shows Review required pill, explicit notice, Run review CTA, and disabled Merge
  const unreviewedReadyCard = sandbox.renderProposalCard({
    id: 'spec_r_unrev',
    status: 'ready_branch',
    title: 'Legacy unreviewed ready branch',
    repoName: 'agent-skills',
    ideaSize: 'XS',
    build: {
      diffLines: 8,
      branch: 'spec/legacy-unreviewed',
      baseBranch: 'main',
    },
  });
  assert.match(unreviewedReadyCard.textContent, /Cross-model review required before merging/);
  assert.ok(
    unreviewedReadyCard.querySelector('[data-action="run-cross-review"]'),
    'Unreviewed ready_branch card must show primary Run review button',
  );
  assert.equal(
    sandbox.statusMeta({ id: 'spec_r_unrev', status: 'ready_branch', build: {} }).label,
    'Review required',
  );

  // 6. Detail Drawer renders full untruncated Impact Summary, Challenge note, copy buttons, & tech breakdown
  sandbox.renderProposalDrawer({
    id: 'spec_p1',
    status: 'building',
    title: 'Tighten schema validation for CLI flags',
    repoName: 'agent-skills',
    ideaSize: 'M',
    impactSummary: 'Full untruncated impact explanation for the drawer.',
    challengeNote: 'Verify legacy flag aliases remain supported.',
    build: {
      conversationId: 'conv-live-1234567890',
      branch: 'spec/cli-flags',
      worktreePath: '/tmp/wt/cli-flags',
    },
  });
  assert.equal(drawerTitle.textContent, 'Tighten schema validation for CLI flags');
  assert.match(drawerBody.textContent, /Full untruncated impact explanation for the drawer/);
  assert.match(drawerBody.textContent, /Verify legacy flag aliases remain supported/);
  assert.match(drawerBody.textContent, /spec\/cli-flags/);
  assert.match(drawerBody.textContent, /\/tmp\/wt\/cli-flags/);
  assert.match(drawerBody.textContent, /Request changes/);
  assert.match(drawerBody.textContent, /Technical notes & scoring/);
  assert.equal(openedDrawerId, '');

  // 6b. Detail Drawer for a Fleet-built proposal renders Remote builder chip, Fleet worker/job row,
  // collapsible Fleet activity log, and Run on Auto / Fleet / Local target selector in Request changes
  const fleetView = {
    executor: { mode: 'hybrid' },
    budget: { maxConcurrentBuilds: 2, runningBuilds: 1, tokensRemaining: 100000 },
  };
  sandbox.proposalGuidanceState.set('spec_fleet_ui', {
    text: 'Trim diff under 1200 lines',
    open: true,
    dirty: true,
    fallbackPrompt: '',
  });
  sandbox.renderProposalDrawer(
    {
      id: 'spec_fleet_ui',
      status: 'building',
      title: 'Live Repo-Snapshot Provenance Cards',
      repoName: 'davenporter-site',
      ideaSize: 'L',
      impactSummary: 'Render live repo provenance cards on essays.',
      build: {
        executor: 'fleet',
        fleetJobId: 'job-20261223-abc123',
        fleetWorker: 'jason-mini-pc-debian',
        fleetTurnCount: 2,
        fleetRemoteRetained: true,
        conversationId: 'f8e008c1-8fa1-4892-9faa-b6b8a3215076',
        conversationLocal: false,
        branch: 'spec/provenance-cards',
        worktreePath: '/tmp/wt/provenance-cards',
        fleetRecentSteps: [
          {
            timestamp: '2026-12-23T15:00:00Z',
            event: 'step_update',
            stepType: 'tool',
            state: 'DONE',
            toolName: 'run_command',
            summary: 'uv run pytest passed',
          },
        ],
      },
    },
    fleetView,
  );
  assert.match(drawerBody.textContent, /Remote · jason-mini-pc-debian/);
  assert.match(drawerBody.textContent, /Fleet · jason-mini-pc-debian/);
  assert.match(drawerBody.textContent, /job-20261223-abc123/);
  assert.match(drawerBody.textContent, /Fleet activity/);
  assert.match(drawerBody.textContent, /uv run pytest passed/);
  assert.match(drawerBody.textContent, /Continues warm job job-20261223-abc123 on jason-mini-pc-debian/);
  const fleetChip = drawerBody.querySelector('[data-revise-target="fleet"]');
  const localChip = drawerBody.querySelector('[data-revise-target="local"]');
  assert.ok(fleetChip && localChip, 'Request changes must render Fleet and Local target chips');
  localChip.listeners.get('click')[0]();
  assert.equal(localChip.getAttribute('aria-pressed'), 'true');
  assert.equal(fleetChip.getAttribute('aria-pressed'), 'false');
  const reviseBtn = drawerBody.querySelector('[data-action="revise-proposal"]');
  assert.ok(reviseBtn);
  reviseBtn.listeners.get('click')[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(actionCalls.at(-1))), {
    id: 'spec_fleet_ui',
    action: 'revise',
    payload: { instructions: 'Trim diff under 1200 lines', executorTarget: 'local' },
  });

  // 6c. Regression: programmatic open on re-render MUST NOT trigger toggle fetch storm, and error state renders cleanly
  sandbox.proposalFleetLogsState.set('spec_fleet_ui', {
    open: true,
    loading: false,
    data: null,
    error: 'Could not reach remote fleet worker.',
    fetchedAt: Date.now(),
    lastErrorAt: Date.now(),
    jobId: 'job-20261223-abc123',
  });
  fleetLogFetchCount = 0;
  sandbox.renderProposalDrawer(
    {
      id: 'spec_fleet_ui',
      status: 'building',
      title: 'Live Repo-Snapshot Provenance Cards',
      repoName: 'davenporter-site',
      ideaSize: 'L',
      build: {
        executor: 'fleet',
        fleetJobId: 'job-20261223-abc123',
        fleetWorker: 'jason-mini-pc-debian',
        fleetRemoteRetained: true,
      },
    },
    fleetView,
  );
  const fleetDetails = drawerBody.querySelector('[data-fleet-logs-for="spec_fleet_ui"]');
  assert.ok(fleetDetails, 'Must render Fleet activity <details>');
  assert.match(fleetDetails.textContent, /Could not reach remote fleet worker/);
  // Simulate browser firing toggle event on programmatically-opened <details open>
  fleetDetails.open = true;
  fleetDetails.listeners.get('toggle')[0]();
  assert.equal(fleetLogFetchCount, 0, 'Programmatic re-render toggle must NOT trigger refetch storm');
  // Explicit Refresh click bypasses cache with fresh:true
  const refreshBtn = fleetDetails.querySelector('[data-action="refresh-fleet-logs"]');
  assert.ok(refreshBtn, 'Must render Refresh button');
  refreshBtn.listeners.get('click')[0]();
  assert.equal(fleetLogFetchCount, 1);
  assert.equal(lastFleetLogFetchOpts?.fresh, true);

  // 7. Detail Drawer for proposed card renders Modify before building, Discuss, and dynamic Build with changes
  sandbox.proposalGuidanceState.set('spec_mod_1', {
    text: 'Golf mode only, skip wind slider',
    open: true,
    dirty: true,
    fallbackPrompt: '',
  });
  sandbox.renderProposalDrawer({
    id: 'spec_mod_1',
    status: 'proposed',
    title: 'Counterfactual Physics Sandbox',
    repoName: 'agent-skills',
    ideaSize: 'L',
    impactSummary: 'Scrub what-if release tweaks on the impact screen.',
    discussion: { conversationId: 'conv-disc-1234567890' },
  });
  assert.match(drawerBody.textContent, /Modify before building/);
  assert.match(drawerBody.textContent, /Open discussion/);
  const guidanceInput = drawerBody.querySelector('textarea');
  assert.ok(guidanceInput, 'Drawer must render modification textarea');
  assert.equal(guidanceInput.value, 'Golf mode only, skip wind slider');
  const buildBtn = drawerFooter.querySelector('[data-action="build-proposal"]');
  assert.ok(buildBtn, 'Drawer footer must render Build button');
  assert.equal(buildBtn.textContent, 'Build with changes');
  buildBtn.listeners.get('click')[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(actionCalls.at(-1))), {
    id: 'spec_mod_1',
    action: 'build',
    payload: { instructions: 'Golf mode only, skip wind slider' },
  });
  const openDiscLink = drawerFooter.querySelector('[data-action="open-discussion"]');
  assert.ok(openDiscLink, 'Drawer footer must render Open discussion link when discussed');
  assert.equal(openDiscLink.href, 'conversation://conv-disc-1234567890');

  // 8. Done tracking: collectDoneItems filters by repo & size consistently, and renderCompletedCard + drawer handle merged, auto-merged, and failed checks
  const mockViewForDone = {
    completedProposals: [
      {
        id: 'spec_done_merged',
        status: 'adopted',
        title: 'Inline Interactive Trace Blocks',
        repoName: 'davenporter-site',
        ideaSize: 'M',
        resolvedAt: '2026-12-23T01:56:15.884Z',
        build: {
          merged: true,
          mergedIntoBranch: 'main',
          mergeCommit: '3a593df1234567890',
          diffLines: 118,
          branch: 'spec/inline-trace',
        },
      },
      {
        id: 'spec_done_auto',
        status: 'adopted',
        title: 'Add client HUD clock tests',
        repoName: 'freightfloor',
        ideaSize: 'XS',
        resolvedAt: '2026-12-22T20:35:57.895Z',
        build: {
          autoMerged: true,
          autoMergedInto: 'main',
          autoMergedCommit: 'abcdef1234567890',
          diffLines: 34,
        },
      },
    ],
    failedProposals: [
      {
        id: 'spec_done_fail',
        status: 'flushed_red',
        title: 'Adaptive Drill Director',
        repoName: 'turflight',
        ideaSize: 'XL',
        resolvedAt: '2026-12-23T02:12:20.549Z',
        resolutionReason: 'Verification failed closed on Godot test file.',
        build: {
          diffLines: 250,
          verifyReason: 'Verification failed closed on Godot test file.',
        },
      },
    ],
    resolvedProposals: [],
  };
  const allDone = sandbox.collectDoneItems(mockViewForDone, { repoFilter: '', sizeFilter: 'ALL' });
  assert.equal(allDone.totalCount, 3);
  assert.equal(allDone.completed.length, 2);
  assert.equal(allDone.failed.length, 1);

  const repoDone = sandbox.collectDoneItems(mockViewForDone, { repoFilter: 'davenporter-site', sizeFilter: 'ALL' });
  assert.equal(repoDone.totalCount, 1);
  assert.equal(repoDone.items[0].id, 'spec_done_merged');

  const sizeDone = sandbox.collectDoneItems(mockViewForDone, { repoFilter: '', sizeFilter: 'XL' });
  assert.equal(sizeDone.totalCount, 1);
  assert.equal(sizeDone.items[0].id, 'spec_done_fail');

  const mergedCard = sandbox.renderCompletedCard(mockViewForDone.completedProposals[0]);
  assert.equal(mergedCard.classList.contains('card-done-merged'), true);
  assert.match(mergedCard.textContent, /davenporter-site/);
  assert.match(mergedCard.textContent, /Merged/);
  assert.match(mergedCard.textContent, /Merged into main · 3a593df/);
  assert.match(mergedCard.textContent, /\+118 lines/);
  mergedCard.listeners.get('click')[0]({ target: { closest: () => null } });
  assert.equal(openedDrawerId, 'spec_done_merged');

  const autoCard = sandbox.renderCompletedCard(mockViewForDone.completedProposals[1]);
  assert.match(autoCard.textContent, /Auto-merged/);
  assert.match(autoCard.textContent, /Auto-merged into main · abcdef1/);

  const failCard = sandbox.renderCompletedCard(mockViewForDone.failedProposals[0]);
  assert.equal(failCard.classList.contains('card-done-failed'), true);
  assert.match(failCard.textContent, /Failed checks/);
  assert.match(failCard.textContent, /Verification failed closed on Godot test file/);
  failCard.listeners.get('click')[0]({ target: { closest: () => null } });
  assert.equal(openedDrawerId, 'spec_done_fail');

  // Terminal statusMeta and drawer telemetry render accurately (not "Unscored" or "Proposed")
  assert.equal(sandbox.statusMeta(mockViewForDone.completedProposals[0]).label, 'Merged');
  assert.equal(sandbox.statusMeta(mockViewForDone.completedProposals[1]).label, 'Auto-merged');
  assert.equal(sandbox.statusMeta(mockViewForDone.failedProposals[0]).label, 'Failed checks');

  sandbox.renderProposalDrawer(mockViewForDone.completedProposals[0]);
  assert.match(drawerHeaderMeta.textContent, /Merged/);
  assert.match(drawerBody.textContent, /Merged into main · 3a593df/);
  assert.match(drawerBody.textContent, /3a593df1234567890/);

  sandbox.renderProposalDrawer(mockViewForDone.failedProposals[0]);
  assert.match(drawerHeaderMeta.textContent, /Failed checks/);
  assert.match(drawerBody.textContent, /Verification failed closed on Godot test file/);

  // 9. buildDecisionBreakdown must never render "NaN / 3" or "Worktree: undefined" on partial/history-recovered Done items
  const bdStart = script.indexOf('function buildDecisionBreakdown(');
  const bdEnd = script.indexOf('\n    }\n', bdStart);
  assert.ok(bdStart >= 0 && bdEnd > bdStart, 'Expected buildDecisionBreakdown in ui/index.html');
  const breakdownFn = script.slice(bdStart, bdEnd + 6);
  const breakdownSandbox = {
    document,
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Object,
    IDEA_SIZE_META: sandbox.IDEA_SIZE_META,
    el: sandbox.el,
    formatPct: sandbox.formatPct,
    formatReviewTaxBucket: sandbox.formatReviewTaxBucket,
    resolveIdeaSize: sandbox.resolveIdeaSize,
    resolveUiProvenance: () => ({ kind: 'code', codeSource: 'Repository code', sessions: [] }),
    buildTimeEl: () => null,
    buildSessionTokenEl: () => new FakeNode('span'),
  };
  vm.runInNewContext(breakdownFn, breakdownSandbox);
  const partialBreakdown = breakdownSandbox.buildDecisionBreakdown({
    id: 'spec_hist_partial',
    status: 'adopted',
    historyRecovered: true,
    decision: { pAdopt: 0.6 },
    build: { branch: 'spec/merged-no-wt', baseBranch: 'main' },
  });
  assert.equal(partialBreakdown.textContent.includes('NaN'), false, 'Missing reviewTax must render n/a, never NaN');
  assert.equal(partialBreakdown.textContent.includes('Worktree: undefined'), false, 'Missing worktreePath must be omitted');
  assert.equal(partialBreakdown.textContent.includes('Code only'), false, 'History-recovered entries without sessions must not fabricate Code only origin');

  // 10. Remote fleet build drawer shows honest remote worker pill instead of broken Open chat link
  sandbox.renderProposalDrawer({
    id: 'spec_fleet_remote_1',
    status: 'building',
    title: 'Remote Fleet Build',
    repoName: 'davenporter-site',
    ideaSize: 'L',
    build: {
      executor: 'fleet',
      fleetWorker: 'jason-mini-pc-debian',
      conversationId: 'f8e008c1-8fa1-4892-9faa-b6b8a3215076',
      branch: 'spec/remote-fleet',
      worktreePath: '/tmp/wt/remote-fleet',
    },
  });
  assert.match(drawerBody.textContent, /Remote · jason-mini-pc-debian/);
  assert.equal(
    drawerBody.querySelector('a[href^="conversation://"]'),
    null,
    'Remote fleet build drawer must not emit dead local conversation:// Open chat link',
  );
});

test('Open chat buttons route conversation:// links via window.sidecar.ui.toggleConversation and handle host/standalone/Needs You edge cases', () => {
  const script = extractInlineScript(html);
  const { document, FakeNode } = createFakeDom();

  const fns = [
    'el',
    'extractConversationId',
    'isEmbeddedInHostFrame',
    'openConversationLink',
    'handleConversationLinkClick',
    'renderNeedsYouStrip',
  ].map((name) => extractFunctionSource(script, name));

  const toggledCalls = [];
  const postedMessages = [];
  const feedbackCalls = [];
  const copiedTexts = [];
  const openedDrawers = [];

  const needsYouStrip = new FakeNode('section');
  const needsYouMain = new FakeNode('div');
  const needsYouActions = new FakeNode('div');

  const fakeParent = {
    postMessage(msg, targetOrigin) {
      postedMessages.push({ msg, targetOrigin });
    },
  };
  const fakeWindow = {
    parent: fakeParent,
    sidecar: {
      ui: {
        toggleConversation(convId) {
          toggledCalls.push(convId);
        },
      },
    },
  };

  const sandbox = {
    document,
    window: fakeWindow,
    navigator: {
      clipboard: {
        writeText(txt) {
          copiedTexts.push(txt);
          return Promise.resolve();
        },
      },
    },
    needsYouStrip,
    needsYouMain,
    needsYouActions,
    currentView: null,
    showFeedback(msg, isErr) {
      feedbackCalls.push({ msg, isErr: Boolean(isErr) });
    },
    openProposalDrawer(id) {
      openedDrawers.push(id);
    },
    setActiveFlowStage() {},
    renderView() {},
  };
  vm.runInNewContext(fns.join('\n'), sandbox);

  // 1. Delegated click on Needs You "Open waiting chat" skips remote fleet build and opens local waiting human chat
  sandbox.renderNeedsYouStrip(
    {
      summary: { liveCollisionCount: 0 },
      streams: [
        {
          id: 'build:spec_remote',
          kind: 'fleet_job',
          status: 'building',
          phase: 'needs_you',
          conversationId: 'f8e008c1-8fa1-4892-9faa-b6b8a3215076',
          chatUrl: '',
          isRemoteConversation: true,
          title: 'Remote Fleet Review Build',
        },
        {
          id: 'session:a90690f8-fdd4-4353-955b-41c019415ca6',
          kind: 'human_chat',
          status: 'active',
          phase: 'needs_you',
          conversationId: 'a90690f8-fdd4-4353-955b-41c019415ca6',
          chatUrl: 'conversation://a90690f8-fdd4-4353-955b-41c019415ca6',
          title: 'Fix chart layout',
        },
      ],
    },
    { activeProposals: [] },
  );
  const waitingLink = needsYouActions.querySelector('a');
  assert.ok(waitingLink, 'Needs You strip must render Open waiting chat link for local waiting chat');
  assert.equal(waitingLink.textContent, 'Open waiting chat');
  assert.equal(waitingLink.href, 'conversation://a90690f8-fdd4-4353-955b-41c019415ca6');

  let prevented = false;
  const handled = sandbox.handleConversationLinkClick({
    button: 0,
    defaultPrevented: false,
    target: { closest: (sel) => (sel === 'a[href^="conversation://"]' ? waitingLink : null) },
    preventDefault() { prevented = true; },
  });
  assert.equal(handled, true);
  assert.equal(prevented, true, 'Must preventDefault so iframe does not attempt broken custom-scheme navigation');
  assert.deepEqual(toggledCalls, ['a90690f8-fdd4-4353-955b-41c019415ca6']);

  // 1b. Double-clicking the same chat button within 350ms is debounced so toggle-conversation does not immediately close it
  const dblHandled = sandbox.handleConversationLinkClick({
    button: 0,
    defaultPrevented: false,
    target: { closest: (sel) => (sel === 'a[href^="conversation://"]' ? waitingLink : null) },
    preventDefault() {},
  });
  assert.equal(dblHandled, true);
  assert.deepEqual(toggledCalls, ['a90690f8-fdd4-4353-955b-41c019415ca6']);
  // Clicking a different chat ID immediately still opens without waiting for debounce
  assert.equal(sandbox.openConversationLink('conversation://11111111-2222-3333-4444-555555555555'), true);
  assert.deepEqual(toggledCalls, [
    'a90690f8-fdd4-4353-955b-41c019415ca6',
    '11111111-2222-3333-4444-555555555555',
  ]);

  // 2. Fallback to window.parent.postMessage when window.sidecar.ui.toggleConversation is absent in host iframe
  fakeWindow.sidecar = null;
  const postHandled = sandbox.openConversationLink('conversation://5b9c2147-10f8-47bf-9e5d-d3ed7b3ac33e');
  assert.equal(postHandled, true);
  assert.equal(postedMessages.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(postedMessages[0])), {
    msg: {
      type: 'toggle-conversation',
      payload: { conversationId: '5b9c2147-10f8-47bf-9e5d-d3ed7b3ac33e' },
    },
    targetOrigin: '*',
  });

  // 3. Rejects unsafe / traversal / non-ID URLs
  assert.equal(sandbox.openConversationLink('conversation://../../etc/passwd'), false);
  assert.equal(sandbox.openConversationLink('javascript:alert(1)'), false);
  assert.equal(postedMessages.length, 1);

  // 4. Standalone browser mode (window.parent === window) copies ID, shows helpful hint, and does NOT post self-message
  fakeWindow.parent = fakeWindow;
  const standaloneToggles = [];
  fakeWindow.sidecar = { ui: { toggleConversation(id) { standaloneToggles.push(id); } } };
  const standaloneOpened = sandbox.openConversationLink('conversation://5b9c2147-10f8-47bf-9e5d-d3ed7b3ac33e');
  assert.equal(standaloneOpened, false);
  assert.deepEqual(standaloneToggles, [], 'Standalone mode must not self-post toggle-conversation');
  assert.deepEqual(copiedTexts, ['5b9c2147-10f8-47bf-9e5d-d3ed7b3ac33e']);
  assert.ok(feedbackCalls.some((f) => /Copied chat ID/i.test(f.msg)));

  // 5. Needs You falls back to Inspect review when ONLY remote fleet builds need attention
  sandbox.renderNeedsYouStrip(
    {
      summary: { liveCollisionCount: 0 },
      streams: [
        {
          id: 'build:spec_remote',
          kind: 'fleet_job',
          status: 'building',
          phase: 'needs_you',
          conversationId: 'f8e008c1-8fa1-4892-9faa-b6b8a3215076',
          chatUrl: '',
          isRemoteConversation: true,
          title: 'Remote Fleet Review Build',
        },
      ],
    },
    {
      activeProposals: [
        {
          id: 'spec_remote',
          status: 'building',
          build: { autoVerifyStatus: 'needs_attention' },
        },
      ],
    },
  );
  const inspectBtn = needsYouActions.querySelector('button');
  assert.ok(inspectBtn, 'Must show Inspect review when no local waiting chat is openable');
  assert.equal(inspectBtn.textContent, 'Inspect review');
  inspectBtn.listeners.get('click')[0]();
  assert.deepEqual(openedDrawers, ['spec_remote']);

  // 6. Verify document click listener registration exists in ui/index.html
  assert.match(script, /document\.addEventListener\('click',\s*handleConversationLinkClick\)/);
  assert.doesNotMatch(script, /window\.location\.href\s*=\s*res\.chatUrl/);
});

test('Cap-held cards & Detail Drawer promote Verify anyway to primary, surface status notices at top, and route modal feedback inside <dialog>', () => {
  assert.match(html, /<div\s+id="drawer-feedback"\s+class="notice drawer-feedback"/);

  const script = extractInlineScript(html);
  const { document, FakeNode } = createFakeDom();
  const fns = [
    'el',
    'safeDomId',
    'formatPct',
    'formatTokensCompact',
    'formatReviewTaxBucket',
    'formatReviewTimeShort',
    'formatElapsedDuration',
    'getRepoColorHue',
    'isBuildInterruptedOnRestart',
    'isRemoteBuilderConversation',
    'resolveBuilderChatUrl',
    'resolveDiscussionChatUrl',
    'persistGuidanceDrafts',
    'hydrateGuidanceDraft',
    'getProposalGuidanceDraft',
    'ensureProposalGuidanceDraft',
    'buildProposalGuidanceSection',
    'isRiskCapNeedsAttention',
    'isDiffCapNeedsAttention',
    'isUncoveredTestsNeedsAttention',
    'isAstRiskBlockedNeedsAttention',
    'isTestFailedNeedsAttention',
    'isSensitiveNeedsAttention',
    'isGitIndexLockedNeedsAttention',
    'isProposalReviewing',
    'isCrossReviewNeedsAttention',
    'isCrossReviewReworkNeedsAttention',
    'needsCrossReviewBeforeMerge',
    'formatShortVerifierName',
    'resolveIdeaSize',
    'resolveProposalRepo',
    'formatOriginLabel',
    'statusMeta',
    'describeDoneProposalMeta',
    'buildLiveBuildStrip',
    'buildProposalActions',
    'buildProposalStatusNotices',
    'renderProposalCard',
    'renderProposalDrawer',
    'clearFeedback',
    'showFeedback',
    'closeProposalDrawer',
  ].map((name) => extractFunctionSource(script, name));

  const actionCalls = [];
  const drawerHeaderMeta = new FakeNode('div');
  const drawerTitle = new FakeNode('h2');
  const drawerBody = new FakeNode('div');
  const drawerFooter = new FakeNode('div');
  const drawerFeedback = new FakeNode('div');
  drawerFeedback.hidden = true;
  const feedbackBanner = new FakeNode('div');
  feedbackBanner.hidden = true;
  const proposalDrawer = new FakeNode('dialog');
  proposalDrawer.close = () => {
    proposalDrawer.open = false;
  };

  let timerHandle = null;
  const sandbox = {
    document,
    Date,
    Math,
    Number,
    String,
    Array,
    Boolean,
    Object,
    Set,
    Map,
    feedbackTimer: null,
    clearTimeout: () => {
      timerHandle = null;
    },
    setTimeout: (fn) => {
      timerHandle = fn;
      return 1;
    },
    SAFE_UI_CONVERSATION_ID_RE: /^[a-zA-Z0-9][a-zA-Z0-9_-]{11,80}$/,
    IDEA_SIZE_META: {
      XS: { id: 'XS', label: 'Tiny win', scope: '<50 lines · 1 file', cls: 'pill size-pill size-xs' },
      S: { id: 'S', label: 'Quick win', scope: '~50–150 lines · 1–2 files', cls: 'pill size-pill size-s' },
      M: { id: 'M', label: 'Focused slice', scope: '~150–400 lines · multi-file', cls: 'pill size-pill size-m' },
      L: { id: 'L', label: 'Feature / subsystem', scope: '~400–1k+ lines · new capability', cls: 'pill size-pill size-l' },
      XL: { id: 'XL', label: 'Big bet / epic', scope: 'Multi-branch', cls: 'pill size-pill size-xl' },
    },
    currentView: { budget: { maxConcurrentBuilds: 2, runningBuilds: 1, tokensRemaining: 100000 } },
    proposalInlineNotices: new Map(),
    PROPOSAL_GUIDANCE_MAX_LEN: 2000,
    GUIDANCE_DRAFTS_STORAGE_KEY: 'speculative_dev_guidance_drafts_v1',
    proposalGuidanceState: new Map(),
    openDrawerProposalId: '',
    proposalDrawer,
    drawerHeaderMeta,
    drawerTitle,
    drawerBody,
    drawerFooter,
    drawerFeedback,
    feedbackBanner,
    hasInFlightProposalAction: () => false,
    isProposalVerifying: () => false,
    createInlineSpinner: () => new FakeNode('progress'),
    buildExpandableTitle: (tag, text) => {
      const h = new FakeNode(tag);
      h.className = 'card-title';
      h.textContent = text;
      return h;
    },
    buildRatingControls: () => new FakeNode('div'),
    buildRatingFeedbackSection: () => null,
    buildCardProvenanceRow: () => null,
    buildDecisionBreakdown: (p) => {
      const d = new FakeNode('div');
      d.textContent = `Tech breakdown for ${p.id}`;
      return d;
    },
    openProposalDrawer: () => {},
    openDiscardDialog: () => {},
    formatRelativeTime: () => '1m ago',
    runProposalAction: (id, action, _btn, payload) => {
      actionCalls.push({ id, action, payload });
    },
  };

  vm.runInNewContext(fns.join('\n'), sandbox);

  const riskHeldProposal = {
    id: 'spec_risk_cap_1',
    status: 'building',
    title: 'Live Repo-Snapshot Provenance Cards',
    repoName: 'davenporter-site',
    ideaSize: 'L',
    impactSummary: 'Turns static essays into verifiable engineering case studies.',
    build: {
      branch: 'spec/live-repo-provenance',
      worktreePath: '/tmp/wt/live-repo-provenance',
      autoVerifyStatus: 'needs_attention',
      holdKind: 'ast_risk_cap',
      lastVerifyOutcome: 'needs_attention',
      diffLines: 1620,
      verifyReason:
        'Tests passed, and diff size (1620 lines) is within L cap (2500) but exceeded AST risk-weighted cap (1500, risk=medium); worktree preserved for review. Trim the diff or click Verify anyway.',
    },
  };

  // 1. Card promotes Verify anyway as the first primary CTA and keeps Run checks secondary
  const card = sandbox.renderProposalCard(riskHeldProposal);
  const cardPrimaryRow = card.querySelector('.card-primary-actions');
  assert.ok(cardPrimaryRow, 'Expected .card-primary-actions on card');
  assert.equal(cardPrimaryRow.children[0].textContent, 'Verify anyway');
  assert.equal(cardPrimaryRow.children[0].classList.contains('primary'), true);
  assert.equal(cardPrimaryRow.children[0].getAttribute('data-action'), 'verify-ignore-ast-risk');
  assert.equal(cardPrimaryRow.children[0].getAttribute('aria-describedby'), 'proposal-notice-spec_risk_cap_1');
  assert.equal(cardPrimaryRow.children[1].textContent, 'Run checks');
  assert.equal(cardPrimaryRow.children[1].classList.contains('primary'), false);
  assert.equal(cardPrimaryRow.children[1].getAttribute('data-action'), 'recheck-cap');

  // 2. Detail Drawer renders status notice BEFORE Impact summary with unique drawer-scoped ID and matching Needs review header pill
  sandbox.renderProposalDrawer(riskHeldProposal);
  assert.match(drawerHeaderMeta.textContent, /Needs review/);
  assert.equal(drawerHeaderMeta.textContent.includes('Worktree ready'), false);
  const drawerNoticeIdx = drawerBody.children.findIndex(
    (node) => node.getAttribute('id') === 'drawer-proposal-notice-spec_risk_cap_1',
  );
  const impactIdx = drawerBody.children.findIndex((node) =>
    node.textContent.includes('Impact summary'),
  );
  assert.ok(drawerNoticeIdx >= 0, 'Drawer must render status notice with unique drawer-scoped id');
  assert.ok(impactIdx >= 0, 'Drawer must render Impact summary');
  assert.ok(
    drawerNoticeIdx < impactIdx,
    `Status notice (index ${drawerNoticeIdx}) must appear above Impact summary (index ${impactIdx})`,
  );

  // Drawer footer buttons match primary Verify anyway -> { ignoreAstRisk: true } and secondary Run checks -> {}
  const drawerVerifyAnyway = drawerFooter.children[0];
  const drawerRecheck = drawerFooter.children[1];
  assert.equal(drawerVerifyAnyway.textContent, 'Verify anyway');
  assert.equal(drawerVerifyAnyway.classList.contains('primary'), true);
  assert.equal(
    drawerVerifyAnyway.getAttribute('aria-describedby'),
    'drawer-proposal-notice-spec_risk_cap_1',
  );
  assert.equal(drawerRecheck.textContent, 'Run checks');
  assert.equal(drawerRecheck.classList.contains('primary'), false);

  drawerVerifyAnyway.listeners.get('click')[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(actionCalls.at(-1))), {
    id: 'spec_risk_cap_1',
    action: 'verify',
    payload: { ignoreAstRisk: true },
  });

  // 3. Diff-cap hold also promotes Verify anyway with { ignoreDiffCap: true }
  const diffHeldProposal = {
    ...riskHeldProposal,
    id: 'spec_diff_cap_1',
    build: {
      ...riskHeldProposal.build,
      holdKind: 'diff_cap',
    },
  };
  sandbox.renderProposalDrawer(diffHeldProposal);
  assert.equal(drawerFooter.children[0].textContent, 'Verify anyway');
  assert.equal(drawerFooter.children[0].classList.contains('primary'), true);
  assert.equal(drawerFooter.children[0].getAttribute('data-action'), 'verify-ignore-diff-cap');
  drawerFooter.children[0].listeners.get('click')[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(actionCalls.at(-1))), {
    id: 'spec_diff_cap_1',
    action: 'verify',
    payload: { ignoreDiffCap: true },
  });

  // 4. Sensitive hold keeps Run checks as primary, never shows Verify anyway, and offers Fix secrets
  const sensHeldProposal = {
    ...riskHeldProposal,
    id: 'spec_sens_1',
    build: {
      ...riskHeldProposal.build,
      holdKind: 'sensitive',
      verifyReason:
        'Branch contains added inline secrets in: plugins/agent-guardrails/scripts/hook-replay.test.mjs; worktree preserved for review.',
      mergeReadiness: {
        clean: false,
        sensitiveFiles: ['plugins/agent-guardrails/scripts/hook-replay.test.mjs'],
      },
    },
  };
  const sensCard = sandbox.renderProposalCard(sensHeldProposal);
  const sensCardPrimaryRow = sensCard.querySelector('.card-primary-actions');
  assert.ok(sensCardPrimaryRow, 'Sensitive card must render primary action row');
  assert.equal(sensCardPrimaryRow.children[0].textContent, 'Run checks');
  assert.equal(sensCardPrimaryRow.children[0].classList.contains('primary'), true);
  assert.equal(sensCardPrimaryRow.children[1].textContent, 'Fix secrets');
  assert.equal(sensCardPrimaryRow.children[1].classList.contains('primary'), false);
  assert.equal(sensCardPrimaryRow.children[1].getAttribute('data-action'), 'fix-sensitive-hold');
  assert.equal(
    sensCardPrimaryRow.children[1].getAttribute('aria-describedby'),
    'proposal-notice-spec_sens_1',
  );
  sensCardPrimaryRow.children[1].listeners.get('click')[0]();
  assert.equal(actionCalls.at(-1).id, 'spec_sens_1');
  assert.equal(actionCalls.at(-1).action, 'revise');
  assert.match(
    actionCalls.at(-1).payload.instructions,
    /plugins\/agent-guardrails\/scripts\/hook-replay\.test\.mjs/,
  );

  sandbox.renderProposalDrawer(sensHeldProposal);
  assert.equal(drawerFooter.children[0].textContent, 'Run checks');
  assert.equal(drawerFooter.children[0].classList.contains('primary'), true);
  assert.equal(drawerFooter.children[1].textContent, 'Fix secrets');
  assert.equal(drawerFooter.children[1].getAttribute('data-action'), 'fix-sensitive-hold');
  assert.equal(drawerFooter.querySelector('[data-action="verify-ignore-ast-risk"]'), null);
  assert.equal(drawerFooter.querySelector('[data-action="verify-ignore-diff-cap"]'), null);

  // 4b. Git index.lock hold surfaces Clear lock CTA (even over sensitive hold) and routes clearStaleLock: true
  const lockedProposal = {
    ...sensHeldProposal,
    id: 'spec_locked_1',
    build: {
      ...sensHeldProposal.build,
      autoVerifyDeferredReason: 'git_index_locked',
    },
  };
  const lockedCard = sandbox.renderProposalCard(lockedProposal);
  const lockedStrip = lockedCard.querySelector('.build-live-strip');
  assert.ok(lockedStrip, 'Locked card must render live build strip');
  assert.match(lockedStrip.textContent, /Git locked · worktree preserved/);
  const lockedNotice = lockedCard.querySelector('[data-git-lock-notice="true"]');
  assert.ok(lockedNotice, 'Locked card must render explicit git lock alert');
  assert.equal(lockedNotice.getAttribute('role'), 'alert');
  const lockedPrimaryRow = lockedCard.querySelector('.card-primary-actions');
  assert.equal(lockedPrimaryRow.children[0].textContent, 'Clear lock');
  assert.equal(lockedPrimaryRow.children[0].classList.contains('primary'), true);
  assert.equal(lockedPrimaryRow.children[0].getAttribute('data-action'), 'clear-git-lock');
  assert.equal(
    lockedPrimaryRow.children[0].getAttribute('aria-describedby'),
    'proposal-notice-spec_locked_1',
  );
  lockedPrimaryRow.children[0].listeners.get('click')[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(actionCalls.at(-1))), {
    id: 'spec_locked_1',
    action: 'verify',
    payload: { clearStaleLock: true },
  });

  sandbox.renderProposalDrawer(lockedProposal);
  assert.equal(drawerFooter.children[0].textContent, 'Clear lock');
  assert.equal(drawerFooter.children[0].classList.contains('primary'), true);
  assert.equal(drawerFooter.children[0].getAttribute('data-action'), 'clear-git-lock');
  assert.match(drawerHeaderMeta.textContent, /Git locked/);
  assert.equal(drawerHeaderMeta.textContent.includes('Worktree ready'), false);
  assert.match(drawerBody.textContent, /Worktree git index is locked/);
  assert.match(drawerBody.textContent, /Previous check:.*hook-replay\.test\.mjs/);

  // 4c. Sensitive hold falls back to build.sensitiveFiles when mergeReadiness is absent
  const buildSensOnly = {
    ...sensHeldProposal,
    id: 'spec_sens_build_only',
    build: {
      ...sensHeldProposal.build,
      mergeReadiness: null,
      sensitiveFiles: ['config/secret-fixture.test.mjs'],
    },
  };
  const buildSensCard = sandbox.renderProposalCard(buildSensOnly);
  const buildSensFixBtn = buildSensCard.querySelector('[data-action="fix-sensitive-hold"]');
  assert.ok(buildSensFixBtn, 'Must render Fix secrets when only build.sensitiveFiles is populated');
  buildSensFixBtn.listeners.get('click')[0]();
  assert.match(actionCalls.at(-1).payload.instructions, /config\/secret-fixture\.test\.mjs/);

  // 5. showFeedback routes announcements into #drawer-feedback when modal is open (never inert #feedback-banner)
  proposalDrawer.open = true;
  sandbox.showFeedback('Diff still exceeds the cap — click Verify anyway.', 'warn');
  assert.equal(drawerFeedback.hidden, false);
  assert.equal(drawerFeedback.classList.contains('error'), false, 'Warn tone must use calm amber notice styling, not red error');
  assert.equal(drawerFeedback.classList.contains('info'), false);
  assert.equal(drawerFeedback.getAttribute('role'), 'status');
  assert.equal(drawerFeedback.getAttribute('aria-live'), 'polite');
  assert.equal(feedbackBanner.hidden, true, 'Background inert feedback banner must stay hidden while modal is open');

  sandbox.showFeedback('Hard check failure.', true);
  assert.equal(drawerFeedback.classList.contains('error'), true);
  assert.equal(drawerFeedback.getAttribute('role'), 'alert');
  assert.equal(drawerFeedback.getAttribute('aria-live'), 'assertive');
  assert.equal(feedbackBanner.hidden, true);

  // Closing the drawer clears drawerFeedback
  sandbox.closeProposalDrawer();
  assert.equal(proposalDrawer.open, false);
  assert.equal(drawerFeedback.hidden, true);
  assert.equal(drawerFeedback.textContent, '');

  // When modal is closed, showFeedback targets #feedback-banner
  sandbox.showFeedback('Checks passed — ready to merge', false);
  assert.equal(feedbackBanner.hidden, false);
  assert.equal(feedbackBanner.textContent, 'Checks passed — ready to merge');
  assert.equal(drawerFeedback.hidden, true);
  assert.ok(typeof timerHandle === 'function');
});
