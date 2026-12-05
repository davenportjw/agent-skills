import type { IntentGraphPayload } from './intent-overlay.js';

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * Render a self-contained, zero-mock interactive Intent Overlay HTML explorer
 * (Cards box-node DAG + Atom orbital view with labeled rings, freshness gradient,
 * transitive edge bridging across hidden layers, and clickable causal relationships).
 */
export function renderIntentGraphHtml(payload: IntentGraphPayload): string {
  const title = `${escapeHtml(payload.product)} — Intent & Feature Overlay`;
  const statsLine = `${escapeHtml(payload.workspaceName)} · ${payload.stats.sessions} sessions · ${payload.stats.features} features · ${payload.stats.activeRules} rules · ${payload.stats.astTotalNodes} AST nodes`;
  const embedded = safeJsonForScript(payload);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script>
  <style>
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }
    .seg-btn[data-active="true"] {
      background: var(--primary);
      color: var(--primary-foreground);
      border-color: var(--primary);
    }
    .seg-btn[data-active="false"] {
      background: var(--card);
      color: var(--muted-foreground);
      border-color: var(--border);
    }
    .col-btn[data-active="true"] {
      border-color: var(--primary);
      color: var(--foreground);
      background: var(--accent);
    }
    .col-btn[data-active="false"] {
      border-color: var(--border);
      color: var(--muted-foreground);
      background: transparent;
      opacity: 0.55;
    }
    canvas { display: block; width: 100%; height: 100%; cursor: grab; touch-action: none; }
    canvas.dragging { cursor: grabbing; }
  </style>
</head>
<body class="bg-[var(--background)] text-[var(--foreground)] antialiased flex flex-col h-full overflow-hidden">
  <header class="shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 border-b border-[var(--border)] bg-[var(--card)]">
    <div class="flex items-center gap-3 min-w-0">
      <h1 class="text-sm font-semibold tracking-tight text-[var(--foreground)]">${escapeHtml(payload.product)} — Intent Overlay</h1>
      <span class="font-mono text-xs tabular-nums text-[var(--muted-foreground)] hidden sm:inline">${statsLine}</span>
    </div>

    <div class="flex flex-wrap items-center gap-2 text-xs">
      <div class="flex items-center gap-1" role="group" aria-label="Graph view">
        <button class="seg-btn px-2.5 py-1 rounded border font-medium" data-view="cards" data-active="true">Cards</button>
        <button class="seg-btn px-2.5 py-1 rounded border font-medium" data-view="atom" data-active="false">Atom</button>
      </div>
      <div class="flex items-center gap-1" role="group" aria-label="Display options">
        <button id="freshness-btn" class="col-btn px-2.5 py-1 rounded border font-medium" data-active="true">Freshness</button>
        <button id="history-btn" class="col-btn px-2.5 py-1 rounded border font-medium" data-active="false">History</button>
        <button id="rings-btn" class="col-btn px-2 py-1 rounded border font-medium hidden" data-active="true">Rings</button>
      </div>
      <div class="flex items-center gap-1" role="group" aria-label="Layer filters">
        <button class="col-btn px-2 py-1 rounded border font-medium" data-kind="intent" data-active="true">Sessions</button>
        <button class="col-btn px-2 py-1 rounded border font-medium" data-kind="feature" data-active="true">Features</button>
        <button class="col-btn px-2 py-1 rounded border font-medium" data-kind="spec" data-active="true">How It Works</button>
        <button class="col-btn px-2 py-1 rounded border font-medium" data-kind="ast" data-active="true">Code</button>
      </div>
      <input id="search" type="search" placeholder="Search..." class="px-2.5 py-1 rounded border border-[var(--border)] bg-[var(--background)] text-xs text-[var(--foreground)] placeholder:text-[var(--placeholder)] w-32 focus:outline-none focus:border-[var(--primary)]" />
      <button id="fit-btn" class="px-2.5 py-1 rounded border border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]">Fit</button>
    </div>
  </header>

  <div class="flex-1 min-h-0 flex flex-col lg:flex-row">
    <main class="flex-1 min-h-[360px] relative overflow-hidden">
      <canvas id="graph-canvas" aria-label="Interactive Intent Overlay Graph"></canvas>
      <div class="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-3 px-3 py-1.5 rounded border border-[var(--border)] bg-[var(--card)]/95 font-mono text-[11px] tabular-nums text-[var(--muted-foreground)]">
        <div id="freshness-legend" class="flex items-center gap-2">
          <span>${escapeHtml(payload.minDateLabel)}</span>
          <span class="inline-block w-20 h-2 rounded-full" style="background: linear-gradient(90deg, #94a3b8 0%, #3b82f6 52%, #10b981 100%);"></span>
          <span class="text-[var(--foreground)] font-semibold">${escapeHtml(payload.maxDateLabel)} (Fresh)</span>
        </div>
        <span class="opacity-40">|</span>
        <span id="bridge-status">Click any box or line to trace how intent yielded code</span>
      </div>
    </main>

    <aside class="lg:w-[350px] shrink-0 border-t lg:border-t-0 lg:border-l border-[var(--border)] bg-[var(--card)] p-4 overflow-y-auto space-y-4">
      <div class="flex items-start justify-between gap-2 pb-3 border-b border-[var(--border)]">
        <div class="min-w-0">
          <div id="insp-badge" class="font-mono text-xs uppercase tracking-wider text-[var(--muted-foreground)]">Inspector</div>
          <h2 id="insp-title" class="text-sm font-semibold text-[var(--foreground)] mt-0.5">Select a node or line</h2>
        </div>
        <button id="reset-btn" class="hidden text-xs px-2 py-0.5 rounded border border-[var(--border)] text-[var(--muted-foreground)] hover:text-[var(--foreground)]">Clear</button>
      </div>
      <div id="insp-body" class="space-y-4 text-xs leading-relaxed text-[var(--muted-foreground)]"></div>
    </aside>
  </div>

  <script>
    (function hydrateBrowserTheme() {
      const root = document.documentElement;
      if (getComputedStyle(root).getPropertyValue("--background").trim()) return;
      const apply = () => {
        const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
        const vars = dark ? {
          "--background": "#0f172a", "--card": "#1e293b", "--border": "#334155",
          "--foreground": "#f1f5f9", "--muted-foreground": "#94a3b8", "--placeholder": "#64748b",
          "--primary": "#6366f1", "--primary-foreground": "#ffffff", "--accent": "#1e293b"
        } : {
          "--background": "#f8fafc", "--card": "#ffffff", "--border": "#e2e8f0",
          "--foreground": "#0f172a", "--muted-foreground": "#64748b", "--placeholder": "#94a3b8",
          "--primary": "#4f46e5", "--primary-foreground": "#ffffff", "--accent": "#eef2ff"
        };
        for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
      };
      apply();
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
        apply();
        window.dispatchEvent(new Event("themechange"));
      });
    })();

    const PAYLOAD = ${embedded};
    const NODES = PAYLOAD.nodes || [];
    const BASE_EDGES = PAYLOAD.edges || [];
    const CARD_W = 236, CARD_H = 68, COL_GAP = 128, ROW_GAP = 14;

    const canvas = document.getElementById("graph-canvas");
    const ctx = canvas.getContext("2d");
    const inspBadge = document.getElementById("insp-badge");
    const inspTitle = document.getElementById("insp-title");
    const inspBody = document.getElementById("insp-body");
    const resetBtn = document.getElementById("reset-btn");
    const freshnessBtn = document.getElementById("freshness-btn");
    const historyBtn = document.getElementById("history-btn");
    const ringsBtn = document.getElementById("rings-btn");
    const freshnessLegend = document.getElementById("freshness-legend");
    const bridgeStatus = document.getElementById("bridge-status");

    const state = {
      view: "cards",
      freshnessMode: true,
      showHistory: false,
      showRings: true,
      visibleKinds: { intent: true, feature: true, spec: true, ast: true },
      query: "",
      t: { x: 0, y: 0, k: 1 },
      hoveredId: null,
      selectedId: null,
      hoveredEdgeKey: null,
      selectedEdgeKey: null,
      dragMode: null,
      dragNodeId: null,
      dragOffset: null,
      dragMoved: false,
      positions: new Map(),
      shells: [],
      renderedEdges: []
    };

    const nodeById = new Map(NODES.map(n => [n.id, n]));

    function esc(s) {
      return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    function lerpColor(c1, c2, t) {
      return \`rgb(\${Math.round(c1[0] + (c2[0] - c1[0]) * t)}, \${Math.round(c1[1] + (c2[1] - c1[1]) * t)}, \${Math.round(c1[2] + (c2[2] - c1[2]) * t)})\`;
    }

    function freshnessColor(score, isDark) {
      const s = Math.max(0, Math.min(1, Number(score ?? 0.5)));
      const stops = isDark
        ? [[100, 116, 139], [56, 189, 248], [52, 211, 153]]
        : [[148, 163, 184], [59, 130, 246], [16, 185, 129]];
      return s < 0.5 ? lerpColor(stops[0], stops[1], s * 2) : lerpColor(stops[1], stops[2], (s - 0.5) * 2);
    }

    function colorWithAlpha(colorStr, alpha) {
      if (colorStr.startsWith("rgb(")) return colorStr.replace("rgb(", "rgba(").replace(")", \`, \${alpha})\`);
      if (colorStr.startsWith("#") && colorStr.length === 7) {
        const r = parseInt(colorStr.slice(1, 3), 16);
        const g = parseInt(colorStr.slice(3, 5), 16);
        const b = parseInt(colorStr.slice(5, 7), 16);
        return \`rgba(\${r}, \${g}, \${b}, \${alpha})\`;
      }
      return colorStr;
    }

    function activeNodes() {
      const q = state.query.toLowerCase();
      return NODES.filter(n => {
        if (!state.visibleKinds[n.kind]) return false;
        if (!state.showHistory && n.status === "superseded") return false;
        if (!q) return true;
        return \`\${n.id} \${n.title} \${n.sub} \${n.detail} \${n.badge} \${n.date} \${n.sessionRef || ""}\`.toLowerCase().includes(q);
      });
    }

    function computeProjectedEdges(visibleSet) {
      const result = [];
      const seen = new Set();

      BASE_EDGES.forEach(e => {
        if (visibleSet.has(e.s) && visibleSet.has(e.t)) {
          const key = \`\${e.s}->\${e.t}:\${e.type}\`;
          if (!seen.has(key)) {
            seen.add(key);
            result.push({ ...e, key, bridged: false, viaNodes: [], chain: [e] });
          }
        }
      });

      const adj = new Map();
      BASE_EDGES.forEach(e => {
        if (e.type === "calls" || e.type === "supersedes") return;
        if (!adj.has(e.s)) adj.set(e.s, []);
        adj.get(e.s).push(e);
      });

      visibleSet.forEach(startId => {
        const queue = (adj.get(startId) || []).map(edge => ({ cur: edge.t, chain: [edge], via: [] }));
        const visitedHidden = new Set();

        while (queue.length > 0) {
          const { cur, chain, via } = queue.shift();
          if (visibleSet.has(cur)) {
            if (via.length > 0 && cur !== startId) {
              const key = \`\${startId}->\${cur}:bridged\`;
              if (!seen.has(key)) {
                seen.add(key);
                const firstEdge = chain[0];
                const lastEdge = chain[chain.length - 1];
                const shortLbl = lastEdge.type === "implemented_by" ? lastEdge.label : firstEdge.label;
                result.push({
                  s: startId,
                  t: cur,
                  type: "bridged",
                  key,
                  bridged: true,
                  viaNodes: via,
                  chain,
                  label: shortLbl,
                  story: lastEdge.story
                });
              }
            }
            continue;
          }

          const stateKey = \`\${cur}:\${chain.length}\`;
          if (visitedHidden.has(stateKey) || chain.length >= 3) continue;
          visitedHidden.add(stateKey);
          (adj.get(cur) || []).forEach(ne => {
            queue.push({ cur: ne.t, chain: [...chain, ne], via: [...via, cur] });
          });
        }
      });

      return result;
    }

    function getTheme() {
      const cs = getComputedStyle(document.documentElement);
      const v = (k, fb) => cs.getPropertyValue(k).trim() || fb;
      const isDark = !document.documentElement.classList.contains("light") &&
        (document.documentElement.classList.contains("dark") || window.matchMedia("(prefers-color-scheme: dark)").matches);
      return {
        isDark,
        cardBg: v("--card", isDark ? "#1e293b" : "#ffffff"),
        cardBorder: v("--border", isDark ? "#334155" : "#e2e8f0"),
        fg: v("--foreground", isDark ? "#f1f5f9" : "#0f172a"),
        muted: v("--muted-foreground", isDark ? "#94a3b8" : "#64748b"),
        focus: v("--primary", isDark ? "#818cf8" : "#4f46e5"),
        dot: isDark ? "rgba(148,163,184,0.16)" : "rgba(100,116,139,0.18)",
        ring: isDark ? "rgba(148,163,184,0.28)" : "rgba(100,116,139,0.28)",
        kinds: {
          intent: isDark ? "#94a3b8" : "#475569",
          feature: isDark ? "#34d399" : "#059669",
          spec: isDark ? "#38bdf8" : "#0e7490",
          superseded: isDark ? "#f87171" : "#dc2626",
          ast: isDark ? "#a78bfa" : "#7c3aed"
        },
        edges: {
          motivated: isDark ? "#94a3b8" : "#64748b",
          specifies: isDark ? "#34d399" : "#059669",
          supersedes: isDark ? "#f87171" : "#dc2626",
          implemented_by: isDark ? "#818cf8" : "#4f46e5",
          bridged: isDark ? "#38bdf8" : "#2563eb",
          calls: isDark ? "#f59e0b" : "#d97706"
        },
        sans: "system-ui, -apple-system, sans-serif",
        mono: "ui-monospace, SFMono-Regular, Menlo, monospace"
      };
    }

    function nodeAccent(n, th) {
      if (n.status === "superseded") return th.kinds.superseded;
      if (state.freshnessMode) return freshnessColor(n.freshness, th.isDark);
      return th.kinds[n.kind];
    }

    function computeLayout() {
      state.positions.clear();
      state.shells = [];
      const vis = activeNodes();
      if (state.view === "cards") {
        const colOrder = [0, 1, 2, 3].map(c => vis.filter(n => n.col === c)).filter(c => c.length > 0);
        const totalW = colOrder.length * CARD_W + Math.max(0, colOrder.length - 1) * COL_GAP;
        colOrder.forEach((col, ci) => {
          const colH = col.length * CARD_H + Math.max(0, col.length - 1) * ROW_GAP;
          const x = -totalW / 2 + ci * (CARD_W + COL_GAP) + CARD_W / 2;
          col.forEach((n, ri) => {
            const y = -colH / 2 + ri * (CARD_H + ROW_GAP) + CARD_H / 2;
            state.positions.set(n.id, { x, y, w: CARD_W, h: CARD_H, r: 14, node: n });
          });
        });
      } else {
        const ringsSpec = [];
        const feats = vis.filter(n => n.kind === "feature");
        const specs = vis.filter(n => n.kind === "spec");
        const intents = vis.filter(n => n.kind === "intent");
        const code = vis.filter(n => n.kind === "ast");

        if (feats.length) ringsSpec.push({ label: "USER FEATURES", nodes: feats, nodeR: 16, offset: -Math.PI / 2 });
        if (specs.length) ringsSpec.push({ label: "HOW IT WORKS", nodes: specs, nodeR: 13, offset: -Math.PI / 2 + 0.2 });
        if (intents.length || code.length) {
          const lbl = intents.length && code.length ? "SESSIONS & CODE" : intents.length ? "WHAT YOU ASKED" : "CODE";
          ringsSpec.push({ label: lbl, nodes: [...intents, ...code], nodeR: 10.5, offset: -Math.PI * 0.85 });
        }

        ringsSpec.forEach((ring, idx) => {
          const r = 115 + idx * 120;
          state.shells.push({ r, label: ring.label });
          ring.nodes.forEach((n, i) => {
            const a = ring.offset + (i / Math.max(1, ring.nodes.length)) * Math.PI * 2;
            state.positions.set(n.id, { x: Math.cos(a) * r, y: Math.sin(a) * r, r: ring.nodeR, node: n });
          });
        });
      }
    }

    function fitView() {
      const rect = canvas.getBoundingClientRect();
      const cw = Math.max(300, rect.width), ch = Math.max(240, rect.height);
      if (!state.positions.size) return;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      state.positions.forEach(p => {
        const hw = state.view === "cards" ? p.w / 2 : p.r + 75;
        const hh = state.view === "cards" ? p.h / 2 : p.r + 34;
        minX = Math.min(minX, p.x - hw); maxX = Math.max(maxX, p.x + hw);
        minY = Math.min(minY, p.y - hh); maxY = Math.max(maxY, p.y + hh);
      });
      if (state.view === "atom" && state.shells.length) {
        const maxR = state.shells[state.shells.length - 1].r + 36;
        minX = Math.min(minX, -maxR); maxX = Math.max(maxX, maxR);
        minY = Math.min(minY, -maxR); maxY = Math.max(maxY, maxR);
      }
      const pad = 44;
      const bw = Math.max(120, maxX - minX), bh = Math.max(120, maxY - minY);
      const k = Math.min((cw - pad * 2) / bw, (ch - pad * 2) / bh, 1.25);
      state.t = { k, x: cw / 2 - ((minX + maxX) / 2) * k, y: ch / 2 - ((minY + maxY) / 2) * k };
    }

    function cubicPoint(x1, y1, cp1x, cp1y, cp2x, cp2y, x2, y2, t) {
      const mt = 1 - t;
      return {
        x: mt*mt*mt*x1 + 3*mt*mt*t*cp1x + 3*mt*t*t*cp2x + t*t*t*x2,
        y: mt*mt*mt*y1 + 3*mt*mt*t*cp1y + 3*mt*t*t*cp2y + t*t*t*y2
      };
    }

    function draw() {
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const cw = Math.max(300, rect.width), ch = Math.max(240, rect.height);
      if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
        canvas.width = Math.round(cw * dpr);
        canvas.height = Math.round(ch * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const th = getTheme();
      ctx.clearRect(0, 0, cw, ch);

      const step = 24 * state.t.k;
      if (step >= 10) {
        const ox = ((state.t.x % step) + step) % step;
        const oy = ((state.t.y % step) + step) % step;
        ctx.fillStyle = th.dot;
        for (let x = ox; x < cw; x += step) {
          for (let y = oy; y < ch; y += step) ctx.fillRect(x, y, 1.2, 1.2);
        }
      }

      const visibleSet = new Set(state.positions.keys());
      const edges = computeProjectedEdges(visibleSet);
      const bridgedCount = edges.filter(e => e.bridged).length;
      bridgeStatus.textContent = bridgedCount > 0
        ? \`Bridging \${bridgedCount} link\${bridgedCount === 1 ? "" : "s"} across hidden layer(s) · Click any line for full trace\`
        : "Click any box or line to trace how intent yielded code";

      const deg = new Map();
      edges.forEach(e => {
        deg.set(e.s, (deg.get(e.s) || 0) + 1);
        deg.set(e.t, (deg.get(e.t) || 0) + 1);
      });

      const focusEdgeKey = state.hoveredEdgeKey || state.selectedEdgeKey;
      const focusEdge = focusEdgeKey ? edges.find(e => e.key === focusEdgeKey) : null;
      const focusNodeId = focusEdge ? null : (state.hoveredId || state.selectedId);
      const focusNbrs = new Set();
      if (focusNodeId) {
        edges.forEach(e => {
          if (e.s === focusNodeId) focusNbrs.add(e.t);
          if (e.t === focusNodeId) focusNbrs.add(e.s);
        });
      } else if (focusEdge) {
        focusNbrs.add(focusEdge.s);
        focusNbrs.add(focusEdge.t);
      }

      const isEdgeFocused = (e) => focusEdge ? e.key === focusEdge.key : Boolean(focusNodeId && (e.s === focusNodeId || e.t === focusNodeId));
      const isNodeInFocus = (id) => focusEdge ? (id === focusEdge.s || id === focusEdge.t) : (!focusNodeId || id === focusNodeId || focusNbrs.has(id));

      state.renderedEdges = [];
      ctx.save();
      ctx.translate(state.t.x, state.t.y);
      ctx.scale(state.t.k, state.t.k);

      if (state.view === "cards") {
        const colTitles = { 0: "1. WHAT YOU ASKED", 1: "2. USER FEATURES", 2: "3. HOW IT WORKS", 3: "4. CODE" };
        const colX = new Map();
        let topY = Infinity;
        state.positions.forEach(p => {
          topY = Math.min(topY, p.y - p.h / 2);
          if (!colX.has(p.node.col)) colX.set(p.node.col, p.x - p.w / 2);
        });
        ctx.font = \`600 11px \${th.sans}\`;
        ctx.fillStyle = th.muted;
        ctx.textAlign = "left";
        colX.forEach((x, c) => ctx.fillText(colTitles[c], x + 2, topY - 14));

        const drawCardEdge = (e) => {
          const a = state.positions.get(e.s), b = state.positions.get(e.t);
          if (!a || !b) return;
          const foc = isEdgeFocused(e);
          const anyFocus = Boolean(focusNodeId || focusEdge);
          const sameCol = Math.abs(a.x - b.x) < CARD_W * 0.4;
          let x1, y1, x2, y2, cp1x, cp1y, cp2x, cp2y, ang;
          if (sameCol) {
            if (e.type === "supersedes") {
              const topToBot = a.y <= b.y;
              x1 = a.x; y1 = a.y + (topToBot ? a.h / 2 : -a.h / 2);
              x2 = b.x; y2 = b.y + (topToBot ? -b.h / 2 : b.h / 2);
              const dy = Math.max(20, Math.abs(y2 - y1) * 0.45);
              cp1x = x1; cp1y = y1 + (topToBot ? dy : -dy);
              cp2x = x2; cp2y = y2 + (topToBot ? -dy : dy);
              ang = topToBot ? Math.PI / 2 : -Math.PI / 2;
            } else {
              x1 = a.x + a.w / 2; y1 = a.y;
              x2 = b.x + b.w / 2; y2 = b.y;
              cp1x = x1 + 54; cp1y = y1; cp2x = x2 + 54; cp2y = y2;
              ang = Math.PI;
            }
          } else {
            const l2r = a.x <= b.x;
            x1 = a.x + (l2r ? a.w / 2 : -a.w / 2); y1 = a.y;
            x2 = b.x + (l2r ? -b.w / 2 : b.w / 2); y2 = b.y;
            const dx = Math.max(52, Math.abs(x2 - x1) * 0.46);
            cp1x = x1 + (l2r ? dx : -dx); cp1y = y1;
            cp2x = x2 + (l2r ? -dx : dx); cp2y = y2;
            ang = l2r ? 0 : Math.PI;
          }

          state.renderedEdges.push({ edge: e, pts: [x1, y1, cp1x, cp1y, cp2x, cp2y, x2, y2] });

          ctx.save();
          ctx.globalAlpha = anyFocus ? (foc ? 0.98 : 0.1) : 0.64;
          const baseEdgeColor = state.freshnessMode && e.type !== "supersedes" && e.type !== "calls"
            ? freshnessColor((a.node.freshness + b.node.freshness) / 2, th.isDark)
            : th.edges[e.type];
          const stroke = foc ? th.focus : baseEdgeColor;
          ctx.strokeStyle = stroke;
          ctx.lineWidth = (foc ? 2.4 : e.bridged ? 1.7 : 1.5) / Math.max(0.6, Math.min(1.2, state.t.k));
          if (e.type === "calls" || e.type === "supersedes") ctx.setLineDash([5, 3]);
          else if (e.bridged) ctx.setLineDash([7, 3]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x2, y2);
          ctx.stroke();

          ctx.setLineDash([]);
          ctx.fillStyle = stroke;
          const ux = Math.cos(ang), uy = Math.sin(ang);
          ctx.beginPath();
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - ux * 7 - uy * 4, y2 - uy * 7 + ux * 4);
          ctx.lineTo(x2 - ux * 7 + uy * 4, y2 - uy * 7 - ux * 4);
          ctx.closePath();
          ctx.fill();

          if (foc) {
            const mid = cubicPoint(x1, y1, cp1x, cp1y, cp2x, cp2y, x2, y2, 0.5);
            const lbl = e.label.length > 34 ? e.label.slice(0, 33) + "…" : e.label;
            ctx.font = \`600 10px \${th.sans}\`;
            const tw = ctx.measureText(lbl).width;
            ctx.fillStyle = th.cardBg;
            ctx.strokeStyle = th.focus;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(mid.x - tw / 2 - 6, mid.y - 9, tw + 12, 18, 5);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = th.focus;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(lbl, mid.x, mid.y);
          }
          ctx.restore();
        };

        edges.filter(e => !isEdgeFocused(e)).forEach(drawCardEdge);
        edges.filter(e => isEdgeFocused(e)).forEach(drawCardEdge);

        state.positions.forEach(p => {
          const n = p.node;
          const x = p.x - p.w / 2, y = p.y - p.h / 2;
          const acc = nodeAccent(n, th);
          const isSel = state.selectedId === n.id, isHov = state.hoveredId === n.id;
          const inFoc = isNodeInFocus(n.id);
          const stackDepth = !state.showHistory && Array.isArray(n.priorVersions) ? Math.min(2, n.priorVersions.length) : 0;

          ctx.save();
          ctx.globalAlpha = inFoc ? (n.status === "superseded" ? 0.7 : 1) : 0.2;

          // Version stack deck peeking cleanly behind any updated card
          for (let d = stackDepth; d >= 1; d--) {
            const off = d * 4;
            ctx.fillStyle = th.cardBg;
            ctx.strokeStyle = th.cardBorder;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(x + off, y + off, p.w, p.h, 8);
            ctx.fill();
            ctx.stroke();
          }

          ctx.shadowColor = isSel || isHov ? "rgba(79,70,229,0.22)" : "rgba(0,0,0,0.08)";
          ctx.shadowBlur = isSel || isHov ? 10 : 4;
          ctx.shadowOffsetY = 1;
          ctx.fillStyle = th.cardBg;
          ctx.beginPath();
          ctx.roundRect(x, y, p.w, p.h, 8);
          ctx.fill();
          ctx.shadowColor = "transparent";

          if (state.freshnessMode && n.status !== "superseded" && n.freshness >= 0.8) {
            ctx.fillStyle = colorWithAlpha(acc, th.isDark ? 0.08 : 0.05);
            ctx.beginPath();
            ctx.roundRect(x, y, p.w, p.h, 8);
            ctx.fill();
          }

          ctx.strokeStyle = isSel ? th.focus : isHov ? acc : th.cardBorder;
          ctx.lineWidth = isSel ? 2 : 1;
          if (n.status === "superseded") ctx.setLineDash([4, 3]);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.fillStyle = acc;
          ctx.beginPath();
          ctx.roundRect(x, y, 4.5, p.h, [8, 0, 0, 8]);
          ctx.fill();

          ctx.fillStyle = th.cardBorder;
          ctx.beginPath();
          ctx.arc(x, p.y, 3, 0, Math.PI * 2);
          ctx.arc(x + p.w, p.y, 3, 0, Math.PI * 2);
          ctx.fill();

          ctx.font = \`600 9px \${th.sans}\`;
          const bw = ctx.measureText(n.badge).width + 10;
          ctx.fillStyle = colorWithAlpha(acc, 0.14);
          ctx.beginPath();
          ctx.roundRect(x + 12, y + 8, bw, 16, 4);
          ctx.fill();
          ctx.fillStyle = acc;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(n.badge, x + 17, y + 16);

          const degStr = String(deg.get(n.id) || 0);
          ctx.font = \`500 10px \${th.mono}\`;
          ctx.fillStyle = th.muted;
          ctx.textAlign = "right";
          ctx.fillText(degStr, x + p.w - 10, y + 16);
          const degW = ctx.measureText(degStr).width;

          ctx.fillStyle = n.freshness >= 0.8 && state.freshnessMode ? acc : th.muted;
          ctx.fillText(n.date, x + p.w - 18 - degW, y + 16);

          ctx.font = \`600 12px \${th.sans}\`;
          ctx.fillStyle = th.fg;
          ctx.textAlign = "left";
          const tText = n.title.length > 29 ? n.title.slice(0, 28) + "…" : n.title;
          ctx.fillText(tText, x + 12, y + 38);

          ctx.font = \`400 10.5px \${th.sans}\`;
          ctx.fillStyle = th.muted;
          const sText = n.sub.length > 36 ? n.sub.slice(0, 35) + "…" : n.sub;
          ctx.fillText(sText, x + 12, y + 54);
          ctx.restore();
        });
      } else {
        if (state.showRings) {
          state.shells.forEach(sh => {
            ctx.save();
            ctx.strokeStyle = th.ring;
            ctx.lineWidth = Math.max(0.85, 1 / state.t.k);
            ctx.setLineDash([4 / state.t.k, 6 / state.t.k]);
            ctx.beginPath();
            ctx.arc(0, 0, sh.r, 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);

            const lx = Math.cos(-Math.PI / 4) * sh.r;
            const ly = Math.sin(-Math.PI / 4) * sh.r;
            ctx.font = \`600 9.5px \${th.sans}\`;
            const tw = ctx.measureText(sh.label).width;
            ctx.fillStyle = th.cardBg;
            ctx.beginPath();
            ctx.roundRect(lx - tw / 2 - 5, ly - 8, tw + 10, 16, 4);
            ctx.fill();
            ctx.fillStyle = th.muted;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(sh.label, lx, ly);
            ctx.restore();
          });
        }

        ctx.beginPath();
        ctx.arc(0, 0, 24, 0, Math.PI * 2);
        ctx.fillStyle = th.focus;
        ctx.fill();
        ctx.font = \`600 9.5px \${th.sans}\`;
        ctx.fillStyle = "#fff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(PAYLOAD.workspaceName.slice(0, 6).toUpperCase(), 0, 0);

        const drawAtomEdge = (e) => {
          const a = state.positions.get(e.s), b = state.positions.get(e.t);
          if (!a || !b) return;
          const foc = isEdgeFocused(e);
          const anyFocus = Boolean(focusNodeId || focusEdge);
          state.renderedEdges.push({ edge: e, pts: [a.x, a.y, (a.x+b.x)/2, (a.y+b.y)/2, (a.x+b.x)/2, (a.y+b.y)/2, b.x, b.y] });

          ctx.save();
          ctx.globalAlpha = anyFocus ? (foc ? 0.96 : 0.1) : 0.45;
          ctx.strokeStyle = foc ? th.focus : th.edges[e.type];
          ctx.lineWidth = (foc ? 2.4 : 1.3) / Math.max(0.6, state.t.k);
          if (e.type === "calls" || e.type === "supersedes" || e.bridged) ctx.setLineDash([5, 3]);
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();

          if (foc) {
            const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
            const lbl = e.label.length > 30 ? e.label.slice(0, 29) + "…" : e.label;
            ctx.setLineDash([]);
            ctx.font = \`600 9.5px \${th.sans}\`;
            const tw = ctx.measureText(lbl).width;
            ctx.fillStyle = th.cardBg;
            ctx.strokeStyle = th.focus;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(mx - tw / 2 - 5, my - 8, tw + 10, 16, 4);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = th.focus;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(lbl, mx, my);
          }
          ctx.restore();
        };

        edges.filter(e => !isEdgeFocused(e)).forEach(drawAtomEdge);
        edges.filter(e => isEdgeFocused(e)).forEach(drawAtomEdge);

        state.positions.forEach(p => {
          const n = p.node;
          const inFoc = isNodeInFocus(n.id);
          ctx.save();
          ctx.globalAlpha = inFoc ? 1 : 0.2;
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fillStyle = nodeAccent(n, th);
          ctx.fill();
          ctx.strokeStyle = th.cardBg;
          ctx.lineWidth = 2;
          ctx.stroke();
          if (state.selectedId === n.id || state.hoveredId === n.id) {
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r + 4, 0, Math.PI * 2);
            ctx.strokeStyle = th.focus;
            ctx.lineWidth = 2;
            ctx.stroke();
          }
          ctx.restore();
        });
      }
      ctx.restore();

      if (state.view === "atom") {
        const boxes = [];
        const overlaps = (a) => boxes.some(b => !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2));
        const items = [...state.positions.values()].sort((a, b) => {
          const sc = (p) => (p.node.id === focusNodeId ? 1000 : 0) + (focusNbrs.has(p.node.id) ? 400 : 0) + (p.node.kind === "feature" ? 200 : 0);
          return sc(b) - sc(a);
        });
        ctx.save();
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        items.forEach(p => {
          const sx = p.x * state.t.k + state.t.x;
          const sy = p.y * state.t.k + state.t.y + p.r * state.t.k + 5;
          const forced = p.node.id === focusNodeId || focusNbrs.has(p.node.id) || p.node.kind === "feature";
          ctx.font = \`\${forced ? 600 : 500} 11.5px \${th.sans}\`;
          const lbl = \`\${p.node.title} (\${p.node.date})\`;
          const trunc = lbl.length > 28 ? lbl.slice(0, 27) + "…" : lbl;
          const tw = ctx.measureText(trunc).width;
          const box = { x1: sx - tw / 2 - 5, y1: sy, x2: sx + tw / 2 + 5, y2: sy + 17 };
          if (!forced && overlaps(box)) return;
          boxes.push(box);
          ctx.globalAlpha = isNodeInFocus(p.node.id) ? 1 : 0.25;
          ctx.fillStyle = th.cardBg;
          ctx.beginPath();
          ctx.roundRect(box.x1, box.y1, box.x2 - box.x1, 17, 4);
          ctx.fill();
          ctx.fillStyle = th.fg;
          ctx.fillText(trunc, sx, sy + 2.5);
        });
        ctx.restore();
      }
    }

    function renderNodeInspector(id) {
      if (!id) { resetInspector(); return; }
      const n = nodeById.get(id);
      if (!n) return;
      resetBtn.classList.remove("hidden");
      inspBadge.textContent = \`\${n.badge} · \${n.date}\`;
      inspTitle.textContent = n.title;

      const visibleSet = new Set(state.positions.keys());
      const edges = computeProjectedEdges(visibleSet);
      const inc = edges.filter(e => e.t === id).map(e => ({ edge: e, peer: nodeById.get(e.s) }));
      const out = edges.filter(e => e.s === id).map(e => ({ edge: e, peer: nodeById.get(e.t) }));

      const mkList = (arr, label) => arr.length ? \`
        <div class="space-y-1.5">
          <div class="font-semibold text-[var(--foreground)]">\${esc(label)} (\${arr.length})</div>
          \${arr.map(x => \`
            <button data-jump="\${esc(x.peer.id)}" class="w-full text-left p-2 rounded border border-[var(--border)] bg-[var(--background)] hover:border-[var(--primary)] space-y-1">
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-[var(--foreground)] truncate">\${esc(x.peer.title)}</span>
                <span class="font-mono text-[10px] text-[var(--muted-foreground)] shrink-0">\${esc(x.peer.date)}</span>
              </div>
              <div class="text-[11px] text-[var(--primary)] font-medium">\${esc(x.edge.label)}</div>
            </button>
          \`).join("")}
        </div>\` : "";

      const metaLine = n.sessionRef
        ? \`<div class="font-mono text-[11px] text-[var(--muted-foreground)] pb-1">Provenance: \${esc(n.sessionRef)}</div>\`
        : "";

      const historyHtml = Array.isArray(n.priorVersions) && n.priorVersions.length
        ? \`<div class="space-y-1.5">
            <div class="font-semibold text-[var(--foreground)]">Version Stack (v\${n.version || n.priorVersions.length + 1} current)</div>
            \${n.priorVersions.map(pv => \`
              <div class="p-2 rounded border border-dashed border-[var(--border)] bg-[var(--background)] space-y-0.5 opacity-85">
                <div class="flex items-center justify-between font-mono text-[10px] text-[var(--muted-foreground)]">
                  <span>REPLACED · v\${pv.version}</span>
                  <span>\${esc(pv.date)}</span>
                </div>
                <div class="font-medium text-[var(--foreground)]">\${esc(pv.title)}</div>
                <div class="text-[11px] text-[var(--muted-foreground)]">\${esc(pv.detail)}</div>
              </div>
            \`).join("")}
          </div>\`
        : "";

      inspBody.innerHTML = \`
        <div class="p-2.5 rounded border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] space-y-1.5 whitespace-pre-line">
          \${metaLine}
          <div>\${esc(n.detail)}</div>
        </div>
        \${historyHtml}
        \${mkList(inc, "Driven by")}
        \${mkList(out, "Yielded")}
      \`;
      inspBody.querySelectorAll("[data-jump]").forEach(btn => {
        btn.addEventListener("click", () => {
          state.selectedEdgeKey = null;
          state.selectedId = btn.dataset.jump;
          renderNodeInspector(state.selectedId);
          draw();
        });
      });
    }

    function renderEdgeInspector(edge) {
      resetBtn.classList.remove("hidden");
      const src = nodeById.get(edge.s), dst = nodeById.get(edge.t);
      inspBadge.textContent = edge.bridged ? "BRIDGED CAUSAL TRACE" : "CAUSAL RELATIONSHIP";
      inspTitle.textContent = \`\${src?.title || edge.s} → \${dst?.title || edge.t}\`;

      const viaHtml = edge.bridged && edge.viaNodes.length
        ? \`<div class="font-mono text-[11px] text-[var(--muted-foreground)]">Bridged through hidden: \${esc(edge.viaNodes.map(id => nodeById.get(id)?.title || id).join(" → "))}</div>\`
        : "";

      const stepsHtml = edge.chain.map((step, idx) => {
        const a = nodeById.get(step.s), b = nodeById.get(step.t);
        return \`
          <div class="p-2.5 rounded border border-[var(--border)] bg-[var(--background)] space-y-1">
            <div class="font-mono text-[10px] uppercase text-[var(--muted-foreground)]">Step \${idx + 1} · \${esc(a?.badge)} → \${esc(b?.badge)}</div>
            <div class="font-semibold text-[var(--foreground)]">\${esc(step.label)}</div>
            <div class="text-[var(--muted-foreground)]">\${esc(step.story)}</div>
          </div>\`;
      }).join("");

      inspBody.innerHTML = \`\${viaHtml}<div class="space-y-2">\${stepsHtml}</div>\`;
    }

    function resetInspector() {
      resetBtn.classList.add("hidden");
      inspBadge.textContent = "Inspector";
      inspTitle.textContent = "Select a node or line";
      inspBody.innerHTML = \`
        <p>Live graph generated from <code class="font-mono">\${esc(PAYLOAD.overlayPath)}</code> + <code class="font-mono">.ast-graph/ast.db</code>.</p>
        <p>Hide <strong class="text-[var(--foreground)]">Features</strong> or <strong class="text-[var(--foreground)]">Rules</strong> above to bridge lines directly from <strong class="text-[var(--foreground)]">Intents → Code</strong>. Click any connecting line for the full causal trace.</p>
      \`;
    }

    function toWorld(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      return { x: (clientX - rect.left - state.t.x) / state.t.k, y: (clientY - rect.top - state.t.y) / state.t.k };
    }

    function hitTestNode(clientX, clientY) {
      const w = toWorld(clientX, clientY);
      for (const [id, p] of state.positions.entries()) {
        if (state.view === "cards") {
          if (w.x >= p.x - p.w / 2 && w.x <= p.x + p.w / 2 && w.y >= p.y - p.h / 2 && w.y <= p.y + p.h / 2) return id;
        } else {
          if (Math.hypot(w.x - p.x, w.y - p.y) <= p.r + 6) return id;
        }
      }
      return null;
    }

    function hitTestEdge(clientX, clientY) {
      const w = toWorld(clientX, clientY);
      const tol = 9 / Math.max(0.5, state.t.k);
      let best = null, bestDist = tol;
      for (const item of state.renderedEdges) {
        const [x1, y1, cp1x, cp1y, cp2x, cp2y, x2, y2] = item.pts;
        for (let i = 1; i <= 16; i++) {
          const pt = cubicPoint(x1, y1, cp1x, cp1y, cp2x, cp2y, x2, y2, i / 17);
          const d = Math.hypot(w.x - pt.x, w.y - pt.y);
          if (d < bestDist) { bestDist = d; best = item.edge; }
        }
      }
      return best;
    }

    canvas.addEventListener("pointerdown", (e) => {
      const hitNode = hitTestNode(e.clientX, e.clientY);
      state.dragMoved = false;
      if (hitNode) {
        const p = state.positions.get(hitNode);
        const w = toWorld(e.clientX, e.clientY);
        state.dragMode = "node";
        state.dragNodeId = hitNode;
        state.dragOffset = { dx: p.x - w.x, dy: p.y - w.y };
      } else {
        state.dragMode = "pan";
        state.dragOffset = { x: e.clientX - state.t.x, y: e.clientY - state.t.y };
      }
      canvas.classList.add("dragging");
    });

    window.addEventListener("pointermove", (e) => {
      if (state.dragMode === "node" && state.dragNodeId) {
        const p = state.positions.get(state.dragNodeId);
        const w = toWorld(e.clientX, e.clientY);
        p.x = w.x + state.dragOffset.dx; p.y = w.y + state.dragOffset.dy;
        state.dragMoved = true;
        draw();
        return;
      }
      if (state.dragMode === "pan") {
        state.t.x = e.clientX - state.dragOffset.x; state.t.y = e.clientY - state.dragOffset.y;
        state.dragMoved = true;
        draw();
        return;
      }
      const hitNode = hitTestNode(e.clientX, e.clientY);
      const hitEdge = hitNode ? null : hitTestEdge(e.clientX, e.clientY);
      const nextEdgeKey = hitEdge ? hitEdge.key : null;
      if (hitNode !== state.hoveredId || nextEdgeKey !== state.hoveredEdgeKey) {
        state.hoveredId = hitNode;
        state.hoveredEdgeKey = nextEdgeKey;
        canvas.style.cursor = (hitNode || hitEdge) ? "pointer" : "grab";
        draw();
      }
    });

    window.addEventListener("pointerup", (e) => {
      if (state.dragMode === "node" && !state.dragMoved) {
        state.selectedEdgeKey = null;
        state.selectedId = state.selectedId === state.dragNodeId ? null : state.dragNodeId;
        renderNodeInspector(state.selectedId);
        draw();
      } else if (state.dragMode === "pan" && !state.dragMoved) {
        const hitEdge = hitTestEdge(e.clientX, e.clientY);
        if (hitEdge) {
          state.selectedId = null;
          state.selectedEdgeKey = state.selectedEdgeKey === hitEdge.key ? null : hitEdge.key;
          if (state.selectedEdgeKey) renderEdgeInspector(hitEdge);
          else resetInspector();
        } else {
          state.selectedId = null;
          state.selectedEdgeKey = null;
          resetInspector();
        }
        draw();
      }
      state.dragMode = null; state.dragNodeId = null;
      canvas.classList.remove("dragging");
    });

    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      const nk = Math.max(0.3, Math.min(2.6, state.t.k * factor));
      state.t.x = mx - (mx - state.t.x) * (nk / state.t.k);
      state.t.y = my - (my - state.t.y) * (nk / state.t.k);
      state.t.k = nk;
      draw();
    }, { passive: false });

    document.querySelectorAll(".seg-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        state.view = btn.dataset.view;
        document.querySelectorAll(".seg-btn").forEach(b => b.dataset.active = String(b === btn));
        ringsBtn.classList.toggle("hidden", state.view !== "atom");
        computeLayout(); fitView(); draw();
      });
    });

    freshnessBtn.addEventListener("click", () => {
      state.freshnessMode = !state.freshnessMode;
      freshnessBtn.dataset.active = String(state.freshnessMode);
      freshnessLegend.style.display = state.freshnessMode ? "flex" : "none";
      draw();
    });

    historyBtn.addEventListener("click", () => {
      state.showHistory = !state.showHistory;
      historyBtn.dataset.active = String(state.showHistory);
      computeLayout(); fitView(); draw();
    });

    ringsBtn.addEventListener("click", () => {
      state.showRings = !state.showRings;
      ringsBtn.dataset.active = String(state.showRings);
      draw();
    });

    document.querySelectorAll(".col-btn[data-kind]").forEach(btn => {
      btn.addEventListener("click", () => {
        const k = btn.dataset.kind;
        state.visibleKinds[k] = !state.visibleKinds[k];
        btn.dataset.active = String(state.visibleKinds[k]);
        state.selectedEdgeKey = null;
        computeLayout(); fitView(); draw();
      });
    });

    document.getElementById("search").addEventListener("input", (e) => {
      state.query = e.target.value.trim();
      computeLayout(); fitView(); draw();
    });

    document.getElementById("fit-btn").addEventListener("click", () => { fitView(); draw(); });
    resetBtn.addEventListener("click", () => { state.selectedId = null; state.selectedEdgeKey = null; resetInspector(); draw(); });
    window.addEventListener("resize", () => { fitView(); draw(); });
    window.addEventListener("themechange", draw);

    resetInspector();
    computeLayout();
    fitView();
    draw();
  </script>
</body>
</html>`;
}
