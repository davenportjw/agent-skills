#!/usr/bin/env node
/**
 * Speculative Dev Sidecar HTTP + SSE Server
 * =========================================
 *
 * Serves the Right Auxiliary Pane Inbox UI (`ui/index.html`) and JSON/SSE API
 * on `127.0.0.1:4778` (and `ANTIGRAVITY_SIDECAR_WEB_PORT` when launched as a
 * managed Antigravity sidecar). Re-reads disk state cleanly so hooks, CLI, and
 * side-pane UI stay synchronized in real time.
 *
 * Security hardening for localhost sidecar:
 *   - No wildcard CORS headers.
 *   - Strict Host header allowlist (blocks DNS rebinding).
 *   - Strict same-origin Origin / Sec-Fetch-Site validation.
 *   - Strict `Content-Type: application/json` enforcement on POST endpoints.
 *   - Per-launch random CSRF token (`x-speculative-csrf`) required on all
 *     state-mutating POST routes, injected into served UI HTML via `<meta>`.
 *   - Arbitrary `testCommand` execution over HTTP is forbidden; `/verify` only
 *     runs auto-detected allowlisted repo test commands non-blockingly.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { clearKeychainCache } from './decisions-client.mjs';
import { findGitRootFast } from './harvester.mjs';
import {
  DEFAULT_STATE_PATH,
  DEFAULT_USER_CONFIG_PATH,
  PLUGIN_ROOT,
  buildViewPayload,
  loadConfig,
  readJsonSafe,
  readState,
} from './ledger.mjs';
import {
  adoptProposal,
  discardProposal,
  flushWorktreeForProposalAsync,
  launchSpeculativeBuild,
  runSpeculativeScan,
  setSpeculativeMode,
  updateSpeculativeBudget,
} from './runner.mjs';

const __filename = fileURLToPath(import.meta.url);
export const UI_INDEX_PATH = path.join(PLUGIN_ROOT, 'ui', 'index.html');
const MAX_BODY_BYTES = 256 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const LOCALHOST_SUBDOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/;

function isLoopbackHost(host) {
  if (!host) return false;
  if (LOOPBACK_HOSTS.has(host)) return true;
  if (IPV4_LOOPBACK_RE.test(host)) return true;
  // RFC 6761 reserves *.localhost exclusively for loopback (cannot be DNS-rebound).
  if (LOCALHOST_SUBDOMAIN_RE.test(host)) return true;
  return false;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      const trimmed = raw.trim();
      if (!trimmed) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function statMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function safeTokenEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseHostHeader(hostHeader, defaultPort = 80) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw || /[\s/\\@]/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const idx = raw.indexOf(']');
    if (idx === -1) return null;
    const host = raw.slice(0, idx + 1);
    const rest = raw.slice(idx + 1);
    if (!rest) return { host, port: defaultPort, hasPort: false };
    if (!rest.startsWith(':')) return null;
    const portStr = rest.slice(1);
    if (!/^\d+$/.test(portStr)) return null;
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port, hasPort: true };
  }
  const firstColon = raw.indexOf(':');
  const lastColon = raw.lastIndexOf(':');
  if (firstColon !== lastColon) return null;
  if (firstColon === -1) return { host: raw, port: defaultPort, hasPort: false };
  const host = raw.slice(0, firstColon);
  const portStr = raw.slice(firstColon + 1);
  if (!host || !/^\d+$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, hasPort: true };
}

export function createSpeculativeServer(options = {}) {
  const statePath = options.statePath || DEFAULT_STATE_PATH;
  const userConfigPath = options.userConfigPath || DEFAULT_USER_CONFIG_PATH;
  const defaultsPath = options.defaultsPath;
  const env = options.env || process.env;
  const csrfToken = options.csrfToken || crypto.randomBytes(24).toString('hex');
  const sidecarWebPort = Number(options.sidecarWebPort || 0);
  const sidecarUiToken = String(
    options.sidecarUiToken !== undefined
      ? options.sidecarUiToken
      : env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  ).trim();
  const logRejections = Boolean(options.logRejections);
  const allowedExtraPorts = new Set(
    (Array.isArray(options.allowedPorts) ? options.allowedPorts : [])
      .map((p) => Number(p))
      .filter((p) => Number.isFinite(p) && p > 0),
  );
  const sseClients = new Set();
  const activeVerifications = new Set();
  const authOpts = {};
  if (typeof options.readKeychainImpl === 'function') {
    authOpts.readKeychainImpl = options.readKeychainImpl;
  }
  if (typeof options.execFileSyncImpl === 'function') {
    authOpts.execFileSyncImpl = options.execFileSyncImpl;
  }
  if (typeof options.platform === 'string') {
    authOpts.platform = options.platform;
  }
  const hasAuthOpts = Object.keys(authOpts).length > 0;

  function getFreshView() {
    const config = loadConfig({ userConfigPath, defaultsPath });
    const state = readState(statePath);
    const userRaw = readJsonSafe(userConfigPath);
    if (userRaw && (userRaw.mode === 'propose' || userRaw.mode === 'auto-budget')) {
      state.mode = userRaw.mode;
    }
    return buildViewPayload(state, config, env, hasAuthOpts ? authOpts : undefined);
  }

  let lastDiskSig = `${statMtimeMs(statePath)}:${statMtimeMs(userConfigPath)}`;

  function broadcast(view = getFreshView()) {
    lastDiskSig = `${statMtimeMs(statePath)}:${statMtimeMs(userConfigPath)}`;
    const frame = `data: ${JSON.stringify(view)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
    return view;
  }

  let debounceTimer = null;
  function checkExternalChange() {
    const nextSig = `${statMtimeMs(statePath)}:${statMtimeMs(userConfigPath)}`;
    if (nextSig !== lastDiskSig) {
      lastDiskSig = nextSig;
      if (sseClients.size > 0) {
        broadcast(getFreshView());
      }
    }
  }

  let fsWatcher = null;
  try {
    const watchDir = path.dirname(statePath);
    if (fs.existsSync(watchDir)) {
      const stateBase = path.basename(statePath);
      const configBase = path.basename(userConfigPath);
      fsWatcher = fs.watch(watchDir, (_eventType, filename) => {
        if (filename && filename !== stateBase && filename !== configBase) return;
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(checkExternalChange, 40);
        debounceTimer.unref?.();
      });
      fsWatcher.on?.('error', () => {});
    }
  } catch {
    fsWatcher = null;
  }

  const statTimer = setInterval(checkExternalChange, 500);
  statTimer.unref?.();

  const keepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  keepaliveTimer.unref?.();

  const runnerOpts = {
    statePath,
    userConfigPath,
    defaultsPath,
    env,
    fetchImpl: options.fetchImpl,
    readKeychainImpl: options.readKeychainImpl,
  };

  let server;

  function getAllowedPorts(req) {
    const ports = new Set(allowedExtraPorts);
    const serverPort = server?.address?.()?.port;
    if (serverPort) ports.add(Number(serverPort));
    const socketPort = req.socket?.localPort;
    if (socketPort) ports.add(Number(socketPort));
    if (Number(options.port) > 0) ports.add(Number(options.port));
    if (sidecarWebPort > 0) ports.add(sidecarWebPort);
    return ports;
  }

  function isManagedSidecarPort(req) {
    if (!(sidecarWebPort > 0)) return false;
    return Number(req.socket?.localPort) === sidecarWebPort;
  }

  function hasValidSidecarToken(req, url) {
    if (!sidecarUiToken) return false;
    const headerToken = req.headers['x-sidecar-token'];
    if (headerToken && safeTokenEqual(headerToken, sidecarUiToken)) return true;
    const queryToken = url?.searchParams?.get('token');
    if (queryToken && safeTokenEqual(queryToken, sidecarUiToken)) return true;
    return false;
  }

  function isHostAllowed(req) {
    const parsed = parseHostHeader(req.headers.host);
    if (!parsed) return false;
    // Any loopback host (127.0.0.0/8, localhost, *.localhost, [::1]) on any valid port
    // is immune to DNS rebinding and allows Antigravity's local sidecar gateway proxy.
    return isLoopbackHost(parsed.host);
  }

  function isOriginAllowed(req, url, managedSidecar) {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    const fetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
    const fetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
    const isUiPageGet =
      req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html');
    const isPreloadGet = req.method === 'GET' && url.pathname === '/preload.js';
    const isTopLevelDocNav =
      isUiPageGet && fetchMode === 'navigate' && fetchDest === 'document';
    // Cross-site iframe embedding on the managed Aux Pane port requires the per-launch
    // ANTIGRAVITY_SIDECAR_UI_TOKEN (fails closed when unset) to prevent clickjacking.
    const isManagedSidecarEmbed =
      isUiPageGet &&
      managedSidecar &&
      (fetchDest === 'iframe' || fetchDest === 'document' || fetchMode === 'navigate') &&
      hasValidSidecarToken(req, url);
    const isManagedSidecarPreload = isPreloadGet && managedSidecar && fetchDest === 'script';

    if (
      fetchSite === 'cross-site' &&
      !isTopLevelDocNav &&
      !isManagedSidecarEmbed &&
      !isManagedSidecarPreload
    ) {
      return false;
    }

    const origin = req.headers.origin;
    if (!origin) return true;
    if (origin === 'null') {
      return managedSidecar && (hasValidCsrf(req) || hasValidSidecarToken(req, url));
    }
    try {
      const u = new URL(origin);
      const protocolAllowed =
        u.protocol === 'http:' || (managedSidecar && u.protocol === 'https:');
      if (!protocolAllowed) return false;
      const originHost = u.hostname === '::1' ? '[::1]' : u.hostname.toLowerCase();
      if (!isLoopbackHost(originHost)) return false;
      const defaultPort = u.protocol === 'https:' ? 443 : 80;
      const originPort = Number(u.port || defaultPort);
      const parsedHost = parseHostHeader(req.headers.host, defaultPort);

      // Same-origin with the validated loopback Host header (supports both direct access
      // and reverse-proxied Antigravity Aux Pane sidecar origins on any gateway port).
      if (parsedHost && parsedHost.host === originHost && parsedHost.port === originPort) {
        return true;
      }

      // Allow loopback host aliases (e.g. localhost <-> 127.0.0.1) only on our own bound ports.
      if (u.protocol === 'http:') {
        const allowedPorts = getAllowedPorts(req);
        return allowedPorts.size > 0 && allowedPorts.has(originPort);
      }
      return false;
    } catch {
      return false;
    }
  }

  function hasJsonContentType(req) {
    return /^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || '').trim());
  }

  function hasValidCsrf(req) {
    return safeTokenEqual(req.headers['x-speculative-csrf'], csrfToken);
  }

  const requestHandler = async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'Malformed request URL' });
      return;
    }
    const pathname = url.pathname;
    const managedSidecar = isManagedSidecarPort(req);

    if (!isHostAllowed(req)) {
      if (logRejections) {
        console.warn(
          `[speculative-dev] Rejected host header: host=${JSON.stringify(req.headers.host || '')} localPort=${req.socket?.localPort || ''}`,
        );
      }
      sendJson(res, 403, { ok: false, error: 'Forbidden host header' });
      return;
    }

    if (!isOriginAllowed(req, url, managedSidecar)) {
      if (logRejections) {
        console.warn(
          `[speculative-dev] Rejected origin: origin=${JSON.stringify(req.headers.origin || '')} host=${JSON.stringify(req.headers.host || '')} secFetchSite=${JSON.stringify(req.headers['sec-fetch-site'] || '')}`,
        );
      }
      sendJson(res, 403, { ok: false, error: 'Forbidden cross-origin request' });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(405, { Allow: 'GET, POST' });
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && pathname === '/healthz') {
        const addr = server?.address?.();
        const boundPort = typeof addr === 'object' && addr ? addr.port : Number(options.port || 4778);
        sendJson(res, 200, { ok: true, service: 'speculative-dev', port: boundPort });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, getFreshView());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Content-Type-Options': 'nosniff',
        });
        res.write(`data: ${JSON.stringify(getFreshView())}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/_sidecar/get-conversation-metadata') {
        sendJson(res, 200, {
          response: { conversationMetadata: { metadata: { projectId: '' } } },
        });
        return;
      }

      if (req.method === 'POST' && pathname.startsWith('/api/')) {
        if (!hasJsonContentType(req)) {
          sendJson(res, 415, {
            ok: false,
            error: 'Content-Type must be application/json.',
          });
          return;
        }
        // Read-only disk refresh endpoint called by local CLI/hooks; mutating routes require CSRF token.
        if (pathname === '/api/notify') {
          await readJsonBody(req).catch(() => ({}));
          clearKeychainCache();
          const view = broadcast(getFreshView());
          sendJson(res, 200, { ok: true, view });
          return;
        }
        if (!hasValidCsrf(req)) {
          sendJson(res, 403, {
            ok: false,
            error: 'Missing or invalid x-speculative-csrf token.',
          });
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/auth/refresh') {
        await readJsonBody(req);
        clearKeychainCache();
        const view = broadcast(getFreshView());
        sendJson(res, 200, {
          ok: true,
          decisionsConfigured: view.decisionsConfigured,
          decisionsAuthSource: view.decisionsAuthSource,
          view,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/mode') {
        const body = await readJsonBody(req);
        if (body.mode !== 'propose' && body.mode !== 'auto-budget') {
          sendJson(res, 400, {
            ok: false,
            error: 'Invalid mode. Expected "propose" or "auto-budget".',
          });
          return;
        }
        const result = setSpeculativeMode(body.mode, runnerOpts);
        broadcast(result.view);
        sendJson(res, 200, { ok: true, mode: result.mode, view: result.view });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/budget') {
        const body = await readJsonBody(req);
        try {
          const result = updateSpeculativeBudget(body, runnerOpts);
          broadcast(result.view);
          sendJson(res, 200, { ok: true, budget: result.budget, view: result.view });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || 'Invalid budget payload' });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        let workspaceRoot = options.workspaceRoot || env.SPECULATIVE_DEV_WORKSPACE || '';
        if (body.workspaceRoot !== undefined && body.workspaceRoot !== '') {
          if (typeof body.workspaceRoot !== 'string' || body.workspaceRoot.includes('\0')) {
            sendJson(res, 400, { ok: false, error: 'Invalid workspaceRoot.' });
            return;
          }
          const resolvedWs = path.resolve(body.workspaceRoot);
          if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
            sendJson(res, 400, { ok: false, error: 'workspaceRoot directory does not exist.' });
            return;
          }
          const gitRoot = findGitRootFast(resolvedWs);
          if (!gitRoot) {
            sendJson(res, 400, { ok: false, error: 'workspaceRoot must be inside a git repository.' });
            return;
          }
          workspaceRoot = gitRoot;
        }
        const result = await runSpeculativeScan({
          ...runnerOpts,
          workspaceRoot,
          brainDir: options.brainDir,
          autoBuild: body.autoBuild,
          dispatchConversation: body.dispatchConversation,
        });
        broadcast(result.view);
        sendJson(res, 200, {
          ok: true,
          harvestedCount: result.harvestedCount,
          scoredCount: result.scoredCount,
          autoBuiltCount: result.autoBuiltCount,
          view: result.view,
        });
        return;
      }

      const proposalMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/(build|verify|adopt|discard)$/);
      if (req.method === 'POST' && proposalMatch) {
        let proposalId;
        try {
          proposalId = decodeURIComponent(proposalMatch[1]);
        } catch {
          sendJson(res, 400, { ok: false, error: 'Malformed proposal ID encoding.' });
          return;
        }
        const action = proposalMatch[2];
        const body = await readJsonBody(req);

        if (action === 'build') {
          const result = await launchSpeculativeBuild(proposalId, {
            ...runnerOpts,
            force: Boolean(body.force),
            dispatchConversation: body.dispatchConversation,
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND' ? 404 : result.code === 'BUDGET_EXHAUSTED' ? 429 : 400;
            sendJson(res, status, result);
            return;
          }
          broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            branch: result.branch,
            worktreePath: result.worktreePath,
            dispatchStatus: result.dispatchStatus,
            dispatchError: result.dispatchError,
            handoffCommand: result.handoffCommand,
            view: result.view,
          });
          return;
        }

        if (action === 'verify') {
          if (body.testCommand !== undefined) {
            sendJson(res, 400, {
              ok: false,
              error: 'Custom testCommand is not permitted over HTTP. Use CLI for custom verification commands.',
            });
            return;
          }
          if (body.maxDiffLines !== undefined) {
            sendJson(res, 400, {
              ok: false,
              error: 'Custom maxDiffLines is not permitted over HTTP. Update budget settings instead.',
            });
            return;
          }
          if (activeVerifications.has(proposalId)) {
            sendJson(res, 409, {
              ok: false,
              code: 'VERIFY_IN_PROGRESS',
              error: `Verification is already running for proposal "${proposalId}".`,
            });
            return;
          }
          activeVerifications.add(proposalId);
          let result;
          try {
            result = await flushWorktreeForProposalAsync(proposalId, {
              ...runnerOpts,
            });
          } finally {
            activeVerifications.delete(proposalId);
          }
          if (result.code === 'NOT_FOUND') {
            sendJson(res, 404, result);
            return;
          }
          if (result.code === 'ALREADY_RESOLVED') {
            sendJson(res, 409, result);
            return;
          }
          if (result.code === 'NO_WORKTREE') {
            sendJson(res, 400, result);
            return;
          }
          broadcast(result.view);
          sendJson(res, 200, {
            ok: result.ok,
            outcome: result.outcome,
            verification: result.verification,
            proposal: result.proposal,
            view: result.view,
          });
          return;
        }

        if (action === 'adopt') {
          const result = adoptProposal(proposalId, {
            ...runnerOpts,
            reason: typeof body.reason === 'string' ? body.reason : '',
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND'
                ? 404
                : result.code === 'ALREADY_RESOLVED' || result.code === 'NOT_READY'
                  ? 409
                  : 400;
            sendJson(res, status, result);
            return;
          }
          broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            branch: result.branch,
            worktreePath: result.worktreePath,
            nextCommand: result.nextCommand,
            view: result.view,
          });
          return;
        }

        if (action === 'discard') {
          const result = discardProposal(proposalId, {
            ...runnerOpts,
            reason: typeof body.reason === 'string' ? body.reason : '',
          });
          if (!result.ok) {
            const status =
              result.code === 'NOT_FOUND' ? 404 : result.code === 'ALREADY_RESOLVED' ? 409 : 400;
            sendJson(res, status, result);
            return;
          }
          broadcast(result.view);
          sendJson(res, 200, {
            ok: true,
            proposal: result.proposal,
            cleanedWorktree: result.cleanedWorktree,
            view: result.view,
          });
          return;
        }
      }

      if (req.method === 'GET' && pathname === '/preload.js') {
        const sdkPreload = path.join(
          os.homedir(),
          '.gemini',
          'antigravity',
          'lib',
          'node_modules',
          'sidecar_sdk',
          'preload.js',
        );
        let js = `window.sidecar = window.sidecar || { ui: { toggleAuxPane(r) { window.parent.postMessage({ type: 'toggle-aux-pane', payload: r }, '*'); } } };`;
        try {
          if (fs.existsSync(sdkPreload)) {
            js = fs.readFileSync(sdkPreload, 'utf8');
          }
        } catch {
          // use fallback shim
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(js);
        return;
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const rawHtml = fs.readFileSync(UI_INDEX_PATH, 'utf8');
        const html = rawHtml.replace(
          '__SPECULATIVE_CSRF_TOKEN__',
          csrfToken,
        );
        const htmlHeaders = {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        };
        if (!managedSidecar) {
          htmlHeaders['X-Frame-Options'] = 'DENY';
          htmlHeaders['Content-Security-Policy'] = "frame-ancestors 'none'";
        }
        res.writeHead(200, htmlHeaders);
        res.end(html);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { ok: false, error: err?.message || 'Internal Server Error' });
    }
  };

  server = http.createServer(requestHandler);

  function cleanup() {
    clearTimeout(debounceTimer);
    clearInterval(statTimer);
    clearInterval(keepaliveTimer);
    try {
      fsWatcher?.close?.();
    } catch {
      // ignore
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  }

  server.on('close', cleanup);

  return {
    server,
    csrfToken,
    requestHandler,
    broadcast,
    getView: getFreshView,
    close: () =>
      new Promise((resolve) => {
        cleanup();
        server.close(() => resolve());
      }),
  };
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
  const statePath = process.env.SPECULATIVE_DEV_STATE_PATH || undefined;
  const userConfigPath = process.env.SPECULATIVE_DEV_CONFIG_PATH || undefined;
  const config = loadConfig({ userConfigPath });
  const port = Number(process.env.SPECULATIVE_DEV_PORT || config.port || 4778);
  const sidecarWebPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const host = process.env.SPECULATIVE_DEV_HOST || '127.0.0.1';
  const allowedPorts = [port];
  if (sidecarWebPort && sidecarWebPort !== port) allowedPorts.push(sidecarWebPort);
  const { server, requestHandler } = createSpeculativeServer({
    port,
    sidecarWebPort,
    sidecarUiToken: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
    logRejections: true,
    statePath,
    userConfigPath,
    allowedPorts,
  });

  if (sidecarWebPort && sidecarWebPort !== port) {
    const webServer = http.createServer(requestHandler);
    webServer.on('error', (err) => {
      console.error('[speculative-dev] Aux Pane Web UI server error:', err);
    });
    webServer.listen(sidecarWebPort, host, () => {
      console.log(
        `[speculative-dev] Antigravity Aux Pane Web UI listening on http://${host}:${sidecarWebPort}`,
      );
    });
  }

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      if (sidecarWebPort && sidecarWebPort !== port) {
        return;
      }
      process.exit(0);
    }
    console.error('[speculative-dev] Server error:', err);
    process.exit(1);
  });

  server.listen(port, host, () => {
    console.log(`[speculative-dev] Inbox sidecar listening on http://${host}:${port}`);
  });
}
